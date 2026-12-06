//! `ByteBudget`: the per-worker memory token allocator.
//!
//! Every allocation that scales with data (read-ahead, decompressed blocks, column builders,
//! in-flight writes) first acquires its size from the worker's `ByteBudget`, and holds the
//! returned [`BudgetPermit`] for as long as the memory is alive. Dropping the permit returns the
//! bytes. Because the budget is bounded and acquiring waits, a slow stage throttles the stages
//! that feed it instead of letting queues grow (ADR 0011).
//!
//! Semantics:
//!
//! - **Bounded.** Bytes held by live permits never exceed [`ByteBudget::capacity`]. A request
//!   larger than the capacity fails at once with [`BudgetError::ExceedsCapacity`] instead of
//!   waiting forever.
//! - **Fair.** Waiters are served first come, first served. A large request at the head of the
//!   queue is not starved by a stream of small ones; small requests behind it wait.
//! - **RAII.** Bytes return when the permit drops, including on error paths and when the
//!   future of a pending [`ByteBudget::acquire`] is dropped (cancellation-safe).
//! - **No hidden buffering.** The budget holds only a queue of waiting tasks; it never buffers
//!   data. A single request is at most `u32::MAX` bytes ([`MAX_REQUEST_BYTES`]).
//! - **Observable.** [`ByteBudget::stats`] reports bytes in use, peak use, and counts of
//!   acquisitions, waits and rejections.

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use tokio::sync::{OwnedSemaphorePermit, Semaphore, TryAcquireError};
use tokio_util::sync::CancellationToken;

use crate::error::ErrorClass;

/// The largest single request, in bytes.
pub const MAX_REQUEST_BYTES: u64 = u32::MAX as u64;

/// A byte budget request failed.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[non_exhaustive]
pub enum BudgetError {
    /// The request is larger than the whole budget, so it could never be granted.
    #[error("requested {requested} bytes, but the budget capacity is {capacity} bytes")]
    ExceedsCapacity {
        /// Bytes requested.
        requested: u64,
        /// Budget capacity.
        capacity: u64,
    },
    /// The request is larger than [`MAX_REQUEST_BYTES`]; split it.
    #[error("requested {requested} bytes in one request; the maximum is {MAX_REQUEST_BYTES}")]
    RequestTooLarge {
        /// Bytes requested.
        requested: u64,
    },
    /// [`ByteBudget::try_acquire`] found too few free bytes.
    #[error("requested {requested} bytes, but only {available} are free")]
    Exhausted {
        /// Bytes requested.
        requested: u64,
        /// Bytes free at the time of the request.
        available: u64,
    },
    /// The budget was closed (worker shutdown).
    #[error("the byte budget is closed")]
    Closed,
    /// The wait was cancelled through a [`CancellationToken`].
    #[error("waiting for the byte budget was cancelled")]
    Cancelled,
    /// A permit was split for more bytes than it holds.
    #[error("cannot split {requested} bytes from a permit holding {held}")]
    SplitTooLarge {
        /// Bytes asked for.
        requested: u64,
        /// Bytes the permit holds.
        held: u64,
    },
    /// Two permits from different budgets were merged.
    #[error("cannot merge permits from different byte budgets")]
    BudgetMismatch,
    /// The capacity does not fit the platform's semaphore.
    #[error("budget capacity {0} bytes is too large for this platform")]
    InvalidCapacity(u64),
}

impl BudgetError {
    /// The [`ErrorClass`] of this error.
    #[must_use]
    pub fn class(&self) -> ErrorClass {
        match self {
            Self::ExceedsCapacity { .. } | Self::RequestTooLarge { .. } => ErrorClass::Data,
            Self::Exhausted { .. } | Self::Closed | Self::Cancelled => ErrorClass::Transient,
            Self::SplitTooLarge { .. } | Self::BudgetMismatch | Self::InvalidCapacity(_) => {
                ErrorClass::Bug
            }
        }
    }
}

/// A snapshot of a budget's counters.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct BudgetStats {
    /// Total bytes the budget can grant.
    pub capacity: u64,
    /// Bytes held by live permits.
    pub in_use: u64,
    /// Highest `in_use` seen since creation or the last [`ByteBudget::reset_peak`].
    pub peak: u64,
    /// Non-zero requests granted.
    pub acquisitions: u64,
    /// Granted requests that had to wait.
    pub waits: u64,
    /// [`ByteBudget::try_acquire`] calls that found too few free bytes.
    pub rejections: u64,
}

