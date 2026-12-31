# 在任务运行中追加步骤

Node 客户端 0.7.0 提供 `extendFrom`，配套使用 0.7.0 worker。适合由上一阶段的结果决定下一阶段参与者的工作流，例如先选出协调人，再决定让哪几位伙伴并行复核。普通的固定工作流继续使用原有接口。

## 从一个步骤扩展到四个

以下示例可在安装客户端的 Node.js 项目中以 ESM 运行。示例用内存记录演示版本检查。实际部署时请在同一数据库事务里核对工作流身份、当前权限和期望版本，然后保存快照。

```js
import { createWorkflow } from "@shiluyuan/agent-kernel-client";

let current;
const host = {
  id: "inventory",
  version: "run-1",
  planVersion: 2,
  concurrency: 2,
  maxSteps: 4,
  maxCost: 6,
  deadlineMs: Date.now() + 60_000,
  save(next, expected) {
    if ((current?.revision ?? 0) !== expected) return false;
    current = structuredClone(next);
  },
  async run({ id, operationId, dependencies }) {
    console.log(id, dependencies.map(d => d.resultRef));
    return { status: "succeeded", resultRef: operationId };
  }
};
const first = [{ id: "route", cost: 1 }];
const prior = await createWorkflow({ ...host, steps: first }).completion;
const steps = [
  ...first,
  { id: "count", cost: 2, dependsOn: ["route"] },
  { id: "verify", cost: 2, dependsOn: ["route"] },
  { id: "report", cost: 1, dependsOn: ["count", "verify"] }
];
const task = createWorkflow({ ...host, steps, extendFrom: prior });
console.log((await task.completion).status);
```

首次执行调用一次 route。扩展后只执行 count、verify 和 report。每个新操作开始前都要先保存准入记录。两个调度器并发扩展同一版本时，保存回调必须让后提交者返回 false 或抛错。

## 信任与恢复

- 只从宿主的可信存储读取已成功且未取消的 v2 快照。不要把模型或浏览器提供的快照传给调度器。计划哈希检查定义的一致性，不能为执行结果或权限背书。
- 原步骤按原顺序放在开头，新增步骤必须直接或间接依赖已有步骤。只支持普通依赖和非负整数成本。包含 `when`、`repeat` 或 `approval` 的计划继续使用固定图。宿主负责将模型返回的编号映射到事先授权的成员，限制深度、参数和访问范围。
- 任务 ID、版本、显式 maxSteps、成本上限和绝对截止时间要保持一致。之前的步骤和成本计入总量。超出 maxSteps 的图在执行前被拒绝，成本耗尽或到期会停止新操作。
- 操作编号属于当前计划哈希。已完成节点不再调用 run，原始回执由 resultRef 指向。未提供 resultRef 时沿用该节点首次执行的 operationId。不要使用扩展后分配的编号查找历史外部副作用。
- 扩展后首次保存前，snapshot() 仍返回上一阶段。若进程中断，先读存储。仍是旧版本时可以重新提出扩展。已经保存新图时使用新定义和 `resume`，对结果未确认的步骤用 `reconcile` 查原操作。两种入口互斥。禁止因响应丢失而直接重复外部写入。

在源码根目录运行 `node --test target/ts-runtime/test/workflow*.test.mjs` 可检查追加、并发竞争、预算、取消、丢失确认和恢复。
