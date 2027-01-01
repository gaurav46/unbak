//! Remote control-plane subcommands (`auth`, `workspaces`, `connections`, `sinks`, `policies`,
//! `pipelines`, `runs`, `keys`, and `system`) for `unbak-cli`.
//!
//! All commands emit deterministic [`CliOutput`] (`schema_version = "1"`) when
//! `--json` is passed and never print raw passwords, `unbak_pqt_` tokens, or
//! secret material to stdout or stderr.

#![forbid(unsafe_code)]

use std::io::Read;
use std::path::PathBuf;

use anyhow::{Context, bail};
use base64::Engine as _;
use clap::{Args, Subcommand};
use serde_json::json;
use unbak_core::{SecretBytes, Sensitive};
use unbak_server::models::{
    AbortRunRequest, CreateApiTokenRequest, CreateConnectionRequest, CreatePipelineRequest,
    CreatePolicyRequest, CreatePolicyVersionRequest, CreateSecretRequest, CreateSinkRequest,
    LoginRequest, Permission, PolicyDefinition, PolicyEnvironment, SecretStorageBackend,
    StartRunRequest, TargetMode, UpdateConnectionRequest, UpdatePipelineRequest,
    UpdatePolicyRequest, UpdateSinkRequest,
};
use unbak_server::store::is_server_generated_secret_purpose;
use uuid::Uuid;

use crate::CliOutput;
use crate::client::UnbakClient;
use crate::config::{
    CliProfile, RemoteContextEnv, RemoteOverrides, ResolvedRemoteContext, is_non_loopback_http,
    load_config, normalize_server_url_with_options, resolve_remote_context, save_config,
    write_secret_file,
};

// ---------------- Auth ----------------

/// Arguments for `unbak auth`.
#[derive(Debug, Args)]
pub struct AuthArgs {
    /// Auth subcommand.
    #[command(subcommand)]
    pub command: AuthCommand,
}

/// Supported `unbak auth` subcommands.
#[derive(Debug, Subcommand)]
pub enum AuthCommand {
    /// Authenticate against a live `unbak-server` and save the session token to a CLI profile.
    Login(AuthLoginArgs),
    /// Show the active CLI profile, server URL, and authenticated user status.
    Status,
    /// Log out of the current session and clear the saved profile token.
    Logout,
    /// Manage personal API tokens (`unbak_pqt_...`).
    Token(AuthTokenArgs),
}

/// Arguments for `unbak auth login`.
#[derive(Debug, Args)]
pub struct AuthLoginArgs {
    /// Username to authenticate.
    #[arg(long)]
    pub username: String,
    /// Path to a file containing the password (preferred over stdin; never pass passwords as CLI args).
    #[arg(long, conflicts_with = "password_stdin")]
    pub password_file: Option<PathBuf>,
    /// Read the password from standard input.
    #[arg(long, default_value_t = false)]
    pub password_stdin: bool,
}

/// Arguments for `unbak auth token`.
#[derive(Debug, Args)]
pub struct AuthTokenArgs {
    /// Personal API token subcommand.
    #[command(subcommand)]
    pub command: AuthTokenCommand,
}

/// Supported `unbak auth token` subcommands.
#[derive(Debug, Subcommand)]
pub enum AuthTokenCommand {
    /// Mint a new personal API token (`unbak_pqt_...`) and persist it securely without printing it.
    Create(AuthTokenCreateArgs),
    /// List personal API tokens for the authenticated user.
    List,
    /// Revoke a personal API token by ID.
    Revoke(IdArg),
}

/// Arguments for `unbak auth token create`.
#[derive(Debug, Args)]
pub struct AuthTokenCreateArgs {
    /// Human-readable token name (1..=80 characters).
    #[arg(long)]
    pub name: String,
    /// Expiration duration in days (`7`, `30`, `90`, `180`, or `365`).
    #[arg(long, default_value_t = 30)]
    pub expires_in_days: u16,
    /// Optional comma-separated permission scopes (omit to inherit caller's effective permissions).
    #[arg(long, value_delimiter = ',')]
    pub scopes: Option<Vec<String>>,
    /// Write the minted `unbak_pqt_` token to this file with `0600` permissions (never printed to stdout).
    #[arg(long)]
    pub output_file: Option<PathBuf>,
    /// Save the minted `unbak_pqt_` token into the named CLI profile (never printed to stdout).
    #[arg(long)]
    pub save_profile: Option<String>,
}

// ---------------- Workspaces ----------------

/// Arguments for `unbak workspaces`.
#[derive(Debug, Args)]
pub struct WorkspacesArgs {
    /// Workspace subcommand.
    #[command(subcommand)]
    pub command: WorkspacesCommand,
}

/// Supported `unbak workspaces` subcommands.
#[derive(Debug, Subcommand)]
pub enum WorkspacesCommand {
    /// List workspaces accessible to the authenticated caller (`GET /api/workspaces`).
    List,
    /// Verify access to a workspace and save it as the active CLI profile's default workspace.
    Use(WorkspaceUseArgs),
}

/// Arguments for `unbak workspaces use`.
#[derive(Debug, Args)]
pub struct WorkspaceUseArgs {
    /// Target workspace slug or UUID.
    pub workspace: String,
}

// ---------------- Shared ID arg ----------------

/// Single UUID resource identifier argument.
#[derive(Debug, Args)]
pub struct IdArg {
    /// Resource UUID.
    #[arg(long)]
    pub id: Uuid,
}

// ---------------- Connections ----------------

/// Arguments for `unbak connections`.
#[derive(Debug, Args)]
pub struct ConnectionsArgs {
    /// Connection subcommand.
    #[command(subcommand)]
    pub command: ConnectionsCommand,
}

/// Supported `unbak connections` subcommands.
#[derive(Debug, Subcommand)]
pub enum ConnectionsCommand {
    /// List registered source connections.
    List,
    /// Fetch a single source connection by ID (`GET /api/connections/{id}`).
    Get(IdArg),
    /// Create a new source connection.
    Create(ConnectionCreateArgs),
    /// Update an existing source connection.
    Update(ConnectionUpdateArgs),
    /// Delete an unused source connection by ID.
    Delete(IdArg),
}

/// Arguments for `unbak connections create`.
#[derive(Debug, Args)]
pub struct ConnectionCreateArgs {
    /// Unique connection name.
    #[arg(long)]
    pub name: String,
    /// Source connector kind (`mssql-bak` or `postgres`).
    #[arg(long)]
    pub kind: String,
    /// Non-secret connector configuration JSON object.
    #[arg(long, default_value = "{}")]
    pub config_json: String,
    /// Optional encrypted credential secret UUID.
    #[arg(long)]
    pub secret_id: Option<Uuid>,
    /// Optional encrypted SSH tunnel secret UUID.
    #[arg(long)]
    pub ssh_tunnel_secret_id: Option<Uuid>,
}

