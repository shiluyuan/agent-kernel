# Luna 真实模型验收记录

本记录只保存脱敏结果，不保存 API key、请求头、提示词全文、模型输出全文或业务数据。

首轮验收日期为 2026-12-23。模型路由为 `gpt-5.6-luna`，网关为 OpenAI Responses 兼容端点。测试通过临时本地 relay 转发认证，relay 只转发 JSON body、`Content-Type` 和授权头，真实推理仍由上游网关完成。

## 已通过的真实场景

| 场景 | 结果 | 证据 |
| --- | --- | --- |
| DSH 流式输出、历史输入和宿主工具 | 通过 | `test/live-scenarios.mts dsh`，上游 HTTP 200 |
| DSH Skill 与 callback tool | 通过 | `test/live-extensions.mts dsh tool`，工具调用 1 次 |
| DSH Skill 与外部 MCP | 通过 | `test/live-extensions.mts dsh mcp`，MCP 调用 1 次 |
| Codex 原生会话续接 | 通过 | `test/live-codex.mts`，两轮请求均 HTTP 200，原生 session ID 保持一致 |
| Codex callback tool | 通过 | `test/live-codex.mts`，动态工具往返通过 |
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

## 2026-12-28 常驻服务复验

从当前源码构建 Rust Release 和匹配的 Node 客户端，使用 [常驻服务](kernel-server.md) 和 `test/live-server.mts`。最终一轮收到 8 个 Responses 流，均为 HTTP 200，返回模型与 `gpt-5.6-luna` 一致，观察到完成事件与非零输出用量。测试使用临时目录、随机合成输入和本机转发器。各引擎独立运行两轮，第二轮不重新提供历史文本。

| Harness | 请求数 | 验收内容 |
| --- | ---: | --- |
| Codex | 3 | 首轮两次 lookup，次轮复述标识和两条工具回执 |
| DSH | 3 | 首轮两次 lookup，次轮复述标识和两条工具回执 |
| Claude Code | 2 | 通过 LiteLLM 转换 Messages 请求，次轮复述随机标识，未测此引擎的工具 |

每组都核对了服务 PID、引擎 PID、原生会话 ID、事件连续性和清理确认。一轮早期 DSH 测试首轮输出未匹配标识，测试按预期失败。随后改用完整的短随机码、明确要求逐行输出，并增加实际回调次数检查。最终全组通过。模型生成仍有波动，此记录不代表生产成功率。启动耗时的对照实验使用本地固定响应，与此处的真实推理分开统计。

## 2026-12-28 · Rust 准入、切换与事件恢复

在隔离临时工作区使用 Rust Release Worker、Codex app-server、DSH SDK 与 Claude Agent SDK 验证。Claude 通过本地 LiteLLM 将 Messages 协议转接到 Luna，模型供应商与 Harness 分开选择。使用合成任务和随机回执，未将凭据写入仓库。

| 场景 | 验收依据 |
| --- | --- |
| [七轮同一会话](../test/live-context.mts) | Codex 先使用 gpt-5.6-luna low，第二轮原生续接，第三轮切至 medium，第四轮切至 gpt-6-luna。随后用 DSH、Claude 和 Codex。第 2 到 7 轮均从历史找回首轮随机标记。预检与正式启动的决策一致 |
| [日志重启](../test/support/journal-restart.mts) | 对上述七轮真实事件各做一次写入进程强制退出、重开和重复投递。游标连续，均恢复到 closed |
| [调用与技能](../test/live-extensions.mts) | Codex、DSH、Claude 各验证一次宿主工具和一次 stdio MCP。六组均核对预检路由、技能与工具的独立随机值、实际调用次数和禁用后拒绝。Claude 的宿主工具通过 host-mcp 中继，两个场景各审批一次。Codex MCP 审批一次 |
| [单工具超时](../test/live-tool-deadline.mts) | Codex 宿主回调限制 150 毫秒，全局限制 5 秒。故意延迟 950 毫秒后返回随机回执。验证只调用一次、在最终答复前收到取消信号、模型收到 unknown，迟到回执未进入答案 |
| [输入与流式输出](../test/live-scenarios.mts) | Codex 在工具执行期间追加输入，重复提交同一请求仅产生一份回执。DSH 验证传入历史、工具值与公开流式输出 |
| [常驻服务](../test/live-server.mts) | Codex 与 DSH 各连续运行两轮。首轮两次工具调用，第二轮复用原生会话，准确返回标记和两张回执 |
| [隔离工作树](../test/live-worktree.mts) | Codex 加 gpt-5.6-luna 使用 host-tool 修改临时文件。逐字节核对内容、Git diff、主工作树未改动、续聊与进程回收 |

