use crate::{
    acp_events::{Projection, outcome},
    process::Pipes,
    session::Session,
};
use agent_client_protocol::{Client, Error, schema::ProtocolVersion, v2::schema};
use anyhow::Result;
use serde_json::{Value, json};

pub async fn run(s: &Session, p: Pipes) -> Result<&'static str> {
    let session = s.clone();
    let (tx, mut rx) = tokio::sync::mpsc::channel::<schema::UpdateSessionNotification>(128);
    let (transport, _reader) = crate::acp_transport::bounded(p);
    Client
        .v2()
        .on_receive_notification(
            async move |n: schema::UpdateSessionNotification, _| {
                tx.send(n)
                    .await
                    .map_err(|e| Error::internal_error().data(e.to_string()))
            },
            agent_client_protocol::on_receive_notification!(),
        )
        .on_receive_request(
            async move |_request: schema::RequestPermissionRequest, responder, _| {
                responder.respond(schema::RequestPermissionResponse::new(
                    schema::CancelledPermissionOutcome::new().into(),
                ))
            },
            agent_client_protocol::on_receive_request!(),
        )
        .connect_with(transport, async move |conn| {
            let init = conn
                .send_request(schema::InitializeRequest::new(
                    ProtocolVersion::V2,
                    schema::Implementation::new("agent-kernel", env!("CARGO_PKG_VERSION")),
                ))
                .block_task()
                .await?;
            if init.capabilities.session.is_none() {
                return Err(Error::invalid_params().data("missing v2 session capability"));
            }
            let opened = conn
                .build_session(&session.launch().dir)
                .start_session()
                .block_task()
                .await?;
            let native = opened.session;
            let id = native.session_id().clone();
            session
                .barrier("runtime.session_bound", json!({"nativeSessionId":id}))
                .await
                .map_err(|e| Error::internal_error().data(e.to_string()))?;
            native
                .send_prompt(&session.launch().spec.input)
                .block_task()
                .await?;
            session
                .emit("run.input_accepted", json!({}))
                .await
                .map_err(|e| Error::internal_error().data(e.to_string()))?;
            let mut active = false;
            let mut proj = Projection::new();
            let result = loop {
                let n = rx
                    .recv()
                    .await
                    .ok_or_else(|| Error::internal_error().data("lost ACP v2 session"))?;
                if n.session_id != id {
                    continue;
                }
                match n.update {
                    schema::SessionUpdate::StateUpdate(schema::StateUpdate::Idle(idle))
                        if active =>
                    {
                        break outcome(
                            &serde_json::to_value(idle.stop_reason).unwrap_or(Value::Null),
                        );
                    }
                    schema::SessionUpdate::StateUpdate(
                        schema::StateUpdate::Running(_) | schema::StateUpdate::RequiresAction(_),
                    ) => active = true,
                    upd if active => {
                        proj.update(
                            &session,
                            &serde_json::to_value(upd)
                                .map_err(|e| Error::internal_error().data(e.to_string()))?,
                        )
                        .await
                        .map_err(|e| Error::internal_error().data(e.to_string()))?;
                    }
                    _ => {}
                }
            };
            proj.finish(&session, result)
                .await
                .map_err(|e| Error::internal_error().data(e.to_string()))?;
            native.close().block_task().await?;
            Ok(result)
        })
        .await
        .map_err(Into::into)
}
