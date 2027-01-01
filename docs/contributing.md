# 开发与验证

Rust worker 在 Linux 上运行。修改宿主协议时，同时核对 docs/contracts、Node 类型、宿主确认时机和已有会话。修改某个后端时，在 docs/backends 或 external-apps 标明能力如何协商，并在 对应的 test/*.test.mts 增加该行为的最小回归。提交前按仓库 README 的命令运行格式、Clippy、Rust 和 Node 测试。

| 修改范围 | 复核方式 |
| --- | --- |
| 持久化与重放 | 让存储晚于输入或暂时失败。比较最后提交、确认游标及恢复后的事件，检查工具没有重复执行。 |
| 审批、取消和并发 | 使用两个不同请求反序答复，取消其中一个运行，核对其他运行和最终清理状态。 |
| 引擎与模型 | 记录 CLI/SDK 和模型版本、网关状态、生成的测试回执和终态。外部凭据仅在运行时注入。 |
| 制品与文档 | 从归档解压到新目录，运行 examples/quickstart.mts，再从另一个工作目录运行同一示例。CI 检查归档中的二进制、Node 客户端与事件日志。 |

报告故障时提供版本、Linux 架构、后端、期望和实际事件顺序，可附脱敏后的最小复现。部署验收记录应说明测试使用了本地协议进程、真实引擎配本地模型服务，还是远程真实模型。目标环境上线时还需实际核对账号授权、工作区隔离、持久卷、监控和回滚。[运行与恢复](operations.md)

会话生命周期在 `src/session.rs`，事件缓冲、确认和回放在 `src/session/journal.rs`，审批、交互和工具回调在 `src/session/requests.rs`。Codex 协议循环在 `src/harness/codex/mod.rs`，原生事件映射和反向请求分别在 `src/harness/codex/events.rs` 和 `src/harness/codex/requests.rs`。Claude、DSH 和 SDK 工具投影位于 `src/harness_sdk/`，ACP 协议位于 `src/harness/acp/`。

Worker 集成测试按生命周期、ACP、Codex 和背压分组，共用 `test/support/worker.mts` 创建临时工作区和测试进程。CI 会运行 `test/` 下所有以 `.test.mjs` 结尾的文件。
