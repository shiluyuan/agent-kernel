# 多会话进程复用

同一可信身份和不可变配置可选 [Rust 常驻服务](kernel-server.md)，由一个 Rust 进程完成引擎选择、限流和回收。下文介绍 Node facade 如何接入 Rust Host 的多配置运行池。

稳定版使用 Rust Worker、Rust Host Supervisor、Node Client、Host SDK 和 SDK Bridge 0.8.2-rc.1。三个运行组件需配套使用。Runtime admission、进程复用、队列、取消和 drain 都由 Rust Host Supervisor 负责。`createRuntimePool` 是 Node 对 Rust Supervisor 的轻量 facade，`createRuntimeSupervisorPool` 可用于显式共享同一个 Host 实例。默认 RuntimeManager 不再启动 JavaScript 调度器，也不再回退到旧的 JS Pool。

**进程复用**减少每轮启动引擎的开销。**原生续接**让同一会话在取消、空闲回收或重启后继续使用引擎历史。两者可以独立启用。未显式传入 `runtimePool` 时，`RuntimeManager` 会创建 Rust Host Supervisor。Host 不可用会明确返回 `RUNTIME_SUPERVISOR_UNAVAILABLE`，不会悄悄切换到另一套 JavaScript 执行路径。请先阅读[旧会话迁移与取消恢复](host-native-resume.md)。`ephemeral`、每执行凭据和产品级动态回调通过 Rust Host 的模式和 route fence 处理。

## 三种引擎如何运行

| 引擎 | 创建池后的默认模式 | 两个会话同时请求，且账号、工作区和配置相同 | 取消 A 时 |
| --- | --- | --- | --- |
| Codex | `shared` | 同一 app-server，两条原生 thread。Rust 重映射 RPC ID，按 thread 和 turn 路由事件与审批 | 只中断 A 的 turn |
| DeepSeek Harness | `shared` | 同一 SDK bridge 里的 DSH 运行时管理两个会话，各自处理流、工具和回调 | 调用 A 的原生取消，丢弃过期回调 |
| Claude Code | `session` | 每个会话有独立的 SDK 查询流和 CLI 进程，同会话的后续轮可复用 | 只中断 A 的查询，必要时重建该流 |

表中共享要求 worker 仍有空位。达到并发上限后，可另开 worker。进程复用不保证同一 PID 永久存在。Claude 不接受 `shared`。三个引擎均可指定 `session` 或 `ephemeral`。ACP、自定义后端、配置扩展注册表的策略、使用每轮 DSH steer 凭证的执行会使用短进程，并继续计入池限额。

## 服务端接入

在 Linux 上用 Node.js 24.9+ 和 Rust 从同一份源码构建。在仓库根目录执行以下命令。

```bash
cargo build --release --locked
rustup target add wasm32-unknown-unknown
node target/ts-runtime/scripts/build-policy.mjs
npm ci --prefix bridges/sdk-node
npm ci --prefix bridges/codex-cli --ignore-scripts --no-audit --no-fund
export KERNEL_BIN="$PWD/target/release/agent-kernel"
node target/ts-runtime/test/runtime-pool-native.mjs
```

最后一行使用真实引擎和本地固定响应，无需模型密钥。需要把通用运行管理下沉到 Rust 时，使用同一发行包中的 Host binary：

```js
import { createRuntimeManager } from "@shiluyuan/agent-kernel-client";

const manager = createRuntimeManager({
  binary: process.env.KERNEL_BIN,
  config: process.env.KERNEL_CONFIG,
  runtimeSupervisorOptions: {
    hostBinary: `${process.env.KERNEL_DIR}/bin/agent-kernel-host`,
    maxSessions: 32,
    maxActive: 8,
  },
});
```

需要固定一个已创建的 Supervisor 时，也可以显式传入 `runtimeSupervisorPool: createRuntimeSupervisorPool(...)`。RuntimeManager 不再提供 JavaScript 调度器回退开关。

应用仍需把产品任务、Bot、审批、工具和产物保留在 Host 或 Ark。Supervisor 不读取产品登录态，也不替代业务数据库。下面给出由 Rust Host 提供能力的 Node facade 服务端工厂。把它放在仓库根目录，应用启动时创建一次。接入安装包时，改用对应版本的包名导入。