#[derive(Debug)]
struct Inner {
    semaphore: Arc<Semaphore>,
    capacity: u64,
    in_use: AtomicU64,
    peak: AtomicU64,
    acquisitions: AtomicU64,
    waits: AtomicU64,
    rejections: AtomicU64,
}

impl Inner {
    fn record_grant(&self, bytes: u64, waited: bool) {
        let previous = self.in_use.fetch_add(bytes, Ordering::AcqRel);
        // Cannot overflow: in_use <= capacity, and bytes <= capacity - in_use was granted.
        let now = previous.saturating_add(bytes);
        self.peak.fetch_max(now, Ordering::AcqRel);
        self.acquisitions.fetch_add(1, Ordering::Relaxed);
        if waited {
            self.waits.fetch_add(1, Ordering::Relaxed);
        }
    }

    fn record_release(&self, bytes: u64) {
        self.in_use.fetch_sub(bytes, Ordering::AcqRel);
    }
}

/// A bounded, fair, async allocator of memory bytes, one per worker.
///
/// Cloning is cheap and shares the same budget.
///
/// ```
/// use unbak_core::ByteBudget;
///
/// # tokio::runtime::Builder::new_current_thread().build().unwrap().block_on(async {
/// let budget = ByteBudget::new(1024)?;
/// let block = budget.acquire(600).await?;      // waits if fewer than 600 bytes are free
/// assert!(budget.try_acquire(600).is_err());   // only 424 left
/// drop(block);                                 // bytes return on drop
/// assert_eq!(budget.stats().in_use, 0);
/// assert_eq!(budget.stats().peak, 600);
/// # Ok::<(), unbak_core::BudgetError>(())
/// # }).unwrap();
/// ```
#[derive(Debug, Clone)]
pub struct ByteBudget {
    inner: Arc<Inner>,
}

impl ByteBudget {
    /// A budget of `capacity` bytes.
    ///
    /// # Errors
    /// [`BudgetError::InvalidCapacity`] if `capacity` exceeds what the platform's semaphore holds.
    pub fn new(capacity: u64) -> Result<Self, BudgetError> {
        let permits = usize::try_from(capacity)
            .ok()
            .filter(|p| *p <= Semaphore::MAX_PERMITS)
            .ok_or(BudgetError::InvalidCapacity(capacity))?;
        Ok(Self {
            inner: Arc::new(Inner {
                semaphore: Arc::new(Semaphore::new(permits)),
                capacity,
                in_use: AtomicU64::new(0),
                peak: AtomicU64::new(0),
                acquisitions: AtomicU64::new(0),
                waits: AtomicU64::new(0),
                rejections: AtomicU64::new(0),
            }),
        })
    }

    /// Total bytes this budget can grant.
    #[must_use]
    pub fn capacity(&self) -> u64 {
        self.inner.capacity
    }

    /// Bytes not held by any permit right now (a snapshot; it may change at once).
    #[must_use]
    pub fn available(&self) -> u64 {
        u64::try_from(self.inner.semaphore.available_permits()).unwrap_or(u64::MAX)
    }

    /// A snapshot of the counters.
    #[must_use]
    pub fn stats(&self) -> BudgetStats {
        BudgetStats {
            capacity: self.inner.capacity,
            in_use: self.inner.in_use.load(Ordering::Acquire),
            peak: self.inner.peak.load(Ordering::Acquire),
            acquisitions: self.inner.acquisitions.load(Ordering::Relaxed),
            waits: self.inner.waits.load(Ordering::Relaxed),
            rejections: self.inner.rejections.load(Ordering::Relaxed),
        }
    }

    /// Resets the peak to the current use, for example at the start of a partition.
    pub fn reset_peak(&self) {
        let now = self.inner.in_use.load(Ordering::Acquire);
        self.inner.peak.store(now, Ordering::Release);
    }

    /// Closes the budget: pending and future requests fail with [`BudgetError::Closed`]. Permits
    /// already granted stay valid and still return their bytes on drop.
    pub fn close(&self) {
        self.inner.semaphore.close();
    }

    /// `true` once [`ByteBudget::close`] was called.
    #[must_use]
    pub fn is_closed(&self) -> bool {
        self.inner.semaphore.is_closed()
    }

    fn check_request(&self, bytes: u64) -> Result<u32, BudgetError> {
        if bytes > self.inner.capacity {
            return Err(BudgetError::ExceedsCapacity {
                requested: bytes,
                capacity: self.inner.capacity,
            });
        }
        u32::try_from(bytes).map_err(|_| BudgetError::RequestTooLarge { requested: bytes })
    }

