"""Offline conformance check of the documented exchange, not an engine driver."""
import json
from pathlib import Path

from jsonschema import Draft202012Validator, FormatChecker
from referencing import Registry, Resource

DOCS = Path(__file__).resolve().parents[1]


def load_schema(name):
    value = json.loads((DOCS / "contracts" / name).read_text(encoding="utf-8"))
    Draft202012Validator.check_schema(value)
    return value


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def check_trace(rows, rpc, runtime, result_contracts):
    pending = {}
    identities = set()
    waiting = {}
    choices = {}
    through = last = 0
    process_at = session_at = None
    native_ended = closed = accepted = False
    call_ids = set()
    returned = {}
    closed_tools = set()
    for line, row in enumerate(rows, 1):
        frame, direction = row["frame"], row["direction"]
        require(direction in {"host-to-kernel", "kernel-to-host"}, f"direction at {line}")
        rpc.validate(frame)
        method = frame.get("method")
        if method == "runtime.event":
            event = frame["params"]
            runtime.validate(event)
            require(direction == "kernel-to-host", "incorrect notification direction")
            require((event["executionId"], event["epoch"]) in identities, "unknown execution")
            require(int(event["runtimeSequence"]) == last + 1 and not closed, "event order")
            last += 1
            kind, data = event["type"], event["data"]
            if kind == "runtime.process_bound":
                process_at = last
            elif kind == "runtime.session_bound":
                session_at = last
            elif kind == "run.input_accepted":
                require(process_at and session_at and through >= max(process_at, session_at),
                        "example backend requires both durable bindings")
                accepted = True
            elif kind == "approval.requested":
                waiting[data["requestId"]] = {item["id"]: item for item in data["options"]}
            elif kind == "approval.resolved":
                request = data["requestId"]
                require(choices.get(request) == data["optionId"], "decision mismatch")
                waiting.pop(request)
            elif kind == "tool.started":
                require(accepted and not waiting, "unexpected start before grant")
                call_ids.add(data["callId"])
            elif kind == "tool.completed":
                call = data["callId"]
                require(call in call_ids and call in returned, "missing matching tool result")
                require(returned[call]["output"] == data["output"], "tool result changed")
                closed_tools.add(call)
            elif kind == "run.native_ended":
                native_ended = True
            elif kind == "run.closed":
                require(native_ended and not waiting and call_ids == closed_tools, "drain incomplete")
                closed = True
        elif method:
            rpc_id, params = frame["id"], frame["params"]
            require(rpc_id not in pending, "duplicate outstanding id")
            reverse = method == "host.tool.invoke"
            require((direction == "kernel-to-host") == reverse, "incorrect request direction")
            pending[rpc_id] = (method, params, direction)
            if method == "run.start":
                identities.add((params["executionId"], params["epoch"]))
            elif "executionId" in params:
                require((params["executionId"], params["epoch"]) in identities, "stale execution")
            if method == "events.ack":
                seq = int(params["through"])
                require(through <= seq <= last, "ack outside sent prefix")
                through = seq
            elif method == "approval.resolve":
                req = params["requestId"]
                require(params["optionId"] in waiting.get(req, {}), "unoffered option")
                choices[req] = params["optionId"]
        else:
            rpc_id = frame["id"]
            require(rpc_id in pending, "unmatched response")
            original, params, sender = pending.pop(rpc_id)
            require(sender != direction, "incorrect response direction")
            result_contracts[original].validate(frame["result"])
            if original == "host.tool.invoke":
                returned[params["callId"]] = frame["result"]
    require(closed and through == last and not pending, "trace not fully acknowledged")
    return last


def main():
    host = load_schema("host-rpc.schema.json")
    event = load_schema("runtime-event.schema.json")
    registry = Registry().with_resources(
        (s["$id"], Resource.from_contents(s)) for s in [host, event]
    )
    options = {"registry": registry, "format_checker": FormatChecker()}
    rpc = Draft202012Validator(host, **options)
    runtime = Draft202012Validator(event, **options)
    results = {
        key[7:]: Draft202012Validator({"$ref": host["$id"] + "#/$defs/" + key}, **options)
        for key in host["$defs"] if key.startswith("result.")
    }
    rows = [json.loads(s) for s in (DOCS / "examples/host-trace.jsonl").read_text(encoding="utf-8").splitlines()]
    count = check_trace(rows, rpc, runtime, results)
    observed = [r["frame"]["params"] for r in rows if r["frame"].get("method") == "runtime.event"]
    bad = [
        {**observed[0], "runtimeSequence": 1},
        {**observed[0], "scope": "session"},
        {**observed[-1], "data": {"outcome": "succeeded", "cleanup": "unconfirmed"}},
    ]
    for sample in bad:
        require(not runtime.is_valid(sample), "invalid runtime event accepted")
    for frame in [
        {"jsonrpc": "2.0", "id": "k:1", "method": "kernel.shutdown", "params": {}},
        {"jsonrpc": "2.0", "id": "h:1", "method": "run.start", "params": {}},
        {"jsonrpc": "2.0", "method": "runtime.event", "params": bad[0]},
    ]:
        require(not rpc.is_valid(frame), "invalid RPC accepted")
    print(f"OK: {len(rows)} frames, {count} ordered runtime events, 6 invalid frames/events rejected")


if __name__ == "__main__":
    main()
