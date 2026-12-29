import { wire } from "../runtime-connection.mjs";
import { interruptible } from "../host-callback.mjs";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { dataOnly, parameters, prepareCall, verifyExport } from "./policy.mjs";
export { localMcpInputSchema } from "./policy.mjs";

function deadline(timeoutMs, caller) {
  const timer = AbortSignal.timeout(timeoutMs);
  return caller ? AbortSignal.any([caller, timer]) : timer;
}

// Only the operator's policy can select executable, arguments and export.
async function connect(policy, options, managed) {
  const { sdkDirectory, timeoutMs = 10000, signal: caller } = options;
  const initial = managed ? {} : { input: options.input, authorize: options.authorize };
  const { command, argv, tool, approved, params } = prepareCall(policy, { sdkDirectory, timeoutMs, ...initial });
  const signal = deadline(timeoutMs, caller);
  signal.throwIfAborted();
  const require = createRequire(join(sdkDirectory, "package.json"));
  const { Client } = require("@modelcontextprotocol/client");
  const { StdioClientTransport } = require("@modelcontextprotocol/client/stdio");
  const settings = wire().mcp;
  const client = new Client(...structuredClone(settings.client));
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
  function close() {
    if (!closing) {
      closing = Promise.resolve().then(() => client.close())
        .finally(() => rm(cwd, { recursive: true, force: true }));
      lifetime.abort();
    }
    return closing;
  }
  // Unexpected exit must also release the private working directory.
  client.onclose = () => void close().catch(() => {});
  try {
    signal.throwIfAborted();
    const transport = new LocalTransport({
      ...settings.transport, command, args: argv, cwd, env: { ...settings.environment, HOME: cwd },
    });
    await client.connect(transport, { signal });
    const result = await invoke(params, initial.authorize, signal);
    if (!managed) {
      await close();
      signal.throwIfAborted();
      return result;
    }
  } catch (error) {
    await close();
    signal.throwIfAborted();
    throw error;
  }

  async function invoke(params, authorize, caller) {
    const current = AbortSignal.any([caller, lifetime.signal]);
    try {
      current.throwIfAborted();
      // Re-list before every dispatch; a long-lived provider can change exports.
      const toolDefinition = await verifyExport(client, tool, approved, current);
      current.throwIfAborted();
      if (params === undefined) return { status: "ready" };
      if (authorize && await interruptible(current, authorize) !== true)
        throw Error("MCP authorization revoked");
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
  }

  return {
    get connected() { return !lifetime.signal.aborted; },
    close,
    async listTools({ signal } = {}) {
      await invoke(undefined, undefined, deadline(timeoutMs, signal));
      return [tool];
    },
    async call(input, { signal, authorize } = {}) {
      if (input === undefined) throw TypeError("Missing MCP arguments");
      if (authorize !== undefined && typeof authorize !== "function")
        throw TypeError("Invalid local MCP policy");
      return invoke(parameters(approved, input), authorize, deadline(timeoutMs, signal));
    },
  };
}

export const runReadOnlyMcp = (policy, options) => connect(policy, options, false);

// Trusted operator-owned stdio only. A readOnlyHint cannot sandbox an executable.
export const openReadOnlyMcp = (policy, options) => connect(policy, options, true);
