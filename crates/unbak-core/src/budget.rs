//! Bounded, FIFO-fair async byte allocator backed by [`tokio::sync::Semaphore`].

use std::fmt;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};

use tokio::sync::{OwnedSemaphorePermit, Semaphore, TryAcquireError};
use tokio_util::sync::CancellationToken;

use crate::error::{Error, Result};

/// Maximum single-budget capacity supported by [`ByteBudget`] (`u32::MAX` bytes, ~4 GiB).
///
/// Capping capacity at `u32::MAX` guarantees every in-range byte reservation fits losslessly
/// into Tokio's `Semaphore::acquire_many_owned(u32)` without chunking or deadlock risk.
pub const MAX_BUDGET_CAPACITY: usize = u32::MAX as usize;

/// Point-in-time snapshot of [`ByteBudget`] utilization and contention counters.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BudgetStats {
    /// Total configured capacity in bytes.
    pub capacity: usize,
    /// Bytes currently held by active [`BudgetPermit`]s.
    pub in_use: usize,
    /// High-water mark of `in_use` bytes since creation or the last [`ByteBudget::reset_peak`].
    pub peak_in_use: usize,
    /// Number of acquisitions that had to wait for permits to become available.
    pub waits: u64,
    /// Number of requests rejected due to exceeding capacity, `try_acquire` contention,
    /// cancellation, or a closed budget.
    pub rejections: u64,
}

struct Inner {
    capacity: usize,
    semaphore: Arc<Semaphore>,
    in_use: AtomicUsize,
    peak_in_use: AtomicUsize,
    waits: AtomicU64,
    rejections: AtomicU64,
}

impl Inner {
    fn record_acquire(&self, bytes: usize) {
        if bytes == 0 {
            return;
        }
        let prev = self.in_use.fetch_add(bytes, Ordering::AcqRel);
        let current = prev.saturating_add(bytes);
        self.peak_in_use.fetch_max(current, Ordering::AcqRel);
    }

    fn record_release(&self, bytes: usize) {
        if bytes == 0 {
            return;
        }
        self.in_use.fetch_sub(bytes, Ordering::AcqRel);
    }
}

/// Bounded, FIFO-fair async byte allocator shared across all stages inside a worker.
///
/// Every data-scaled allocation (read-ahead buffers, decompressed blocks, Arrow column builders,
/// in-flight sink payloads) reserves bytes through `ByteBudget` before allocating and holds the
/// returned [`BudgetPermit`] until the memory is freed.
///
/// # Examples
/// ```
/// # tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
/// use unbak_core::ByteBudget;
///
/// let budget = ByteBudget::new(1024)?;
/// let mut permit = budget.acquire(600).await?;
/// assert_eq!(budget.stats().in_use, 600);
///
/// let sub = permit.split(200)?;
/// assert_eq!(permit.bytes(), 400);
/// assert_eq!(sub.bytes(), 200);
/// drop(sub);
/// assert_eq!(budget.stats().in_use, 400);
/// # Ok::<(), unbak_core::Error>(())
/// # }).unwrap();
/// ```
#[derive(Clone)]
pub struct ByteBudget {
    inner: Arc<Inner>,
}

impl ByteBudget {
    /// Create a new `ByteBudget` with the given `capacity` in bytes.
    ///
    /// # Errors
    /// Returns [`Error::InvalidInput`] if `capacity > MAX_BUDGET_CAPACITY`.
    pub fn new(capacity: usize) -> Result<Self> {
        if capacity > MAX_BUDGET_CAPACITY {
            return Err(Error::data(
                "ByteBudget::new",
                format!("capacity {capacity} exceeds maximum {MAX_BUDGET_CAPACITY}"),
            ));
        }
        Ok(Self {
            inner: Arc::new(Inner {
                capacity,
                semaphore: Arc::new(Semaphore::new(capacity)),
                in_use: AtomicUsize::new(0),
                peak_in_use: AtomicUsize::new(0),
                waits: AtomicU64::new(0),
                rejections: AtomicU64::new(0),
            }),
        })
    }

    /// Total configured capacity in bytes.
    pub fn capacity(&self) -> usize {
        self.inner.capacity
    }

    /// Approximate bytes currently available without waiting.
    pub fn available(&self) -> usize {
        self.inner.semaphore.available_permits()
    }

