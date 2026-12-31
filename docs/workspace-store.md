# 会话目录、历史定位与个人视图

工作台和文档侧栏可以共享同一个 `store.workspace`。读者从目录进入会话，先拿最近十轮正文，找到某个问题后再展开那次运行的工具记录。切换页面、读取历史和租约心跳都不会把会话提到目录顶部。

## 在本地验证一次

使用 Node.js 24.9+。在仓库根目录把下面的代码保存为 `workspace-demo.mjs`，执行 `node workspace-demo.mjs`。它在内存中创建一轮公开事件，不会调用模型。安装后把相对导入改为 `@shiluyuan/agent-host` 即可。

```js
import { openSqliteStore } from "./bindings/host/dist/index.mjs"

const store = await openSqliteStore()
const ws = store.workspace
const actor = { ownerId: "personal", actorId: "alex", visibleSessionIds: ["weekly"] }
const target = { ...actor, sessionId: "weekly" }

try {
  // 只用于本地演示。实际应用由 Host 受理并提交执行结果。
  const { lease } = await store.begin({
    ...target, questionId: "q1", runId: "run1", executionId: "exec1", epoch: "1",
    clientRequestId: "send1", title: "周报", input: "按地区汇总",
    events: [
      { type: "run.started" },
      { type: "message.completed", data: { messageId: "u1", role: "user", text: "按地区汇总" } }
    ]
  })
  await store.finish(lease, "succeeded", [
    { type: "tool.started", data: { callId: "c1", name: "汇总" } },
    { type: "tool.completed", data: { callId: "c1", status: "succeeded" } },
    { type: "message.completed", data: { messageId: "a1", role: "assistant", text: "华东 12 件" } },
    { type: "run.status", data: { status: "succeeded" } }
  ])

  const directory = await ws.listSessions(actor, { archived: false })
  const group = await ws.updateGroup(actor, { groupId: "reports", name: "报表", revision: 0 })
  await ws.updateSessionView(target, {
    groupId: group.groupId, starred: true, revision: directory.items[0].revision
  })
  const page = await ws.listQuestions(target, { query: "地区" })
  const { questionId } = page.items[0]
  const window = await ws.readTurnWindow(target, { questionId })
  const { runId, answer, toolCount } = window.items[0]
  console.log(answer, toolCount, window.through) // 华东 12 件 1 6
  console.log((await ws.readRunDetails(target, { runId })).events.length) // 2
} finally {
  await store.close()
}
```

## 先确定授权范围

`ownerId` 指存储归属，`sessionId` 标识其中的一段会话。二者共同决定执行锁、公开历史与原生续接。多人访问同一会话时保持这两个值不变。由服务端从登录态取得 `actorId`，个人分组、标题、星标、归档和已读位置按它隔离。切换分组不改变原会话的访问权。

`store.workspace` 只供可信服务使用。接浏览器时通过 `createWorkspaceService` 复核动作权限。为共享空间提供 `visibleSessionIds` 服务端回调，返回当前成员有权读取的会话 ID 数组。数据库在排序和分页前使用这个集合过滤列表、搜索、目录变更、移除项与待办。空数组表示无可见会话。直接调用存储时省略该字段会读取整个归属范围，只有已经授权该范围的调用方才可这样做。不要接受浏览器自报身份或访问列表。

发给存储的 `events` 必须是已获准展示的投影。低层调用 `begin` 时可显式写入公开的 `title`，省略时沿用原有的输入开头作为标题。包含私有提示词或内部选区的输入必须另给公开标题和用户正文。消息、摘要和待办在数据库中明文保存，按原会话的访问、备份和保留策略处理。

## 目录与待办

