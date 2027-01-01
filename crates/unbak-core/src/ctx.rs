//! Execution context (`Ctx`), run identifiers, and the [`KeyProvider`] trait.

use std::fmt;
use std::sync::Arc;

use async_trait::async_trait;
use tokio_util::sync::CancellationToken;

use crate::budget::ByteBudget;
use crate::checkpoint::CheckpointTracker;
use crate::error::{Error, Result};
use crate::sensitive::SecretBytes;

/// Identifier for a single pipeline execution run.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RunId(String);

impl RunId {
    /// Create a new [`RunId`].
    pub fn new(id: impl Into<String>) -> Self {
        Self(id.into())
    }

    /// Borrow the underlying identifier string.
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for RunId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// Asynchronous key-retrieval contract used by decoders (backup encryption / TDE) and
/// de-identification transforms (tokenization, date-shift, deterministic fakes) (ADR 0008).
///
/// Implementations unwrap key material into zeroizing buffers ([`SecretBytes`]) and must never
/// log or format key bytes.
#[async_trait]
pub trait KeyProvider: Send + Sync {
    /// Retrieve key material for `key_id` in a redacted, zeroizing buffer.
    ///
    /// # Errors
    /// Returns [`Error::KeyNotFound`] when `key_id` does not exist, or a transient/data error
    /// if unwrapping fails.
    async fn get_key(&self, key_id: &str) -> Result<SecretBytes>;
}

/// Per-task execution context threaded through every [`crate::Source`], [`crate::Sink`], and
/// worker stage.
///
/// Carries the run identifier, shared [`ByteBudget`], [`CancellationToken`], and optional
/// [`KeyProvider`].
#[derive(Clone)]
pub struct Ctx {
    run_id: RunId,
    budget: Arc<ByteBudget>,
    cancel: CancellationToken,
    keys: Option<Arc<dyn KeyProvider>>,
    checkpoint_tracker: Option<Arc<CheckpointTracker>>,
}

impl Ctx {
    /// Create a new execution context without a key provider.
    pub fn new(run_id: RunId, budget: Arc<ByteBudget>, cancel: CancellationToken) -> Self {
        Self {
            run_id,
            budget,
            cancel,
            keys: None,
            checkpoint_tracker: None,
        }
    }

    /// Attach a [`KeyProvider`] to this context.
    #[must_use]
    pub fn with_key_provider(mut self, keys: Arc<dyn KeyProvider>) -> Self {
        self.keys = Some(keys);
        self
    }

    /// Attach a per-partition [`CheckpointTracker`] to this context.
    #[must_use]
    pub fn with_checkpoint_tracker(mut self, tracker: Arc<CheckpointTracker>) -> Self {
        self.checkpoint_tracker = Some(tracker);
        self
    }

    /// Access the optional [`CheckpointTracker`] attached to this context.
    #[must_use]
    pub fn checkpoint_tracker(&self) -> Option<&Arc<CheckpointTracker>> {
        self.checkpoint_tracker.as_ref()
    }

    /// Identifier of the current run.
    pub fn run_id(&self) -> &RunId {
        &self.run_id
    }

    /// Worker [`ByteBudget`] that governs all data-scaled allocations.
    pub fn budget(&self) -> &Arc<ByteBudget> {
        &self.budget
    }

    /// [`CancellationToken`] observed by long-running I/O, decode, and write tasks.
    pub fn cancel(&self) -> &CancellationToken {
        &self.cancel
    }

    /// Returns `true` if cancellation has been triggered.
    pub fn is_cancelled(&self) -> bool {
        self.cancel.is_cancelled()
    }

    /// Access the configured [`KeyProvider`], returning [`Error::KeyProviderUnavailable`] if none
    /// was attached to this context.
    ///
    /// # Errors
    /// Returns [`Error::KeyProviderUnavailable`] when no key provider is configured.
    pub fn key_provider(&self) -> Result<&dyn KeyProvider> {
        self.keys.as_deref().ok_or(Error::KeyProviderUnavailable)
    }

    /// Create a child context with a derived [`CancellationToken`] that shares the same run id,
    /// [`ByteBudget`], [`KeyProvider`], and optional [`CheckpointTracker`].
    #[must_use]
    pub fn child(&self) -> Self {
        Self {
            run_id: self.run_id.clone(),
            budget: Arc::clone(&self.budget),
            cancel: self.cancel.child_token(),
            keys: self.keys.clone(),
            checkpoint_tracker: self.checkpoint_tracker.clone(),
        }
    }
}

impl fmt::Debug for Ctx {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Ctx")
            .field("run_id", &self.run_id)
            .field("budget", &self.budget.stats())
            .field("cancelled", &self.is_cancelled())
            .field("has_key_provider", &self.keys.is_some())
            .finish()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ctx_child_propagation_debug_and_missing_key_provider() {
        let run_id = RunId::new("run-synthetic-42");
        assert_eq!(run_id.as_str(), "run-synthetic-42");
        assert_eq!(run_id.to_string(), "run-synthetic-42");

        let budget = Arc::new(ByteBudget::new(1024).expect("budget"));
        let cancel = CancellationToken::new();
        let ctx = Ctx::new(run_id, Arc::clone(&budget), cancel);

        assert!(matches!(
            ctx.key_provider(),
            Err(Error::KeyProviderUnavailable)
        ));
        let dbg = format!("{ctx:?}");
        assert!(dbg.contains("run-synthetic-42"));
        assert!(dbg.contains("has_key_provider: false"));

        let child = ctx.child();
        assert_eq!(child.run_id().as_str(), "run-synthetic-42");
        assert!(!child.is_cancelled());

        // Cancelling child does not cancel parent.
        child.cancel().cancel();
        assert!(child.is_cancelled());
        assert!(!ctx.is_cancelled());

        // Cancelling parent propagates to a fresh child.
        let child2 = ctx.child();
        ctx.cancel().cancel();
        assert!(child2.is_cancelled());
    }
}
