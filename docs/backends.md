# 引擎适配与能力协商

当前版本请按[首次运行](first-run.md)安装。旧版验证结果见 [0.6.4 三引擎升级与验收](engines-0.6.4.md)。下文的旧版本号只对应当时的发布归档或验收记录。

宿主选择执行引擎和模型路由。引擎决定如何运行 Agent 循环和调用原生工具，模型字段在该引擎支持的提供商与配置范围内生效。下面是适配路线。每一种能力的可用性最终落实到具体版本、连接方式和测试记录。

| 后端 | 接入形态 | 身份与流边界 | 重点验收 |
| --- | --- | --- | --- |
| Codex | Rust 直连本地 `codex app-server`，分别处理请求、响应和通知 | thread/session、turn、item 分开；正文 delta 按 item 汇总；以真实 turn 结束事件收尾 | 请求审批、并发工具、原生 resume、取消和累计用量；对锁定的 CLI 导出协议 schema 并保存脱敏样例 |
| DeepSeek Harness | 每次执行启动薄 Node bridge，使用官方 `@deepseek-ai/dsh-sdk-client` 的 HarnessClient 和匹配的 dsh 可执行文件 | 绑定 workspace、dshHome、session 和本次输入回执；实时订阅与历史重放分开 | 消息流、工具结果、实际暴露的问答/审批、会话归属和关闭整个子进程树 |
| Claude Code | 薄 Node bridge 使用官方 Agent SDK `query()` | 绑定原生 session_id；将 partial 与完整消息按同一条目归并；记录 SDK 和实际 CLI 版本 | `canUseTool` 选项、MCP 允许清单、恢复、abort、最终用量与流中观察的覆盖关系 |
| ACP v1 | Kernel 使用官方 Rust SDK，作为 ACP Client 连接外部 Agent，基线为本地 stdio | 协商 protocol version 和能力后创建或加载会话；将 session/update 按实体关联到本轮 | prompt、真实输出、权限、取消；resume、模型切换和 MCP transport 逐项探测 |
| ACP v2 | 独立 feature 与显式选择的实验适配器 | prompt 的接受、会话更新和工作结束分别观测；聚合会话状态可跨越单个 Run | 订阅早于 resume 响应、后台实体与作用域、取消范围、配置协商；按所锁 SDK 的 schema 版本验证 |

## 适配器接口应回答什么

1. **探测。** 检查 backends、acpAgents 和 bridgeAgents 下的命令。doctor 报告 missing、not_executable、feature_disabled 或 installed_unverified。运行时握手与真实模型请求另行验证。
2. **准备。** 接受已解析且获准的工作区、受控凭据引用、系统指令和工具清单；报告实际进程身份、会话绑定以及启动屏障是否可保证。
3. **执行。** 上报统一事件、转发问答和权限；按 native call ID 正确匹配并发回执。引擎没有报告的量值或进度保持未知。
4. **取消和关闭。** 明确本次取消作用于 turn、tool、session 或后台实体。清理报告覆盖 worker、bridge、SDK 孙进程和会话写锁。
5. **恢复。** 验证 backend、原生会话、账号、工作区和版本。跨引擎移交由宿主创建新会话并显式提供历史摘要。

有效能力是 **引擎声明 ∩ 适配器实现 ∩ 宿主策略 ∩ 当前会话条件**。能力以稳定名字和可选范围返回，例如 `tool-progress`、`approval`、`native-resume`。required 列表缺项即在投递输入前失败；仅请求展示的 optional 能力缺失时省略相应事件。在权限、系统指令或用户身份无法保持的情况下，停止当前执行。询问和审批属于不同的能力。引擎声明支持权限交互也不意味着每次工具调用必然出现审批卡。

## Bridge、MCP 与原生工具

