//! Index vocabulary. Both recall and hint scoring use the same ordered set.
//! Preserve JS v1 ASCII word boundaries even next to Chinese or emoji.
use regex::RegexSet;
use std::sync::LazyLock;

const INDEX: &[(&str, &str)] = &[
    (
        "ticket",
        r"工单|客诉|投诉|客服|服务单|服务请求|(?-u:\b)(?:tickets?|complaints?|support requests?)(?-u:\b)",
    ),
    (
        "sum",
        r"统计|求和|总数|汇总|合计|加总|计算|(?-u:\b)(?:totals?|aggregate|sum|count)(?-u:\b)",
    ),
    (
        "query",
        r"查询|查数|口径|取数|数据分析|(?-u:\b)(?:queries|query|analytics|sql)(?-u:\b)",
    ),
    (
        "table",
        r"明细|逐行|列表|表格|(?-u:\b)(?:tabular|tables?|breakdown)(?-u:\b)",
    ),
    (
        "resume",
        r"中断|重试|断点|恢复|续跑|重连|(?-u:\b)(?:resume|recover|retry|reconnect)(?-u:\b)",
    ),
    (
        "flight",
        r"机票|航班|值机|乘机|飞机|航旅|登机|航空公司|(?-u:\b)(?:flights?|boarding|airfare|airlines?|check[ -]?in)(?-u:\b)",
    ),
    (
        "seat",
        r"靠窗|靠过道|靠走道|选座|座位|座席|(?-u:\b)(?:seats?|seating|aisle)(?-u:\b)",
    ),
    (
        "hotel",
        r"酒店|旅店|住宿|宾馆|客房|民宿|(?-u:\b)(?:hotels?|lodging|accommodation)(?-u:\b)",
    ),
    (
        "trip",
        r"出差|差旅|商务旅行|(?-u:\b)business (?:trips?|travel)(?-u:\b)",
    ),
    (
        "food",
        r"餐厅|餐馆|吃饭|午餐|晚饭|饮食|菜品|点菜|忌口|吃什么|(?-u:\b)(?:food|dinner|lunch|restaurants?|diet)(?-u:\b)",
    ),
    (
        "invoice",
        r"发票|报销|费用单|垫付|差旅费|(?-u:\b)(?:expenses?|invoices?|reimbursement)(?-u:\b)",
    ),
    (
        "cost",
        r"花费|预算|开销|成本|造价|(?-u:\b)(?:costs?|budget|spending)(?-u:\b)",
    ),
    (
        "meeting",
        r"会议|碰头|例会|开会|会谈|议程|(?-u:\b)(?:meetings?|agenda|sync)(?-u:\b)",
    ),
    (
        "minutes",
        r"纪要|会后|会议记录|会议总结|meeting (?:notes|minutes)",
    ),
    (
        "calendar",
        r"日程|行程|安排时间|预约|排期|约个时间|日历|(?-u:\b)(?:calendar|appointments?|schedul(?:e|ing))(?-u:\b)",
    ),
    (
        "mail",
        r"邮件|电邮|回信|写信|给[^\r\n\x{2028}\x{2029}]{1,24}发信|(?-u:\b)(?:e-?mails?|letters?|inbox)(?-u:\b)",
    ),
    (
        "chart",
        r"图表|画图|可视化|柱状图|折线图|饼图|(?-u:\b)(?:plots?|charts?|graphs?|visualization)(?-u:\b)",
    ),
    (
        "report",
        r"汇报|周报|简报|报告|月报|进展|工作总结|(?-u:\b)(?:briefing|reports?|status updates?)(?-u:\b)",
    ),
    (
        "slides",
        r"幻灯|演示文稿|路演|演讲稿|投影片|(?-u:\b)(?:pptx?|slides?|presentations?|deck)(?-u:\b)",
    ),
    (
        "summary",
        r"结论|摘要|概览|概括|重点|要点|总结|提炼|核心观点|(?-u:\b)(?:conclusions?|summary|summari[sz]e|takeaways?)(?-u:\b)",
    ),
    (
        "brief",
        r"简短|简洁|精简|简明|长话短说|少说|言简意赅|(?-u:\b)(?:brief|concise|succinct)(?-u:\b)",
    ),
    (
        "writing",
        r"写作|撰写|文案|写文章|润色|改写|措辞|文风|(?-u:\b)(?:writing|rewrite|copywriting)(?-u:\b)",
    ),
    (
        "translate",
        r"翻译|译文|译成|转成英文|用英语|(?-u:\b)(?:translate|translation)(?-u:\b)",
    ),
    (
        "code",
        r"程序|代码|编程|开发|脚本|(?-u:\b)(?:code|coding|programming|scripts?)(?-u:\b)",
    ),
    (
        "name",
        r"称呼|叫我|名字|姓名|昵称|怎么称|(?-u:\b)(?:name|nickname|call me)(?-u:\b)",
    ),
    (
        "color",
        r"配色|颜色|色调|色彩|主色|(?-u:\b)(?:colou?rs?|palette)(?-u:\b)",
    ),
    (
        "spreadsheet",
        r"电子表格|工作簿|工作表|单元格|(?-u:\b)(?:xlsx?|excel|spreadsheets?|workbooks?|worksheets?|cells?)(?-u:\b)",
    ),
    (
        "document",
        r"文档|文字稿|稿件|(?-u:\b)(?:docx?|documents?|word document)(?-u:\b)",
    ),
    (
        "review",
        r"审查|评审|审核|走查|审阅|(?-u:\b)(?:review|inspect|audit)(?-u:\b)",
    ),
    (
        "release",
        r"发布|上线|部署|发版|(?-u:\b)(?:release|deploy(?:ment)?|rollout)(?-u:\b)",
    ),
    (
        "design",
        r"界面|版式|排版|视觉设计|布局|主题|深色模式|浅色模式|(?-u:\b)(?:ui|layout|typography|themes?|dark mode|light mode)(?-u:\b)",
    ),
    (
        "language",
        r"语言|中文|汉语|英语|英文|简体|繁体|(?-u:\b)(?:language|chinese|english|mandarin)(?-u:\b)",
    ),
    (
        "rail",
        r"动车|高铁|火车|铁路|列车|(?-u:\b)(?:train tickets?|railway|high[- ]speed rail)(?-u:\b)",
    ),
    (
        "due",
        r"截止|期限|交期|交付时间|到期日|(?-u:\b)(?:deadlines?|due dates?)(?-u:\b)",
    ),
    (
        "time",
        r"时区|北京时间|上海时间|东京时间|(?-u:\b)(?:time ?zones?|utc|gmt)(?-u:\b)",
    ),
    (
        "source",
        r"来源|引文|文献|出处|引用|(?-u:\b)(?:citations?|sources?|references?)(?-u:\b)",
    ),
    (
        "quality",
        r"验收|回归测试|单元测试|测试用例|(?-u:\b)(?:qa|acceptance tests?|unit tests?|test cases?|regression tests?)(?-u:\b)",
    ),
    (
        "archive",
        r"归档|存档|归类|(?-u:\b)(?:archives?|archiving)(?-u:\b)",
    ),
    ("metrics", r"指标|度量|(?-u:\b)(?:metrics?|kpis?)(?-u:\b)"),
    (
        "naming",
        r"命名|文件名|取名|(?-u:\b)(?:naming|filenames?)(?-u:\b)",
    ),
];

static CONCEPTS: LazyLock<RegexSet> = LazyLock::new(|| {
    RegexSet::new(INDEX.iter().map(|(_, pattern)| pattern))
        .expect("invalid built-in recall vocabulary")
});

pub(super) fn matches(text: &str) -> impl Iterator<Item = &'static str> {
    CONCEPTS.matches(text).into_iter().map(|i| INDEX[i].0)
}

#[cfg(test)]
mod tests {
    use super::matches;

    #[test]
    fn v1_order_and_word_boundaries_are_stable() {
        assert_eq!(
            matches("报销机票flight查询tickets").collect::<Vec<_>>(),
            ["ticket", "query", "flight", "invoice"]
        );
        assert_eq!(matches("inflight ticket2 flight_").count(), 0);
        assert_eq!(matches("给我\r发信").count(), 0);
        assert_eq!(matches("给组员发信").next(), Some("mail"));
    }
}
