//! Property tests for the `ByteBudget` invariants (ADR 0011):
//!
//! 1. Bytes held by live permits never exceed the capacity (never over-commits).
//! 2. `stats().in_use` always equals the bytes held by live permits.
//! 3. `peak` is at least every `in_use` seen and never above the capacity.
//! 4. Once every permit is dropped, all bytes are back (permits always return).
#![allow(
    missing_docs,
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::arithmetic_side_effects,
    clippy::indexing_slicing
)]

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use proptest::prelude::*;
use unbak_core::{BudgetError, BudgetPermit, ByteBudget};

#[derive(Debug, Clone)]
enum Op {
    TryAcquire(u64),
    Drop(usize),
    Split(usize, u64),
    Release(usize, u64),
    Merge(usize, usize),
    ResetPeak,
}

fn op(capacity: u64) -> impl Strategy<Value = Op> {
    prop_oneof![
        4 => (0..=capacity + 2).prop_map(Op::TryAcquire),
        2 => any::<usize>().prop_map(Op::Drop),
        1 => (any::<usize>(), 0..=capacity).prop_map(|(i, b)| Op::Split(i, b)),
        1 => (any::<usize>(), 0..=capacity).prop_map(|(i, b)| Op::Release(i, b)),
        1 => (any::<usize>(), any::<usize>()).prop_map(|(i, j)| Op::Merge(i, j)),
        1 => Just(Op::ResetPeak),
    ]
}

fn held(permits: &[BudgetPermit]) -> u64 {
    permits.iter().map(BudgetPermit::bytes).sum()
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(512))]

    /// Any sequence of synchronous operations keeps the accounting exact.
    #[test]
    fn sequential_ops_keep_invariants(
        (capacity, ops) in (0u64..=64).prop_flat_map(|c| (Just(c), prop::collection::vec(op(c), 0..64)))
    ) {
        let budget = ByteBudget::new(capacity).unwrap();
        let mut permits: Vec<BudgetPermit> = Vec::new();
        for op in ops {
            match op {
                Op::TryAcquire(bytes) => match budget.try_acquire(bytes) {
                    Ok(p) => {
                        prop_assert_eq!(p.bytes(), bytes);
                        permits.push(p);
                    }
                    Err(BudgetError::Exhausted { available, .. }) => {
                        prop_assert!(held(&permits) + bytes > capacity);
                        prop_assert_eq!(available, capacity - held(&permits));
                    }
                    Err(BudgetError::ExceedsCapacity { .. }) => prop_assert!(bytes > capacity),
                    Err(e) => prop_assert!(false, "unexpected {e}"),
                },
                Op::Drop(i) if !permits.is_empty() => {
                    let idx = i % permits.len();
                    drop(permits.swap_remove(idx));
                }
                Op::Split(i, bytes) if !permits.is_empty() => {
                    let idx = i % permits.len();
                    let before = permits[idx].bytes();
                    match permits[idx].split(bytes) {
                        Ok(part) => {
                            prop_assert_eq!(part.bytes() + permits[idx].bytes(), before);
                            permits.push(part);
                        }
                        Err(_) => prop_assert!(bytes > before),
                    }
                }
                Op::Release(i, bytes) if !permits.is_empty() => {
                    let idx = i % permits.len();
                    let before = permits[idx].bytes();
                    match permits[idx].release(bytes) {
                        Ok(()) => prop_assert_eq!(permits[idx].bytes(), before - bytes),
                        Err(_) => prop_assert!(bytes > before),
                    }
                }
                Op::Merge(i, j) if permits.len() >= 2 => {
                    let a = i % permits.len();
                    let b = j % permits.len();
                    if a != b {
                        let other = permits.swap_remove(b);
                        let target = if a == permits.len() { b } else { a };
                        let total = permits[target].bytes() + other.bytes();
                        permits[target].merge(other).unwrap();
                        prop_assert_eq!(permits[target].bytes(), total);
                    }
                }
                Op::ResetPeak => budget.reset_peak(),
                _ => {}
            }
            let stats = budget.stats();
            prop_assert!(held(&permits) <= capacity);
            prop_assert_eq!(stats.in_use, held(&permits));
            prop_assert_eq!(budget.available(), capacity - held(&permits));
            prop_assert!(stats.peak >= stats.in_use);
            prop_assert!(stats.peak <= capacity);
        }
        drop(permits);
        prop_assert_eq!(budget.stats().in_use, 0);
        prop_assert_eq!(budget.available(), capacity);
    }

    /// Many concurrent tasks acquiring and releasing random sizes never over-commit, and every
    /// byte comes back.
    #[test]
    fn concurrent_acquires_never_over_commit(
        capacity in 1u64..=256,
        requests in prop::collection::vec((1u64..=256, 0u32..=8), 1..48),
    ) {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(4)
            .build()
            .unwrap();
        runtime.block_on(async move {
            let budget = ByteBudget::new(capacity).unwrap();
            let observed_max = Arc::new(AtomicU64::new(0));
            let mut tasks = Vec::new();
            for (bytes, hold_yields) in requests {
                let bytes = bytes.min(capacity);
                let budget = budget.clone();
                let observed_max = Arc::clone(&observed_max);
                tasks.push(tokio::spawn(async move {
                    let permit = budget.acquire(bytes).await.unwrap();
                    let in_use = budget.stats().in_use;
                    observed_max.fetch_max(in_use, Ordering::SeqCst);
                    assert!(in_use <= budget.capacity());
                    for _ in 0..hold_yields {
                        tokio::task::yield_now().await;
                    }
                    drop(permit);
                }));
            }
            for task in tasks {
                task.await.unwrap();
            }
            let stats = budget.stats();
            assert_eq!(stats.in_use, 0);
            assert_eq!(budget.available(), capacity);
            assert!(stats.peak <= capacity);
            assert!(stats.peak >= observed_max.load(Ordering::SeqCst));
        });
    }
}
