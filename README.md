# Agent Kernel

通用 Rust Agent 执行内核。宿主提供一份已授权的执行请求，Kernel 启动指定引擎、绑定原生会话，回传可确认和重放的事件。Loom、Ark 和其他应用可以共用这一层，保留自己的会话权限、任务调度和界面。

| 接入 | 已实现的路径 |
| --- | --- |
| Codex CLI | app-server 双向 RPC、文本流、会话续接、原生问答和审批、宿主工具回调、MCP、进程清理 |
| DeepSeek Harness | 官方 Node SDK、Messages 或 OpenAI Responses 模型网关、受限 sdk-minimal 配置、可选用户问答、最终正文和工具结果、会话续接 |
| Claude Code | 官方 Agent SDK、流式正文、终稿、用量、受限 MCP 工具与审批、续接指定工作区的会话 |
| ACP v1 | 官方 Rust SDK，经 stdio 连接多个具名 Agent。协商能力后创建或加载会话，处理流式消息、计划、工具和并发权限请求 |
| ACP v2 | 编译 feature `acp-v2`，显式选择实验后端。支持独占新会话、文本、前台活动到 idle、关闭和 session 级取消 |
| 自定义 CLI | 具名 bridge-v1 进程、策略允许的能力、版本握手、宿主工具与终态 |

可按策略发现引擎并按每次运行协商能力。图片、Skills、轮内追加、代码差异、命令输出和模式选择的逐引擎支持见[外接应用矩阵](docs/external-apps.md)。

## 构建和验证

在 Linux 安装 Rust 工具链。Node.js 24 用于 SDK bridge、宿主示例和进程集成测试。

```sh
cargo build --locked --release
cargo test --locked --all-features
npm ci --prefix bridges/sdk-node
KERNEL_BIN="$PWD/target/release/agent-kernel" node --test test/worker.test.mjs test/sdk.test.mjs
```

Rust 包包含可嵌入的库、命令行和协议 schema。Codex 与通用 ACP 后端直接连接所配置的程序。DSH 与 Claude 使用仓库的 `bridges/sdk-node/bridge.mjs`，安装固定版本的依赖后将绝对路径填入配置。Node 宿主客户端在 `bindings/node`，可以用 `npm pack ./bindings/node` 安装到其他应用。

## 五分钟接入 Codex

准备已登录的 Codex CLI、一个已有工作目录，把下列路径换成系统里的实际值，保存为 `kernel.json`。凭据由部署环境提供。

```json
{
  "workspaces": {"project": "/srv/my-app/workspace"},
  "policies": {"default": {
    "backends": ["codex", "acp-v1"],
    "workspaces": ["project"],
    "capabilities": ["stream", "native-resume", "approval", "interaction", "callback-tools"],
    "acpAgents": ["writing-agent", "review-agent"]
  }},
  "backends": {"codex": {
    "command": "/usr/local/bin/codex", "args": ["app-server", "--listen", "stdio://"],
    "inheritEnv": ["HOME", "PATH", "CODEX_HOME"]
  }},
  "acpAgents": {
    "writing-agent": {"command": "/opt/agents/writer-acp", "args": ["--stdio"]},
    "review-agent": {"command": "/opt/agents/reviewer-acp", "args": ["--stdio"]}
  },
  "timeoutSeconds": 300
}
```

```sh
target/release/agent-kernel doctor --json --config kernel.json
node examples/run.mjs kernel.json codex "请总结这个工作区的说明"
node examples/run.mjs kernel.json acp-v1 "请整理这个问题" writing-agent
```

`examples/run.mjs` 把事件写入 SQLite 后确认，输出正文与最终清理状态。可通过 `KERNEL_MODEL` 明确选择已获权的模型，`KERNEL_RESUME` 指定之前记录的原生会话 ID，`KERNEL_JOURNAL` 选择事件库。增加一个 ACP Agent 只需配置命令、参数、策略允许的名字，并在 `run.start` 传 `backend="acp-v1"` 和 `agentRef`。CLI 命令与远端模型路由分别由管理员配置。

## 嵌入宿主

```js
import {createKernelClient} from '@shiluyuan/agent-kernel-client';

const worker = await createKernelClient({
  binary, config, commitEvent: storeAndProjectInOneTransaction,
  invokeTool: dispatchAuthorizedTool
});
try {
  await worker.start({
    executionId, epoch, sessionId, runId, backend:'acp-v1', agentRef:'writing-agent',
    input, workspaceRef:'project', policyRef:'default', requiredCapabilities:['stream']
  });
  const terminal = await worker.completion;
  await recordOutcome(terminal.data);
} finally {
  await worker.close();
}
```

前台会话和后台任务分别使用独立 worker。宿主在接受任务时自行持久化任务卡并分配操作 ID。Kernel 的 `run.closed` 含原生结果与清理结果，宿主依据自己的业务回执决定任务是否交付。生产环境使用专用 Unix 身份、持久的引擎配置目录、受控工作区和宿主事务事件库。部署边界、实测版本及验收命令见[运行与验证](docs/release.md)。

[宿主协议](docs/host-protocol.md) · [运行时事件](docs/runtime-events.md) · [引擎配置与能力](docs/backends.md) · [发生中断后的恢复](docs/operations.md)

[Loom 与 Ark 接入指南](docs/host-scenarios.md)
