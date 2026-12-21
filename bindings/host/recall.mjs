// Local concept features bridge common paraphrases in Chinese and English.
// The open vocabulary comes from approved example queries (e.g. a model can
// associate a user's internal project nickname with its actual use case).
const concepts = [
  /工单|客诉|投诉|客服|服务单|服务请求|\b(?:tickets?|complaints?|support requests?)\b/u,
  /统计|求和|总数|汇总|合计|加总|计算|\b(?:totals?|aggregate|sum|count)\b/u,
  /查询|查数|口径|取数|数据分析|\b(?:queries|query|analytics|sql)\b/u,
  /明细|逐行|列表|表格|\b(?:tabular|tables?|breakdown)\b/u,
  /中断|重试|断点|恢复|续跑|重连|\b(?:resume|recover|retry|reconnect)\b/u,
  /机票|航班|值机|乘机|飞机|航旅|登机|\b(?:flights?|boarding|airfare|airline)\b/u,
  /靠窗|靠过道|选座|座位|座席|\b(?:seat|seating|aisle)\b/u,
  /酒店|旅店|住宿|宾馆|客房|民宿|\b(?:hotel|lodging|accommodation)\b/u,
  /出差|差旅|商务旅行|business trip/u,
  /餐厅|餐馆|吃饭|午餐|晚饭|饮食|菜品|点菜|忌口|吃什么|\b(?:food|dinner|lunch|restaurant|diet)\b/u,
  /发票|报销|费用单|垫付|差旅费|\b(?:expenses?|invoice|reimbursement)\b/u,
  /花费|预算|开销|成本|造价|\b(?:cost|budget|spending)\b/u,
  /会议|碰头|例会|开会|会谈|议程|\b(?:meetings?|agenda|sync)\b/u,
  /纪要|会后|会议记录|会议总结|meeting (?:notes|minutes)/u,
  /日程|行程|安排时间|预约|排期|约个时间|日历|\b(?:calendar|appointment|schedule)\b/u,
  /邮件|电邮|回信|写信|给.{1,24}发信|\b(?:e-?mail|letter)\b/u,
  /图表|画图|可视化|柱状图|折线图|饼图|\b(?:plot|chart|graph|visualization)\b/u,
  /汇报|周报|简报|报告|月报|进展|工作总结|\b(?:briefing|report|status update)\b/u,
  /幻灯|演示文稿|路演|演讲稿|投影片|\b(?:pptx?|slides?|presentation|deck)\b/u,
  /结论|摘要|概览|概括|重点|要点|总结|提炼|核心观点|\b(?:summary|summarize|takeaways?)\b/u,
  /简短|简洁|精简|简明|长话短说|少说|言简意赅|\b(?:brief|concise|succinct)\b/u,
  /写作|撰写|文案|写文章|润色|改写|措辞|文风|\b(?:writing|rewrite|copywriting)\b/u,
  /翻译|译文|译成|转成英文|用英语|\b(?:translate|translation)\b/u,
  /程序|代码|编程|开发|脚本|\b(?:code|coding|programming|script)\b/u,
  /称呼|叫我|名字|姓名|昵称|怎么称|\b(?:name|nickname|call me)\b/u,
  /配色|颜色|色调|色彩|主色|\b(?:colou?r|palette)\b/u,
];
const skip = new Set(
  "请你 帮我 一下 以后 今后 喜欢 之前 这个 怎么 能否 可以 我的 请问 需要 what that the how for you please help this can with from".split(
    " ",
  ),
);

function features(raw) {
  const text = raw.normalize("NFKC").toLowerCase();
  const vector = new Map();
  concepts.forEach((pattern, i) => {
    if (pattern.test(text)) vector.set("#" + i, 3);
  });
  for (const [run] of text.matchAll(/\p{Script=Han}+|[a-z0-9][a-z0-9+#-]*/gu)) {
    if (/^[a-z0-9]/u.test(run)) {
      if (run.length > 1 && !skip.has(run)) vector.set(run, 1.5);
    } else {
      const chars = Array.from(run);
      for (let i = 1; i < chars.length; i++) {
        const word = chars[i - 1] + chars[i];
        if (!skip.has(word)) vector.set(word, 1);
      }
    }
  }
  let norm = 0;
  for (const v of vector.values()) norm += v * v;
  return { vector, norm: Math.sqrt(norm) };
}

function similarity(a, b) {
  let dot = 0;
  const [small, large] = a.vector.size < b.vector.size ? [a, b] : [b, a];
  for (const [term, weight] of small.vector)
    dot += weight * (large.vector.get(term) ?? 0);
  return dot ? dot / (a.norm * b.norm) : 0;
}

export const reviewPreferences = (query) =>
  /回顾约定|我的偏好|记得我|记住了什么|my preferences/iu.test(query);
export function recallRanker(query, limit, options = {}) {
  if (!Number.isSafeInteger(limit) || limit < 0)
    throw new RangeError("Invalid recall limit");
  const q = features(query);
  const review = reviewPreferences(query);
  const best = [];
  return {
    add(page) {
      for (const memory of page) {
        if (
          memory.enabled === false ||
          (memory.expiresAt != null &&
            !(Date.parse(memory.expiresAt) > (options.now ?? Date.now())))
        )
          continue;
        const learned = memory.learning;
        const semantic = options.similarity?.(memory) ?? 0;
        if (!Number.isFinite(semantic) || semantic < 0 || semantic > 1)
          throw RangeError("Invalid similarity");
        const score = Math.max(
          semantic,
          similarity(q, features(memory.content)),
          ...(learned?.hints ?? []).map((hint) =>
            similarity(q, features(hint)),
          ),
        );
        // Explicit legacy entries remain eligible by recency. A learned
        // preference only participates when relevant or explicitly pinned.
        if (learned && !learned.always && !review && score < 0.15) continue;
        // Unconfirmed details never ride along solely because they are pinned.
        if (memory.confidence === "tentative" && !review && score < 0.35)
          continue;
        best.push({
          memory,
          score: memory.confidence === "tentative" ? score * 0.5 : score,
        });
      }
      best.sort(
        (a, b) =>
          b.score - a.score ||
          b.memory.createdAt.localeCompare(a.memory.createdAt) ||
          b.memory.id.localeCompare(a.memory.id),
      );
      best.splice(limit);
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
  /密码|密钥|令牌|病历|身份证|银行卡|手机号|验证码|住址|https?:|@|\d{7}|\b(?:password|bearer|secret|token|api[ _-]?key|sk-)\b/iu;
export function isMemoryCandidate(content, correction = false) {
  return (
    content.length >= 5 &&
    content.length <= 512 &&
    !/[\n\r`>“”「」"]/u.test(content) &&
    !transient.test(content) &&
    !sensitive.test(content) &&
    (preference.test(content) || correction)
  );
}
