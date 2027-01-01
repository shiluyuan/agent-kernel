# 单 Agent 会话与记忆

为本机助手、常驻侧栏、浮动助手和编辑器选区改写提供相同的单进程会话存储。需要多人鉴权、同时执行多个会话、审批或工具回执时，使用[会话宿主](host-sdk.md)和[持久存储](host-store.md)。已有 PostgreSQL 业务表也可以只引入下文的检索函数。

## 从空目录验证

使用 Node 24.9+，安装来自当前仓库的 `@shiluyuan/agent-host@0.8.2-rc.1` 与 `@shiluyuan/agent-kernel-client@0.8.2-rc.1` 归档。配套使用 Linux worker 0.8.2-rc.1。完整前端见 [React 和 Vue 模板](https://github.com/shiluyuan/agent-ui-kit/blob/main/docs/single-agent.md)。

以下脚本用临时数据库模拟一次成功回复。它展示宿主如何构建上下文，执行时不需要凭据。

```js
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { openSingleAgent } from "@shiluyuan/agent-host";
import { createSessionContext } from "@shiluyuan/agent-kernel-client";

const dir = mkdtempSync(join(tmpdir(), "my-agent-"));
const agent = openSingleAgent({
  filename: join(dir, "history.sqlite"),
  identity: "sample-user:writing-assistant:local",
  createSessionContext,
});
try {
  let view = agent.snapshot();
  view = agent.change(view, { type: "remember", id: "文风", content: "先给结论" });
  const input = "给我总结今天的进展";
  const request = randomUUID(); // 同一次点击的网络重试必须沿用此值
  const claim = agent.begin(view, request, input);
  if (claim.created) {
    const spec = {
      runId: claim.id, executionId: randomUUID(), epoch: "1",
      sessionId: view.sessionId, input, backend: "dsh",
      workspaceRef: "project", policyRef: "default", requiredCapabilities: ["stream"],
    };
    const { execution, stats } = await agent.prepare(claim.id, spec);
    console.log(stats.memories, execution.history.length);
    // 真实接入时将 execution 交给内核，等待最终答复和清理确认
    agent.finish(claim.id, "succeeded", "今天已完成验证。");
  }
  console.log(agent.snapshot().turns.at(-1).status);
} finally {
  agent.close();
  rmSync(dir, { recursive: true, force: true });
}
```

## 生命周期和并发

| 动作 | 宿主需要做什么 |
| --- | --- |
| 打开 | 从可信身份、工作区、助手和服务配置派生独立路径与 identity。拒绝浏览器指定路径。每个文件只有一个写入进程，存储使用 SQLite 独占锁。 |
| 查看 | `snapshot()` 返回当前 sessionId、revision、sessions、最近 60 轮 turns、memories、activeRequest 和 retryAt。仅在验证用户身份后发送允许展示的字段。 |
| 受理 | `begin(view, request, input)` 最多接收 4000 个 UTF-16 单元。相同请求、会话、输入返回同一轮且 created 为 false。旧版本报 STALE，不匹配的重放报 CONFLICT。只在 created 为 true 时启动模型。 |
| 生成 | `prepare` 校验会话、执行和输入，构建新执行的 history。禁止同时提供外部 history 或 nativeSessionId。用公开事件渲染增量，禁止持久化隐藏推理。 |
| 完成 | 清理确认且拿到完整正文时调用 `finish(id, "succeeded", answer)`。异常、用户停止、清理不明时分别用 failed、cancelled、interrupted。这些状态不会把半截回答加入未来上下文。应用层异常也应在 finally 中结算。 |
| 断开 | 观察者掉线后可用快照重建界面。明确的停止操作需同时匹配当前请求。进程重启将失去执行者的运行标为 interrupted，不自动重做有副作用的工作。 |
| 关闭 | 先停止并等待当前执行，最后 close。确保私有目录受操作系统访问控制保护，数据库明文保存，按产品策略备份和清理。 |

`change(view, action)` 与受理共用版本检查。活动执行期间拒绝切换或改记忆。下列操作均返回新快照。

- `{type:"new"}` 新建空会话，`{type:"switch", id}` 切换到已有会话。
- `{type:"fork", id:turnId, position:"before"}` 复制锚点之前成功的问答。after 要求锚点已成功并包含该轮。分支不复制原请求键和引擎会话标识。
- `{type:"remember", id, content}` 写入或纠正具名偏好，`{type:"forget", id}` 删除。取消向未来请求注入偏好不会清除已写入历史的原文。

## 长上下文和已有业务表

每轮从最近 96 轮成功问答中挑选连续后缀，默认预算为 48 条消息、64 KiB。过长的单条回答只取前 65536 个 UTF-16 单元。默认压缩会保留被挤出窗口的最近 6 条问题片段。可用 `prepare(id, spec, { summarize, maxBytes, maxMessages, signal })` 自定义，遵守[预算约定](context.md)。最多保存 32 条跨会话偏好，每轮选 8 条。被挤出候选范围的记录仍在库中。历史分支会复制成功的完整轮次，长会话需关注磁盘占用。

已有存储时，在数据库中先过滤用户、会话、项目、助手、启停与过期状态。将每条已授权记录仅加入一次。每页调用 ranker.add，最后一次性读取结果，避免只依赖最新一页。

```js
import { recallRanker, isMemoryCandidate } from "@shiluyuan/agent-host";
const ranker = recallRanker("帮我选航班座位", 8);
ranker.add([{ id: "seat", createdAt: "2026-01-01", content: "靠窗" }]);
const { memories, relevance } = ranker.finish();
console.log(memories.length, relevance.has("seat"), isMemoryCandidate("以后请优先靠窗"));
```

检索使用本地中英文概念、双字词和可选的 learning.hints。isMemoryCandidate 只用于推荐确认，产品仍须检查敏感信息、隔离模式和用户意愿。Ark 在服务端保留这些授权检查和 PostgreSQL 持久化。

单轮跳过、按范围授权与匹配依据见[长期记忆召回](memory-recall.md)。

## OpenCode Go

使用 `sessionHeaders(endpoint, credential, conversationId)` 给同一会话计算稳定的 HMAC 标识。仅向指定的 Go 路径发送 x-opencode-session，本机网关使用 x-ark-session。凭据和原始会话 ID 不应进入请求日志。

单 Agent 的 DSH 无工具聊天可用 `openGoChat`。每轮创建独立回环地址，将返回的 env 覆盖到执行器环境，传入同一个路由的 createProviderCircuit()、classifyProviderFailure、signal 及 `deferUntil: agent.deferUntil`。仅允许一个指定模型的流式 Responses 请求，不追随重定向。完成后关闭该轮路由。HTTP 429 的有效 Retry-After 会写入本地存储，最长一天，提前申请执行会收到 COOLDOWN。上游报错正文不转发给浏览器。带工具的 Ark 继续使用自己的权限检查与工具回执。

执行 `node --test target/ts-runtime/test/single-agent.test.mjs` 验证重启、冲突、隔离、检索和限流逻辑，不需要外部模型。

## 长会话与输入预算（Host 0.8.2-rc.1）

snapshot 仍提供最近 60 条记录。向前翻页用 page(scope, before, limit)，首次省略 before，每页 1 至 100 条，返回的 before 为 null 表示没有更早记录。翻页过程中若修订改变，重新读取 snapshot，避免跨分支拼接。

prepare 在最近 96 轮之外保留首轮作为摘要来源。默认摘要抽取用户请求开头和近期片段，适合保留起始约束。它不会理解并合并所有中间事实。关键决定请显式 remember。stats.omittedTurns 包含未进入上下文处理的旧轮次，summarizedTurns 表示交给摘要器的轮次。需要精确预算时传入对应模型的同步分词器，计入系统提示、工具定义和消息开销。

```js
const {execution, stats} = await agent.prepare(runId, spec, {
  tokenBudget: { limit: 8192, reserve: 1024, count: countProviderInput },
  signal
})
```

历史按完整问答对裁减，优先保留最新问答和选定记忆。必需输入超限时拒绝投递。未提供 tokenBudget 时继续使用字节与条数上限，不估算模型用量。统计中的 inputTokens 是接入方计数器的结果，账单以供应商为准。
