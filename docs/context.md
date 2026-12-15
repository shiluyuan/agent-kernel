# 会话上下文、分支和持久记忆

适用于 Node 宿主需要自行管理会话历史的场景。由宿主先做鉴权，使用可信租户、主体和会话记录构造作用域。已有原生会话时可直接使用内核的 `nativeSessionId` 恢复。以下接口则为一次全新执行组装 `history`，不会启动执行，也不会改动调用方的 `spec`。

## 接入

下面的 `db` 是宿主打开的 SQLite 同步连接，例如 Node 24 的 `new DatabaseSync(path)`。`worker` 由 `createKernelClient` 创建，`spec` 是本轮完整的执行参数。已有自己的持久层时，可直接存取快照。

```js
import { createSessionContext, createContextStore } from "@shiluyuan/agent-kernel-client";

const scope = {
  tenantId: auth.tenantId,
  subjectId: auth.subjectId,
  sessionId: session.id,
  workspaceRef: session.workspaceRef,
  policyRef: session.policyRef,
  agentRef: session.agentRef,
  botRef: session.botRef,
};
const store = createContextStore(db);
const saved = store.load(scope);
const ctx = saved?.context ?? createSessionContext(scope);
let revision = saved?.revision ?? 0;

// 仅在用户选择保存和使用此偏好时执行。
ctx.remember("language", "用中文回复");
const { execution, stats } = await ctx.prepare(spec, {
  maxBytes: 64 * 1024,
  maxMessages: 96,
  memoryKeys: ["language"],
});
await worker.start(execution);
const terminal = await worker.completion;
if (terminal.data.outcome === "succeeded") {
  // 由宿主从已提交事件中提取同一执行的最终可见文本。
  const assistant = await readFinalReply(spec.executionId, spec.epoch);
  ctx.append({ id: spec.executionId, user: spec.input, assistant });
  revision = store.save(ctx, revision);
}
```

- `tenantId` 和 `subjectId` 来自宿主的鉴权上下文。执行参数里没有这两个字段，宿主必须在每次加载和使用对象前校验访问权限。其余五个字段与执行参数严格相等，包含可选字段的缺省状态。切换后端或凭据时宿主还需核实是否允许向新接收方发送历史。
- `prepare` 拒绝已有 `history` 或 `nativeSessionId` 的参数。每次传入本轮新建的执行参数。保留系统提示、工具、附件等原有执行选项，历史和记忆中仅收录宿主显式写入的文本。
- 仅追加已完成的一问一答。用稳定且唯一的轮次 ID 去重，相同内容重复提交返回 `false`，内容不同则报错。不要将流式片段、失败重试、授权令牌、工具输出或内部推理作为对话记录写入。文本中的敏感内容由宿主过滤。
- `save(ctx, 0)` 仅创建，后续保存要求匹配上次读取的版本号。出现版本冲突时重新加载并根据宿主账本协调已提交轮次，避免覆盖其他写入或自动重跑模型和工具。可将写入与宿主回复提交纳入同一个数据库事务，连接由宿主关闭。

## 预算和自动摘要

`stats.bytes` 等于 `Buffer.byteLength(JSON.stringify(execution.history), "utf8")`，包括括号、引号、转义、角色和可选的 `agentId`。空数组占 2 字节。允许 2 到 262144 字节、0 到 128 条消息，默认均取上限。单条内容最多 65536 个 Unicode 码点。该预算只计算历史 JSON，模型的 token 限制和当前输入、附件、模板、回复空间要另外核算。

显式选择的记忆按顺序占用预算，然后从最新轮次向前保留连续的完整轮次。装不下即停止，最新轮次过大时可能一轮也留不下。未选择的记忆不会注入。记忆键未知、重复或超限时直接报错。可记录 `stats` 中的消息数、记忆条数、保留、摘要和省略的轮次数，避免记录正文。

```js
const result = await ctx.prepare(spec, {
  maxBytes: 32768,
  maxMessages: 49,
  summaryBytes: 2048,
  signal: AbortSignal.timeout(5000),
  summarize: ({ turns, maxBytes, signal }) =>
    approvedSummarizer({ turns, maxBytes, signal }),
});
```

只有提供回调且出现裁剪时才调用摘要器。预留一条消息和摘要空间后重新计算保留轮次，因此被摘要的前缀可能变长。`summaryBytes` 默认取总字节上限的四分之一向下取整，最多 4096，按摘要字符串 JSON 编码后的字节数计算，含引号。固定标题与消息结构另计。摘要和记忆都以普通用户级历史传入，应作为不可信数据处理。摘要器仅收到被移出的完整轮次、摘要字节预算和取消信号，工具不会自动联系外部服务。宿主负责摘要器的访问许可、输入容量和响应取消。

摘要失败、超限、取消或生成期间会话发生变化时，调用失败，原始轮次不受裁剪或摘要影响。需要无摘要重试时，由宿主重新调用 `prepare` 并省略回调。取消信号能停止等待，已经发出的外部请求还需由摘要器配合终止。

## 恢复与分支

```js
const restored = createSessionContext(scope, ctx.snapshot());
const branch = restored.fork(newSessionId, { throughTurnId: "turn-42" });
const fresh = restored.fork(anotherSessionId, { throughTurnId: null, copyMemory: true });
store.save(branch);
store.save(fresh);
```

恢复时将可信作用域与快照内的作用域比对。快照带版本、轮次和记忆，不含原生会话句柄和执行能力。仅从受控存储恢复，快照自身没有防篡改签名。分支只能更换会话 ID，需由宿主分配并授权新 ID。默认复制所有轮次，指定轮次时包含该轮，传 `null` 时清空历史。默认不复制记忆，`copyMemory: true` 会复制当前全部记忆，包括分支点之后保存的内容。

`forget(key)` 删除当前会话的记忆，保存后才会持久生效。快照、已发送的内容及独立分支不受影响。SQLite 存储完整明文快照，每次保存都会重写该会话，历史预算不会自动限制磁盘占用。宿主应按数据保留策略控制会话大小、访问权限、加密、备份和删除。
