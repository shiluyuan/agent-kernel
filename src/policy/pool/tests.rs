use super::host::{
    Action::{Busy, Grant, Retire},
    HostPool, Limits, Request,
};

fn limits() -> Limits {
    Limits {
        workers: 2,
        active: 4,
        per_owner: 3,
        pending: 2,
        uses: 10,
        idle_ms: 75,
        wait_ms: 50,
    }
}

fn request(ticket: u32, owner: u8, session: u8, route: u8) -> Request {
    Request {
        ticket,
        owner: [owner; 32],
        session: [session; 32],
        route: [route; 32],
        width: 2,
        ephemeral: false,
    }
}

fn start(pool: &mut HostPool, request: Request, slot: u32, now: u64) {
    let ticket = request.ticket;
    pool.submit(request, now);
    assert_eq!(pool.poll(now), Some(Grant { ticket, slot }));
}

#[test]
fn queue_and_idle_deadlines_cross_the_u32_clock_boundary() {
    let mut pool = HostPool::new(limits());
    let t = u64::from(u32::MAX) - 20;
    start(&mut pool, request(1, 1, 1, 1), 1, t);
    start(&mut pool, request(2, 2, 2, 2), 2, t);
    pool.release(2, t + 4);
    pool.submit(request(3, 1, 1, 1), t + 7);
    assert_eq!(pool.poll(t + 7), None);
    assert_eq!(pool.next_delay(t + 30), Some(27));
    assert_eq!(pool.poll(t + 56), None);
    assert_eq!(pool.next_delay(t + 57), Some(0));
    assert_eq!(pool.poll(t + 57), Some(Busy(3)));
    assert_eq!(pool.next_delay(t + 57), Some(22));
    assert_eq!(pool.poll(t + 78), None);
    assert_eq!(pool.poll(t + 79), Some(Retire(2)));
    assert_eq!(pool.next_delay(t + 79), None);
    assert_eq!(pool.active(), 1);
}

#[test]
fn an_idle_worker_picked_by_last_use_blocks_further_eviction_until_exit() {
    let mut pool = HostPool::new(limits());
    let t = u64::from(u32::MAX);
    start(&mut pool, request(1, 1, 1, 1), 1, t - 3);
    start(&mut pool, request(2, 2, 2, 2), 2, t - 2);
    pool.release(2, t - 1);
    pool.release(1, t + 1);
    pool.submit(request(3, 3, 3, 3), t + 2);
    assert_eq!(pool.poll(t + 2), Some(Retire(2)));
    assert_eq!(pool.poll(t + 2), None);
    assert!(!pool.retiring(1));
    pool.exited(2);
    assert_eq!(pool.poll(t + 3), Some(Grant { ticket: 3, slot: 3 }));
}

#[test]
fn affinity_outlives_the_lease_even_when_the_new_route_has_a_free_lane() {
    let mut pool = HostPool::new(limits());
    start(&mut pool, request(1, 1, 1, 1), 1, 0);
    start(&mut pool, request(2, 1, 2, 1), 1, 1);
    pool.submit(request(3, 1, 1, 2), 2);
    assert_eq!(pool.poll(2), None);
    assert!(!pool.retiring(1));
    pool.release(1, 3);
    assert_eq!(pool.poll(3), Some(Retire(1)));
    start(&mut pool, request(4, 1, 4, 2), 4, 4);
    pool.release(2, 5);
    assert_eq!(pool.poll(5), None);
    pool.exited(1);
    assert_eq!(pool.poll(6), Some(Grant { ticket: 3, slot: 4 }));
    assert_eq!(pool.active(), 2);
}

#[test]
fn reaching_max_uses_reserves_the_worker_until_physical_exit() {
    let mut pool = HostPool::new(Limits {
        workers: 1,
        uses: 2,
        ..limits()
    });
    start(&mut pool, request(1, 1, 1, 1), 1, 0);
    pool.release(1, 1);
    assert!(!pool.retiring(1));
    start(&mut pool, request(2, 1, 2, 1), 1, 2);
    assert!(pool.retiring(1));
    pool.submit(request(3, 1, 3, 1), 3);
    assert_eq!(pool.poll(3), None);
    pool.release(2, 4);
    assert_eq!(pool.poll(4), None);
    assert_eq!(pool.active(), 0);
    pool.exited(1);
    assert_eq!(pool.poll(5), Some(Grant { ticket: 3, slot: 3 }));
}

