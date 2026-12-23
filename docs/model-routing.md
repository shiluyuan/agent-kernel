# 模型网关与 Harness 解耦

Agent Kernel 把 Harness 和模型路由分成两层。

- `backend` 选择执行 Harness。当前包括 `codex`、`claude` 和 `dsh`。
- `modelRef` 选择一个模型配置。配置中包含真实发送的 `model`、`gateway` 和可选的思考强度集合。
- `providerRef` 可以在单次执行中显式覆盖模型配置使用的网关。
- `reasoningEffort` 是 Kernel 的统一字段。Kernel 将它传到 Codex 的 `turn/start.effort`、Claude SDK 的 `effort` 和 DSH SDK 的 `reasoningEffort`。

LiteLLM 作为独立的模型网关运行在 Kernel 外部。Kernel 不把 LiteLLM 进程嵌入 Harness，也不把 API key 写进配置。一个典型配置如下。

```json
{
  "credentials": {
    "llm-key": ["LITELLM_API_KEY"]
  },
  "modelGateways": {
    "litellm": {
      "baseUrl": "https://llm.example.com/v1",
      "protocol": "openai-responses",
      "provider": "litellm",
      "credentialRef": "llm-key",
      "apiKeyEnv": "LITELLM_API_KEY"
    },
    "litellm-anthropic": {
      "baseUrl": "https://llm.example.com/v1",
      "protocol": "anthropic-messages",
      "provider": "kernel-gateway",
      "credentialRef": "llm-key",
      "apiKeyEnv": "LITELLM_API_KEY"
    }
  },
  "modelProfiles": {
    "deepseek-flash": {
      "model": "deepseek-v4-flash",
      "gateway": "litellm",
      "reasoningEfforts": ["low", "medium", "high"],
      "defaultReasoningEffort": "medium"
    },
    "gpt-luna": {
      "model": "gpt-5.6-luna",
      "gateway": "litellm",
      "reasoningEfforts": ["low", "medium", "high"]
    }
  }
}
```

`credentialRef` 只允许引用 policy 明确允许的 credential。credential 对应的环境变量通过 `inheritEnv` 传给子进程，配置文件和 catalog 都不会包含密钥。

`apiKeyEnv` 是受信运行环境中的变量名，不是密钥值。Kernel 会把它短暂映射到当前 Harness 所需的变量。`provider` 是网关目录中的展示与审计标签，不会被当作 Harness 的 SDK adapter 名称。Codex 和 DSH 使用 OpenAI Responses 网关，Claude 使用 Anthropic Messages 网关。这样同一个 LiteLLM 部署可以按协议配置多个 gateway，Harness 不需要知道上游供应商的认证细节。

## 同一对话切换模型和 Harness

对话需要区分逻辑会话和原生会话。

1. 同一 Harness、同一 provider、同一模型可以继续使用 `nativeSessionId`，例如 Codex thread 或 DSH session。
2. 切换 Harness、provider 或模型时，宿主服务关闭旧 native runtime，并用 `history` 启动新执行。新执行不携带旧 Harness 的 `nativeSessionId`。
3. `sessionId` 保持不变，宿主服务继续使用同一个逻辑会话和事件流。
4. 切换思考强度也会生成新的 runtime profile。共享 worker 不会把旧 turn 的 effort 泄漏到新 turn。

Node Runtime Manager 提供 `continue` 和 `switch`。这两个入口要求 owner 和逻辑 session 相同，接收宿主持久化的历史，然后把新的 `backend`、`modelRef`、`providerRef` 和 `reasoningEffort` 传给 Kernel。

## 协议映射

| Harness | Kernel 字段 | 子进程映射 |
| --- | --- | --- |
| Codex | `model`, `reasoningEffort` | `thread/start` 或 `thread/resume` 的 model，`turn/start.effort` |
| DSH | `model`, `reasoningEffort` | Responses provider 的 model，SDK `reasoningEffort` |
| Claude | `model`, `reasoningEffort` | Claude Agent SDK 的 `model` 和 `effort` |

这样 Claude 作为 Harness 时可以通过 LiteLLM 访问任意配置好的模型。Claude Harness 本身不等于 Claude 模型供应商，Codex Harness 也可以访问 LiteLLM 中的 DeepSeek 或其他模型。

Kernel 会在配置阶段拒绝不匹配的协议。Codex 和 DSH 只接受 `openai-responses`，Claude 只接受 `anthropic-messages`。LiteLLM 同时提供这两类路由时，应登记两个 gateway，二者可以指向同一个 LiteLLM 地址。

