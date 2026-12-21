# 接入与发布验证

[候选版 v0.7.0-rc.4](releases/v0.7.0-rc.4.md) · [稳定版 v0.6.4](releases/v0.6.4.md) · [首次运行](first-run.md) · [三引擎升级与验收](engines-0.6.4.md) · [源码模块](modules.md)

## 候选版的验证范围

本次候选版本号对应 Node Client。Rust worker 继续使用 v0.6.4 的 Linux x86_64 附件。按[下载与核验](releases/v0.7.0-rc.4.md#下载与核验)检查外部归档，按[部署版本核对](product-quickstart.md#核对部署版本)确认应用实际加载的客户端。

| 检查 | 结果与适用范围 |
| --- | --- |
| [Kernel 代码基线](https://github.com/shiluyuan/agent-kernel/commit/891254c581bb1f7422d4e96a19eb6891b1498d2a) | 259 项本地 Node 测试通过。Kernel 与 UI Kit 的主分支 CI 通过 |
| UI Kit 0.24.0-rc.3 | React、Vue 3 各六种模板，共 12 组本地回显通过。工作台、并行助手采用 Client 0.7.0-rc.4 与 Host SDK 0.5.0-rc.3 |
| 外部模型 | 最近一次请求遭遇 HTTP 429，未完成复测。目标账号的续接、工具、取消与费用仍需单独核对 |

候选附件包括 `shiluyuan-agent-kernel-client-0.7.0-rc.4.tgz`、`shiluyuan-agent-host-0.5.0-rc.3.tgz` 和 `SHA256SUMS`。本次不发布 npm 包。若附件尚不可用，可在匹配的 Kernel 源码根目录自行打包。

```bash
set -e
PACKS="$(mktemp -d)"
npm pack --ignore-scripts --pack-destination "$PACKS" ./bindings/node ./bindings/host
(cd "$PACKS" && sha256sum *.tgz > SHA256SUMS && sha256sum -c SHA256SUMS)
```

自行打包的摘要用于检查本地文件是否改变。复验 GitHub 附件时使用该版本提供的校验清单。保留源码提交与归档摘要，避免同名文件混用。

## 候选版升级与回退

1. **留存基线。** 记录 worker、bridge、引擎、两个 Node 包和 UI Kit 的来源及摘要。保存锁文件、服务配置和可恢复的数据库备份。涉及迁移时先在数据副本上验证旧会话可读。
2. **在独立目录验证。** 同时更新 Host 和 Client，执行[宿主示例](host-sdk.md#独立验证后端)两次，确认第二次复用原 `runId`。检查刷新后没有重复消息、单独取消不会停止其他会话、未确认的外部写入可以查到原回执。使用已授权的测试账号单独验证真实模型。
3. **切换新请求。** 旧实例继续处理原任务的审批、追问和取消。等活动任务结束再关闭旧实例。若数据格式不可并行兼容，切换前先停止接单并排空任务。
4. **回退。** 暂停接单，先对[未确认操作](operations.md)和切换后的新写入对账。恢复上一套服务、依赖、配置和兼容的数据版本。需要恢复备份时先保存并核对备份之后的变更。用原锁文件运行 `npm ci`，复验历史、回显和新请求后恢复流量。

## GitHub Release v0.6.4 的验收范围

表中数据来自 v0.6.4 发行归档，对应 0.6.4 worker 和同版 Node 客户端。本轮候选版仍使用 0.6.4 worker，Node 客户端已进入 0.7.0-rc.4。使用源码或混合部署时，按[部署版本核对](product-quickstart.md#核对部署版本)分别验证二者。

| 检查 | 0.6.4 实测 |
| --- | --- |
| 离线回归 | 19 项 Rust 测试、189 项 Node 测试通过，包含真实 CLI 连接本地测试服务的场景 |
| 三引擎 | Codex 0.178.0、Claude Agent SDK 0.3.348 配 CLI 2.1.348、DSH SDK 与 CLI 0.3.0-rc.2 均通过真实 DeepSeek Flash 的对话、续接、MCP 和流式取消 |
| Linux 原生编辑 | [独立工作树测试](https://github.com/shiluyuan/agent-kernel/actions/runs/49759971156/job/153292174847)通过。使用真实 Codex CLI 和可重复的本地模型响应。目标部署仍须完成[分项探针](deployment-probe.md) |
| 升级与回退 | 旧任务在原 worker 上完成审批，新任务可切换到 0.6.4 并退回 0.6.2 |

## 稳定版发布物与安装

- Linux 归档提供 worker、宿主客户端、引擎安装清单、SDK bridge、协议和示例。单独的客户端 `.tgz` 供 Node 服务安装，不含 Rust worker。
- 下载整组 GitHub 附件时校验 `sha256sum -c SHA256SUMS`。本地脚本仅生成 Linux 归档和配套的 `.sha256` 文件。在源码根目录运行 `npm pack ./bindings/node --ignore-scripts` 可另行打出客户端。
- npm 注册表独立发布。不要仅凭 Git 标签判断某版本可通过注册表安装。

部署单元是 Linux Rust worker。DSH、Claude 使用 Node.js 24 和固定 SDK bridge。宿主负责账号认证、不同用户的工作区隔离、任务队列、事务存储和产物授权。每个 worker 一次执行，JSON-RPC 通过 stdio 传输。可以把 worker 部署在宿主已有的 HTTP 或 SSE 服务后。

## 历史基线

以下表格记录早期引擎版本的结果。复现稳定版请使用上面的 0.6.4 版本组合。

| 路径 | 历史结果 |
| --- | --- |
| Codex CLI 0.147.0，gpt-5.6-luna | 真实账号推理，19 + 23 返回 42；第二次执行恢复同一原生会话，取回第一轮随机生成的标识；模型调用宿主工具并正确读回随机令牌 |
| DSH SDK / CLI 0.2.2-rc.5 | 正式 SDK 启动真实 CLI，向本机 HTTP 模型服务发送 Messages 请求；验证原生正文、最终状态、可选 ask_user_question 及宿主回执、同一会话续接 |
| Claude Agent SDK 0.3.332 | 真实 CLI 连接本机 Messages 端点，验证 SDK 初始化、原生事件、正文、同一工作区会话续接与清理 |
| ACP v1，DSH 的 ACP profile | 通过注册表选择外部 DSH Agent，完成握手、新建会话、发送输入、读取真实原生会话更新及闭合 |
| ACP v1，并发和恢复 | 独立协议测试进程产生并发权限及交错更新。按 call ID 反序回答；丢弃其他会话、私有推理与加载时重放的历史；取消后核实进程退出 |
| ACP v2，SDK 5.6.1 上游 simple_agent_v2 | 官方示例进程返回 Echo 文本，Kernel 等待前台活动转入 idle 及明确 stop reason，再确认关闭 |
| 跨仓库 | 实际 Rust worker → SQLite 事务提交 → SSE → React → Chromium。浏览器分别完成真实 Codex 回答回放、两张并发权限卡的独立决策与刷新重放 |

本机 Messages 测试使用固定协议响应。另一次外部网关验收在 Linux 上选用模型目录中列出的 `gpt-5.6-luna`。逐次核对发送的模型标识、网关流中的返回标识、Run 终态和预期回答。

| 外部网关路径 | 观测结果 |
| --- | --- |
| Codex 0.147.0，经 Responses | 模型返回 42，SQLite 提交后经 SSE 到达 React，Chromium 刷新后仍显示 42。另一轮由原生工具回调读取宿主当场生成的随机回执，模型准确返回，工具执行一次。 |
| DSH 0.2.2-rc.5，经 Responses | 使用官方 pi-ai provider，随机算式的回答与独立计算一致。Kernel 收到最终正文，执行成功，进程清理得到确认。 |
| ACP v1，经外部 `@agentclientprotocol/codex-acp` 2.12.1 | 注册表选择外部 Agent，选取同一模型。收到正文增量、正确终稿及成功终态。 |
| Claude Agent SDK 0.3.332，经 Messages | 本次网关账号拒绝 Messages 分发并返回 HTTP 403。Kernel 记录结构化诊断与失败终态。使用允许 Messages 的服务才能完成该路由的真实回答验收。 |

测试中的本机 HTTP 记录器只替换临时凭据并转发原始模型请求和响应，TLS 上游固定为授权的网关。发布记录只保留路径、版本和结果。

Codex 0.172.0-alpha.2 在本环境创建线程时，系统拒绝其 bwrap 的 NETLINK_ROUTE 操作。0.147.0 的只读配置在同一环境完成了以上真实调用。其他版本按实际部署环境验证。

## 从源码复验

以下命令执行基础检查。完整的三引擎和原生取消用例见[三引擎复验](engines-0.6.4.md)。

```sh
cargo fmt --check
cargo clippy --locked --all-targets --all-features -- -D warnings
cargo test --locked --all-features
cargo build --locked --release
npm ci --prefix bridges/sdk-node
KERNEL_BIN="$PWD/target/release/agent-kernel" node --test test/*.test.mjs
cargo package --locked
```

用自己的测试账号重跑真实 Codex 场景。模型标识以该账号可用清单为准。

```sh
KERNEL_LIVE_CONFIG=/srv/agent/kernel.json KERNEL_MODEL=gpt-5.6-luna node test/live-codex.mjs
```

启用 `KERNEL_TRY_CALLBACK=1` 可再验证一轮原生动态工具。配置需允许 `callback-tools`，注册 `lookup` 工具及要求字符串 `word` 的 JSON Schema。宿主把随机令牌作为工具结果返回。

验证 DSH 的 Responses 路由时，给 `dsh` 程序的 `inheritEnv` 加入 `DSH_OPENAI_BASE_URL` 和 `DSH_OPENAI_API_KEY`，配置独立的 `DSH_HOME`。服务地址包含 API 前缀（例如 `https://gateway.example/v1`）。在进程环境中注入凭据后执行下面的命令。

```sh
KERNEL_MODEL=gpt-5.6-luna node examples/run.mjs /srv/agent/kernel.json dsh "Compute 19 + 23. Return only the number."
```

## 依赖与发行包

SDK 和 Codex CLI 分别使用 `bridges/sdk-node`、`bridges/codex-cli` 的 npm 锁文件。0.6.4 固定 DSH SDK 和 CLI 为 0.3.0-rc.2，避免两个发布标签不同步导致混装。重建依赖后运行 `npm audit --prefix bridges/sdk-node --omit=dev`。Rust 使用 `cargo package --locked` 打包并从归档重新编译，归档仅含二进制与库源代码、契约、说明和 Cargo 元数据。使用 SDK bridge 的宿主需另装对应的 Node 目录。

## 配置约定

- 为每个账号分配独立、可写的引擎目录。Codex 使用 `CODEX_HOME`，DSH 使用 `DSH_HOME`，Claude 使用专用 `HOME` 或 `CLAUDE_CONFIG_DIR`。宿主关联工作区、引擎、账号和原生 session ID 后允许续接。
- DSH、Claude 后端的 `command` 是 Node 的绝对路径，`args` 为仓库中 `bridges/sdk-node/bridge.mjs` 的绝对路径。通过 `inheritEnv` 显式传递 PATH、HOME 和需要的变量。针对特定凭据可用顶级 `credentials` 表、策略允许的名字及请求中的 `credentialRef`。DSH 的 `DSH_BASE_URL` 与 Claude 的 `ANTHROPIC_BASE_URL` 均由部署者配置。
- MCP 描述使用 stdio 的 `command,args,env` 或 HTTP/SSE 的 `url,headers`。服务器按名写入策略的 `mcpServers`，工具定义声明 `mcpServer`。Kernel 将描述转换为引擎所需字段。ACP 交付完整服务器，必须为该服务器配置经管理员核实的 `exportedTools`；本次允许的工具集合须完全一致。需要细粒度授权时由宿主管理的 MCP 服务验证每次调用。
- 生产宿主在同一事务内写入事实、投影、回执和游标，再 ACK。进程内保留最近 2048 个事件和约 8 MiB 重放窗口。若历史已被清除，宿主从持久库恢复。遇到无法核实的外部副作用记录为 unknown 并核对。
- Linux worker 管理原生子进程组，收到 EOF、SIGTERM、取消或超时后执行终止与回收。对可能脱离进程组的第三方程序，部署者应使用独立容器或 cgroup 作为资源边界。机器掉电或 worker 被 SIGKILL 后，宿主按已确认的进程身份和原生会话核对，恢复结果保留 interrupted。
- 运行 `doctor` 检查注册的命令和编译特性。可执行文件显示 installed_unverified；普通文件缺少可执行位显示 not_executable。模型可用性以实际调用结果为准。

## 部署与回退

以下步骤适用于自行构建完整 Linux 发行包。候选版仅升级 Node 组件时无需重建 worker。执行 `./scripts/package-linux.sh` 可在 `target/packages` 生成当前 Linux 架构的发行包和 SHA-256 文件。归档包含 `bin/agent-kernel`、宿主 binding、SDK bridge 的源文件和锁文件、协议和 SQLite 示例。目标机上运行 `sha256sum -c *.sha256` 后解包。Codex 和 ACP 使用已注册的本机可执行文件，DSH 或 Claude 还需在解包目录执行 `npm ci --prefix bridges/sdk-node`。可用 `KERNEL_BIN="$PWD/bin/agent-kernel" node examples/run.mjs …` 校验发行包。二进制运行需要与构建环境兼容的 Linux libc。

每个版本解包到独立目录，宿主启动新 worker 时从 `current` 选择版本。切版前用测试工作区完成一次握手、真实回答与清理，再原子更新 `current` 链接。原有 worker 完成本轮后退出。保留上一版本及其 bridge 和引擎版本，回退时将新请求路由回上一版本。两版共享的租约、游标及外部操作回执继续由宿主持久化。

## 0.2.0 外接引擎与业务宿主验收

| 场景 | 实际运行的路径与结果 |
| --- | --- |
| 同模型图片验收 | 随机产生双色 PNG，分别让 Codex 0.147.0、DSH 0.2.2-rc.5 和外部 codex-acp 2.12.1 通过各自原生输入调用 GPT-5.6-Luna。三条路径均返回正确的左右颜色顺序。外部 ACP 同时返回可选模型。 |
| Ark 创建两项后台任务 | 使用 Ark `8c6270d` 的 RuntimeRouter、JobService、聊天工具、Store、迁移和 PGlite。DSH 调用真实模型建单，并读回任务 ID 及历史随机标识。用相同原生 call ID 重试仍只有两个任务和两张原对话卡。修改首项到修订 2、取消第二项后，前端检查点恢复相应状态。此次覆盖接单和控制，执行产物由 Ark 的 scheduler 负责。 |
| Loom 轮内追加 | 使用 Loom `4fdc0bc` 的 Messages、Store、迁移和 PGlite。向正在调用工具的真实 Codex turn 追加随机标记，原生回执使该输入进入 accepted，next 消息保持 queued。模型终稿包含追加的标记。 |
| 编辑与命令输出 | Codex 协议进程覆盖逐文件及整轮 diff、命令增量与完整快照。ACP 进程覆盖编辑前后文本、模型输入块、现代和旧版模式选择、缺少图片能力时停止。自定义 bridge 进程覆盖独立注册、策略交集、工具回调及回执。 |
| Claude SDK | 正式 SDK 和 CLI 在本机 Messages 服务验证成功响应、图像输入、续接和权限拒绝。在外部网关上，该账号的 Messages 请求返回 HTTP 403。 |
| Codex workspace-write | 原生会话读到注册 Skill 中的随机标识。该环境的 Linux 沙箱启动代理桥时出错，实盘写入验收未通过。上线开放原生编辑前，需在部署机器上验证隔离和文件结果。 |

源码对照覆盖 Orca 的工作区、AionCore 的会话事件及 OpenMausBot 的 ACP 驱动。此次没有使用 Grok 账号，也没有部署这三个应用的完整客户端。各路径与宿主功能见[接入矩阵](external-apps.md)。

部署方也可重新运行独立的彩色图像验收。脚本每次随机选择颜色、生成 PNG、核验真实返回值，使用 Node 24。目标策略需要允许 `image-input`；具名 ACP 引擎设置 `KERNEL_AGENT_REF`。

```sh
KERNEL_LIVE_CONFIG=/srv/agent/kernel.json KERNEL_MODEL=gpt-5.6-luna node test/live-vision.mjs codex
KERNEL_LIVE_CONFIG=/srv/agent/kernel.json KERNEL_MODEL=gpt-5.6-luna KERNEL_AGENT_REF=reviewer node test/live-vision.mjs acp-v1
```

## 0.3.0 慢写与交互稳定性

以下压力测试使用真实 Rust Release worker、Node 宿主和可控的原生协议进程。宿主延迟提交第一条正文增量，逼近普通事件的条数或字节上限。

| 场景 | 核对结果 |
| --- | --- |
| 2,160 条连续增量，暂缓确认 | 恢复提交后完整送达，序号连续，每段内容顺序正确 |
| 160 条 64 KiB 增量（共 10 MiB），暂缓确认 | 超过 8 MiB 窗口后恢复，160 条全部送达 |
| 窗口满时取消 | 终态为 cancelled，未继续投递剩余的全部增量，确认原生进程已清理 |
| 暂缓确认 18 秒 | 窗口等待到 15 秒时产生 interrupted，原因指向宿主确认超时。恢复提交后收到终态和清理确认 |
| 未提交审批事件，窗口已满 | 在提交 ACK 前响应已挂起的审批，原生进程收到一次决策，全部 2,160 条增量有序闭合 |

真实模型复验使用 gpt-5.6-luna。DSH 调用一次宿主工具，读回当场生成的随机回执和历史标识。Codex 给出 42，回答经 SQLite 与 SSE 到达 Chromium，刷新后恢复。真实请求使用 Responses，两轮场景的网关均返回 HTTP 200。

## worktree 实盘验收

在仓库根目录执行以下命令。脚本创建一次性仓库及独立 worktree。native 使用批准了 workspace-write 和 file-diffs 的 Codex 策略，host-tool 使用只读 Codex 加具名宿主工具。工具仅改变测试目录中 note.txt 的状态行。两种模式均需允许 native-resume。配置应注册 project 工作区和 default 策略。host-tool 的策略需声明 callback-tools，并为 set_review_state 注册只接收一个字符串 state 的工具定义。脚本只在临时配置副本内替换 project 的路径。

```sh
KERNEL_MODEL=gpt-5.6-luna KERNEL_LIVE_CONFIG=/srv/test/native.json node test/live-worktree.mjs native
KERNEL_MODEL=gpt-5.6-luna KERNEL_LIVE_CONFIG=/srv/test/host-tool.json node test/live-worktree.mjs host-tool
```

KERNEL_WORKTREE_PROOF 可指向一个尚不存在的文件。脚本在磁盘内容、Git 差异、原工作区、同一会话续接和进程清理均通过后写出结果。native 模式还要求引擎上报的文件和增删行与 Git 一致。host-tool 模式由宿主从 Git 读回差异。配套 UI Kit 的 Vue 验收可载入这份结果。CI 使用固定版本的原生 Codex 和本机 Responses 服务来验证操作系统中的实际写入，无需模型账号。部署环境复验时请使用上面的真实模型入口。

## 0.3.1 关闭期限与输入前持久化

Node 客户端的 `closeTimeoutMs` 覆盖取消、事件提交、关闭握手和进程退出。超时抛出带执行租约和两个确认游标的 `KernelCloseTimeoutError`。测试覆盖未返回的提交回调、重复关闭、启动过程中关闭，以及回调在超时后返回。进程或会话绑定 ACK 超时后，ACP 对端没有收到 prompt，终态为 interrupted。主动取消返回 cancelled。测试入口为 `test/backpressure.test.mjs`。

本轮 Linux 回归通过 3 项 Rust 测试与 44 项 worker/SDK 测试，并完成 Clippy 与发行包构建。真实 gpt-5.6-luna 在 Vue 群聊审批路径返回 HTTP 200，获准分支继续执行，刷新后恢复结果。

## 0.3.2 交付包验收

Linux 归档含 worker、SDK bridge、Node 客户端、文档与首次执行示例。CI 核对压缩包校验和，从新目录使用随包二进制独立运行两次，并从 SQLite 核对两个独立执行均成功且清理已确认。doctor 对具名 ACP 和 bridge 也给出命令状态。就绪范围与目标主机上的模型和工作区验收分别记录。首次接入使用[解压包指南](first-run.md)。

## 0.4.0 用户扩展

管理接口、按引擎映射、活跃运行停用和真实模型回执见[注册表与验收](extensions.md)。

## 0.5.0 工作区提示词模板

模板复用扩展注册表的权限作用域、版本冲突、编辑后停用与运行撤销语义。`includePrompts` 查询选项用于启用目录中的模板摘要，`promptValues` 携带本次运行的参数。系统提示词与用户模板保持各自的消息角色。共享注册表的 worker 应一起升级到支持 prompt-templates 的版本后再写入首个模板；旧二进制无法读取新类型。

## 0.6.1 · Tower 的 Codex 事件

Tower 的 Codex app-server 样本包含只发完成帧的搜索，以及未携带 summaryIndex 的公开摘要增量。webSearch 完成帧会生成工具结果，返回结果清单时报告数量；缺少明确结果和状态时使用 unknown。首段公开摘要增量与最终摘要共享索引 0。回归使用 Node 客户端启动 Rust worker，覆盖单帧完成、显式失败和摘要收敛。

部署节点可使用[逐项能力验证](deployment-probe.md)生成 Codex 实测报告。
