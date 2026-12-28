# 跨 Harness 的可移植工具历史

Codex、DSH 和 Claude 各自拥有原生会话格式。切换 Harness 时不要复用另一个引擎的 `nativeSessionId`，也不要重新执行已经完成的工具。宿主可以保存一份受信的 `PortableTranscriptSegment[]`，由 Runtime Manager 将它转换成 Kernel 通用的 `user` 和 `assistant` 历史。

## 支持的事实段

| `kind` | 必填内容 | 用途 |
| --- | --- | --- |
| `message` | `role`、`content` | 普通用户和助手消息 |
| `prompt-injection` | `content` | 当前轮追加内容的历史记录 |
| `tool-call` | `callId`、`name`、可选 `input` | 记录已发起的工具调用 |
| `tool-result` | `callId`、`status`、可选 `output` | 记录工具结果，不重新执行副作用 |
| `approval` | `requestId`、`status` | 记录审批事实 |
| `file-diff` | `path` | 记录工作区变化和可选摘要 |
| `artifact` | `ref` | 引用已经由宿主保存的产物 |

```js
const transcript = [
  { kind: "message", role: "user", content: "检查这个 MRI 数据集" },
  { kind: "tool-call", callId: "read-1", name: "read_volume", input: { id: "case-1" } },
  { kind: "tool-result", callId: "read-1", status: "succeeded", output: { voxels: 42 } },
  { kind: "file-diff", path: "report.md", status: "applied", summary: "生成分析摘要" },
  { kind: "artifact", ref: "artifact://report-1", label: "分析报告" },
];

await manager.continue(previous, {
  profile: nextProfile,
  transcript,
  start: {
    executionId,
    epoch,
    runId,
    input: "继续完成报告",
  },
});
```

工具事实会被编码成模型可读的历史文本。它们只描述已经发生的事实，不会触发新的工具调用。业务服务仍然需要从自己的数据库恢复文件、产物和外部写入回执，并在启动新执行前复核当前权限。

## 限制与安全边界

- 独立转换器最多接收 4096 个段。单次 Worker 请求最多传 128 条消息，每条正文最多 65536 个 Unicode 字符。`RuntimeManager.continue` 会在关闭旧会话前校验整份历史，超限时保留旧客户端。请先按完整轮次裁剪或摘要。
- 单段 JSON 最大 64 KiB
- 转换后的总历史最大 256 KiB
- `history` 和 `transcript` 必须二选一
- 只能由服务端构造，浏览器不能提交工具定义、命令、路径或凭据
- `nativeSessionId` 不能出现在 `RuntimeManager.continue` 的 `start` 中

这套历史解决语义连续性。它不替代工作区快照、产物存储、业务回执和权限复核。
