# Rust 常驻运行时

适用于同一可信账号、相同配置和稳定网关下的多轮会话。一个服务读取一次配置，Rust 负责选择引擎进程、并发准入、等待、取消、空闲回收与退出确认。默认的 `serve` 和 `serve --pool` 仍可用。新接口需要同一份源码构建的 Worker 和客户端。

## 安全边界

- 一个进程只服务一个可信身份、凭据版本和权限域。调用方先认证和授权，控制配置文件、环境、工作区、原生会话 ID 及可执行文件。禁止向浏览器开放 stdio。轮换账号、配置文件、权限或凭据前停止新请求并排空旧服务。不要把一次性网关、不同用户的 HOME 或可写临时工作树复用到下一轮。
- Codex 和 DSH 可以在相同的已解析执行配置下共享进程。Claude 按逻辑会话独占。ACP、自定义 bridge、扩展注册表、逐轮 MCP relay 和 DSH 临时 steering 使用独立进程。单独的进程不能替代宿主的文件系统沙箱。
- 逻辑会话同时只允许一个执行。换路由时旧进程先停止接收新会话，等待已有同伴完成并确认退出。复用进程不会自动恢复历史，原生续接仍需可信宿主提供绑定的 nativeSessionId。切换引擎需使用可移植历史。
- `run.start` 的接受回执表示已建立本轮执行。开始等待时仍能取消。引擎真正启动后才有 `runtime.process_bound`。等待超时或超过上限会产生失败的 `run.closed`，不会伪造工作活动。宿主仍须先持久化再 ACK。

## 启动与接入

从同一提交构建。Rust 可执行文件和原生 Codex app-server 通过 stdio 通信，无需 Node 代理。DSH 和 Claude 的现成适配器依赖 Node 及相应 SDK。

```bash
cargo build --locked --release
target/release/agent-kernel server --stdio --config /srv/agent/kernel.json \
  --max-workers 4 --max-idle-workers 2 --max-active 8 --capacity 4 --max-pending 24 \
  --wait-ms 10000 --idle-ms 30000 --max-uses 128 --idle-rss-mib 512
```

配置沿用[后端配置](backends.md)。这是由宿主通过管道管理的本机进程，不监听网络端口。Rust 嵌入方可传入异步读写流和关闭信号，调用 `agent_kernel::server::serve_until(config, input, output, stopping, limits)`。进程宿主在 Linux 启动时调用 `agent_kernel::process::subreaper()`。如果宿主已有自己的子进程回收策略，推荐使用独立的 stdio 服务。

每个逻辑客户端占一个 UUID 通道，外层沿用[复用协议](runtime-pool.md)，内部为完整的 [v1 JSON-RPC](host-protocol.md)。首帧如下。

```json
{"channel":"f1cdd161-2d39-4ced-912e-295085485997","frame":{"jsonrpc":"2.0","id":"h:1","method":"kernel.initialize","params":{"versions":[1],"requiredFeatures":["durable-ack"]}}}
```

后续命令和回复均保留外壳及同一通道 ID。每通道独立的请求号、运行身份、序号和 ACK，含外壳的物理帧上限为 2 MiB（不含换行）。按顺序提交事件后发送 `events.ack`，等待唯一的 `run.closed`，发送 `kernel.shutdown`，收到关闭回执后丢弃该通道。物理服务收到 EOF 或 SIGTERM 会取消未完成任务并清理子进程。

### Node 宿主

服务实例固定配置路径，在首次创建客户端时启动 Rust 进程。配置文件自创建服务起必须保持不可变，不能被工具、终端或客户端改写。仅显式传入的环境变量可供 worker 继承。下面的 `commitEvent` 由宿主提供，必须在记录持久化后才返回。宿主为每轮生成新的 executionId、runId、epoch，提供已授权的执行参数。

```js
import { createKernelServer } from "./bindings/node/dist/index.mjs";

export function openRuntime(binary, config) {
  const server = createKernelServer({
    binary, config, env: { PATH: process.env.PATH },
    maxWorkers: 4, maxIdleWorkers: 2, maxActive: 8, maxPerRuntime: 4,
    maxPending: 24, idleMs: 30_000, idleRssMiB: 512,
  });
  return {
    async execute(spec, commitEvent, invokeTool) {
      const client = await server.createClient({ commitEvent, invokeTool });
      try {
        await client.start(spec);
        const end = await client.completion;
        if (end.data.outcome !== "succeeded" || end.data.cleanup !== "confirmed")
          throw Error(end.data.reason ?? end.data.outcome);
        return end;
      } finally {
        await client.close();
      }
    },
    stats: () => server.stats(),
    close: () => server.close(),
  };
}
```

