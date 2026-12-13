//! Typed control-plane errors mapped to structured HTTP JSON responses.
//!
//! Error messages identify *what* failed and *where* (resource IDs, roles, state transitions) and
//! must never embed passwords, bearer tokens, raw row values, or secret plaintext.

use axum::Json;
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Structured JSON error envelope returned by all HTTP endpoints.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ErrorEnvelope {
    /// Error payload object.
    pub error: ErrorBody,
}

/// Machine-readable error code and safe human-readable explanation.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ErrorBody {
    /// Stable snake_case error code.
    pub code: String,
    /// Value-free explanation suitable for API clients and UI banners.
    pub message: String,
}

/// Control-plane error type shared across auth, store, audit, and HTTP handlers.
#[derive(Debug, Error)]
pub enum ServerError {
    /// Missing, malformed, expired, or invalid authentication credentials.
    #[error("authentication failed: {0}")]
    Unauthorized(String),

    /// Authenticated caller lacks the required role for this endpoint.
    #[error("access denied: {0}")]
    Forbidden(String),

    /// Four-eyes approval rule violated (`author_id == approver_id`).
    #[error("four-eyes approval required: policy author cannot approve their own policy version")]
    FourEyesViolation,

    /// Requested entity was not found.
    #[error("{resource} `{id}` not found")]
    NotFound {
        /// Resource kind (for example `"policy"`, `"run"`, `"snapshot"`).
        resource: &'static str,
        /// Resource identifier.
        id: String,
    },

    /// Unique constraint or state transition conflict.
    #[error("conflict: {0}")]
    Conflict(String),

    /// Client-supplied payload or governance policy failed validation.
    #[error("validation error: {0}")]
    Validation(String),

    /// Request rejected due to concurrency limit or load-shedding backpressure.
    #[error("too many requests: {0}")]
    TooManyRequests(String),

    /// Audit log hash chain integrity failure.
    #[error("audit chain integrity error at sequence {seq}: {detail}")]
    AuditIntegrity {
        /// Sequence number where chain verification failed.
        seq: u64,
        /// Safe description of the mismatch.
        detail: String,
    },

    /// Password hashing or token generation failure.
    #[error("cryptographic operation failed: {0}")]
    Crypto(String),

    /// Upstream source or connector operation timed out before completing.
    #[error("gateway timeout: {0}")]
    Timeout(String),

    /// Unexpected internal error.
    #[error("internal server error: {0}")]
    Internal(String),
}

impl ServerError {
    /// HTTP status code corresponding to this error variant.
    pub fn status_code(&self) -> StatusCode {
        match self {
            Self::Unauthorized(_) => StatusCode::UNAUTHORIZED,
            Self::Forbidden(_) | Self::FourEyesViolation => StatusCode::FORBIDDEN,
            Self::NotFound { .. } => StatusCode::NOT_FOUND,
            Self::Conflict(_) => StatusCode::CONFLICT,
            Self::Validation(_) => StatusCode::UNPROCESSABLE_ENTITY,
            Self::TooManyRequests(_) => StatusCode::TOO_MANY_REQUESTS,
            Self::Timeout(_) => StatusCode::GATEWAY_TIMEOUT,
            Self::AuditIntegrity { .. } | Self::Crypto(_) | Self::Internal(_) => {
                StatusCode::INTERNAL_SERVER_ERROR
            }
        }
    }

    /// Stable machine-readable error code string.
    pub fn code(&self) -> &'static str {
        match self {
            Self::Unauthorized(_) => "unauthorized",
            Self::Forbidden(_) => "forbidden",
            Self::FourEyesViolation => "four_eyes_violation",
            Self::NotFound { .. } => "not_found",
            Self::Conflict(_) => "conflict",
            Self::Validation(_) => "validation_error",
            Self::TooManyRequests(_) => "too_many_requests",
            Self::Timeout(_) => "gateway_timeout",
            Self::AuditIntegrity { .. } => "audit_integrity_error",
            Self::Crypto(_) => "crypto_error",
            Self::Internal(_) => "internal_error",
        }
    }
}

impl IntoResponse for ServerError {
    fn into_response(self) -> Response {
        let status = self.status_code();
        let is_too_many_requests = matches!(self, Self::TooManyRequests(_));
        let body = ErrorEnvelope {
            error: ErrorBody {
                code: self.code().to_owned(),
                message: self.to_string(),
            },
        };
        let mut response = (status, Json(body)).into_response();
        if is_too_many_requests {
            response
                .headers_mut()
                .insert(header::RETRY_AFTER, HeaderValue::from_static("1"));
        }
        response
    }
}

/// Convenience result alias for `unbak-server`.
pub type Result<T> = std::result::Result<T, ServerError>;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn all_server_error_variants_map_status_code_and_envelope() {
        let cases: Vec<(ServerError, StatusCode, &'static str)> = vec![
            (
                ServerError::Unauthorized("bad auth".to_owned()),
                StatusCode::UNAUTHORIZED,
                "unauthorized",
            ),
            (
                ServerError::Forbidden("denied".to_owned()),
                StatusCode::FORBIDDEN,
                "forbidden",
            ),
            (
                ServerError::FourEyesViolation,
                StatusCode::FORBIDDEN,
                "four_eyes_violation",
            ),
            (
                ServerError::NotFound {
                    resource: "run",
                    id: "r1".to_owned(),
                },
                StatusCode::NOT_FOUND,
                "not_found",
            ),
            (
                ServerError::Conflict("duplicate".to_owned()),
                StatusCode::CONFLICT,
                "conflict",
            ),
            (
                ServerError::Validation("bad field".to_owned()),
                StatusCode::UNPROCESSABLE_ENTITY,
                "validation_error",
            ),
            (
                ServerError::TooManyRequests("login capacity exceeded".to_owned()),
                StatusCode::TOO_MANY_REQUESTS,
                "too_many_requests",
            ),
            (
                ServerError::Timeout("discovery timed out".to_owned()),
                StatusCode::GATEWAY_TIMEOUT,
                "gateway_timeout",
            ),
            (
                ServerError::AuditIntegrity {
                    seq: 2,
                    detail: "broken".to_owned(),
                },
                StatusCode::INTERNAL_SERVER_ERROR,
                "audit_integrity_error",
            ),
            (
                ServerError::Crypto("rng fail".to_owned()),
                StatusCode::INTERNAL_SERVER_ERROR,
                "crypto_error",
            ),
            (
                ServerError::Internal("oops".to_owned()),
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
            ),
        ];

        for (err, expected_status, expected_code) in cases {
            assert_eq!(err.status_code(), expected_status);
            assert_eq!(err.code(), expected_code);
            let resp = err.into_response();
            assert_eq!(resp.status(), expected_status);
            if expected_status == StatusCode::TOO_MANY_REQUESTS {
                assert_eq!(
                    resp.headers()
                        .get(header::RETRY_AFTER)
                        .and_then(|v| v.to_str().ok()),
                    Some("1")
                );
            } else {
                assert!(resp.headers().get(header::RETRY_AFTER).is_none());
            }
        }
    }
}
