# TypeScript 重写收尾（2026-12-31）

本轮将可编辑的 Node Client、Rust Host 适配层和 SDK Bridge 运行时统一迁移到 TypeScript ESM 源码。当前 `src/` 下共有 124 个 `.mts` 文件、12,434 行，其中 103 个是实现文件，21 个是保留 npm 子路径的显式兼容 facade。Node Client 50 个文件/4,955 行，Host 54 个文件/5,759 行，SDK Bridge 20 个文件/1,720 行。实现按 `node/src/runtime`、`host/src/storage` 和 `sdk-node/src/dsh` 等模块目录归类。facade 只转发到对应模块，不包含第二份业务逻辑。仓库根部保留的 `.mjs` 以及分组目录中的 `.mjs` 是构建产物，用于兼容既有 npm 导出和直接文件入口，构建时由 `src/` 重新生成，不再作为第二份可编辑实现。分组生成文件随仓库提交，保证干净检出可以直接导入，`npm run check:generated` 会校验它们与构建输出一致。构建产物按发布需要写入 `dist/`，未把凭据或临时运行文件纳入仓库。

按 `scripts/check-layout.py --worktree --runtime` 的既有口径，当前可发布运行时产物为 128 个 `.mjs` 文件、569,631 字节、12,721 行，相对固定基线 `24af9f4` 的 99 个文件、590,852 字节、16,325 行，减少 21,221 字节和 3,604 行。该统计包含根兼容入口和已提交的 `runtime`、`storage`、`dsh` 分组生成物，不把 TypeScript 源码、声明、测试和脚本重复计入。Rust 侧的 Runtime Manager、Queue、Workflow、Storage 和恢复决策继续作为通用核心，宿主只保留连接、真实进程/网络、凭据、业务授权和厂商 SDK 回调。

本轮收尾命令包括 `npm run check`、`npm run check:generated` 和 `git diff --check`。CI 也会先构建 TypeScript 适配层，再运行 Node 测试，确保分组后的 `runtime`、`storage` 和 `dsh` 兼容入口不会依赖开发机残留。确定性回归、Rust 测试/Clippy/fmt、Python 绑定和多 Harness Bridge 回归均在本轮工作树运行。真实模型验收使用 OpenCode Go 的 `deepseek-v4.1-flash` 路由，并覆盖 DSH、Claude、Codex 的多轮对话、工具/MCP、审批、取消、恢复和流式拼接；凭据只存在于测试进程环境。

类型状态需按实际配置理解。核心 Runtime 模块启用了 `strict` 且 `noCheck: false`，完整机械迁移构建仍使用 `noCheck` 以兼容未完成的边缘类型补齐，因此不能把本轮描述为所有模块已达到严格类型零警告。后续应继续收紧 Host/Node 的边缘类型和 Bridge 厂商 SDK 类型，同时保持 `.mjs` 仅作为生成发布文件。

## TS 重写工程化收口（2026-12-31）

本轮按下一步计划补齐了发布门禁。Linux staging 现在包含 `bindings/node/runtime` 和 `bindings/host/storage`，并在 staging 与归档检查阶段断言 Runtime Supervisor、Runtime Pool、Storage Store 和 SQL Store 均存在。`scripts/check-release.mjs` 只把 exports、bin 和归档内相对 import 闭包作为运行时完整性依据，不再把构建辅助 `.mjs` 自动当成发布文件。

新增 `npm run typecheck:strict` 作为分阶段门禁。Node 当前覆盖 `runtime-profile`、其连接与 Rust policy 依赖，Host 覆盖 `storage/store-values`，Bridge 使用现有全量 strict 配置。Node、Host 的其余源码仍需继续补齐隐式类型和外部 SDK 边界，不能把分阶段门禁写成全量 strict 已完成。

新增 `npm run check:consumer`。它在临时干净目录中打包并离线安装 Node Client 和 Host，使用 TypeScript strict 编译 27 个公开入口，同时动态导入这些入口验证运行时布局。`run-registry` 保持 `.mjs` 运行时声明路径，并提交由构建脚本生成的 `run-registry.d.mts` shim，使 NodeNext 能解析现有公共类型声明。

本轮验证包括 `npm run build`、`npm run check:generated`、`npm run typecheck:strict`、`npm run check:consumer`、Rust/Fleet 测试、Node 全量行为测试和 `git diff --check`。CI 在构建后执行生成物差异检查、分阶段 strict 门禁和 clean consumer 检查。

# 本轮继续瘦身复核

本轮在上次提交基础上继续把通用准入、运行失败分类、租约心跳、工作区插入权限、托管 Host 回放、MCP 只读校验以及 Claude/DSH 投影下沉到 Rust。宿主 JS 保留数据库连接、授权回调、进程、网络、密钥、私有内容和真实 SDK 调用。

运行时手写 JS 当前为 101 个文件、11,580 行、463,137 字节。固定基线 24af9f4 为 16,325 行、590,852 字节，累计减少 4,745 行、127,715 字节，约 29.1% / 21.6%。本轮重点新增 Rust 原生 Host contract，没有把执行状态机留在 JS。当前 `src/` 和 `crates/` Rust 源码、测试与示例共 49,161 行。

本轮四块收敛到 Rust。Runtime Manager 在 Host Wasm profile 中不再受 Node feature 限制，准入、租约、替换、退役和资源池状态由 `decisions::manager` 统一处理。Queue 适配器只保留 SQL 行读取、锁和提交，reserve、settle、cancel、snapshot 计划由 `decisions::inbox::queue` 生成。Workflow 新增无 Node 的 `WorkflowEngine` facade，支持 CAS checkpoint、取消、截止时间和恢复时只读 reconcile。Native Host 新增 `NativeKernel`，把这四块与 `SqliteStore` 组合为同一 Rust contract。

