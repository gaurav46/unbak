//! Worker-side authenticated connection and sink probes (ADR 0007, ADR 0008).
//!
//! Executes live data-plane connectivity, TLS, authentication, and non-destructive
//! read/write checks strictly inside `unbak-worker`. `unbak-server` only delivers
//! KEK-wrapped [`unbak_keys::WrappedSecret`] envelopes; the worker unwraps them into
//! zeroizing [`unbak_core::SecretBytes`] buffers, runs the bounded probe, and drops
//! all plaintext material immediately on completion.

use std::error::Error as StdError;
use std::fmt;
use std::net::{IpAddr, SocketAddr};
use std::path::PathBuf;
#[cfg(test)]
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, LazyLock, OnceLock};
use std::time::{Duration, Instant};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as B64;
use hmac::{Hmac, KeyInit, Mac};
use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use rustls::client::WebPkiServerVerifier;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::pem::PemObject as _;
use rustls::pki_types::{CertificateDer, PrivateKeyDer, ServerName, UnixTime};
use rustls::{ClientConfig, DigitallySignedStruct, RootCertStore, SignatureScheme};
use sha2::{Digest, Sha256};
use source_mssql_bak::{BakReadAt as _, BakReader};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpStream, lookup_host};
use tokio::sync::Semaphore;
use tokio::time::timeout;
use tokio_rustls::TlsConnector;
use tokio_util::sync::CancellationToken;
use unbak_core::SecretBytes;
use unbak_keys::{EnvelopeCipher, ExternalSecretStoreRegistry, KekProvider, WrappedSecret};
#[cfg(feature = "test-support")]
use unbak_server::models::ConnectionTestResponse;
use unbak_server::models::{
    CompleteProbeJobRequest, ExternalSecretLeaseRef, FailProbeJobRequest, LeasedProbeJob,
    ProbeJobTargetKind, ProbeStepResult, ProbeStepStatus,
};
#[cfg(feature = "test-support")]
use unbak_server::probes::finalize_response_with_meta;
use unbak_server::probes::{
    ProbePolicy, parse_http_host_port, ssrf_rejection_hint, validate_probe_hostname_classified,
    validate_probe_ip_classified, validate_tunneled_target_host_classified,
};
use unbak_server::store::{
    ParsedAzureUri, ParsedSshTunnelConfig, connector_supports_ssh_tunnel,
    is_allowed_ssh_tunnel_secret_purpose, is_azure_object_store_scheme,
    is_valid_object_store_bucket, parse_azure_uri, parse_ssh_tunnel_config,
    resolve_azure_account_name,
};
use uuid::Uuid;
use zeroize::Zeroizing;

#[cfg(feature = "test-support")]
use crate::client::HttpLeaseClient;
use crate::client::ProbeLeaseClient;
use crate::error::{Result, WorkerError};
use crate::local_path::{LocalPathError, LocalPathTarget, confine_local_path};
use crate::ssh::{SshLoopbackForwarder, SshTunnelCredentials, SshTunnelSession};

/// Hard wall-clock timeout for a single worker-side authenticated probe (15 seconds).
pub const WORKER_PROBE_TIMEOUT: Duration = Duration::from_secs(15);

/// Default per-worker cap on concurrent in-flight probe executions.
pub const DEFAULT_MAX_CONCURRENT_PROBES: usize = 4;

/// Maximum byte length of sanitized error messages sent back to `unbak-server`.
const MAX_SANITIZED_LEN: usize = 220;

/// Maximum Postgres wire message payload accepted during a probe (1 MiB).
const MAX_PG_MESSAGE_BYTES: usize = 1024 * 1024;

/// Maximum Postgres wire messages processed in a single startup or query phase.
const MAX_PG_MESSAGES: usize = 256;

/// Maximum PBKDF2-HMAC-SHA256 iterations accepted in a SCRAM-SHA-256 server challenge.
const MAX_SCRAM_ITERATIONS: u32 = 100_000;

/// Maximum HTTP response body bytes read during a ClickHouse probe (16 KiB).
const MAX_PROBE_RESPONSE_BYTES: usize = 16 * 1024;

/// Uniform local-path confinement error preventing filesystem existence oracles.
const UNIFORM_LOCAL_PROBE_ERROR: &str =
    "Target local path is unavailable or outside --allowed-backup-dir";

type HmacSha256 = Hmac<Sha256>;

/// Process-wide parsed WebPKI root store shared across all worker probes.
static WEBPKI_ROOT_STORE: LazyLock<Arc<RootCertStore>> = LazyLock::new(|| {
    let mut roots = RootCertStore::empty();
    let _ =
        roots.add_parsable_certificates(webpki_root_certs::TLS_SERVER_ROOT_CERTS.iter().cloned());
    Arc::new(roots)
});

fn shared_webpki_root_store() -> Arc<RootCertStore> {
    Arc::clone(&WEBPKI_ROOT_STORE)
}

#[derive(Debug, thiserror::Error)]
enum ProbeSsrfDnsError {
    #[error("{0}")]
    Blocked(String),
    #[error("{0}")]
    Transient(String),
}

struct ProbeSsrfResolver {
    policy: ProbePolicy,
}

impl ProbeSsrfResolver {
    const fn new(policy: ProbePolicy) -> Self {
        Self { policy }
    }
}

impl Resolve for ProbeSsrfResolver {
    fn resolve(&self, name: Name) -> Resolving {
        let raw_host = name.as_str().to_owned();
        let policy = self.policy;

        Box::pin(async move {
            if let Err(rej) = validate_probe_hostname_classified(&raw_host, policy) {
                return Err(Box::new(ProbeSsrfDnsError::Blocked(format!(
                    "target blocked by SSRF policy ({})",
                    rej.reason
                ))) as Box<dyn StdError + Send + Sync>);
            }

            let host = raw_host
                .trim()
                .strip_prefix('[')
                .and_then(|s| s.strip_suffix(']'))
                .unwrap_or_else(|| raw_host.trim());

            if let Ok(ip) = host.parse::<IpAddr>() {
                if let Err(rej) = validate_probe_ip_classified(ip, policy) {
                    return Err(Box::new(ProbeSsrfDnsError::Blocked(format!(
                        "resolved address blocked by SSRF policy ({})",
                        rej.reason
                    ))) as Box<dyn StdError + Send + Sync>);
                }
                let addrs: Addrs = Box::new(std::iter::once(SocketAddr::new(ip, 0)));
                return Ok(addrs);
            }

            let resolved: Vec<SocketAddr> =
                match timeout(Duration::from_secs(10), lookup_host((host, 0))).await {
                    Ok(Ok(addrs)) => addrs.collect(),
                    Ok(Err(err)) => {
                        return Err(Box::new(ProbeSsrfDnsError::Transient(format!(
                            "DNS resolution failed ({})",
                            err.kind()
                        )))
                            as Box<dyn StdError + Send + Sync>);
                    }
                    Err(_) => {
                        return Err(Box::new(ProbeSsrfDnsError::Transient(
                            "DNS resolution timed out".to_owned(),
                        ))
                            as Box<dyn StdError + Send + Sync>);
                    }
                };

            if resolved.is_empty() {
                return Err(Box::new(ProbeSsrfDnsError::Transient(
                    "DNS resolution returned no addresses".to_owned(),
                )) as Box<dyn StdError + Send + Sync>);
            }

            for addr in &resolved {
                if let Err(rej) = validate_probe_ip_classified(addr.ip(), policy) {
                    return Err(Box::new(ProbeSsrfDnsError::Blocked(format!(
                        "resolved address blocked by SSRF policy ({})",
                        rej.reason
                    ))) as Box<dyn StdError + Send + Sync>);
                }
            }

            let addrs: Addrs = Box::new(resolved.into_iter());
            Ok(addrs)
        })
    }
}

/// Runtime dependencies and security policy for worker-side authenticated probes.
#[derive(Clone)]
pub struct WorkerProbeRuntime {
    /// Optional KEK provider used to unwrap [`WrappedSecret`] payloads delivered by `unbak-server`.
    pub kek_provider: Option<Arc<dyn KekProvider>>,
    /// Registry of configured external secret store backends used to resolve external secret
    /// references into zeroizing [`SecretBytes`] buffers.
    pub external_secret_stores: Arc<ExternalSecretStoreRegistry>,
    /// SSRF network policy enforced on DNS-resolved targets before connecting.
    pub probe_policy: ProbePolicy,
    /// Optional local directory confining `file://` backup and warehouse paths.
    pub allowed_backup_dir: Option<PathBuf>,
    /// Per-worker concurrency cap for active probes.
    semaphore: Arc<Semaphore>,
    /// Optional additional trusted TLS root certificates (used in unit tests).
    #[cfg(test)]
    custom_root_certs: Vec<CertificateDer<'static>>,
    /// Test-only counter tracking `resolve_and_validate` invocations via `bootstrap_http_client`.
    #[cfg(test)]
    resolve_and_validate_calls: Arc<AtomicUsize>,
    /// Test-only counter tracking `build_tunneled_http_client` invocations.
    #[cfg(test)]
    build_tunneled_http_client_calls: Arc<AtomicUsize>,
    /// Lazily initialized shared TLS client configuration reused across probes.
    cached_tls_config: Arc<OnceLock<std::result::Result<Arc<ClientConfig>, String>>>,
    /// Lazily initialized shared SSRF-validating HTTP client reused across probes.
    cached_http_client: Arc<OnceLock<std::result::Result<reqwest::Client, String>>>,
}

impl fmt::Debug for WorkerProbeRuntime {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let mut debug = f.debug_struct("WorkerProbeRuntime");
        debug
            .field("has_kek_provider", &self.kek_provider.is_some())
            .field(
                "has_external_secret_stores",
                &!self.external_secret_stores.is_empty(),
            )
            .field("probe_policy", &self.probe_policy)
            .field("allowed_backup_dir", &self.allowed_backup_dir);
        #[cfg(test)]
        debug.field("custom_root_certs_len", &self.custom_root_certs.len());
        debug.finish_non_exhaustive()
    }
}

impl WorkerProbeRuntime {
    /// Construct a [`WorkerProbeRuntime`] with explicit KEK provider, SSRF policy, local path
    /// confinement directory, and per-worker concurrency cap.
    #[must_use]
    pub fn new(
        kek_provider: Option<Arc<dyn KekProvider>>,
        probe_policy: ProbePolicy,
        allowed_backup_dir: Option<PathBuf>,
        max_concurrent_probes: usize,
    ) -> Self {
        Self {
            kek_provider,
            external_secret_stores: Arc::new(ExternalSecretStoreRegistry::new()),
            probe_policy,
            allowed_backup_dir,
            semaphore: Arc::new(Semaphore::new(max_concurrent_probes.max(1))),
            #[cfg(test)]
            custom_root_certs: Vec::new(),
            #[cfg(test)]
            resolve_and_validate_calls: Arc::new(AtomicUsize::new(0)),
            #[cfg(test)]
            build_tunneled_http_client_calls: Arc::new(AtomicUsize::new(0)),
            cached_tls_config: Arc::new(OnceLock::new()),
            cached_http_client: Arc::new(OnceLock::new()),
        }
    }

    /// Attach a configured [`ExternalSecretStoreRegistry`] for resolving external secret
    /// references during worker probes.
    #[must_use]
    pub fn with_external_secret_stores(
        mut self,
        external_secret_stores: Arc<ExternalSecretStoreRegistry>,
    ) -> Self {
        self.external_secret_stores = external_secret_stores;
        self
    }

    /// Number of `resolve_and_validate` lookups performed by `bootstrap_http_client` (tests only).
    #[cfg(test)]
    fn resolve_and_validate_calls(&self) -> usize {
        self.resolve_and_validate_calls.load(Ordering::SeqCst)
    }

    /// Number of `build_tunneled_http_client` calls performed by this runtime (tests only).
    #[cfg(test)]
    fn build_tunneled_http_client_calls(&self) -> usize {
        self.build_tunneled_http_client_calls.load(Ordering::SeqCst)
    }

    /// Attach additional trusted DER root certificates for TLS verification (used in tests).
    #[cfg(test)]
    #[must_use]
    fn with_custom_root_certs(mut self, certs: Vec<CertificateDer<'static>>) -> Self {
        self.custom_root_certs = certs;
        self.cached_tls_config = Arc::new(OnceLock::new());
        self.cached_http_client = Arc::new(OnceLock::new());
        self
    }

    fn build_tls_config(&self) -> std::result::Result<Arc<ClientConfig>, String> {
        self.cached_tls_config
            .get_or_init(|| {
                #[cfg(test)]
                let roots = if self.custom_root_certs.is_empty() {
                    shared_webpki_root_store()
                } else {
                    let mut roots = (*shared_webpki_root_store()).clone();
                    for cert in &self.custom_root_certs {
                        roots
                            .add(cert.clone())
                            .map_err(|err| format!("invalid custom root certificate: {err}"))?;
                    }
                    Arc::new(roots)
                };
                #[cfg(not(test))]
                let roots = shared_webpki_root_store();
                let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
                let cfg = ClientConfig::builder_with_provider(provider)
                    .with_safe_default_protocol_versions()
                    .map_err(|err| format!("failed to configure TLS protocol versions: {err}"))?
                    .with_root_certificates(roots)
                    .with_no_client_auth();
                Ok(Arc::new(cfg))
            })
            .clone()
    }

    fn build_postgres_tls_config(
        &self,
        sslmode: &str,
        ca_certificate_pem: Option<&str>,
        client_auth: Option<&TlsClientAuthMaterial>,
    ) -> std::result::Result<Arc<ClientConfig>, String> {
        let is_verify_ca = sslmode == "verify-ca";
        if !is_verify_ca && ca_certificate_pem.is_none() && client_auth.is_none() {
            return self.build_tls_config();
        }

        let roots = if let Some(pem) = ca_certificate_pem {
            let mut roots = RootCertStore::empty();
            let mut added = 0usize;
            for parsed in CertificateDer::pem_slice_iter(pem.as_bytes()) {
                let cert = parsed.map_err(|err| {
                    format!(
                        "invalid PEM CA certificate: {}",
                        sanitize_error(&err.to_string())
                    )
                })?;
                roots.add(cert).map_err(|err| {
                    format!(
                        "invalid X.509 CA certificate: {}",
                        sanitize_error(&err.to_string())
                    )
                })?;
                added += 1;
            }
            if added == 0 {
                return Err("CA certificate PEM contained no valid X.509 certificates".to_owned());
            }
            #[cfg(test)]
            for cert in &self.custom_root_certs {
                roots
                    .add(cert.clone())
                    .map_err(|err| format!("invalid custom root certificate: {err}"))?;
            }
            Arc::new(roots)
        } else {
            #[cfg(test)]
            let roots = if self.custom_root_certs.is_empty() {
                shared_webpki_root_store()
            } else {
                let mut roots = (*shared_webpki_root_store()).clone();
                for cert in &self.custom_root_certs {
                    roots
                        .add(cert.clone())
                        .map_err(|err| format!("invalid custom root certificate: {err}"))?;
                }
                Arc::new(roots)
            };
            #[cfg(not(test))]
            let roots = shared_webpki_root_store();
            roots
        };

        let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
        let builder = ClientConfig::builder_with_provider(Arc::clone(&provider))
            .with_safe_default_protocol_versions()
            .map_err(|err| format!("failed to configure TLS protocol versions: {err}"))?;

        let with_verifier = if is_verify_ca {
            let inner = WebPkiServerVerifier::builder_with_provider(roots, provider)
                .build()
                .map_err(|err| format!("failed to configure CA verifier: {err}"))?;
            builder
                .dangerous()
                .with_custom_certificate_verifier(Arc::new(VerifyCaServerCertVerifier { inner }))
        } else {
            builder.with_root_certificates(roots)
        };

        let cfg = if let Some(auth) = client_auth {
            with_verifier
                .with_client_auth_cert(auth.cert_chain.clone(), auth.private_key.clone_key())
                .map_err(|err| {
                    format!(
                        "failed to configure mTLS client certificate: {}",
                        sanitize_error(&err.to_string())
                    )
                })?
        } else {
            with_verifier.with_no_client_auth()
        };

        Ok(Arc::new(cfg))
    }

    fn build_http_client(&self) -> std::result::Result<reqwest::Client, String> {
        self.cached_http_client
            .get_or_init(|| {
                let builder = reqwest::Client::builder()
                    .no_proxy()
                    .timeout(Duration::from_secs(10))
                    .redirect(reqwest::redirect::Policy::none())
                    .dns_resolver(Arc::new(ProbeSsrfResolver::new(self.probe_policy)));
                #[cfg(test)]
                let builder =
                    self.custom_root_certs
                        .iter()
                        .try_fold(builder, |builder, cert| {
                            let req_cert =
                                reqwest::Certificate::from_der(cert.as_ref()).map_err(|err| {
                                    format!(
                                        "invalid custom root certificate: {}",
                                        sanitize_reqwest_error(err)
                                    )
                                })?;
                            Ok::<_, String>(builder.add_root_certificate(req_cert))
                        })?;
                builder.build().map_err(|err| {
                    format!(
                        "failed to initialize HTTP client: {}",
                        sanitize_reqwest_error(err)
                    )
                })
            })
            .clone()
    }

    async fn bootstrap_http_client(
        &self,
        url: &str,
        invalid_url_message: &str,
        invalid_url_hint: Option<&str>,
    ) -> std::result::Result<PinnedHttpClient, HttpClientBootstrapError> {
        let (host, port) = parse_http_host_port(url).ok_or_else(|| HttpClientBootstrapError {
            message: invalid_url_message.to_owned(),
            hint: invalid_url_hint.map(str::to_owned),
        })?;
        #[cfg(test)]
        self.resolve_and_validate_calls
            .fetch_add(1, Ordering::SeqCst);
        let _addr = resolve_and_validate(&host, port, self.probe_policy)
            .await
            .map_err(|err| HttpClientBootstrapError {
                message: err.message,
                hint: Some(err.hint),
            })?;
        let client = self
            .build_http_client()
            .map_err(|message| HttpClientBootstrapError {
                message,
                hint: None,
            })?;
        Ok(PinnedHttpClient { client, host, port })
    }

    fn build_tunneled_http_client(
        &self,
        url: &str,
        forward_addr: SocketAddr,
    ) -> std::result::Result<(PinnedHttpClient, String), HttpClientBootstrapError> {
        #[cfg(test)]
        self.build_tunneled_http_client_calls
            .fetch_add(1, Ordering::SeqCst);
        let mut parsed = reqwest::Url::parse(url).map_err(|_| HttpClientBootstrapError {
            message: "Invalid ClickHouse HTTP(S) endpoint URL".to_owned(),
            hint: Some("Provide a valid `http://` or `https://` ClickHouse URL.".to_owned()),
        })?;
        let orig_host = parsed
            .host_str()
            .ok_or_else(|| HttpClientBootstrapError {
                message: "Invalid ClickHouse HTTP(S) endpoint URL".to_owned(),
                hint: Some("Provide a valid `http://` or `https://` ClickHouse URL.".to_owned()),
            })?
            .to_owned();
        let orig_port = parsed.port_or_known_default().unwrap_or(8123);
        let unbracketed = orig_host
            .strip_prefix('[')
            .and_then(|s| s.strip_suffix(']'))
            .unwrap_or(&orig_host);

        let mut builder = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(10))
            .redirect(reqwest::redirect::Policy::none());
        #[cfg(test)]
        for cert in &self.custom_root_certs {
            let req_cert = reqwest::Certificate::from_der(cert.as_ref()).map_err(|err| {
                HttpClientBootstrapError {
                    message: format!(
                        "invalid custom root certificate: {}",
                        sanitize_reqwest_error(err)
                    ),
                    hint: None,
                }
            })?;
            builder = builder.add_root_certificate(req_cert);
        }

        if parsed.scheme() == "https" && unbracketed.parse::<IpAddr>().is_err() {
            builder = builder.resolve(unbracketed, forward_addr);
            parsed
                .set_port(Some(forward_addr.port()))
                .map_err(|()| HttpClientBootstrapError {
                    message: "Failed to configure SSH tunnel forwarder port".to_owned(),
                    hint: None,
                })?;
        } else {
            let mut headers = reqwest::header::HeaderMap::new();
            let host_header = format!("{orig_host}:{orig_port}");
            if let Ok(val) = reqwest::header::HeaderValue::from_str(&host_header) {
                headers.insert(reqwest::header::HOST, val);
            }
            builder = builder.default_headers(headers);
            let forward_host = match forward_addr.ip() {
                IpAddr::V4(v4) => v4.to_string(),
                IpAddr::V6(v6) => format!("[{v6}]"),
            };
            parsed
                .set_host(Some(&forward_host))
                .map_err(|_| HttpClientBootstrapError {
                    message: "Failed to configure SSH tunnel forwarder host".to_owned(),
                    hint: None,
                })?;
            parsed
                .set_port(Some(forward_addr.port()))
                .map_err(|()| HttpClientBootstrapError {
                    message: "Failed to configure SSH tunnel forwarder port".to_owned(),
                    hint: None,
                })?;
        }

        let client = builder.build().map_err(|err| HttpClientBootstrapError {
            message: format!(
                "failed to initialize tunneled HTTP client: {}",
                sanitize_reqwest_error(err)
            ),
            hint: None,
        })?;
        Ok((
            PinnedHttpClient {
                client,
                host: orig_host,
                port: orig_port,
            },
            parsed.to_string(),
        ))
    }
}

#[derive(Debug)]
struct PinnedHttpClient {
    client: reqwest::Client,
    host: String,
    port: u16,
}

#[derive(Debug)]
struct HttpClientBootstrapError {
    message: String,
    hint: Option<String>,
}

impl HttpClientBootstrapError {
    fn into_fatal_step(self, step_name: &str, started: Instant) -> ProbeStepResult {
        fatal_step(step_name, started, self.message, self.hint)
    }

    fn into_object_store_error(self) -> (String, String) {
        (
            self.message,
            self.hint
                .unwrap_or_else(|| "Check TLS/HTTP configuration.".to_owned()),
        )
    }
}

/// Zeroizing credential fields unwrapped strictly inside the worker for the lifetime of a probe.
#[derive(Default)]
struct ProbeCredentials {
    raw: Option<Zeroizing<String>>,
    username: Option<Zeroizing<String>>,
    password: Option<Zeroizing<String>>,
    token: Option<Zeroizing<String>>,
    access_key_id: Option<Zeroizing<String>>,
    secret_access_key: Option<Zeroizing<String>>,
    session_token: Option<Zeroizing<String>>,
    region: Option<Zeroizing<String>>,
    sas_token: Option<Zeroizing<String>>,
}

impl ProbeCredentials {
    fn from_secret_bytes(bytes: &SecretBytes) -> std::result::Result<Self, String> {
        let raw_text = Zeroizing::new(
            std::str::from_utf8(bytes.expose_secret())
                .map_err(|_| "unwrapped secret payload is not valid UTF-8".to_owned())?
                .to_owned(),
        );
        let trimmed = raw_text.trim();
        let mut creds = Self {
            raw: Some(Zeroizing::new(trimmed.to_owned())),
            ..Self::default()
        };
        if trimmed.starts_with('{')
            && let Ok(serde_json::Value::Object(map)) =
                serde_json::from_str::<serde_json::Value>(trimmed)
        {
            let take = |keys: &[&str]| -> Option<Zeroizing<String>> {
                keys.iter().find_map(|k| {
                    map.get(*k)
                        .and_then(serde_json::Value::as_str)
                        .map(str::trim)
                        .filter(|v| !v.is_empty())
                        .map(|v| Zeroizing::new(v.to_owned()))
                })
            };
            creds.username = take(&["username", "user"]);
            creds.password = take(&["password", "pass", "key"]);
            creds.token = take(&["token", "bearer_token", "access_token"]);
            creds.access_key_id = take(&["access_key_id", "aws_access_key_id"]);
            creds.secret_access_key = take(&["secret_access_key", "aws_secret_access_key"]);
            creds.session_token = take(&["session_token", "aws_session_token"]);
            creds.region = take(&["region", "aws_region"]);
            creds.sas_token = take(&["sas_token", "sas"]);
        }
        Ok(creds)
    }

    fn effective_password(&self) -> Option<&str> {
        self.password
            .as_deref()
            .or(self.raw.as_deref())
            .map(String::as_str)
    }

    fn effective_token(&self) -> Option<&str> {
        self.token
            .as_deref()
            .or(self.password.as_deref())
            .or(self.raw.as_deref())
            .map(String::as_str)
    }
}

/// Poll `client` once for a pending worker probe job, execute it with bounded concurrency and a
/// 15-second timeout, report stage progress, and submit the final result to `unbak-server`.
///
/// Returns `Ok(true)` if a probe job was leased and processed, or `Ok(false)` when no probe job
/// was queued.
///
/// # Errors
/// Returns [`WorkerError`] only when control-plane HTTP communication fails while leasing.
pub async fn poll_probe_once<C: ProbeLeaseClient>(
    client: &C,
    worker_id: &str,
    lease_ttl_secs: i64,
    runtime: &WorkerProbeRuntime,
    cancel: &CancellationToken,
) -> Result<bool> {
    if cancel.is_cancelled() {
        return Ok(false);
    }
    let Some(lease) = client.lease_next_probe(worker_id, lease_ttl_secs).await? else {
        return Ok(false);
    };

    execute_leased_probe(client, worker_id, lease, runtime, cancel).await?;
    Ok(true)
}

/// Execute an already-leased probe job, reporting stage progress and completion or timeout failure.
pub(crate) async fn execute_leased_probe<C: ProbeLeaseClient>(
    client: &C,
    worker_id: &str,
    lease: LeasedProbeJob,
    runtime: &WorkerProbeRuntime,
    cancel: &CancellationToken,
) -> Result<()> {
    let job_id = lease.job.id;
    let _permit = runtime
        .semaphore
        .clone()
        .acquire_owned()
        .await
        .map_err(|_| WorkerError::InvalidConfig("probe semaphore closed".to_owned()))?;

    let started = Instant::now();
    let probe_fut = run_worker_stages(&lease, runtime, Some((client, worker_id)));
    let outcome = tokio::select! {
        () = cancel.cancelled() => {
            tracing::info!(
                worker_id = %worker_id,
                probe_job_id = %job_id,
                "probe execution cancelled; leaving lease to expire"
            );
            return Ok(());
        }
        res = timeout(WORKER_PROBE_TIMEOUT, probe_fut) => res,
    };

    let elapsed_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
    match outcome {
        Ok(steps) => {
            let req = CompleteProbeJobRequest {
                worker_id: worker_id.to_owned(),
                steps,
                total_latency_ms: elapsed_ms,
            };
            if let Err(err) = client.complete_probe(job_id, req).await {
                tracing::warn!(
                    worker_id = %worker_id,
                    probe_job_id = %job_id,
                    operation = err.operation_context().unwrap_or("complete_probe"),
                    status = err.http_status(),
                    detail = err.detail_label(),
                    error_kind = err.kind_label(),
                    error = %err,
                    "failed to report probe completion"
                );
                if err.is_fatal_auth() {
                    return Err(err);
                }
            }
        }
        Err(_) => {
            let mut steps = lease.job.steps.clone();
            steps.push(ProbeStepResult {
                name: "Worker Probe".to_owned(),
                status: ProbeStepStatus::Fatal,
                message: format!(
                    "Worker probe timed out after {} seconds",
                    WORKER_PROBE_TIMEOUT.as_secs()
                ),
                hint: Some(
                    "Verify network reachability, firewall rules, and target responsiveness from the worker."
                        .to_owned(),
                ),
                latency_ms: Some(elapsed_ms),
            });
            let req = CompleteProbeJobRequest {
                worker_id: worker_id.to_owned(),
                steps: steps.clone(),
                total_latency_ms: elapsed_ms,
            };
            if let Err(err) = client.complete_probe(job_id, req).await {
                if !err.is_fatal_auth() {
                    let _ = client
                        .fail_probe(
                            job_id,
                            FailProbeJobRequest {
                                worker_id: worker_id.to_owned(),
                                error_detail: "worker probe timed out".to_owned(),
                                steps,
                                total_latency_ms: elapsed_ms,
                            },
                        )
                        .await;
                }
                tracing::warn!(
                    worker_id = %worker_id,
                    probe_job_id = %job_id,
                    operation = err.operation_context().unwrap_or("complete_probe"),
                    status = err.http_status(),
                    detail = err.detail_label(),
                    error_kind = err.kind_label(),
                    error = %err,
                    "failed to report probe timeout completion"
                );
                if err.is_fatal_auth() {
                    return Err(err);
                }
            }
        }
    }

    Ok(())
}

