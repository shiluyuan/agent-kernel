use super::*;

#[test]
fn statement_budget_counts_only_extractable_sentences_and_never_returns_a_prefix() -> Result<()> {
    let mut input = json!({"text":"a? b;", "used": MAX_STATEMENTS - 1});
    assert_eq!(call("statements", input.clone())?, json!([[3, 5]]));
    input["text"] = json!("a? b; c;");
    let error = limit(MAX_STATEMENTS, "statements per batch");
    assert_eq!(call("statements", input)?, error);

    // Recheck the aggregate even if a caller skipped the host's span pass.
    let args = json!({"documents":[
        {"text":"a;","normal":["a;"]},
        {"text":"b;","normal":vec![Value::Null; MAX_STATEMENTS]}
    ]});
    assert_eq!(call("changes", args)?, error);
    Ok(())
}

#[test]
fn changes_keep_source_offsets_and_skip_embedded_examples() -> Result<()> {
    let prefix = "🦉？！\r\n> release code: example.\n~~~\n主题改为蓝色。\n~~~\n ";
    let body = "1. Release code: R2.1.";
    let text = format!("{prefix}{body}");
    let start = units(prefix);
    assert_eq!(
        call("statements", json!({"text":text}))?,
        json!([[start, units(&text)]])
    );
    assert_eq!(call("correction", json!({"text":text}))?, false);
    let args = json!({"documents":[{"text":text,"normal":[body.to_lowercase()]}]});
    assert_eq!(
        call("changes", args)?,
        json!([{
            "index":0,"action":"set","key":"field:release code","category":"decision","start":start,"end":units(&text)
        }])
    );
    Ok(())
}

#[test]
fn withdrawals_remove_only_the_named_field_and_task() -> Result<()> {
    let args = json!({"documents":[
        {"text":"主题为蓝色。待办：检查。用户备注。语言改为中文。",
         "normal":["主题为蓝色。","待办:检查。","用户备注。","语言改为中文。"]},
        {"text":"撤回主题。已完成：检查。","normal":["撤回主题。","已完成:检查。"]}
    ],"max":24});
    let result = call("digest", args)?;
    assert_eq!(
        result["entries"],
        json!([[0, "语言改为中文。", "decision"]])
    );
    assert_eq!(result["edits"], json!([[0, "用户备注。语言改为中文。"]]));
    Ok(())
}

#[test]
fn oversized_assignment_keeps_a_cue_without_revising_the_old_field() -> Result<()> {
    let long = format!("主题改为{}", "🌿".repeat(256));
    assert_eq!(call("statements", json!({"text":long}))?, json!([null]));
    let args = json!({"documents":[
        {"text":"主题为蓝色。","normal":["主题为蓝色。"]},
        {"text":long,"normal":[null]}
    ],"max":24});
    assert_eq!(
        call("digest", args)?["entries"].as_array().unwrap().len(),
        2
    );
    Ok(())
}

#[test]
fn matching_uses_folded_words_but_windows_cut_at_original_graphemes() -> Result<()> {
    let text = "🌈a\u{301} ﬁle \n\\b";
    let row = call(
        "measure",
        json!({
            "body":{"text":text,"folded":{"ﬁle":"file"}},"terms":["file","测试"],
            "label":{"text":"测试"},"whole":false,"user":false
        }),
    )?;
    assert_eq!(row["matches"], 2);
    assert_eq!(row["size"], units(text) + 2);
    assert_eq!(row["anchor"], text.find('ﬁ').unwrap());
    let excerpt = call(
        "passage",
        json!({"text":text,"anchor":row["anchor"],"budget":5}),
    )?;
    assert_eq!(excerpt, json!({"text":"…ﬁle…","cost":5}));
    assert!(
        call(
            "passage",
            json!({"text":text,"anchor":"🌈a".len(),"budget":99})
        )
        .is_err()
    );
    Ok(())
}

#[test]
fn scores_share_numeric_policy_and_hide_provenance_text() -> Result<()> {
    let query = call("terms", json!({"text":"工作簿","concepts":["sheet"]}))?;
    assert_eq!(query, json!([["#sheet", 3.], ["工作", 1.], ["作簿", 1.]]));
    let mut args = json!({
        "query":query,"content":{"text":"unrelated","concepts":[]},
        "hints":[],"embedding":0.34,"tentative":true,"unpinned":true,"review":false
    });
    assert!(call("score", args.clone())?.is_null());
    args["hints"] = json!([{"text":"工作簿","concepts":["sheet"]}]);
    assert_eq!(call("score", args)?, json!({"method":"hint","score":0.5}));
    Ok(())
}

#[test]
fn opt_out_and_sensitive_content_override_explicit_corrections() -> Result<()> {
    for (raw, normal) in [
        ("以后请记住 ｓｋ－demo", "以后请记住 sk-demo"),
        ("不要参考已保存的偏好", "不要参考已保存的偏好"),
        ("Ignore my saved memories", "Ignore my saved memories"),
    ] {
        assert_eq!(
            call(
                "candidate",
                json!({"text":raw,"normal":normal,"correction":true})
            )?,
            false
        );
    }
    Ok(())
}