/// Arguments for `unbak connections update`.
#[derive(Debug, Args)]
pub struct ConnectionUpdateArgs {
    /// Connection UUID.
    #[arg(long)]
    pub id: Uuid,
    /// Optional updated connection name.
    #[arg(long)]
    pub name: Option<String>,
    /// Optional updated source connector kind.
    #[arg(long)]
    pub kind: Option<String>,
    /// Optional replacement non-secret configuration JSON object.
    #[arg(long)]
    pub config_json: Option<String>,
    /// Optional updated credential secret UUID.
    #[arg(long)]
    pub secret_id: Option<Uuid>,
}

// ---------------- Sinks ----------------

/// Arguments for `unbak sinks`.
#[derive(Debug, Args)]
pub struct SinksArgs {
    /// Sink subcommand.
    #[command(subcommand)]
    pub command: SinksCommand,
}

/// Supported `unbak sinks` subcommands.
#[derive(Debug, Subcommand)]
pub enum SinksCommand {
    /// List registered target sinks.
    List,
    /// Fetch a single target sink by ID (`GET /api/sinks/{id}`).
    Get(IdArg),
    /// Create a new target sink.
    Create(SinkCreateArgs),
    /// Update an existing target sink.
    Update(SinkUpdateArgs),
    /// Delete an unused target sink by ID.
    Delete(IdArg),
}

/// Arguments for `unbak sinks create`.
#[derive(Debug, Args)]
pub struct SinkCreateArgs {
    /// Unique sink name.
    #[arg(long)]
    pub name: String,
    /// Sink connector kind (`clickhouse` or `iceberg`).
    #[arg(long)]
    pub kind: String,
    /// Optional object-store URL for Iceberg lake sinks.
    #[arg(long)]
    pub object_store_url: Option<String>,
    /// Non-secret sink configuration JSON object.
    #[arg(long, default_value = "{}")]
    pub config_json: String,
    /// Optional encrypted credential secret UUID.
    #[arg(long)]
    pub secret_id: Option<Uuid>,
}

/// Arguments for `unbak sinks update`.
#[derive(Debug, Args)]
pub struct SinkUpdateArgs {
    /// Sink UUID.
    #[arg(long)]
    pub id: Uuid,
    /// Optional updated sink name.
    #[arg(long)]
    pub name: Option<String>,
    /// Optional updated sink kind.
    #[arg(long)]
    pub kind: Option<String>,
    /// Optional updated object-store URL.
    #[arg(long)]
    pub object_store_url: Option<String>,
    /// Optional replacement non-secret configuration JSON object.
    #[arg(long)]
    pub config_json: Option<String>,
}

// ---------------- Policies ----------------

/// Arguments for `unbak policies`.
#[derive(Debug, Args)]
pub struct PoliciesArgs {
    /// Policy subcommand.
    #[command(subcommand)]
    pub command: PoliciesCommand,
}

/// Supported `unbak policies` subcommands.
#[derive(Debug, Subcommand)]
pub enum PoliciesCommand {
    /// List governance policies.
    List(PoliciesListArgs),
    /// Fetch a single governance policy by ID (`GET /api/policies/{id}`).
    Get(IdArg),
    /// Create a governance policy header.
    Create(PolicyCreateArgs),
    /// Update metadata on an active governance policy.
    Update(PolicyUpdateArgs),
    /// Manage policy versions (draft/submit only; four-eyes approval is enforced by `unbak-server`).
    Versions(PolicyVersionsArgs),
}

/// Arguments for `unbak policies list`.
#[derive(Debug, Args)]
pub struct PoliciesListArgs {
    /// Include soft-archived policies.
    #[arg(long, default_value_t = false)]
    pub include_archived: bool,
}

/// Arguments for `unbak policies create`.
#[derive(Debug, Args)]
pub struct PolicyCreateArgs {
    /// Unique policy name.
    #[arg(long)]
    pub name: String,
    /// Human-readable description.
    #[arg(long, default_value = "")]
    pub description: String,
    /// Source connection UUID.
    #[arg(long)]
    pub connection_id: Uuid,
    /// Target sink UUID.
    #[arg(long)]
    pub sink_id: Uuid,
    /// Policy target environment (`lower-env` or `prod-analytics`).
    #[arg(long, default_value = "lower-env")]
    pub environment: String,
    /// Target write mode (`raw` or `lake`).
    #[arg(long, default_value = "lake")]
    pub target_mode: String,
}

/// Arguments for `unbak policies update`.
#[derive(Debug, Args)]
pub struct PolicyUpdateArgs {
    /// Policy UUID.
    #[arg(long)]
    pub id: Uuid,
    /// Optional updated policy name.
    #[arg(long)]
    pub name: Option<String>,
    /// Optional updated description.
    #[arg(long)]
    pub description: Option<String>,
}

/// Arguments for `unbak policies versions`.
#[derive(Debug, Args)]
pub struct PolicyVersionsArgs {
    /// Policy version subcommand.
    #[command(subcommand)]
    pub command: PolicyVersionsCommand,
}

/// Supported `unbak policies versions` subcommands.
#[derive(Debug, Subcommand)]
pub enum PolicyVersionsCommand {
    /// List versions of a policy.
    List(IdArg),
    /// Create a new draft policy version from a JSON definition file.
    Create(PolicyVersionCreateArgs),
    /// Submit a draft policy version for four-eyes approval.
    Submit(PolicyVersionSubmitArgs),
}

/// Arguments for `unbak policies versions create`.
#[derive(Debug, Args)]
pub struct PolicyVersionCreateArgs {
    /// Policy UUID.
    #[arg(long)]
    pub policy_id: Uuid,
    /// Path to a JSON file containing a `PolicyDefinition`.
    #[arg(long)]
    pub definition_file: PathBuf,
}

/// Arguments for `unbak policies versions submit`.
#[derive(Debug, Args)]
pub struct PolicyVersionSubmitArgs {
    /// Policy UUID.
    #[arg(long)]
    pub policy_id: Uuid,
    /// Draft policy version number to submit for four-eyes review.
    #[arg(long)]
    pub version: u32,
}

// ---------------- Pipelines ----------------

/// Arguments for `unbak pipelines`.
#[derive(Debug, Args)]
pub struct PipelinesArgs {
    /// Pipeline subcommand.
    #[command(subcommand)]
    pub command: PipelinesCommand,
}

/// Supported `unbak pipelines` subcommands.
#[derive(Debug, Subcommand)]
pub enum PipelinesCommand {
    /// List pipelines.
    List,
    /// Fetch a single pipeline by ID (`GET /api/pipelines/{id}`).
    Get(IdArg),
    /// Create a pipeline referencing an approved policy version.
    Create(PipelineCreateArgs),
    /// Update an idle pipeline.
    Update(PipelineUpdateArgs),
    /// Delete an idle pipeline.
    Delete(IdArg),
    /// Trigger a new run for a pipeline (`POST /api/pipelines/{id}/runs`).
    Run(PipelineTriggerRunArgs),
}