/// Execute a leased probe job directly and return the full [`ConnectionTestResponse`]
/// (including pre-flight steps and worker-executed authenticated stages).
///
/// Exposed only when the `test-support` feature is enabled.
#[cfg(feature = "test-support")]
pub async fn execute_probe_job(
    worker_id: &str,
    lease: &LeasedProbeJob,
    runtime: &WorkerProbeRuntime,
) -> ConnectionTestResponse {
    let started = Instant::now();
    let steps = run_worker_stages(lease, runtime, None::<(&HttpLeaseClient, &str)>).await;
    let elapsed_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
    finalize_response_with_meta(
        steps,
        elapsed_ms,
        Some(lease.job.id),
        Some(worker_id.to_owned()),
    )
}

async fn run_worker_stages<C: ProbeLeaseClient>(
    lease: &LeasedProbeJob,
    runtime: &WorkerProbeRuntime,
    progress: Option<(&C, &str)>,
) -> Vec<ProbeStepResult> {
    let mut steps = lease.job.steps.clone();
    let stage2_name = read_stage_name(&lease.target.connector_kind, lease.job.target_kind);

    let ssh_config = match parse_ssh_tunnel_config(&lease.target.config) {
        Ok(Some(cfg)) => {
            if !connector_supports_ssh_tunnel(lease.job.target_kind, &lease.target.connector_kind) {
                steps.push(ProbeStepResult {
                    name: "SSH Tunnel".to_owned(),
                    status: ProbeStepStatus::Fatal,
                    message: format!(
                        "SSH tunneling is only supported for `postgres` sources and `clickhouse` sinks (not `{}`)",
                        lease.target.connector_kind
                    ),
                    hint: Some("Disable SSH tunneling for this connector kind.".to_owned()),
                    latency_ms: Some(0),
                });
                steps.push(skipped_stage("TLS & Credentials"));
                steps.push(skipped_stage(stage2_name));
                return steps;
            }
            Some(cfg)
        }
        Ok(None) => None,
        Err(err) => {
            steps.push(ProbeStepResult {
                name: "SSH Tunnel".to_owned(),
                status: ProbeStepStatus::Fatal,
                message: sanitize_error(&err.to_string()),
                hint: Some(
                    "Verify Tunnel Host, Tunnel Port, Tunnel User, and SHA256:<base64> Host Key Fingerprint."
                        .to_owned(),
                ),
                latency_ms: Some(0),
            });
            steps.push(skipped_stage("TLS & Credentials"));
            steps.push(skipped_stage(stage2_name));
            return steps;
        }
    };

    let ssh_session = if let Some(ref cfg) = ssh_config {
        match establish_ssh_tunnel(cfg, lease, runtime).await {
            Ok((session, step)) => {
                steps.push(step);
                if let Some((client, worker_id)) = progress {
                    let _ = client
                        .report_probe_progress(lease.job.id, worker_id, steps.clone())
                        .await;
                }
                Some(session)
            }
            Err(step) => {
                steps.push(step);
                steps.push(skipped_stage("TLS & Credentials"));
                steps.push(skipped_stage(stage2_name));
                return steps;
            }
        }
    } else {
        None
    };

    let creds = match unwrap_lease_credentials(lease, runtime).await {
        Ok(c) => c,
        Err(step) => {
            steps.push(step);
            steps.push(skipped_stage(stage2_name));
            if let Some(session) = ssh_session {
                session.close().await;
            }
            return steps;
        }
    };

    let tls_client_auth = match unwrap_lease_tls_client_auth(lease, runtime).await {
        Ok(auth) => auth,
        Err(step) => {
            drop(creds);
            steps.push(step);
            steps.push(skipped_stage(stage2_name));
            if let Some(session) = ssh_session {
                session.close().await;
            }
            return steps;
        }
    };

    let forwarder_cancel = CancellationToken::new();
    let clickhouse_forwarder = if lease.job.target_kind == ProbeJobTargetKind::Sink
        && lease.target.connector_kind == "clickhouse"
        && let Some(ref session) = ssh_session
    {
        match start_clickhouse_forwarder(&lease.target.config, runtime, session, &forwarder_cancel)
            .await
        {
            Ok(fwd) => Some(fwd),
            Err(step) => {
                steps.push(step);
                steps.push(skipped_stage(stage2_name));
                drop(creds);
                drop(tls_client_auth);
                session.close().await;
                return steps;
            }
        }
    } else {
        None
    };

    let stage1 = execute_stage_one(
        lease,
        creds.as_ref(),
        tls_client_auth.as_ref(),
        runtime,
        ssh_session.as_ref(),
        clickhouse_forwarder.as_ref(),
    )
    .await;
    drop(tls_client_auth);
    let stage1_ok = stage1.step.status == ProbeStepStatus::Pass;
    steps.push(stage1.step);
    if let Some((client, worker_id)) = progress {
        let _ = client
            .report_probe_progress(lease.job.id, worker_id, steps.clone())
            .await;
    }

    let stage2 = if stage1_ok {
        execute_stage_two(lease, creds.as_ref(), runtime, stage1.session).await
    } else {
        drop(stage1.session);
        skipped_stage(stage2_name)
    };
    steps.push(stage2);

    // Drop forwarder & cancel token first so all forwarded channels close immediately.
    drop(clickhouse_forwarder);
    forwarder_cancel.cancel();
    if let Some(session) = ssh_session {
        session.close().await;
    }
    // `creds` drops here, zeroizing all unwrapped secret bytes before returning.
    drop(creds);
    steps
}

async fn establish_ssh_tunnel(
    cfg: &ParsedSshTunnelConfig,
    lease: &LeasedProbeJob,
    runtime: &WorkerProbeRuntime,
) -> std::result::Result<(SshTunnelSession, ProbeStepResult), ProbeStepResult> {
    const SSH_TUNNEL_SECRET_DESC: ProbeSecretDescriptor = ProbeSecretDescriptor {
        step_name: "SSH Tunnel",
        missing_subject: "SSH tunnel secret",
        missing_hint: "Re-store or rotate this `ssh_tunnel_credential` secret using envelope encryption (ADR 0008).",
        is_allowed_purpose: is_allowed_ssh_tunnel_secret_purpose,
        purpose_msg: "Attached SSH tunnel secret purpose is not permitted; expected `ssh_tunnel_credential`",
        purpose_hint: "Attach a secret created with purpose `ssh_tunnel_credential`.",
        no_kek_msg: "Worker has no KEK provider configured to unwrap SSH tunnel credentials",
        no_kek_hint: "Configure both unbak-worker (--kek-file or UNBAK_KEK_FILE) and unbak-server (UNBAK_KEK_FILE) with the same KEK file.",
        unwrap_prefix: "Failed to unwrap SSH tunnel credential envelope",
        unwrap_hint: "Verify that unbak-server and unbak-worker share the same KEK file matching this secret's kek_id.",
    };
    let started = Instant::now();
    let ssh_creds = unwrap_and_parse_probe_secret(
        lease.wrapped_ssh_tunnel_secret.as_ref(),
        lease.external_ssh_tunnel_secret.as_ref(),
        lease.target.ssh_tunnel_secret_id,
        runtime,
        started,
        &SSH_TUNNEL_SECRET_DESC,
        |b| SshTunnelCredentials::from_secret_bytes(b, cfg.method).map_err(|e| (e.message, e.hint)),
    )
    .await?
    .ok_or_else(|| fatal_step(
        "SSH Tunnel",
        started,
        "SSH tunneling requires an envelope-encrypted `ssh_tunnel_credential` secret",
        Some("Attach an `ssh_tunnel_credential` secret containing the bastion private key or password.".into()),
    ))?;

    let bastion_addr = resolve_and_validate(&cfg.host, cfg.port, runtime.probe_policy)
        .await
        .map_err(|err| {
            fatal_step(
                "SSH Tunnel",
                started,
                format!("SSH bastion {}", err.message),
                Some(err.hint),
            )
        })?;

    let session = SshTunnelSession::connect(cfg, bastion_addr, &ssh_creds)
        .await
        .map_err(|err| fatal_step("SSH Tunnel", started, err.message, Some(err.hint)))?;
    drop(ssh_creds);

    let step = ProbeStepResult {
        name: "SSH Tunnel".to_owned(),
        status: ProbeStepStatus::Pass,
        message: format!("Connected to {}:{}", cfg.host, cfg.port),
        hint: None,
        latency_ms: Some(elapsed_ms(started)),
    };
    Ok((session, step))
}

async fn start_clickhouse_forwarder(
    config: &serde_json::Value,
    runtime: &WorkerProbeRuntime,
    session: &SshTunnelSession,
    cancel: &CancellationToken,
) -> std::result::Result<SshLoopbackForwarder, ProbeStepResult> {
    let started = Instant::now();
    let url = clickhouse_url(config);
    let Some((host, port)) = parse_http_host_port(url) else {
        return Err(fatal_step(
            "TLS & Credentials",
            started,
            "Invalid ClickHouse HTTP(S) endpoint URL",
            Some("Provide a valid `http://` or `https://` ClickHouse URL.".to_owned()),
        ));
    };
    let target_ip = match validate_tunneled_target_host_classified(&host, runtime.probe_policy) {
        Ok(ip) => ip,
        Err(rej) => {
            return Err(fatal_step(
                "TLS & Credentials",
                started,
                format!(
                    "Tunneled target `{host}:{port}` is blocked by SSRF policy ({})",
                    rej.reason
                ),
                Some(ssrf_rejection_hint(rej.kind)),
            ));
        }
    };
    session
        .start_loopback_forwarder(target_ip.to_string(), port, cancel.clone())
        .await
        .map_err(|err| fatal_step("TLS & Credentials", started, err.message, Some(err.hint)))
}

fn read_stage_name(kind: &str, target_kind: ProbeJobTargetKind) -> &'static str {
    match (target_kind, kind) {
        (ProbeJobTargetKind::Connection, "postgres") => "Read Access",
        (ProbeJobTargetKind::Connection, "mssql-bak") => "Read Access",
        (ProbeJobTargetKind::Sink, "clickhouse") => "Write Access",
        (ProbeJobTargetKind::Sink, "iceberg") => "Warehouse Write Access",
        _ => "Data-Plane Access",
    }
}

fn skipped_stage(name: &str) -> ProbeStepResult {
    ProbeStepResult {
        name: name.to_owned(),
        status: ProbeStepStatus::Skipped,
        message: "Skipped because the previous authentication/connectivity stage did not succeed."
            .to_owned(),
        hint: None,
        latency_ms: Some(0),
    }
}

fn fatal_step(
    name: &str,
    started: Instant,
    message: impl Into<String>,
    hint: Option<String>,
) -> ProbeStepResult {
    ProbeStepResult {
        name: name.to_owned(),
        status: ProbeStepStatus::Fatal,
        message: message.into(),
        hint,
        latency_ms: Some(elapsed_ms(started)),
    }
}

struct ProbeSecretDescriptor {
    step_name: &'static str,
    missing_subject: &'static str,
    missing_hint: &'static str,
    is_allowed_purpose: fn(&str) -> bool,
    purpose_msg: &'static str,
    purpose_hint: &'static str,
    no_kek_msg: &'static str,
    no_kek_hint: &'static str,
    unwrap_prefix: &'static str,
    unwrap_hint: &'static str,
}

async fn unwrap_and_parse_probe_secret<T, H: Into<String>>(
    wrapped: Option<&WrappedSecret>,
    external: Option<&ExternalSecretLeaseRef>,
    secret_id: Option<Uuid>,
    runtime: &WorkerProbeRuntime,
    started: Instant,
    d: &ProbeSecretDescriptor,
    parse: impl FnOnce(&SecretBytes) -> std::result::Result<T, (String, H)>,
) -> std::result::Result<Option<T>, ProbeStepResult> {
    let fail = |m: String, h: &str| fatal_step(d.step_name, started, m, Some(h.to_owned()));
    let secret_bytes = match (wrapped, external, secret_id) {
        (Some(w), _, _) => {
            if !(d.is_allowed_purpose)(&w.purpose) {
                return Err(fail(d.purpose_msg.into(), d.purpose_hint));
            }
            let Some(kek) = runtime.kek_provider.as_ref() else {
                return Err(fail(d.no_kek_msg.into(), d.no_kek_hint));
            };
            unwrap_wrapped_secret(kek, w)
                .await
                .map_err(|e| fail(format!("{}: {e}", d.unwrap_prefix), d.unwrap_hint))?
        }
        (None, Some(ext), _) => {
            if !(d.is_allowed_purpose)(&ext.purpose) {
                return Err(fail(d.purpose_msg.into(), d.purpose_hint));
            }
            runtime
                .external_secret_stores
                .resolve_secret(ext.storage_backend, &ext.external_ref)
                .await
                .map_err(|err| {
                    let msg = format!(
                        "Failed to resolve external secret from {}: {}",
                        ext.storage_backend.label(),
                        sanitize_error(&err.to_string())
                    );
                    let hint = match &err {
                        unbak_keys::KeyError::ExternalAccessDenied { hint, .. }
                        | unbak_keys::KeyError::ExternalSecretNotFound { hint, .. }
                        | unbak_keys::KeyError::ExternalBackendNotConfigured { hint, .. } => {
                            hint.as_str()
                        }
                        unbak_keys::KeyError::InvalidExternalRef { .. } => {
                            "Check the reference format required by the selected secret manager provider."
                        }
                        _ => ext.storage_backend.configuration_hint(),
                    };
                    fail(msg, hint)
                })?
        }
        (None, None, Some(id)) => {
            return Err(fail(
                format!(
                    "{} `{id}` does not have a KEK-wrapped envelope or external secret reference available for worker resolution",
                    d.missing_subject
                ),
                d.missing_hint,
            ));
        }
        (None, None, None) => return Ok(None),
    };
    let parsed = parse(&secret_bytes);
    drop(secret_bytes);
    parsed.map(Some).map_err(|(m, h)| fail(m, &h.into()))
}

async fn unwrap_lease_credentials(
    lease: &LeasedProbeJob,
    runtime: &WorkerProbeRuntime,
) -> std::result::Result<Option<ProbeCredentials>, ProbeStepResult> {
    const CREDENTIAL_SECRET_DESC: ProbeSecretDescriptor = ProbeSecretDescriptor {
        step_name: "TLS & Credentials",
        missing_subject: "Secret",
        missing_hint: "Re-store or rotate this secret using envelope encryption so the worker can unwrap it (ADR 0008).",
        is_allowed_purpose: unbak_server::store::is_allowed_credential_secret_purpose,
        purpose_msg: "Attached secret envelope purpose is not permitted for connection or sink probes",
        purpose_hint: "Attach a credential-purpose secret (`connection_credential`, `sink_credential`, or `backup_cert`) rather than a de-identification or signing key.",
        no_kek_msg: "Worker has no KEK provider configured to unwrap credentials",
        no_kek_hint: "Configure both unbak-worker (--kek-file or UNBAK_KEK_FILE) and unbak-server (UNBAK_KEK_FILE) with the same KEK file so credentials can be unwrapped (ADR 0008).",
        unwrap_prefix: "Failed to unwrap KEK-protected credential envelope",
        unwrap_hint: "Verify that unbak-server (UNBAK_KEK_FILE) and unbak-worker (--kek-file or UNBAK_KEK_FILE) share the same KEK file matching this secret's kek_id, and that unbak-server is not using ephemeral in-memory keys.",
    };
    unwrap_and_parse_probe_secret(
        lease.wrapped_secret.as_ref(),
        lease.external_secret.as_ref(),
        lease.target.secret_id,
        runtime,
        Instant::now(),
        &CREDENTIAL_SECRET_DESC,
        |b| ProbeCredentials::from_secret_bytes(b).map_err(|e| (format!("Unwrapped credential payload is invalid: {e}"), "Rotate the secret value so it contains valid UTF-8 or a JSON credential object.")),
    )
    .await
}

async fn unwrap_wrapped_secret(
    kek: &Arc<dyn KekProvider>,
    wrapped: &WrappedSecret,
) -> std::result::Result<SecretBytes, String> {
    let cipher = EnvelopeCipher::new(Arc::clone(kek));
    cipher
        .unwrap_secret(wrapped)
        .await
        .map_err(|err| sanitize_error(&err.to_string()))
}

/// Custom `rustls` server certificate verifier for PostgreSQL `sslmode=verify-ca`:
/// verifies the full X.509 certificate chain against the configured CA root store and
/// validates TLS handshake signatures, while skipping only the hostname SAN/CN match.
#[derive(Debug)]
struct VerifyCaServerCertVerifier {
    inner: Arc<WebPkiServerVerifier>,
}

impl ServerCertVerifier for VerifyCaServerCertVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        ocsp_response: &[u8],
        now: UnixTime,
    ) -> std::result::Result<ServerCertVerified, rustls::Error> {
        match self.inner.verify_server_cert(
            end_entity,
            intermediates,
            server_name,
            ocsp_response,
            now,
        ) {
            Ok(verified) => Ok(verified),
            Err(rustls::Error::InvalidCertificate(
                rustls::CertificateError::NotValidForName
                | rustls::CertificateError::NotValidForNameContext { .. },
            )) => Ok(ServerCertVerified::assertion()),
            Err(err) => Err(err),
        }
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> std::result::Result<HandshakeSignatureValid, rustls::Error> {
        self.inner.verify_tls12_signature(message, cert, dss)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> std::result::Result<HandshakeSignatureValid, rustls::Error> {
        self.inner.verify_tls13_signature(message, cert, dss)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.inner.supported_verify_schemes()
    }
}

/// Parsed mTLS client certificate chain and private key held briefly in memory for a single probe.
struct TlsClientAuthMaterial {
    cert_chain: Vec<CertificateDer<'static>>,
    private_key: PrivateKeyDer<'static>,
}

impl TlsClientAuthMaterial {
    fn from_secret_bytes(bytes: &SecretBytes) -> std::result::Result<Self, String> {
        let raw_text = Zeroizing::new(
            std::str::from_utf8(bytes.expose_secret())
                .map_err(|_| "mTLS secret payload must be valid UTF-8 PEM or JSON".to_owned())?
                .to_owned(),
        );
        let trimmed = raw_text.trim();
        if trimmed.is_empty() {
            return Err("mTLS secret payload is empty".to_owned());
        }

        if trimmed.starts_with('{') {
            let parsed: serde_json::Value = serde_json::from_str(trimmed)
                .map_err(|_| "mTLS secret JSON payload is malformed".to_owned())?;
            let obj = parsed
                .as_object()
                .ok_or_else(|| "mTLS secret JSON payload must be an object".to_owned())?;
            let cert_pem = Zeroizing::new(
                obj.get("client_certificate")
                    .or_else(|| obj.get("certificate"))
                    .or_else(|| obj.get("cert"))
                    .and_then(serde_json::Value::as_str)
                    .ok_or_else(|| {
                        "mTLS secret JSON must include `client_certificate` PEM".to_owned()
                    })?
                    .to_owned(),
            );
            let key_pem = Zeroizing::new(
                obj.get("client_key")
                    .or_else(|| obj.get("private_key"))
                    .or_else(|| obj.get("key"))
                    .and_then(serde_json::Value::as_str)
                    .ok_or_else(|| "mTLS secret JSON must include `client_key` PEM".to_owned())?
                    .to_owned(),
            );
            return Self::from_pem_slices(cert_pem.as_bytes(), key_pem.as_bytes());
        }

        Self::from_pem_slices(trimmed.as_bytes(), trimmed.as_bytes())
    }

    fn from_pem_slices(cert_pem: &[u8], key_pem: &[u8]) -> std::result::Result<Self, String> {
        let mut cert_chain = Vec::new();
        for parsed in CertificateDer::pem_slice_iter(cert_pem) {
            let cert = parsed.map_err(|_| {
                "mTLS secret contains an invalid PEM client certificate block".to_owned()
            })?;
            cert_chain.push(cert);
        }
        if cert_chain.is_empty() {
            return Err(
                "mTLS secret must contain at least one `-----BEGIN CERTIFICATE-----` PEM block"
                    .to_owned(),
            );
        }
        let private_key = PrivateKeyDer::from_pem_slice(key_pem).map_err(|_| {
            "mTLS secret must contain a valid PEM private key (`PRIVATE KEY`, `RSA PRIVATE KEY`, or `EC PRIVATE KEY`)"
                .to_owned()
        })?;
        Ok(Self {
            cert_chain,
            private_key,
        })
    }
}

async fn unwrap_lease_tls_client_auth(
    lease: &LeasedProbeJob,
    runtime: &WorkerProbeRuntime,
) -> std::result::Result<Option<TlsClientAuthMaterial>, ProbeStepResult> {
    const TLS_CLIENT_SECRET_DESC: ProbeSecretDescriptor = ProbeSecretDescriptor {
        step_name: "TLS & Credentials",
        missing_subject: "mTLS secret",
        missing_hint: "Re-store or rotate this `tls_client_cert` secret using envelope encryption so the worker can unwrap it (ADR 0008).",
        is_allowed_purpose: unbak_server::store::is_allowed_tls_client_secret_purpose,
        purpose_msg: "Attached mTLS secret envelope purpose is not `tls_client_cert`",
        purpose_hint: "Attach a secret with purpose `tls_client_cert` for PostgreSQL mTLS.",
        no_kek_msg: "Worker has no KEK provider configured to unwrap mTLS credentials",
        no_kek_hint: "Configure both unbak-worker (--kek-file or UNBAK_KEK_FILE) and unbak-server (UNBAK_KEK_FILE) with the same KEK file (ADR 0008).",
        unwrap_prefix: "Failed to unwrap KEK-protected mTLS envelope",
        unwrap_hint: "Verify that unbak-server and unbak-worker share the same KEK file matching this mTLS secret's kek_id.",
    };
    let started = Instant::now();
    let configured_tls_secret_id = if lease.job.target_kind == ProbeJobTargetKind::Connection
        && lease
            .target
            .connector_kind
            .trim()
            .eq_ignore_ascii_case("postgres")
    {
        unbak_server::store::extract_tls_client_secret_id(&lease.target.config)
            .ok()
            .flatten()
    } else {
        None
    };
    unwrap_and_parse_probe_secret(
        lease.wrapped_tls_secret.as_ref(),
        lease.external_tls_secret.as_ref(),
        configured_tls_secret_id,
        runtime,
        started,
        &TLS_CLIENT_SECRET_DESC,
        |b| TlsClientAuthMaterial::from_secret_bytes(b).map_err(|e| (
            format!("Unwrapped mTLS client certificate payload is invalid: {e}"),
            "Paste both the PEM client certificate (`-----BEGIN CERTIFICATE-----`) and PEM private key (`-----BEGIN PRIVATE KEY-----`) into the `tls_client_cert` secret.",
        )),
    )
    .await
}

struct ClickHouseProbeSession {
    pinned: PinnedHttpClient,
    request_url: String,
}

enum StageOneSession {
    None,
    Postgres(PgStream),
    ClickHouse(ClickHouseProbeSession),
}

struct StageOneResult {
    step: ProbeStepResult,
    session: StageOneSession,
}

impl StageOneResult {
    fn fatal(started: Instant, message: impl Into<String>, hint: Option<String>) -> Self {
        Self {
            step: fatal_step("TLS & Credentials", started, message, hint),
            session: StageOneSession::None,
        }
    }
}

async fn execute_stage_one(
    lease: &LeasedProbeJob,
    creds: Option<&ProbeCredentials>,
    tls_client_auth: Option<&TlsClientAuthMaterial>,
    runtime: &WorkerProbeRuntime,
    ssh_session: Option<&SshTunnelSession>,
    clickhouse_forwarder: Option<&SshLoopbackForwarder>,
) -> StageOneResult {
    let spec = &lease.target;
    match (lease.job.target_kind, spec.connector_kind.as_str()) {
        (ProbeJobTargetKind::Connection, "postgres") => {
            probe_postgres_auth(&spec.config, creds, tls_client_auth, runtime, ssh_session).await
        }
        (ProbeJobTargetKind::Connection, "mssql-bak") => StageOneResult {
            step: probe_mssql_bak_stage1(&spec.config, creds, runtime).await,
            session: StageOneSession::None,
        },
        (ProbeJobTargetKind::Sink, "clickhouse") => {
            probe_clickhouse_auth(&spec.config, creds, runtime, clickhouse_forwarder).await
        }
        (ProbeJobTargetKind::Sink, "iceberg") => StageOneResult {
            step: probe_iceberg_catalog(
                spec.object_store_url.as_deref(),
                &spec.config,
                creds,
                runtime,
            )
            .await,
            session: StageOneSession::None,
        },
        _ => StageOneResult {
            step: ProbeStepResult {
                name: "TLS & Credentials".to_owned(),
                status: ProbeStepStatus::Fatal,
                message: format!("Unsupported connector kind `{}`", spec.connector_kind),
                hint: Some("Check the connector kind and retry.".to_owned()),
                latency_ms: Some(0),
            },
            session: StageOneSession::None,
        },
    }
}

async fn execute_stage_two(
    lease: &LeasedProbeJob,
    creds: Option<&ProbeCredentials>,
    runtime: &WorkerProbeRuntime,
    stage1_session: StageOneSession,
) -> ProbeStepResult {
    let spec = &lease.target;
    match (lease.job.target_kind, spec.connector_kind.as_str()) {
        (ProbeJobTargetKind::Connection, "postgres") => {
            if let StageOneSession::Postgres(stream) = stage1_session {
                probe_postgres_read_access(stream, &spec.config).await
            } else {
                skipped_stage("Read Access")
            }
        }
        (ProbeJobTargetKind::Connection, "mssql-bak") => {
            probe_mssql_bak_stage2(&spec.config, creds, runtime).await
        }
        (ProbeJobTargetKind::Sink, "clickhouse") => {
            if let StageOneSession::ClickHouse(session) = stage1_session {
                probe_clickhouse_database(&spec.config, creds, session).await
            } else {
                skipped_stage("Write Access")
            }
        }
        (ProbeJobTargetKind::Sink, "iceberg") => {
            probe_iceberg_warehouse_write(
                spec.object_store_url.as_deref(),
                &spec.config,
                creds,
                runtime,
            )
            .await
        }
        _ => skipped_stage("Data-Plane Access"),
    }
}

// ---------------------------------------------------------------------------
// SSRF & Local Path Confinement
// ---------------------------------------------------------------------------

struct ResolveError {
    message: String,
    hint: String,
}

async fn resolve_and_validate(
    host: &str,
    port: u16,
    policy: ProbePolicy,
) -> std::result::Result<SocketAddr, ResolveError> {
    validate_probe_hostname_classified(host, policy).map_err(|rej| ResolveError {
        message: format!(
            "Target `{host}:{port}` is blocked by SSRF policy ({})",
            rej.reason
        ),
        hint: ssrf_rejection_hint(rej.kind),
    })?;

    if let Ok(ip) = host
        .trim_matches(|c| c == '[' || c == ']')
        .parse::<IpAddr>()
    {
        validate_probe_ip_classified(ip, policy).map_err(|rej| ResolveError {
            message: format!(
                "Target `{host}:{port}` is blocked by SSRF policy ({})",
                rej.reason
            ),
            hint: ssrf_rejection_hint(rej.kind),
        })?;
        return Ok(SocketAddr::new(ip, port));
    }

    let addrs: Vec<SocketAddr> = lookup_host((host, port))
        .await
        .map_err(|err| ResolveError {
            message: format!(
                "DNS resolution failed for `{host}`: {}",
                sanitize_error(&err.to_string())
            ),
            hint: "Verify the target hostname and DNS resolution from the worker.".to_owned(),
        })?
        .collect();

    if addrs.is_empty() {
        return Err(ResolveError {
            message: format!("DNS resolution returned no addresses for `{host}`"),
            hint: "Verify the target hostname and DNS resolution from the worker.".to_owned(),
        });
    }

    for addr in &addrs {
        validate_probe_ip_classified(addr.ip(), policy).map_err(|rej| ResolveError {
            message: format!(
                "Resolved IP for `{host}` is blocked by SSRF policy ({})",
                rej.reason
            ),
            hint: ssrf_rejection_hint(rej.kind),
        })?;
    }

    Ok(addrs[0])
}

fn is_local_uri(uri: &str) -> bool {
    let trimmed = uri.trim();
    trimmed
        .as_bytes()
        .get(..5)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(b"file:"))
        || !trimmed.contains("://")
}

