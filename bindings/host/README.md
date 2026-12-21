# Agent Host SDK

用 `@shiluyuan/agent-host` 为已有 Node.js 服务增加会话历史、SSE 重连、独立取消、审批、追问和工具回执。Host SDK **0.5.0-rc.3** 精确依赖 Node Client **0.7.0-rc.4**，执行时复用 Linux worker **0.6.4**。服务端示例使用 Node.js 24.9+。

[English quickstart](https://github.com/shiluyuan/agent-kernel/blob/main/README.en.md#verify-a-retry) · [配置服务端和运行首轮](https://github.com/shiluyuan/agent-kernel/blob/main/docs/host-sdk.md) · [SQLite 与 PostgreSQL](https://github.com/shiluyuan/agent-kernel/blob/main/docs/host-store.md) · [生成工作台](https://github.com/shiluyuan/agent-ui-kit/blob/main/docs/create-agent.md)

## 安装候选版

准备 Linux x86_64、Bash、GitHub CLI、tar、sha256sum 和 npm。在空目录下载[稳定版 worker](https://github.com/shiluyuan/agent-kernel/releases/tag/v0.6.4)。归档自带的 0.6.4 客户端仅用于原版示例。Host SDK 使用下面单独安装的客户端。

```bash
set -e
WORKER=agent-kernel-0.6.4-linux-x86_64.tar.gz
gh release download v0.6.4 --repo shiluyuan/agent-kernel \
  --pattern "$WORKER" --pattern "$WORKER.sha256" --dir worker
(cd worker && sha256sum -c "$WORKER.sha256")
tar -xzf "worker/$WORKER" -C worker
export KERNEL_DIR="$PWD/worker/agent-kernel-0.6.4-linux-x86_64"
export KERNEL_BIN="$KERNEL_DIR/bin/agent-kernel"
"$KERNEL_BIN" --version
node "$KERNEL_DIR/examples/quickstart.mjs"
```

看到 `Hello from Agent Kernel`、`succeeded` 和 `confirmed` 表示本机回显与进程清理成功。接下来在同一目录安装两个候选包。本次不发布到 npm。[GitHub 附件](https://github.com/shiluyuan/agent-kernel/releases/tag/v0.7.0-rc.4)可见后运行以下命令。

```bash
gh release download v0.7.0-rc.4 --repo shiluyuan/agent-kernel \
  --pattern '*.tgz' --pattern SHA256SUMS --dir packages
(cd packages && sha256sum -c SHA256SUMS)
npm init -y >/dev/null
npm install ./packages/shiluyuan-agent-kernel-client-0.7.0-rc.4.tgz \
  ./packages/shiluyuan-agent-host-0.5.0-rc.3.tgz
npm ls @shiluyuan/agent-kernel-client @shiluyuan/agent-host --depth=0
```

若附件尚不可用，可按[源码打包步骤](https://github.com/shiluyuan/agent-kernel/blob/main/docs/host-sdk.md#独立验证后端)生成同名归档。保留包文件和锁文件。执行下面的检查，预期输出 `function function 0`。它只打开内存数据库，无需模型密钥。

```bash
node --input-type=module <<'JS'
import { createKernelClient } from "@shiluyuan/agent-kernel-client"
import { createAgentHost, openSqliteStore } from "@shiluyuan/agent-host"
const store = await openSqliteStore(":memory:")
try {
  const sessions = await store.sessions("local")
  console.log(typeof createKernelClient, typeof createAgentHost, sessions.length)
} finally {
  await store.close()
}
JS
```

在[完整示例](https://github.com/shiluyuan/agent-kernel/blob/main/docs/host-sdk.md#独立验证后端)中连续运行两次 `node main.mjs`，核对第二次返回相同的 `runId` 与 `created: false`。要创建新消息请使用新的 `clientRequestId`。

## 检查 Bot 能力

主入口的 `extensionCapabilities` 可将 Kernel 扩展目录摘要转为公开选项。`resolveCapabilities` 计算依赖和可用状态，`requireCapabilities` 在执行前核对作用域、版本和用户选择。详细规则见[能力检查与扩展接入](https://github.com/shiluyuan/agent-kernel/blob/main/docs/capability-center.md)，类型见 [capabilities.d.ts](https://github.com/shiluyuan/agent-kernel/blob/main/bindings/host/capabilities.d.ts)。

```js
import { resolveCapabilities, requireCapabilities } from "@shiluyuan/agent-host";

const scope = { botId: "writer", conversationId: "room/1", mode: "chat" };
const tool = { kind: "tool", id: "lookup" };
const current = () => resolveCapabilities({
  scope, version: "policy-17", items: [{ ...tool, label: "查询记录" }],
});
const { revision } = current();
requireCapabilities(current(), { scope, revision, selected: [tool] });
```

实际服务中，`current()` 每次从服务端读取最新授权与目录。只接受浏览器提交的作用域、版本和选择，校验失败就停止执行。工具调用仍需按用户和参数核实业务权限。

## 会话与存储

主入口还导出 `createAgentHost`、`createHostApi`、`createToolHandler`、`openSqliteStore`、`openPostgresStore`，类型见 [index.d.ts](https://github.com/shiluyuan/agent-kernel/blob/main/bindings/host/index.d.ts)。只在服务端加载。产品负责登录态、工作区授权、写入权限、凭据、限流和存储保留策略。启用多实例时将停止与审批请求路由至执行所在的实例。

[单 Agent 持久会话与记忆](https://github.com/shiluyuan/agent-kernel/blob/main/docs/single-agent.md)提供 SQLite 历史、断线恢复、分支和按版本修改偏好的接入示例。

[单 Agent 跨轮续接与状态冲突](https://github.com/shiluyuan/agent-kernel/blob/main/docs/agent-turns.md) · [工具写入和回执恢复](https://github.com/shiluyuan/agent-kernel/blob/main/docs/tool-receipts.md) · [配置分层、版本冲突与回滚](https://github.com/shiluyuan/agent-kernel/blob/main/docs/preference-store.md)
