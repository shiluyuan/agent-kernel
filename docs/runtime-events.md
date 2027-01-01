# 运行时事件与宿主投影

Kernel 报告它观察到的事实。宿主将事实保存并投影为应用可发布的事件。UI 序号由宿主分配；同一个运行时事件可能产生零条、一条或多条 UI 事件。字段与枚举见 [JSON Schema](contracts/runtime-event.schema.json)。
Kernel 到 UI Kit 的固定映射由 [runtime-to-ui.v1](contracts/runtime-to-ui.v1.json) 定义，并由 [mapping schema](contracts/runtime-to-ui.v1.schema.json) 校验。该映射版本独立于两端事件版本，宿主必须按版本重放历史，不得把未映射的内部生命周期事件直接广播到 UI。

```json
{"eventVersion":1,"executionId":"exec-1","epoch":"e-1","sessionId":"s-1","runId":"r-1","scope":"run","runtimeSequence":"8","type":"approval.requested","data":{"requestId":"perm-1","callId":"c-1","title":"读取说明文件","options":[{"id":"allow_once","label":"允许一次","effect":"allow","scope":"once"},{"id":"deny","label":"拒绝","effect":"deny","scope":"once"}]}}
```

`(executionId, epoch, runtimeSequence)` 是不可变来源键。相同键、不同内容为完整性错误。`scope=run` 必须携带实际 runId。`scope=session` 用于无法归属于某次执行的原生会话观测；此时 runId 为 null，宿主继续记录来源顺序。不要将最近活跃的浏览器标签作为事件归属。

| Kernel 事件 | 数据与时机 | 默认投影 |
| --- | --- | --- |
| `execution.prepared`、`runtime.process_bound`、`runtime.session_bound` | 启动屏障、实际 PID/进程身份、真实原生会话 | 写入宿主内部记录，界面启动事件由宿主持久认领 Run 时产生一次 |
| `capabilities.updated` | 当前会话有效能力集合和限制 | 驱动宿主能力快照与可用控件 |
| `run.input_accepted`、`run.native_ended`、`run.closed` | 输入回执、原生结束、清理闭合分开 | 宿主确认闭合后产生 `run.status`。业务任务状态另行决定 |
| `message.delta`、`message.completed` | 按 messageId 分组的正文片段与完整终稿 | 同名 UI 事件；终稿覆盖累计正文 |
| `reasoning.delta`、`reasoning.completed` | 引擎明确允许展示的公开摘要 | 同名 UI 摘要事件；不可显示的原生内容留在适配器边界内 |
| `tool.input.delta`、`tool.input.ready` | 按 callId 聚合尚未完成的参数文本与规范化完整参数 | 同一工具卡记录准备阶段 |
| `tool.started`、`tool.progress`、`tool.completed` | 实际开工、可观察进度、结果及结果确定性 | 同名 UI 事件；若只得到结果，可直接完成卡片 |
| `interaction.requested / answered / expired` | 一组结构化问题，绑定 requestId | 问答卡，回调为 `interaction.answer` |
| `approval.requested / resolved / expired` | 请求批准的动作、选项作用域、实际决定 | 审批卡，回调为 `approval.resolve` |
| `activity.snapshot`、`activity.delta` | 同一 activityId 的计划/进度，带实体修订号；计划在运行终态可收到一次收尾 delta | 有效修订覆盖同一张卡；缺失基础版本时请求快照 |
| `input.receipt` | 当前轮的追加输入、原生 turn 和客户端请求标识 | 依据 accepted、rejected 或 unconfirmed 完成宿主交付回执 |
| `prompt.injection` | 不打断当前轮的模型提示词插入及客户端请求标识 | 记录 deferred 队列的最终状态，不包含注入正文 |
| `delegation.observed` | 原生子 Agent 标识、阶段和可证明的父子关系 | 宿主绑定子 Run 后发 `run.started` 和 `parentRunId`；后台业务任务另行绑定 taskId |
| `usage.observed` | 来源、统计口径、本轮或会话范围、修订号和已知计数 | 可选用量面板；宿主负责计价 |
| `session.state_observed`、`diagnostic` | 原生会话动态及结构化诊断 | 按权限显示会话状态或记录诊断，原始供应商帧不会自动成为 UI 事件 |

## Harness 原生进度映射

