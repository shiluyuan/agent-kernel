# 外部写入的回执恢复

适用于 `@shiluyuan/agent-host` 的 `openAgentTurns`。下游动作已经生效时，断网、调用方退出和用户取消都可能发生在本地收到确认之前。此时保留同一个操作编号和待核对状态，下一次仅查询结果。

## 接入时如何分工

| 环节 | 宿主与下游要做的事 |
| --- | --- |
| 调用之前 | 从登录身份和服务端配置构造四元作用域。按工具名、当前权限和参数限制做白名单校验。先写本地 claim，再发起外部操作 |
| 外部提交 | 将随机 claim 作为幂等键。接收端在同一事务中写入业务结果和可查询回执。按主体、工具、操作编号校验归属。同一键不同输入应拒绝 |
| 回执缺失 | 只读适配器向相同的业务系统查询。404、尚在处理和不能确认时返回 null。结果明确后才能返回 resolved 或 failed |
| 继续执行 | 所有工具和人工问题处理完成后调用 prepare。仅当 fresh 为真时发送续轮请求。丢失续轮结果时用 nextRunId 对账 |
| 停机 | 关闭前停止接单，调用 close 取消本进程等待并释放读租约。若进程被强制终止，其他进程可在租约到期后再次只读核对 |

下游没有幂等写入和持久化回执时，本地无法证明外部副作用只发生一次。需要接入方提供可信业务记录或人工核对。不得把查无记录、超时或取消本地等待解释为业务操作失败。

## 服务端示例

在[单 Agent 宿主](agent-turns.md)的授权策略上增加只读查询。此例的 `orders` 和 `continuations` 是接入方的服务端适配器。它们应校验回执归属、格式和大小，且不能从用户输入动态选择查询地址。

```js
const turns = openAgentTurns({
  ...hostPolicy,
  receiptPolicy: { timeoutMs: 5000, maxAttempts: 2, backoffMs: 200 },
  warn: code => counters.increment(code),
  async lookupReceipt(scope, ticket, signal) {
    if (ticket.kind === "continuation") {
      const turn = await continuations.findValidatedTurn(
        scope, ticket.runId, ticket.nextRunId, signal
      )
      return turn ? { kind: "continuation", turn } : null
    }
    if (ticket.name !== "create_order") return null
    const row = await orders.readReceipt(scope, ticket.claim, signal)
    if (!row || row.claim !== ticket.claim) return null
    const ref = { kind: "tool", id: ticket.toolCallId, claim: ticket.claim }
    if (row.committed) return { ...ref, status: "resolved", content: row.number }
    return row.definitivelyFailed ? { ...ref, status: "failed" } : null
  }
})

const outcome = await turns.executeTool(scope, runId, toolCallId,
  async (ticket, signal) => {
    const result = await orders.submit(scope, ticket.input, ticket.claim, signal)
    return result.number
  }, requestSignal)

if (outcome === "unknown") showPendingReview()
```

`settled` 表示结果已经确定，可能包括下游明确拒绝或失败。应用需根据已保存的结果决定下一步。需要再次核对时，使用同一作用域调用 `turns.reconcile(scope, runId, { toolCallId, signal })`。请在可回滚的本地事务外执行 executeTool 和 reconcile。已领取的工具不能再通过 denied、timeout 或 cancelled 解除待核对状态，结果明确后用同一 claim 记录 resolved 或 failed。

## 查询时限与告警

| receiptPolicy 参数 | 默认值 | 有效范围 |
| --- | --- | --- |
| timeoutMs | 5,000 毫秒 | 每次查询 1 到 60,000 毫秒 |
| maxAttempts | 2 | 含第一次在内共 1 到 5 次 |
| backoffMs | 200 毫秒 | 指数退避起点 1 到 5,000 毫秒 |

这些参数只控制回执读取。外部写入请传入业务自己的 AbortSignal，并将信号传到实际 HTTP 请求。调用方主动取消后仍要核对原始回执。适配器若忽略取消，Host 会停止等待并丢弃迟到结果，底层连接仍需适配器自行释放。

- 同一 SQLite 文件内，针对同一个作用域、运行和动作，仅租约持有者查询外部系统。并发等待者观察本地结算状态。不同工具各自处理。独立数据库之间没有共享租约。
- 默认最多两次只读查询，租约约 10.7 秒。每次查询前与结果提交前都复核授权及原操作。权限变化、错误的领取编号或失效的续轮状态会阻止提交。
- 适配器通过异常的 `status` 和 `retryAfter` 字段传递 HTTP 状态与 Retry-After，支持秒数或 HTTP 日期。网络故障、超时和 408、429、500、502、503、504 可重试。查无记录会立即返回 unknown。超出本轮时间预算的服务端冷却期限会保存到本地，重启后继续生效。
- 回执相关告警仅发送固定代码 `receipt_timeout`、`receipt_unavailable` 和 `receipt_unknown`。前两项可以观测暂时性故障，最后一项需要跟踪尚未确认的操作。不要将原始异常、请求参数、凭据、claim 或模型历史写进事件流和日志。

## 复验

```sh
node --test target/ts-runtime/test/receipt-recovery.test.mjs target/ts-runtime/test/agent-turns.test.mjs target/ts-runtime/test/recovery-p0.test.mjs
```

测试在本机临时目录启动单独的 HTTP 服务和调用进程，分别使用两份 SQLite。业务写入提交后扣住响应，强制终止调用方和服务，随后重启服务与四个调用进程。核对审计记录中只有一次 POST 和一次 GET、一条业务记录、一份新的续轮预订。另检查 100 个并发查询、超时、权限撤销、读租约过期、冷却期间取消、迟到结果和旧版状态。测试使用合成数据，无需外部账户，不能替代业务供应商的联调。

## 调用身份和重放边界

当前 main 的 [Rust 工具策略](../src/policy/tool.rs) 同时服务 DSH 和持久化 Host。DSH 在单次执行内以调用 ID 关联请求，工具名、传输方式或输入发生变化时拒绝重用。同一请求可等待进行中的 Promise 或读取已保存回复。单次执行最多跟踪 8192 个 ID，缓存正文总计最多 8 MiB。即使正文放不下也保留身份，禁止重新执行。

Host 在异步认领前复制请求并固定租约，数据库用租约、操作 ID 和规范化请求摘要判定重复。另一进程仍在执行时返回 `unknown`。同一回执可重复确认，矛盾回执会被拒绝。只允许在租约和退避预算内重试只读查询。涉及付款、发布等外部操作时仍须向下游传递稳定业务幂等键，并提供可信的结果查询接口。进程内缓存无法跨重启证明外部副作用。