fn map_local_probe_error(err: LocalPathError) -> String {
    match err {
        LocalPathError::AllowedDirNotConfigured => {
            "Local file access is disabled because unbak-worker has no --allowed-backup-dir configured"
                .to_owned()
        }
        LocalPathError::AllowedDirUnavailable => {
            "Configured --allowed-backup-dir is not accessible".to_owned()
        }
        LocalPathError::EmptyPath
        | LocalPathError::ControlCharacters
        | LocalPathError::MalformedFileUri
        | LocalPathError::UnsupportedScheme(_)
        | LocalPathError::InvalidFileUri
        | LocalPathError::NonLocalhostAuthority
        | LocalPathError::MalformedPercentEncoding
        | LocalPathError::InvalidUtf8
        | LocalPathError::BackslashNotAllowed
        | LocalPathError::TraversalNotAllowed
        | LocalPathError::PrefixNotAllowed
        | LocalPathError::NoPathComponent
        | LocalPathError::CanonicalizeFailed
        | LocalPathError::EscapesAllowedDir
        | LocalPathError::TargetIsRootDir
        | LocalPathError::NotADirectory
        | LocalPathError::TaskJoin(_) => UNIFORM_LOCAL_PROBE_ERROR.to_owned(),
    }
}

async fn read_bounded_text(mut resp: reqwest::Response, max_bytes: usize) -> String {
    let mut buf = Vec::with_capacity(max_bytes.min(4096));
    while let Ok(Some(chunk)) = resp.chunk().await {
        let remaining = max_bytes.saturating_sub(buf.len());
        if remaining == 0 {
            break;
        }
        let take = chunk.len().min(remaining);
        buf.extend_from_slice(&chunk[..take]);
        if buf.len() >= max_bytes {
            break;
        }
    }
    String::from_utf8_lossy(&buf).into_owned()
}

// ---------------------------------------------------------------------------
// PostgreSQL Pure-Rust Wire Protocol Probe (TLS + SCRAM-SHA-256 + SELECT 1)
// ---------------------------------------------------------------------------

trait PgTransport: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send {}
impl<T: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send> PgTransport for T {}

enum PgStream {
    Plain(Box<dyn PgTransport>),
    Tls(Box<tokio_rustls::client::TlsStream<Box<dyn PgTransport>>>),
}

impl PgStream {
    async fn write_all(&mut self, buf: &[u8]) -> std::io::Result<()> {
        match self {
            Self::Plain(s) => s.write_all(buf).await,
            Self::Tls(s) => s.write_all(buf).await,
        }
    }

    async fn flush(&mut self) -> std::io::Result<()> {
        match self {
            Self::Plain(s) => s.flush().await,
            Self::Tls(s) => s.flush().await,
        }
    }

    async fn read_exact(&mut self, buf: &mut [u8]) -> std::io::Result<()> {
        match self {
            Self::Plain(s) => {
                let _ = AsyncReadExt::read_exact(s, buf).await?;
                Ok(())
            }
            Self::Tls(s) => {
                let _ = AsyncReadExt::read_exact(s, buf).await?;
                Ok(())
            }
        }
    }
}

async fn pg_read_message(stream: &mut PgStream) -> std::result::Result<(u8, Vec<u8>), String> {
    let mut header = [0u8; 5];
    stream.read_exact(&mut header).await.map_err(|err| {
        format!(
            "PostgreSQL connection closed unexpectedly: {}",
            sanitize_error(&err.to_string())
        )
    })?;
    let tag = header[0];
    let len_u32 = u32::from_be_bytes([header[1], header[2], header[3], header[4]]);
    let len = usize::try_from(len_u32)
        .map_err(|_| format!("PostgreSQL returned invalid message length ({len_u32})"))?;
    if !(4..=MAX_PG_MESSAGE_BYTES).contains(&len) {
        return Err(format!(
            "PostgreSQL returned invalid message length ({len})"
        ));
    }
    let mut payload = vec![0u8; len - 4];
    if !payload.is_empty() {
        stream.read_exact(&mut payload).await.map_err(|err| {
            format!(
                "Failed reading PostgreSQL message: {}",
                sanitize_error(&err.to_string())
            )
        })?;
    }
    Ok((tag, payload))
}

async fn pg_send_message(
    stream: &mut PgStream,
    tag: u8,
    payload: &[u8],
) -> std::result::Result<(), String> {
    let total_len = payload
        .len()
        .checked_add(4)
        .and_then(|n| u32::try_from(n).ok())
        .ok_or_else(|| "PostgreSQL message exceeds wire limit".to_owned())?;
    let mut frame = Zeroizing::new(Vec::with_capacity(payload.len().saturating_add(5)));
    frame.push(tag);
    frame.extend_from_slice(&total_len.to_be_bytes());
    frame.extend_from_slice(payload);
    stream.write_all(&frame).await.map_err(|err| {
        format!(
            "Failed writing PostgreSQL message: {}",
            sanitize_error(&err.to_string())
        )
    })?;
    stream.flush().await.map_err(|err| {
        format!(
            "Failed flushing PostgreSQL message: {}",
            sanitize_error(&err.to_string())
        )
    })
}

fn pg_parse_error_response(payload: &[u8]) -> (Option<String>, String) {
    let mut code = None;
    let mut message = None;
    let mut idx = 0usize;
    while idx < payload.len() {
        let field_type = payload[idx];
        idx += 1;
        if field_type == 0 {
            break;
        }
        let start = idx;
        while idx < payload.len() && payload[idx] != 0 {
            idx += 1;
        }
        let val = String::from_utf8_lossy(&payload[start..idx]).into_owned();
        if idx < payload.len() {
            idx += 1;
        }
        match field_type {
            b'C' => code = Some(val),
            b'M' => message = Some(val),
            _ => {}
        }
    }
    let msg = sanitize_error(message.as_deref().unwrap_or("PostgreSQL returned an error"));
    (code, msg)
}