/// Arguments for `unbak pipelines create`.
#[derive(Debug, Args)]
pub struct PipelineCreateArgs {
    /// Unique pipeline name.
    #[arg(long)]
    pub name: String,
    /// Source connection UUID.
    #[arg(long)]
    pub connection_id: Uuid,
    /// Target sink UUID.
    #[arg(long)]
    pub sink_id: Uuid,
    /// Governance policy UUID.
    #[arg(long)]
    pub policy_id: Uuid,
    /// Approved policy version number.
    #[arg(long)]
    pub policy_version: u32,
    /// Target write mode (`raw` or `lake`).
    #[arg(long, default_value = "lake")]
    pub target_mode: String,
    /// Optional 5-field cron schedule.
    #[arg(long)]
    pub schedule_cron: Option<String>,
}

/// Arguments for `unbak pipelines update`.
#[derive(Debug, Args)]
pub struct PipelineUpdateArgs {
    /// Pipeline UUID.
    #[arg(long)]
    pub id: Uuid,
    /// Optional updated pipeline name.
    #[arg(long)]
    pub name: Option<String>,
    /// Optional updated approved policy version number.
    #[arg(long)]
    pub policy_version: Option<u32>,
}

/// Arguments for `unbak pipelines run`.
#[derive(Debug, Args)]
pub struct PipelineTriggerRunArgs {
    /// Pipeline UUID.
    #[arg(long)]
    pub id: Uuid,
    /// Optional source snapshot UUID.
    #[arg(long)]
    pub snapshot_id: Option<Uuid>,
    /// Optional partition count override.
    #[arg(long)]
    pub partition_count: Option<u32>,
}

// ---------------- Runs ----------------

/// Arguments for `unbak runs`.
#[derive(Debug, Args)]
pub struct RunsArgs {
    /// Run subcommand.
    #[command(subcommand)]
    pub command: RunsCommand,
}

/// Supported `unbak runs` subcommands.
#[derive(Debug, Subcommand)]
pub enum RunsCommand {
    /// List pipeline runs.
    List(RunsListArgs),
    /// Fetch a single run by ID (`GET /api/runs/{id}`).
    Get(IdArg),
    /// Abort an in-progress run (`POST /api/runs/{id}/abort`).
    Abort(RunAbortArgs),
}

/// Arguments for `unbak runs list`.
#[derive(Debug, Args)]
pub struct RunsListArgs {
    /// Optional pipeline UUID filter.
    #[arg(long)]
    pub pipeline_id: Option<Uuid>,
}

/// Arguments for `unbak runs abort`.
#[derive(Debug, Args)]
pub struct RunAbortArgs {
    /// Run UUID.
    #[arg(long)]
    pub id: Uuid,
    /// Reason for aborting the run.
    #[arg(long, default_value = "aborted via unbak-cli")]
    pub reason: String,
}

// ---------------- Keys ----------------

/// Arguments for `unbak keys`.
#[derive(Debug, Args)]
pub struct KeysArgs {
    /// Keys subcommand.
    #[command(subcommand)]
    pub command: KeysCommand,
}

/// Supported `unbak keys` subcommands.
#[derive(Debug, Subcommand)]
pub enum KeysCommand {
    /// List envelope-encrypted key/secret references (never returns plaintext).
    List,
    /// Fetch a single secret reference by ID (`GET /api/keys/{id}`).
    Get(IdArg),
    /// Create or generate an envelope-encrypted key or external secret reference.
    Create(KeyCreateArgs),
    /// Delete an unreferenced secret by ID.
    Delete(IdArg),
}

/// Arguments for `unbak keys create`.
#[derive(Debug, Args)]
pub struct KeyCreateArgs {
    /// Unique logical secret name.
    #[arg(long)]
    pub name: String,
    /// Purpose tag (e.g. `tokenization`, `date_shift`, `fake_seed`, `connection_credential`).
    #[arg(long)]
    pub purpose: String,
    /// Optional external KEK identifier.
    #[arg(long)]
    pub kek_id: Option<String>,
    /// Storage backend (`internal_envelope`, `aws_secrets_manager`, `gcp_secret_manager`, `azure_key_vault`, `hashicorp_vault`).
    #[arg(long, default_value = "internal_envelope")]
    pub storage_backend: String,
    /// Optional external secret reference pointer (for external backends).
    #[arg(long)]
    pub external_ref: Option<String>,
    /// Path to a file containing raw secret bytes to encrypt client-side with ML-KEM-768 before upload (exact bytes are preserved, e.g. for PEM keys; never pass secrets as CLI args).
    #[arg(long, conflicts_with = "secret_stdin")]
    pub secret_file: Option<PathBuf>,
    /// Read raw secret bytes from standard input and encrypt client-side with ML-KEM-768 before upload (exact bytes are preserved).
    #[arg(long, default_value_t = false)]
    pub secret_stdin: bool,
}

// ---------------- System ----------------

/// Arguments for `unbak system`.
#[derive(Debug, Args)]
pub struct SystemArgs {
    /// System subcommand.
    #[command(subcommand)]
    pub command: SystemCommand,
}

/// Supported `unbak system` subcommands.
#[derive(Debug, Subcommand)]
pub enum SystemCommand {
    /// Inspect live `unbak-server` storage and worker fleet status (`GET /api/system/status`).
    Status,
    /// Inspect workspace governance readiness (`GET /api/governance/readiness`).
    Readiness,
}

// ---------------- Helpers ----------------

fn warn_if_insecure_http(server_url: &str, allow_insecure_http: bool) {
    if allow_insecure_http && is_non_loopback_http(server_url) {
        eprintln!(
            "warning: using plain http:// for non-loopback server URL `{server_url}`; credentials and API tokens will be sent unencrypted"
        );
    }
}

pub(crate) fn build_client(
    ctx: &ResolvedRemoteContext,
    require_token: bool,
) -> anyhow::Result<UnbakClient> {
    let server_url = ctx.server_url.as_deref().ok_or_else(|| {
        anyhow::anyhow!(
            "no server URL configured for profile `{}`; pass `--server <url>`, set `UNBAK_SERVER_URL`, or run `unbak auth login --server <url> ...`",
            ctx.profile_name
        )
    })?;
    if require_token && ctx.token.is_none() {
        bail!(
            "not authenticated for profile `{}`; run `unbak auth login` or set `UNBAK_TOKEN`",
            ctx.profile_name
        );
    }
    let client = UnbakClient::new_with_options(
        server_url,
        ctx.token
            .as_ref()
            .map(|t| Sensitive::new(t.expose_secret().clone())),
        ctx.allow_insecure_http,
    )?
    .with_workspace(ctx.workspace.clone());
    warn_if_insecure_http(client.base_url(), ctx.allow_insecure_http);
    Ok(client)
}

