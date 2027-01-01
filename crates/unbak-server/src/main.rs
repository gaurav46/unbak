//! Binary entrypoint for `unbak-server`.

#![forbid(unsafe_code)]

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use anyhow::Context;
use clap::Parser;
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper_util::rt::{TokioIo, TokioTimer};
use hyper_util::service::TowerToHyperService;
use tokio_util::sync::CancellationToken;
use tower::ServiceExt as _;
use tracing_subscriber::EnvFilter;
use unbak_core::{SecretBytes, Zeroizing};
use unbak_server::models::{
    MAX_SESSION_INACTIVITY_TIMEOUT_SECS, MAX_SESSION_MAX_LENGTH_HOURS, Role, SmtpTlsMode,
    SystemStatusResponse,
};
use unbak_server::notifications::{NotificationDispatcherConfig, spawn_notification_dispatcher};
use unbak_server::{
    AppState, DEFAULT_SCHEDULER_TICK_INTERVAL, DEFAULT_WORKER_SWEEP_INTERVAL, EventHub,
    InMemoryStore, MetadataStore, NewUser, OidcConfig, OidcEnvInput, OidcRuntime, ProbePolicy,
    ServerMetrics, StoreInitError, build_metrics_router, build_router, dummy_password_hash_async,
    normalize_console_origin, secret_string, spawn_scheduler, spawn_worker_fleet_sweeper,
};

/// Default timeout for reading HTTP/1 request headers before closing stalled connections.
const DEFAULT_HTTP1_HEADER_READ_TIMEOUT: Duration = Duration::from_secs(10);

/// CLI value enum for workspace SMTP relay transport encryption mode.
#[derive(Debug, Clone, Copy, PartialEq, Eq, clap::ValueEnum)]
enum CliSmtpTlsMode {
    /// Opportunistic/explicit upgrade via STARTTLS (typically port 587).
    Starttls,
    /// Implicit TLS from connection start (typically port 465).
    Tls,
}

impl From<CliSmtpTlsMode> for SmtpTlsMode {
    fn from(mode: CliSmtpTlsMode) -> Self {
        match mode {
            CliSmtpTlsMode::Starttls => Self::StartTls,
            CliSmtpTlsMode::Tls => Self::Tls,
        }
    }
}

#[derive(Debug, Parser)]
#[command(
    name = "unbak-server",
    version,
    about = "unbak control-plane HTTP API server"
)]
struct ServerArgs {
    /// Socket address to bind the HTTP API server on.
    #[arg(long, default_value = "127.0.0.1:8080")]
    bind: SocketAddr,

    /// Optional socket address to bind the dedicated Prometheus `/metrics` scrape listener on
    /// (e.g. `127.0.0.1:9464`). Falls back to `UNBAK_METRICS_BIND` when omitted. When unset, no
    /// metrics port is opened.
    #[arg(long)]
    metrics_bind: Option<SocketAddr>,

    /// Explicit allowed CORS origins (repeatable; empty = same-origin only).
    #[arg(long = "cors-origin")]
    cors_origins: Vec<String>,

    /// Explicit canonical public console origin (e.g. `https://console.example.com`, without path,
    /// query, fragment, trailing slash, or userinfo) preferred over request `Origin` headers when
    /// building absolute links in transactional emails (invitations and password resets). Falls
    /// back to `UNBAK_PUBLIC_URL` when omitted.
    #[arg(long)]
    public_url: Option<String>,

    /// Optional local dev bootstrap admin username; requires `--bootstrap-admin-password-file`
    /// (both flags must be provided together; never use static dev credentials in prod).
    #[arg(long, requires = "bootstrap_admin_password_file")]
    bootstrap_admin_user: Option<String>,

    /// Path to a file containing the bootstrap admin password; requires `--bootstrap-admin-user`
    /// (both flags must be provided together; preferred over CLI flags/env).
    #[arg(long, requires = "bootstrap_admin_user")]
    bootstrap_admin_password_file: Option<std::path::PathBuf>,

    /// Optional bootstrap approver username (provisions initial `approver` role under strict SoD);
    /// requires `--bootstrap-approver-password-file` (both flags must be provided together).
    #[arg(long, requires = "bootstrap_approver_password_file")]
    bootstrap_approver_user: Option<String>,

    /// Path to a file containing the bootstrap approver password; requires
    /// `--bootstrap-approver-user` (both flags must be provided together).
    #[arg(long, requires = "bootstrap_approver_user")]
    bootstrap_approver_password_file: Option<std::path::PathBuf>,

    /// Optional bootstrap worker username (provisions a service account with the built-in
    /// `operator` role: `catalog:read`, `connections:manage`, `pipelines:manage`,
    /// `pipelines:dry_run`, `runs:execute`, and `notifications:manage`); requires
    /// `--bootstrap-worker-password-file` (both flags must be provided together).
    #[arg(long, requires = "bootstrap_worker_password_file")]
    bootstrap_worker_user: Option<String>,

    /// Path to a file containing the bootstrap worker password; requires `--bootstrap-worker-user`
    /// (both flags must be provided together).
    #[arg(long, requires = "bootstrap_worker_user")]
    bootstrap_worker_password_file: Option<std::path::PathBuf>,

    /// Explicit allowed directory prefix for absolute local `mssql-bak` connection paths.
    #[arg(long)]
    allowed_backup_dir: Option<std::path::PathBuf>,

    /// Allow control-plane pre-flight hostname checks and outbound notification webhooks to target
    /// RFC 1918, CGNAT, and IPv6 ULA private networks. Loopback, link-local, and cloud metadata
    /// addresses remain blocked. Live data-plane probes are governed independently by
    /// `unbak-worker --allow-private-probe-networks`.
    #[arg(long, default_value_t = false)]
    probe_allow_private_networks: bool,

    /// DEV-ONLY: allow control-plane pre-flight hostname checks and outbound notification webhooks
    /// to target loopback addresses (`127.0.0.0/8`, `::1`, `localhost`). Never enable in
    /// production; link-local and cloud metadata addresses remain unconditionally blocked. Live
    /// data-plane probes are governed independently by `unbak-worker --allow-loopback-probes`.
    #[arg(long, default_value_t = false)]
    probe_allow_loopback: bool,

    /// Optional workspace SMTP relay hostname for outbound `email` notification channels.
    /// Requires `--smtp-from`.
    #[arg(long, requires = "smtp_from")]
    smtp_host: Option<String>,

    /// TCP port for the workspace SMTP relay (default: 587 for STARTTLS; use 465 for implicit TLS).
    #[arg(long, default_value_t = 587)]
    smtp_port: u16,

    /// Transport encryption mode for the workspace SMTP relay (`starttls` or `tls`).
    #[arg(long, value_enum, default_value_t = CliSmtpTlsMode::Starttls)]
    smtp_tls_mode: CliSmtpTlsMode,

    /// Verified sender (`From:`) email address for outbound alert emails. Requires `--smtp-host`.
    #[arg(long, requires = "smtp_host")]
    smtp_from: Option<String>,

    /// Optional SMTP authentication username for the workspace SMTP relay. Requires `--smtp-host`.
    #[arg(long, requires = "smtp_host")]
    smtp_username: Option<String>,

    /// Optional path to a file containing the SMTP relay password; encrypted at rest in
    /// `unbak-keys` under purpose `smtp_credential`. Requires `--smtp-host`.
    #[arg(long, requires = "smtp_host")]
    smtp_password_file: Option<std::path::PathBuf>,
    /// Seed the built-in synthetic healthcare sample dataset (source connection, target sink,
    /// discovered snapshot, 4 catalog tables, and 5 masked classification suggestions) at startup.
    #[arg(long, default_value_t = false)]
    seed_sample_dataset: bool,

    /// Enable opt-in self-service account registration on the sign-in screen (default: false).
    /// Requires at least one `--signup-allowed-domain` (or `UNBAK_SIGNUP_ALLOWED_EMAIL_DOMAINS`).
    /// Falls back to `UNBAK_SIGNUP_ENABLED` when omitted.
    #[arg(long, default_value_t = false)]
    signup_enabled: bool,

    /// Allowed corporate email domain for self-service signup (repeatable, e.g.
    /// `--signup-allowed-domain acme.com`). Falls back to `UNBAK_SIGNUP_ALLOWED_EMAIL_DOMAINS`
    /// (comma-separated) when omitted.
    #[arg(long = "signup-allowed-domain")]
    signup_allowed_domains: Vec<String>,

    /// Default non-high-risk RBAC role slug assigned to self-registered users (default: `viewer`).
    /// Falls back to `UNBAK_SIGNUP_DEFAULT_ROLE` when omitted.
    #[arg(long)]
    signup_default_role: Option<String>,
}

async fn bootstrap_account(
    store: &InMemoryStore,
    username: &str,
    display_name: &str,
    pw_path: &std::path::Path,
    roles: Vec<Role>,
) -> anyhow::Result<uuid::Uuid> {
    if username.trim().is_empty() {
        anyhow::bail!("bootstrap username for {display_name} must not be empty or whitespace-only");
    }
    let raw_pw = Zeroizing::new(std::fs::read_to_string(pw_path).with_context(|| {
        format!(
            "failed to read bootstrap password file `{}`",
            pw_path.display()
        )
    })?);
    let trimmed_pw = raw_pw.trim_end_matches(&['\r', '\n'][..]);
    if trimmed_pw.trim().is_empty() {
        anyhow::bail!(
            "bootstrap password file `{}` must not be empty or whitespace-only",
            pw_path.display()
        );
    }
    let trimmed = secret_string(trimmed_pw);
    let password_hash = store.argon2_limiter().hash_password_async(trimmed).await?;
    let profile = store
        .create_user(NewUser {
            username: username.to_owned(),
            display_name: display_name.to_owned(),
            password_hash,
            roles,
        })
        .await?;
    Ok(profile.id)
}

struct BuiltApp {
    router: axum::Router,
    store: Arc<dyn MetadataStore>,
    events: EventHub,
    probe_policy: ProbePolicy,
    metrics: ServerMetrics,
    metrics_bind: Option<SocketAddr>,
    #[cfg(test)]
    public_url: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct StorageEnvPresence {
    database_url_set: bool,
    db_max_connections_set: bool,
    public_url: Option<std::ffi::OsString>,
    oidc: OidcEnvInput,
    metrics_bind: Option<std::ffi::OsString>,
    signup_enabled: Option<std::ffi::OsString>,
    signup_allowed_domains: Option<std::ffi::OsString>,
    signup_default_role: Option<std::ffi::OsString>,
    session_inactivity_timeout_secs: Option<std::ffi::OsString>,
    session_max_length_hours: Option<std::ffi::OsString>,
}

impl StorageEnvPresence {
    fn from_env() -> Self {
        Self {
            database_url_set: env_var_is_non_empty("DATABASE_URL"),
            db_max_connections_set: env_var_is_non_empty("UNBAK_DB_MAX_CONNECTIONS"),
            public_url: std::env::var_os("UNBAK_PUBLIC_URL"),
            oidc: OidcEnvInput {
                enabled: std::env::var_os("UNBAK_OIDC_ENABLED"),
                issuer_url: std::env::var_os("UNBAK_OIDC_ISSUER_URL"),
                client_id: std::env::var_os("UNBAK_OIDC_CLIENT_ID"),
                client_secret: std::env::var_os("UNBAK_OIDC_CLIENT_SECRET"),
                redirect_url: std::env::var_os("UNBAK_OIDC_REDIRECT_URL"),
                scopes: std::env::var_os("UNBAK_OIDC_SCOPES"),
                groups_claim: std::env::var_os("UNBAK_OIDC_GROUPS_CLAIM"),
                role_mapping_json: std::env::var_os("UNBAK_OIDC_ROLE_MAPPING_JSON"),
                cookie_secure: std::env::var_os("UNBAK_OIDC_COOKIE_SECURE"),
                legacy_cookie_secure: std::env::var_os("UNBAK_COOKIE_SECURE"),
                session_ttl_hours: std::env::var_os("UNBAK_OIDC_SESSION_TTL_HOURS"),
                legacy_session_ttl_hours: std::env::var_os("UNBAK_SESSION_TTL_HOURS"),
                require_sso_auth: std::env::var_os("UNBAK_OIDC_REQUIRE_SSO_AUTH"),
            },
            metrics_bind: std::env::var_os("UNBAK_METRICS_BIND"),
            signup_enabled: std::env::var_os("UNBAK_SIGNUP_ENABLED"),
            signup_allowed_domains: std::env::var_os("UNBAK_SIGNUP_ALLOWED_EMAIL_DOMAINS"),
            signup_default_role: std::env::var_os("UNBAK_SIGNUP_DEFAULT_ROLE"),
            session_inactivity_timeout_secs: std::env::var_os(
                "UNBAK_SESSION_INACTIVITY_TIMEOUT_SECS",
            ),
            session_max_length_hours: std::env::var_os("UNBAK_SESSION_MAX_LENGTH_HOURS"),
        }
    }
}

fn resolve_startup_metrics_bind(
    bind: SocketAddr,
    cli_metrics_bind: Option<SocketAddr>,
    env_metrics_bind: Option<&std::ffi::OsStr>,
) -> anyhow::Result<Option<SocketAddr>> {
    let resolved = if let Some(addr) = cli_metrics_bind {
        Some(addr)
    } else if let Some(raw_os) = env_metrics_bind {
        let raw = raw_os.to_str().ok_or_else(|| {
            anyhow::anyhow!("invalid UNBAK_METRICS_BIND: value must be valid UTF-8")
        })?;
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            None
        } else {
            let parsed: SocketAddr = trimmed.parse().with_context(|| {
                format!(
                    "invalid UNBAK_METRICS_BIND `{trimmed}`: expected a socket address (e.g. 127.0.0.1:9464)"
                )
            })?;
            Some(parsed)
        }
    } else {
        None
    };

