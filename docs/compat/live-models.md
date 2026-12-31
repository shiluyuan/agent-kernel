# DeepSeek 与 Luna 实机验收

本文记录早期构建。最新结果见 [JS 瘦身和突发输出修复后的实测](live-models-lean.md)。

2026-12-29 在 Apple M1、macOS 26.5.2 arm64 上执行。依据为开发计划 v1.4 第 4.4.8、8 和 11.3 节。基线为 `5d3962e78bea16a27ead0379f0617a16d6df226b` 加本地修改。可在[脱敏记录](live-models.json)核对请求数、版本、文件摘要、分组结果和用量。完整计划的其余工作见[逐项复核](coverage.md)。

**结论**　重新安装的 Rust Host 在三款 Harness 和两款模型的六个组合上都完成了两轮对话、一次工具调用和重启续接。Python 格物通过一次跨引擎、跨模型的自主委派。三款引擎在这里指实际运行的 CLI 或 SDK。Claude 指 Claude Agent SDK，未测试 Anthropic 自有模型。Luna 和 DeepSeek 指网关返回的模型标识，未独立核验供应商内部部署。

## 安装和运行边界

- 本地离线包为 `agent-kernel-managed-0.1.0-darwin-aarch64.tar.gz`，SHA-256 为 `bedc72daee168edc65c0ea2317d4ac7a4039d77b1d0050ed217f2531d10cc1bc`。包内 Host 为 0.1.0，Python wheel 为 0.1.0，Node Client 和内嵌 Worker 源版本为 0.8.0-rc.5。v1.4 是计划编号。没有发布正式版。
- 重新构建后逐项核对 22 个文件。在新目录解压，断开安装源安装两个 SDK，运行包内 Python 和 TypeScript hello。原生 hello 用空 PATH。另用同一应用在 CLI、已安装 Node 客户端和 Python 客户端进行预检，三个完整预检结果相同，包含应用摘要、能力和授权。预检期间没有模型请求。
- [原生 CLI 测试](../../test/live-native-host.mts)把 Host 及 Codex 的 PATH 置空，使用绝对路径的原生程序和独立 HOME。Rust Host 直接启动 Codex，在 Luna 上一次返回两个随机角色与技能标记以及正确算术结果。测试启动器和计量代理在 Host 进程树之外，使用 Node。这个实测环境有脚本运行时。无脚本运行时的 Linux 容器另有[本地工单测试](../native-host.md)。
- Codex CLI 0.178.0 以 app-server 运行。DSH SDK 0.3.0-rc.2、Claude Agent SDK 0.3.348 使用 Node 24.24.0 和 SDK bridge 0.4.0。第三方引擎独立安装。Python 3.13、Rust 1.92。受管 Host 只用单一可信身份域和临时 SQLite。真实模型用例主要串行运行，隔离测试最多两个活跃执行，格物最多两个并行子任务。
- OpenCode Go 的 `deepseek-v4.1-flash` 支持此次使用的 Responses 和 Messages 路径。SmartPaiPai 的 `gpt-5.6-luna` 走 Responses。Claude 到 Luna 经过仅供验收的[本机协议转换](../../test/support/live-messages.py)，使用 LiteLLM 1.82.0、OpenAI Python 2.24.0、aiohttp 3.12.15。部署时须自行提供兼容 Messages 的网关。没有验证 Luna 原生 Messages。

## 六组受管应用

在[安装版应用测试](../../test/live-managed.mts)中，角色和技能使用两个独立随机码。第一轮保存随机参考号且不在回答中复述，同时完成算术。关闭整个 Host，重新打开同一个库。第二轮只向应用传入追问，检查上一轮的参考号和真正调用工具时新生成的回执。每组 3 次上游 HTTP 200，均观察到 SSE、指定模型名、用量和完成事件。DSH 的 6 次请求均核对了 medium。表内两项数字依次对应第一、第二轮。

| Harness | 模型 | 接口 | 首段文本 ms | 完成 ms | 文本增量数 | 审批次数 |
| --- | --- | --- | ---: | ---: | ---: | ---: |
| Claude | DeepSeek | Messages | 9696 / 4258 | 10825 / 4431 | 4 / 4 | 0 / 1 |
| Claude | Luna | Messages 经 LiteLLM 转 Responses | 5724 / 6124 | 6169 / 6404 | 17 / 28 | 0 / 1 |
| DSH | DeepSeek | Responses | 2506 / 4049 | 2588 / 4200 | 3 / 4 | 0 / 0 |
| DSH | Luna | Responses | 4077 / 4173 | 4084 / 9022 | 2 / 8 | 0 / 0 |
| Codex | DeepSeek | Responses | 8149 / 6587 | 8662 / 6716 | 4 / 7 | 0 / 0 |
| Codex | Luna | Responses | 3830 / 6037 | 3922 / 6246 | 19 / 35 | 0 / 0 |

