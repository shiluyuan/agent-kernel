# Managed Host examples

Use Node 24, the managed client subpath and a compatible prebuilt Host. The examples use the same definitions and synthetic return values as [the Python examples](../python/). From the repository root, after installing the Host, run

```sh
npm install --ignore-scripts --no-save --prefix examples/typescript ./bindings/node
export AGENT_KERNEL_HOST="$PWD/target/debug/agent-kernel-host"
node examples/typescript/hello.mts
```

You can also install a local npm archive offline. Use `AgentApp.load(root, { binary, sha256 })` to verify an explicitly selected binary against your trusted digest. No Worker or provider executable is installed by npm.

With a deployment authorized for the example, use `node examples/typescript/gewu.mts DEPLOYMENT DB` for preview only. Pass a question as the next argument to execute. The configured callbacks return synthetic values. Rejecting a hook is independent of deployment authorization.

Store the session ID, run ID and last processed event sequence. To read after disconnect, reopen the same authorized deployment and database and iterate `app.resume(sessionId, runId).events(after)`. The client never replays an unconfirmed command. Breaking the loop stops observation. Call `await run.cancel(commandId)` for an explicit cancellation request and `await run.result()` for the final receipt. Passing a signal to `start` or `quickstart` requests cancellation on abort.