本轮新增 Rust-only 回归覆盖 Runtime Manager、Queue、Workflow、Storage 的联通路径。`native_store_contract` 验证入队幂等、工具认领幂等、持久回执、撤销和过期租约恢复，`NativeKernel` 单测在不启动 Node 的进程内推进 DAG、保存 checkpoint 并完成 SQLite 结算。Host policy 的 manager Wasm entrypoint、queue operations 和 Rust workflow 测试均已运行通过。

本轮验证结果如下。

- Rust、Host、Pi 定向测试和 Clippy、格式检查通过。新增取消交付丢回执、队列截止时间和撤销插入权限回归。
- Node 全量回归 716 项，714 通过，2 项 Linux 专属跳过。SQLite、独立 PostgreSQL、网关、Python、应用示例、空 PATH 原生 Host 和运行池故障测试通过。
- 新旧绑定决策差分 7,059 组，执行差分覆盖 3,200 步、500 组历史和 576 个工作区窗口，结果一致。离线安装、双 npm 包、Host/Client Wasm 配对和 22 个托管包文件校验通过。
- 使用已配置的 DeepSeek 与 Luna 路由，对 Codex、DSH、Claude 完成对话、恢复、工具、MCP、取消、流式输出和原生 Host 场景。测试请求均已脱敏，没有把凭据、地址或模型原文写入仓库。

这轮还修复了两个并发边界。输入交付后丢失启动回执时，取消会记录为中断并保留诊断。排队控制在授权、租约和截止时间复核后直接使用同一任务句柄。插入请求会保存来源，撤销 submitTurn 权限后，已排队的插入不会通过原生通道投递。

# Agent Kernel v1.4 开发计划复核

本轮基于 `5d3962e` 的本地工作树。v1.4 指开发计划版本。新版在 Codex、DSH、Claude 上分别完成 [DeepSeek 和 Luna 真模型复验](live-models-profiles.md)，保留[上轮实机复核](live-models-lean.md)和[更早记录](live-models.md)。未发布版本，也未切换 Ark 或 UI Kit 的默认路径。

## 上一轮复核（历史数据）· 运行池、输入校验和按用途打包

**以下数据保留上一轮提交时的复核结果，不代表本轮最终工作树。**

| 同一统计口径 | 上轮工作树 | 本轮工作树 | 本轮变化 |
| --- | ---: | ---: | ---: |
| 兼容 Host 手写 JS | 6,068 行 | 5,848 行 | −220 行 |
| Node Client 手写 JS | 4,228 行 | 4,091 行 | −137 行 |
| SDK 桥、网关手写 JS | 1,825 行 | 1,825 行 | 0 |
| 手写运行时 JS 合计 | 12,121 行 | 11,764 行 | −357 行 |
| 手写运行时 JS 字节 | 471,775 | 466,167 | −5,608 |
| 全仓 Rust，含测试与示例 | 47,038 行 | 47,925 行 | +887 行 |
| 全仓 JS，含测试与脚本 | 47,258 行 | 47,374 行 | +116 行 |
| 全仓 TS，含类型声明 | 3,463 行 | 3,463 行 | 0 |

运行时沿用 `scripts/check-layout.py --worktree --runtime`，含新增模块，排除历史清单中的生成文件、脚本和测试。全仓统计使用 Git 跟踪文件和未忽略的新文件。全仓 JS 的增加来自补充回归测试和构建检查，单列以便复算。

### 实现边界

- [Rust 调度](../../src/decisions/manager.rs)复用池策略分配预约、回收取消、检查资源版本和记录统计。[路由](../../src/decisions/lanes.rs)持有作用域与代次对应关系、在途计数及失效顺序。Node 保留进程、管道、取消信号和业务回调。提交回调改写事件不能伪造结束或改绑输入回执。
- [Rust 工作区](../../src/decisions/workspace/requests.rs)依据长度、类型、枚举和请求内编号，判定技能与引用去重、审批、插入、重排和草稿约束。用户正文、密钥和回答留在宿主。上下文分页、预算、版本冲突和失效区间纳入 [Rust 客户端决策](../../src/decisions/node.rs)。摘要仍在宿主截取正文，Rust 决定选择次序与预算。
- [Rust 存储](../../src/decisions/storage.rs)校验并生成批量 SQL。兼容 Host 每批最多写 250 行，在同一事务内写事件、生成投影、完成结算后推进游标。入队时固定身份与授权快照，异步等待期间修改原对象不能切换会话、草稿作者或已核验终态。兼容 SQLite 和 PostgreSQL 连接及事务提交仍由 Host 驱动负责。未切换产品写者。
- [Wasm 构建](../../scripts/build-decisions.mjs)对同一份 Rust 源码分别启用 host 和 node 特性。两个模块从每份 2,011,563 字节降为 Host 1,752,786、Client 1,686,787 字节。Host npm 包从 778,626 降到 701,252 字节，Client 从 790,926 降到 696,748 字节。构建目录分离，校验专有接口及相反角色的拒绝行为。两个模块携带同一份按角色顺序计算的摘要，发布时复算以检查混装。配对检查无法代替外部签名。
- 双 npm 包版本号未变。升级或回退时排空写者、备份数据库，再同时恢复对应 JS 和各自的 Wasm。禁止互换两份同名模块。安装器会实际调用所选 SDK 的 Rust 路由，排除同版本号但缺少相应能力的旧包。

### 验收结果

