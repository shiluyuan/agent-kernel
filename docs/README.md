# Agent Kernel 开发文档

[Rust Host 快速开始](applications/quickstart.md) · [离线安装](managed-install.md) · [原生工单验收](native-host.md) · [可移植历史](portable-host.md) · [驱动接入](drivers/README.md) · [代码位置](code-layout.md) · [DeepSeek 与 Luna 实机结果](compat/live-models.md) · [已验证能力与限制](compat/coverage.md)

[执行预检](run-preview.md) · [会话切换与历史预算](context-plan.md) · [Rust 宿主持久化日志](rust-recovery.md)

[Rust 常驻服务与资源预算](kernel-server.md) · 单一可信配置可由 Rust 调度多组引擎进程。

**源码预览**　[进程复用与多会话限额](runtime-pool.md) · [模型网关与 Harness 解耦](model-routing.md) · [跨 Harness 可移植对话事实](portable-transcript.md) · [工具边界元数据](tool-descriptors.md) · [Evidence Gate](evidence-gates.md) · [Session Resource Manager](session-resources.md) · [Driver SPI 与规范化事件日志](driver-spi.md) · [Luna 真实模型验收](luna-acceptance.md) · [Runtime Manager 接入约定](runtime-manager-integration.md) · [Agent Bundle 快速组装](agent-bundles.md) · [原生续接、取消恢复与升级迁移](host-native-resume.md)

[分组会话、回执与单轮分享](workspace-service.md)

[事件选择与过程计时](process-recorder.md) · 按产品选取事件、重放工具耗时和公开摘要时间。

**多会话应用**　[Host SDK 接入](host-sdk.md)提供可选的服务端模块，支持历史、SSE、单独取消、审批与追问。已有业务后端可只选择 [SQLite 或 PostgreSQL 存储](host-store.md)。[v0.8.2-rc.1 下载与核验](releases/v0.8.2-rc.1.md#下载与核验)包括 Linux 归档和两个独立的服务端安装包。

想在浏览器里试用，先打开[产品快速接入](product-quickstart.md)。只接后端时，先完成[本地回显](first-run.md)，再选择一个真实引擎。需要修改代码时，按[源码模块目录](modules.md)找到处理这项能力的文件。

| 开发任务 | 先读 | 接着做 |
| --- | --- | --- |
| 工作台、侧栏与多 Bot | [产品快速接入](product-quickstart.md) | [切换引擎](first-run.md#配置真实引擎) · [事件投影](runtime-events.md) |
| 安装与选版本 | [从空目录启动](first-run.md) | [0.8.2-rc.1 版本说明](releases/v0.8.2-rc.1.md) · [升级与回退](releases/v0.8.2-rc.1.md#升级与回滚) |
| 复用宿主服务 | [接入流程](integration.md) · [架构和生命周期](architecture.md) | [Loom 与 Ark](host-scenarios.md) · [接入配套界面](first-run.md#启动配套界面) |
| 实现其他语言的客户端 | [双向控制协议](host-protocol.md) | [事件与字段](runtime-events.md) · [中断、恢复与对账](operations.md) |
| 选择引擎和模型服务 | [后端配置](backends.md) · [模型网关与 Harness 解耦](model-routing.md) · [能力矩阵](external-apps.md) | [Codex](codex-native.md) · [Claude](claude-native.md) · [0.6.4 三引擎实测](engines-0.6.4.md) |
| 接入外部工具与技能 | [扩展注册表](extensions.md) | [按次选择和提示词模板](extensions.md#可选提示词模板) |
| 拆分任务并保存进度 | [固定工作流](workflows.md) · [运行中追加步骤](dynamic-workflows.md) | [会话上下文和任务记忆](context.md) · [追踪和计量](telemetry.md) |
| 上线与排查问题 | [部署验收](verify-deployment.md) | [Codex 部署探针](deployment-probe.md) · [ACP 恢复验证](acp-replay.md) · [跨 Harness 工具历史](portable-transcript.md) |
| 修改内核 | [贡献与测试](contributing.md) | [验收矩阵](acceptance.md) · [复验命令](release.md) |

## 从一条记录理解协议

打开[宿主传输记录](examples/host-trace.jsonl)。它记录了握手、启动、绑定原生会话、工具申请、单次决定、工具结果和执行结束。对照 [host-rpc.schema.json](contracts/host-rpc.schema.json) 检查请求与响应，对照 [runtime-event.schema.json](contracts/runtime-event.schema.json) 检查 `runtime.event.params`。示例和离线校验脚本位于 `docs/examples/`，运行方式见[验收说明](acceptance.md)。

Kernel 为每次执行的事件编号。宿主持久化这些事实，按访问权限过滤，再为浏览器分配会话内展示顺序。配套 UI Kit 可以从授权后的事件恢复页面。两项目独立构建和发布。

[返回仓库首页](../README.md)
