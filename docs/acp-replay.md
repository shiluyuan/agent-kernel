# ACP v1 增量事件与回放

每次执行都有独立的投影。宿主按 `(executionId, epoch, callId)` 关联一次工具调用，按 `(executionId, epoch, runtimeSequence)` 去重运行时事实。恢复原生会话时，`session/load` 中的旧工具和旧消息不会进入本轮。回放只读取已提交的事实，不能根据回放再次执行工具、提交输入或答复审批。

## 工具

| ACP 来帧 | Kernel v1 处理 |
| --- | --- |
| 首次需要发布调用身份 | 优先采用程序名 `name`，缺失时采用已见的展示标题，最后回退为 `tool`。发布后身份固定。 |
| 执行期间收到标题 | 通过 `tool.progress.message` 展示更新。仅在已开工、尚未完成时发送，标题最多 512 个字符。 |
| 第一次有效 `rawInput` | 仅在未发过 `tool.input.ready`、未请求审批且未开工时发布。发出审批请求就锁定输入，答复审批不代表工具已经开工。 |
| 重复输入或迟到输入 | 相同值不重新提交。首次补报或修订已锁定的参数只留下 `acp_late_tool_input` 诊断，不包含参数值。 |
| `in_progress`、`completed`、`failed` | 最多一次 `tool.started` 和一次 `tool.completed`。仅收到终态时可以直接完成，不能补造开始时间。 |
| 输出和完成分开发送 | 采用最近一次非空值的 `rawOutput`，其中 `false`、`0`、空字符串和空数组都有效。缺省或 `null` 保留前值。没有原始输出时，采用最近一次 `content` 数组中的结构化内容块。新数组完整替换旧数组。 |
| 同一调用出现不同程序名 | 丢弃冲突帧，记录 `acp_tool_identity_conflict`。程序名迟到时仅供后续冲突校验，不能改写先前发布的身份。 |
| 已结束后收到不同状态或结果 | 已发布结果保持不变，记录 `acp_tool_terminal_conflict`。相同终态重复到达时不再发出工具或差异事件。 |

待完成的工具输出按序列化字节数合计最多 8 MiB，超限会使执行失败。单条事件仍受 2 MiB 的帧限制。文件差异单独经过 `file-diffs` 策略检查，差异与终端引用不作为普通内容块回填。受信任的宿主收到的原始输入、标题和输出可能包含敏感信息，发布到 UI 前应根据当前查看者的权限过滤。诊断用于核对，不授权重试。

## 计划、配置和用量

- 每个计划快照都是完整步骤列表。收到原生结束原因后，非空且全部完成的成功计划通过 `activity.delta` 进入 `succeeded`。取消、失败和中断按实际结局关闭。步骤保留最后报告的状态。成功退出但仍有未完成步骤时，v1 事件没有 `ended` 枚举，宿主应结合 `run.closed` 将同轮计划显示为已结束。原生进程提前退出时也应由宿主收尾。
- `config_option_update.configOptions` 完整替换模型和模式列表。缺少的类别通过 `models: []` 或 `modes: []` 明确清空。宿主应同时清除对应的旧选择。命令列表由独立通知维护。当前选择可能位于 256 项预览之外，不能只因它没有出现在非空预览中就判定失效。
- `usage_update` 上报上下文占用时，`usage.observed` 使用会话范围的 `snapshot`、观察键 `acp-context` 和递增修订号。对应计数为 `contextUsed` 和 `contextLimit`。Node 遥测对仅含上下文的事件跳过计价。上下文通知本身不证明已接受提示。
- v1 用量事件没有金额字段。可识别的累计会话费用通过 `acp_session_cost` 信息诊断保留，单位限 1 至 16 个 ASCII 字母。缺失金额保持未知，不能按通知次数相加。当前固定版本未启用实验性的提示结束用量字段，不据此计算本轮费用。

本次沿用现有 [v1 事件契约](contracts/runtime-event.schema.json)。旧版本已写入的事实保持原样。处理历史问题时，宿主应保留来源和版本，在独立视图中重建，不能将真正的身份或终态冲突视为正常标题更新。

## 本地验证

在仓库根目录构建 worker 后运行以下命令。测试使用本地 ACP 标准输入输出对端，逐条比较首次交付与重放结果。

```sh
cargo build --locked --release
KERNEL_BIN="$PWD/target/release/agent-kernel" node --test target/ts-runtime/test/acp*.test.mjs target/ts-runtime/test/telemetry.test.mjs
```
