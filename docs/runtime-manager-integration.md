# Runtime Manager 接入约定

固定身份和配置的服务可以直接使用 [Rust 常驻调度](kernel-server.md)。本页介绍的 Node Manager 仍可用于按会话选择不同的服务端配置。

Runtime Manager 是产品服务和 Agent Kernel Host 之间的编排层。它负责把可信的产品路由转换成稳定的 `RuntimeProfile`，把执行交给 Host，把可复用的进程交给 Runtime Pool，再把健康、配额和关闭状态交给服务运维层。

Rust Worker 仍然负责协议、事件顺序、原生子进程和清理。Runtime Manager 不会把 Kernel 改成 Python，也不替代 Rust Worker。它只在 Node.js 服务边界沉淀跨产品重复的生命周期和接入规则。

## 边界

| 层 | 负责内容 | 不应负责内容 |
| --- | --- | --- |
| MRI、Loom、Ark 适配器 | 认证、产品对象到 `RuntimeProfile` 的映射、业务工具授权 | 生成原生会话 ID、拼接用户环境变量、直接管理子进程 |
| Runtime Manager | 运行时路由、池接入、Host 生命周期、健康和配额观测 | 修改用户输入、重放工具副作用、绕过 Store 租约 |
| Agent Host | 持久化事实和公共事件、请求去重、审批、取消、SSE 重放 | 决定产品登录态或工作区权限 |
| Runtime Pool | 进程启动、复用、排队、退役和最终退出确认 | 业务级重试、跨实例全局配额 |
| Rust Worker | stdio 帧、事件 ACK、引擎 bridge、进程组回收 | 识别产品用户或返回业务数据库结果 |

建议每个服务进程创建一个 Manager，并让同一进程内的 Host 共享同一个 Pool。产品对象只通过服务端查表得到路由，浏览器提交的字段不能直接覆盖这些路由字段。

## 一次执行的生命周期

```mermaid
sequenceDiagram
    participant P as Product adapter
    participant M as Runtime Manager
    participant H as Agent Host
    participant R as Runtime Pool
    participant W as Rust Worker
    P->>M: trusted profile and input
    M->>H: scoped start
    H->>R: runtime admission
    R->>W: open or reuse lane
    W-->>H: events and terminal
    H-->>M: durable status
    M-->>P: public projection
```

每次执行都要携带 `ownerId`、`sessionId`、`workspaceRef`、`policyRef`、`backend` 和服务端的 `revision`。`input`、`runId`、`executionId`、`nativeSessionId`、历史和附件不属于 profile。权限、模型、工具、工作区或凭据发生变化时创建新的 `revision`，不要修改已发出的 profile。

## 三个产品的 profile

下面的示例只描述稳定路由。模型名称、可执行文件、凭据和工作区绝对路径都由服务端配置提供。

### MRI 数据 Agent

MRI 路由通常按租户和数据项目隔离。读体数据、生成派生结果和写回数据库应由独立的宿主工具完成，不能把 DICOM 或 NIfTI 路径放进模型输入以外的浏览器字段。

```js
const profile = createRuntimeProfile({
  ownerId: `mri-tenant:${tenantId}`,
  actorId: `mri-service:${serviceAccount}`,
  revision: policy.revision,
  backend: "dsh",
  sessionId: `mri-project:${projectId}`,
  workspaceRef: policy.workspaceRef,
  policyRef: policy.policyRef,
  model: policy.model,
  requiredCapabilities: ["stream", "callback-tools"],
  tools: [
    { name: "read_volume", transport: "callback" },
    { name: "write_annotation", transport: "callback" },
  ],
});
```

`write_annotation` 必须使用幂等的业务操作 ID。取消执行不会撤销已经提交的写入，业务 Store 需要保留回执并支持对账。

### Loom 任务工作台

Loom 的当前轮追加和重试由 Host 的 `clientRequestId`、原生 turn 标识和执行租约共同约束。追加消息进入队列后，只有收到真实引擎回执才能标为已送达。

```js
const profile = createRuntimeProfile({
  ownerId: `loom-team:${teamId}`,
  actorId: `loom-user:${userId}`,
  revision: deployment.revision,
  backend: "codex",
  agentRef: deployment.agentRef,
  sessionId: `loom-task:${taskId}`,
  workspaceRef: deployment.workspaceRef,
  policyRef: deployment.policyRef,
  model: deployment.model,
  skills: deployment.skills,
  requiredCapabilities: ["stream", "steer"],
});
```

