use super::*;
use crate::policy::pool::host;
use tokio::{sync::oneshot, time::timeout};

#[test]
fn native_and_host_follow_the_same_admission_trace() {
    use host::Action::{Busy, Grant, Retire};
    let mut native = Scheduler::new(
        Limits {
            max_workers: 2,
            max_active: 3,
            max_pending: 1,
            max_uses: 3,
            idle_ms: 100,
            wait_ms: 20,
            ..Limits::default()
        },
        mpsc::unbounded_channel().0,
    );
    let mut host = host::HostPool::new(host::Limits {
        workers: 2,
        active: 3,
        per_owner: 3,
        pending: 1,
        uses: 3,
        idle_ms: 100,
        wait_ms: 20,
    });
    let start = Instant::now();
    let at = |ms| start + Duration::from_millis(ms);
    enum Event {
        Submit(u8, u8),
        Release(u32, u8),
        Exit(u32),
        Tick,
    }
    use Event::*;
    let mut ticket = 0;
    for (ms, event, expected) in [
        (0, Submit(1, 1), Some(Grant { ticket: 1, slot: 1 })),
        (1, Submit(2, 1), Some(Grant { ticket: 2, slot: 1 })),
        (2, Submit(1, 2), None), // session busy
        (3, Submit(3, 2), Some(Grant { ticket: 4, slot: 4 })),
        (4, Submit(4, 2), Some(Busy(5))),    // overflow
        (5, Release(1, 1), Some(Retire(1))), // route change
        (6, Release(2, 2), None),            // wait for physical exit
        (7, Exit(1), Some(Grant { ticket: 3, slot: 4 })),
        (8, Release(4, 3), None),
        (9, Release(3, 1), None),
        (10, Submit(4, 2), Some(Grant { ticket: 6, slot: 4 })),
        (11, Release(6, 4), None), // maximum uses
        (12, Submit(4, 2), None),
        (32, Tick, Some(Busy(7))), // timeout
        (33, Exit(4), None),
        (34, Submit(5, 1), Some(Grant { ticket: 8, slot: 8 })),
        (35, Release(8, 5), None),
        (134, Tick, None),
        (135, Tick, Some(Retire(8))), // idle expiry
    ] {
        match event {
            Submit(session, route) => {
                ticket += 1;
                host.submit(
                    host::Request {
                        ticket,
                        owner: [0; 32],
                        session: [session; 32],
                        route: [route; 32],
                        width: 2,
                        ephemeral: false,
                    },
                    ms,
                );
                native.submit(Request {
                    session: session.to_string(),
                    key: Some(Value::from(route)),
                    width: 2,
                    shared: true,
                    deadline: at(ms + 20),
                    reply: oneshot::channel().0,
                });
            }
            Release(ticket, session) => {
                host.release(ticket, ms);
                native
                    .state
                    .release_session(&session.to_string(), at(ms))
                    .unwrap();
            }
            Exit(id) => {
                host.exited(id);
                native.state.exited(id.into());
            }
            Tick => {}
        }
        let actual = native.state.poll(at(ms)).map(|action| match action {
            Action::Grant { job, slot } => Grant {
                ticket: job.ticket as u32,
                slot: slot as u32,
            },
            Action::Retire(id) => Retire(id as u32),
            Action::Timeout(job) | Action::Overflow(job) => Busy(job.ticket as u32),
        });
        assert_eq!(actual, expected, "native at {ms}");
        assert_eq!(host.poll(ms), expected, "host at {ms}");
        assert_eq!(host.stats(), native.state.stats(), "stats at {ms}");
        assert_eq!(
            host.next_delay(ms).map(|d| at(ms + d)),
            native.state.next_deadline()
        );
    }
}

