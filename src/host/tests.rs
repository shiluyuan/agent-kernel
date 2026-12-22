use super::*;

#[tokio::test]
async fn float_encoded_revision_gets_an_error_without_stopping_the_host() {
    let (config, _, _) = crate::session::fixtures::test_session(1);
    let (writer, mut rx) = mpsc::channel(1);
    let mut host = Host {
        config,
        writer,
        pool: None,
        session: None,
        started: None,
        initialized: true,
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
    let error = rx.recv().await.unwrap();
    assert_eq!(error["id"], "h:1");
    assert_eq!(error["error"]["code"], -32602);
    assert_eq!(error["error"]["data"]["retryable"], false);
    let close = json!({"jsonrpc":"2.0","id":"h:2","method":"kernel.shutdown","params":{}});
    assert!(handle(&mut host, &close).await.unwrap());
    assert_eq!(rx.recv().await.unwrap()["result"]["accepted"], true);
}
