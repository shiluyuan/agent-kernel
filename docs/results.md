# 交付确认、结果版本与单轮分享

适用于 `openSqliteStore` 和 `openPostgresStore`。服务端用 `store.results` 记账，浏览器只调用宿主已经授权的工作区方法。工作区开放哪些读取、分享和撤销操作，由接入方的身份与权限服务决定。接口类型见 [results.d.ts](../bindings/host/dist/results.d.ts)。

## 分清执行结果和交付状态

一次查询执行成功，可能只拿到了回执。收到模型正文也不能证明它已经看到了后台结果。用 `delivery(scope, {runId})` 同时检查运行状态、交付状态和依赖项。

| 字段 | 判断和产品行为 |
| --- | --- |
| `status` | 当前运行的执行状态。以已提交的终态为准 |
| `delivery: waiting` | 仍缺必要结果、模型输入确认或工具回执。展示在等什么 |
| `delivery: ready` | 当前运行可以继续生成答案。用户仍应看到“执行中” |
| `delivery: partial` | 结果不可用、已中断、执行失败或缺少交付证据。保留现有文字，不开放分享 |
| `delivery: complete` | 执行已成功，存在已确认回答，所有必要结果均已绑定到回答，工具没有待核实回执 |
| `unconfirmedTools` | 工具执行结果仍待确认。使用原操作 ID 查账，避免重复写入 |
| `unavailableResults` | 工具确认执行成功，但内容未保存。优先从原系统找回内容 |
| `canResume` | 可以考虑续接。业务端仍需核验权限、引擎支持、预算与原操作状态 |

主对话和侧栏可共用一次 `summaries(scope, runIds)` 读取，最多 100 个不同的运行。它在同一数据库快照内批量读取交付状态和可展示的文件元数据。返回顺序与请求一致，不包含文件正文、原始工具输出或后台任务内容。单轮只要文件目录时用 `listVersions(scope, {runId})`。应用在向浏览器发送元数据之前，逐份核对访问权限。

### 大工具回执

`createToolHandler` 对能放入 512 KiB 的 JSON 回执维持原行为。使用内置 SQL 存储时，成功回执超过上限后，Host 在同一事务保存私有原始结果和小型回执。模型只收到 `output.availability = "stored"`、字节数及 `output.contentRef`。读取需要新的授权。

```js
const receipt = await store.toolReceipt(lease, operationId);
const output = receipt?.result?.output;
if (receipt?.status === "succeeded" && output?.availability === "stored") {
  // authenticatedScope 和 policy 均由服务端提供
  await policy.require(authenticatedScope, "readResult", output.contentRef);
  const file = await store.results.readResult(authenticatedScope, output.contentRef);
  const originalToolOutput = file.content.output;
}
```

内置存储单份内容的 JSON 编码上限为 16 MiB。超限、保存内容失败或自定义工具存储没有提供大结果接口时，保留已确认的执行状态，返回 `output.availability = "unavailable"`。遇到整个回执事务无法确认提交，先用原操作 ID 补查。数据库完全不可用时不能保证已经留下回执。普通工具原始大包不能直接分享。只有宿主显式登记、允许公开的版本可以进入分享预览。

### 有限后台任务

仅对能提供完成通知、结果版本和明确期限的任务登记依赖。常驻服务不应阻塞回答。以下调用由可信服务在对应的生命周期节点执行，示例中的 `lease` 是当前运行的真实执行身份。

```js
const jobs = store.results;
const result = { resourceId: "week", version: "7" };
await jobs.registerTask(lease, {
  taskId: "report", required: true, deadline: Date.now() + 120_000,
});

// 验证任务完成通知后登记已经确认、允许发布的文本或 JSON 版本
await jobs.completeTask(lease, {
  taskId: "report", status: "succeeded",
  result: { ...result, name: "week.csv", mediaType: "text/csv", content: csvText },
});

// 收到模型输入确认后，使用实际输入 ID 记账
await jobs.consumeTask(lease, { taskId: "report", result, inputId });

// 运行成功关闭，且宿主确认正式答案确实使用了指定版本后，再记录关联
await jobs.confirmTaskAnswer(lease, {
  taskId: "report", result, messageId: final.messageId, version: final.version,
});
```

