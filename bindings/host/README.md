# Agent Host SDK

[单 Agent 跨轮续接、工具回传和状态冲突](https://github.com/shiluyuan/agent-kernel/blob/main/docs/agent-turns.md)

[配置分层、版本冲突与回滚](https://github.com/shiluyuan/agent-kernel/blob/main/docs/preference-store.md)

在 Node.js 24.9+ 复用会话、历史、SSE 订阅、取消、审批、追问和操作回执。候选包 `0.5.0-rc.3` 配合 `@shiluyuan/agent-kernel-client@0.7.0-rc.4` 和 Linux worker `0.6.4` 使用。两个 npm 归档分别安装。

[配置服务端和运行首轮](https://github.com/shiluyuan/agent-kernel/blob/main/docs/host-sdk.md) · [SQLite 与 PostgreSQL](https://github.com/shiluyuan/agent-kernel/blob/main/docs/host-store.md) · [生成工作台](https://github.com/shiluyuan/agent-ui-kit/blob/main/docs/create-agent.md)

## 检查 Bot 能力

主入口的 `extensionCapabilities` 可将 Kernel 扩展目录摘要转为公开选项。`resolveCapabilities` 计算依赖和可用状态，`requireCapabilities` 在执行前核对作用域、版本和用户选择。详细规则见[能力检查与扩展接入](https://github.com/shiluyuan/agent-kernel/blob/main/docs/capability-center.md)，类型见 [capabilities.d.ts](capabilities.d.ts)。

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

主入口还导出 `createAgentHost`、`createHostApi`、`createToolHandler`、`openSqliteStore`、`openPostgresStore`，类型见 [index.d.ts](index.d.ts)。只在服务端加载。产品负责登录态、工作区授权、写入权限、凭据、限流和存储保留策略。启用多实例时将停止与审批请求路由至执行所在的实例。

[单 Agent 持久会话与记忆](https://github.com/shiluyuan/agent-kernel/blob/main/docs/single-agent.md)提供 SQLite 历史、断线恢复、分支和按版本修改偏好的接入示例。
