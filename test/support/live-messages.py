"""Test-only Messages front end to a private, metered Responses relay."""
import asyncio
import hmac
import json
import sys

from aiohttp import web
from openai import AsyncOpenAI
from litellm.llms.anthropic.experimental_pass_through.responses_adapters.transformation import (
    LiteLLMAnthropicToResponsesAPIAdapter,
)
from litellm.llms.anthropic.experimental_pass_through.responses_adapters.streaming_iterator import (
    AnthropicResponsesStreamWrapper,
)


async def main():
    cfg = json.loads(sys.stdin.readline())
    expected = "Bearer " + cfg["token"]

    async def messages(req):
        if not hmac.compare_digest(req.headers.get("authorization", ""), expected):
            raise web.HTTPForbidden()
        body = await req.json()
        if body.get("model") != cfg["model"] or body.get("stream") is not True:
            raise web.HTTPBadRequest()
        adapter = LiteLLMAnthropicToResponsesAPIAdapter()
        params = adapter.translate_request({
            name: body[name] for name in ("model", "messages", "system", "tools", "tool_choice")
            if name in body
        } | {"max_tokens": min(2048, body["max_tokens"])})
        # Pin stream mode on the wire. No provider token or SDK retries here.
        params["stream"] = True
        async with AsyncOpenAI(base_url=cfg["origin"] + "/v1", api_key=cfg["token"],
                               timeout=85, max_retries=0) as client:
            async with await client.responses.create(**params) as upstream:
                stream = AnthropicResponsesStreamWrapper(upstream, cfg["model"])
                response = web.StreamResponse(headers={"Content-Type": "text/event-stream"})
                await response.prepare(req)
                # LiteLLM 1.82 emits both a fallback start and response.created.
                started = False
                async for chunk in stream:
                    event = chunk["type"]
                    if event == "message_start":
                        if started:
                            continue
                        started = True
                    payload = f"event: {event}\ndata: {json.dumps(chunk)}\n\n"
                    await response.write(payload.encode())
                await response.write_eof()
        return response

    app = web.Application(client_max_size=1024 * 1024)
    app.router.add_post("/v1/messages", messages)
    runner = web.AppRunner(app, access_log=None, shutdown_timeout=2)
    await runner.setup()
    try:
        await web.TCPSite(runner, "127.0.0.1", 0).start()
        print(runner.addresses[0][1], flush=True)
        await asyncio.to_thread(sys.stdin.read)
    finally:
        await runner.cleanup()


if __name__ == "__main__":
    asyncio.run(main())