- [真实模型报告](live-models-profiles.md)和[脱敏回执](live-models-profiles.json)覆盖 DeepSeek、Luna 与三个 Harness 的 42 个场景。104 次请求返回成功。空 PATH 下原生 Codex 对两家网关均完成角色、技能和任务验证。DSH、Claude 仍使用 Node SDK。
- Rust 362 项通过，包括内核 299、Host 59、Pi 4。独立外部实例探测未运行。清空环境和 PATH 后另复跑 102 项决策和工作流测试，验证恢复示例只读对账一次。格式检查、Clippy、两种 Wasm 的独立编译及重建字节比对通过。
- Node 在 macOS 上 707 项通过，含 SQLite 和临时 PostgreSQL 16。另 2 项 Linux 专属用例在断网容器通过。网关 13 项、Python 6 项、格物示例 19 个检查点通过。三个原生引擎均用本地响应服务跨进程验证指令、原生续接、去重和回放。
- [决策对照](../../test/compat-decisions.mjs)7,059 组通过。[新旧包执行对照](../../test/compat-execution.mjs)覆盖 3,200 步事件与取消、500 组历史转换、576 次工作区窗口读取、工作流双向恢复、授权和 SQLite 回放。检查 24 个 Host 和 Client 入口及 5 份 Wasm，验证 22 个托管包文件和离线示例。旧包留在本地 `target/cut/old-packages`。
- 本机交替运行微基准，路由开关中位数从 22.96 增至 27.59 微秒，每次 SQLite 内存提交从 90.60 增至 94.64 微秒，整段索引重建从 6.18 增至 6.27 毫秒。Bundle 解析从 61.43 降至 60.10 微秒。该小样本只反映本地开销。
- 提交前补测读取追加消息期间撤权、关闭或预览中的租约收到无效参数、测试中继地址校验。100 个并发 Codex 会话对接本机响应服务，10 个取消、90 个回复逐条匹配，所有进程退出。模拟引擎的 120 个会话覆盖队列溢出、崩溃恢复及回执不确定等情况，结束时活动、等待和空闲进程计数均归零。
- 未做生产流量切换、完整集群压测或 24 小时长稳。K16 仍需继续消除兼容 Host 的通用事务编排，并通过产品侧切换和回退演练。

## 历史复核 · Rust 存储、工作区与 SDK 去重

**按 K00 的原口径，手写运行时 JS 减少 4,204 行和 119,077 字节，分别为 25.75% 和 20.15%。** 统计包括新增的托管客户端和私有存储模块，排除生成代码、类型声明、脚本和测试。计划的 20% 参考值为 13,060 行、472,681 字节。行数和字节数均已达到，字节余量为 906。40% 和 50% 是后期估算，尚未达到。

| 手写运行时 | 本轮开始 | 本轮结束 | 本轮净减少 |
| --- | ---: | ---: | ---: |
| 兼容 Host | 8,535 行 | 6,068 行 | 2,467 行 |
| Node Client | 4,975 行 | 4,228 行 | 747 行 |
| SDK 桥 | 1,850 行 | 1,710 行 | 140 行 |
| 网关 | 115 行 | 115 行 | 0 行 |
| JS 合计 | 15,475 行 | 12,121 行 | 3,354 行 |
| JS 字节 | 564,165 | 471,775 | 92,390 |

固定基线 `24af9f4` 为 16,325 行、590,852 字节。直接对比本轮开始的本地工作树，JS 行数下降 21.67%，字节下降 16.38%。全仓 Rust 源文件含测试和示例从 44,087 增至 47,038 行，增加 2,951 行。全仓 JS 含脚本和测试从 50,010 降至 47,258 行，减少 2,752 行。TS 保持 3,463 行。另有 8 个由 Rust 编译时引入的存储 SQL 文件，共 773 行，单列于 Rust 和 JS 之外。

### 谁负责什么

| 能力 | Rust 内核 | 宿主保留的职责 |
| --- | --- | --- |
| 持久化 | [存储计划](../../src/decisions/storage.rs)统一原生和兼容 SQLite 的核心建表规则、兼容库升级、数据库锁与参数占位符。语句目录共 153 个名字，其中 6 个是内部片段。队列重排在同一事务内批量执行，修复旧时间戳冲突时保留其他成员的位置 | 持有连接、绑定用户值、提交和回滚。兼容 Node Host 仍持有 SQLite 或 PostgreSQL 的写入权 |
| 工作区与回放 | [目录和历史](../../src/decisions/storage/directory.rs)生成授权条件、筛选、跳转和前后游标查询。先选本页键再加载正文。[事件判断](../../src/decisions/ledger/observer.rs)统一公开消息、首段回答、未完成原因与监督接口 | 校验来源，调用产品授权，保留授权快照，处理 HTTP 和流式背压。空可见列表不会放开访问 |
| Agent 和工具 | [回合](../../src/decisions/turns.rs)、[工作区](../../src/decisions/workspace.rs)和[恢复](../../src/decisions/recovery.rs)复用提交、审批、回执和工具结果的判定。版本、请求摘要、预留令牌和执行代次须匹配 | 密钥、个人偏好、内容加解密、真实工具执行和业务对账 |
| Node 与 SDK | [客户端决策](../../src/decisions/node.rs)处理上下文、证据、进程池限制、MCP、工作流与离线清单。[SDK 路由](../../src/decisions/routing/sdk.rs)集中处理 DSH 配置与 Claude 事件字段。任务上下文归入通用 Wasm | 子进程、网络、凭据、厂商 SDK、宿主回调及公开类型入口 |

**K16 和 M2 尚未整体验收。** 本轮已提供并测试 Runtime Manager、Queue、Workflow、Storage 的 Rust native contract。现有兼容 Host 仍需数据库连接、产品授权、流和厂商 SDK 桥，DSH 与 Claude 的 SDK 桥仍使用 Node。迁移到完整产品 Host 之前还需接通全部工作区接口、多配置切换和外部回执对账。任何同一会话都只能由一个写者接管。

