# Agent Bundle

Agent Bundle 是快速搭建 Agent 的声明式入口。它把稳定的运行时选择、工具/MCP/Skill 引用、会话资源、权限和事件偏好放在一个可校验的 manifest 中。每个产品仍然负责服务端身份、业务 callback 和可信 policy，Bundle 不保存凭据、命令、MCP URL 或本地路径。

## 让 Rust 预检实际执行参数

使用同一份源码的 Worker 和 Node Client，确保 Worker 支持 `run-preview`。[示例模块](../examples/agent-bundle.mts)导出 `reviewBundle` 和 `assembleReview`。示例使用 DSH、工作区 `project` 和策略 `review`，需要策略允许 `stream` 和 `callback-tools` 并注册名为 `lookup` 的回调。接入时请替换为服务端授权的引用。

在仓库根目录按 [README](../README.md#使用当前-main-快速开发) 构建后，可以直接执行以下回归。测试使用真实 Rust Worker 和 DSH CLI，在本机 HTTP 端点验证预检、回调授权、拒绝及最终结果。测试把工作区与策略替换为隔离的测试引用。

```bash
node --test target/ts-runtime/test/agent-bundle.test.mjs
KERNEL_BIN="$PWD/target/release/agent-kernel" node --test --test-name-pattern 'dsh-host' target/ts-runtime/test/sdk.test.mjs
```

以下示例假定已有同一部署的独立预检客户端 `client`、[Runtime Manager](runtime-manager-integration.md)、可信身份和事件持久化函数。宿主先确定本轮输入和执行身份，再把它们与已授权的 Bundle 合并。预检连接用完后由宿主关闭。

```js
import { randomUUID } from "node:crypto";
import { assembleReview, reviewBundle } from "./examples/agent-bundle.mts";

const identity = {
  ownerId: "workspace:user-1",
  sessionId: "review:42",
  revision: "policy-3",
};
const turn = {
  executionId: randomUUID(), epoch: "1", runId: randomUUID(),
  input: "评审本次变更。",
};
const { profile } = await assembleReview(client, identity, reviewBundle, turn);
const lease = await manager.open({ profile, commitEvent, invokeTool });
try {
  await lease.client.start({ ...turn, ...profile.runtimeSpec });
  await lease.completion;
} finally {
  await lease.close();
}
```

示例直接调用 [client.preview(spec)](run-preview.md)。Worker 检查工具的实际传输方式、策略、模型、扩展依赖及本轮上下文。失败时示例抛出 Worker 的原因码。若读取了注册表，示例会在创建池化路由前把 `extensionRevision` 写入返回的 profile。启动会重新检查授权与版本。省略第四个参数时沿用原示例的调用方式，只预检一轮示例文本。涉及附件、模板参数或历史时，请传入实际的 `turn`。

`previewAgentBundle` 保留同步的离线清单比对，`createCapabilityRegistry(client).check(...)` 保留目录检查。二者用于展示可能缺少的能力，均不能代替 Worker 对整轮请求的准入检查。旧 Worker 不支持 `run.preview` 时，示例会报告 RPC 错误。

DSH 可以使用宿主提供的可移植技能。直接发送原生 `skills` 要求后端目录声明此能力，且策略注册目标技能。当前 DSH 目录不声明原生 `skills`，示例据此拒绝这类请求。要演练原生技能，可选择已获授权且声明 `skills` 的 Codex 后端。详见[工具和技能](tool-descriptors.md)。

## 设计约束

- Bundle 只引用稳定的 backend、policy、tool、MCP、skill 和 resource ID。
- 运行时身份 `ownerId`、`sessionId` 和 revision 在服务端解析时注入。
- MCP server、callback 实现、Skill 文件路径和凭据继续由可信 policy/extension registry 管理。
- `triggers[].enabled` 只能使用布尔值或省略。字符串 `"false"` 会在校验时被拒绝。
- `hashAgentBundle` 对规范化 JSON 计算确定性 SHA-256，适合审计、缓存和发布校验。
- `resources` 描述会话需要的仓库、数据集、文件或沙箱，资源权限与 Agent capability 分离。导入、预览和导出与[会话资源](session-resources.md)共用逻辑引用检查，同一类型和 ID 只能出现一次。Bundle v1 仍支持产品自定义类型。将这类资源交给会话管理器前，宿主需要把它们映射到受支持的类型。

这使 Ark、Loom 和 MRI Data Agent 可以共享同一份组装协议，只替换产品身份、业务 callback 和服务端 policy。

## 可选的扩展与资源清单

`previewAgentBundle(bundle, { availableExtensions, availableResources })` 可以在创建会话前检查扩展 ID 和按 kind、ref 匹配的资源。省略某种清单表示未检查这类资源，空数组表示确认没有。请求固定了 revision 时，清单需提供相同值。只读授权不满足读写请求。缺失、版本冲突和权限不足分别报告 `resource_unavailable`、`resource_revision_mismatch`、`resource_read_only`。业务自定义的资源类型在 v1 Bundle 中仍可用。预览不会访问真实资源或授予权限，启动前仍需宿主授权和 Worker 预检。
