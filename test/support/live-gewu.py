"""Python SDK acceptance. Do not log model text, tool arguments or credentials."""
import asyncio
import json
import os
from pathlib import Path
import re
import secrets
import sqlite3
import sys
import traceback
from uuid import uuid4

from agent_kernel import AgentApp, HostError


ROLES = {"query_metrics": "analyst", "lookup_definition": "reviewer"}
EXPECTED = {"metric": "revenue", "scope": "aggregate"}


def ticket_guard(report, admitted):
    # One synthetic ticket per app. Reserve before returning to the event loop,
    # so parallel requests cannot both enter the same business callback.
    async def guard(event):
        tool = event["tool"]
        ok = (event["event"] == "PreToolUse" and event["arguments"] == EXPECTED
              and tool in ROLES and ROLES[tool] == event["role"])
        if ok and tool in admitted:
            report["duplicatesDenied"] += 1
            ok = False
        if ok:
            admitted[tool] = event["requestId"]
        report["allowed" if ok else "denied"] += 1
        return {"decision": "allow" if ok else "deny"}

    return guard


async def check(root, report):
    db = root / "state.db"
    refs = {}
    admitted = {}
    report.update(allowed=0, denied=0, duplicatesDenied=0, callbacks=0)
    percent = 11 + secrets.randbelow(16)
    baseline = 1000 * (90 + secrets.randbelow(80))
    change = baseline * percent // 100

    def handler(tool):
        async def invoke(args):
            report["callbacks"] += 1
            assert args == EXPECTED and tool in admitted and tool not in refs
            ref = ROLES[tool] + "-" + secrets.token_hex(5)
            refs[tool] = ref
            data = {"metric": "revenue", "unit": "CNY", "ref": ref,
                    "windows": ["previous complete month", "latest complete month"]}
            if tool == "query_metrics":
                data.update(baseline=baseline, current=baseline - change)
            else:
                data.update(comparable=True, aggregation="sum", lag_days=0,
                            denominator="none for totals, baseline for percentage change")
            return data
        return invoke

    builder = AgentApp.builder(root / "gewu", binary=os.environ["AGENT_KERNEL_HOST"],
                               deployment=root / "deployment.json", db=db)
    for tool in ROLES:
        builder.tool(tool, handler(tool))
    builder.hook("confirm_scope", ticket_guard(report, admitted))
    async with await builder.build() as app:
        report["phase"] = "greeting"
        greeting = await app.quickstart("你好！请只打个招呼。")
        assert greeting.status == "succeeded" and greeting.text and not refs
        with sqlite3.connect(db) as conn:
            assert conn.execute("SELECT COUNT(*) FROM ak_rust_v1_children").fetchone()[0] == 0
            assert conn.execute("SELECT COUNT(*) FROM ak_host_v1_tools").fetchone()[0] == 0
        report["direct"] = True
        report["phase"] = "compare"
        question = (f"工单 {uuid4().hex[:8]}。对比最近两个完整月汇总营收 revenue，先独立核算与复核口径。"
                    "给出减少金额（元）、下降百分比、两份证据的原始 ref。只用汇总口径 aggregate。"
                    "用一句话作答，使用阿拉伯数字。缺乏原因证据时原样注明“原因未证实”，不要推断原因。")
        session, request = uuid4().hex, uuid4().hex
        run = await app.start(session, request_id=request, input=question)
        events = [event async for event in run.events()]
        result = await run.result()
        report["status"] = result.status
        report["terminal"] = sum(e.type == "run.status" for e in events)
        assert result.status == "succeeded" and report["terminal"] == 1
        duplicate = await app.start(session, request_id=request, input=question)
        assert not duplicate.created and await duplicate.result() == result
        report["phase"] = "children"
        with sqlite3.connect(db) as conn:
            rows = conn.execute("""
                SELECT c.role,c.state,c.summary,c.reservation,c.charged,c.run_id,t.operation_id,
                       t.result,t.status,r.status,c.child_id
                FROM ak_rust_v1_children c JOIN ak_rust_v1_parents p ON c.parent_key=p.parent_key
                JOIN ak_host_v1_runs r ON c.run_id=r.run_id AND r.session_id=c.child_id
                JOIN ak_host_v1_tools t ON t.lease_key=r.lease_key
                WHERE p.run_id=? AND p.closed=1 ORDER BY c.role
                """, (run.run_id,)).fetchall()
            report["roles"] = [r[0] for r in rows]
            report["toolStates"] = [r[8] for r in rows]
            assert conn.execute("SELECT COUNT(*) FROM ak_host_v1_tools").fetchone()[0] == (
                report["allowed"] + report["denied"])
            assert conn.execute("""
                SELECT COUNT(*) FROM ak_host_v1_tools
                WHERE status='denied' AND result IS NULL
                """).fetchone()[0] == report["denied"]
            assert conn.execute("SELECT count(*) FROM ak_rust_v1_children").fetchone()[0] == 2
            assert not conn.execute("SELECT 1 FROM ak_host_v1_sessions WHERE active_lease IS NOT NULL").fetchone()
        assert report["roles"] == ["analyst", "reviewer"]
        assert report["allowed"] == report["callbacks"] == len(refs) == 2
        assert report["duplicatesDenied"] == 0
        assert {r[0]: r[6] for r in rows} == {ROLES[t]: op for t, op in admitted.items()}
        assert all(len({r[index] for r in rows}) == 2 for index in (5, 6, 10))
        for row in rows:
            assert row[1] == row[8] == row[9] == "succeeded"
            assert row[3] == row[4] == 3000
            ref = json.loads(row[7])["ref"]
            assert ref in refs.values() and ref.startswith(row[0] + "-")
            assert json.loads(row[2])["evidence"] == [ref]
            try:
                await app.resume(row[10], row[5]).result()
            except HostError as error:
                assert error.code == "NOT_FOUND"
            else:
                raise AssertionError("private run exposed")
        report["reserved"] = sum(r[3] for r in rows)
        report["phase"] = "answer"
        text = result.text.replace(",", "").replace("，", " ").replace(" ", "")
        report["evidence"] = len(refs) == 2 and all(r in text for r in refs.values())
        report["amount"] = bool(re.search(rf"(?<!\d){change}(?:\.0+)?元", text))
        report["percent"] = bool(re.search(rf"(?<!\d){percent}(?:\.0+)?%", text))
        report["caveat"] = "原因未证实" in text
        assert all(report[k] for k in ("evidence", "amount", "percent", "caveat"))
        report["phase"] = "passed"


if __name__ == "__main__":
    report = {"phase": "build"}
    try:
        asyncio.run(check(Path(sys.argv[1]), report))
    except Exception as error:
        report["line"] = traceback.extract_tb(error.__traceback__)[-1].lineno
        report["code"] = error.code if isinstance(error, HostError) else type(error).__name__
    print(json.dumps(report))
