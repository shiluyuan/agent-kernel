# 工作区工具对账、验收与技能审核

Rust 内核负责执行、扩展目录、策略检查和事件顺序。Host 在现有运行租约、工具回执、文件版本和工作区授权之上提供一组可选操作。SQLite 与 PostgreSQL 使用相同接口。应用应让 Host 和 supervisor 使用同一个 store 实例。

## 接入

以下示例中的 `app` 是产品已有的服务端依赖，包含权限、执行配置、下游业务接口和验收规则。会话所有者与当前成员身份由登录态提供。所有写入工具都应在服务端检查参数和审批，并将业务对象绑定到当前租户。

```js
import { createKernelClient, createKernelTelemetry } from "@shiluyuan/agent-kernel-client"
import {
  createAgentHost, createWorkspaceService, createWorkspaceSupervisor, openSqliteStore,
} from "@shiluyuan/agent-host"

async function openWorkspace(app) {
  const store = await openSqliteStore("workspace.sqlite")
  const supervisor = createWorkspaceSupervisor({
    store,
    authorize: (s, action, data) => app.can(s, action, data),
    createKernelTelemetry,
    telemetryOptions: (lease, model) => app.pricing(lease, model),
    warn: (code) => app.count(code),
    allowTool: (call, lease) => app.canInvoke(lease, call),
    effectKey: (call, lease) => app.businessWriteKey(lease, call),
    retry: { timeoutMs: 3000, maxAttempts: 2, backoffMs: 200 },
    lookupReceipt: (s, ticket, signal) => app.verifiedReceipt(s, ticket, signal),
    requirements: (s, runId) => app.checks(s, runId),
    extensions: (s) => app.registry(s),
  })
  const host = await createAgentHost({
    store, supervisor,
    createClient: createKernelClient,
    configure: (s) => app.configure(s),
    invokeTool: (call, signal, lease, receiptKey) =>
      app.invoke(lease, call, { signal, receiptKey }),
  })
  const service = createWorkspaceService({
    host,
    authorize: (s, action, data) => app.can(s, action, data),
    async prepareTurn(scope, turn, settings) {
      const choice = await app.extensionSelection(scope, turn)
      const patch = await supervisor.bindCapabilities(scope, choice)
      return {
        input: turn.text,
        configRevision: choice.revision,
        settings: { ...settings, execution: { ...settings.execution, ...patch } },
      }
    },
  })
  return {
    service,
    async close() {
      await service.close()
      await host.close()
      await store.close()
    },
  }
}
```

示例处理纯文本请求和产品保存的扩展选择。已有引用、技能、上下文或模型选择时，将 `patch` 合并进现有 `prepareTurn`，保留原有校验和解析结果。`prepareResume` 若允许续跑，也需重新检查所选扩展。配置、价格和扩展客户端均由应用持有。应用关闭自己创建的目录客户端。

## 按原回执查询

`service.call(actor, "reconcileRun", { sessionId, runId })` 返回 `{ runId, resolved, remaining }`。客户端无法提交工具结果或指定操作号。查询只处理已经进入 `unknown` 的原操作。运行中尚未结算的 `pending` 会继续等待，进程中断后由 Host 原有租约恢复流程收口。

- Host 首先持久化原有工具声明。业务写入由 `effectKey(call, lease)` 提供稳定键，例如服务端核验过的订单号加操作类型。读请求返回 `null`。相同所有者与会话内，相同业务键跨运行、跨操作号也只能领取一次，原值不入库。即使中途崩溃或结果未知，也不会自动释放。跨会话防重由业务系统维护。
- `allowTool` 和 `effectKey` 仅检查权限和计算业务键，不执行写入。回调完成后，Host 在会话锁内复核活动租约、原操作的 `pending` 状态及请求摘要，并在同一事务内领取业务键。其他实例在授权等待期间回收了租约，旧实例就不能再调用工具。事务提交后才发外部请求，两者之间仍可能中断，业务系统必须独立保证幂等。
- `invokeTool` 的第四个参数 `receiptKey` 绑定所有者、会话、运行、执行租约、操作号和请求摘要。将它作为下游幂等键随写入传送。业务系统要将写入与回执一起持久化，并验证租户、请求和权限。摘要本身不能证明交易已经发生。
- `lookupReceipt` 仅做只读查询，遵守 `AbortSignal`。返回从可信下游读出的 `{ receiptKey, status, output? }`，其中状态可为 `succeeded`、`failed`、`denied`。无凭据时返回 `null`，禁止把本次查询参数直接填回作为证明。键不匹配、超时、权限撤销及无回执时，原操作保持未知。
- 每次最多查 8 条，最多 4 路并发，优先处理尚未查过的操作。多进程按数据库时钟领取查询租约。超时与临时错误只重试读取，适配器可在异常上提供数字 `status` 和 `retryAfter`。超过租期的旧读者不能覆盖新结果。剩余数量包含仍在查询、冷却或等待证据的操作。
- 成功的大输出沿用私有结果存储。对账只补全回执，原运行状态、模型回答和历史事件保持原样。重新查询 `delivery` 后再决定是否开放续跑。

