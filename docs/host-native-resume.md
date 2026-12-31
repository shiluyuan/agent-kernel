# 原生会话续接与取消恢复

对话能否续接，取决于宿主保存的原生会话 ID 和引擎保存的历史。运行时池只负责进程复用。即使每轮都新建进程，只要历史目录可读、身份相同且会话 ID 有效，仍能恢复。进程复用也不会自动打开原生续接。

## 服务端配置

服务端先认证用户并确定可访问的会话。下面的 `binary`、`config`、`env`、`runtimePool` 由部署配置提供。使用已有的逐轮启动模式时，可省略 `runtimePool`。每个账号应隔离并持久化 Codex 的 `CODEX_HOME`、Claude 的 `CLAUDE_CONFIG_DIR` 或 `HOME`、DSH 的 `DSH_HOME`。

```js
import { createAgentHost, openSqliteStore } from "@shiluyuan/agent-host"
import { createKernelClient } from "@shiluyuan/agent-kernel-client"

const store = await openSqliteStore("sessions.sqlite")
const host = await createAgentHost({
  store,
  createClient: createKernelClient,
  configure: async ({ ownerId, sessionId }) => {
    const route = await lookupAuthorizedRoute(ownerId, sessionId)
    if (!route) return null
    return {
      clientOptions: { binary, config, env, runtimePool },
      execution: {
        backend: route.backend,
        model: route.model,
        workspaceRef: route.workspace,
        policyRef: route.policy,
        credentialRef: route.credential,
        requiredCapabilities: ["stream", "native-resume"],
      },
      resume: true,
      resumeRevision: route.accountAndPolicyRevision,
    }
  },
})
```

示例中的 `lookupAuthorizedRoute` 由业务方实现。在服务关闭时先停止接单，等待执行结束或主动取消，依次关闭 Host、应用持有的运行时池与存储。多个 Host 共用一个池时，最后一个 Host 关闭后再关闭池。

- `resume: true` 从最近一次成功完成且确认清理的执行取原生 ID。使用此选项时不能提供 `execution.history` 或 `execution.contextPlan`。
- 需要按轮撤销记忆、重建上下文时，关闭原生续接并提供宿主已授权的 `history` 或 `contextPlan`，二者只能选一个。工作区内 `contextPlan.actorId` 必须与登录身份一致。切换到重建模式会使旧原生绑定失效。详见[工作区上下文](workspace-context.md)。
- Agent Host 在两种模式下都拒绝直接传入 `execution.nativeSessionId` 或 `execution.contextPlan.previous`。自行保管原生绑定的宿主可以使用底层 Kernel Client，并自行核对授权范围、代次和完成记录。
- `resumeRevision` 是宿主提供的稳定、非敏感版本号。账号、权限或部署依赖在配置文件外发生变化时应更换版本。使用无配置文件的自定义客户端时，宿主还需在该版本中体现客户端实际使用的身份。不要把密钥作为版本号。
- 按 `ownerId + sessionId` 对会话加锁。工作区路径还核对 `actorId` 与宿主解析的 `configRevision`。引擎、模型、工具、系统指令、策略、Bot、工作区实际目录、配置内容及所选引擎继承的环境都会参与校验。数据库只保存绑定摘要及原生 ID，不把私有配置附到公开回执中。部署时应使用不可变的配置文件与路径，避免接单后恰好替换文件。
- 同一逻辑会话一次只执行一轮。重复请求 ID 返回原回执，直接并发提交新请求会收到 `BUSY`。用工作区的 `mode: "queue"` 追加下一轮，再用 `reorderQueuedTurn` 调整队列顺序。`mode: "insert"` 仅向当前活动执行补充用户消息，由模型决定如何处理。它不会中断当前执行或启动下一轮。没有活动执行时会返回 `STALE_LEASE`。详见[工作区服务](workspace-service.md)。不同会话可并行执行。凭据和目录隔离仍由部署方负责。

## 事务与恢复

