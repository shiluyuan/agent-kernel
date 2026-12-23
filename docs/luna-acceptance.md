# Luna 真实模型验收记录

本记录只保存脱敏结果，不保存 API key、请求头、提示词全文、模型输出全文或业务数据。

验收日期为 2026-12-23。模型路由为 `gpt-5.6-luna`，网关为 OpenAI Responses 兼容端点。测试通过临时本地 relay 转发认证，relay 只转发 JSON body、`Content-Type` 和授权头，真实推理仍由上游网关完成。

## 已通过的真实场景

| 场景 | 结果 | 证据 |
| --- | --- | --- |
| DSH 流式输出、历史输入和宿主工具 | 通过 | `test/live-scenarios.mjs dsh`，上游 HTTP 200 |
| DSH Skill 与 callback tool | 通过 | `test/live-extensions.mjs dsh tool`，工具调用 1 次 |
| DSH Skill 与外部 MCP | 通过 | `test/live-extensions.mjs dsh mcp`，MCP 调用 1 次 |
| Session Resource Manager | 通过 | 活跃会话保持旧资源快照，新 revision 只影响后续会话 |
| MCP Capability Snapshot | 通过 | 深冻结、确定性 hash、权限和 schema 校验通过 |
| DSH Driver SPI 与 Canonical Event Log | 通过 | 真实事件连续记录至 `run.closed`，12 个事件，游标连续到 12 |

三组 live 场景共向上游发起 6 次请求，全部返回 HTTP 200，模型字段均为 `gpt-5.6-luna`。P0 联动场景额外发起 2 次请求，全部返回 HTTP 200。

## 当前未标记为通过的组合

- 当前环境的 Codex CLI 为 `0.172.0-alpha.2`。它在 Luna 配置下于 `thread/start` 返回 `-32600`，尚未进入模型请求。需要使用与仓库验收矩阵匹配的 Codex CLI 版本后复测。
- 当前 Luna 网关明确拒绝 `/v1/messages`，返回 `403 permission_error`。因此 Claude 的 Anthropic Messages 路径不能用这个网关完成真实验收，需要配置支持该协议的 Claude 网关后复测。

这两项限制属于测试环境和网关协议能力，不能替换成 loopback 结果冒充真实模型通过。