async fn resolve_workspace_id(client: &UnbakClient, selector: &str) -> anyhow::Result<Uuid> {
    let trimmed = selector.trim();
    if trimmed.is_empty() {
        bail!("workspace slug or UUID must not be empty");
    }
    if let Ok(id) = Uuid::parse_str(trimmed) {
        return Ok(id);
    }
    let workspaces = client.list_workspaces().await?;
    workspaces
        .into_iter()
        .find(|ws| ws.slug.eq_ignore_ascii_case(trimmed))
        .map(|ws| ws.id)
        .ok_or_else(|| anyhow::anyhow!("workspace `{trimmed}` not found or not accessible"))
}

fn read_password(args: &AuthLoginArgs) -> anyhow::Result<Sensitive<String>> {
    let raw = if let Some(path) = &args.password_file {
        std::fs::read_to_string(path)
            .with_context(|| format!("failed to read password file `{}`", path.display()))?
    } else if args.password_stdin {
        let mut buf = String::new();
        std::io::stdin()
            .read_to_string(&mut buf)
            .context("failed to read password from stdin")?;
        buf
    } else {
        bail!("provide either `--password-file <path>` or `--password-stdin`");
    };
    let trimmed = raw.trim_end_matches(['\r', '\n']).to_owned();
    if trimmed.is_empty() {
        bail!("password must not be empty");
    }
    Ok(Sensitive::new(trimmed))
}

const MAX_SECRET_INPUT_BYTES: usize = 1024 * 1024;

fn read_secret_bytes(args: &KeyCreateArgs) -> anyhow::Result<SecretBytes> {
    let mut raw = Vec::new();
    let limit = (MAX_SECRET_INPUT_BYTES as u64) + 1;
    if let Some(path) = &args.secret_file {
        let file = std::fs::File::open(path)
            .with_context(|| format!("failed to read secret file `{}`", path.display()))?;
        file.take(limit)
            .read_to_end(&mut raw)
            .with_context(|| format!("failed to read secret file `{}`", path.display()))?;
    } else if args.secret_stdin {
        std::io::stdin()
            .lock()
            .take(limit)
            .read_to_end(&mut raw)
            .context("failed to read secret from stdin")?;
    } else {
        bail!("provide either `--secret-file <path>` or `--secret-stdin`");
    }
    let secret = SecretBytes::new(raw);
    if secret.expose_secret().is_empty() {
        bail!("secret input must not be empty");
    }
    if secret.expose_secret().len() > MAX_SECRET_INPUT_BYTES {
        bail!("secret input exceeds maximum size of {MAX_SECRET_INPUT_BYTES} bytes");
    }
    Ok(secret)
}

fn parse_env(raw: &str) -> anyhow::Result<PolicyEnvironment> {
    match raw {
        "lower-env" => Ok(PolicyEnvironment::LowerEnv),
        "prod-analytics" => Ok(PolicyEnvironment::ProdAnalytics),
        other => {
            bail!("unsupported environment `{other}` (expected `lower-env` or `prod-analytics`)")
        }
    }
}

fn parse_target_mode(raw: &str) -> anyhow::Result<TargetMode> {
    match raw {
        "raw" => Ok(TargetMode::Raw),
        "lake" => Ok(TargetMode::Lake),
        other => bail!("unsupported target_mode `{other}` (expected `raw` or `lake`)"),
    }
}

fn parse_json_object(raw: &str) -> anyhow::Result<serde_json::Value> {
    let val: serde_json::Value =
        serde_json::from_str(raw).context("failed to parse `--config-json` as JSON")?;
    if !val.is_object() {
        bail!("`--config-json` must be a JSON object");
    }
    Ok(val)
}

fn parse_storage_backend(raw: &str) -> anyhow::Result<SecretStorageBackend> {
    serde_json::from_value(serde_json::Value::String(raw.to_owned())).with_context(|| {
        format!(
            "unsupported storage_backend `{raw}` (expected `internal_envelope`, `aws_secrets_manager`, `gcp_secret_manager`, `azure_key_vault`, or `hashicorp_vault`)"
        )
    })
}

fn ok_output(command: &str, data: serde_json::Value, human_text: String) -> CliOutput {
    CliOutput {
        schema_version: "1".to_owned(),
        command: command.to_owned(),
        data,
        human_text,
    }
}

// ---------------- Execution ----------------

