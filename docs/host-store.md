# 为主对话和侧栏保存会话

在 Node.js 24.9+ 服务端将同一个 `store` 交给 `createAgentHost`。主对话与侧栏共享账号和会话 ID，界面切换时继续使用同一游标。账号 ID 由登录态确定，每次加载历史、连接事件流和操作任务都要检查当前用户的权限。

## 选择存储

单机先使用 SQLite。将文件放在受保护、可持久化的本地目录中。省略文件名会打开内存库，进程退出后数据清空。

```js
import { openSqliteStore } from "@shiluyuan/agent-host";

const store = await openSqliteStore("./sessions.sqlite");
try {
  // 这里的用户 ID 仅用于本机演示。
  console.log(await store.sessions("demo"));
} finally {
  await store.close();
}
```

Rust 维护[事务内的查询计划](../src/decisions/storage.rs)和[核心表结构](../src/decisions/storage/core-schema.sql)，Node 驱动绑定数据并执行事务。查询通过固定名称、数据库类型和参数个数选取。不要把业务正文、凭据或任意 SQL 文本作为计划输入。目录中的可见会话 ID 仅绑定在数据库参数中，空列表拒绝所有会话。升级或回退时须匹配 Host 包和随包提供的 Wasm。

多个服务实例共享数据库时使用 PostgreSQL。工作区历史分页使用 PostgreSQL 12 起支持的 `NOT MATERIALIZED`，本轮验证使用 PostgreSQL 16。服务端安装 `pg`，通过服务端配置指定数据库。连接池由应用管理。首次连接会在当前 schema 下创建 `ak_host_v1_*` 表和索引，需有相应权限。建议为每个产品配置独立、受信任的 schema。如需隔离开发、测试和线上环境，应分别配置连接。

```js
import { Pool } from "pg";
import { openPostgresStore } from "@shiluyuan/agent-host";

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
try {
  const store = await openPostgresStore(pool);
  try {
    console.log(await store.sessions("demo"));
  } finally {
    await store.close();
  }
} finally {
  await pool.end();
}
```

实际服务退出时，先停止接单并等待 `host.close()`，然后关闭存储和连接池。SQLite 文件使用 WAL 和 FULL 同步模式，写事务在同一个 Node 线程内串行。PostgreSQL 用会话行锁排除并发写入，每页历史在同一个数据库快照中读取。

## 交给宿主的保证

| 操作 | 存储行为 |
| --- | --- |
| `begin` | 每个 `ownerId + sessionId` 最多一个活动执行。相同 `clientRequestId` 和输入复用原执行，不重复追加消息。请求 ID 相同但输入变化会返回 `CONFLICT`，其他新请求在执行中返回 `BUSY`。 |
| `commit` | 以会话、`executionId`、`epoch` 和 `runtimeSequence` 定位事实。按 JSON 键排序后计算 SHA-256。同键同内容返回 `false`，内容冲突返回 `CONFLICT`，跳号返回 `GAP`。摘要、公开投影和游标同一事务提交，提交后才可确认接收。收到 `run.closed` 时，Host SDK 在该事务中同时写入终态、释放租约及处理续接标识。 |
| `finish` | 一次事务内记录终态、释放租约并把仍为 `pending` 的工具操作置为 `unknown`。启用原生续接后，尚未下发输入就取消的执行可凭 `notStarted` 保留上次成功的绑定。已下发输入的执行需要通过 `commit` 提交清理已确认的终态才能安全续接。 |
| `history` | `after` 为已消费的公开序号，初始值 0。每页默认 500 条，上限 10,000 条。返回本页末尾 `cursor`、本次快照最高序号 `latest` 和当前租约 `active`。游标超过已知范围会返回 `BAD_CURSOR`。 |
| `heartbeat` 和 `recover` | 新执行和每次提交会更新租约时间。宿主定期续租，启动和运行中都可回收超时租约。失联的执行标记为 `interrupted` 并追加一次中断事件。过期持有者后续写入会遇到 `STALE_LEASE`。 |

服务端的 `store.history` 和 `store.sessions` 返回内部租约。浏览器应使用宿主封装的公开接口。错误处理时，先按账号和会话重新加载，再从已处理的公开游标续读。游标只在所属会话内有效。不要将引擎原始序号用作页面游标，一条事实可产生零个或多个公开事件。

