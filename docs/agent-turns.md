# 单 Agent 跨轮续接与状态

适用于 Node.js 24.9+ 的 @shiluyuan/agent-host 0.4.0-rc.2。宿主新增可选 SQLite 模块，与原有会话存储分开。无需更换 worker 或修改业务表。安装见 [Host 接入](host-sdk.md)，可运行场景见 [两轮演练](https://github.com/shiluyuan/agent-ui-kit/blob/main/docs/solo-lab.md)。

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

同一个继续动作必须保存并复用 nextId。prepare 先落盘再投递。若进程在两步间崩溃、供应商超时或权限改变，需要用 runId 在业务投递记录或供应商处核对，禁止自动重复 POST。已领取但没有结果的工具同样要先对账，再提交取消或超时。数据库事务只保护本地回执，外部写入仍需下游幂等。关闭服务调用 turns.close()。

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

从仓库根目录运行 `node --test test/agent-turns.test.mjs`。覆盖两个连接争用、重启、重复提交、隔离、权限撤销、过期、恢复顺序、发送前取消和中间件重复调用。跨仓验证见 [UI Kit 端到端演练](https://github.com/shiluyuan/agent-ui-kit/blob/main/docs/solo-lab.md)。

## 回执丢失后的对账（Host 0.4.0-rc.2）

在 openAgentTurns 中注入只读 lookupReceipt(scope, query, signal) 函数，并在 authorize 中显式授权 reconcile。工具按 claim 查询已提交的外部结果，续接按 nextRunId 查询已完成的运行。回调只接收作用域和定位字段，不能把密钥或模型历史拼入查询。调用期间不持有 SQLite 事务，返回后复核权限、作用域和操作编号。

```js
// toolCallId 由当前作用域内的可信回执选取
const tool = await turns.reconcile(scope, runId, { toolCallId, signal })
// 仅对已调用 prepare 的运行执行下面这一行
const model = await turns.reconcile(scope, runId, { signal })
```

- 工具查询成功时返回 {kind:"tool", id, claim, status:"resolved", content}，外部系统明确失败时用 failed 且不带 content。续接查询成功时返回 {kind:"continuation", turn}，turn 为 SDK 验证的完整记录。
- 查不到可靠记录时返回 null。reconcile 的返回值是 unknown 或 settled。超时、取消和权限变化会抛错。unknown 必须保留待核对状态，不能自动执行写入。供应商没有查询接口时需要业务端持久化投递日志并人工核对。
- 使用和初次投递相同的 claim 或 nextRunId。在下游支持的情况下将它作为幂等键。已提交到外部的副作用不能通过取消本地请求撤销。