同一 task 的下一轮可以使用 `profile.forSession(sessionId)` 保持同一授权路由。切换工作区、技能或策略时必须生成新的 revision，并等待旧路由排空。

### Ark 聊天 Bot

Ark 的聊天执行和后台任务是两类业务对象。聊天执行使用当前 Bot 的 session，后台任务由 Ark 自己的 scheduler 管理。Runtime Manager 只负责聊天执行的租约和引擎资源，不把后台任务伪装成同一轮对话。

```js
const profile = createRuntimeProfile({
  ownerId: `ark-workspace:${workspaceId}`,
  actorId: `ark-user:${userId}`,
  revision: bot.policyRevision,
  backend: "dsh",
  botRef: bot.id,
  agentRef: bot.agentRef,
  sessionId: `ark-conversation:${conversationId}`,
  workspaceRef: bot.workspaceRef,
  policyRef: bot.policyRef,
  model: bot.model,
  extensions: bot.extensions,
  extensionRevision: bot.extensionRevision,
  requiredCapabilities: ["stream", "callback-tools"],
  tools: [{ name: "create_background_task", transport: "callback" }],
});
```

工具创建后台任务后要先保存任务的幂等键和聊天卡片，再向模型返回工具结果。重复的原生 call ID 只能得到一个业务任务。

## 工具、MCP 和技能的快速接入

三类能力共用同一个 `RuntimeProfile`，授权来源保持分离。产品请求只选择服务端已经登记的名字，工具定义、MCP 地址、进程参数、凭据和技能文件路径都留在 Kernel 配置或扩展注册表中。

```js
const profile = createRuntimeProfile({
  ownerId: `agent:${agentId}`,
  actorId: `user:${userId}`,
  revision: policy.revision,
  backend: "dsh",
  sessionId: `conversation:${conversationId}`,
  workspaceRef: "project",
  policyRef: "analysis",
  model: policy.model,
  requiredCapabilities: ["stream", "callback-tools", "mcp", "skills"],
  skills: ["review"],
  tools: [
    { name: "create_task", transport: "callback" },
    { name: "read_note", transport: "mcp" },
  ],
});

const lease = await manager.open({
  profile,
  commitEvent,
  invokeTool: async (request, signal) => {
    // Recheck authorization and use request.operationId as the idempotency key.
    return taskService.create(request.input, { operationId: request.operationId, signal });
  },
});
```

对应的受信 `policyRef` 可以这样登记能力。示例中的 MCP 命令、工具 schema 和技能路径由部署服务生成，浏览器不能覆盖这些字段。

```json
{
  "backends": ["dsh"],
  "workspaces": ["project"],
  "capabilities": ["stream", "callback-tools", "mcp", "skills"],
  "tools": {
    "create_task": {
      "description": "Create one background task",
      "inputSchema": { "type": "object", "additionalProperties": true }
    },
    "read_note": {
      "description": "Read an approved note",
      "mcpServer": "notes",
      "inputSchema": {
        "type": "object",
        "properties": { "id": { "type": "string" } },
        "required": ["id"],
        "additionalProperties": false
      }
    }
  },
  "mcpServers": {
    "notes": {
      "type": "stdio",
      "command": "/srv/agent/bin/notes-mcp",
      "args": ["--policy", "analysis"]
    }
  },
  "skills": {
    "review": "/srv/agent/skills/review/SKILL.md"
  }
}
```

`callback` 工具经过 Host 的 `invokeTool`，适合写入任务、审批和业务数据库。`mcp` 工具由 Kernel 按受信策略连接 MCP server，工具调用仍通过事件回到 Host。`skills` 只允许策略中登记的规范 `SKILL.md`，模型能力选择不能改变文件路径。需要动态管理时，使用 `listExtensions` 和 `applyExtension`，并把返回的 registry revision 放进 `RuntimeProfile.extensionRevision`。这样 Ark、Loom 和 MRI 只需更换 profile 映射和业务回调，就能复用同一套 Agent 接入流程。

## Pool 和 Host 的组合

Runtime Pool 在服务启动时创建一次。Host 在每次接单时将租约身份和取消信号传给 `createKernelClient`。下面的组合沿用现有 Node API，Manager 可以把它封装成产品无关的 `openService`。

```js
const runtimePool = createRuntimePool({
  modes: { codex: "shared", dsh: "shared", claude: "session" },
  maxWorkers: 8,
  maxActive: 8,
  maxPerOwner: 4,
  maxPerRuntime: 4,
  maxPending: 64,
  waitMs: 15_000,
  idleMs: 60_000,
  maxUses: 256,
});

const host = await createAgentHost({
  store,
  createClient: createKernelClient,
  configure: async (scope) => {
    const route = await authorizeServerSide(scope);
    if (!route) return null;
    return {
      clientOptions: { binary, config, runtimePool },
      execution: route.execution,
      resume: route.resume,
      resumeRevision: route.revision,
    };
  },
});
```