### 复验进程中断

构建本地 worker 后运行 `KERNEL_BIN="$PWD/target/release/agent-kernel" node --test target/ts-runtime/test/supervisor.test.mjs target/ts-runtime/test/workspace-process.test.mjs`。默认使用 SQLite。按[存储测试说明](host-store.md#本地验收)设置专用 PostgreSQL 测试库可同时验证两种存储。

测试暂停授权回调，在另一连接回收租约并接管会话，检查旧实例恢复时写入次数为零。另一组测试用本地文件模拟业务系统，写入落盘后、Host 收到回执前强制终止进程。核对恢复后状态为 `unknown`，续答被阻止，同一业务键换用新的运行和操作号在对账前后均无法重复写入。两次对账只读取一次业务回执，原运行仍为 `interrupted`。

## 权限与扩展

`extensions(scope)` 返回 `{ client, query, botId, mode, policyVersion }`。示例 `query` 为 `{ backend: "codex", workspaceRef: "project", policyRef: "writer" }`，`mode` 可选 `chat` 或 `task`。授权规则变化时更新 `policyVersion`。客户端无法指定目录地址、进程命令或执行策略。

| 操作 | 参数与权限 |
| --- | --- |
| `listCapabilities` | 传 `sessionId`。目录先按 `inspectCapability` 过滤，再计算依赖关系。返回可见的工具、技能和 MCP 状态及 `revision`，隐藏原始定义与路径。 |
| `setCapability` | 传 `sessionId, kind, id, revision, enabled`。变更影响该 Rust 策略和工作区下的共享目录，只授予管理员。停用时可附带 `stopActive: true`，另需同名权限。更新后重新拉取目录。 |
| `bindCapabilities` | 服务端调用，传可信成员作用域与 `{ revision, selected: [{kind, id}] }`。必须显式列出所需工具提供方。逐项检查 `useCapability`，再把原始目录版本交给 Rust 启动时复核。 |

`revision` 只用于发现陈旧选择。查看、启停、使用和停止活动运行分别授权。产品若只需部分功能，可省略相关回调。未配置目录或回执查询时，对应操作返回 `UNSUPPORTED`。

## 验收与技能审核

`checkDelivery` 读取 Host 交付状态，并执行应用提供的服务端要求。以下是 `requirements(scope, runId)` 的返回示例，`totalsMatch` 由产品核对已发布的文件内容和来源后给出。

```js
const policy = {
  revision: "orders-2026-12",
  files: [{ id: "orders-file", resourceId: "orders", version: "7", mediaType: "text/csv", minBytes: 32 }],
  criteria: [{ id: "totals", state: totalsMatch ? "passed" : "failed" }],
}
```

文件按同一运行的精确版本、类型和最小字节数检查，默认至少 1 字节。业务验收项可以处于 `waiting`、`failed` 或 `passed`。返回值仅包含检查标识、状态、结论和版本摘要。应用定义的标识应适合授权成员查看。外部检查证据或规则变更时更新 `revision`。配置了 `requirements` 后，分享预览和创建前也会检查，仍需原有文件和回答权限。

`draftSkill` 接受 `sessionId, runId, clientRequestId, proposal`，仅从验收通过的运行创建。草稿包含作者显式提交的结构化内容、来源问答版本和验收摘要。请在提交前去掉敏感内容。Host 不会复制原始问答、文件或工具输出。

```js
const proposal = {
  name: "筛选待处理订单",
  useWhen: "从已核验的订单表提取待处理订单编号",
  parameters: ["订单表版本"],
  steps: ["读取状态和编号列", "筛选 pending", "与来源总数核对"],
  requiredTools: ["orders-read"],
  outputs: ["订单编号清单"],
  acceptance: ["编号均来自指定版本", "无重复编号"],
}
const draft = await service.call(author, "draftSkill", {
  sessionId, runId, clientRequestId: "orders-v1", proposal,
})
const { draftId, revision } = draft
await service.call(reviewer, "readSkillDraft", { sessionId, draftId })
await service.call(reviewer, "reviewSkill", { sessionId, draftId, revision, approve: true })
```

另一位获授权成员才能通过或拒绝草稿。通过前再次核对来源版本和验收摘要。重复相同决定返回已保存记录，冲突决定被拒绝。批准后保持 `approved` 状态，是否注册和启用仍由独立的扩展管理流程决定。

## 逐轮统计

`readRunMetrics` 接受 `sessionId, runId`，返回 `status`、`snapshot` 和 `final`。关键事件提交成功后，Host 保存 Node Client 的计时、工具统计、用量和价格快照。没有上游用量或可验证价格时，成本为 `null`。计时来源、基线和价格单位沿用 Node Client 遥测接口。

`status` 为 Host 最终判定，`snapshot.outcome` 为内核上报值。答案超预算或清理未确认时两者可能不同。`failureCode` 只保存有限的中断或失败代码。草稿、工具正文、提示词、诊断原文均不进入统计。监控写入失败不回滚已提交事件。尚无快照时返回 `null`，没有已提交的终态统计时 `final` 为 `false`，包括进程提前退出的情况。