    if let Some(metrics_addr) = resolved
        && metrics_addr == bind
        && metrics_addr.port() != 0
    {
        anyhow::bail!(
            "--metrics-bind ({metrics_addr}) must not match --bind ({bind}); configure a separate port for Prometheus metrics"
        );
    }

    Ok(resolved)
}

struct ResolvedStartupSignupConfig {
    enabled: bool,
    allowed_domains: Vec<String>,
    default_role: Option<String>,
}

fn parse_env_bool(name: &str, raw_os: &std::ffi::OsStr) -> anyhow::Result<Option<bool>> {
    let raw = raw_os
        .to_str()
        .ok_or_else(|| anyhow::anyhow!("invalid {name}: value must be valid UTF-8"))?
        .trim();
    if raw.is_empty() {
        return Ok(None);
    }
    match raw.to_ascii_lowercase().as_str() {
        "true" | "1" | "yes" => Ok(Some(true)),
        "false" | "0" | "no" => Ok(Some(false)),
        _ => anyhow::bail!("invalid {name}: expected true/false (or 1/0, yes/no)"),
    }
}

fn resolve_startup_signup_config(
    args: &ServerArgs,
    env_presence: &StorageEnvPresence,
) -> anyhow::Result<Option<ResolvedStartupSignupConfig>> {
    let env_enabled = match env_presence.signup_enabled.as_deref() {
        Some(val) => parse_env_bool("UNBAK_SIGNUP_ENABLED", val)?,
        None => None,
    };
    let env_domains: Option<Vec<String>> = match env_presence.signup_allowed_domains.as_deref() {
        Some(val) => {
            let raw = val.to_str().ok_or_else(|| {
                anyhow::anyhow!(
                    "invalid UNBAK_SIGNUP_ALLOWED_EMAIL_DOMAINS: value must be valid UTF-8"
                )
            })?;
            let parsed: Vec<String> = raw
                .split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .collect();
            if parsed.is_empty() {
                None
            } else {
                Some(parsed)
            }
        }
        None => None,
    };
    let env_default_role: Option<String> = match env_presence.signup_default_role.as_deref() {
        Some(val) => {
            let raw = val.to_str().ok_or_else(|| {
                anyhow::anyhow!("invalid UNBAK_SIGNUP_DEFAULT_ROLE: value must be valid UTF-8")
            })?;
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_owned())
            }
        }
        None => None,
    };

    let any_configured = args.signup_enabled
        || !args.signup_allowed_domains.is_empty()
        || args.signup_default_role.is_some()
        || env_enabled.is_some()
        || env_domains.is_some()
        || env_default_role.is_some();

    if !any_configured {
        return Ok(None);
    }

    let enabled = args.signup_enabled || env_enabled.unwrap_or(false);
    let allowed_domains = if !args.signup_allowed_domains.is_empty() {
        args.signup_allowed_domains.clone()
    } else {
        env_domains.unwrap_or_default()
    };
    let default_role = args.signup_default_role.clone().or(env_default_role);

    Ok(Some(ResolvedStartupSignupConfig {
        enabled,
        allowed_domains,
        default_role,
    }))
}

fn resolve_startup_public_url(
    cli_public_url: Option<&str>,
    env_public_url: Option<&std::ffi::OsStr>,
) -> anyhow::Result<Option<String>> {
    if let Some(raw) = cli_public_url {
        return normalize_console_origin(raw).map(Some).ok_or_else(|| {
            anyhow::anyhow!(
                "invalid --public-url: expected an http:// or https:// origin without path, query, fragment, userinfo, whitespace, or control characters (e.g. https://console.example.com)"
            )
        });
    }
    if let Some(raw_os) = env_public_url {
        let raw = raw_os.to_str().ok_or_else(|| {
            anyhow::anyhow!("invalid UNBAK_PUBLIC_URL: value must be valid UTF-8")
        })?;
        if raw.trim().is_empty() {
            return Ok(None);
        }
        return normalize_console_origin(raw).map(Some).ok_or_else(|| {
            anyhow::anyhow!(
                "invalid UNBAK_PUBLIC_URL: expected an http:// or https:// origin without path, query, fragment, userinfo, whitespace, or control characters (e.g. https://console.example.com)"
            )
        });
    }
    Ok(None)
}

fn parse_optional_env_u64_range(
    name: &str,
    raw_os: Option<&std::ffi::OsStr>,
    min: u64,
    max: u64,
) -> anyhow::Result<Option<u64>> {
    let Some(raw_os) = raw_os else {
        return Ok(None);
    };
    let raw = raw_os
        .to_str()
        .ok_or_else(|| anyhow::anyhow!("invalid {name}: value must be valid UTF-8"))?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let parsed: u64 = trimmed.parse().with_context(|| {
        format!("invalid {name} `{trimmed}`: expected an integer between {min} and {max}")
    })?;
    if !(min..=max).contains(&parsed) {
        anyhow::bail!("invalid {name} `{parsed}`: expected an integer between {min} and {max}");
    }
    Ok(Some(parsed))
}

fn resolve_startup_session_inactivity_timeout_secs(
    raw_os: Option<&std::ffi::OsStr>,
) -> anyhow::Result<Option<u64>> {
    parse_optional_env_u64_range(
        "UNBAK_SESSION_INACTIVITY_TIMEOUT_SECS",
        raw_os,
        0,
        MAX_SESSION_INACTIVITY_TIMEOUT_SECS,
    )
}

fn resolve_startup_session_max_length_hours(
    primary: Option<&std::ffi::OsStr>,
    fallback: Option<&std::ffi::OsStr>,
) -> anyhow::Result<Option<u64>> {
    if let Some(hours) = parse_optional_env_u64_range(
        "UNBAK_SESSION_MAX_LENGTH_HOURS",
        primary,
        1,
        MAX_SESSION_MAX_LENGTH_HOURS,
    )? {
        return Ok(Some(hours));
    }
    parse_optional_env_u64_range(
        "UNBAK_SESSION_TTL_HOURS",
        fallback,
        1,
        MAX_SESSION_MAX_LENGTH_HOURS,
    )
}

fn env_var_is_non_empty(name: &str) -> bool {
    std::env::var_os(name).is_some_and(|val| !val.to_string_lossy().trim().is_empty())
}

fn log_in_memory_storage_warnings(env_presence: &StorageEnvPresence) {
    tracing::warn!(
        storage_mode = unbak_server::models::STORAGE_MODE_IN_MEMORY,
        "unbak-server is running with ephemeral InMemoryStore; connections, sinks, keys, roles, policies, and audit state reset when unbak-server restarts"
    );

    let mut ignored_vars = Vec::with_capacity(2);
    if env_presence.database_url_set {
        ignored_vars.push("DATABASE_URL");
    }
    if env_presence.db_max_connections_set {
        ignored_vars.push("UNBAK_DB_MAX_CONNECTIONS");
    }
    if !ignored_vars.is_empty() {
        tracing::warn!(
            storage_mode = unbak_server::models::STORAGE_MODE_IN_MEMORY,
            ignored_env_vars = %ignored_vars.join(", "),
            "PostgreSQL environment settings are configured but ignored by unbak-server in this build (InMemoryStore is active)"
        );
    }
}

async fn build_app_components(
    args: &ServerArgs,
    shutdown: CancellationToken,
) -> anyhow::Result<BuiltApp> {
    build_app_components_with_store_init(args, shutdown, InMemoryStore::try_from_env).await
}

async fn build_app_components_with_store_init<F>(
    args: &ServerArgs,
    shutdown: CancellationToken,
    init_store: F,
) -> anyhow::Result<BuiltApp>
where
    F: FnOnce() -> std::result::Result<InMemoryStore, StoreInitError>,
{
    build_app_components_with_store_init_and_env(
        args,
        shutdown,
        init_store,
        StorageEnvPresence::from_env(),
    )
    .await
}

