# 在 Rust 和 Node 宿主编排多个 Agent

## 直接使用 Rust

[两步恢复示例](../examples/workflow-recovery.rs)直接调用 `agent_kernel::policy::workflow`。用 `Plan::compile` 编译依赖，创建 `Execution`，循环调用 `poll`。宿主在收到 `Action::Save` 后按期望版本原子保存，再用 `acknowledge` 告知结果。只有收到 `Action::Run` 才执行外部操作。恢复时的 `Action::Reconcile` 只查询同一个操作的回执。

```sh
cargo run --locked --example workflow-recovery
```

示例模拟第一步已执行、回执丢失的情况。两步各执行一次，恢复时查询一次回执。产品应把示例中的内存快照换成持久存储，为租户、工作流和版本分配稳定的操作标识，并在恢复前隔离旧写者。

## 使用 Node 客户端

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

- 为每次业务请求生成唯一的 `id`，并按租户隔离。用 `version` 绑定不可变的输入、策略和计划版本。默认计划中，步骤的 `operationId` 是工作流 ID、版本和步骤 ID 组成的 JSON 数组的 SHA-256 十六进制摘要。用它关联宿主执行记录、外部幂等键与回执。它不授予访问权限。
- `makeExecution` 应返回宿主已授权并登记的执行参数。独立步骤使用独立的执行身份和新建的 client。并发修改文件时由宿主隔离写入目录或串行调度。`clientOptions` 提供可信的二进制、配置和 [commitEvent 事务](integration.md)，宿主仍负责转发审批和工具调用。
- `runWorkflowWorker` 接管该 client 的关闭。只有执行身份匹配、终态事件已提交并确认、清理已确认且 client 关闭成功时，才接受对应的完成、失败或取消结果。中断和通信异常按 `unconfirmed` 处理。调用前信号已取消时跳过启动并关闭 client。
- `dependencies` 按 `dependsOn` 顺序给出上游的 `id`、`operationId` 和可选 `resultRef`。新版计划另提供依赖的 `status`。结果引用应指向可授权读取的不可变版本。汇总步骤取回正文前必须重新检查权限。

## 保存和恢复

Rust 负责计划展开、依赖顺序、条件、审批、预算、快照版本与恢复，并在收到写入成功的回执后才允许派发。Node 按已有规范计算计划摘要与操作 ID，驱动计时器、取消信号和宿主的原子写入及执行回调。原 JS 版本的 v1、v2 快照可原样恢复。升级时保留工作流 ID、版本、计划与已有回执。预算耗尽时仍先查询已扣费但未确认的操作，再取消超预算的待执行步骤。对账不会重新运行原步骤，也不会再次扣除预算。

`handle.snapshot()` 返回不可变的最后一次已提交视图。版本号 `revision` 从 1 起逐次增加。首次提交前返回的 0 号视图只能用于展示。每次启动一批任务前，调度器先等 `save(next, expectedRevision)` 完成，确保已写入这些任务的 `running` 状态。快照按拓扑顺序保存，恢复时保留原始定义及依赖顺序。

1. 以租户和工作流 ID 为键进行原子条件写入。期望版本为 0 时仅允许首次插入。其余写入需匹配存储中的版本和当前宿主租约。成功提交后返回 `true` 或正常返回空值，冲突时返回 `false` 或抛错。写入失败时 `completion` 拒绝，调度器停止派发并通知在途任务取消。宿主重新读取存储，不能假定最后一次写入一定失败。
2. 恢复前先隔离旧进程并阻止旧租约继续提交。用可信存储里的最新快照作为 `resume`。校验会拒绝身份、依赖、操作键和状态不一致的快照。内容真实性与回滚保护依赖宿主存储。
3. 遗留的 `running` 一律转入 `unconfirmed`，包括刚写入快照却未能发起调用的场景。若提供 `reconcile`，每次恢复仅对每个不确定步骤查询一次。此回调只查询已存在的结果，严禁重新派发。无法确认时继续返回 `unconfirmed`，保留给后续对账或人工处理。
4. 默认仅在全部依赖成功后调度后继。失败、取消或结果不确定会逐级阻断后继，独立分支继续。恢复时确认上游已经成功，可解除相应阻断。已完成步骤不会再次运行。工作流快照无法独自保证外部副作用恰好执行一次，外部服务和工具应共同实施幂等控制。

## 导入、审批与条件分支

默认计划版本为 1，步骤仅接受 `id`、`dependsOn`。版本 2 在调用时显式传 `planVersion: 2`。两个版本都在首次调用 `save`、`run`、`reconcile` 之前校验整张图。未知配置、步骤或条件字段触发同步 `TypeError`，例如外部图的 `condition: false`、`approvalRequired: true` 会被拒绝。只从导入数据读取白名单内的计划字段。函数、恢复快照和审批决定必须来自可信宿主。

下面的例子使用同一个租户内的独占租约。先并行读取两个结果，等负责人批准后再执行评审。成功后顺序检查两次并汇总，明确失败时仅运行报告分支。宿主提供的 `run` 负责在每次调用前复核实时权限，并按操作键保存外部回执。

