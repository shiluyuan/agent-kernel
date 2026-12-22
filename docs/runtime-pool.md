# 多会话进程复用

main 源码预览使用 Rust Worker 和 Node Client 0.8.0-rc.1、Host 0.6.0-rc.1。三个组件需配套使用。稳定版 v0.7.0 没有这套池协议。

**进程复用**减少每轮启动引擎的开销。**原生续接**让同一会话在取消、空闲回收或重启后继续使用引擎历史。两者可以独立启用。默认不传 `runtimePool`，每轮仍启动独立 worker。请先阅读[旧会话迁移与取消恢复](host-native-resume.md)。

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
npm ci --prefix bridges/sdk-node
npm ci --prefix bridges/codex-cli --ignore-scripts --no-audit --no-fund
export KERNEL_BIN="$PWD/target/release/agent-kernel"
node test/runtime-pool-native.mjs
```

最后一行使用真实引擎和本地固定响应，无需模型密钥。下面给出服务端工厂。把它放在仓库根目录，应用启动时创建一次。接入安装包时，改用对应版本的包名导入。

```js
import { createRuntimePool, createKernelClient } from "./bindings/node/index.mjs"
import { createAgentHost, openSqliteStore } from "./bindings/host/index.mjs"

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

由应用认证用户并实现 `authorizeRoute`，只返回授权的配置路径、环境白名单、工作区、模型、策略与账号版本。引擎的历史目录应按账号隔离并持久化。部署时使用不可变的配置与二进制路径。切换权限、账号或外部配置时更新 `resumeRevision`。不要让浏览器提交环境变量、运行时归属、原生 ID 或重置标记。

- Host 自动填写运行时归属和执行配置。同一会话只允许一个活动执行。重复提交同一个请求 ID 返回原回执。直接提交另一轮会得到 `BUSY`。要排队时用[工作区服务](workspace-service.md)。
- 直接调用 `createKernelClient` 时，可信服务端必须传 `runtimeOwnerId` 和包含 `sessionId` 的 `runtimeSpec`，按需传 `runtimeActorId`、`runtimeRevision`、`runtimeSignal`。业务方负责核实原生 ID 归属，必须在 finally 中关闭每个客户端。直接调用不会自动获得 Host 的持久化保护。
- 池按所有者、操作者、版本、路径、配置文件、进程环境与执行参数分组。Rust 再次核对解析后的工作区、策略、模型和工具等。共享进程无法隔离同一目录内的文件修改。需隔离写入时，请使用独立工作区或 worktree。
- 需要精确撤销消息、重建历史或使用工作区上下文时，关闭 `resume`。进程仍可复用。没有可验证来源的旧原生 ID 需新建会话或由服务端执行一次明确重置，详见[迁移步骤](host-native-resume.md)。

## 配额、故障和关闭

| 参数 | 默认值 | 作用 |
| --- | --- | --- |
| `maxWorkers` | 8 | 池内 Rust worker 数上限，包含空闲、正在退出和短进程。引擎子进程另计 |
| `maxActive` / `maxPerOwner` | 8 / 跟随 maxActive | 全池和单个所有者同时占用的客户端数。上例将单个所有者限为 4 |
| `maxPerRuntime` | 4 | 单个共享 worker 的并行通道数，最多 32。`session` 固定为 1 |
| `maxPending` / `waitMs` | 64 / 15000 | 等待容量的请求数与最长等待毫秒数。0 个等待位表示只接受可立即启动的请求 |
| `idleMs` / `maxUses` | 60000 / 256 | 空闲多久回收及一个 worker 最多接待的客户端数 |

这些限额针对一个池。多实例部署需另行协调全局配额，保证同一原生会话返回持有它的实例，迁移前排空原实例。数据库租约约束活动执行，空闲的 DSH 进程仍可能持有写锁。池内同一会话优先返回原 worker。分组发生变化时，先停止旧 worker 接单，等待其他会话结束并确认进程退出。

`stats()` 返回活动数、等待数、worker 数、累计启动和复用次数、关闭状态以及各 worker 的引擎、模式、活动数、使用次数与退役状态。直接客户端等待超时或队列满返回 `RUNTIME_BUSY`，等待中取消返回 `RUNTIME_CANCELLED`，池关闭返回 `RUNTIME_CLOSED`。Host 异步接单，业务端应查看执行终态。

`run.closed.cleanup = confirmed` 在池内表示本次执行已释放。其他会话仍可使用同一物理进程，不能根据 `runtime.process_bound.pid` 直接杀进程。取消不会回滚引擎已经写入的片段或撤销已执行的工具。释放无法确认时，停止分配该 worker，在其他通道排空后回收。共享引擎崩溃可能影响其上所有会话，系统不会自动重发输入。空闲时下级 SDK 进程意外退出可能在下次使用时才被发现。

关闭服务前先停止接单，等待在途工作完成或主动取消。最后调用 `runtimePool.close()` 停止分配、拒绝等待项并等待现有客户端关闭。多个 Host 共用一个池时，由应用在最后一个 Host 关闭后释放它。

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
node test/runtime-pool-native.mjs --qwen
```

每个引擎跑两个会话、五轮输入。依次检查首轮不同编号、复用追问、取消 A 并完成 B、继续追问、彻底关闭池后重建并追问。每一轮重开 Host 和 SQLite。检查两条请求同时到达、当前轮标记、历史编号、原生 ID、进程复用、唯一终态与清理状态。

三组共 30 次提交。27 次需要模型实际生成，另 3 次在请求到达后、推理开始前取消。测试网关只从引擎发来的历史中提取合成用户语句，每次创建空白推理上下文。两个请求并发到达后，CPU 依次生成答案。协议模型名只作路由兼容。该测试覆盖会话隔离和续接，不衡量云端模型质量、并行推理吞吐或付费供应商兼容性。`requestMs` 从提交计到本地网关收到请求为止。
