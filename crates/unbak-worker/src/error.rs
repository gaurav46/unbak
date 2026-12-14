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

    /// Local backup source could not be confined, resolved, or accessed within the configured
    /// backup root. Internal detail is for worker logs only and is collapsed to a uniform
    /// message by [`crate::discovery::sanitize_discovery_error`].
    #[error("local backup source unavailable: {0}")]
    LocalSourceUnavailable(String),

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
            Self::InvalidConfig(_) | Self::LocalSourceUnavailable(_) | Self::TaskJoin(_) => false,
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
            Self::InvalidConfig(_) | Self::LocalSourceUnavailable(_) => "data",
            Self::TaskJoin(_) => "bug",
        }
    }
}

/// Convenience result alias for `unbak-worker`.
pub type Result<T> = std::result::Result<T, WorkerError>;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn worker_error_retryability_kind_labels_and_display() {
        let core_data = WorkerError::from(unbak_core::Error::data("decode", "bad frame"));
        assert!(!core_data.is_retryable());
        assert_eq!(core_data.kind_label(), "data");
        assert!(core_data.to_string().contains("bad frame"));

        let core_transient =
            WorkerError::from(unbak_core::Error::transient("read", "temporary io error"));
        assert!(core_transient.is_retryable());
        assert_eq!(core_transient.kind_label(), "transient");

        let core_cancelled = WorkerError::from(unbak_core::Error::Cancelled);
        assert!(!core_cancelled.is_retryable());
        assert_eq!(core_cancelled.kind_label(), "transient");

        let core_bug = WorkerError::from(unbak_core::Error::bug("invariant broken"));
        assert!(!core_bug.is_retryable());
        assert_eq!(core_bug.kind_label(), "bug");

        let http_err = WorkerError::ControlPlaneHttp {
            context: "lease_next",
            detail: "connection failed".to_owned(),
        };
        assert!(http_err.is_retryable());
        assert_eq!(http_err.kind_label(), "transient");
        assert!(http_err.to_string().contains("lease_next"));

        let cfg_err = WorkerError::InvalidConfig("bad config".to_owned());
        assert!(!cfg_err.is_retryable());
        assert_eq!(cfg_err.kind_label(), "data");

        let join_err = WorkerError::TaskJoin("panicked".to_owned());
        assert!(!join_err.is_retryable());
        assert_eq!(join_err.kind_label(), "bug");
    }
}
