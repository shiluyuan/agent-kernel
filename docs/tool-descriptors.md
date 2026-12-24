# 工具边界元数据

`Policy.toolDescriptors` 是工具目录的可选元数据。它描述工具的运行边界，不能替代工具白名单、JSON Schema、MCP 配置或宿主业务鉴权。命令、凭据、MCP 地址和实现路径仍然只放在受信服务端配置中。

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
| `timeoutMs` | 1 到 86,400,000 | 工具期望的最长执行时间 |
| `idempotency` | `none`、`request`、`business` | 结果回执和重试的幂等粒度 |
| `version` | 非空字符串 | 工具契约版本 |
| `owner` | 非空字符串 | 负责该工具的服务或团队 |

目录接口会在 `catalog.tools[].descriptor` 中返回这份元数据。旧策略可以省略 `toolDescriptors`，旧客户端仍然收到原有的工具字段。Codex 原生 Shell、文件编辑和命令执行继续由 Codex app-server 管理，不应伪装成宿主回调工具。

`deny` 会在 Harness 启动前拒绝选中的工具。`ask` 要求当前 Harness 暴露 `approval` 能力，由对应 Harness 生成审批请求。`allow` 和省略 `policy` 都允许工具进入运行。这个字段负责 Kernel 的统一准入决策，具体的审批交互仍由 Codex、DSH、Claude 或 ACP 适配器完成。
