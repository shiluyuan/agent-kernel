use super::{BUSY, CURSOR, Reply, Shared};
use crate::runtime::Run;
use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    response::{
        IntoResponse, Sse,
        sse::{Event, KeepAlive},
    },
};
use futures_util::stream::unfold;
use serde_json::Value;
use std::{convert::Infallible, time::Duration};
use tokio::sync::OwnedSemaphorePermit;

struct Watch {
    api: Shared,
    run: Run,
    after: u64,
    done: bool,
    buffer: std::vec::IntoIter<Value>,
    _permit: OwnedSemaphorePermit,
}

async fn next(mut w: Watch) -> Option<(Result<Event, Infallible>, Watch)> {
    loop {
        if w.api.stop.is_cancelled() || w.api.app.app.check(None).is_err() {
            return None;
        }
        if let Some(event) = w.buffer.next() {
            let frame = Event::default()
                .id(event["sequence"].as_u64()?.to_string())
                .event(event["type"].as_str()?)
                .json_data(event)
                .ok()?;
            return Some((Ok(frame), w));
        }
        if w.done {
            return None;
        }
        let page = tokio::select! {
            _=w.api.stop.cancelled()=>return None,
            result=w.api.app.events(&w.run,w.after,Duration::from_secs(10))=>result,
        };
        match page {
            Ok(page) => {
                w.buffer = page.events.into_iter();
                w.done = page.done;
                w.after = page.cursor;
            }
            Err(_) => {
                w.done = true;
                return Some((
                    Ok(Event::default().event("error").data("stream_unavailable")),
                    w,
                ));
            }
        }
    }
}

pub(super) async fn watch(
    State(api): State<Shared>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Reply {
    let (run, _) = api.app.lookup_run(&id).await?;
    let mut values = headers.get_all("last-event-id").iter();
    let after = if let Some(v) = values.next() {
        let id = v.to_str().map_err(|_| CURSOR)?;
        if values.next().is_some() || id.is_empty() || !id.bytes().all(|c| c.is_ascii_digit()) {
            return Err(CURSOR);
        }
        id.parse().map_err(|_| CURSOR)?
    } else {
        run.cursor
    };
    if api.app.validate_cursor(&run, after).await? {
        return Ok(StatusCode::NO_CONTENT.into_response());
    }
    let permit = api.streams.clone().try_acquire_owned().map_err(|_| BUSY)?;
    let w = Watch {
        api,
        run,
        after,
        done: false,
        buffer: Vec::new().into_iter(),
        _permit: permit,
    };
    Ok(Sse::new(unfold(w, next))
        .keep_alive(KeepAlive::default())
        .into_response())
}