    /// Snapshot current accounting counters.
    pub fn stats(&self) -> BudgetStats {
        BudgetStats {
            capacity: self.inner.capacity,
            in_use: self.inner.in_use.load(Ordering::Acquire),
            peak_in_use: self.inner.peak_in_use.load(Ordering::Acquire),
            waits: self.inner.waits.load(Ordering::Relaxed),
            rejections: self.inner.rejections.load(Ordering::Relaxed),
        }
    }

    /// Reset `peak_in_use` to the current `in_use` level.
    pub fn reset_peak(&self) {
        let current = self.inner.in_use.load(Ordering::Acquire);
        self.inner.peak_in_use.store(current, Ordering::Release);
        let latest = self.inner.in_use.load(Ordering::Acquire);
        self.inner.peak_in_use.fetch_max(latest, Ordering::AcqRel);
    }

    /// Close the budget, waking and failing all current and future waiters with
    /// [`Error::BudgetClosed`]. Existing permits remain valid until dropped.
    pub fn close(&self) {
        tracing::debug!(
            capacity = self.inner.capacity,
            in_use = self.inner.in_use.load(Ordering::Acquire),
            "closing ByteBudget"
        );
        self.inner.semaphore.close();
    }

    /// Returns `true` if [`Self::close`] has been called.
    pub fn is_closed(&self) -> bool {
        self.inner.semaphore.is_closed()
    }

    /// Reserve `bytes` asynchronously, waiting in FIFO order if insufficient bytes are available.
    ///
    /// A request with `bytes > capacity` fails immediately with [`Error::BudgetExceeded`]
    /// (`ErrorKind::Data`) rather than deadlocking.
    ///
    /// # Errors
    /// Returns [`Error::BudgetExceeded`] if `bytes > self.capacity()`, or [`Error::BudgetClosed`]
    /// if the budget is closed before permits are granted.
    pub async fn acquire(&self, bytes: usize) -> Result<BudgetPermit> {
        let permits = self.checked_permits(bytes)?;

        match Arc::clone(&self.inner.semaphore).try_acquire_many_owned(permits) {
            Ok(permit) => {
                self.inner.record_acquire(bytes);
                Ok(BudgetPermit {
                    inner: Arc::clone(&self.inner),
                    permit: Some(permit),
                    bytes,
                })
            }
            Err(TryAcquireError::Closed) => {
                self.inner.rejections.fetch_add(1, Ordering::Relaxed);
                Err(Error::BudgetClosed)
            }
            Err(TryAcquireError::NoPermits) => {
                self.inner.waits.fetch_add(1, Ordering::Relaxed);
                let permit = Arc::clone(&self.inner.semaphore)
                    .acquire_many_owned(permits)
                    .await
                    .map_err(|_| {
                        self.inner.rejections.fetch_add(1, Ordering::Relaxed);
                        Error::BudgetClosed
                    })?;
                self.inner.record_acquire(bytes);
                Ok(BudgetPermit {
                    inner: Arc::clone(&self.inner),
                    permit: Some(permit),
                    bytes,
                })
            }
        }
    }

    /// Attempt to reserve `bytes` without waiting.
    ///
    /// Returns `Ok(Some(permit))` if immediately available, or `Ok(None)` if insufficient bytes
    /// are currently free (incrementing `rejections`).
    ///
    /// # Errors
    /// Returns [`Error::BudgetExceeded`] if `bytes > self.capacity()`, or [`Error::BudgetClosed`]
    /// if the budget has been closed.
    pub fn try_acquire(&self, bytes: usize) -> Result<Option<BudgetPermit>> {
        let permits = self.checked_permits(bytes)?;

        match Arc::clone(&self.inner.semaphore).try_acquire_many_owned(permits) {
            Ok(permit) => {
                self.inner.record_acquire(bytes);
                Ok(Some(BudgetPermit {
                    inner: Arc::clone(&self.inner),
                    permit: Some(permit),
                    bytes,
                }))
            }
            Err(TryAcquireError::NoPermits) => {
                self.inner.rejections.fetch_add(1, Ordering::Relaxed);
                Ok(None)
            }
            Err(TryAcquireError::Closed) => {
                self.inner.rejections.fetch_add(1, Ordering::Relaxed);
                Err(Error::BudgetClosed)
            }
        }
    }

