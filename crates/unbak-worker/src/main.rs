//! Binary entrypoint for `unbak-worker`.

#![forbid(unsafe_code)]

use std::ffi::OsString;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use anyhow::Context;
use clap::{ArgGroup, Parser};
use tokio_util::sync::CancellationToken;
use tracing_subscriber::EnvFilter;
use unbak_core::{MAX_BUDGET_CAPACITY, Sensitive, Zeroizing};
use unbak_keys::{ExternalSecretStoreRegistry, FileKekProvider, KekProvider};
use unbak_server::models::PartitionWriteManifest;
use unbak_server::probes::ProbePolicy;
use unbak_worker::{
    HttpLeaseClient, LoginRetryPolicy, WorkerConfig, WorkerMetrics, WorkerRunner,
    build_metrics_router,
};

/// Environment variable fallback for `--max-memory-limit-bytes`.
const UNBAK_WORKER_MAX_MEMORY_LIMIT_BYTES_ENV: &str = "UNBAK_WORKER_MAX_MEMORY_LIMIT_BYTES";

#[derive(Debug, Parser)]
#[command(
    name = "unbak-worker",
    version,
    about = "unbak stateless partition worker (ADR 0010)",
    group(
        ArgGroup::new("auth")
            .required(true)
            .args(["token_file", "username"])
    )
)]
struct WorkerArgs {
    /// Control-plane server base URL.
    #[arg(long, default_value = "http://127.0.0.1:8080")]
    server_url: String,

    /// Unique worker instance identifier.
    #[arg(long, default_value = "worker-local-1")]
    worker_id: String,

    /// Path to a file containing an externally minted worker bearer token.
    #[arg(long, conflicts_with_all = ["username", "password_file"])]
    token_file: Option<PathBuf>,

    /// Control-plane username for `POST /api/auth/login` credential exchange.
    #[arg(long, requires = "password_file", conflicts_with = "token_file")]
    username: Option<String>,

    /// Path to a file containing the worker account password for `POST /api/auth/login`.
    #[arg(long, requires = "username", conflicts_with = "token_file")]
    password_file: Option<PathBuf>,

    /// Per-worker ByteBudget memory limit in bytes.
    #[arg(long, default_value_t = 64 * 1024 * 1024)]
    memory_limit_bytes: usize,

    /// Optional maximum worker ByteBudget ceiling in bytes for per-pipeline `memory_limit_bytes`
    /// overrides (falls back to `UNBAK_WORKER_MAX_MEMORY_LIMIT_BYTES` when omitted; must be at
    /// least `--memory-limit-bytes` and at most `MAX_BUDGET_CAPACITY`).
    #[arg(long)]
    max_memory_limit_bytes: Option<usize>,

    /// Poll interval in milliseconds when the partition queue is empty.
    #[arg(long, default_value_t = 500)]
    poll_interval_ms: u64,

    /// Optional partition lease heartbeat interval in milliseconds (must be > 0 and at most half the lease TTL).
    #[arg(long)]
    heartbeat_interval_ms: Option<u64>,

    /// Allowed root directory for local `mssql-bak` backup files (fails closed if omitted).
    #[arg(long)]
    allowed_backup_dir: Option<PathBuf>,

    /// Path to a KEK file used to unwrap KEK-protected credentials during worker-side probes (ADR 0008).
    #[arg(long)]
    kek_file: Option<PathBuf>,

    /// Allow worker-side probes to connect to RFC 1918 / CGNAT / IPv6 ULA private networks.
    #[arg(long, default_value_t = false)]
    allow_private_probe_networks: bool,

    /// DEV-ONLY: allow worker-side probes to connect to loopback addresses (`127.0.0.0/8`, `::1`,
    /// `localhost`). Never enable in production; link-local and cloud metadata addresses remain
    /// unconditionally blocked.
    #[arg(long, default_value_t = false)]
    allow_loopback_probes: bool,

    /// Optional socket address to bind the dedicated Prometheus `/metrics` scrape listener on
    /// (e.g. `127.0.0.1:9464`). Falls back to `UNBAK_METRICS_BIND` when omitted. When unset, no
    /// metrics port is opened.
    #[arg(long)]
    metrics_bind: Option<SocketAddr>,
}

impl WorkerArgs {
    const fn probe_policy(&self) -> ProbePolicy {
        ProbePolicy {
            allow_private_networks: self.allow_private_probe_networks,
            allow_loopback: self.allow_loopback_probes,
        }
    }
}

fn read_env_string(name: &str) -> Option<String> {
    std::env::var_os(name)
        .and_then(|v| v.into_string().ok())
        .map(|v| v.trim().to_owned())
        .filter(|v| !v.is_empty())
}

fn aws_external_config_from_env() -> Option<unbak_keys::AwsSecretsManagerConfig> {
    let explicit_region = read_env_string("UNBAK_AWS_SECRETS_REGION");
    let enabled = read_env_string("UNBAK_AWS_SECRETS_ENABLED")
        .is_some_and(|v| v.eq_ignore_ascii_case("true") || v == "1");
    let region = explicit_region.or_else(|| {
        if enabled {
            read_env_string("AWS_REGION").or_else(|| read_env_string("AWS_DEFAULT_REGION"))
        } else {
            None
        }
    })?;
    Some(unbak_keys::AwsSecretsManagerConfig {
        region,
        endpoint: read_env_string("UNBAK_AWS_SECRETS_ENDPOINT"),
        access_key_id: read_env_string("AWS_ACCESS_KEY_ID"),
        secret_access_key: read_env_string("AWS_SECRET_ACCESS_KEY").map(Zeroizing::new),
        session_token: read_env_string("AWS_SESSION_TOKEN").map(Zeroizing::new),
        role_arn: read_env_string("AWS_ROLE_ARN"),
        web_identity_token_file: read_env_string("AWS_WEB_IDENTITY_TOKEN_FILE").map(PathBuf::from),
        role_session_name: read_env_string("AWS_ROLE_SESSION_NAME"),
        sts_endpoint: read_env_string("UNBAK_AWS_STS_ENDPOINT"),
        container_credentials_uri: read_env_string("AWS_CONTAINER_CREDENTIALS_FULL_URI"),
        container_authorization_token_file: read_env_string(
            "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE",
        )
        .map(PathBuf::from),
    })
}