需要审批或追问时，通过同一 client 的 `resolveApproval` 和 `answer` 回传宿主决定。关闭单个 client 只影响其自身通道。停止服务时先停止新请求，关闭所有 client，再等待 `server.close()`。进程异常退出导致未确认的结果应由宿主核对，禁止自动重放有副作用的工具。

## 调度选项

引擎调度的数值范围、默认值和命令行参数统一定义在 [Rust Limits](../src/server/limits.rs)。`createKernelServer` 和 `createRuntimePool` 共用生成的数值规则，在启动进程前同步拒绝越界选项。Rust 仍独立校验最终配置。修改限制后运行 `node target/ts-runtime/scripts/generate-protocol.mjs` 更新 SDK，使用 `--check` 检查生成物是否一致。

`createKernelServer` 适合配置、凭据和权限域固定的部署。需要跨所有者配额、逐次选择配置路径或按引擎指定复用模式时，沿用 [Node Runtime Pool](runtime-pool.md)。`maxPerOwner` 仅为 Node 池选项，`maxIdleWorkers` 和 `idleRssMiB` 仅由 Rust 常驻服务处理。

| Rust 参数 | Node 参数 | 默认值 | 作用 |
| --- | --- | ---: | --- |
| `--max-workers` | `maxWorkers` | 8 | 同一 Rust 服务管理的引擎进程组数，等待退出也计入 |
| `--max-idle-workers` | `maxIdleWorkers` | 同 maxWorkers | 空闲时最多保留的引擎组数，取值 0 到 maxWorkers |
| `--max-active` | `maxActive` | 8 | 所有引擎同时执行的总数 |
| `--capacity` | `maxPerRuntime` | 4 | 单个共享进程并发数，最大 32 |
| `--max-pending` | `maxPending` | 64 | 等待中的执行上限，0 表示满载即拒绝 |
| `--wait-ms` | `waitMs` | 15000 | 等待准入时限，计入配置的总执行时限 |
| `--max-uses` | `maxUses` | 256 | 一组引擎累计准入次数上限 |
| `--idle-ms` | `idleMs` | 60000 | 最后一次执行结束到空闲回收的毫秒数 |
| `--idle-rss-mib` | `idleRssMiB` | 0 | 空闲引擎进程树合计的 RSS 软限额，0 关闭采样 |
| `--session-only` | `sessionOnly` | false | 禁止跨会话复用，仍可同会话跨轮复用 |

配置相同且有空位的执行按到达顺序准入。等待某个会话或旧写入句柄的请求不会占住其他可用引擎。等待队列满时原因是 `backpressure`，等待超时是 `runtime admission timeout`。逻辑连接上限为 maxActive + maxPending + 8，额外通道可用于目录查询和短暂收尾。未启动或未关闭的客户端也会占用连接。

### 读取准入状态

`await server.stats()` 返回最近一次 Rust 调度完成后的数值快照。未启动时查询返回零值，不会启动进程。查询不占执行名额，不向会话发送事件。服务排空期间仍有通道时可继续查询，关闭完成后返回 `RUNTIME_CLOSED`。并发读取共用一次查询，每个调用获得独立副本。旧服务忽略查询时，5 秒后返回 `RUNTIME_STATS_TIMEOUT`。