    /// Reserve `bytes` asynchronously, aborting cleanly with [`Error::Cancelled`] if `cancel`
    /// triggers before permits are granted.
    ///
    /// # Errors
    /// Returns [`Error::Cancelled`], [`Error::BudgetExceeded`], or [`Error::BudgetClosed`].
    pub async fn acquire_cancellable(
        &self,
        bytes: usize,
        cancel: &CancellationToken,
    ) -> Result<BudgetPermit> {
        if cancel.is_cancelled() {
            self.inner.rejections.fetch_add(1, Ordering::Relaxed);
            return Err(Error::Cancelled);
        }
        // Validate capacity upfront so oversized requests always report BudgetExceeded.
        let _ = self.checked_permits(bytes)?;

        tokio::select! {
            biased;
            () = cancel.cancelled() => {
                self.inner.rejections.fetch_add(1, Ordering::Relaxed);
                Err(Error::Cancelled)
            }
            res = self.acquire(bytes) => res,
        }
    }

    fn checked_permits(&self, bytes: usize) -> Result<u32> {
        if bytes > self.inner.capacity {
            self.inner.rejections.fetch_add(1, Ordering::Relaxed);
            return Err(Error::BudgetExceeded {
                requested: bytes,
                capacity: self.inner.capacity,
            });
        }
        u32::try_from(bytes).map_err(|_| {
            self.inner.rejections.fetch_add(1, Ordering::Relaxed);
            Error::BudgetExceeded {
                requested: bytes,
                capacity: self.inner.capacity,
            }
        })
    }
}

impl fmt::Debug for ByteBudget {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ByteBudget")
            .field("stats", &self.stats())
            .field("closed", &self.is_closed())
            .finish()
    }
}

/// RAII token representing a reservation of bytes from a [`ByteBudget`].
///
/// Dropping a `BudgetPermit` releases its bytes back to the owning budget. Permits can also be
/// sub-divided with [`Self::split`], partially released with [`Self::release`], or combined with
/// [`Self::merge`].
pub struct BudgetPermit {
    inner: Arc<Inner>,
    permit: Option<OwnedSemaphorePermit>,
    bytes: usize,
}

impl BudgetPermit {
    /// Number of bytes currently held by this permit.
    pub fn bytes(&self) -> usize {
        self.bytes
    }

    /// Split `bytes` off this permit into a new independent [`BudgetPermit`].
    ///
    /// Total `in_use` bytes remain unchanged.
    ///
    /// # Errors
    /// Returns [`Error::InvalidInput`] if `bytes > self.bytes()`.
    pub fn split(&mut self, bytes: usize) -> Result<BudgetPermit> {
        if bytes > self.bytes {
            return Err(Error::data(
                "BudgetPermit::split",
                format!(
                    "cannot split {bytes} bytes from permit holding {} bytes",
                    self.bytes
                ),
            ));
        }

        let remaining = self
            .bytes
            .checked_sub(bytes)
            .ok_or_else(|| Error::bug("checked_sub failed after bounds check"))?;

        let split_permit = self
            .permit
            .as_mut()
            .ok_or_else(|| Error::bug("BudgetPermit missing underlying semaphore permit"))?
            .split(bytes)
            .ok_or_else(|| Error::bug("semaphore permit split failed after bounds check"))?;

        self.bytes = remaining;

        Ok(BudgetPermit {
            inner: Arc::clone(&self.inner),
            permit: Some(split_permit),
            bytes,
        })
    }

    /// Release `bytes` early back to the owning [`ByteBudget`], retaining `self.bytes() - bytes`.
    ///
    /// # Errors
    /// Returns [`Error::InvalidInput`] if `bytes > self.bytes()`.
    pub fn release(&mut self, bytes: usize) -> Result<()> {
        let released = self.split(bytes)?;
        drop(released);
        Ok(())
    }