```js
function advance({ id, store, run, resume, approvalDecision }) {
  return createWorkflow({
    id, version: "review-p1", planVersion: 2, maxSteps: 6, maxCost: 10,
    steps: [
      { id: "api", cost: 1 }, { id: "docs", cost: 1 },
      { id: "review", dependsOn: ["api", "docs"], approval: "manual", cost: 3 },
      { id: "check", dependsOn: ["review"], repeat: 2, cost: 1,
        when: { stepId: "review", outcome: "succeeded" } },
      { id: "report", dependsOn: ["review"], cost: 1,
        when: { stepId: "review", outcome: "failed" } },
      { id: "summary", dependsOn: ["check"], cost: 3 },
    ],
    resume, approvalDecision, run,
    save: (next, expected) => store.compareAndSet(id, expected, next),
    reconcile: async ({ operationId }) =>
      await store.confirmedReceipt(operationId) ?? { status: "unconfirmed" },
  });
}

// 首次启动，或仅查询已有回执并推进已获授权的步骤。
const paused = await advance({ id, store, run, resume: await store.load(id) }).completion;
const gate = paused.steps.find(step => step.approval === "pending");
if (gate) {
  // 保存审批请求与当时的工作流版本、操作键和快照修订号的绑定，释放租约。
  await store.requestReview(id, paused.version, gate.operationId, paused.revision);
}

// 另一次请求中重新取得租约，由宿主核实身份、权限、请求归属及审批结果。
async function onDecision({ id, store, run, authorizedReply }) {
  const { operationId, revision, decision } = authorizedReply;
  return advance({
    id, store, run, resume: await store.load(id),
    approvalDecision: { operationId, revision, decision },
  }).completion;
}
```

- **等待与恢复**　调度器继续运行其他独立步骤。没有可继续的任务后，`completion` 返回已提交快照。待批步骤同时为 `status: "pending"`、`approval: "pending"`，整体仍是 `running`。未给决定就重新打开，受保护的操作仍不会派发。要撤销已暂停的工作流，重新创建句柄后立即调用 `cancel()`。
- **审批回执**　每次只处理一项。以提交审批时看到的 `revision` 和 `operationId` 回传 `"approve"` 或 `"deny"`，不要把旧答复改写成最新版本。若有遗留的运行中步骤，先不带决定恢复并完成对账。过期、错配或重复决定会被拒绝，同时提交时由原子条件写入选出唯一胜者。批准和 `running` 同一次提交，拒绝记为 `approval: "denied"` 及 `cancelled`，两者都保留 `decisionRevision`。拒绝不触发失败分支。审批者身份及对授权依据的审计由宿主保管。
- **条件与循环**　`when.stepId` 必须是直接依赖。只在已确认的 `succeeded` 或 `failed` 与 `when.outcome` 匹配且其他依赖成功时执行。相反结果使该分支及下游标为 `skipped`，不确定或取消会阻断两条路径。失败报告执行成功仍保留原始失败。支持固定次数的串行重复，`repeat` 为包含首次的正整数。前几次的 ID 依次加 `#1`、`#2`，最后一次使用原 ID。后一次额外依赖前一次，外部节点只能引用原 ID。每次有独立操作键及审批，回调可用 `sourceId` 和从 1 起的 `iteration` 区分。展开后的节点与边仍受整图限制，ID 冲突会被拒绝。
- **预算**　`maxSteps` 限制获准派发的次数，`maxCost` 限制各次派发预留的 `cost` 总量，包含未确认结果。使用费用上限时每步都需声明整数单位的预留值。宿主负责确保实际消耗不超过预留值。到达无法支付的可执行节点后停止新派发，等在途步骤结束，剩余步骤取消。绝对时间 `deadlineMs` 采用 Unix 毫秒，过期后通知在途任务取消。以上数值须为非负安全整数。快照用 `stopReason` 区分 `step-limit`、`cost-limit`、`deadline`。等待审批期间没有常驻计时器，宿主应按时重新打开工作流检查期限。
- **版本绑定**　快照保留 `schemaVersion: 1`。新版另存 `planVersion: 2` 和 `planHash`。哈希覆盖工作流 ID、版本、展开图、审批要求、条件、预算和期限，每个操作键绑定该哈希及展开后的步骤 ID。宿主须在 `version` 中固定输入、模型、工具版本与策略依据，恢复时传回相同计划。哈希能检出计划变化，不能认证快照来源或替代权限检查。将新版快照交给支持 `skipped` 和审批状态的 UI Kit 工作流适配器。

## 取消与边界

`handle.cancel()` 可以重复调用，立即停止新派发，并通过 `AbortSignal` 通知活动回调。待调度步骤标记为 `cancelled`。等待 `handle.completion` 获取最终快照。取消请求在包含 `cancelled: true` 的快照写入后可恢复，若业务需要先确认接单，应由宿主持久化请求后再调用取消。已提交的成功结果保留。

回调抛错、回执无效，或收到取消信号后超过 `cancelTimeoutMs`（默认 30 秒）仍未返回时，步骤进入 `unconfirmed`。迟到结果不会覆盖快照。超时无法强制终止任意业务代码。宿主应为存储调用和正常执行分别设置期限。工作流最终结果优先报告不确定，其次是失败、取消、成功。步骤失败通过快照报告，存储异常通过 Promise 拒绝报告。

计划限制为 1 至 512 个步骤、最多 8192 条边，拒绝重复步骤、重复依赖、未知依赖和环。并发上限默认 4，可设 1 至 64，按单个工作流计算，包含恢复查询。多个工作流共享的配额和后台进程生命周期由宿主管理。标识符、版本和结果引用必须为非空字符串，最长 512 个 UTF-16 代码单元。