复现七轮测试需配置 `KERNEL_LIVE_CONFIG`、`KERNEL_MODEL`、`KERNEL_SECOND_MODEL`、`KERNEL_MESSAGES_MODEL`。最后一个变量为已授权的 Messages 路由别名。配置使用 `project` 工作区和 `default` 策略，三个引擎均允许 stream 与 native-resume。网关应允许两个模型，并在宿主端保管密钥。设置 `KERNEL_DURABLE_BIN` 可启用日志进程中断验收。这些测试会产生实际模型费用。

```sh
cargo build --locked --release --bin agent-kernel --example durable-events
rustup target add wasm32-unknown-unknown
node target/ts-runtime/scripts/build-policy.mjs
KERNEL_DURABLE_BIN="$PWD/target/release/examples/durable-events" node target/ts-runtime/test/live-context.mjs
```

单工具时限测试使用预先允许的合成 `lookup` 回调，配置只在临时目录内修改。可选运行 `node target/ts-runtime/test/live-tool-deadline.mjs`。使用 Claude 时将 `KERNEL_MODEL` 设为 Messages 路由的模型别名，分别执行 `node target/ts-runtime/test/live-extensions.mjs claude tool` 和 `node target/ts-runtime/test/live-extensions.mjs claude mcp`。一次性测试审批只允许对应的临时工具。

原生 apply_patch 的单独测试使用真实 Codex CLI 与固定 Responses 本地端点，要求宿主允许 Linux 沙箱及网络命名空间。宿主工具写入不能用来证明原生补丁路径通过。

### DSH 投影迁至 Rust 后的复验

`node target/ts-runtime/test/live-scenarios.mjs dsh` 通过官方 DSH SDK 请求 gpt-5.6-luna。一次工具任务观察到 3 条活动快照和 3 条配对更新，覆盖原生 turn 与 step。逐个检查活动 ID、序号、基础版本和成功状态。实际执行一次 lookup，工具完成事件与调用 ID 一致。活动数量取决于模型与引擎，测试不约定固定步数。

同一会话七轮切换和七轮事件日志恢复均重新通过。三种引擎的宿主工具与外部 MCP 六组用例分别验证技能回执及禁用后的拒绝。跨会话委派、重复通知、审批失败和非法帧另用可控输入覆盖，不计入真实模型调用结果。

### 多账号调度、上下文和会话续接迁入 Rust 后的复验

2026-12-28 使用隔离的临时工作区、SQLite 和随机编号通过两组真实模型验收。两组脚本只在明确调用时运行，会产生模型费用。测试日志仅记录结果与统计，不输出凭据、原生会话 ID 或历史正文。

- [跨引擎七轮](../test/live-context.mts) 经 Codex 首轮、同路由续接、思考强度从 low 切至 medium、gpt-5.6-luna 切至 gpt-6-luna、DSH、Claude Code、Codex。Claude Code 通过 LiteLLM 调用 gpt-5.6-luna。每次切换均要求模型找回首轮随机编号。每轮独立核对事件日志重启恢复。
- [宿主七轮](../test/live-host-policy.mts) 由两个账号并发使用同一逻辑会话名，关闭宿主、重开 SQLite 后分别核对原生绑定和随机编号。随后只给 DSH 一条摘要和一条记忆，要求返回两个编号。另一条会话传入 129 条历史，确认拒绝后原 Codex 租约仍能发起请求，再通过合规的 transcript 切换到 DSH 并取回编号。

在完成上方源码构建后，宿主测试使用同一个 `KERNEL_LIVE_CONFIG` 和 `KERNEL_MODEL`。配置需允许 Codex、DSH、`stream` 和 `native-resume`，使用 `project` 工作区及 `default` 策略。请只使用临时环境。运行 `node target/ts-runtime/test/live-host-policy.mjs`。并发压力和进程故障另用本地可控响应验收，不能据此推算真实模型吞吐。

## 2026-12-28 工作流、原生租约和扩展复验

- [宿主脚本](../test/live-host-policy.mts) 增加了已取消的请求与格式非法的二进制路径，连同 129 条超限历史，三次拒绝后均保留原 Codex 客户端。该客户端随后实际返回原编号，再按授权历史切到 DSH。
- [跨引擎工作流](../test/live-governance.mts) 使用同一份临时配置，启用 Codex、DSH、流式输出以及名为 `lookup` 的回调工具。运行 `node target/ts-runtime/test/live-governance.mjs` 会产生费用。两条合成记忆分两页输入，仅相关一条进入 Codex。模型实际调用一次工具。宿主提交 SQLite 事件和工具回执，保存待审批快照。恢复时按操作 ID 和快照版本批准第二步，DSH 读取第一步结果并返回两项随机标识。两步均核对终态和事件重放。再次从完成快照恢复后，累计工具调用仍为一次。工作流快照由脚本在内存中复制并重新装载，进程崩溃另由本地故障测试覆盖。
- [扩展脚本](../test/live-extensions.mts) 对 Codex、DSH 和 Claude Code 分别验证技能与宿主工具、技能与外部 stdio MCP。六条路径均核对独立随机标识、一次实际调用和禁用后的拒绝。Claude Code 的宿主工具通过 SDK MCP 接入，模型经 LiteLLM 调用 Luna。

