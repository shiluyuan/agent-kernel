# 回答版本、重新生成和编辑分支

启用[工作区上下文](workspace-context.md)后，服务端可以用原问题重新生成回答，也可以将改写后的问题发到一个新的独立会话。两者都启动新的 Rust 执行。旧回答保留原来的 `runId`、`messageId` 和 `version`。

| 操作 | 会话 | 问题和版本 |
| --- | --- | --- |
| `listAnswerVersions` | 当前会话 | 按时间倒序列出本人的尝试，含状态 |
| `regenerate` | 原会话 | 使用原问题文本和 `questionId`，只接受当前最新版本 |
| `branch` | 未使用过的新会话 | 可选明确的历史版本，使用编辑后的文本和新的 `questionId` |

## 调用示例

`service` 来自 `createWorkspaceService`。服务端从登录态取得 `me`，并从已授权的 `readTurnWindow` 结果或版本列表取得 `row`。每次用户操作分配新的 `clientRequestId`，因网络中断重试时重用原请求的全部字段。

```js
import { randomUUID } from "node:crypto"

async function versions(service, me, sessionId, questionId, before) {
  return service.call(me, "listAnswerVersions", {
    sessionId, questionId, limit: 10,
    ...(before != null && { before }),
  })
}

function makeRevision(sourceSessionId, row, edit) {
  if (row.status !== "succeeded" || !row.version) throw Error("请选择已完成的回答")
  return {
    sessionId: edit ? edit.sessionId : sourceSessionId,
    text: edit ? edit.text : row.question,
    clientRequestId: randomUUID(),
    revise: {
      kind: edit ? "branch" : "regenerate",
      sourceSessionId,
      questionId: row.questionId,
      runId: row.runId,
      version: row.version,
    },
  }
}

// 重新生成时省略第四个参数。编辑时使用已授权的新会话标识。
const request = makeRevision(sourceSessionId, row, {
  sessionId: newSessionId,
  text: "把计划调整为两周，保留之前的验收条件。",
})
const receipt = await service.call(me, "submitTurn", request)
```

返回 `accepted` 表示任务已经接收。用回执中的 `sessionId` 与 `questionId` 调用 `readTurnWindow`，再核对 `runId` 和最终状态。普通会话窗口在原问题位置只显示最新尝试。版本列表返回 `{ items, before }`，将非空的 `before` 传给下一页。每页默认 10 条，最多 30 条。

## 数据边界

- 浏览版本需要 `listAnswerVersions` 与 `readTurnWindow` 权限。返回范围限定在同一工作区、会话、问题和成员。
- 操作需要目标会话的 `submitTurn` 和 `readTurnWindow` 权限，源会话还需 `readTurnWindow` 与对应的 `regenerate` 或 `branch` 权限。启用 `visibleSessionIds` 时，新会话标识应已由业务服务授权。批准分支前还应核对目标会话的可见人群，因为模型可能复述源会话内容。
- 本轮前文取原问题之前、同一成员已完成交付的问答，最多选取 96 组后再应用历史预算。跳过个人记忆及受其影响的回答。被编辑的原回答和后续问答均不会带入本轮。分支只在创建时使用这段前文，后续轮次读取新会话自己的历史。
- 重新生成后，基于旧版本回答过的后续问题仍可浏览，但会从后续自动组装的上下文中排除。版本列表中的中断、失败或交付不完整的尝试不能用作来源。
- 带工具调用、结果文件、异步任务、技能、附件引用或续接记录的源回答不支持重放。请求也不能组合排队、续接、强制召回、技能或文件引用。新执行仍按当前模型和工具授权策略运行。
- 服务在准备前文和正式写入时检查来源。准备期间源会话有新提交时，旧快照会被拒绝。分支目标已使用或存在有效排队请求也会冲突。并发重复提交同一请求只生成一次，复用请求标识并修改内容会返回 `CONFLICT`。

## 验证

在仓库根目录运行以下命令。测试使用本地回显 bridge 核对实际模型输入，覆盖两个 Host 并发提交、撤权与回放、旧快照回滚、版本翻页、分支隔离、已完成写入和任务过期。安装 `pg` 并设置 `AGENT_HOST_TEST_PG_URL` 可以同时验证 PostgreSQL。测试账号需要临时 schema 的创建和删除权限。

```bash
cargo build --locked
node --test target/ts-runtime/test/answer-versions.test.mjs target/ts-runtime/test/workspace-context.test.mjs
```
