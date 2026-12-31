# 按预算续接原生会话或回放已授权历史

同一个会话换模型、切换引擎或修改旧消息时，可以用 `run.preview` 检查本轮将使用哪些历史，再用 `run.start` 执行。两条命令共用 Rust 的准入和上下文选择逻辑，启动时会重新检查。预检不会调用模型。普通单轮 Worker、进程池和[常驻服务](kernel-server.md)均支持此可选参数。

宿主应先鉴权，在独占会话租约内读取同一份已提交的授权快照。只传当前用户仍可见、允许发送给所选模型的历史和工具结果。不要把来自浏览器的 `previous`、版本号、授权信息或原生会话 ID 直接转发给 Worker。

## 首次接入

下面的 `client` 是已有的 Kernel 客户端，事件仍按[宿主协议](host-protocol.md)先持久化再 ACK。请将工作区、策略和模型替换为本机配置。旧应用可继续使用 `history` 或 `nativeSessionId`。启用 `contextPlan` 时省略这两个字段，包括空的 `history`。

```js
import { randomUUID } from "node:crypto";

const spec = {
  executionId: randomUUID(), runId: randomUUID(), epoch: randomUUID(),
  sessionId: "s1", workspaceRef: "project", policyRef: "default",
  backend: "codex", model: "model-a", requiredCapabilities: ["stream"],
  input: "现在应检查哪个文件？",
  contextPlan: {
    actorId: "alice", bindingRevision: "deployment-8", historyRevision: "h3",
    budget: {
      maxTokens: 8192, reserveTokens: 1024, overheadTokens: 512,
      maxMessages: 5, maxHistoryBytes: 32768,
    },
    turns: [
      { id: "t1", user: "只分析前端。", assistant: "好的。" },
      { id: "t2", user: "入口在哪里？", assistant: "入口在 src/index.ts。",
        tools: [{ callId: "c1", name: "find_entry", status: "succeeded",
          input: { root: "src" }, output: "src/index.ts" }] },
    ],
    summary: { historyRevision: "h3", throughTurnId: "t1", text: "用户限定只分析前端。" },
  },
};
const check = await client.preview(spec);
if (!check.valid) throw Error(check.reason);
console.log(check.contextReport);
const { contextReport } = await client.start(spec);
const closed = await client.completion;
```

上例最多容纳 5 条消息。最近一轮的用户消息、工具调用、工具结果和助手回答占 4 条，剩下的 1 条用于已授权的早期摘要。报告中 `action` 为 `replay`，`keptTurns` 为 1，`summarizedTurns` 为 1，`omittedTurns` 为 0。工具记录以带有历史标记的 JSON 文本进入用户上下文，Worker 不会执行这些历史调用。

## 原生续接的条件

仅在上一轮成功、清理已确认、没有未对账的副作用且提交完成后，才保存续接绑定。宿主将 `runtime.session_bound` 取得的原生 ID、实际使用的路由、提交后的快照版本和末轮 ID 一并保存。下轮重新鉴权后可附上这条记录。

```js
spec.contextPlan.previous = {
  actorId: "alice", sessionId: "s1", workspaceRef: "project", policyRef: "default",
  bindingRevision: "deployment-8", historyRevision: "h3", throughTurnId: "t2",
  backend: "codex", model: "model-a",
  nativeSessionId: trustedNativeId, contextTokens: measuredContextTokens,
};
```

若上一轮设置了 `botRef`、`agentRef`、`credentialRef`、`modelRef`、`providerRef`、`modeId`，应保存对应字段。使用模型配置时，`model` 和 `reasoningEffort` 填解析后的实际值，`modelRef` 和 `providerRef` 填实际命中的配置和网关标识。即使两个配置最终使用同名模型，切换配置也将触发回放。使用扩展时，`extensionRevision` 填本轮所选扩展生效时的注册表版本。

| 条件 | 结果 |
| --- | --- |
| 调用者、工作区、会话、策略或 Bot 与旧绑定不符 | 拒绝，返回 `context_scope_mismatch` |
| 显式传入 `forkAtTurnId` | `fork`，只取截至该轮的历史，包含该轮 |
| 已绑定快照的版本或末轮 ID 变化 | `fork`，只取宿主重新授权后的快照 |
| 模型、引擎、思考强度、凭据或配置版本变化 | `replay`，不向新引擎传递旧原生 ID |
| 原生续接未获准、原生用量未知或超出预算 | `replay`，使用可移植的历史 |
| 身份、快照与路由均匹配，原生用量在预算内 | `resume`，只发送原生 ID 和本轮输入，不重复注入历史 |
| 未传旧绑定 | 有历史时 `replay`，空历史时 `fresh` |