| 字段 | 含义 |
| --- | --- |
| `active` / `pending` | 已获准的执行数和等待中的执行数，不包括仅建立连接的客户端 |
| `workers` / `idle` / `retiring` | 引擎槽位总数、可复用的空闲数、退役中数量。只有进程退出后才释放槽位 |
| `draining` | 调度器是否已停止接单并进入排空 |
| `queue` | 与[多账号池](runtime-pool.md#配额故障和关闭)相同的已结束等待次数、累计和最大耗时、超时和队满拒绝次数。不包含传输层提前拒绝 |

调用 `server.close()` 会拒绝新通道，通知调度器结束等待中的请求，允许已获得名额的执行继续。宿主仍须关闭所有客户端，`await server.close()` 会等待进程退出。直接使用外层协议时，发送 `{"channel":"<uuid>","drain":true}` 请求排空，服务会发送 `{"retire":true}` 通知。

查询统计时，用新的 UUID 发送 `{"channel":"<uuid>","stats":true}`，响应为 `{"channel":"<uuid>","stats":{...}}`。每个会话建立时，可在包含 `kernel.initialize` 的外层包中加入 `"reportAdmission":true`。本版 Node 服务已自动启用。队满、超时或服务排空时，`run.closed.data.admission` 提供 `reason`（`overflow`、`timeout` 或 `draining`）与实际 `waitMs`。兼容旧宿主的通道仍只返回原有 `data.reason`。等待位不足的换路由请求不会触发已有进程退役。

### 空闲资源回收

示例允许峰值运行 4 个引擎组，所有请求完成后最多保留 2 组。设置 `maxIdleWorkers: 0` 后，最后一个并发执行结束就会退役该组，Rust 服务保持可用。设置该项不需要访问 /proc 采样。Rust 嵌入方使用 `Limits { max_workers: 4, max_idle_workers: Some(2), ..Limits::default() }`，省略该字段时默认值 `None` 跟随 `max_workers`。

启用 `idleRssMiB` 后，Linux 会在引擎变为空闲时合并约 100 毫秒内的释放事件。后台线程每批只扫描一次 `/proc`，若仍有空闲引擎，约每 2 秒重新采样一次。测量会核对引擎 PID 和启动时刻，统计同组进程及仍可追踪的子孙进程，包括另建进程组的子进程。每个 PID 最多计一次。RSS 仍可能重复计算进程之间的共享页，采样期间退出、无法读取或脱离进程树的子进程也可能造成误差。

两种限额独立生效，超限时均优先退役最久未使用的空闲组。无法确认主进程身份的空闲组会保守退役。已复用引擎的旧样本会被忽略。采样只用于决定是否按原有退出流程退役，不会依据发现的 PID 发送信号。预算按单个 Rust 服务计算，不包含宿主及正在工作的引擎。机器级或跨服务硬上限需另外配置 cgroup。

## 复现测试

```bash
cargo test --locked --all-features
cargo build --locked --release
npm ci --prefix bridges/sdk-node
npm ci --prefix bridges/codex-cli --ignore-scripts
export KERNEL_BIN="$PWD/target/release/agent-kernel"
node --test target/ts-runtime/test/kernel-server.test.mjs target/ts-runtime/test/runtime-pool-frames.test.mjs target/ts-runtime/test/stdio-shutdown.test.mjs
KERNEL_SERVER_ROUNDS=12 node target/ts-runtime/test/server-native.mjs
```

最后一项启动真实引擎，使用本地 HTTP 固定响应。它先按同一原生会话测试普通客户端，再预热服务并测量后续各轮。统计从创建客户端到本地端点收到首个请求的中位数。最后让两个会话并发并逆序响应，核对历史与事件。可使用 KERNEL_CODEX_BIN 指向固定版本的原生二进制。

付费验证需单独配置 KERNEL_LIVE_CONFIG 和 KERNEL_MODEL，使用隔离的合成工作区、可信的临时模型代理及策略 default、工作区 project。启用 stream 和 native-resume 后执行 `node target/ts-runtime/test/live-server.mjs codex`，参数也可为 dsh 或 claude。可选 KERNEL_TRY_CALLBACK=1 要求配置 callback-tools 和 lookup 工具，输入为包含 word 字符串的对象。第二轮不重新提供随机标识或工具结果。详见[真实模型验收](luna-acceptance.md)。

### 2026-12-28 测量

同机 Linux x86_64 Release 构建，旧版为 `0b5749d`。空策略、无引擎启动、文件系统预热，交替启动 50 次独立进程。计时从创建进程到收到 `kernel.initialize` 响应。启动中位数由 7.73 ms 降至 4.07 ms，P95 由 13.58 ms 降至 8.25 ms。握手后 /proc 报告的 RSS 中位数由 10.18 MiB 降至 8.94 MiB，不包含模型引擎或宿主。RPC 校验器现在按实际方法按需编译。

以下同为本次构建，单个原生会话分别测 12 次续接。对照组为默认每次启动，服务组为常驻服务预热后复用，单位毫秒。Codex 使用 0.178.0 的原生二进制。

| 引擎 | 单次进程 p50 | 常驻服务 p50 |
| --- | ---: | ---: |
| Codex | 276.6 | 60.3 |
| DSH | 951.6 | 19.4 |
| Claude | 387.7 | 11.8 |

数值依赖运行环境与历史长度，未计入上游模型推理或公网传输，也不代表产品端到端耗时。常驻服务会保留空闲进程，低频部署需按内存和请求间隔调节回收参数。
