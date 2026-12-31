# 用 Rust Host 创建和接入 Agent

先用两个文件和本地回环验证产品接入，然后再选 Harness、模型与授权。已有服务可以直接使用 Rust 库、[TypeScript](../../examples/typescript/hello.mts)、[Python](../../examples/python/hello.py)，也可以访问受保护的本机 HTTP 服务。这几种方式共用 [AgentApp](../../crates/agent-kernel-host/src/runtime/mod.rs) 和 SQLite 事务。单个实例只能属于一个应用、一个可信身份域和一个用户。

## 先得到本地回执

使用[离线包](../managed-install.md)时，把 AGENT_KERNEL_HOST 设为解压目录内 bin/agent-kernel-host 的绝对路径。源码构建需 Rust 1.92、C 编译器和系统链接器。在仓库根目录运行以下命令。

~~~sh
export CARGO_TARGET_DIR="$PWD/target"
cargo build --release --locked --manifest-path crates/agent-kernel-host/Cargo.toml
export AGENT_KERNEL_HOST="$CARGO_TARGET_DIR/release/agent-kernel-host"
work="$(mktemp -d)"
"$AGENT_KERNEL_HOST" init "$work/assistant" --template minimal
"$AGENT_KERNEL_HOST" check "$work/assistant" --offline
"$AGENT_KERNEL_HOST" check "$work/assistant" --profile local-demo
"$AGENT_KERNEL_HOST" run "$work/assistant" --input '你好'
~~~

应收到成功回执，正文为 `echo 你好`。本地回环只测试进程、收发和存储，不读取模型凭据，也不会把指令作为模型提示词执行。`init` 只创建新目录。`check --offline` 检查文件和声明，不启动引擎。带部署配置的 `check` 还会核对授权并执行 Worker 预检。预检只用内存库，即使提供 `--db` 也不会创建、迁移或回收指定库中的记录。需要业务回调的应用先用 SDK Builder 或 Rust AppBuilder 绑定。

## 配置自己的角色

- [agent.yaml](../../examples/apps/gewu/agent.yaml) 声明版本、所需能力、可用工具、技能、Hook 和子角色。版本使用三段数字。规则见 [agent.app/v1](../contracts/agent-app.schema.json)。
- [AGENTS.md](../../examples/apps/gewu/AGENTS.md) 存放角色指令。子角色只读取自己的 `agents/<id>/AGENTS.md`。应用目录内禁止链接逃逸。技能说明放在 `skills/<id>/SKILL.md`，随用户内容传给引擎。需要原生资源的技能须由受信注册表提供。
- `profileRef` 指向管理员配置。部署端选择模型、网关、思考强度、工作区和策略。普通请求不能传入启动命令、密钥、用户或权限。正式角色要求可用的 `system-prompt`，能力不足会在发送业务输入前拒绝。
- 业务函数由应用方显式绑定。SDK 工具当前只接受 Worker 策略中 `toolDescriptors.<name>.sideEffects` 恰为 `["read"]` 的工具。部署方负责核实函数行为。用于外部写入的业务键与授权由 Rust 调用方提供，见[原生工单](../native-host.md)。不要把写操作包装成只读回调。

下面的部署文件骨架用于自有只读助手。将清单中的 `profileRef` 设为 `editor`，替换所有环境相关的引用。Worker 配置格式见[模型路由](../model-routing.md)和[驱动接入](../drivers/README.md)。配置和 SQLite 库应放在应用目录之外，限制文件访问。

~~~json
{
  "id": "editor",
  "owner": "product-user-42",
  "config": "/srv/product/worker.json",
  "backend": "codex",
  "identityDomain": "product-a",
  "revision": "editor-1",
  "workspaceRef": "docs",
  "policyRef": "reader",
  "modelRef": "drafting",
  "reasoningEffort": "medium",
  "grants": { "stream": "native", "system-prompt": "native" }
}
~~~

用 `check DIR --profile editor --deployment /srv/product/deployment.json` 预检。配置部署的 `run` 或 `serve` 必须同时指定 `--deployment /srv/product/deployment.json --db /srv/product/history.sqlite`。该文件由可信管理员提供，`grants` 只能列出已批准且已验证的路由。选用 ACP 或 bridge-v1 时还需 `agentRef`。配置文件指纹参与修订校验。账号、登录和外部凭据版本变化时必须更新 `revision`，停用旧实例再开放新配置。不会从桌面程序导入登录。

DSH 的 OpenAI Responses 适配器要求显式模型。填写 `modelRef` 和获准的 `reasoningEffort`，在 Worker 配置的 `modelProfiles` 中将该模型绑定到 `openai-responses` 类型的网关。不要同时配置原生 DSH 地址和 Responses 地址。仅给 SDK 桥设置 Responses 地址不会自动选择模型。Claude 选用 `anthropic-messages` 网关。参见[三种引擎的隔离回环配置](../../test/managed-native.mts)。

若给 Claude 绑定 SDK 回调工具，部署文件的 grants 除了 stream 和 system-prompt 外，还需要以下三项。Worker 策略也要逐项允许 callback-tools、mcp 和 approval。工具在策略中保持普通只读回调声明，保留 kernel_host 名称给内置中继。每次 approval.requested 都要核对工具名、调用标识、选项和实际参数，按产品策略作一次决定。客户端取消返回 state=requested 时继续读取终态，确认执行已取消。

~~~json
{
  "callback-tools": "host-mcp",
  "mcp": "native",
  "approval": "native"
}
~~~