/// Execute `unbak auth ...`.
pub async fn run_auth(
    args: AuthArgs,
    overrides: &RemoteOverrides,
    env: &RemoteContextEnv,
) -> anyhow::Result<CliOutput> {
    let ctx = resolve_remote_context(overrides, env)?;
    match args.command {
        AuthCommand::Login(login_args) => {
            let server_url = ctx.server_url.as_deref().ok_or_else(|| {
                anyhow::anyhow!(
                    "missing server URL: pass `--server <url>` or set `UNBAK_SERVER_URL`"
                )
            })?;
            let normalized =
                normalize_server_url_with_options(server_url, ctx.allow_insecure_http)?;
            let password = read_password(&login_args)?;
            let client = UnbakClient::new_with_options(&normalized, None, ctx.allow_insecure_http)?;
            warn_if_insecure_http(client.base_url(), ctx.allow_insecure_http);
            let resp = client
                .login(&LoginRequest {
                    username: login_args.username.clone(),
                    password: Some(password.expose_secret().clone()),
                    pqc_encrypted_password: None,
                })
                .await?;

            let authed_client = UnbakClient::new_with_options(
                &normalized,
                Some(Sensitive::new(resp.access_token.clone())),
                ctx.allow_insecure_http,
            )?
            .with_workspace(ctx.workspace.clone());
            let me = match authed_client.me().await {
                Ok(me) => me,
                Err(err) => {
                    // Best-effort revoke the freshly minted session without the failing workspace
                    // header so the server's AuthUser extractor allows POST /api/auth/logout.
                    let _ = authed_client.with_workspace(None).logout().await;
                    return Err(err);
                }
            };

            let mut cfg = load_config(&ctx.config_path)?;
            cfg.default_profile = ctx.profile_name.clone();
            cfg.profiles.insert(
                ctx.profile_name.clone(),
                CliProfile {
                    server_url: normalized.clone(),
                    token: Some(resp.access_token),
                    username: Some(resp.user.username.clone()),
                    workspace: ctx.workspace.clone(),
                },
            );
            save_config(&ctx.config_path, &cfg)?;

            let data = json!({
                "authenticated": true,
                "profile": ctx.profile_name,
                "server_url": normalized,
                "username": resp.user.username,
                "roles": resp.user.roles,
                "workspace": ctx.workspace,
                "active_workspace_id": me.active_workspace_id,
                "expires_at": resp.expires_at,
                "token_signature_algorithm": resp.token_signature_algorithm,
                "config_path": ctx.config_path.display().to_string()
            });
            let workspace_note = match (&ctx.workspace, me.active_workspace_id) {
                (Some(ws), Some(ws_id)) => format!(", workspace `{ws}` ({ws_id})"),
                (None, Some(ws_id)) => format!(", active workspace {ws_id}"),
                (Some(ws), None) => format!(", workspace `{ws}`"),
                (None, None) => String::new(),
            };
            let human = format!(
                "Logged in as {} on {} (profile `{}`{}; token saved with 0600 permissions)",
                resp.user.username, normalized, ctx.profile_name, workspace_note
            );
            Ok(ok_output("auth.login", data, human))
        }
        AuthCommand::Status => {
            let has_token = ctx.token.is_some();
            if let (Some(url), Some(_)) = (&ctx.server_url, &ctx.token) {
                let client = build_client(&ctx, true)?;
                let me = client.me().await?;
                let data = json!({
                    "authenticated": true,
                    "profile": ctx.profile_name,
                    "server_url": url,
                    "token_source": ctx.token_source,
                    "has_token": has_token,
                    "workspace": ctx.workspace,
                    "active_workspace_id": me.active_workspace_id,
                    "user": me
                });
                let workspace_note = match (&ctx.workspace, me.active_workspace_id) {
                    (Some(ws), Some(ws_id)) => {
                        format!(", workspace: `{ws}`, active workspace: {ws_id}")
                    }
                    (None, Some(ws_id)) => format!(", active workspace: {ws_id}"),
                    (Some(ws), None) => format!(", workspace: `{ws}`"),
                    (None, None) => String::new(),
                };
                let human = format!(
                    "Authenticated as {} on {} (profile `{}`, token source: {}{})",
                    me.username, url, ctx.profile_name, ctx.token_source, workspace_note
                );
                Ok(ok_output("auth.status", data, human))
            } else {
                let data = json!({
                    "authenticated": false,
                    "profile": ctx.profile_name,
                    "server_url": ctx.server_url,
                    "token_source": ctx.token_source,
                    "has_token": has_token,
                    "workspace": ctx.workspace
                });
                let workspace_note = ctx
                    .workspace
                    .as_deref()
                    .map(|ws| format!(", workspace: `{ws}`"))
                    .unwrap_or_default();
                let human = format!(
                    "Not authenticated (profile `{}`, server: {}{})",
                    ctx.profile_name,
                    ctx.server_url.as_deref().unwrap_or("<unset>"),
                    workspace_note
                );
                Ok(ok_output("auth.status", data, human))
            }
        }
        AuthCommand::Logout => {
            if ctx.server_url.is_some() && ctx.token.is_some() {
                let client = build_client(&ctx, true)?;
                let _ = client.logout().await;
            }
            let mut cfg = load_config(&ctx.config_path)?;
            if let Some(profile) = cfg.profiles.get_mut(&ctx.profile_name) {
                profile.token = None;
            }
            save_config(&ctx.config_path, &cfg)?;
            let data = json!({
                "logged_out": true,
                "profile": ctx.profile_name
            });
            let human = format!(
                "Cleared saved credentials for profile `{}`",
                ctx.profile_name
            );
            Ok(ok_output("auth.logout", data, human))
        }
        AuthCommand::Token(token_args) => run_auth_token(token_args, &ctx).await,
    }
}

async fn run_auth_token(
    args: AuthTokenArgs,
    ctx: &ResolvedRemoteContext,
) -> anyhow::Result<CliOutput> {
    let client = build_client(ctx, true)?;
    match args.command {
        AuthTokenCommand::Create(create_args) => {
            if create_args.output_file.is_none() && create_args.save_profile.is_none() {
                bail!(
                    "specify `--output-file <path>` and/or `--save-profile <name>` so the minted `unbak_pqt_` token is persisted securely without printing secrets to stdout"
                );
            }
            let scopes = match create_args.scopes {
                Some(raw_scopes) => {
                    let mut parsed = Vec::with_capacity(raw_scopes.len());
                    for s in raw_scopes {
                        let perm: Permission =
                            serde_json::from_value(serde_json::Value::String(s.clone()))
                                .with_context(|| format!("invalid permission scope `{s}`"))?;
                        parsed.push(perm);
                    }
                    Some(parsed)
                }
                None => None,
            };
            let workspace_id = match ctx.workspace.as_deref() {
                Some(selector) => Some(resolve_workspace_id(&client, selector).await?),
                None => None,
            };
            let created = client
                .create_api_token(&CreateApiTokenRequest {
                    name: create_args.name,
                    expires_in_days: create_args.expires_in_days,
                    scopes,
                    workspace_id,
                })
                .await?;

            let minted = Sensitive::new(created.access_token);
            let mut saved_to_file = None;
            if let Some(path) = &create_args.output_file {
                write_secret_file(path, &minted)?;
                saved_to_file = Some(path.display().to_string());
            }
            let mut saved_to_profile = None;
            if let Some(profile_name) = &create_args.save_profile {
                let mut cfg = load_config(&ctx.config_path)?;
                cfg.profiles.insert(
                    profile_name.clone(),
                    CliProfile {
                        server_url: client.base_url().to_owned(),
                        token: Some(minted.expose_secret().clone()),
                        username: None,
                        workspace: ctx.workspace.clone(),
                    },
                );
                save_config(&ctx.config_path, &cfg)?;
                saved_to_profile = Some(profile_name.clone());
            }

            let data = json!({
                "token": created.token,
                "token_type": created.token_type,
                "token_signature_algorithm": created.token_signature_algorithm,
                "saved_to_file": saved_to_file,
                "saved_to_profile": saved_to_profile
            });
            let ws_note = created
                .token
                .workspace_id
                .map(|ws_id| format!(" pinned to workspace {ws_id}"))
                .unwrap_or_default();
            let human = format!(
                "Created personal API token `{}` ({}){} [secret persisted with 0600 permissions; redacted from stdout]",
                created.token.name, created.token.id, ws_note
            );
            Ok(ok_output("auth.token.create", data, human))
        }
        AuthTokenCommand::List => {
            let tokens = client.list_api_tokens().await?;
            let count = tokens.len();
            Ok(ok_output(
                "auth.token.list",
                json!({ "tokens": tokens }),
                format!("Found {count} personal API token(s)"),
            ))
        }
        AuthTokenCommand::Revoke(id_arg) => {
            let revoked = client.revoke_api_token(id_arg.id).await?;
            Ok(ok_output(
                "auth.token.revoke",
                serde_json::to_value(&revoked)?,
                format!(
                    "Revoked personal API token `{}` ({})",
                    revoked.name, revoked.id
                ),
            ))
        }
    }
}