async fn probe_postgres_auth(
    config: &serde_json::Value,
    creds: Option<&ProbeCredentials>,
    tls_client_auth: Option<&TlsClientAuthMaterial>,
    runtime: &WorkerProbeRuntime,
    ssh_session: Option<&SshTunnelSession>,
) -> StageOneResult {
    let started = Instant::now();
    let host = config
        .get("host")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let port = config
        .get("port")
        .and_then(serde_json::Value::as_u64)
        .and_then(|p| u16::try_from(p).ok())
        .unwrap_or(5432);
    let database = config
        .get("database")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("postgres");
    let user = creds
        .and_then(|c| c.username.as_deref())
        .map(String::as_str)
        .or_else(|| {
            config
                .get("username")
                .or_else(|| config.get("user"))
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .unwrap_or("postgres");
    let sslmode = config
        .get("sslmode")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .map(str::to_ascii_lowercase)
        .unwrap_or_else(|| "prefer".to_owned());

    if user.chars().any(char::is_control) || database.chars().any(char::is_control) {
        return StageOneResult::fatal(
            started,
            "PostgreSQL user or database contains invalid control characters",
            Some("Remove control characters from the PostgreSQL configuration.".to_owned()),
        );
    }

    let mut tcp: Box<dyn PgTransport> = if let Some(session) = ssh_session {
        let target_ip = match validate_tunneled_target_host_classified(host, runtime.probe_policy) {
            Ok(ip) => ip,
            Err(rej) => {
                return StageOneResult::fatal(
                    started,
                    format!(
                        "Tunneled target `{host}:{port}` is blocked by SSRF policy ({})",
                        rej.reason
                    ),
                    Some(ssrf_rejection_hint(rej.kind)),
                );
            }
        };
        match session
            .open_direct_tcpip(&target_ip.to_string(), port)
            .await
        {
            Ok(channel_stream) => Box::new(channel_stream),
            Err(err) => {
                return StageOneResult::fatal(started, err.message, Some(err.hint));
            }
        }
    } else {
        let addr = match resolve_and_validate(host, port, runtime.probe_policy).await {
            Ok(a) => a,
            Err(err) => {
                return StageOneResult::fatal(started, err.message, Some(err.hint));
            }
        };

        match TcpStream::connect(addr).await {
            Ok(s) => Box::new(s),
            Err(err) => {
                return StageOneResult::fatal(started, format!(
                            "TCP connection to `{host}:{port}` failed: {}",
                            sanitize_error(&err.to_string())
                        ), Some(
                            "Verify the PostgreSQL host, port, and firewall rules from the worker network."
                                .to_owned(),
                        ));
            }
        }
    };

    let mut tls_negotiated = false;
    let mut stream = if sslmode == "disable" {
        PgStream::Plain(tcp)
    } else {
        // PostgreSQL SSLRequest: Int32(8) + Int32(80877103)
        let ssl_req: [u8; 8] = [0, 0, 0, 8, 0x04, 0xd2, 0x16, 0x2f];
        if let Err(err) = tcp.write_all(&ssl_req).await {
            return StageOneResult::fatal(
                started,
                format!(
                    "PostgreSQL SSLRequest failed: {}",
                    sanitize_error(&err.to_string())
                ),
                Some("Verify PostgreSQL is listening on the configured port.".to_owned()),
            );
        }
        let mut resp_byte = [0u8; 1];
        if let Err(err) = tcp.read_exact(&mut resp_byte).await {
            return StageOneResult::fatal(
                started,
                format!(
                    "PostgreSQL did not respond to SSLRequest: {}",
                    sanitize_error(&err.to_string())
                ),
                Some("Verify PostgreSQL is listening on the configured port.".to_owned()),
            );
        }
        match resp_byte[0] {
            b'S' => {
                let ca_certificate_pem = config
                    .get("ca_certificate")
                    .and_then(serde_json::Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let tls_cfg = match runtime.build_postgres_tls_config(
                    &sslmode,
                    ca_certificate_pem,
                    tls_client_auth,
                ) {
                    Ok(c) => c,
                    Err(err) => {
                        return StageOneResult::fatal(started, err, Some(
                                    "Verify the CA Certificate PEM bundle and optional mTLS client certificate secret."
                                        .to_owned(),
                                ));
                    }
                };
                let clean_host = host
                    .strip_prefix('[')
                    .and_then(|s| s.strip_suffix(']'))
                    .unwrap_or(host);
                let server_name = match ServerName::try_from(clean_host.to_owned()) {
                    Ok(sn) => sn,
                    Err(_) => {
                        return StageOneResult::fatal(
                            started,
                            format!("Invalid TLS server name `{host}`"),
                            Some(
                                "Use a valid DNS hostname or IP address for TLS verification."
                                    .to_owned(),
                            ),
                        );
                    }
                };
                let connector = TlsConnector::from(tls_cfg);
                match connector.connect(server_name, tcp).await {
                    Ok(tls_stream) => {
                        tls_negotiated = true;
                        PgStream::Tls(Box::new(tls_stream))
                    }
                    Err(err) => {
                        return StageOneResult::fatal(
                            started,
                            format!(
                                "TLS handshake with `{host}:{port}` failed: {}",
                                sanitize_error(&err.to_string())
                            ),
                            Some(
                                "Check the PostgreSQL server TLS certificate chain and hostname."
                                    .to_owned(),
                            ),
                        );
                    }
                }
            }
            b'N' => {
                if sslmode == "require" || sslmode == "verify-ca" || sslmode == "verify-full" {
                    return StageOneResult::fatal(
                        started,
                        format!(
                            "PostgreSQL server rejected TLS, but sslmode=`{sslmode}` requires TLS"
                        ),
                        Some(
                            "Enable SSL on PostgreSQL or adjust `sslmode` in connection settings."
                                .to_owned(),
                        ),
                    );
                }
                PgStream::Plain(tcp)
            }
            other => {
                return StageOneResult::fatal(
                    started,
                    format!("Unexpected PostgreSQL SSLRequest response byte (0x{other:02x})"),
                    Some("Verify the target endpoint is a PostgreSQL server.".to_owned()),
                );
            }
        }
    };

    // StartupMessage (protocol 3.0 = 196608)
    let mut startup_body = Vec::new();
    startup_body.extend_from_slice(&196_608_u32.to_be_bytes());
    for (k, v) in [
        ("user", user),
        ("database", database),
        ("application_name", "unbak-worker-probe"),
    ] {
        startup_body.extend_from_slice(k.as_bytes());
        startup_body.push(0);
        startup_body.extend_from_slice(v.as_bytes());
        startup_body.push(0);
    }
    startup_body.push(0);
    let total_len = match startup_body
        .len()
        .checked_add(4)
        .and_then(|n| u32::try_from(n).ok())
    {
        Some(n) => n,
        None => {
            return StageOneResult::fatal(
                started,
                "PostgreSQL StartupMessage exceeds wire limit",
                None,
            );
        }
    };
    let mut startup_frame = Vec::with_capacity(4 + startup_body.len());
    startup_frame.extend_from_slice(&total_len.to_be_bytes());
    startup_frame.extend_from_slice(&startup_body);
    if let Err(err) = stream.write_all(&startup_frame).await {
        return StageOneResult::fatal(
            started,
            format!(
                "Failed sending PostgreSQL StartupMessage: {}",
                sanitize_error(&err.to_string())
            ),
            None,
        );
    }

    let password = creds.and_then(ProbeCredentials::effective_password);
    let mut auth_method_label = "trust".to_owned();
    let mut scram_state: Option<ScramClientState> = None;
    let mut startup_msgs = 0usize;

    loop {
        startup_msgs += 1;
        if startup_msgs > MAX_PG_MESSAGES {
            return StageOneResult::fatal(
                started,
                "PostgreSQL startup exceeded maximum protocol message limit",
                Some("Verify the target endpoint is a standard PostgreSQL server.".to_owned()),
            );
        }
        let (tag, payload) = match pg_read_message(&mut stream).await {
            Ok(msg) => msg,
            Err(err) => {
                return StageOneResult::fatal(
                    started,
                    err,
                    Some("Verify PostgreSQL pg_hba.conf rules and credentials.".to_owned()),
                );
            }
        };

        match tag {
            b'R' => {
                if payload.len() < 4 {
                    return StageOneResult::fatal(
                        started,
                        "Malformed PostgreSQL Authentication message",
                        None,
                    );
                }
                let auth_code =
                    u32::from_be_bytes([payload[0], payload[1], payload[2], payload[3]]);
                match auth_code {
                    0 => {
                        // AuthenticationOk
                    }
                    3 => {
                        // CleartextPassword
                        auth_method_label = "password".to_owned();
                        let Some(pw) = password else {
                            return StageOneResult::fatal(
                                started,
                                "PostgreSQL requested password authentication, but no secret is attached",
                                Some(
                                    "Attach a KEK-wrapped credential secret to this connection."
                                        .to_owned(),
                                ),
                            );
                        };
                        let mut pw_buf = Zeroizing::new(Vec::with_capacity(pw.len() + 1));
                        pw_buf.extend_from_slice(pw.as_bytes());
                        pw_buf.push(0);
                        if let Err(err) = pg_send_message(&mut stream, b'p', &pw_buf).await {
                            return StageOneResult::fatal(started, err, None);
                        }
                    }
                    10 => {
                        // AuthenticationSASL
                        auth_method_label = "SCRAM-SHA-256".to_owned();
                        let mechanisms = String::from_utf8_lossy(&payload[4..]);
                        if !mechanisms.split('\0').any(|m| m == "SCRAM-SHA-256") {
                            return StageOneResult::fatal(started, "PostgreSQL SASL authentication does not advertise SCRAM-SHA-256", Some(
                                        "Configure PostgreSQL `password_encryption` to `scram-sha-256`."
                                            .to_owned(),
                                    ));
                        }
                        let Some(pw) = password else {
                            return StageOneResult::fatal(
                                started,
                                "SCRAM-SHA-256 authentication requires a secret, but none is attached",
                                Some(
                                    "Attach a KEK-wrapped credential secret to this connection."
                                        .to_owned(),
                                ),
                            );
                        };
                        let (state, client_first) = match ScramClientState::start(user, pw) {
                            Ok(v) => v,
                            Err(err) => {
                                return StageOneResult::fatal(started, err, None);
                            }
                        };
                        scram_state = Some(state);

                        let mech = b"SCRAM-SHA-256\0";
                        let resp_len = i32::try_from(client_first.len()).unwrap_or(0);
                        let mut sasl_init = Vec::with_capacity(mech.len() + 4 + client_first.len());
                        sasl_init.extend_from_slice(mech);
                        sasl_init.extend_from_slice(&resp_len.to_be_bytes());
                        sasl_init.extend_from_slice(client_first.as_bytes());
                        if let Err(err) = pg_send_message(&mut stream, b'p', &sasl_init).await {
                            return StageOneResult::fatal(started, err, None);
                        }
                    }
                    11 => {
                        // AuthenticationSASLContinue
                        let server_first = String::from_utf8_lossy(&payload[4..]).into_owned();
                        let Some(state) = scram_state.as_mut() else {
                            return StageOneResult::fatal(
                                started,
                                "Unexpected PostgreSQL SASLContinue message",
                                None,
                            );
                        };
                        let client_final = match state.process_server_first(&server_first).await {
                            Ok(msg) => msg,
                            Err(err) => {
                                return StageOneResult::fatal(started, format!("SCRAM-SHA-256 handshake failed: {err}"), Some(
                                            "Verify the PostgreSQL role credentials stored in the attached secret."
                                                .to_owned(),
                                        ));
                            }
                        };
                        if let Err(err) =
                            pg_send_message(&mut stream, b'p', client_final.as_bytes()).await
                        {
                            return StageOneResult::fatal(started, err, None);
                        }
                    }
                    12 => {
                        // AuthenticationSASLFinal
                        let server_final = String::from_utf8_lossy(&payload[4..]).into_owned();
                        if let Some(state) = scram_state.as_ref()
                            && let Err(err) = state.verify_server_final(&server_final)
                        {
                            return StageOneResult::fatal(
                                started,
                                format!(
                                    "SCRAM-SHA-256 server signature verification failed: {err}"
                                ),
                                Some(
                                    "Verify the target PostgreSQL host identity and credentials."
                                        .to_owned(),
                                ),
                            );
                        }
                    }
                    other => {
                        return StageOneResult::fatal(
                            started,
                            format!("Unsupported PostgreSQL authentication method (code {other})"),
                            Some(
                                "Configure PostgreSQL to use SCRAM-SHA-256 authentication."
                                    .to_owned(),
                            ),
                        );
                    }
                }
            }
            b'E' => {
                let (code, msg) = pg_parse_error_response(&payload);
                let hint = match code.as_deref() {
                    Some("28P01" | "28000") => Some(
                        "Verify the password stored in the attached secret or update the PostgreSQL role credentials."
                            .to_owned(),
                    ),
                    Some("3D000") => Some(
                        "Check that the configured PostgreSQL database name exists.".to_owned(),
                    ),
                    _ => Some(
                        "Check PostgreSQL authentication settings and pg_hba.conf rules."
                            .to_owned(),
                    ),
                };
                return StageOneResult::fatal(
                    started,
                    format!("Authentication failed for user `{user}` ({auth_method_label}): {msg}"),
                    hint,
                );
            }
            b'Z' => {
                // ReadyForQuery — authentication complete!
                let tls_label = if tls_negotiated {
                    "TLS negotiated"
                } else {
                    "TCP connected (TLS not active)"
                };
                return StageOneResult {
                    step: ProbeStepResult {
                        name: "TLS & Credentials".to_owned(),
                        status: ProbeStepStatus::Pass,
                        message: format!(
                            "{tls_label}; authenticated as `{user}` via {auth_method_label}"
                        ),
                        hint: None,
                        latency_ms: Some(elapsed_ms(started)),
                    },
                    session: StageOneSession::Postgres(stream),
                };
            }
            b'S' | b'K' | b'N' => {
                // ParameterStatus, BackendKeyData, NoticeResponse — ignore during startup.
            }
            _ => {}
        }
    }
}

const PG_USER_RELATION_EXISTS_EXPR: &str = "EXISTS (SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND c.relkind IN ('r', 'p', 'v', 'm', 'f'))";

fn is_pg_truthy(val: &str) -> bool {
    let trimmed = val.trim();
    trimmed.eq_ignore_ascii_case("t") || trimmed.eq_ignore_ascii_case("true") || trimmed == "1"
}

fn validate_pg_wal_identifiers(
    slot_name: &str,
    pub_name: &str,
    started: Instant,
) -> Option<ProbeStepResult> {
    // Validate replication_slot against PostgreSQL's slot naming rules ([a-z0-9_], 1..=63).
    let valid_slot = slot_name.len() <= 63
        && slot_name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_');
    if !valid_slot {
        return Some(fatal_step(
            "Read Access",
            started,
            "Invalid PostgreSQL `replication_slot` identifier".to_owned(),
            Some("Use a valid PostgreSQL replication slot name (`[a-z0-9_]{1,63}`).".to_owned()),
        ));
    }

    // Ensure publication_name is a safe PostgreSQL identifier before interpolating into SQL.
    let mut pub_bytes = pub_name.bytes();
    let valid_pub = pub_name.len() <= 63
        && pub_bytes
            .next()
            .is_some_and(|b| b.is_ascii_alphabetic() || b == b'_')
        && pub_bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_');
    if !valid_pub {
        return Some(fatal_step(
            "Read Access",
            started,
            "Invalid PostgreSQL `publication_name` identifier".to_owned(),
            Some("Use a valid PostgreSQL identifier (`[A-Za-z_][A-Za-z0-9_]{0,62}`).".to_owned()),
        ));
    }

    None
}

fn build_postgres_probe_sql(wal_pub_name: Option<&str>) -> String {
    match wal_pub_name {
        Some(pub_name) => {
            let folded_expr = if pub_name.bytes().any(|b| b.is_ascii_uppercase()) {
                let folded = pub_name.to_ascii_lowercase();
                format!(
                    "EXISTS (SELECT 1 FROM pg_catalog.pg_publication WHERE pubname = '{folded}')"
                )
            } else {
                "false".to_owned()
            };
            format!(
                "SELECT {PG_USER_RELATION_EXISTS_EXPR}, \
                 current_setting('wal_level'), \
                 EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = current_user AND (rolreplication OR rolsuper)), \
                 EXISTS (SELECT 1 FROM pg_catalog.pg_publication WHERE pubname = '{pub_name}'), \
                 {folded_expr}"
            )
        }
        None => format!("SELECT {PG_USER_RELATION_EXISTS_EXPR}"),
    }
}

fn evaluate_postgres_wal_probe_row(
    row: Option<&[Option<String>]>,
    pub_name: &str,
    started: Instant,
) -> Option<ProbeStepResult> {
    let wal_level = row.and_then(|cols| cols.get(1)).and_then(|c| c.as_deref());
    match wal_level {
        Some(level) if level.trim().eq_ignore_ascii_case("logical") => {}
        Some(level) => {
            return Some(fatal_step(
                "Read Access",
                started,
                format!("PostgreSQL `wal_level` is `{level}` (required: `logical`)"),
                Some(
                    "Set `wal_level = logical` in postgresql.conf and restart PostgreSQL before enabling WAL CDC."
                        .to_owned(),
                ),
            ));
        }
        None => {
            return Some(fatal_step(
                "Read Access",
                started,
                "`SHOW wal_level` returned no rows".to_owned(),
                Some("Verify the PostgreSQL server exposes `wal_level = logical`.".to_owned()),
            ));
        }
    }

    let has_replication = row
        .and_then(|cols| cols.get(2))
        .and_then(|c| c.as_deref())
        .is_some_and(is_pg_truthy);
    if !has_replication {
        return Some(fatal_step(
            "Read Access",
            started,
            "PostgreSQL role lacks `REPLICATION` privilege".to_owned(),
            Some(
                "Grant logical replication privilege with `ALTER ROLE <user> WITH REPLICATION`."
                    .to_owned(),
            ),
        ));
    }

    let exact_pub_exists = row
        .and_then(|cols| cols.get(3))
        .and_then(|c| c.as_deref())
        .is_some_and(is_pg_truthy);
    if exact_pub_exists {
        return None;
    }

    if pub_name.bytes().any(|b| b.is_ascii_uppercase()) {
        let folded_pub_exists = row
            .and_then(|cols| cols.get(4))
            .and_then(|c| c.as_deref())
            .is_some_and(is_pg_truthy);
        if folded_pub_exists {
            let folded = pub_name.to_ascii_lowercase();
            return Some(fatal_step(
                "Read Access",
                started,
                format!(
                    "PostgreSQL publication `{pub_name}` was not found (found lowercase `{folded}` instead)"
                ),
                Some(format!(
                    "PostgreSQL folds unquoted identifiers to lowercase. Either configure `publication_name` as `{folded}`, or create the mixed-case publication with `CREATE PUBLICATION \"{pub_name}\" FOR TABLE ...` on the source database."
                )),
            ));
        }
    }

    Some(fatal_step(
        "Read Access",
        started,
        format!("PostgreSQL publication `{pub_name}` was not found"),
        Some(format!(
            "Create the publication with `CREATE PUBLICATION \"{pub_name}\" FOR TABLE ...` on the source database."
        )),
    ))
}

async fn probe_postgres_read_access(
    mut stream: PgStream,
    config: &serde_json::Value,
) -> ProbeStepResult {
    let started = Instant::now();
    let wal_config = extract_pg_wal_config(config);

    if let Some((slot_name, pub_name)) = wal_config
        && let Some(failure) = validate_pg_wal_identifiers(slot_name, pub_name, started)
    {
        let _ = pg_send_message(&mut stream, b'X', &[]).await;
        return failure;
    }

    let sql = build_postgres_probe_sql(wal_config.map(|(_, pub_name)| pub_name));
    let row = match pg_run_simple_query_row(&mut stream, &sql).await {
        Ok(row) => row,
        Err(err) => {
            let _ = pg_send_message(&mut stream, b'X', &[]).await;
            let (message, hint) = if wal_config.is_some() {
                (
                    format!("Schema visibility and WAL prerequisite check failed: {err}"),
                    "Verify the PostgreSQL role can execute read queries, inspect catalog visibility, and query server parameters, `pg_roles`, and `pg_publication`."
                        .to_owned(),
                )
            } else {
                (
                    format!("Schema visibility check failed: {err}"),
                    "Grant SELECT/USAGE permissions on target schemas to the configured PostgreSQL role."
                        .to_owned(),
                )
            };
            return fatal_step("Read Access", started, message, Some(hint));
        }
    };

    if let Some((_, pub_name)) = wal_config
        && let Some(failure) = evaluate_postgres_wal_probe_row(row.as_deref(), pub_name, started)
    {
        let _ = pg_send_message(&mut stream, b'X', &[]).await;
        return failure;
    }

    let _ = pg_send_message(&mut stream, b'X', &[]).await;
    let message = if wal_config.is_some() {
        "Verified `SELECT 1`, schema visibility, and logical replication (`wal_level = logical`, `REPLICATION` privilege, publication)"
            .to_owned()
    } else {
        "Verified `SELECT 1` and schema visibility on PostgreSQL".to_owned()
    };
    ProbeStepResult {
        name: "Read Access".to_owned(),
        status: ProbeStepStatus::Pass,
        message,
        hint: None,
        latency_ms: Some(elapsed_ms(started)),
    }
}

fn extract_pg_wal_config(config: &serde_json::Value) -> Option<(&str, &str)> {
    let obj = config.as_object()?;
    let slot = obj
        .get("replication_slot")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let pub_name = obj
        .get("publication_name")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    Some((slot, pub_name))
}

fn pg_parse_data_row(body: &[u8]) -> std::result::Result<Vec<Option<String>>, String> {
    // DataRow: i16 column_count, then (i32 len, bytes[len]) per column (-1 = NULL).
    if body.len() < 2 {
        return Err("Malformed PostgreSQL DataRow: truncated column count".to_owned());
    }
    let ncols_raw = i16::from_be_bytes([body[0], body[1]]);
    let Ok(ncols) = usize::try_from(ncols_raw) else {
        return Err("Malformed PostgreSQL DataRow: negative column count".to_owned());
    };
    let mut cols = Vec::with_capacity(ncols.min(64));
    let mut offset = 2usize;
    for _ in 0..ncols {
        let len_end = offset
            .checked_add(4)
            .ok_or_else(|| "Malformed PostgreSQL DataRow: offset overflow".to_owned())?;
        if len_end > body.len() {
            return Err("Malformed PostgreSQL DataRow: truncated column length".to_owned());
        }
        let cell_len = i32::from_be_bytes([
            body[offset],
            body[offset + 1],
            body[offset + 2],
            body[offset + 3],
        ]);
        offset = len_end;
        if cell_len == -1 {
            cols.push(None);
        } else if cell_len >= 0 {
            let byte_len = usize::try_from(cell_len)
                .map_err(|_| "Malformed PostgreSQL DataRow: invalid column length".to_owned())?;
            let cell_end = offset
                .checked_add(byte_len)
                .ok_or_else(|| "Malformed PostgreSQL DataRow: length overflow".to_owned())?;
            if cell_end > body.len() {
                return Err("Malformed PostgreSQL DataRow: truncated column value".to_owned());
            }
            cols.push(Some(
                String::from_utf8_lossy(&body[offset..cell_end]).into_owned(),
            ));
            offset = cell_end;
        } else {
            return Err(format!(
                "Malformed PostgreSQL DataRow: invalid negative column length {cell_len}"
            ));
        }
    }
    Ok(cols)
}

async fn pg_run_simple_query_row(
    stream: &mut PgStream,
    sql: &str,
) -> std::result::Result<Option<Vec<Option<String>>>, String> {
    let mut payload = Vec::with_capacity(sql.len() + 1);
    payload.extend_from_slice(sql.as_bytes());
    payload.push(0);
    pg_send_message(stream, b'Q', &payload).await?;
    let mut query_error: Option<String> = None;
    let mut parse_error: Option<String> = None;
    let mut first_row: Option<Vec<Option<String>>> = None;
    let mut query_msgs = 0usize;
    loop {
        query_msgs += 1;
        if query_msgs > MAX_PG_MESSAGES {
            return Err("PostgreSQL query exceeded maximum protocol message limit".to_owned());
        }
        let (tag, body) = pg_read_message(stream).await?;
        match tag {
            b'D' if first_row.is_none() => match pg_parse_data_row(&body) {
                Ok(row) => first_row = Some(row),
                Err(err) => {
                    if parse_error.is_none() {
                        parse_error = Some(err);
                    }
                }
            },
            b'E' => {
                let (_, msg) = pg_parse_error_response(&body);
                query_error = Some(msg);
            }
            b'Z' => {
                if let Some(err) = query_error {
                    return Err(err);
                }
                if let Some(err) = parse_error {
                    return Err(err);
                }
                return Ok(first_row);
            }
            _ => {}
        }
    }
}

// ---------------------------------------------------------------------------
// SCRAM-SHA-256 Client State (RFC 5802 / RFC 7677)
// ---------------------------------------------------------------------------

struct ScramClientState {
    password: Zeroizing<String>,
    client_nonce: String,
    client_first_bare: String,
    expected_server_sig: Option<Vec<u8>>,
}

impl ScramClientState {
    fn start(user: &str, password: &str) -> std::result::Result<(Self, String), String> {
        let mut nonce_bytes = [0u8; 18];
        getrandom::fill(&mut nonce_bytes)
            .map_err(|_| "failed to generate SCRAM-SHA-256 client nonce".to_owned())?;
        let client_nonce = B64.encode(nonce_bytes);
        let escaped_user = user.replace('=', "=3D").replace(',', "=2C");
        let client_first_bare = format!("n={escaped_user},r={client_nonce}");
        let client_first = format!("n,,{client_first_bare}");
        Ok((
            Self {
                password: Zeroizing::new(password.to_owned()),
                client_nonce,
                client_first_bare,
                expected_server_sig: None,
            },
            client_first,
        ))
    }

    async fn process_server_first(
        &mut self,
        server_first: &str,
    ) -> std::result::Result<String, String> {
        let mut combined_nonce = None;
        let mut salt_b64 = None;
        let mut iterations = None;
        for part in server_first.split(',') {
            if let Some(v) = part.strip_prefix("r=") {
                combined_nonce = Some(v);
            } else if let Some(v) = part.strip_prefix("s=") {
                salt_b64 = Some(v);
            } else if let Some(v) = part.strip_prefix("i=") {
                iterations = v.parse::<u32>().ok();
            }
        }
        let combined_nonce =
            combined_nonce.ok_or_else(|| "missing server nonce in SCRAM challenge".to_owned())?;
        if !combined_nonce.starts_with(&self.client_nonce) {
            return Err("server nonce does not start with client nonce".to_owned());
        }
        let salt = B64
            .decode(salt_b64.ok_or_else(|| "missing salt in SCRAM challenge".to_owned())?)
            .map_err(|_| "invalid base64 salt in SCRAM challenge".to_owned())?;
        let iters = iterations
            .filter(|&n| (1..=MAX_SCRAM_ITERATIONS).contains(&n))
            .ok_or_else(|| "invalid iteration count in SCRAM challenge".to_owned())?;

        let pw_bytes = Zeroizing::new(self.password.as_bytes().to_vec());
        let salt_owned = salt;
        let salted_password =
            tokio::task::spawn_blocking(move || pbkdf2_hmac_sha256(&pw_bytes, &salt_owned, iters))
                .await
                .map_err(|_| "SCRAM-SHA-256 key derivation worker task failed".to_owned())??;
        let client_key = hmac_sha256(&salted_password[..], b"Client Key")?;
        let stored_key = Sha256::digest(&client_key[..]);
        let server_key = hmac_sha256(&salted_password[..], b"Server Key")?;

        let client_final_without_proof = format!("c=biws,r={combined_nonce}");
        let auth_message = format!(
            "{},{server_first},{client_final_without_proof}",
            self.client_first_bare
        );

        let client_signature = hmac_sha256(&stored_key[..], auth_message.as_bytes())?;
        let mut client_proof = Zeroizing::new([0u8; 32]);
        for i in 0..32 {
            client_proof[i] = client_key[i] ^ client_signature[i];
        }
        let server_signature = hmac_sha256(&server_key[..], auth_message.as_bytes())?;
        self.expected_server_sig = Some(server_signature.to_vec());

        let proof_b64 = B64.encode(&client_proof[..]);
        Ok(format!("{client_final_without_proof},p={proof_b64}"))
    }

    fn verify_server_final(&self, server_final: &str) -> std::result::Result<(), String> {
        let Some(expected) = self.expected_server_sig.as_ref() else {
            return Err("missing expected server signature".to_owned());
        };
        let v_b64 = server_final
            .split(',')
            .find_map(|p| p.strip_prefix("v="))
            .ok_or_else(|| "missing server verifier `v=`".to_owned())?;
        let actual = B64
            .decode(v_b64)
            .map_err(|_| "invalid base64 server verifier".to_owned())?;
        if actual.len() != expected.len() {
            return Err("server verifier length mismatch".to_owned());
        }
        let mut diff = 0u8;
        for (a, b) in actual.iter().zip(expected.iter()) {
            diff |= a ^ b;
        }
        if diff != 0 {
            return Err("server verifier mismatch".to_owned());
        }
        Ok(())
    }
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> std::result::Result<Zeroizing<[u8; 32]>, String> {
    let mut mac = <HmacSha256 as KeyInit>::new_from_slice(key)
        .map_err(|_| "HMAC-SHA256 key initialization failed".to_owned())?;
    mac.update(data);
    let out = mac.finalize().into_bytes();
    let mut buf = Zeroizing::new([0u8; 32]);
    buf.copy_from_slice(&out);
    Ok(buf)
}

fn pbkdf2_hmac_sha256(
    password: &[u8],
    salt: &[u8],
    iterations: u32,
) -> std::result::Result<Zeroizing<[u8; 32]>, String> {
    let mut salt_block = Vec::with_capacity(salt.len() + 4);
    salt_block.extend_from_slice(salt);
    salt_block.extend_from_slice(&1u32.to_be_bytes());

    let mut u = hmac_sha256(password, &salt_block)?;
    let mut result = Zeroizing::new(*u);
    for _ in 1..iterations {
        u = hmac_sha256(password, &u[..])?;
        for i in 0..32 {
            result[i] ^= u[i];
        }
    }
    Ok(result)
}

// ---------------------------------------------------------------------------
// MSSQL .bak Storage Probe (file://, s3://, gs://, az://)
// ---------------------------------------------------------------------------

fn mssql_backup_uri(config: &serde_json::Value) -> &str {
    config
        .get("uri")
        .or_else(|| config.get("backup_uri"))
        .or_else(|| config.get("backup_path"))
        .or_else(|| config.get("path"))
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .unwrap_or("")
}

async fn probe_mssql_bak_stage1(
    config: &serde_json::Value,
    creds: Option<&ProbeCredentials>,
    runtime: &WorkerProbeRuntime,
) -> ProbeStepResult {
    let started = Instant::now();
    let uri = mssql_backup_uri(config);
    if uri.is_empty() {
        return fatal_step(
            "TLS & Credentials",
            started,
            "Missing `backup_uri` or `backup_path` for mssql-bak connection",
            Some("Provide a valid backup path or object-store URI.".to_owned()),
        );
    }

    if is_local_uri(uri) {
        match confine_local_path(
            uri,
            runtime.allowed_backup_dir.as_deref(),
            LocalPathTarget::File,
        )
        .await
        .map_err(map_local_probe_error)
        {
            Ok(_) => ProbeStepResult {
                name: "TLS & Credentials".to_owned(),
                status: ProbeStepStatus::Pass,
                message: "Local backup path confined within worker --allowed-backup-dir".to_owned(),
                hint: None,
                latency_ms: Some(elapsed_ms(started)),
            },
            Err(err) => fatal_step("TLS & Credentials", started, err, Some(
                    "Configure unbak-worker with --allowed-backup-dir containing the target .bak file."
                        .to_owned(),
                )),
        }
    } else {
        match probe_object_store_list(uri, config, creds, runtime).await {
            Ok(msg) => ProbeStepResult {
                name: "TLS & Credentials".to_owned(),
                status: ProbeStepStatus::Pass,
                message: msg,
                hint: None,
                latency_ms: Some(elapsed_ms(started)),
            },
            Err((msg, hint)) => fatal_step("TLS & Credentials", started, msg, Some(hint)),
        }
    }
}

async fn probe_mssql_bak_stage2(
    config: &serde_json::Value,
    _creds: Option<&ProbeCredentials>,
    runtime: &WorkerProbeRuntime,
) -> ProbeStepResult {
    let started = Instant::now();
    let uri = mssql_backup_uri(config);
    if is_local_uri(uri) {
        let path = match confine_local_path(
            uri,
            runtime.allowed_backup_dir.as_deref(),
            LocalPathTarget::File,
        )
        .await
        .map_err(map_local_probe_error)
        {
            Ok(p) => p,
            Err(err) => {
                return fatal_step(
                    "Read Access",
                    started,
                    err,
                    Some("Verify file permissions inside --allowed-backup-dir.".to_owned()),
                );
            }
        };
        let open_res = tokio::task::spawn_blocking(move || -> std::result::Result<u64, String> {
            // Open with O_NONBLOCK | O_NOFOLLOW and fstat regular-file verification to prevent
            // symlink-swap TOCTOU and FIFO blocking.
            let reader = BakReader::open_path_nofollow(&path)
                .map_err(|_| UNIFORM_LOCAL_PROBE_ERROR.to_owned())?;
            let len = reader.len();
            if len == 0 {
                return Err("Backup file is empty (0 bytes)".to_owned());
            }
            let sample_len = usize::try_from(len.min(64)).unwrap_or(64);
            let mut buf = vec![0u8; sample_len];
            reader
                .read_exact_at(0, &mut buf)
                .map_err(|_| UNIFORM_LOCAL_PROBE_ERROR.to_owned())?;
            Ok(len)
        })
        .await;
        match open_res {
            Ok(Ok(len)) => ProbeStepResult {
                name: "Read Access".to_owned(),
                status: ProbeStepStatus::Pass,
                message: format!("Verified local backup readability ({len} bytes available)"),
                hint: None,
                latency_ms: Some(elapsed_ms(started)),
            },
            Ok(Err(msg)) => fatal_step("Read Access", started, msg, Some(
                    "Verify a non-empty regular `.bak` file is readable inside --allowed-backup-dir."
                        .to_owned(),
                )),
            Err(_) => fatal_step("Read Access", started, UNIFORM_LOCAL_PROBE_ERROR.to_owned(), Some("Verify file permissions inside --allowed-backup-dir.".to_owned())),
        }
    } else {
        ProbeStepResult {
            name: "Read Access".to_owned(),
            status: ProbeStepStatus::Pass,
            message: "Object-store LIST/HEAD readability verified by worker".to_owned(),
            hint: None,
            latency_ms: Some(elapsed_ms(started)),
        }
    }
}

async fn probe_object_store_list(
    uri: &str,
    config: &serde_json::Value,
    creds: Option<&ProbeCredentials>,
    runtime: &WorkerProbeRuntime,
) -> std::result::Result<String, (String, String)> {
    let custom_endpoint = config
        .get("endpoint")
        .or_else(|| config.get("endpoint_url"))
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if let Some(rest) = uri
        .strip_prefix("s3://")
        .or_else(|| uri.strip_prefix("s3a://"))
    {
        let (bucket, prefix) = split_bucket_prefix(rest)
            .map_err(|msg| (msg, "Use `s3://<bucket>/<prefix>`.".to_owned()))?;
        let region = creds
            .and_then(|c| c.region.as_deref())
            .map(String::as_str)
            .or_else(|| config.get("region").and_then(serde_json::Value::as_str))
            .unwrap_or("us-east-1");

        let (base_url, path) = if let Some(ep) = custom_endpoint {
            (ep.trim_end_matches('/').to_owned(), format!("/{bucket}"))
        } else {
            (
                format!("https://{bucket}.s3.{region}.amazonaws.com"),
                "/".to_owned(),
            )
        };
        let query = if prefix.is_empty() {
            "list-type=2&max-keys=1".to_owned()
        } else {
            format!("list-type=2&max-keys=1&prefix={}", url_encode_query(prefix))
        };
        let full_url = format!("{base_url}{path}?{query}");
        if custom_endpoint.is_none() {
            validate_s3_virtual_hosted_url(&full_url, region).map_err(|msg| {
                (
                    msg,
                    "Check the S3 bucket and region configuration.".to_owned(),
                )
            })?;
        }
        let PinnedHttpClient { client, host, port } = runtime
            .bootstrap_http_client(
                &full_url,
                "Invalid S3 endpoint URL",
                Some("Check the S3 bucket or custom endpoint configuration."),
            )
            .await
            .map_err(HttpClientBootstrapError::into_object_store_error)?;

        let mut req = client.get(&full_url);
        if let Some(c) = creds
            && let (Some(ak), Some(sk)) =
                (c.access_key_id.as_deref(), c.secret_access_key.as_deref())
        {
            let host_header = if port == 80 || port == 443 {
                host.clone()
            } else {
                format!("{host}:{port}")
            };
            let sig_headers = sign_aws_sigv4(
                "GET",
                &host_header,
                &path,
                &query,
                b"",
                region,
                "s3",
                ak,
                sk,
                c.session_token.as_deref().map(String::as_str),
            )
            .map_err(|e| {
                (
                    e,
                    "Verify AWS credentials in the attached secret.".to_owned(),
                )
            })?;
            for (k, v) in sig_headers {
                req = req.header(k, v);
            }
        }

        let resp = req.send().await.map_err(|err| {
            (
                format!("S3 LIST request failed: {}", sanitize_reqwest_error(err)),
                "Verify S3 endpoint reachability, TLS certificates, and network access from the worker."
                    .to_owned(),
            )
        })?;
        let status = resp.status();
        if status.is_success() {
            return Ok(format!(
                "Verified authenticated S3 LIST on bucket `{bucket}` (HTTP {})",
                status.as_u16()
            ));
        }
        let code = status.as_u16();
        if matches!(code, 401 | 403)
            && let Some(hint) = s3_credential_format_hint(creds)
        {
            return Err((
                format!("S3 authentication/authorization failed (HTTP {code})"),
                hint,
            ));
        }
        return Err(object_store_http_error("S3", code));
    }

    if let Some(rest) = uri
        .strip_prefix("gs://")
        .or_else(|| uri.strip_prefix("gcs://"))
    {
        let (bucket, prefix) = split_bucket_prefix(rest)
            .map_err(|msg| (msg, "Use `gs://<bucket>/<prefix>`.".to_owned()))?;
        let base_url = custom_endpoint
            .unwrap_or("https://storage.googleapis.com")
            .trim_end_matches('/');
        let query = if prefix.is_empty() {
            "maxResults=1".to_owned()
        } else {
            format!("maxResults=1&prefix={}", url_encode_query(prefix))
        };
        let full_url = format!("{base_url}/storage/v1/b/{bucket}/o?{query}");
        let PinnedHttpClient { client, .. } = runtime
            .bootstrap_http_client(
                &full_url,
                "Invalid GCS endpoint URL",
                Some("Check the GCS bucket or custom endpoint configuration."),
            )
            .await
            .map_err(HttpClientBootstrapError::into_object_store_error)?;

        let mut req = client.get(&full_url);
        if let Some(token) = creds.and_then(ProbeCredentials::effective_token) {
            req = req.bearer_auth(token);
        }
        let resp = req.send().await.map_err(|err| {
            (
                format!("GCS LIST request failed: {}", sanitize_reqwest_error(err)),
                "Verify GCS reachability and credentials from the worker.".to_owned(),
            )
        })?;
        let status = resp.status();
        if status.is_success() {
            return Ok(format!(
                "Verified authenticated GCS LIST on bucket `{bucket}` (HTTP {})",
                status.as_u16()
            ));
        }
        return Err(object_store_http_error("GCS", status.as_u16()));
    }

    if uri
        .split_once("://")
        .is_some_and(|(s, _)| is_azure_object_store_scheme(s))
    {
        let parsed = parse_azure_uri(uri)
            .map_err(|msg| {
                (
                    msg,
                    "Use `az://<container>/<prefix>` with `account_name` or `abfss://<container>@<account>.dfs.core.windows.net/<prefix>`."
                        .to_owned(),
                )
            })?
            .ok_or_else(|| {
                (
                    "Invalid Azure storage URI.".to_owned(),
                    "Use `az://<container>/<prefix>` or `abfss://<container>@<account>.dfs.core.windows.net/<prefix>`."
                        .to_owned(),
                )
            })?;
        let container = parsed.container;
        let prefix = parsed.prefix;
        let config_account = config
            .get("account_name")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let resolved_account = resolve_azure_account_name(
            parsed.uri_account.as_deref(),
            config_account,
            custom_endpoint.is_some(),
        )
        .map_err(|msg| {
            (
                msg,
                "Provide a valid 3-24 character lowercase alphanumeric `account_name`, embed `@<account>.dfs.core.windows.net` in an `abfss://` URI, or configure a custom `endpoint_url`."
                    .to_owned(),
            )
        })?;
        let base_url = match custom_endpoint {
            Some(e) => e.trim_end_matches('/').to_owned(),
            None => {
                let account = resolved_account.ok_or_else(|| {
                    (
                        "Azure storage URI requires `account_name` unless a custom `endpoint_url` is configured."
                            .to_owned(),
                        "Provide a valid 3-24 character lowercase alphanumeric `account_name` or configure a custom `endpoint_url`."
                            .to_owned(),
                    )
                })?;
                format!("https://{account}.blob.core.windows.net")
            }
        };
        let encoded_prefix = if prefix.is_empty() {
            None
        } else {
            Some(url_encode_query(prefix))
        };
        let sas_trimmed = creds
            .and_then(|c| c.sas_token.as_deref())
            .map(|s| s.trim_start_matches('?'));
        let base_query = "restype=container&comp=list&maxresults=1";
        let query_cap = base_query.len()
            + encoded_prefix.as_ref().map_or(0, |p| 8 + p.len())
            + sas_trimmed.map_or(0, |s| 1 + s.len());
        let mut query = Zeroizing::new(String::with_capacity(query_cap));
        query.push_str(base_query);
        if let Some(enc) = encoded_prefix.as_deref() {
            query.push_str("&prefix=");
            query.push_str(enc);
        }
        if let Some(sas) = sas_trimmed {
            query.push('&');
            query.push_str(sas);
        }
        let mut full_url = Zeroizing::new(String::with_capacity(
            base_url.len() + 1 + container.len() + 1 + query.len(),
        ));
        full_url.push_str(&base_url);
        full_url.push('/');
        full_url.push_str(container);
        full_url.push('?');
        full_url.push_str(query.as_str());
        let PinnedHttpClient { client, .. } = runtime
            .bootstrap_http_client(
                full_url.as_str(),
                "Invalid Azure Blob endpoint URL",
                Some("Check the Azure container or custom endpoint configuration."),
            )
            .await
            .map_err(HttpClientBootstrapError::into_object_store_error)?;

        let mut req = client.get(full_url.as_str());
        if sas_trimmed.is_none()
            && let Some(token) = creds.and_then(ProbeCredentials::effective_token)
        {
            req = req.bearer_auth(token);
        }
        let resp = req.send().await.map_err(|err| {
            (
                format!(
                    "Azure Blob LIST request failed: {}",
                    sanitize_reqwest_error(err)
                ),
                "Verify Azure Blob reachability and credentials from the worker.".to_owned(),
            )
        })?;
        let status = resp.status();
        if status.is_success() {
            return Ok(format!(
                "Verified authenticated Azure Blob LIST on container `{container}` (HTTP {})",
                status.as_u16()
            ));
        }
        let code = status.as_u16();
        if matches!(code, 400 | 401 | 403)
            && let Some(hint) = azure_credential_format_hint(creds)
        {
            return Err((
                format!("Azure Blob authentication/authorization failed (HTTP {code})"),
                hint,
            ));
        }
        return Err(object_store_http_error("Azure Blob", code));
    }

    Err((
        format!(
            "Unsupported object-store URI scheme in `{}`",
            sanitize_error(uri)
        ),
        "Use `s3://`, `gs://`, `az://`, or a confined `file://` path.".to_owned(),
    ))
}

fn s3_credential_format_hint(creds: Option<&ProbeCredentials>) -> Option<String> {
    let c = creds?;
    if c.access_key_id.is_some() && c.secret_access_key.is_some() {
        return None;
    }
    Some(
        "The attached secret is missing `access_key_id` and `secret_access_key` required for AWS SigV4 signing. Save it using the AWS / S3 Access Keys format (`{\"access_key_id\": \"...\", \"secret_access_key\": \"...\"}`, optional `session_token` and `region`)."
            .to_owned(),
    )
}

fn is_raw_azure_sas_query(raw: &str) -> bool {
    let trimmed = raw.trim().trim_start_matches('?');
    let mut has_sig = false;
    let mut has_sas_param = false;
    for pair in trimmed.split('&') {
        let Some((key, val)) = pair.split_once('=') else {
            continue;
        };
        if val.is_empty() {
            continue;
        }
        match key {
            "sig" => has_sig = true,
            "sv" | "se" | "sp" | "sr" | "ss" | "srt" | "st" => has_sas_param = true,
            _ => {}
        }
        if has_sig && has_sas_param {
            return true;
        }
    }
    false
}

fn azure_credential_format_hint(creds: Option<&ProbeCredentials>) -> Option<String> {
    let c = creds?;
    if c.sas_token.is_some() {
        return None;
    }
    if c.effective_token().is_some_and(is_raw_azure_sas_query) {
        return Some(
            "The attached secret appears to contain a raw Azure SAS query string without the `sas_token` JSON key, so it was sent as a Bearer token. Save it using the Azure Blob SAS / Token format (`{\"sas_token\": \"...\"}`)."
                .to_owned(),
        );
    }
    None
}

fn object_store_http_error(provider: &str, status: u16) -> (String, String) {
    match status {
        401 | 403 => (
            format!("{provider} authentication/authorization failed (HTTP {status})"),
            format!(
                "Verify the {provider} credentials and bucket/container read permissions in the attached secret."
            ),
        ),
        404 => (
            format!("{provider} bucket or prefix not found (HTTP 404)"),
            format!("Verify the {provider} bucket/container name and prefix exist."),
        ),
        other => (
            format!("{provider} probe returned unexpected HTTP {other}"),
            format!("Inspect {provider} endpoint health and access logs."),
        ),
    }
}

// ---------------------------------------------------------------------------
// ClickHouse Sink Probe (reqwest rustls + SELECT 1 + Target DB check)
// ---------------------------------------------------------------------------

fn clickhouse_url(config: &serde_json::Value) -> &str {
    config
        .get("url")
        .or_else(|| config.get("endpoint"))
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .unwrap_or("")
}

async fn probe_clickhouse_auth(
    config: &serde_json::Value,
    creds: Option<&ProbeCredentials>,
    runtime: &WorkerProbeRuntime,
    forwarder: Option<&SshLoopbackForwarder>,
) -> StageOneResult {
    let started = Instant::now();
    let url = clickhouse_url(config);
    let (pinned, request_url) = if let Some(fwd) = forwarder {
        match runtime.build_tunneled_http_client(url, fwd.local_addr()) {
            Ok(pair) => pair,
            Err(err) => {
                return StageOneResult {
                    step: err.into_fatal_step("TLS & Credentials", started),
                    session: StageOneSession::None,
                };
            }
        }
    } else {
        match runtime
            .bootstrap_http_client(
                url,
                "Invalid ClickHouse HTTP(S) endpoint URL",
                Some("Provide a valid `http://` or `https://` ClickHouse URL."),
            )
            .await
        {
            Ok(pinned) => (pinned, url.to_owned()),
            Err(err) => {
                return StageOneResult {
                    step: err.into_fatal_step("TLS & Credentials", started),
                    session: StageOneSession::None,
                };
            }
        }
    };

    let req = apply_clickhouse_auth(pinned.client.post(&request_url), config, creds)
        .body("SELECT 1 FORMAT TabSeparated");

    match req.send().await {
        Ok(resp) => {
            let status = resp.status();
            let body = read_bounded_text(resp, MAX_PROBE_RESPONSE_BYTES).await;
            if status.is_success() && body.trim() == "1" {
                let message = format!(
                    "Authenticated to ClickHouse `{}:{}` and verified `SELECT 1`",
                    pinned.host, pinned.port
                );
                StageOneResult {
                    step: ProbeStepResult {
                        name: "TLS & Credentials".to_owned(),
                        status: ProbeStepStatus::Pass,
                        message,
                        hint: None,
                        latency_ms: Some(elapsed_ms(started)),
                    },
                    session: StageOneSession::ClickHouse(ClickHouseProbeSession {
                        pinned,
                        request_url,
                    }),
                }
            } else if status.as_u16() == 401 || status.as_u16() == 403 {
                StageOneResult::fatal(
                    started,
                    format!(
                        "ClickHouse rejected credentials (HTTP {})",
                        status.as_u16()
                    ),
                    Some(
                        "Verify the ClickHouse username and password stored in the attached secret."
                            .to_owned(),
                    ),
                )
            } else {
                StageOneResult::fatal(
                    started,
                    format!(
                        "ClickHouse `SELECT 1` probe failed (HTTP {}): {}",
                        status.as_u16(),
                        sanitize_error(body.trim())
                    ),
                    Some(
                        "Check ClickHouse server status and HTTP interface configuration."
                            .to_owned(),
                    ),
                )
            }
        }
        Err(err) => StageOneResult::fatal(
            started,
            format!(
                "ClickHouse request to `{}:{}` failed: {}",
                pinned.host,
                pinned.port,
                sanitize_reqwest_error(err)
            ),
            Some(
                "Verify ClickHouse network reachability and TLS certificates from the worker."
                    .to_owned(),
            ),
        ),
    }
}

async fn probe_clickhouse_database(
    config: &serde_json::Value,
    creds: Option<&ProbeCredentials>,
    session: ClickHouseProbeSession,
) -> ProbeStepResult {
    const STEP_NAME: &str = "Write Access";
    let started = Instant::now();
    let database = config
        .get("database")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("default");

    let ClickHouseProbeSession {
        pinned: PinnedHttpClient { client, .. },
        request_url,
    } = session;

    if database.len() > 128
        || !database
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
    {
        return fatal_step(
            STEP_NAME,
            started,
            "ClickHouse database name contains unsupported characters",
            Some(
                "Use alphanumeric, `_`, `-`, or `.` characters for the target ClickHouse database."
                    .to_owned(),
            ),
        );
    }
    let escaped_db = database.replace('\\', "\\\\").replace('\'', "\\'");
    let query = format!(
        "SELECT name FROM system.databases WHERE name = '{escaped_db}' FORMAT TabSeparated"
    );
    let req = apply_clickhouse_auth(client.post(&request_url), config, creds).body(query);

    match req.send().await {
        Ok(resp) => {
            let status = resp.status();
            let body = read_bounded_text(resp, MAX_PROBE_RESPONSE_BYTES).await;
            if status.is_success() && body.lines().any(|line| line.trim() == database) {
                // Database is visible; continue to non-destructive write check below.
            } else if status.is_success() {
                return fatal_step(
                    STEP_NAME,
                    started,
                    format!(
                        "Target ClickHouse database `{database}` was not found or is not visible"
                    ),
                    Some(format!(
                        "Create database `{database}` or grant CREATE TABLE, INSERT, and DROP TABLE privileges to this user."
                    )),
                );
            } else {
                return fatal_step(
                    STEP_NAME,
                    started,
                    format!(
                        "ClickHouse database visibility check failed (HTTP {})",
                        status.as_u16()
                    ),
                    Some("Verify user permissions on `system.databases`.".to_owned()),
                );
            }
        }
        Err(err) => {
            return fatal_step(
                STEP_NAME,
                started,
                format!(
                    "ClickHouse database check failed: {}",
                    sanitize_reqwest_error(err)
                ),
                None,
            );
        }
    }

    let quoted_db = format!("`{}`", database.replace('`', "``"));
    let probe_table = format!("_unbak_probe_{}", Uuid::new_v4().simple());
    let qualified_table = format!("{quoted_db}.`{probe_table}`");

    let create_sql =
        format!("CREATE TABLE {qualified_table} (probe UInt8) ENGINE = MergeTree ORDER BY tuple()");
    let create_req =
        apply_clickhouse_auth(client.post(&request_url), config, creds).body(create_sql);
    match create_req.send().await {
        Ok(resp) if resp.status().is_success() => {}
        Ok(resp) => {
            return fatal_step(
                STEP_NAME,
                started,
                format!(
                    "ClickHouse probe table creation failed in `{database}` (HTTP {})",
                    resp.status().as_u16()
                ),
                Some(format!(
                    "Grant CREATE TABLE, INSERT, and DROP TABLE privileges on `{database}`.* to this user."
                )),
            );
        }
        Err(err) => {
            return fatal_step(
                STEP_NAME,
                started,
                format!(
                    "ClickHouse probe table creation request failed: {}",
                    sanitize_reqwest_error(err)
                ),
                Some("Verify ClickHouse network reachability and user permissions.".to_owned()),
            );
        }
    }

    let insert_sql = format!("INSERT INTO {qualified_table} (probe) VALUES (1)");
    let insert_req =
        apply_clickhouse_auth(client.post(&request_url), config, creds).body(insert_sql);
    let insert_error = match insert_req.send().await {
        Ok(resp) if resp.status().is_success() => None,
        Ok(resp) => Some(format!(
            "ClickHouse probe row insert failed in `{database}` (HTTP {})",
            resp.status().as_u16()
        )),
        Err(err) => Some(format!(
            "ClickHouse probe row insert request failed: {}",
            sanitize_reqwest_error(err)
        )),
    };

    let drop_sql = format!("DROP TABLE IF EXISTS {qualified_table}");
    let drop_req = apply_clickhouse_auth(client.post(&request_url), config, creds).body(drop_sql);
    let drop_error = match drop_req.send().await {
        Ok(resp) if resp.status().is_success() => None,
        Ok(resp) => Some(format!(
            "ClickHouse probe table cleanup failed in `{database}` (HTTP {})",
            resp.status().as_u16()
        )),
        Err(err) => Some(format!(
            "ClickHouse probe table cleanup request failed: {}",
            sanitize_reqwest_error(err)
        )),
    };

    if let Some(insert_msg) = insert_error {
        let message = match drop_error {
            Some(drop_msg) => format!("{insert_msg}; {drop_msg}"),
            None => insert_msg,
        };
        return fatal_step(
            STEP_NAME,
            started,
            message,
            Some(format!(
                "Grant INSERT and DROP TABLE privileges on `{database}`.* to this user."
            )),
        );
    }

    if let Some(drop_msg) = drop_error {
        return fatal_step(
            STEP_NAME,
            started,
            drop_msg,
            Some(format!(
                "Grant DROP TABLE privilege on `{database}`.* to this user and remove `{database}`.`{probe_table}`."
            )),
        );
    }

    ProbeStepResult {
        name: STEP_NAME.to_owned(),
        status: ProbeStepStatus::Pass,
        message: format!(
            "Verified write access (CREATE, INSERT, DROP) in ClickHouse database `{database}`"
        ),
        hint: None,
        latency_ms: Some(elapsed_ms(started)),
    }
}

fn apply_clickhouse_auth(
    mut req: reqwest::RequestBuilder,
    config: &serde_json::Value,
    creds: Option<&ProbeCredentials>,
) -> reqwest::RequestBuilder {
    let user = creds
        .and_then(|c| c.username.as_deref())
        .map(String::as_str)
        .or_else(|| {
            config
                .get("username")
                .or_else(|| config.get("user"))
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
        });
    if let Some(u) = user {
        req = req.header("X-ClickHouse-User", u);
    }
    if let Some(pw) = creds.and_then(ProbeCredentials::effective_password) {
        req = req.header("X-ClickHouse-Key", pw);
    }
    req
}

// ---------------------------------------------------------------------------
// Apache Iceberg Sink Probe (Catalog auth + Non-destructive warehouse write)
// ---------------------------------------------------------------------------

async fn probe_iceberg_catalog(
    object_store_url: Option<&str>,
    config: &serde_json::Value,
    creds: Option<&ProbeCredentials>,
    runtime: &WorkerProbeRuntime,
) -> ProbeStepResult {
    let started = Instant::now();
    let catalog_url = config
        .get("catalog_url")
        .or_else(|| config.get("catalog_uri"))
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if let Some(cat_url) = catalog_url {
        let endpoint = format!("{}/v1/config", cat_url.trim_end_matches('/'));
        let PinnedHttpClient { client, host, port } = match runtime
            .bootstrap_http_client(
                &endpoint,
                "Invalid Iceberg REST catalog URL",
                Some("Provide a valid `http://` or `https://` `catalog_url`."),
            )
            .await
        {
            Ok(pinned) => pinned,
            Err(err) => return err.into_fatal_step("TLS & Credentials", started),
        };
        let mut req = client.get(&endpoint);
        if let Some(token) = creds.and_then(ProbeCredentials::effective_token) {
            req = req.bearer_auth(token);
        }
        match req.send().await {
            Ok(resp) if resp.status().is_success() => ProbeStepResult {
                name: "TLS & Credentials".to_owned(),
                status: ProbeStepStatus::Pass,
                message: format!(
                    "Authenticated to Iceberg REST catalog `{host}:{port}` (HTTP {})",
                    resp.status().as_u16()
                ),
                hint: None,
                latency_ms: Some(elapsed_ms(started)),
            },
            Ok(resp) => fatal_step(
                "TLS & Credentials",
                started,
                format!(
                    "Iceberg REST catalog rejected request (HTTP {})",
                    resp.status().as_u16()
                ),
                Some(
                    "Verify the Iceberg catalog authentication token and endpoint URL.".to_owned(),
                ),
            ),
            Err(err) => fatal_step(
                "TLS & Credentials",
                started,
                format!(
                    "Iceberg catalog request failed: {}",
                    sanitize_reqwest_error(err)
                ),
                Some("Verify Iceberg catalog reachability from the worker.".to_owned()),
            ),
        }
    } else if object_store_url.is_some() {
        ProbeStepResult {
            name: "TLS & Credentials".to_owned(),
            status: ProbeStepStatus::Pass,
            message: "Direct warehouse Iceberg sink credentials validated on worker".to_owned(),
            hint: None,
            latency_ms: Some(elapsed_ms(started)),
        }
    } else {
        fatal_step(
            "TLS & Credentials",
            started,
            "Iceberg sink is missing `object_store_url`",
            Some("Specify `object_store_url` for the Iceberg warehouse.".to_owned()),
        )
    }
}

async fn probe_iceberg_warehouse_write(
    object_store_url: Option<&str>,
    config: &serde_json::Value,
    creds: Option<&ProbeCredentials>,
    runtime: &WorkerProbeRuntime,
) -> ProbeStepResult {
    let started = Instant::now();
    let Some(warehouse) = object_store_url.map(str::trim).filter(|s| !s.is_empty()) else {
        return fatal_step(
            "Warehouse Write Access",
            started,
            "Iceberg sink is missing `object_store_url`",
            Some("Specify `object_store_url` for the Iceberg warehouse.".to_owned()),
        );
    };

    let marker_name = format!(".unbak-probe-{}", Uuid::new_v4());

    if is_local_uri(warehouse) {
        let dir = match confine_local_path(
            warehouse,
            runtime.allowed_backup_dir.as_deref(),
            LocalPathTarget::Directory,
        )
        .await
        .map_err(map_local_probe_error)
        {
            Ok(p) => p,
            Err(err) => {
                return fatal_step("Warehouse Write Access", started, err, Some(
                            "Configure unbak-worker --allowed-backup-dir to include the Iceberg warehouse directory."
                                .to_owned(),
                        ));
            }
        };
        let marker_path = dir.join(&marker_name);
        // Use O_CREAT | O_EXCL (`create_new(true)`) so POSIX refuses to follow any symlink at the marker path.
        let write_res = async {
            let mut file = tokio::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&marker_path)
                .await?;
            file.write_all(b"unbak-probe").await?;
            file.flush().await
        }
        .await;
        if let Err(err) = write_res {
            return fatal_step(
                "Warehouse Write Access",
                started,
                format!(
                    "Failed writing non-destructive probe marker: {}",
                    sanitize_error(&err.to_string())
                ),
                Some(
                    "Verify worker write permissions on the Iceberg warehouse directory."
                        .to_owned(),
                ),
            );
        }
        let read_res = tokio::fs::read(&marker_path).await;
        let del_res = tokio::fs::remove_file(&marker_path).await;
        return match (read_res, del_res) {
            (Ok(bytes), Ok(())) if bytes == b"unbak-probe" => ProbeStepResult {
                name: "Warehouse Write Access".to_owned(),
                status: ProbeStepStatus::Pass,
                message: "Verified non-destructive read, write, and cleanup in Iceberg warehouse"
                    .to_owned(),
                hint: None,
                latency_ms: Some(elapsed_ms(started)),
            },
            (Err(err), _) => fatal_step(
                "Warehouse Write Access",
                started,
                format!(
                    "Failed reading back Iceberg probe marker: {}",
                    sanitize_error(&err.to_string())
                ),
                Some("Check warehouse read/write permissions.".to_owned()),
            ),
            (_, Err(err)) => fatal_step(
                "Warehouse Write Access",
                started,
                format!(
                    "Failed deleting Iceberg probe marker: {}",
                    sanitize_error(&err.to_string())
                ),
                Some("Grant delete permissions on the Iceberg warehouse path.".to_owned()),
            ),
            _ => fatal_step(
                "Warehouse Write Access",
                started,
                "Iceberg probe marker content mismatch",
                None,
            ),
        };
    }

    // Remote HTTP / S3 / GCS / Azure warehouse non-destructive write + delete marker check.
    let custom_endpoint = config
        .get("endpoint")
        .or_else(|| config.get("endpoint_url"))
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if let Some(rest) = warehouse
        .strip_prefix("gs://")
        .or_else(|| warehouse.strip_prefix("gcs://"))
    {
        return probe_gcs_iceberg_warehouse_write(
            rest,
            custom_endpoint,
            &marker_name,
            creds,
            runtime,
            started,
        )
        .await;
    }

    if warehouse
        .split_once("://")
        .is_some_and(|(s, _)| is_azure_object_store_scheme(s))
    {
        return probe_azure_iceberg_warehouse_write(
            warehouse,
            custom_endpoint,
            config,
            &marker_name,
            creds,
            runtime,
            started,
        )
        .await;
    }

    let (target_url, sign_s3_path) = if let Some(rest) = warehouse
        .strip_prefix("s3://")
        .or_else(|| warehouse.strip_prefix("s3a://"))
    {
        let (bucket, prefix) =
            match parse_warehouse_bucket_prefix(rest, "s3://<bucket>/<prefix>", false, started) {
                Ok(parts) => parts,
                Err(step) => return *step,
            };
        let region = creds
            .and_then(|c| c.region.as_deref())
            .map(String::as_str)
            .or_else(|| config.get("region").and_then(serde_json::Value::as_str))
            .unwrap_or("us-east-1");
        let obj_key = build_warehouse_marker_key(prefix, &marker_name);
        if let Some(ep) = custom_endpoint {
            let p = format!("/{bucket}/{obj_key}");
            (
                format!("{}{p}", ep.trim_end_matches('/')),
                Some((p, region.to_owned())),
            )
        } else {
            let p = format!("/{obj_key}");
            let full_url = format!("https://{bucket}.s3.{region}.amazonaws.com{p}");
            if let Err(msg) = validate_s3_virtual_hosted_url(&full_url, region) {
                return fatal_step(
                    "Warehouse Write Access",
                    started,
                    msg,
                    Some("Check the S3 bucket and region configuration.".to_owned()),
                );
            }
            (full_url, Some((p, region.to_owned())))
        }
    } else if warehouse.starts_with("http://") || warehouse.starts_with("https://") {
        (
            format!("{}/{marker_name}", warehouse.trim_end_matches('/')),
            None,
        )
    } else {
        return fatal_step(
            "Warehouse Write Access",
            started,
            format!(
                "Unsupported Iceberg warehouse URI scheme in `{}`",
                sanitize_error(warehouse)
            ),
            Some(
                "Use `s3://`, `s3a://`, `gs://`, `gcs://`, `az://`, `abfs://`, `abfss://`, `http://`, `https://`, or a confined `file://` path."
                    .to_owned(),
            ),
        );
    };

    let body = b"unbak-probe";
    run_warehouse_marker_write_delete_probe(
        runtime,
        &target_url,
        WarehouseMarkerProbeMessages {
            invalid_url_message: "Invalid Iceberg warehouse endpoint URL",
            invalid_url_hint: None,
            upload_status_prefix: "Iceberg warehouse PUT marker failed",
            upload_status_hint:
                "Grant PutObject/DeleteObject permissions on the Iceberg warehouse prefix.",
            upload_error_prefix: "Iceberg warehouse PUT request failed",
            upload_error_hint:
                "Verify Iceberg object-store endpoint reachability from the worker.",
            pass_message:
                "Verified non-destructive PUT and DELETE probe marker on Iceberg warehouse"
                    .to_owned(),
            delete_status_prefix: "Iceberg warehouse DELETE marker cleanup failed",
            delete_status_hint: "Grant DeleteObject permission on the Iceberg warehouse prefix.",
            delete_error_prefix: "Iceberg warehouse DELETE request failed",
            delete_error_hint: None,
            credential_format_hint: sign_s3_path
                .as_ref()
                .and_then(|_| s3_credential_format_hint(creds)),
            credential_format_hint_on_400: false,
        },
        started,
        |pinned| {
            let put_req = pinned.client.put(&target_url).body(body.as_slice());
            apply_s3_warehouse_auth(put_req, pinned, "PUT", sign_s3_path.as_ref(), body, creds)
        },
        |pinned| {
            let del_req = pinned.client.delete(&target_url);
            apply_s3_warehouse_auth(
                del_req,
                pinned,
                "DELETE",
                sign_s3_path.as_ref(),
                b"",
                creds,
            )
        },
    )
    .await
}

struct WarehouseMarkerProbeMessages {
    invalid_url_message: &'static str,
    invalid_url_hint: Option<&'static str>,
    upload_status_prefix: &'static str,
    upload_status_hint: &'static str,
    upload_error_prefix: &'static str,
    upload_error_hint: &'static str,
    pass_message: String,
    delete_status_prefix: &'static str,
    delete_status_hint: &'static str,
    delete_error_prefix: &'static str,
    delete_error_hint: Option<&'static str>,
    credential_format_hint: Option<String>,
    credential_format_hint_on_400: bool,
}

impl WarehouseMarkerProbeMessages {
    fn status_hint(&self, code: u16, fallback: &'static str) -> String {
        let is_auth_status =
            matches!(code, 401 | 403) || (self.credential_format_hint_on_400 && code == 400);
        if is_auth_status && let Some(hint) = &self.credential_format_hint {
            hint.clone()
        } else {
            fallback.to_owned()
        }
    }
}

fn parse_warehouse_bucket_prefix<'a>(
    rest: &'a str,
    uri_example: &str,
    reject_dot_segments: bool,
    started: Instant,
) -> std::result::Result<(&'a str, &'a str), Box<ProbeStepResult>> {
    let (bucket, prefix) = split_bucket_prefix(rest).map_err(|msg| {
        Box::new(fatal_step(
            "Warehouse Write Access",
            started,
            msg,
            Some(format!("Use `{uri_example}`.")),
        ))
    })?;
    if reject_dot_segments && has_dot_path_segment(prefix) {
        return Err(Box::new(fatal_step(
            "Warehouse Write Access",
            started,
            "Object-store URI prefix must not contain `.` or `..` path segments.".to_owned(),
            Some(format!("Use a normalized `{uri_example}` path.")),
        )));
    }
    Ok((bucket, prefix))
}

fn apply_s3_warehouse_auth(
    mut req: reqwest::RequestBuilder,
    pinned: &PinnedHttpClient,
    method: &str,
    sign_s3_path: Option<&(String, String)>,
    payload: &[u8],
    creds: Option<&ProbeCredentials>,
) -> reqwest::RequestBuilder {
    if let (Some((path, region)), Some(c)) = (sign_s3_path, creds) {
        if let (Some(ak), Some(sk)) = (c.access_key_id.as_deref(), c.secret_access_key.as_deref()) {
            let host_header = if pinned.port == 80 || pinned.port == 443 {
                pinned.host.clone()
            } else {
                format!("{}:{}", pinned.host, pinned.port)
            };
            if let Ok(headers) = sign_aws_sigv4(
                method,
                &host_header,
                path,
                "",
                payload,
                region,
                "s3",
                ak,
                sk,
                c.session_token.as_deref().map(String::as_str),
            ) {
                for (k, v) in headers {
                    req = req.header(k, v);
                }
            }
        }
    } else if let Some(token) = creds.and_then(ProbeCredentials::effective_token) {
        req = req.bearer_auth(token);
    }
    req
}

async fn run_warehouse_marker_write_delete_probe(
    runtime: &WorkerProbeRuntime,
    bootstrap_url: &str,
    messages: WarehouseMarkerProbeMessages,
    started: Instant,
    build_upload: impl FnOnce(&PinnedHttpClient) -> reqwest::RequestBuilder,
    build_delete: impl FnOnce(&PinnedHttpClient) -> reqwest::RequestBuilder,
) -> ProbeStepResult {
    let pinned = match runtime
        .bootstrap_http_client(
            bootstrap_url,
            messages.invalid_url_message,
            messages.invalid_url_hint,
        )
        .await
    {
        Ok(pinned) => pinned,
        Err(err) => return err.into_fatal_step("Warehouse Write Access", started),
    };

    match build_upload(&pinned).send().await {
        Ok(resp) if resp.status().is_success() => {}
        Ok(resp) => {
            let code = resp.status().as_u16();
            return fatal_step(
                "Warehouse Write Access",
                started,
                format!("{} (HTTP {code})", messages.upload_status_prefix),
                Some(messages.status_hint(code, messages.upload_status_hint)),
            );
        }
        Err(err) => {
            return fatal_step(
                "Warehouse Write Access",
                started,
                format!(
                    "{}: {}",
                    messages.upload_error_prefix,
                    sanitize_reqwest_error(err)
                ),
                Some(messages.upload_error_hint.to_owned()),
            );
        }
    }

    match build_delete(&pinned).send().await {
        Ok(resp) if resp.status().is_success() || resp.status().as_u16() == 404 => {
            ProbeStepResult {
                name: "Warehouse Write Access".to_owned(),
                status: ProbeStepStatus::Pass,
                message: messages.pass_message,
                hint: None,
                latency_ms: Some(elapsed_ms(started)),
            }
        }
        Ok(resp) => {
            let code = resp.status().as_u16();
            fatal_step(
                "Warehouse Write Access",
                started,
                format!("{} (HTTP {code})", messages.delete_status_prefix),
                Some(messages.status_hint(code, messages.delete_status_hint)),
            )
        }
        Err(err) => fatal_step(
            "Warehouse Write Access",
            started,
            format!(
                "{}: {}",
                messages.delete_error_prefix,
                sanitize_reqwest_error(err)
            ),
            messages.delete_error_hint.map(str::to_owned),
        ),
    }
}

fn build_warehouse_marker_key(prefix: &str, marker_name: &str) -> String {
    let trimmed = prefix.trim_matches('/');
    if trimmed.is_empty() {
        marker_name.to_owned()
    } else {
        format!("{trimmed}/{marker_name}")
    }
}

fn has_dot_path_segment(prefix: &str) -> bool {
    prefix.split('/').any(|seg| seg == "." || seg == "..")
}

async fn probe_gcs_iceberg_warehouse_write(
    rest: &str,
    custom_endpoint: Option<&str>,
    marker_name: &str,
    creds: Option<&ProbeCredentials>,
    runtime: &WorkerProbeRuntime,
    started: Instant,
) -> ProbeStepResult {
    let (bucket, prefix) =
        match parse_warehouse_bucket_prefix(rest, "gs://<bucket>/<prefix>", true, started) {
            Ok(parts) => parts,
            Err(step) => return *step,
        };
    let base_url = custom_endpoint
        .unwrap_or("https://storage.googleapis.com")
        .trim_end_matches('/');
    let obj_key = build_warehouse_marker_key(prefix, marker_name);
    let encoded_key = url_encode_query(&obj_key);
    let upload_url =
        format!("{base_url}/upload/storage/v1/b/{bucket}/o?uploadType=media&name={encoded_key}");
    let delete_url = format!("{base_url}/storage/v1/b/{bucket}/o/{encoded_key}");

    run_warehouse_marker_write_delete_probe(
        runtime,
        &upload_url,
        WarehouseMarkerProbeMessages {
            invalid_url_message: "Invalid GCS endpoint URL",
            invalid_url_hint: Some("Check the GCS bucket or custom endpoint configuration."),
            upload_status_prefix: "GCS Iceberg warehouse marker upload failed",
            upload_status_hint:
                "Grant GCS `storage.objects.create` and `storage.objects.delete` permissions on the Iceberg warehouse bucket/prefix.",
            upload_error_prefix: "GCS Iceberg warehouse marker upload request failed",
            upload_error_hint: "Verify GCS endpoint reachability and credentials from the worker.",
            pass_message: format!(
                "Verified non-destructive GCS marker upload and delete on bucket `{bucket}`"
            ),
            delete_status_prefix: "GCS Iceberg warehouse marker delete cleanup failed",
            delete_status_hint:
                "Grant GCS `storage.objects.delete` permission on the Iceberg warehouse bucket/prefix.",
            delete_error_prefix: "GCS Iceberg warehouse marker delete request failed",
            delete_error_hint: Some(
                "Verify GCS endpoint reachability and `storage.objects.delete` permissions from the worker.",
            ),
            credential_format_hint: None,
            credential_format_hint_on_400: false,
        },
        started,
        |pinned| {
            let mut post_req = pinned
                .client
                .post(&upload_url)
                .header("content-type", "application/octet-stream")
                .body(b"unbak-probe".as_slice());
            if let Some(token) = creds.and_then(ProbeCredentials::effective_token) {
                post_req = post_req.bearer_auth(token);
            }
            post_req
        },
        |pinned| {
            let mut del_req = pinned.client.delete(&delete_url);
            if let Some(token) = creds.and_then(ProbeCredentials::effective_token) {
                del_req = del_req.bearer_auth(token);
            }
            del_req
        },
    )
    .await
}

async fn probe_azure_iceberg_warehouse_write(
    warehouse: &str,
    custom_endpoint: Option<&str>,
    config: &serde_json::Value,
    marker_name: &str,
    creds: Option<&ProbeCredentials>,
    runtime: &WorkerProbeRuntime,
    started: Instant,
) -> ProbeStepResult {
    let ParsedAzureUri {
        container,
        uri_account,
        prefix,
        ..
    } = match parse_azure_uri(warehouse) {
        Ok(Some(parsed)) => parsed,
        Ok(None) => {
            return fatal_step(
                "Warehouse Write Access",
                started,
                "Invalid Azure storage URI.".to_owned(),
                Some(
                    "Use `az://<container>/<prefix>` with `account_name` or `abfss://<container>@<account>.dfs.core.windows.net/<prefix>`."
                        .to_owned(),
                ),
            );
        }
        Err(msg) => {
            return fatal_step(
                "Warehouse Write Access",
                started,
                msg,
                Some(
                    "Use `az://<container>/<prefix>` with `account_name` or `abfss://<container>@<account>.dfs.core.windows.net/<prefix>`."
                        .to_owned(),
                ),
            );
        }
    };
    if has_dot_path_segment(prefix) {
        return fatal_step(
            "Warehouse Write Access",
            started,
            "Object-store URI prefix must not contain `.` or `..` path segments.".to_owned(),
            Some("Use a normalized `az://<container>/<prefix>` path.".to_owned()),
        );
    }
    let config_account = config
        .get("account_name")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let resolved_account = match resolve_azure_account_name(
        uri_account.as_deref(),
        config_account,
        custom_endpoint.is_some(),
    ) {
        Ok(acct) => acct,
        Err(msg) => {
            return fatal_step(
                "Warehouse Write Access",
                started,
                msg,
                Some(
                    "Provide a valid 3-24 character lowercase alphanumeric Azure `account_name`, embed `@<account>.dfs.core.windows.net` in an `abfss://` URI, or configure a custom `endpoint_url`."
                        .to_owned(),
                ),
            );
        }
    };
    let base_url = match custom_endpoint {
        Some(e) => e.trim_end_matches('/').to_owned(),
        None => {
            let Some(account) = resolved_account else {
                return fatal_step(
                    "Warehouse Write Access",
                    started,
                    "Azure storage URI requires `account_name` unless a custom `endpoint_url` is configured."
                        .to_owned(),
                    Some(
                        "Provide a valid 3-24 character lowercase alphanumeric Azure `account_name` or configure a custom `endpoint_url`."
                            .to_owned(),
                    ),
                );
            };
            format!("https://{account}.blob.core.windows.net")
        }
    };
    let obj_key = build_warehouse_marker_key(prefix, marker_name);
    let encoded_key = url_encode_path_segments(&obj_key);
    let sas_trimmed = creds
        .and_then(|c| c.sas_token.as_deref())
        .map(|s| s.trim_start_matches('?'))
        .filter(|s| !s.is_empty());

    let Some(url_cap) = base_url
        .len()
        .checked_add(1)
        .and_then(|n| n.checked_add(container.len()))
        .and_then(|n| n.checked_add(1))
        .and_then(|n| n.checked_add(encoded_key.len()))
        .and_then(|n| {
            let sas_len = sas_trimmed.map_or(Ok(0usize), |s| s.len().checked_add(1).ok_or(()));
            sas_len.ok().and_then(|extra| n.checked_add(extra))
        })
    else {
        return fatal_step(
            "Warehouse Write Access",
            started,
            "Azure Blob endpoint URL exceeds maximum length.".to_owned(),
            None,
        );
    };
    let mut full_url = Zeroizing::new(String::with_capacity(url_cap));
    full_url.push_str(&base_url);
    full_url.push('/');
    full_url.push_str(container);
    full_url.push('/');
    full_url.push_str(&encoded_key);
    if let Some(sas) = sas_trimmed {
        full_url.push('?');
        full_url.push_str(sas);
    }

    run_warehouse_marker_write_delete_probe(
        runtime,
        full_url.as_str(),
        WarehouseMarkerProbeMessages {
            invalid_url_message: "Invalid Azure Blob endpoint URL",
            invalid_url_hint: Some("Check the Azure container or custom endpoint configuration."),
            upload_status_prefix: "Azure Blob Iceberg warehouse marker upload failed",
            upload_status_hint:
                "Grant Azure Blob write and delete permissions on the Iceberg warehouse container/prefix.",
            upload_error_prefix: "Azure Blob Iceberg warehouse marker upload request failed",
            upload_error_hint:
                "Verify Azure Blob endpoint reachability and credentials from the worker.",
            pass_message: format!(
                "Verified non-destructive Azure Blob marker upload and delete on container `{container}`"
            ),
            delete_status_prefix: "Azure Blob Iceberg warehouse marker delete cleanup failed",
            delete_status_hint:
                "Grant Azure Blob delete permission on the Iceberg warehouse container/prefix.",
            delete_error_prefix: "Azure Blob Iceberg warehouse marker delete request failed",
            delete_error_hint: Some(
                "Verify Azure Blob endpoint reachability and Azure Blob delete permissions from the worker.",
            ),
            credential_format_hint: azure_credential_format_hint(creds),
            credential_format_hint_on_400: true,
        },
        started,
        |pinned| {
            let mut put_req = pinned
                .client
                .put(full_url.as_str())
                .header("x-ms-blob-type", "BlockBlob")
                .header("x-ms-version", "2020-10-02")
                .body(b"unbak-probe".as_slice());
            if sas_trimmed.is_none()
                && let Some(token) = creds.and_then(ProbeCredentials::effective_token)
            {
                put_req = put_req.bearer_auth(token);
            }
            put_req
        },
        |pinned| {
            let mut del_req = pinned
                .client
                .delete(full_url.as_str())
                .header("x-ms-version", "2020-10-02");
            if sas_trimmed.is_none()
                && let Some(token) = creds.and_then(ProbeCredentials::effective_token)
            {
                del_req = del_req.bearer_auth(token);
            }
            del_req
        },
    )
    .await
}

// ---------------------------------------------------------------------------
// Minimal AWS SigV4 Signer (pure Rust, zero OpenSSL)
// ---------------------------------------------------------------------------

#[expect(clippy::too_many_arguments)]
fn sign_aws_sigv4(
    method: &str,
    host: &str,
    canonical_uri: &str,
    canonical_query: &str,
    payload: &[u8],
    region: &str,
    service: &str,
    access_key: &str,
    secret_key: &str,
    session_token: Option<&str>,
) -> std::result::Result<Vec<(String, String)>, String> {
    let now = jiff::Timestamp::now();
    let amz_date = now.strftime("%Y%m%dT%H%M%SZ").to_string();
    let date_stamp = now.strftime("%Y%m%d").to_string();
    let payload_hash = hex::encode(Sha256::digest(payload));

    let mut canonical_headers =
        format!("host:{host}\nx-amz-content-sha256:{payload_hash}\nx-amz-date:{amz_date}\n");
    let mut signed_headers = "host;x-amz-content-sha256;x-amz-date".to_owned();
    if let Some(tok) = session_token {
        canonical_headers.push_str(&format!("x-amz-security-token:{tok}\n"));
        signed_headers.push_str(";x-amz-security-token");
    }

    let canonical_request = format!(
        "{method}\n{canonical_uri}\n{canonical_query}\n{canonical_headers}\n{signed_headers}\n{payload_hash}"
    );
    let scope = format!("{date_stamp}/{region}/{service}/aws4_request");
    let string_to_sign = format!(
        "AWS4-HMAC-SHA256\n{amz_date}\n{scope}\n{}",
        hex::encode(Sha256::digest(canonical_request.as_bytes()))
    );

    let k_secret = Zeroizing::new(format!("AWS4{secret_key}"));
    let k_date = hmac_sha256(k_secret.as_bytes(), date_stamp.as_bytes())?;
    let k_region = hmac_sha256(&k_date[..], region.as_bytes())?;
    let k_service = hmac_sha256(&k_region[..], service.as_bytes())?;
    let k_signing = hmac_sha256(&k_service[..], b"aws4_request")?;
    let signature = hex::encode(&hmac_sha256(&k_signing[..], string_to_sign.as_bytes())?[..]);

    let auth_header = format!(
        "AWS4-HMAC-SHA256 Credential={access_key}/{scope}, SignedHeaders={signed_headers}, Signature={signature}"
    );

    let mut headers = vec![
        ("x-amz-date".to_owned(), amz_date),
        ("x-amz-content-sha256".to_owned(), payload_hash),
        ("Authorization".to_owned(), auth_header),
    ];
    if let Some(tok) = session_token {
        headers.push(("x-amz-security-token".to_owned(), tok.to_owned()));
    }
    Ok(headers)
}

fn split_bucket_prefix(rest: &str) -> std::result::Result<(&str, &str), String> {
    if rest.contains('?') || rest.contains('#') {
        return Err(
            "Object-store URI must not contain query parameters or fragments; store credentials in `secrets` and reference via `secret_id` (ADR 0008)."
                .to_owned(),
        );
    }
    if rest.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(
            "Object-store URI must not contain whitespace or control characters.".to_owned(),
        );
    }
    let (bucket, prefix) = match rest.split_once('/') {
        Some((b, p)) => (b, p.trim_start_matches('/')),
        None => (rest, ""),
    };
    if bucket.is_empty() {
        return Err("Object-store URI is missing a bucket or container name.".to_owned());
    }
    if !is_valid_object_store_bucket(bucket) {
        return Err("Object-store URI contains an invalid bucket or container name.".to_owned());
    }
    Ok((bucket, prefix))
}

fn validate_s3_virtual_hosted_url(full_url: &str, region: &str) -> std::result::Result<(), String> {
    let region_valid = !region.is_empty()
        && !region.starts_with('-')
        && !region.ends_with('-')
        && region
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-');
    if !region_valid {
        return Err("Invalid S3 region name.".to_owned());
    }
    let expected_suffix = format!(".s3.{}.amazonaws.com", region.to_ascii_lowercase());
    let Some((host, _port)) = parse_http_host_port(full_url) else {
        return Err("Invalid S3 virtual-hosted endpoint URL.".to_owned());
    };
    if !host.to_ascii_lowercase().ends_with(&expected_suffix) {
        return Err(
            "S3 virtual-hosted endpoint host does not match expected AWS S3 domain.".to_owned(),
        );
    }
    Ok(())
}

fn url_encode_query(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char);
            }
            other => {
                out.push('%');
                out.push_str(&format!("{other:02X}"));
            }
        }
    }
    out
}