#[test]
fn ephemeral_request_never_uses_a_warm_slot_even_with_the_same_route() {
    let mut pool = HostPool::new(limits());
    start(&mut pool, request(1, 1, 1, 1), 1, 0);
    let mut one_use = request(2, 1, 2, 1);
    one_use.ephemeral = true;
    start(&mut pool, one_use, 2, 1);
    assert!(pool.retiring(2));
    assert!(!pool.retiring(1));
}

#[test]
fn an_early_ephemeral_exit_does_not_release_its_session_twice() {
    let mut pool = HostPool::new(limits());
    let mut first = request(1, 1, 1, 1);
    first.ephemeral = true;
    start(&mut pool, first, 1, 0);
    assert!(pool.retiring(1));
    pool.exited(1);
    pool.submit(request(2, 1, 1, 2), 1);
    assert_eq!(pool.poll(1), None);
    pool.release(1, 2);
    assert_eq!(pool.poll(2), Some(Grant { ticket: 2, slot: 2 }));
    pool.release(1, 3);
    pool.exited(1);
    assert_eq!(pool.active(), 1);
    pool.submit(request(3, 1, 1, 2), 3);
    assert_eq!(pool.poll(3), None);
    pool.cancel(3);
    pool.release(2, 4);
    assert_eq!(pool.poll(4), None);
    assert_eq!(pool.next_delay(4), Some(75));
}

#[test]
fn eligible_requests_pass_a_quota_blocked_head_without_reordering_that_owner() {
    let mut pool = HostPool::new(Limits {
        active: 2,
        per_owner: 1,
        ..limits()
    });
    start(&mut pool, request(1, 1, 1, 1), 1, 0);
    for id in 2..=3 {
        pool.submit(request(id, 1, id as u8, 1), id.into());
        assert_eq!(pool.poll(id.into()), None);
    }
    pool.submit(request(4, 1, 4, 1), 4);
    assert_eq!(pool.poll(4), Some(Busy(4)));
    // The backlog is full but there is still an immediate permit for owner 2.
    start(&mut pool, request(5, 2, 5, 2), 5, 5);
    pool.submit(request(6, 3, 6, 3), 6);
    assert_eq!(pool.poll(6), Some(Busy(6)));
    pool.release(1, 7);
    assert_eq!(pool.poll(7), Some(Grant { ticket: 2, slot: 1 }));
    pool.release(5, 8);
    assert_eq!(pool.poll(8), None);
    pool.release(2, 9);
    assert_eq!(pool.poll(9), Some(Grant { ticket: 3, slot: 1 }));
}

#[test]
fn cancelling_and_expiring_blocked_tickets_keep_new_arrivals_eligible() {
    let mut pool = HostPool::new(Limits {
        per_owner: 1,
        pending: 3,
        ..limits()
    });
    start(&mut pool, request(1, 1, 1, 1), 1, 0);
    for id in 2..=4 {
        pool.submit(request(id, 1, id as u8, 1), id.into());
        assert_eq!(pool.poll(id.into()), None);
    }
    pool.cancel(3);
    start(&mut pool, request(5, 2, 5, 2), 5, 5);
    pool.release(5, 6);
    assert_eq!(pool.poll(6), None);
    assert_eq!(pool.poll(52), Some(Busy(2)));
    assert_eq!(pool.next_delay(52), Some(2));
    start(&mut pool, request(6, 2, 6, 2), 5, 53);
    pool.release(1, 53);
    assert_eq!(pool.poll(53), Some(Grant { ticket: 4, slot: 1 }));
}

#[test]
fn zero_backlog_rejects_only_requests_that_would_wait() {
    let mut pool = HostPool::new(Limits {
        pending: 0,
        active: 1,
        ..limits()
    });
    start(&mut pool, request(1, 1, 1, 1), 1, 0);
    pool.submit(request(2, 2, 2, 2), 1);
    assert_eq!(pool.poll(1), Some(Busy(2)));
    pool.release(1, 2);
    assert_eq!(pool.poll(2), None);
    start(&mut pool, request(3, 2, 2, 2), 3, 3);
}