fn gcp_external_config_from_env() -> Option<unbak_keys::GcpSecretManagerConfig> {
    let enabled = read_env_string("UNBAK_GCP_SECRETS_ENABLED")
        .is_some_and(|v| v.eq_ignore_ascii_case("true") || v == "1");
    let token_file = read_env_string("UNBAK_GCP_SECRETS_TOKEN_FILE").map(PathBuf::from);
    let access_token = read_env_string("UNBAK_GCP_SECRETS_ACCESS_TOKEN").map(Zeroizing::new);
    let endpoint = read_env_string("UNBAK_GCP_SECRETS_ENDPOINT");
    if !enabled && token_file.is_none() && access_token.is_none() && endpoint.is_none() {
        return None;
    }
    Some(unbak_keys::GcpSecretManagerConfig {
        endpoint: endpoint.unwrap_or_else(|| "https://secretmanager.googleapis.com".to_owned()),
        token_file,
        access_token,
        metadata_token_url: read_env_string("UNBAK_GCP_METADATA_URL").or_else(|| {
            Some(
                "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token"
                    .to_owned(),
            )
        }),
    })
}

fn azure_external_config_from_env() -> Option<unbak_keys::AzureKeyVaultConfig> {
    let enabled = read_env_string("UNBAK_AZURE_KEYVAULT_ENABLED")
        .is_some_and(|v| v.eq_ignore_ascii_case("true") || v == "1");
    let default_vault_url = read_env_string("UNBAK_AZURE_KEYVAULT_VAULT_URL");
    let endpoint_override = read_env_string("UNBAK_AZURE_KEYVAULT_ENDPOINT");
    let token_file = read_env_string("UNBAK_AZURE_KEYVAULT_TOKEN_FILE").map(PathBuf::from);
    let access_token = read_env_string("UNBAK_AZURE_KEYVAULT_ACCESS_TOKEN").map(Zeroizing::new);
    if !enabled
        && default_vault_url.is_none()
        && endpoint_override.is_none()
        && token_file.is_none()
        && access_token.is_none()
    {
        return None;
    }
    Some(unbak_keys::AzureKeyVaultConfig {
        default_vault_url,
        endpoint_override,
        token_file,
        access_token,
        imds_token_url: read_env_string("UNBAK_AZURE_IMDS_URL").or_else(|| {
            Some(
                "http://169.254.169.254/metadata/identity/oauth2/token?api-version=2018-02-01&resource=https://vault.azure.net"
                    .to_owned(),
            )
        }),
    })
}

fn vault_external_config_from_env() -> anyhow::Result<Option<unbak_keys::HashiCorpVaultConfig>> {
    let Some(address) =
        read_env_string("UNBAK_VAULT_ADDR").or_else(|| read_env_string("VAULT_ADDR"))
    else {
        return Ok(None);
    };
    let namespace =
        read_env_string("UNBAK_VAULT_NAMESPACE").or_else(|| read_env_string("VAULT_NAMESPACE"));
    let kv_version = match read_env_string("UNBAK_VAULT_KV_VERSION").as_deref() {
        Some("1") => 1,
        _ => 2,
    };
    let auth = if let Some(role) = read_env_string("UNBAK_VAULT_K8S_ROLE") {
        let mount =
            read_env_string("UNBAK_VAULT_K8S_MOUNT").unwrap_or_else(|| "kubernetes".to_owned());
        let jwt_path = read_env_string("UNBAK_VAULT_K8S_JWT_PATH").map_or_else(
            || PathBuf::from("/var/run/secrets/kubernetes.io/serviceaccount/token"),
            PathBuf::from,
        );
        unbak_keys::HashiCorpVaultAuth::Kubernetes {
            mount,
            role,
            jwt_path,
        }
    } else if let Some(token_file) = read_env_string("UNBAK_VAULT_TOKEN_FILE") {
        unbak_keys::HashiCorpVaultAuth::TokenFile(PathBuf::from(token_file))
    } else if let Some(token) =
        read_env_string("UNBAK_VAULT_TOKEN").or_else(|| read_env_string("VAULT_TOKEN"))
    {
        unbak_keys::HashiCorpVaultAuth::Token(Zeroizing::new(token))
    } else {
        return Err(unbak_keys::KeyError::ExternalBackendNotConfigured {
            backend: unbak_keys::SecretStorageBackend::HashiCorpVault.as_str(),
            hint: "UNBAK_VAULT_ADDR is set but no Vault auth is configured; set UNBAK_VAULT_TOKEN_FILE, VAULT_TOKEN, or UNBAK_VAULT_K8S_ROLE.".to_owned(),
        }
        .into());
    };
    Ok(Some(unbak_keys::HashiCorpVaultConfig {
        address,
        namespace,
        kv_version,
        auth,
    }))
}

fn load_external_secret_stores_from_env() -> anyhow::Result<ExternalSecretStoreRegistry> {
    let cfg = unbak_keys::ExternalSecretStoresConfig {
        aws: aws_external_config_from_env(),
        gcp: gcp_external_config_from_env(),
        azure: azure_external_config_from_env(),
        vault: vault_external_config_from_env()?,
    };
    ExternalSecretStoreRegistry::from_config(cfg).map_err(Into::into)
}

fn resolve_and_validate_memory_limits(
    default_memory_limit_bytes: usize,
    cli_max_memory_limit_bytes: Option<usize>,
    env_max_memory_limit_bytes: Option<OsString>,
) -> anyhow::Result<Option<usize>> {
    if default_memory_limit_bytes == 0 {
        anyhow::bail!("--memory-limit-bytes must be positive");
    }
    if default_memory_limit_bytes > MAX_BUDGET_CAPACITY {
        anyhow::bail!(
            "--memory-limit-bytes ({default_memory_limit_bytes}) must not exceed MAX_BUDGET_CAPACITY ({MAX_BUDGET_CAPACITY})"
        );
    }

    let resolved_max = match cli_max_memory_limit_bytes {
        Some(cli_val) => Some(cli_val),
        None => match env_max_memory_limit_bytes {
            None => None,
            Some(raw) => {
                let text = raw.to_str().ok_or_else(|| {
                    anyhow::anyhow!(
                        "invalid {UNBAK_WORKER_MAX_MEMORY_LIMIT_BYTES_ENV}: value must be valid UTF-8"
                    )
                })?;
                let trimmed = text.trim();
                if trimmed.is_empty() {
                    None
                } else {
                    let parsed = trimmed.parse::<usize>().with_context(|| {
                        format!(
                            "invalid {UNBAK_WORKER_MAX_MEMORY_LIMIT_BYTES_ENV}: `{trimmed}` is not a valid byte count"
                        )
                    })?;
                    Some(parsed)
                }
            }
        },
    };

    if let Some(max_cap) = resolved_max {
        if max_cap < default_memory_limit_bytes {
            anyhow::bail!(
                "--max-memory-limit-bytes ({max_cap}) must be at least --memory-limit-bytes ({default_memory_limit_bytes})"
            );
        }
        if max_cap > MAX_BUDGET_CAPACITY {
            anyhow::bail!(
                "--max-memory-limit-bytes ({max_cap}) must not exceed MAX_BUDGET_CAPACITY ({MAX_BUDGET_CAPACITY})"
            );
        }
    }

    Ok(resolved_max)
}