    /// Merge `other` into `self`, combining their held byte counts without changing total `in_use`.
    ///
    /// # Errors
    /// Returns [`Error::InvalidInput`] if `other` belongs to a different [`ByteBudget`].
    pub fn merge(&mut self, mut other: BudgetPermit) -> Result<()> {
        if !Arc::ptr_eq(&self.inner, &other.inner) {
            return Err(Error::data(
                "BudgetPermit::merge",
                "cannot merge permits from different ByteBudget instances",
            ));
        }

        let new_bytes = self
            .bytes
            .checked_add(other.bytes)
            .ok_or_else(|| Error::bug("BudgetPermit byte count overflow during merge"))?;

        let self_permit = self
            .permit
            .as_mut()
            .ok_or_else(|| Error::bug("self BudgetPermit missing underlying semaphore permit"))?;

        let other_permit = other
            .permit
            .take()
            .ok_or_else(|| Error::bug("other BudgetPermit missing underlying semaphore permit"))?;

        self_permit.merge(other_permit);
        self.bytes = new_bytes;
        other.bytes = 0;
        Ok(())
    }
}

impl Drop for BudgetPermit {
    fn drop(&mut self) {
        if self.bytes > 0 {
            self.inner.record_release(self.bytes);
            self.bytes = 0;
        }
        // Release semaphore permits *after* decrementing `in_use` so woken tasks can never
        // observe `in_use > capacity` or record `peak_in_use > capacity`.
        let _ = self.permit.take();
    }
}

impl fmt::Debug for BudgetPermit {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("BudgetPermit")
            .field("bytes", &self.bytes)
            .finish()
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use super::*;
    use crate::error::ErrorKind;

    #[tokio::test]
    async fn oversized_request_fails_immediately_without_deadlock() {
        let budget = ByteBudget::new(100).expect("budget");
        let err = budget
            .acquire(101)
            .await
            .expect_err("oversized request must fail");
        assert!(matches!(
            err,
            Error::BudgetExceeded {
                requested: 101,
                capacity: 100
            }
        ));
        assert_eq!(err.kind(), ErrorKind::Data);
        assert_eq!(budget.stats().rejections, 1);
        assert_eq!(budget.stats().in_use, 0);
    }

    #[tokio::test]
    async fn split_release_merge_and_reset_peak_maintain_exact_accounting() {
        let budget = ByteBudget::new(1000).expect("budget");
        let mut p1 = budget.acquire(600).await.expect("p1");
        let p2 = budget.acquire(300).await.expect("p2");
        assert_eq!(budget.stats().in_use, 900);
        assert_eq!(budget.stats().peak_in_use, 900);

        let sub = p1.split(250).expect("split");
        assert_eq!(p1.bytes(), 350);
        assert_eq!(sub.bytes(), 250);
        assert_eq!(budget.stats().in_use, 900);

        p1.release(150).expect("release");
        assert_eq!(p1.bytes(), 200);
        assert_eq!(budget.stats().in_use, 750);

        p1.merge(sub).expect("merge");
        assert_eq!(p1.bytes(), 450);
        assert_eq!(budget.stats().in_use, 750);

        drop(p2);
        assert_eq!(budget.stats().in_use, 450);
        assert_eq!(budget.stats().peak_in_use, 900);

        budget.reset_peak();
        assert_eq!(budget.stats().peak_in_use, 450);

        drop(p1);
        assert_eq!(budget.stats().in_use, 0);
        assert_eq!(budget.available(), 1000);
    }

    #[tokio::test]
    async fn merge_across_different_budgets_returns_error_without_panicking() {
        let b1 = ByteBudget::new(100).expect("b1");
        let b2 = ByteBudget::new(100).expect("b2");
        let mut p1 = b1.acquire(40).await.expect("p1");
        let p2 = b2.acquire(30).await.expect("p2");

        let err = p1
            .merge(p2)
            .expect_err("cross-budget merge must be rejected");
        assert_eq!(err.kind(), ErrorKind::Data);
        assert_eq!(b1.stats().in_use, 40);
        assert_eq!(b2.stats().in_use, 0);
    }

