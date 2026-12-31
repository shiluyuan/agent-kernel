# Codex 原生会话验收

在 Linux x86_64、Node.js 24.24.0 和 Agent Kernel 0.6.4 上，官方 `@openai/codex@0.178.0` 已通过两轮对话、一次宿主工具调用和两次进程清理检查。测试运行真实的 Rust worker 和 Codex app-server，模型响应由本地 HTTP 服务按 Responses SSE 协议生成。无需 OpenAI 账号或外部模型密钥。

## 从源码复验

在仓库根目录执行以下命令。已有构建产物时可直接将 `KERNEL_BIN` 指向相应的 worker。使用自定义 `CARGO_TARGET_DIR` 时请同步调整路径。

```sh
cargo build --locked --release
npm ci --prefix bridges/codex-cli
export KERNEL_BIN="$PWD/target/release/agent-kernel"
export KERNEL_CODEX_BIN="$PWD/bridges/codex-cli/node_modules/.bin/codex"
node --test target/ts-runtime/test/codex.test.mjs
node target/ts-runtime/test/codex-native.mjs
```

脚本先比对 CLI 版本和 `bridges/codex-cli/package.json` 中的固定版本。它为 worker 和 CLI 显式设置独立的 `HOME`、`CODEX_HOME` 和 `TMPDIR`，只向本次启动的 `127.0.0.1` 随机端口提供一次性测试令牌。脚本结束时删除临时目录。若系统没有可写的默认临时目录，请先把 `TMPDIR` 设为已存在的可写目录。

| 检查点 | 通过条件 |
| --- | --- |
| 首轮 | app-server 在第一个请求中声明 `lookup`。本地服务发送分片的中间回答和函数调用。宿主仅收到一次调用，参数为 `word=peach`。 |
| 回调 | 第二个请求携带匹配调用 ID 的 `function_call_output`，包含宿主生成的随机回执。最终正文与回执一致。 |
| 续接 | 新 worker 只接收新问题和原生会话 ID。第三个请求仍含首轮随机标记、工具回执和上一轮终稿。两轮绑定同一个原生 ID。 |
| 流和用量 | 每条消息至少有两个分片，拼接结果、阶段和完整正文一致。模拟用量每次为输入 40、输出 8，会话累计值在两轮结束时分别为 80/16、120/24。 |
| 退出 | 两轮均报告 `outcome=succeeded` 和 `cleanup=confirmed`。 |

## 0.178.0 的协议适配

可用 `"$KERNEL_CODEX_BIN" app-server generate-ts --experimental --out "$TMPDIR/codex-rpc"` 导出所安装版本的协议。先确保 `TMPDIR` 已设置且输出目录可用。

- `thread/resume` 附带 `excludeTurns: true`，避免把历史轮次重复载入受 2 MiB 单帧限制的 RPC 通道。Codex 仍从自己的会话存储恢复模型上下文。
- v1 事件协议将 `partial_answer` 保留为可见的 `commentary`。完整消息省略阶段时，继承该消息开始时的阶段。明确的 `final_answer` 保持不变。
- `subAgentActivity` 按 `agentThreadId` 投影到 `delegation.observed`，每个活动在完成时报告一次。旧的 `collabAgentToolCall` 仍可用。此映射通过协议样例回归，原生脚本没有启动子 Agent。

## 适用范围

本次容器在默认工作区模式下读取项目指令时遇到嵌套 bubblewrap 创建错误，`thread/start` 返回 `-32603`。验收使用空白临时工作区，在这个目录没有项目说明可读，测试配置将 `project_doc_max_bytes` 设为 0。只读沙箱保持启用，Shell、插件和 Web 搜索关闭。实际项目应保留自己的指令加载配置。

本测试验证协议和会话持久化。模拟用量不代表真实模型费用。原生文件编辑和目标账号权限需要在部署机另行运行[部署探针](deployment-probe.md)。真实模型网关需要支持流式 `POST /v1/responses`，或由宿主提供兼容的协议转换服务。