计时从应用构建完成后、预检之前开始，包含引擎启动、网络、模型和工具等待。每格只有一次观测。部分短回复只有两三段文本，实际体验仍可能呈现成块输出。已核对最终消息的增量拼接、顺序和回放，尚未测量 Ark 浏览器渲染、长文逐段间隔或尾延迟分布。

每组另核对以下约束。

- 撤销技能后在装配阶段返回 `BINDING_MISSING`，零模型调用。恢复授权后，两轮都读到角色、以指令形式交付的 SKILL.md 和第一轮参考号。原生技能目录的所有能力未在这六组中逐一认证。
- 仅第二轮调用 lookup，PreToolUse 执行一次。Claude 仅对准确匹配的 `mcp__kernel_host__lookup` 作一次授权。DSH 与 Codex 用只读回调。
- 事件序列连续，末游标等于结果游标，每轮一个公开终态。重放排除起点，不产生新请求。同号同内容得到相同回执，同号改内容返回冲突。每个临时库有两个成功执行、一个成功工具回执、一个原生会话绑定，活动租约为零。测试不保留对话库。
- [负向场景](../../test/support/live-controls.mts)另用 DeepSeek 跑了 5 次请求。Claude 在待审批时取消，收到 cancelled，迟到审批被拒，Hook 和业务调用均为零。DSH 和 Codex 各触发一次越权参数拒绝，工具账本为 denied，业务调用均为零，模型随后能完成回答。三组都核对重放和剩余租约。

## 格物自主委派

[已安装的 Python SDK](../../test/support/live-gewu.py)加载包内格物样例，给 reviewer 增加独立 profileRef。配置见[测试入口](../../test/live-gewu.mts)。应用只提交问候和随机工单的跨月比较问题。业务数据和两份引用由本地工具提供，应用没有预写子任务调用顺序。

- 问候直接完成，子执行和业务查询均为零。比较任务中，DSH 上的 Luna 主角色先尝试直接访问两项业务工具。Hook 根据角色和聚合范围拒绝了两次请求。随后模型发起两个真实委派。
- analyst 使用 DSH 与 Luna，仅可调用 query_metrics。reviewer 使用独立工作区的 Codex 与 DeepSeek，仅可调用 lookup_definition。两次成功回调分别生成随机引用。后者为受管 MCP 单工具绑定。独立 stdio MCP 另验。
- SQLite 中两名子角色的会话、执行和操作标识各不相同。两个子执行和工具回执均成功，每个摘要包含本次工具生成的对应引用。根客户端直接读取子执行获拒。两份引用、随机减少金额、百分比和“原因未证实”标记都出现在一次父执行结果中。程序核对这些字段，未对整段文本做语义审计。
- DSH 6 次请求，Codex 2 次。子任务各预留 3,000 token，按 6,000 总额记准入账。上游两路共报告输入 29,835、输出 3,013，含父任务和重复上下文。准入预留不能充当计费硬上限。基期零、缺证据、口径不一致和非法数值另用确定性对端验证。

## Worker 和兼容 Node Host

以下用例复用现有入口。它们的结果不能证明排队、工作流或跨配置切换已完整迁到新 Rust Host。Luna 的 6 组扩展和初始 Worker 检查使用中继修复前的 Worker。DeepSeek 的 6 组扩展、常驻引擎与下表其余场景使用重新构建的 Worker。六组受管应用、负向场景、原生 CLI 和格物均使用重新安装的包。

