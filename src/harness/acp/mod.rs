mod events;
mod options;
mod startup;
mod transport;
#[cfg(feature = "acp-v2")]
pub(crate) mod v2;
use self::events::{Projection, outcome};
use crate::{process::Pipes, session::Session};
use agent_client_protocol::{
    Agent, Client, Error,
    schema::ProtocolVersion,
    v1::{ConnectionTo, schema::*},
};
use anyhow::Result;
use serde_json::{Value, json};
use startup::{Options, State, is_metadata};
use std::sync::atomic::{AtomicU64, Ordering};
use tokio::sync::mpsc;

fn protocol_error(e: impl std::fmt::Display) -> Error {
    Error::internal_error().data(e.to_string())
}

async fn permission(
    s: Session,
    n: u64,
    req: RequestPermissionRequest,
) -> agent_client_protocol::Result<RequestPermissionResponse> {
    let deny = RequestPermissionResponse::new(RequestPermissionOutcome::Cancelled);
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
enum LiveUpdate {
    Notification(Value),
    SealInput(String),
}

pub(crate) async fn run(s: &Session, p: Pipes) -> Result<&'static str> {
    let active = State::default();
    let notified = active.clone();
    let asked = active.clone();
    let host = s.clone();
    let next = AtomicU64::new(0);
    let (tx, rx) = mpsc::channel(128);
    let approvals = tx.clone();
    let (transport, _reader) = transport::bounded(p);
    Client
        .v1()
        .on_receive_notification(
            async move |n: SessionNotification, _| {
                let update = serde_json::to_value(n.update).map_err(protocol_error)?;
                let live = notified
                    .lock()
                    .await
                    .receive(n.session_id.to_string(), &update)?;
                if live {
                    tx.send(LiveUpdate::Notification(update))
                        .await
                        .map_err(protocol_error)?;
                }
                Ok(())
            },
            agent_client_protocol::on_receive_notification!(),
        )
        .on_receive_request(
            async move |req: RequestPermissionRequest, responder, conn| {
                // Decide ownership at receipt, before a detached task can run
                // after session/load and accidentally approve a historical call.
                if !host.enabled("approval")
                    || asked.lock().await.active.as_deref() != Some(&req.session_id.to_string())
                {
                    return responder.respond(RequestPermissionResponse::new(
                        RequestPermissionOutcome::Cancelled,
                    ));
                }
                // Keep the approval boundary ordered with tool notifications,
                // even if the request preceded the first input frame.
                approvals
                    .send(LiveUpdate::SealInput(
                        req.tool_call.tool_call_id.to_string(),
                    ))
                    .await
                    .map_err(protocol_error)?;
                let ctx = host.clone();
                let id = next.fetch_add(1, Ordering::Relaxed);
                conn.spawn(async move { responder.respond(permission(ctx, id, req).await?) })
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
    state: State,
    mut rx: mpsc::Receiver<LiveUpdate>,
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
    let mut options = Options::new();
    let id = if let Some(id) = &spec.native_session_id {
        args["sessionId"] = json!(id);
        let req = serde_json::from_value::<LoadSessionRequest>(args).map_err(protocol_error)?;
        options.request(&conn, &state, Some(id), req).await?
    } else {
        let req = serde_json::from_value::<NewSessionRequest>(args).map_err(protocol_error)?;
        options.request(&conn, &state, None, req).await?
    };
    for (category, selection) in [("model", &spec.model), ("mode", &spec.mode_id)] {
        let Some(value) = selection else { continue };
        if !options.offers(category, value) {
            return Err(Error::invalid_params().data(format!("unavailable ACP {category}")));
        }
        if let Some(config) = options.config(category) {
            let req = serde_json::from_value::<SetSessionConfigOptionRequest>(
                json!({"sessionId":id,"configId":config["id"],"type":"select","value":value}),
            )
            .map_err(protocol_error)?;
            options.request(&conn, &state, Some(&id), req).await?;
        } else {
            let req: SetSessionModeRequest =
                serde_json::from_value(json!({"sessionId":id,"modeId":value}))
                    .map_err(protocol_error)?;
            options.set_mode(json!(value));
            options.request(&conn, &state, Some(&id), req).await?;
        }
    }
    session
        .barrier("runtime.session_bound", json!({"nativeSessionId":id}))
        .await
        .map_err(protocol_error)?;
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
    // A host write can stall while the peer changes its options. Publish
    // the latest metadata, then open the live gate and enqueue the prompt in
    // one critical section. No host I/O is performed under the gate lock.
    let mut previous = None;
    let mut announced = false;
    let prompt = loop {
        let mut gate = state.lock().await;
        gate.collect(&id, &mut options)?;
        let settings = options.snapshot();
        if previous.as_ref() == Some(&settings) {
            gate.active = Some(id.clone());
            break conn
                .send_request(PromptRequest::new(SessionId::new(id), blocks))
                .block_task();
        }
        drop(gate);
        announced = session.enabled("session-options") && startup::available(&settings);
        let mut effective = enabled.clone();
        if !announced {
            effective.retain(|v| v.as_str() != "session-options");
        }
        session
            .emit("capabilities.updated", json!({"enabled":effective}))
            .await
            .map_err(protocol_error)?;
        if let Some(missing) = spec
            .required_capabilities
            .iter()
            .find(|f| !effective.contains(f))
        {
            return Err(
                Error::invalid_params().data(format!("unsupported required capability: {missing}"))
            );
        }
        for (key, selected) in [
            ("currentModelId", &spec.model),
            ("currentModeId", &spec.mode_id),
        ] {
            if selected
                .as_ref()
                .is_some_and(|v| settings[key] != v.as_str())
            {
                return Err(Error::invalid_params().data("ACP selection was not confirmed"));
            }
        }
        if announced {
            session
                .emit("run.options", settings.clone())
                .await
                .map_err(protocol_error)?;
        }
        previous = Some(settings);
    };
    tokio::pin!(prompt);
    let mut proj = Projection::new();
    let mut accepted = false;
    let res = loop {
        tokio::select! {biased;
            Some(update) = rx.recv() => {
                let update = match update {
                    LiveUpdate::SealInput(id) => { proj.seal_input(id); continue; }
                    LiveUpdate::Notification(u) => u,
                };
                if is_metadata(&update) {
                    if session.enabled("session-options") && !announced {
                        session.emit("capabilities.updated", json!({"enabled":enabled})).await.map_err(protocol_error)?;
                        announced = true;
                    }
                } else if !accepted && update["sessionUpdate"] != "usage_update" {
                    session.emit("run.input_accepted",json!({})).await.map_err(protocol_error)?;
                    accepted = true;
                }
                proj.update(&session,&update).await.map_err(protocol_error)?;
            },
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
        match update {
            LiveUpdate::SealInput(id) => proj.seal_input(id),
            LiveUpdate::Notification(u) => {
                proj.update(&session, &u).await.map_err(protocol_error)?
            }
        }
    }
    let result = outcome(&serde_json::to_value(res.stop_reason).map_err(protocol_error)?);
    proj.finish(&session, result)
        .await
        .map_err(protocol_error)?;
    Ok(result)
}
