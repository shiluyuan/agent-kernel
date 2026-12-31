# 按功能加载 SDK

现有根入口保留全部公开 API。下列入口与根入口引用相同的函数，错误类型和连接标识可跨入口使用。安装 Client 和 Host 时保留归档内的所有文件。浏览器不应加载服务器 SDK。

| 需要的能力 | 包 | 导入后缀 |
| --- | --- | --- |
| 单轮 stdio、工具回调、事件提交和 ACK | `@shiluyuan/agent-kernel-client` | `/client` |
| 常驻服务、进程池、运行管理器、运行配置 | 同上 | `/server` |
| 模型故障分类与熔断、工作流、遥测 | 同上 | `/provider`、`/workflow`、`/telemetry` |
| 上下文、任务摘要与召回、只读 MCP | 同上 | `/context`、`/task-context`、`/local-mcp` |
| 交付证据、公开摘要、执行记录 | 同上 | `/evidence-gates`、`/public-summary`、`/process-recorder` |
| 宿主和工具处理器 | `@shiluyuan/agent-host` | `/core` |
| SQLite 和 PostgreSQL 存储 | 同上 | `/store` |
| 记忆与偏好 | 同上 | `/memory-bank`、`/recall`、`/preferences` |
| 单 Agent、会话、工作空间上下文 | 同上 | `/single-agent`、`/agent-turns`、`/workspace-context` |
| 执行监督、OpenCode Go 会话 | 同上 | `/supervisor`、`/go-session` |

```js
import { createKernelClient } from "@shiluyuan/agent-kernel-client/client";
import { createKernelServer } from "@shiluyuan/agent-kernel-client/server";

// 由上层传入已授权的路径、环境、提交回调和工具处理器。
export function oneTurn(options) {
  return createKernelClient(options);
}
export function startServer({ binary, config, env }) {
  return createKernelServer({ binary, config, env, maxActive: 4 });
}
```

调用方在结束时等待 client.close() 和 server.close()。跨用户服务应遵循[账号与权限隔离](kernel-server.md)。轻量入口减少模块加载，不改变引擎启动方式。若同时导入包根入口，仍会加载根入口的依赖。

## 编译与测量

执行 `node target/ts-runtime/scripts/build-policy.mjs` 生成各模块。Node Client 的核心模块包含任务上下文，工作流和 Provider 各用独立模块。Host 的核心模块包含网关，记忆打分模块按需加载。Host 根入口为导出监督方法表而加载核心，单独导入 Host core 和 Node Client 无须立即加载。两个包的核心模块来自同一份 Rust 源码，按各自使用的接口分别编译。规则没有 WASI 导入。工作流和熔断实例不共享可变状态。

在仓库根目录执行 `node target/ts-runtime/scripts/bench-imports.mjs 30`。每组预热两次，随后按轮交替启动新 Node 进程。耗时从动态导入开始，RSS 增量在模块加载前后取样。结果不包含进程启动、Worker、数据库、推理与首次业务调用。不同机器之间不设统一毫秒阈值。CI 通过 `target/ts-runtime/test/sdk-entrypoints.test.mjs` 检查依赖范围与函数身份。
