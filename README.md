# Agent Kernel

[0.6.4 三引擎升级与验收](docs/engines-0.6.4.md) · [历史归档 v0.6.2](https://github.com/shiluyuan/agent-kernel/releases/tag/v0.6.2) · [安装与验收](docs/first-run.md) · [版本说明与回退](docs/releases/v0.6.2.md) · [MIT 许可证](LICENSE)

通用 Rust Agent 执行内核。宿主提供一份已授权的执行请求，Kernel 启动指定引擎、绑定原生会话，回传可确认和重放的事件。Loom、Ark 和其他应用可以共用这一层，保留自己的会话权限、任务调度和界面。

[用户扩展的注册、启停、Bot 默认值与按次选择](docs/extensions.md)

| 接入 | 已实现的路径 |
| --- | --- |
| Codex CLI | app-server 双向 RPC、文本流、会话续接、原生问答和审批、宿主工具回调、MCP、进程清理 |
| DeepSeek Harness | 官方 Node SDK、Messages 或 OpenAI Responses 模型网关、受限 sdk-minimal 配置、可选用户问答、最终正文和工具结果、会话续接 |
| Claude Code | 官方 Agent SDK、流式正文、终稿、用量、受限 MCP 工具与审批、续接指定工作区的会话 |
| ACP v1 | 官方 Rust SDK，经 stdio 连接多个具名 Agent。协商能力后创建或加载会话，处理流式消息、计划、工具和并发权限请求 |
| ACP v2 | 编译 feature `acp-v2`，显式选择实验后端。支持独占新会话、文本、前台活动到 idle、关闭和 session 级取消 |
| 自定义 CLI | 具名 bridge-v1 进程、策略允许的能力、版本握手、宿主工具与终态 |

可按策略发现引擎并按每次运行协商能力。图片、Skills、轮内追加、代码差异、命令输出和模式选择的逐引擎支持见[外接应用矩阵](docs/external-apps.md)。

## 一次运行多个任务

从当前源码构建后，运行 `node examples/workflow.mjs`。示例用 SQLite 保存会话与执行进度，两个独立 worker 分别工作，第三个 worker 读取两份结果。整个过程使用本机回显程序，无需模型账号。新接口在当前源码和由此构建的包中可用。

| 宿主要解决的问题 | 接入位置 |
| --- | --- |
| 任务依赖、并发上限、后台取消和中断后对账 | [工作流](docs/workflows.md) |
| 为模型选择近期对话、摘要和授权记忆，分支会话 | [上下文管理](docs/context.md) |
| 统计模型和工具耗时，按用量和版本化单价估算费用 | [运行指标](docs/telemetry.md) |
| 使用指定网关验收连续运行、取消及恢复 | [部署验证](docs/verify-deployment.md) |

## 第一次运行

已有 Linux 发行包时，在解压目录运行以下命令。需要 Node.js 24。第一个示例启动真实 worker，用本地回显 Agent 检查进程通信、持久化和正常退出，通常数秒完成。

```sh
./bin/agent-kernel --version
KERNEL_JOURNAL="$PWD/first-run.sqlite" node examples/quickstart.mjs
```

从源码运行时，先用 Rust 1.88 或以上版本执行 `cargo build --release --locked`，再运行同一条 Node 命令。[下载、校验与首次运行](docs/first-run.md)给出了从空目录开始的步骤和预期输出。

## 接入你的 Agent

1. 在服务端配置工作区、允许使用的后端和能力。Codex 使用 app-server，DSH 和 Claude 使用自带的 Node bridge，具名 ACP v1 Agent 使用 acpAgents 注册。SDK bridge 需要 `npm ci --prefix bridges/sdk-node`。
2. 运行 `bin/agent-kernel doctor --json --config kernel.json` 查看配置的程序。使用源码构建时，二进制路径为 `target/release/agent-kernel`。
3. 运行 `node examples/run.mjs kernel.json codex "请总结这个工作区的说明"`。具名 ACP 使用 `node examples/run.mjs kernel.json acp-v1 "请整理这个问题" writing-agent`。
4. 在宿主服务安装 Node 客户端，或按宿主协议自行实现 stdio 客户端。把已授权的公开事件发布给前端，任务交付由业务系统确认。

[Codex 完整配置](docs/first-run.md) · [ACP、DSH、Claude 和自定义后端](docs/external-apps.md) · [文档索引](docs/README.md)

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

## 验证改动

```sh
cargo fmt --check
cargo clippy --locked --all-targets --all-features -- -D warnings
cargo test --locked --all-features
cargo build --release --locked
npm ci --prefix bridges/sdk-node
KERNEL_BIN="$PWD/target/release/agent-kernel" node --test test/*.test.mjs
./scripts/package-linux.sh
```

[引擎与真实模型的验收记录](docs/release.md) · [贡献与测试约定](docs/contributing.md) · [配套 Agent UI Kit](https://github.com/shiluyuan/agent-ui-kit)

[提示词模板与扩展管理](docs/extensions.md#可选提示词模板)支持在同一运行中选择模板、业务工具、MCP 和技能。参数按模板隔离，管理启停和每次运行的选择分别控制。

[部署机 Codex 能力实测](docs/deployment-probe.md)可分别验证聊天、宿主工具回调和原生文件修改。
