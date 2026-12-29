// The common module is built by Cargo. Optional
// modules are loaded on first use, never as a side effect of importing a client.
const contracts = [
  "decision_input",
  "decision_length",
  "decision_run",
  "input",
  "run",
  "length",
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
    workflow: { modules: ["workflow"], required: ["wf_build", "wf_advance", "wf_settle"] },
    task: { modules: ["task"], required: ["task_plan", "task_rows", "task_share", "task_balance"] },
  },
};