fn resolve_worker_metrics_bind(
    cli_metrics_bind: Option<SocketAddr>,
    env_metrics_bind: Option<&std::ffi::OsStr>,
) -> anyhow::Result<Option<SocketAddr>> {
    if let Some(addr) = cli_metrics_bind {
        return Ok(Some(addr));
    }
    let Some(raw_os) = env_metrics_bind else {
        return Ok(None);
    };
    let raw = raw_os
        .to_str()
        .ok_or_else(|| anyhow::anyhow!("invalid UNBAK_METRICS_BIND: value must be valid UTF-8"))?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let parsed: SocketAddr = trimmed.parse().with_context(|| {
        format!(
            "invalid UNBAK_METRICS_BIND `{trimmed}`: expected a socket address (e.g. 127.0.0.1:9464)"
        )
    })?;
    Ok(Some(parsed))
}

async fn spawn_worker_metrics_listener(
    metrics_bind: SocketAddr,
    metrics: WorkerMetrics,
    cancel: CancellationToken,
) -> anyhow::Result<(SocketAddr, tokio::task::JoinHandle<anyhow::Result<()>>)> {
    let listener = tokio::net::TcpListener::bind(metrics_bind)
        .await
        .with_context(|| {
            format!("failed to bind unbak-worker Prometheus metrics listener on {metrics_bind}")
        })?;
    let local_addr = listener.local_addr().unwrap_or(metrics_bind);
    tracing::info!(
        addr = %local_addr,
        "unbak-worker Prometheus metrics listener listening"
    );
    let router = build_metrics_router(metrics);
    let handle = tokio::spawn(async move {
        axum::serve(listener, router)
            .with_graceful_shutdown(cancel.cancelled_owned())
            .await
            .context("unbak-worker Prometheus metrics listener failed")
    });
    Ok((local_addr, handle))
}

async fn run_worker(
    args: WorkerArgs,
    cancel: CancellationToken,
    max_idle_polls: Option<usize>,
) -> anyhow::Result<usize> {
    let env_max_memory = std::env::var_os(UNBAK_WORKER_MAX_MEMORY_LIMIT_BYTES_ENV);
    let metrics_bind = resolve_worker_metrics_bind(
        args.metrics_bind,
        std::env::var_os("UNBAK_METRICS_BIND").as_deref(),
    )?;
    run_worker_with_options(
        args,
        env_max_memory,
        metrics_bind,
        None,
        cancel,
        max_idle_polls,
    )
    .await
}

#[cfg(test)]
async fn run_worker_with_env_max_memory(
    args: WorkerArgs,
    env_max_memory_limit_bytes: Option<OsString>,
    cancel: CancellationToken,
    max_idle_polls: Option<usize>,
) -> anyhow::Result<usize> {
    run_worker_with_options(
        args,
        env_max_memory_limit_bytes,
        None,
        None,
        cancel,
        max_idle_polls,
    )
    .await
}

async fn run_worker_with_options(
    args: WorkerArgs,
    env_max_memory_limit_bytes: Option<OsString>,
    metrics_bind: Option<SocketAddr>,
    bound_metrics_tx: Option<tokio::sync::oneshot::Sender<SocketAddr>>,
    cancel: CancellationToken,
    max_idle_polls: Option<usize>,
) -> anyhow::Result<usize> {
    let max_byte_budget_bytes = resolve_and_validate_memory_limits(
        args.memory_limit_bytes,
        args.max_memory_limit_bytes,
        env_max_memory_limit_bytes,
    )?;
    let probe_policy = args.probe_policy();
    let client = match (args.token_file, args.username, args.password_file) {
        (Some(token_file), None, None) => {
            let raw_token =
                Zeroizing::new(std::fs::read_to_string(&token_file).with_context(|| {
                    format!("failed to read token file `{}`", token_file.display())
                })?);
            let token = Sensitive::new(Zeroizing::new(raw_token.trim().to_owned()));
            HttpLeaseClient::new(args.server_url, token)?
        }
        (None, Some(username), Some(password_file)) => {
            let raw_password =
                Zeroizing::new(std::fs::read_to_string(&password_file).with_context(|| {
                    format!("failed to read password file `{}`", password_file.display())
                })?);
            let trimmed = raw_password.trim_end_matches(&['\r', '\n'][..]);
            if trimmed.is_empty() {
                anyhow::bail!("password file `{}` is empty", password_file.display());
            }
            let password = Sensitive::new(Zeroizing::new(trimmed.to_owned()));
            HttpLeaseClient::with_credentials_and_policy(
                args.server_url,
                username,
                password,
                LoginRetryPolicy::default(),
                cancel.clone(),
            )
            .await?
        }
        _ => anyhow::bail!("specify either --token-file or both --username and --password-file"),
    };
    let mut cfg = WorkerConfig::new(args.worker_id.clone());
    cfg.byte_budget_bytes = args.memory_limit_bytes;
    cfg.max_byte_budget_bytes = max_byte_budget_bytes;
    cfg.poll_interval = Duration::from_millis(args.poll_interval_ms);
    cfg.heartbeat_interval = args.heartbeat_interval_ms.map(Duration::from_millis);
    cfg.allowed_backup_dir = args.allowed_backup_dir;
    cfg.kek_provider =
        resolve_worker_kek_provider(args.kek_file.as_deref(), FileKekProvider::from_env)?;
    cfg.external_secret_stores = Arc::new(
        load_external_secret_stores_from_env()
            .context("failed to initialize external secret store backends from environment")?,
    );
    cfg.probe_policy = probe_policy;
    if probe_policy.allow_loopback {
        tracing::warn!(
            "DEV-ONLY: --allow-loopback-probes is enabled; worker-side probes may target loopback addresses (127.0.0.0/8, ::1, localhost). Never enable this flag in production."
        );
    }
    let metrics = WorkerMetrics::new();
    let runner = WorkerRunner::new(cfg)?.with_metrics(metrics.clone());

    let metrics_cancel = cancel.child_token();
    let metrics_handle = if let Some(addr) = metrics_bind {
        let (local_addr, handle) =
            spawn_worker_metrics_listener(addr, metrics, metrics_cancel.clone()).await?;
        if let Some(tx) = bound_metrics_tx {
            let _ = tx.send(local_addr);
        }
        Some(handle)
    } else {
        None
    };

    tracing::info!(
        worker_id = %args.worker_id,
        "unbak-worker starting discovery and partition lease loop"
    );
    let loop_result = runner
        .run_lease_loop_with_checkpoints(
            &client,
            None,
            &cancel,
            max_idle_polls,
            |part, part_cancel, _checkpoint_tracker, partition_budget| async move {
                if part_cancel.is_cancelled() {
                    return Err(unbak_worker::WorkerError::Core(
                        unbak_core::Error::Cancelled,
                    ));
                }
                tracing::info!(
                    partition_id = %part.partition_id,
                    table = %part.table_name,
                    memory_budget_bytes = partition_budget.stats().capacity,
                    "leased partition"
                );
                let manifest = PartitionWriteManifest {
                    partition_id: part.partition_id.clone(),
                    rows_in: 0,
                    rows_out: 0,
                    bytes_written: 0,
                    artifact_ids: vec![format!("noop-{}", part.partition_id)],
                };
                Ok((manifest, Vec::new()))
            },
        )
        .await;

    metrics_cancel.cancel();
    if let Some(handle) = metrics_handle {
        match handle.await {
            Ok(Ok(())) => {}
            Ok(Err(err)) => {
                tracing::warn!(error = %err, "worker Prometheus metrics listener exited with error");
            }
            Err(err) => {
                tracing::warn!(error = %err, "worker Prometheus metrics listener task join failed");
            }
        }
    }
    let completed = loop_result?;

    tracing::info!(completed_items = completed, "unbak-worker stopped cleanly");
    Ok(completed)
}

