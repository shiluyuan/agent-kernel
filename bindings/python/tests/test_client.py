import asyncio
import hashlib
import os
import tempfile
import unittest
from pathlib import Path

from agent_kernel import AgentApp, HostError

PEER = Path(__file__).with_name("peer.py").absolute()
HELLO = Path(__file__).absolute().parents[3] / "examples/apps/hello"


class TransportTests(unittest.IsolatedAsyncioTestCase):
    async def test_callbacks_can_reenter_and_errors_are_redacted(self):
        async def lookup(args):
            self.assertTrue((await app.preview())["ready"])
            return {"value": args["n"]}

        async def verify(args):
            raise ValueError("must not be disclosed")

        builder = AgentApp.builder("callbacks", binary=PEER)
        builder.tool("lookup", lookup).hook("verify", verify)
        with self.assertRaises(ValueError):
            builder.tool("lookup", lookup)
        async with asyncio.timeout(8), await builder.build() as app:
            run = await app.start("s", request_id="one", input="hi")
            self.assertEqual([e.data async for e in run.events()], [{"text": "你好"}])
            self.assertEqual((await run.result()).text, "你好")
        await app.close()
        with self.assertRaisesRegex(HostError, "CLIENT_CLOSED"):
            await app.check()

    async def test_cancel_during_watch_pairs_out_of_order_replies(self):
        async with asyncio.timeout(8), await AgentApp.load("slow", binary=PEER) as app:
            run = await app.start("s", request_id="one", input="hi")
            watch = asyncio.create_task(anext(run.events(), None))
            await asyncio.sleep(0)
            self.assertEqual((await run.cancel(command_id="stop"))["state"], "requested")
            self.assertIsNone(await watch)

    async def test_unconfirmed_open_and_partial_watch_never_replay(self):
        async with await AgentApp.load("disconnect", binary=PEER) as app:
            with self.assertRaisesRegex(HostError, "DISCONNECTED"):
                await app.quickstart("once")
        async with await AgentApp.load("disconnect_after", binary=PEER) as app:
            run = app.resume("s", "r")
            stream = run.events()
            self.assertEqual((await anext(stream)).sequence, 1)
            with self.assertRaises(HostError) as error:
                await anext(stream)
            self.assertEqual(error.exception.cursor, 1)
            self.assertEqual(error.exception.code, "DISCONNECTED")

    async def test_rejects_foreign_and_duplicate_events_and_unknown_codes(self):
        for case in ("bad_error", "bad_status"):
            async with await AgentApp.load(case, binary=PEER) as app:
                with self.assertRaisesRegex(HostError, "^PROTOCOL_ERROR$"):
                    await app.quickstart("hi")
        for case, delivered in (("wrong_owner", 0), ("duplicate_event", 1)):
            async with await AgentApp.load(case, binary=PEER) as app:
                run = app.resume("s", "r")
                seen = []
                with self.assertRaises(HostError) as error:
                    async for event in run.events():
                        seen.append(event)
                self.assertEqual(error.exception.code, "PROTOCOL_ERROR")
                self.assertEqual(error.exception.cursor, delivered)
                self.assertEqual(len(seen), delivered)

    async def test_binary_pin_protocol_version_and_bounds(self):
        with self.assertRaisesRegex(HostError, "HOST_BINARY_NOT_FOUND"):
            await AgentApp.load("ok", binary=PEER.with_name("missing-host"))
        with self.assertRaisesRegex(HostError, "HOST_DIGEST_MISMATCH"):
            await AgentApp.load("ok", binary=PEER, sha256="0" * 64)
        with self.assertRaisesRegex(HostError, "UNSUPPORTED_VERSION"):
            await AgentApp.load("old", binary=PEER)
        checksum = hashlib.sha256(PEER.read_bytes()).hexdigest()
        async with await AgentApp.load("ok", binary=PEER, sha256=checksum) as app:
            with self.assertRaisesRegex(HostError, "FRAME_TOO_LARGE"):
                await app.quickstart("中" * 800000)
            self.assertEqual((await app.quickstart("hi")).text, "你好")


@unittest.skipUnless(os.getenv("AGENT_KERNEL_HOST"), "supply a managed Host binary")
class HostIntegrationTests(unittest.IsolatedAsyncioTestCase):
    async def test_hello_and_reopen_by_exclusive_cursor(self):
        with tempfile.TemporaryDirectory() as root:
            db = Path(root) / "hello.sqlite"
            async with asyncio.timeout(30), await AgentApp.load(HELLO, db=db) as app:
                self.assertTrue(await app.check())
                run = await app.start("hello", request_id="one", input="hi")
                events = [event async for event in run.events()]
                self.assertGreater(len(events), 1)
                receipt = await run.result()
                self.assertEqual(receipt.text, "echo hi")
                self.assertEqual(receipt.status, "succeeded")
            async with asyncio.timeout(30), await AgentApp.load(HELLO, db=db) as app:
                restored = app.resume("hello", run.run_id)
                self.assertEqual([e async for e in restored.events(after=events[0].sequence)],
                                 events[1:])
                self.assertEqual(await restored.result(), receipt)
                self.assertEqual((await app.quickstart("第二轮")).text, "echo 第二轮")
