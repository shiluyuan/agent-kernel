# 启动前检查一轮执行

在宿主完成用户授权后，将准备发送给 `run.start` 的完整参数交给 `run.preview`。两者共享 Rust 准入逻辑，包括工作区、模型和网关、引擎能力、扩展版本、Bot 默认值、Skill 依赖、工具策略、MCP 传输以及上下文预算。预检只读取本地配置、目录和必要的 Skill 文件，使用临时内存计算计划。它不会创建执行、绑定中继端口、读取网关密钥环境变量、排队、启动引擎、调用工具或发出运行事件。

## Node 宿主示例

这里的 `client` 是未绑定池化路由的独立客户端，已连接可信 Worker。`spec` 来自宿主已授权的执行请求，包含本轮身份、输入和选择。可以在同一个客户端上多次预检再启动。

```js
export async function checkedStart(client, spec) {
  const plan = await client.preview(spec);
  if (!plan.valid) return { accepted: false, reason: plan.reason };
  const checked = plan.extensionRevision === null
    ? spec
    : { ...spec, extensionRevision: plan.extensionRevision };
  return client.start(checked);
}
```

使用运行时池时，`extensionRevision` 属于路由身份。请先通过独立连接预检，再把返回的非空版本写入 profile 并申请租约，参见 [Agent Bundle 示例](agent-bundles.md)。已取得租约的客户端只能使用与其路由一致的参数，临时增加或修改版本会导致 `RUNTIME_SCOPE_MISMATCH`。

预检通过并不保留资源或冻结授权。正式启动会再次读取注册表并执行相同检查。版本变化时 `run.start` 会拒绝旧的 `extensionRevision`，调用方应刷新选择、复核授权并重新预检。引擎握手、可用容量、远程 MCP 状态和模型请求仍可能在启动后失败。执行结果以 `run.closed` 为准。

## 协议与结果

协议版本仍为 1。自行实现客户端时，可在 `kernel.initialize.requiredFeatures` 中要求 `run-preview`。请求形状与 [run.start](host-protocol.md) 一致。Rust 嵌入方可调用 `Config::preview(spec)`。参数和返回值的完整约束见 [JSON Schema](contracts/host-rpc.schema.json)。

| 成功字段 | 含义 |
| --- | --- |
| `valid`、`backend`、`capabilities` | 本地检查通过、选中的后端和策略允许的能力。ACP 对端仍需协商 |
| `modelRef`、`providerRef`、`reasoningEffort` | 已配置的公开模型与网关引用，以及有效推理强度。未指定或无法公开的引用返回 `null`，不回显任意模型输入 |
| `extensions`、`extensionRevision` | 有序的 `{id, route}` 列表和已读取的注册表版本。无需读取注册表时版本为 `null` |
| `tools` | 每个实际工具的 `name`、`transport` 和 Rust [回调时限](tool-descriptors.md)。直接外部 MCP 或没有单独时限时 `timeoutMs` 为 `null` |
| `skills` | 原生 Skill 和显式允许作为说明文本注入的 Skill ID。具体路径、说明和模板正文不返回 |
| `contextReport` | 仅携带 [contextPlan](context-plan.md) 时返回上下文选择与预算摘要。首次启动和同参数的重复启动也返回这份摘要 |

扩展的 `route` 可为 `callback`、`mcp`、`host-mcp`、`native-skill`、`instructions` 或 `user-prompt`。例如，Claude 通过中继访问宿主工具时，扩展路由为 `host-mcp`，对应工具的传输方式为 `mcp`。工具名、技能名和逻辑引用应由宿主控制，并且适合公开。

合法请求未通过检查时，仅返回 `{ "valid": false, "reason": "tool_denied" }` 这类固定原因码。常见原因包括 `revision_conflict`、`extension_disabled`、`required_tool_not_selected`、`approval_required`、`tool_transport_mismatch`、`model_denied` 和 `context_budget_exceeded`。无法安全分类的诊断统一为 `admission_failed`。请求形状错误仍通过 JSON-RPC 返回错误。
