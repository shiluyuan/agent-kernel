# Agent Kernel asyncio client

Python 3.11+ and a compatible managed Host v1 executable are required. The wheel has no runtime dependencies. It does not install a Host, Worker, provider CLI or model. Use a trusted executable supplied by your deployment. Pass its absolute path as `binary=`, set `AGENT_KERNEL_HOST`, or put `agent-kernel-host` on PATH. To verify an offline binary, pass its trusted 64-character hexadecimal SHA-256 as `sha256=`.

From the repository root, with a separately built or installed Host, run

```sh
python3 -m pip install ./bindings/python
AGENT_KERNEL_HOST="$PWD/target/debug/agent-kernel-host" python3 examples/python/hello.py
```

The hello app uses only local loopback. To install offline, transfer the built wheel and the matching platform-specific Host. Run `python3 -m pip install --no-index <wheel>`. The Python client never downloads or compiles the executable.

```python
import asyncio
from agent_kernel import AgentApp

async def main():
    async with await AgentApp.load("examples/apps/hello", db="demo.sqlite") as app:
        run = await app.start("demo", request_id="example-1", input="hi")
        async for event in run.events():
            print(event.sequence, event.type)
        print((await run.result()).text)

asyncio.run(main())
```

`app.check()` returns the Host preview. For durable recovery save `run.session_id`, `run.run_id` and each processed event's integer `sequence`. Reopen the same authorized deployment and database, use `run = app.resume(session_id, run_id)`, then `async for event in run.events(after=cursor)`. The cursor is exclusive. `HostError.code` carries the service or transport error and `HostError.cursor` on a run is the last delivered sequence. The client never resends an unconfirmed request. Stopping observation leaves execution alone. To request cancellation call `await run.cancel(command_id=...)`, then read `await run.result()` for the actual outcome.

Use `AgentApp.builder(root, deployment=...)` to bind async tools and hooks before initialization. A handler receives one argument object and returns a JSON-encodable value. The reader continues while handlers run. Exceptions return a generic failure, without sending exception messages. Keep handlers nonblocking and cancellation-aware. The Host validates permissions, decisions, and limits. See [the example](../../examples/python/gewu.py) for synthetic data bindings and explicit cancellation. That example needs a deployment that authorizes all listed capabilities. It previews unless a question is supplied.

The stdio subprocess belongs to this client. Use `async with` or `await app.close()` to close stdin and wait for it to exit. No other Host process is stopped. Run the standard-library test suite with `PYTHONPATH=bindings/python python3 -m unittest discover -s bindings/python/tests`. Set `AGENT_KERNEL_HOST` to include real offline Host integration tests.
