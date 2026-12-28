# Rust 宿主的运行日志与恢复

多轮对话用 [contextPlan](context-plan.md) 选择已授权历史。单次执行的事件恢复用 `agent_kernel::recovery::RunLog`。它们的作用域不同。日志只重放事实，重启后不会恢复已终止的进程，也不会再次调用模型或工具。

## 提交与重连

1. 从受信任务记录取得 `Binding { session_id, run_id, execution_id, epoch }`。每个租约使用独立文件，路径由宿主指定。
2. 用 `FileStore::open(path, binding)` 加载已提交前缀。文件头绑定四个标识，文件锁覆盖整个写入期。打开时验证事件结构、来源、序号和状态转换。带换行符的损坏记录会导致打开失败。只移除缺少换行的未提交尾部。
3. 把收到的 `runtime.event.params` 交给 `log.commit(&event)`。返回 `Ok(true)` 表示已持久化新事件，`Ok(false)` 表示精确重复。两种情况均可用 `log.checkpoint().through.to_string()` 发累计 ACK。错误时不推进 ACK。写入状态不明时关闭并重开，按已落盘内容对账。
4. 若原 Worker 仍可连接，用已提交游标请求 `events.replay`。若原 Worker 已退出，使用 `log.replay(after, visit)` 补发已提交的展示内容。重试新任务前重新鉴权，换新的执行租约。
5. `run.closed` 后清除可操作审批。未知工具结果保留供对账。日志中的 `unresolved_calls` 只覆盖观测到的工具事件。独立的 `host.tool.invoke` 可能没有 `tool.started`，写操作须另按 `operationId` 记录[执行回执](tool-receipts.md)。丢失连接、超时、取消都不能证明外部写入已撤销。

## 选用存储

- 本地单写者可选同步 `FileStore`。使用 Linux 私有本地目录和权限 0600 的普通文件，路径放在引擎工作区以外。日志保存完整事件，可能包含私密数据，宿主负责访问控制、加密、保留和删除。示例不适合放在异步服务主线程上，建议独立写入任务配合有界队列。
- 内存索引为每条事件保留一个 64 位偏移。启动时顺序重建状态，耗时随事件数增长。不要把该实现当成多机共享数据库。
- 嵌入方可以实现 `EventStore`，提供独占写租约、连续高水位、已提交序号读取、持久化比较并追加。在数据库中把业务写入与游标推进放进同一事务。已有 [Host SDK 数据库](host-store.md) 的应用可继续沿用原存储，无需双写。

## 复现

`cargo build --locked --release --example durable-events` 构建 [独立写入示例](../examples/durable-events.rs)。运行 `target/release/examples/durable-events /私有目录/单轮.jsonl` 后，首行输入 camelCase 格式的绑定，之后每行输入一条完整的事件参数。标准输出只含游标和阶段。

单元测试运行 `cargo test --locked recovery::`。真实场景可给 [七轮验收](../test/live-context.mjs) 设置 `KERNEL_DURABLE_BIN`。它会给每轮的已采集事件另起日志进程，写到中段后强制终止，重开文件并重送最后一帧，检查重复帧、尾部和最终游标。该测试不终止模型进程。
