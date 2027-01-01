# Foundation Hardening 验收报告

基线提交为 `cfe997940bd54855eeadbae83892fcffd6ff74a0`。本报告对应
`AGENT-KERNEL-FOUNDATION-HARDENING-AND-TEST-PLAN.md`，目标是巩固单 Agent、
单 Bot、Rust Host、TypeScript Runtime、SDK 和 Harness Bridge。

## 已通过

| 范围 | 证据 | 结果 |
| --- | --- | --- |
| Rust 基础门禁 | `cargo fmt --check`、Clippy、`cargo test --workspace --locked --all-targets` | 326 个库测试、4 个二进制测试通过 |
| TypeScript 回归 | `node --test target/ts-runtime/test/*.test.mjs` | 643 通过、2 个平台跳过、0 失败（共 645 项） |
| 单 Bot | `test/single-bot-acceptance.mts` | 4 个场景通过，覆盖多 session、流式、插入、排队、多个后台任务、失败、取消、重启回放和事件隔离 |
| Rust Run Registry | `test/run-registry.mts` | 前台 lane、后台 lane、心跳、终态、父子运行、事件回放和 revision fencing 通过 |
| Driver 回归 | `driver-conformance`、认证清单单元测试 | Codex、Claude、DSH、ACP v1、ACP v2、bridge-v1 通过 |
| 类型与发布产物 | strict typecheck、generated、consumer、public API 检查 | 通过 |
| CI | Test Kernel、Managed Rust Host | Linux、offline、native 全部通过 |

## 真实模型证据

OpenCode Go `deepseek-v4.1-flash` 和 SmartPaiPai `gpt-5.6-luna` 已在 DSH、
Claude、Codex 三种 Harness 上完成受管应用、流式、取消、审批、工具、MCP、
技能、重启回放和清理验证。真实密钥只注入测试进程，没有写入仓库、配置或日志。

真实模型验收只证明对应的 Harness × Provider 路由，不自动推广到其他供应商。

## 契约冻结

### ID 作用域

Run Registry 持久化 `tenantId`、`botId`、`sessionId`、`taskId`、`runId`、lane
身份、父子运行关系和 `runtimeRevision`，并对运行状态执行 revision fencing。
`executionId` 属于 Host Worker 的物理执行租约，由 Host lease store 与事件边界
持久化，不由 Run Registry 再维护一份。这样逻辑运行（`runId`）和一次实际执行
（`executionId`）保持清晰的分层，同时仍能用 `executionId + epoch` 拒绝旧 worker
的迟到写入。Host 的 Session 事件以 `ownerId`、`sessionId`、`runId`、
`executionId` 和序列号作为公开作用域。后台任务的完整 task/lane 作用域使用 Rust
Run Registry lane 事件，不把产品任务字段复制进 Host 的聊天事件。

### 终态映射

Run Registry 当前保持兼容的 Rust 状态名。计划中的状态映射如下：

| 计划名称 | 当前实现 | 说明 |
| --- | --- | --- |
| `waiting_input` | `waiting` | 通过运行原因和等待事件区分等待输入，保持现有数据库兼容 |
| `expired` | 队列回执 `expired`，运行丢失时为 `interrupted` | 过期的队列操作不会伪装成成功运行 |
| `recovered` | `interrupted` 加 `reason=recovered` | 恢复操作会封存旧 lane，禁止旧 worker 继续写入 |

直接扩展 SQL 状态枚举会破坏现有迁移和 SDK 兼容性，因此本阶段冻结上述语义。
如果产品需要把这三个名称作为公开 RunState，必须单独发布版本化 schema 和迁移。

## 仍为 limited 或 unassessed

- 32 个 Bot、每个 Bot 3 个任务的长混合负载
- 小时级 soak、整棵进程树 RSS 和文件描述符长期采样
- OS 级 CPU、RSS、文件数限制的独立实证
- 跨节点接管和生产 Fleet transport
- Hermes、Pi、Antigravity、Kimi、Qwen 等外部 Harness 的真实模型认证
- 认证清单中没有人工审核 JSONL 证据的目标继续保持 `unassessed`

这些项目不会被当前通过结果隐式标记为正式支持。

## 发布结论

单 Agent、单 Bot、Session、后台任务、Harness 统一接入、并发、插入、取消、
恢复、回放、打包和 CI 门禁已达到可继续接入 Ark 的基础状态。长稳、RSS、跨节点
和未认证 Harness 仍需作为后续发布阶段的独立门禁。