```js
import { createRuntimePool, createKernelClient } from "./bindings/node/dist/index.mjs"
import { createAgentHost, openSqliteStore } from "./bindings/host/dist/index.mjs"

export async function openService({ database, binary, authorizeRoute }) {
  const store = await openSqliteStore(database)
  const runtimePool = createRuntimePool({
    modes: { codex: "shared", dsh: "shared", claude: "session" },
    maxWorkers: 8,
    maxActive: 8,
    maxPerOwner: 4,
    maxPerRuntime: 4,
    maxPending: 64,
    waitMs: 15_000,
    idleMs: 60_000,
    maxUses: 256,
  })
  const host = await createAgentHost({
    store,
    createClient: createKernelClient,
    configure: async ({ ownerId, sessionId }) => {
      const route = await authorizeRoute(ownerId, sessionId)
      if (!route) return null
      return {
        clientOptions: { binary, config: route.config, env: route.env, runtimePool },
        execution: {
          backend: route.backend,
          workspaceRef: route.workspaceRef,
          policyRef: route.policyRef,
          model: route.model,
          requiredCapabilities: ["stream", "native-resume"],
        },
        resume: true,
        resumeRevision: route.revision,
      }
    },
  })
  return {
    host,
    stats: () => runtimePool.stats(),
    async close() {
      await host.close()
      await runtimePool.close()
      await store.close()
    },
  }
}
```

由应用认证用户并实现 `authorizeRoute`，只返回授权的配置路径、环境白名单、工作区、模型、策略与账号版本。引擎的历史目录应按账号隔离并持久化。部署时使用不可变的配置与二进制路径。切换权限、账号或外部配置时更新 `resumeRevision`。不要让浏览器提交环境变量、运行时归属、原生 ID 或重置标记。Rust Supervisor 现在计算 Worker profile 和 runtime partition，Node 只转发受信路由事实并适配事件，不再维护第二套摘要算法。

模型网关、工具回调和权限上下文如果按每轮动态创建，不能仅把同一个 `runtimePool` 传入每次 `createKernelClient` 来实现复用。池会按配置、环境和策略摘要判断是否属于同一运行时，动态摘要会主动阻止复用。需要复用时，应由可信服务端为一个稳定运行时配置建立 Route Multiplexer，为每条池通道绑定独立的执行租约、模型请求和工具回调，再把不可变的配置路径和路由环境交给池。不能保证路由、工具和权限隔离时，继续使用每轮独立 client 更安全。

可以用 `createRuntimeProfile` 固定产品适配层的稳定身份，减少 MRI 数据项目或 Loom 任务接入时漏传字段的风险。它只描述可信服务端的路由，不包含用户输入、运行编号、原生会话编号、历史和附件。

```js
import {
  createKernelClient,
  createRuntimeProfile,
} from "@shiluyuan/agent-kernel-client"

const profile = createRuntimeProfile({
  ownerId: "team-a",
  actorId: "operator-1",
  revision: "tool-policy-7",
  backend: "dsh",
  sessionId: "mri-project-42",
  workspaceRef: "mri-project",
  policyRef: "analysis-readonly",
  model: "configured-model",
  requiredCapabilities: ["stream", "callback-tools"],
  tools: [{ name: "read_volume", transport: "callback" }],
})

const client = await createKernelClient({
  binary,
  config,
  runtimePool,
  runtimeProfile: profile,
  commitEvent,
  invokeTool,
})
```

同一稳定路由下切换会话时调用 `profile.forSession(nextSessionId)`。权限、模型、工具或工作区变化时创建新 `revision`，不要修改已有 profile。这个 API 不会自动创建运行池，也不会让动态网关变成可共享路由。共享前仍需完成 Route Multiplexer，并为每条通道绑定独立执行租约。

- Host 自动填写运行时归属和执行配置。同一会话只允许一个活动执行。重复提交同一个请求 ID 返回原回执。直接提交另一轮会得到 `BUSY`。要排队时用[工作区服务](workspace-service.md)。
- 直接调用 `createKernelClient` 时，可信服务端必须传 `runtimeOwnerId` 和包含 `sessionId` 的 `runtimeSpec`，按需传 `runtimeActorId`、`runtimeRevision`、`runtimeSignal`。业务方负责核实原生 ID 归属，必须在 finally 中关闭每个客户端。直接调用不会自动获得 Host 的持久化保护。
- 池按所有者、操作者、版本、路径、配置文件、进程环境与执行参数分组。嵌套对象的字段顺序不影响路由，数组顺序和字段值仍参与校验。配置文件继续按原始字节校验。Rust 再次核对解析后的工作区、策略、模型和工具等。共享进程无法隔离同一目录内的文件修改。需隔离写入时，请使用独立工作区或 worktree。
- 需要精确撤销消息、重建历史或使用工作区上下文时，关闭 `resume`。进程仍可复用。没有可验证来源的旧原生 ID 需新建会话或由服务端执行一次明确重置，详见[迁移步骤](host-native-resume.md)。

