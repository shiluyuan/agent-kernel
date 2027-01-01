# 给不同的产品提供事件和真实耗时

`@shiluyuan/agent-kernel-client@0.8.2-rc.1` 提供三个独立导出。配套 Host SDK 为 `0.8.2-rc.1`，Rust worker 为 `0.8.2-rc.1`。从仓库打包时按[快速接入](product-quickstart.md)固定版本。v0.6.4 发行包内置的同版客户端没有这些新接口。

## 后端接入

每次执行租约创建一个记录器。`execution` 包含 `executionId`、`epoch`、`sessionId` 和 `runId`。只将已提交事件交给记录器。应用实现下面的 `persistOnce`、`publishTiming` 和 `incrementCounter`。持久化使用执行 ID、租约 epoch 和顺序号作为幂等键，返回首次观测时间，同一执行内使用同一时钟。

```js
import {
  createProcessRecorder, runtimeEventFilter, runtimeEventTypes
} from "@shiluyuan/agent-kernel-client"

const recorder = createProcessRecorder(execution, { limit: 1024 })
const interested = runtimeEventFilter(["tool.completed", "run.closed"])

async function commitEvent(event) {
  const observed = performance.now()
  const saved = await persistOnce(event, observed)
  if (!recorder.observe(event, saved.observedAtMs ?? null)) return
  if (interested(event)) incrementCounter(event.type)
  if (["tool.completed", "reasoning.completed", "run.native_ended", "run.closed"].includes(event.type))
    publishTiming(recorder.snapshot())
}
```

计数器和推送是可选的旁路。将它们与 worker 的提交确认分开。进程重启后按原始顺序重放已保存事件至记录器，跳过重放时的计数器副作用。不同进程的 `performance.now()` 起点不同，跨进程时需要统一的时间基准，无法对齐时传 `null`。UI 轮询的接收时间不能代替原始时钟。

| 需求 | 语义 |
| --- | --- |
| 只关心部分事件 | `runtimeEventTypes` 从 [32 种 worker 类型](contracts/runtime-event.schema.json)中选择，`runtimeEventFilter` 拒绝拼写错误。不得提前过滤确认、绑定、审批、取消或持久化所需的事件 |
| 去重与断线 | 从 runtimeSequence 1 开始，重复序号返回 false，缺口或租约不符抛错。先在持久化层核对相同序号的内容一致，再按序补齐。`through` 是十进制字符串 |
| 总耗时 | 从首次 `run.input_accepted` 到 `run.native_ended`，缺少原生结束时取 `run.closed`。并发工具耗时不相加。`closed` 只由收尾事件置位 |
| 单次工具 | 按 `callId` 配对 `tool.started` 和 `tool.completed`，缺少端点、时钟回退或尚未结束时不展示耗时。参数准备完成不能作为开始时间 |
| 公开摘要 | 按 `messageId` 记录标为 `public-summary` 的摘要片段，遵循已有公开摘要读取器的限制和撤回。计算的是可见摘要的时间窗口，无法推断模型内部计算时间 |
| 容量 | `limit` 为 1 到 10000，默认 1024，达到上限会置 `truncated`，已记录步骤仍能关闭。未完成步骤在执行结束时标为 interrupted |

## 与 UI Kit 对接

`snapshot()` 返回 `sessionId`、`runId`、`durationMs`、`through`、`closed`、`truncated` 和 `spans`。每段有 `kind`、`id`、`startedAtMs`、`endedAtMs`、`durationMs` 和 `status`。快照不包含提示词、参数、输出和摘要正文。标识符也需要按会话授权。对外可只发作用域、相对耗时、截断标记和各段的 kind、id、durationMs。与 UI 事件共用同一套公开 ID，如已替换标识符需同步转换。按租约和序号拒绝迟到的旧快照。

[UI Kit 产品配置和工作台](https://github.com/shiluyuan/agent-ui-kit/blob/main/docs/product-profiles.md)中的 `timingForRun` 或 `ProcessTimeline` 可直接使用这一结构。工具输出和证据由业务服务另行授权。只有提供公开摘要的模型才显示摘要。当前 DSH 和 Claude 路径可展示工具和活动，无需伪造思考内容。

## 验收

在仓库根目录运行 `node --test target/ts-runtime/test/process-recorder.test.mjs`。覆盖协议目录、时间重放、并发调用、租约隔离、撤回、时钟缺失与容量限制。其他进程集成测试参照[开发文档](README.md)。
