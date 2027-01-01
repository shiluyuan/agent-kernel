# 模型网关与 Harness 解耦

Agent Kernel 把 Harness 和模型路由分成两层。

- `harnessId` 选择执行 Harness，`backend` 是兼容别名。`transportId` 由注册表声明，不能由请求伪造。
- `modelRef` 选择一个模型配置。配置中包含真实发送的 `model`、`gateway` 和可选的思考强度集合。
- `providerRef` 可以在单次执行中显式覆盖模型配置使用的网关。
- `providerId` 表示网关声明的提供方标签。省略 `providerRef` 时，Kernel 只接受唯一匹配的网关，避免把提供方名称误当成 Harness。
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

## 从 Rust 宿主导入模型目录

嵌入 Rust 时，宿主可以在启动服务前把 LiteLLM 或其他内部模型目录的快照导入现有 `Config`。部署文件仍负责指定网关、协议、凭据和策略。只用静态 `modelProfiles` 的应用无需改动。

下面的例子假定部署文件已经配置上文的 `litellm` 网关，并且 `review` 策略允许该网关、`llm-key` 凭据和即将注册的两个模型。模型目录只提供公开名称、网关接收的模型 ID，以及可选的推理强度和默认值。

```rust
use agent_kernel::{config::Config, model::ModelSnapshot};
use std::path::Path;

fn load_deployment(path: &Path) -> anyhow::Result<Config> {
    let mut config = Config::from_file(path)?;
    let inventory: ModelSnapshot = serde_json::from_str(r#"{
      "models": [
        {"modelRef":"quick-review", "model":"team/review-v2",
         "reasoningEfforts":["low","medium"], "defaultReasoningEffort":"low"},
        {"modelRef":"deep-review", "model":"team/review-pro",
         "reasoningEfforts":["medium","high"], "defaultReasoningEffort":"high"}
      ]
    }"#)?;
    config.register_model_provider("review", "litellm", &inventory)?;
    Ok(config)
}
```

把返回的配置交给 [Rust 常驻服务](kernel-server.md)，即可在 `kernel.catalog` 中按策略查询新模型。请求中指定 `modelRef: "quick-review"`，省略 `reasoningEffort` 时，[预检](run-preview.md) 返回 `low`，正式运行向网关发送 `team/review-v2`。若选择 `high`，预检和启动都会拒绝。空的强度列表沿用静态模型配置语义，允许 Kernel 支持的全部强度。

### 注册与授权

- **网关由宿主选择。** 注册先检查策略和网关是否存在、该策略是否允许网关。若网关使用 `credentialRef`，该引用需已配置并获授权。目录不能设置 `gateway`、地址、命令、环境变量或凭据。未知字段会被拒绝。
- **整批生效。** 每次注册只读取一次快照。列表不能为空，模型引用不得与已有配置或同批其他模型重名。无效名称、超出许可范围的模型、重复或不支持的强度、与列表不符的默认值都会使整批失败，保留原配置。
- **目录由同一份配置共享。** 注册参数 `policy_ref` 用于校验本次导入。其他策略仍按自己的 `modelProfiles` 和 `modelGateways` 白名单读取这份全局目录。空白名单允许全部已配置条目，可能看到新模型。执行时仍会复核凭据和后端协议。需要隔离的信任域应使用独立配置和服务。
- **模型标识须适合公开。** 注册使用的网关和模型引用以 ASCII 字母或数字开头，可含 `.`、`-`、`_`、`:` 和 `@`。网关收到的模型 ID 还可以用 `/` 分隔命名空间。标识最长 512 字节，不应包含秘密。

需要从内部配置服务取得快照时，由受信 Rust 代码实现 `agent_kernel::model::ModelProvider` 的 `fn snapshot(&self) -> anyhow::Result<ModelSnapshot>`，将实现对象传给同一个注册方法。静态 `ModelSnapshot` 已实现该接口。宿主负责刷新和审核数据，Kernel 不会在每次预检或执行时回调提供方。要更新同名模型，从部署文件重新构造配置，导入新快照后再替换服务。接口不提供第三方代码沙箱。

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


## 每条路由独立熔断

使用 Node 客户端的 `createProviderCircuit()` 时，为每个账户和上游路由保留一个实例。每次派发前调用 `admit()`。被拒绝时读取 `failure`，不向上游发送请求。获准后必须结算一次 `finish`，传入 `"completed"`、`"cancelled"` 或 `classifyProviderFailure` 返回的故障码。可选第二个参数为上游的 Retry-After 字段。

Rust 决定故障优先级、退避和半开探测。较早请求的成功不会清除后到的拒绝。额度或认证问题优先于临时故障。仅有 HTTP 429 而无明确限流信息时，按 `UNCLASSIFIED_LIMIT` 保守处理。冷却结束后只允许一个调用方探测，读取状态不会发起探测或自动重试。状态只在当前实例内共享。多进程配额与重试仍由部署方协调。
