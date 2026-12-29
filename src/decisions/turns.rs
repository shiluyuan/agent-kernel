//! Deterministic private-turn transitions. The host holds the transaction
//! lock and projects identities, opaque values and payloads to local slots.
//! No caller-controlled text, claims or decrypted content enter this planner.
use crate::policy::session::session_continuation;
use anyhow::{Result, bail};
use serde::Deserialize;
use serde_json::{Value, from_value, json};
use std::collections::{BTreeMap, BTreeSet};

fn invalid(message: &str) -> Value {
    json!({"error":message})
}

fn conflict(message: &str) -> Value {
    json!({"conflict":message})
}

type Id = usize;
type Slot = usize;

// Slots in the final history are numbered messages first, then tool calls.
// A value slot may denote a withdrawal. Only the last write survives.
#[derive(Deserialize)]
struct Message(Id, bool, Option<Id>);
#[derive(Deserialize)]
struct Snapshot(Id, Slot, Vec<(Id, Slot)>);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum Event {
    Snapshot(Vec<Snapshot>),
    Opaque(bool, Id, Slot),
    Start(Option<Id>),
    Result(Id),
}

#[derive(Deserialize)]
struct History {
    messages: Vec<Message>,
    calls: Vec<(Id, bool)>,
    events: Vec<Event>,
    cancelled: bool,
    named: Vec<Id>,
    interrupts: Option<Vec<Id>>,
}

