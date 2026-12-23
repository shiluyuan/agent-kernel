# Luna 真实模型验收记录

本记录只保存脱敏结果，不保存 API key、请求头、提示词全文、模型输出全文或业务数据。

验收日期为 2026-12-23。模型路由为 `gpt-5.6-luna`，网关为 OpenAI Responses 兼容端点。测试通过临时本地 relay 转发认证，relay 只转发 JSON body、`Content-Type` 和授权头，真实推理仍由上游网关完成。

## 已通过的真实场景

| 场景 | 结果 | 证据 |
| --- | --- | --- |
| DSH 流式输出、历史输入和宿主工具 | 通过 | `test/live-scenarios.mjs dsh`，上游 HTTP 200 |
| DSH Skill 与 callback tool | 通过 | `test/live-extensions.mjs dsh tool`，工具调用 1 次 |
| DSH Skill 与外部 MCP | 通过 | `test/live-extensions.mjs dsh mcp`，MCP 调用 1 次 |
| Codex 原生会话续接 | 通过 | `test/live-codex.mjs`，两轮请求均 HTTP 200，原生 session ID 保持一致 |
| Codex callback tool | 通过 | `test/live-codex.mjs`，动态工具往返通过 |
| Session Resource Manager | 通过 | 活跃会话保持旧资源快照，新 revision 只影响后续会话 |
| MCP Capability Snapshot | 通过 | 深冻结、确定性 hash、权限和 schema 校验通过 |
| DSH Driver SPI 与 Canonical Event Log | 通过 | 真实事件连续记录至 `run.closed`，12 个事件，游标连续到 12 |

DSH 三组 live 场景共向上游发起 6 次请求，P0 联动场景额外发起 2 次请求。Codex 续接和工具场景共发起 4 次请求。所有请求均返回 HTTP 200，模型字段均为 `gpt-5.6-luna`。

## 当前未标记为通过的组合

- Codex 复测使用仓库锁定的 CLI `0.178.0`。第一次尝试使用环境中的 `0.172.0-alpha.2`，并且临时模型目录缺少 `support_verbosity`，在 `thread/start` 阶段被拒绝。修正 CLI 和模型目录后已通过真实模型复验。
- 当前 Luna 网关明确拒绝 `/v1/messages`，返回 `403 permission_error`。因此 Claude 的 Anthropic Messages 路径不能用这个网关完成真实验收，需要配置支持该协议的 Claude 网关后复测。

这两项限制属于测试环境和网关协议能力，不能替换成 loopback 结果冒充真实模型通过。
