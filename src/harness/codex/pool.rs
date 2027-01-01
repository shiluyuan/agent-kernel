//! One Codex stdio connection, many independent Kernel execution leases.
//!
//! Client request ids are local to a lane. Server requests use the opposite
//! namespace and are owned by a particular thread and turn until answered.
//! No notification is broadcast, including during thread and turn startup.

#[cfg(test)]
#[path = "pool_tests.rs"]
mod tests;

use crate::native::Native;
use crate::runtime::{Command, inbox::Inbox};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet, VecDeque};
use tokio::{
    sync::{mpsc, oneshot, watch},
    time::{Duration, Instant, sleep_until, timeout},
};

const IDLE_THREADS: usize = 32;
const MAX_EVICTIONS: usize = 32;
const EVICTION_WAIT: Duration = Duration::from_secs(4);
const CANCEL_WAIT: Duration = Duration::from_secs(4);
const WRITE_WAIT: Duration = Duration::from_secs(2);

pub(crate) async fn serve(
    mut rpc: Native,
    mut commands: mpsc::Receiver<Command>,
    retired: watch::Sender<bool>,
) -> Result<()> {
    let params = json!({
        "clientInfo":{"name":"agent-kernel","version":env!("CARGO_PKG_VERSION")},
        "capabilities":{"experimentalApi":true}
    });
    let init = timeout(
        Duration::from_secs(10),
        rpc.request(1, "initialize", params),
    )
    .await
    .context("Codex initialization timed out")??;
    // No thread is bound during initialization.
    drop(rpc.take_buffer());
    let mut router = Router::new(init, retired);
    router.out.push(json!({"method":"initialized","params":{}}));
    loop {
        for frame in router.out.drain(..) {
            timeout(WRITE_WAIT, rpc.write(frame))
                .await
                .context("Codex write stalled")??;
        }
        let deadline = router.next_deadline();
        tokio::select! {
            _ = sleep_until(deadline.unwrap_or_else(Instant::now)), if deadline.is_some() => {
                router.expire(Instant::now());
            }
            command = commands.recv() => match command {
                None => return Ok(()),
                Some(c) => router.command(c)?,
            },
            frame = rpc.recv() => router.receive(frame?)?,
        }
    }
}

struct Release {
    done: oneshot::Sender<bool>,
    deadline: Instant,
}
struct Eviction {
    thread: String,
    deadline: Instant,
}
#[derive(Default)]
enum Phase {
    #[default]
    Unbound,
    Binding,
    Bound,
    // Some servers send the first notification before replying to turn/start.
    Starting(Vec<Value>),
    Running(String),
    Interrupting(String),
    Finished,
    Uncertain,
}

#[derive(Default)]
struct Lane {
    sink: Option<Inbox>,
    thread: Option<String>,
    phase: Phase,
    callbacks: Vec<Value>,
    release: Option<Release>,
}

impl Lane {
    fn deliver(&mut self, frame: Value) {
        // A dead consumer must not hold the shared reader hostage. Dropping
        // the sender fails this execution after its buffered events drain.
        if let Some(sink) = &mut self.sink
            && !sink.push(frame)
        {
            self.sink = None;
        }
    }
}

#[derive(PartialEq)]
enum Request {
    Bind,
    Start,
    Other,
}
struct Pending {
    channel: String,
    local_id: Value,
    request: Request,
}

struct Router {
    init: Value,
    retired: watch::Sender<bool>,
    lanes: HashMap<String, Lane>,
    pending: HashMap<u64, Pending>,
    next_id: u64,
    // Remember only idle threads. Active threads belong to exactly one lane.
    idle: VecDeque<String>,
    evicting: HashMap<u64, Eviction>,
    quarantined: HashSet<String>,
    out: Vec<Value>,
}

fn denied(id: Value) -> Value {
    json!({"id":id, "error":{"code":-32000, "message":"Codex execution unavailable"}})
}

