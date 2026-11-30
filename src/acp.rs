use crate::{
    acp_events::{Projection, outcome},
    process::Pipes,
    session::Session,
};
use agent_client_protocol::{
    Agent, Client, Error,
    schema::ProtocolVersion,
    v1::{ConnectionTo, schema::*},
};
use anyhow::Result;
use serde_json::{Value, json};
use std::sync::{
    Arc,
    atomic::{AtomicU64, Ordering},
};
use tokio::sync::{RwLock, mpsc};
type Active = Arc<RwLock<Option<String>>>;

fn protocol_error(e: impl std::fmt::Display) -> Error {
    Error::internal_error().data(e.to_string())
}

async fn permission(
    s: Session,
    state: Active,
    n: u64,
    req: RequestPermissionRequest,
) -> agent_client_protocol::Result<RequestPermissionResponse> {
    let deny = RequestPermissionResponse::new(RequestPermissionOutcome::Cancelled);
    if !s.enabled("approval") || state.read().await.as_deref() != Some(&req.session_id.to_string())
    {
        return Ok(deny);
    }
    let request = serde_json::to_value(&req).map_err(protocol_error)?;
    // Persistent grants have a longer lifetime than the execution policy.
    let options = req
        .options
        .iter()
        .filter_map(|o| {
            let effect = match o.kind {
                PermissionOptionKind::AllowOnce => "allow",
                PermissionOptionKind::RejectOnce => "deny",
                _ => return None,
            };
            Some(json!({"id":o.option_id,"label":o.name,"effect":effect,"scope":"once"}))
        })
        .collect::<Vec<_>>();
    if options.is_empty() {
        return Ok(deny);
    }
    let call = &request["toolCall"];
    let data = json!({"requestId":format!("acp-permission-{n}"),"callId":call["toolCallId"],"title":call["title"].as_str().unwrap_or("Tool permission"),"options":options});
    let Ok(answer) = s.ask("approval", data).await else {
        return Ok(deny);
    };
    let Some(option) = req
        .options
        .iter()
        .find(|o| answer["optionId"] == o.option_id.to_string())
    else {
        return Ok(deny);
    };
    Ok(RequestPermissionResponse::new(
        RequestPermissionOutcome::Selected(SelectedPermissionOutcome::new(
            option.option_id.clone(),
        )),
    ))
}
pub async fn run(s: &Session, p: Pipes) -> Result<&'static str> {
    let active = Active::default();
    let notified = active.clone();
    let asked = active.clone();
    let host = s.clone();
    let next = AtomicU64::new(0);
    let (tx, rx) = mpsc::channel(128);
    let (transport, _reader) = crate::acp_transport::bounded(p);
    Client
        .v1()
        .on_receive_notification(
            async move |n: SessionNotification, _| {
                if notified.read().await.as_deref() == Some(&n.session_id.to_string()) {
                    tx.send(serde_json::to_value(n.update).map_err(protocol_error)?)
                        .await
                        .map_err(protocol_error)?;
                }
                Ok(())
            },
            agent_client_protocol::on_receive_notification!(),
        )
        .on_receive_request(
            async move |req: RequestPermissionRequest, responder, conn| {
                let ctx = host.clone();
                let owner = asked.clone();
                let id = next.fetch_add(1, Ordering::Relaxed);
                conn.spawn(async move { responder.respond(permission(ctx, owner, id, req).await?) })
            },
            agent_client_protocol::on_receive_request!(),
        )
        .connect_with(transport, move |conn| execute(conn, s.clone(), active, rx))
        .await
        .map_err(Into::into)
}
async fn execute(
    conn: ConnectionTo<Agent>,
    session: Session,
    state: Active,
    mut rx: mpsc::Receiver<Value>,
) -> agent_client_protocol::Result<&'static str> {
    let init = conn
        .send_request(InitializeRequest::new(ProtocolVersion::V1))
        .block_task()
        .await?;
    if init.protocol_version != ProtocolVersion::V1 {
        return Err(Error::invalid_params().data("incompatible ACP protocol version"));
    }
    let c = session.launch();
    let spec = &c.spec;
    let caps = serde_json::to_value(init.agent_capabilities).map_err(protocol_error)?;
    let load = caps["loadSession"] == true;
    let images = caps["promptCapabilities"]["image"] == true;
    if !images
        && (spec.attachments.iter().any(|a| a.image().is_some())
            || spec
                .required_capabilities
                .iter()
                .any(|f| f == "image-input"))
    {
        return Err(Error::invalid_params().data("ACP peer does not advertise image input"));
    }
    let enabled = c
        .features
        .iter()
        .filter(|v| {
            (v.as_str() != "native-resume" || load) && (v.as_str() != "image-input" || images)
        })
        .collect::<Vec<_>>();
    if !load
        && (spec.native_session_id.is_some()
            || spec
                .required_capabilities
                .iter()
                .any(|v| v == "native-resume"))
    {
        return Err(Error::invalid_params().data("agent does not support session/load"));
    }
    session
        .emit("capabilities.updated", json!({"enabled":enabled}))
        .await
        .map_err(protocol_error)?;
    let mut servers = Vec::new();
    for (name, mut server) in c
        .mcp()
        .map_err(|e| Error::invalid_params().data(e.to_string()))?
    {
        if let Some(t) = server["type"].as_str()
            && matches!(t, "http" | "sse")
            && caps["mcpCapabilities"][t] != true
        {
            return Err(Error::invalid_params().data("unsupported MCP transport"));
        }
        server["name"] = json!(name);
        servers.push(server);
    }
    let mut args = json!({"cwd":c.dir,"mcpServers":servers});
    let (id, opts) = if let Some(id) = &spec.native_session_id {
        args["sessionId"] = json!(id);
        let r = conn
            .send_request(
                serde_json::from_value::<LoadSessionRequest>(args).map_err(protocol_error)?,
            )
            .block_task()
            .await?;
        (
            SessionId::new(id.as_str()),
            serde_json::to_value(r).map_err(protocol_error)?,
        )
    } else {
        let r = conn
            .send_request(
                serde_json::from_value::<NewSessionRequest>(args).map_err(protocol_error)?,
            )
            .block_task()
            .await?;
        (
            r.session_id.clone(),
            serde_json::to_value(r).map_err(protocol_error)?,
        )
    };
    let mut settings = crate::acp_options::settings(&opts);
    for (category, selection) in [("model", &spec.model), ("mode", &spec.mode_id)] {
        let Some(value) = selection else { continue };
        let config = opts["configOptions"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|o| o["category"] == category && o["type"] == "select");
        if let Some(config) = config {
            let arg = serde_json::from_value::<SetSessionConfigOptionRequest>(
                json!({"sessionId":id,"configId":config["id"],"type":"select","value":value}),
            )
            .map_err(protocol_error)?;
            let response = conn.send_request(arg).block_task().await?;
            let next = crate::acp_options::settings(
                &serde_json::to_value(response).map_err(protocol_error)?,
            );
            settings
                .as_object_mut()
                .unwrap()
                .extend(next.as_object().unwrap().clone());
        } else if category == "mode"
            && settings["modes"]
                .as_array()
                .is_some_and(|items| items.iter().any(|m| m["id"] == value.as_str()))
        {
            let req: SetSessionModeRequest =
                serde_json::from_value(json!({"sessionId":id,"modeId":value}))
                    .map_err(protocol_error)?;
            conn.send_request(req).block_task().await?;
            settings["currentModeId"] = json!(value);
        } else {
            return Err(
                Error::invalid_params().data(format!("agent does not expose {category} selection"))
            );
        }
    }
    session
        .barrier("runtime.session_bound", json!({"nativeSessionId":id}))
        .await
        .map_err(protocol_error)?;
    if session.enabled("session-options") && settings.as_object().is_some_and(|m| !m.is_empty()) {
        session
            .emit("run.options", settings)
            .await
            .map_err(protocol_error)?;
    }
    *state.write().await = Some(id.to_string());
    let mut blocks = Vec::new();
    if !spec.input.is_empty() {
        blocks.push(ContentBlock::Text(TextContent::new(spec.input.clone())));
    }
    for a in &spec.attachments {
        if let Some((mime, data)) = a.image() {
            blocks.push(ContentBlock::Image(ImageContent::new(data, mime)));
        } else if let Some(t) = a.block()["text"].as_str() {
            blocks.push(ContentBlock::Text(TextContent::new(t)));
        }
    }
    let prompt = conn
        .send_request(PromptRequest::new(id, blocks))
        .block_task();
    tokio::pin!(prompt);
    let mut proj = Projection::new();
    let mut accepted = false;
    let res = loop {
        tokio::select! {biased;
            Some(update)=rx.recv()=>{if !accepted{session.emit("run.input_accepted",json!({})).await.map_err(protocol_error)?;accepted=true;}proj.update(&session,&update).await.map_err(protocol_error)?;},
            r=&mut prompt=>break r?,
        }
    };
    if !accepted {
        session
            .emit("run.input_accepted", json!({}))
            .await
            .map_err(protocol_error)?;
    }
    while let Ok(update) = rx.try_recv() {
        proj.update(&session, &update)
            .await
            .map_err(protocol_error)?;
    }
    proj.finish(&session).await.map_err(protocol_error)?;
    Ok(outcome(
        &serde_json::to_value(res.stop_reason).map_err(protocol_error)?,
    ))
}
