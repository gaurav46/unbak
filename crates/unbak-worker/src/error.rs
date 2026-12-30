//! Typed worker execution and lease-client errors.

use std::collections::BTreeMap;

use thiserror::Error;
pub use unbak_core::FailureOrigin;
use unbak_server::models::DeadLetterArtifact;

/// Value-free details attached when a partition exceeds `max_rejected_rows_per_partition`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeadLetterThresholdExceeded {
    /// Deterministic partition identifier.
    pub partition_id: String,
    /// Number of rejected rows observed before halting.
    pub rows_rejected: u64,
    /// Configured maximum rejected rows allowed per partition.
    pub max_rejected_rows: u64,
    /// Value-free rejection reason counts observed before halting.
    pub rejection_reasons: BTreeMap<String, u64>,
    /// Optional partial dead-letter artifact references flushed for triage.
    pub dead_letter_artifacts: Vec<DeadLetterArtifact>,
}

/// Error type returned by worker partition execution and control-plane lease calls.
#[derive(Debug, Error)]
pub enum WorkerError {
    /// Core source, transform, sink, budget, or cancellation error.
    #[error(transparent)]
    Core(#[from] unbak_core::Error),

    /// Core error attributed to a specific pipeline execution stage (`source`, `sink`, `policy`,
    /// `worker`, or `control_plane`).
    #[error("{source}")]
    Stage {
        /// Subsystem that produced the failure.
        origin: FailureOrigin,
        /// Underlying value-free core error.
        #[source]
        source: unbak_core::Error,
    },

    /// HTTP communication failure talking to `unbak-server`.
    #[error("control-plane HTTP error in {context}: {detail}")]
    ControlPlaneHttp {
        /// Operation name (for example `"lease"`, `"heartbeat"`, `"complete"`).
        context: &'static str,
        /// Value-free status or transport summary.
        detail: String,
    },

    /// Fatal control-plane authentication or authorization failure (for example HTTP 401 or 403).
    #[error("control-plane auth error in {context} (HTTP {status}): {detail}")]
    ControlPlaneAuth {
        /// Operation name (for example `"lease_next"`, `"login"`).
        context: &'static str,
        /// HTTP status code (for example `401` or `403`).
        status: u16,
        /// Value-free status summary.
        detail: String,
    },

    /// Terminal control-plane lease loss (HTTP 409 Conflict or HTTP 404 Not Found).
    #[error("control-plane lease lost in {context} (HTTP {status}): {detail}")]
    ControlPlaneLeaseLost {
        /// Operation name (for example `"heartbeat"`, `"complete"`, `"fail"`).
        context: &'static str,
        /// HTTP status code (`409` or `404`).
        status: u16,
        /// Value-free status summary.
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

    /// Partition rejected-row count exceeded `max_rejected_rows_per_partition`.
    #[error(
        "dead-letter rejection threshold exceeded for partition {}: {} rejected rows > {} max per partition",
        .0.partition_id,
        .0.rows_rejected,
        .0.max_rejected_rows
    )]
    DeadLetterThresholdExceeded(Box<DeadLetterThresholdExceeded>),
}

impl WorkerError {
    /// Wrap a [`unbak_core::Error`] with explicit [`FailureOrigin`] attribution for partition
    /// execution reporting.
    ///
    /// Preserves [`unbak_core::Error::Cancelled`] as [`WorkerError::Core`] so cancellation paths
    /// remain uniform, and attributes policy key errors directly to [`FailureOrigin::Policy`].
    #[must_use]
    pub fn stage(origin: FailureOrigin, err: unbak_core::Error) -> Self {
        match err {
            unbak_core::Error::Cancelled => Self::Core(err),
            unbak_core::Error::KeyNotFound { .. } | unbak_core::Error::KeyProviderUnavailable => {
                Self::Stage {
                    origin: FailureOrigin::Policy,
                    source: err,
                }
            }
            other => Self::Stage {
                origin,
                source: other,
            },
        }
    }