impl Router {
    fn new(init: Value, retired: watch::Sender<bool>) -> Self {
        Self {
            init,
            retired,
            lanes: HashMap::new(),
            pending: HashMap::new(),
            next_id: 1,
            idle: VecDeque::new(),
            evicting: HashMap::new(),
            quarantined: HashSet::new(),
            out: Vec::new(),
        }
    }

    fn owner(&self, thread: &str) -> Option<&str> {
        self.lanes.iter().find_map(|(key, lane)| {
            (lane.thread.as_deref() == Some(thread)).then_some(key.as_str())
        })
    }

    fn unavailable(&self, thread: &str) -> bool {
        self.quarantined.contains(thread)
            || self.evicting.values().any(|e| e.thread == thread)
            || self.owner(thread).is_some()
    }

    fn command(&mut self, command: Command) -> Result<()> {
        match command {
            Command::Open { channel, sink } => {
                ensure!(
                    !self.lanes.contains_key(&channel),
                    "duplicate Codex channel"
                );
                self.lanes.insert(
                    channel,
                    Lane {
                        sink: Some(Inbox::new(sink)),
                        ..Lane::default()
                    },
                );
            }
            Command::Write { channel, frame } => {
                self.write(&channel, frame);
                self.settle(&channel)?;
            }
            Command::Release {
                channel,
                done,
                cancel: _,
            } => {
                let Some(lane) = self.lanes.get_mut(&channel) else {
                    let _ = done.send(false);
                    return Ok(());
                };
                // Even an apparently normal release must fence an unfinished
                // native turn, e.g. when event validation failed mid-stream.
                lane.sink = None;
                lane.release = Some(Release {
                    done,
                    deadline: Instant::now() + CANCEL_WAIT,
                });
                self.settle(&channel)?;
            }
        }
        Ok(())
    }

    fn write(&mut self, channel: &str, mut frame: Value) {
        let method = frame["method"].as_str();
        let params = &frame["params"];
        let binding_allowed = match method {
            Some("thread/resume") => params["threadId"]
                .as_str()
                .is_some_and(|id| !id.is_empty() && !self.unavailable(id)),
            Some("thread/start") => params.get("threadId").is_none(),
            _ => false,
        };
        let Some(lane) = self.lanes.get_mut(channel) else {
            return;
        };
        if lane.sink.is_none() {
            return;
        }
        let id = frame["id"].clone();
        let request = match method {
            None => {
                // Responses can only return through their originating lane.
                if let Some(i) = lane.callbacks.iter().position(|v| v == &id) {
                    lane.callbacks.swap_remove(i);
                    self.out.push(frame);
                }
                return;
            }
            Some("initialize") => {
                lane.deliver(json!({"id":id,"result":self.init}));
                return;
            }
            Some("initialized") => return,
            Some("skills/extraRoots/set") if matches!(lane.phase, Phase::Unbound) => Request::Other,
            Some("thread/start" | "thread/resume")
                if binding_allowed && matches!(lane.phase, Phase::Unbound) =>
            {
                // Reserve before the RPC so concurrent resumes cannot race.
                if let Some(thread) = params["threadId"].as_str() {
                    self.idle.retain(|s| s != thread);
                    lane.thread = Some(thread.to_owned());
                }
                lane.phase = Phase::Binding;
                Request::Bind
            }
            Some("turn/start")
                if matches!(lane.phase, Phase::Bound)
                    && params["threadId"].as_str() == lane.thread.as_deref() =>
            {
                lane.phase = Phase::Starting(Vec::new());
                Request::Start
            }
            Some("turn/steer")
                if params["threadId"].as_str() == lane.thread.as_deref()
                    && matches!(&lane.phase, Phase::Running(turn) if params["expectedTurnId"] == *turn)
                    && self
                        .pending
                        .values()
                        .filter(|p| p.channel == channel)
                        .count()
                        < 64 =>
            {
                Request::Other
            }
            _ => {
                lane.deliver(denied(id));
                return;
            }
        };
        self.next_id += 1;
        self.pending.insert(
            self.next_id,
            Pending {
                channel: channel.to_owned(),
                local_id: id,
                request,
            },
        );
        frame["id"] = json!(self.next_id);
        self.out.push(frame);
    }

