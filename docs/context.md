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
- `prepare` 在执行摘要回调前拒绝已有 `history`、`nativeSessionId` 或 `contextPlan` 的参数。每次传入本轮新建的执行参数。保留系统提示、工具、附件等原有执行选项，历史和记忆中仅收录宿主显式写入的文本。
- 仅追加已完成的一问一答。用稳定且唯一的轮次 ID 去重，相同内容重复提交返回 `false`，内容不同则报错。不要将流式片段、失败重试、授权令牌、工具输出或内部推理作为对话记录写入。文本中的敏感内容由宿主过滤。
- `save(ctx, 0)` 仅创建，后续保存要求匹配上次读取的版本号。出现版本冲突时重新加载并根据宿主账本协调已提交轮次，避免覆盖其他写入或自动重跑模型和工具。可将写入与宿主回复提交纳入同一个数据库事务，连接由宿主关闭。

## 预算和自动摘要

Node 和 [Worker 的 `contextPlan`](context-plan.md) 使用同一份 [Rust 预算规则](../src/policy/context.rs)。Node 在本地运行编译后的 Wasm，仅传入条数、编码长度等数字。历史正文、JSON 序列化、摘要回调和持久化均由宿主管理。准备上下文无需启动 Worker。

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

## 为任务选择来源和保存上下文

任务通常只需要对话中的几条决策、偏好和文件片段。宿主先根据当前用户、会话、接收方、任务和文件权限加载允许使用的文本。以下函数只处理传入的数据，在本地按关键词、来源类型、时序和优先级挑选片段，无模型请求、数据库访问或全局内容缓存。

Node 先按授权范围筛选来源，保留来源 ID 和元数据，提供 NFKC 归一化与大小写转换。进程内的 Rust 模块 `kernel-policy.wasm` 处理已授权文本，按字素切片，识别修订并计算 JSON 转义后的长度。排序和预算计算复用同一模块内的 Rust task 策略。该模块没有文件、时钟或网络接口。从源码运行前，在仓库根目录执行 `node target/ts-runtime/scripts/build-policy.mjs`。

摘要、提取与修订索引每批最多处理 16,384 份已授权用户文档，包含未被替换的历史文档，共计最多 32,768 个有效语句。匹配任务时，查询、每段正文和每个标签各自最多包含 65,536 个需要归一化或大小写转换的不同原词。超限会抛出 `RangeError`，调用方应缩小输入范围。

```js
import {
  buildTaskContext, restrictTaskContext, extractContextHighlights,
} from "@shiluyuan/agent-kernel-client";

const sources = [
  { id: "m1", kind: "user", text: "以后用中文回复。" },
  { id: "m2", kind: "user", text: "决定本轮保留三个案例。" },
  { id: "f1@7", kind: "file", label: "案例清单", text: approvedText, required: true },
];
const snapshot = buildTaskContext({
  query: "整理案例清单",
  sources, // 从旧到新
  maxChars: 6000,
  excludeIds: ["m1"], // 本任务不使用该条
});
await saveTaskRevision(snapshot);

// 修订延续原始片段。宿主重新鉴权，撤回或已失效的版本从副本中删除。
const retained = restrictTaskContext(snapshot, ["m2"]);

// 在用户已允许提取候选的会话中增量更新。
const first = extractContextHighlights({ sources: sources.slice(0, 1) });
const next = extractContextHighlights({
  sources: sources.slice(1, 2),
  previous: first,
  authorizedIds: ["m1", "m2"],
  maxItems: 12,
});
```

- 每条来源使用唯一、稳定、包含内容版本的 ID。支持 `user`、`assistant`、`file`、`memory`、`summary`、`decision`。传入 `includeIds` 时只在该集合中选择，未知 ID 报错。`excludeIds` 优先于包含和必选，适用于用户移除的来源。
- `required` 的来源先分配空间，连命中字素和必要的省略号都放不下时抛出 `RangeError`。对必须逐字保留的说明，设置 `required: true, whole: true`。此时先为完整正文预留位置，放不下就抛出 `RangeError`。只设置 `whole: true` 时，空间不足会跳过整条，继续尝试其他来源。
- 只对通过筛选的来源计算新近程度。可选来源优先保留更高的 `priority`，默认值为 0。关键词支持混合中文、日文、韩文和其他文字，长文本围绕命中位置按完整字素截断并标注省略号。
- `sources` 返回按原始时间排序的摘录，保留 ID、类型、可选标签和正文。`text` 是这些摘录的 JSON 或空字符串，包含转义在内的 UTF-16 长度不超过 `maxChars`。`omitted` 只统计符合筛选但未装下的来源数。模型的 token 和传输字节另计。将摘录标成供参考的数据，不能据此授予工具权限。
- 快照和增量候选由宿主隔离存储。修订时仅对可信快照调用 `restrictTaskContext`，不会重新检索其他数据。删除原文后也应按宿主保留策略清理快照和派生数据。
- `extractContextHighlights` 只从用户原话中提取偏好、决定或待办候选，每条保留最后一句仍生效的命中内容，相同内容只保留最新来源，默认至多 24 条。传入 `previous` 必须同时给出覆盖新旧记录的当前授权 ID。规则可能漏判或误判，持久偏好由用户确认后再通过 `remember` 或宿主存储写入。

