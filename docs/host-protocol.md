# 宿主控制协议 · agent-kernel.host/1

适用于可信宿主进程与本地 worker。JSON-RPC 2.0 双向通信；stdio 每行一个 UTF-8 JSON 对象，以 LF 结束。request/response ID 使用非空字符串并分别加 `h:`、`k:` 前缀。`runtime.event` 是 notification。worker stdout 不混入日志；读端处理拆包、粘包、EOF、非法 UTF-8 和截断帧。建议默认帧上限 2 MiB，按 UTF-8 字节计，超限在解析整帧前拒绝；大结果使用受控引用。

先安装事件及宿主回调处理器，再握手和启动。双向请求可交错，按 ID 配对。`run.start` 的响应只确认受理；绑定和输出可先于该响应到达。每条 v1 连接只接受一个唯一执行身份。默认一条连接独占一个 worker。[复用模式](runtime-pool.md)在独立通道内传输完整的 v1 帧，每个通道分别握手和关闭，序号与 ACK 互相独立。

相同会话跨引擎续聊时，使用 [contextPlan](context-plan.md) 代替手工拼接的历史。宿主先完成授权并提供已提交的轮次、绑定版本和预算。旧客户端继续按原协议传入历史或原生会话编号。

## 方法与应答

参数以 [RPC Schema](contracts/host-rpc.schema.json) 为准。同一 `id` 返回一个 `result` 或结构化 `error`。下表给出成功结果；schema 校验帧的形状，客户端还需按发起方法校验结果类型及关联身份。

| 方法 | 方向 | 输入和成功结果 |
| --- | --- | --- |
| `kernel.initialize` | Host → Kernel | `versions, requiredFeatures, optionalFeatures?` → `version, kernelVersion, features, backends`。后端列表指编译或安装清单，运行可用性由探测和协商确定。 |
| `run.preview` | Host → Kernel | 用与启动相同的参数执行[只读预检](run-preview.md)，返回有效扩展、工具时限、上下文计划或拒绝原因。无需实际启动。 |
| `run.start` | Host → Kernel | 执行信封 → `{accepted:true, contextReport?}`。记录不可变输入摘要，同身份同内容幂等，不同内容冲突。 |
| `events.ack` | Host → Kernel | `executionId, epoch, through` → `{through}`。仅确认宿主已事务持久化的连续前缀，旧确认可安全重发，超出已发送范围返回错误。 |
| `events.replay` | Host → Kernel | `executionId, epoch, after` → `{through}`。针对存活 worker，在有界窗口里重发原 ID、原序号、原内容，`through` 是请求时的高水位。超窗返回 `replay_unavailable`。每次只允许一份重放快照，已有重放未发完时，下一次重放请求返回 `backpressure`。 |
| `interaction.answer` | Host → Kernel | 执行身份、`requestId, clientRequestId, answers` → `{accepted:true}`。按原生问答约束验证必答、选项和多选。 |
| `approval.resolve` | Host → Kernel | 执行身份、`requestId, clientRequestId, optionId` → `{accepted:true}`。选项 ID 来自对应请求并经宿主策略过滤。 |
| `run.inject` | Host → Kernel | 执行身份、`clientRequestId, input`，首次入队返回 `{state:"deferred"}`，最终结果由 `prompt.injection` 确认。 |
| `run.steer` | Host → Kernel | 执行身份、`expectedTurnId, clientRequestId, input`，需要 `steer`，由 `input.receipt` 确认。 |
| `run.cancel` | Host → Kernel | 执行身份、范围和可选目标 → `{state:"requested"}` 或 `{state:"already_closed"}`。真实停止结果在后续事件中。 |
| `kernel.shutdown` | Host → Kernel | `{}` → `{accepted:true}`，停止接单并关闭当前连接。复用模式下，仅当所有通道排空且 worker 退役时回收共享进程。 |
| `host.tool.invoke` | Kernel → Host | 执行身份、`operationId, callId, tool, input` → `{status, output? ,error?}`。宿主验证工具清单、活动租约，按 operationId 保存效果回执。与 MCP 二选一。 |
| `host.tool.cancelled` | Kernel → Host | 协商 `optionalFeatures: ["tool-cancel"]` 后可收到此通知。按 `executionId, epoch, requestId, callId` 停止对应回调，不向已撤销请求补发结果。外部效果仍需对账。 |
| `runtime.event` | Kernel → Host | [事件信封](runtime-events.md)，通过 `events.ack` 累计确认。 |

