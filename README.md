# Agent Kernel

[单 Agent 跨轮续接、工具回传和状态冲突](docs/agent-turns.md)

**多会话应用**　[Host SDK 接入](docs/host-sdk.md)提供可选的服务端模块，支持历史、SSE、单独取消、审批与追问。已有业务后端可只选择 [SQLite 或 PostgreSQL 存储](docs/host-store.md)。候选包需从当前源码构建。

**Bot 能力**　[能力检查与扩展接入](docs/capability-center.md)介绍如何在对话和后台任务中展示模型、Skill、工具和 MCP 的可用状态，并在执行前复核用户选择。

一次请求启动一个 Linux worker。你的后端选择模型引擎、工作区和授权工具，Kernel 负责启动进程、绑定原生会话、转发事件以及取消和清理。前端只需订阅后端允许展示的消息、计划和工具结果。

[下载 v0.6.4](https://github.com/shiluyuan/agent-kernel/releases/tag/v0.6.4) · [首次运行](docs/first-run.md) · [模块目录](docs/modules.md) · [三引擎验收](docs/engines-0.6.4.md) · [升级与回退](docs/releases/v0.6.4.md) · [文档索引](docs/README.md) · [MIT 许可证](LICENSE)

**搭建新产品**　[从工作台或嵌入式侧栏开始](docs/product-quickstart.md)。同一个后端可以接入两个界面。已有业务服务时，直接看[安装 Node 客户端](docs/first-run.md#安装-node-客户端)。

| 选用的组合 | Linux worker | Node 客户端 | 适用场景 |
| --- | --- | --- | --- |
| GitHub Release v0.6.4 | 0.6.4 | 0.6.4 | 首次回显、对话、工具与固定工作流 |
| 当前 main | 0.6.4 | 0.7.0-rc.2 | [事件选取和过程计时](docs/process-recorder.md)及下列候选功能 |
| Ark 锁定组合 | 0.6.4 | 0.7.0-rc.1 | [动态工作流](docs/dynamic-workflows.md)、公开摘要读取与模型故障分类 |

三个组合的 worker 版本相同。需要候选版客户端时，可直接搭配已校验的 0.6.4 worker，无需重新编译 Rust。请按[版本核对步骤](docs/product-quickstart.md#核对部署版本)固定归档。

## 先跑通一次对话

使用 Linux x86_64 和 Node.js 24。已安装 GitHub CLI 的用户可在空目录下载 v0.6.4 附件。首次运行无需安装 Rust、SDK 或配置模型密钥。

```sh
gh release download v0.6.4 --repo shiluyuan/agent-kernel
sha256sum -c SHA256SUMS &&
  tar -xzf agent-kernel-0.6.4-linux-x86_64.tar.gz
export KERNEL_DIR="$PWD/agent-kernel-0.6.4-linux-x86_64"
export KERNEL_BIN="$KERNEL_DIR/bin/agent-kernel"
node "$KERNEL_DIR/examples/quickstart.mjs"
```

已有解压目录时，从该目录运行 `node examples/quickstart.mjs`。从源码开发时，先在根目录执行 `cargo build --release --locked`，再运行同一条 Node 命令。其他安装方式见[首次运行](docs/first-run.md)。

看到 `Hello from Agent Kernel` 和 `{"outcome":"succeeded","cleanup":"confirmed"}` 表示真实 worker 已通过本机回显 Agent 完成一次对话与清理。这个示例没有调用模型。继续在解压目录或源码根目录运行 `node examples/workflow.mjs`，可查看两个并行步骤怎样把结果交给第三步汇总。

## 搭建一个有界面的 Agent

[从空目录安装](docs/first-run.md)给出了完整步骤、校验命令和常见错误。也可以直接从下面选一个入口。

| 目标 | 起点 |
| --- | --- |
| 在浏览器运行两个示例 | 使用 UI Kit main 的[主对话与文档侧栏](docs/product-quickstart.md#启动两个界面)，切换布局时复用同一会话 |
| 接入现有 Node 服务 | 在 Kernel 根目录执行 `npm pack ./bindings/node --ignore-scripts`，把生成的客户端归档安装到服务端。[可运行的宿主示例](docs/first-run.md#安装-node-客户端) |
| 接入其他语言 | 通过标准输入输出实现 [agent-kernel.host/1](docs/host-protocol.md)，按 [运行时事件](docs/runtime-events.md) 提交、确认和重放 |
| 先检查执行顺序与数据归属 | 阅读 [SQLite 宿主](examples/run.mjs) 和 [持久化流程](docs/integration.md)。把已授权事件交给 HTTP 或 SSE 服务 |

**部署边界**　客户端包提供控制接口，Linux 归档提供 worker 和运行示例。npm 注册表与 GitHub Release 分别发布。若目标版本尚无公开附件，可直接用源码构建。不要把引擎密钥、工作区绝对路径或完整运行日志发送给浏览器。

## 选择执行引擎

| 后端 | 0.6.4 复验组合 | 适用能力 |
| --- | --- | --- |
| `codex` | Codex CLI 0.178.0 | app-server、原生续接、审批、宿主工具、MCP、代码差异 |
| `claude` | Claude Agent SDK 0.3.348，CLI 2.1.348 | 流式回复、用量、工作区会话续接、受限 MCP 工具与审批 |
| `dsh` | DeepSeek Harness SDK 和 CLI 0.3.0-rc.2 | Messages 或 Responses、用户问答、会话续接、执行中补充 |
| `acp-v1` | 具名外部 Agent | stdio 协商、会话加载、计划和并发权限请求 |
| `acp-v2` | 可选实验特性 `acp-v2` | 独占新会话、文本和会话级取消 |
| `bridge-v1` | 自定义进程 | 版本握手、宿主回调与终态。本机回显示例使用该接口 |

[配置真实引擎](docs/first-run.md#配置真实引擎) · [后端与模型网关](docs/backends.md) · [逐引擎能力矩阵](docs/external-apps.md) · [Codex 部署探针](docs/deployment-probe.md)

## 从示例扩展到产品

宿主为每次执行持久化身份、授权范围与操作编号。收到 `run.closed` 后要分别检查执行结果、清理状态和业务交付回执。并发任务使用独立 worker。真实文件写入需要在目标账号、沙箱和实际挂载目录下单独验证。

- [工作流](docs/workflows.md)管理依赖、并发上限、取消和恢复。[上下文](docs/context.md)管理历史摘要、会话分支与授权记忆。
- [用户扩展](docs/extensions.md)管理提示词模板、Skills、MCP 和宿主工具的注册、启停、Bot 默认值及单次选择。
- [运行指标](docs/telemetry.md)记录模型、工具耗时和用量。[故障恢复](docs/operations.md)说明如何核对未完成的操作。
- [业务接入示例](docs/host-scenarios.md)介绍如何把通用内核嵌入产品。[验证与发布](docs/release.md)和[贡献指南](docs/contributing.md)供维护者使用。

[单 Agent 持久会话与记忆](docs/single-agent.md)提供 SQLite 历史、断线恢复、分支和按版本修改偏好的接入示例。
