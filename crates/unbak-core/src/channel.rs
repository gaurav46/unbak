//! Cancellable bounded `tokio::sync::mpsc` channel helpers shared across pipeline crates.
//!
//! Streaming sources and workers pass budgeted batches and control signals across bounded
//! `mpsc` channels while honoring cooperative [`CancellationToken`] shutdown. Every helper in
//! this module performs a fast-path `cancel.is_cancelled()` check before polling the channel
//! and uses a `biased;` `tokio::select!` so cancellation always takes priority over channel
//! readiness.

use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

/// Outcome of a cancellable send on a bounded [`mpsc::Sender`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SendOutcome {
    /// The item was sent into the channel.
    Sent,
    /// The receiver was dropped before the item could be sent.
    Closed,
    /// The cancellation token fired before the item was sent.
    Cancelled,
}

/// Outcome of a cancellable permit reservation on a bounded [`mpsc::Sender`].
#[derive(Debug)]
pub enum ReserveOutcome<'a, T> {
    /// A channel slot was reserved and can be committed synchronously via [`mpsc::Permit::send`].
    Permit(mpsc::Permit<'a, T>),
    /// The receiver was dropped before a slot could be reserved.
    Closed,
    /// The cancellation token fired before a slot was reserved.
    Cancelled,
}

/// Outcome of a cancellable receive on a bounded [`mpsc::Receiver`].
#[derive(Debug, PartialEq, Eq)]
pub enum RecvOutcome<T> {
    /// An item was received from the channel.
    Item(T),
    /// All senders were dropped and no buffered items remain.
    Closed,
    /// The cancellation token fired before an item was received.
    Cancelled,
}

/// Send `item` on `tx`, aborting cooperatively if `cancel` is triggered.
///
/// Checks `cancel.is_cancelled()` up front and biases `tokio::select!` toward cancellation so
/// already-cancelled callers return [`SendOutcome::Cancelled`] even when the channel has
/// available capacity.
pub async fn send_cancellable<T>(
    tx: &mpsc::Sender<T>,
    cancel: &CancellationToken,
    item: T,
) -> SendOutcome {
    if cancel.is_cancelled() {
        return SendOutcome::Cancelled;
    }
    tokio::select! {
        biased;
        () = cancel.cancelled() => SendOutcome::Cancelled,
        res = tx.send(item) => {
            if res.is_ok() {
                SendOutcome::Sent
            } else {
                SendOutcome::Closed
            }
        }
    }
}

/// Synchronously send `item` on `tx` from a blocking thread, aborting cooperatively if `cancel`
/// is triggered.
///
/// Checks `cancel.is_cancelled()` before entering `rt_handle.block_on(...)` so already-cancelled
/// callers return [`SendOutcome::Cancelled`] immediately without entering the Tokio runtime.
///
/// # Panics
///
/// Callers must invoke this function from a blocking thread outside an active Tokio runtime
/// context (for example, inside `tokio::task::spawn_blocking` or a dedicated OS thread).
/// Calling [`tokio::runtime::Handle::block_on`] from inside an async worker thread panics when
/// `cancel` is not already cancelled.
pub fn send_cancellable_blocking<T>(
    rt_handle: &tokio::runtime::Handle,
    tx: &mpsc::Sender<T>,
    cancel: &CancellationToken,
    item: T,
) -> SendOutcome {
    if cancel.is_cancelled() {
        return SendOutcome::Cancelled;
    }
    rt_handle.block_on(send_cancellable(tx, cancel, item))
}

/// Reserve a send permit on `tx`, aborting cooperatively if `cancel` is triggered.
///
/// Checks `cancel.is_cancelled()` up front and biases `tokio::select!` toward cancellation so
/// already-cancelled callers return [`ReserveOutcome::Cancelled`] even when the channel has
/// available capacity.
pub async fn reserve_cancellable<'a, T>(
    tx: &'a mpsc::Sender<T>,
    cancel: &CancellationToken,
) -> ReserveOutcome<'a, T> {
    if cancel.is_cancelled() {
        return ReserveOutcome::Cancelled;
    }
    tokio::select! {
        biased;
        () = cancel.cancelled() => ReserveOutcome::Cancelled,
        res = tx.reserve() => match res {
            Ok(permit) => ReserveOutcome::Permit(permit),
            Err(_) => ReserveOutcome::Closed,
        }
    }
}