    fn empty_permit(&self) -> BudgetPermit {
        BudgetPermit {
            bytes: 0,
            permit: None,
            inner: Arc::clone(&self.inner),
        }
    }

    fn granted(&self, bytes: u64, permit: OwnedSemaphorePermit, waited: bool) -> BudgetPermit {
        self.inner.record_grant(bytes, waited);
        BudgetPermit {
            bytes,
            permit: Some(permit),
            inner: Arc::clone(&self.inner),
        }
    }

    /// Waits until `bytes` are free, then takes them. A zero-byte request succeeds at once.
    ///
    /// Cancellation-safe: dropping the returned future before it completes takes nothing and
    /// leaves the queue.
    ///
    /// # Errors
    /// [`BudgetError::ExceedsCapacity`], [`BudgetError::RequestTooLarge`] or
    /// [`BudgetError::Closed`].
    pub async fn acquire(&self, bytes: u64) -> Result<BudgetPermit, BudgetError> {
        if bytes == 0 {
            return Ok(self.empty_permit());
        }
        let n = self.check_request(bytes)?;
        let semaphore = Arc::clone(&self.inner.semaphore);
        match Arc::clone(&semaphore).try_acquire_many_owned(n) {
            Ok(permit) => return Ok(self.granted(bytes, permit, false)),
            Err(TryAcquireError::Closed) => return Err(BudgetError::Closed),
            Err(TryAcquireError::NoPermits) => {}
        }
        tracing::trace!(bytes, "waiting for byte budget");
        let permit = semaphore
            .acquire_many_owned(n)
            .await
            .map_err(|_| BudgetError::Closed)?;
        Ok(self.granted(bytes, permit, true))
    }

    /// Like [`ByteBudget::acquire`], but gives up with [`BudgetError::Cancelled`] when `cancel`
    /// fires first.
    ///
    /// # Errors
    /// As [`ByteBudget::acquire`], plus [`BudgetError::Cancelled`].
    pub async fn acquire_cancellable(
        &self,
        bytes: u64,
        cancel: &CancellationToken,
    ) -> Result<BudgetPermit, BudgetError> {
        tokio::select! {
            biased;
            () = cancel.cancelled() => Err(BudgetError::Cancelled),
            result = self.acquire(bytes) => result,
        }
    }

    /// Takes `bytes` only if they are free right now and nobody is queued ahead.
    ///
    /// # Errors
    /// [`BudgetError::Exhausted`] when the bytes are not free, plus the request errors of
    /// [`ByteBudget::acquire`].
    pub fn try_acquire(&self, bytes: u64) -> Result<BudgetPermit, BudgetError> {
        if bytes == 0 {
            return Ok(self.empty_permit());
        }
        let n = self.check_request(bytes)?;
        match Arc::clone(&self.inner.semaphore).try_acquire_many_owned(n) {
            Ok(permit) => Ok(self.granted(bytes, permit, false)),
            Err(TryAcquireError::Closed) => Err(BudgetError::Closed),
            Err(TryAcquireError::NoPermits) => {
                self.inner.rejections.fetch_add(1, Ordering::Relaxed);
                Err(BudgetError::Exhausted {
                    requested: bytes,
                    available: self.available(),
                })
            }
        }
    }
}

/// Bytes held from a [`ByteBudget`]. Dropping it returns them.
///
/// Not `Clone`: each byte is held by exactly one permit. Use [`BudgetPermit::split`] to hand part
/// of a reservation to another owner and [`BudgetPermit::merge`] to combine reservations.
#[derive(Debug)]
#[must_use = "dropping a permit returns its bytes at once"]
pub struct BudgetPermit {
    bytes: u64,
    permit: Option<OwnedSemaphorePermit>,
    inner: Arc<Inner>,
}

impl BudgetPermit {
    /// Bytes this permit holds.
    #[must_use]
    pub fn bytes(&self) -> u64 {
        self.bytes
    }