fn resolve_worker_kek_provider<F>(
    kek_file: Option<&Path>,
    env_loader: F,
) -> anyhow::Result<Option<Arc<dyn KekProvider>>>
where
    F: FnOnce() -> unbak_keys::Result<FileKekProvider>,
{
    if let Some(kek_path) = kek_file {
        let provider = FileKekProvider::from_path(kek_path, true)
            .with_context(|| format!("failed to load KEK file `{}`", kek_path.display()))?;
        return Ok(Some(Arc::new(provider)));
    }

    match env_loader() {
        Ok(provider) => Ok(Some(Arc::new(provider))),
        Err(unbak_keys::KeyError::MissingEnvVar { .. }) => {
            tracing::warn!(
                env_var = unbak_keys::UNBAK_KEK_FILE_ENV,
                "neither --kek-file nor UNBAK_KEK_FILE is set; secret-backed probes will fail until both unbak-worker (--kek-file or UNBAK_KEK_FILE) and unbak-server (UNBAK_KEK_FILE) share the same KEK file"
            );
            Ok(None)
        }
        Err(err) => {
            Err(anyhow::anyhow!(err)).context("failed to load KEK file from UNBAK_KEK_FILE")
        }
    }
}

async fn wait_for_shutdown_signal() {
    #[cfg(unix)]
    {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut sigterm) => {
                tokio::select! {
                    _ = tokio::signal::ctrl_c() => {}
                    _ = sigterm.recv() => {}
                }
            }
            Err(_) => {
                let _ = tokio::signal::ctrl_c().await;
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| EnvFilter::new("unbak_worker=info,warn")),
        )
        .init();

    let args = WorkerArgs::parse();
    let cancel = CancellationToken::new();
    let cancel_signal = cancel.clone();
    tokio::spawn(async move {
        wait_for_shutdown_signal().await;
        tracing::info!("worker received shutdown signal");
        cancel_signal.cancel();
    });

    let _ = run_worker(args, cancel, None).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::collections::VecDeque;
    use std::sync::{Arc, Mutex};

    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use unbak_server::models::{LeasePartitionResponse, PartitionStatus, RunPartition};
    use uuid::Uuid;

    use super::*;

    fn http_json(body: &str) -> String {
        format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
    }

    #[tokio::test]
    async fn run_worker_loads_token_executes_leased_partition_and_handles_missing_token_file() {
        let tmp_dir = std::env::temp_dir().join(format!("unbak-worker-main-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&tmp_dir).expect("mkdir");
        let missing = tmp_dir.join("missing.tok");

        let bad_args = WorkerArgs::try_parse_from([
            "unbak-worker",
            "--token-file",
            missing.to_str().expect("str"),
        ])
        .expect("parse args");
        assert!(
            run_worker(bad_args, CancellationToken::new(), Some(1))
                .await
                .is_err()
        );

        let token_path = tmp_dir.join("worker.tok");
        std::fs::write(&token_path, "synthetic_worker_main_token\n").expect("write token");

        let row_id = Uuid::new_v4();
        let part = RunPartition {
            id: row_id,
            run_id: Uuid::new_v4(),
            partition_id: "part-main-1".to_owned(),
            table_schema: "dbo".to_owned(),
            table_name: "patients".to_owned(),
            spec: serde_json::json!({}),
            status: PartitionStatus::Leased,
            lease_owner: Some("w-main".to_owned()),
            lease_expires_at: None,
            next_attempt_at: None,
            attempts: 1,
            max_attempts: 3,
            checkpoint: None,
            write_manifest: None,
            error_kind: None,
            error_detail: None,
            failure_origin: None,
            error_category: None,
            started_at: None,
            finished_at: None,
            wave_index: None,
            attempt_history: Vec::new(),
            memory_limit_bytes: None,
        };
        let mut done_part = part.clone();
        done_part.status = PartitionStatus::Completed;

        let discovery_empty = http_json(r#"{"lease":null}"#);
        let responses = Arc::new(Mutex::new(VecDeque::from(vec![
            http_json(
                &serde_json::to_string(&serde_json::json!({
                    "kind": "partition",
                    "partition": part.clone(),
                }))
                .expect("json"),
            ),
            http_json(&serde_json::to_string(&done_part).expect("json")),
            http_json(r#"{"kind":"none"}"#),
        ])));

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let server_task = tokio::spawn(async move {
            loop {
                if responses.lock().expect("lock").is_empty() {
                    break;
                }
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = vec![0u8; 4096];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let resp = if req.contains("POST /api/worker/discovery/lease ")
                    || req.contains("POST /api/worker/probes/lease ")
                {
                    discovery_empty.clone()
                } else if req.contains("POST /api/worker/partitions/") && req.contains("/logs ") {
                    http_json(r#"{"accepted":0,"truncated":false,"total_retained":0}"#)
                } else {
                    let Some(next) = responses.lock().expect("lock").pop_front() else {
                        break;
                    };
                    next
                };
                let _ = sock.write_all(resp.as_bytes()).await;
                let _ = sock.shutdown().await;
            }
        });

        let args = WorkerArgs::try_parse_from([
            "unbak-worker",
            "--server-url",
            &format!("http://{addr}"),
            "--worker-id",
            "w-main",
            "--token-file",
            token_path.to_str().expect("str"),
            "--memory-limit-bytes",
            "1048576",
            "--poll-interval-ms",
            "5",
        ])
        .expect("parse args");

        let completed = run_worker(args, CancellationToken::new(), Some(1))
            .await
            .expect("run_worker");
        assert_eq!(completed, 1);
        server_task.await.expect("server join");

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn worker_args_requires_auth_mode_and_enforces_mutual_exclusion() {
        // Missing auth mode fails.
        assert!(WorkerArgs::try_parse_from(["unbak-worker"]).is_err());
        // Unpaired --username or --password-file fails.
        assert!(WorkerArgs::try_parse_from(["unbak-worker", "--username", "admin"]).is_err());
        assert!(
            WorkerArgs::try_parse_from(["unbak-worker", "--password-file", "/tmp/pw"]).is_err()
        );
        // Mixing --token-file with credentials fails.
        assert!(
            WorkerArgs::try_parse_from([
                "unbak-worker",
                "--token-file",
                "/tmp/tok",
                "--username",
                "admin",
                "--password-file",
                "/tmp/pw",
            ])
            .is_err()
        );
        // Valid token-file mode with optional --allowed-backup-dir.
        let parsed = WorkerArgs::try_parse_from([
            "unbak-worker",
            "--token-file",
            "/tmp/tok",
            "--allowed-backup-dir",
            "/var/lib/unbak/backups",
        ])
        .expect("parse --allowed-backup-dir");
        assert_eq!(
            parsed.allowed_backup_dir,
            Some(PathBuf::from("/var/lib/unbak/backups"))
        );
        // Valid credentials mode.
        assert!(
            WorkerArgs::try_parse_from([
                "unbak-worker",
                "--username",
                "admin",
                "--password-file",
                "/tmp/pw",
            ])
            .is_ok()
        );
    }

    #[tokio::test]
    async fn run_worker_exchanges_credentials_and_executes_leased_partition() {
        let tmp_dir = std::env::temp_dir().join(format!("unbak-worker-cred-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&tmp_dir).expect("mkdir");

        // Empty password file is rejected cleanly.
        let empty_pw = tmp_dir.join("empty.pw");
        std::fs::write(&empty_pw, "\r\n").expect("write empty");
        let empty_args = WorkerArgs::try_parse_from([
            "unbak-worker",
            "--username",
            "worker-svc",
            "--password-file",
            empty_pw.to_str().expect("str"),
        ])
        .expect("parse args");
        assert!(
            run_worker(empty_args, CancellationToken::new(), Some(1))
                .await
                .is_err()
        );

        let pw_path = tmp_dir.join("worker.pw");
        std::fs::write(&pw_path, "synthetic-worker-cli-pass\n").expect("write pw");

        let row_id = Uuid::new_v4();
        let part = RunPartition {
            id: row_id,
            run_id: Uuid::new_v4(),
            partition_id: "part-cred-1".to_owned(),
            table_schema: "dbo".to_owned(),
            table_name: "patients".to_owned(),
            spec: serde_json::json!({}),
            status: PartitionStatus::Leased,
            lease_owner: Some("w-cred".to_owned()),
            lease_expires_at: None,
            next_attempt_at: None,
            attempts: 1,
            max_attempts: 3,
            checkpoint: None,
            write_manifest: None,
            error_kind: None,
            error_detail: None,
            failure_origin: None,
            error_category: None,
            started_at: None,
            finished_at: None,
            wave_index: None,
            attempt_history: Vec::new(),
            memory_limit_bytes: None,
        };
        let mut done_part = part.clone();
        done_part.status = PartitionStatus::Completed;

        let discovery_empty = http_json(r#"{"lease":null}"#);
        let work_lease_not_found = concat!(
            "HTTP/1.1 404 Not Found\r\n",
            "Content-Type: application/json\r\n",
            "Content-Length: 30\r\n",
            "Connection: close\r\n\r\n",
            r#"{"error":{"code":"not_found"}}"#,
        );
        let responses = Arc::new(Mutex::new(VecDeque::from(vec![
            http_json(r#"{"access_token":"unbak_pqt_cli_minted"}"#),
            http_json(
                &serde_json::to_string(&LeasePartitionResponse {
                    partition: Some(part.clone()),
                })
                .expect("json"),
            ),
            http_json(&serde_json::to_string(&done_part).expect("json")),
            http_json(
                &serde_json::to_string(&LeasePartitionResponse { partition: None }).expect("json"),
            ),
        ])));

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let server_task = tokio::spawn(async move {
            loop {
                if responses.lock().expect("lock").is_empty() {
                    break;
                }
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = vec![0u8; 4096];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let resp = if req.contains("POST /api/worker/work/lease ") {
                    work_lease_not_found.to_owned()
                } else if req.contains("POST /api/worker/discovery/lease ")
                    || req.contains("POST /api/worker/probes/lease ")
                {
                    discovery_empty.clone()
                } else if req.contains("POST /api/worker/partitions/") && req.contains("/logs ") {
                    http_json(r#"{"accepted":0,"truncated":false,"total_retained":0}"#)
                } else {
                    let Some(next) = responses.lock().expect("lock").pop_front() else {
                        break;
                    };
                    next
                };
                let _ = sock.write_all(resp.as_bytes()).await;
                let _ = sock.shutdown().await;
            }
        });

        let args = WorkerArgs::try_parse_from([
            "unbak-worker",
            "--server-url",
            &format!("http://{addr}"),
            "--worker-id",
            "w-cred",
            "--username",
            "worker-svc",
            "--password-file",
            pw_path.to_str().expect("str"),
            "--memory-limit-bytes",
            "1048576",
            "--poll-interval-ms",
            "5",
        ])
        .expect("parse args");

        let completed = run_worker(args, CancellationToken::new(), Some(1))
            .await
            .expect("run_worker with credentials");
        assert_eq!(completed, 1);
        server_task.await.expect("server join");

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[derive(Clone)]
    struct SharedLogBuffer(Arc<Mutex<Vec<u8>>>);

    impl std::io::Write for SharedLogBuffer {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0
                .lock()
                .expect("lock log buffer")
                .extend_from_slice(buf);
            Ok(buf.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for SharedLogBuffer {
        type Writer = Self;

        fn make_writer(&'a self) -> Self::Writer {
            self.clone()
        }
    }

    #[test]
    fn resolve_worker_kek_provider_warns_when_unset_and_fails_closed_on_invalid_file() {
        let tmp_dir = std::env::temp_dir().join(format!("unbak-worker-kek-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&tmp_dir).expect("mkdir");

        // 1. Neither --kek-file nor UNBAK_KEK_FILE set -> returns None and emits startup warning.
        let buf = Arc::new(Mutex::new(Vec::new()));
        let subscriber = tracing_subscriber::fmt()
            .with_ansi(false)
            .with_max_level(tracing::Level::WARN)
            .with_writer(SharedLogBuffer(Arc::clone(&buf)))
            .finish();
        let resolved = tracing::subscriber::with_default(subscriber, || {
            resolve_worker_kek_provider(None, || {
                Err(unbak_keys::KeyError::MissingEnvVar {
                    var: unbak_keys::UNBAK_KEK_FILE_ENV,
                })
            })
        })
        .expect("missing env var should succeed with None");
        assert!(resolved.is_none());
        let logged = String::from_utf8(buf.lock().expect("lock").clone()).expect("utf8");
        assert!(
            logged.contains("WARN")
                && logged.contains("secret-backed probes")
                && logged.contains("--kek-file")
                && logged.contains("UNBAK_KEK_FILE")
                && logged.contains("unbak-server"),
            "expected startup warning mentioning secret-backed probes and shared KEK config, got: {logged}"
        );

        // 2. Missing explicit --kek-file fails closed.
        let missing_path = tmp_dir.join("missing.kek");
        let err = resolve_worker_kek_provider(Some(&missing_path), || {
            Err(unbak_keys::KeyError::MissingEnvVar {
                var: unbak_keys::UNBAK_KEK_FILE_ENV,
            })
        })
        .err()
        .expect("missing --kek-file must fail closed");
        assert!(err.to_string().contains("failed to load KEK file"));

        // 3. Valid --kek-file loads without emitting a warning or leaking key material.
        let valid_path = tmp_dir.join("valid.kek");
        let synthetic_key_hex = "5a".repeat(unbak_keys::KEK_LEN);
        std::fs::write(
            &valid_path,
            format!(
                "{{\"active_kek_id\":\"dev-kek-01\",\"keys\":{{\"dev-kek-01\":\"{synthetic_key_hex}\"}}}}"
            ),
        )
        .expect("write valid kek");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            std::fs::set_permissions(&valid_path, std::fs::Permissions::from_mode(0o400))
                .expect("chmod 0400");
        }
        let valid_buf = Arc::new(Mutex::new(Vec::new()));
        let valid_sub = tracing_subscriber::fmt()
            .with_ansi(false)
            .with_max_level(tracing::Level::WARN)
            .with_writer(SharedLogBuffer(Arc::clone(&valid_buf)))
            .finish();
        let loaded = tracing::subscriber::with_default(valid_sub, || {
            resolve_worker_kek_provider(Some(&valid_path), || {
                Err(unbak_keys::KeyError::MissingEnvVar {
                    var: unbak_keys::UNBAK_KEK_FILE_ENV,
                })
            })
        })
        .expect("valid --kek-file must load");
        assert!(loaded.is_some());
        let valid_logged =
            String::from_utf8(valid_buf.lock().expect("lock").clone()).expect("utf8");
        assert!(
            valid_logged.is_empty(),
            "expected no warning when valid KEK file is loaded, got: {valid_logged}"
        );

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn worker_probe_policy_flags_default_deny_and_wire_explicit_opt_ins() {
        let default_args =
            WorkerArgs::try_parse_from(["unbak-worker", "--token-file", "/tmp/worker.tok"])
                .expect("parse defaults");
        assert!(!default_args.allow_private_probe_networks);
        assert!(!default_args.allow_loopback_probes);
        assert_eq!(default_args.probe_policy(), ProbePolicy::strict());

        let private_args = WorkerArgs::try_parse_from([
            "unbak-worker",
            "--token-file",
            "/tmp/worker.tok",
            "--allow-private-probe-networks",
        ])
        .expect("parse private flag");
        assert_eq!(
            private_args.probe_policy(),
            ProbePolicy {
                allow_private_networks: true,
                allow_loopback: false,
            }
        );

        let loopback_args = WorkerArgs::try_parse_from([
            "unbak-worker",
            "--token-file",
            "/tmp/worker.tok",
            "--allow-loopback-probes",
        ])
        .expect("parse loopback flag");
        assert_eq!(
            loopback_args.probe_policy(),
            ProbePolicy {
                allow_private_networks: false,
                allow_loopback: true,
            }
        );

        let hb_args = WorkerArgs::try_parse_from([
            "unbak-worker",
            "--token-file",
            "/tmp/worker.tok",
            "--heartbeat-interval-ms",
            "2000",
        ])
        .expect("parse heartbeat interval flag");
        assert_eq!(hb_args.heartbeat_interval_ms, Some(2000));
        assert_eq!(default_args.heartbeat_interval_ms, None);
    }

    #[test]
    fn max_memory_limit_bytes_flag_env_fallback_and_validation() {
        let default_bytes = 64 * 1024 * 1024;
        let cap_512_mib = 512 * 1024 * 1024;

        // CLI flag parses cleanly.
        let args = WorkerArgs::try_parse_from([
            "unbak-worker",
            "--token-file",
            "/tmp/worker.tok",
            "--max-memory-limit-bytes",
            "536870912",
        ])
        .expect("parse --max-memory-limit-bytes");
        assert_eq!(args.max_memory_limit_bytes, Some(cap_512_mib));

        // Env fallback works when CLI flag is omitted; blank env is ignored.
        assert_eq!(
            resolve_and_validate_memory_limits(
                default_bytes,
                None,
                Some(OsString::from("536870912"))
            )
            .expect("valid env ceiling"),
            Some(cap_512_mib)
        );
        assert_eq!(
            resolve_and_validate_memory_limits(default_bytes, None, Some(OsString::from("   ")))
                .expect("blank env treated as unset"),
            None
        );

        // CLI flag overrides env var.
        assert_eq!(
            resolve_and_validate_memory_limits(
                default_bytes,
                Some(128 * 1024 * 1024),
                Some(OsString::from("536870912")),
            )
            .expect("cli overrides env"),
            Some(128 * 1024 * 1024)
        );

        // Ceiling below default byte_budget_bytes fails with a clear error.
        let below_err =
            resolve_and_validate_memory_limits(default_bytes, Some(32 * 1024 * 1024), None)
                .expect_err("ceiling below default must fail");
        assert!(
            below_err.to_string().contains("--max-memory-limit-bytes")
                && below_err.to_string().contains("--memory-limit-bytes"),
            "unexpected error: {below_err}"
        );

        // Ceiling above MAX_BUDGET_CAPACITY fails with a clear error.
        let above_err = resolve_and_validate_memory_limits(
            default_bytes,
            Some(MAX_BUDGET_CAPACITY.saturating_add(1)),
            None,
        )
        .expect_err("ceiling above MAX_BUDGET_CAPACITY must fail");
        assert!(
            above_err.to_string().contains("MAX_BUDGET_CAPACITY"),
            "unexpected error: {above_err}"
        );

        // Non-numeric env var fails closed with env var name.
        let bad_env = resolve_and_validate_memory_limits(
            default_bytes,
            None,
            Some(OsString::from("not-a-number")),
        )
        .expect_err("non-numeric env must fail");
        assert!(
            bad_env
                .to_string()
                .contains(UNBAK_WORKER_MAX_MEMORY_LIMIT_BYTES_ENV),
            "unexpected error: {bad_env}"
        );
    }

    #[tokio::test]
    async fn run_worker_with_max_memory_limit_bytes_reports_telemetry_and_allows_512_mib_run() {
        let tmp_dir = std::env::temp_dir().join(format!("unbak-worker-memcap-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&tmp_dir).expect("mkdir");
        let token_path = tmp_dir.join("worker.tok");
        std::fs::write(&token_path, "synthetic_worker_memcap_token\n").expect("write token");

        let cap_512_mib: usize = 512 * 1024 * 1024;
        let default_64_mib: usize = 64 * 1024 * 1024;

        let row_id = Uuid::new_v4();
        let part = RunPartition {
            id: row_id,
            run_id: Uuid::new_v4(),
            partition_id: "part-memcap-1".to_owned(),
            table_schema: "dbo".to_owned(),
            table_name: "patients".to_owned(),
            spec: serde_json::json!({}),
            status: PartitionStatus::Leased,
            lease_owner: Some("w-memcap".to_owned()),
            lease_expires_at: None,
            next_attempt_at: None,
            attempts: 1,
            max_attempts: 3,
            checkpoint: None,
            write_manifest: None,
            error_kind: None,
            error_detail: None,
            failure_origin: None,
            error_category: None,
            started_at: None,
            finished_at: None,
            wave_index: None,
            attempt_history: Vec::new(),
            memory_limit_bytes: Some(cap_512_mib as u64),
        };
        let mut done_part = part.clone();
        done_part.status = PartitionStatus::Completed;

        let captured_lease_bodies = Arc::new(Mutex::new(Vec::<serde_json::Value>::new()));
        let captured_for_server = Arc::clone(&captured_lease_bodies);
        let responses = Arc::new(Mutex::new(VecDeque::from(vec![
            http_json(
                &serde_json::to_string(&serde_json::json!({
                    "kind": "partition",
                    "partition": part.clone(),
                }))
                .expect("json"),
            ),
            http_json(&serde_json::to_string(&done_part).expect("json")),
            http_json(r#"{"kind":"none"}"#),
        ])));

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let server_task = tokio::spawn(async move {
            loop {
                if responses.lock().expect("lock").is_empty() {
                    break;
                }
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = vec![0u8; 8192];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                if req.contains("POST /api/worker/work/lease ")
                    && let Some((_, body)) = req.split_once("\r\n\r\n")
                    && let Ok(parsed) = serde_json::from_str::<serde_json::Value>(body.trim())
                {
                    captured_for_server.lock().expect("lock").push(parsed);
                }
                let resp = if req.contains("POST /api/worker/partitions/") && req.contains("/logs ")
                {
                    http_json(r#"{"accepted":0,"truncated":false,"total_retained":0}"#)
                } else {
                    let Some(next) = responses.lock().expect("lock").pop_front() else {
                        break;
                    };
                    next
                };
                let _ = sock.write_all(resp.as_bytes()).await;
                let _ = sock.shutdown().await;
            }
        });

        let args = WorkerArgs::try_parse_from([
            "unbak-worker",
            "--server-url",
            &format!("http://{addr}"),
            "--worker-id",
            "w-memcap",
            "--token-file",
            token_path.to_str().expect("str"),
            "--memory-limit-bytes",
            &default_64_mib.to_string(),
            "--max-memory-limit-bytes",
            &cap_512_mib.to_string(),
            "--poll-interval-ms",
            "5",
        ])
        .expect("parse args");

        let completed =
            run_worker_with_env_max_memory(args, None, CancellationToken::new(), Some(1))
                .await
                .expect("run_worker with 512 MiB ceiling");
        assert_eq!(completed, 1);
        server_task.await.expect("server join");

        let bodies = captured_lease_bodies.lock().expect("lock");
        assert!(
            !bodies.is_empty(),
            "expected at least one captured work lease request"
        );
        assert_eq!(
            bodies[0]["default_memory_limit_bytes"].as_u64(),
            Some(default_64_mib as u64)
        );
        assert_eq!(
            bodies[0]["effective_memory_ceiling_bytes"].as_u64(),
            Some(cap_512_mib as u64)
        );

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn worker_metrics_bind_flag_and_env_fallback() {
        assert_eq!(resolve_worker_metrics_bind(None, None).expect("none"), None);
        assert_eq!(
            resolve_worker_metrics_bind(None, Some(std::ffi::OsStr::new("  "))).expect("blank"),
            None
        );
        let env_addr: SocketAddr = "127.0.0.1:9464".parse().expect("addr");
        assert_eq!(
            resolve_worker_metrics_bind(None, Some(std::ffi::OsStr::new("127.0.0.1:9464")))
                .expect("env"),
            Some(env_addr)
        );
        let cli_addr: SocketAddr = "127.0.0.1:9466".parse().expect("cli");
        assert_eq!(
            resolve_worker_metrics_bind(
                Some(cli_addr),
                Some(std::ffi::OsStr::new("127.0.0.1:9464"))
            )
            .expect("cli precedence"),
            Some(cli_addr)
        );
        assert!(
            resolve_worker_metrics_bind(None, Some(std::ffi::OsStr::new("not-an-addr"))).is_err()
        );

        let parsed = WorkerArgs::try_parse_from([
            "unbak-worker",
            "--token-file",
            "/tmp/worker.tok",
            "--metrics-bind",
            "127.0.0.1:9464",
        ])
        .expect("parse --metrics-bind");
        assert_eq!(parsed.metrics_bind, Some(env_addr));
    }

    #[tokio::test]
    async fn worker_metrics_listener_serves_partition_and_budget_metrics() {
        let tmp_dir = std::env::temp_dir().join(format!("unbak-worker-metrics-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&tmp_dir).expect("mkdir");
        let token_path = tmp_dir.join("worker.tok");
        std::fs::write(&token_path, "synthetic_worker_metrics_token\n").expect("write token");

        let row_id = Uuid::new_v4();
        let part = RunPartition {
            id: row_id,
            run_id: Uuid::new_v4(),
            partition_id: "part-metrics-1".to_owned(),
            table_schema: "dbo".to_owned(),
            table_name: "patients".to_owned(),
            spec: serde_json::json!({}),
            status: PartitionStatus::Leased,
            lease_owner: Some("w-metrics".to_owned()),
            lease_expires_at: None,
            next_attempt_at: None,
            attempts: 1,
            max_attempts: 3,
            checkpoint: None,
            write_manifest: None,
            error_kind: None,
            error_detail: None,
            failure_origin: None,
            error_category: None,
            started_at: None,
            finished_at: None,
            wave_index: None,
            attempt_history: Vec::new(),
            memory_limit_bytes: None,
        };
        let mut done_part = part.clone();
        done_part.status = PartitionStatus::Completed;

        let responses = Arc::new(Mutex::new(VecDeque::from(vec![
            http_json(
                &serde_json::to_string(&serde_json::json!({
                    "kind": "partition",
                    "partition": part.clone(),
                }))
                .expect("json"),
            ),
            http_json(&serde_json::to_string(&done_part).expect("json")),
        ])));

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let cp_addr = listener.local_addr().expect("addr");
        let cp_cancel = CancellationToken::new();
        let cp_cancel_task = cp_cancel.clone();
        let server_task = tokio::spawn(async move {
            loop {
                tokio::select! {
                    () = cp_cancel_task.cancelled() => break,
                    accepted = listener.accept() => {
                        let Ok((mut sock, _)) = accepted else {
                            break;
                        };
                        let mut buf = vec![0u8; 4096];
                        let n = sock.read(&mut buf).await.unwrap_or(0);
                        let req = String::from_utf8_lossy(&buf[..n]);
                        let resp = if req.contains("POST /api/worker/partitions/") && req.contains("/logs ") {
                            http_json(r#"{"accepted":0,"truncated":false,"total_retained":0}"#)
                        } else if let Some(next) = responses.lock().expect("lock").pop_front() {
                            next
                        } else {
                            http_json(r#"{"kind":"none"}"#)
                        };
                        let _ = sock.write_all(resp.as_bytes()).await;
                        let _ = sock.shutdown().await;
                    }
                }
            }
        });

        let args = WorkerArgs::try_parse_from([
            "unbak-worker",
            "--server-url",
            &format!("http://{cp_addr}"),
            "--worker-id",
            "w-metrics",
            "--token-file",
            token_path.to_str().expect("str"),
            "--memory-limit-bytes",
            "1048576",
            "--poll-interval-ms",
            "20",
            "--metrics-bind",
            "127.0.0.1:0",
        ])
        .expect("parse args");
        let metrics_bind = args.metrics_bind;
        let cancel = CancellationToken::new();
        let (bound_tx, bound_rx) = tokio::sync::oneshot::channel();
        let worker_cancel = cancel.clone();
        let scrape_cancel = cancel.clone();
        let cp_cancel_scrape = cp_cancel.clone();

        let worker_fut = run_worker_with_options(
            args,
            None,
            metrics_bind,
            Some(bound_tx),
            worker_cancel,
            None,
        );
        let scrape_fut = async move {
            let metrics_addr = bound_rx.await.expect("receive bound metrics addr");
            let http = reqwest::Client::new();

            // Poll /metrics until the leased partition completes.
            let mut last_body = String::new();
            let mut saw_completed = false;
            for _ in 0..50 {
                let resp = http
                    .get(format!("http://{metrics_addr}/metrics"))
                    .send()
                    .await
                    .expect("GET /metrics");
                assert_eq!(resp.status(), reqwest::StatusCode::OK);
                let ct = resp
                    .headers()
                    .get(reqwest::header::CONTENT_TYPE)
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("");
                assert_eq!(ct, unbak_worker::PROMETHEUS_CONTENT_TYPE);
                last_body = resp.text().await.expect("metrics text");
                if last_body.contains("unbak_worker_partitions_completed_total 1") {
                    saw_completed = true;
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            assert!(
                saw_completed,
                "expected completed partition metric in:\n{last_body}"
            );
            assert!(
                last_body.contains("unbak_worker_partitions_leased_total 1"),
                "expected leased partition counter in:\n{last_body}"
            );
            assert!(
                last_body.contains("unbak_worker_partitions_failed_total 0"),
                "expected failed partition counter in:\n{last_body}"
            );
            assert!(
                last_body.contains("unbak_worker_poll_iterations_total "),
                "expected poll iterations counter in:\n{last_body}"
            );
            assert!(
                last_body.contains("unbak_worker_byte_budget_capacity_bytes 1048576"),
                "expected byte budget capacity gauge in:\n{last_body}"
            );
            assert!(
                last_body.contains("unbak_worker_byte_budget_in_use_bytes 0"),
                "expected byte budget in-use gauge in:\n{last_body}"
            );
            assert!(
                last_body.contains("unbak_worker_build_info{version=\""),
                "expected worker build info in:\n{last_body}"
            );

            scrape_cancel.cancel();
            cp_cancel_scrape.cancel();
        };

        let (worker_res, ()) = tokio::join!(worker_fut, scrape_fut);
        let completed = worker_res.expect("worker exit cleanly");
        assert_eq!(completed, 1);
        server_task.await.expect("join mock control plane");

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }
}
