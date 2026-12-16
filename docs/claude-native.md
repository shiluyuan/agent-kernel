# Claude Code 原生会话验收

在 Linux x86_64 和 Node.js 24 上，用 `@anthropic-ai/claude-agent-sdk` 0.3.348 及其随包 CLI 2.1.348 运行。以下 12 项测试启动真实 Rust worker、SDK 和 Claude Code，模型响应由本地 Messages 服务生成。无需外部模型凭据。

```sh
npm ci --prefix bridges/sdk-node
cargo build --release --locked
KERNEL_BIN="$PWD/target/release/agent-kernel" \
  node --test --test-name-pattern='[Cc]laude' \
  test/claude-native.mjs test/extensions.test.mjs test/sdk.test.mjs
```

| 场景 | 核验依据 |
| --- | --- |
| 多段正文 | 同一条 Messages 消息产生多个 SDK `assistant` 包。桥接层即时发送 `message.delta`，等 `message_stop` 后按顺序合并各段，只发一条 `message.completed`。 |
| 跨进程续接 | 第二个 worker 绑定同一原生 ID，本地服务收到首轮提问、两段回答和新提问。每次运行各有一份用量快照。 |
| 工作区隔离 | `project-a` 与 `project_a` 可能映射到同一 SDK 存储目录。恢复前检查会话元数据中的 ID 和工作目录。目录缺失或不匹配时，运行失败，且不会绑定会话或投递新问题。 |
| 工具审批 | 同一工具先允许一次再拒绝，MCP 服务只收到第一次调用。未选中的导出直接拒绝。工具事件将拒绝标为 `denied`，模型仍可继续回答。 |
| 取消 | 审批等待期间取消会产生对应的 `approval.expired`，MCP 未收到调用。第二段正文传输中取消时保留增量，不生成残缺终稿。两种路径都核对 `run.closed` 的 `cleanup=confirmed`。 |
| 共享回归 | 图片输入、HTTP 403 错误脱敏、普通文本与续接、宿主工具经 MCP 的允许和拒绝、已注册的 stdio MCP 调用。 |

## 部署要点

- 为每个账号配置隔离、可持久化的 `HOME` 或 `CLAUDE_CONFIG_DIR`。宿主仍需校验账号、工作区和原生会话的归属。缺少原始工作目录的旧记录需要新建会话。
- 使用 Messages 兼容网关时，将 `ANTHROPIC_BASE_URL` 设为接口根路径。专测用 `/gateway` 验证 CLI 会请求 `/gateway/v1/messages`。通过 `inheritEnv` 或 `credentialRef` 传入网关所需的 `ANTHROPIC_AUTH_TOKEN`（Bearer）或 `ANTHROPIC_API_KEY`。测试中的 `deepseek-v4.1-flash` 仅用于校验模型名透传，真实模型授权和响应需要另行验证。
- MCP 配置经 SDK 初始化请求送入 CLI。CLI 确认收到配置后，桥接层还会在 `canUseTool` 中检查服务来源、服务名、所选工具和 `approval` 能力。未选中工具的描述仍可能由同一服务器提供给模型。需要隐藏描述时，使用仅导出授权工具的服务。