### 回归、安装与回退

- Rust 352 项通过，含库与 Worker 289、Host 59、Pi 4。覆盖 SQLite 新旧写者交接、原生工具审批和异常退出后的恢复。需要外部授权的实例探测未运行。格式、Clippy、协议与类型生成检查通过。
- 空环境和空 PATH 下，92 项 Rust 决策与工作流测试及[恢复示例](../../examples/workflow-recovery.rs)通过。两个操作各执行一次，丢失保存响应后只读对账一次，最终 revision 为 4。
- Node 在 macOS 通过 686 项，含 SQLite 和独立 PostgreSQL 16 的权限、并发、旧队列、10,400 条公开事件重建。另两项 Linux 专属的缺 ACK 退出与写阻塞测试在断网容器通过。网关 13 项、Python 6 项、格物示例 19 个检查点通过。
- Codex、DSH、Claude 各使用两个独立 Host 进程和本地响应服务，验证指令、会话重开、幂等和回放。三者都验证并发隔离、取消、热续接和冷续接。Codex 另测 33 个短会话、取消订阅失败和提交阻塞。未重跑集群或 24 小时负载。
- [新版实测](live-models-lean.md)覆盖六组两轮对话、长文流式、输出中取消、授权和恢复，另有 12 组工具与 MCP、格物自主委派及空 PATH 原生 Codex。修复 Rust Host 在突发流式输出下中断的问题。用 2,048 条事件验证慢提交不阻塞其他通道。DSH 仍会合并输出。
- [决策差分](../../test/compat-decisions.mjs)比对 6,279 组。[执行差分](../../test/compat-execution.mjs)使用实际解压的新旧 npm 包，验证 3,200 步事件与取消、500 组历史转换、双向 v1/v2 工作流恢复、SQLite 会话重放、目录游标和 576 次历史窗口读取。撤销可见权限后旧游标不可重用。
- 路径检查覆盖 749 个文件、26 个 npm 导出、33 种 v1 事件。解包后逐一导入 Host 和 Client 的 24 个入口，检查 Wasm 的字节与符号。切换时先排空旧写者并备份数据库，再整体替换 Client、Host 和各自配套的 Wasm。演练只操作临时库。
- macOS arm64 离线包 SHA-256 为 `16f1300955d14e24f103e4b0a512c3445f9edc35c3dc9d35dc3b353518752233`，原生 Host 为 `10b8d3802816dd86d7bd7301e3281dc8f2cbe1ce3b05f335052d3d82dbe1e6d9`。22 个包内文件校验、空 PATH 原生 hello、离线 Python 和 TypeScript hello、双 npm 包共同安装均通过。包版本号未变，回退时须核对摘要。

### 体积和耗时

两个 npm 包分别携带同一份 `kernel-policy.wasm`，该文件从 2,025,635 降至 2,011,563 字节。删除独立任务模块后，托管包和 Linux 包从[统一清单](../../scripts/policy-layout.mjs)读取所需模块。Host 的压缩包从 812,388 降至 778,626 字节，Client 从 820,365 降至 790,926 字节。合计减少 63,201 字节，约 3.87%。

Wasm 采用体积优先的编译设置。本地 Node 24、内存 SQLite、每轮 1,200 次增量提交和 6 次重建，预热一轮后交替运行 7 轮，中位数从 85.28 增至 87.62 微秒每次提交，整段重建从 5.07 增至 6.02 毫秒。相同机器的决策小样本中，Bundle 解析从 49.75 增至 60.46 微秒。这些数字不含模型、网络、界面和磁盘同步，不能据此推断首字延迟。

在仓库根目录运行下列命令。差分参数分别指向迁移前和当前版本的解包目录，每个目录包含 `host/` 和 `node/` 以及各自的配套 Wasm。

~~~sh
python3 scripts/check-layout.py --stage baseline --runtime
python3 scripts/check-layout.py --worktree --runtime
node scripts/build-policy.mjs
node test/compat-decisions.mjs "$OLD_BINDINGS" --bench
node test/compat-execution.mjs "$OLD_BINDINGS" "$NEW_BINDINGS" --bench
~~~

## 历史复核 · 执行、恢复与重复实现清理

本轮沿用现有导出和数据库结构。原生调用直接使用 Rust 库，Node 通过同源的 Wasm 调用。下文以本轮开始时的工作树为直接对照，同时保留计划固定基线。此前的实机与负载数据仅适用于各自标明的构建。

| 能力 | 删除的 JS 判断与 Rust 落点 | 仍由宿主负责 |
| --- | --- | --- |
| 执行和回放 | [事件账本](../../src/decisions/ledger.rs)统一事件阶段、审批配对、原生结束与关闭结果。客户端日志持有独立的 Rust 账本，Rust 恢复与 SQLite Host 复用相同转换规则 | v1 事件摘要、来源验证、事务、成功提交后的 ACK 和产品公开范围 |
| 运行管理 | [会话管理](../../src/decisions/manager.rs)与[进程退出](../../src/decisions/manager/worker.rs)处理配额、切换预检与回滚、旧代排空和超时升级 | 身份与凭据、启动连接、进程信号、外部计时 |
| 工作流 | [计划展开](../../src/policy/workflow/plan.rs)和[执行循环](../../src/policy/workflow/execution.rs)管理依赖、条件、预算、版本、派发、取消和恢复。保存 running 后才派发，未知结果只查回执 | 标识与兼容哈希、原子写入、执行与对账回调 |
| Agent 和队列 | [历史与工具认领](../../src/decisions/turns.rs)、[队列与投递](../../src/decisions/inbox.rs)决定审批、续接、重排、撤销、迟到回执及不确定状态下禁止重发 | 私有内容加解密、业务授权、SQL 事务及实际调用 |
| 会话与历史 | [工作区投影](../../src/decisions/projection.rs)用于批量写入和重建，统一消息替换、工具计数、待审批和撤回。原生和 Node 使用[同一份跨引擎历史模板](../../src/decisions/transcript.rs) | 文本与本地编号映射、JSON 编码、单条文本增量的 SQL 追加优化 |
| 驱动和工具 | [驱动清单](../../src/decisions/assembly/drivers.rs)与 [MCP 快照](../../src/decisions/assembly/mcp.rs)校验驱动、工具引用、唯一性和权限冲突 | 私有 schema、敏感内容筛查、区域排序、摘要、厂商 SDK 和实际授权 |

