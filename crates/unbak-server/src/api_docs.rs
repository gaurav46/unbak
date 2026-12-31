//! Self-hosted interactive OpenAPI 3.1.0 API explorer served at `GET /api/docs`.
//!
//! All HTML, CSS, and JavaScript assets are embedded directly in the `unbak-server` binary at
//! compile time with zero external CDN or font dependencies so air-gapped deployments work offline.
//! Live "Try it out" requests execute against the same origin and enforce all server-side
//! `bearerAuth`, RBAC, and four-eyes approval checks unchanged.

use axum::http::{HeaderName, HeaderValue, StatusCode, header};
use axum::response::IntoResponse;

const EXPLORER_HTML: &str = include_str!("../assets/api_docs/index.html");
const EXPLORER_CSS: &str = include_str!("../assets/api_docs/explorer.css");
const EXPLORER_JS: &str = include_str!("../assets/api_docs/explorer.js");

/// Self-only Content-Security-Policy for the embedded API explorer and its static assets.
pub const API_DOCS_CSP: &str = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";

fn asset_response(content_type: &'static str, body: &'static str) -> impl IntoResponse {
    (
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, HeaderValue::from_static(content_type)),
            (
                header::X_CONTENT_TYPE_OPTIONS,
                HeaderValue::from_static("nosniff"),
            ),
            (
                header::CONTENT_SECURITY_POLICY,
                HeaderValue::from_static(API_DOCS_CSP),
            ),
            (
                HeaderName::from_static("referrer-policy"),
                HeaderValue::from_static("no-referrer"),
            ),
        ],
        body,
    )
}

/// Serve the self-hosted interactive OpenAPI explorer HTML document (`GET /api/docs`).
pub async fn get_api_docs() -> impl IntoResponse {
    asset_response("text/html; charset=utf-8", EXPLORER_HTML)
}

/// Serve the self-hosted API explorer stylesheet (`GET /api/docs/explorer.css`).
pub async fn get_api_docs_css() -> impl IntoResponse {
    asset_response("text/css; charset=utf-8", EXPLORER_CSS)
}

/// Serve the self-hosted API explorer script (`GET /api/docs/explorer.js`).
pub async fn get_api_docs_js() -> impl IntoResponse {
    asset_response("application/javascript; charset=utf-8", EXPLORER_JS)
}
