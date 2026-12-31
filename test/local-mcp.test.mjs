import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  runReadOnlyMcp,
  openReadOnlyMcp,
  localMcpInputSchema,
} from "../bindings/node/dist/index.mjs";

const sdkDirectory = fileURLToPath(
  new URL("../bridges/sdk-node/", import.meta.url),
);
const fixture = fileURLToPath(
  new URL("./fixtures/local-read.mjs", import.meta.url),
);
const server = (mode = "read") => ({
  command: process.execPath,
  args: [fixture, mode],
  tool: "lookup",
  readOnly: true,
  fields: { word: "string" },
});
const options = { sdkDirectory, input: { word: "报告 v1" } };

test("a read-only stdio export can be probed and called without inheriting app secrets", async (t) => {
  const old = process.env.SHOULD_BE_PRIVATE;
  process.env.SHOULD_BE_PRIVATE = "private";
  t.after(() => {
    if (old === undefined) delete process.env.SHOULD_BE_PRIVATE;
    else process.env.SHOULD_BE_PRIVATE = old;
  });
  assert.deepEqual(await runReadOnlyMcp(server(), { sdkDirectory }), {
    status: "ready",
  });
  assert.deepEqual(await runReadOnlyMcp(server(), options), {
    status: "succeeded",
    output: "found:报告 v1",
  });
  assert.equal(
    localMcpInputSchema(server().fields).additionalProperties,
    false,
  );
});

test("schema, read-only annotations and dispatch authorization are all checked", async () => {
  for (const patch of [
    { command: "node" },
    { tool: undefined },
    { readOnly: false },
    { fields: { word: "date" } },
    { fields: { constructor: "string" } },
    { args: ["invalid\0command"] },
    { args: ["\ud800"] },
    { args: Array(1) },
    { command: "/tmp/\ud800" },
  ])
    await assert.rejects(
      runReadOnlyMcp({ ...server(), ...patch }, options),
      TypeError,
    );
  for (const input of [
    {},
    { word: 5 },
    { word: "test", extra: "x" },
    { word: "x".repeat(2049) },
    { word: "😃".repeat(1025) },
    { word: "\ud800" },
  ])
    await assert.rejects(
      runReadOnlyMcp(server(), { sdkDirectory, input }),
      TypeError,
    );
  await assert.rejects(
    runReadOnlyMcp(
      { ...server(), fields: { word: "integer" } },
      { sdkDirectory },
    ),
    /read-only/,
  );
  await assert.rejects(runReadOnlyMcp(server("write"), options), /read-only/);
  await assert.rejects(
    runReadOnlyMcp(server("no-tools"), options),
    /advertise tools/,
  );
  await assert.rejects(
    runReadOnlyMcp(server(), { ...options, authorize: false }),
    TypeError,
  );
  await assert.rejects(
    runReadOnlyMcp(server(), { ...options, authorize: async () => false }),
    /revoked/,
  );
  await assert.rejects(runReadOnlyMcp(server("cycle"), options), /cursor/);
  await assert.rejects(
    runReadOnlyMcp(server("oversize"), options),
    /too large/,
  );
});

test("cancellation is honored before connection, at dispatch and during stalled requests", async () => {
  await assert.rejects(
    runReadOnlyMcp(server(), { ...options, signal: AbortSignal.abort() }),
    { name: "AbortError" },
  );
  const controller = new AbortController();
  await assert.rejects(
    runReadOnlyMcp(server(), {
      ...options,
      signal: controller.signal,
      authorize: async () => {
        controller.abort();
        return true;
      },
    }),
    { name: "AbortError" },
  );
  const start = Date.now();
  await assert.rejects(
    runReadOnlyMcp(server("hang"), { ...options, timeoutMs: 700 }),
  );
  assert.ok(Date.now() - start < 7000);
});

test("a duplicated export or excessive pagination fails before authorization", async () => {
  for (const mode of ["duplicate", "many"]) {
    let checked = false;
    await assert.rejects(
      runReadOnlyMcp(server(mode), {
        ...options,
        authorize: async () => (checked = true),
      }),
      mode === "duplicate" ? /Duplicate/ : /cursor/,
    );
    assert.equal(checked, false);
  }
});

test("MCP checks the encoded byte boundary and malformed structured output", async () => {
  const read = (word) =>
    runReadOnlyMcp(server("boundary"), { sdkDirectory, input: { word } });
  const { output } = await read("ab");
  assert.equal(Buffer.byteLength(JSON.stringify(output)), 65536);
  await assert.rejects(read("abc"), /too large/);
  await assert.rejects(
    runReadOnlyMcp(server("invalid"), options),
    /Invalid MCP result/,
  );
});

