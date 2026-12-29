# 按用途拆分 Wasm 后的实机验证

2026 年 12 月 30 日北京时间 01:46 至 01:54，在 macOS arm64 上完成 42 个场景，全部通过。未重试失败场景。[脱敏明细](live-models-profiles.json)记录各场景的起止时间、请求回执、模型名、用量、版本与文件摘要。上次构建的记录见[历史报告](live-models-lean.md)。

## 验证对象

- 从本地工作树生成托管包，SHA-256 为 `850c355fa9572bbe602769d3c4a72c8cc74294a31a93e0a69b42c63720ce8080`。校验 22 个文件，在新目录离线安装 Node 和 Python SDK。Rust Host 与安装包内二进制逐字节相同。单独构建的兼容 Host npm 包未包含在托管包内，单独进行 SQLite、PostgreSQL 和版本回退验证。
- OpenCode Go 返回 `deepseek-v4.1-flash`，中转返回 `gpt-5.6-luna`。只核验上游返回的模型名。Codex CLI 0.178.0 和 DSH SDK 0.3.0-rc.2 用 Responses。Claude Agent SDK 0.3.348 接 DeepSeek 使用 Messages，接 Luna 使用本机 [LiteLLM 转换](../../test/support/live-messages.py)。没有验证 Luna 原生 Messages。
- [中继](../../test/support/go-relay.mjs)限制目标地址、模型和次数。只发送合成输入，引擎在独立目录使用临时令牌。104 次请求均收到 HTTP 200 和对应模型的流，DeepSeek 51 次，Luna 53 次。99 次收到完整用量，共报告输入 241,134、输出 20,371 tokens。另 5 次在取消后未收到完整用量，无法据此推算完整费用。
- 明细中 `final` 表示托管包验证，`worker` 表示本轮编译的 Worker 和工作树适配器。启动器和中继在被测原生进程树外。未接入 Ark 浏览器，未使用个人 CLI 登录。

## 提交前复核

本报告的模型回执对应实机测试时的构建。提交前另修复了兼容 Host 查询追加消息时的撤权复核，以及 Node 对已关闭、预览中租约的拒绝顺序。测试入口现从 `KERNEL_LUNA_BASE_URL` 获取可信 HTTPS 地址，支持有或没有 `/v1` 的形式。打包脚本增加 Wasm 接口预检。以上变动使用离线测试验证，保留原始实机回执及其文件摘要。复核包 SHA-256 为 `cb13e186fb87f5a5b06bc221cbb3a6beaec066b9b5426141e3343ced0746ba80`，Rust Host 和两份核心 Wasm 与实测版本相同。

## 场景和判定

| 场景 | 组数 | 核对结果 |
| --- | ---: | --- |
| [两轮对话和装配](../../test/live-managed.mjs) | 6 | 移除技能后拒绝装配。恢复后角色、技能、算术和随机参考号均匹配。重开 SQLite，回放第一轮并沿用原生会话。第二轮各调用一次只读工具并验证新回执 |
| [拒绝与取消](../../test/support/live-controls.mjs) | 6 | Codex、DSH 拒绝非法参数。Claude 等待批准时取消，迟到批准被拒。零业务回调，唯一终态、回放一致 |
| [长文与首段后取消](../../test/support/live-stream.mjs) | 6 | 每组两次独立执行。完整输出逐段拼接等于最终消息。另一次在上游结束前取消，终态为 cancelled，回放一致 |
| [工具和 MCP](../../test/live-provider-extensions.mjs) | 12 | 每个组合分别验证回调工具和 MCP，技能生效，工具只调用一次，停用后拦截新执行 |
| [原生独立性](../../test/live-native-host.mjs) | 2 | 空 PATH 下 Rust Host 和独立 Codex 分别请求两个模型，角色、技能标签和算术通过。CLI、Node、Python 预检一致 |
| [多 Agent](../../test/live-gewu.mjs) | 1 | DSH 使用 Luna，Codex 使用 DeepSeek。分析和复核角色均参与，两个授权工具各成功一次，证据、金额、比例和限制说明都正确 |
| [连续对话](../../test/live-context.mjs)、[队列](../../test/live-queue.mjs)、[权限与配置](../../test/live-host-policy.mjs) | 3 | 七轮跨引擎和模型切换，逐轮核验持久回放。Codex 主路由思考强度依次为 low、low、medium、low，备用路由为 medium。旧队首被拒，重排和撤销成功，未授权的切换保留原路由 |
| [追加输入](../../test/live-inbox.mjs)、[审批工作流](../../test/live-governance.mjs)、[热进程](../../test/live-server.mjs) | 6 | DSH 和 Codex 追加均为 applied。审批恢复未重复执行回调。三个引擎核对进程复用、原生会话和终态 |
| 合计 | 42 | 通过 42，失败 0 |

## 流式输出

表中是每个组合的一次完整长文和一次独立取消。首段时间从测试发起计至首段可见正文，分片只数正文。取消耗时从发出取消起算。数值单位为毫秒。

| 引擎 | 模型 | 中继首段 | SDK 首段 | 首段差值 | 中继分片 / SDK 增量 | SDK 最大间隔 | 取消耗时 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Codex | DeepSeek | 15,114 | 15,116 | 2 | 30 / 30 | 116 | 13 |
| DSH | DeepSeek | 19,209 | 19,217 | 8 | 32 / 31 | 96 | 15 |
| Claude | DeepSeek | 34,702 | 34,730 | 28 | 34 / 34 | 99 | 1,069 |
| Codex | Luna | 10,645 | 10,658 | 13 | 345 / 345 | 13 | 19 |
| DSH | Luna | 9,715 | 9,724 | 9 | 336 / 36 | 51 | 9 |
| Claude | Luna | 10,082 | 10,134 | 52 | 311 / 311 | 350 | 1,034 |

首段正文在中继侧已经等待约 9.7 至 34.7 秒。SDK 额外用时 2 至 52 毫秒。DSH 在 Luna 路线上合并了多段输出，完整文本一致。六次取消均在 SDK 侧生效，其中 Claude 接 Luna 时上游仍送达完整计量。取消不能保证供应商立即停止计费。单次样本无法代表持续负载下的延迟分布。
