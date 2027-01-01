# Driver SPI 与规范化事件日志

三种原生 harness 的进程模型不同。Codex 复用 app-server，Claude 按会话复用查询流，DSH 复用原生会话并保留续接能力。Node SDK 用 Driver Registry 描述这些稳定差异，具体命令、URL、环境变量和凭据仍由受信任的部署配置管理。

```js
import {
  createCanonicalEventLog,
  createDriverRegistry,
} from "@shiluyuan/agent-kernel-client";

const registry = createDriverRegistry();
const driver = registry.get("dsh");
const log = createCanonicalEventLog(
  { sessionId, runId, executionId, epoch },
  { driver },
);

for await (const event of committedEvents) log.record(event);
const state = log.snapshot();
```

Registry 只返回版本、会话策略、续接模式和能力名。它不返回可执行命令、地址、请求头或凭据。`createDriverRegistry` 的结果还可以作为能力中心的只读输入，实际执行前仍需校验当前策略和扩展 revision。

## 事件日志边界

`createCanonicalEventLog` 接受已经由 Kernel 提交的 v1 runtime event。它会检查同一 execution lease、连续的 `runtimeSequence`、重复帧的一致性，以及审批请求和解决帧的配对关系。重复投递会返回 `duplicate: true`，内容不同的同序号帧会拒绝。

日志只保存事件摘要和 SHA-256 指纹，不保存提示词、工具参数、模型输出或诊断正文。`snapshot()` 给出当前游标、状态、待决审批 ID 和取消意图，方便服务端恢复和 UI 重新订阅。

- `run.input_accepted` 将状态推进到 `running`
- `run.native_ended` 将状态推进到 `ended`
- `run.closed` 是唯一终态边界，之后的新帧都会拒绝
- `requestCancel("turn" | "session")` 只记录宿主意图，实际取消仍通过 Kernel RPC
- `approval.requested` 必须先出现，`approval.resolved` 或 `approval.expired` 才能收尾

这层不会伪造终态，也不会重发输入。跨 worker 恢复时，服务端从持久事件表读取缺口，再按序交给新的日志实例。

## Rust 协议源与扩展

Rust 的 `src/harness/mod.rs` 暴露统一 `HarnessAdapter` 生命周期 SPI。新适配器按
`prepare → start_prepared → send_input / inject → interrupt → finish` 接入，所有
请求都携带运行 ID 和 revision。`HarnessCatalog` 在注册时校验 descriptor、拒绝重复
身份，并允许 Fake Harness 在不修改 Kernel 状态机的情况下运行完整生命周期。进程级
执行由 `src/harness/registry.rs` 的同一注册表绑定到 Codex、Claude、DSH 和 ACP，
`process.rs` 只负责通用进程隔离和清理。

`agent_kernel::protocol::DRIVERS` 定义内置驱动的会话策略、原生能力和中继方式。静态声明只描述适配范围。DSH 的指令注入和 Codex 的原生 steer 有不同的确认语义。确认能否用某项能力时，先取 `kernel.catalog`，再用实际执行参数调用 [run.preview](run-preview.md)，ACP 还需等待对端协商。

接入自定义引擎时优先使用 [bridge-v1](../examples/echo-bridge.mts) 或 ACP，在部署配置注册命令与别名，按策略选择 `agentRef`。新模型目录走 [ModelProvider](model-routing.md)，不需要创建新的引擎。新工具、MCP、Skill 通过 [扩展注册表](extensions.md) 注册和启停。

事件状态转换由 Rust 的 `Phase` 维护。首次接收输入前允许 `failed`、`cancelled` 或 `interrupted` 直接关闭，例如排队取消、容量拒绝或准入超时。不得为这些情况伪造接收、模型输出或工具执行。出现原生失败后不能用成功终态覆盖，未确认清理可以将结果降为中断。

运行 `node target/ts-runtime/scripts/generate-protocol.mjs`，从 Rust 导出的驱动、转换表及标准 JSON Schema 生成 Node 运行时清单与 TypeScript 执行类型。通过 `node target/ts-runtime/scripts/generate-protocol.mjs --check` 检查漂移。Rust 宿主可选用[持久化事件日志](rust-recovery.md)。

### 维护边界

- 新增驱动时在 Rust 的 `DRIVERS` 定义原生能力、适配方式和进程共享策略，同步公共协议的后端枚举。Node 的驱动注册表、运行配置、Agent Bundle 与遥测从同一份清单读取。生成检查会拒绝后端枚举漂移。
- 调度上限与默认值在 [server/limits.rs](../src/server/limits.rs) 修改。Node 对调用方参数做同步检查，Rust 在实际创建运行时再次验证。多租户宿主的 `maxPerOwner` 配额、身份隔离、按请求选择配置仍由宿主管理。
- 事件作用域和清理约束来自 [运行时事件协议](contracts/runtime-event.schema.json)。生成的规则与类型声明随客户端一起打包。只读规则覆盖内置驱动、状态转换、[证据校验](evidence-gates.md)和工具状态，使用方无需安装 Rust 工具链。
- 对同一信任域中固定配置的服务，优先使用 [createKernelServer](kernel-server.md)。现有 `createRuntimePool` 仍可隔离多个宿主配置。它承担跨配置的配额和进程管理，在每个配置内部由 Rust 校验执行身份。