    fn receive(&mut self, frame: Value) -> Result<()> {
        if frame.get("method").is_none() {
            self.response(frame)
        } else {
            self.event(frame)
        }
    }

    fn response(&mut self, mut frame: Value) -> Result<()> {
        let Some(id) = frame["id"].as_u64() else {
            return Ok(());
        };
        if let Some(eviction) = self.evicting.remove(&id) {
            // These are the three successful outcomes in Codex 0.178.0.
            if frame.get("error").is_some()
                || !matches!(
                    frame["result"]["status"].as_str(),
                    Some("unsubscribed" | "notLoaded" | "notSubscribed")
                )
            {
                self.quarantined.insert(eviction.thread);
                self.retired.send_replace(true);
            }
            return Ok(());
        }
        let Some(Pending {
            channel,
            local_id,
            request,
        }) = self.pending.remove(&id)
        else {
            // Late replies and interrupt receipts cannot complete a turn.
            return Ok(());
        };
        frame["id"] = local_id;
        let bound = frame["result"]["thread"]["id"].as_str();
        let collision = request == Request::Bind
            && bound.is_some_and(|s| {
                self.owner(s).is_some_and(|owner| owner != channel)
                    || self.idle.iter().any(|id| id == s)
                    || self.quarantined.contains(s)
                    || self.evicting.values().any(|e| e.thread == s)
            });
        let Some(lane) = self.lanes.get_mut(&channel) else {
            return Ok(());
        };
        let mut early = Vec::new();
        match request {
            Request::Bind => {
                if frame.get("error").is_some() {
                    // A guessed or expired id must not occupy the idle cache.
                    lane.thread = None;
                    lane.phase = Phase::Finished;
                } else if let Some(thread) = bound.filter(|s| {
                    !s.is_empty()
                        && !collision
                        && lane.thread.as_deref().is_none_or(|old| old == *s)
                }) {
                    lane.thread = Some(thread.to_owned());
                    lane.phase = Phase::Bound;
                } else {
                    // A successful response with a different identity is not
                    // a failed resume. Stop reusing this process after drain.
                    lane.phase = Phase::Uncertain;
                    frame = denied(frame["id"].clone());
                }
            }
            Request::Start => {
                if let Phase::Starting(queue) = &mut lane.phase {
                    early = std::mem::take(queue);
                }
                lane.phase = if let Some(turn) = frame["result"]["turn"]["id"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                {
                    Phase::Running(turn.to_owned())
                } else if frame.get("error").is_some() {
                    Phase::Finished
                } else {
                    Phase::Uncertain
                };
            }
            Request::Other => {}
        }
        lane.deliver(frame);
        for notice in early {
            self.event(notice)?;
        }
        self.settle(&channel)
    }

    fn event(&mut self, frame: Value) -> Result<()> {
        let data = &frame["params"];
        let reverse = frame.get("id").cloned();
        // A duplicate outstanding server request id cannot be answered
        // unambiguously on this transport. Never send either lane's data.
        if let Some(id) = &reverse {
            ensure!(
                !self.lanes.values().any(|lane| lane.callbacks.contains(id)),
                "duplicate Codex callback id"
            );
        }
        let Some(channel) = data["threadId"]
            .as_str()
            .and_then(|s| self.owner(s))
            .map(str::to_owned)
        else {
            if let Some(id) = reverse {
                self.out.push(denied(id))
            }
            return Ok(());
        };
        let lane = self.lanes.get_mut(&channel).unwrap();
        if let Phase::Starting(buffer) = &mut lane.phase {
            if buffer.len() < 64 {
                buffer.push(frame);
                return Ok(());
            }
            // Closing only this reader will trigger cancellation after the
            // turn id arrives. A saturated lane never blocks its peers.
            lane.sink = None;
        }
        let terminal = frame["method"] == "turn/completed";
        let matched = match &lane.phase {
            Phase::Running(turn) | Phase::Interrupting(turn) => {
                let id = data["turnId"].as_str();
                let nested = data["turn"]["id"].as_str();
                id.or(nested) == Some(turn.as_str())
                    && nested.is_none_or(|id| id == turn)
                    && (!terminal || nested.is_some())
            }
            _ => false,
        };
        if let Some(id) = reverse {
            if !matched || lane.sink.is_none() || lane.callbacks.len() >= 64 {
                self.out.push(denied(id));
                return Ok(());
            }
            lane.callbacks.push(id);
        } else if !matched {
            return Ok(());
        } else if terminal {
            lane.phase = match data["turn"]["status"].as_str() {
                Some("completed" | "failed" | "interrupted") => Phase::Finished,
                _ => Phase::Uncertain,
            };
        }
        lane.deliver(frame);
        self.settle(&channel)
    }

    fn settle(&mut self, channel: &str) -> Result<()> {
        let Some(lane) = self.lanes.get_mut(channel) else {
            return Ok(());
        };
        if lane.sink.is_some() {
            return Ok(());
        }
        if let Phase::Running(turn) = &lane.phase {
            self.next_id += 1;
            self.out
                .push(json!({"id":self.next_id,"method":"turn/interrupt",
                "params":{"threadId":lane.thread,"turnId":turn}}));
            lane.phase = Phase::Interrupting(turn.clone());
        }
        self.out.extend(lane.callbacks.drain(..).map(denied));
        if lane.release.is_none()
            || matches!(
                lane.phase,
                Phase::Binding | Phase::Starting(_) | Phase::Interrupting(_)
            )
        {
            return Ok(());
        }
        let clean = !matches!(lane.phase, Phase::Uncertain);
        self.finish(channel, clean)
    }

    fn finish(&mut self, channel: &str, clean: bool) -> Result<()> {
        let lane = self.lanes.remove(channel).context("missing Codex lane")?;
        self.pending.retain(|_, p| p.channel != channel);
        if let Some(thread) = lane.thread {
            if !clean || *self.retired.borrow() {
                self.quarantined.insert(thread);
            } else {
                self.idle.push_back(thread);
                if self.idle.len() > IDLE_THREADS {
                    let thread = self.idle.pop_front().unwrap();
                    self.next_id += 1;
                    self.evicting.insert(
                        self.next_id,
                        Eviction {
                            thread: thread.clone(),
                            deadline: Instant::now() + EVICTION_WAIT,
                        },
                    );
                    self.out
                        .push(json!({"id":self.next_id,"method":"thread/unsubscribe",
                        "params":{"threadId":thread}}));
                    // Stop admission at the high-water mark. The pool owns
                    // teardown and waits for every admitted turn to finish.
                    if self.evicting.len() >= MAX_EVICTIONS {
                        self.retired.send_replace(true);
                    }
                }
            }
        }
        if let Some(r) = lane.release {
            let _ = r.done.send(clean);
        }
        Ok(())
    }

    fn next_deadline(&self) -> Option<Instant> {
        self.lanes
            .values()
            .filter_map(|lane| lane.release.as_ref().map(|r| r.deadline))
            .chain(self.evicting.values().map(|e| e.deadline))
            .min()
    }

    fn expire(&mut self, now: Instant) {
        // Missing housekeeping receipts must not close the shared transport.
        // Fence the thread even if a late success arrives during drain.
        for (_, eviction) in self.evicting.extract_if(|_, e| e.deadline <= now) {
            self.quarantined.insert(eviction.thread);
            self.retired.send_replace(true);
        }
        let expired = self
            .lanes
            .iter()
            .filter(|(_, lane)| lane.release.as_ref().is_some_and(|r| r.deadline <= now))
            .map(|(id, _)| id.clone())
            .collect::<Vec<_>>();
        for key in expired {
            let _ = self.finish(&key, false);
        }
    }
}