### 统计与未完成项

| 范围 | 本轮开始 | 当前 | 净变化 |
| --- | ---: | ---: | ---: |
| Rust 源文件，含测试与示例 | 40,970 行 | 44,087 行 | +3,117 行 |
| 兼容 Host 手写运行时 | 8,776 行 | 8,535 行 | −241 行 |
| Node Client 手写运行时 | 5,509 行 | 4,975 行 | −534 行 |
| SDK 桥和网关手写运行时 | 1,965 行 | 1,965 行 | 0 行 |
| 手写运行时 JS | 16,250 行 | 15,475 行 | −775 行 |
| 手写运行时 JS 字节 | 590,040 | 564,165 | −25,875 |
| 全仓 JS，含测试和脚本 | 50,248 行 | 50,010 行 | −238 行 |
| 全仓 TS | 3,463 行 | 3,463 行 | 0 行 |

手写运行时按物理行统计，包含新增 managed 客户端，排除生成物、脚本、测试和类型。相对 K00 的 16,325 行和 590,852 字节，累计净减 850 行和 26,687 字节，分别为 5.21% 和 4.52%。到 20% 观察值还差 2,415 行和 91,484 字节。两个 npm 包各带一份 kernel-policy.wasm，从 1,828,972 增至 2,025,635 字节。工作流 Wasm 从 23,790 增至 34,945 字节。当前路径检查包含 715 个文件、26 个 npm 入口和 33 种 v1 事件。

**K16 和 M2 仍未整体验收。** 兼容 Host 的 SQLite、PostgreSQL 存储仍持有事务和写入权。新 Rust 决策可独立运行，原生托管 Host 仍需接入完整的多配置切换、持久队列和工作区接口。后续优先核对 workspace-service、agent-turns、store 和 runtime-pool 的剩余执行职责。产品授权、加解密、数据库 I/O、流、取消信号和厂商回调应保留在对应宿主。禁止把同一执行同时交给两个写者。本轮没有切换 Ark、UI Kit 或发布版本。

### 回归和回退

- Rust 328 项通过，含 Worker 和库 266、Host 58、Pi 4。包含 SQLite 双向交接和独立原生工单的授权、拒绝与强杀恢复。外部授权探测未运行。格式、Clippy、协议生成和类型漂移检查通过。
- 其中 32 项核心测试在空环境、空 PATH 下复跑通过。[原生恢复示例](../../examples/workflow-recovery.rs)同样在空 PATH 运行，两步各执行一次，丢失回执后只读对账一次，终版 revision 为 4。示例采用内存快照，未模拟进程级数据库故障。
- macOS 上 Node 通过 672 项，覆盖 SQLite 和仅通过私有套接字访问的独立 PostgreSQL 16.15，包括 10,400 条事件重建。两项 Linux 专属用例在断网 Docker 中通过，覆盖缺 ACK 的 SIGTERM 回收和写入阻塞。另有网关 13 项、Python 6 项、格物应用 19 个检查点通过。
- [执行差分](../../test/compat-execution.mjs)通过 3,200 次事件、取消与快照比对及 500 组历史转换。[配置差分](../../test/compat-decisions.mjs)通过 6,279 组。回归修复包括无 scope 的旧版诊断、并发关闭先于诊断落盘、失败或未确认的终态被提升为成功、序列化时追加指令进入历史。驱动声明拒绝稀疏数组和读取器属性。
- Codex、DSH、Claude 各用两个独立 Host 进程和本地响应服务验证指令、去重、回放和原生续接。池化路径验证并发隔离、取消与冷热续接，Codex 另测 33 个短会话、取消订阅失败和提交阻塞。本轮未重跑收费模型、集群和 24 小时负载。
- 本轮 macOS arm64 离线包 SHA-256 为 `1d40598acc7caa1877687690c4994d43da57f56f0d5bdd8541cdb82385b2274d`，Host 为 `7a0f4349e863429a48af559d87e3a2a9d139e4d52137308887eeec5c7001ce9a`。包内 22 个文件校验、空 PATH 原生 hello、Python 和 TypeScript 离线启动、新版双 npm 包共同安装通过。
- 新旧版本的 npm 包均在本地保留。将两套包分别解压后，双向验证 v1/v2 运行中快照恢复、已关闭 SQLite 会话读取和幂等回放。实际回退前应停止准入，等写入结束或隔离旧写者，备份数据库，再整体还原上一套 Client、Host 与配套 Wasm。此次演练未切换生产存储。

以下命令在仓库根目录执行。差分测试需要本轮迁移前保留的本地副本及其 Wasm 文件。