fn history(input: History) -> Value {
    let mut messages = BTreeMap::new();
    let mut stored = BTreeSet::new();
    for (i, Message(id, activity, result)) in input.messages.into_iter().enumerate() {
        if messages.insert(id, (i, activity)).is_some() {
            return invalid("Invalid message history");
        }
        if let Some(id) = result {
            stored.insert(id);
        }
    }
    let mut calls = BTreeMap::new();
    for (i, (id, activity)) in input.calls.into_iter().enumerate() {
        if calls.insert(id, (messages.len() + i, activity)).is_some() {
            return invalid("Duplicate tool call");
        }
    }

    let mut writes = BTreeMap::new();
    let mut warnings = 0usize;
    let mut started = BTreeSet::new();
    let mut answered = BTreeSet::new();
    let mut order = vec![];
    for event in input.events {
        match event {
            Event::Snapshot(rows) => {
                for Snapshot(id, value, nested) in rows {
                    // An obsolete parent cannot update a call on another row.
                    let Some(&(slot, _)) = messages.get(&id) else {
                        continue;
                    };
                    writes.insert(slot, value);
                    for (id, value) in nested {
                        if let Some(&(slot, _)) = calls.get(&id) {
                            writes.insert(slot, value);
                        }
                    }
                }
            }
            Event::Opaque(tool, id, value) => {
                let table = if tool { &calls } else { &messages };
                if let Some(&(slot, false)) = table.get(&id) {
                    writes.insert(slot, value);
                } else {
                    warnings += 1;
                }
            }
            // A chunk with no id belongs to the previous call, including
            // when that call was already seen before an interleaved call.
            Event::Start(id) if !input.cancelled => {
                let Some(id) = id else {
                    if order.is_empty() {
                        return invalid("Invalid identity");
                    }
                    continue;
                };
                if started.insert(id) {
                    order.push(id);
                }
            }
            Event::Result(id) if !input.cancelled => {
                answered.insert(id);
            }
            _ => {}
        }
    }
    let mut tools = Vec::new();
    if !input.cancelled {
        order.retain(|id| !answered.contains(id));
        if !input.named.is_empty() && input.named != order {
            return invalid("Pending call order mismatch");
        }
        if let Some(ids) = input.interrupts {
            if ids.is_empty() {
                return invalid("Missing interrupts");
            }
            let mut seen = BTreeSet::new();
            if ids.iter().any(|id| !seen.insert(id)) {
                return invalid("Invalid turn");
            }
        }
        for id in order {
            let Some(&(slot, _)) = calls.get(&id).filter(|_| !stored.contains(&id)) else {
                return invalid("Unresolved tool/history mismatch");
            };
            tools.push(slot);
        }
    }
    json!({"writes":writes.into_iter().collect::<Vec<_>>(),"warnings":warnings,"tools":tools})
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Claim {
    executor: bool,
    found: bool,
    claimed: bool,
    answered: bool,
    next: bool,
}

fn claim(op: &str, input: Claim) -> Result<Value> {
    if !input.found {
        return Ok(if op == "dispatch" {
            conflict("Tool not pending")
        } else {
            invalid("Unknown tool")
        });
    }
    if op != "claim" {
        let ticket = super::recovery::call(
            "ticket",
            json!({
                "kind":"tool","answered":input.answered,"claimed":input.claimed,"next":input.next
            }),
        )?;
        if ticket != "conflict" {
            return Ok(ticket);
        }
        if op == "receipt" {
            return Ok(conflict("No claimed action"));
        }
        if !input.executor {
            return Ok(invalid("Executor required"));
        }
    }
    if input.answered || input.claimed || input.next {
        return Ok(conflict("Action already claimed"));
    }
    Ok(json!("claim"))
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Status {
    Resolved,
    Failed,
    Cancelled,
    Denied,
    Timeout,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Answer {
    tool: bool,
    next: bool,
    same: Option<bool>,
    claim: Option<bool>,
    status: Option<Status>,
    fields: Vec<String>,
}

fn answer(input: Answer) -> Value {
    use Status::*;
    let status = input.status;
    match input.same {
        Some(true) => return json!("replay"),
        Some(false) if !input.tool && status == Some(Cancelled) && !input.next => {}
        Some(false) => return conflict("Already answered"),
        None => {}
    }
    if input.next {
        return conflict("Already continued");
    }
    if status.is_none() || (!input.tool && !matches!(status, Some(Resolved | Cancelled))) {
        return invalid("Invalid status");
    }
    let mut result = false;
    for key in &input.fields {
        match key.as_str() {
            "kind" | "id" | "status" => {}
            "claim" if input.tool => {}
            "content" if input.tool => result = true,
            "payload" if !input.tool => result = true,
            _ => return invalid("Invalid answer fields"),
        }
    }
    if input.tool {
        // Once the side effect is claimed, only its actual result may settle it.
        if matches!(status, Some(Resolved | Failed)) {
            if input.claim != Some(true) {
                return invalid("Missing tool claim");
            }
        } else if input.claim.is_some() {
            return conflict("External result requires reconciliation");
        }
    }
    if status == Some(Resolved) {
        return json!("resolve");
    }
    if result {
        return invalid("Cancellation cannot grant permission");
    }
    json!("settle")
}

#[derive(Deserialize)]
struct Reservation {
    matches: bool,
    version: Option<bool>,
    state: bool,
}

#[derive(Deserialize)]
struct Continuation {
    current: bool,
    reused: bool,
    reserved: Option<Reservation>,
    jobs: Vec<(bool, Option<Status>)>,
}

fn continuation(op: &str, input: Continuation) -> Value {
    let fresh = input.reserved.is_none();
    if op == "record" {
        if input.reused {
            return conflict("Duplicate run");
        }
        if input
            .reserved
            .as_ref()
            .map_or(!input.jobs.is_empty(), |r| !r.matches)
        {
            return conflict("Pending or reserved turn");
        }
    }
    if let Some(r) = input.reserved {
        if !r.matches {
            return conflict("Already continued");
        }
        if !session_continuation(
            input.current,
            r.version.is_some(),
            r.version == Some(true),
            r.state,
        ) {
            return conflict("Stale reservation");
        }
    } else if op == "reservation" {
        return conflict("No reserved continuation");
    } else if op == "prepare" {
        if !input.current {
            return conflict("State changed");
        }
        if input.reused {
            return conflict("Reused run");
        }
    }
    if op == "record" {
        return json!({});
    }
    let (mut authorize, mut tools, mut resume) = (vec![], vec![], vec![]);
    for (slot, (tool, status)) in input.jobs.into_iter().enumerate() {
        if status.is_none() {
            return invalid("Outstanding actions");
        }
        if status == Some(Status::Resolved) {
            authorize.push(slot);
        }
        if fresh {
            if tool {
                tools.push(slot);
            } else {
                resume.push(slot);
            }
        }
    }
    json!({"fresh":fresh,"authorize":authorize,"tools":tools,"resume":resume})
}

pub fn call(op: &str, arg: Value) -> Result<Value> {
    Ok(match op {
        "history" => history(from_value(arg)?),
        "claim" | "receipt" | "dispatch" => claim(op, from_value(arg)?)?,
        "answer" => answer(from_value(arg)?),
        "prepare" | "record" | "reservation" => continuation(op, from_value(arg)?),
        _ => bail!("invalid turn decision"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshots_overwrite_only_known_targets_and_results_exclude_started_calls() -> Result<()> {
        let mut input = json!({
            "messages":[[0,false,null],[1,true,null]], "calls":[[0,false],[2,false]],
            "events":[{"start":2},{"start":0},{"start":2},{"start":null},{"result":2},
                {"opaque":[true,0,1]}, {"opaque":[false,1,2]}, {"opaque":[true,99,3]},
                {"snapshot":[[0,4,[[0,5]]],[99,6,[[0,7]]]]}],
            "interrupts":[0,1], "named":[0], "cancelled":false
        });
        assert_eq!(
            call("history", input.clone())?,
            json!({"warnings":2,"tools":[2],"writes":[[0,4],[2,5]]})
        );
        input["messages"][1][2] = json!(0);
        assert_eq!(
            call("history", input.clone())?,
            invalid("Unresolved tool/history mismatch")
        );
        input["cancelled"] = json!(true);
        assert_eq!(call("history", input)?["tools"], json!([]));
        Ok(())
    }

    #[test]
    fn claimed_effects_are_never_reissued_or_settled_by_denial() -> Result<()> {
        let claim =
            json!({"found":true,"executor":false,"next":false,"answered":false,"claimed":true});
        assert_eq!(call("dispatch", claim.clone())?, "lookup");
        assert_eq!(call("receipt", claim.clone())?, "lookup");
        assert_eq!(call("claim", claim)?, conflict("Action already claimed"));
        let mut reply =
            json!({"tool":true,"status":"denied","claim":false,"fields":[],"next":false});
        assert_eq!(
            call("answer", reply.clone())?,
            conflict("External result requires reconciliation")
        );
        reply["status"] = json!("failed");
        assert_eq!(
            call("answer", reply.clone())?,
            invalid("Missing tool claim")
        );
        reply["claim"] = json!(true);
        assert_eq!(call("answer", reply.clone())?, "settle");
        reply["next"] = json!(true);
        reply["same"] = json!(true);
        assert_eq!(call("answer", reply)?, "replay");
        Ok(())
    }

    #[test]
    fn only_uncommitted_approvals_can_be_withdrawn() -> Result<()> {
        let mut reply = json!({"tool":false,"status":"cancelled","fields":["payload"],"next":false,"same":false});
        assert_eq!(
            call("answer", reply.clone())?,
            invalid("Cancellation cannot grant permission")
        );
        reply["fields"] = json!([]);
        assert_eq!(call("answer", reply.clone())?, "settle");
        reply["next"] = json!(true);
        assert_eq!(call("answer", reply)?, conflict("Already answered"));
        Ok(())
    }

    #[test]
    fn continuation_reauthorizes_prior_resolutions_and_fences_equal_state_writes() -> Result<()> {
        let mut input = json!({"current":true,"reused":false,
            "jobs":[[false,"resolved"],[false,"cancelled"],[true,"resolved"],[true,"denied"]]});
        assert_eq!(
            call("record", input.clone())?,
            conflict("Pending or reserved turn")
        );
        assert_eq!(
            call("prepare", input.clone())?,
            json!({"fresh":true,"authorize":[0,2],"resume":[0,1],"tools":[2,3]})
        );
        input["reserved"] = json!({"matches":true,"state":true});
        assert_eq!(
            call("prepare", input.clone())?,
            json!({"fresh":false,"authorize":[0,2],"resume":[],"tools":[]})
        );
        input["reserved"]["version"] = json!(false);
        for op in ["prepare", "record"] {
            assert_eq!(call(op, input.clone())?, conflict("Stale reservation"));
        }
        Ok(())
    }
}