/// Receive the next item from `rx`, aborting cooperatively if `cancel` is triggered.
///
/// Checks `cancel.is_cancelled()` up front and biases `tokio::select!` toward cancellation so
/// already-cancelled callers return [`RecvOutcome::Cancelled`] even when items are already
/// buffered in the channel.
pub async fn recv_cancellable<T>(
    rx: &mut mpsc::Receiver<T>,
    cancel: &CancellationToken,
) -> RecvOutcome<T> {
    if cancel.is_cancelled() {
        return RecvOutcome::Cancelled;
    }
    tokio::select! {
        biased;
        () = cancel.cancelled() => RecvOutcome::Cancelled,
        item = rx.recv() => match item {
            Some(value) => RecvOutcome::Item(value),
            None => RecvOutcome::Closed,
        }
    }
}

#[cfg(test)]
mod tests {
    use std::future::Future;
    use std::pin::pin;
    use std::task::{Context, Poll, Waker};

    use tokio::sync::mpsc;
    use tokio_util::sync::CancellationToken;

    use super::{
        RecvOutcome, ReserveOutcome, SendOutcome, recv_cancellable, reserve_cancellable,
        send_cancellable, send_cancellable_blocking,
    };

    #[tokio::test]
    async fn send_cancellable_sent_closed_and_precancelled() {
        let cancel = CancellationToken::new();
        let (tx, mut rx) = mpsc::channel::<u32>(1);

        assert_eq!(send_cancellable(&tx, &cancel, 42).await, SendOutcome::Sent);
        assert_eq!(rx.try_recv(), Ok(42));

        // Pre-cancelled fast path returns Cancelled even on a ready channel without sending.
        let precancelled = CancellationToken::new();
        precancelled.cancel();
        assert_eq!(
            send_cancellable(&tx, &precancelled, 99).await,
            SendOutcome::Cancelled
        );
        assert_eq!(rx.try_recv(), Err(mpsc::error::TryRecvError::Empty));

        // Dropping receiver yields Closed.
        drop(rx);
        assert_eq!(
            send_cancellable(&tx, &cancel, 100).await,
            SendOutcome::Closed
        );
    }

    #[tokio::test]
    async fn send_cancellable_biased_when_channel_and_cancel_both_ready() {
        let cancel = CancellationToken::new();
        let (tx, mut rx) = mpsc::channel::<u32>(1);

        // Fill channel so the first poll registers both select branches and returns Pending.
        assert_eq!(tx.try_send(1), Ok(()));

        let mut fut = pin!(send_cancellable(&tx, &cancel, 2));
        let mut cx = Context::from_waker(Waker::noop());
        assert_eq!(fut.as_mut().poll(&mut cx), Poll::Pending);

        // Free capacity AND cancel before polling again: biased select must choose Cancelled.
        assert_eq!(rx.try_recv(), Ok(1));
        cancel.cancel();

        assert_eq!(
            fut.as_mut().poll(&mut cx),
            Poll::Ready(SendOutcome::Cancelled)
        );
        assert_eq!(rx.try_recv(), Err(mpsc::error::TryRecvError::Empty));
    }

    #[tokio::test]
    async fn reserve_cancellable_permit_closed_precancelled_and_biased() {
        let cancel = CancellationToken::new();
        let (tx, mut rx) = mpsc::channel::<u32>(1);

        match reserve_cancellable(&tx, &cancel).await {
            ReserveOutcome::Permit(permit) => permit.send(7),
            other => assert!(
                matches!(other, ReserveOutcome::Permit(_)),
                "expected Permit, got {other:?}"
            ),
        }
        assert_eq!(rx.try_recv(), Ok(7));

        // Pre-cancelled fast path returns Cancelled on a ready channel.
        let precancelled = CancellationToken::new();
        precancelled.cancel();
        assert!(matches!(
            reserve_cancellable(&tx, &precancelled).await,
            ReserveOutcome::Cancelled
        ));

        // Biased select chooses Cancelled when both a slot and cancellation become ready.
        assert_eq!(tx.try_send(1), Ok(()));
        {
            let mut fut = pin!(reserve_cancellable(&tx, &cancel));
            let mut cx = Context::from_waker(Waker::noop());
            assert!(matches!(fut.as_mut().poll(&mut cx), Poll::Pending));

            assert_eq!(rx.try_recv(), Ok(1));
            cancel.cancel();

            assert!(matches!(
                fut.as_mut().poll(&mut cx),
                Poll::Ready(ReserveOutcome::Cancelled)
            ));
        }

        // Dropping receiver yields Closed.
        let active_cancel = CancellationToken::new();
        drop(rx);
        assert!(matches!(
            reserve_cancellable(&tx, &active_cancel).await,
            ReserveOutcome::Closed
        ));
    }

