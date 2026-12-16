import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { dataOnly, prepareCall, verifyExport } from "./policy.mjs";
export { localMcpInputSchema } from "./policy.mjs";

async function checkGrant(authorize, signal) {
  let stop;
  const cancelled = new Promise((_, reject) => {
    stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
  });
  try {
    const allowed = await Promise.race([
      Promise.resolve().then(() => {
        signal.throwIfAborted();
        return authorize();
      }),
      cancelled,
    ]);
    if (allowed !== true) throw Error("MCP authorization revoked");
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

function deadline(timeoutMs, caller) {
  const timer = AbortSignal.timeout(timeoutMs);
  return caller ? AbortSignal.any([caller, timer]) : timer;
}

// Only the operator's policy can select executable, arguments and export.
async function connect(
  { command, argv, tool, approved },
  sdkDirectory,
  signal,
) {
  signal.throwIfAborted();
  const require = createRequire(join(sdkDirectory, "package.json"));
  const { Client } = require("@modelcontextprotocol/client");
  const {
    StdioClientTransport,
  } = require("@modelcontextprotocol/client/stdio");
  const client = new Client(
    { name: "agent-kernel", version: "1" },
    { versionNegotiation: { mode: "legacy" } },
  );
  // A failed SDK handshake can start closing the transport before rejecting.
  // Share its shutdown promise so removing the cwd always waits for close.
  class LocalTransport extends StdioClientTransport {
    #closing;
    close() {
      return (this.#closing ??= super.close());
    }
  }
  const lifetime = new AbortController();
  const cwd = await mkdtemp(join(tmpdir(), "kernel-mcp-"));
  let closing;
  const close = () => {
    lifetime.abort();
    return (closing ??= client
      .close()
      .finally(() => rm(cwd, { recursive: true, force: true })));
  };
  // Unexpected exit must also release the private working directory.
  client.onclose = () => void close().catch(() => {});
  try {
    signal.throwIfAborted();
    const transport = new LocalTransport({
      command,
      args: argv,
      cwd,
      stderr: "ignore",
      maxBufferSize: 512 * 1024,
      env: {
        HOME: cwd,
        PATH: "/usr/bin:/bin",
        LOGNAME: "",
        USER: "",
        SHELL: "",
        TERM: "dumb",
      },
    });
    await client.connect(transport, { signal });
  } catch (error) {
    await close();
    signal.throwIfAborted();
    throw error;
  }

  return {
    close,
    get connected() {
      return !lifetime.signal.aborted;
    },
    async invoke(params, authorize, caller) {
      const current = AbortSignal.any([caller, lifetime.signal]);
      try {
        current.throwIfAborted();
        // Re-list before every dispatch; a long-lived provider can change exports.
        const toolDefinition = await verifyExport(
          client,
          tool,
          approved,
          current,
        );
        current.throwIfAborted();
        if (params === undefined) return { status: "ready" };
        if (authorize) await checkGrant(authorize, current);
        current.throwIfAborted();
        const reply = await client.callTool(
          { name: tool, arguments: params },
          { signal: current, toolDefinition },
        );
        current.throwIfAborted();
        return dataOnly(reply);
      } catch (error) {
        current.throwIfAborted();
        throw error;
      }
    },
  };
}

export async function runReadOnlyMcp(policy, options) {
  const {
    sdkDirectory,
    timeoutMs = 10000,
    signal: caller,
    authorize,
  } = options;
  const prepared = prepareCall(policy, { ...options, timeoutMs });
  const signal = deadline(timeoutMs, caller);
  const session = await connect(prepared, sdkDirectory, signal);
  let result;
  try {
    result = await session.invoke(prepared.params, authorize, signal);
  } finally {
    await session.close();
  }
  signal.throwIfAborted();
  return result;
}

// For trusted operator-owned stdio providers only. A readOnlyHint verifies
// the expected declaration; it does not sandbox an arbitrary executable.
export async function openReadOnlyMcp(
  policy,
  { sdkDirectory, timeoutMs = 10000, signal },
) {
  const prepared = prepareCall(policy, { sdkDirectory, timeoutMs });
  const snapshot = {
    command: prepared.command,
    args: prepared.argv,
    fields: prepared.approved,
    tool: prepared.tool,
    readOnly: true,
  };
  const startup = deadline(timeoutMs, signal);
  const session = await connect(prepared, sdkDirectory, startup);
  try {
    await session.invoke(undefined, undefined, startup);
  } catch (error) {
    await session.close();
    throw error;
  }
  return {
    get connected() {
      return session.connected;
    },
    close: session.close,
    async listTools({ signal } = {}) {
      await session.invoke(undefined, undefined, deadline(timeoutMs, signal));
      return [prepared.tool];
    },
    async call(input, { signal, authorize } = {}) {
      if (input === undefined) throw TypeError("Missing MCP arguments");
      const { params } = prepareCall(snapshot, {
        sdkDirectory,
        timeoutMs,
        input,
        authorize,
      });
      return session.invoke(params, authorize, deadline(timeoutMs, signal));
    },
  };
}
