# 从空白应用接入 Kernel

首个应用需要一个后端入口和一处保存会话、执行与事件的存储。按应用需要注册工具。宿主可以使用 Node、Rust、Go 或其他可驱动子进程的语言。前端可以独立选择 Agent UI Kit。[可运行的 Node 与 SQLite 示例](../examples/run.mjs)演示如何启动 worker、持久化事件并等待结束。

## 接收用户输入

以“告诉我项目规范有哪些要求”为例。宿主先校验用户对工作区的读取权限，按 `clientRequestId` 认领本次操作。在同一事务中保存原始输入、策略、逻辑会话、Run 和代次。面向浏览器返回已接单的 Run ID，然后由执行宿主启动 worker。后台执行的存活与浏览器连接彼此独立。

```json
{"jsonrpc":"2.0","id":"h:start","method":"run.start","params":{"executionId":"exec-1","epoch":"e-1","sessionId":"s-1","runId":"r-1","backend":"codex","workspaceRef":"workspace:demo","policyRef":"policy:read-demo","input":"请读取说明文件并总结。","requiredCapabilities":["approval"],"tools":[{"name":"read_note","transport":"callback"}]}}
```

上例假设宿主注册了名为 `read_note` 的只读工具并选择了支持审批和回调的引擎配置。若必要能力缺失，返回结构化错误。生产宿主将 policyRef 和工作区绑定到可信服务端配置；凭据在进程启动时按执行注入，事件日志只包含引用。

## 接线顺序

以下为宿主算法伪代码。`project` 负责通用事实到 UI 的映射；宿主补充业务事实。订阅、反向 RPC 处理和退出监听应先于产生输出的调用就绪。

```text
worker = spawn(approved_binary, ["serve", "--stdio"], scoped_environment)
client = connect(worker)
client.onToolInvoke = authorize_and_execute_once
client.onEvent = ordered_queue(execution_id, persist_then_ack)
client.onExit = reconcile_process_and_pending_calls
await client.initialize([1], required_features)
await client.start(saved_envelope)
```

```text
persist_then_ack(event):
    validate identity, scope and owner
    stage future sequence numbers in a bounded buffer
    for each now-contiguous event:
        begin transaction
        insert source key and payload digest, or verify identical duplicate
        if first observation:
            persist runtime fact and update pending requests
            project permitted public changes, assign UI IDs and session sequence
            write durable outbox rows and advance contiguous runtime cursor
        commit
    acknowledge the committed contiguous prefix
```

若事务已经提交而 ACK 丢失，重复事件经过来源键检查可以再次确认。前端消费宿主的 outbox，可以通过 SSE、WebSocket 或分页 HTTP 获取。授权过滤、排序顺序和当前连接游标由宿主负责。

## 从交互返回引擎

1. 宿主保存 `approval.requested` 并为客户端发布可操作卡片。浏览器只拿到允许显示的摘要和获准选项。
2. 浏览器把 `requestId, optionId, clientRequestId` 送给业务服务。服务端从登录身份及持久 Run 解析 executionId 和 epoch，验证仍 pending。
3. 对应 worker 接收 `approval.resolve`，关联到原生请求。宿主依据 `approval.resolved` 投影为已处理，工具从实际执行的路径返回结果。
4. 取消请求使用同一身份检查。收到 `run.closed` 后宿主记录 outcome、cleanup 和最后序号；如果后台任务仍存在，继续用 taskId 更新该任务。

## 文本、文件、计划如何进入 UI

| 事实来源 | 宿主处理 | 公开结果 |
| --- | --- | --- |
| 引擎发送半句文本和最终文本 | 将原生 item 绑定为稳定 messageId | 一条消息逐步增长，最终全文覆盖 |
| 两次同名调用 | 为两个原生调用保留独立 callId | 两张工具卡，权限仅绑定对应调用 |
| 引擎更新计划 | 保留 activityId 和 revision | 同一张计划卡刷新 |
| 业务工具保存文件 | 校验可访问的内容版本与引用 | `artifact.saved` |
| 宿主将工作放入后台队列 | 在事务内创建任务、保存原会话与来源消息关联 | `task.linked`，后续 `task.updated` |

调试时可以先使用 [示例传输记录](examples/host-trace.jsonl) 熟悉一次完整交换。示例里的 `read_note` 是合成工具，实际接入任意领域工具时协议不变。