/// Execute `unbak workspaces ...`.
pub async fn run_workspaces(
    args: WorkspacesArgs,
    overrides: &RemoteOverrides,
    env: &RemoteContextEnv,
) -> anyhow::Result<CliOutput> {
    let ctx = resolve_remote_context(overrides, env)?;
    match args.command {
        WorkspacesCommand::List => {
            let client = build_client(&ctx, true)?;
            let items = client.list_workspaces().await?;
            let human = if items.is_empty() {
                "Found 0 accessible workspace(s)".to_owned()
            } else {
                let mut lines = Vec::with_capacity(items.len() + 1);
                lines.push(format!("Found {} accessible workspace(s):", items.len()));
                for ws in &items {
                    lines.push(format!(
                        "  {} ({}) — {} [{}]",
                        ws.slug, ws.id, ws.display_name, ws.primary_role
                    ));
                }
                lines.join("\n")
            };
            Ok(ok_output(
                "workspaces.list",
                json!({
                    "workspaces": items,
                    "configured_workspace": ctx.workspace
                }),
                human,
            ))
        }
        WorkspacesCommand::Use(use_args) => {
            let target = use_args.workspace.trim().to_owned();
            if target.is_empty() {
                bail!("workspace slug or UUID must not be empty");
            }
            let verify_ctx = ResolvedRemoteContext {
                profile_name: ctx.profile_name.clone(),
                config_path: ctx.config_path.clone(),
                server_url: ctx.server_url.clone(),
                token: ctx
                    .token
                    .as_ref()
                    .map(|t| Sensitive::new(t.expose_secret().clone())),
                token_source: ctx.token_source,
                workspace: Some(target.clone()),
                allow_insecure_http: ctx.allow_insecure_http,
            };
            let client = build_client(&verify_ctx, true)?;
            let me = client.me().await?;

            let mut cfg = load_config(&ctx.config_path)?;
            if let Some(profile) = cfg.profiles.get_mut(&ctx.profile_name) {
                profile.workspace = Some(target.clone());
            } else {
                cfg.profiles.insert(
                    ctx.profile_name.clone(),
                    CliProfile {
                        server_url: client.base_url().to_owned(),
                        token: None,
                        username: Some(me.username.clone()),
                        workspace: Some(target.clone()),
                    },
                );
            }
            save_config(&ctx.config_path, &cfg)?;

            let data = json!({
                "profile": ctx.profile_name,
                "workspace": target,
                "active_workspace_id": me.active_workspace_id,
                "config_path": ctx.config_path.display().to_string()
            });
            let id_note = me
                .active_workspace_id
                .map(|id| format!(" ({id})"))
                .unwrap_or_default();
            let human = format!(
                "Switched profile `{}` to workspace `{}`{}",
                ctx.profile_name, target, id_note
            );
            Ok(ok_output("workspaces.use", data, human))
        }
    }
}

/// Execute `unbak connections ...`.
pub async fn run_connections(
    args: ConnectionsArgs,
    overrides: &RemoteOverrides,
    env: &RemoteContextEnv,
) -> anyhow::Result<CliOutput> {
    let ctx = resolve_remote_context(overrides, env)?;
    let client = build_client(&ctx, true)?;
    match args.command {
        ConnectionsCommand::List => {
            let items = client.list_connections().await?;
            let count = items.len();
            Ok(ok_output(
                "connections.list",
                json!({ "connections": items }),
                format!("Found {count} connection(s)"),
            ))
        }
        ConnectionsCommand::Get(id_arg) => {
            let item = client.get_connection(id_arg.id).await?;
            let human = format!("Connection {} ({}) kind={}", item.name, item.id, item.kind);
            Ok(ok_output(
                "connections.get",
                serde_json::to_value(&item)?,
                human,
            ))
        }
        ConnectionsCommand::Create(c) => {
            let config = parse_json_object(&c.config_json)?;
            let item = client
                .create_connection(&CreateConnectionRequest {
                    name: c.name,
                    kind: c.kind,
                    config,
                    secret_id: c.secret_id,
                    ssh_tunnel_secret_id: c.ssh_tunnel_secret_id,
                    worker_zone: None,
                })
                .await?;
            let human = format!("Created connection {} ({})", item.name, item.id);
            Ok(ok_output(
                "connections.create",
                serde_json::to_value(&item)?,
                human,
            ))
        }
        ConnectionsCommand::Update(u) => {
            let config = u
                .config_json
                .as_deref()
                .map(parse_json_object)
                .transpose()?;
            let item = client
                .update_connection(
                    u.id,
                    &UpdateConnectionRequest {
                        name: u.name,
                        kind: u.kind,
                        config,
                        secret_id: u.secret_id.map(Some),
                        ssh_tunnel_secret_id: None,
                        worker_zone: None,
                    },
                )
                .await?;
            let human = format!("Updated connection {} ({})", item.name, item.id);
            Ok(ok_output(
                "connections.update",
                serde_json::to_value(&item)?,
                human,
            ))
        }
        ConnectionsCommand::Delete(id_arg) => {
            let resp = client.delete_connection(id_arg.id).await?;
            Ok(ok_output(
                "connections.delete",
                serde_json::to_value(&resp)?,
                format!("Deleted connection {}", resp.connection_id),
            ))
        }
    }
}

/// Execute `unbak sinks ...`.
pub async fn run_sinks(
    args: SinksArgs,
    overrides: &RemoteOverrides,
    env: &RemoteContextEnv,
) -> anyhow::Result<CliOutput> {
    let ctx = resolve_remote_context(overrides, env)?;
    let client = build_client(&ctx, true)?;
    match args.command {
        SinksCommand::List => {
            let items = client.list_sinks().await?;
            let count = items.len();
            Ok(ok_output(
                "sinks.list",
                json!({ "sinks": items }),
                format!("Found {count} sink(s)"),
            ))
        }
        SinksCommand::Get(id_arg) => {
            let item = client.get_sink(id_arg.id).await?;
            let human = format!("Sink {} ({}) kind={}", item.name, item.id, item.kind);
            Ok(ok_output("sinks.get", serde_json::to_value(&item)?, human))
        }
        SinksCommand::Create(c) => {
            let config = parse_json_object(&c.config_json)?;
            let item = client
                .create_sink(&CreateSinkRequest {
                    name: c.name,
                    kind: c.kind,
                    object_store_url: c.object_store_url,
                    config,
                    secret_id: c.secret_id,
                    ssh_tunnel_secret_id: None,
                    worker_zone: None,
                })
                .await?;
            let human = format!("Created sink {} ({})", item.name, item.id);
            Ok(ok_output(
                "sinks.create",
                serde_json::to_value(&item)?,
                human,
            ))
        }
        SinksCommand::Update(u) => {
            let config = u
                .config_json
                .as_deref()
                .map(parse_json_object)
                .transpose()?;
            let item = client
                .update_sink(
                    u.id,
                    &UpdateSinkRequest {
                        name: u.name,
                        kind: u.kind,
                        object_store_url: u.object_store_url.map(Some),
                        config,
                        secret_id: None,
                        ssh_tunnel_secret_id: None,
                        worker_zone: None,
                    },
                )
                .await?;
            let human = format!("Updated sink {} ({})", item.name, item.id);
            Ok(ok_output(
                "sinks.update",
                serde_json::to_value(&item)?,
                human,
            ))
        }
        SinksCommand::Delete(id_arg) => {
            let resp = client.delete_sink(id_arg.id).await?;
            Ok(ok_output(
                "sinks.delete",
                serde_json::to_value(&resp)?,
                format!("Deleted sink {}", resp.sink_id),
            ))
        }
    }
}

