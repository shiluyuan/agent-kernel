# 工作区的上下文压缩和个人记忆

工作区服务可以从 SQLite 或 PostgreSQL 读取已交付的问答，生成有上限的历史，再按相关性选入当前成员确认过的偏好。Rust worker 继续执行请求。Host 负责鉴权、读取和组装上下文，Node Client 负责检查作用域与历史预算。

## 接入已有 Host

示例使用本地单人工作区，允许同一成员在两个私人会话中使用个人记忆。生产环境从登录态解析 `ownerId` 和 `actorId`，并在每次调用授权函数时核验对应权限。模型可能复述记忆内容。多人可见的会话应另行判断能否授权 `recallMemories`。

`configure` 沿用[服务端配置](host-sdk.md)，返回工作进程参数与本轮执行设置。上下文组件和 Host 需要共用同一个 store 实例。启用 `context` 时不配置 `prepareResume`，保持 `resume` 关闭，由上下文组件独立提供 `execution.history`。预填历史、指定 `nativeSessionId` 或 `contextPlan` 时，组件会在读取记忆前返回 `CONFLICT`。

```js
import { randomUUID } from "node:crypto"
import { createKernelClient, createSessionContext } from "@shiluyuan/agent-kernel-client"
import {
  createAgentHost,
  createWorkspaceContext,
  createWorkspaceService,
  openSqliteStore,
} from "@shiluyuan/agent-host"

async function openPersonalWorkspace(configure) {
  const store = await openSqliteStore("workspace.sqlite")
  const host = await createAgentHost({ store, createClient: createKernelClient, configure })
  function authorize({ ownerId, actorId, sessionId }, action) {
    if (ownerId !== "personal" || actorId !== "alice") return false
    if (sessionId === undefined) return ["listMemories", "changeMemory"].includes(action)
    return ["orders", "notes"].includes(sessionId) &&
      ["submitTurn", "readTurnWindow", "recallMemories", "getReceipt"].includes(action)
  }
  const context = createWorkspaceContext({ store, createSessionContext, authorize })
  const service = createWorkspaceService({ host, context, authorize })
  return {
    service,
    async close() {
      await service.close()
      await host.close()
      await store.close()
    },
  }
}

async function saveAndAsk(service) {
  const me = { ownerId: "personal", actorId: "alice" }
  const state = await service.call(me, "listMemories", {})
  const key = "weekly"
  const action = state.items.some((item) => item.id === key) ? "correct" : "remember"
  await service.call(me, "changeMemory", {
    revision: state.revision,
    update: { action, key, content: "周报先列出阻塞项", hints: ["工单周报"] },
  })
  return service.call(me, "submitTurn", {
    sessionId: "orders",
    clientRequestId: randomUUID(),
    text: "工单周报应该先写什么？",
  })
}
```

提交成功的回执只说明请求已接收。可以用 `readTurnWindow` 读取最终结果，退出服务时按示例顺序关闭资源。使用 PostgreSQL 时以 `openPostgresStore(pool)` 打开，连接池由应用关闭。

## 记忆的权限和生命周期

- `ownerId` 是存储隔离边界。不同工作区使用不同的 `ownerId`。同一工作区中，成员之间的个人记忆互相隔离。`store.memories` 仅供可信服务调用。
- `listMemories` 返回当前版本与有效条目。调用 `changeMemory` 需要读取和修改权限。用户明确确认后，按键调用 `remember`、`correct` 或 `forget`。服务不会自动把聊天内容写成偏好。每人最多保存 128 条，编码后最多 512 KiB。
- 修改时提交上次读出的 `revision`。并发冲突返回 `CONFLICT`，客户端应重新读取并核对。纠正会整体替换内容、提示词和可选的 `expiresAt`。删除时只提交 `{ action: "forget", key: "weekly" }` 作为 `update`。到期时间按照数据库时钟判断。
- `useMemory: false` 或“本轮不要参考我的记忆”只影响这一轮。缺少 `recallMemories` 权限也会跳过记忆。[分支和重新生成](answer-versions.md)使用服务端核准的前文，跳过个人记忆和曾引用记忆的回答。
- 服务在准备上下文后和开始运行时复核会话进度、记忆版本与最早到期时间。队列派发会重新检查授权并重建提示，相关记忆版本发生变化时拒绝旧任务。已开始的请求无法撤回。
- 每次写入都更新该成员的记忆版本。使用过旧版本的回答及其后续衍生回答会被排除在新提示之外。删除不会改写已经发表的历史、用户再次输入的内容、备份或外部服务保存的数据。到期条目会被隐藏，并在下次修改时清理。
- SQL 存储使用普通 JSON。按需要配置数据库或磁盘加密、备份保留和访问控制。默认摘要和[中英文召回](memory-recall.md)均在本地处理，未调用向量服务。自定义摘要函数可以接触被压缩的问答，接入外部服务前需确认数据授权。

## 历史预算

默认读取当前成员在本会话中最新的 96 组候选问答，历史更长时保留开头的请求作为摘要素材。只选取每个问题的最新成功版本，并核查交付已完成。超过单条消息上限的问答会整组跳过。

默认历史预算为序列化后的 64 KiB、40 条消息。相关记忆最多 8 条，最多占历史预算的三分之一。近期问答按完整对保留。空间不足时，从较早的用户请求中摘录开头目标和近期约束，摘要默认上限 4 KiB。中间历史可能被省略。

可以在 `createWorkspaceContext` 传入 `maxBytes`、`maxMessages`、`summaryBytes`、`memoryLimit`、`summarize`。要控制模型 token 数，传入 `tokenBudget: { limit, reserve, count }`，由同步函数 `count(execution)` 使用对应模型的分词器计算完整输入。计数必须是非负安全整数。

宿主将计数交给本地 [Rust 预算规则](../src/policy/context.rs)。扣除 `reserve` 后仍超限时，先移除最旧的一整轮问答，剩最后一轮时优先移除摘要。每次移除后，宿主重新调用分词器计数。当前输入与选中的记忆始终保留，单独也放不下时请求返回 `INVALID_INPUT`。

## 本地验证

在仓库根目录使用 Node.js 24.9+ 和已安装 `wasm32-unknown-unknown` 目标的 Rust 工具链，构建 Worker 和本地预算模块后运行专项测试。测试通过本地回显 bridge 检查实际收到的输入，无需在线模型账号。

```bash
cargo build --locked
rustup target add wasm32-unknown-unknown
node target/ts-runtime/scripts/build-policy.mjs
node --test target/ts-runtime/test/workspace-context.test.mjs target/ts-runtime/test/memory-recall.test.mjs target/ts-runtime/test/single-agent.test.mjs
```

设置 `AGENT_HOST_TEST_PG_URL` 并安装 `pg` 后，同一命令会增加 PostgreSQL 用例。测试账号需有创建和删除专用 schema 的权限。