私有子角色的审批尚未转发给主客户端。带工具的 Claude 子角色会在预检拒绝。可为这些子角色单独绑定已授权的 DSH 或 Codex 回调配置。[实机用例](../../test/live-managed.mts)中包括角色、指令型技能、回调、Hook 和逐次授权。

同一身份域内，可将复核角色的 `profileRef` 设为 `review-profile`，在部署文件的 `childProfiles` 数组中登记第二套配置。每项有独立的 `id`、`backend`、`revision`、`workspaceRef`、`policyRef`、`grants` 以及可选的引擎和模型引用。子角色沿用部署的可信身份域、用户和 Worker 配置。子角色不能新增父角色未获准的工具。跨配置调用同名工具时，输入规则必须一致。具体测试见 [checkChildProfile](../../scripts/check-app-examples.mts)。

## Rust 内嵌

将本仓库的 `crates/agent-kernel-host` 作为本地路径依赖。在已有 Tokio 运行时中使用以下代码。示例需要环境变量 AGENT_KERNEL_HOST 指向同版本的原生可执行文件来运行离线回环。

~~~rust
use agent_kernel_host::AgentApp;

async fn demo() -> anyhow::Result<()> {
    let app = AgentApp::load("examples/apps/hello").await?;
    let run = app.start("my-session", "my-request-1", "你好").await?;
    let receipt = app.result(&run).await?;
    println!("{}", receipt.text);
    app.close().await
}
~~~

自定义产品用 `AgentDefinition::load` 或 `from_parts` 创建定义，通过 [AppBuilder](../../crates/agent-kernel-host/src/app/mod.rs) 绑定 Profile、权限、工具与 Hook，最后调用 `AgentApp::configured`。对受管 MCP 工具只开放获准的单个回调。需要 Worker 的 MCP 转发时，内嵌二进制必须像 [Host 主程序](../../crates/agent-kernel-host/src/main.rs) 一样处理 `mcp-host` 子命令。嵌入式 Linux 服务还应在启动前配置进程回收。只使用独立 Host 时这些入口已内置。

## 两种 SDK 运行同一份格物定义

产品可参考 [TypeScript](../../examples/typescript/gewu.mts) 或 [Python](../../examples/python/gewu.py) 的 Builder、回调、取消和回执读取方式。演示的数据由本地工具生成。完整离线测试需要 Node 24、Python 3.11+ 和上面编译的 Host。

~~~sh
node target/ts-runtime/scripts/check-app-examples.mjs
~~~

测试会临时构建[部署和 Worker 配置](../../test/fixtures/managed-deployment.mts)，分别通过 Node、TypeScript 与 Python 启动应用，任务结束后删除临时库。确定性对端发起委派，Rust 验证角色、预留预算、分配独立执行和汇总工具引用。只允许一级委派。预算按准入预留，缺少可靠用量时按预留量记账。[实机格物验收](../compat/live-models.md#格物自主委派)单独核对了模型自主委派、越权拦截与两份随机引用。

## 本机 HTTP 接入

仅在显式传入监听地址时启用。必须限制在回环地址。令牌由管理员生成，通过环境变量提供，长度 32 至 256 个字符。以下命令使用临时目录和新令牌。

~~~sh
export AGENT_HOST_TOKEN="$(openssl rand -hex 32)"
"$AGENT_KERNEL_HOST" serve "$work/assistant" --listen 127.0.0.1:9381 --db "$work/history.sqlite" &
host_pid=$!
base=http://127.0.0.1:9381
auth="Authorization: Bearer $AGENT_HOST_TOKEN"
curl -fsS --retry 5 --retry-connrefused -H "$auth" "$base/readyz"
curl -fsS -H "$auth" -H 'Content-Type: application/json' \
  -d '{"requestId":"request-1","input":"你好"}' "$base/v1/sessions/demo/runs"
~~~

把响应中的 runId 保存到 `run`，运行以下命令查看回执与历史。关停时等待进程退出。

~~~sh
curl -fsS -N -H "$auth" "$base/v1/runs/$run/events"
curl -fsS -H "$auth" "$base/v1/runs/$run"
kill -TERM "$host_pid"
wait "$host_pid"
~~~

| 入口 | 调用约定 |
| --- | --- |
| GET /healthz、GET /readyz | 进程存活、授权与数据库就绪 |
| GET /v1/capabilities、POST /v1/preview | 当前修订与能力检查。预检接受空正文或 {} |
| POST /v1/sessions | 可选，生成会话编号。首次受理执行时落库 |
| POST /v1/sessions/{session}/runs | 返回 202 和 runId。同一会话重传相同请求号及内容会读取原记录，换内容会冲突 |
| GET /v1/runs/{run}、GET /v1/runs/{run}/events | 读取回执或 SSE。重连带 Last-Event-ID，仅补读授权范围内后续事件。已收到终态返回 204 |
| POST /v1/runs/{run}/controls | 提供 commandId、expectedRevision 和 action。支持 cancel、approval、answer，等待真实回执确认结果 |

断开 SSE 只结束观察。关闭 HTTP 服务会停止接收新任务，取消等待提交的 Hook 和已运行任务，再排空 Worker。无法确认清理时返回错误。独立 stdio 进程由 SDK 拥有，关闭客户端会触发该进程排空，重启后可用原库查询已保存的记录。没有数据库文件的演示进程不会跨重启保存数据。每条 stdio 连接最多处理 65,536 个唯一请求号，按部署拆分进程并在空闲时轮换。协议字段见[托管 Host v1](../contracts/managed-host.schema.json)。多租户网络入口、令牌签发及权限映射由接入产品提供。