~~~sh
python3 scripts/check-layout.py --stage migration --worktree --runtime
node test/compat-execution.mjs target/deep/before
node test/compat-decisions.mjs target/deep/before
cargo build --locked --example workflow-recovery
env -i PATH='' "$PWD/target/debug/examples/workflow-recovery"
~~~

## 前一轮迁移复核 · Node Client 与兼容 Host

这一轮在本地 v1.4 工作树上继续开发。下方旧版实机结果和 [Host 负载记录](host-load.json) 保留原构建归属。本轮用隔离回环复测，未使用个人订阅，未发布 npm 包，未切换产品入口。

| 职责 | 现在由 Rust 处理 | 宿主继续处理 |
| --- | --- | --- |
| N2 装配 | [字段、列表和默认值](../../src/decisions/assembly/mod.rs)、资源种类、工具去重、思考强度。原生 Host 和 Node 共享 v1 字段描述与导出顺序 | Node 提取公开枚举、每次调用内的字符串编号和长度，检查逻辑引用、冻结并计算摘要。原生入口拒绝把内部编号当成公开文本 |
| N1 路由 | [路由代际和并发名额](../../src/decisions/lanes.rs)、会话配额、执行标识排重和迟到释放 | 私有身份比较、随机隔离的指纹、连接和取消。轮换时先解除整批旧连接的绑定，再依次触发取消回调 |
| H1 控制 | [回合互斥、审批和重试](../../src/decisions/workspace.rs)、[交付完整性和续接条件](../../src/decisions/delivery.rs) | 业务授权、原始选择和回答、请求内容相等判断、异步回调及 SQL 事务。未确认回执继续绑定原请求 |

对公开配置使用普通数据对象。装配会拒绝读取器属性和伪造的内部编号，MCP 快照的嵌套输入结构也会冻结。原生 Host 的非法装配诊断采用共享校验器的文案。没有新增运行时依赖，没有变更数据库格式。兼容路径需要成套部署 JS 和相应 Wasm，回退时同时还原之前的客户端与 Host 包。上一轮独立安装包、两套 npm 包及迁移前的可执行文件已在本地另存。

### 代码量

| 范围 | 本轮前 | 本轮后 | 净变化 |
| --- | ---: | ---: | ---: |
| 所有 Rust 源文件，含测试 | 40,134 行 | 40,970 行 | +836 行 |
| Node Client 手写运行时 | 5,802 行 | 5,509 行 | −293 行 |
| 兼容 Host 手写运行时 | 8,852 行 | 8,776 行 | −76 行 |
| SDK 桥与网关手写运行时 | 1,965 行 | 1,965 行 | 0 行 |
| 手写运行时 JS 合计 | 16,619 行 | 16,250 行 | −369 行 |
| 手写运行时 JS 字节 | 601,823 | 590,040 | −11,783 |

手写运行时计入新增托管客户端，按物理行统计，排除生成文件、测试、脚本和类型声明。相对 K00 的 16,325 行、590,852 字节，目前净减 75 行、812 字节，距 M2 的 20% 参考值仍有差距。全仓 JS 含测试与脚本从 50,321 行变为 50,248 行，TS 保持 3,463 行。共用的 kernel-policy.wasm 从 1,760,790 增至 1,828,972 字节，两套 npm 包各含一份。

### 验证和性能

- [差分检查](../../test/compat-decisions.mjs)对照上轮本地副本通过 6,279 组。包含 260 组配置、416 组导出、416 组预览、2,560 组回合、2,560 组交付、64 组报告和 3 组路由序列。对照两份原生测试用例的紧凑导出、格式化导出和规范摘要，6 个哈希一致。
- Rust 共 302 项通过，含 Worker 240、Host 58 和 Pi 4。独立授权探测未运行。Node 在 macOS 通过 600 项，剩余两项用本轮交叉构建的 Linux arm64 Worker 和 Docker 内的 Node 24 补测通过，覆盖 SIGTERM 回收和输出阻塞。另有网关 13 项、Python 6 项通过。
- Codex、DSH、Claude 分别使用两次独立 Host 进程与本地响应服务验证指令、会话续接、请求去重和回放。池化路径覆盖并发隔离、取消及冷热续接，Codex 另测取消订阅失败和提交阻塞。SQLite 双向交接、原生工单的授权、拒绝及强杀恢复通过。格物示例的 19 项离线检查通过。未复跑外部模型、PostgreSQL、多节点或长稳负载。
- 本轮 macOS arm64 离线安装包 SHA-256 为 `d3ddefe45e415067cfde87854837a12ddc08f897b62d6ea9861f8a4ab198a297`，Host SHA-256 为 `04047ce6371ba1de0afe4c8a371c53fbe732562a79425b82f0de8b3905ae877a`。22 个包内文件校验通过。空 PATH 原生 hello、离线 Python 和 TypeScript hello、两个 npm 包共同安装后的配置与路由调用均通过。

同机交替执行两版，预热一轮后取七轮单次均值的中位数。小样本配置与装配每轮 2,000 次，路由每轮 500 次，响应由内存回调返回。下表只反映本地调用成本。新增的投影、序列化和 Wasm 调用有成本，已验证的冻结配置可以直接复用。这些数据不能用于推断模型首字延迟或吞吐。

| 本地操作 | 迁移前 μs | 迁移后 μs |
| --- | ---: | ---: |
| 校验一份含工具和资源的装配声明 | 5.03 | 51.74 |
| 新建运行配置 | 3.41 | 17.89 |
| 复用已冻结的配置 | 3.49 | 0.10 |
| 打开路由、一次回调和关闭 | 11.16 | 20.29 |

以下命令读取当前工作树和迁移前保留的本地副本。旧副本需要包含 node、host 子目录和对应版本的 Wasm 文件。

