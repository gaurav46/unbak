//! Typed HTTP client for `unbak-server` aligned with `docs/api/openapi.json`.
//!
//! All `reqwest::Error` values are sanitized with `.without_url()` and bearer tokens
//! are wrapped in [`Sensitive`] so credentials never appear in logs or error messages.

#![forbid(unsafe_code)]

use std::time::Duration;

use anyhow::Context;
use reqwest::{Method, StatusCode};
use serde::Serialize;
use serde::de::DeserializeOwned;
use unbak_core::Sensitive;
use unbak_server::auth::WORKSPACE_HEADER;
use unbak_server::models::{
    AbortRunRequest, ApiTokenSummary, ComplianceReport, Connection, CreateApiTokenRequest,
    CreateApiTokenResponse, CreateConnectionRequest, CreatePipelineRequest, CreatePolicyRequest,
    CreatePolicyVersionRequest, CreateSecretRequest, CreateSinkRequest, DeleteConnectionResponse,
    DeletePipelineResponse, DeleteSecretResponse, DeleteSinkResponse, GovernanceReadiness,
    LineageEdge, LoginRequest, LoginResponse, Pipeline, Policy, PolicyVersion,
    PolicyVersionSummary, PqcChallengeResponse, PqcPublicKeysResponse, RevokeApiTokenResponse, Run,
    RunListResponse, SecretRef, SinkRecord, StartRunRequest, SystemStatusResponse,
    UpdateConnectionRequest, UpdatePipelineRequest, UpdatePolicyRequest, UpdateSinkRequest,
    UserProfile, WorkspaceSummary,
};
use uuid::Uuid;

use crate::config::normalize_server_url_with_options;

/// Default HTTP request timeout for remote CLI operations.
const DEFAULT_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

/// Typed HTTP client for communicating with a live `unbak-server` control plane.
pub struct UnbakClient {
    http: reqwest::Client,
    base_url: String,
    token: Option<Sensitive<String>>,
    workspace: Option<String>,
}

impl std::fmt::Debug for UnbakClient {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("UnbakClient")
            .field("base_url", &self.base_url)
            .field("has_token", &self.token.is_some())
            .field("workspace", &self.workspace)
            .finish()
    }
}

#[derive(serde::Deserialize)]
struct ApiErrorEnvelope {
    error: ApiErrorBody,
}

#[derive(serde::Deserialize)]
struct ApiErrorBody {
    code: String,
    message: String,
}

impl UnbakClient {
    /// Construct a new typed client targeting `base_url` with an optional bearer token.
    ///
    /// Refuses non-loopback plain `http://` URLs and disables HTTP redirects so bearer
    /// credentials cannot be sent in cleartext or forwarded to another host.
    pub fn new(base_url: &str, token: Option<Sensitive<String>>) -> anyhow::Result<Self> {
        Self::new_with_options(base_url, token, false)
    }

