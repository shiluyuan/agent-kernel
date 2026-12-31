const entries = [
  '@shiluyuan/agent-kernel-client',
  '@shiluyuan/agent-kernel-client/client',
  '@shiluyuan/agent-kernel-client/core',
  '@shiluyuan/agent-kernel-client/server',
  '@shiluyuan/agent-kernel-client/runtime-supervisor',
  '@shiluyuan/agent-kernel-client/provider',
  '@shiluyuan/agent-kernel-client/workflow',
  '@shiluyuan/agent-kernel-client/telemetry',
  '@shiluyuan/agent-kernel-client/context',
  '@shiluyuan/agent-kernel-client/local-mcp',
  '@shiluyuan/agent-kernel-client/task-context',
  '@shiluyuan/agent-kernel-client/evidence-gates',
  '@shiluyuan/agent-kernel-client/public-summary',
  '@shiluyuan/agent-kernel-client/managed',
  '@shiluyuan/agent-kernel-client/run-registry',
  '@shiluyuan/agent-kernel-client/process-recorder',
  '@shiluyuan/agent-host',
  '@shiluyuan/agent-host/core',
  '@shiluyuan/agent-host/store',
  '@shiluyuan/agent-host/recall',
  '@shiluyuan/agent-host/go-session',
  '@shiluyuan/agent-host/agent-turns',
  '@shiluyuan/agent-host/memory-bank',
  '@shiluyuan/agent-host/preferences',
  '@shiluyuan/agent-host/single-agent',
  '@shiluyuan/agent-host/supervisor',
  '@shiluyuan/agent-host/workspace-context',
];

for (const entry of entries) {
  const module = await import(entry);
  if (!module || typeof module !== 'object') throw new Error(`Invalid module ${entry}`);
}

console.log(`consumer runtime imports passed (${entries.length})`);