    /// Moves `bytes` of this permit into a new permit.
    ///
    /// ```
    /// # use unbak_core::ByteBudget;
    /// let budget = ByteBudget::new(100)?;
    /// let mut whole = budget.try_acquire(100)?;
    /// let part = whole.split(30)?;
    /// assert_eq!((whole.bytes(), part.bytes()), (70, 30));
    /// drop(part);
    /// assert_eq!(budget.stats().in_use, 70);
    /// # Ok::<(), unbak_core::BudgetError>(())
    /// ```
    ///
    /// # Errors
    /// [`BudgetError::SplitTooLarge`] if `bytes` exceeds [`BudgetPermit::bytes`].
    pub fn split(&mut self, bytes: u64) -> Result<Self, BudgetError> {
        let too_large = BudgetError::SplitTooLarge {
            requested: bytes,
            held: self.bytes,
        };
        let remaining = self.bytes.checked_sub(bytes).ok_or(too_large.clone())?;
        if bytes == 0 {
            return Ok(Self {
                bytes: 0,
                permit: None,
                inner: Arc::clone(&self.inner),
            });
        }
        let n = usize::try_from(bytes).map_err(|_| too_large.clone())?;
        let part = self
            .permit
            .as_mut()
            .and_then(|p| p.split(n))
            .ok_or(too_large)?;
        self.bytes = remaining;
        if remaining == 0 {
            // The semaphore permit is now empty; drop it so the invariant
            // `permit.is_none() == (bytes == 0)` holds.
            self.permit = None;
        }
        Ok(Self {
            bytes,
            permit: Some(part),
            inner: Arc::clone(&self.inner),
        })
    }

    /// Returns `bytes` of this permit to the budget early, for example after a buffer shrinks.
    ///
    /// # Errors
    /// [`BudgetError::SplitTooLarge`] if `bytes` exceeds [`BudgetPermit::bytes`].
    pub fn release(&mut self, bytes: u64) -> Result<(), BudgetError> {
        self.split(bytes).map(drop)
    }

    /// Absorbs `other` into this permit.
    ///
    /// # Errors
    /// [`BudgetError::BudgetMismatch`] if the permits come from different budgets; `other` is
    /// dropped (its bytes returned) in that case.
    pub fn merge(&mut self, mut other: Self) -> Result<(), BudgetError> {
        if !Arc::ptr_eq(&self.inner, &other.inner) {
            return Err(BudgetError::BudgetMismatch);
        }
        let Some(their) = other.permit.take() else {
            return Ok(());
        };
        let bytes = std::mem::take(&mut other.bytes);
        // Both permits are bounded by the same capacity, so the sum fits in u64.
        self.bytes = self.bytes.saturating_add(bytes);
        match self.permit.as_mut() {
            Some(mine) => mine.merge(their),
            None => self.permit = Some(their),
        }
        Ok(())
    }
}