`fork` 表示从已授权的历史前缀启动新的原生上下文。若产品要保留两条独立分支，由宿主分配新的逻辑会话并保存分支关系，向新会话传入授权快照和分支点，省略旧会话的 `previous`。进程是否复用由调度器另外决定。

- `bindingRevision` 由宿主生成。账号、凭据版本、工作区实际位置、权限范围、工具清单、系统指令、模型网关配置变化时更新。版本字段不得包含凭据或提示词正文。常驻服务将 `actorId` 和 `bindingRevision` 一同用于划分可复用的引擎进程，历史版本变化本身不会触发进程退役。仍须遵循[服务的信任边界](kernel-server.md#安全边界)。
- `historyRevision` 应标识完整的已授权历史。更正、删除、撤回、重新生成或访问范围改变时必须更新。Worker 只比较宿主给出的版本和末轮 ID，无法从版本号验证历史正文。不要将旧摘要改标为新版本。
- `contextTokens` 是宿主确认的原生上下文占用，缺失或零时回退至可移植历史。不应使用本轮输出用量或 `contextReport.inputTokens` 替代。
- 原生续接遭引擎拒绝后，本轮不会自动重新执行。应先对账，再根据已确认结果决定下一次请求。

## 预算、摘要与限制

[Node 会话上下文](context.md)和 Worker 共享整轮消息与字节计费规则。两者对空历史的报告遵循各自的序列化方式。Worker 省略空历史，`historyBytes` 为 0。Node 返回 `[]`，`stats.bytes` 为 2。Worker 用剩余空间容纳已有的授权摘要，Node 开启摘要回调时会先为新摘要预留空间。

1. 先从 `maxTokens` 扣除输出预留 `reserveTokens`，再计入 `overheadTokens`、系统提示、当前输入和文本附件。必需输入超预算时返回 `context_budget_exceeded`。宿主应在 `overheadTokens` 中计入协议、工具描述、视觉输入和引擎额外指令。存在图片时必须提供正数的额外预算。
2. Worker 默认按 UTF-8 字节数估算文本开销，报告 `tokenCounter: "utf8-bytes"`。计数包含 JSON 转义、分隔符和历史包装文本，不能用作供应商账单或精确的模型用量。嵌入 Rust 时可给 `ContextPlan::select` 传入实际分词函数。自定义计数器分别接收系统提示、各文本附件和完整的拼接后用户输入。
3. 回放总是从最近一轮开始，按整轮向前取连续历史，遇到第一轮放不下就停止。每轮 ID 在快照内唯一，工具调用 ID 在本轮内唯一。工具状态只允许 `succeeded`、`failed`、`denied`。调用与结果是同一条结构化记录。仅在摘要版本匹配、覆盖的前缀已完全退出窗口且摘要放得下时才加入它。摘要由宿主提供，不会额外调用模型。
4. 可提交至多 1024 轮候选记录，每轮最多 63 对工具调用与结果。回放窗口最多 128 条消息及 256 KiB 序列化历史，可用 `maxMessages`、`maxHistoryBytes` 调低。整个请求仍受 2 MiB 物理帧上限约束。需要保留最近一轮时，宿主可在启动前检查 `keptTurns`。如果最新一轮过大，可能没有任何完整历史进入本轮。
5. `contextReport` 只包含决策、原因和计数。对于原生续接，`keptTurns` 代表绑定快照的轮数，`messages` 和 `historyBytes` 为零。显式分支点之后的记录不参与统计。预检和启动都不会把历史、摘要或原生 ID 写入该报告。

## 本地验证

从源码运行 Node 用例时，Rust 工具链需安装 `wasm32-unknown-unknown` 目标。在仓库根目录运行以下命令。

```sh
cargo test --locked --all-features context::
cargo build --locked
rustup target add wasm32-unknown-unknown
node target/ts-runtime/scripts/build-policy.mjs
KERNEL_BIN="$PWD/target/debug/agent-kernel" node --test target/ts-runtime/test/context-plan.test.mjs target/ts-runtime/test/context.test.mjs
```

集成测试使用真实常驻 Worker 和本地模拟引擎，验证 Node 与原生 Worker 的整轮边界、预检与启动一致性、重复启动去重、原生续接、切换引擎、编辑历史以及跨身份拒绝。无需外部模型。