| 动作 | 调用与返回 |
| --- | --- |
| 查看 | `listSessions(actor, {groupId, query, starred, archived, unread, running, pending, limit, cursor})`。参数均可选。返回 `items`、个人 `groups`、`revision`、`nextCursor`。默认 50 条，最多 250 条。省略 `archived` 会同时返回已归档和未归档的会话 |
| 分组 | `updateGroup(actor, {groupId, name, position, revision})`。创建使用新 ID 和修订 0，`position` 为从 0 开始的排序值。删除时传 `{groupId, remove:true, revision}`。组内会话移回未分组，组 ID 保留删除记录，不可复用 |
| 个人整理 | `updateSessionView(target, {revision, groupId, starred, archived, title})`。只传修改项，`groupId:null` 移回未分组，`title:null` 恢复原标题。用当前行的 `revision` 提交。遇到 `CONFLICT` 先重读该行 |
| 已读 | 内容实际可见后才调用 `markRead(target, {through})`。旧页面迟到不会使进度倒退，越过公开序号会触发 `BAD_CURSOR`。读进度与视图修订相互独立 |
| 增量 | `readDirectoryChanges(actor, {after:revision, ...filters})`。沿用相同筛选条件，按会话 ID 合并 `items`，移除 `removed`，替换当前分组列表。一次超过 1,000 项变化时重取目录 |
| 待办 | `pendingRequests(actor)` 取授权范围内全部待处理的公开请求。传入含 `sessionId` 的目标只取一个会话。服务端还需分别核实审批和答题权限。不要用目录中某一页的 `pending` 提示拼装待办总数 |

检索支持标题和提问文本的字面子串，百分号和下划线按普通字符查找。目录按可见活动时间降序、会话 ID 升序排列。流式增量只推进会话序号，已提交的用户消息、完整回答和新待办更新活动与未读。失去访问权时，应清空受影响的缓存并重新查询，不能等待下一次筛选移除通知。

## 查找问题，按需读取一次运行

- `listQuestions(target, {query, limit})` 默认取最近 30 条，返回作者、提问时间、问题文本、运行状态和答复定位，省略答复正文。直接调用存储时，缺失 `questionId` 默认用 `runId`。重试同一问题时只有上层明确传回原问题 ID 才会合并展示。最新一次尝试占用原位置，先前过程仍可凭原 `runId` 获取。
- `readTurnWindow(target, {questionId, limit})` 默认取 10 轮，省略问题 ID 则取最近 10 轮。返回的 `items` 从旧到新排列。顶层 `pendingRequests` 覆盖整个会话，包括窗口以外的新请求。活跃时 `answer` 可以是部分正文，`version` 仅在收到公开终稿后有值。分享前还要确认该运行已成功且满足交付条件。
- 两个接口单页最多 100 轮。分别用原接口返回的 `before` 或 `after` 反向或正向翻页。一次只传 `questionId`、`before`、`after` 其中之一，保持筛选和身份不变。遇到 `BAD_CURSOR` 时重取原问题附近的窗口。不要把局部历史当成完整回放。顶层 `through` 是本次读取时已覆盖的会话公开序号，可用于后续增量订阅。
- `readRunDetails(target, {runId, after, limit})` 按公共序号读取过程，默认 100 条，最多 500 条。把非空的数字 `nextCursor` 原样传入下一次 `after`。这里没有运行边界和答复正文，序号可能不连续。工具按同一运行的 `callId` 计一次，审批通过不计入已执行工具。

## 存储与恢复

`openSqliteStore` 与 `openPostgresStore` 共用以上接口。新表随存储初始化创建。目录、问题、过程定位与公共事件在同一事务中提交，重复确认不会再次追加。旧会话首次访问时按每批 500 条公开事件补索引。无法确认归属的旧事件仍在原历史中，不推断作者或重试关系。大库升级前可由管理员逐会话执行 `store.workspace.rebuild({ownerId, sessionId})`。该操作锁定目标会话直到索引重建完成，保留个人视图和已读进度。公用日志缺失会报 `GAP`，应先检查原始数据。

`store.recover({leaseMs})` 在数据库中计算回收截止时间，与接单、提交、心跳共用数据库时钟。已有维护脚本仍可使用绝对毫秒时间 `before`。两种参数互斥。过期执行标记为中断并关闭未决提示，外部工具的实际效果仍需[查询回执](host-store.md#工具回执和故障核对)。

在仓库根目录运行 `node --test target/ts-runtime/test/workspace-store.test.mjs target/ts-runtime/test/host-store.test.mjs`。参照[测试库设置](host-store.md#本地验收)指定 PostgreSQL 环境变量可在两个数据库执行相同场景。测试包括两连接并发修改、权限过滤、主机时钟偏移、拒绝迟到写入、关闭未公开答复的待办，以及 10,400 条公开事件中定位第 47 个问题和双向翻页。