以上模型验收使用合成数据。时钟边界、配额拒绝、回执丢失及故障注入使用可控的本地测试，避免主动消耗真实额度来触发拒绝。

## 2026-12-28 rc.4 验收

使用本轮构建的 Worker、Host 和 Client。七轮上下文切换、双账号隔离与 SQLite 重开、运行中输入、常驻进程续接和工作流恢复通过。三个引擎各自完成 Skill 加宿主工具、Skill 加外部 MCP，逐次核对一次实际工具调用、随机回执和终态遥测。工作流另验证在有限预算下选中相关来源，重放未重新派发已完成操作。Codex 经受限宿主工具修改临时工作树，核实文件、Git diff、原工作树和续接。

宿主工具编辑和原生编辑分开记录。本地运行环境不能创建嵌套网络隔离。GitHub Runner 的原生测试使用 Codex CLI 和可重复的本地 Responses 服务。部署环境启用原生编辑前仍须在目标机器完成探针。

## 2026-12-28 main 的 P0 和 P1 回归

本轮使用本地源码构建的 Rust Worker、Client 和 Host。Codex、DSH、Claude Code 是三个执行引擎。模型使用 gpt-5.6-luna 和 gpt-6-luna，Claude Code 经 LiteLLM 调用 gpt-5.6-luna。只向模型发送合成内容，所有随机标识均在测试时生成。

| 验收路径 | 观察到的结果 |
| --- | --- |
| [队列竞争](../test/live-queue.mts) | 已经选中第一条但准备尚未结束时，将第三条移到最前并撤销第二条。过期的选择未启动 Worker。仅运行两次，两份回复分别匹配第三、第一条的标识 |
| [工作区插入](../test/live-inbox.mts) | Codex 和 DSH 在工具调用期间收到单独生成的标识。重发相同的插入请求仍只有一个执行和一次工具调用。回执为 applied，最终回答含工具回执和插入标识。关闭插入权限的 Codex 对照组在结束后为 expired，回答中没有插入标识 |
| [Claude Code 插入](../test/live-extensions.mts) | 在一次受审批的宿主 MCP 回调中插入新标识。核实一次原生接收事件，回答同时包含技能、工具和插入标识。此项使用 Client 直连 |
| [隔离、重启与切换](../test/live-host-policy.mts) | 并行账号隔离。重新打开 SQLite 后 DSH 使用已保存的摘要和指定记忆。超长历史、取消、无效路由和未配置策略均拒绝，原客户端继续取得有效回复，再切至 DSH 找回原标识 |
| [七轮对话](../test/live-context.mts) | 同一路由续接后改变思考强度、切换两个 Luna 模型，再跨 DSH、Claude Code 和 Codex。第 2 至 7 轮均找回首轮随机标识，逐轮验证持久化事件恢复 |
| [扩展](../test/live-extensions.mts)和[工作流](../test/live-governance.mts) | 三个引擎分别验证技能与自定义工具、技能与外部 MCP 共六种组合。Codex 写入工具回执，DSH 验证结果，恢复没有重复调用 |

以下命令使用前文的隔离配置，产生真实模型费用。工作区测试要求 `project` 和 `default`，具备只读 `lookup` 回调及 `stream`、`callback-tools`、`prompt-injection` 权限。对照组使用单独的配置，明确移除 `prompt-injection`。仅从请求的必需能力中省略该项，无法关闭策略已授予的能力。

```bash
node target/ts-runtime/test/live-queue.mjs
node target/ts-runtime/test/live-inbox.mjs codex
node target/ts-runtime/test/live-inbox.mjs dsh
KERNEL_LIVE_CONFIG="$CONFIG_WITHOUT_INJECTION" node target/ts-runtime/test/live-inbox.mjs codex --deferred
KERNEL_MODEL="$KERNEL_MESSAGES_MODEL" node target/ts-runtime/test/live-extensions.mjs claude tool --inject
node target/ts-runtime/test/live-host-policy.mjs
```

极端状态另外使用可重复的本地测试。DSH 的长度截断和无状态步骤在官方 SDK 与本地 HTTP 端点验证。100 个并发 Codex 会话使用本地 SSE，取消 10 个，其余 90 个回复逐项核对，所有进程退出。并发和故障注入结果不能用来推算云端模型的容量。