| 脚本 | 上游 HTTP 200 | 已核对 |
| --- | ---: | --- |
| [扩展](../../test/live-provider-extensions.mts) | 24 | 三引擎 × 两模型 × 只读回调及独立 stdio MCP 共 12 组。每组一次真实回执、一个随机技能标记，禁用后拒绝。Claude 回调走 host-mcp。Codex 的外部 MCP 和 Claude 的两种工具都逐次审批 |
| [常驻引擎](../../test/live-server.mts) | 6 | DeepSeek 三款引擎各两轮，同原生会话、同引擎和 Worker 进程、标记回忆、事件顺序和清理 |
| [跨路由历史](../../test/live-context.mts) | 7 | Codex Luna low 新建及原生续接 → medium 回放 → Codex DeepSeek medium → DSH DeepSeek → Claude DeepSeek → Codex Luna low。第 2 至 7 轮均读回随机标记。每轮强停并重启日志进程，重复边界事件后恢复至 closed。此次强停对象仅为日志进程 |
| [排队](../../test/live-queue.mts) | 2 | Codex Luna 三笔排队，重排并取消一笔，旧队首未派发，仅余两笔按新顺序到达 |
| [运行中追加](../../test/live-inbox.mts) | 4 | Codex 和 DSH 各在 DeepSeek 上调用一次工具，在等待中追加不同的随机标记，回复同时包含两项，投递状态 applied |
| [任务和审批](../../test/live-governance.mts) | 3 | Codex 收集只读工具证据，DSH 复核，审批与回放后仅一次业务回调 |
| [身份与切换](../../test/live-host-policy.mts) | 7 | Luna 两个所有者使用同名会话，重开 SQLite、摘要复用、无效路由与策略拒绝，原会话仍可用，最后成功切至 DSH |

## 失败与修复记录

1. 初版安装包在 Claude 的预检拒绝静态 callback，未联系上游。Rust Worker 现对获准的回调使用本次执行专属的 MCP 中继。Host 对 MCP 和审批分别核对授权。已有同名服务、外部工具误绑、撤权或禁止工具都会拒绝。预检不占用套接字。私有 Claude 子角色带工具时会在装配阶段拒绝，避免等待无人可处理的审批。
2. 首次 Luna 转换丢失流式参数，本地拦截 6 次。强制流式后发现重复 message_start，首次真实上游返回 200 但客户端失败。测试转换器保留单个开始事件后通过。这个兼容处理只在测试端。
3. 首次取消测试按模拟对端的 admitted 字段断言，实际 Worker 返回 state=requested。统一模拟回执与真实协议，并复验 cancelled 终态。原生预检样例最初漏填 requiredTools，校验在本地拒绝。显式填入空数组后再进行三端对照。
4. macOS 默认临时目录的符号链接导致原生技能和 DSH 进程池共 8 项失败。测试现在使用规范路径，保留内核对文件路径的检查。默认临时目录下已通过全部 593 项适用测试。两个 Linux 限定用例在本机跳过。

## 请求统计与复跑

记录中共 114 次真实上游 HTTP 200，DeepSeek 66 次、Luna 48 次。主验收各组共 85 次，另有[初始 Worker 三引擎检查](../../test/live-engines.mts)12 次，以及预查、修复前调试和重测 17 次。102 次保留了数值用量，合计输入 242,916、输出 9,908 token。其余 12 次仅确认用量为正。统计包含失败的客户端尝试，不能换算实际账单。真实测试已结束。

按[安装说明](../managed-install.md)解压并安装两个 SDK。将 KERNEL_MANAGED_DIR 指向解压目录，KERNEL_BIN 指向单独构建的 Worker 原生程序，KERNEL_CODEX_BIN 指向锁定的原生 Codex。源码仓库需先装好两个 bridges 子目录中的依赖。仅在允许付费的隔离环境中，用密钥管理器提供对应的 KERNEL_GO_KEY 或 KERNEL_LUNA_KEY。使用 Luna 时还须通过 KERNEL_LUNA_BASE_URL 指定可信的 HTTPS 服务地址，可带 /v1。跨模型格物需要两套凭据。Claude 到 Luna 另设 KERNEL_LITELLM_PYTHON 指向含上述三个库的解释器。下面每一行独立计费，按需要选择。

~~~sh
node target/ts-runtime/test/live-managed.mjs deepseek claude dsh codex
node target/ts-runtime/test/live-managed.mjs luna claude dsh codex
node target/ts-runtime/test/live-managed.mjs deepseek claude dsh codex --controls
node target/ts-runtime/test/live-provider-extensions.mjs deepseek dsh claude codex
node target/ts-runtime/test/live-provider-extensions.mjs luna dsh claude codex
node target/ts-runtime/test/live-native-host.mjs luna
node target/ts-runtime/test/live-gewu.mjs luna deepseek
~~~

测试端只向预设供应商和模型转发流式请求，禁止自动跳转，使用临时令牌和独立目录。常规每个引擎实例最多 6 次，原生 CLI 1 次，格物 DSH 11 次、Codex 3 次。测试不导入个人登录，不将上游密钥写到引擎配置、包或报告。旧版场景脚本各自需要临时授权配置，见[路由说明](../luna-acceptance.md)。普通离线 CI 不会执行计费用例。
