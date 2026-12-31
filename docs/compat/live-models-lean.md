# JS 瘦身后的 DeepSeek 与 Luna 实测

2026-12-30 北京时间 00:53 至 01:17，在 macOS arm64 上使用本地工作树和重新安装的离线包。测试对应 [v1.4 开发计划复核](coverage.md)。[脱敏记录](live-models-lean.json)按构建拆分，列出版本、摘要、每组起止时间、状态、事件和用量。未混入[较早构建](live-models.md)的测试。

**六个组合均完成两轮对话、重启恢复、真实只读工具、长文与流中取消。** 真实模型暴露了一处 Rust Host 突发输出中断和一处格物测试授权缺口。下文保留两次初测和另外两次未达标的观测。服务端首段等待仍可能很长，本次没有测 Ark 浏览器。

## 本次构建和范围

- 修复后包为 `agent-kernel-managed-0.1.0-darwin-aarch64.tar.gz`，SHA-256 为 `16f1300955d14e24f103e4b0a512c3445f9edc35c3dc9d35dc3b353518752233`。Host 摘要为 `10b8d3802816dd86d7bd7301e3281dc8f2cbe1ce3b05f335052d3d82dbe1e6d9`。校验 22 份文件，在新目录离线安装。与修复前包相比，Host 二进制已变，Node 包相同，Python wheel 压缩包摘要变化但解压后八个文件逐字节相同。
- 使用 Codex CLI 0.178.0、DSH SDK 0.3.0-rc.2、Claude Agent SDK 0.3.348。Codex 使用原生 app-server，其他两款通过 Node SDK 桥。Claude 指运行引擎。OpenCode Go 返回 `deepseek-v4.1-flash`，中转站返回 `gpt-5.6-luna`。这能验证网关回报的模型名，未穿透网关核验底层部署。
- Codex 和 DSH 走 Responses，Claude 接 DeepSeek 用 Messages，Claude 接 Luna 使用本地 [LiteLLM 1.82.0 转换](../../test/support/live-messages.py)将 Messages 转成 Responses。生产接入仍需兼容的网关。未认证 Luna 原生 Messages。
- [计量中继](../../test/support/go-relay.mts)只允许指定上游和模型，禁止跳转，限制请求数量。引擎使用独立目录与临时令牌。模型只看到合成内容。回执不保存用户密钥、工具参数、对话或模型正文。
- [原生 CLI](../../test/live-native-host.mts)用空 PATH 运行安装包的 Rust Host 和独立 Codex，分别调用两家上游，核对动态角色、技能及算术结果。CLI、Python 和 Node 预检一致。测试启动器和计量中继在 Host 进程树外运行。没有将 DSH、Claude 称为无 Node 的运行路径。

## 最终安装包的六组对话

[受管应用测试](../../test/live-managed.mts)从应用创建后的预检开始计时，表中每格先列第一轮，再列第二轮。每组共三次上游 HTTP 200，逐次确认了 SSE、模型标识、正输出用量和结束事件。

| 引擎 | 模型 | 首段正文 ms | 完成 ms | 正文增量数 |
| --- | --- | ---: | ---: | ---: |
| Codex | DeepSeek | 9157 / 5969 | 9177 / 6614 | 2 / 3 |
| DSH | DeepSeek | 2017 / 3912 | 2104 / 4058 | 3 / 4 |
| Claude | DeepSeek | 4286 / 3448 | 5497 / 3571 | 5 / 4 |
| Codex | Luna | 3327 / 6786 | 3389 / 6822 | 17 / 32 |
| DSH | Luna | 3169 / 8084 | 3175 / 8097 | 2 / 2 |
| Claude | Luna | 3470 / 11201 | 4683 / 11559 | 17 / 31 |

1. 每组撤销技能后装配报 BINDING_MISSING，未访问模型。恢复后，独立随机码分别从 AGENTS.md 和以指令形式交付的 SKILL.md 到达模型。第一轮核对算术且不复述本轮随机参考号。
2. 关闭 Host，重开同一临时 SQLite 库，先逐条回读第一轮游标后的事件和最终结果，不新增请求或工具调用。第二轮模型取回旧参考号，调用一次 lookup，返回调用时生成的新回执。两个回合都匹配同一个原生会话绑定。
3. 每轮核对文本拼接、连续序号、唯一终态、重复请求去重和同号冲突。DSH 两家上游都核对 medium。Claude 第二轮只批准准确的工具一次。结束时活跃租约为零。
4. [六组负向用例](../../test/support/live-controls.mts)中，Claude 等待工具授权时取消，迟到审批被拒。Codex、DSH 的非法参数被调用前钩子拒绝。全部零业务回调，核对回放和租约清理。

