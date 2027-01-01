//! SDK bridge projections owned by the harness adapters.
//!
//! The transport loop in `bridge` deliberately knows nothing about a vendor
//! protocol.  This enum is the small adapter-facing projection contract that
//! lets the generic loop dispatch native observations and finish semantics.
use super::{Tools, claude, dsh};
use crate::session::Session;
use anyhow::{Result, bail};
use serde_json::{Value, json};
use std::future::Future;
use std::pin::Pin;

/// Per-execution projection selected by the Harness Adapter Registry.
///
/// Generic SDK bridges only use the lifecycle methods exposed here. Vendor
/// notice parsing and finish conversion remain in the concrete adapter module.
pub(crate) enum Projection {
    Generic { require_accept: bool },
    Dsh(dsh::Projection),
    Claude(claude::NativeActivity),
}

impl Projection {
    pub(crate) fn generic(require_accept: bool) -> Self {
        Self::Generic { require_accept }
    }

    pub(crate) fn dsh() -> Self {
        Self::Dsh(dsh::Projection::default())
    }

    pub(crate) fn claude() -> Self {
        Self::Claude(claude::NativeActivity::default())
    }

    pub(crate) fn prepare(&self, prepare: &mut Value) {
        match self {
            Self::Dsh(_) => {
                prepare["dshProjection"] = json!(1);
                prepare["toolProjection"] = json!(1);
            }
            Self::Claude(_) => prepare["claudeProjection"] = json!(1),
            Self::Generic { .. } => {}
        }
    }

    pub(crate) fn require_accept(&self) -> bool {
        matches!(
            self,
            Self::Generic {
                require_accept: true
            }
        )
    }

    pub(crate) fn handles_tool_results(&self) -> bool {
        !matches!(self, Self::Generic { .. })
    }

    pub(crate) fn handles_notice(&self, op: &str) -> bool {
        matches!(
            (self, op),
            (Self::Dsh(_), "dsh.notice") | (Self::Claude(_), "claude.notice")
        )
    }

    pub(crate) fn observe<'a>(
        &'a mut self,
        session: &'a Session,
        tools: &'a mut Tools,
        id: &'a str,
        frame: Value,
    ) -> Pin<Box<dyn Future<Output = Result<()>> + Send + 'a>> {
        Box::pin(async move {
            match self {
                Self::Dsh(projection) => {
                    for (kind, data) in projection.observe(id, &frame)? {
                        session.emit(kind, data).await?;
                    }
                }
                Self::Claude(activity) => activity.observe(session, tools, id, frame).await?,
                Self::Generic { .. } => bail!("unexpected SDK projection event"),
            }
            Ok(())
        })
    }

    pub(crate) fn finish_structured<'a>(
        &'a mut self,
        session: &'a Session,
        outcome: &'a mut Value,
    ) -> Pin<Box<dyn Future<Output = Result<Option<&'static str>>> + Send + 'a>> {
        Box::pin(async move {
            match self {
                Self::Dsh(_) if outcome.is_object() => {
                    Ok(Some(dsh::finish(session, outcome).await?))
                }
                Self::Claude(_) if outcome.is_object() => {
                    Ok(Some(claude::finish(session, outcome.take()).await?))
                }
                _ => Ok(None),
            }
        })
    }

    pub(crate) fn finish_events(&mut self, outcome: &str) -> Vec<(&'static str, Value)> {
        match self {
            Self::Dsh(projection) => projection.finish(outcome),
            Self::Generic { .. } | Self::Claude(_) => Vec::new(),
        }
    }
}