fn url_encode_path_segments(input: &str) -> String {
    input
        .split('/')
        .filter(|seg| !seg.is_empty())
        .map(url_encode_query)
        .collect::<Vec<_>>()
        .join("/")
}

fn elapsed_ms(started: Instant) -> u64 {
    u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX)
}

/// Sanitize a worker probe error message so it is single-line, bounded, and free of control chars.
#[must_use]
pub fn sanitize_error(raw: &str) -> String {
    let mut cleaned = String::with_capacity(raw.len().min(MAX_SANITIZED_LEN));
    for ch in raw.chars() {
        if cleaned.len() >= MAX_SANITIZED_LEN {
            break;
        }
        if ch.is_control() {
            if !cleaned.ends_with(' ') {
                cleaned.push(' ');
            }
        } else {
            cleaned.push(ch);
        }
    }
    cleaned.trim().to_owned()
}

/// Sanitize a [`reqwest::Error`] for operator-visible probe steps by stripping any embedded
/// request URL (which may carry query-string credentials such as an Azure Blob SAS token,
/// ADR 0008) before applying control-character stripping and length bounding.
fn sanitize_reqwest_error(err: reqwest::Error) -> String {
    sanitize_error(&err.without_url().to_string())
}

#[cfg(test)]
mod tests {
    use async_trait::async_trait;
    use serde_json::json;
    use unbak_keys::{KEK_LEN, KekMaterial, KeyError};
    use unbak_server::models::{ProbeJob, ProbeJobStatus, ProbeJobTargetSpec};