~~~sh
python3 scripts/check-layout.py --stage baseline --runtime
python3 scripts/check-layout.py --stage migration --worktree --runtime
node test/compat-decisions.mjs target/slim/before --bench
~~~

## 上一轮的三项验收结论

| 目标 | 已取得的证据 | 仍需验证 |
| --- | --- | --- |
| Rust 核心独立性 | 默认 Worker 依赖树没有 Host、Axum 或 SQLite。独立 Rust Host 和内嵌 Worker 在 Linux x86_64 scratch 容器用中文跑通 hello。真实 Codex CLI 与本地 Responses 在另一个无 Node、无 Python、无外网的容器中跑通审批、拒绝和强杀对账。已安装的 macOS Host 在空 PATH 调用原生 Codex 跑通 Luna | 部分引擎仍需各自的 SDK 桥。兼容 Node Host 的工作流、队列、产品服务等尚未全部迁移 |
| 多 Harness | Codex、DSH、Claude、ACP v1、ACP v2、bridge-v1 使用同组协议断言。另有独立 Pi RPC 桥。Codex、DSH、Claude 三个真实引擎在本机模型回环下分别通过两轮 Rust Host 验证。[六组实机对话、12 组扩展](live-models.md)及格物跨模型自主委派通过 | 六类协议测试使用模拟对端。四款 ACP 引擎与 Pi 均为 [unassessed](../drivers/reports)。Claude 到 Luna 需要独立协议转换。未认证原生子 Agent |
| 运行稳定性 | SQLite 故障与旧库互读、重复请求、过期写者、取消、终态、慢 ACK、错序、重连、子任务和短时负载测试通过。跨进程回执恢复验证了同一业务工单只写一次 | 没有 PostgreSQL 多实例、2 小时轮换、24 小时长稳、真实混合负载和跨节点接管证据。不能据此宣称生产容量 |

## 上一轮的可重复检查

本机为 Apple M1、macOS 26.5.2，使用 Rust 1.92、Node 24.24.0 和 Python 3.13。Linux 测试使用本机 Docker 和静态 x86_64 musl 可执行文件。Linux 结果来自本地 Claude 中继修复前的构建，修复后的包为 macOS arm64。检查范围如下。分组用例存在重叠，不把分组数量累加为独立验收数。

| 检查 | 结果 |
| --- | --- |
| K00 基线 | 布局清单 539 个 Git 路径，3 个 npm 包共 25 个原入口，33 种 v1 事件。24af9f4 和 5d3962e 的手写运行时文件清单一致，共 99 个文件、590,852 字节、16,325 行。本次工作区共 691 个路径、26 个 npm 入口，保留全部原入口并在 Node Client 增加 ./managed。新增 SDK 与生成代码未计入旧基线 |
| Worker | all-features 下库测试 227、二进制测试 4、文档测试 1 均通过。v1 生成物检查通过，原协议样例 34 帧、16 个有序事件和 6 个非法反例通过 |
| Rust Host | 默认测试 54 项通过。另运行 1 项 Node 与 Rust 双向 SQLite 验证和 3 项原生工单测试，合计 58 项通过。外部授权探测默认跳过。包括能力判定、托管协议、串流、租约回收、业务效果对账、角色边界和 HTTP。预检在隔离内存库执行，停服时同时取消审批中和等待 Hook 的两个会话，均无遗留租约 |
| Pi | Rust 测试 4 项通过，含多个合成 RPC 场景。和开启 acp-v2 的 Worker 一起运行驱动一致性测试，7 项通过 |
| 既有接口 | Node 共 595 项，在 macOS 上 593 项通过，2 项 Linux 限定测试跳过。Linux 容器此前通过这两项，未随本次中继修复重跑。另有网关 13 项通过。Linux 覆盖缺失 ACK 时 SIGTERM 回收引擎、输出管道塞满后限时退出 |
| SDK 与示例 | Python 6 项通过。托管协议类型生成无漂移。格物 19 项离线检查通过。独立安装包内 22 个文件摘要一致，空 PATH 跑通原生 hello，在新目录离线安装两套 SDK 并跑通 hello |
| 工具链 | Worker、Host、Pi 的 rustfmt 和 Clippy 检查通过。Worker 源码包本地打包通过。新增 [托管入口 CI](../../.github/workflows/managed.yml) 含独立的 Linux scratch 工单回归，已做本地语法和分步检查，尚无本次远端运行结论 |

[原生工单步骤](../native-host.md)使用 Codex CLI 0.178.0。allow 发出 4 次回环请求、1 张工单并验证重启续接。deny 发出 2 次回环请求、0 张工单。crash 在业务事务完成后强杀 Host，2 次回环请求、1 张工单，新持有者通过查询恢复回执。三个场景分别运行，业务库和 Host 库独立。未使用个人登录。

[三引擎测试](../../test/managed-native.mjs)在本机给每个引擎创建隔离的 HOME、工作区、回环服务和两次独立的 Host 进程。每个引擎只发出两次合成推理请求。上游收到角色指令，第二轮还收到第一轮用户与助手的随机标记。重复提交同号请求不会增加模型调用。DSH 另验证了 modelRef 解析和 medium 思考强度。SDK 桥版本见[锁定清单](../../bridges/sdk-node/package.json)。Claude 和 DSH 仍需 Node 桥。原有 [Node 池化路径](../../test/runtime-pool-native.mjs)的三引擎并发、独立取消、复用、冷热续接也通过，另测 Codex 取消订阅失败、提交卡住和[隔离工作树](../../test/native-worktree.mjs)文件变更。所有这些验收均采用受控回环响应，不代表外部服务认证。