### 疑问句与历史更正

`extractContextHighlights` 与 `summarizeUserContext` 使用相同的字段和待办标识。用户先说「语言改为中文。」再说「撤回语言。」，两者都会移除原决定。`TODO: deploy.` 遇到 `Done: deploy.` 后也会移除。只处理已授权的用户消息。单句候选无法恢复之前省略的其他句子，需保留多条约定时使用摘要或根据 `userContextChanges` 更新持久索引。原始历史和 `buildTaskContext` 输入仍由宿主决定。

例如，先说「验收编号为 A。」再问「验收编号改为 B？！」，当前约定仍为 A。「编号改为 B？输出格式改为 PDF。」只更新输出格式。连续句末标点只要含有 `?` 或 `？`，该句就不会生成更正、撤回、待办或偏好候选。Markdown 引用行和围栏代码同样跳过。原文仍可通过会话记录查看。

`summarizeUserContext`、`userContextChanges`、`extractContextHighlights` 和 `isContextCorrection` 共用这套分句规则。更新客户端不会自动恢复已被旧解析结果覆盖的值。宿主应在原会话的授权范围内按消息顺序重建受影响的摘要和索引，保留隐藏记录及旧数据的可见性边界，同一事务提交索引与处理位置。原始来源不可用时保持缺失，避免猜测旧值。

## 长会话的分页和增量摘要

在当前 main 中，`createContextStore(db)` 可以直接从 SQLite 准备下一轮。展示历史用 `loadPage`，一次按时间正序返回 1 至 256 轮，默认 64。下一页传入 `nextBefore` 和同一 `expectedRevision`。游标为 `undefined` 时已经到达最早一轮。若翻页期间发生写入，刷新首页后再读。

```js
const recent = store.loadPage(scope, { limit: 32 });
if (recent) {
  const { execution } = await store.prepare(scope, spec, {
    expectedRevision: recent.revision,
    maxMessages: 32,
    summaryBytes: 2048,
    incrementalSummary: {
      key: "project-summary-v1",
      summarize: ({ previous, turns, maxBytes, signal }) =>
        summarizeProject({ previous, turns, maxBytes, signal }),
    },
  });
  await worker.start(execution);
  const end = await worker.completion;
  if (end.data.outcome === "succeeded") {
    const assistant = await readFinalReply(spec.executionId, spec.epoch);
    store.append(scope, { id: spec.executionId, user: spec.input, assistant }, recent.revision);
  }
}
```

- `store.append(scope, turn, revision)` 无需加载其余历史，首次写入传 0。版本匹配且 ID、内容均相同时返回原版本。修改同一 ID 的内容会报错。已有内存上下文继续使用 `save`，同一对象的连续保存只插入新增轮次并更新元数据。外层事务回滚后，重新加载再合并本地未提交轮次。完整导出、分支和编辑记忆仍可使用 `load`。
- `store.prepare` 默认只读预算容纳的最近完整问答，最多 64 轮。启用摘要后，Rust 计算省略的前缀和每批范围。每批最多 64 轮，宿主提供的 `summarizeProject` 合并上一次摘要与新增轮次，按前文的 JSON 字节限制返回文本。宿主负责模型输入限制，超长单轮可在回调内继续拆分。调用期间不持有本模块的数据库事务。
- 每个作用域保留一个已完成批次的检查点。变更模型、模板、权限或摘要用途时更换 `key`。预算变化导致新窗口与旧摘要重叠时重新摘要。替换整份历史会清理检查点。写入竞争、取消和超限结果不会覆盖后续版本。摘要含会话数据，备份与删除时按原文权限处理。
- 旧版 `agent_context_v1` 可读。首次成功写入同一作用域时，在一个保存点内迁移至 v2 表并移除旧行。外部事务回滚可撤销迁移。迁移前备份数据库，停止旧写入方，统一更新所有进程。降级必须恢复备份，旧代码无法读取 v2。旧数据在迁移前仍需解析完整快照。

回归入口为 `node --test target/ts-runtime/test/context.test.mjs target/ts-runtime/test/context-store.test.mjs`。真实模型路径见 [Luna 验收](luna-acceptance.md)。
