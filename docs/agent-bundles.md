# Agent Bundle

Agent Bundle 是快速搭建 Agent 的声明式入口。它把稳定的运行时选择、工具/MCP/Skill 引用、会话资源、权限和事件偏好放在一个可校验的 manifest 中。每个产品仍然负责服务端身份、业务 callback 和可信 policy，Bundle 不保存凭据、命令、MCP URL 或本地路径。

## 使用实际后端目录预检

使用同一份源码的 Worker 和 Node Client 0.8.0-rc.3。[示例模块](../examples/agent-bundle.mjs)导出 `reviewBundle` 和 `assembleReview`。示例使用 DSH、工作区 `project` 和策略 `review`，需要策略允许 `stream` 和 `callback-tools` 并注册名为 `lookup` 的回调。接入时请替换为服务端授权的引用。

在仓库根目录按 [README](../README.md#使用当前-main-快速开发) 构建后，可以直接执行以下回归。测试使用真实 Rust Worker 和 DSH CLI，在本机 HTTP 端点验证预检、回调授权、拒绝及最终结果。测试把工作区与策略替换为隔离的测试引用。

```bash
KERNEL_BIN="$PWD/target/release/agent-kernel" node --test --test-name-pattern 'dsh-host' test/sdk.test.mjs
```

宿主接入示例假定已有连接至同一部署的 Node 客户端 `client`、[Runtime Manager](runtime-manager-integration.md)、可信身份与事件持久化函数。

```js
import { assembleReview } from "./examples/agent-bundle.mjs";

const assembly = await assembleReview(client, {
  ownerId: "workspace:user-1",
  sessionId: "review:42",
  revision: "policy-3",
});
const handle = await manager.open({ profile: assembly.profile, commitEvent, invokeTool });
```

示例调用 `client.catalog(policyRef, workspaceRef)`，只选可用后端、已授权的实际能力和匹配传输方式的工具。运行时准入由 Rust Worker 校验。手写一个包含所有期望能力的数组会让预检错误地通过。

DSH 可以使用宿主提供的可移植技能。直接发送原生 `skills` 要求后端目录声明此能力，且策略注册目标技能。当前 DSH 目录不声明原生 `skills`，示例据此拒绝这类请求。要演练原生技能，可选择已获授权且声明 `skills` 的 Codex 后端。详见[工具和技能](tool-descriptors.md)。

## 设计约束

- Bundle 只引用稳定的 backend、policy、tool、MCP、skill 和 resource ID。
- 运行时身份 `ownerId`、`sessionId` 和 revision 在服务端解析时注入。
- MCP server、callback 实现、Skill 文件路径和凭据继续由可信 policy/extension registry 管理。
- `previewAgentBundle` 只做兼容性报告，不启动进程，也不执行工具。
- `hashAgentBundle` 对规范化 JSON 计算确定性 SHA-256，适合审计、缓存和发布校验。
- `resources` 描述会话需要的仓库、数据集、文件或沙箱，资源权限与 Agent capability 分离。

这使 Ark、Loom 和 MRI Data Agent 可以共享同一份组装协议，只替换产品身份、业务 callback 和服务端 policy。
