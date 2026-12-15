# Node 宿主的执行追踪和费用估算

每个执行租约创建一个追踪器。它只保留进程内统计，不开启网络连接。宿主负责持久化事件、选择模型与价格表、保存快照和设置上报策略。

```js
import { createKernelClient, createKernelTelemetry } from "@shiluyuan/agent-kernel-client";

async function execute({ binary, config, spec, commitEvent, invokeTool, baseline }) {
  const trace = createKernelTelemetry({
    model: spec.model,
    sessionBaseline: baseline,
    // 示例价格，仅供演示。实际接入请固定价格版本和对应模型。
    price: {
      model: "fixture",
      version: "v1",
      currency: "USD",
      perMillion: { input: "1.5", output: "5" },
    },
  });
  const worker = await createKernelClient({
    binary, config, ...trace.wrap({ commitEvent, invokeTool }),
  });
  try {
    await worker.start(spec);
    await worker.completion;
    return trace.snapshot();
  } finally {
    await worker.close();
  }
}
```

## 事件与重放

- `wrap` 原样传递信号和返回值。只有 `commitEvent` 成功后才统计事件。存储出错会累加 `commitFailures` 并向上抛出原错误。统计过程遇到断序或租约冲突时设置 `incomplete`，不会阻断已成功的持久化。
- 存储在重放时仍会收到每条事件，必须校验相同源键的内容一致。追踪器用 `through` 去重。重放不会重复计算用量，也不会重新调用宿主工具。
- 离线重建时新建追踪器，按顺序对每个已验证的持久化事件调用 `trace.observe(event, atMs)`，从序号 1 开始。重复返回 `false`，新增返回 `true`。缺号或跨租约抛错，补齐后可继续。时间戳可省略，缺少可靠时间的耗时为 `null`。如提供时间，必须使用相同单调时钟的毫秒值。离线重建无法还原宿主实际调用、提交失败和原有 `traceId`。
- `snapshot()` 返回独立的可序列化副本。随机生成的 `traceId` 用于关联宿主自己的日志。快照只输出固定枚举、计数、耗时、金额、宿主提供的币种及版本号。不会输出会话或工具标识、模型名、输入输出、推理、诊断原文、错误原文。不要把秘密写入价格版本号。

## 耗时和故障

在线时间取进入提交回调时的单调时钟读数，会受到宿主提交队列影响。直到 `run.closed` 提交后，才能取得最终 `outcome` 和清理确认状态 `cleanup`。

| 字段 | 解释 |
| --- | --- |
| `firstDeltaMs` | 从 `run.input_accepted` 到首个非空 assistant 文本增量。没有增量则为 `null` |
| `durationMs`、`cleanupMs` | 首事件到关闭、原生结束到关闭 |
| `tools` | 按 callId 配对的工具开始和结束事件。关闭时未配对的调用按未知结果计数，耗时缺失 |
| `callbacks` | 宿主 `invokeTool` 的实际尝试。抛错计入宿主失败，中止后结果未知，迟到返回不重复计数 |
| `models` | 宿主通过 `await trace.measureModel(() => modelCall())` 包装的实际调用。内核内部调用不自动计入 |
| `diagnostics` | 按 info、warning、error、other 分类统计 |

工具事件和宿主回调可能描述同一次操作，应分开查看。每组分别提供开始、进行中、完成数及完成状态分布。仅有可靠起止时间的样本计入 `timed`，平均耗时用 `totalMs / timed`，无样本时总耗时与最大耗时均为 `null`。中止等待无法证明外部副作用已回滚。

## 用量与价格

- 计数使用十进制整数字符串，缺失和 `null` 代表未知，`"0"` 代表明确观测为零。相同 observationId 仅采纳更高 revision 的整条记录。delta 或 request 口径按不同观察键相加，run 和 session 的非增量记录取最新快照。混用口径会停止估价。
- session 非增量数据先减去执行前固定的 `sessionBaseline`。仅确认全新会话起点为零时才传入零基线。发生计数回退时，`costIssue` 为 `counter_reset`，需核对会话后再重建。上下文窗口容量和占用不参与计价。
- 每百万 token 单价必须显式提供 input 和 output，另可提供 cacheRead、cacheWrite、reasoning。只对列出的字段按各自单价求和。请先核对后端口径，例如 input 已包含缓存读取、output 已包含推理时，对这些子项再次设置单价会重复计价。此类差异定价需要宿主先取得互斥的计费明细。
- 币种为三位大写字母，版本为 1 至 64 个 ASCII 字母、数字、点、下划线或连字符。单价为非负十进制字符串，整数至多 18 位，小数至多 12 位。使用整数运算避免浮点误差。`cost` 为截至当前的估算金额字符串，不能代替供应商账单。模型以事件报告为准，缺失时使用宿主指定的 `model`。无价目、模型不匹配、缺基线或缺必要计数时，金额为 `null`，可查看 `costIssue`。
- 单租约最多跟踪 1024 个不同用量观察键和 1024 个并发工具。超过上限或计数超过 64 位十进制数字时停止估价，可检查 `usage.issue` 和 `incomplete`。此限制不影响内核事件交付。

本地验证可在仓库根目录构建 worker 后运行 `node --test test/telemetry.test.mjs`。若使用 release 构建，设置 `KERNEL_BIN` 指向对应的可执行文件。