## 长文和实时取消

[流式测试](../../test/support/live-stream.mts)在同一个测试进程记录中继收到的可见正文和 SDK 收到的消息增量。每个组合使用两个独立会话。其一输出十条中文建议，逐段拼接后与最终消息比对。其二在 SDK 收到第一段时取消，此时中继尚未观察到上游完成。每个会话都核对唯一终态、同号重放、完整事件回放及无残留工具或租约。

表中时间为毫秒。发出、上游首段、SDK 首段、完成均从调用 start 前计时。发出指本机中继准备请求上游，首段差包含转换、引擎、Host 入库和 SDK 读取。最大间隔为 SDK 相邻正文之间的最大间隔。取消耗时从发起取消到收齐结果。每格取一次通过严格检查的实测，未通过的尝试另列。

| 引擎 | 模型 | 字符数 | 发出 | 上游首段 | SDK 首段 | 首段差 | 上游 / SDK 段数 | 最大间隔 | 完成 | 取消耗时 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Codex | DeepSeek | 461 | 83 | 18569 | 18571 | 2 | 33 / 33 | 119 | 20083 | 19 |
| DSH | DeepSeek | 449 | 868 | 10952 | 10961 | 9 | 31 / 14 | 422 | 13494 | 10 |
| Claude | DeepSeek | 492 | 199 | 17072 | 17082 | 10 | 78 / 78 | 137 | 18646 | 1057 |
| Codex | Luna | 475 | 746 | 11420 | 11431 | 11 | 353 / 353 | 312 | 11989 | 18 |
| DSH | Luna | 427 | 912 | 10050 | 10062 | 12 | 311 / 18 | 74 | 10346 | 15 |
| Claude | Luna | 423 | 462 | 8726 | 8734 | 8 | 301 / 301 | 101 | 9100 | 1046 |

首段差为 2–12 毫秒。等待主要发生在中继收到首段正文之前，这段时间包括网络、网关与模型。DSH 路径出现合并，尤其 Luna 一次返回 311 个正文事件，SDK 收到 18 段，拼接正确。两次 Claude 取消约需一秒。上述样本无法推算 P95 或证明取消立刻停止上游计费。

## 发现、修复与未达标尝试

1. **Codex + Luna 中断。** 修复前，中继约 3 毫秒内观察到 198 个正文事件，SDK 仅收到 4 段就以 interrupted 结束。上游未见结束事件。用[本地 Codex 复现](../../test/managed-native.mts)一次送入 1,060 段，旧包也中断。Worker 普通未确认窗口为 2,048 条，而 [Rust Host 入站队列](../../crates/agent-kernel-host/src/client/transport.rs)原来只有 128 帧，满时会关闭该通道。现设为有界 4,096 帧，保留每通道 8 MiB、总线 32 MiB 限制和先提交再确认。修复后同一用例完整通过，[Rust 回归](../../crates/agent-kernel-host/tests/client_protocol.rs)阻塞第一次提交、送入 2,048 条事件，并在释放前成功初始化另一通道，最后核对所有序号和累计确认。真实 Luna 复验完整交付 353 段。大字节负载仍受原上限约束。
2. **格物复核重复查询。** 首测确实创建两个子任务。分析有一条工具记录，复核有三条。原测试对四个请求都授权，以不同引用数代替回调入口计数，无法证明只进入两次。现在[工具说明](../../test/live-gewu.mts)明确一次读取两期，[测试应用](../../test/support/live-gewu.py)补齐分母和时间窗口，按这张工单在调用前预占一次许可，记录回调入口和拒绝次数，核对操作 ID 与数据库状态。继续要求每角色只有一条成功记录且没有重复请求。[离线回归](../../test/support/test_gewu_guard.py)验证非法请求不占位、八个并发复核只放行一个、不同工单互不影响。该限制只属于本测试应用。
3. **DSH + DeepSeek 未取得 HTTP 状态。** 修复前第一次长文尝试没有收到 HTTP 状态，随后第二次成功。该组因有额外请求而未通过，单独补测通过。无证据判断首次请求是否到达供应商或计费。
4. **DSH + DeepSeek 取消落在上游结束后。** 最终包第一次长文通过。另一会话在 42,556 毫秒才观察到首段，约 4 毫秒内到达 85 段。SDK 收到首段并取消时上游已结束。尽管应用状态为 cancelled，该次未通过流中取消条件。保留原始观测并单独复测，上游未结束时取消成功，10 毫秒后收到结果。

