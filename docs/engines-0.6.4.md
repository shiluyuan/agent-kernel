# 三引擎升级与复验

2026 年 12 月 16 日，本次构建为 Agent Kernel 0.6.4。运行时决定工具调用、会话状态和消息协议，模型由运行时向指定服务请求。三个引擎使用同一模型可以比较这些行为。实际产品的入口与权限由宿主独立配置。

| 引擎 | 固定版本 | 接口与变化 |
| --- | --- | --- |
| Codex | 官方 CLI 0.178.0 | Rust 直接启动 app-server。部分回答归为进度，保留原生会话和子任务事件。MCP 审批只接受当前执行已经授权、且参数与在途调用唯一匹配的空表单。 |
| Claude Code | Agent SDK 0.3.348，配套 CLI 2.1.348 | Messages。合并同一条消息的多个文本块，严格匹配工作目录和会话 ID，拒绝或取消审批时不派发该工具。 |
| DeepSeek Harness | SDK 和 CLI 均为 0.3.0-rc.2 | RC 候选版。SDK 的 npm latest 标签与 CLI 不同步，必须使用锁文件中相互匹配的一对。更新工作目录插件设置，验证新会话、续接、工具隔离、补充指令和去重。 |

## 安装和检查

Linux x86_64 使用 Node.js 24 和匹配的 Rust 工具链。从源码根目录执行以下命令。Codex 仍可使用宿主指定的绝对路径。独立的 npm 锁文件允许仅使用 SDK 的部署省去 Codex 下载。

```sh
cargo build --locked --release
npm ci --prefix bridges/sdk-node
npm ci --prefix bridges/codex-cli --ignore-scripts
export KERNEL_BIN="$PWD/target/release/agent-kernel"
export KERNEL_CODEX_BIN="$PWD/bridges/codex-cli/node_modules/.bin/codex"
node target/ts-runtime/scripts/verify-engines.mjs
```

用 `scripts/package-linux.sh` 构建的归档内含两个清单、锁文件和版本检查器。解压后将 `KERNEL_BIN` 指向解压目录下的 `bin/agent-kernel`，或取消该环境变量使用默认位置。在只安装两个 SDK 的主机上用 `node target/ts-runtime/scripts/verify-engines.mjs --sdk-only`。版本检查不会发起推理，也不能代替账号或工作区授权。

## 本地验证

```sh
cargo test --locked --release --all-features
node --test --test-concurrency=3 target/ts-runtime/test/*.test.mjs target/ts-runtime/test/claude-native.mjs target/ts-runtime/test/native-cancellation.mjs
node target/ts-runtime/test/codex-native.mjs
node target/ts-runtime/test/codex-native.mjs allow
node target/ts-runtime/test/codex-native.mjs deny
```

以上脚本包含真实 CLI 连接回环模型服务的场景。并发取消测试等待三路各收到首段内容再同时取消，检查连接释放、执行终态和没有晚到交付。Codex 的第二、第三条命令验证允许一次和拒绝调用。未匹配、已结束或需要额外数据的 MCP 请求不会获得授权。宿主只应根据对应的 tool.started 和已审核的工具策略授权，不要把自动审批合成测试工具的逻辑用于生产。

原生文件修改需另跑 `node target/ts-runtime/test/native-worktree.mjs`。它要求能启动 Codex 的 Linux 文件系统沙箱。[独立 Linux 主机](https://github.com/shiluyuan/agent-kernel/actions/runs/49759971156/job/153292174847)已验证 0.6.4 的补丁落盘、文件读回、Git 差异、主工作区不变、会话续接及清理。该项使用真实 Codex CLI 与本地可重复的 Responses 响应。另一台开发机无法启动嵌套 bubblewrap，在这台机器上仍不能确认原生写入。部署时请在实际账号和挂载目录下[分项验证](deployment-probe.md)，只对已通过的能力授权。

## 相同模型验收

0.6.4 使用 `deepseek-v4.1-flash` 完成以下三项对照测试。三种运行时各通过流式计算、重启续接、真实工具回执，合计 9 个场景、12 次带用量的模型响应。另一次并发取消实测中，三路真实请求分别收到首段内容后取消，均确认清理，未交付终稿。取消测试未收到最终用量回执。下面的脚本只复验前三项，受控的并发取消测试见上文。

仅在明确允许增加模型用量时，向测试进程单独注入 OpenCode Go 凭据 `KERNEL_GO_KEY`。不要把它写入项目、命令参数或引擎配置。准备上述环境后执行以下命令。

```sh
node target/ts-runtime/test/live-engines.mjs codex claude dsh
```

每个运行时在独立临时工作区内启动。第一次计算随机标识所在消息中的算式，第二次用新的 worker 续接同一原生会话，要求读回标识。第三次另开会话，要求按指定参数调用本地 MCP 工具，并返回从未写入提示词的随机回执。脚本同时检查工具调用次数、参数、最终答案、流式事件、模型返回名、计量以及清理。只传引擎名可单独复验。

服务固定为 OpenCode Go 的 deepseek-v4.1-flash，Claude 走 Anthropic Messages，Codex 和 DSH 走 OpenAI Responses。回环中继按会话生成临时令牌。只有中继接触真实凭据，它不替换模型答案。测试回环配置只开放合成工作区和测试工具，每个引擎最多转发六次请求。回执日志不记录密钥或提示正文。不要从外部账号的推理结果推断 Claude 官方模型、OpenAI 官方模型或其他服务商可用。

## 升级注意事项

- 旧 DSH 原生历史可能保存当时的工作目录。新设置不重写历史。需要完全排除旧路径时请新建会话。
- Claude 旧会话缺少可信目录元数据时拒绝续接。多个工具共用 MCP 服务器时，描述可能对当前模型可见，调用仍需单独授权。
- 旧版宿主如未支持 Codex MCP 单次审批，应保持此能力关闭。详见 [Codex](codex-native.md)、[Claude](claude-native.md) 和 [DSH](backends.md)。

## 宿主联测

宿主可以在付费验收脚本里复用 `test/support/go-runtime.mts` 的 `goRuntime(backend, root, relay, bridge, codex)`。每次传入一个新建的空目录、来自 `goRelay` 的临时回环地址与令牌、SDK bridge 路径和 Codex 可执行文件路径。返回的 `cwd` 是隔离工作目录，`program` 是运行时配置。宿主负责指定只读策略、限制工具、核对模型回执、关闭客户端和代理并清理临时目录。上游密钥只交给测试进程中的代理。该文件属于源码验收辅助模块，未加入客户端包或生产运行时 API。