`createAgentHost` 会限制同一 session 的并行执行、保存事实和终态。直接使用 `createKernelClient` 时，服务必须自行完成这些保护，并且在 finally 中关闭 client。

需要统一管理 MRI、Loom 和 Ark 的直接执行时，使用 Node Client 导出的 `createRuntimeManager`。Manager 会在异步路由解析开始前占用 owner 和 session，阻止同一 session 的并发 open。`routeForProfile` 只能读取服务端 profile，并返回可信的 `binary`、`config` 和环境白名单。

```js
import { randomUUID } from "node:crypto";
import { createRuntimeManager } from "@shiluyuan/agent-kernel-client";

const manager = createRuntimeManager({
  runtimePool,
  binary,
  config,
  maxSessions: 1024,
  routeForProfile: async (profile) => resolveBackendRoute(profile),
  // 传入外部 Pool 时默认不拥有它
});

const lease = await manager.open({
  profile,
  commitEvent,
  invokeTool,
  runtimeSignal,
});
try {
  await lease.client.start({
    ...profile.runtimeSpec,
    input,
    runId: randomUUID(),
    executionId: randomUUID(),
    epoch: "1",
  });
  await lease.completion;
} finally {
  await lease.close();
}

const health = manager.stats();
await manager.close();
```

## 在同一对话中切换模型、Harness 和思考强度

模型供应商和 Harness 是两个独立的选择维度。`RuntimeProfile.backend` 选择协议 Harness，例如 `codex`、`claude` 或 `dsh`。`RuntimeProfile.model` 和 `RuntimeProfile.reasoningEffort` 描述模型路由，由部署侧的模型网关映射到 OpenAI、Anthropic、DeepSeek 或 LiteLLM。Kernel 不把某个模型名绑定到某个 Harness。

一轮结束后，用 Manager 的 `continue` 更换模型、Harness 或思考强度。旧客户端在预检期间保持可用。预检分三步。

1. 校验历史和取消信号，复制启动参数，解析一次目标路由，检查配置文件和会话范围。
2. 用目标二进制和目标配置启动短时 Rust 控制进程，调用 `run.preview` 检查同一份启动参数。它不占用池中执行名额，不启动模型、引擎或工具，也不产生执行事件。目标策略拒绝时返回 `RUNTIME_PREVIEW_REJECTED` 和可公开的 `reason`。
3. 再次核对配置摘要，在 Rust 调度器内只读检查归还旧租约后能否立即接单或排队。队满时返回 `RUNTIME_BUSY` 和 `reason: "overflow"`，不改动进程、队列或统计。

预检失败或取消时仍可使用旧客户端。关闭 Manager 会中止等待路由解析。回调应遵守 `runtimeSignal`，及时释放自己占用的资源。控制进程受客户端请求和关闭超时限制。

预检通过后，Manager 保留会话名额，关闭旧客户端，再用持久化历史打开新客户端并调用 `start`。预检不预留调度容量，实际准入会再次检查。并发竞争、排队超时、配置替换和引擎启动失败仍可能发生，此时旧客户端已经关闭。生产部署应保持每个 revision 的文件不可变。新的 execution 必须生成新的 `executionId`、`runId` 和 `epoch`。Manager 拒绝跨 Harness 传递 `nativeSessionId`。

```js
const nextProfile = createRuntimeProfile({
  ...profileInput,
  backend: "codex",
  model: "gpt-5.6-luna",
  reasoningEffort: "high",
});

const next = await manager.continue(lease, {
  profile: nextProfile,
  history: conversationStore.messages(conversationId),
  start: {
    executionId: randomUUID(),
    epoch: String(nextEpoch),
    runId: randomUUID(),
    input: "继续完成刚才的分析",
    requiredCapabilities: ["stream"],
  },
});
await next.completion;
await next.close();
```

`continue` 要求新 profile 保持相同的 `ownerId`、`actorId` 和 `sessionId`。变更、添加或移除 `actorId` 会在关闭旧会话前返回 `RUNTIME_CONTINUATION_SCOPE`。切换操作者时须重新授权历史和宿主回调，然后单独 `open`。历史必须来自受信的对话 Store，并且只包含 `user` 和 `assistant` 消息。需要保留工具调用、审批、文件差异和产物引用时，可以传入结构化 `transcript`，由 Runtime Manager 转换成可移植历史。工具事实只会被重放为上下文，不会重新执行副作用。详细字段和限制见[跨 Harness 的可移植工具历史](portable-transcript.md)。这样切换模型时保留的是对话事实，切换 Harness 时不会泄漏上一套引擎的 native 状态。