#[test]
fn host_distinguishes_full_queue_and_elapsed_deadline() {
    use super::state::Action;
    let mut pool = HostPool::new(Limits {
        active: 1,
        pending: 1,
        ..limits()
    });
    start(&mut pool, request(1, 1, 1, 1), 1, 0);
    pool.submit(request(2, 2, 2, 2), 1);
    assert!(pool.poll_detailed(1).is_none());
    pool.submit(request(3, 3, 3, 3), 2);
    assert!(matches!(pool.poll_detailed(2), Some(Action::Overflow(r)) if r.ticket == 3));
    assert!(pool.poll_detailed(50).is_none());
    assert!(matches!(pool.poll_detailed(51), Some(Action::Timeout(r)) if r.ticket == 2));
    assert_eq!(pool.active(), 1);
}

#[test]
fn driver_mode_can_only_be_narrowed_and_single_use_routes_never_pool() {
    use super::route::{Mode::*, resolve};
    assert_eq!(resolve(Session, Shared, false, false, false), None);
    assert_eq!(resolve(Ephemeral, Session, false, false, false), None);
    assert_eq!(resolve(Shared, Session, false, true, false), Some(Session));
    assert_eq!(resolve(Shared, Shared, false, false, true), Some(Shared));
    for requested in [Ephemeral, Session, Shared] {
        assert_eq!(
            resolve(Shared, requested, false, true, true),
            Some(Ephemeral)
        );
        assert_eq!(
            resolve(Shared, requested, true, false, false),
            Some(Ephemeral)
        );
    }
}

#[test]
fn rejected_switches_cannot_retire_a_shared_or_idle_slot() {
    for pending in [0, 1] {
        let mut pool = HostPool::new(Limits {
            workers: 1,
            pending,
            ..limits()
        });
        start(&mut pool, request(1, 1, 1, 1), 1, 0);
        start(&mut pool, request(2, 1, 2, 1), 1, 1);
        let before = pool.stats();
        assert_eq!(pool.can_replace(request(9, 1, 1, 2), 2), pending == 1);
        assert!(pool.can_replace(request(9, 1, 1, 1), 2));
        assert_eq!(pool.stats(), before);
        assert_eq!(pool.uses(1), 2);
        pool.release(1, 2);
        if pending == 1 {
            pool.submit(request(3, 1, 2, 1), 3);
            assert_eq!(pool.poll(3), None);
        }
        pool.submit(request(4, 1, 1, 2), 4);
        assert_eq!(pool.poll(4), Some(Busy(4)));
        assert!(!pool.retiring(1));
        start(&mut pool, request(5, 1, 3, 1), 1, 5);
        pool.release(5, 6);
        pool.cancel_at(3, 7);
        pool.release(2, 8);
        if pending == 0 {
            pool.submit(request(6, 1, 1, 2), 9);
            assert_eq!(pool.poll(9), Some(Busy(6)));
            assert_eq!(pool.stats().idle, 1);
            start(&mut pool, request(7, 1, 1, 1), 1, 10);
        }
    }
}

#[test]
fn shared_metrics_account_for_cancellation_expiry_and_drain_once() {
    let mut pool = HostPool::new(Limits {
        active: 1,
        ..limits()
    });
    start(&mut pool, request(1, 1, 1, 1), 1, 0);
    for id in 2..=3 {
        pool.submit(request(id, 1, 1, 1), id.into());
        assert_eq!(pool.poll(id.into()), None);
    }
    pool.submit(request(4, 1, 1, 1), 4);
    assert_eq!(pool.poll(4), Some(Busy(4)));
    assert_eq!(pool.last_wait_ms(), 0);
    pool.cancel_at(2, 6);
    assert_eq!(pool.poll(55), Some(Busy(3)));
    assert_eq!(pool.last_wait_ms(), 52);
    pool.submit(request(5, 1, 1, 1), 56);
    assert_eq!(pool.poll(56), None);
    pool.drain(60);
    pool.drain(65);
    let s = pool.stats();
    assert!(s.draining);
    assert_eq!((s.active, s.retiring, s.pending), (1, 1, 0));
    assert_eq!(s.queue.waited, 3);
    assert_eq!(s.queue.max_wait_ms, 52);
    assert_eq!(s.queue.total_wait_ms, 60);
    assert_eq!((s.queue.timeouts, s.queue.overflows), (1, 1));
}