## 格物自主委派

修正测试应用后，修复前后两个安装包各完成一次完整验收。最终包由安装版 Python SDK 加载格物，给 reviewer 绑定独立 profile。问候直接回复，零工具、零子任务。跨月汇总请求由 DSH 上的 Luna 自主委派。analyst 使用 DSH + Luna，reviewer 使用 Codex + DeepSeek。共 6 次 Luna、2 次 DeepSeek 请求。

两名子角色各获一次授权，各有一次真实工具回调，两笔工具回执和两份子摘要的随机引用逐一相符。父回答通过减少金额、百分比、两份引用及“原因未证实”检查。工具数据来自本地随机合成，未使用生产业务数据。重复工单复用原结果，父客户端不能直接读取私有子执行。两个子任务各预留 3,000 token，预留值用于准入，不能推算实际账单。

## 独立 Worker 和兼容 Node Host

这部分运行于本轮瘦身后的独立 Worker 和兼容层，未经过发生变动的托管 Host 接收队列。共 53 次 HTTP 200，均有结束事件及正输出用量。

| 场景 | 请求数 | 核对结果 |
| --- | ---: | --- |
| [业务工具和独立 stdio MCP](../../test/live-provider-extensions.mts) | 24 | 两模型、三引擎、两种工具共 12 组。每组一次工具回调、随机技能标记，禁用后拒绝 |
| [跨引擎上下文](../../test/live-context.mts) | 7 | Codex Luna low 新建、原生续接、改为 medium，再切 DeepSeek medium、DSH、Claude 和 Codex Luna low。每轮重启日志进程，回放后核对参考号 |
| [队列](../../test/live-queue.mts)和[身份策略](../../test/live-host-policy.mts) | 9 | Luna 重排、取消、拒绝旧队首、两个所有者的重名会话、SQLite 重开、摘要复用、错误策略拒绝和无损切换 |
| [运行中追加](../../test/live-inbox.mts)和[治理](../../test/live-governance.mts) | 7 | DeepSeek 在 Codex 和 DSH 工具等待中接收追加输入。收集与复核跨引擎完成，审批回放没有重复执行 |
| [常驻引擎](../../test/live-server.mts) | 6 | DeepSeek 三款引擎各两轮，复用原生会话、引擎和 Worker，顺序和清理通过 |

## 请求统计和复跑

每条 HTTP 200 均确认 SSE 和唯一匹配的模型标识。用量只统计观察到完成事件、带数值用量的请求。包含修复前、取消、未达标和补测，不能据此还原账单。

| 路径 | 请求尝试 | HTTP 200 | DeepSeek / Luna 200 | 完成且有用量 | 输入 / 输出 token |
| --- | ---: | ---: | ---: | ---: | ---: |
| 修复前安装包 | 61 | 60 | 27 / 33 | 55 | 140,971 / 21,095 |
| 独立 Worker 和兼容层 | 53 | 53 | 28 / 25 | 53 | 128,092 / 2,979 |
| 最终安装包 | 52 | 52 | 25 / 27 | 47 | 109,852 / 19,265 |
| 全部 | 166 | 165 | 80 / 85 | 155 | 378,915 / 43,339 |

使用[安装说明](../managed-install.md)和[实测环境说明](live-models.md#请求统计与复跑)设置隔离路径和临时凭据。下列实测会访问收费模型，每家独立执行，最后一次跨两家。离线回归可直接运行已安装 Python SDK 的解释器和本地主机测试。

~~~sh
python3 -I test/support/test_gewu_guard.py
node --test target/ts-runtime/test/live-relay.test.mjs
cargo test --locked --manifest-path crates/agent-kernel-host/Cargo.toml --test client_protocol
node target/ts-runtime/test/managed-native.mjs
~~~

~~~sh
for provider in deepseek luna
do
  node target/ts-runtime/test/live-managed.mjs "$provider" codex dsh claude
  node target/ts-runtime/test/live-managed.mjs "$provider" codex dsh claude --controls
  node target/ts-runtime/test/live-managed.mjs "$provider" codex dsh claude --stream
  node target/ts-runtime/test/live-native-host.mjs "$provider"
  node target/ts-runtime/test/live-provider-extensions.mjs "$provider" codex dsh claude
done
node target/ts-runtime/test/live-gewu.mjs luna deepseek
~~~