Kernel 只投影供应商明确标记为可观察的活动，不把私有推理、原始提示词或未授权的工具载荷转发到宿主。

| Harness | 原生来源 | Kernel 公开事件 |
| --- | --- | --- |
| Codex | `item/commandExecution/outputDelta`、`item/fileChange/outputDelta`、`turn/plan/updated`、`item/mcpToolCall/progress` | `terminal.output`、`diff.updated`、`activity.snapshot`、`tool.progress` |
| Claude | `task_started`、`task_progress`、`task_notification`、`tool_progress` | `delegation.observed`、`tool.progress` |
| [DSH](dsh-event-projection.md) | `session.status`、`turn/*`、`step/*`、`subagent.started/finished`、`tool/call`、宿主派发、`tool/result` | `session.state_observed`、`activity.snapshot`、`activity.delta`、`delegation.observed`、`tool.input.ready`、`tool.started`、`tool.completed` |

供应商的增量和快照语义必须保持不变。`terminal.output` 的 `delta` 片段按顺序追加，`snapshot` 覆盖同一终端的已有输出。文件差异以 `changeId` 覆盖同一实体，调用结果使用 `callId` 与开始事件配对。宿主若要做历史回放，应持久化已脱敏的投影事件和连续游标，而不是仅持久化 Token 或字节计数。

## Claude 和 DSH 的桥接版本

先升级 Rust Worker，再升级 Node 桥，或者一起部署。回滚时先降级桥。Worker 继续接收旧桥的标准 `event` 和字符串终态。新桥在 `prepare` 时检查私有版本标记，Claude 需要 `claudeProjection: 1`，DSH 需要 `dshProjection: 1` 与 `toolProjection: 1`。缺少标记时在启动 SDK 前拒绝执行。自定义 `bridge-v1` 沿用公开事件，不能发送内置 SDK 私有帧。

Claude 桥只从任务通知中选取标识、阶段所需的状态、可显示的进度和已用秒数。Rust 对 `claude.notice` 验证原生会话和字段，按执行跟踪最多 2,048 个子任务。相同的连续进度合并，已结束的任务不会被重复开始重新打开。父消息之外的子任务正文、原始提示词、思考块和输出文件路径留在 SDK 端。

Claude 最终结果中的输入、输出、缓存读取和缓存写入计数投影为本轮的 `usage.observed` 快照，缺失的计数保持缺失。单个流片段或重试中的 API 错误不能确定终态。只有最终结果明确报告长度、上下文窗口、预算或轮次限制时，Rust 才发出对应的 `answer.incomplete.*` 诊断并将运行标为 `interrupted`。

两个内置 SDK 都通过 `tool.result` 报告调用标识、工具输出、宿主状态和 SDK 错误标记。Rust 按执行和调用标识关联名称并保留第一次终态。已知的 `cancelled`、`denied`、`unknown`、`failed` 优先于通用错误标记。每次执行最多跟踪 8,192 个调用标识，超过上限会终止执行，避免丢失已发起操作的状态。宿主仍需单独核对有外部效果的操作。

## 最容易投影错的三个地方

- **参数完整 → 审批 → 执行。** 收到工具参数末尾只发 `tool.input.ready`。只有看见实际开工才发 `tool.started`。审批批准后仍要等真正的执行回执。
- **文件被提及 → 文件已保存。** 模型在正文里说“报告已完成”只产生消息事件。宿主核验产物后独立发布 `artifact.saved`，包括宿主管理的 artifactId、版本和 MIME。
- **子任务仍在跑。** 前台 Run 正常闭合时只清理属于该 Run 的临时交互。宿主已接单的后台工作有独立 taskId 和所有者。后续事件写回原卡，在新的 Run 中执行也能继续更新。

在宿主数据库用来源键加 `projectionIndex` 做唯一约束，同一事务内写入原事件、外显事件、游标和待处理请求，然后再 ACK。该索引对相同版本的映射必须确定。宿主自主产生的事件必须使用独立稳定的来源键。改变投影逻辑后重建视图使用版本化策略，避免把历史当作新事件再次广播。

可选的 `run.options` 返回 ACP 模型、模式或命令当前列表。新增 `diff.updated` 与 `terminal.output` 有独立策略能力，补丁与完整终端快照按实体覆盖，终端增量按顺序追加。[接入与截断语义](external-apps.md)