async fn build_app_components_with_store_init_and_env<F>(
    args: &ServerArgs,
    shutdown: CancellationToken,
    init_store: F,
    env_presence: StorageEnvPresence,
) -> anyhow::Result<BuiltApp>
where
    F: FnOnce() -> std::result::Result<InMemoryStore, StoreInitError>,
{
    let resolved_public_url = resolve_startup_public_url(
        args.public_url.as_deref(),
        env_presence.public_url.as_deref(),
    )?;
    let resolved_session_inactivity_timeout_secs = resolve_startup_session_inactivity_timeout_secs(
        env_presence.session_inactivity_timeout_secs.as_deref(),
    )?;
    let resolved_session_max_length_hours = resolve_startup_session_max_length_hours(
        env_presence.session_max_length_hours.as_deref(),
        env_presence.oidc.legacy_session_ttl_hours.as_deref(),
    )?;
    let oidc_runtime = match OidcConfig::from_env_input(&env_presence.oidc)
        .map_err(|err| anyhow::anyhow!("invalid OIDC configuration: {err}"))?
    {
        Some(cfg) => {
            tracing::info!(
                issuer = %cfg.issuer_url,
                provider = %cfg.provider_label,
                require_sso_auth = cfg.require_sso_auth,
                session_ttl_hours = cfg.session_ttl_hours,
                "configured OIDC SSO authentication"
            );
            Some(Arc::new(OidcRuntime::new(cfg).map_err(|err| {
                anyhow::anyhow!("failed to initialize OIDC runtime: {err}")
            })?))
        }
        None => None,
    };
    let resolved_metrics_bind = resolve_startup_metrics_bind(
        args.bind,
        args.metrics_bind,
        env_presence.metrics_bind.as_deref(),
    )?;
    let mut store = init_store()?;
    if let Some(ref dir) = args.allowed_backup_dir {
        store = store.with_allowed_backup_dir(dir.clone());
    }
    log_in_memory_storage_warnings(&env_presence);
    let store = Arc::new(store);
    let argon2_limiter = store.argon2_limiter();
    // Pre-initialize the dummy Argon2id hash once at startup so concurrent first login requests
    // for nonexistent accounts do not pay or race on initialization.
    let _ = dummy_password_hash_async().await?;

    let mut bootstrapped_users = 0usize;

    match (
        args.bootstrap_admin_user.as_ref(),
        args.bootstrap_admin_password_file.as_ref(),
    ) {
        (Some(username), Some(pw_path)) => {
            bootstrap_account(
                &store,
                username,
                "Bootstrap Administrator",
                pw_path,
                vec![Role::Admin, Role::Operator, Role::DataSteward],
            )
            .await?;
            bootstrapped_users += 1;
            tracing::info!(username = %username, "bootstrapped local admin user");
        }
        (Some(_), None) | (None, Some(_)) => {
            anyhow::bail!(
                "--bootstrap-admin-user and --bootstrap-admin-password-file must be provided together"
            );
        }
        (None, None) => {}
    }

    match (
        args.bootstrap_approver_user.as_ref(),
        args.bootstrap_approver_password_file.as_ref(),
    ) {
        (Some(username), Some(pw_path)) => {
            bootstrap_account(
                &store,
                username,
                "Bootstrap Approver",
                pw_path,
                vec![Role::Approver],
            )
            .await?;
            bootstrapped_users += 1;
            tracing::info!(username = %username, "bootstrapped local approver user");
        }
        (Some(_), None) | (None, Some(_)) => {
            anyhow::bail!(
                "--bootstrap-approver-user and --bootstrap-approver-password-file must be provided together"
            );
        }
        (None, None) => {}
    }

    match (
        args.bootstrap_worker_user.as_ref(),
        args.bootstrap_worker_password_file.as_ref(),
    ) {
        (Some(username), Some(pw_path)) => {
            let worker_id = bootstrap_account(
                &store,
                username,
                "Bootstrap Worker",
                pw_path,
                vec![Role::Operator],
            )
            .await?;
            store.mark_service_account(worker_id).await?;
            bootstrapped_users += 1;
            tracing::info!(username = %username, "bootstrapped local operator worker user");
        }
        (Some(_), None) | (None, Some(_)) => {
            anyhow::bail!(
                "--bootstrap-worker-user and --bootstrap-worker-password-file must be provided together"
            );
        }
        (None, None) => {}
    }

    if bootstrapped_users == 0 {
        tracing::warn!(
            "unbak-server started with zero users in InMemoryStore; pass --bootstrap-admin-user and --bootstrap-admin-password-file together to provision an initial login account"
        );
    }

    match (args.smtp_host.as_ref(), args.smtp_from.as_ref()) {
        (Some(host), Some(from_address)) => {
            let password = if let Some(pw_path) = args.smtp_password_file.as_ref() {
                let raw_pw =
                    Zeroizing::new(std::fs::read_to_string(pw_path).with_context(|| {
                        format!("failed to read SMTP password file `{}`", pw_path.display())
                    })?);
                let trimmed_pw = raw_pw.trim_end_matches(&['\r', '\n'][..]);
                if trimmed_pw.trim().is_empty() {
                    anyhow::bail!(
                        "SMTP password file `{}` must not be empty or whitespace-only",
                        pw_path.display()
                    );
                }
                Some(SecretBytes::new(trimmed_pw.as_bytes().to_vec()))
            } else {
                None
            };
            let settings = store
                .configure_startup_smtp_relay(
                    host,
                    args.smtp_port,
                    args.smtp_tls_mode.into(),
                    from_address,
                    args.smtp_username.as_deref(),
                    password,
                )
                .await?;
            tracing::info!(
                host = settings.host.as_deref().unwrap_or(""),
                port = settings.port.unwrap_or(0),
                tls_mode = ?settings.tls_mode,
                has_auth = settings.secret_id.is_some(),
                "configured startup workspace SMTP relay"
            );
            if resolved_public_url.is_none() {
                tracing::warn!(
                    "startup SMTP relay is configured without --public-url or UNBAK_PUBLIC_URL; transactional emails triggered without an HTTP Origin header will contain relative links without clickable HTML buttons"
                );
            }
        }
        (Some(_), None) | (None, Some(_)) => {
            anyhow::bail!("--smtp-host and --smtp-from must be provided together");
        }
        (None, None) => {
            if args.smtp_username.is_some() || args.smtp_password_file.is_some() {
                anyhow::bail!(
                    "--smtp-username and --smtp-password-file require --smtp-host and --smtp-from"
                );
            }
        }
    }

    if let Some(signup_cfg) = resolve_startup_signup_config(args, &env_presence)? {
        let settings = store
            .configure_startup_signup_settings(
                signup_cfg.enabled,
                signup_cfg.allowed_domains,
                signup_cfg.default_role.as_deref(),
            )
            .await
            .context("failed to configure startup self-service signup policy")?;
        tracing::info!(
            enabled = settings.enabled,
            allowed_domains_count = settings.allowed_domains.len(),
            default_role = %settings.default_role,
            "configured startup workspace self-service signup policy"
        );
    }

    if args.seed_sample_dataset {
        let seeded = store
            .seed_sample_dataset(None)
            .await
            .context("failed to seed synthetic sample dataset at startup")?;
        tracing::info!(
            connection_id = %seeded.connection.id,
            sink_id = %seeded.sink.id,
            snapshot_id = %seeded.snapshot.id,
            tables = seeded.tables_count,
            suggestions = seeded.suggestions_count,
            "seeded built-in synthetic sample dataset at startup"
        );
    }

    let store_dyn: Arc<dyn MetadataStore> = store;
    let events = EventHub::new()
        .with_shutdown_token(shutdown)
        .with_notification_filter(store_dyn.subscribe_notification_routing().filter());
    let probe_policy = ProbePolicy {
        allow_private_networks: args.probe_allow_private_networks,
        allow_loopback: args.probe_allow_loopback,
    };
    if args.probe_allow_loopback {
        tracing::warn!(
            "DEV-ONLY: --probe-allow-loopback is enabled; control-plane pre-flight checks and outbound notification webhooks may target loopback addresses (127.0.0.0/8, ::1, localhost). Never enable this flag in production."
        );
    }
    let metrics = ServerMetrics::new();
    let mut app_state = AppState::new(Arc::clone(&store_dyn))
        .with_argon2_limiter(argon2_limiter)
        .with_events(events.clone())
        .with_startup_bind(args.bind.to_string())
        .with_allowed_backup_dir(args.allowed_backup_dir.clone())
        .with_allowed_origins(args.cors_origins.clone())
        .with_probe_policy(probe_policy)
        .with_storage_status(SystemStatusResponse::in_memory(
            env_presence.database_url_set,
        ))
        .with_metrics(metrics.clone());
    if let Some(ref public_url) = resolved_public_url {
        app_state = app_state.with_public_url(public_url.clone());
    }
    if let Some(secs) = resolved_session_inactivity_timeout_secs {
        app_state = app_state.with_session_inactivity_timeout_secs(secs);
    }
    if let Some(hours) = resolved_session_max_length_hours {
        app_state = app_state.with_session_max_length_hours(hours);
    }
    if let Some(oidc) = oidc_runtime {
        app_state = app_state.with_oidc(oidc);
    }
    let router = build_router(app_state);

    Ok(BuiltApp {
        router,
        store: store_dyn,
        events,
        probe_policy,
        metrics,
        metrics_bind: resolved_metrics_bind,
        #[cfg(test)]
        public_url: resolved_public_url,
    })
}

#[cfg(test)]
async fn build_app(args: &ServerArgs, shutdown: CancellationToken) -> anyhow::Result<axum::Router> {
    Ok(build_app_components(args, shutdown).await?.router)
}

#[cfg(test)]
async fn build_app_with_store_init<F>(
    args: &ServerArgs,
    shutdown: CancellationToken,
    init_store: F,
) -> anyhow::Result<axum::Router>
where
    F: FnOnce() -> unbak_keys::Result<InMemoryStore>,
{
    Ok(build_app_components_with_store_init(args, shutdown, || {
        init_store().map_err(StoreInitError::KekProvider)
    })
    .await?
    .router)
}

async fn serve_app<F>(
    bind: SocketAddr,
    app: axum::Router,
    shutdown_token: CancellationToken,
    shutdown: F,
) -> anyhow::Result<()>
where
    F: std::future::Future<Output = ()> + Send + 'static,
{
    let listener = tokio::net::TcpListener::bind(bind)
        .await
        .with_context(|| format!("failed to bind unbak-server on {bind}"))?;
    tracing::info!(addr = %bind, "unbak-server listening");

    serve_listener_with_timeouts(
        listener,
        app,
        shutdown_token,
        shutdown,
        DEFAULT_HTTP1_HEADER_READ_TIMEOUT,
    )
    .await
}

async fn serve_listener_with_timeouts<F>(
    listener: tokio::net::TcpListener,
    app: axum::Router,
    shutdown_token: CancellationToken,
    shutdown: F,
    header_read_timeout: Duration,
) -> anyhow::Result<()>
where
    F: std::future::Future<Output = ()> + Send + 'static,
{
    let (drain_tx, mut drain_rx) = tokio::sync::mpsc::channel::<()>(1);
    let mut shutdown = std::pin::pin!(shutdown);

    loop {
        tokio::select! {
            biased;
            () = &mut shutdown => {
                shutdown_token.cancel();
                break;
            }
            accepted = listener.accept() => {
                let (stream, peer_addr) = match accepted {
                    Ok(conn) => conn,
                    Err(err) => {
                        tracing::warn!(error = %err, "failed to accept incoming TCP connection");
                        tokio::time::sleep(Duration::from_millis(50)).await;
                        continue;
                    }
                };
                let _ = stream.set_nodelay(true);
                let io = TokioIo::new(stream);
                let tower_service = app
                    .clone()
                    .map_request(move |mut req: http::Request<Incoming>| {
                        req.extensions_mut()
                            .insert(axum::extract::ConnectInfo(peer_addr));
                        req.map(axum::body::Body::new)
                    });
                let hyper_service = TowerToHyperService::new(tower_service);

                let conn_shutdown = shutdown_token.clone();
                let drain_guard = drain_tx.clone();
                tokio::spawn(async move {
                    let _drain_guard = drain_guard;
                    let mut builder = http1::Builder::new();
                    builder
                        .timer(TokioTimer::new())
                        .header_read_timeout(header_read_timeout);

                    let mut conn = std::pin::pin!(
                        builder
                            .serve_connection(io, hyper_service)
                            .with_upgrades()
                    );

                    tokio::select! {
                        res = &mut conn => {
                            if let Err(err) = res {
                                tracing::debug!(peer = %peer_addr, error = %err, "HTTP/1 connection closed with error");
                            }
                        }
                        () = conn_shutdown.cancelled() => {
                            conn.as_mut().graceful_shutdown();
                            if let Err(err) = conn.await {
                                tracing::debug!(peer = %peer_addr, error = %err, "HTTP/1 connection closed during shutdown");
                            }
                        }
                    }
                });
            }
        }
    }

    drop(drain_tx);
    let _ = drain_rx.recv().await;
    Ok(())
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| EnvFilter::new("unbak_server=info,warn")),
        )
        .init();

    let args = ServerArgs::parse();
    let shutdown_token = CancellationToken::new();
    let built = build_app_components(&args, shutdown_token.clone()).await?;
    let metrics_handle = if let Some(metrics_bind) = built.metrics_bind {
        let metrics_listener = tokio::net::TcpListener::bind(metrics_bind)
            .await
            .with_context(|| {
                format!("failed to bind unbak-server Prometheus metrics listener on {metrics_bind}")
            })?;
        let local_metrics_addr = metrics_listener.local_addr().unwrap_or(metrics_bind);
        tracing::info!(
            addr = %local_metrics_addr,
            "unbak-server Prometheus metrics listener listening"
        );
        let metrics_router = build_metrics_router(built.metrics.clone(), Arc::clone(&built.store));
        let metrics_shutdown = shutdown_token.clone();
        let metrics_shutdown_wait = shutdown_token.clone().cancelled_owned();
        Some(tokio::spawn(async move {
            serve_listener_with_timeouts(
                metrics_listener,
                metrics_router,
                metrics_shutdown,
                metrics_shutdown_wait,
                DEFAULT_HTTP1_HEADER_READ_TIMEOUT,
            )
            .await
        }))
    } else {
        None
    };

    let notification_rx = built.events.take_notification_receiver();
    let notification_handle = notification_rx.map(|rx| {
        spawn_notification_dispatcher(
            Arc::clone(&built.store),
            built.events.clone(),
            rx,
            shutdown_token.clone(),
            NotificationDispatcherConfig::production(built.probe_policy),
        )
    });
    let worker_sweep_handle = spawn_worker_fleet_sweeper(
        Arc::clone(&built.store),
        built.events.clone(),
        shutdown_token.clone(),
        DEFAULT_WORKER_SWEEP_INTERVAL,
    );
    let scheduler_handle = spawn_scheduler(
        built.store,
        built.events,
        shutdown_token.clone(),
        DEFAULT_SCHEDULER_TICK_INTERVAL,
    );
    let serve_result = serve_app(
        args.bind,
        built.router,
        shutdown_token.clone(),
        shutdown_signal(),
    )
    .await;
    shutdown_token.cancel();
    if let Some(handle) = metrics_handle {
        match handle.await {
            Ok(Ok(())) => {}
            Ok(Err(err)) => {
                tracing::warn!(error = %err, "Prometheus metrics listener exited with error");
            }
            Err(err) => {
                tracing::warn!(error = %err, "Prometheus metrics listener task join failed");
            }
        }
    }
    if let Err(err) = worker_sweep_handle.await {
        tracing::warn!(error = %err, "worker fleet sweeper task join failed");
    }
    if let Err(err) = scheduler_handle.await {
        tracing::warn!(error = %err, "pipeline cron scheduler task join failed");
    }
    if let Some(handle) = notification_handle
        && let Err(err) = handle.await
    {
        tracing::warn!(error = %err, "notification dispatcher task join failed");
    }
    serve_result
}

