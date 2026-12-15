# 在 Node 宿主编排多个 Agent

`createWorkflow` 按有向无环图调度独立任务。宿主可以立刻返回工作流 ID，在后台等待 `completion`。一次工作流可以混合 Kernel 执行和普通业务步骤。每个步骤只读取直接依赖的结果引用，正文、凭据和审批信息留在宿主的授权存储里。

## 先并行评审，再汇总

下面的函数由后端调用。`store`、`makeExecution` 和 `clientOptions` 由宿主提供。调用前先取得本次工作流的独占执行权，加载最后一份已提交快照，首次运行时传入 `undefined`。

```js
import {
  createKernelClient, createWorkflow, runWorkflowWorker,
} from "@shiluyuan/agent-kernel-client";

function review({ id, resume, store, makeExecution, clientOptions }) {
  return createWorkflow({
    id, version: "review-v1", resume, concurrency: 2,
    steps: [
      { id: "api" },
      { id: "docs" },
      { id: "summary", dependsOn: ["api", "docs"] },
    ],
    save(next, expectedRevision) {
      return store.compareAndSet(id, expectedRevision, next);
    },
    async run({ id: step, operationId, dependencies, signal }) {
      const execution = await makeExecution(step, operationId, dependencies);
      if (signal.aborted) return { status: "cancelled" };
      const client = await createKernelClient(clientOptions(operationId));
      const receipt = await runWorkflowWorker(signal, client, execution);
      if (receipt.status !== "succeeded") return receipt;
      return { status: "succeeded", resultRef: await store.resultRef(operationId) };
    },
    async reconcile({ operationId }) {
      return await store.confirmedReceipt(operationId) ?? { status: "unconfirmed" };
    },
  });
}
```

- 为每次业务请求生成唯一的 `id`，并按租户隔离。用 `version` 绑定不可变的输入、策略和计划版本。步骤的 `operationId` 是工作流 ID、版本和步骤 ID 组成的 JSON 数组的 SHA-256 十六进制摘要。用它关联宿主执行记录、外部幂等键与回执。它不授予访问权限。
- `makeExecution` 应返回宿主已授权并登记的执行参数。独立步骤使用独立的执行身份和新建的 client。并发修改文件时由宿主隔离写入目录或串行调度。`clientOptions` 提供可信的二进制、配置和 [commitEvent 事务](integration.md)，宿主仍负责转发审批和工具调用。
- `runWorkflowWorker` 接管该 client 的关闭。只有执行身份匹配、终态事件已提交并确认、清理已确认且 client 关闭成功时，才接受对应的完成、失败或取消结果。中断和通信异常按 `unconfirmed` 处理。调用前信号已取消时跳过启动并关闭 client。
- `dependencies` 按 `dependsOn` 顺序给出上游的 `id`、`operationId` 和可选 `resultRef`。结果引用应指向可授权读取的不可变版本。汇总步骤取回正文前必须重新检查权限。

## 保存和恢复

`handle.snapshot()` 返回不可变的最后一次已提交视图。版本号 `revision` 从 1 起逐次增加。首次提交前返回的 0 号视图只能用于展示。每次启动一批任务前，调度器先等 `save(next, expectedRevision)` 完成，确保已写入这些任务的 `running` 状态。快照按拓扑顺序保存，恢复时保留原始定义及依赖顺序。

1. 以租户和工作流 ID 为键进行原子条件写入。期望版本为 0 时仅允许首次插入。其余写入需匹配存储中的版本和当前宿主租约。成功提交后返回 `true` 或正常返回空值，冲突时返回 `false` 或抛错。写入失败时 `completion` 拒绝，调度器停止派发并通知在途任务取消。宿主重新读取存储，不能假定最后一次写入一定失败。
2. 恢复前先隔离旧进程并阻止旧租约继续提交。用可信存储里的最新快照作为 `resume`。校验会拒绝身份、依赖、操作键和状态不一致的快照。内容真实性与回滚保护依赖宿主存储。
3. 遗留的 `running` 一律转入 `unconfirmed`，包括刚写入快照却未能发起调用的场景。若提供 `reconcile`，每次恢复仅对每个不确定步骤查询一次。此回调只查询已存在的结果，严禁重新派发。无法确认时继续返回 `unconfirmed`，保留给后续对账或人工处理。
4. 只有全部依赖成功才会调度后继。失败、取消或结果不确定会逐级阻断后继，独立分支继续。恢复时确认上游已经成功，可解除相应阻断。已完成步骤不会再次运行。工作流快照无法独自保证外部副作用恰好执行一次，外部服务和工具应共同实施幂等控制。

## 取消与边界

`handle.cancel()` 可以重复调用，立即停止新派发，并通过 `AbortSignal` 通知活动回调。待调度步骤标记为 `cancelled`。等待 `handle.completion` 获取最终快照。取消请求在包含 `cancelled: true` 的快照写入后可恢复，若业务需要先确认接单，应由宿主持久化请求后再调用取消。已提交的成功结果保留。

回调抛错、回执无效，或收到取消信号后超过 `cancelTimeoutMs`（默认 30 秒）仍未返回时，步骤进入 `unconfirmed`。迟到结果不会覆盖快照。超时无法强制终止任意业务代码。宿主应为存储调用和正常执行分别设置期限。工作流最终结果优先报告不确定，其次是失败、取消、成功。步骤失败通过快照报告，存储异常通过 Promise 拒绝报告。

计划限制为 1 至 512 个步骤、最多 8192 条边，拒绝重复步骤、重复依赖、未知依赖和环。并发上限默认 4，可设 1 至 64，按单个工作流计算，包含恢复查询。多个工作流共享的配额和后台进程生命周期由宿主管理。标识符、版本和结果引用必须为非空字符串，最长 512 个 UTF-16 代码单元。
