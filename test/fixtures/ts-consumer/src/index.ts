import * as client from '@shiluyuan/agent-kernel-client';
import * as clientClient from '@shiluyuan/agent-kernel-client/client';
import * as clientCore from '@shiluyuan/agent-kernel-client/core';
import * as clientServer from '@shiluyuan/agent-kernel-client/server';
import * as clientSupervisor from '@shiluyuan/agent-kernel-client/runtime-supervisor';
import * as clientProvider from '@shiluyuan/agent-kernel-client/provider';
import * as clientWorkflow from '@shiluyuan/agent-kernel-client/workflow';
import * as clientTelemetry from '@shiluyuan/agent-kernel-client/telemetry';
import * as clientContext from '@shiluyuan/agent-kernel-client/context';
import * as clientMcp from '@shiluyuan/agent-kernel-client/local-mcp';
import * as clientTaskContext from '@shiluyuan/agent-kernel-client/task-context';
import * as clientEvidence from '@shiluyuan/agent-kernel-client/evidence-gates';
import * as clientSummary from '@shiluyuan/agent-kernel-client/public-summary';
import * as clientManaged from '@shiluyuan/agent-kernel-client/managed';
import * as clientRegistry from '@shiluyuan/agent-kernel-client/run-registry';
import * as clientRecorder from '@shiluyuan/agent-kernel-client/process-recorder';
import * as host from '@shiluyuan/agent-host';
import * as hostCore from '@shiluyuan/agent-host/core';
import * as hostStore from '@shiluyuan/agent-host/store';
import * as hostRecall from '@shiluyuan/agent-host/recall';
import * as hostGoSession from '@shiluyuan/agent-host/go-session';
import * as hostTurns from '@shiluyuan/agent-host/agent-turns';
import * as hostMemory from '@shiluyuan/agent-host/memory-bank';
import * as hostPreferences from '@shiluyuan/agent-host/preferences';
import * as hostSingleAgent from '@shiluyuan/agent-host/single-agent';
import * as hostSupervisor from '@shiluyuan/agent-host/supervisor';
import * as hostWorkspace from '@shiluyuan/agent-host/workspace-context';

// Keep every public entry in a strict consumer compilation. The values are
// intentionally unused at runtime because this file is a declaration check.
export const publicEntries = [
  client,
  clientClient,
  clientCore,
  clientServer,
  clientSupervisor,
  clientProvider,
  clientWorkflow,
  clientTelemetry,
  clientContext,
  clientMcp,
  clientTaskContext,
  clientEvidence,
  clientSummary,
  clientManaged,
  clientRegistry,
  clientRecorder,
  host,
  hostCore,
  hostStore,
  hostRecall,
  hostGoSession,
  hostTurns,
  hostMemory,
  hostPreferences,
  hostSingleAgent,
  hostSupervisor,
  hostWorkspace,
] as const;