impl Drop for BudgetPermit {
    fn drop(&mut self) {
        if let Some(permit) = self.permit.take() {
            // Lower the counter before the semaphore releases, so `in_use` never exceeds the
            // bytes actually held.
            self.inner.record_release(self.bytes);
            drop(permit);
        }
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::arithmetic_side_effects)]

    use super::*;
    use std::pin::pin;
    use std::task::Poll;

    #[test]
    fn rejects_requests_above_capacity() {
        let budget = ByteBudget::new(10).unwrap();
        assert_eq!(
            budget.try_acquire(11).unwrap_err(),
            BudgetError::ExceedsCapacity {
                requested: 11,
                capacity: 10
            }
        );
    }

    #[test]
    fn rejects_single_requests_above_u32() {
        let budget = ByteBudget::new(MAX_REQUEST_BYTES + 10).unwrap();
        assert!(matches!(
            budget.try_acquire(MAX_REQUEST_BYTES + 1),
            Err(BudgetError::RequestTooLarge { .. })
        ));
        assert!(budget.try_acquire(MAX_REQUEST_BYTES).is_ok());
    }

    #[test]
    fn zero_byte_requests_always_succeed() {
        let budget = ByteBudget::new(0).unwrap();
        let p = budget.try_acquire(0).unwrap();
        assert_eq!(p.bytes(), 0);
        assert_eq!(budget.stats().acquisitions, 0);
    }

    #[test]
    fn try_acquire_counts_rejections_and_reports_free_bytes() {
        let budget = ByteBudget::new(10).unwrap();
        let _held = budget.try_acquire(7).unwrap();
        assert_eq!(
            budget.try_acquire(4).unwrap_err(),
            BudgetError::Exhausted {
                requested: 4,
                available: 3
            }
        );
        assert_eq!(budget.stats().rejections, 1);
    }

    #[test]
    fn split_release_and_merge_keep_accounting_exact() {
        let budget = ByteBudget::new(100).unwrap();
        let mut a = budget.try_acquire(60).unwrap();
        let b = a.split(20).unwrap();
        assert!(matches!(
            a.split(41),
            Err(BudgetError::SplitTooLarge { .. })
        ));
        a.release(10).unwrap();
        assert_eq!(budget.stats().in_use, 50);
        assert_eq!(budget.available(), 50);
        a.merge(b).unwrap();
        assert_eq!(a.bytes(), 50);
        let rest = a.split(50).unwrap();
        assert_eq!(a.bytes(), 0);
        drop(a);
        assert_eq!(budget.stats().in_use, 50);
        drop(rest);
        assert_eq!(budget.stats().in_use, 0);
        assert_eq!(budget.available(), 100);
    }

    #[test]
    fn merge_across_budgets_is_rejected() {
        let one = ByteBudget::new(10).unwrap();
        let two = ByteBudget::new(10).unwrap();
        let mut a = one.try_acquire(5).unwrap();
        let b = two.try_acquire(5).unwrap();
        assert_eq!(a.merge(b), Err(BudgetError::BudgetMismatch));
        assert_eq!(two.stats().in_use, 0);
        assert_eq!(two.available(), 10);
        assert_eq!(a.bytes(), 5);
    }

    #[tokio::test]
    async fn waiters_are_served_in_fifo_order() {
        let budget = ByteBudget::new(10).unwrap();
        let mut all = budget.acquire(10).await.unwrap();
        let mut big = pin!(budget.acquire(8));
        let mut small = pin!(budget.acquire(2));
        assert!(futures::poll!(big.as_mut()).is_pending());
        assert!(futures::poll!(small.as_mut()).is_pending());

        // Two bytes come back, but the 8-byte request is first in line: the 2-byte request
        // behind it must not jump the queue.
        all.release(2).unwrap();
        assert!(futures::poll!(small.as_mut()).is_pending());
        assert!(futures::poll!(big.as_mut()).is_pending());

        all.release(6).unwrap();
        let Poll::Ready(big_permit) = futures::poll!(big.as_mut()) else {
            panic!("8 bytes are free; the head waiter must be granted");
        };
        assert!(futures::poll!(small.as_mut()).is_pending());
        drop(all);
        let Poll::Ready(small_permit) = futures::poll!(small.as_mut()) else {
            panic!("2 bytes are free");
        };
        assert_eq!(
            big_permit.unwrap().bytes() + small_permit.unwrap().bytes(),
            10
        );
        assert_eq!(budget.stats().waits, 2);
        assert_eq!(budget.stats().peak, 10);
    }

    #[tokio::test]
    async fn dropping_a_pending_acquire_takes_nothing() {
        let budget = ByteBudget::new(10).unwrap();
        let held = budget.acquire(10).await.unwrap();
        {
            let mut pending = pin!(budget.acquire(5));
            assert!(futures::poll!(pending.as_mut()).is_pending());
        }
        drop(held);
        assert_eq!(budget.available(), 10);
        assert_eq!(budget.stats().in_use, 0);
    }

    #[tokio::test]
    async fn close_fails_waiters_but_keeps_granted_permits() {
        let budget = ByteBudget::new(10).unwrap();
        let held = budget.acquire(10).await.unwrap();
        let mut pending = pin!(budget.acquire(1));
        assert!(futures::poll!(pending.as_mut()).is_pending());
        budget.close();
        assert!(budget.is_closed());
        assert_eq!(pending.await.unwrap_err(), BudgetError::Closed);
        assert_eq!(budget.try_acquire(1).unwrap_err(), BudgetError::Closed);
        drop(held);
        assert_eq!(budget.stats().in_use, 0);
    }

    #[tokio::test]
    async fn cancellation_token_interrupts_a_wait() {
        let budget = ByteBudget::new(10).unwrap();
        let _held = budget.acquire(10).await.unwrap();
        let cancel = CancellationToken::new();
        cancel.cancel();
        assert_eq!(
            budget.acquire_cancellable(1, &cancel).await.unwrap_err(),
            BudgetError::Cancelled
        );
        let fresh = CancellationToken::new();
        drop(_held);
        assert_eq!(
            budget.acquire_cancellable(4, &fresh).await.unwrap().bytes(),
            4
        );
    }

    #[test]
    fn reset_peak_starts_from_current_use() {
        let budget = ByteBudget::new(10).unwrap();
        let a = budget.try_acquire(8).unwrap();
        drop(a);
        let _b = budget.try_acquire(3).unwrap();
        assert_eq!(budget.stats().peak, 8);
        budget.reset_peak();
        assert_eq!(budget.stats().peak, 3);
    }

    #[test]
    fn error_classes() {
        assert_eq!(BudgetError::Closed.class(), ErrorClass::Transient);
        assert_eq!(
            BudgetError::ExceedsCapacity {
                requested: 2,
                capacity: 1
            }
            .class(),
            ErrorClass::Data
        );
        assert_eq!(BudgetError::BudgetMismatch.class(), ErrorClass::Bug);
    }
}
