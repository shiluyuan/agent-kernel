# Agent Host SDK

在 Node.js 24.9+ 复用会话、历史、SSE 订阅、取消、审批、追问和操作回执。候选包 `0.1.0-rc.1` 配合 `@shiluyuan/agent-kernel-client@0.7.0-rc.1` 和 Linux worker `0.6.4` 使用。两个 npm 归档分别安装。

[配置服务端和运行首轮](https://github.com/shiluyuan/agent-kernel/blob/main/docs/host-sdk.md) · [SQLite 与 PostgreSQL](https://github.com/shiluyuan/agent-kernel/blob/main/docs/host-store.md) · [生成工作台](https://github.com/shiluyuan/agent-ui-kit/blob/main/docs/create-agent.md)

主入口导出 `createAgentHost`、`createHostApi`、`createToolHandler`、`openSqliteStore`、`openPostgresStore`，类型见 [index.d.ts](index.d.ts)。只在服务端加载。产品负责登录态、工作区授权、写入权限、凭据、限流和存储保留策略。启用多实例时将停止与审批请求路由至执行所在的实例。
