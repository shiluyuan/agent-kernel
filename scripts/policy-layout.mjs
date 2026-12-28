// Public packages include only the policies used by that binding. Optional
// modules are loaded on first use, never as a side effect of importing a client.
const contracts = ["event_sequence", "approval_valid", "evidence_evaluate"];
export const policyLayout = {
  host: {
    kernel: { modules: ["context", "contracts", "session"],
      required: [...contracts, "context_append", "session_reserve", "session_continuation", "session_receipt"] },
    memory: { modules: ["memory"], required: ["recall_score", "recall_rank", "recall_length"] },
  },
  node: {
    kernel: { modules: ["context", "contracts", "inventory", "pool"],
      required: [...contracts, "context_append", "pool_poll", "pool_mode", "resource_access", "mcp_readonly"] },
    provider: { modules: ["provider"], required: ["provider_admit", "provider_finish", "provider_fixed"] },
    workflow: { modules: ["workflow"], required: ["wf_build", "wf_advance", "wf_settle"] },
    task: { modules: ["task"], required: ["task_plan", "task_rows", "task_share", "task_balance"] },
  },
};