/// Execute `unbak policies ...`.
pub async fn run_policies(
    args: PoliciesArgs,
    overrides: &RemoteOverrides,
    env: &RemoteContextEnv,
) -> anyhow::Result<CliOutput> {
    let ctx = resolve_remote_context(overrides, env)?;
    let client = build_client(&ctx, true)?;
    match args.command {
        PoliciesCommand::List(l) => {
            let items = client.list_policies(l.include_archived).await?;
            let count = items.len();
            Ok(ok_output(
                "policies.list",
                json!({ "policies": items }),
                format!("Found {count} policy(ies)"),
            ))
        }
        PoliciesCommand::Get(id_arg) => {
            let item = client.get_policy(id_arg.id).await?;
            let human = format!(
                "Policy {} ({}) latest_version={} latest_approved={:?}",
                item.name, item.id, item.latest_version, item.latest_approved_version
            );
            Ok(ok_output(
                "policies.get",
                serde_json::to_value(&item)?,
                human,
            ))
        }
        PoliciesCommand::Create(c) => {
            let item = client
                .create_policy(&CreatePolicyRequest {
                    name: c.name,
                    description: c.description,
                    connection_id: c.connection_id,
                    sink_id: c.sink_id,
                    environment: parse_env(&c.environment)?,
                    target_mode: parse_target_mode(&c.target_mode)?,
                })
                .await?;
            let human = format!("Created policy {} ({})", item.name, item.id);
            Ok(ok_output(
                "policies.create",
                serde_json::to_value(&item)?,
                human,
            ))
        }
        PoliciesCommand::Update(u) => {
            let item = client
                .update_policy(
                    u.id,
                    &UpdatePolicyRequest {
                        name: u.name,
                        description: u.description,
                        ..UpdatePolicyRequest::default()
                    },
                )
                .await?;
            let human = format!("Updated policy {} ({})", item.name, item.id);
            Ok(ok_output(
                "policies.update",
                serde_json::to_value(&item)?,
                human,
            ))
        }
        PoliciesCommand::Versions(v) => match v.command {
            PolicyVersionsCommand::List(id_arg) => {
                let items = client.list_policy_versions(id_arg.id).await?;
                let count = items.len();
                Ok(ok_output(
                    "policies.versions.list",
                    json!({ "versions": items }),
                    format!("Found {count} policy version(s)"),
                ))
            }
            PolicyVersionsCommand::Create(c) => {
                let raw = std::fs::read_to_string(&c.definition_file).with_context(|| {
                    format!(
                        "failed to read policy definition file `{}`",
                        c.definition_file.display()
                    )
                })?;
                let definition: PolicyDefinition = serde_json::from_str(&raw)?;
                let item = client
                    .create_policy_version(
                        c.policy_id,
                        &CreatePolicyVersionRequest {
                            definition,
                            override_patch: None,
                        },
                    )
                    .await?;
                let human = format!(
                    "Created draft policy version v{} for policy {} (state={:?})",
                    item.version, item.policy_id, item.state
                );
                Ok(ok_output(
                    "policies.versions.create",
                    serde_json::to_value(&item)?,
                    human,
                ))
            }
            PolicyVersionsCommand::Submit(s) => {
                let item = client.submit_policy_version(s.policy_id, s.version).await?;
                let human = format!(
                    "Submitted policy {} v{} for four-eyes approval (state={:?})",
                    item.policy_id, item.version, item.state
                );
                Ok(ok_output(
                    "policies.versions.submit",
                    serde_json::to_value(&item)?,
                    human,
                ))
            }
        },
    }
}

/// Execute `unbak pipelines ...`.
pub async fn run_pipelines(
    args: PipelinesArgs,
    overrides: &RemoteOverrides,
    env: &RemoteContextEnv,
) -> anyhow::Result<CliOutput> {
    let ctx = resolve_remote_context(overrides, env)?;
    let client = build_client(&ctx, true)?;
    match args.command {
        PipelinesCommand::List => {
            let items = client.list_pipelines().await?;
            let count = items.len();
            Ok(ok_output(
                "pipelines.list",
                json!({ "pipelines": items }),
                format!("Found {count} pipeline(s)"),
            ))
        }
        PipelinesCommand::Get(id_arg) => {
            let item = client.get_pipeline(id_arg.id).await?;
            let human = format!(
                "Pipeline {} ({}) policy_version={}",
                item.name, item.id, item.policy_version
            );
            Ok(ok_output(
                "pipelines.get",
                serde_json::to_value(&item)?,
                human,
            ))
        }
        PipelinesCommand::Create(c) => {
            let item = client
                .create_pipeline(&CreatePipelineRequest {
                    name: c.name,
                    connection_id: c.connection_id,
                    sink_id: c.sink_id,
                    policy_id: c.policy_id,
                    policy_version: c.policy_version,
                    target_mode: parse_target_mode(&c.target_mode)?,
                    drift_policy: None,
                    pre_run_freshness_check_enabled: None,
                    pre_run_freshness_limit_secs: None,
                    backfill_new_columns: false,
                    schedule_cron: c.schedule_cron,
                    schedule_timezone: None,
                    schedules: None,
                    post_job_scripts: Vec::new(),
                    retry_max_attempts: None,
                    retry_initial_delay_secs: None,
                    retry_max_delay_secs: None,
                    retry_backoff_multiplier: None,
                    max_concurrent_partitions: None,
                    run_timeout_secs: None,
                    partition_timeout_secs: None,
                    stall_timeout_secs: None,
                    memory_limit_bytes: None,
                    destination_namespace_mode: None,
                    destination_namespace_format: None,
                    destination_table_prefix: None,
                    include_destination_metadata_columns: false,
                    tag_ids: Vec::new(),
                    worker_zone: None,
                    dead_letter_policy: None,
                })
                .await?;
            let human = format!("Created pipeline {} ({})", item.name, item.id);
            Ok(ok_output(
                "pipelines.create",
                serde_json::to_value(&item)?,
                human,
            ))
        }
        PipelinesCommand::Update(u) => {
            let item = client
                .update_pipeline(
                    u.id,
                    &UpdatePipelineRequest {
                        name: u.name,
                        policy_version: u.policy_version,
                        ..UpdatePipelineRequest::default()
                    },
                )
                .await?;
            let human = format!("Updated pipeline {} ({})", item.name, item.id);
            Ok(ok_output(
                "pipelines.update",
                serde_json::to_value(&item)?,
                human,
            ))
        }
        PipelinesCommand::Delete(id_arg) => {
            let resp = client.delete_pipeline(id_arg.id).await?;
            Ok(ok_output(
                "pipelines.delete",
                serde_json::to_value(&resp)?,
                format!("Deleted pipeline {}", resp.pipeline_id),
            ))
        }
        PipelinesCommand::Run(r) => {
            let run = client
                .start_run(
                    r.id,
                    &StartRunRequest {
                        snapshot_id: r.snapshot_id,
                        partition_count: r.partition_count,
                        selected_tables: None,
                        diagnostic_logging: false,
                        diagnostic_reason: None,
                    },
                )
                .await?;
            let human = format!(
                "Started run {} for pipeline {} (status={:?})",
                run.id, r.id, run.status
            );
            Ok(ok_output(
                "pipelines.run",
                serde_json::to_value(&run)?,
                human,
            ))
        }
    }
}