async fn shutdown_signal() {
    let _ = tokio::signal::ctrl_c().await;
    tracing::info!("received shutdown signal, draining unbak-server");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn build_app_bootstraps_admin_rejects_missing_password_file_and_serves_gracefully() {
        let tmp = std::env::temp_dir().join(format!("unbak-server-main-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).expect("mkdir");

        // Missing password file errors cleanly.
        let missing_pw = tmp.join("missing.pw");
        let bad_args = ServerArgs::try_parse_from([
            "unbak-server",
            "--bind",
            "127.0.0.1:0",
            "--bootstrap-admin-user",
            "bootadmin",
            "--bootstrap-admin-password-file",
            missing_pw.to_str().expect("str"),
        ])
        .expect("parse args");
        assert!(
            build_app(&bad_args, CancellationToken::new())
                .await
                .is_err()
        );

        // Valid bootstrap password files + CORS origin builds router and serves until shutdown.
        let pw_path = tmp.join("admin.pw");
        let approver_pw_path = tmp.join("approver.pw");
        std::fs::write(&pw_path, "synthetic-bootstrap-pass-1\n").expect("write pw");
        std::fs::write(&approver_pw_path, "synthetic-approver-pass-1\n").expect("write pw");
        let args = ServerArgs::try_parse_from([
            "unbak-server",
            "--bind",
            "127.0.0.1:0",
            "--cors-origin",
            "http://127.0.0.1:5173",
            "--bootstrap-admin-user",
            "bootadmin",
            "--bootstrap-admin-password-file",
            pw_path.to_str().expect("str"),
            "--bootstrap-approver-user",
            "bootapprover",
            "--bootstrap-approver-password-file",
            approver_pw_path.to_str().expect("str"),
        ])
        .expect("parse args");
        let shutdown_token = CancellationToken::new();
        let app = build_app(&args, shutdown_token.clone())
            .await
            .expect("build_app");

        let (tx, rx) = tokio::sync::oneshot::channel::<()>();
        let handle = tokio::spawn(serve_app(args.bind, app, shutdown_token, async move {
            let _ = rx.await;
        }));
        tokio::task::yield_now().await;
        let _ = tx.send(());
        handle
            .await
            .expect("join serve task")
            .expect("serve exited cleanly");

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn bootstrap_user_and_password_file_flags_require_their_pair() {
        assert!(
            ServerArgs::try_parse_from(["unbak-server", "--bootstrap-admin-user", "bootadmin"])
                .is_err()
        );
        assert!(
            ServerArgs::try_parse_from([
                "unbak-server",
                "--bootstrap-admin-password-file",
                "/tmp/admin.pw",
            ])
            .is_err()
        );
        assert!(
            ServerArgs::try_parse_from([
                "unbak-server",
                "--bootstrap-approver-user",
                "bootapprover",
            ])
            .is_err()
        );
        assert!(
            ServerArgs::try_parse_from([
                "unbak-server",
                "--bootstrap-approver-password-file",
                "/tmp/approver.pw",
            ])
            .is_err()
        );
        assert!(
            ServerArgs::try_parse_from(["unbak-server", "--bootstrap-worker-user", "bootworker"])
                .is_err()
        );
        assert!(
            ServerArgs::try_parse_from([
                "unbak-server",
                "--bootstrap-worker-password-file",
                "/tmp/worker.pw",
            ])
            .is_err()
        );

        use clap::CommandFactory as _;
        let help = ServerArgs::command().render_help().to_string();
        assert!(
            help.contains("requires `--bootstrap-admin-password-file`")
                && help.contains("requires `--bootstrap-admin-user`"),
            "CLI --help should document admin bootstrap flag pairing:\n{help}"
        );
        assert!(
            help.contains("requires `--bootstrap-approver-password-file`")
                && help.contains("requires `--bootstrap-approver-user`"),
            "CLI --help should document approver bootstrap flag pairing:\n{help}"
        );
        assert!(
            help.contains("requires `--bootstrap-worker-password-file`")
                && help.contains("requires `--bootstrap-worker-user`"),
            "CLI --help should document worker bootstrap flag pairing:\n{help}"
        );
    }

    #[tokio::test]
    async fn build_app_rejects_programmatic_partial_bootstrap_args() {
        let make_base = || ServerArgs {
            bind: "127.0.0.1:0".parse().expect("addr"),
            metrics_bind: None,
            cors_origins: Vec::new(),
            public_url: None,
            bootstrap_admin_user: None,
            bootstrap_admin_password_file: None,
            bootstrap_approver_user: None,
            bootstrap_approver_password_file: None,
            bootstrap_worker_user: None,
            bootstrap_worker_password_file: None,
            allowed_backup_dir: None,
            probe_allow_private_networks: false,
            probe_allow_loopback: false,
            smtp_host: None,
            smtp_port: 587,
            smtp_tls_mode: CliSmtpTlsMode::Starttls,
            smtp_from: None,
            smtp_username: None,
            smtp_password_file: None,
            seed_sample_dataset: false,
            signup_enabled: false,
            signup_allowed_domains: Vec::new(),
            signup_default_role: None,
        };

        let cases = [
            ServerArgs {
                bootstrap_admin_user: Some("bootadmin".to_owned()),
                ..make_base()
            },
            ServerArgs {
                bootstrap_admin_password_file: Some(std::path::PathBuf::from("/tmp/admin.pw")),
                ..make_base()
            },
            ServerArgs {
                bootstrap_approver_user: Some("bootapprover".to_owned()),
                ..make_base()
            },
            ServerArgs {
                bootstrap_approver_password_file: Some(std::path::PathBuf::from(
                    "/tmp/approver.pw",
                )),
                ..make_base()
            },
            ServerArgs {
                bootstrap_worker_user: Some("bootworker".to_owned()),
                ..make_base()
            },
            ServerArgs {
                bootstrap_worker_password_file: Some(std::path::PathBuf::from("/tmp/worker.pw")),
                ..make_base()
            },
        ];

        for args in &cases {
            let err = build_app(args, CancellationToken::new())
                .await
                .expect_err("partial ServerArgs must fail build_app");
            assert!(
                err.to_string().contains("must be provided together"),
                "unexpected error for partial ServerArgs: {err}"
            );
        }
    }

    #[tokio::test]
    async fn build_app_rejects_empty_or_whitespace_bootstrap_passwords_and_usernames() {
        let tmp = std::env::temp_dir().join(format!(
            "unbak-server-bootstrap-empty-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&tmp).expect("mkdir");

        // Empty and whitespace-only password files must fail with a path-scoped error.
        for (name, content) in [
            ("empty.pw", ""),
            ("lf.pw", "\n"),
            ("crlf.pw", "\r\n"),
            ("spaces.pw", "   \t \r\n"),
        ] {
            let pw_path = tmp.join(name);
            std::fs::write(&pw_path, content).expect("write pw");

            let admin_args = ServerArgs::try_parse_from([
                "unbak-server",
                "--bind",
                "127.0.0.1:0",
                "--bootstrap-admin-user",
                "bootadmin",
                "--bootstrap-admin-password-file",
                pw_path.to_str().expect("str"),
            ])
            .expect("parse admin args");
            let err = build_app(&admin_args, CancellationToken::new())
                .await
                .expect_err("empty/whitespace admin password file must fail");
            let msg = err.to_string();
            assert!(
                msg.contains(pw_path.to_str().expect("str")),
                "error should identify password file path, got: {msg}"
            );
            assert!(
                msg.contains("empty or whitespace-only"),
                "error should explain empty/whitespace password, got: {msg}"
            );

            let approver_args = ServerArgs::try_parse_from([
                "unbak-server",
                "--bind",
                "127.0.0.1:0",
                "--bootstrap-approver-user",
                "bootapprover",
                "--bootstrap-approver-password-file",
                pw_path.to_str().expect("str"),
            ])
            .expect("parse approver args");
            let err = build_app(&approver_args, CancellationToken::new())
                .await
                .expect_err("empty/whitespace approver password file must fail");
            assert!(
                err.to_string().contains(pw_path.to_str().expect("str")),
                "approver error should identify password file path, got: {err}"
            );

            let worker_args = ServerArgs::try_parse_from([
                "unbak-server",
                "--bind",
                "127.0.0.1:0",
                "--bootstrap-worker-user",
                "bootworker",
                "--bootstrap-worker-password-file",
                pw_path.to_str().expect("str"),
            ])
            .expect("parse worker args");
            let err = build_app(&worker_args, CancellationToken::new())
                .await
                .expect_err("empty/whitespace worker password file must fail");
            assert!(
                err.to_string().contains(pw_path.to_str().expect("str")),
                "worker error should identify password file path, got: {err}"
            );
        }

        // Empty and whitespace-only usernames must fail before user creation.
        let valid_pw = tmp.join("valid.pw");
        std::fs::write(&valid_pw, "synthetic-bootstrap-pass-2\n").expect("write valid pw");
        for bad_user in ["", "   ", "\t\n"] {
            let args = ServerArgs::try_parse_from([
                "unbak-server",
                "--bind",
                "127.0.0.1:0",
                "--bootstrap-admin-user",
                bad_user,
                "--bootstrap-admin-password-file",
                valid_pw.to_str().expect("str"),
            ])
            .expect("parse args with bad username");
            let err = build_app(&args, CancellationToken::new())
                .await
                .expect_err("empty/whitespace username must fail");
            assert!(
                err.to_string().contains("bootstrap username"),
                "error should mention bootstrap username, got: {err}"
            );

            let worker_args = ServerArgs::try_parse_from([
                "unbak-server",
                "--bind",
                "127.0.0.1:0",
                "--bootstrap-worker-user",
                bad_user,
                "--bootstrap-worker-password-file",
                valid_pw.to_str().expect("str"),
            ])
            .expect("parse worker args with bad username");
            let err = build_app(&worker_args, CancellationToken::new())
                .await
                .expect_err("empty/whitespace worker username must fail");
            assert!(
                err.to_string().contains("bootstrap username"),
                "worker error should mention bootstrap username, got: {err}"
            );
        }

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn build_app_bootstraps_worker_account_with_exactly_the_operator_role() {
        let tmp = std::env::temp_dir().join(format!(
            "unbak-server-bootstrap-worker-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&tmp).expect("mkdir");
        let worker_pw_path = tmp.join("worker.pw");
        std::fs::write(&worker_pw_path, "synthetic-worker-pass-1\n").expect("write worker pw");

        let args = ServerArgs::try_parse_from([
            "unbak-server",
            "--bind",
            "127.0.0.1:0",
            "--bootstrap-worker-user",
            "worker",
            "--bootstrap-worker-password-file",
            worker_pw_path.to_str().expect("str"),
        ])
        .expect("parse worker args");
        let app = build_app(&args, CancellationToken::new())
            .await
            .expect("build_app with bootstrap worker");

        // Log in as the bootstrapped worker account via POST /api/auth/login.
        let login_resp = app
            .clone()
            .oneshot(
                http::Request::builder()
                    .method(http::Method::POST)
                    .uri("/api/auth/login")
                    .header(http::header::CONTENT_TYPE, "application/json")
                    .body(axum::body::Body::from(
                        r#"{"username":"worker","password":"synthetic-worker-pass-1"}"#,
                    ))
                    .expect("build login request"),
            )
            .await
            .expect("login response");
        assert_eq!(login_resp.status(), http::StatusCode::OK);
        let login_bytes = axum::body::to_bytes(login_resp.into_body(), usize::MAX)
            .await
            .expect("read login body");
        let login_json: serde_json::Value =
            serde_json::from_slice(&login_bytes).expect("parse login json");
        let token = login_json["access_token"]
            .as_str()
            .expect("access_token string");
        assert!(token.starts_with("unbak_pqt_"));
        let roles = login_json["user"]["roles"]
            .as_array()
            .expect("user roles array");
        assert_eq!(roles, &[serde_json::json!("operator")]);
        // Pin the documented access: exactly the built-in Operator permissions, nothing more.
        let mut permissions: Vec<&str> = login_json["user"]["permissions"]
            .as_array()
            .expect("user permissions array")
            .iter()
            .map(|p| p.as_str().expect("permission string"))
            .collect();
        permissions.sort_unstable();
        assert_eq!(
            permissions,
            [
                "catalog:read",
                "connections:manage",
                "notifications:manage",
                "pipelines:dry_run",
                "pipelines:manage",
                "runs:diagnostic_logs",
                "runs:execute",
                "worker:execute",
            ]
        );
        assert_eq!(
            login_json["user"]["is_platform_admin"],
            serde_json::json!(false)
        );

        // Worker service account holds platform-scoped Permission::WorkerExecute and can lease partitions.
        let lease_resp = app
            .clone()
            .oneshot(
                http::Request::builder()
                    .method(http::Method::POST)
                    .uri("/api/worker/lease")
                    .header(http::header::AUTHORIZATION, format!("Bearer {token}"))
                    .header(http::header::CONTENT_TYPE, "application/json")
                    .body(axum::body::Body::from(
                        r#"{"worker_id":"worker-1","lease_ttl_secs":30}"#,
                    ))
                    .expect("build lease request"),
            )
            .await
            .expect("lease response");
        assert_eq!(lease_resp.status(), http::StatusCode::OK);

        // Worker account is denied admin-only routes (no Role::Admin / Permission::UsersManage).
        let users_resp = app
            .oneshot(
                http::Request::builder()
                    .method(http::Method::GET)
                    .uri("/api/users")
                    .header(http::header::AUTHORIZATION, format!("Bearer {token}"))
                    .body(axum::body::Body::empty())
                    .expect("build users request"),
            )
            .await
            .expect("users response");
        assert_eq!(users_resp.status(), http::StatusCode::FORBIDDEN);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn build_app_without_bootstrap_flags_warns_and_serves_healthz() {
        use std::io::Write;
        use std::sync::Mutex;
        use tracing::instrument::WithSubscriber as _;

        #[derive(Clone, Default)]
        struct SharedBuf(Arc<Mutex<Vec<u8>>>);

        struct BufWriter(Arc<Mutex<Vec<u8>>>);

        impl Write for BufWriter {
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

        impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for SharedBuf {
            type Writer = BufWriter;

            fn make_writer(&'a self) -> Self::Writer {
                BufWriter(Arc::clone(&self.0))
            }
        }

        // Ensure tracing's global max-level / callsite interest cache cannot drop
        // WARN events when parallel tests hit build_app without a subscriber.
        let _ = tracing::subscriber::set_global_default(
            tracing_subscriber::fmt()
                .with_max_level(tracing::Level::WARN)
                .with_writer(std::io::sink)
                .finish(),
        );

        let logs = SharedBuf::default();
        let subscriber = tracing_subscriber::fmt()
            .with_max_level(tracing::Level::WARN)
            .with_ansi(false)
            .with_writer(logs.clone())
            .finish();

        let args = ServerArgs::try_parse_from(["unbak-server", "--bind", "127.0.0.1:0"])
            .expect("parse zero-flag args");
        let app = build_app(&args, CancellationToken::new())
            .with_subscriber(subscriber)
            .await
            .expect("zero-flag build_app should succeed");

        let logged = String::from_utf8(logs.0.lock().expect("lock log buffer").clone())
            .expect("valid utf-8 logs");
        assert!(
            logged.contains("zero users")
                && logged.contains("--bootstrap-admin-user")
                && logged.contains("--bootstrap-admin-password-file"),
            "expected startup warning for zero users, got:\n{logged}"
        );

        let resp = app
            .oneshot(
                http::Request::builder()
                    .uri("/healthz")
                    .body(axum::body::Body::empty())
                    .expect("build request"),
            )
            .await
            .expect("healthz response");
        assert_eq!(resp.status(), http::StatusCode::OK);
    }

    #[tokio::test]
    async fn serve_listener_closes_stalled_header_connections_after_timeout() {
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
        use tokio::time::timeout;

        let store = Arc::new(InMemoryStore::new());
        let shutdown_token = CancellationToken::new();
        let app = build_router(
            AppState::new(store)
                .with_events(EventHub::new().with_shutdown_token(shutdown_token.clone())),
        );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let addr = listener.local_addr().expect("local_addr");
        let (tx, rx) = tokio::sync::oneshot::channel::<()>();
        let server_handle = tokio::spawn(serve_listener_with_timeouts(
            listener,
            app,
            shutdown_token,
            async move {
                let _ = rx.await;
            },
            Duration::from_millis(250),
        ));

        // Open a connection with incomplete HTTP/1 headers (no terminating CRLFCRLF).
        let mut stalled = tokio::net::TcpStream::connect(addr)
            .await
            .expect("connect stalled");
        stalled
            .write_all(b"POST /api/auth/login HTTP/1.1\r\nHost: 127.0.0.1\r\n")
            .await
            .expect("write partial headers");

        // Normal request must still succeed while the stalled connection is open.
        let mut health = tokio::net::TcpStream::connect(addr)
            .await
            .expect("connect health");
        health
            .write_all(b"GET /healthz HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
            .await
            .expect("write healthz");
        let mut health_resp = Vec::new();
        timeout(Duration::from_secs(2), health.read_to_end(&mut health_resp))
            .await
            .expect("healthz deadline")
            .expect("read healthz");
        assert!(
            String::from_utf8_lossy(&health_resp).starts_with("HTTP/1.1 200 OK\r\n"),
            "expected 200 OK from /healthz"
        );

        // WebSocket upgrade must work end-to-end through Hyper's `.with_upgrades()` accept loop.
        let ws_url = format!("ws://{addr}/api/events/ws");
        let (mut ws, ws_resp) = timeout(
            Duration::from_secs(2),
            tokio_tungstenite::connect_async(&ws_url),
        )
        .await
        .expect("ws connect deadline")
        .expect("ws upgrade should succeed through serve_listener_with_timeouts");
        assert_eq!(ws_resp.status(), http::StatusCode::SWITCHING_PROTOCOLS);

        // Verify bidirectional WebSocket framing over the upgraded connection: sending an invalid
        // auth frame must be processed by the WS handler and closed with 4401.
        use futures::{SinkExt as _, StreamExt as _};
        use tokio_tungstenite::tungstenite::Message;
        let auth_frame = serde_json::to_string(&unbak_server::WsClientFrame::Auth {
            token: secret_string("synthetic-invalid-ws-token"),
            workspace_id: None,
        })
        .expect("serialize auth frame");
        ws.send(Message::Text(auth_frame.into()))
            .await
            .expect("send ws auth frame");
        let ws_err = timeout(Duration::from_secs(2), ws.next())
            .await
            .expect("ws error frame deadline")
            .expect("ws stream item")
            .expect("ws error frame");
        match ws_err {
            Message::Text(text) => {
                let parsed: unbak_server::WsServerFrame =
                    serde_json::from_str(&text).expect("parse ws error frame");
                assert!(
                    matches!(
                        parsed,
                        unbak_server::WsServerFrame::Error { ref code, .. } if code == "unauthorized"
                    ),
                    "expected unauthorized WsServerFrame::Error, got {parsed:?}"
                );
            }
            other => panic!("expected unauthorized WebSocket text frame, got {other:?}"),
        }
        let ws_close = timeout(Duration::from_secs(2), ws.next())
            .await
            .expect("ws close deadline")
            .expect("ws stream item")
            .expect("ws close frame");
        match ws_close {
            Message::Close(Some(frame)) => {
                assert_eq!(
                    u16::from(frame.code),
                    unbak_server::WS_CLOSE_UNAUTHORIZED,
                    "expected 4401 close code on unauthorized WS auth"
                );
            }
            other => panic!("expected WebSocket close frame with 4401, got {other:?}"),
        }
        drop(ws);

        // The stalled header connection must be closed by Hyper after header_read_timeout.
        let mut buf = [0u8; 256];
        let read_res = timeout(Duration::from_secs(2), stalled.read(&mut buf))
            .await
            .expect("stalled header connection should close after timeout");
        match read_res {
            Ok(0) => {} // Clean EOF after Hyper closes connection on header timeout.
            Ok(n) => {
                let head = String::from_utf8_lossy(&buf[..n]);
                assert!(
                    head.starts_with("HTTP/1.1 408"),
                    "unexpected response on stalled header connection: {head}"
                );
            }
            Err(_) => {} // Connection reset by peer is also acceptable.
        }

        let _ = tx.send(());
        server_handle
            .await
            .expect("join serve task")
            .expect("serve exited cleanly");
    }

    #[tokio::test]
    async fn build_app_fails_closed_when_kek_file_validation_fails() {
        let tmp =
            std::env::temp_dir().join(format!("unbak-server-main-kek-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).expect("mkdir");

        let args = ServerArgs::try_parse_from(["unbak-server", "--bind", "127.0.0.1:0"])
            .expect("parse args");

        // 1. Missing KEK file fails startup with UNBAK_KEK_FILE context.
        let missing_path = tmp.join("missing.kek");
        let err = build_app_with_store_init(&args, CancellationToken::new(), || {
            unbak_keys::FileKekProvider::from_path(&missing_path, true)
                .map(|kek| InMemoryStore::new().with_kek_provider(Arc::new(kek)))
        })
        .await
        .expect_err("missing KEK file must fail build_app");
        let msg = format!("{err:#}");
        assert!(
            msg.contains("UNBAK_KEK_FILE"),
            "error should mention UNBAK_KEK_FILE, got: {msg}"
        );

        // 2. Malformed KEK file (with 0600 permissions) fails startup.
        let malformed_path = tmp.join("malformed.kek");
        std::fs::write(&malformed_path, "not-valid-key-material").expect("write malformed");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            std::fs::set_permissions(&malformed_path, std::fs::Permissions::from_mode(0o600))
                .expect("chmod 0600");
        }
        let err = build_app_with_store_init(&args, CancellationToken::new(), || {
            unbak_keys::FileKekProvider::from_path(&malformed_path, true)
                .map(|kek| InMemoryStore::new().with_kek_provider(Arc::new(kek)))
        })
        .await
        .expect_err("malformed KEK file must fail build_app");
        let msg = format!("{err:#}");
        assert!(
            msg.contains("UNBAK_KEK_FILE"),
            "error should mention UNBAK_KEK_FILE, got: {msg}"
        );

        // 3. Mode 0644 KEK file fails startup on Unix without leaking key bytes; 0600 succeeds.
        let valid_path = tmp.join("valid.kek");
        let synthetic_key_hex = "7a".repeat(unbak_keys::KEK_LEN);
        std::fs::write(
            &valid_path,
            format!(
                "{{\"active_kek_id\":\"kek-v1\",\"keys\":{{\"kek-v1\":\"{synthetic_key_hex}\"}}}}"
            ),
        )
        .expect("write valid kek");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            std::fs::set_permissions(&valid_path, std::fs::Permissions::from_mode(0o644))
                .expect("chmod 0644");
            let err = build_app_with_store_init(&args, CancellationToken::new(), || {
                unbak_keys::FileKekProvider::from_path(&valid_path, true)
                    .map(|kek| InMemoryStore::new().with_kek_provider(Arc::new(kek)))
            })
            .await
            .expect_err("0644 KEK file must fail build_app");
            let msg = format!("{err:#}");
            assert!(
                msg.contains("UNBAK_KEK_FILE") && msg.contains("0644"),
                "error should mention UNBAK_KEK_FILE and mode 0644, got: {msg}"
            );
            assert!(
                !msg.contains(&synthetic_key_hex),
                "startup error must never leak KEK bytes"
            );

            std::fs::set_permissions(&valid_path, std::fs::Permissions::from_mode(0o600))
                .expect("chmod 0600");
        }

        let app = build_app_with_store_init(&args, CancellationToken::new(), || {
            unbak_keys::FileKekProvider::from_path(&valid_path, true)
                .map(|kek| InMemoryStore::new().with_kek_provider(Arc::new(kek)))
        })
        .await
        .expect("0600 KEK file must succeed in build_app");
        let resp = app
            .oneshot(
                http::Request::builder()
                    .uri("/healthz")
                    .body(axum::body::Body::empty())
                    .expect("build request"),
            )
            .await
            .expect("healthz response");
        assert_eq!(resp.status(), http::StatusCode::OK);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn server_probe_policy_flags_default_deny_and_wire_explicit_opt_ins() {
        let default_args = ServerArgs::try_parse_from(["unbak-server"]).expect("parse defaults");
        assert!(!default_args.probe_allow_private_networks);
        assert!(!default_args.probe_allow_loopback);
        let default_built =
            build_app_components_with_store_init(&default_args, CancellationToken::new(), || {
                Ok(InMemoryStore::new())
            })
            .await
            .expect("build default app");
        assert_eq!(default_built.probe_policy, ProbePolicy::strict());

        let private_args =
            ServerArgs::try_parse_from(["unbak-server", "--probe-allow-private-networks"])
                .expect("parse private flag");
        let private_built =
            build_app_components_with_store_init(&private_args, CancellationToken::new(), || {
                Ok(InMemoryStore::new())
            })
            .await
            .expect("build private app");
        assert!(private_built.probe_policy.allow_private_networks);
        assert!(!private_built.probe_policy.allow_loopback);

        let loopback_args = ServerArgs::try_parse_from(["unbak-server", "--probe-allow-loopback"])
            .expect("parse loopback flag");
        let loopback_built =
            build_app_components_with_store_init(&loopback_args, CancellationToken::new(), || {
                Ok(InMemoryStore::new())
            })
            .await
            .expect("build loopback app");
        assert!(!loopback_built.probe_policy.allow_private_networks);
        assert!(loopback_built.probe_policy.allow_loopback);
    }

    #[tokio::test]
    async fn startup_warns_on_in_memory_store_even_with_bootstrap_users_and_ignored_pg_env() {
        use std::io::Write;
        use std::sync::Mutex;
        use tracing::instrument::WithSubscriber as _;

        #[derive(Clone, Default)]
        struct SharedBuf(Arc<Mutex<Vec<u8>>>);

        struct BufWriter(Arc<Mutex<Vec<u8>>>);

        impl Write for BufWriter {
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

        impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for SharedBuf {
            type Writer = BufWriter;

            fn make_writer(&'a self) -> Self::Writer {
                BufWriter(Arc::clone(&self.0))
            }
        }

        let _ = tracing::subscriber::set_global_default(
            tracing_subscriber::fmt()
                .with_max_level(tracing::Level::WARN)
                .with_writer(std::io::sink)
                .finish(),
        );

        let tmp = std::env::temp_dir().join(format!("unbak-storage-warn-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).expect("mkdir");
        let pw_path = tmp.join("admin.pw");
        let bootstrap_pw = format!("syn-{}", uuid::Uuid::new_v4());
        std::fs::write(&pw_path, format!("{bootstrap_pw}\n")).expect("write pw");

        let args = ServerArgs::try_parse_from([
            "unbak-server",
            "--bind",
            "127.0.0.1:0",
            "--bootstrap-admin-user",
            "bootadmin",
            "--bootstrap-admin-password-file",
            pw_path.to_str().expect("str"),
        ])
        .expect("parse bootstrap args");

        let logs = SharedBuf::default();
        let subscriber = tracing_subscriber::fmt()
            .with_max_level(tracing::Level::WARN)
            .with_ansi(false)
            .with_writer(logs.clone())
            .finish();

        let built = build_app_components_with_store_init_and_env(
            &args,
            CancellationToken::new(),
            || Ok(InMemoryStore::new()),
            StorageEnvPresence {
                database_url_set: true,
                db_max_connections_set: true,
                public_url: None,
                ..StorageEnvPresence::default()
            },
        )
        .with_subscriber(subscriber)
        .await
        .expect("build app with bootstrap user");

        let logged = String::from_utf8(logs.0.lock().expect("lock log buffer").clone())
            .expect("valid utf-8 logs");
        assert!(
            logged.contains("InMemoryStore") && logged.contains("restarts"),
            "expected unconditional InMemoryStore startup warning even with bootstrap users, got:\n{logged}"
        );
        assert!(
            logged.contains("DATABASE_URL") && logged.contains("UNBAK_DB_MAX_CONNECTIONS"),
            "expected ignored PostgreSQL env var warning, got:\n{logged}"
        );
        assert!(
            !logged.contains("postgres://") && !logged.contains("postgresql://"),
            "startup warning must never print raw DATABASE_URL values, got:\n{logged}"
        );

        // Verify /healthz exposes storage_mode without env var details.
        let health_resp = built
            .router
            .clone()
            .oneshot(
                http::Request::builder()
                    .uri("/healthz")
                    .body(axum::body::Body::empty())
                    .expect("build healthz request"),
            )
            .await
            .expect("healthz response");
        assert_eq!(health_resp.status(), http::StatusCode::OK);
        let health_bytes = axum::body::to_bytes(health_resp.into_body(), 1024 * 16)
            .await
            .expect("read healthz body");
        let health_json: serde_json::Value =
            serde_json::from_slice(&health_bytes).expect("parse healthz json");
        assert_eq!(health_json["status"], "ok");
        assert_eq!(health_json["storage_mode"], "in_memory");
        assert!(health_json.get("ignored_database_url").is_none());

        // Verify /api/system/status requires authentication and reflects ignored_database_url.
        let unauth_resp = built
            .router
            .clone()
            .oneshot(
                http::Request::builder()
                    .uri("/api/system/status")
                    .body(axum::body::Body::empty())
                    .expect("build unauth status request"),
            )
            .await
            .expect("unauth status response");
        assert_eq!(unauth_resp.status(), http::StatusCode::UNAUTHORIZED);

        let login_resp = built
            .router
            .clone()
            .oneshot(
                http::Request::builder()
                    .method(http::Method::POST)
                    .uri("/api/auth/login")
                    .header(http::header::CONTENT_TYPE, "application/json")
                    .body(axum::body::Body::from(
                        serde_json::json!({
                            "username": "bootadmin",
                            "password": bootstrap_pw
                        })
                        .to_string(),
                    ))
                    .expect("build login request"),
            )
            .await
            .expect("login response");
        assert_eq!(login_resp.status(), http::StatusCode::OK);
        let login_bytes = axum::body::to_bytes(login_resp.into_body(), 1024 * 64)
            .await
            .expect("read login body");
        let login_json: serde_json::Value =
            serde_json::from_slice(&login_bytes).expect("parse login json");
        let token = login_json["access_token"].as_str().expect("access token");

        let status_resp = built
            .router
            .oneshot(
                http::Request::builder()
                    .uri("/api/system/status")
                    .header(http::header::AUTHORIZATION, format!("Bearer {token}"))
                    .body(axum::body::Body::empty())
                    .expect("build auth status request"),
            )
            .await
            .expect("auth status response");
        assert_eq!(status_resp.status(), http::StatusCode::OK);
        let status_bytes = axum::body::to_bytes(status_resp.into_body(), 1024 * 16)
            .await
            .expect("read status body");
        let status_json: serde_json::Value =
            serde_json::from_slice(&status_bytes).expect("parse status json");
        assert_eq!(status_json["storage_mode"], "in_memory");
        assert_eq!(status_json["ephemeral"], true);
        assert_eq!(status_json["ignored_database_url"], true);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn startup_smtp_flags_configure_workspace_relay_and_wrap_password() {
        let tmp = std::env::temp_dir().join(format!(
            "unbak-server-smtp-startup-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&tmp).expect("create tmp dir");
        let pw_path = tmp.join("smtp.pw");
        std::fs::write(&pw_path, "startup-relay-secret\n").expect("write smtp pw");

        let args = ServerArgs::try_parse_from([
            "unbak-server",
            "--bind",
            "127.0.0.1:0",
            "--smtp-host",
            "smtp.example.org",
            "--smtp-port",
            "465",
            "--smtp-tls-mode",
            "tls",
            "--smtp-from",
            "alerts@example.org",
            "--smtp-username",
            "relay-bot",
            "--smtp-password-file",
            pw_path.to_str().expect("utf8 path"),
        ])
        .expect("parse smtp args");

        let built = build_app_components_with_store_init(&args, CancellationToken::new(), || {
            Ok(InMemoryStore::new())
        })
        .await
        .expect("build app with startup smtp");

        let settings = built
            .store
            .get_smtp_settings()
            .await
            .expect("get smtp settings");
        assert!(settings.configured);
        assert_eq!(settings.host.as_deref(), Some("smtp.example.org"));
        assert_eq!(settings.port, Some(465));
        assert_eq!(settings.tls_mode, Some(SmtpTlsMode::Tls));
        assert_eq!(settings.from_address.as_deref(), Some("alerts@example.org"));
        assert_eq!(settings.username.as_deref(), Some("relay-bot"));
        let secret_id = settings.secret_id.expect("wrapped smtp secret_id");
        let unwrapped = built
            .store
            .unwrap_smtp_credential_secret(secret_id)
            .await
            .expect("unwrap startup smtp credential");
        assert_eq!(unwrapped.expose_secret(), b"startup-relay-secret");

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn build_app_seeds_sample_dataset_before_first_http_request_when_flag_enabled() {
        let tmp = std::env::temp_dir().join(format!("unbak-seed-sample-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).expect("create temp dir");
        let admin_pw_path = tmp.join("admin.pw");
        let bootstrap_pw = format!("syn-{}", uuid::Uuid::new_v4());
        std::fs::write(&admin_pw_path, format!("{bootstrap_pw}\n")).expect("write pw");

        let args = ServerArgs::try_parse_from([
            "unbak-server",
            "--bind",
            "127.0.0.1:0",
            "--bootstrap-admin-user",
            "seedadmin",
            "--bootstrap-admin-password-file",
            admin_pw_path.to_str().expect("str"),
            "--seed-sample-dataset",
        ])
        .expect("parse --seed-sample-dataset args");
        assert!(args.seed_sample_dataset);

        let router = build_app(&args, CancellationToken::new())
            .await
            .expect("build_app with --seed-sample-dataset should succeed");

        let login_resp = router
            .clone()
            .oneshot(
                http::Request::builder()
                    .method(http::Method::POST)
                    .uri("/api/auth/login")
                    .header(http::header::CONTENT_TYPE, "application/json")
                    .body(axum::body::Body::from(
                        serde_json::json!({
                            "username": "seedadmin",
                            "password": bootstrap_pw
                        })
                        .to_string(),
                    ))
                    .expect("build login request"),
            )
            .await
            .expect("login response");
        assert_eq!(login_resp.status(), http::StatusCode::OK);
        let login_bytes = axum::body::to_bytes(login_resp.into_body(), 1024 * 64)
            .await
            .expect("read login body");
        let login_json: serde_json::Value =
            serde_json::from_slice(&login_bytes).expect("parse login json");
        let token = login_json["access_token"].as_str().expect("access token");

        let conns_resp = router
            .oneshot(
                http::Request::builder()
                    .uri("/api/connections")
                    .header(http::header::AUTHORIZATION, format!("Bearer {token}"))
                    .body(axum::body::Body::empty())
                    .expect("build connections request"),
            )
            .await
            .expect("connections response");
        assert_eq!(conns_resp.status(), http::StatusCode::OK);
        let conns_bytes = axum::body::to_bytes(conns_resp.into_body(), 1024 * 64)
            .await
            .expect("read connections body");
        let conns_json: serde_json::Value =
            serde_json::from_slice(&conns_bytes).expect("parse connections json");
        let conns = conns_json.as_array().expect("connections array");
        assert_eq!(conns.len(), 1);
        assert_eq!(conns[0]["name"], "sample-clinical-bak");
        assert_eq!(conns[0]["is_sample"], true);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn public_url_cli_and_env_resolution_normalizes_and_fails_closed_on_invalid_values() {
        // 1. CLI --public-url canonicalizes scheme/host/default port and populates BuiltApp.public_url.
        let cli_args = ServerArgs::try_parse_from([
            "unbak-server",
            "--bind",
            "127.0.0.1:0",
            "--public-url",
            "HTTPS://Console.Example.COM:443",
        ])
        .expect("parse --public-url");
        let built = build_app_components_with_store_init_and_env(
            &cli_args,
            CancellationToken::new(),
            || Ok(InMemoryStore::new()),
            StorageEnvPresence::default(),
        )
        .await
        .expect("valid --public-url should succeed");
        assert_eq!(
            built.public_url.as_deref(),
            Some("https://console.example.com")
        );

        // 2. UNBAK_PUBLIC_URL fallback works when --public-url is omitted.
        let bare_args =
            ServerArgs::try_parse_from(["unbak-server", "--bind", "127.0.0.1:0"]).expect("parse");
        let env_built = build_app_components_with_store_init_and_env(
            &bare_args,
            CancellationToken::new(),
            || Ok(InMemoryStore::new()),
            StorageEnvPresence {
                public_url: Some(std::ffi::OsString::from("http://localhost:5173")),
                ..StorageEnvPresence::default()
            },
        )
        .await
        .expect("valid UNBAK_PUBLIC_URL should succeed");
        assert_eq!(
            env_built.public_url.as_deref(),
            Some("http://localhost:5173")
        );

        // 3. CLI --public-url takes precedence over UNBAK_PUBLIC_URL.
        let override_built = build_app_components_with_store_init_and_env(
            &cli_args,
            CancellationToken::new(),
            || Ok(InMemoryStore::new()),
            StorageEnvPresence {
                public_url: Some(std::ffi::OsString::from("https://env.example.com")),
                ..StorageEnvPresence::default()
            },
        )
        .await
        .expect("cli --public-url should override UNBAK_PUBLIC_URL");
        assert_eq!(
            override_built.public_url.as_deref(),
            Some("https://console.example.com")
        );

        // 4. Blank UNBAK_PUBLIC_URL strings are treated as unset.
        for blank in ["", "   ", "\t\n"] {
            let blank_built = build_app_components_with_store_init_and_env(
                &bare_args,
                CancellationToken::new(),
                || Ok(InMemoryStore::new()),
                StorageEnvPresence {
                    public_url: Some(std::ffi::OsString::from(blank)),
                    ..StorageEnvPresence::default()
                },
            )
            .await
            .expect("blank UNBAK_PUBLIC_URL should be treated as unset");
            assert_eq!(blank_built.public_url, None);
        }

        // 4b. Valid host:port, default port, and IPv6 origins are accepted and normalized.
        for (input, expected) in [
            (
                "https://console.example.com:8443",
                "https://console.example.com:8443",
            ),
            (
                "http://CONSOLE.EXAMPLE.COM:80",
                "http://console.example.com",
            ),
            ("http://[::1]:5173", "http://[::1]:5173"),
        ] {
            let ok_args = ServerArgs::try_parse_from([
                "unbak-server",
                "--bind",
                "127.0.0.1:0",
                "--public-url",
                input,
            ])
            .expect("parse valid --public-url");
            let ok_built = build_app_components_with_store_init_and_env(
                &ok_args,
                CancellationToken::new(),
                || Ok(InMemoryStore::new()),
                StorageEnvPresence::default(),
            )
            .await
            .expect("valid --public-url should succeed");
            assert_eq!(ok_built.public_url.as_deref(), Some(expected));
        }

        // 5. Invalid --public-url values fail closed at startup (including trailing slashes and port 0).
        for bad in [
            "",
            "   ",
            "ftp://console.example.com",
            "javascript:alert(1)",
            "https://",
            "https://:8080",
            "https://console.example.com:",
            "https://console.example.com:0",
            "https://console.example.com:notaport",
            "https://console.example.com:99999",
            "https://console.example.com/",
            "https://console.example.com///",
            "https://console.example.com\\evil",
            "https://console.example.com\"x",
            "https://console.example.com/app",
            "https://console.example.com?foo=bar",
            "https://console.example.com#section",
            "https://user:pass@console.example.com",
            "https://console example.com",
            "https://console.example.com\n",
        ] {
            let bad_args = ServerArgs::try_parse_from([
                "unbak-server",
                "--bind",
                "127.0.0.1:0",
                "--public-url",
                bad,
            ])
            .expect("parse bad --public-url");
            let err = match build_app_components_with_store_init_and_env(
                &bad_args,
                CancellationToken::new(),
                || Ok(InMemoryStore::new()),
                StorageEnvPresence::default(),
            )
            .await
            {
                Ok(_) => panic!("expected invalid --public-url `{bad:?}` to fail startup"),
                Err(err) => err,
            };
            assert!(
                err.to_string().contains("--public-url"),
                "error for `{bad:?}` should mention --public-url, got: {err}"
            );
        }

        // 6. Invalid UNBAK_PUBLIC_URL values fail closed at startup.
        for bad in [
            "ftp://env.example.com",
            "https://env.example.com/subpath",
            "https://env.example.com?x=1",
            "https://env.example.com#frag",
            "https://env.example.com\r\n",
        ] {
            let err = match build_app_components_with_store_init_and_env(
                &bare_args,
                CancellationToken::new(),
                || Ok(InMemoryStore::new()),
                StorageEnvPresence {
                    public_url: Some(std::ffi::OsString::from(bad)),
                    ..StorageEnvPresence::default()
                },
            )
            .await
            {
                Ok(_) => panic!("expected invalid UNBAK_PUBLIC_URL `{bad:?}` to fail startup"),
                Err(err) => err,
            };
            assert!(
                err.to_string().contains("UNBAK_PUBLIC_URL"),
                "error for `{bad:?}` should mention UNBAK_PUBLIC_URL, got: {err}"
            );
        }
    }

    #[tokio::test]
    async fn startup_smtp_without_public_url_logs_warning_and_with_public_url_does_not() {
        use std::io::Write;
        use std::sync::Mutex;
        use tracing::instrument::WithSubscriber as _;

        #[derive(Clone, Default)]
        struct SharedBuf(Arc<Mutex<Vec<u8>>>);

        struct BufWriter(Arc<Mutex<Vec<u8>>>);

        impl Write for BufWriter {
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

        impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for SharedBuf {
            type Writer = BufWriter;

            fn make_writer(&'a self) -> Self::Writer {
                BufWriter(Arc::clone(&self.0))
            }
        }

        let _ = tracing::subscriber::set_global_default(
            tracing_subscriber::fmt()
                .with_max_level(tracing::Level::WARN)
                .with_writer(std::io::sink)
                .finish(),
        );

        // 1. SMTP configured without --public-url / UNBAK_PUBLIC_URL -> logs warning.
        let logs_without = SharedBuf::default();
        let sub_without = tracing_subscriber::fmt()
            .with_max_level(tracing::Level::WARN)
            .with_ansi(false)
            .with_writer(logs_without.clone())
            .finish();
        let smtp_only_args = ServerArgs::try_parse_from([
            "unbak-server",
            "--bind",
            "127.0.0.1:0",
            "--smtp-host",
            "smtp.example.org",
            "--smtp-from",
            "alerts@example.org",
        ])
        .expect("parse smtp args");
        build_app_components_with_store_init_and_env(
            &smtp_only_args,
            CancellationToken::new(),
            || Ok(InMemoryStore::new()),
            StorageEnvPresence::default(),
        )
        .with_subscriber(sub_without)
        .await
        .expect("build app with startup smtp");

        let logged_without =
            String::from_utf8(logs_without.0.lock().expect("lock log buffer").clone())
                .expect("valid utf-8 logs");
        assert!(
            logged_without.contains("--public-url") && logged_without.contains("UNBAK_PUBLIC_URL"),
            "expected startup warning when SMTP is configured without public URL, got:\n{logged_without}"
        );

        // 2. SMTP configured with --public-url -> does not log missing public URL warning.
        let logs_with = SharedBuf::default();
        let sub_with = tracing_subscriber::fmt()
            .with_max_level(tracing::Level::WARN)
            .with_ansi(false)
            .with_writer(logs_with.clone())
            .finish();
        let smtp_and_public_args = ServerArgs::try_parse_from([
            "unbak-server",
            "--bind",
            "127.0.0.1:0",
            "--smtp-host",
            "smtp.example.org",
            "--smtp-from",
            "alerts@example.org",
            "--public-url",
            "https://console.example.org",
        ])
        .expect("parse smtp + public-url args");
        build_app_components_with_store_init_and_env(
            &smtp_and_public_args,
            CancellationToken::new(),
            || Ok(InMemoryStore::new()),
            StorageEnvPresence::default(),
        )
        .with_subscriber(sub_with)
        .await
        .expect("build app with startup smtp and public url");

        let logged_with = String::from_utf8(logs_with.0.lock().expect("lock log buffer").clone())
            .expect("valid utf-8 logs");
        assert!(
            !logged_with.contains("without --public-url or UNBAK_PUBLIC_URL"),
            "unexpected missing public URL warning when --public-url is configured:\n{logged_with}"
        );
    }

    #[tokio::test]
    async fn public_url_flag_normalizes_and_overrides_untrusted_origin_end_to_end() {
        let tmp = std::env::temp_dir().join(format!("unbak-public-url-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).expect("mkdir");
        let admin_pw_path = tmp.join("admin.pw");
        let bootstrap_pw = format!("syn-{}", uuid::Uuid::new_v4());
        std::fs::write(&admin_pw_path, format!("{bootstrap_pw}\n")).expect("write pw");

        let args = ServerArgs::try_parse_from([
            "unbak-server",
            "--bind",
            "127.0.0.1:0",
            "--public-url",
            "HTTPS://Console.Acme.Example:443",
            "--bootstrap-admin-user",
            "urladmin",
            "--bootstrap-admin-password-file",
            admin_pw_path.to_str().expect("str"),
        ])
        .expect("parse valid --public-url args");
        let router = build_app(&args, CancellationToken::new())
            .await
            .expect("build_app with valid --public-url should succeed");

        let login_resp = router
            .clone()
            .oneshot(
                http::Request::builder()
                    .method(http::Method::POST)
                    .uri("/api/auth/login")
                    .header(http::header::CONTENT_TYPE, "application/json")
                    .body(axum::body::Body::from(
                        serde_json::json!({
                            "username": "urladmin",
                            "password": bootstrap_pw
                        })
                        .to_string(),
                    ))
                    .expect("build login request"),
            )
            .await
            .expect("login response");
        assert_eq!(login_resp.status(), http::StatusCode::OK);
        let login_bytes = axum::body::to_bytes(login_resp.into_body(), 1024 * 64)
            .await
            .expect("read login body");
        let login_json: serde_json::Value =
            serde_json::from_slice(&login_bytes).expect("parse login json");
        let token = login_json["access_token"].as_str().expect("access token");

        let invite_resp = router
            .oneshot(
                http::Request::builder()
                    .method(http::Method::POST)
                    .uri("/api/users/invitations")
                    .header(http::header::AUTHORIZATION, format!("Bearer {token}"))
                    .header(http::header::CONTENT_TYPE, "application/json")
                    .header(
                        http::header::ORIGIN,
                        "https://untrusted-origin-marker.example",
                    )
                    .body(axum::body::Body::from(
                        serde_json::json!({
                            "username": "invited.user",
                            "display_name": "Invited User",
                            "email": "invited.user@acme.example",
                            "roles": ["viewer"]
                        })
                        .to_string(),
                    ))
                    .expect("build invite request"),
            )
            .await
            .expect("invite response");
        assert_eq!(invite_resp.status(), http::StatusCode::CREATED);
        let invite_bytes = axum::body::to_bytes(invite_resp.into_body(), 1024 * 64)
            .await
            .expect("read invite body");
        let invite_json: serde_json::Value =
            serde_json::from_slice(&invite_bytes).expect("parse invite json");
        let invite_url = invite_json["invite_url"]
            .as_str()
            .expect("invite_url should be populated from --public-url");
        assert!(
            invite_url.starts_with("https://console.acme.example/invite/"),
            "expected normalized --public-url, got: {invite_url}"
        );

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn metrics_bind_flag_env_fallback_and_conflict_validation() {
        let default_bind: SocketAddr = "127.0.0.1:8080".parse().expect("bind");

        // Omitted CLI and env returns None.
        assert_eq!(
            resolve_startup_metrics_bind(default_bind, None, None).expect("none"),
            None
        );

        // Blank env var is treated as unset.
        assert_eq!(
            resolve_startup_metrics_bind(default_bind, None, Some(std::ffi::OsStr::new("   ")))
                .expect("blank"),
            None
        );

        // Valid env fallback parses cleanly.
        let env_addr: SocketAddr = "127.0.0.1:9464".parse().expect("addr");
        assert_eq!(
            resolve_startup_metrics_bind(
                default_bind,
                None,
                Some(std::ffi::OsStr::new("127.0.0.1:9464"))
            )
            .expect("env"),
            Some(env_addr)
        );

        // CLI flag takes precedence over env var.
        let cli_addr: SocketAddr = "127.0.0.1:9465".parse().expect("cli");
        assert_eq!(
            resolve_startup_metrics_bind(
                default_bind,
                Some(cli_addr),
                Some(std::ffi::OsStr::new("127.0.0.1:9464"))
            )
            .expect("cli precedence"),
            Some(cli_addr)
        );

        // Invalid env address errors cleanly.
        let bad_env = resolve_startup_metrics_bind(
            default_bind,
            None,
            Some(std::ffi::OsStr::new("not-a-socket-addr")),
        );
        assert!(bad_env.is_err());

        // Conflicting --bind and --metrics-bind is rejected.
        let conflict = resolve_startup_metrics_bind(default_bind, Some(default_bind), None);
        assert!(conflict.is_err());
        let err_msg = conflict.expect_err("conflict").to_string();
        assert!(
            err_msg.contains("--metrics-bind") && err_msg.contains("--bind"),
            "unexpected conflict error: {err_msg}"
        );

        // Ephemeral 127.0.0.1:0 on both bind and metrics-bind is allowed.
        let ephemeral: SocketAddr = "127.0.0.1:0".parse().expect("ephemeral");
        assert_eq!(
            resolve_startup_metrics_bind(ephemeral, Some(ephemeral), None).expect("ephemeral"),
            Some(ephemeral)
        );
    }

    #[tokio::test]
    async fn metrics_listener_serves_prometheus_text_with_http_and_worker_metrics() {
        let args = ServerArgs::try_parse_from([
            "unbak-server",
            "--bind",
            "127.0.0.1:0",
            "--metrics-bind",
            "127.0.0.1:0",
        ])
        .expect("parse args");
        let shutdown_token = CancellationToken::new();
        let built = build_app_components_with_store_init_and_env(
            &args,
            shutdown_token.clone(),
            || Ok(InMemoryStore::new()),
            StorageEnvPresence::default(),
        )
        .await
        .expect("build app");
        assert_eq!(
            built.metrics_bind,
            Some("127.0.0.1:0".parse().expect("addr"))
        );

        // Register one active worker so fleet gauges are non-zero on scrape.
        let _ = built
            .store
            .record_worker_activity(
                "worker-metrics-1",
                unbak_server::models::WorkerActivityKind::Idle,
                None,
                jiff::Timestamp::now(),
            )
            .await
            .expect("record worker activity");

        let api_listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind api");
        let api_addr = api_listener.local_addr().expect("api addr");

        let metrics_listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind metrics");
        let metrics_addr = metrics_listener.local_addr().expect("metrics addr");

        let metrics_router = build_metrics_router(built.metrics.clone(), Arc::clone(&built.store));

        let api_handle = tokio::spawn(serve_listener_with_timeouts(
            api_listener,
            built.router,
            shutdown_token.clone(),
            shutdown_token.clone().cancelled_owned(),
            DEFAULT_HTTP1_HEADER_READ_TIMEOUT,
        ));
        let metrics_handle = tokio::spawn(serve_listener_with_timeouts(
            metrics_listener,
            metrics_router,
            shutdown_token.clone(),
            shutdown_token.clone().cancelled_owned(),
            DEFAULT_HTTP1_HEADER_READ_TIMEOUT,
        ));

        let client = reqwest::Client::new();

        // Hit a matched route (/healthz) and an unmatched 404 route on the API listener.
        let health_resp = client
            .get(format!("http://{api_addr}/healthz"))
            .send()
            .await
            .expect("GET /healthz");
        assert_eq!(health_resp.status(), reqwest::StatusCode::OK);

        let not_found_resp = client
            .get(format!("http://{api_addr}/no-such-route-12345"))
            .send()
            .await
            .expect("GET /no-such-route-12345");
        assert_eq!(not_found_resp.status(), reqwest::StatusCode::NOT_FOUND);

        // Scrape the dedicated metrics listener.
        let metrics_resp = client
            .get(format!("http://{metrics_addr}/metrics"))
            .send()
            .await
            .expect("GET /metrics");
        assert_eq!(metrics_resp.status(), reqwest::StatusCode::OK);
        let content_type = metrics_resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        assert_eq!(content_type, unbak_server::PROMETHEUS_CONTENT_TYPE);
        let body = metrics_resp.text().await.expect("metrics body");

        assert!(
            body.contains(
                "unbak_http_requests_total{method=\"GET\",path=\"/healthz\",status=\"200\"} 1"
            ),
            "expected /healthz counter in metrics output:\n{body}"
        );
        assert!(
            body.contains(
                "unbak_http_requests_total{method=\"GET\",path=\"unmatched\",status=\"404\"} 1"
            ),
            "expected unmatched 404 counter in metrics output:\n{body}"
        );
        assert!(
            !body.contains("/no-such-route-12345"),
            "raw 404 URL must not appear in metrics labels:\n{body}"
        );
        assert!(
            body.contains(
                "unbak_http_request_duration_seconds_count{method=\"GET\",path=\"/healthz\",status=\"200\"} 1"
            ),
            "expected latency histogram count in metrics output:\n{body}"
        );
        assert!(
            body.contains("unbak_server_build_info{version=\""),
            "expected build info in metrics output:\n{body}"
        );
        assert!(
            body.contains("unbak_workers_active 1"),
            "expected active worker gauge in metrics output:\n{body}"
        );
        assert!(
            body.contains("unbak_workers_stale 0"),
            "expected stale worker gauge in metrics output:\n{body}"
        );

        shutdown_token.cancel();
        api_handle
            .await
            .expect("join api")
            .expect("api clean shutdown");
        metrics_handle
            .await
            .expect("join metrics")
            .expect("metrics clean shutdown");
    }

    #[tokio::test]
    async fn startup_signup_config_supports_cli_flags_env_fallback_and_rejects_high_risk_roles() {
        // 1. CLI flags configure enabled signup with normalized domains and viewer default role.
        let cli_args = ServerArgs::try_parse_from([
            "unbak-server",
            "--bind",
            "127.0.0.1:0",
            "--signup-enabled",
            "--signup-allowed-domain",
            "ACME.COM",
            "--signup-allowed-domain",
            "subsidiary.io",
            "--signup-default-role",
            "viewer",
        ])
        .expect("parse signup cli args");
        let built = build_app_components_with_store_init_and_env(
            &cli_args,
            CancellationToken::new(),
            || Ok(InMemoryStore::new()),
            StorageEnvPresence::default(),
        )
        .await
        .expect("build app with cli signup config");
        let settings = built
            .store
            .get_signup_settings()
            .await
            .expect("get signup settings");
        assert!(settings.enabled);
        assert_eq!(settings.allowed_domains, vec!["acme.com", "subsidiary.io"]);
        assert_eq!(settings.default_role, "viewer");

        // 2. Environment variables configure signup when CLI flags are omitted.
        let bare_args = ServerArgs::try_parse_from(["unbak-server", "--bind", "127.0.0.1:0"])
            .expect("parse bare args");
        let env_built = build_app_components_with_store_init_and_env(
            &bare_args,
            CancellationToken::new(),
            || Ok(InMemoryStore::new()),
            StorageEnvPresence {
                signup_enabled: Some(std::ffi::OsString::from("true")),
                signup_allowed_domains: Some(std::ffi::OsString::from(
                    "corp.example.com, acme.com",
                )),
                signup_default_role: Some(std::ffi::OsString::from("viewer")),
                ..StorageEnvPresence::default()
            },
        )
        .await
        .expect("build app with env signup config");
        let env_settings = env_built
            .store
            .get_signup_settings()
            .await
            .expect("get env signup settings");
        assert!(env_settings.enabled);
        assert_eq!(
            env_settings.allowed_domains,
            vec!["corp.example.com", "acme.com"]
        );
        assert_eq!(env_settings.default_role, "viewer");

        // 3. Non-viewer default roles (admin, data_steward) are rejected at startup.
        for disallowed_role in ["admin", "data_steward"] {
            let bad_role_args = ServerArgs::try_parse_from([
                "unbak-server",
                "--bind",
                "127.0.0.1:0",
                "--signup-enabled",
                "--signup-allowed-domain",
                "acme.com",
                "--signup-default-role",
                disallowed_role,
            ])
            .expect("parse bad role args");
            assert!(
                build_app_components_with_store_init_and_env(
                    &bad_role_args,
                    CancellationToken::new(),
                    || Ok(InMemoryStore::new()),
                    StorageEnvPresence::default(),
                )
                .await
                .is_err(),
                "expected {disallowed_role} to be rejected as unverified signup default role"
            );
        }
    }

    #[tokio::test]
    async fn startup_separates_kek_and_external_secret_store_init_errors() {
        let args = ServerArgs::try_parse_from(["unbak-server", "--bind", "127.0.0.1:0"])
            .expect("parse args");

        // External secret store errors must not blame UNBAK_KEK_FILE.
        let Err(ext_err) = build_app_components_with_store_init_and_env(
            &args,
            CancellationToken::new(),
            || {
                Err(StoreInitError::ExternalSecretStores(
                    unbak_keys::KeyError::ExternalBackendNotConfigured {
                        backend: "hashicorp_vault",
                        hint: "UNBAK_VAULT_ADDR is set but no HashiCorp Vault auth is configured; set UNBAK_VAULT_TOKEN_FILE, UNBAK_VAULT_TOKEN, VAULT_TOKEN, or UNBAK_VAULT_K8S_ROLE.".to_owned(),
                    },
                ))
            },
            StorageEnvPresence::default(),
        )
        .await else {
            panic!("expected external secret store init failure");
        };
        let ext_msg = format!("{ext_err:#}");
        assert!(
            ext_msg.contains("HashiCorp Vault") && ext_msg.contains("UNBAK_VAULT_ADDR"),
            "external store error should name HashiCorp Vault and UNBAK_VAULT_ADDR, got: {ext_msg}"
        );
        assert!(
            !ext_msg.contains("UNBAK_KEK_FILE"),
            "external store error must not mention UNBAK_KEK_FILE, got: {ext_msg}"
        );

        // KEK provider errors continue to blame UNBAK_KEK_FILE.
        let Err(kek_err) = build_app_components_with_store_init_and_env(
            &args,
            CancellationToken::new(),
            || {
                Err(StoreInitError::KekProvider(
                    unbak_keys::KeyError::InvalidKeyFile {
                        path: "/tmp/invalid.kek".to_owned(),
                        reason: "malformed key material".to_owned(),
                    },
                ))
            },
            StorageEnvPresence::default(),
        )
        .await
        else {
            panic!("expected KEK init failure");
        };
        let kek_msg = format!("{kek_err:#}");
        assert!(
            kek_msg.contains("UNBAK_KEK_FILE"),
            "KEK error should mention UNBAK_KEK_FILE, got: {kek_msg}"
        );
    }

    #[test]
    fn startup_session_timeout_env_parsers_validate_ranges_and_fallbacks() {
        use std::ffi::OsStr;

        // Inactivity timeout: unset/blank -> None, 0..=86400 -> Some, out-of-range/non-int -> Err.
        assert_eq!(
            resolve_startup_session_inactivity_timeout_secs(None).expect("unset"),
            None
        );
        assert_eq!(
            resolve_startup_session_inactivity_timeout_secs(Some(OsStr::new("  "))).expect("blank"),
            None
        );
        assert_eq!(
            resolve_startup_session_inactivity_timeout_secs(Some(OsStr::new("0"))).expect("zero"),
            Some(0)
        );
        assert_eq!(
            resolve_startup_session_inactivity_timeout_secs(Some(OsStr::new("1800")))
                .expect("1800"),
            Some(1800)
        );
        assert_eq!(
            resolve_startup_session_inactivity_timeout_secs(Some(OsStr::new("86400")))
                .expect("max"),
            Some(86_400)
        );
        assert!(
            resolve_startup_session_inactivity_timeout_secs(Some(OsStr::new("86401"))).is_err()
        );
        assert!(resolve_startup_session_inactivity_timeout_secs(Some(OsStr::new("-5"))).is_err());

        // Max length hours: UNBAK_SESSION_MAX_LENGTH_HOURS takes precedence over UNBAK_SESSION_TTL_HOURS.
        assert_eq!(
            resolve_startup_session_max_length_hours(None, None).expect("both unset"),
            None
        );
        assert_eq!(
            resolve_startup_session_max_length_hours(None, Some(OsStr::new("24")))
                .expect("fallback"),
            Some(24)
        );
        assert_eq!(
            resolve_startup_session_max_length_hours(
                Some(OsStr::new("8")),
                Some(OsStr::new("24")),
            )
            .expect("primary wins"),
            Some(8)
        );
        assert!(resolve_startup_session_max_length_hours(Some(OsStr::new("0")), None).is_err());
        assert!(resolve_startup_session_max_length_hours(Some(OsStr::new("169")), None).is_err());
    }
}
