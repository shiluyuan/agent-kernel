# 长期记忆召回与适用范围

`openSingleAgent.prepare` 和 `memoryBank.recall` 会识别「本轮不要参考我的记忆」及 “Don't use my saved memories”。仅本轮跳过已保存的记忆，下一轮自动恢复。聊天记录和文档由各自的权限规则控制。显式停用、过期和删除仍需独立处理。

宿主先过滤禁用、过期及无权读取的记忆。宿主保留标识和向量，向本地 Rust 模块交付已授权的归一化文本、概念和相似度。Rust 提取词项，按关键词、概念、提示和相似度评分，应用可信度阈值并按页保留前 K 条。单个查询、每条记忆正文和每条提示各限 32,768 个去重词项。每条记忆最多 16,384 条提示。超限抛出 `RangeError`，已完成的上一页排名保持不变。

提取新记忆时先检查 5 至 512 个 UTF-16 代码单元的长度范围，再做文本归一化和敏感内容检查。

## 已有存储

`recallRanker` 也可用于普通历史检索，调用方决定哪些数据受跳过指令约束。在可信服务端先核验用户、项目、会话与伙伴范围，再分页传入本轮可用的记忆。一次请求中固定时钟和授权版本，在实际发送前复核是否失效。

```js
import {
  recallRanker,
  explainRecall,
  skipSavedMemories,
} from "@shiluyuan/agent-host";

export async function select(query, authorizedPages) {
  if (skipSavedMemories(query)) return [];
  const options = { now: Date.now() };
  const ranker = recallRanker(query, 8, options);
  for await (const rows of authorizedPages()) ranker.add(rows);
  return ranker
    .finish()
    .memories.reverse()
    .map((row) => ({
      id: row.id,
      method: explainRecall(query, row, options)?.method,
    }));
}
```

`explainRecall` 返回分数和可选的依据类别。未入选候选时返回 `undefined`，实际是否进入提示还受排名、去重和预算约束。类别包括正文词语、相近主题、相关问法和外部向量。固定参考的条目可能没有匹配依据。

`recallTerms` 在本地提取中英文主题、中文双字词和单词，覆盖「工作簿 / spreadsheet」「航班 / flight」等常见表达。主题映射有限，不会推断所有同义词或证明语义等价。索引需按授权范围隔离，映射变更时重建。不要将词项、原问题、匹配问法或向量写入公共事件。

## 可选的向量服务

`memoryBank` 仅在显式传入可信的 `embedding` 时才调用它。提供方会接收正文或查询文本，接入前请核验数据使用授权。模型标识或维度不符的向量不参与匹配。生成向量期间若发生更正、遗忘或待更新条目到期，须重新读取并核对。应用端应以最新授权和版本为准，避免用旧结果继续生成回答。

本机执行 `node --test target/ts-runtime/test/memory-recall.test.mjs target/ts-runtime/test/single-agent.test.mjs` 检查中英文命中、版本竞态、过期、单轮跳过与恢复。测试使用合成数据，无需在线模型。