`run.start` 固定 `sessionId, runId, executionId, epoch, backend, workspaceRef, policyRef, input, requiredCapabilities`；可携 `model, systemPrompt, credentialRef, nativeSessionId, tools`。工作区和凭据引用由宿主解析到受控执行环境。前端没有构造此信封的权限。鉴权主体与租约由宿主绑定到执行身份，不能从模型工具入参读出。

## 本轮追加输入

在收到 `capabilities.updated` 后检查 `prompt-injection`。Node 客户端调用 `client.injectPrompt(text, clientRequestId)`，自动带上当前的 `executionId` 与 `epoch`。同一执行中 ID 与文本相同的重试只返回已有状态，文本冲突会被拒绝。每轮最多接收 256 个不同的请求 ID，原生适配器就绪前按受理顺序暂存，队列仅在当前 Worker 内存中存在。

- `deferred` 表示暂存。使用 `clientRequestId` 匹配 [prompt.injection 事件](runtime-events.md)，以 `accepted`、`rejected`、`unconfirmed` 作为这次投递的最终状态。投递成功不代表模型采纳了补充要求。
- DSH 在下一次已有模型步骤读入，Claude 在已有用户提交或工具批次结束的钩子附加上下文。两者都等待原生流开始后确认。Codex 使用当前线程和回合的原生控制接口并校验返回的回合身份。
- 执行关闭时，尚未送出的条目被拒绝，已经送出但无法确认的条目标为 `unconfirmed`。不要自动把未确认内容当作新一轮再发。
- 需要断线对账时，使用 [Host SDK 的持久队列](workspace-service.md#prompt-injection立即插入)。新建后续回合、对队列排序和本轮补充是独立操作。

## 示例起点

```json
{"jsonrpc":"2.0","id":"h:1","method":"kernel.initialize","params":{"versions":[1],"requiredFeatures":["durable-ack"]}}
```

```json
{"jsonrpc":"2.0","id":"h:1","result":{"version":1,"kernelVersion":"0.0.0-example","features":["durable-ack"],"backends":["codex"]}}
```

带 `direction` 的[完整交互样例](examples/host-trace.jsonl)包含命令、响应和运行时事件；`direction` 只存在于离线记录的外层，传输只写 `frame` 对象。`0.0.0-example` 是合成样本的版本。

## 重试、故障与边界

JSON-RPC 标准错误使用 -32700、-32600、-32601、-32602、-32603。项目错误按 `error.data.kind` 分类。`version_mismatch` / `unsupported_capability` 在执行输入前返回；`identity_conflict` / `stale_execution` 禁止旧尝试推进；`request_expired` 拒绝迟到交互；`replay_unavailable` 指示宿主进入补读或核对；`backpressure` 可触发有界停止。错误详情包括可公开的 message 和是否适合在同一身份重试。非法帧不能提取 ID 时返回 `id:null`；重复致命帧或超大帧可关闭通道。

客户端命令按 `clientRequestId + executionId + epoch` 和规范化负载摘要去重，同键不同答案或权限选项返回冲突。一次性授权只适用于所绑定的请求。响应丢失时先查持久回执。交互的真实处理结果通过 `interaction.answered` / `approval.resolved` 确认。工具回调超时且外部效果未知时返回 `unknown`，恢复时读回核对。

Host SDK 会在工具回执入库前校验实际发送的 JSON。除 `status`、`output` 和字符串 `error` 外的业务数据应放进 `output`。畸形回包记为 `unknown`，重复请求只查询同一操作的回执。取消没有提供可核验的外部结果时，Host SDK 也保留 `unknown`。

Node 客户端与 Host 存储共用事件版本、作用域和序号检查。`runtimeSequence` 接受正的十进制 u64 字符串，不允许前导零。直接调用 Host 存储的旧集成若省略 `eventVersion`，仍可省略运行事件的 `scope`。Worker 线上协议始终要求显式版本和作用域。

序号 0 是“尚未接收任何事件”的游标。重传与实时帧可交错，宿主按原序归并，最大连续位点以前的旧帧验证后去重。进程退出前对闭合事件的确认采用排空时间上限，不能让退出永远等待丢失的 ACK。期间所有真实副作用由宿主回执保护。

宿主可在握手中要求 extension-registry。extensions.list 查询可展示的目录，extensions.get 返回可信管理服务编辑所需的定义，extensions.apply 使用 expectedRevision 原子修改。run.start 支持 extensions 和 extensionRevision。注册、启停、立即取消及错误恢复见[用户扩展](extensions.md)。