DSH 可通过两种方式接入自定义网关。兼容 Anthropic Messages 的网关使用 `DSH_BASE_URL` 和 `DEEPSEEK_API_KEY`。兼容 OpenAI Responses 的网关使用 `DSH_OPENAI_BASE_URL`（例如 `https://gateway.example/v1`）和 `DSH_OPENAI_API_KEY`，并在 `run.start` 中传入明确的 `model`。后者使用 DSH 自带的 pi-ai provider，原生 Agent 循环与工具关联仍由 DSH 执行。每个 worker 选择一种路由，恢复时使用同一账号、路由和模型配置。Claude bridge 使用目标服务的 Anthropic Messages 接口。

bridge 接受结构化执行描述、发送原生输出、处理反向请求和退出，协议在启动时单独协商。传入可执行路径和 argv，关闭从用户 shell 继承任意环境变量的路径。Node 宿主 binding 与 SDK bridge 是两个独立消费者；其他语言的宿主也可以直接使用标准输入输出协议。

业务应用可以提供作用域明确的 MCP 工具，或使用 `host.tool.invoke` 回调。每个工具选择一条执行路径。引擎自带的文件编辑、终端等能力按宿主策略独立声明和隔离。只支持 MCP stdio 的后端与只提供 HTTP MCP 的宿主需要经过验证的 transport 适配。服务端在执行前校验授权；浏览器的展示开关不参与授权判断。

## DSH 执行中的用户补充

使用 DSH host 插件时，宿主可为单次执行设置 `AGENT_KERNEL_DSH_STEER_PORT` 和独立的 `AGENT_KERNEL_DSH_STEER_TOKEN`。未设置端口时插件保持原有行为。插件仅向 `127.0.0.1` 发送带 Bearer 令牌的 POST 请求，禁止重定向。令牌由宿主生成并绑定当前执行，不能沿用模型密钥。

- `/v1/steer/step` 在原生步骤获准后返回待接收的 `[{id, text}]`。插件将新消息作为用户文本送入当前步骤，保留其他输入。
- `/v1/steer/stop` 在原生轮次即将结束时读取同一队列。有输入就调用 `agent.steer`，下一步按稳定 ID 去重。若无输入，宿主应在返回空数组前关闭本轮接收窗口。
- `/v1/inject/step` 将 Kernel 的 `run.inject` 请求作为带稳定 ID 的用户消息加入下一次模型步骤，`/v1/inject/apply` 只在助手流已经开始后确认消费。注入不调用 `agent.steer`，也不创建新回合。
- 宿主负责核对投递结果、权限、有效期、计费与交付。此桥接扩展只作用于根 Agent，不新增标准输入输出协议指令。见 `test/dsh-steering.test.mjs`。

## 上游依据与升级

- Codex 官方 app-server 文档随仓库演进，实施时以目标二进制的 schema 和实测帧冻结映射。[OpenAI Codex app-server](https://github.com/openai/codex/tree/main/codex-rs/app-server)
- DSH 的 TypeScript 客户端支持指定运行时程序和观察通知，完整终止路径包含客户端关闭。[DSH SDK client](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/sdk/client)
- Claude 的能力和回调签名以安装版本的类型声明为准。[Claude Agent SDK TypeScript](https://code.claude.com/docs/en/agent-sdk/typescript)
- ACP v1 与草案 v2 的连接和能力单独锁定、编译和测试。[官方 Rust SDK](https://github.com/agentclientprotocol/rust-sdk) · [v2 生命周期说明](https://github.com/agentclientprotocol/rust-sdk/blob/main/md/protocol-v2.md)
- AionCore 将后端原生输出归一为 SessionEvent，再交给共享的状态归约器。可借鉴这条依赖方向。[会话模块](https://github.com/iOfficeAI/AionCore/blob/503a87199eb978790ca77675b39c84b241535bf3/crates/aionui-session/src/lib.rs)

升级记录至少包含 OS/架构、Kernel commit、bridge commit、SDK/CLI 精确版本、协议/schema、引擎配置摘要、通过的能力及已知限制。先执行离线协议回归，再录制隔离环境中的真实引擎流，最后验证旧会话恢复与回退。文档链接用于追溯接口设计，兼容表只填写实际跑过的组合。

按策略发现引擎、运行前选择模式、具名非 ACP bridge、选区和图片的示例见[外接应用接口](external-apps.md)。
