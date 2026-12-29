"""Offline checks for the single-ticket policy used by live-gewu.py."""
import asyncio
from pathlib import Path
import runpy
import unittest


fixture = runpy.run_path(str(Path(__file__).with_name("live-gewu.py")))


class TicketScope(unittest.IsolatedAsyncioTestCase):
    async def test_reserve_once_per_role_without_cross_ticket_state(self):
        for _ in range(2):
            report = dict(allowed=0, denied=0, duplicatesDenied=0)
            admitted = {}
            check = fixture["ticket_guard"](report, admitted)
            event = dict(event="PreToolUse", tool="lookup_definition", role="reviewer",
                         requestId="invalid", arguments=fixture["EXPECTED"])
            for invalid in (dict(role=None), dict(role="analyst"), dict(arguments={}),
                            dict(tool="unknown"), dict(event="PostToolUse")):
                self.assertEqual(await check(event | invalid), {"decision": "deny"})
            self.assertFalse(admitted)
            results = await asyncio.gather(*(
                check(event | dict(requestId=str(i))) for i in range(8)
            ))
            self.assertEqual(results.count({"decision": "allow"}), 1)
            self.assertEqual(results.count({"decision": "deny"}), 7)
            winner = str(results.index({"decision": "allow"}))
            self.assertEqual(admitted, {"lookup_definition": winner})
            analyst = event | dict(requestId="metrics", role="analyst", tool="query_metrics")
            self.assertEqual(await check(analyst), {"decision": "allow"})
            self.assertEqual(report, dict(allowed=2, denied=12, duplicatesDenied=7))


if __name__ == "__main__":
    unittest.main()
