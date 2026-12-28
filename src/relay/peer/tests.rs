use super::*;
use crate::{relay::Endpoint, session::fixtures::test_session};
use tokio::{
    io::{BufReader, DuplexStream, ReadHalf, WriteHalf, duplex, split},
    sync::mpsc,
};

const LIMIT: Duration = Duration::from_secs(3);

fn session(enabled: bool, capacity: usize) -> (Session, mpsc::Receiver<wire::Frame>) {
    let (_, base, _) = test_session(1);
    let mut launch = base.launch().clone();
    launch.relay = Some(Endpoint::new(vec!["save".into()]).unwrap());
    launch.policy.tools = serde_json::from_value(json!({
        "save":{"description":"save","inputSchema":{"type":"object"}}
    }))
    .unwrap();
    let (tx, rx) = mpsc::channel(capacity);
    (
        Session::with_tool_cancel(launch, wire::Output::new(tx, None), enabled),
        rx,
    )
}

struct Client {
    input: BufReader<ReadHalf<DuplexStream>>,
    output: WriteHalf<DuplexStream>,
    job: JoinHandle<Result<()>>,
}

impl Client {
    async fn new(s: &Session) -> Self {
        let (reader, writer) = duplex(8192);
        let (input, output) = split(reader);
        let s = s.clone();
        let job = tokio::spawn(async move {
            let (input, mut output) = split(writer);
            serve(&s, &mut BufReader::new(input), &mut output).await
        });
        let mut client = Self {
            input: BufReader::new(input),
            output,
            job,
        };
        client
            .send(json!({"id":0,"method":"initialize","params":{"protocolVersion":"2025-11-25"}}))
            .await;
        assert_eq!(
            client.read().await["result"]["protocolVersion"],
            "2025-11-25"
        );
        client
    }
    async fn send(&mut self, mut body: Value) {
        body["jsonrpc"] = json!("2.0");
        self.output
            .write_all(wire::Frame::encode(&body).unwrap().as_bytes())
            .await
            .unwrap();
    }
    async fn read(&mut self) -> Value {
        timeout(LIMIT, wire::read_frame(&mut self.input))
            .await
            .unwrap()
            .unwrap()
            .unwrap()
    }
    async fn call(&mut self, id: Value) {
        self.send(json!({"id":id, "method":"tools/call","params":{"name":"save","arguments":{"test":id}}})).await;
    }
    async fn cancel(&mut self, id: Value) {
        self.send(json!({"method":"notifications/cancelled","params":{"requestId":id,"reason":"private"}})).await;
    }
    async fn close(mut self) {
        self.output.shutdown().await.unwrap();
        timeout(LIMIT, self.job).await.unwrap().unwrap().unwrap();
    }
}

async fn host(rx: &mut mpsc::Receiver<wire::Frame>, method: &str) -> Value {
    let frame = timeout(LIMIT, rx.recv()).await.unwrap().unwrap().json();
    assert_eq!(frame["method"], method);
    frame
}

async fn finish(s: &Session, request: &Value) -> Result<()> {
    s.tool_response(
        request["id"].as_str().unwrap(),
        json!({"status":"succeeded", "output":"ok"}),
    )
    .await
}

#[tokio::test]
async fn active_and_queued_cancellation_do_not_replay_a_write() {
    let (s, mut rx) = session(true, 8);
    let mut peer = Client::new(&s).await;
    peer.call(json!(1)).await;
    let first = host(&mut rx, "host.tool.invoke").await;
    peer.call(json!(2)).await;
    peer.call(json!(3)).await;
    peer.cancel(json!(2)).await;
    peer.cancel(json!(1)).await;
    peer.cancel(json!(1)).await;
    let cancelled = host(&mut rx, "host.tool.cancelled").await;
    assert_eq!(
        cancelled["params"],
        json!({
            "requestId":first["id"], "callId":first["params"]["callId"],
            "executionId":"e","epoch":"one"
        })
    );
    assert!(finish(&s, &first).await.is_err());
    let third = host(&mut rx, "host.tool.invoke").await;
    assert_eq!(third["params"]["input"]["test"], 3);
    finish(&s, &third).await.unwrap();
    let response = peer.read().await;
    assert_eq!(response["id"], 3);
    assert_eq!(response["result"]["isError"], false);
    peer.call(json!(1)).await;
    assert_eq!(peer.read().await["error"]["code"], -32602);
    peer.close().await;
    assert!(rx.try_recv().is_err());
}

#[tokio::test]
async fn disconnect_cancels_only_this_connection_even_with_identical_ids() {
    for enabled in [true, false] {
        let (s, mut rx) = session(enabled, 8);
        let mut a = Client::new(&s).await;
        let mut b = Client::new(&s).await;
        a.call(json!(1)).await;
        let first = host(&mut rx, "host.tool.invoke").await;
        b.call(json!(1)).await;
        let second = host(&mut rx, "host.tool.invoke").await;
        assert_ne!(
            first["params"]["operationId"],
            second["params"]["operationId"]
        );
        a.call(json!(2)).await;
        a.close().await;
        if enabled {
            let event = host(&mut rx, "host.tool.cancelled").await;
            assert_eq!(event["params"]["requestId"], first["id"]);
        }
        assert!(finish(&s, &first).await.is_err());
        b.cancel(json!("1")).await;
        b.send(json!({"id":2,"method":"ping"})).await;
        assert_eq!(b.read().await["id"], 2);
        assert!(rx.try_recv().is_err());
        finish(&s, &second).await.unwrap();
        assert_eq!(b.read().await["id"], 1);
        b.close().await;
        assert!(rx.try_recv().is_err());
    }
}

#[tokio::test]
async fn pressure_refuses_new_calls_and_partial_input_survives_completion() {
    let (s, mut rx) = session(false, 8);
    let mut peer = Client::new(&s).await;
    peer.call(json!(1)).await;
    let first = host(&mut rx, "host.tool.invoke").await;
    for i in 2..=10 {
        peer.call(json!(i)).await;
    }
    let overflow = peer.read().await;
    assert_eq!(overflow["id"], 10);
    assert_eq!(overflow["error"]["code"], -32000);
    for i in 2..=9 {
        peer.cancel(json!(i)).await;
    }
    peer.send(json!({"id":11,"method":"ping"})).await;
    assert_eq!(peer.read().await["id"], 11);
    peer.output.write_all(br#"{"jsonrpc":"2."#).await.unwrap();
    tokio::task::yield_now().await;
    finish(&s, &first).await.unwrap();
    assert_eq!(peer.read().await["id"], 1);
    peer.output
        .write_all(b"0\",\"id\":12,\"method\":\"ping\"}\n")
        .await
        .unwrap();
    assert_eq!(peer.read().await["id"], 12);
    peer.close().await;
    assert!(rx.try_recv().is_err());
}

#[tokio::test]
async fn blocked_host_does_not_delay_cancellation_or_dispatch_stale_work() {
    let (s, mut rx) = session(true, 1);
    let mut peer = Client::new(&s).await;
    peer.call(json!(1)).await;
    timeout(LIMIT, async {
        while rx.is_empty() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    peer.cancel(json!(1)).await;
    peer.call(json!(2)).await;
    peer.close().await;
    let first = host(&mut rx, "host.tool.invoke").await;
    assert_eq!(first["params"]["input"]["test"], 1);
    assert!(finish(&s, &first).await.is_err());
    assert!(rx.try_recv().is_err());
}