有配置文件时，Host 按 `modelRef` 或兼容的 `model` 别名选择模型，再按 `providerRef` 或模型默认网关确定实际路由。绑定摘要包含实际模型、思考强度、所选网关配置及其 `inheritEnv`、`credentialRef`、`apiKeyEnv` 引用的环境值。修改未选中的网关不会影响续接。沿用旧别名但实际模型或网关有变时，下一轮会返回 `CONFLICT`。

升级前生成的摘要若来自配置文件并指定了 `model` 或 `modelRef`，无法证明此前使用的实际模型和网关。升级后首次续接会返回 `CONFLICT`。核实原执行和外部写入后，再按下文说明一次性重置，或改用已授权历史回放。

宿主锁定逻辑会话，在同一事务内核对路由摘要、已提交的事件序号与租约标记，再写入本轮标记。结束时，宿主将仍在等待的工具回执标为未知，并在提交终态的事务内结算原生绑定。旧租约的迟到事件不能覆盖新一代会话。

原生宿主可直接使用 Rust 的 `policy::session::reserve` 和 `Completion::settle`。Node 宿主调用同一实现编译的 Wasm。模块只接收比较结果和状态标志。数据库事务、原生 ID、凭据与配置内容都留在宿主侧。

## 取消、重试与异常

| 事件 | 下一轮行为 |
| --- | --- |
| 首轮失败、取消或中断，已确认清理 | 不采用本轮产生的原生 ID。下一轮新建原生会话。 |
| 既有会话失败、取消或中断，已确认清理，工具结果明确 | 保留先前成功的绑定。下一轮只发送新输入。 |
| 等待池容量时取消或拒绝，输入尚未交给客户端 | 释放等待项。先前绑定保持有效。 |
| 清理未确认、进程失联、租约过期、工具回执未知 | 暂停原生续接。恢复请求返回 `CONFLICT`。先核实原执行与外部写入。 |
| 成功续接却未收到本轮的 `runtime.session_bound`，或绑定的原生 ID 与上轮不同 | 保留租约标记，下一轮返回 `CONFLICT`。 |
| 身份、配置、权限或版本不匹配，旧绑定缺少来源证明 | 接单前返回 `CONFLICT`。不可读取或无效的运行配置可返回 `DENIED`。 |

保留 ID 只保证继续同一条原生会话。原生引擎可能已写入上一轮被取消的消息或部分结果。宿主不会回滚引擎历史、重发取消的指令或重放工具。对外部写入请按[工具回执](tool-receipts.md)核实结果。事后对账不会自动解除暂停。确认外部状态后，可通过一次性重置开启新会话。要严格控制模型可见的内容，请改用宿主重建上下文。

## 从 v0.7.0 升级与回退

1. 升级前先排空旧 Host 并备份数据库与引擎目录。SQLite 与 PostgreSQL 在打开存储时自动创建 `ak_host_v1_native_resume`，保留历史事件及旧表。自定义存储只有实现同等的作用域校验、租约隔离与原子结算后，才可声明 `scopedNativeResume: true`。
2. 旧 `native_id` 没有可核对的身份摘要。建议保留旧会话供查阅，另建逻辑会话。确需保留原界面历史时，可在服务端仅对目标会话的一次新接单返回 `resume: true, resetNativeSession: true`。接单成功后立即移除重置选项。新引擎会话从本次输入开始，不自动插入旧消息。重用旧请求 ID 不会触发重置。
3. 回退时先排空新 Host。旧 Host 看不到新表中的原生绑定。避免混合新旧版本写入同一会话。若回退期间旧 Host 增加了对话，再次升级时应新建会话或按上一步重置。

## 本地回归

发布包已包含 Wasm。源码构建与测试可运行以下命令。

```bash
rustup target add wasm32-unknown-unknown
node target/ts-runtime/scripts/build-policy.mjs
cargo test --lib policy::session
node --test target/ts-runtime/test/host-resume.test.mjs target/ts-runtime/test/host-store.test.mjs
```

测试使用可控的事件源。设置测试专用的 `AGENT_HOST_TEST_PG_URL` 后，同组存储测试会同时运行在 SQLite 与 PostgreSQL 上。