#[test]
fn later_arrival_can_expire_before_the_queue_head() {
    let mut native = Scheduler::new(Limits::default(), mpsc::unbounded_channel().0);
    let now = Instant::now();
    for ms in [30, 20, 10] {
        native.submit(Request {
            session: "s".into(),
            shared: false,
            key: None,
            width: 1,
            deadline: now + Duration::from_millis(ms),
            reply: oneshot::channel().0,
        });
    }
    assert!(matches!(native.state.poll(now), Some(Action::Grant { .. })));
    assert!(native.state.poll(now).is_none());
    let due = now + Duration::from_millis(10);
    assert_eq!(native.state.next_deadline(), Some(due));
    assert!(matches!(native.state.poll(due), Some(Action::Timeout(job)) if job.ticket == 3));
    assert_eq!(
        native.state.next_deadline(),
        Some(now + Duration::from_millis(20))
    );
}

fn submit(tx: &mpsc::Sender<Request>, session: &str) -> oneshot::Receiver<Result<Permit>> {
    let (reply, receive) = oneshot::channel();
    tx.try_send(Request {
        session: session.into(),
        shared: false,
        key: None,
        width: 1,
        deadline: Instant::now() + Duration::from_secs(20),
        reply,
    })
    .unwrap();
    receive
}

#[test]
fn memory_pressure_retires_only_idle_engines_from_the_sampled_generation() {
    let mut state = Scheduler::new(
        Limits {
            idle_rss_mib: 1,
            ..Limits::default()
        },
        mpsc::unbounded_channel().0,
    );
    let now = Instant::now();
    for id in 1..=5 {
        let instant = now + Duration::from_millis(id);
        state.submit(Request {
            session: id.to_string(),
            shared: false,
            key: Some(Value::from(id)),
            width: 1,
            deadline: instant + Duration::from_secs(1),
            reply: oneshot::channel().0,
        });
        assert!(
            matches!(state.state.poll(instant), Some(Action::Grant { slot, .. }) if slot == id)
        );
        if id > 1 {
            state.state.release(id, instant).unwrap().uses = if id == 2 { 2 } else { 1 };
        }
    }
    state.apply_samples(memory::Samples::from([
        ((1, 1), Some(9000)), // busy
        ((2, 1), None),       // late result after reuse
        ((3, 1), Some(1)),    // evict oldest to reach exactly the limit
        ((4, 1), Some(1024)),
        ((5, 1), None), // disappeared from /proc
    ]));
    let retired: Vec<_> = state
        .state
        .slots
        .iter()
        .filter(|s| s.retiring)
        .map(|s| s.id)
        .collect();
    assert_eq!(retired, [3, 5]);
}

#[tokio::test]
async fn failed_exit_rejects_pending_and_buffered_before_siblings_drain() {
    let limits = Limits {
        max_workers: 2,
        max_active: 2,
        ..Limits::default()
    };
    let (tx, rx) = mpsc::channel(16);
    let retired = watch::channel(false).0;
    let driver = tokio::spawn(run(limits, rx, retired.clone(), Status::default()));
    let one = submit(&tx, "one").await.unwrap().unwrap();
    let two = submit(&tx, "two").await.unwrap().unwrap();
    let waiting = submit(&tx, "waiting");
    tokio::task::yield_now().await;
    let incoming = submit(&tx, "incoming");
    one.finish(false);
    for result in [waiting, incoming] {
        let outcome = timeout(Duration::from_secs(1), result)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(outcome.err().unwrap().to_string(), "server draining");
    }
    assert!(*retired.borrow());
    assert!(!driver.is_finished());
    two.finish(true);
    assert!(driver.await.unwrap().is_err());
}

#[tokio::test]
async fn dropped_waiter_or_unused_permit_cannot_leak_an_engine_slot() {
    let limits = Limits {
        max_workers: 1,
        max_active: 1,
        ..Limits::default()
    };
    let (tx, rx) = mpsc::channel(16);
    let driver = tokio::spawn(run(limits, rx, watch::channel(false).0, Status::default()));
    let first = submit(&tx, "one").await.unwrap().unwrap();
    drop(submit(&tx, "dropped"));
    let last = submit(&tx, "one");
    drop(first);
    timeout(Duration::from_secs(1), last)
        .await
        .unwrap()
        .unwrap()
        .unwrap()
        .finish(true);
    drop(tx);
    driver.await.unwrap().unwrap();
}