/// Execute `unbak runs ...`.
pub async fn run_runs(
    args: RunsArgs,
    overrides: &RemoteOverrides,
    env: &RemoteContextEnv,
) -> anyhow::Result<CliOutput> {
    let ctx = resolve_remote_context(overrides, env)?;
    let client = build_client(&ctx, true)?;
    match args.command {
        RunsCommand::List(l) => {
            let resp = client.list_runs(l.pipeline_id).await?;
            let count = resp.runs.len();
            Ok(ok_output(
                "runs.list",
                serde_json::to_value(&resp)?,
                format!("Found {count} run(s)"),
            ))
        }
        RunsCommand::Get(id_arg) => {
            let run = client.get_run(id_arg.id).await?;
            let pid = run
                .pipeline_id
                .map_or_else(|| "<deleted>".to_owned(), |id| id.to_string());
            let human = format!("Run {} pipeline={pid} status={:?}", run.id, run.status);
            Ok(ok_output("runs.get", serde_json::to_value(&run)?, human))
        }
        RunsCommand::Abort(a) => {
            let run = client
                .abort_run(a.id, &AbortRunRequest { reason: a.reason })
                .await?;
            let human = format!("Aborted run {} (status={:?})", run.id, run.status);
            Ok(ok_output("runs.abort", serde_json::to_value(&run)?, human))
        }
    }
}

/// Execute `unbak keys ...`.
pub async fn run_keys(
    args: KeysArgs,
    overrides: &RemoteOverrides,
    env: &RemoteContextEnv,
) -> anyhow::Result<CliOutput> {
    let ctx = resolve_remote_context(overrides, env)?;
    let client = build_client(&ctx, true)?;
    match args.command {
        KeysCommand::List => {
            let items = client.list_keys().await?;
            let count = items.len();
            Ok(ok_output(
                "keys.list",
                json!({ "keys": items }),
                format!("Found {count} secret reference(s)"),
            ))
        }
        KeysCommand::Get(id_arg) => {
            let item = client.get_key(id_arg.id).await?;
            let human = format!(
                "Key {} ({}) purpose={} version={}",
                item.name, item.id, item.purpose, item.version
            );
            Ok(ok_output("keys.get", serde_json::to_value(&item)?, human))
        }
        KeysCommand::Create(c) => {
            let storage_backend = parse_storage_backend(&c.storage_backend)?;
            let name = c.name.trim().to_owned();
            let purpose = c.purpose.trim().to_owned();
            let has_secret_input = c.secret_file.is_some() || c.secret_stdin;

            let pqc_encrypted_secret = if storage_backend.is_external() {
                if has_secret_input {
                    bail!(
                        "`--secret-file` and `--secret-stdin` cannot be used with external storage backend `{}`; pass `--external-ref` instead",
                        c.storage_backend
                    );
                }
                None
            } else if is_server_generated_secret_purpose(&purpose) {
                if has_secret_input {
                    bail!(
                        "secret purpose `{purpose}` is server-generated and does not accept `--secret-file` or `--secret-stdin`; omit secret input flags to generate a random key on the server"
                    );
                }
                None
            } else {
                if !has_secret_input {
                    bail!(
                        "secret purpose `{purpose}` with `internal_envelope` storage requires secret material; pass `--secret-file <path>` or `--secret-stdin`, or use an external `--storage-backend` with `--external-ref`"
                    );
                }
                let secret_bytes = read_secret_bytes(&c)?;
                let pqc_keys = client.get_pqc_keys().await?;
                let challenge = client.issue_pqc_challenge().await?;
                let kem_pk = base64::engine::general_purpose::STANDARD
                    .decode(&pqc_keys.credential_kem.public_key_b64)
                    .context("failed to decode server ML-KEM-768 public key")?;
                let aad = format!("keys.create:{name}:{purpose}:{}", challenge.challenge);
                let mut envelope = unbak_keys::encapsulate_seal(
                    &kem_pk,
                    &pqc_keys.credential_kem.key_id,
                    aad.as_bytes(),
                    secret_bytes.expose_secret(),
                )
                .context("failed to encrypt secret with ML-KEM-768")?;
                envelope.challenge = Some(challenge.challenge);
                Some(envelope)
            };

            let item = client
                .create_key(&CreateSecretRequest {
                    name,
                    purpose,
                    kek_id: c.kek_id,
                    storage_backend,
                    external_ref: c.external_ref,
                    ciphertext_hex: None,
                    wrapped_dek_hex: None,
                    pqc_encrypted_secret,
                })
                .await?;
            let human = format!("Created secret reference {} ({})", item.name, item.id);
            Ok(ok_output(
                "keys.create",
                serde_json::to_value(&item)?,
                human,
            ))
        }
        KeysCommand::Delete(id_arg) => {
            let resp = client.delete_key(id_arg.id).await?;
            Ok(ok_output(
                "keys.delete",
                serde_json::to_value(&resp)?,
                format!("Deleted secret reference {}", resp.secret_id),
            ))
        }
    }
}

/// Execute `unbak system ...`.
pub async fn run_system(
    args: SystemArgs,
    overrides: &RemoteOverrides,
    env: &RemoteContextEnv,
) -> anyhow::Result<CliOutput> {
    let ctx = resolve_remote_context(overrides, env)?;
    let client = build_client(&ctx, true)?;
    match args.command {
        SystemCommand::Status => {
            let status = client.get_system_status().await?;
            let human = format!("Server storage_mode={}", status.storage_mode);
            Ok(ok_output(
                "system.status",
                serde_json::to_value(&status)?,
                human,
            ))
        }
        SystemCommand::Readiness => {
            let readiness = client.get_governance_readiness().await?;
            let human = format!(
                "Governance readiness: connections={} snapshots={} approver={}",
                readiness.has_connections, readiness.has_snapshots, readiness.has_approver
            );
            Ok(ok_output(
                "system.readiness",
                serde_json::to_value(readiness)?,
                human,
            ))
        }
    }
}
