// Stable identifiers allow a host to build a local inverted index. Changing a
// mapping may require reindexing. Never publish these terms in a trace.
const concepts = {
  ticket:
    /工单|客诉|投诉|客服|服务单|服务请求|\b(?:tickets?|complaints?|support requests?)\b/u,
  sum: /统计|求和|总数|汇总|合计|加总|计算|\b(?:totals?|aggregate|sum|count)\b/u,
  query: /查询|查数|口径|取数|数据分析|\b(?:queries|query|analytics|sql)\b/u,
  table: /明细|逐行|列表|表格|\b(?:tabular|tables?|breakdown)\b/u,
  resume:
    /中断|重试|断点|恢复|续跑|重连|\b(?:resume|recover|retry|reconnect)\b/u,
  flight:
    /机票|航班|值机|乘机|飞机|航旅|登机|航空公司|\b(?:flights?|boarding|airfare|airlines?|check[ -]?in)\b/u,
  seat: /靠窗|靠过道|靠走道|选座|座位|座席|\b(?:seats?|seating|aisle)\b/u,
  hotel: /酒店|旅店|住宿|宾馆|客房|民宿|\b(?:hotels?|lodging|accommodation)\b/u,
  trip: /出差|差旅|商务旅行|\bbusiness (?:trips?|travel)\b/u,
  food: /餐厅|餐馆|吃饭|午餐|晚饭|饮食|菜品|点菜|忌口|吃什么|\b(?:food|dinner|lunch|restaurants?|diet)\b/u,
  invoice:
    /发票|报销|费用单|垫付|差旅费|\b(?:expenses?|invoices?|reimbursement)\b/u,
  cost: /花费|预算|开销|成本|造价|\b(?:costs?|budget|spending)\b/u,
  meeting: /会议|碰头|例会|开会|会谈|议程|\b(?:meetings?|agenda|sync)\b/u,
  minutes: /纪要|会后|会议记录|会议总结|meeting (?:notes|minutes)/u,
  calendar:
    /日程|行程|安排时间|预约|排期|约个时间|日历|\b(?:calendar|appointments?|schedul(?:e|ing))\b/u,
  mail: /邮件|电邮|回信|写信|给.{1,24}发信|\b(?:e-?mails?|letters?|inbox)\b/u,
  chart:
    /图表|画图|可视化|柱状图|折线图|饼图|\b(?:plots?|charts?|graphs?|visualization)\b/u,
  report:
    /汇报|周报|简报|报告|月报|进展|工作总结|\b(?:briefing|reports?|status updates?)\b/u,
  slides:
    /幻灯|演示文稿|路演|演讲稿|投影片|\b(?:pptx?|slides?|presentations?|deck)\b/u,
  summary:
    /结论|摘要|概览|概括|重点|要点|总结|提炼|核心观点|\b(?:conclusions?|summary|summari[sz]e|takeaways?)\b/u,
  brief:
    /简短|简洁|精简|简明|长话短说|少说|言简意赅|\b(?:brief|concise|succinct)\b/u,
  writing:
    /写作|撰写|文案|写文章|润色|改写|措辞|文风|\b(?:writing|rewrite|copywriting)\b/u,
  translate: /翻译|译文|译成|转成英文|用英语|\b(?:translate|translation)\b/u,
  code: /程序|代码|编程|开发|脚本|\b(?:code|coding|programming|scripts?)\b/u,
  name: /称呼|叫我|名字|姓名|昵称|怎么称|\b(?:name|nickname|call me)\b/u,
  color: /配色|颜色|色调|色彩|主色|\b(?:colou?rs?|palette)\b/u,
  spreadsheet:
    /电子表格|工作簿|工作表|单元格|\b(?:xlsx?|excel|spreadsheets?|workbooks?|worksheets?|cells?)\b/u,
  document: /文档|文字稿|稿件|\b(?:docx?|documents?|word document)\b/u,
  review: /审查|评审|审核|走查|审阅|\b(?:review|inspect|audit)\b/u,
  release: /发布|上线|部署|发版|\b(?:release|deploy(?:ment)?|rollout)\b/u,
  design:
    /界面|版式|排版|视觉设计|布局|主题|深色模式|浅色模式|\b(?:ui|layout|typography|themes?|dark mode|light mode)\b/u,
  language:
    /语言|中文|汉语|英语|英文|简体|繁体|\b(?:language|chinese|english|mandarin)\b/u,
  rail: /动车|高铁|火车|铁路|列车|\b(?:train tickets?|railway|high[- ]speed rail)\b/u,
  due: /截止|期限|交期|交付时间|到期日|\b(?:deadlines?|due dates?)\b/u,
  time: /时区|北京时间|上海时间|东京时间|\b(?:time ?zones?|utc|gmt)\b/u,
  source: /来源|引文|文献|出处|引用|\b(?:citations?|sources?|references?)\b/u,
  quality:
    /验收|回归测试|单元测试|测试用例|\b(?:qa|acceptance tests?|unit tests?|test cases?|regression tests?)\b/u,
  archive: /归档|存档|归类|\b(?:archives?|archiving)\b/u,
  metrics: /指标|度量|\b(?:metrics?|kpis?)\b/u,
  naming: /命名|文件名|取名|\b(?:naming|filenames?)\b/u,
};
const skip = new Set(
  "请你 帮我 一下 以后 今后 喜欢 之前 这个 怎么 能否 可以 我的 请问 需要 what that the how for you please help this can with from my your to an or and in is are of me as on it".split(
    " ",
  ),
);

const entries = Object.entries(concepts);
export function recallTerms(raw) {
  const text = raw.normalize("NFKC").toLowerCase();
  const vector = new Map();
  for (const [id, pattern] of entries)
    if (pattern.test(text)) vector.set("#" + id, 3);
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
  return vector;
}
