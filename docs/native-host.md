# Rust Host 原生工单验收

[工单示例](../crates/agent-kernel-host/examples/native_ticket.rs)在独立临时目录运行真实的 Codex CLI、内嵌 Worker、Rust MCP 服务和两个 SQLite 库。每轮运行独立的 Host 进程。Rust 提供本地 Responses 流，审批由测试按场景做出选择。这里验证进程、协议、审批、回执和故障恢复。模型推理质量、真实账号、生产业务系统和跨节点接管仍需分别验证。

## 本机运行

使用 [Codex 固定版本](../bridges/codex-cli/package.json)对应平台的原生可执行文件。示例会校验版本，并为每次验收创建独立的 HOME、CODEX_HOME 和工作区。示例不需要 API 密钥。编译需要 Rust 1.88 或更高版本，以及编译内置 SQLite 的 C 工具链。

~~~sh
export KERNEL_CODEX_BIN=/absolute/path/to/codex
export CARGO_TARGET_DIR="$PWD/target"
cargo build --locked --manifest-path crates/agent-kernel-host/Cargo.toml --example native_ticket
export KERNEL_TICKET_BIN="$CARGO_TARGET_DIR/debug/examples/native_ticket"
"$KERNEL_TICKET_BIN"
~~~

可以追加单个参数，只跑指定场景。标准输出每个场景一行 JSON，标准错误记录 Host 和 Codex 进程 ID。任一断言失败时进程返回非零退出码。

| 参数 | 本地 Responses 请求数 | 业务工单数 | 核验点 |
| --- | ---: | ---: | --- |
| `allow` | 4 | 1 | MCP 报出审批，宿主答复后等待原生确认。工具回调保存工单。重启 Host 后按同一路由续接，模拟服务检查原用户标记和上一轮的助手回复 |
| `deny` | 2 | 0 | 确认拒绝事件，验证下游未写入工单 |
| `crash` | 2 | 1 | 下游事务提交后、Host 保存回执前强杀 Host。新持有者等待旧租约到期，以原业务键和新操作号只读核验，原记录与新记录指向相同工单 |

## 隔离 Linux 容器

准备相同架构的两份静态 Linux 可执行文件及 Docker。可使用 x86-64 或 ARM64 的 musl 构建。以下命令适用于已配置 x86-64 musl 目标及对应 C 编译器和链接器的构建机。交叉编译时另行设置目标工具链。

~~~sh
export CARGO_TARGET_DIR="$PWD/target"
cargo build --locked --release --target x86_64-unknown-linux-musl \
  --manifest-path crates/agent-kernel-host/Cargo.toml --example native_ticket
export KERNEL_TICKET_BIN="$CARGO_TARGET_DIR/x86_64-unknown-linux-musl/release/examples/native_ticket"
export KERNEL_CODEX_BIN=/absolute/path/to/linux-musl/codex
scripts/check-native-host.sh
~~~

[验收脚本](../scripts/check-native-host.sh)在宿主机上用 file 检查架构和静态链接。Docker 构建上下文只含两个二进制文件和临时 Dockerfile。镜像从 scratch 构建，容器使用非特权用户、只读根目录和临时 /tmp，禁用外部网络与 Linux capabilities。Docker 的 init 负责回收孤儿进程。容器内无需 Node 或 Python。脚本退出时清理临时目录、容器和本次生成的镜像标签，不清除共享构建缓存。

## 回归测试

~~~sh
cargo test --locked --manifest-path crates/agent-kernel-host/Cargo.toml \
  --test effect_recovery --test legacy_store

# KERNEL_TICKET_BIN 和 KERNEL_CODEX_BIN 应为当前机器可直接执行的版本
cargo test --locked --manifest-path crates/agent-kernel-host/Cargo.toml \
  --test native_restart -- --ignored

# 仅旧库互操作测试需要 Node 24 和仓库已有的 Wasm 工件
cargo test --locked --manifest-path crates/agent-kernel-host/Cargo.toml \
  --test legacy_store real_js_database_both_directions -- --ignored
~~~

旧库测试使用临时数据库，分别从 JavaScript 和 Rust 建库，并用另一端复核公开游标、历史和工具回执。只读审计只检查已有事实。只有摘要时返回 DigestsOnly，缺尾或未关闭时返回 Incomplete。完整日志需要独立授权并通过逐帧校验和来源摘要比对。日志通过核验也不能取得旧写者权限。

宿主只在事务成功后确认连续的来源序号。程序在提交后失联时，重复事件必须匹配已存摘要。业务写入使用由可信调用方预先分配的 effectId。下游必须在同一事务中按租户、业务范围和 effectId 去重并保存可查询的回执。无法确认时保留 unknown，禁止自动重发。进程失联只记录宿主中断，不能由此推断原生进程已经清理完成。
