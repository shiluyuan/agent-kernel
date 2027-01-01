# 单 Agent 跨轮续接与状态

适用于 Node.js 24.9+ 的 @shiluyuan/agent-host 0.8.2-rc.1。宿主新增可选 SQLite 模块，与原有会话存储分开。配套使用 0.8.2-rc.1 worker，无需修改业务表。安装见 [Host 接入](host-sdk.md)，可运行场景见 [两轮演练](https://github.com/shiluyuan/agent-ui-kit/blob/main/docs/solo-lab.md)。

## 接入顺序

1. 在服务端用认证身份、已授权的 Agent、会话、模型路由构造 scope。四项均为非空字符串。provider 应标识允许共享上下文的供应商和模型边界，切换边界要新建 scope。不要直接使用浏览器提交的身份。每个 scope 同时只允许一条活动链。
2. 用 AG-UI SDK 或等效校验器验证完整事件、顺序和最终消息。调用 record 保存单轮 RUN_STARTED 到 RUN_FINISHED 和完整可信历史。RUN_ERROR 走业务失败处理，不可冒充成功。嵌套运行不在本模块的续接范围。
3. 浏览器只接收授权后的 pending、经筛选的共享状态和公开 UI 事件。工具参数准备好与工具已执行是两个阶段。显式的非空 pendingToolCallIds 必须与未返回结果的调用及顺序一致。省略或空数组时按事件推导。
4. 每个工具先 claim，再执行。把 claim 作为下游幂等键。answer 保存结果，参数和结果都需要按业务白名单校验。普通人工中断直接 answer，无需 claim。先答完全部问题，再 prepare。
5. prepare 返回新的运行输入。工具结果按原顺序进入 messages，人工答复进入 resume。仅 fresh 为真时发起请求。最后用新的 runId 再次 record。

```js
import { openAgentTurns, createAgentPipeline, TurnConflict } from "@shiluyuan/agent-host"

// 以下依赖由业务服务提供。策略是同步函数，未明确允许即拒绝。
const turns = openAgentTurns({
  filename: dbPath, key: secretKeyBytes,
  authorize: (scope, operation, job) => policy.can(scope, operation, job),
  validate: (job, answer, scope) => policy.accepts(scope, job, answer),
  validateState: (value, scope) => policy.validState(scope, value)
})
const dispatch = createAgentPipeline({
  authorize: ctx => policy.canSend(ctx),
  middleware: [async (ctx, next) => { await quota.reserve(ctx.runId); await next() }],
  observe: (ctx, status) => audit.record(ctx.runId, status)
})

async function continueTurn(scope, runId, nextId, version, signal) {
  const { fresh, input } = turns.prepare(scope, runId, nextId, version)
  if (!fresh) return { status: "reserved" }
  const turn = await dispatch(scope, nextId, abort =>
    adapter.runValidated(input, abort), signal)
  return turns.record(scope, turn)
}
```

同一个继续动作必须保存并复用 nextId。prepare 先落盘再投递。若进程在两步间崩溃、供应商超时或权限改变，需要用 runId 在业务投递记录或供应商处核对，禁止自动重复 POST。已领取但没有结果的工具保留待核对状态，不能通过取消或超时跳过核对。数据库事务只保护本地回执，外部写入仍需下游幂等。关闭服务调用 turns.close()。

续接预留绑定当时的共享状态版本和内容。预留后再次调用 `saveState`，即使保存了相同的值，也会使旧预留失效。重复 `prepare`、`reconcile` 对账和直接 `record` 续接结果都会抛出 `TurnConflict`，传入最新版本也无法复用旧预留。旧版 v1 记录若没有 `reservedVersion`，仍按保存的状态内容核对。

## 权限与返回值

| 接口 | 约束 |
| --- | --- |
| loadState / saveState | read、write 授权。初始版本为 0。保存完整值时携带旧版本，冲突抛 TurnConflict。返回 409 并提示客户端重新加载，禁止自动覆盖 |
| record | record 授权。可选 state 需要同时传 baseVersion。已存在的运行、跨会话事件、未解决前轮会被拒绝 |
| pending | read 与逐项 present 授权。已答项不会再展示。未授权项只保留编号、类型和拒绝标记 |
| claim | claim、present、execute 授权。只返回本次的 id、name、input、claim。限制可用工具名、参数范围和返回给前端的数据 |
| answer | answer 授权。成功答复还检查 present、resolve、过期时间和 validate。工具成功或失败必须匹配 claim。失败、拒绝、取消和超时不能夹带结果。中断支持 resolved 或 cancelled |
| prepare | continue 授权。首次投递前复查成功项权限和有效期。成功的中断在继续之前允许撤回为取消 |
| createAgentPipeline | 可信中间件可在投递前限额或阻断。开始和实际调用前都检查授权，重复 next 会报错。观察者只能收到路由信息和状态。执行函数需主动响应 AbortSignal，观察者失败不改变业务结果 |

作用域、运行 ID 等索引元数据可见，勿用敏感文本作为 ID。持久化内容使用 32 字节密钥和 AES-256-GCM，记录绑定作用域和记录名。密钥须独立托管，重启复用，轮换需先迁移数据。历史中的私有字段只在同一信任域内回传，快照替换后不将旧值附到新对象。不得把 prepare 的输入、原始事件、凭证或 claim 写到客户端日志。产品自行设置存储期限、备份和清理策略。

## 验证

从仓库根目录运行 `node --test target/ts-runtime/test/agent-turns.test.mjs`。覆盖两个连接争用、重启、重复提交、隔离、权限撤销、过期、恢复顺序、发送前取消和中间件重复调用。跨仓验证见 [UI Kit 端到端演练](https://github.com/shiluyuan/agent-ui-kit/blob/main/docs/solo-lab.md)。

## 回执丢失后的对账（Host 0.8.2-rc.1）

在 openAgentTurns 中注入只读 lookupReceipt(scope, query, signal) 函数，并在 authorize 中显式授权 reconcile。工具按 claim 查询已提交的外部结果，续接按 nextRunId 查询已完成的运行。回调只接收作用域和定位字段，不能把密钥或模型历史拼入查询。调用期间不持有 SQLite 事务，返回后复核权限、作用域和操作编号。

```js
// toolCallId 由当前作用域内的可信回执选取
const tool = await turns.reconcile(scope, runId, { toolCallId, signal })
// 仅对已调用 prepare 的运行执行下面这一行
const model = await turns.reconcile(scope, runId, { signal })
```

- 工具查询成功时返回 {kind:"tool", id, claim, status:"resolved", content}，外部系统明确失败时用 failed 且不带 content。续接查询成功时返回 {kind:"continuation", turn}，turn 为 SDK 验证的完整记录。
- 查不到可靠记录时返回 null。reconcile 的返回值是 unknown 或 settled。只读查询超过时限或网络重试耗尽时返回 unknown。主动取消和权限变化会抛错。unknown 必须保留待核对状态，不能自动执行写入。供应商没有查询接口时需要业务端持久化投递日志并人工核对。
- 使用和初次投递相同的 claim 或 nextRunId。在下游支持的情况下将它作为幂等键。已提交到外部的副作用不能通过取消本地请求撤销。

跨进程只读租约、回执查询的时限与退避、告警和完整演练见[外部写入的回执恢复](tool-receipts.md)。

## 可恢复执行与工具回执

Host 0.8.2-rc.1 起可复用同一份加密 SQLite 存储。为每个任务设置稳定的 scope，阶段名称在任务内唯一。重启后使用同一文件和 32 字节密钥。业务方从已鉴权的服务端会话建立 scope，密钥单独保管。阶段、工具、记忆的所有查询和写入都要经过授权。

```js
import { modelStep, memoryBank } from "@shiluyuan/agent-host"

const phase = modelStep(turns, scope, "answer", { leaseMs: 90000, maxAttempts: 4 })
const state = phase.status()
if (state.kind === "ready") {
  await phase.run({
    revision: state.revision,
    invoke: () => provider.finish(reservation.input),
    commit(turn) {
      turns.record(scope, turn)
      turns.commitCheckpoint(scope, "report", 0, () => projectPublicReport(turn))
    }
  })
}
```

- 服务端先持久化调用意图，再执行 invoke。每次 run 只调用一次。commit 只能同步执行本库的本地操作，与阶段成功一起提交。禁止在其中发请求或写其他存储。checkpoint 返回 revision 和 value，首次读取为 0 和 null。冲突时重新读取，不能自动覆盖。
- 429、500、502、503、504 等待退避时间及 Retry-After 后可由用户重试。适配器把 HTTP 状态和原始响应头分别放入 error.status 和 error.retryAfter。默认最多四次，权限等固定错误应先修复配置。状态记录不包含错误正文。
- 网络中断、408 或运行租约过期进入 uncertain。先用 reconcile 仅按本次 name 和 attempt 查可信回执，查不到时保留未知状态。仅当用户知晓可能重复计费后，才使用当前 revision 和 confirmUncertain 重新请求纯模型。超时需由适配器设置 AbortSignal，租约应长于调用超时。未确认前禁止自动重发。过期返回值不能覆盖已成功的结果。
- 工具必须在模型步骤之外执行。首次调用 await turns.executeTool(scope, runId, toolCallId, execute, signal)，将 execute 收到的 ticket.claim 作为外部系统幂等键。外部必须按主体和工具校验此键，在同一事务写业务结果与回执。丢失响应后再次调用只执行 lookupReceipt，未接入或查不到返回 unknown，禁止生成新键补发。已结算的工具从 pending 消失。授权检查应在外部提交前再做一次。

## 长期记忆

```js
// 只有明确启用跨会话记忆的用户才分配固定的 memoryScope。
const bank = memoryBank(turns, memoryScope)
const { revision } = bank.list()
await bank.change(revision, {
  action: "remember", key: "统计口径", content: "工单按受理日期汇总",
  hints: ["投诉数", "服务请求"]
})
const suggestions = await bank.recall("ticket breakdown", 5)
```

同一键重复记忆会冲突。核对原文后用 correct 和当前版本纠错，用 forget 删除。expiresAt 可指定失效时间，过期条目不再参与检索。删除只作用于当前存储，备份保留与擦除由部署方管理。默认使用本机中英文概念和关键词。需要向量语义检索时传入第三个参数 `{ embedding: { model, embed } }`，embed 由业务提供并返回数值数组。模型或维度不符会跳过该向量，保留本地检索。不会隐式连接外部向量服务。只将用户允许且与本轮有关的事实加入提示，禁止把记忆当权限指令。

运行 `node --test target/ts-runtime/test/recovery-p0.test.mjs target/ts-runtime/test/agent-turns.test.mjs target/ts-runtime/test/receipt-recovery.test.mjs` 验证掉线、进程重开、真实本机 HTTP 写入丢包、回执、越权、记忆与冲突。