    /// Returns `true` when this error is a retryable transient failure.
    pub fn is_retryable(&self) -> bool {
        match self {
            Self::Core(e) | Self::Stage { source: e, .. } => e.is_retryable(),
            Self::ControlPlaneHttp { .. } => true,
            Self::ControlPlaneAuth { .. }
            | Self::ControlPlaneLeaseLost { .. }
            | Self::InvalidConfig(_)
            | Self::LocalSourceUnavailable(_)
            | Self::TaskJoin(_)
            | Self::DeadLetterThresholdExceeded(_) => false,
        }
    }

    /// Returns `true` when this error is a non-retryable control-plane authentication or
    /// authorization failure that should terminate the worker immediately.
    pub fn is_fatal_auth(&self) -> bool {
        matches!(self, Self::ControlPlaneAuth { .. })
    }

    /// Returns `true` when this error indicates terminal lease loss (HTTP 409 Conflict or
    /// HTTP 404 Not Found) and active partition execution should be cancelled immediately.
    pub fn is_lease_lost(&self) -> bool {
        matches!(self, Self::ControlPlaneLeaseLost { .. })
    }

    /// Structured subsystem origin (`source`, `sink`, `policy`, `worker`, or `control_plane`).
    #[must_use]
    pub fn failure_origin(&self) -> FailureOrigin {
        match self {
            Self::Stage { origin, .. } => *origin,
            Self::Core(e) => e.failure_origin(),
            Self::ControlPlaneHttp { .. }
            | Self::ControlPlaneAuth { .. }
            | Self::ControlPlaneLeaseLost { .. } => FailureOrigin::ControlPlane,
            Self::LocalSourceUnavailable(_) => FailureOrigin::Source,
            Self::InvalidConfig(_) | Self::TaskJoin(_) => FailureOrigin::Worker,
            Self::DeadLetterThresholdExceeded(_) => FailureOrigin::Policy,
        }
    }