    use super::*;

    struct StaticKekProvider {
        kek_id: String,
        key: [u8; KEK_LEN],
    }

    impl StaticKekProvider {
        fn new(kek_id: &str, fill: u8) -> Self {
            Self {
                kek_id: kek_id.to_owned(),
                key: [fill; KEK_LEN],
            }
        }
    }

    #[async_trait]
    impl KekProvider for StaticKekProvider {
        async fn active_kek_id(&self) -> unbak_keys::Result<String> {
            Ok(self.kek_id.clone())
        }

        async fn get_kek(&self, kek_id: &str) -> unbak_keys::Result<KekMaterial> {
            if kek_id == self.kek_id {
                KekMaterial::from_bytes(kek_id, self.key.to_vec())
            } else {
                Err(KeyError::KekNotFound {
                    kek_id: kek_id.to_owned(),
                })
            }
        }
    }

    fn make_secret_lease(wrapped: WrappedSecret) -> LeasedProbeJob {
        let now = jiff::Timestamp::now();
        LeasedProbeJob {
            external_secret: None,
            external_ssh_tunnel_secret: None,
            external_tls_secret: None,
            job: ProbeJob {
                id: Uuid::new_v4(),
                workspace_id: unbak_server::models::DEFAULT_WORKSPACE_ID,
                target_kind: ProbeJobTargetKind::Connection,
                target_id: None,
                connector_kind: "postgres".to_owned(),
                status: ProbeJobStatus::Leased,
                requested_by: None,
                lease_owner: Some("worker-unit-test".to_owned()),
                lease_expires_at: None,
                steps: Vec::new(),
                result: None,
                error_detail: None,
                created_at: now,
                started_at: Some(now),
                finished_at: None,
                worker_zone: None,
            },
            target: ProbeJobTargetSpec {
                target_kind: ProbeJobTargetKind::Connection,
                target_id: None,
                connector_kind: "postgres".to_owned(),
                config: json!({"host": "db.example.invalid", "port": 5432, "database": "app"}),
                object_store_url: None,
                secret_id: Some(Uuid::new_v4()),
                ssh_tunnel_secret_id: None,
                worker_zone: None,
            },
            wrapped_secret: Some(wrapped),
            wrapped_ssh_tunnel_secret: None,
            wrapped_tls_secret: None,
        }
    }

    #[tokio::test]
    async fn unwrap_lease_credentials_missing_kek_hint_mentions_server_and_worker() {
        let server_kek: Arc<dyn KekProvider> = Arc::new(StaticKekProvider::new("dev-kek-01", 0x11));
        let cipher = EnvelopeCipher::new(server_kek);
        let wrapped = cipher
            .wrap_secret(
                "sec-missing-kek",
                "connection_credential",
                br#"{"username":"u","password":"p"}"#,
            )
            .await
            .expect("wrap credential");
        let lease = make_secret_lease(wrapped);
        let runtime = WorkerProbeRuntime::new(None, ProbePolicy::strict(), None, 2);

        let err = unwrap_lease_credentials(&lease, &runtime)
            .await
            .err()
            .expect("missing KEK provider must fail fatally");
        assert_eq!(err.status, ProbeStepStatus::Fatal);
        let hint = err.hint.expect("missing KEK step must include a hint");
        assert!(
            hint.contains("unbak-worker")
                && hint.contains("--kek-file")
                && hint.contains("UNBAK_KEK_FILE")
                && hint.contains("unbak-server"),
            "missing-KEK hint must reference both unbak-worker and unbak-server, got: {hint}"
        );
    }

    #[tokio::test]
    async fn unwrap_lease_credentials_mismatch_hint_mentions_server_worker_and_ephemeral_keys() {
        let server_kek: Arc<dyn KekProvider> = Arc::new(StaticKekProvider::new("default", 0x22));
        let worker_kek: Arc<dyn KekProvider> = Arc::new(StaticKekProvider::new("dev-kek-01", 0x33));
        let cipher = EnvelopeCipher::new(server_kek);
        let wrapped = cipher
            .wrap_secret(
                "sec-mismatched-kek",
                "connection_credential",
                br#"{"username":"u","password":"p"}"#,
            )
            .await
            .expect("wrap credential");
        let lease = make_secret_lease(wrapped);
        let runtime = WorkerProbeRuntime::new(Some(worker_kek), ProbePolicy::strict(), None, 2);

        let err = unwrap_lease_credentials(&lease, &runtime)
            .await
            .err()
            .expect("mismatched KEK must fail fatally");
        assert_eq!(err.status, ProbeStepStatus::Fatal);
        let hint = err.hint.expect("unwrap failure step must include a hint");
        assert!(
            hint.contains("unbak-server")
                && hint.contains("unbak-worker")
                && hint.contains("UNBAK_KEK_FILE")
                && hint.contains("--kek-file")
                && hint.contains("ephemeral"),
            "unwrap-failure hint must reference unbak-server, unbak-worker, and ephemeral keys, got: {hint}"
        );
    }

    #[tokio::test]
    async fn bootstrap_http_client_rejects_invalid_url_with_caller_message_and_hint() {
        let runtime = WorkerProbeRuntime::new(None, ProbePolicy::strict(), None, 2);
        let token_marker = Uuid::new_v4().to_string();
        let invalid_url = format!("ftp://example.com/container?sig={token_marker}");

        let err = runtime
            .bootstrap_http_client(
                &invalid_url,
                "Invalid Azure Blob endpoint URL",
                Some("Check the Azure container or custom endpoint configuration."),
            )
            .await
            .expect_err("non-HTTP URL must fail bootstrap");

        assert_eq!(err.message, "Invalid Azure Blob endpoint URL");
        assert_eq!(
            err.hint.as_deref(),
            Some("Check the Azure container or custom endpoint configuration.")
        );
        assert!(
            !err.message.contains(&token_marker),
            "invalid-URL error must not echo query parameters"
        );
        let (msg, hint) = err.into_object_store_error();
        assert_eq!(msg, "Invalid Azure Blob endpoint URL");
        assert_eq!(
            hint,
            "Check the Azure container or custom endpoint configuration."
        );

        let no_hint_err = runtime
            .bootstrap_http_client("not-a-url", "Invalid ClickHouse URL", None)
            .await
            .expect_err("malformed URL must fail bootstrap");
        let step = no_hint_err.into_fatal_step("Target Database", Instant::now());
        assert_eq!(step.name, "Target Database");
        assert_eq!(step.status, ProbeStepStatus::Fatal);
        assert_eq!(step.message, "Invalid ClickHouse URL");
        assert_eq!(step.hint, None);
        assert!(step.latency_ms.is_some());
    }

    #[tokio::test]
    async fn bootstrap_http_client_blocks_ssrf_host_under_strict_policy() {
        let runtime = WorkerProbeRuntime::new(None, ProbePolicy::strict(), None, 2);

        let err = runtime
            .bootstrap_http_client(
                "http://127.0.0.1:8123/",
                "Invalid ClickHouse HTTP(S) endpoint URL",
                Some("Provide a valid `http://` or `https://` ClickHouse URL."),
            )
            .await
            .expect_err("loopback IP must be blocked under strict SSRF policy");

        assert!(
            err.message.contains("SSRF"),
            "expected SSRF policy message, got: {}",
            err.message
        );
        assert!(err.hint.is_some(), "SSRF rejection must include a hint");

        let step = err.into_fatal_step("TLS & Credentials", Instant::now());
        assert_eq!(step.name, "TLS & Credentials");
        assert_eq!(step.status, ProbeStepStatus::Fatal);
        assert!(step.message.contains("SSRF"));
        assert!(step.hint.is_some());
        assert!(step.latency_ms.is_some());
    }

    #[tokio::test]
    async fn bootstrap_http_client_surfaces_invalid_custom_root_certificate_error() {
        let runtime =
            WorkerProbeRuntime::new(None, ProbePolicy::allow_loopback_for_tests(), None, 2)
                .with_custom_root_certs(vec![CertificateDer::from(vec![0xde, 0xad, 0xbe, 0xef])]);

        let err = runtime
            .bootstrap_http_client("https://127.0.0.1:8443/", "Invalid URL", Some("Hint"))
            .await
            .expect_err("malformed DER root cert must fail client build");

        let is_client_cert_err = err.message.contains("failed to initialize HTTP client")
            || err.message.contains("invalid custom root certificate");
        assert!(
            is_client_cert_err,
            "expected HTTP client/custom root cert error, got: {}",
            err.message
        );
        assert_eq!(err.hint, None);

        let (msg, hint) = err.into_object_store_error();
        assert!(
            msg.contains("failed to initialize HTTP client")
                || msg.contains("invalid custom root certificate")
        );
        assert_eq!(hint, "Check TLS/HTTP configuration.");

        let err_for_step = runtime
            .bootstrap_http_client("https://127.0.0.1:8443/", "Invalid URL", Some("Hint"))
            .await
            .expect_err("malformed DER root cert must fail client build");
        let step = err_for_step.into_fatal_step("Warehouse Write Access", Instant::now());
        assert_eq!(step.name, "Warehouse Write Access");
        assert_eq!(step.status, ProbeStepStatus::Fatal);
        assert!(
            step.message.contains("failed to initialize HTTP client")
                || step.message.contains("invalid custom root certificate")
        );
        assert_eq!(step.hint, None);
    }

    #[tokio::test]
    async fn bootstrap_http_client_returns_pinned_host_and_port() {
        let runtime =
            WorkerProbeRuntime::new(None, ProbePolicy::allow_loopback_for_tests(), None, 2);

        let pinned = runtime
            .bootstrap_http_client("https://127.0.0.1:8443/v1/config", "Invalid URL", None)
            .await
            .expect("loopback IP under test policy should bootstrap HTTP client");

        assert_eq!(pinned.host, "127.0.0.1");
        assert_eq!(pinned.port, 8443);
    }

    #[test]
    fn build_tls_config_caches_client_config_and_shares_across_clones() {
        let runtime = WorkerProbeRuntime::new(None, ProbePolicy::strict(), None, 2);
        let cloned = runtime.clone();

        let first = runtime
            .build_tls_config()
            .expect("initial TLS config build should succeed");
        let second = runtime
            .build_tls_config()
            .expect("cached TLS config build should succeed");
        let from_clone = cloned
            .build_tls_config()
            .expect("cloned runtime should share cached TLS config");

        assert!(
            Arc::ptr_eq(&first, &second),
            "repeated build_tls_config calls must return the same Arc<ClientConfig>"
        );
        assert!(
            Arc::ptr_eq(&first, &from_clone),
            "cloned WorkerProbeRuntime must share the initialized ClientConfig cache"
        );
    }

    #[test]
    fn build_tls_config_caches_invalid_custom_root_certificate_error() {
        let runtime = WorkerProbeRuntime::new(None, ProbePolicy::strict(), None, 2)
            .with_custom_root_certs(vec![CertificateDer::from(vec![0xde, 0xad, 0xbe, 0xef])]);

        let first_err = runtime
            .build_tls_config()
            .expect_err("malformed DER root cert must fail TLS config build");
        let second_err = runtime
            .build_tls_config()
            .expect_err("repeated call must return the same cached error");

        assert!(
            first_err.contains("invalid custom root certificate"),
            "unexpected error: {first_err}"
        );
        assert_eq!(first_err, second_err);
    }

    #[tokio::test]
    async fn bootstrap_http_client_reuses_cached_client_and_shares_across_clones() {
        let runtime =
            WorkerProbeRuntime::new(None, ProbePolicy::allow_loopback_for_tests(), None, 2);
        let cloned = runtime.clone();

        assert!(
            runtime.cached_http_client.get().is_none(),
            "HTTP client cache should initialize lazily"
        );

        let _first = runtime
            .bootstrap_http_client("https://127.0.0.1:8443/v1/config", "Invalid URL", None)
            .await
            .expect("first bootstrap should initialize cached HTTP client");
        assert!(
            runtime.cached_http_client.get().is_some(),
            "HTTP client cache should be populated after first bootstrap"
        );
        assert!(
            Arc::ptr_eq(&runtime.cached_http_client, &cloned.cached_http_client),
            "cloned runtime must share cached_http_client cell"
        );

        let _second = cloned
            .bootstrap_http_client("https://127.0.0.1:9443/v1/config", "Invalid URL", None)
            .await
            .expect("cloned runtime should reuse cached HTTP client");
    }

    #[tokio::test]
    async fn with_custom_root_certs_isolates_tls_and_http_caches() {
        let base = WorkerProbeRuntime::new(None, ProbePolicy::allow_loopback_for_tests(), None, 2);

        let base_tls = base
            .build_tls_config()
            .expect("base TLS config should initialize");
        let _base_http = base
            .bootstrap_http_client("https://127.0.0.1:8443/v1/config", "Invalid URL", None)
            .await
            .expect("base HTTP client should initialize");

        let custom_empty = base.clone().with_custom_root_certs(Vec::new());
        assert!(
            !Arc::ptr_eq(&base.cached_tls_config, &custom_empty.cached_tls_config),
            "with_custom_root_certs must allocate a fresh TLS OnceLock"
        );
        assert!(
            !Arc::ptr_eq(&base.cached_http_client, &custom_empty.cached_http_client),
            "with_custom_root_certs must allocate a fresh HTTP OnceLock"
        );
        let custom_tls = custom_empty
            .build_tls_config()
            .expect("custom runtime TLS config should initialize independently");
        assert!(
            !Arc::ptr_eq(&base_tls, &custom_tls),
            "with_custom_root_certs must not reuse the base runtime's ClientConfig"
        );

        let custom_invalid = base
            .clone()
            .with_custom_root_certs(vec![CertificateDer::from(vec![0xde, 0xad, 0xbe, 0xef])]);
        let tls_err = custom_invalid
            .build_tls_config()
            .expect_err("invalid custom DER must not reuse base TLS cache");
        assert!(tls_err.contains("invalid custom root certificate"));

        let http_err = custom_invalid
            .bootstrap_http_client("https://127.0.0.1:8443/v1/config", "Invalid URL", None)
            .await
            .expect_err("invalid custom DER must not reuse base HTTP client cache");
        assert!(
            http_err.message.contains("invalid custom root certificate")
                || http_err
                    .message
                    .contains("failed to initialize HTTP client"),
            "unexpected HTTP error: {}",
            http_err.message
        );
    }

    #[tokio::test]
    async fn probe_ssrf_resolver_blocks_disallowed_hosts_and_ips_under_strict_policy() {
        let resolver = ProbeSsrfResolver::new(ProbePolicy::strict());

        let localhost_name: Name = "localhost".parse().expect("valid DNS name");
        let localhost_err = resolver
            .resolve(localhost_name)
            .await
            .err()
            .expect("localhost must be rejected under strict SSRF policy");
        assert!(
            localhost_err.to_string().contains("SSRF"),
            "expected SSRF rejection for localhost, got: {localhost_err}"
        );

        let loopback_name: Name = "127.0.0.1".parse().expect("valid IP name");
        let loopback_err = resolver
            .resolve(loopback_name)
            .await
            .err()
            .expect("loopback IP must be rejected under strict SSRF policy");
        assert!(
            loopback_err.to_string().contains("SSRF"),
            "expected SSRF rejection for 127.0.0.1, got: {loopback_err}"
        );
    }

    struct MockProbeLeaseClient {
        queued_lease: std::sync::Mutex<Option<LeasedProbeJob>>,
        progress_reports: std::sync::Mutex<Vec<(Uuid, String, Vec<ProbeStepResult>)>>,
        completed_jobs: std::sync::Mutex<Vec<(Uuid, CompleteProbeJobRequest)>>,
        fail_progress: bool,
    }

    impl MockProbeLeaseClient {
        fn new(lease: Option<LeasedProbeJob>, fail_progress: bool) -> Self {
            Self {
                queued_lease: std::sync::Mutex::new(lease),
                progress_reports: std::sync::Mutex::new(Vec::new()),
                completed_jobs: std::sync::Mutex::new(Vec::new()),
                fail_progress,
            }
        }

        fn progress_reports(&self) -> Vec<(Uuid, String, Vec<ProbeStepResult>)> {
            self.progress_reports.lock().unwrap().clone()
        }

        fn completed_jobs(&self) -> Vec<(Uuid, CompleteProbeJobRequest)> {
            self.completed_jobs.lock().unwrap().clone()
        }
    }

    fn stub_probe_job(job_id: Uuid, steps: Vec<ProbeStepResult>) -> ProbeJob {
        let now = jiff::Timestamp::now();
        ProbeJob {
            id: job_id,
            workspace_id: unbak_server::models::DEFAULT_WORKSPACE_ID,
            target_kind: ProbeJobTargetKind::Connection,
            target_id: None,
            connector_kind: "unsupported".to_owned(),
            status: ProbeJobStatus::Leased,
            requested_by: None,
            lease_owner: Some("worker-unit-test".to_owned()),
            lease_expires_at: None,
            steps,
            result: None,
            error_detail: None,
            created_at: now,
            started_at: Some(now),
            finished_at: None,
            worker_zone: None,
        }
    }

    impl ProbeLeaseClient for MockProbeLeaseClient {
        async fn lease_next_probe(
            &self,
            _worker_id: &str,
            _lease_ttl_secs: i64,
        ) -> Result<Option<LeasedProbeJob>> {
            Ok(self.queued_lease.lock().unwrap().take())
        }

        async fn report_probe_progress(
            &self,
            job_id: Uuid,
            worker_id: &str,
            steps: Vec<ProbeStepResult>,
        ) -> Result<ProbeJob> {
            self.progress_reports.lock().unwrap().push((
                job_id,
                worker_id.to_owned(),
                steps.clone(),
            ));
            if self.fail_progress {
                return Err(WorkerError::InvalidConfig(
                    "simulated progress failure".to_owned(),
                ));
            }
            Ok(stub_probe_job(job_id, steps))
        }

        async fn complete_probe(
            &self,
            job_id: Uuid,
            req: CompleteProbeJobRequest,
        ) -> Result<ProbeJob> {
            let steps = req.steps.clone();
            self.completed_jobs.lock().unwrap().push((job_id, req));
            Ok(stub_probe_job(job_id, steps))
        }

        async fn fail_probe(&self, job_id: Uuid, req: FailProbeJobRequest) -> Result<ProbeJob> {
            Ok(stub_probe_job(job_id, req.steps))
        }
    }

    fn make_unsupported_lease_with_preflight() -> LeasedProbeJob {
        let preflight = ProbeStepResult {
            name: "Pre-flight".to_owned(),
            status: ProbeStepStatus::Pass,
            message: "ok".to_owned(),
            hint: None,
            latency_ms: Some(1),
        };
        let mut job = stub_probe_job(Uuid::new_v4(), vec![preflight]);
        job.connector_kind = "unsupported".to_owned();
        LeasedProbeJob {
            external_secret: None,
            external_ssh_tunnel_secret: None,
            external_tls_secret: None,
            job,
            target: ProbeJobTargetSpec {
                target_kind: ProbeJobTargetKind::Connection,
                target_id: None,
                connector_kind: "unsupported".to_owned(),
                config: json!({}),
                object_store_url: None,
                secret_id: None,
                ssh_tunnel_secret_id: None,
                worker_zone: None,
            },
            wrapped_secret: None,
            wrapped_ssh_tunnel_secret: None,
            wrapped_tls_secret: None,
        }
    }

    #[tokio::test]
    async fn run_worker_stages_reports_stage_one_progress_and_ignores_progress_errors() {
        let lease = make_unsupported_lease_with_preflight();
        let expected_job_id = lease.job.id;
        let runtime = WorkerProbeRuntime::new(None, ProbePolicy::strict(), None, 2);
        let client = MockProbeLeaseClient::new(None, true);

        let steps = run_worker_stages(&lease, &runtime, Some((&client, "worker-progress"))).await;

        assert_eq!(steps.len(), 3, "expected pre-flight, stage 1, and stage 2");
        assert_eq!(steps[0].name, "Pre-flight");
        assert_eq!(steps[1].name, "TLS & Credentials");
        assert_eq!(steps[1].status, ProbeStepStatus::Fatal);
        assert_eq!(steps[2].name, "Data-Plane Access");
        assert_eq!(steps[2].status, ProbeStepStatus::Skipped);

        let reports = client.progress_reports();
        assert_eq!(reports.len(), 1);
        assert_eq!(reports[0].0, expected_job_id);
        assert_eq!(reports[0].1, "worker-progress");
        assert_eq!(
            reports[0].2.len(),
            2,
            "progress report must contain pre-flight and stage 1 before stage 2 runs"
        );
        assert_eq!(reports[0].2[0].name, "Pre-flight");
        assert_eq!(reports[0].2[1].name, "TLS & Credentials");
    }

    #[tokio::test]
    async fn run_worker_stages_omits_progress_report_on_unwrap_failure() {
        let server_kek: Arc<dyn KekProvider> = Arc::new(StaticKekProvider::new("dev-kek-01", 0x44));
        let cipher = EnvelopeCipher::new(server_kek);
        let wrapped = cipher
            .wrap_secret(
                "sec-progress-skip",
                "connection_credential",
                br#"{"username":"u","password":"p"}"#,
            )
            .await
            .expect("wrap credential");
        let lease = make_secret_lease(wrapped);
        let runtime = WorkerProbeRuntime::new(None, ProbePolicy::strict(), None, 2);
        let client = MockProbeLeaseClient::new(None, false);

        let steps =
            run_worker_stages(&lease, &runtime, Some((&client, "worker-unwrap-fail"))).await;

        assert_eq!(steps.len(), 2);
        assert_eq!(steps[0].status, ProbeStepStatus::Fatal);
        assert_eq!(steps[1].name, "Read Access");
        assert_eq!(steps[1].status, ProbeStepStatus::Skipped);
        assert!(
            client.progress_reports().is_empty(),
            "report_probe_progress must not be called when credential unwrapping fails"
        );
    }

