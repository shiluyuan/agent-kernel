#!/usr/bin/env python3
"""Synthetic v1 stdio peer. No tools, model or external services."""
import json
import os
import sys
from pathlib import Path

assert sys.argv[1] == "serve" and sys.argv[3] == "--stdio"
case = Path(sys.argv[2]).name


def recv():
    return json.loads(next(sys.stdin))


def send(frame):
    print(json.dumps(frame, ensure_ascii=False), flush=True)


def reply(request, result):
    send({"id": request["id"], "result": result})


hello = recv()
assert hello["method"] == "initialize" and hello["params"]["version"] == 1
reply(hello, {"version": 2 if case == "old" else 1, "appDigest": "0" * 64,
              "features": ["watch", "control", "invoke"]})
for line in sys.stdin:
    request = json.loads(line)
    params = request["params"]
    if request["method"] == "preview":
        reply(request, {"ready": True})
    elif request["method"] == "open":
        if case == "bad_error":
            send({"id": request["id"], "error": {"code": "not a public service code"}})
            continue
        if case == "disconnect":
            os._exit(0)
        if case == "callbacks":
            assert hello["params"]["tools"] == ["lookup"]
            assert hello["params"]["hooks"] == ["verify"]
            for key, kind, name in [("host:r1", "tool", "lookup"), ("host:r2", "hook", "verify")]:
                call = {"kind": kind, "name": name, "arguments": {"n": 7}}
                send({"method": "invoke", "params": call, "id": key})
                if kind == "tool":
                    nested = recv()
                    assert nested["method"] == "preview"
                    reply(nested, {"ready": True})
                    assert recv() == {"id": key, "result": {"value": 7}}
                else:
                    assert recv() == {"id": key, "error": {"code": "CALLBACK_FAILED"}}
        reply(request, {"sessionId": params["sessionId"], "runId": "r",
                        "cursor": 0, "created": True})
    elif request["method"] == "watch":
        if case == "disconnect_after" and params["after"]:
            os._exit(0)
        if case == "slow":
            waiting = request
            continue
        row = {"type": "text", "sequence": 1, "runId": "r", "data": {"text": "你好"},
               "sessionId": params["run"]["sessionId"], "id": "a", "version": 1,
               "createdAt": "2026-12-29T00:00:00Z"}
        if case == "wrong_owner":
            row["sessionId"] = "unrelated"
        rows = [row, row] if case == "duplicate_event" else [row]
        reply(request, {"events": rows, "cursor": 1, "done": case != "disconnect_after"})
    elif request["method"] == "control":
        assert params["commandId"] == "stop" and params["action"] == {"type": "cancel"}
        reply(request, {"state": "requested"})
        if case == "slow":
            reply(waiting, {"events": [], "cursor": 0, "done": True})
    elif request["method"] == "result":
        status = "unknown" if case == "bad_status" else "succeeded"
        reply(request, {"text": "你好", "runId": "r", "status": status, "cursor": 1})
    else:
        raise AssertionError(request["method"])
