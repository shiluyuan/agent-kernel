# Agent Kernel · 开发文档

**Agent Kernel 是给应用后端嵌入的 Rust 运行时。** 应用选择 Codex、DeepSeek Harness（DSH）、Claude Code 或兼容的 ACP Agent，把同一次执行的输入、工作区和可用工具交给 Kernel，即可通过一套宿主接口订阅输出、处理交互和结束执行。模型循环与原生上下文继续由选定引擎管理。

[用户扩展的注册、启停与按次选择](extensions.md)

首次接入请从[安装与第一轮执行](first-run.md)开始。`agent-kernel.host/1` 是本项目的宿主协议；已实现的 Rust 库、CLI 与 Node 宿主客户端见[仓库首页](../README.md)，实测范围见[发布记录](release.md)。示例使用合成数据，真实引擎和操作系统兼容性在验收记录中单独登记。

| 开发问题 | 入口 |
| --- | --- |
| 如何控制任务并发、恢复未确认操作？ | [工作流与回执](workflows.md) |
| 如何控制历史大小、分支和记忆？ | [会话上下文](context.md) |
| 如何追踪耗时和估算费用？ | [执行追踪](telemetry.md) |
| 如何检查长时间运行和跨进程续接？ | [部署验收](verify-deployment.md) |
| 在一个新应用里需要写多少代码？ | [接入流程和最小宿主](integration.md) |
| Rust library、worker、SDK bridge、业务后端怎么分工？ | [架构与生命周期](architecture.md) |
| 如何实现一个宿主客户端？ | [双向控制协议](host-protocol.md) · [运行时事件](runtime-events.md) |
| 如何接入引擎并如实声明能力？ | [适配器与原生协议](backends.md) |
| 如何处理并发、取消、崩溃、会话续接、用量和工具副作用？ | [运行与恢复](operations.md) |
| 如何复测归档、模型和目标环境？ | [发布验证](release.md) · [贡献与测试](contributing.md) |
| 到什么程度才能发布？ | [实施顺序与验收矩阵](acceptance.md) |

## 从一次运行读起

打开 [带方向的宿主传输记录](examples/host-trace.jsonl)。从握手、启动、原生绑定，到申请读取文件、宿主给出一次性决定、工具返回结果、引擎结束，记录覆盖同一个 Run。`examples/check.py` 可离线检查传输和运行时事件的结构及关键顺序。运行方式见[验收说明](acceptance.md)。

两份可供 Rust、TypeScript 等实现共同使用的 JSON Schema 位于 [host-rpc.schema.json](contracts/host-rpc.schema.json) 和 [runtime-event.schema.json](contracts/runtime-event.schema.json)。后者是 `runtime.event.params` 的权威字段定义。宿主生成 UI 顺序和业务回执；配套的 Agent UI Kit 可以消费宿主授权发布的事件。两项目分别发布、分别协商版本。

[Loom 与 Ark 的接入场景](host-scenarios.md)

[Orca、AionUi 与 OpenMausBot 的能力对照](external-apps.md)
