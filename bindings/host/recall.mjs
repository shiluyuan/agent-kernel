import { memoryPolicy } from "./rust-policy.mjs";
import { recallTerms } from "./recall-terms.mjs";
export { recallTerms };

function features(raw) {
  const vector = recallTerms(raw);
  let norm = 0;
  for (const v of vector.values()) norm += v * v;
  return { vector, norm: Math.sqrt(norm) };
}

function overlap(a, b) {
  let concept = 0,
    keyword = 0;
  const [small, large] = a.vector.size < b.vector.size ? [a, b] : [b, a];
  for (const [term, weight] of small.vector) {
    const match = weight * (large.vector.get(term) ?? 0);
    if (term.startsWith("#")) concept += match;
    else keyword += match;
  }
  return [keyword, concept, a.norm * b.norm];
}

const methods = [undefined, "keyword", "concept", "hint", "embedding"];

export const reviewPreferences = (query) =>
  /回顾约定|我的偏好|记得我|记住了什么|my preferences|what (?:do you )?(?:remember|know) about me/iu.test(
    query,
  );

// Scoped to saved facts. Products own the policy for documents and history.
export const skipSavedMemories = (query) =>
  /(?:别|不要|不必|禁止|无需|不用|不许|不|忽略|跳过)(?:再)?(?:用|使用|参考|调用|引入|读取|引用|查阅|带入|检索)?(?:我|我的|任何|所有|之前|之前的|以前|以前的|历史|长期|个人|已有|已保存|已保存的|跨会话|跨对话|过去的|的){0,4}(?:偏好|记忆)|\b(?:(?:don['’]t|do not|never) (?:use|read|recall|include|consult|access)|without(?: using)?|ignore|skip) (?:(?:any|my|all|the|prior|personal|saved|stored|existing|long[- ]term) ){0,4}(?:memor(?:y|ies)|preferences)\b/iu.test(
    query.normalize("NFKC"),
  );

function evaluate(q, review, memory, { now, similarity: embedding }) {
  if (
    memory.enabled === false ||
    (memory.expiresAt != null &&
      !(Date.parse(memory.expiresAt) > (now ?? Date.now())))
  )
    return;
  const learned = memory.learning;
  const semantic = embedding?.(memory) ?? 0;
  if (!Number.isFinite(semantic) || semantic < 0 || semantic > 1)
    throw RangeError("Invalid similarity");
  const api = memoryPolicy();
  let hintScore = 0;
  for (const hint of learned?.hints ?? []) {
    const [keyword, concept, norm] = overlap(q, features(hint));
    hintScore = Math.max(hintScore, api.recall_cosine(keyword + concept, norm));
  }
  const score = api.recall_score(...overlap(q, features(memory.content)), hintScore,
    semantic, Boolean(learned && !learned.always), memory.confidence === "tentative", review);
  if (score < 0) return;
  const method = methods[api.recall_method()];
  return method ? { score, method } : { score };
}

// Keep locale and identity handling local. Rust receives only numeric scores
// in deterministic tie order. Copy the returned indices before any callbacks.
function ranked(rows, limit) {
  if (!limit || !rows.length) return [];
  rows.sort((a, b) => b.memory.createdAt.localeCompare(a.memory.createdAt) ||
    b.memory.id.localeCompare(a.memory.id));
  const api = memoryPolicy();
  const input = api.recall_scores(rows.length);
  const scores = new Float64Array(api.memory.buffer, input, rows.length);
  for (let i = 0; i < rows.length; i++) scores[i] = rows[i].score;
  const output = api.recall_rank(Math.min(rows.length, limit));
  const order = new Uint32Array(api.memory.buffer, output, api.recall_count());
  return Array.from(order, (i) => rows[i]);
}

// Never return the matched term, raw question, embedding or example text.
export function explainRecall(query, memory, options = {}) {
  return evaluate(features(query), reviewPreferences(query), memory, options);
}

export function recallRanker(query, limit, options = {}) {
  if (!Number.isSafeInteger(limit) || limit < 0)
    throw new RangeError("Invalid recall limit");
  const q = features(query);
  const review = reviewPreferences(query);
  let best = [];
  return {
    add(page) {
      for (const memory of page) {
        const match = evaluate(q, review, memory, options);
        if (match) best.push({ memory, ...match });
      }
      best = ranked(best, limit);
    },
    finish() {
      return {
        memories: best.map((row) => row.memory).reverse(),
        relevance: new Map(best.map(({ memory, score }) => [memory.id, score])),
      };
    },
  };
}

const preference =
  /以后|今后|一律|请记住|我(?:更?喜欢|习惯|偏好)|纠正|说错了|不是.+而是|\b(?:i prefer|remember that|from now on|always|instead of)\b/iu;
const transient =
  /[?？]|本次|这次|仅限|临时|只限|别记|(?:不要|不用|不必)(?:再)?(?:记|保存)|忘记|撤回|\b(?:just this once|do not remember|forget)\b/iu;
const sensitive =
  /密码|密钥|令牌|口令|病历|身份证|银行卡|手机号|验证码|住址|https?:|@|(?:^|[^a-z0-9])(?:[a-z]{1,8}_)?(?:sk[-_]|gh[pousr]_|github_pat_)|\d{7}|\b(?:password|bearer|secret|token|api[ _-]?key|sk-)\b/iu;
export function isMemoryCandidate(content, correction = false) {
  const api = memoryPolicy();
  if (!api.recall_length(content.length)) return false;
  return Boolean(api.recall_candidate(
    content.length, transient.test(content) || skipSavedMemories(content),
    /[\n\r`>“”「」"]/u.test(content) || sensitive.test(content.normalize("NFKC")),
    preference.test(content), Boolean(correction),
  ));
}