## 调度与进程边界

Host 的原生续接和 Node 进程池共用[模型与网关解析](../bindings/node/dist/runtime/runtime-binding.mjs)。`modelRef` 和旧版 `model` 都能选择模型配置，显式 `providerRef` 优先于模型的默认网关。若 DSH 的程序或选中网关通过 `env`、`inheritEnv` 或 `credentialRef` 提供转向授权，Rust [复用策略](../src/policy/pool/route.rs)会将本次请求限制为 `ephemeral`。未选中的网关不影响复用模式。转向授权随执行轮换，账号凭据仍受续接指纹保护。

Rust 常驻服务和多账号进程池共用[调度状态机](../src/policy/pool/state.rs)，统一处理候选队列、超时、会话独占、租约归还、最大使用次数、空闲过期和进程退出。[选槽逻辑](../src/policy/pool.rs)优先匹配同一账号的会话，原进程退出前不迁移。没有匹配项时，优先复用相同配置的空闲通道，池满时仅淘汰最久闲置的进程。进程退出通知和通道关闭通知可以乱序到达。

常驻服务和多账号池均按空闲数上限和空闲时间回收进程，优先淘汰最久未使用的空闲进程。常驻服务还可在 Linux 上根据内存采样回收空闲引擎。多账号池执行每个所有者的独立配额。两者均保留正在退役的进程名额，直到收到退出通知。

Rust Supervisor 直接拥有 Worker 启动、池、partition、并发准入、等待队列、复用、惰性空闲回收、drain、崩溃隔离、统计和物理资源清理。空闲回收在下一次准入前执行，不会中断活动通道。跨边界传输账号、会话、路由事实和数字，凭据仍留在受信宿主。`runtime-pool.mjs` 只保留参数校验和 Rust Host 协议 facade，Host 不可用时返回明确错误，不会接管到 JavaScript 调度路径。关闭 Supervisor 时，等待中的请求立即拒绝，已有通道排空后关闭。

为每次部署使用独立、只读的配置文件。排队后如需新建进程，宿主会在启动前重新校验文件摘要，文件变化或不可读会返回 `RUNTIME_CONFIG_CHANGED`。Host 将这次未派发的请求标记为 failed。核对部署后以新配置和新 revision 重试。校验与子进程打开文件之间仍有时间差，不能用原地改写文件来切换租户或凭据。

## 配额、故障和关闭

| 参数 | 默认值 | 作用 |
| --- | --- | --- |
| `maxWorkers` | 8 | 池内 Rust worker 数上限，包含空闲、正在退出和短进程。引擎子进程另计 |
| `maxIdleWorkers` | 跟随 maxWorkers | 保留的空闲 worker 上限，可设为 0，不中断已有通道 |
| `maxActive` / `maxPerOwner` | 8 / 跟随 maxActive | 全池和单个所有者同时占用的客户端数。上例将单个所有者限为 4 |
| `maxPerRuntime` | 4 | 单个共享 worker 的并行通道数，最多 32。`session` 固定为 1 |
| `maxPending` / `waitMs` | 64 / 15000 | 等待容量的请求数与最长等待毫秒数。0 个等待位表示只接受可立即启动的请求 |
| `idleMs` / `maxUses` | 60000 / 256 | 空闲多久回收及一个 worker 最多接待的客户端数 |