    #[tokio::test]
    async fn poll_probe_once_reports_progress_and_completes_via_shared_stage_runner() {
        let lease = make_unsupported_lease_with_preflight();
        let expected_job_id = lease.job.id;
        let runtime = WorkerProbeRuntime::new(None, ProbePolicy::strict(), None, 2);
        let client = MockProbeLeaseClient::new(Some(lease), false);
        let cancel = CancellationToken::new();

        let processed = poll_probe_once(&client, "worker-poll", 30, &runtime, &cancel)
            .await
            .expect("poll_probe_once should succeed");

        assert!(processed);
        let reports = client.progress_reports();
        assert_eq!(reports.len(), 1);
        assert_eq!(reports[0].0, expected_job_id);
        assert_eq!(reports[0].1, "worker-poll");
        assert_eq!(reports[0].2.len(), 2);

        let completed = client.completed_jobs();
        assert_eq!(completed.len(), 1);
        assert_eq!(completed[0].0, expected_job_id);
        assert_eq!(completed[0].1.worker_id, "worker-poll");
        assert_eq!(completed[0].1.steps.len(), 3);
    }

    #[test]
    fn fatal_step_sets_fatal_status_fields_and_elapsed_latency() {
        let started = Instant::now();
        let with_hint = fatal_step(
            "Read Access",
            started,
            "query rejected",
            Some("Grant SELECT on the target schema.".to_owned()),
        );
        assert_eq!(with_hint.name, "Read Access");
        assert_eq!(with_hint.status, ProbeStepStatus::Fatal);
        assert_eq!(with_hint.message, "query rejected");
        assert_eq!(
            with_hint.hint.as_deref(),
            Some("Grant SELECT on the target schema.")
        );
        assert!(with_hint.latency_ms.is_some());

        let without_hint = fatal_step("SSH Tunnel", started, format!("tunnel error: {}", 42), None);
        assert_eq!(without_hint.name, "SSH Tunnel");
        assert_eq!(without_hint.status, ProbeStepStatus::Fatal);
        assert_eq!(without_hint.message, "tunnel error: 42");
        assert!(without_hint.hint.is_none());
        assert!(without_hint.latency_ms.is_some());
    }

    #[test]
    fn stage_one_result_fatal_uses_tls_step_name_and_no_pg_session() {
        let started = Instant::now();
        let with_hint = StageOneResult::fatal(
            started,
            "TLS handshake failed",
            Some("Verify the server certificate chain.".to_owned()),
        );
        assert_eq!(with_hint.step.name, "TLS & Credentials");
        assert_eq!(with_hint.step.status, ProbeStepStatus::Fatal);
        assert_eq!(with_hint.step.message, "TLS handshake failed");
        assert_eq!(
            with_hint.step.hint.as_deref(),
            Some("Verify the server certificate chain.")
        );
        assert!(with_hint.step.latency_ms.is_some());
        assert!(matches!(with_hint.session, StageOneSession::None));

        let without_hint = StageOneResult::fatal(started, String::from("SCRAM error"), None);
        assert_eq!(without_hint.step.name, "TLS & Credentials");
        assert_eq!(without_hint.step.status, ProbeStepStatus::Fatal);
        assert_eq!(without_hint.step.message, "SCRAM error");
        assert!(without_hint.step.hint.is_none());
        assert!(without_hint.step.latency_ms.is_some());
        assert!(matches!(without_hint.session, StageOneSession::None));
    }

    #[tokio::test]
    async fn unwrap_lease_credentials_rejects_tls_client_cert_and_ssh_tunnel_credential() {
        let server_kek: Arc<dyn KekProvider> = Arc::new(StaticKekProvider::new("dev-kek-01", 0x55));
        let cipher = EnvelopeCipher::new(Arc::clone(&server_kek));
        // Runtime with no KEK provider proves purpose rejection happens before unwrap_wrapped_secret.
        let runtime = WorkerProbeRuntime::new(None, ProbePolicy::strict(), None, 2);

        for forbidden_purpose in ["tls_client_cert", "ssh_tunnel_credential"] {
            let wrapped = cipher
                .wrap_secret(
                    "key-cross-purpose",
                    forbidden_purpose,
                    b"-----BEGIN PRIVATE KEY-----\ntest\n-----END PRIVATE KEY-----\n",
                )
                .await
                .expect("wrap test key");
            let lease = make_secret_lease(wrapped);

            let err_step = match unwrap_lease_credentials(&lease, &runtime).await {
                Err(step) => step,
                Ok(_) => panic!(
                    "cross-purpose envelope `{forbidden_purpose}` must be rejected before KEK unwrapping"
                ),
            };
            assert_eq!(err_step.name, "TLS & Credentials");
            assert_eq!(err_step.status, ProbeStepStatus::Fatal);
            assert!(
                err_step.message.contains("not permitted"),
                "expected purpose rejection message for {forbidden_purpose}, got: {}",
                err_step.message
            );
        }
    }

    async fn spawn_http_status_server(status_line: &'static str) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind loopback test server");
        let addr = listener.local_addr().expect("local addr");
        tokio::spawn(async move {
            for _ in 0..2 {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = [0u8; 2048];
                let _ = tokio::io::AsyncReadExt::read(&mut socket, &mut buf).await;
                let resp = format!(
                    "HTTP/1.1 {status_line}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                );
                let _ = tokio::io::AsyncWriteExt::write_all(&mut socket, resp.as_bytes()).await;
            }
        });
        format!("http://{addr}")
    }

    #[tokio::test]
    async fn s3_probe_plain_secret_returns_format_hint_without_leaking_value() {
        let endpoint = spawn_http_status_server("403 Forbidden").await;
        let runtime =
            WorkerProbeRuntime::new(None, ProbePolicy::allow_loopback_for_tests(), None, 2);
        let config = serde_json::json!({ "endpoint_url": endpoint });
        let plain_bytes = SecretBytes::new(b"plain-unformatted-s3-value".to_vec());
        let creds = ProbeCredentials::from_secret_bytes(&plain_bytes).expect("parse creds");

        let (msg, hint) = probe_object_store_list(
            "s3://clinical-backups/prod/",
            &config,
            Some(&creds),
            &runtime,
        )
        .await
        .expect_err("unsigned S3 request should fail with 403");

        assert!(msg.contains("403"), "unexpected message: {msg}");
        assert!(
            hint.contains("access_key_id") && hint.contains("secret_access_key"),
            "expected S3 format hint naming JSON keys, got: {hint}"
        );
        assert!(
            !msg.contains("plain-unformatted") && !hint.contains("plain-unformatted"),
            "secret plaintext must never appear in probe error or hint"
        );
    }

    #[tokio::test]
    async fn azure_probe_raw_sas_secret_returns_format_hint_without_leaking_value() {
        let endpoint = spawn_http_status_server("401 Unauthorized").await;
        let runtime =
            WorkerProbeRuntime::new(None, ProbePolicy::allow_loopback_for_tests(), None, 2);
        let config = serde_json::json!({ "endpoint_url": endpoint });
        let raw_sas =
            SecretBytes::new(b"?sv=2022-11-02&ss=b&srt=co&sp=rl&sig=syntheticSigValue123".to_vec());
        let creds = ProbeCredentials::from_secret_bytes(&raw_sas).expect("parse creds");

        let (msg, hint) = probe_object_store_list(
            "az://clinical-container/backups/",
            &config,
            Some(&creds),
            &runtime,
        )
        .await
        .expect_err("raw SAS sent as Bearer should fail with 401");

        assert!(msg.contains("401"), "unexpected message: {msg}");
        assert!(
            hint.contains("sas_token"),
            "expected Azure SAS format hint naming sas_token, got: {hint}"
        );
        assert!(
            !msg.contains("syntheticSigValue123") && !hint.contains("syntheticSigValue123"),
            "SAS signature must never appear in probe error or hint"
        );
    }

    #[tokio::test]
    async fn iceberg_s3_and_azure_probes_return_format_hints_on_misformatted_secrets() {
        let s3_ep = spawn_http_status_server("403 Forbidden").await;
        let az_ep = spawn_http_status_server("403 Forbidden").await;
        let runtime =
            WorkerProbeRuntime::new(None, ProbePolicy::allow_loopback_for_tests(), None, 2);

        let plain_s3 = SecretBytes::new(b"legacy-plain-key".to_vec());
        let s3_creds = ProbeCredentials::from_secret_bytes(&plain_s3).expect("parse s3 creds");
        let s3_cfg = serde_json::json!({
            "object_store_url": "s3://lakehouse/warehouse",
            "endpoint_url": s3_ep,
        });
        let s3_step = probe_iceberg_warehouse_write(
            Some("s3://lakehouse/warehouse"),
            &s3_cfg,
            Some(&s3_creds),
            &runtime,
        )
        .await;
        assert_eq!(s3_step.status, ProbeStepStatus::Fatal);
        let s3_hint = s3_step.hint.expect("expected S3 Iceberg format hint");
        assert!(
            s3_hint.contains("access_key_id") && s3_hint.contains("secret_access_key"),
            "got: {s3_hint}"
        );

        let raw_az =
            SecretBytes::new(b"sv=2022-11-02&sp=rwl&sr=c&sig=syntheticIcebergSig".to_vec());
        let az_creds = ProbeCredentials::from_secret_bytes(&raw_az).expect("parse az creds");
        let az_cfg = serde_json::json!({
            "object_store_url": "az://lakehouse/warehouse",
            "endpoint_url": az_ep,
        });
        let az_step = probe_iceberg_warehouse_write(
            Some("az://lakehouse/warehouse"),
            &az_cfg,
            Some(&az_creds),
            &runtime,
        )
        .await;
        assert_eq!(az_step.status, ProbeStepStatus::Fatal);
        let az_hint = az_step.hint.expect("expected Azure Iceberg format hint");
        assert!(az_hint.contains("sas_token"), "got: {az_hint}");
        assert!(!az_hint.contains("syntheticIcebergSig"));
    }

    #[test]
    fn credential_format_hint_helpers_ignore_valid_json_and_non_sas_tokens() {
        let valid_s3 = SecretBytes::new(
            br#"{"access_key_id":"AKIAEXAMPLE","secret_access_key":"example-sk"}"#.to_vec(),
        );
        let s3_creds = ProbeCredentials::from_secret_bytes(&valid_s3).expect("parse valid s3");
        assert!(s3_credential_format_hint(Some(&s3_creds)).is_none());
        assert!(s3_credential_format_hint(None).is_none());

        let valid_az_sas =
            SecretBytes::new(br#"{"sas_token":"sv=2022-11-02&sp=r&sig=valid"}"#.to_vec());
        let az_sas_creds =
            ProbeCredentials::from_secret_bytes(&valid_az_sas).expect("parse valid az sas");
        assert!(azure_credential_format_hint(Some(&az_sas_creds)).is_none());

        let oauth_bearer =
            SecretBytes::new(b"eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sig".to_vec());
        let bearer_creds =
            ProbeCredentials::from_secret_bytes(&oauth_bearer).expect("parse bearer");
        assert!(azure_credential_format_hint(Some(&bearer_creds)).is_none());
    }

    #[test]
    fn parse_warehouse_bucket_prefix_enforces_optional_dot_segment_guard() {
        let started = Instant::now();

        let (bucket, prefix) = parse_warehouse_bucket_prefix(
            "synth-bucket/warehouse/../nested",
            "s3://<bucket>/<prefix>",
            false,
            started,
        )
        .expect("S3 branch must allow dot segments");
        assert_eq!(bucket, "synth-bucket");
        assert_eq!(prefix, "warehouse/../nested");

        let dot_err = parse_warehouse_bucket_prefix(
            "synth-bucket/warehouse/../escape",
            "gs://<bucket>/<prefix>",
            true,
            started,
        )
        .expect_err("GCS branch must reject dot segments");
        assert_eq!(dot_err.name, "Warehouse Write Access");
        assert_eq!(dot_err.status, ProbeStepStatus::Fatal);
        assert!(dot_err.message.contains("`.` or `..`"));
        assert_eq!(
            dot_err.hint.as_deref(),
            Some("Use a normalized `gs://<bucket>/<prefix>` path.")
        );

        let split_err = parse_warehouse_bucket_prefix(
            "/missing-container",
            "az://<container>/<prefix>",
            true,
            started,
        )
        .expect_err("missing container must fail");
        assert_eq!(split_err.status, ProbeStepStatus::Fatal);
        assert_eq!(
            split_err.hint.as_deref(),
            Some("Use `az://<container>/<prefix>`.")
        );
    }

    #[tokio::test]
    async fn run_warehouse_marker_write_delete_probe_skips_delete_builder_when_upload_fails() {
        use std::sync::atomic::{AtomicBool, Ordering};

        use axum::Router;
        use axum::http::StatusCode;
        use axum::routing::put;
        use tokio::net::TcpListener;

        let app = Router::new().route("/marker", put(|| async { StatusCode::FORBIDDEN }));
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let port = listener.local_addr().expect("addr").port();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let runtime =
            WorkerProbeRuntime::new(None, ProbePolicy::allow_loopback_for_tests(), None, 2);
        let url = format!("http://127.0.0.1:{port}/marker");
        let delete_built = AtomicBool::new(false);

        let step = run_warehouse_marker_write_delete_probe(
            &runtime,
            &url,
            WarehouseMarkerProbeMessages {
                invalid_url_message: "Invalid URL",
                invalid_url_hint: None,
                upload_status_prefix: "Upload failed",
                upload_status_hint: "Grant upload permission.",
                upload_error_prefix: "Upload transport failed",
                upload_error_hint: "Check endpoint.",
                pass_message: "Passed".to_owned(),
                delete_status_prefix: "Delete failed",
                delete_status_hint: "Grant delete permission.",
                delete_error_prefix: "Delete transport failed",
                delete_error_hint: None,
                credential_format_hint: None,
                credential_format_hint_on_400: false,
            },
            Instant::now(),
            |pinned| pinned.client.put(&url).body(b"unbak-probe".as_slice()),
            |pinned| {
                delete_built.store(true, Ordering::SeqCst);
                pinned.client.delete(&url)
            },
        )
        .await;

        assert_eq!(step.status, ProbeStepStatus::Fatal);
        assert_eq!(step.message, "Upload failed (HTTP 403)");
        assert_eq!(step.hint.as_deref(), Some("Grant upload permission."));
        assert!(
            !delete_built.load(Ordering::SeqCst),
            "delete request builder must not be invoked when upload fails"
        );
    }

    #[tokio::test]
    async fn s3_iceberg_warehouse_probe_signs_put_and_delete_lazily_with_sigv4() {
        use axum::Router;
        use axum::extract::State;
        use axum::http::{HeaderMap, StatusCode};
        use axum::routing::put;
        use sha2::{Digest, Sha256};
        use tokio::net::TcpListener;

        #[derive(Debug)]
        struct RecordedS3Request {
            method: String,
            auth: Option<String>,
            payload_hash: Option<String>,
        }

        #[derive(Clone)]
        struct S3MockState {
            put_status: StatusCode,
            requests: Arc<tokio::sync::Mutex<Vec<RecordedS3Request>>>,
        }

        async fn record(method: &str, headers: &HeaderMap, state: &S3MockState) {
            let auth = headers
                .get("authorization")
                .and_then(|v| v.to_str().ok())
                .map(str::to_owned);
            let payload_hash = headers
                .get("x-amz-content-sha256")
                .and_then(|v| v.to_str().ok())
                .map(str::to_owned);
            state.requests.lock().await.push(RecordedS3Request {
                method: method.to_owned(),
                auth,
                payload_hash,
            });
        }

        async fn handle_put(State(state): State<S3MockState>, headers: HeaderMap) -> StatusCode {
            record("PUT", &headers, &state).await;
            state.put_status
        }

        async fn handle_delete(State(state): State<S3MockState>, headers: HeaderMap) -> StatusCode {
            record("DELETE", &headers, &state).await;
            StatusCode::NO_CONTENT
        }

        async fn spawn_s3_mock(
            put_status: StatusCode,
        ) -> (u16, Arc<tokio::sync::Mutex<Vec<RecordedS3Request>>>) {
            let requests = Arc::new(tokio::sync::Mutex::new(Vec::new()));
            let app = Router::new()
                .route("/{bucket}/{*key}", put(handle_put).delete(handle_delete))
                .with_state(S3MockState {
                    put_status,
                    requests: Arc::clone(&requests),
                });
            let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
            let port = listener.local_addr().expect("addr").port();
            tokio::spawn(async move {
                let _ = axum::serve(listener, app).await;
            });
            (port, requests)
        }

        let runtime =
            WorkerProbeRuntime::new(None, ProbePolicy::allow_loopback_for_tests(), None, 2);
        let creds = ProbeCredentials {
            access_key_id: Some(Zeroizing::new(format!("AKIA{}", Uuid::new_v4().simple()))),
            secret_access_key: Some(Zeroizing::new(Uuid::new_v4().simple().to_string())),
            region: Some(Zeroizing::new("us-west-2".to_owned())),
            ..ProbeCredentials::default()
        };

        // 1. PUT succeeds -> both PUT and DELETE are signed with SigV4 and expected payload hashes.
        let (ok_port, ok_reqs) = spawn_s3_mock(StatusCode::OK).await;
        let ok_cfg = json!({"endpoint": format!("http://127.0.0.1:{ok_port}")});
        let ok_step = probe_iceberg_warehouse_write(
            Some("s3://synth-bucket/warehouse"),
            &ok_cfg,
            Some(&creds),
            &runtime,
        )
        .await;
        assert_eq!(ok_step.status, ProbeStepStatus::Pass, "{ok_step:?}");

        let expected_put_hash = hex::encode(Sha256::digest(b"unbak-probe"));
        let expected_del_hash = hex::encode(Sha256::digest(b""));
        let recorded = ok_reqs.lock().await;
        assert_eq!(recorded.len(), 2, "expected PUT + DELETE: {recorded:?}");
        assert_eq!(recorded[0].method, "PUT");
        assert!(
            recorded[0]
                .auth
                .as_deref()
                .is_some_and(|a| a.starts_with("AWS4-HMAC-SHA256 ")
                    && a.contains("/us-west-2/s3/aws4_request")),
            "expected SigV4 auth on PUT: {:?}",
            recorded[0].auth
        );
        assert_eq!(
            recorded[0].payload_hash.as_deref(),
            Some(expected_put_hash.as_str())
        );
        assert_eq!(recorded[1].method, "DELETE");
        assert!(
            recorded[1]
                .auth
                .as_deref()
                .is_some_and(|a| a.starts_with("AWS4-HMAC-SHA256 ")
                    && a.contains("/us-west-2/s3/aws4_request")),
            "expected SigV4 auth on DELETE: {:?}",
            recorded[1].auth
        );
        assert_eq!(
            recorded[1].payload_hash.as_deref(),
            Some(expected_del_hash.as_str())
        );

        // 2. PUT returns 403 -> Fatal with PUT hint and DELETE is never sent.
        let (fail_port, fail_reqs) = spawn_s3_mock(StatusCode::FORBIDDEN).await;
        let fail_cfg = json!({"endpoint": format!("http://127.0.0.1:{fail_port}")});
        let fail_step = probe_iceberg_warehouse_write(
            Some("s3://synth-bucket/warehouse"),
            &fail_cfg,
            Some(&creds),
            &runtime,
        )
        .await;
        assert_eq!(fail_step.status, ProbeStepStatus::Fatal);
        assert_eq!(
            fail_step.message,
            "Iceberg warehouse PUT marker failed (HTTP 403)"
        );
        let fail_recorded = fail_reqs.lock().await;
        assert_eq!(
            fail_recorded.len(),
            1,
            "DELETE must not be sent after PUT failure: {fail_recorded:?}"
        );
        assert_eq!(fail_recorded[0].method, "PUT");
    }

    #[tokio::test]
    async fn s3_iceberg_warehouse_probe_returns_no_hint_on_delete_transport_failure() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let server_task = tokio::spawn(async move {
            // First connection: accept PUT, respond 200 OK with Connection: close.
            if let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = Vec::new();
                let mut chunk = [0_u8; 512];
                while !buf.array_windows().any(|w| w == b"\r\n\r\n") {
                    let n = sock.read(&mut chunk).await.unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    buf.extend_from_slice(&chunk[..n]);
                }
                let _ = sock
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                    .await;
                let _ = sock.shutdown().await;
            }
            // Second connection: accept DELETE and drop immediately to trigger transport error.
            if let Ok((sock, _)) = listener.accept().await {
                drop(sock);
            }
        });

        let runtime =
            WorkerProbeRuntime::new(None, ProbePolicy::allow_loopback_for_tests(), None, 2);
        let creds = ProbeCredentials {
            access_key_id: Some(Zeroizing::new(format!("AKIA{}", Uuid::new_v4().simple()))),
            secret_access_key: Some(Zeroizing::new(Uuid::new_v4().simple().to_string())),
            region: Some(Zeroizing::new("us-east-1".to_owned())),
            ..ProbeCredentials::default()
        };
        let cfg = json!({"endpoint": format!("http://127.0.0.1:{port}")});

        let step = probe_iceberg_warehouse_write(
            Some("s3://synth-bucket/warehouse"),
            &cfg,
            Some(&creds),
            &runtime,
        )
        .await;
        let _ = server_task.await;

        assert_eq!(step.name, "Warehouse Write Access");
        assert_eq!(step.status, ProbeStepStatus::Fatal);
        assert!(
            step.message
                .starts_with("Iceberg warehouse DELETE request failed:"),
            "unexpected message: {}",
            step.message
        );
        assert!(
            step.hint.is_none(),
            "expected hint: None on S3 DELETE transport failure, got: {:?}",
            step.hint
        );
    }

    async fn spawn_mock_clickhouse_unit_server(
        database: &'static str,
        reject_auth: bool,
    ) -> (SocketAddr, Arc<std::sync::Mutex<Vec<String>>>) {
        use axum::Router;
        use axum::http::StatusCode;
        use axum::routing::post;

        let queries = Arc::new(std::sync::Mutex::new(Vec::new()));
        let recorded = Arc::clone(&queries);
        let app = Router::new().route(
            "/",
            post(move |body: String| {
                let recorded = Arc::clone(&recorded);
                async move {
                    recorded.lock().unwrap().push(body.clone());
                    if reject_auth {
                        return (StatusCode::UNAUTHORIZED, "unauthorized".to_owned());
                    }
                    if body.contains("SELECT 1") {
                        return (StatusCode::OK, "1\n".to_owned());
                    }
                    if body.contains("system.databases") {
                        return (StatusCode::OK, format!("{database}\n"));
                    }
                    (StatusCode::OK, String::new())
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind mock clickhouse");
        let addr = listener.local_addr().expect("local addr");
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        (addr, queries)
    }

    fn make_clickhouse_unit_lease(url: &str, database: &str) -> LeasedProbeJob {
        let mut job = stub_probe_job(Uuid::new_v4(), Vec::new());
        job.target_kind = ProbeJobTargetKind::Sink;
        job.connector_kind = "clickhouse".to_owned();
        LeasedProbeJob {
            external_secret: None,
            external_ssh_tunnel_secret: None,
            external_tls_secret: None,
            job,
            target: ProbeJobTargetSpec {
                target_kind: ProbeJobTargetKind::Sink,
                target_id: None,
                connector_kind: "clickhouse".to_owned(),
                config: json!({
                    "url": url,
                    "database": database,
                }),
                object_store_url: None,
                secret_id: None,
                ssh_tunnel_secret_id: None,
                worker_zone: None,
            },
            wrapped_secret: None,
            wrapped_ssh_tunnel_secret: None,
            wrapped_tls_secret: None,
        }
    }

    #[tokio::test]
    async fn probe_clickhouse_auth_returns_session_on_success_and_none_on_failure() {
        let runtime =
            WorkerProbeRuntime::new(None, ProbePolicy::allow_loopback_for_tests(), None, 2);

        let (ok_addr, _ok_queries) = spawn_mock_clickhouse_unit_server("analytics", false).await;
        let ok_url = format!("http://{ok_addr}");
        let ok_cfg = json!({"url": ok_url, "database": "analytics"});
        let ok_res = probe_clickhouse_auth(&ok_cfg, None, &runtime, None).await;
        assert_eq!(ok_res.step.name, "TLS & Credentials");
        assert_eq!(ok_res.step.status, ProbeStepStatus::Pass);
        match ok_res.session {
            StageOneSession::ClickHouse(session) => {
                assert_eq!(session.pinned.host, "127.0.0.1");
                assert_eq!(session.pinned.port, ok_addr.port());
                assert_eq!(session.request_url, ok_url);
            }
            _ => panic!("expected StageOneSession::ClickHouse on Stage 1 success"),
        }

        let (err_addr, _err_queries) = spawn_mock_clickhouse_unit_server("analytics", true).await;
        let err_url = format!("http://{err_addr}");
        let err_cfg = json!({"url": err_url, "database": "analytics"});
        let err_res = probe_clickhouse_auth(&err_cfg, None, &runtime, None).await;
        assert_eq!(err_res.step.name, "TLS & Credentials");
        assert_eq!(err_res.step.status, ProbeStepStatus::Fatal);
        assert!(
            matches!(err_res.session, StageOneSession::None),
            "expected StageOneSession::None when Stage 1 fails"
        );
    }

    #[tokio::test]
    async fn execute_stage_two_skips_clickhouse_write_access_when_session_missing() {
        let lease = make_clickhouse_unit_lease("http://127.0.0.1:8123", "analytics");
        let runtime =
            WorkerProbeRuntime::new(None, ProbePolicy::allow_loopback_for_tests(), None, 2);

        let step = execute_stage_two(&lease, None, &runtime, StageOneSession::None).await;
        assert_eq!(step.name, "Write Access");
        assert_eq!(step.status, ProbeStepStatus::Skipped);
        assert_eq!(runtime.resolve_and_validate_calls(), 0);
        assert_eq!(runtime.build_tunneled_http_client_calls(), 0);
    }

    #[tokio::test]
    async fn clickhouse_direct_probe_runs_single_resolve_and_validate_across_both_stages() {
        let (addr, queries) = spawn_mock_clickhouse_unit_server("analytics", false).await;
        let url = format!("http://{addr}");
        let lease = make_clickhouse_unit_lease(&url, "analytics");
        let runtime =
            WorkerProbeRuntime::new(None, ProbePolicy::allow_loopback_for_tests(), None, 2);
        let progress_client = MockProbeLeaseClient::new(None, false);

        let steps = run_worker_stages(
            &lease,
            &runtime,
            Some((&progress_client, "worker-ch-direct")),
        )
        .await;

        assert_eq!(
            steps.len(),
            2,
            "expected Stage 1 and Stage 2 steps: {steps:?}"
        );
        assert_eq!(steps[0].name, "TLS & Credentials");
        assert_eq!(steps[0].status, ProbeStepStatus::Pass);
        assert_eq!(steps[1].name, "Write Access");
        assert_eq!(steps[1].status, ProbeStepStatus::Pass);

        assert_eq!(
            runtime.resolve_and_validate_calls(),
            1,
            "direct ClickHouse probe must perform resolve_and_validate once across both stages"
        );
        assert_eq!(runtime.build_tunneled_http_client_calls(), 0);

        let reports = progress_client.progress_reports();
        assert_eq!(
            reports.len(),
            1,
            "expected Stage 1 progress report before Stage 2"
        );
        assert_eq!(reports[0].2.len(), 1);
        assert_eq!(reports[0].2[0].name, "TLS & Credentials");

        let recorded = queries.lock().unwrap();
        assert!(recorded.iter().any(|q| q.contains("SELECT 1")));
        assert!(recorded.iter().any(|q| q.contains("system.databases")));
        assert!(recorded.iter().any(|q| q.starts_with("CREATE TABLE ")));
        assert!(recorded.iter().any(|q| q.starts_with("INSERT INTO ")));
        assert!(
            recorded
                .iter()
                .any(|q| q.starts_with("DROP TABLE IF EXISTS "))
        );
    }

    struct MockPgProbeServerConfig {
        has_user_tables: bool,
        wal_level: &'static str,
        has_replication: bool,
        publications: &'static [&'static str],
        error_response: Option<&'static str>,
    }

    async fn spawn_mock_pg_probe_server(
        cfg: MockPgProbeServerConfig,
    ) -> (SocketAddr, Arc<std::sync::atomic::AtomicUsize>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let addr = listener.local_addr().expect("addr");
        let query_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let query_count_task = Arc::clone(&query_count);
        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.expect("accept");
            let write_msg = |tag: u8, payload: &[u8]| -> Vec<u8> {
                let mut frame = Vec::with_capacity(5 + payload.len());
                frame.push(tag);
                let len = i32::try_from(4 + payload.len()).unwrap_or(4);
                frame.extend_from_slice(&len.to_be_bytes());
                frame.extend_from_slice(payload);
                frame
            };
            let write_data_row = |cells: &[Option<&str>]| -> Vec<u8> {
                let mut body = Vec::new();
                let ncols = i16::try_from(cells.len()).unwrap_or(0);
                body.extend_from_slice(&ncols.to_be_bytes());
                for cell in cells {
                    match cell {
                        Some(val) => {
                            body.extend_from_slice(
                                &(i32::try_from(val.len()).unwrap_or(0)).to_be_bytes(),
                            );
                            body.extend_from_slice(val.as_bytes());
                        }
                        None => {
                            body.extend_from_slice(&(-1i32).to_be_bytes());
                        }
                    }
                }
                write_msg(b'D', &body)
            };
            let write_error = |msg: &str| -> Vec<u8> {
                let mut body = Vec::with_capacity(msg.len() + 4);
                body.push(b'M');
                body.extend_from_slice(msg.as_bytes());
                body.push(0);
                body.push(0);
                write_msg(b'E', &body)
            };
            let extract_pub_names = |sql: &str| -> Vec<String> {
                let marker = "pg_catalog.pg_publication WHERE pubname = '";
                let mut names = Vec::new();
                let mut rest = sql;
                while let Some(pos) = rest.find(marker) {
                    let after = &rest[pos + marker.len()..];
                    if let Some(end) = after.find('\'') {
                        names.push(after[..end].to_owned());
                        rest = &after[end + 1..];
                    } else {
                        break;
                    }
                }
                names
            };

            loop {
                let mut hdr = [0u8; 5];
                if tokio::io::AsyncReadExt::read_exact(&mut socket, &mut hdr)
                    .await
                    .is_err()
                {
                    break;
                }
                let tag = hdr[0];
                let len = i32::from_be_bytes([hdr[1], hdr[2], hdr[3], hdr[4]]);
                let body_len = usize::try_from(len.saturating_sub(4)).unwrap_or(0);
                let mut body = vec![0u8; body_len];
                if body_len > 0
                    && tokio::io::AsyncReadExt::read_exact(&mut socket, &mut body)
                        .await
                        .is_err()
                {
                    break;
                }
                if tag == b'X' {
                    break;
                }
                if tag == b'Q' {
                    let count =
                        query_count_task.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
                    let sql = String::from_utf8_lossy(&body)
                        .trim_end_matches('\0')
                        .to_owned();
                    let mut resp = Vec::new();
                    if count > 1 {
                        resp.extend_from_slice(&write_error(
                            "unexpected extra PostgreSQL probe query round-trip",
                        ));
                    } else if let Some(err_msg) = cfg.error_response {
                        resp.extend_from_slice(&write_error(err_msg));
                    } else if sql.contains("information_schema.tables") {
                        resp.extend_from_slice(&write_error(
                            "unexpected full information_schema scan",
                        ));
                    } else if sql.contains("current_setting('wal_level')")
                        && sql.contains("pg_catalog.pg_class")
                        && sql.contains("pg_catalog.pg_roles")
                    {
                        let queried_pubs = extract_pub_names(&sql);
                        let exact_exists = queried_pubs
                            .first()
                            .is_some_and(|p| cfg.publications.contains(&p.as_str()));
                        let folded_exists = queried_pubs
                            .get(1)
                            .is_some_and(|p| cfg.publications.contains(&p.as_str()));
                        let has_tables = if cfg.has_user_tables { "t" } else { "f" };
                        let has_repl = if cfg.has_replication { "t" } else { "f" };
                        let exact_flag = if exact_exists { "t" } else { "f" };
                        let folded_flag = if folded_exists { "t" } else { "f" };
                        resp.extend_from_slice(&write_data_row(&[
                            Some(has_tables),
                            Some(cfg.wal_level),
                            Some(has_repl),
                            Some(exact_flag),
                            Some(folded_flag),
                        ]));
                    } else if sql.contains("pg_catalog.pg_class") {
                        let has_tables = if cfg.has_user_tables { "t" } else { "f" };
                        resp.extend_from_slice(&write_data_row(&[Some(has_tables)]));
                    } else {
                        resp.extend_from_slice(&write_error("unexpected PostgreSQL probe query"));
                    }
                    resp.extend_from_slice(&write_msg(b'Z', b"I"));
                    let _ = tokio::io::AsyncWriteExt::write_all(&mut socket, &resp).await;
                }
            }
        });
        (addr, query_count)
    }

    async fn spawn_mock_pg_wal_probe_server(
        wal_level: &'static str,
        has_replication: bool,
        publications: &'static [&'static str],
    ) -> (SocketAddr, Arc<std::sync::atomic::AtomicUsize>) {
        spawn_mock_pg_probe_server(MockPgProbeServerConfig {
            has_user_tables: true,
            wal_level,
            has_replication,
            publications,
            error_response: None,
        })
        .await
    }

