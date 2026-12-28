# 工具边界元数据

`Policy.toolDescriptors` 描述固定工具的边界。Rust 使用 `policy` 做准入检查，使用 `timeoutMs` 限制宿主回调。工具白名单、JSON Schema、MCP 配置和宿主业务鉴权仍各自生效。命令、凭据、MCP 地址和实现路径只放在受信服务端配置中。

```json
{
  "tools": {
    "read_volume": {
      "description": "Read an authorized volume",
      "inputSchema": { "type": "object" }
    }
  },
  "toolDescriptors": {
    "read_volume": {
      "kind": "callback",
      "policy": "ask",
      "sideEffects": ["read"],
      "approval": "once",
      "sandbox": "read-only",
      "timeoutMs": 5000,
      "idempotency": "request",
      "version": "volume-v1",
      "owner": "mri-service"
    }
  }
}
```

## 字段含义

| 字段 | 可选值 | 含义 |
| --- | --- | --- |
| `kind` | `native`、`callback`、`mcp`、`skill`、`filesystem` | 工具的提供方式 |
| `sideEffects` | `read`、`write`、`network`、`process`、`unknown` | 可能产生的副作用，可同时声明多个 |
| `approval` | `never`、`once`、`always` | 产品需要的审批级别 |
| `policy` | `allow`、`ask`、`deny` | 工具是否可以进入本次运行。省略时保持旧版的 allow 行为 |
| `sandbox` | `read-only`、`workspace-write`、`isolated` | 工具执行边界 |
| `timeoutMs` | 1 到 86,400,000 | 该宿主回调的毫秒时限。若同时设置策略级 `toolTimeoutMs`，取两者中较短的值 |
| `idempotency` | `none`、`request`、`business` | 结果回执和重试的幂等粒度 |
| `version` | 非空字符串 | 工具契约版本 |
| `owner` | 非空字符串 | 负责该工具的服务或团队 |

目录接口会在 `catalog.tools[].descriptor` 中返回这份元数据。旧策略可以省略 `toolDescriptors`，旧客户端仍然收到原有的工具字段。Codex 原生 Shell、文件编辑和命令执行继续由 Codex app-server 管理，不应伪装成宿主回调工具。

`deny` 会在 Harness 启动前拒绝选中的工具。`ask` 要求当前 Harness 暴露 `approval` 能力，由对应 Harness 生成审批请求。`allow` 和省略 `policy` 都允许工具进入运行。这个字段负责 Kernel 的统一准入决策，具体的审批交互仍由 Codex、DSH、Claude 或 ACP 适配器完成。

Skill 依赖固定工具时，`extensions.list` 同样检查 `deny` 和 `ask`。固定工具被禁用或当前引擎无法满足审批要求时，依赖它的 Skill 标为 `required_tool_unavailable`。执行前可用 [run.preview](run-preview.md) 核对本轮实际选择和时限。

## 回调超时与迟到结果

Rust 对经过 `host.tool.invoke` 的回调计时，覆盖等待发送和等待回复。上例工具设置了 5,000 毫秒。若策略的 `toolTimeoutMs` 为 2,000 毫秒，实际时限为 2,000 毫秒。仅设置一项时使用该项。两项都省略时沿用执行总时限、取消和宿主自己的超时控制。

- 本轮 MCP 中继转发的宿主工具使用同一套回调逻辑。注册表中的动态工具沿用策略级时限。引擎直接调用的外部 MCP 工具和原生命令由对应实现控制超时。
- 超时后返回 `status: "unknown"`，释放等待槽位。迟到的成功结果不能覆盖该状态，Kernel 不会自动重试。工具可能已经产生副作用，宿主需按 `operationId` 查询已保存的回执，涉及跨轮写入时另用业务幂等键。
- 宿主在 `kernel.initialize` 的 `optionalFeatures` 中声明 `tool-cancel` 后，Kernel 可针对已发出的回调发送 `host.tool.cancelled` 通知。该协商对每条逻辑通道独立生效。通知尽力送达，宿主按执行身份和请求 ID 停止对应工作，不能据此认定外部写入已经回滚。
- `approval`、`sandbox`、`sideEffects` 和 `idempotency` 保留描述语义。宿主继续负责实际授权、隔离、回执保存和对账。