    /// Refined error classification string (`"auth"`, `"config"`, `"rate_limit"`, `"transient"`,
    /// `"data"`, `"lease_lost"`, or `"bug"`).
    pub fn kind_label(&self) -> &'static str {
        match self {
            Self::Core(e) | Self::Stage { source: e, .. } => e.category_label(),
            Self::ControlPlaneHttp { .. } => {
                if self.http_status() == Some(429) {
                    "rate_limit"
                } else {
                    "transient"
                }
            }
            Self::ControlPlaneAuth { .. } => "auth",
            Self::ControlPlaneLeaseLost { .. } => "lease_lost",
            Self::InvalidConfig(_) | Self::LocalSourceUnavailable(_) => "config",
            Self::TaskJoin(_) => "bug",
            Self::DeadLetterThresholdExceeded(_) => "data",
        }
    }

    /// Canonical error category reported alongside [`Self::failure_origin`] on partition failure.
    #[must_use]
    pub fn error_category(&self) -> &'static str {
        self.kind_label()
    }

    /// Control-plane operation context when this error originated from an HTTP call.
    pub fn operation_context(&self) -> Option<&'static str> {
        match self {
            Self::ControlPlaneHttp { context, .. }
            | Self::ControlPlaneAuth { context, .. }
            | Self::ControlPlaneLeaseLost { context, .. } => Some(context),
            Self::Core(_)
            | Self::Stage { .. }
            | Self::InvalidConfig(_)
            | Self::LocalSourceUnavailable(_)
            | Self::TaskJoin(_)
            | Self::DeadLetterThresholdExceeded(_) => None,
        }
    }

    /// HTTP status code when this error originated from a non-success HTTP status response.
    pub fn http_status(&self) -> Option<u16> {
        match self {
            Self::ControlPlaneAuth { status, .. } | Self::ControlPlaneLeaseLost { status, .. } => {
                Some(*status)
            }
            Self::ControlPlaneHttp { detail, .. } => detail
                .strip_prefix("unexpected HTTP status ")
                .and_then(|code| code.parse::<u16>().ok())
                .or_else(|| {
                    detail
                        .split_whitespace()
                        .next()
                        .and_then(|tok| tok.parse::<u16>().ok())
                }),
            Self::Core(_)
            | Self::Stage { .. }
            | Self::InvalidConfig(_)
            | Self::LocalSourceUnavailable(_)
            | Self::TaskJoin(_)
            | Self::DeadLetterThresholdExceeded(_) => None,
        }
    }

    /// Value-free transport or error detail category suitable for structured log fields.
    pub fn detail_label(&self) -> &str {
        match self {
            Self::ControlPlaneHttp { detail, .. }
            | Self::ControlPlaneAuth { detail, .. }
            | Self::ControlPlaneLeaseLost { detail, .. } => detail,
            Self::Core(e) | Self::Stage { source: e, .. } => match e.kind() {
                unbak_core::ErrorKind::Data => "core_data",
                unbak_core::ErrorKind::Transient => "core_transient",
                unbak_core::ErrorKind::Bug => "core_bug",
            },
            Self::InvalidConfig(_) => "invalid_config",
            Self::LocalSourceUnavailable(_) => "local_source_unavailable",
            Self::TaskJoin(_) => "task_join",
            Self::DeadLetterThresholdExceeded(_) => "dead_letter_threshold_exceeded",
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
        assert!(!core_data.is_fatal_auth());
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

        let http_transport_err = WorkerError::ControlPlaneHttp {
            context: "lease_next",
            detail: "connection failed".to_owned(),
        };
        assert!(http_transport_err.is_retryable());
        assert!(!http_transport_err.is_fatal_auth());
        assert_eq!(http_transport_err.kind_label(), "transient");
        assert_eq!(http_transport_err.operation_context(), Some("lease_next"));
        assert_eq!(http_transport_err.http_status(), None);
        assert_eq!(http_transport_err.detail_label(), "connection failed");
        assert!(http_transport_err.to_string().contains("lease_next"));

        let http_503_err = WorkerError::ControlPlaneHttp {
            context: "lease_next",
            detail: "unexpected HTTP status 503".to_owned(),
        };
        assert!(http_503_err.is_retryable());
        assert!(!http_503_err.is_fatal_auth());
        assert_eq!(http_503_err.kind_label(), "transient");
        assert_eq!(http_503_err.http_status(), Some(503));

        let auth_401 = WorkerError::ControlPlaneAuth {
            context: "lease_next_probe",
            status: 401,
            detail: "Unauthorized".to_owned(),
        };
        assert!(!auth_401.is_retryable());
        assert!(auth_401.is_fatal_auth());
        assert_eq!(auth_401.kind_label(), "auth");
        assert_eq!(auth_401.operation_context(), Some("lease_next_probe"));
        assert_eq!(auth_401.http_status(), Some(401));
        assert_eq!(auth_401.detail_label(), "Unauthorized");
        assert!(auth_401.to_string().contains("401"));
        assert!(auth_401.to_string().contains("lease_next_probe"));

        let auth_403 = WorkerError::ControlPlaneAuth {
            context: "lease_next",
            status: 403,
            detail: "Forbidden".to_owned(),
        };
        assert!(!auth_403.is_retryable());
        assert!(auth_403.is_fatal_auth());
        assert!(!auth_403.is_lease_lost());
        assert_eq!(auth_403.kind_label(), "auth");
        assert_eq!(auth_403.http_status(), Some(403));

        let lease_lost_409 = WorkerError::ControlPlaneLeaseLost {
            context: "heartbeat",
            status: 409,
            detail: "Conflict".to_owned(),
        };
        assert!(!lease_lost_409.is_retryable());
        assert!(!lease_lost_409.is_fatal_auth());
        assert!(lease_lost_409.is_lease_lost());
        assert_eq!(lease_lost_409.kind_label(), "lease_lost");
        assert_eq!(lease_lost_409.operation_context(), Some("heartbeat"));
        assert_eq!(lease_lost_409.http_status(), Some(409));
        assert_eq!(lease_lost_409.detail_label(), "Conflict");
        assert!(lease_lost_409.to_string().contains("409"));
        assert!(lease_lost_409.to_string().contains("heartbeat"));

        let lease_lost_404 = WorkerError::ControlPlaneLeaseLost {
            context: "heartbeat",
            status: 404,
            detail: "Not Found".to_owned(),
        };
        assert!(!lease_lost_404.is_retryable());
        assert!(!lease_lost_404.is_fatal_auth());
        assert!(lease_lost_404.is_lease_lost());
        assert_eq!(lease_lost_404.kind_label(), "lease_lost");
        assert_eq!(lease_lost_404.http_status(), Some(404));

        let cfg_err = WorkerError::InvalidConfig("bad config".to_owned());
        assert!(!cfg_err.is_retryable());
        assert_eq!(cfg_err.kind_label(), "config");
        assert_eq!(cfg_err.error_category(), "config");
        assert_eq!(cfg_err.failure_origin(), FailureOrigin::Worker);

        let local_src_err = WorkerError::LocalSourceUnavailable("missing backup".to_owned());
        assert!(!local_src_err.is_retryable());
        assert_eq!(local_src_err.kind_label(), "config");
        assert_eq!(local_src_err.failure_origin(), FailureOrigin::Source);

        let join_err = WorkerError::TaskJoin("panicked".to_owned());
        assert!(!join_err.is_retryable());
        assert_eq!(join_err.kind_label(), "bug");
        assert_eq!(join_err.failure_origin(), FailureOrigin::Worker);
    }

    #[test]
    fn worker_error_attributes_source_sink_policy_and_rate_limit_failures() {
        let source_auth = WorkerError::stage(
            FailureOrigin::Source,
            unbak_core::Error::data("source_read", "credential rejected (HTTP 401)"),
        );
        assert_eq!(source_auth.failure_origin(), FailureOrigin::Source);
        assert_eq!(source_auth.error_category(), "auth");
        assert_eq!(source_auth.kind_label(), "auth");
        assert!(!source_auth.is_retryable());

        let sink_timeout = WorkerError::stage(
            FailureOrigin::Sink,
            unbak_core::Error::transient("sink_write", "write timeout on batch commit"),
        );
        assert_eq!(sink_timeout.failure_origin(), FailureOrigin::Sink);
        assert_eq!(sink_timeout.error_category(), "transient");
        assert!(sink_timeout.is_retryable());

        let sink_rate_limit = WorkerError::stage(
            FailureOrigin::Sink,
            unbak_core::Error::transient("sink_write", "HTTP 429 too many requests"),
        );
        assert_eq!(sink_rate_limit.failure_origin(), FailureOrigin::Sink);
        assert_eq!(sink_rate_limit.error_category(), "rate_limit");
        assert!(sink_rate_limit.is_retryable());

        let policy_key = WorkerError::stage(
            FailureOrigin::Source,
            unbak_core::Error::KeyNotFound {
                key_id: "deid/key-v1".to_owned(),
            },
        );
        assert_eq!(policy_key.failure_origin(), FailureOrigin::Policy);
        assert_eq!(policy_key.error_category(), "config");
        assert!(!policy_key.is_retryable());

        let cp_rate_limit = WorkerError::ControlPlaneHttp {
            context: "lease_next",
            detail: "unexpected HTTP status 429".to_owned(),
        };
        assert_eq!(cp_rate_limit.failure_origin(), FailureOrigin::ControlPlane);
        assert_eq!(cp_rate_limit.error_category(), "rate_limit");
        assert!(cp_rate_limit.is_retryable());

        let cancelled = WorkerError::stage(FailureOrigin::Source, unbak_core::Error::Cancelled);
        assert!(matches!(
            cancelled,
            WorkerError::Core(unbak_core::Error::Cancelled)
        ));
    }
}
