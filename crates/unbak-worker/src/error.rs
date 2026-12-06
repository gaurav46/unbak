//! Typed worker execution and lease-client errors.

use thiserror::Error;

/// Error type returned by worker partition execution and control-plane lease calls.
#[derive(Debug, Error)]
pub enum WorkerError {
    /// Core source, transform, sink, budget, or cancellation error.
    #[error(transparent)]
    Core(#[from] unbak_core::Error),

    /// HTTP communication failure talking to `unbak-server`.
    #[error("control-plane HTTP error in {context}: {detail}")]
    ControlPlaneHttp {
        /// Operation name (for example `"lease"`, `"heartbeat"`, `"complete"`).
        context: &'static str,
        /// Value-free status or transport summary.
        detail: String,
    },

    /// Worker configuration or pool parameter validation failure.
    #[error("invalid worker configuration: {0}")]
    InvalidConfig(String),

    /// Background worker task panicked or exited unexpectedly.
    #[error("worker task join failure: {0}")]
    TaskJoin(String),
}

impl WorkerError {
    /// Returns `true` when this error is a retryable transient failure.
    pub fn is_retryable(&self) -> bool {
        match self {
            Self::Core(e) => e.is_retryable(),
            Self::ControlPlaneHttp { .. } => true,
            Self::InvalidConfig(_) | Self::TaskJoin(_) => false,
        }
    }

    /// Coarse error classification string (`"data"`, `"transient"`, or `"bug"`).
    pub fn kind_label(&self) -> &'static str {
        match self {
            Self::Core(e) => match e.kind() {
                unbak_core::ErrorKind::Data => "data",
                unbak_core::ErrorKind::Transient => "transient",
                unbak_core::ErrorKind::Bug => "bug",
            },
            Self::ControlPlaneHttp { .. } => "transient",
            Self::InvalidConfig(_) => "data",
            Self::TaskJoin(_) => "bug",
        }
    }
}

/// Convenience result alias for `unbak-worker`.
pub type Result<T> = std::result::Result<T, WorkerError>;
