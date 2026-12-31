import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

async function call(host, tool) {
  host.bind("session");
  const { AGENT_KERNEL_DSH_PORT: port, AGENT_KERNEL_DSH_TOKEN: token } =
    host.env;
  const response = await fetch(`http://127.0.0.1:${port}/call`, {
    method: "POST",
    headers: { authorization: "Bearer " + token },
    body: JSON.stringify({ callId: "id", tool, input: { word: "hello" } }),
  });
  assert.equal(response.status, 200);
  return response.json();
}

test("DSH loads MCP only for selected server tools", async (t) => {
  const imports = [];
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (
        specifier.endsWith("/dsh-mcp.mjs") ||
        specifier.startsWith("@modelcontextprotocol/")
      )
        imports.push(specifier);
      return next(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  const { openHost } = await import("../bridges/sdk-node/dist/dsh/dsh-host.mjs");
  const local = await openHost(
    { capabilities: ["stream"], callbackTools: [{ name: "echo" }], tools: [] },
    { ask: (_, data) => ({ status: "succeeded", output: data.input.word }) },
  );
  t.after(() => local.close());
  assert.deepEqual(await call(local, "echo"), {
    status: "succeeded",
    output: "hello",
  });
  assert.deepEqual(imports, []);

  const cwd = await mkdtemp(join(tmpdir(), "dsh-mcp-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const trace = join(cwd, "calls");
  const remote = await openHost({
    cwd,
    capabilities: ["stream", "mcp"],
    tools: [{ server: "notes", name: "lookup" }],
    mcpServers: {
      notes: {
        type: "stdio",
        command: process.execPath,
        args: [join(import.meta.dirname, "fixtures/registered-mcp.mjs"), trace],
      },
    },
  });
  t.after(() => remote.close());
  assert.ok(imports.includes("@modelcontextprotocol/client"));
  assert.deepEqual(await call(remote, "lookup"), {
    status: "succeeded",
    output: "host-result-41",
  });
  assert.deepEqual(JSON.parse(await readFile(trace, "utf8")), {
    word: "hello",
  });
});


test("DSH host exposes the real callback span", async (t) => {
  const { openHost } = await import("../bridges/sdk-node/dist/dsh/dsh-host.mjs");
  const events = [];
  const host = await openHost(
    { capabilities: ["stream"], callbackTools: [{ name: "echo" }], tools: [] },
    {
      event: (type, data) => events.push({ type, data }),
      ask: async () => ({ status: "succeeded", output: "ok" }),
    },
  );
  t.after(() => host.close());
  await host.bind("span-session");
  const response = await fetch(`http://127.0.0.1:${host.env.AGENT_KERNEL_DSH_PORT}/call`, {
    method: "POST",
    headers: { authorization: "Bearer " + host.env.AGENT_KERNEL_DSH_TOKEN },
    body: JSON.stringify({ callId: "span-1", tool: "echo", input: { word: "hello" } }),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(events, [
    { type: "tool.started", data: { callId: "span-1", name: "echo", input: { word: "hello" } } },
  ]);
});

test("DSH host closes a failed callback span exactly once", async (t) => {
  const { openHost } = await import("../bridges/sdk-node/dist/dsh/dsh-host.mjs");
  const events = [];
  const host = await openHost(
    { capabilities: ["stream"], callbackTools: [{ name: "echo" }], tools: [] },
    {
      event: (type, data) => events.push({ type, data }),
      ask: async () => { throw Error("denied by test"); },
    },
  );
  t.after(() => host.close());
  await host.bind("failed-session");
  const response = await fetch(`http://127.0.0.1:${host.env.AGENT_KERNEL_DSH_PORT}/call`, {
    method: "POST",
    headers: { authorization: "Bearer " + host.env.AGENT_KERNEL_DSH_TOKEN },
    body: JSON.stringify({ callId: "span-failed", tool: "echo", input: {} }),
  });
  assert.equal(response.status, 400);
  assert.equal(events.filter((event) => event.type === "tool.started").length, 1);
  assert.equal(events.filter((event) => event.type === "tool.completed").length, 1);
  assert.equal(events.at(-1).data.status, "failed");
});

test("DSH claims a call before dispatch, shares matching requests and fences conflicts", async (t) => {
  const { openHost } = await import("../bridges/sdk-node/dist/dsh/dsh-host.mjs");
  const started = Promise.withResolvers();
  const result = Promise.withResolvers();
  const events = [];
  let count = 0;
  const host = await openHost(
    { capabilities: [], tools: [], callbackTools: [{ name: "first" }, { name: "other" }] },
    { event(type) { events.push(type); }, ask() {
      count++;
      started.resolve();
      return result.promise;
    } },
  );
  t.after(() => host.close());
  const route = await host.bind("s");
  const item = { callId: "same", tool: "first", input: { b: 1, a: [2, 3] } };
  const first = route.call(item, false);
  await started.promise;
  const second = route.call({ ...item, input: { a: [2, 3], b: 1 } }, false);
  for (const other of [
    { ...item, tool: "other" }, { ...item, input: { b: 1, a: [3, 2] } },
  ]) await assert.rejects(route.call(other, false), /conflict/);
  assert.equal(count, 1);
  const reply = { status: "cancelled" };
  result.resolve(reply);
  assert.deepEqual(await Promise.all([first, second]), [reply, reply]);
  assert.equal(route.toolStatus("same"), "cancelled");
  assert.deepEqual(await route.call(item, false), reply);
  assert.equal(route.toolStatus("same"), "cancelled");
  assert.deepEqual(events, ["tool.started"]);
  assert.equal(count, 1);
  await route.release();
  await assert.rejects(route.call(item, false));
  const next = await host.bind("s");
  assert.deepEqual(await next.call(item, false), reply);
  assert.equal(count, 2);
});

test("DSH duplicate MCP traffic reaches the actual stdio server only once", async (t) => {
  const { openHost } = await import("../bridges/sdk-node/dist/dsh/dsh-host.mjs");
  const cwd = await mkdtemp(join(tmpdir(), "dsh-replay-"));
  const trace = join(cwd, "calls");
  const host = await openHost({
    cwd, capabilities: ["mcp"], tools: [{ server: "notes", name: "lookup" }],
    mcpServers: { notes: {
      type: "stdio", command: process.execPath,
      args: [join(import.meta.dirname, "fixtures/registered-mcp.mjs"), trace],
    } },
  });
  t.after(async () => { await host.close(); await rm(cwd, { recursive: true, force: true }); });
  await host.bind("s");
  const { AGENT_KERNEL_DSH_PORT: port, AGENT_KERNEL_DSH_TOKEN: token } = host.env;
  const send = (word) => fetch(`http://127.0.0.1:${port}/call`, {
    method: "POST",
    headers: { authorization: "Bearer " + token },
    body: JSON.stringify({ sessionId: "s", callId: "same", tool: "lookup", input: { word } }),
  });
  const responses = await Promise.all([send("hi"), send("hi")]);
  responses.push(await send("hi"));
  for (const response of responses) {
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: "succeeded", output: "host-result-41" });
  }
  assert.equal((await send("other")).status, 400);
  assert.equal((await readFile(trace, "utf8")).trim(), '{"word":"hi"}');
});

test("lost MCP replies and unknown dispositions cannot trigger a blind retry", async () => {
  const { createToolDispatch } = await import("../bridges/sdk-node/dist/dsh/dsh-tools.mjs");
  const events = [];
  let attempts = 0;
  const dispatch = createToolDispatch(
    { event: (kind, data) => events.push([kind, data]) },
    { async invoke(_, input) {
      attempts++;
      if (input.fail) throw Error("PRIVATE");
      return { status: "unknown" };
    } },
  );
  const lost = { callId: "lost", tool: "write", input: { fail: true } };
  await assert.rejects(dispatch.call(lost, true));
  await assert.rejects(dispatch.call(lost, true), /unavailable/);
  const unknown = { callId: "uncertain", tool: "write", input: {} };
  for (let i = 0; i < 2; i++)
    assert.deepEqual(await dispatch.call(unknown, true), { status: "unknown" });
  assert.equal(attempts, 2);
  assert.equal(dispatch.status("lost"), "unknown");
  assert.equal(dispatch.status("uncertain"), "unknown");
  assert.equal(events.filter(([type]) => type === "tool.completed").length, 1);
  assert.equal(events[1][1].status, "unknown");
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE/);
});

test("oversized DSH replies retain a disposition through cancellation without retrying", async () => {
  const { createToolDispatch } = await import("../bridges/sdk-node/dist/dsh/dsh-tools.mjs");
  let count = 0;
  const dispatch = createToolDispatch({
    ask() {
      count++;
      return { status: "denied", output: "x".repeat(8 * 1024 * 1024) };
    },
  });
  const request = { tool: "lookup", callId: "big", input: {} };
  assert.equal((await dispatch.call(request, false)).status, "denied");
  await assert.rejects(dispatch.call(request, false), /unavailable/);
  dispatch.close();
  await assert.rejects(dispatch.call(request, false));
  assert.equal(dispatch.status("big"), "denied");
  assert.equal(count, 1);
});
