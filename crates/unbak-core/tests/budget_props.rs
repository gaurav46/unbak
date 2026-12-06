//! Property-based tests for `ByteBudget`: concurrent acquire/split/merge/release/drop,
//! FIFO fairness, cancellation, close, and zero byte leaks.

use std::sync::{Arc, Mutex};

use proptest::prelude::*;
use tokio_util::sync::CancellationToken;
use unbak_core::{BudgetPermit, ByteBudget, Error};

#[derive(Debug, Clone)]
enum Op {
    Acquire(usize),
    TryAcquire(usize),
    Split(usize),
    Release(usize),
    Merge,
    DropOne,
}

fn arb_op(max_req: usize) -> impl Strategy<Value = Op> {
    prop_oneof![
        (0usize..=max_req).prop_map(Op::Acquire),
        (0usize..=max_req).prop_map(Op::TryAcquire),
        (0usize..=max_req).prop_map(Op::Split),
        (0usize..=max_req).prop_map(Op::Release),
        Just(Op::Merge),
        Just(Op::DropOne),
    ]
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(64))]

    #[test]
    fn sequential_and_concurrent_ops_never_leak_or_exceed_capacity(
        capacity in 64usize..=2048,
        worker_ops in prop::collection::vec(prop::collection::vec(arb_op(512), 1..=20), 2..=6),
    ) {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .expect("runtime");

        rt.block_on(async move {
            let budget = Arc::new(ByteBudget::new(capacity).expect("budget"));
            let mut handles = Vec::with_capacity(worker_ops.len());

            for ops in worker_ops {
                let b = Arc::clone(&budget);
                handles.push(tokio::spawn(async move {
                    let mut held: Vec<BudgetPermit> = Vec::new();
                    let max_worker_hold = capacity / 2;

                    for op in ops {
                        match op {
                            Op::Acquire(raw) => {
                                // Keep per-worker sum bounded so concurrent workers cannot
                                // circularly deadlock while holding permits across awaits.
                                let currently_held: usize = held.iter().map(BudgetPermit::bytes).sum();
                                let budget_room = max_worker_hold.saturating_sub(currently_held);
                                let req = raw.min(budget_room);
                                if req > 0 || raw == 0 {
                                    let permit = b.acquire(req).await.expect("in-range acquire");
                                    held.push(permit);
                                }
                            }
                            Op::TryAcquire(raw) => {
                                let res = b.try_acquire(raw);
                                if raw > capacity {
                                    assert!(matches!(res, Err(Error::BudgetExceeded { .. })));
                                } else if let Ok(Some(permit)) = res {
                                    held.push(permit);
                                }
                            }
                            Op::Split(raw) => {
                                if let Some(last) = held.last_mut() {
                                    let amt = if last.bytes() == 0 { 0 } else { raw % (last.bytes() + 1) };
                                    let split = last.split(amt).expect("valid split");
                                    held.push(split);
                                }
                            }
                            Op::Release(raw) => {
                                if let Some(last) = held.last_mut() {
                                    let amt = if last.bytes() == 0 { 0 } else { raw % (last.bytes() + 1) };
                                    last.release(amt).expect("valid release");
                                }
                            }
                            Op::Merge => {
                                if held.len() >= 2 {
                                    let b_perm = held.pop().expect("second");
                                    let a_perm = held.last_mut().expect("first");
                                    a_perm.merge(b_perm).expect("same-budget merge");
                                }
                            }
                            Op::DropOne => {
                                let _ = held.pop();
                            }
                        }

                        let stats = b.stats();
                        assert!(stats.in_use <= capacity);
                        assert!(stats.peak_in_use <= capacity);
                        // Periodically drop all permits so waiting peers make progress.
                        if held.len() > 4 {
                            held.clear();
                        }
                    }
                    drop(held);
                }));
            }

            for h in handles {
                h.await.expect("worker task");
            }

            let stats = budget.stats();
            assert_eq!(stats.in_use, 0, "zero byte leak after all workers finish");
            assert_eq!(budget.available(), capacity);
            assert!(stats.peak_in_use <= capacity);
        });
    }

    #[test]
    fn fifo_fairness_holds_for_arbitrary_waiter_sizes(
        sizes in prop::collection::vec(1usize..=64, 2..=8),
    ) {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("runtime");

        rt.block_on(async move {
            let capacity = 128usize;
            let budget = ByteBudget::new(capacity).expect("budget");
            let holder = budget.acquire(capacity).await.expect("holder");
            let order = Arc::new(Mutex::new(Vec::new()));
            let mut tasks = Vec::with_capacity(sizes.len());

            for (idx, sz) in sizes.iter().copied().enumerate() {
                let b = budget.clone();
                let o = Arc::clone(&order);
                let expected_waits = u64::try_from(idx + 1).expect("u64");
                tasks.push(tokio::spawn(async move {
                    let p = b.acquire(sz).await.expect("waiter");
                    o.lock().expect("lock").push(idx);
                    drop(p);
                }));
                while budget.stats().waits < expected_waits {
                    tokio::task::yield_now().await;
                }
                // Extra yield ensures the task has polled the semaphore acquire future and
                // registered in the FIFO wait queue before the next waiter starts.
                tokio::task::yield_now().await;
            }

            drop(holder);
            for t in tasks {
                t.await.expect("join");
            }

            let actual = order.lock().expect("lock").clone();
            let expected: Vec<usize> = (0..sizes.len()).collect();
            assert_eq!(actual, expected);
            assert_eq!(budget.stats().in_use, 0);
            assert_eq!(budget.available(), capacity);
        });
    }

    #[test]
    fn cancellation_and_close_never_leak_permits(
        waiter_sizes in prop::collection::vec(1usize..=100, 2..=10),
        cancel_mask in prop::collection::vec(any::<bool>(), 2..=10),
        close_after in any::<bool>(),
    ) {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("runtime");

        rt.block_on(async move {
            let capacity = 100usize;
            let budget = ByteBudget::new(capacity).expect("budget");
            let holder = budget.acquire(capacity).await.expect("holder");

            let mut tokens = Vec::new();
            let mut tasks = Vec::new();

            for (idx, sz) in waiter_sizes.iter().copied().enumerate() {
                let tok = CancellationToken::new();
                tokens.push((tok.clone(), cancel_mask[idx % cancel_mask.len()]));
                let b = budget.clone();
                let expected_waits = u64::try_from(idx + 1).expect("u64");
                tasks.push(tokio::spawn(async move {
                    b.acquire_cancellable(sz, &tok).await
                }));
                while budget.stats().waits < expected_waits {
                    tokio::task::yield_now().await;
                }
                tokio::task::yield_now().await;
            }

            for (tok, should_cancel) in &tokens {
                if *should_cancel {
                    tok.cancel();
                }
            }
            tokio::task::yield_now().await;

            if close_after {
                budget.close();
            }
            drop(holder);

            for (task, (_, was_cancelled)) in tasks.into_iter().zip(tokens) {
                let res = task.await.expect("join");
                if was_cancelled {
                    assert!(matches!(res, Err(Error::Cancelled)));
                } else if close_after {
                    assert!(matches!(res, Err(Error::BudgetClosed)));
                } else {
                    let permit = res.expect("un-cancelled waiter succeeds");
                    drop(permit);
                }
            }

            assert_eq!(budget.stats().in_use, 0);
            assert!(budget.stats().peak_in_use <= capacity);
            if !close_after {
                assert_eq!(budget.available(), capacity);
            }
        });
    }
}