`completeTask` 也可只传已保存的结果引用。执行失败时传 `status: "failed"` 或 `"cancelled"`，省略 result。结果绑定后不能替换版本。回答必须晚于模型输入确认，先前草稿不能用作交付证据。独立任务以 `required: false` 登记。

任务在运行关闭后才完成时，允许已登记任务追加结果。旧答案保留，不能以已失效的租约交给模型。若需继续，宿主应重新核验授权，发起关联原问题的新运行。只读状态查询不会自动调用模型、重试写工具或续费。

Claude 和 DSH 桥在引擎明确报告生成上限时发出 `answer.incomplete.length`。Claude 还识别 `context`、`budget`、`turns`。Rust worker 收到这四种诊断后，将随后矛盾的成功终态校正为中断，保留原有失败和取消语义。它只输出固定说明，避免把诊断原文写入该事件。界面可保留部分回答并提示可用的继续方式。

## 发布一个版本并只分享一条回答

1. 在运行有效期间，可信宿主用 `publishResult(lease, {resourceId, version, name, mediaType, content})` 登记已确认、可以分享的文本或 JSON。单个运行下同一资源与版本只能对应一份内容。名称只用于展示，服务不会据此访问本机路径或网络地址。
2. 使用轮次窗口里的 `runId`、`messageId` 和 `version`。这里的回答版本是最终 `message.completed` 所在公共会话序号的十进制字符串。每个附件使用独立的资源版本。预览只含正文和勾选的文件元数据。
3. 发送前，宿主检查分享权限、接收者资格、有效期和每个文件的分享权限。工作区接收者使用同一稳定归属内唯一的账号 ID。不要把客户端提交的归属直接当作登录身份。

```js
const chosen = {
  sessionId, runId: turn.runId, messageId: turn.messageId, version: turn.version,
  files: [{ resourceId: "week", version: "7" }],
};
const preview = await service.call(sender, "previewAnswerShare", chosen);
// 确认 preview 后，同一次点击重试必须复用完整请求，包括 expiresAt 和 clientRequestId
const request = {
  ...chosen, recipientId: recipient.actorId, expiresAt: Date.now() + 3_600_000,
  clientRequestId: crypto.randomUUID(),
};
const { shareId } = await service.call(sender, "createAnswerShare", request);
const snapshot = await service.call(recipient, "readShare", { shareId });
const file = await service.call(recipient, "readSharedFile", {
  shareId, resourceId: "week", version: "7",
});
await service.call(sender, "revokeShare", { sessionId, shareId });
```

`files: []` 只分享正文。不要使用模糊名称、最新版本或会话链接替代指定版本。接收者不能通过分享入口读取原会话或未选文件。产品应在每次预览和下载时重新核对授权，并按内容类型安全展示。分享编号本身不授予访问权。撤销或到期后新的正文和文件读取均被拒绝，已下载的副本不会被远程删除。

## 验证

先安装 SDK 桥依赖并构建当前源码。以下命令在仓库根目录执行。可另外注入隔离测试库的 `AGENT_HOST_TEST_PG_URL` 与 `AGENT_HOST_TEST_PG_MODULE`，同一套数据用例将在 PostgreSQL 重跑。

```sh
npm ci --prefix bridges/sdk-node
cargo build --locked --release
KERNEL_BIN="$PWD/target/release/agent-kernel" node --test target/ts-runtime/test/results*.test.mjs
```

测试覆盖子进程成功退出与截断诊断冲突、超大结果、提交后进程终止、内容存储失败、结果迟到、输入与回答版本校验、并发分享去重、接收者隔离与撤销。自动化用例使用合成内容，不向外部模型发请求。
