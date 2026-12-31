# 把单 Agent 接入分组会话工作台

用户在项目里提问，排下一轮任务，离开页面后再回来处理审批。Rust worker 负责执行与事实事件。可选的 Node Host 负责接入产品身份、持久化回执、管理会话及交付。React 与 Vue 可以共用同一个 HTTP 接口。配套版本见[组件清单](host-sdk.md#选对组件)。

## 本机跑通

在 Linux 上准备 Rust 和 Node.js 24.9+。在 Kernel 源码根目录执行。

```sh
cargo build --locked --release
rustup target add wasm32-unknown-unknown
node target/ts-runtime/scripts/build-policy.mjs
node --input-type=module <<'JS'
import { createAgentHost, createWorkspaceService, openSqliteStore } from "./bindings/host/dist/index.mjs";
import { createKernelClient } from "./bindings/node/dist/index.mjs";
import { writeFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
const dir = await mkdtemp(resolve(tmpdir(), "agent-demo-"));
const config = resolve(dir, "kernel.json");
await writeFile(config, JSON.stringify({
  workspaces: { demo: dir }, backends: {},
  policies: { p: { backends: ["bridge-v1"], bridgeAgents: ["echo"],
    workspaces: ["demo"], capabilities: ["stream"] } },
  bridgeAgents: { echo: { program: { command: process.execPath,
    args: [resolve("examples/echo-bridge.mts")] }, capabilities: ["stream"] } }
}));
const store = await openSqliteStore(resolve(dir, "demo.sqlite"));
const host = await createAgentHost({
  store, createClient: createKernelClient,
  configure: () => ({
    clientOptions: { config, binary: resolve("target/release/agent-kernel") },
    execution: { backend: "bridge-v1", agentRef: "echo", policyRef: "p",
      workspaceRef: "demo", requiredCapabilities: ["stream"] }
  })
});
const user = { ownerId: "private-space", actorId: "local" };
const service = createWorkspaceService({
  host, authorize: (s) => s.ownerId === user.ownerId && s.actorId === user.actorId
});
try {
  const req = { sessionId: "orders", clientRequestId: "one", text: "核对工单" };
  const accepted = await service.call(user, "submitTurn", req);
  const replay = await service.call(user, "submitTurn", req);
  if (accepted.runId !== replay.runId) throw Error("unexpected duplicate");
  for (let i = 0; i < 100; i++) {
    const page = await service.call(user, "readTurnWindow", { sessionId: req.sessionId });
    if (page.items[0].delivery === "complete") {
      console.log(page.items[0].answer);
      break;
    }
    if (i === 99) throw Error("deadline");
    await wait(100);
  }
} finally {
  host.drain();
  await service.close();
  await host.close();
  await store.close();
  await rm(dir, { recursive: true, force: true });
}
JS
```

示例的回显进程只检查往返。接入实际引擎时，在服务端修改 [配置和引擎](first-run.md)。调用前绑定模型、工作目录、策略、凭据和工具白名单，浏览器只传允许选择的业务标识。

## 身份、权限与事件

`createWorkspaceApi({service, authenticate})` 返回 Node HTTP handler。将其挂到产品已校验来源与防跨站请求的路由上，保留 `/workspace/<方法名>` 路径。只接收 POST JSON 对象，请求上限为 64 KiB。鉴权失败返回 403。无权读取的分享可以返回 404。配置冲突、目标失效、会话忙或游标过期返回 409。未启用的功能返回 422。不要将客户端输入直接合并到执行配置中。

- `authenticate(req)` 从已验证登录态解析 `{ ownerId, actorId }`。前者为产品分配的稳定资源域，后者是本次操作人。个人场景可按账号和空间映射独立资源域。团队场景需要同一域内的成员权限。分享也限定在当前资源域内。
- 必须提供 `authorize(scope, action, input)`，只有显式返回 true 才放行。列表、具体会话、提交、审核、读取文件、创建分享和接收分享分别判断。权限检查需能处理能力探测和缺少具体目标的情况，执行前再校验完整请求。共享会话不要同时开放绕过成员权限的旧版个人路由。
- 会话可见范围不同时，提供 `visibleSessionIds(scope)` 返回服务器核准的 ID 集合，先过滤再分页。新会话 ID 也应在服务端登记。分享通过单独的授权路径读取，接收者只需要获准读取指定快照。成员、账号或空间发生变化时更新客户端授权代次，销毁原控制器和缓存。旧版 SSE 每批发送前和空闲心跳时也会重新校验身份，可选配 `authorize`。
- 默认投影仅保留公开回答。启用审批与追问须在 Host 的 `project` 中投影经过脱敏的请求和可选项，包括结束事件。只有当前已公开且仍有效的选项可以被接收。待办用 `pendingRequests` 独立查询，不依赖目录分页或当前历史窗口。

## 请求、排队与控制

| 操作 | 输入与状态 |
| --- | --- |
| `describeSession` | 传入 sessionId，按当前授权和执行返回可用功能。补充本轮只在掌握原生轮次的执行实例上展示，跨实例可按运行路由能力查询 |
| `submitTurn` | sessionId、clientRequestId、text。默认直接发送。`mode: "queue"` 排到队尾，返回 `queued`。`mode: "insert"` 把补充消息交给当前执行，返回注入回执。没有活动执行时返回 `STALE_LEASE` |
| `getReceipt` | 同一操作者提供原 sessionId 和 clientRequestId。返回原回执或 null。不同意图复用同一 ID 会冲突 |
| `submitControl` | 同时绑定 runId。approve 带 requestId 和 optionId，answer 带 requestId 和 answers，steer 带 expectedTurnId 和 text，cancel 绑定原运行。submitted 表示已登记，取消必须等已确认终态 |
| `reorderQueuedTurn` | 传入 queueRequestId 和 beforeRequestId 或 afterRequestId，将 readTurnWindow 返回的 queuedRevision 作为 expectedQueueRevision 传入。版本不一致时返回冲突，事务内重新排列当前操作者的排队轮次并返回新的 revision 与 position 列表 |
| `cancelQueuedTurn` | 传入 queueRequestId。只撤销尚未开始的队列项，重复调用返回同一个 cancelled 回执 |
| `readTurnWindow` | 最近 10 轮，携带交付概况、可读文件版本、queued 列表和 queuedRevision。旧游标失效时按 questionId 重新定位。大文件和过程详情分别按需获取 |

`prepareTurn(scope, request, settings)` 负责把引用解析为获准的文件、选区和技能，并返回 `{settings, input, references, skills, configRevision}`。版本必须来自实际解析结果。请求的 `modelId` 需要与选定的模型相符。配置可通过 `expectedConfigRevision` 固定。未提供解析器时引用、技能与固定配置会被拒绝。引用上限 64 个，解析后的输入上限 20,000 个 UTF-16 代码单元。大文件只传入所需摘要和获准的结果引用。

队列按数据库记录顺序处理，默认保留 24 小时。再次调度时重查权限、版本、实际输入和执行配置摘要。解析器应保持确定性且不执行外部写入。队列会在数据库暂存用户原文与引用，请为数据库设置适当的访问控制与保留策略。每个 Host 使用一个服务实例，默认每 500 毫秒检查一次。控制请求默认 60 秒过期。实例间使用同一 PostgreSQL 库，本机可用 SQLite。调度、续租、回收均依赖数据库时间。控制回执丢失时保留 unconfirmed，不自动重发已转交的决定。

`readTurnWindow` 在同一个数据库快照中读取 `queued` 和 `queuedRevision`。拖动时传入 `expectedQueueRevision`，收到 `CONFLICT` 后重新读取窗口。省略前后锚点可把项目移到末尾。每次拖动只交换当前操作者自己的队列位置。移到原位或重复撤销不会增加版本。入队、出队、拒绝、过期、撤销和实际换序均会更新版本。此版本按会话生成，其他参与者写入也可能使其失效。

调度器准备输入后，会在创建执行的同一事务中重新核对队首、请求签名和有效期。如果准备期间有人拖动或撤销了该项，旧的调度尝试会回滚，由下次调度按最新顺序处理。若希望某个排队任务下一轮优先执行，使用 `reorderQueuedTurn`。

## 中断、结果和续答

通过 `delivery` 核对工具状态、答案和必要后台任务。执行成功但缺证据的回答仍可能是部分交付。后台任务必须有明确的完成通知、截止时间和版本关联。详见[版本化结果和分享](results.md)。

只有产品配置了 `prepareResume(scope, {turn, delivery}, settings)`、当前策略允许并且用户明确提交带 `resumeRunId` 的请求，才会续答。回调先验证可读的检查点、文件版本、工具回执和预算。无法安全继续时返回 null，允许时返回 `{checkpointId, input, settings}`。服务在事务中再次确认这是最新一次执行且证据没有变化，随后用同一个 questionId 登记新的 runId。已确认写操作不应在续答提示中再次发起。外部操作结果未知、缺少必要任务关联或检查点不可验证时保持中断，先对账。已结束的历史和分享快照保持不变。

## 升级、回退与验证

先备份库，安装新的 Host、Client 与 worker，再切换 UI。历史事件不改写，首次访问旧会话时补建索引。参见[目录、读进度和索引重建](workspace-store.md)。退役时调用 `host.drain()` 停止接单，保留控制转发直到已有执行结束。依次关闭 Service、Host 和 Store。回退前先处理排队记录、未确认操作和有效分享，保留兼容的查询和撤销入口。

```sh
npm ci --prefix bridges/sdk-node
cargo test --locked --all-features
cargo build --locked --release
rustup target add wasm32-unknown-unknown
node target/ts-runtime/scripts/build-policy.mjs
node target/ts-runtime/scripts/build-gateway.mjs
KERNEL_BIN="$PWD/target/release/agent-kernel" node --test target/ts-runtime/test/*.test.mjs
```

配置独立测试库的 `AGENT_HOST_TEST_PG_URL` 和可导入的 `AGENT_HOST_TEST_PG_MODULE` 可再运行 PostgreSQL 分支。子进程故障注入测试在 Linux 上执行。原客户端继续使用 [Host SDK](host-sdk.md)。

## 给工作台增加单 Agent 能力

从 [Kernel v0.7.0](releases/v0.7.0.md#下载与核验) 获取 Rust worker 0.7.0、Node Client 0.7.0 和 Host SDK 0.5.0。配套前端使用 [UI Kit v0.24.0](https://github.com/shiluyuan/agent-ui-kit/releases/tag/v0.24.0)。记录两套附件的校验值，并在升级前演练[恢复和回退](releases/v0.7.0.md#升级与回退)。

| 使用场景 | 启用方式 | 应用需要实现的部分 |
| --- | --- | --- |
| 多轮问答、长对话压缩、偏好更正与删除 | [创建工作区上下文](workspace-context.md)，通过 `context` 注入服务 | 读取和召回权限、摘要预算、数据库访问控制 |
| 修改问题后分支、重新生成和版本对比 | [回答版本](answer-versions.md)，通过 `describeSession` 分别声明 `branch`、`regenerate`、`versions` | 验证来源和目标会话，给每次操作分配幂等键 |
| 外部工具丢回执、执行指标、交付检查与技能审核 | [把 supervisor 注入 Host](workspace-supervisor.md) | 可信扩展目录、业务幂等键、查询接口、价格与批准权限 |

重建历史时需要全新的执行上下文。保持 `resume` 关闭，省略 `prepareResume`。如果产品依赖引擎原生会话和断点续答，保留原来的服务实例，并使用独立的服务配置提供重建历史的会话。两种方式不要同时用于同一个会话。工作区的版本操作不会复制工具调用，也不会自动覆盖已分享的回答。

升级已有库前先备份。在预发布环境用真实权限配置打开已有库，验证旧会话索引重建、回执查询和只读访问。新增的个人记忆、版本来源、工具回执及审核记录需要纳入保留和清理策略。回退时停止接单、等待活动租约结束，再恢复与旧服务匹配的数据库和构建产物。


## Prompt injection（立即插入）

`submitTurn` 的 `mode: "insert"` 不会创建下一轮，也不会唤醒新的模型回合。它把用户文本以 `source: "user"` 持久化到当前活动 run 的注入收件箱，按提交顺序保留。协商得到 `prompt-injection` 的本地适配器会按顺序调用 `run.inject`。Worker 产生最终 `prompt.injection` 时，宿主在写入事件的同一事务中更新对应租约和请求的回执。没有原生通道的适配器可调用 `readPromptInjections` 读取待处理文本，纳入模型请求后调用 `applyPromptInjection` 确认。

仅当会话有活动执行、服务可接收请求，且用户同时具备提交与注入权限时，`describeSession.capabilities.insert` 才为真。应用可按此状态启用“立即插入”。跨实例提交时，由持有执行租约的实例投递。所有注入都绑定当前执行代次，即使后续复用相同的 `runId`，也无法读取或确认上一代遗留的消息。

| 回执状态 | 含义 |
| --- | --- |
| `submitted` | 已存入收件箱，等待适配器读取或投递 |
| `accepted` 且 `delivery: "deferred"` | 原生通道已暂收，仍需最终投递事件 |
| `applied` | 已确认纳入上下文，不表示模型一定采纳了补充要求 |
| `rejected` | 适配器或投递策略拒绝了请求 |
| `expired` | 到期或执行结束时尚未投递 |
| `unconfirmed` | 已尝试投递，结果尚无法确认，需核对回执。不要自动重发 |

执行正常结束、取消或回收时，宿主会在同一事务中结算未完成的注入并清理待投递正文。早于 RPC 返回的最终事件仍然有效，延迟回调无法覆盖已提交的结果。适配器应按客户端请求 ID 幂等确认。升级前未绑定租约的历史记录一旦匹配到已结束的执行，也会从收件箱排除。

`readPromptInjections` 先按参与者和 `runId` 筛选，再按提交顺序读取，默认 32 条，最多 128 条。读取不会延长有效期。确认时以数据库时钟为准，已到期或所绑定的原生租约已结束的待处理请求会返回 `CONFLICT`。重复确认已成功的请求仍返回原有 `applied` 回执。若曾发出请求但传输中断，超时后回执仍为 `unconfirmed`，需要核对投递结果。

`mode: "queue"` 仍表示执行一轮新的用户回合。`submitControl` 的 `steer` 仍是另一种能力，它允许支持该协议的引擎在当前 turn 中处理 next-step 输入。两者不互相替代。