    #[tokio::test]
    async fn fifo_fairness_prevents_small_waiter_starving_large_waiter() {
        let budget = ByteBudget::new(100).expect("budget");
        let holder = budget.acquire(80).await.expect("holder");
        let order = Arc::new(Mutex::new(Vec::new()));

        let b_large = budget.clone();
        let o_large = Arc::clone(&order);
        let large_task = tokio::spawn(async move {
            let p = b_large.acquire(80).await.expect("large");
            o_large.lock().expect("lock").push("large");
            drop(p);
        });

        // Yield until large_task is parked on the semaphore queue.
        while budget.stats().waits < 1 {
            tokio::task::yield_now().await;
        }
        tokio::task::yield_now().await;

        let b_small = budget.clone();
        let o_small = Arc::clone(&order);
        let small_task = tokio::spawn(async move {
            let p = b_small.acquire(10).await.expect("small");
            o_small.lock().expect("lock").push("small");
            drop(p);
        });

        while budget.stats().waits < 2 {
            tokio::task::yield_now().await;
        }
        tokio::task::yield_now().await;

        drop(holder);
        large_task.await.expect("large join");
        small_task.await.expect("small join");

        assert_eq!(*order.lock().expect("lock"), vec!["large", "small"]);
        assert_eq!(budget.stats().in_use, 0);
    }

    #[tokio::test]
    async fn cancellation_and_close_release_cleanly() {
        let budget = ByteBudget::new(100).expect("budget");
        let holder = budget.acquire(100).await.expect("holder");
        let cancel = CancellationToken::new();

        let b_wait = budget.clone();
        let c_wait = cancel.clone();
        let waiter = tokio::spawn(async move { b_wait.acquire_cancellable(50, &c_wait).await });

        while budget.stats().waits < 1 {
            tokio::task::yield_now().await;
        }
        cancel.cancel();

        let err = waiter
            .await
            .expect("join")
            .expect_err("cancelled waiter fails");
        assert!(matches!(err, Error::Cancelled));

        drop(holder);
        assert_eq!(budget.stats().in_use, 0);
        assert_eq!(budget.available(), 100);

        budget.close();
        assert!(budget.is_closed());
        assert!(matches!(budget.acquire(1).await, Err(Error::BudgetClosed)));
        assert!(matches!(budget.try_acquire(1), Err(Error::BudgetClosed)));
    }

    #[tokio::test]
    async fn capacity_bounds_zero_bytes_split_errors_try_acquire_and_close_while_waiting() {
        // Capacity exceeding MAX_BUDGET_CAPACITY fails fast.
        if let Some(too_big) = MAX_BUDGET_CAPACITY.checked_add(1) {
            let err = ByteBudget::new(too_big).expect_err("oversized capacity must fail");
            assert_eq!(err.kind(), ErrorKind::Data);
        }

        let budget = ByteBudget::new(100).expect("budget");
        assert_eq!(budget.capacity(), 100);
        assert!(format!("{budget:?}").contains("ByteBudget"));

        // Zero-byte acquire & release maintains accounting cleanly.
        let zero = budget.acquire(0).await.expect("zero permit");
        assert_eq!(zero.bytes(), 0);
        assert!(format!("{zero:?}").contains("BudgetPermit"));
        drop(zero);
        assert_eq!(budget.stats().in_use, 0);

        // Pre-cancelled acquire_cancellable immediately returns Cancelled and increments rejections.
        let pre_cancel = CancellationToken::new();
        pre_cancel.cancel();
        let err = budget
            .acquire_cancellable(10, &pre_cancel)
            .await
            .expect_err("pre-cancelled must fail");
        assert!(matches!(err, Error::Cancelled));
        assert_eq!(budget.stats().rejections, 1);

        // try_acquire returns Ok(None) when exhausted and increments rejections.
        let mut p = budget.try_acquire(100).expect("try").expect("permit");
        assert!(budget.try_acquire(1).expect("try none").is_none());
        assert_eq!(budget.stats().rejections, 2);

        // split and release reject requests exceeding held bytes.
        assert!(matches!(p.split(101), Err(Error::InvalidInput { .. })));
        assert!(matches!(p.release(101), Err(Error::InvalidInput { .. })));

        // Closing the budget wakes a parked waiter with BudgetClosed.
        let b_wait = budget.clone();
        let waiter = tokio::spawn(async move { b_wait.acquire(10).await });
        while budget.stats().waits < 1 {
            tokio::task::yield_now().await;
        }
        budget.close();
        let wait_err = waiter
            .await
            .expect("join")
            .expect_err("closed budget must fail waiter");
        assert!(matches!(wait_err, Error::BudgetClosed));

        drop(p);
        assert_eq!(budget.stats().in_use, 0);
    }
}
