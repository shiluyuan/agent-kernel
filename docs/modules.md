# 源码模块目录

使用现有接口时，先从[本地示例](first-run.md)开始。维护代码时，按下表找到责任模块。路径均相对仓库根目录。Linux 归档含可执行文件、两个 Node 目录、协议和示例。Rust 源码与测试在[源码仓库](https://github.com/shiluyuan/agent-kernel)。

## 从请求到界面

1. 应用服务确认用户、会话和工作区权限，持久化本次执行 ID。参考 [examples/run.mts](../examples/run.mts)。
2. Node 通过 `createKernelClient` 启动 worker。其他语言可对接 [JSON-RPC 协议](host-protocol.md)。
3. worker 读取策略，确认后端允许的能力，启动原生引擎并绑定会话。引擎负责模型循环。
4. 宿主在 `commitEvent` 中提交事件和公开投影，客户端随后确认。浏览器只读取授权后的展示数据。
5. 宿主等待 `run.closed`，检查执行、清理与业务回执，最后关闭客户端。中断或未知的外部操作需[先对账再重试](operations.md)。

## 给应用开发者

| 需求 | 目录或文件 | 入口 |
| --- | --- | --- |
| 多会话进程调度、原生会话绑定 | `crates/agent-kernel-host/src/runtime_service.rs`、`crates/agent-kernel-host/src/runtime_stdio.rs`、`bindings/node/dist/runtime/runtime-supervisor.mjs` | [进程复用](runtime-pool.md)、[取消恢复](host-native-resume.md)；`runtime-pool.mjs` 只做参数校验和 Rust Host facade |
| 对话、控制、工具回调 | `bindings/node/dist/index.mjs`、`worker-frames.mjs`、`event-scope.mjs`、`host-tool.mjs`、`index.d.ts` | [Node 客户端](../bindings/node/README.md)、[最小宿主](integration.md) |
| 多步骤编排 | `bindings/node/dist/workflow.mjs`、`workflow-plan.mjs` | [工作流](workflows.md)、[并发与汇总示例](../examples/workflow.mts) |
| 动态追加任务 | `bindings/node/dist/workflow.mjs`、`workflow-plan.mjs` | [动态工作流](dynamic-workflows.md) |
| 公开摘要与模型故障 | `bindings/node/dist/public-summary.mjs`、`provider.mjs` | [产品接入与投影](product-quickstart.md#选择展示内容) · [Node 客户端](../bindings/node/README.md) |
| 会话分支、任务上下文和历史回忆 | `bindings/node/dist/context.mjs`、`bindings/node/dist/task-context/` | [上下文管理](context.md) |
| 本地只读 MCP 会话 | `bindings/node/dist/local-mcp/` | [扩展与授权边界](extensions.md) |
| 用量、耗时与成本估算 | `bindings/node/dist/telemetry.mjs` | [运行指标](telemetry.md) |
| 事件协议与样本 | `docs/contracts/`、`docs/examples/` | [事件字段](runtime-events.md)、[传输样本](examples/host-trace.jsonl) |
| 生产部署自查 | `examples/probe-codex.mts`、`examples/verify-deployment.mts` | [Codex 探针](deployment-probe.md)、[网关验收](verify-deployment.md) |

## Rust 策略与宿主边界

原生服务直接使用 Rust 模块。两个 Node 包通过进程内 Wasm 调用各自需要的策略，不用为每次调度启动子进程。Wasm 模块不导入文件、网络或时钟接口。进程句柄、异步回调、计时器和持久化事务由宿主管理。

| 决策 | Rust 入口 | 宿主职责与回归 |
| --- | --- | --- |
| 并发、会话亲和、排队和回收 | `src/policy/pool/state.rs`、`crates/agent-kernel-host/src/runtime_service.rs` | Rust Host 统一负责进程生命周期，Node 只做协议和回调适配。见 `src/server/scheduler/tests.rs` 与 [压力测试](runtime-pool.md) |
| 队列顺序、取消、插入回执 | `src/policy/queue.rs` | `bindings/host/dist/operations-queue.mjs` 与 `operations-injections.mjs` 在持久化事务中应用决策。见 `test/queue-operations.test.mts` |
| 工具去重、结算与只读重试 | `src/policy/tool.rs` | DSH 保存进程内回执，Host 绑定租约、请求摘要和下游凭证。见 `test/contract-parity.test.mts` 与 `test/receipt-recovery.test.mts` |
| 工作区、会话与队列 | `src/decisions/storage.rs`、`src/decisions/storage/`、`src/decisions/workspace/` | Rust 根据数据库类型和已核准的查询形状生成参数化语句。宿主负责业务身份和事务。见 [Host 存储](host-store.md)及 `test/workspace-store.test.mts` |
| 兼容客户端和 SDK | `src/decisions/node/`、`src/decisions/routing/sdk.rs`、`src/decisions/ledger/observer.rs` | Rust 管理输入边界、回执和事件投影。Node 对接进程、厂商 SDK 和业务回调。见 [迁移验收](compat/coverage.md) |
| 续接与上下文 | `src/policy/session.rs`、`context.rs` | 宿主解析账户与模型路由，校验授权并分页保存历史和摘要。见 `test/host-resume.test.mts` 与 `test/context-store.test.mts` |
| 事件、审批与完成证据 | `src/policy/contracts.rs` | 宿主校验对象形状和执行身份，提交事件后再确认。见 `test/contract-parity.test.mts` |
| 工作流依赖、预算和恢复 | `src/policy/workflow.rs` | 宿主生成操作 ID、保存快照、调用外部操作和对账。见 `test/workflow-compatibility.test.mts` |
| 供应商响应、错误分类与熔断 | `src/gateway/`、`src/policy/provider.rs` | Host 维护本地 Go 路由、请求头、取消和背压。Rust 识别流终态及协议错误。见 `test/go-gateway.test.mts` |
| DSH 和 Claude 的消息收尾 | `src/decisions/settlement/` | SDK 只传可见文本、关联标识和状态。每次执行独立匹配增量、结束信号和最终正文。见 `test/settlement.test.mts` |
| 模型选择与会话切换 | `src/decisions/routing.rs`、`src/model.rs` | 宿主加载私有配置和凭据并生成路由摘要，Rust 选择字段来源、校验思考档位和切换条件。见 `test/routing-decisions.test.mts` |
| 用量、公开摘要与工具状态 | `src/decisions/telemetry/` | 宿主提供事件范围、单调时间与价格，Rust 按序去重并保留十进制计量精度。见 `test/telemetry-boundary.test.mts` |
| 文本切片、修订和记忆召回 | `src/decisions/recall/`、`src/policy/memory.rs` | [上下文](context.md)和[记忆](memory-recall.md)先经宿主权限过滤。Rust 处理已授权文本和评分，向量服务在宿主侧调用。 |
| 模型重试与回执恢复 | `src/decisions/recovery.rs` | 宿主在事务中重查授权、租约与版本，按 Rust 返回的动作读取或提交回执。结果不明时仍需确认。见 `test/recovery-p0.test.mts` |
| 能力依赖与选择 | `src/decisions/capabilities.rs` | 宿主提供图中编号，保留资源、授权、版本和提示。Rust 检查缺失、循环、冲突和显式依赖。见 `test/capabilities.test.mts` |

原生 Rust 使用 `agent_kernel::decisions` 和 `agent_kernel::gateway`。Client 和 Host 从同一个 `bindings/decisions/wasm.rs` 构建各自的 `kernel-policy.wasm`。Client 含调度、遥测与上下文，Host 含工作区、持久化、网关和 SDK 桥所需策略。共用的领域仍使用同一份 Rust 源码。构建和发布检查会调用各自的专有接口，并核对两份文件的配对摘要。两个模块不能互换。有状态的消息和用量投影各自使用独立实例。无状态查询共享编译产物和临时内存。单次决策的 JSON 输入上限为 32 MiB，实例线性内存上限为 256 MiB。异常终止或临时内存超过 16 MiB 时丢弃共享实例，下一次调用重新创建，不重放请求。

修改策略后执行 `node target/ts-runtime/scripts/build-policy.mjs`。修改网关后还需执行 `node target/ts-runtime/scripts/build-gateway.mjs`。修改协议、共享加载器、路由或网关适配层后运行 `node target/ts-runtime/scripts/generate-protocol.mjs` 并提交生成文件。验证时加 `--check`。分发包中各功能的 Wasm 分别与各自 npm 包逐字节核对，构建产物不提交到 Git。

## 给引擎维护者

| 责任 | 实现 | 回归入口 |
| --- | --- | --- |
| CLI、配置与可用能力 | `src/main.rs`、`src/config.rs`、`src/catalog.rs` | `test/worker.test.mts` |
| 多路连接、原生引擎与回收 | `src/host/pooled.rs`、`src/runtime/`、`bridges/sdk-node/dist/pool.mjs` | `test/runtime-pool.test.mts`、`test/runtime-pool-native.mts`、`test/sdk-pool.test.mts` |
| 宿主请求、协议帧与重放 | `src/host.rs`、`src/host/`、`src/wire.rs` | `test/backpressure.test.mts`、`test/client-scope.test.mts`、`test/worker-frames.test.mts` |
| 子进程、会话日志、交互与追加 | `src/process.rs`、`src/session.rs`、`src/session/`、`src/steering.rs`、`src/prompt_injection.rs` | `test/deadlines.test.mts`、`test/native-cancellation.mts`、`test/worker.test.mts` |
| Codex 原生请求、事件和审批 | `src/native.rs`、`src/codex.rs`、`src/codex/`、`src/workspace.rs` | `test/codex-native.mts`、`test/native-worktree.mts` |
| SDK 进程与自定义 bridge | `src/bridge.rs`、`src/bridge/tools.rs`、`bridges/sdk-node/dist/bridge.mjs` | `test/sdk.test.mts`、[回显程序](../examples/echo-bridge.mts) |
| DSH 配置、工具和执行中补充 | `src/bridge/dsh.rs`、`bridges/sdk-node/dist/dsh/dsh.mjs`、`dsh-*.mjs`、`dsh-*.yml` | `test/dsh-host.test.mts`、`test/dsh-steering.test.mts` |
| Claude 会话、消息、审批和事件映射 | `bridges/sdk-node/dist/claude.mjs`、`src/bridge/claude.rs` | `test/claude-native.mts`、`test/results-bridge.test.mts` |
| Codex 和 ACP 计划快照及结束状态 | `src/plan.rs` | `test/codex.test.mts`、`test/acp-replay.test.mts` |
| 兼容 ACP 的外部进程 | `src/acp.rs`、`src/acp_*.rs`、`src/acp2.rs` | `test/acp.test.mts`、`test/acp-handshake.test.mts` |
| 工具授权、MCP 配置与转发 | `src/mcp.rs`、`src/relay.rs` | `test/mcp-registry.test.mts`、`test/mcp-transports.test.mts` |
| 提示词、附件与扩展注册 | `src/prompt.rs`、`src/attachments.rs`、`src/extension*.rs` | `test/extensions.test.mts` |
| 按版本安装和回退 | `scripts/package-linux.sh`、`scripts/verify-engines.mts`、`bridges/codex-cli/` | `test/packaged.mts`、`test/upgrade.mts` |

## 如何选择扩展点

- 新增一个产品工具时，由后端登记参数、授权范围和副作用回执，再选择宿主回调或 MCP。模型请求不能替代用户授权。
- 新增一个命令行 Agent 时，优先复用[具名 ACP 或 bridge-v1 进程](external-apps.md)。需要原生适配时，同步维护能力声明、启动协商、事件映射、取消与恢复测试。
- 新增展示方式时，在 UI Kit 的适配器或产品界面实现。若确实需要新运行时事实，先更新 `docs/contracts/` 与协议样本，再调整 worker、客户端和展示投影。

[架构与生命周期](architecture.md) · [验证和回退](release.md) · [文档索引](README.md)
