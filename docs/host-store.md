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

多个服务实例共享数据库时使用 PostgreSQL。服务端安装 `pg`，通过服务端配置指定数据库。连接池由应用管理。首次连接会在当前 schema 下创建 `ak_host_v1_*` 表和索引，需有相应权限。建议为每个产品配置独立、受信任的 schema。如需隔离开发、测试和线上环境，应分别配置连接。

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
| `finish` | 一次事务内记录终态、释放租约并把仍为 `pending` 的工具操作置为 `unknown`。成功完成且提供有效绑定时保存原生会话 ID，其他情况清空该绑定。 |
| `history` | `after` 为已消费的公开序号，初始值 0。每页默认 500 条，上限 10,000 条。返回本页末尾 `cursor`、本次快照最高序号 `latest` 和当前租约 `active`。游标超过已知范围会返回 `BAD_CURSOR`。 |
| `heartbeat` 和 `recover` | 新执行和每次提交会更新租约时间。宿主定期续租，启动和运行中都可回收超时租约。失联的执行标记为 `interrupted` 并追加一次中断事件。过期持有者后续写入会遇到 `STALE_LEASE`。 |

服务端的 `store.history` 和 `store.sessions` 返回内部租约。浏览器应使用宿主封装的公开接口。错误处理时，先按账号和会话重新加载，再从已处理的公开游标续读。游标只在所属会话内有效。不要将引擎原始序号用作页面游标，一条事实可产生零个或多个公开事件。

进程意外退出后，已提交的事件可以重放。运行时的内存回调、原生进程和未完成审批不会通过读库自动复活。多实例需保持时钟同步，租约有效期要覆盖正常的数据库延迟和调度抖动。执行中的停止和审批请求应路由到持有该执行的实例。

## 工具回执和故障核对

宿主以执行身份和 `operationId` 记录工具操作。在 `claimTool` 成功提交后才执行工具，再用 `settleTool` 保存结果。调用方应只在 `claimed === true` 时执行副作用。相同工具、相同输入的重复请求返回旧记录。同一操作号更改工具或参数会触发冲突。不同执行可以使用相同的 `callId`。

发生超时、断电或回执丢失时，工具可能已经完成。先用 `toolReceipt(lease, operationId)` 查账。对 `unknown` 应通过目标系统的事务记录或外部幂等键独立核验。核验明确后才调用 `reconcileTool(lease, operationId, status, result)`，使用 `createToolHandler` 时传入与工具原始返回格式相同的完整结果对象，例如 `{status:"succeeded",output:{receiptId}}`。其中 `status` 可为 `succeeded`、`failed` 或 `denied`。无法核实则保留 `unknown`。跨执行重试同一笔业务时，目标系统仍须检查稳定的业务幂等键。

历史、用户消息、标题、原生会话 ID 和工具结果均可能包含敏感内容。原始运行事件和工具入参在账本中只留摘要。应用需在投影和工具返回时筛选字段，配置存储权限、备份和保留策略。直接调用存储接口时，传入普通 JSON，省略未设置的字段。账号、会话和客户端请求 ID 应使用非空、无 NUL、最多 512 UTF-8 字节的字符串。

## 本地验收

在 Kernel 仓库根目录运行 `node --test test/host-store.test.mjs`。默认使用临时 SQLite 文件，覆盖同时接单、重复操作、内容冲突、事务中止和确认前强制退出。

可选设置 `AGENT_HOST_TEST_PG_URL` 为专用测试库的连接字符串，并让 Node 可导入 `pg`。如果驱动安装在其他项目，指定 `AGENT_HOST_TEST_PG_MODULE` 为可信驱动的 ESM 入口绝对路径。重新运行同一命令，每组 PostgreSQL 用例将创建独立的随机 schema，结束后删除。
