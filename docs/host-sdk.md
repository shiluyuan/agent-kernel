# 用 Host SDK 搭建多会话应用

在已有 Node.js 服务里接入 `createAgentHost`，每个账号可拥有多个会话。每个会话同时处理一次执行，其他会话可以并行。下面用同一请求启动两次程序，验证历史落盘和重复请求的处理。想直接操作界面，可先[生成工作台或多助手项目](product-quickstart.md#生成独立应用)。

## 选对组件

| 组件 | 版本 | 在哪里运行 |
| --- | --- | --- |
| [Linux x86_64 worker](https://github.com/shiluyuan/agent-kernel/releases/tag/v0.6.4) | 0.6.4 | 每轮一个进程，启动与清理引擎 |
| [Node Client](../bindings/node/package.json) | 0.7.0-rc.4 | 宿主侧控制协议和事件确认 |
| [Host SDK](../bindings/host/package.json) | 0.5.0-rc.3 | 宿主侧处理会话、去重、公开历史、控制和工具回执 |
| [UI Kit 与 CLI](https://github.com/shiluyuan/agent-ui-kit/blob/main/cli/compatibility.json) | 0.24.0-rc.3 | 可选的 React 和 Vue 3 界面及示例服务 |

Host SDK 的 `peerDependencies` 要求精确匹配 Client 版本。Linux 归档内的 0.6.4 客户端仅供原有示例使用。下文从本地 tgz 安装候选包，不需要 npm 注册表提供这两个版本。

## 独立验证后端

使用 Linux x86_64、Node.js 24.9+、npm、GitHub CLI、tar、sha256sum 和 Bash。在空目录中依次执行。先取得稳定 worker。

```bash
set -e
WORKER=agent-kernel-0.6.4-linux-x86_64.tar.gz
gh release download v0.6.4 --repo shiluyuan/agent-kernel \
  --pattern "$WORKER" --pattern "$WORKER.sha256" --dir worker
(cd worker && sha256sum -c "$WORKER.sha256")
tar -xzf "worker/$WORKER" -C worker
export KERNEL_DIR="$PWD/worker/agent-kernel-0.6.4-linux-x86_64"
export KERNEL_BIN="$KERNEL_DIR/bin/agent-kernel"
```

再从下面两种方式中任选一种获取候选包。[候选版](releases/v0.7.0-rc.4.md)附件可见后可直接下载。

```bash
gh release download v0.7.0-rc.4 --repo shiluyuan/agent-kernel \
  --pattern '*.tgz' --pattern SHA256SUMS --dir packages
(cd packages && sha256sum -c SHA256SUMS)
```

若附件尚不可用，在空的 `packages` 目录中从匹配的源码打包。下面固定到本候选版本的代码基线。

```bash
git clone https://github.com/shiluyuan/agent-kernel.git source
git -C source checkout --detach 891254c581bb1f7422d4e96a19eb6891b1498d2a
mkdir -p packages
npm pack --ignore-scripts --pack-destination "$PWD/packages" ./source/bindings/node ./source/bindings/host
(cd packages && sha256sum *.tgz > SHA256SUMS)
```

在同一目录安装两个包。自行生成的摘要仅用于复核本次打包的字节。请保留来源提交、包文件和锁文件。

```bash
npm init -y >/dev/null
npm install ./packages/shiluyuan-agent-kernel-client-0.7.0-rc.4.tgz \
  ./packages/shiluyuan-agent-host-0.5.0-rc.3.tgz
npm ls @shiluyuan/agent-kernel-client @shiluyuan/agent-host --depth=0
```

将下列代码保存为 `main.mjs`。它会在当前目录创建 `echo.json` 和 `sessions.sqlite`，只授权本地回显进程。

```js
import { resolve } from "node:path";
import { writeFile } from "node:fs/promises";
import { createKernelClient } from "@shiluyuan/agent-kernel-client";
import { createAgentHost, openSqliteStore } from "@shiluyuan/agent-host";

const root = process.env.KERNEL_DIR;
const config = resolve("echo.json");
await writeFile(config, JSON.stringify({
  backends: {}, workspaces: { demo: process.cwd() },
  policies: { demo: {
    workspaces: ["demo"], backends: ["bridge-v1"],
    bridgeAgents: ["echo"], capabilities: ["stream"]
  } },
  bridgeAgents: { echo: {
    program: { command: process.execPath, args: [resolve(root, "examples/echo-bridge.mjs")] },
    capabilities: ["stream"]
  } }
}), { mode: 0o600 });
const store = await openSqliteStore("./sessions.sqlite");
const host = await createAgentHost({
  store, createClient: createKernelClient,
  configure: () => ({
    clientOptions: { binary: resolve(root, "bin/agent-kernel"), config, env: {} },
    execution: {
      backend: "bridge-v1", agentRef: "echo", workspaceRef: "demo",
      policyRef: "demo", requiredCapabilities: ["stream"]
    }
  })
});
const scope = { ownerId: "local", sessionId: "room" };
try {
  const { runId, created } = await host.start(scope, {
    input: "我的第一条消息", clientRequestId: "first-message"
  });
  console.log({ runId, created });
  for await (const page of host.pages(scope, { signal: AbortSignal.timeout(15000) })) {
    for (const e of page.events) console.log(e.sequence, e.type, e.data);
    if (!page.active && !page.hasMore) break;
  }
} finally {
  await host.close();
  await store.close();
}
```

```bash
node main.mjs
node main.mjs
```

第一次输出 `created: true`、一条用户消息、一条同文回复和 `run.status` 的 `succeeded`。第二次输出相同的 `runId`、`created: false` 和同一组历史。示例每次从序号 0 读取，所以两次都会打印历史。真实应用应记录已处理的公开序号，在重连时传入 `after`。

若未看到终态，先检查 `KERNEL_DIR` 是否仍指向解压目录，运行 `"$KERNEL_BIN" --version`，再核对数据库写权限。示例中的 15 秒限制只停止订阅。`host.close()` 会请求停止尚未结束的本机任务，正常部署应先停止接单，等任务完成后再关闭宿主和存储。

## 同一房间里并行运行三位助手

[多助手模板](https://github.com/shiluyuan/agent-ui-kit/blob/main/examples/workspace/team.js)把房间作为界面分组。策划、工程和评审各有一个会话，服务端分别接单、订阅历史和保存原生续接标识。选中三人就会启动三次执行。单独追问评审时，另外两人的历史不变。

在上例 `try` 块的末尾、`finally` 之前加入下面的代码。假设 `ownerId` 已通过认证，服务端已核准房间和成员。示例把请求保留在内存中，跨进程恢复时应从持久化的发件记录取得原请求。

```js
const room = crypto.randomUUID();
const members = ["plan", "build", "review"].map((role) => ({
  scope: { ownerId: "local", sessionId: `team_${room}_${role}` },
  request: { clientRequestId: crypto.randomUUID(), input: "给出一次升级的验收要点" }
}));
const send = ({ scope, request }) => host.start(scope, request);
const results = await Promise.allSettled(members.map(send));
await Promise.all(results.map(async (result, i) => {
  const { scope } = members[i];
  if (result.status === "rejected") {
    console.warn(scope.sessionId, result.reason.code);
    return;
  }
  const { runId, created } = result.value;
  const signal = AbortSignal.timeout(15000);
  for await (const page of host.pages(scope, { signal })) {
    const end = page.events.find(e => e.runId === runId && e.type === "run.status");
    if (end) {
      console.log(scope.sessionId, runId, created, end.data.status);
      return;
    }
  }
  console.warn(scope.sessionId, runId, "请核对历史");
}));
```

`Promise.allSettled` 保留每个成员的受理结果。某一位失败时，其余成员可能已经执行。按下表处理单独的请求。

| 情况 | 宿主处理 |
| --- | --- |
| 发送后没有收到回执 | 重新鉴权，沿用原 `ownerId`、`sessionId`、`clientRequestId` 和原文，例如 `await send(members[1])`。已受理时返回原 `runId`、当前状态和 `created: false`，即使已经取消或结束也不会重跑 |
| 两位成员碰巧使用相同请求编号 | 存储按 `(ownerId, sessionId, clientRequestId)` 去重。不同会话独立接单，各有自己的公开序号和游标 |
| 同一会话改写原请求 | 原编号配不同输入会收到 `CONFLICT`。有意发送新消息或重新执行已结束任务时，创建新编号。同一会话仍有活动执行时，新请求返回 `BUSY` |
| 只停止工程成员 | 用该成员的 `scope` 与已受理的 `runId` 调用 `await host.cancel(scope, runId)`。串用其他成员的运行会返回 `STALE_LEASE`。`requested: true` 仅表示已请求停止，最终以对应的 `run.status` 为准 |

`created: true` 表示本次接单创建了执行。实际完成情况通过 `host.history` 或 `host.pages` 查询。数据连接断开不会取消执行。模板中的草稿和未确认请求仅留在当前页面，刷新后先核对已保存的历史。

**本机模板的边界**　[示例服务](https://github.com/shiluyuan/agent-ui-kit/blob/main/examples/workspace/server.mjs)监听 `127.0.0.1`，多助手固定使用 `local-team`，三位成员共用 `project` 工作区和 `default` 策略。会话历史独立，成员仍可访问策略允许的同一批文件。真实模型模式由服务端选择角色提示词，按成员分别发起请求。使用 `systemPrompt` 时，除 `stream` 和 `native-resume` 外，还要在服务端策略中允许 `system-prompt`。Codex 创建和续接线程时都把角色提示传给 `developerInstructions`。若要隔离文件访问，为各成员分别授权工作区和工具。多人服务还要在读取历史、订阅事件及执行控制前核对成员权限，按账号及服务容量限制并发。

## 连接已有前端

`createHostApi({ host, authenticate, backend })` 返回 Node HTTP 请求处理器。将它挂到产品自己的认证、中间件和同源保护之后。每次请求由 `authenticate(req)` 从服务端登录态确定账号，拒绝访问时抛出异常。会话 ID 在该账号内唯一。使用团队会话时还需检查成员权限。配置 `configure(scope)` 时从服务端授权表选择工作区、策略与模型，返回空值即拒绝执行。

| 路径 | 用途 |
| --- | --- |
| `GET /sessions` | 当前账号的会话列表、标题、游标、活动任务 |
| `GET /history?sessionId=room&after=0` | 每页至多 500 条，按 `nextCursor` 继续，直到 `hasMore` 为假 |
| `GET /events?sessionId=room&after=0&format=page` | SSE 增量页，支持 Last-Event-ID。省略 format 时每帧发送一条事件 |
| `POST /run` | JSON 传 `sessionId`、`input`、`clientRequestId`，受理后返回 202 和 `runId` |
| `POST /cancel` | 传 `sessionId`、`runId`，只停止匹配执行。断开订阅不会自动停止任务 |
| `POST /resolve` | 传 `sessionId`、`runId`、`requestId`、`clientRequestId` 及二选一的 `optionId` 或 `answers` |

默认公开投影只包含会话的用户正文、助手正文和运行状态。使用审批或追问时，像[工作台服务](https://github.com/shiluyuan/agent-ui-kit/blob/main/examples/workspace/server.mjs)一样显式投影已授权的待决事件和后续结果。仅在仍有效的执行上接受已公开的选项。重复操作使用同一个请求 ID。未确认结果应查询原请求的事件，避免提交相反的决定。

## 权限、工具与恢复

- 按[能力检查与扩展接入](capability-center.md)调用 `resolveCapabilities`，将公开状态和版本传给界面。执行前重新读取服务端策略和目录，调用 `requireCapabilities` 拒绝过期、跨会话或不可用的选择。
- `project(fact, lease)` 必须是纯函数。重放可再次调用，存储按来源序号和内容摘要决定能否追加。不要直接向浏览器转发工作进程原始记录。
- 真实引擎按[配置指南](first-run.md#配置真实引擎)安装。固定账号、引擎、工作区和策略后才启用 `resume: true`。更换账号、授权范围或引擎时使用新会话。数据库里的原生会话标识和消息属于私有数据。
- 注册写工具时用 `invokeTool(call, signal, lease)` 检查账号、操作权限和独立取消信号。外部系统的幂等键需包含执行身份和 `operationId`。返回可保存的 JSON 回执，例如 `{status:"succeeded", output:{receiptId}}`，避免放入凭据。结果未知时查询业务系统，再调用 `store.reconcileTool`。外部写入无法仅凭取消信号回滚。
- [存储和 PostgreSQL 示例](host-store.md)说明事务、游标与过期处理。正常关闭帧、可见终态和续接标识在同一事务提交后才确认。未收到终态的进程失联后，租约过期才标为中断，不会擅自重发任务。默认租约 60 秒，每 20 秒检查一次。多实例部署时请将审批、追问和停止请求路由到实际运行任务的实例。
- SDK 不创建公网服务。产品需要配置访问控制、限流、超时、日志脱敏和数据保留策略。回滚前停止接收新请求，排空活动执行，备份数据库和归档，整体恢复匹配的旧版本。

## 需要跨轮续接时

- 单人侧栏可使用 [`openSingleAgent`](single-agent.md) 存储分支和显式记忆。用户要求本轮跳过记忆时，按[召回规则](memory-recall.md)处理。
- 对接 AG-UI 时，使用 [`openAgentTurns`](agent-turns.md) 保存工具和人工问题。工具写入丢失响应后，先[按原操作编号查询回执](tool-receipts.md)。`modelStep` 处理模型步骤的失败和重试，不负责执行写工具。
- 显示偏好使用独立的[配置分层、版本冲突与回滚](preference-store.md)接口。服务端独立判断权限。

## 回归

在 Kernel 源码根目录执行以下命令，沿用前文的 `KERNEL_BIN`。`test/host-team.test.mjs` 使用三个实际 worker 和本地 ACP 测试进程，覆盖跨会话的同号重试、不同审批结果和单独取消。

```bash
KERNEL_BIN="$KERNEL_BIN" node --test test/host*.test.mjs test/capabilities.test.mjs
node --test test/agent-turns.test.mjs test/receipt-recovery.test.mjs test/recovery-p0.test.mjs
```

若另有两个完整的 Linux 解压目录，可执行 `node test/upgrade.mjs "$PREVIOUS_DIR" "$CANDIDATE_DIR"` 检查跨版本切换。仅升级 Node 包时按[候选版升级与回退](release.md#候选版升级与回退)验收。
