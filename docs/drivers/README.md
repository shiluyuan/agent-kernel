# 驱动接入与验收

Worker 的 [DRIVERS](../../src/protocol.rs) 给出六类协议的静态上限。应用只声明 `profileRef`。管理员在 Worker 配置登记真实程序，绑定身份、工作区、策略、模型路由和版本。仅需推理服务时配置 model/provider，业务动作注册为工具。

| 协议 | 登记位置 | 运行边界 |
| --- | --- | --- |
| Codex | `backends.codex` | 原生 app-server。受限的 [Connection](../../src/driver/connection.rs) 提交观察事实，Worker 保留 ACK、进程归属和终态写入权。线程及轮次不匹配的输入被丢弃 |
| DSH / Claude | `backends.dsh` / `backends.claude` | 原有 SDK 桥。测试对端只验证桥接协议，SDK 行为与登录需另验 |
| ACP v1 | `acpAgents.<agentRef>` | 默认独占。会话加载和图片依赖 initialize 协商。通用入口无法满足 `system-prompt` 硬要求 |
| ACP v2 | 同上，需编译 `acp-v2` | 实验性文本流。仅支持 session 级取消，显式拒绝 turn 级取消 |
| bridge-v1 | `bridgeAgents.<agentRef>` | 受控独立进程。只开放实例声明与策略共同允许的能力，默认不承诺原生续接 |

## 接入新引擎

1. 标准 ACP 只需登记一个具名实例。策略同时允许 backend、agentRef 和工作区。专有协议可使用 [外接桥](../external-apps.md) 和 [示例](../../examples/echo-bridge.mts)。运行程序、参数、密钥、环境与 HOME 不从应用清单读取。
2. 从部署配置构建 [Registry](../../src/driver/registry.rs)。`register` 使用现有 Worker 目录过滤器，合并发行物摘要、驱动版本及受信绑定。重新登记或撤销会使旧实例失效。更换身份时应先撤销旧域的登记。被动 `catalog(domain, workspace)` 只读，不拉起进程。
3. 显式调用 [Probes::check](../../src/driver/probe.rs)，传入 Host 的 `profile::executable_sha256` 作为摘要实现。仅运行隔离握手，临时 HOME、工作区和配置目录一致，不继承用户登录环境，使用 Worker 的专属进程组回收。探针不会发起模型请求。子程序本身可能有启动行为，只运行审核过的二进制与参数。需要额外沙箱、网络限制或解释器的部署应在外层实施。脚本、解释器、桥及插件内容须由管理员分别固定，并在变更时重新登记。
4. 探针按不可变实例分槽，同一注册内合并并发请求。成功缓存 300 秒，失败缓存 15 秒。每次校验可执行文件 SHA-256，探针结束后复查。ACP 对端若报告版本，必须与登记一致。未报版本的协议以固定摘要识别发行物。没有发出用户输入不代表账户或模型可用，登录可能到首个会话才被要求。
5. 嵌入式 Host 可用 `Profile::from_probe` 绑定有效报告。未证实的特性维持 unknown。独立 Host 的部署文件使用管理员提供的 `grants`，不会自动运行探针或导入认证结论。部署方必须验证证据。应用构建和每轮预检都按 [capability](../../crates/agent-kernel-host/src/capability/mod.rs) 判断，真实 Worker 预检与握手继续收窄。授权撤销、凭据或版本变化需要重新绑定，禁止换用另一授权域绕过拒绝。
6. 新适配器复用 [一致性测试](../../test/driver-conformance.test.mts)。先加合成对端，通过同一套成功、失败、取消和退出断言，再单独提交真实引擎证据。自定义桥只在 `prepare` 后回复 `ready`，等待 Worker 确认绑定才接收 `run`。确认输入后发 `accepted`，只发送公开事件。按请求 ID 匹配答复。最后发一次 `end`，清理由 Worker 确认。任何后端都不能替 Worker 伪造 `run.closed`。

## 默认离线回归

在仓库根目录执行。需要 Rust 1.88+，JS 对端测试使用 Node 24。下面的命令仅运行合成测试，默认构建不启用 ACP v2 或 Pi。