省略 `runtimePool` 时 Manager 会创建并拥有一个池，`manager.close()` 会等待打开中的 route、关闭所有 lease、再关闭池。传入外部 Pool 时由应用决定池的最后关闭时机，也可显式设置 `ownsPool: true`。Manager 的 `sessions` 和 `opening` 是本进程视图，不能代替多实例全局配额。

模型网关和工具回调需要按 lane 保持独立上下文时，再为稳定 profile 创建 `createRouteMultiplexer`。它按 session 和 execution lease 隔离回调，profile revision 旋转会使旧 lane 进入 stale 并停止新请求。Manager 负责进程租约，Route Multiplexer 负责进程内的模型与工具路由，两者不应把浏览器字段直接变成凭据或环境变量。

## 健康、配额和关闭

Manager 的健康检查至少需要同时返回 Host 和 Pool 的状态。只看到 worker 数量不能代表执行健康。

| 检查 | 必须观察的结果 | 处理建议 |
| --- | --- | --- |
| admission | `RUNTIME_BUSY`、`RUNTIME_CANCELLED`、`RUNTIME_CLOSED` | 内置池用 `error.reason` 区分队满 `overflow` 和超时 `timeout`，通过 `error.waitMs` 和 [`manager.stats().pool.queue`](runtime-pool.md#配额故障和关闭) 查看等待耗时。不要自动重放输入 |
| pool | `active`、`pending`、`workers`、`launched`、`reused` | 和产品 owner、backend 维度的限流指标合并 |
| worker | `engine`、`mode`、`active`、`uses`、`retiring` | 退役 worker 停止接新执行，等待在途 lane 排空 |
| cleanup | `run.closed.cleanup` 和 `unconfirmedExits` | `unconfirmedExits` 增长时暂停该 worker 的新分配并对账 |
| host | `drain()` 的 `active`、`starting` | 先停止入口，再等待归零，最后关闭 Pool 和 Store |

关闭顺序固定为下面的步骤。

1. 停止 HTTP 或消息队列入口，禁止新的 `Host.start`。
2. 调用 `host.drain()`，等待在途执行完成或按业务策略取消。
3. 调用 `host.close()`，使执行终态和租约持久化完成。
4. 调用 `runtimePool.close()`，拒绝等待项并等待 worker 退出确认。
5. 最后关闭应用拥有的 Store 和其他外部连接。

多个 Host 共用一个 Pool 时，只有最后一个 Host 关闭后才能释放 Pool。跨实例部署还需要在业务层维护全局配额，并把取消和审批路由到执行所在实例。

## 联合验收矩阵

| 场景 | MRI | Loom | Ark | 通过条件 |
| --- | --- | --- | --- | --- |
| 两个 session 并行 | 读体项目 A、B | 两个 task | 两个 conversation | 事件、工具回执、native ID 没有串话 |
| 只取消 A | A 的分析流 | A 的当前 turn | A 的聊天请求 | B 继续完成，A 只有一个终态 |
| route revision | 策略或模型升级 | 技能或工作区切换 | Bot extension 更新 | 旧 worker 退役，旧 session 不迁移到新配置 |
| owner quota | 租户并发限制 | team 并发限制 | workspace 并发限制 | 超额得到 `RUNTIME_BUSY`，不丢失可重试的业务输入 |
| close/drain | 服务滚动升级 | worker 部署切换 | Bot 版本发布 | 新请求被拒绝，在途执行有终态，worker 退出已确认 |
| 工具幂等 | 标注写入 | 代码任务回执 | 后台任务建单 | 相同业务操作 ID 至多产生一个外部副作用 |

CI 使用本地固定响应验证协议、隔离和清理。部署验收再使用受信的真实模型配置，至少覆盖每个产品的一次流式请求、一次取消和一次工具回执。真实模型验收只检查路由、事件和业务回执，不把模型文本质量当作 Runtime Manager 的通过条件。

对应的纯 Node 场景 fixture 在 `test/fixtures/runtime-manager-scenarios.mts`，profile 约束测试在 `test/runtime-manager-scenarios.test.mts`。Runtime Pool 的进程级测试仍以 `test/runtime-pool.test.mts` 和 `test/runtime-pool-native.mts` 为准。
