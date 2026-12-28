# Luna 真实模型验收记录

本记录只保存脱敏结果，不保存 API key、请求头、提示词全文、模型输出全文或业务数据。

首轮验收日期为 2026-12-23。模型路由为 `gpt-5.6-luna`，网关为 OpenAI Responses 兼容端点。测试通过临时本地 relay 转发认证，relay 只转发 JSON body、`Content-Type` 和授权头，真实推理仍由上游网关完成。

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

## 2026-12-28 复验

使用 Kernel 0.8.0-rc.3 和 `gpt-5.6-luna`。下列验证使用临时工作区和合成输入。模型网关与执行引擎可独立选择。

| 验收路径 | 观察到的结果 |
| --- | --- |
| Codex CLI 0.178.0 原生会话 | 两轮随机标识回忆和动态工具调用均通过 |
| Codex 与 DSH 配合 Skill、宿主回调 | 各自读回独立生成的技能标识和工具回执。停用后再次启动被拒绝 |
| Codex 与 DSH 配合 Skill、stdio MCP | 两次测试各实际调用一次 `lookup`。Codex 的单次确认仅适用于本次测试服务，DSH 无额外审批。复验步骤见[扩展验证](extensions.md#验证记录) |
| Claude 引擎通过 LiteLLM | 在宿主会话内经 Messages 到 Responses 的协议转换调用 Luna，切换引擎后正确复述随机标识 |

先前的 Codex 复测使用了不匹配的 CLI 和模型目录。切换到锁定的 CLI 后原生会话恢复。初次 Codex MCP 测试缺少审批处理，工具没有运行。补齐验收脚本中的一次性授权后，已核验实际服务端收到的参数与次数。生产审批策略保持不变。

本次上游直接调用 `/v1/messages` 返回 403。经 LiteLLM 的成功只说明协议转换路径可用。宿主的工作树隔离、原生写入和测试权限仍需在部署环境单独验证。
