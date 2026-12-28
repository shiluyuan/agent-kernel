use super::*;

#[tokio::test]
async fn float_encoded_revision_gets_an_error_without_stopping_the_host() {
    let (config, _, _) = crate::session::fixtures::test_session(1);
    let (tx, mut rx) = mpsc::channel(1);
    let mut host = Host {
        config: config.into(),
        writer: wire::Output::new(tx, None),
        pool: None,
        session: None,
        started: None,
        initialized: true,
        tool_cancel: false,
        job: None,
        replay: None,
    };
    // JSON Schema can accept 1.0 as an integer, but serde_json has no u64
    // representation for this value. This used to unwrap None in the command.
    let params = json!({
        "policyRef":"p","workspaceRef":"test","expectedRevision":1.0,
        "change":{"op":"remove","id":"example"}
    });
    let bad = json!({"jsonrpc":"2.0","id":"h:1","method":"extensions.apply","params":params});
    assert!(!handle(&mut host, &bad).await.unwrap());
    let error = rx.recv().await.unwrap().json();
    assert_eq!(error["id"], "h:1");
    assert_eq!(error["error"]["code"], -32602);
    assert_eq!(error["error"]["data"]["retryable"], false);
    let close = json!({"jsonrpc":"2.0","id":"h:2","method":"kernel.shutdown","params":{}});
    assert!(handle(&mut host, &close).await.unwrap());
    assert_eq!(rx.recv().await.unwrap().json()["result"]["accepted"], true);
}

#[tokio::test]
async fn tool_cancellation_is_opt_in_and_fixed_for_each_channel() {
    for (optional, enabled) in [
        (None, false),
        (Some(json!(["future-feature"])), false),
        (Some(json!(["future-feature", "tool-cancel"])), true),
    ] {
        let (config, base, _) = crate::session::fixtures::test_session(1);
        let (tx, mut rx) = mpsc::channel(1);
        let mut host = Host {
            config: config.into(),
            writer: wire::Output::new(tx, None),
            pool: None,
            session: None,
            started: None,
            initialized: false,
            tool_cancel: false,
            job: None,
            replay: None,
        };
        // A requirement alone is not an opt-in to new incoming notifications.
        let required_only = json!({"versions":[1],"requiredFeatures":["tool-cancel"]});
        assert!(
            host.command("kernel.initialize", &required_only)
                .await
                .is_err()
        );
        assert!(!host.initialized && !host.tool_cancel);
        let mut hello = json!({"versions":[1],"requiredFeatures":["durable-ack","run-preview"]});
        if let Some(features) = optional {
            hello["optionalFeatures"] = features;
        }
        let request =
            json!({"jsonrpc":"2.0","id":"h:1","method":"kernel.initialize","params":hello});
        assert!(!handle(&mut host, &request).await.unwrap());
        let reply = &rx.recv().await.unwrap().json()["result"];
        assert!(wire::result("kernel.initialize", reply));
        let features = reply["features"].as_array().unwrap();
        assert!(features.contains(&json!("run-preview")));
        assert!(!features.contains(&json!("future-feature")));
        assert_eq!(features.contains(&json!("tool-cancel")), enabled);
        assert_eq!(host.tool_cancel, enabled);
        assert_eq!(
            host.command("kernel.initialize", &hello).await.unwrap(),
            *reply
        );
        hello["optionalFeatures"] = if enabled {
            json!([])
        } else {
            json!(["tool-cancel"])
        };
        assert!(host.command("kernel.initialize", &hello).await.is_err());
        let session =
            Session::with_tool_cancel(base.launch().clone(), host.writer.clone(), host.tool_cancel);
        assert_eq!(session.tool_cancel_enabled(), enabled);
        assert!(!base.tool_cancel_enabled());
        let spec = json!({
            "backend":"codex","workspaceRef":"test","policyRef":"p",
            "executionId":"e","epoch":"one","runId":"r","sessionId":"s",
            "input":"sensitive","requiredCapabilities":[]
        });
        let request = json!({"jsonrpc":"2.0","id":"h:2","method":"run.preview","params":spec});
        assert!(!handle(&mut host, &request).await.unwrap());
        let preview = &rx.recv().await.unwrap().json()["result"];
        assert_eq!(preview["valid"], true);
        assert!(!preview.to_string().contains("sensitive"));
        assert!(host.started.is_none() && host.session.is_none() && host.job.is_none());
        assert!(rx.try_recv().is_err());
    }
}