    #[tokio::test]
    async fn recv_cancellable_item_closed_precancelled_and_biased() {
        let cancel = CancellationToken::new();
        let (tx, mut rx) = mpsc::channel::<u32>(2);

        assert_eq!(tx.try_send(11), Ok(()));
        assert_eq!(
            recv_cancellable(&mut rx, &cancel).await,
            RecvOutcome::Item(11)
        );

        // Pre-cancelled fast path returns Cancelled even when an item is already queued.
        assert_eq!(tx.try_send(12), Ok(()));
        let precancelled = CancellationToken::new();
        precancelled.cancel();
        assert_eq!(
            recv_cancellable(&mut rx, &precancelled).await,
            RecvOutcome::Cancelled
        );
        // Queued item remains intact for a non-cancelled receiver.
        assert_eq!(
            recv_cancellable(&mut rx, &cancel).await,
            RecvOutcome::Item(12)
        );

        // Biased select chooses Cancelled when both an item and cancellation become ready.
        {
            let mut fut = pin!(recv_cancellable(&mut rx, &cancel));
            let mut cx = Context::from_waker(Waker::noop());
            assert_eq!(fut.as_mut().poll(&mut cx), Poll::Pending);

            assert_eq!(tx.try_send(13), Ok(()));
            cancel.cancel();

            assert_eq!(
                fut.as_mut().poll(&mut cx),
                Poll::Ready(RecvOutcome::Cancelled)
            );
        }

        // Item 13 is still buffered; draining it then dropping tx yields Closed.
        let active_cancel = CancellationToken::new();
        assert_eq!(
            recv_cancellable(&mut rx, &active_cancel).await,
            RecvOutcome::Item(13)
        );
        drop(tx);
        assert_eq!(
            recv_cancellable(&mut rx, &active_cancel).await,
            RecvOutcome::Closed
        );
    }

    #[tokio::test]
    async fn send_cancellable_blocking_sent_closed_precancelled_and_cancelled_while_waiting() {
        let rt_handle = tokio::runtime::Handle::current();
        let cancel = CancellationToken::new();
        let (tx, mut rx) = mpsc::channel::<u32>(1);

        // Pre-cancelled fast path returns immediately without calling Handle::block_on,
        // so it does not panic even when called on an async runtime thread.
        let precancelled = CancellationToken::new();
        precancelled.cancel();
        assert_eq!(
            send_cancellable_blocking(&rt_handle, &tx, &precancelled, 1),
            SendOutcome::Cancelled
        );
        assert_eq!(rx.try_recv(), Err(mpsc::error::TryRecvError::Empty));

        // Blocking send succeeds on a blocking thread when capacity is available.
        let tx_ok = tx.clone();
        let cancel_ok = cancel.clone();
        let handle_ok = rt_handle.clone();
        let sent_res = tokio::task::spawn_blocking(move || {
            send_cancellable_blocking(&handle_ok, &tx_ok, &cancel_ok, 2)
        })
        .await;
        assert_eq!(sent_res.ok(), Some(SendOutcome::Sent));
        assert_eq!(rx.try_recv(), Ok(2));

        // Blocking send unblocks with Cancelled when cancelled while waiting on a full channel.
        assert_eq!(tx.try_send(3), Ok(()));
        let tx_wait = tx.clone();
        let cancel_wait = cancel.clone();
        let handle_wait = rt_handle.clone();
        let entered = std::sync::Arc::new(tokio::sync::Notify::new());
        let entered_worker = std::sync::Arc::clone(&entered);
        let waiter = tokio::task::spawn_blocking(move || {
            entered_worker.notify_one();
            send_cancellable_blocking(&handle_wait, &tx_wait, &cancel_wait, 4)
        });
        entered.notified().await;
        cancel.cancel();
        assert_eq!(waiter.await.ok(), Some(SendOutcome::Cancelled));
        assert_eq!(rx.try_recv(), Ok(3));
        assert_eq!(rx.try_recv(), Err(mpsc::error::TryRecvError::Empty));

        // Blocking send returns Closed when receiver is dropped.
        drop(rx);
        let active_cancel = CancellationToken::new();
        let closed_res = tokio::task::spawn_blocking(move || {
            send_cancellable_blocking(&rt_handle, &tx, &active_cancel, 5)
        })
        .await;
        assert_eq!(closed_res.ok(), Some(SendOutcome::Closed));
    }
}
