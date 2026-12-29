import { createHash } from "node:crypto";

// Cargo links only the decisions each binding uses. Optional
// modules are loaded on first use, never as a side effect of importing a client.
const contracts = [
  "decision_input",
  "decision_length",
  "decision_run",
  "event_sequence",
  "approval_valid",
  "evidence_evaluate",
];
export const policyLayout = {
  host: {
    kernel: {
      crate: "bindings/decisions",
      required: [
        ...contracts,
        "input", "run", "length",
        "context_append",
        "session_source",
        "session_reserve",
        "session_settle",
        "session_continuation",
        "session_receipt",
        "queue_admit",
        "queue_move",
        "queue_cancel",
        "queue_injection",
        "tool_admit",
        "tool_keep_reply",
        "tool_settle",
        "receipt_lease",
        "receipt_retry",
      ],
    },
    memory: { modules: ["memory"], required: ["recall_score", "recall_rank", "recall_length"] },
  },
  node: {
    kernel: {
      crate: "bindings/decisions",
      required: [
        ...contracts,
        "context_append",
        "context_tail",
        "context_summary_batch",
        "pool_poll",
        "pool_mode",
        "pool_stats",
        "pool_can_replace",
        "pool_last_wait_ms",
        "pool_max_idle",
        "pool_drain",
        "resource_access",
        "mcp_readonly",
      ],
    },
    provider: {
      modules: ["provider"],
      required: ["provider_admit", "provider_finish", "provider_fixed"],
    },
    workflow: {
      modules: ["workflow"],
      required: [
        "wf_node", "wf_edge", "wf_build", "wf_order", "wf_source", "wf_iteration",
        "wf_arity", "wf_parent", "wf_load", "wf_start", "wf_state", "wf_approval",
        "wf_decision_revision", "wf_revision", "wf_status", "wf_cancelled", "wf_reason",
        "wf_expire", "wf_cancel", "wf_commit", "wf_settle", "wf_advance",
      ],
    },
  },
};

// The shared ABI is deliberately small. A symbol-only check cannot tell the
// full test crate or a host-only build from a usable client.
export function checkPolicy(name, feature, api) {
  for (const symbol of policyLayout[name][feature].required)
    if (typeof api[symbol] !== "function") throw Error(name + " missing Rust policy export " + symbol);
  if (feature !== "kernel") return;

  function accepts(domain, op) {
    const input = Buffer.from(JSON.stringify([domain, op, null]));
    const at = api.decision_input(input.length);
    if (!at) throw Error("Policy probe allocation failed");
    new Uint8Array(api.memory.buffer, at, input.length).set(input);
    return !!api.decision_run();
  }
  if (accepts("node", "wire") !== (name === "node") ||
      accepts("workspace", "fields") !== (name === "host") ||
      (typeof api.run === "function") !== (name === "host"))
    throw Error("Incorrect Rust policy profile for " + name);
}

// A standard Wasm custom section binds the exact two binaries and their
// order. Each length here is below 128, so it fits a single unsigned LEB byte.
const label = Buffer.from("agent-kernel.pair.v1");
const header = Buffer.from([0, 1 + label.length + 32, label.length, ...label]);
const trailer = header.length + 32;
export function pairPolicies({ node, host }) {
  const digest = createHash("sha256");
  for (const bytes of [node, host]) digest.update(String(bytes.length) + ":").update(bytes);
  const stamp = Buffer.concat([header, digest.digest()]);
  return { node: Buffer.concat([node, stamp]), host: Buffer.concat([host, stamp]) };
}

export function pairedPolicies(node, host) {
  const pair = pairPolicies({ node: node.subarray(0, -trailer), host: host.subarray(0, -trailer) });
  return node.equals(pair.node) && host.equals(pair.host);
}