这些限额针对一个池。多实例部署需另行协调全局配额。内置 SQLite 和 PostgreSQL 按[每条租约自己的期限](host-store.md#多实例的租约期限)回收失联执行。停止和审批仍应路由至执行所在的实例。池内同一会话优先返回原 worker。换路由通常需要排队，获准排队后原 worker 停止接单，等待其他会话结束并确认进程退出。队列已满时，新请求无法触发旧 worker 退役。`maxPending: 0` 仅允许立即准入，需在空闲回收后重试换路由或给切换预留等待位。

`stats()` 与原生 `await server.stats()` 共享 Rust 统计。两者均返回活动数 `active`、等待数 `pending`、总进程槽位数 `workers`、可复用空闲数 `idle`、退役中数量 `retiring`、排空状态 `draining` 和等待统计 `queue`。多账号池还返回累计启动和复用次数、关闭状态以及各 worker 的引擎、模式、活动数、使用次数与退役状态。`unconfirmedExits` 累计记录未能确认正常退出的 worker，排障时需同时核对执行终态和原生子进程。

直接客户端在队列已满或等待超时时都返回 `error.code === "RUNTIME_BUSY"`。队列已满时 `error.reason` 为 `"overflow"`，`error.waitMs` 为 0。超时时 `error.reason` 为 `"timeout"`，`error.waitMs` 为调度器观察到的实际等待毫秒数。等待中取消返回 `RUNTIME_CANCELLED`，池关闭返回 `RUNTIME_CLOSED`。Host 异步接单，业务端应查看执行终态。

`stats().pending` 表示当前仍在等待的请求数。`stats().queue` 返回池创建以来的累计快照。`timeouts` 和 `overflows` 分别统计超时和队满拒绝次数。`waited`、`totalWaitMs` 和 `maxWaitMs` 分别统计已结束等待的请求数、总等待毫秒数和最长等待毫秒数。等待时间按单调时钟从提交给调度器算到获准或结束等待，包含超时、取消和关闭，排除立即获准、队满拒绝、读取配置和进程启动。

共享 worker 初始化或关闭超时后，池隔离该进程，允许其他已接单的会话完成，并在操作系统确认退出后释放进程名额。池内执行从发出 `run.start` 起另有 `timeoutSeconds + 12` 秒的保护期限，防止 Rust 失去响应时无限等待。此期限包含事件持久化和 ACK 耗时，请为数据库延迟留出余量。Codex 池最多保留 32 个空闲 thread。退订报错、状态未知、超过 4 秒未收到响应或待处理队列达到上限时，旧进程停止接单，已运行的 turn 可以继续。

`run.closed.cleanup = confirmed` 在池内表示本次执行已释放。其他会话仍可使用同一物理进程，不能根据 `runtime.process_bound.pid` 直接杀进程。取消不会回滚引擎已经写入的片段或撤销已执行的工具。释放无法确认时，停止分配该 worker，在其他通道排空后回收。共享引擎崩溃可能影响其上所有会话，系统不会自动重发输入。空闲时下级 SDK 进程意外退出可能在下次使用时才被发现。

关闭服务前先停止接单，等待在途工作完成或主动取消。最后调用 `runtimePool.close()` 停止分配、拒绝等待项并等待现有客户端关闭。多个 Host 共用一个池时，由应用在最后一个 Host 关闭后释放它。

## DSH 跨实例交接

两个实例需使用同一个 Host 数据库，为同一账号显式配置同一持久化 `DSH_HOME`，并确认底层文件系统支持跨进程互斥的 `flock`。升级前先排空旧版本。没有配置共享目录或不能保证文件锁语义时，应将会话固定路由到原实例，迁移前排空原池。

空闲的 DSH 仍可能持有原生写锁。新实例在恢复前先申请对应会话的文件锁。若锁被占用，它会通知旧 worker 停止接单。其他会话结束且旧 SDK 关闭后，新实例才能获得锁并尝试原生续接。等待可取消，最长 15 秒。超时后本次请求失败，不会强行夺锁或重发输入。运行中不要删除 `DSH_HOME/.agent-kernel/dsh-v1` 下的锁文件。验收覆盖同机 Linux 进程间交接，跨机器共享盘和网络分区需在目标部署环境单独验证。

## 自行对接 stdio

默认命令使用[原有 v1 协议](host-protocol.md)。复用时显式指定 `agent-kernel serve --stdio --config FILE --pool shared --capacity 4`，或 `--pool session --capacity 1`。同一物理连接只用于一个可信配置分组。

- 每行一个 UTF-8 JSON 对象，外层帧上限 2 MiB。每条逻辑连接使用新的 UUID，双向传输 `{"channel":"<uuid>","frame":<v1 消息>}`。首帧为 `kernel.initialize`。
- 原协议的执行身份、请求、回调、事件序号与 ACK 各自独立。关闭单条连接发送 `{"channel":"<uuid>","close":true}`，等候带 `closed: true` 的确认。
- 收到 `retire: true` 时停止新增连接，排空已有通道并关闭 stdin。等待物理 worker 退出后再迁移原生会话。

## 本地模型验收

可选的 `--qwen` 模式用本地 CPU 推理替换固定响应。准备可用的 node-llama-cpp 3.22.4 安装和 Qwen3 4B Q4_K_M 权重，路径改为实际文件。

```bash
KERNEL_LLAMA_MODULE=/path/to/node-llama-cpp/dist/index.js \
KERNEL_QWEN_GGUF=/path/to/Qwen3-4B-Q4_K_M.gguf \
node target/ts-runtime/test/runtime-pool-native.mjs --qwen
```

每个引擎跑两个会话。依次检查首轮不同编号、复用追问、取消 A 并完成 B、继续追问、彻底关闭池后重建并追问。每一轮重开 Host 和 SQLite。DSH 在冷启动前多跑一轮，持有 60 秒租约的实例执行 B，3.2 秒后启动租约为 3 秒的第二个实例接管 A，检查 B 保持活动、A 等待旧进程排空、原生 ID 和历史连续。

三组共 32 次提交，全部调用模型。测试网关从实际请求中提取首轮问答和当前问题，使用独立的推理序列。29 次应正常完成，另 3 次由网关先发送模型回答的前 5 个字符并保持流打开，Host 收到 `message.delta` 后取消 A。检查取消后没有完整回答、B 继续完成、每条执行只有一个终态且清理已确认。这里验证的是流式传输期间的取消，生成计算此时已完成。协议模型名只作路由兼容。本测试不衡量云端模型质量、推理吞吐或付费供应商兼容性。`requestMs` 从提交计到本地网关收到请求为止。

### 故障注入

在同一环境下再执行 `node target/ts-runtime/test/runtime-pool-native.mjs --qwen --faults`，单独跑 37 次 Codex 请求。保持一个长请求的响应流打开，依次完成 33 个短会话。测试代理将真实 app-server 的首次成功退订响应替换为错误，检查下一次请求改走新进程，旧进程仍能正常交付长请求且只有一个终态。最后让一个会话在收到文本片段后卡在事件持久化，验证其关闭超时，同进程的另一个会话能完成，进程名额最终释放。

CI 去掉 `--qwen` 使用本地固定响应，并用 `node target/ts-runtime/test/codex-pool-retire.mjs` 单独注入退订报错、无响应和积压。模型验收和 CI 可以分别复现。

## 验证 100 个并发会话

在 Linux 上完成前面的构建和安装后，运行以下两个独立检查。均不调用付费模型。

```bash
node target/ts-runtime/test/runtime-pool-load.mjs
node target/ts-runtime/test/codex-pool-load.mjs
```

第一项使用真实 Rust worker 和模拟 DSH 协议进程。4 个 worker 各承载 25 个会话，等 100 条流都收到首段输出后再取消或结束。队列上限为 24，检查排队取消、超额拒绝、20 条运行中取消和容量回填。故意结束一个引擎进程后，该进程上的 25 个请求会失败或中断，另外 75 个请求应能独立完成。测试方为受影响的会话发起**新请求**。应用对已有工具副作用需先核对，不能盲目重试。最后核对事件归属、终态、进程号和池计数。

第二项启动真实 Codex app-server。待 100 个独立会话同时请求本机 Responses 服务，取消其中 10 个，再逆序发送其余 90 个会话各自的响应。检查无串话、无重复终态、取消后无交付、退出清理已确认。测试环境的 100 并发是显式配置值，生产容量还取决于模型限流、工具成本、数据库和进程资源。

## 可选的付费 Responses 验收

先在受信环境中为本次测试进程注入 `KERNEL_RESPONSES_KEY`，设置 `KERNEL_RESPONSES_URL` 为获授权的完整 HTTPS Responses 端点，设置 `KERNEL_MODEL` 为服务实际返回的模型 ID。请使用隔离的测试账号，确认允许最多 32 次计费请求。不要把密钥写进仓库、命令行参数或引擎配置。

```bash
node target/ts-runtime/test/runtime-pool-native.mjs --responses
```

该模式使用随机编号和真实引擎。中继校验引擎发送的历史，提取合成首轮问答和当前问题，发送给指定的 Responses 服务。它不向上游转发系统提示、工具、工作区内容或引擎凭据。每次都检查模型名、输出用量与返回文本。Codex 和 DSH 接收 Responses 事件，Claude Code 使用仅处理文本的本地 Messages 转换。此检查不验证第三方原生 Messages 端点、工具协议或供应商的取消计费。

取消测试在首个非空文本片段后暂停向引擎交付，继续读取上游至获得用量回执，然后由 Host 取消本地会话。运行时和普通 CI 均不会自动启用这些付费请求。