test(
  "timeouts and cancellation release stdio and never dispatch a late grant",
  { timeout: 10000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "kernel-audit-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const log = join(dir, "activity");
    const monitored = (mode) => {
      const policy = server(mode);
      policy.args.push(log);
      return policy;
    };
    let grant;
    const blocked = new Promise((resolve) => {
      grant = resolve;
    });
    const controller = new AbortController();
    let checks = 0;
    await Promise.all([
      assert.rejects(
        runReadOnlyMcp(monitored("init-hang"), { ...options, timeoutMs: 1500 }),
        { name: "TimeoutError" },
      ),
      assert.rejects(
        runReadOnlyMcp(monitored("read"), {
          ...options,
          timeoutMs: 1500,
          authorize: () => {
            checks++;
            return blocked;
          },
        }),
        { name: "TimeoutError" },
      ),
      assert.rejects(
        runReadOnlyMcp(monitored("read"), {
          ...options,
          signal: controller.signal,
          authorize: () => {
            checks++;
            controller.abort();
            return blocked;
          },
        }),
        { name: "AbortError" },
      ),
      ...["ABC", "XYZ"].map(async (word) => {
        const policy = monitored("read");
        const input = { word };
        const pending = runReadOnlyMcp(policy, { sdkDirectory, input });
        input.word = "mutated";
        policy.args[1] = "write";
        policy.fields.word = "number";
        assert.equal((await pending).output, "found:" + word);
      }),
    ]);
    grant(true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(checks, 2);
    const entries = (await readFile(log, "utf8"))
      .trim()
      .split("\n")
      .map((s) => JSON.parse(s));
    assert.equal(entries.filter((e) => e.called).length, 2);
    const children = entries.filter((e) => e.cwd);
    assert.equal(new Set(children.map((e) => e.cwd)).size, 5);
    for (const { cwd, pid } of children) {
      await assert.rejects(readdir(cwd), { code: "ENOENT" });
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    }
  },
);

test("managed sessions reuse a verified process, gate dispatch and clean up", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "kernel-session-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const log = join(dir, "activity");
  const policy = server();
  policy.args.push(log);
  const session = await openReadOnlyMcp(policy, { sdkDirectory });
  t.after(() => session.close());
  policy.fields.word = "number";
  assert.deepEqual(await session.listTools(), ["lookup"]);
  await assert.rejects(session.call({ word: 3 }), TypeError);
  await assert.rejects(session.call(), { name: "TypeError", message: "Missing MCP arguments" });
  await assert.rejects(session.call(options.input, { authorize: true }), TypeError);
  await assert.rejects(
    session.call(options.input, { authorize: async () => false }),
    /revoked/,
  );
  for (const word of ["a", "b"]) {
    assert.equal((await session.call({ word })).output, "found:" + word);
  }
  const lines = (await readFile(log, "utf8"))
    .trim()
    .split("\n")
    .map((s) => JSON.parse(s));
  assert.equal(lines.length, 3);
  assert.equal(lines.filter((item) => item.called).length, 2);
  assert.equal(session.connected, true);
  await Promise.all([session.close(), session.close()]);
  assert.equal(session.connected, false);
  await assert.rejects(session.call(options.input));
  await assert.rejects(readdir(lines[0].cwd), { code: "ENOENT" });
  assert.throws(() => process.kill(lines[0].pid, 0), { code: "ESRCH" });
  await assert.rejects(
    openReadOnlyMcp(server("write"), { sdkDirectory }),
    /read-only/,
  );
});

test("managed sessions detect changed exports and close during a pending authorization", async (t) => {
  const local = await openReadOnlyMcp(server("changed"), { sdkDirectory });
  t.after(() => local.close());
  await local.call(options.input);
  await assert.rejects(local.listTools(), /read-only/);
  let dispatch = false;
  await assert.rejects(
    local.call(options.input, { authorize: async () => (dispatch = true) }),
    /read-only/,
  );
  assert.equal(dispatch, false);
  const normal = await openReadOnlyMcp(server(), { sdkDirectory });
  t.after(() => normal.close());
  const waiting = Promise.withResolvers();
  const authorization = Promise.withResolvers();
  const pending = assert.rejects(
    normal.call(options.input, {
      authorize: () => {
        waiting.resolve();
        return authorization.promise;
      },
    }),
    { name: "AbortError" },
  );
  await waiting.promise;
  await normal.close();
  authorization.resolve(true);
  await pending;
});

test("MCP returns the validated JSON snapshot and ignores unselected blocks", async () => {
  const { dataOnly } = await import("../bindings/node/dist/local-mcp/policy.mjs");
  const content = [{ get type() { throw Error("unselected content"); } }];
  const structuredContent = { rows: [{ word: "报告" }] };
  const result = dataOnly({ structuredContent, content });
  structuredContent.rows[0].word = "changed";
  assert.deepEqual(result, { status: "succeeded", output: { rows: [{ word: "报告" }] } });
  assert.throws(() => dataOnly({ isError: true, content }), /MCP call failed/);
  assert.throws(() => dataOnly({ content: [{ type: "image" }] }), /Unsupported MCP result/);
  assert.throws(() => dataOnly({ structuredContent: { n: Infinity } }), /Invalid MCP result/);
  assert.throws(() => dataOnly({ structuredContent: { ["\ud800"]: 1 } }), /Invalid MCP result/);
});