    /// Construct a new typed client with explicit transport security options.
    pub fn new_with_options(
        base_url: &str,
        token: Option<Sensitive<String>>,
        allow_insecure_http: bool,
    ) -> anyhow::Result<Self> {
        let normalized = normalize_server_url_with_options(base_url, allow_insecure_http)?;
        let http = reqwest::Client::builder()
            .timeout(DEFAULT_REQUEST_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .user_agent(concat!("unbak-cli/", env!("CARGO_PKG_VERSION")))
            .build()
            .context("failed to build HTTP client")?;
        Ok(Self {
            http,
            base_url: normalized,
            token,
            workspace: None,
        })
    }

    /// Attach a session-scoped workspace slug or UUID sent via `x-unbak-workspace` on every request.
    #[must_use]
    pub fn with_workspace(mut self, workspace: Option<String>) -> Self {
        self.workspace = workspace
            .map(|w| w.trim().to_owned())
            .filter(|w| !w.is_empty());
        self
    }

    /// Return the configured workspace selector, if any.
    #[must_use]
    pub fn workspace(&self) -> Option<&str> {
        self.workspace.as_deref()
    }

    /// Return the normalized control-plane base URL.
    #[must_use]
    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    async fn send_json<Req, Resp>(
        &self,
        method: Method,
        path: &str,
        body: Option<&Req>,
    ) -> anyhow::Result<Resp>
    where
        Req: Serialize + ?Sized,
        Resp: DeserializeOwned,
    {
        let url = format!("{}{path}", self.base_url);
        let mut req = self.http.request(method.clone(), &url);
        if let Some(tok) = &self.token {
            req = req.bearer_auth(tok.expose_secret());
        }
        if let Some(workspace) = &self.workspace {
            req = req.header(WORKSPACE_HEADER, workspace);
        }
        if let Some(payload) = body {
            req = req.json(payload);
        }
        let resp = req.send().await.map_err(|err| {
            anyhow::anyhow!(
                "HTTP request failed ({method} {path}): {}",
                err.without_url()
            )
        })?;
        let status = resp.status();
        if status.is_redirection() {
            anyhow::bail!(
                "HTTP redirects are not permitted for unbak API requests ({method} {path}, HTTP {})",
                status.as_u16()
            );
        }
        let bytes = resp.bytes().await.map_err(|err| {
            anyhow::anyhow!(
                "failed to read HTTP response ({method} {path}): {}",
                err.without_url()
            )
        })?;
        if !status.is_success() {
            return Err(format_api_error(method, path, status, &bytes));
        }
        serde_json::from_slice(&bytes).with_context(|| {
            format!("failed to decode JSON response for {method} {path} (HTTP {status})")
        })
    }

    async fn send_empty(&self, method: Method, path: &str) -> anyhow::Result<()> {
        let url = format!("{}{path}", self.base_url);
        let mut req = self.http.request(method.clone(), &url);
        if let Some(tok) = &self.token {
            req = req.bearer_auth(tok.expose_secret());
        }
        if let Some(workspace) = &self.workspace {
            req = req.header(WORKSPACE_HEADER, workspace);
        }
        let resp = req.send().await.map_err(|err| {
            anyhow::anyhow!(
                "HTTP request failed ({method} {path}): {}",
                err.without_url()
            )
        })?;
        let status = resp.status();
        if status.is_redirection() {
            anyhow::bail!(
                "HTTP redirects are not permitted for unbak API requests ({method} {path}, HTTP {})",
                status.as_u16()
            );
        }
        if !status.is_success() {
            let bytes = resp.bytes().await.unwrap_or_default();
            return Err(format_api_error(method, path, status, &bytes));
        }
        Ok(())
    }

    // ---- Auth ----

    /// `POST /api/auth/login`
    pub async fn login(&self, req: &LoginRequest) -> anyhow::Result<LoginResponse> {
        self.send_json(Method::POST, "/api/auth/login", Some(req))
            .await
    }

    /// `GET /api/auth/me`
    pub async fn me(&self) -> anyhow::Result<UserProfile> {
        self.send_json::<(), UserProfile>(Method::GET, "/api/auth/me", None)
            .await
    }

    /// `POST /api/auth/logout`
    pub async fn logout(&self) -> anyhow::Result<()> {
        self.send_empty(Method::POST, "/api/auth/logout").await
    }

    /// `POST /api/auth/tokens`
    pub async fn create_api_token(
        &self,
        req: &CreateApiTokenRequest,
    ) -> anyhow::Result<CreateApiTokenResponse> {
        self.send_json(Method::POST, "/api/auth/tokens", Some(req))
            .await
    }

    /// `GET /api/auth/tokens`
    pub async fn list_api_tokens(&self) -> anyhow::Result<Vec<ApiTokenSummary>> {
        self.send_json::<(), Vec<ApiTokenSummary>>(Method::GET, "/api/auth/tokens", None)
            .await
    }

    /// `DELETE /api/auth/tokens/{id}`
    pub async fn revoke_api_token(&self, id: Uuid) -> anyhow::Result<RevokeApiTokenResponse> {
        self.send_json::<(), RevokeApiTokenResponse>(
            Method::DELETE,
            &format!("/api/auth/tokens/{id}"),
            None,
        )
        .await
    }

    // ---- Workspaces ----

    /// `GET /api/workspaces`
    pub async fn list_workspaces(&self) -> anyhow::Result<Vec<WorkspaceSummary>> {
        self.send_json::<(), Vec<WorkspaceSummary>>(Method::GET, "/api/workspaces", None)
            .await
    }

    // ---- Connections ----

    /// `GET /api/connections`
    pub async fn list_connections(&self) -> anyhow::Result<Vec<Connection>> {
        self.send_json::<(), Vec<Connection>>(Method::GET, "/api/connections", None)
            .await
    }

    /// `GET /api/connections/{id}`
    pub async fn get_connection(&self, id: Uuid) -> anyhow::Result<Connection> {
        self.send_json::<(), Connection>(Method::GET, &format!("/api/connections/{id}"), None)
            .await
    }

    /// `POST /api/connections`
    pub async fn create_connection(
        &self,
        req: &CreateConnectionRequest,
    ) -> anyhow::Result<Connection> {
        self.send_json(Method::POST, "/api/connections", Some(req))
            .await
    }

    /// `PATCH /api/connections/{id}`
    pub async fn update_connection(
        &self,
        id: Uuid,
        req: &UpdateConnectionRequest,
    ) -> anyhow::Result<Connection> {
        self.send_json(Method::PATCH, &format!("/api/connections/{id}"), Some(req))
            .await
    }

    /// `DELETE /api/connections/{id}`
    pub async fn delete_connection(&self, id: Uuid) -> anyhow::Result<DeleteConnectionResponse> {
        self.send_json::<(), DeleteConnectionResponse>(
            Method::DELETE,
            &format!("/api/connections/{id}"),
            None,
        )
        .await
    }

    // ---- Sinks ----

    /// `GET /api/sinks`
    pub async fn list_sinks(&self) -> anyhow::Result<Vec<SinkRecord>> {
        self.send_json::<(), Vec<SinkRecord>>(Method::GET, "/api/sinks", None)
            .await
    }

    /// `GET /api/sinks/{id}`
    pub async fn get_sink(&self, id: Uuid) -> anyhow::Result<SinkRecord> {
        self.send_json::<(), SinkRecord>(Method::GET, &format!("/api/sinks/{id}"), None)
            .await
    }

    /// `POST /api/sinks`
    pub async fn create_sink(&self, req: &CreateSinkRequest) -> anyhow::Result<SinkRecord> {
        self.send_json(Method::POST, "/api/sinks", Some(req)).await
    }

    /// `PATCH /api/sinks/{id}`
    pub async fn update_sink(
        &self,
        id: Uuid,
        req: &UpdateSinkRequest,
    ) -> anyhow::Result<SinkRecord> {
        self.send_json(Method::PATCH, &format!("/api/sinks/{id}"), Some(req))
            .await
    }

    /// `DELETE /api/sinks/{id}`
    pub async fn delete_sink(&self, id: Uuid) -> anyhow::Result<DeleteSinkResponse> {
        self.send_json::<(), DeleteSinkResponse>(Method::DELETE, &format!("/api/sinks/{id}"), None)
            .await
    }

    // ---- Policies ----

    /// `GET /api/policies`
    pub async fn list_policies(&self, include_archived: bool) -> anyhow::Result<Vec<Policy>> {
        let path = if include_archived {
            "/api/policies?include_archived=true"
        } else {
            "/api/policies"
        };
        self.send_json::<(), Vec<Policy>>(Method::GET, path, None)
            .await
    }

    /// `GET /api/policies/{id}`
    pub async fn get_policy(&self, id: Uuid) -> anyhow::Result<Policy> {
        self.send_json::<(), Policy>(Method::GET, &format!("/api/policies/{id}"), None)
            .await
    }

    /// `POST /api/policies`
    pub async fn create_policy(&self, req: &CreatePolicyRequest) -> anyhow::Result<Policy> {
        self.send_json(Method::POST, "/api/policies", Some(req))
            .await
    }

    /// `PATCH /api/policies/{id}`
    pub async fn update_policy(
        &self,
        id: Uuid,
        req: &UpdatePolicyRequest,
    ) -> anyhow::Result<Policy> {
        self.send_json(Method::PATCH, &format!("/api/policies/{id}"), Some(req))
            .await
    }

    /// `GET /api/policies/{id}/versions`
    pub async fn list_policy_versions(
        &self,
        id: Uuid,
    ) -> anyhow::Result<Vec<PolicyVersionSummary>> {
        self.send_json::<(), Vec<PolicyVersionSummary>>(
            Method::GET,
            &format!("/api/policies/{id}/versions"),
            None,
        )
        .await
    }

    /// `POST /api/policies/{id}/versions`
    pub async fn create_policy_version(
        &self,
        id: Uuid,
        req: &CreatePolicyVersionRequest,
    ) -> anyhow::Result<PolicyVersion> {
        self.send_json(
            Method::POST,
            &format!("/api/policies/{id}/versions"),
            Some(req),
        )
        .await
    }

    /// `POST /api/policies/{id}/versions/{v}/submit`
    pub async fn submit_policy_version(
        &self,
        id: Uuid,
        version: u32,
    ) -> anyhow::Result<PolicyVersion> {
        self.send_json::<(), PolicyVersion>(
            Method::POST,
            &format!("/api/policies/{id}/versions/{version}/submit"),
            None,
        )
        .await
    }

    // ---- Pipelines ----

    /// `GET /api/pipelines`
    pub async fn list_pipelines(&self) -> anyhow::Result<Vec<Pipeline>> {
        self.send_json::<(), Vec<Pipeline>>(Method::GET, "/api/pipelines", None)
            .await
    }

    /// `GET /api/pipelines/{id}`
    pub async fn get_pipeline(&self, id: Uuid) -> anyhow::Result<Pipeline> {
        self.send_json::<(), Pipeline>(Method::GET, &format!("/api/pipelines/{id}"), None)
            .await
    }

    /// `POST /api/pipelines`
    pub async fn create_pipeline(&self, req: &CreatePipelineRequest) -> anyhow::Result<Pipeline> {
        self.send_json(Method::POST, "/api/pipelines", Some(req))
            .await
    }

    /// `PATCH /api/pipelines/{id}`
    pub async fn update_pipeline(
        &self,
        id: Uuid,
        req: &UpdatePipelineRequest,
    ) -> anyhow::Result<Pipeline> {
        self.send_json(Method::PATCH, &format!("/api/pipelines/{id}"), Some(req))
            .await
    }

    /// `DELETE /api/pipelines/{id}`
    pub async fn delete_pipeline(&self, id: Uuid) -> anyhow::Result<DeletePipelineResponse> {
        self.send_json::<(), DeletePipelineResponse>(
            Method::DELETE,
            &format!("/api/pipelines/{id}"),
            None,
        )
        .await
    }

    /// `POST /api/pipelines/{id}/runs`
    pub async fn start_run(&self, pipeline_id: Uuid, req: &StartRunRequest) -> anyhow::Result<Run> {
        self.send_json(
            Method::POST,
            &format!("/api/pipelines/{pipeline_id}/runs"),
            Some(req),
        )
        .await
    }

    // ---- Runs ----

    /// `GET /api/runs`
    pub async fn list_runs(&self, pipeline_id: Option<Uuid>) -> anyhow::Result<RunListResponse> {
        let path = match pipeline_id {
            Some(pid) => format!("/api/runs?pipeline_id={pid}"),
            None => "/api/runs".to_owned(),
        };
        self.send_json::<(), RunListResponse>(Method::GET, &path, None)
            .await
    }

    /// `GET /api/runs/{id}`
    pub async fn get_run(&self, id: Uuid) -> anyhow::Result<Run> {
        self.send_json::<(), Run>(Method::GET, &format!("/api/runs/{id}"), None)
            .await
    }

    /// `POST /api/runs/{id}/abort`
    pub async fn abort_run(&self, id: Uuid, req: &AbortRunRequest) -> anyhow::Result<Run> {
        self.send_json(Method::POST, &format!("/api/runs/{id}/abort"), Some(req))
            .await
    }

    /// `GET /api/runs/{id}/compliance-report`
    pub async fn get_run_compliance_report(&self, id: Uuid) -> anyhow::Result<ComplianceReport> {
        self.send_json::<(), ComplianceReport>(
            Method::GET,
            &format!("/api/runs/{id}/compliance-report"),
            None,
        )
        .await
    }

    /// `GET /api/runs/{id}/lineage`
    pub async fn get_run_lineage(&self, id: Uuid) -> anyhow::Result<Vec<LineageEdge>> {
        self.send_json::<(), Vec<LineageEdge>>(
            Method::GET,
            &format!("/api/runs/{id}/lineage"),
            None,
        )
        .await
    }

    // ---- Keys ----

    /// `GET /api/keys`
    pub async fn list_keys(&self) -> anyhow::Result<Vec<SecretRef>> {
        self.send_json::<(), Vec<SecretRef>>(Method::GET, "/api/keys", None)
            .await
    }

    /// `GET /api/keys/{id}`
    pub async fn get_key(&self, id: Uuid) -> anyhow::Result<SecretRef> {
        self.send_json::<(), SecretRef>(Method::GET, &format!("/api/keys/{id}"), None)
            .await
    }

    /// `POST /api/keys`
    pub async fn create_key(&self, req: &CreateSecretRequest) -> anyhow::Result<SecretRef> {
        self.send_json(Method::POST, "/api/keys", Some(req)).await
    }

    /// `DELETE /api/keys/{id}`
    pub async fn delete_key(&self, id: Uuid) -> anyhow::Result<DeleteSecretResponse> {
        self.send_json::<(), DeleteSecretResponse>(Method::DELETE, &format!("/api/keys/{id}"), None)
            .await
    }

    // ---- PQC Crypto ----

    /// `GET /api/crypto/pqc-keys`
    pub async fn get_pqc_keys(&self) -> anyhow::Result<PqcPublicKeysResponse> {
        self.send_json::<(), PqcPublicKeysResponse>(Method::GET, "/api/crypto/pqc-keys", None)
            .await
    }

    /// `POST /api/crypto/pqc-challenge`
    pub async fn issue_pqc_challenge(&self) -> anyhow::Result<PqcChallengeResponse> {
        self.send_json::<(), PqcChallengeResponse>(Method::POST, "/api/crypto/pqc-challenge", None)
            .await
    }

    // ---- System ----

    /// `GET /api/system/status`
    pub async fn get_system_status(&self) -> anyhow::Result<SystemStatusResponse> {
        self.send_json::<(), SystemStatusResponse>(Method::GET, "/api/system/status", None)
            .await
    }

    /// `GET /api/governance/readiness`
    pub async fn get_governance_readiness(&self) -> anyhow::Result<GovernanceReadiness> {
        self.send_json::<(), GovernanceReadiness>(Method::GET, "/api/governance/readiness", None)
            .await
    }
}

/// Redact any embedded `unbak_pqt_` bearer tokens from an error string.
pub(crate) fn redact_bearer_tokens(input: &str) -> String {
    const PREFIX: &str = "unbak_pqt_";
    if !input.contains(PREFIX) {
        return input.to_owned();
    }
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(idx) = rest.find(PREFIX) {
        out.push_str(&rest[..idx]);
        out.push_str("<redacted_token>");
        let after_prefix = &rest[idx + PREFIX.len()..];
        let token_len = after_prefix
            .bytes()
            .take_while(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
            .count();
        rest = &after_prefix[token_len..];
    }
    out.push_str(rest);
    out
}

/// Sanitize untrusted error text by redacting `unbak_pqt_` tokens, stripping
/// control characters, collapsing whitespace, and truncating to `max_chars`.
pub(crate) fn sanitize_error_text(raw: &str, max_chars: usize) -> String {
    let redacted = redact_bearer_tokens(raw);
    let mut out = String::new();
    let mut count = 0usize;
    let mut prev_space = true;
    for ch in redacted.chars() {
        let normalized = if ch.is_control() || ch.is_whitespace() {
            ' '
        } else {
            ch
        };
        if normalized == ' ' {
            if prev_space {
                continue;
            }
            prev_space = true;
        } else {
            prev_space = false;
        }
        if count >= max_chars {
            out.push_str("...");
            break;
        }
        out.push(normalized);
        count += 1;
    }
    out.trim_end().to_owned()
}

fn sanitize_error_snippet(body: &[u8], max_chars: usize) -> String {
    let preview = String::from_utf8_lossy(body);
    sanitize_error_text(&preview, max_chars)
}

fn format_api_error(method: Method, path: &str, status: StatusCode, body: &[u8]) -> anyhow::Error {
    if let Ok(env) = serde_json::from_slice::<ApiErrorEnvelope>(body) {
        let code = sanitize_error_text(&env.error.code, 64);
        let message = sanitize_error_text(&env.error.message, 300);
        anyhow::anyhow!(
            "{method} {path} failed with HTTP {}: [{code}] {message}",
            status.as_u16(),
        )
    } else {
        let snippet = sanitize_error_snippet(body, 200);
        if snippet.is_empty() {
            anyhow::anyhow!("{method} {path} failed with HTTP {}", status.as_u16())
        } else {
            anyhow::anyhow!(
                "{method} {path} failed with HTTP {}: {snippet}",
                status.as_u16()
            )
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_error_snippet_strips_control_chars_and_truncates_utf8_safely() {
        let raw = format!("\x1b[31merror\r\nline2\t{}", "é".repeat(250));
        let snippet = sanitize_error_snippet(raw.as_bytes(), 200);
        assert!(!snippet.contains('\x1b'));
        assert!(!snippet.contains('\r'));
        assert!(!snippet.contains('\n'));
        assert!(snippet.ends_with("..."));
        assert!(snippet.chars().count() <= 203);
    }

    #[test]
    fn client_rejects_non_loopback_plain_http_by_default() {
        let err = UnbakClient::new("http://unbak.internal:8080", None)
            .expect_err("must reject non-loopback plain http");
        assert!(err.to_string().contains("--allow-insecure-http"));
        assert!(UnbakClient::new_with_options("http://unbak.internal:8080", None, true).is_ok());
    }

    #[tokio::test]
    async fn client_refuses_http_redirects() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind loopback listener");
        let addr = listener.local_addr().expect("local_addr");
        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.expect("accept");
            let mut buf = [0u8; 1024];
            let _ = sock.read(&mut buf).await;
            let response = b"HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:1/steal\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
            let _ = sock.write_all(response).await;
        });

        let client = UnbakClient::new(
            &format!("http://{addr}"),
            Some(Sensitive::new("unbak_pqt_test".to_owned())),
        )
        .expect("build client");
        let err = client
            .get_system_status()
            .await
            .expect_err("must refuse 302 redirect");
        assert!(
            err.to_string().contains("redirects are not permitted"),
            "unexpected error: {err}"
        );
        server.await.expect("server task");
    }

    #[tokio::test]
    async fn client_attaches_workspace_header_on_json_and_empty_requests() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind loopback listener");
        let addr = listener.local_addr().expect("local_addr");
        let server = tokio::spawn(async move {
            let mut captured = Vec::new();
            for response in [
                b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n[]"
                    .as_slice(),
                b"HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    .as_slice(),
            ] {
                let (mut sock, _) = listener.accept().await.expect("accept");
                let mut buf = [0u8; 2048];
                let n = sock.read(&mut buf).await.expect("read");
                captured.push(String::from_utf8_lossy(&buf[..n]).to_ascii_lowercase());
                sock.write_all(response).await.expect("write");
            }
            captured
        });

        let client = UnbakClient::new(
            &format!("http://{addr}"),
            Some(Sensitive::new("unbak_pqt_test".to_owned())),
        )
        .expect("build client")
        .with_workspace(Some("analytics".to_owned()));
        assert_eq!(client.workspace(), Some("analytics"));

        let workspaces = client.list_workspaces().await.expect("list_workspaces");
        assert!(workspaces.is_empty());
        client.logout().await.expect("logout");

        let captured = server.await.expect("server task");
        assert_eq!(captured.len(), 2);
        for req in captured {
            assert!(
                req.contains(&format!("{WORKSPACE_HEADER}: analytics")),
                "expected {WORKSPACE_HEADER} header in request:\n{req}"
            );
        }
    }
}
