# Agent Kernel

[![CI](https://github.com/shiluyuan/agent-kernel/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/shiluyuan/agent-kernel/actions/workflows/test.yml) [![Release](https://img.shields.io/badge/release-v0.8.2-rc.1-0969da)](https://github.com/shiluyuan/agent-kernel/releases/tag/v0.8.2-rc.1) [![MIT](https://img.shields.io/badge/license-MIT-18794e)](LICENSE)

[English](README.en.md) · [本地运行](#先跑通一次对话) · [接入 Node 服务](docs/host-sdk.md) · [创建 React 或 Vue 应用](docs/product-quickstart.md) · [文档索引](docs/README.md) · [MIT](LICENSE)

**在自己的产品中运行 Agent**　[两文件快速开始](docs/applications/quickstart.md) · [Rust Host 离线安装](docs/managed-install.md) · [多引擎和能力预检](docs/drivers/README.md) · [本轮实测与限制](docs/compat/coverage.md)。这个可选入口使用独立的 Rust Host 和 SQLite，支持内嵌、TypeScript、Python 与本机 HTTP。已有 Worker v1 和 Node Host 仍可独立使用。

[分组会话、回执与单轮分享](docs/workspace-service.md) · [上下文和个人记忆](docs/workspace-context.md) · [版本与分支](docs/answer-versions.md) · [工具对账与交付验收](docs/workspace-supervisor.md)

Agent Kernel 把 Codex、Claude、DeepSeek Harness 和其他 Agent 接到你的后端。默认每轮请求启动一个 Linux worker，负责启动引擎、绑定原生会话、转发事件和回收进程。你的服务决定谁能访问哪个工作区、允许执行哪些工具，以及哪些结果可以发给浏览器。

**[候选版 v0.8.2-rc.1](docs/releases/v0.8.2-rc.1.md)**　Rust Worker、Rust Host Supervisor、Node Client、Host SDK 和 SDK Bridge 使用同一候选版本。Runtime Supervisor 统一管理通道和租约，Node 入口只保留参数校验与协议适配。升级前请阅读[原生续接、取消恢复与旧会话迁移](docs/host-native-resume.md)。

例如，在文档侧栏里，用户可以选中一段文字请助手改写。后端核对文档权限后只发送选区，收到结果后把预览交给用户。要让工程师和评审助手同时分析这段文字，可以给两位助手各开一个会话，单独订阅或取消其中一位。

> **English overview** · Run one Linux worker per turn behind your own API. Stream replies, route approvals and resume native sessions across turns. The optional Node.js Host SDK adds durable history, request deduplication and SSE replay. Try the local echo below without a model key, then follow the [English quickstart](README.en.md).

**当前 main 新增 [Rust 常驻服务](docs/kernel-server.md)**。同一可信配置下，由 Rust 管理多引擎调度、会话复用、排队取消与空闲内存回收。沿用单轮模式无需迁移，新接口使用同一提交的源码构建。

**[Rust 模型网关](bindings/gateway/README.md)**　Responses、Chat Completions 和 Messages 共用流式解析、思考强度、工具续接和用量统计。支持 Rust 原生库、Node.js 进程内 WebAssembly 和[标准输入输出](docs/gateway-stdio.md)。

**Rust 执行接口**　[运行预检](docs/run-preview.md) · [换模型、换引擎和上下文预算](docs/context-plan.md) · [事件恢复](docs/rust-recovery.md) · [驱动与协议生成](docs/driver-spi.md) · [真实模型验收](docs/luna-acceptance.md)

**升级顺序**　Rust 负责 [DSH](docs/dsh-event-projection.md) 和 [Claude Code](docs/runtime-events.md) 的原生活动映射。先升级 Worker，再更新 SDK 桥。回滚时先降级桥。事件和 ACK 继续使用 v1。旧版配置文件选模的原生绑定缺少路由证明，升级前请阅读[续接迁移说明](docs/host-native-resume.md)，避免自动重置后重复写入。

**轻量接入**　[SDK 分入口与性能测量](docs/sdk-entrypoints.md) · [v0.8.2-rc.1 升级与回退](docs/releases/v0.8.2-rc.1.md)

## 在 macOS 或 Linux 准备本机 CLI

使用 Rust 1.92 和 Node.js 24.24。构建 worker 和 Host 策略后，安装到一个新目录。

```sh
cargo build --locked --release
rustup target add wasm32-unknown-unknown
npm ci --no-audit --no-fund
npm run build:runtime
node target/ts-runtime/scripts/build-policy.mjs
node target/ts-runtime/scripts/install-local.mjs "$PWD/target/local-worker"
cat target/local-worker/cli-sources.json
```

安装器为 DSH、Claude Code 和 Codex 分别查找兼容的 CLI，只在临时用户目录执行版本检查。未匹配时使用锁文件的配套版本。DSH 需要 JavaScript 入口，Codex 的 npm 启动器会解析到原生程序。DSH 和 Claude 的 SDK 桥始终安装。模型地址、授权和工作目录由接入方在运行时提供。

可用 `KERNEL_CLI_SOURCE=bundled` 跳过自动发现，或在自动模式用 `KERNEL_DSH_BIN`、`KERNEL_CLAUDE_BIN`、`KERNEL_CODEX_BIN` 指定绝对路径。显式指定的版本不匹配会报错。可用 `KERNEL_BIN` 指向预构建的 worker，`KERNEL_HOST_DIR` 指向同版 Host 包以复用策略文件。更新外部 CLI 后重新安装到新目录。

## 使用当前 main 快速开发

**v0.8.2-rc.1 变更**　[排队与插入](docs/workspace-service.md)在认领时复查队首，结束时收口待处理请求。[运行时](docs/runtime-pool.md)在切换前验证目标配置、权限和容量。[长会话](docs/context.md)可以分页读取、追加单轮并复用摘要。升级 SQLite 上下文库前请先备份，停用旧写入方。旧标签不含这些变更。

在 Linux x86_64 的仓库根目录，使用 Rust 1.92 和 Node.js 24.9+。以下命令使用本地构建的 Rust worker，不依赖历史发布包。

```bash
cargo build --locked --release
rustup target add wasm32-unknown-unknown
npm ci --no-audit --no-fund
npm run build:runtime
node target/ts-runtime/scripts/build-policy.mjs
npm ci --prefix bridges/sdk-node
export KERNEL_BIN="$PWD/target/release/agent-kernel"
node target/ts-runtime/examples/quickstart.mjs
node --test target/ts-runtime/test/agent-bundle.test.mjs target/ts-runtime/test/dsh-event-projection.test.mjs target/ts-runtime/test/dsh-steering.test.mjs
```

只部署一个引擎时，在干净目录把上面的 `npm ci` 替换为 `node target/ts-runtime/scripts/install-engines.mjs --engine dsh`，再运行 `node target/ts-runtime/scripts/verify-engines.mjs --engine dsh`。同样支持 `claude`、`codex` 或 `all`。按需安装时只运行相应引擎的测试。详见[首次运行](docs/first-run.md)。

Node 通过进程内 Wasm 复用 Rust 的[多账号调度](docs/runtime-pool.md)、上下文预算、原生续接、事件校验、工作流、网关熔断和记忆排序。各模块分工和回归入口见[源码目录](docs/modules.md#rust-策略与宿主边界)。消息收尾、模型与思考档位选择、用量、文本召回、重试和能力依赖由 `src/decisions/` 提供。修改这些规则、`src/policy/` 或 `src/gateway/` 后重跑 `node target/ts-runtime/scripts/build-policy.mjs`。独立网关包另需执行 `node target/ts-runtime/scripts/build-gateway.mjs`。Linux 归档和 npm 包自带模块，使用安装包或只构建 Rust Worker 无需安装 Wasm 目标。

回显和测试使用本机 HTTP 夹具，不消耗云端额度。应用接入请从[按实际能力组装 Agent](docs/agent-bundles.md)开始，使用[运行时管理器](docs/runtime-manager-integration.md)管理租约和会话，按[模型网关](docs/model-routing.md)选择模型和推理强度。客户端、Worker 与 Host 应来自同一提交。旧的 rc 标签不包含当前稳定版的全部接口。

- [工作事件](docs/dsh-event-projection.md)按活动 ID 与修订号合并。会话状态独立存储，不能代替工作进度。
- [本轮追加输入](docs/host-protocol.md#本轮追加输入)使用 `run.inject`，由模型决定如何处理。后续独立回合使用[持久队列](docs/workspace-service.md)。

## 先跑通一次对话

在兼容的 Linux x86_64 主机上准备 Node.js 24.9+、Bash、GitHub CLI、tar 和 sha256sum。在空目录执行。这个例子使用 [v0.8.2-rc.1 候选版](https://github.com/shiluyuan/agent-kernel/releases/tag/v0.8.2-rc.1)自带的客户端和本地回显进程，无需编译 Rust 或提供模型密钥。

```bash
set -e
WORKER=agent-kernel-0.8.2-rc.1-linux-x86_64.tar.gz
gh release download v0.8.2-rc.1 --repo shiluyuan/agent-kernel \
  --pattern "$WORKER" --pattern "$WORKER.sha256" --dir worker
(cd worker && sha256sum -c "$WORKER.sha256")
tar -xzf "worker/$WORKER" -C worker
export KERNEL_DIR="$PWD/worker/agent-kernel-0.8.2-rc.1-linux-x86_64"
export KERNEL_BIN="$KERNEL_DIR/bin/agent-kernel"
"$KERNEL_BIN" --version
node "$KERNEL_DIR/target/ts-runtime/examples/quickstart.mjs"
```

```text
agent-kernel 0.8.2-rc.1
Hello from Agent Kernel
{"outcome":"succeeded","cleanup":"confirmed"}
```

第一行确认 worker 版本，最后一行确认执行成功且子进程清理完成。回显不调用外部模型。继续执行 `node "$KERNEL_DIR/target/ts-runtime/examples/workflow.mjs"` 可查看两个并行步骤怎样交给第三步汇总。其他安装方式见[首次运行](docs/first-run.md)。

## 选一条接入路径

| 目标 | 从哪里开始 |
| --- | --- |
| 给现有服务增加一轮对话 | [安装 Node 客户端](docs/first-run.md#安装-node-客户端)，参考 [SQLite 示例](examples/run.mts)和[事件提交顺序](docs/integration.md) |
| 为一个助手保留上下文 | [单 Agent 记忆与分支](docs/single-agent.md) · [跨轮续接和工具回传](docs/agent-turns.md) · [记忆召回](docs/memory-recall.md) |
| 实现工作台、并行助手或断线恢复 | [Host SDK 实例](docs/host-sdk.md) · [SQLite 与 PostgreSQL 存储](docs/host-store.md) · [配置版本与回滚](docs/preference-store.md) |
| 搭建对话、文档侧栏、浮窗或改写界面 | [生成独立应用](docs/product-quickstart.md#生成独立应用)，或[在两个布局之间切换](docs/product-quickstart.md#启动两个界面) |
| 快速组装新的 Agent | [Agent Bundle](docs/agent-bundles.md) · [Capability Registry](docs/capability-center.md) · [MCP Snapshot](docs/mcp-snapshots.md) · [Session Resource Manager](docs/session-resources.md) · [Driver SPI](docs/driver-spi.md) · [Runtime Manager 接入约定](docs/runtime-manager-integration.md) |
| 从其他语言控制 worker | 在标准输入输出上实现 [agent-kernel.host/1](docs/host-protocol.md)，按[运行时事件](docs/runtime-events.md)提交、确认与重放 |

## 选择版本

| 用途 | Linux worker | Node Client | 其他组件 |
| --- | --- | --- | --- |
| [候选版 v0.8.2-rc.1](docs/releases/v0.8.2-rc.1.md) | 0.8.2-rc.1 | 0.8.2-rc.1 | Host SDK 0.8.2-rc.1，配套 UI Kit 0.24.0 |
| [上一稳定版 v0.6.4](docs/releases/v0.6.4.md) | 0.6.4 | 0.6.4 | 保留原部署和锁文件用于回退 |

通过 GitHub Release 下载 Linux 归档和两个服务端包。Host SDK 精确依赖同一版本的客户端。[下载与核验](docs/releases/v0.8.2-rc.1.md#下载与核验) · [核对实际加载的客户端](docs/product-quickstart.md#核对部署版本) · [升级与回退](docs/releases/v0.8.2-rc.1.md#升级与回退)

## 选择执行引擎

| 后端 | v0.8.2-rc.1 的引擎基线 | 适用能力 |
| --- | --- | --- |
| `codex` | Codex CLI 0.178.0 | app-server、原生续接、审批、宿主工具、MCP、代码差异 |
| `claude` | Claude Agent SDK 0.3.348，CLI 2.1.348 | 流式回复、用量、工作区会话续接、受限 MCP 工具与审批 |
| `dsh` | DeepSeek Harness SDK 和 CLI 0.3.0-rc.2 | Messages 或 Responses、用户问答、会话续接、执行中补充 |
| `acp-v1` | 具名外部 Agent | stdio 协商、会话加载、计划和并发权限请求 |
| `acp-v2` | 可选实验特性 `acp-v2` | 独占新会话、文本和会话级取消 |
| `bridge-v1` | 自定义进程 | 版本握手、宿主回调与终态。本机回显示例使用该接口 |

[配置真实引擎](docs/first-run.md#配置真实引擎) · [后端与模型网关](docs/backends.md) · [逐引擎能力矩阵](docs/external-apps.md) · [Codex 部署探针](docs/deployment-probe.md)

引擎版本沿用 [v0.6.4 的三引擎基线](docs/engines-0.6.4.md)。请在目标环境验证模型权限、原生续接与取消。

## 从示例扩展到产品

- **授权和工具**　按[能力检查](docs/capability-center.md)在执行前复核模型、Skill 和 MCP。用[扩展注册表](docs/extensions.md)管理启停。写入外部系统后保存[操作回执](docs/tool-receipts.md)，取消任务无法撤销已提交的写入。
- **并行任务**　[固定工作流](docs/workflows.md)定义依赖和并发上限，[动态工作流](docs/dynamic-workflows.md)允许追加步骤。[上下文](docs/context.md)介绍如何传递已授权的历史摘要。
- **观察与恢复**　用[事件选择与过程计时](docs/process-recorder.md)和[运行指标](docs/telemetry.md)定位慢步骤。收到 `run.closed` 后分别核对执行结果、进程清理和业务交付。状态不明时先[对账](docs/operations.md)。密钥、私有推理、完整日志和工作区绝对路径留在服务端。

[业务场景](docs/host-scenarios.md) · [源码模块](docs/modules.md) · [验证与发布](docs/release.md) · [贡献指南](docs/contributing.md)
