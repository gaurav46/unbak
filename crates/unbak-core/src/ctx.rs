//! The per-call context passed to every connector method.

use std::fmt;
use std::sync::Arc;

use tokio_util::sync::CancellationToken;

use crate::budget::ByteBudget;
use crate::error::{Error, Result};
use crate::ids::RunId;
use crate::keys::KeyProvider;

/// Context for one run on one worker: the run id, the worker's [`ByteBudget`], the cancellation
/// token, and optionally the [`KeyProvider`].
///
/// Cheap to clone. Connectors must allocate data-sized buffers from [`Ctx::budget`] and stop
/// promptly once [`Ctx::cancellation`] fires, releasing their permits.
///
/// ```
/// use unbak_core::{ByteBudget, Ctx, RunId};
///
/// let ctx = Ctx::new(RunId::new("run-1")?, ByteBudget::new(64 << 20)?);
/// assert!(ctx.check_cancelled().is_ok());
/// ctx.cancellation().cancel();
/// assert!(ctx.check_cancelled().is_err());
/// # Ok::<(), Box<dyn std::error::Error>>(())
/// ```
#[derive(Clone)]
pub struct Ctx {
    run_id: RunId,
    budget: ByteBudget,
    cancel: CancellationToken,
    keys: Option<Arc<dyn KeyProvider>>,
}

impl Ctx {
    /// A context with a fresh cancellation token and no key provider.
    #[must_use]
    pub fn new(run_id: RunId, budget: ByteBudget) -> Self {
        Self {
            run_id,
            budget,
            cancel: CancellationToken::new(),
            keys: None,
        }
    }

    /// Uses `cancel` (for example a child of the worker's shutdown token).
    #[must_use]
    pub fn with_cancellation(self, cancel: CancellationToken) -> Self {
        Self { cancel, ..self }
    }

    /// Attaches a key provider.
    #[must_use]
    pub fn with_keys(self, keys: Arc<dyn KeyProvider>) -> Self {
        Self {
            keys: Some(keys),
            ..self
        }
    }

    /// The run.
    #[must_use]
    pub fn run_id(&self) -> &RunId {
        &self.run_id
    }

    /// The worker's byte budget.
    #[must_use]
    pub fn budget(&self) -> &ByteBudget {
        &self.budget
    }

    /// The cancellation token.
    #[must_use]
    pub fn cancellation(&self) -> &CancellationToken {
        &self.cancel
    }

    /// The key provider.
    ///
    /// # Errors
    /// [`Error::NotFound`] if none is attached.
    pub fn keys(&self) -> Result<&Arc<dyn KeyProvider>> {
        self.keys
            .as_ref()
            .ok_or_else(|| Error::not_found("key provider in context"))
    }

    /// `Err(Error::Cancelled)` once cancellation fired.
    ///
    /// # Errors
    /// [`Error::Cancelled`].
    pub fn check_cancelled(&self) -> Result<()> {
        if self.cancel.is_cancelled() {
            Err(Error::Cancelled)
        } else {
            Ok(())
        }
    }
}

impl fmt::Debug for Ctx {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Ctx")
            .field("run_id", &self.run_id)
            .field("budget", &self.budget.stats())
            .field("cancelled", &self.cancel.is_cancelled())
            .field("keys", &self.keys.as_ref().map(|k| k.kind()))
            .finish()
    }
}