[格物测试](../../scripts/check-app-examples.mjs)核对 Node、TypeScript 与 Python 的真实 Worker 运行、子任务数据库记录和一次性工具引用。固定样本从 100,000 元降到 85,000 元，减少 15,000 元、下降 15%，没有证据时不推断原因。另有随机金额、基期零、缺证、口径冲突和无效数字。这些离线场景按脚本触发委派。另在安装版上由 [Luna 自主委派](live-models.md#格物自主委派)，用 DeepSeek 复核。没有邀请外部开发者计时。

## 上一轮的本机负载校准

[原始结果](host-load.json)记录了可执行文件摘要、独立预热和每轮数据。优化构建，单个 Rust Host，独立会话，共用 SQLite WAL，每回合实际启动 Rust echo 子进程。计时含请求、回执和公开事件复核。同一版程序独立测了两组，每组每档预热后测 5 轮，每轮 1,000 个回合。共 30,000 个计量回合，零错误。表中分位数和吞吐均取 5 轮对应指标的中位数，另列最慢一轮的 p95。运行环境未独占 CPU 或内存。

| 组 | 并发 | 成功回合 | p50 毫秒 | p95 毫秒 | p99 毫秒 | 最慢一轮 p95 毫秒 | 每秒成功回合 | 命令峰值 RSS MiB |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 8 | 5,000 | 17 | 19 | 22 | 20 | 454.6 | 16.8 |
| 1 | 32 | 5,000 | 67 | 87 | 127 | 119 | 467.6 | 18.8 |
| 1 | 100 | 5,000 | 237 | 281 | 282 | 385 | 408.0 | 24.3 |
| 2 | 8 | 5,000 | 16 | 18 | 18 | 20 | 476.8 | 16.8 |
| 2 | 32 | 5,000 | 68 | 79 | 80 | 113 | 457.3 | 19.0 |
| 2 | 100 | 5,000 | 278 | 345 | 347 | 1041 | 345.3 | 24.1 |

测试核对每轮的唯一标记、公开游标、单个终态和排空后无活动租约。峰值取自 macOS time -l，不表示进程树总内存。各档存在尾延迟波动。当前数据用于建立新 Host 的本地对照，无法证明对旧版的性能提升或付费模型并发能力。

~~~sh
export CARGO_TARGET_DIR="$PWD/target"
export AGENT_KERNEL_HOST="$CARGO_TARGET_DIR/release/agent-kernel-host"
cargo build --locked --release --manifest-path crates/agent-kernel-host/Cargo.toml \
  --bin agent-kernel-host --example host_load
for n in 8 32 100; do
  /usr/bin/time -l "$CARGO_TARGET_DIR/release/examples/host_load" "$n" 1000 5
done
~~~

Linux 可将 time -l 换成 GNU time -v。重跑时请记录平台、构建版本、硬件和限额。不要将本机回环结果与真实模型的首字延迟混在一起。

## 计划逐项边界

| 编号 | 本轮落点 | 未关闭条件 |
| --- | --- | --- |
| K00、D00 | [布局与回滚规则](../code-layout.md)、[接口和拒绝样例](app-cases.json)、[旧事件映射](contract-matrix.json) | 本地源代码保留原目录，后续路径迁移需独立检查 |
| K01、K02A、K04、K04A | Rust 双向客户端、事件归并、作用域校验、SQLite 单写、提交后 ACK、摘要与旧公开历史互读 | 仍需扩大所有事件的两端差分样本。不还原缺失的私有事件 |
| K02、K03、H01、H02 | [注册、探测、能力收窄](../drivers/README.md)、Codex 观察接口、16 个能力向量 | 新实例必须逐版本授权。驱动探测独立于静态配置 |
| K05、K05A、K07 | Rust 审批、工具声明与回执、跨尝试幂等、强杀对账和原生工单 | SDK 默认仅受理显式只读绑定。外部写入方必须提供原子去重和查询 |
| K08、H03 | ACP 的可选授权探测入口、Pi 文本桥及合成场景、[证据检查](../drivers/check-certification.py) | Hermes、OpenCode、Kimi Code、Qwen Code、Pi 缺实机报告 |
| K11、K13A、K13 | [受权可移植历史](../portable-host.md)、[托管协议](../contracts/managed-host.schema.json)、单用户本机服务 | 切换时由产品提供可见历史并重新授权。多配置自动热切换尚未交付 |
| D01、D02、D03、D04 | 声明编译、可信绑定、角色工具交集、Hook、单层受管委派与预算预留 | 准入预算可能被实际消耗超过。未开放原生嵌套委派或硬预算 |
| D05、D06、D07 | 双 SDK、独立离线包、CLI、带认证的回环 HTTP 与 SSE、格物测试 | 独立开发者 UX 计时、完整故障矩阵与部署复验待做。HTTP 管理面与多租户鉴权由产品提供 |
| K15 | 8、32、100 并发短回合和故障回归 | 长稳、版本轮换、混合负载与整棵进程树统计待做 |
| L01–L03、K06、K09、K10、K12、K14、K16 | 保留现有路径和应用入口，路由、装配、回合和交付判定已部分迁入 Rust | 目录分批迁移、多配置调度、PostgreSQL、持久队列、工作流、Ark 与 UI Kit 联调、旧 JS 执行职责退出待做 |
| H04–H06、D08、D09、K17–K19 | 仅提供现阶段的独立包和回归入口 | 引擎安装与回滚、多节点接管、远端与终端适配、原生子 Agent、Research、桥精简与正式发布均需另验 |

需要实机授权的检查见[驱动说明](../drivers/README.md)。没有可核验报告时保持未评估。主动执行真实模型、接管旧库或切换产品默认路由前，分别准备限定环境与回滚证据。