进程意外退出后，已提交的事件可以重放。运行时的内存回调、原生进程和未完成审批不会通过读库自动复活。原生续接只认作用域匹配的成功绑定。已确认清理且工具结果明确时，取消或失败可保留之前的绑定。失联、租约超时或工具结果不明时，先核对副作用，再按[续接与迁移指南](host-native-resume.md)处理。执行中的停止和审批请求应路由到持有该执行的实例。

## 多实例的租约期限

创建 Host 时，`leaseMs` 默认 60000 毫秒，允许范围为 3000 至 86400000 毫秒。请预留正常的数据库延迟和调度抖动。内置存储在接单时保存本次执行的 `lease_ms`。新事件和心跳用数据库时间更新 `touched`，有效期随之顺延。重复接单不会更改期限。实例启动和定期清理时，使用每条活动租约自己的 `touched + lease_ms` 判断是否过期。例如，配置 3 秒的实例启动时，不会把另一个实例 5 秒前续过的 60 秒租约回收。

- 直接调用 `store.begin` 时可传 `leaseMs`。未指定期限的低层调用和旧记录沿用 `store.recover({ leaseMs })` 提供的相对期限。显式 `store.recover({ before })` 会强制按最后活跃时间回收，忽略租约期限，只在确认可以中断相应执行后使用。
- 从不含此列的版本升级时，先排空旧实例并备份存储。首次打开会在事务内添加可空列及活动租约的到期索引。PostgreSQL 迁移账号需有改表权限。既有记录保留，后续打开会跳过已完成的变更。旧版清理逻辑无法识别独立期限，回退前同样应先排空新实例。
- 自定义存储只有在支持接单时保存期限、心跳和提交续期、按各自期限回收之后，才应声明 `perLeaseExpiry: true`。未声明时 Host 保留原有调用方式。

## 工具回执和故障核对

宿主以执行身份和 `operationId` 记录工具操作。在 `claimTool` 成功提交后才执行工具，再用 `settleTool` 保存结果。调用方应只在 `claimed === true` 时执行副作用。相同工具、相同输入的重复请求返回旧记录。同一操作号更改工具或参数会触发冲突。不同执行可以使用相同的 `callId`。

发生超时、断电或回执丢失时，工具可能已经完成。先用 `toolReceipt(lease, operationId)` 查账。对 `unknown` 应通过目标系统的事务记录或外部幂等键独立核验。核验明确后才调用 `reconcileTool(lease, operationId, status, result)`，使用 `createToolHandler` 时传入与工具原始返回格式相同的完整结果对象，例如 `{status:"succeeded",output:{receiptId}}`。其中 `status` 可为 `succeeded`、`failed`、`denied` 或下游明确确认的 `cancelled`。仅收到中止信号或无法核实结果时保留 `unknown`。跨执行重试同一笔业务时，目标系统仍须检查稳定的业务幂等键。

历史、用户消息、标题、原生会话 ID 和工具结果均可能包含敏感内容。原始运行事件和工具入参在账本中只留摘要。应用需在投影和工具返回时筛选字段，配置存储权限、备份和保留策略。直接调用存储接口时，传入普通 JSON，省略未设置的字段。账号、会话和客户端请求 ID 应使用非空、无 NUL、最多 512 UTF-8 字节的字符串。

## 本地验收

在 Kernel 仓库根目录运行 `node --test target/ts-runtime/test/host-store.test.mjs target/ts-runtime/test/lease-deadline.test.mjs`。默认使用临时 SQLite 文件，覆盖不同期限的 Host 共享存储、旧表升级、并发回收、同时接单、重复操作、内容冲突、事务中止和确认前强制退出。

可选设置 `AGENT_HOST_TEST_PG_URL` 为专用测试库的连接字符串，并让 Node 可导入 `pg`。如果驱动安装在其他项目，指定 `AGENT_HOST_TEST_PG_MODULE` 为可信驱动的 ESM 入口绝对路径。重新运行同一命令，每组 PostgreSQL 用例将创建独立的随机 schema，结束后删除。
