# 用 Host SDK 搭建多会话应用

如果希望先看到界面，按 [UI Kit 的工作台指南](https://github.com/shiluyuan/agent-ui-kit/blob/main/docs/create-agent.md)生成 `workspace`。这条路线只需要两个基座，无需 Ark。已有登录系统和 API 时，可以单独使用下面的 Node.js 模块。

## 选对组件

| 组件 | 当前组合 | 来源和职责 |
| --- | --- | --- |
| Rust worker | 0.6.4 | [正式 Linux 发行包](https://github.com/shiluyuan/agent-kernel/releases/tag/v0.6.4)中的 `bin/agent-kernel`，执行一轮请求 |
| Node 客户端 | 0.7.0-rc.1 | 当前源码的 `bindings/node`，管理协议、事件确认与进程生命周期 |
| Host SDK | 0.1.0-rc.1 | 当前源码的 `bindings/host`，管理持久化会话、命令和工具回执 |
| UI Kit | 0.15.0-rc.1 | [候选组合清单](https://github.com/shiluyuan/agent-ui-kit/blob/main/cli/compatibility.json)，前端可选 |

Linux v0.6.4 发行包自带的 0.6.4 Node 客户端可以运行原有单机示例。多会话工作台从 npm 依赖加载表中独立的候选客户端。候选包尚未发布，以下步骤直接使用源码归档。

## 独立验证后端

使用 Linux x86_64、Node.js 24.9+、npm、GitHub CLI 和 Bash。在 Kernel 源码根目录执行。已有发行包时可直接将 `KERNEL_DIR` 指向已解压的目录。

```sh
set -e
APP="$(mktemp -d)"
mkdir -p "$APP/vendor"
gh release download v0.6.4 --repo shiluyuan/agent-kernel --dir "$APP/vendor"
(cd "$APP/vendor" && sha256sum -c SHA256SUMS)
tar -xzf "$APP/vendor/agent-kernel-0.6.4-linux-x86_64.tar.gz" -C "$APP"
export KERNEL_DIR="$APP/agent-kernel-0.6.4-linux-x86_64"
npm pack ./bindings/node --ignore-scripts --pack-destination "$APP/vendor"
npm pack ./bindings/host --ignore-scripts --pack-destination "$APP/vendor"
cd "$APP"
npm init -y >/dev/null
npm install ./vendor/shiluyuan-agent-kernel-client-0.7.0-rc.1.tgz ./vendor/shiluyuan-agent-host-0.1.0-rc.1.tgz
```

在新项目中将下列代码保存为 `main.mjs`，再执行 `node main.mjs`。第一次会看到用户消息和本地回显。第二次运行会复用同一请求编号，读取已保存结果，执行次数保持一次。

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

`created` 表示接单结果。执行成败以该 `runId` 的终态为准。新消息要换新的请求编号，丢回执时重试沿用原编号与原内容。并发发送到同一会话会收到 `BUSY`。不同会话可同时执行，部署时请按用户和总资源设置并发上限。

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

- `project(fact, lease)` 必须是纯函数。重放可再次调用，存储按来源序号和内容摘要决定能否追加。不要直接向浏览器转发工作进程原始记录。
- 真实引擎按[配置指南](first-run.md#配置真实引擎)安装。固定账号、引擎、工作区和策略后才启用 `resume: true`。更换账号、授权范围或引擎时使用新会话。数据库里的原生会话标识和消息属于私有数据。
- 注册写工具时用 `invokeTool(call, signal, lease)` 检查账号、操作权限和独立取消信号。外部系统的幂等键需包含执行身份和 `operationId`。返回可保存的 JSON 回执，例如 `{status:"succeeded", output:{receiptId}}`，避免放入凭据。结果未知时查询业务系统，再调用 `store.reconcileTool`。外部写入无法仅凭取消信号回滚。
- [存储和 PostgreSQL 示例](host-store.md)说明事务、游标与过期处理。正常关闭帧、可见终态和续接标识在同一事务提交后才确认。未收到终态的进程失联后，租约过期才标为中断，不会擅自重发任务。默认租约 60 秒，每 20 秒检查一次。多实例部署时请将审批、追问和停止请求路由到实际运行任务的实例。
- SDK 不创建公网服务。产品需要配置访问控制、限流、超时、日志脱敏和数据保留策略。回滚前停止接收新请求，排空活动执行，备份数据库和归档，整体恢复匹配的旧版本。

## 回归

在源码根目录执行以下命令。将 `CANDIDATE_DIR` 指向解压后的候选发行目录。跨版本测试让旧 worker 保留待决审批，切换新执行，最后回到旧版本。

```sh
KERNEL_BIN="$KERNEL_DIR/bin/agent-kernel" node --test test/host*.test.mjs
node test/upgrade.mjs "$KERNEL_DIR" "$CANDIDATE_DIR"
```