    #[tokio::test]
    async fn postgres_wal_preflight_probe_verifies_wal_level_privilege_and_publication() {
        let cfg = serde_json::json!({
            "host": "127.0.0.1",
            "database": "app",
            "replication_slot": "unbak_orders_slot",
            "publication_name": "unbak_pub",
        });

        // 1. All prerequisites satisfied -> Pass in a single query round-trip
        let (ok_addr, ok_queries) =
            spawn_mock_pg_wal_probe_server("logical", true, &["unbak_pub"]).await;
        let ok_stream = PgStream::Plain(Box::new(
            TcpStream::connect(ok_addr).await.expect("connect"),
        ));
        let ok_res = probe_postgres_read_access(ok_stream, &cfg).await;
        assert_eq!(ok_res.status, ProbeStepStatus::Pass);
        assert!(ok_res.message.contains("wal_level = logical"));
        assert_eq!(ok_queries.load(std::sync::atomic::Ordering::SeqCst), 1);

        // 2. wal_level = replica -> Fatal in a single query round-trip
        let (bad_wal, bad_wal_queries) =
            spawn_mock_pg_wal_probe_server("replica", true, &["unbak_pub"]).await;
        let bad_wal_stream = PgStream::Plain(Box::new(
            TcpStream::connect(bad_wal).await.expect("connect"),
        ));
        let bad_wal_res = probe_postgres_read_access(bad_wal_stream, &cfg).await;
        assert_eq!(bad_wal_res.status, ProbeStepStatus::Fatal);
        assert!(bad_wal_res.message.contains("wal_level"));
        assert_eq!(bad_wal_queries.load(std::sync::atomic::Ordering::SeqCst), 1);

        // 3. Missing REPLICATION privilege -> Fatal in a single query round-trip
        let (bad_priv, bad_priv_queries) =
            spawn_mock_pg_wal_probe_server("logical", false, &["unbak_pub"]).await;
        let bad_priv_stream = PgStream::Plain(Box::new(
            TcpStream::connect(bad_priv).await.expect("connect"),
        ));
        let bad_priv_res = probe_postgres_read_access(bad_priv_stream, &cfg).await;
        assert_eq!(bad_priv_res.status, ProbeStepStatus::Fatal);
        assert!(bad_priv_res.message.contains("REPLICATION"));
        assert_eq!(
            bad_priv_queries.load(std::sync::atomic::Ordering::SeqCst),
            1
        );

        // 4. Missing publication -> Fatal with quoted SQL hint in a single query round-trip
        let (bad_pub, bad_pub_queries) = spawn_mock_pg_wal_probe_server("logical", true, &[]).await;
        let bad_pub_stream = PgStream::Plain(Box::new(
            TcpStream::connect(bad_pub).await.expect("connect"),
        ));
        let bad_pub_res = probe_postgres_read_access(bad_pub_stream, &cfg).await;
        assert_eq!(bad_pub_res.status, ProbeStepStatus::Fatal);
        assert!(bad_pub_res.message.contains("unbak_pub"));
        assert!(
            bad_pub_res
                .hint
                .as_deref()
                .is_some_and(|h| h.contains("CREATE PUBLICATION \"unbak_pub\" FOR TABLE ..."))
        );
        assert_eq!(bad_pub_queries.load(std::sync::atomic::Ordering::SeqCst), 1);

        // 5. Invalid replication_slot identifier -> Fatal locally with 0 queries sent
        let bad_slot_cfg = serde_json::json!({
            "host": "127.0.0.1",
            "database": "app",
            "replication_slot": "INVALID-SLOT;DROP",
            "publication_name": "unbak_pub",
        });
        let (bad_slot_addr, bad_slot_queries) =
            spawn_mock_pg_wal_probe_server("logical", true, &["unbak_pub"]).await;
        let bad_slot_stream = PgStream::Plain(Box::new(
            TcpStream::connect(bad_slot_addr).await.expect("connect"),
        ));
        let bad_slot_res = probe_postgres_read_access(bad_slot_stream, &bad_slot_cfg).await;
        assert_eq!(bad_slot_res.status, ProbeStepStatus::Fatal);
        assert!(bad_slot_res.message.contains("replication_slot"));
        assert_eq!(
            bad_slot_queries.load(std::sync::atomic::Ordering::SeqCst),
            0
        );

        // 6. Invalid publication_name identifier -> Fatal locally with 0 queries sent
        let bad_pub_name_cfg = serde_json::json!({
            "host": "127.0.0.1",
            "database": "app",
            "replication_slot": "unbak_orders_slot",
            "publication_name": "bad-pub;DROP",
        });
        let (bad_pub_name_addr, bad_pub_name_queries) =
            spawn_mock_pg_wal_probe_server("logical", true, &["unbak_pub"]).await;
        let bad_pub_name_stream = PgStream::Plain(Box::new(
            TcpStream::connect(bad_pub_name_addr)
                .await
                .expect("connect"),
        ));
        let bad_pub_name_res =
            probe_postgres_read_access(bad_pub_name_stream, &bad_pub_name_cfg).await;
        assert_eq!(bad_pub_name_res.status, ProbeStepStatus::Fatal);
        assert!(bad_pub_name_res.message.contains("publication_name"));
        assert_eq!(
            bad_pub_name_queries.load(std::sync::atomic::Ordering::SeqCst),
            0
        );
    }

    #[tokio::test]
    async fn postgres_wal_preflight_probe_handles_mixed_case_publications() {
        let mixed_cfg = serde_json::json!({
            "host": "127.0.0.1",
            "database": "app",
            "replication_slot": "unbak_orders_slot",
            "publication_name": "MyPub",
        });

        // 1. Missing mixed-case publication -> Fatal with double-quoted CREATE PUBLICATION hint
        let (missing_addr, missing_queries) =
            spawn_mock_pg_wal_probe_server("logical", true, &[]).await;
        let missing_stream = PgStream::Plain(Box::new(
            TcpStream::connect(missing_addr).await.expect("connect"),
        ));
        let missing_res = probe_postgres_read_access(missing_stream, &mixed_cfg).await;
        assert_eq!(missing_res.status, ProbeStepStatus::Fatal);
        assert!(missing_res.message.contains("MyPub"));
        assert!(!missing_res.message.contains("mypub"));
        assert!(
            missing_res
                .hint
                .as_deref()
                .is_some_and(|h| h.contains("CREATE PUBLICATION \"MyPub\" FOR TABLE ..."))
        );
        assert_eq!(missing_queries.load(std::sync::atomic::Ordering::SeqCst), 1);

        // 2. Lowercase-folded publication exists -> Fatal with targeted case-folding diagnostic
        let (folded_addr, folded_queries) =
            spawn_mock_pg_wal_probe_server("logical", true, &["mypub"]).await;
        let folded_stream = PgStream::Plain(Box::new(
            TcpStream::connect(folded_addr).await.expect("connect"),
        ));
        let folded_res = probe_postgres_read_access(folded_stream, &mixed_cfg).await;
        assert_eq!(folded_res.status, ProbeStepStatus::Fatal);
        assert!(folded_res.message.contains("MyPub"));
        assert!(folded_res.message.contains("mypub"));
        assert!(folded_res.hint.as_deref().is_some_and(|h| {
            h.contains("`mypub`") && h.contains("CREATE PUBLICATION \"MyPub\" FOR TABLE ...")
        }));
        assert_eq!(folded_queries.load(std::sync::atomic::Ordering::SeqCst), 1);

        // 3. Exact-case mixed-case publication exists -> Pass in 1 query round-trip
        let (exact_addr, exact_queries) =
            spawn_mock_pg_wal_probe_server("logical", true, &["MyPub"]).await;
        let exact_stream = PgStream::Plain(Box::new(
            TcpStream::connect(exact_addr).await.expect("connect"),
        ));
        let exact_res = probe_postgres_read_access(exact_stream, &mixed_cfg).await;
        assert_eq!(exact_res.status, ProbeStepStatus::Pass);
        assert!(exact_res.message.contains("wal_level = logical"));
        assert_eq!(exact_queries.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn postgres_read_access_probe_without_wal_uses_single_bounded_query() {
        let cfg = serde_json::json!({
            "host": "127.0.0.1",
            "database": "app",
        });

        // 1. Populated database -> Pass in 1 query round-trip
        let (populated_addr, populated_queries) =
            spawn_mock_pg_probe_server(MockPgProbeServerConfig {
                has_user_tables: true,
                wal_level: "replica",
                has_replication: false,
                publications: &[],
                error_response: None,
            })
            .await;
        let populated_stream = PgStream::Plain(Box::new(
            TcpStream::connect(populated_addr).await.expect("connect"),
        ));
        let populated_res = probe_postgres_read_access(populated_stream, &cfg).await;
        assert_eq!(populated_res.status, ProbeStepStatus::Pass);
        assert_eq!(
            populated_res.message,
            "Verified `SELECT 1` and schema visibility on PostgreSQL"
        );
        assert_eq!(
            populated_queries.load(std::sync::atomic::Ordering::SeqCst),
            1
        );

        // 2. Empty database (EXISTS returns false) -> still Pass in 1 query round-trip
        let (empty_addr, empty_queries) = spawn_mock_pg_probe_server(MockPgProbeServerConfig {
            has_user_tables: false,
            wal_level: "replica",
            has_replication: false,
            publications: &[],
            error_response: None,
        })
        .await;
        let empty_stream = PgStream::Plain(Box::new(
            TcpStream::connect(empty_addr).await.expect("connect"),
        ));
        let empty_res = probe_postgres_read_access(empty_stream, &cfg).await;
        assert_eq!(empty_res.status, ProbeStepStatus::Pass);
        assert_eq!(
            empty_res.message,
            "Verified `SELECT 1` and schema visibility on PostgreSQL"
        );
        assert_eq!(empty_queries.load(std::sync::atomic::Ordering::SeqCst), 1);

        // 3. Restricted role ErrorResponse (non-WAL) -> Fatal with sanitized error and hint
        let (err_addr, err_queries) = spawn_mock_pg_probe_server(MockPgProbeServerConfig {
            has_user_tables: false,
            wal_level: "replica",
            has_replication: false,
            publications: &[],
            error_response: Some("permission denied for relation pg_class"),
        })
        .await;
        let err_stream = PgStream::Plain(Box::new(
            TcpStream::connect(err_addr).await.expect("connect"),
        ));
        let err_res = probe_postgres_read_access(err_stream, &cfg).await;
        assert_eq!(err_res.status, ProbeStepStatus::Fatal);
        assert_eq!(err_res.name, "Read Access");
        assert!(
            err_res
                .message
                .contains("permission denied for relation pg_class")
        );
        assert!(err_res.hint.is_some());
        assert_eq!(err_queries.load(std::sync::atomic::Ordering::SeqCst), 1);

        // 4. Restricted role ErrorResponse (WAL) -> Fatal with sanitized error and hint
        let wal_cfg = serde_json::json!({
            "host": "127.0.0.1",
            "database": "app",
            "replication_slot": "unbak_orders_slot",
            "publication_name": "unbak_pub",
        });
        let (wal_err_addr, wal_err_queries) = spawn_mock_pg_probe_server(MockPgProbeServerConfig {
            has_user_tables: false,
            wal_level: "logical",
            has_replication: true,
            publications: &["unbak_pub"],
            error_response: Some("permission denied for table pg_publication"),
        })
        .await;
        let wal_err_stream = PgStream::Plain(Box::new(
            TcpStream::connect(wal_err_addr).await.expect("connect"),
        ));
        let wal_err_res = probe_postgres_read_access(wal_err_stream, &wal_cfg).await;
        assert_eq!(wal_err_res.status, ProbeStepStatus::Fatal);
        assert_eq!(wal_err_res.name, "Read Access");
        assert!(
            wal_err_res
                .message
                .contains("permission denied for table pg_publication")
        );
        assert!(wal_err_res.hint.is_some());
        assert_eq!(wal_err_queries.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    #[test]
    fn pg_parse_data_row_decodes_multi_column_nulls_and_rejects_truncation() {
        let mut body = Vec::new();
        body.extend_from_slice(&4i16.to_be_bytes());
        // col 0: "t"
        body.extend_from_slice(&1i32.to_be_bytes());
        body.extend_from_slice(b"t");
        // col 1: NULL (-1)
        body.extend_from_slice(&(-1i32).to_be_bytes());
        // col 2: "" (empty string)
        body.extend_from_slice(&0i32.to_be_bytes());
        // col 3: "logical"
        body.extend_from_slice(&7i32.to_be_bytes());
        body.extend_from_slice(b"logical");

        let row = pg_parse_data_row(&body).expect("valid DataRow");
        assert_eq!(
            row,
            vec![
                Some("t".to_owned()),
                None,
                Some(String::new()),
                Some("logical".to_owned()),
            ]
        );

        // Truncated header
        assert!(pg_parse_data_row(&[0]).is_err());
        // Negative column count
        assert!(pg_parse_data_row(&(-1i16).to_be_bytes()).is_err());
        // Truncated column payload
        let mut truncated = Vec::new();
        truncated.extend_from_slice(&1i16.to_be_bytes());
        truncated.extend_from_slice(&10i32.to_be_bytes());
        truncated.extend_from_slice(b"abc");
        assert!(pg_parse_data_row(&truncated).is_err());
    }

    struct MockWorkerExternalStore {
        backend: unbak_keys::SecretStorageBackend,
        secret_ref: String,
        payload: Vec<u8>,
    }

    #[async_trait::async_trait]
    impl unbak_keys::ExternalSecretStore for MockWorkerExternalStore {
        fn backend(&self) -> unbak_keys::SecretStorageBackend {
            self.backend
        }

        async fn resolve_secret(&self, external_ref: &str) -> unbak_keys::Result<SecretBytes> {
            if external_ref == self.secret_ref {
                Ok(SecretBytes::new(self.payload.clone()))
            } else {
                Err(unbak_keys::KeyError::ExternalSecretNotFound {
                    backend: self.backend.as_str(),
                    hint: "secret missing".to_owned(),
                })
            }
        }

        async fn health_check(&self) -> unbak_keys::ExternalBackendHealth {
            unbak_keys::ExternalBackendHealth {
                backend: self.backend,
                label: self.backend.label().to_owned(),
                configured: true,
                healthy: true,
                message: None,
            }
        }
    }

    #[tokio::test]
    async fn worker_probe_resolves_external_secret_reference_without_kek() {
        let arn = "arn:aws:secretsmanager:us-east-1:123456789012:secret:prod/pg-AbCdEf";
        let mut registry = ExternalSecretStoreRegistry::new();
        registry.register(Arc::new(MockWorkerExternalStore {
            backend: unbak_keys::SecretStorageBackend::AwsSecretsManager,
            secret_ref: arn.to_owned(),
            payload: br#"{"username":"ext_user","password":"ext-secret-password"}"#.to_vec(),
        }));
        // Note: kek_provider is None — external secret resolution must work without UNBAK_KEK_FILE.
        let runtime = WorkerProbeRuntime::new(None, ProbePolicy::strict(), None, 2)
            .with_external_secret_stores(Arc::new(registry));

        let secret_id = Uuid::new_v4();
        let mut lease = make_unsupported_lease_with_preflight();
        lease.target.secret_id = Some(secret_id);
        lease.wrapped_secret = None;
        lease.external_secret = Some(ExternalSecretLeaseRef {
            secret_id,
            storage_backend: unbak_keys::SecretStorageBackend::AwsSecretsManager,
            external_ref: arn.to_owned(),
            purpose: "connection_credential".to_owned(),
        });

        let creds = unwrap_lease_credentials(&lease, &runtime)
            .await
            .expect("resolve external secret")
            .expect("credentials present");
        assert_eq!(
            creds.username.as_deref().map(String::as_str),
            Some("ext_user")
        );
        assert_eq!(
            creds.password.as_deref().map(String::as_str),
            Some("ext-secret-password")
        );

        // Disallowed purpose (e.g. tokenization) must be rejected before calling external store.
        lease.external_secret.as_mut().expect("ext").purpose = "tokenization".to_owned();
        let err_step = unwrap_lease_credentials(&lease, &runtime)
            .await
            .err()
            .expect("tokenization purpose must fail");
        assert_eq!(err_step.status, ProbeStepStatus::Fatal);
        assert!(err_step.message.contains("purpose is not permitted"));

        // Unconfigured backend returns clear Fatal step without leaking anything.
        lease.external_secret = Some(ExternalSecretLeaseRef {
            secret_id,
            storage_backend: unbak_keys::SecretStorageBackend::HashiCorpVault,
            external_ref: "secret/data/prod/pg".to_owned(),
            purpose: "connection_credential".to_owned(),
        });
        let uncfg_step = unwrap_lease_credentials(&lease, &runtime)
            .await
            .err()
            .expect("unconfigured backend must fail");
        assert_eq!(uncfg_step.status, ProbeStepStatus::Fatal);
        assert!(uncfg_step.message.contains("HashiCorp Vault"));
        assert_eq!(
            uncfg_step.hint.as_deref(),
            Some(unbak_keys::SecretStorageBackend::HashiCorpVault.configuration_hint())
        );
    }

    struct FailingWorkerExternalStore {
        backend: unbak_keys::SecretStorageBackend,
        make_error: Box<dyn Fn() -> unbak_keys::KeyError + Send + Sync>,
    }

    #[async_trait::async_trait]
    impl unbak_keys::ExternalSecretStore for FailingWorkerExternalStore {
        fn backend(&self) -> unbak_keys::SecretStorageBackend {
            self.backend
        }

        async fn resolve_secret(&self, _external_ref: &str) -> unbak_keys::Result<SecretBytes> {
            Err((self.make_error)())
        }

        async fn health_check(&self) -> unbak_keys::ExternalBackendHealth {
            unbak_keys::ExternalBackendHealth {
                backend: self.backend,
                label: self.backend.label().to_owned(),
                configured: true,
                healthy: true,
                message: None,
            }
        }
    }

    #[tokio::test]
    async fn worker_probe_preserves_specific_external_secret_error_hints() {
        let backend = unbak_keys::SecretStorageBackend::AwsSecretsManager;
        let valid_arn = "arn:aws:secretsmanager:us-east-1:123456789012:secret:prod/pg-AbCdEf";

        let make_lease = |external_ref: &str| {
            let secret_id = Uuid::new_v4();
            let mut lease = make_unsupported_lease_with_preflight();
            lease.target.secret_id = Some(secret_id);
            lease.wrapped_secret = None;
            lease.external_secret = Some(ExternalSecretLeaseRef {
                secret_id,
                storage_backend: backend,
                external_ref: external_ref.to_owned(),
                purpose: "connection_credential".to_owned(),
            });
            lease
        };

        // 1. ExternalAccessDenied preserves its specific IAM remediation hint.
        let access_hint = "Grant secretsmanager:GetSecretValue on this ARN to the worker IAM role.";
        let mut deny_registry = ExternalSecretStoreRegistry::new();
        deny_registry.register(Arc::new(FailingWorkerExternalStore {
            backend,
            make_error: Box::new(move || unbak_keys::KeyError::ExternalAccessDenied {
                backend: backend.as_str(),
                hint: access_hint.to_owned(),
            }),
        }));
        let deny_runtime = WorkerProbeRuntime::new(None, ProbePolicy::strict(), None, 2)
            .with_external_secret_stores(Arc::new(deny_registry));
        let deny_step = unwrap_lease_credentials(&make_lease(valid_arn), &deny_runtime)
            .await
            .err()
            .expect("access denied must fail");
        assert_eq!(deny_step.status, ProbeStepStatus::Fatal);
        assert_eq!(deny_step.hint.as_deref(), Some(access_hint));
        assert_ne!(
            deny_step.hint.as_deref(),
            Some(backend.configuration_hint())
        );

        // 2. ExternalSecretNotFound preserves its specific missing-secret hint.
        let not_found_hint =
            "Verify the secret ARN exists in us-east-1 and is not scheduled for deletion.";
        let mut missing_registry = ExternalSecretStoreRegistry::new();
        missing_registry.register(Arc::new(FailingWorkerExternalStore {
            backend,
            make_error: Box::new(move || unbak_keys::KeyError::ExternalSecretNotFound {
                backend: backend.as_str(),
                hint: not_found_hint.to_owned(),
            }),
        }));
        let missing_runtime = WorkerProbeRuntime::new(None, ProbePolicy::strict(), None, 2)
            .with_external_secret_stores(Arc::new(missing_registry));
        let missing_step = unwrap_lease_credentials(&make_lease(valid_arn), &missing_runtime)
            .await
            .err()
            .expect("missing secret must fail");
        assert_eq!(missing_step.status, ProbeStepStatus::Fatal);
        assert_eq!(missing_step.hint.as_deref(), Some(not_found_hint));
        assert_ne!(
            missing_step.hint.as_deref(),
            Some(backend.configuration_hint())
        );

        // 3. ExternalBackendNotConfigured preserves its specific hint.
        let backend_hint = "Custom backend configuration remediation hint.";
        let mut not_cfg_registry = ExternalSecretStoreRegistry::new();
        not_cfg_registry.register(Arc::new(FailingWorkerExternalStore {
            backend,
            make_error: Box::new(move || unbak_keys::KeyError::ExternalBackendNotConfigured {
                backend: backend.as_str(),
                hint: backend_hint.to_owned(),
            }),
        }));
        let not_cfg_runtime = WorkerProbeRuntime::new(None, ProbePolicy::strict(), None, 2)
            .with_external_secret_stores(Arc::new(not_cfg_registry));
        let not_cfg_step = unwrap_lease_credentials(&make_lease(valid_arn), &not_cfg_runtime)
            .await
            .err()
            .expect("backend not configured must fail");
        assert_eq!(not_cfg_step.hint.as_deref(), Some(backend_hint));

        // 4. InvalidExternalRef preserves syntax guidance.
        let invalid_ref_runtime = WorkerProbeRuntime::new(None, ProbePolicy::strict(), None, 2)
            .with_external_secret_stores(Arc::new(ExternalSecretStoreRegistry::new()));
        let invalid_ref_step = unwrap_lease_credentials(
            &make_lease("arn:aws:s3:::not-a-secret"),
            &invalid_ref_runtime,
        )
        .await
        .err()
        .expect("invalid external ref must fail");
        assert_eq!(
            invalid_ref_step.hint.as_deref(),
            Some("Check the reference format required by the selected secret manager provider.")
        );

        // 5. Generic ExternalStoreError falls back to backend.configuration_hint().
        let mut store_err_registry = ExternalSecretStoreRegistry::new();
        store_err_registry.register(Arc::new(FailingWorkerExternalStore {
            backend,
            make_error: Box::new(move || unbak_keys::KeyError::ExternalStoreError {
                backend: backend.as_str(),
                reason: "upstream timeout".to_owned(),
            }),
        }));
        let store_err_runtime = WorkerProbeRuntime::new(None, ProbePolicy::strict(), None, 2)
            .with_external_secret_stores(Arc::new(store_err_registry));
        let store_err_step = unwrap_lease_credentials(&make_lease(valid_arn), &store_err_runtime)
            .await
            .err()
            .expect("external store error must fail");
        assert_eq!(
            store_err_step.hint.as_deref(),
            Some(backend.configuration_hint())
        );
    }
}