```sh
export CARGO_TARGET_DIR="$PWD/target"
cargo test --locked --lib driver::
cargo test --locked --manifest-path crates/agent-kernel-host/Cargo.toml \
  --test drivers --test capability --test managed_schema
cargo test --locked --manifest-path crates/agent-kernel-pi/Cargo.toml
cargo build --locked --bin agent-kernel --features acp-v2
REQUIRE_ACP_V2=1 KERNEL_PI_BIN="$PWD/target/debug/agent-kernel-pi" \
  node --test target/ts-runtime/test/driver-conformance.test.mjs
cargo build --locked --bin agent-kernel
node --test target/ts-runtime/test/driver-conformance.test.mjs
python3 docs/drivers/check-certification.py
python3 docs/drivers/test_certification.py
```

[16 个判定向量](capability-cases.json) 同时覆盖用户实际输入依赖、选配降级、策略拒绝、修订漂移和错误路由的基础情形。额外用例验证实际图片转硬要求、凭据轮换、同名跨域和协议握手失败。公开诊断参见 [能力报告](../contracts/capability-report.schema.json)。[托管协议](../contracts/managed-host.schema.json) 与 [本地回环记录](../examples/managed-host-trace.jsonl) 单独验证，记录的 direction 和 frame 外壳不发送到线上。

## 可选实机握手

此项默认忽略。仅在获准的隔离 CI 环境使用，需预装已固定版本的程序。准备一个独立的受信 JSON 文件。下列内容展示参数形式，须填写实际版本和 64 位十六进制摘要。配置包含实际命令和绝对路径。SDK 桥及 bridge-v1 另需 `bridgeVersion`。

```json
{
  "target":"hermes","config":"/absolute/worker.json","agentRef":"hermes-staging",
  "engineVersion":"PINNED_VERSION","driverVersion":"PINNED_DRIVER",
  "executableSha256":"REPLACE_WITH_REVIEWED_SHA256",
  "workspaceRef":"lab","policyRef":"probe-only","identityDomain":"lab-a",
  "routeId":"lab-route","credentialRevision":"isolated-empty",
  "policyRevision":"p1","bindingRevision":"b1"
}
```

```sh
KERNEL_PROBE_FILE=/absolute/authorized-probe.json cargo test --locked \
  --manifest-path crates/agent-kernel-host/Cargo.toml --test drivers \
  authorized_instance -- --ignored --nocapture
```

握手成功仅说明协议可连接。该命令不会执行登录、真实工具、真实模型或升级认证等级。目标缺少依赖、需登录、超时、版本不符、协商不支持或退出未确认时，返回非零并保留分项诊断。Hermes 的 `hermes acp --check` 是管理员另行执行的依赖检查。

## 发布证据

[测试计划](harness-certification.json) 及 [各引擎报告](reports/) 保留独立结论。Hermes 需验证共享网关归属，OpenCode 需区分未登录、已授权和过期，Kimi Code 需验证多会话并发审批和独立取消，Qwen Code 的独立 CLI 与服务端分别验证。[Pi RPC](../../crates/agent-kernel-pi/README.md) 与 Pi ACP 不共用证据。当前五项都没有经过获准的真实模型验收，均为 unassessed，默认不作为已认证目标开放。

离线检查器只读取审核后的脱敏证据。每款引擎存一份 `<target>.jsonl`。每行提供测试计划的全部 requiredEvidence 字段及 `target`、`scenario`、`source`、`identityDomain`、`executableSha256` 和 `artifactSha256`。两个摘要均使用小写 SHA-256。artifactRef 指向同一证据目录内的非空文件，observedAt 带时区，limitations 为数组，actualRoute 使用执行协议名。版本、平台、身份域、模型路由、权限范围和部署修订必须一致。

```sh
python3 docs/drivers/check-certification.py --target hermes \
  --evidence /absolute/reviewed-evidence --require-passed
```

缺项、摘要错误、混用实例或任一失败都会阻止放行。每个适用 HT 组需有 real-process 通过证据，基础场景和专项场景还要提供 real-model 通过证据。合成对端和声明单独统计，不满足实机门槛。检查器验证记录完整性和摘要，不替代对实际路由、原始观察来源与声明真实性的审核。开放写操作、共享进程和原生技能前仍需逐项专项验证。
