//! Remote CLI profile configuration and environment resolution.
//!
//! Tokens and passwords are wrapped in [`Sensitive`] and persisted with `0600`
//! permissions on Unix. Raw credentials are never logged or printed.

#![forbid(unsafe_code)]

use std::collections::BTreeMap;
use std::fmt;
use std::path::{Path, PathBuf};

use anyhow::{Context, bail};
use serde::{Deserialize, Serialize};
use unbak_core::Sensitive;

/// Default CLI profile name when neither `--profile` nor `UNBAK_PROFILE` is set.
pub const DEFAULT_PROFILE_NAME: &str = "default";

/// Process environment inputs injected by the `unbak` binary entrypoint.
///
/// Library code never calls `std::env::var` directly (`clippy.toml`).
#[derive(Default)]
pub struct RemoteContextEnv {
    /// Value of `UNBAK_SERVER_URL`, if set.
    pub server_url: Option<String>,
    /// Value of `UNBAK_TOKEN` (`unbak_pqt_` bearer token), if set.
    pub token: Option<Sensitive<String>>,
    /// Value of `UNBAK_PROFILE`, if set.
    pub profile: Option<String>,
    /// Value of `UNBAK_WORKSPACE` (workspace slug or UUID), if set.
    pub workspace: Option<String>,
    /// Value of `UNBAK_CONFIG`, if set.
    pub config_path: Option<PathBuf>,
    /// Value of `HOME` (used to resolve `~/.config/unbak/config.json`), if set.
    pub home_dir: Option<PathBuf>,
    /// Value of `UNBAK_ALLOW_INSECURE_HTTP`, if truthy (`1` or `true`).
    pub allow_insecure_http: bool,
}

impl fmt::Debug for RemoteContextEnv {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RemoteContextEnv")
            .field("server_url", &self.server_url)
            .field("token", &self.token.as_ref().map(|_| "<redacted>"))
            .field("profile", &self.profile)
            .field("workspace", &self.workspace)
            .field("config_path", &self.config_path)
            .field("home_dir", &self.home_dir)
            .field("allow_insecure_http", &self.allow_insecure_http)
            .finish()
    }
}

/// CLI flag overrides for remote server context.
#[derive(Debug, Default, Clone)]
pub struct RemoteOverrides {
    /// Explicit `--server` URL override.
    pub server_url: Option<String>,
    /// Explicit `--profile` name override.
    pub profile: Option<String>,
    /// Explicit `--workspace` slug or UUID override.
    pub workspace: Option<String>,
    /// Explicit `--config` file path override.
    pub config_path: Option<PathBuf>,
    /// Explicit `--allow-insecure-http` opt-in for non-loopback plain `http://`.
    pub allow_insecure_http: bool,
}

/// Stored configuration for a single named CLI profile.
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CliProfile {
    /// Control-plane base URL (for example `http://127.0.0.1:8080`).
    pub server_url: String,
    /// Optional stored bearer token (`unbak_pqt_...`). Redacted in `Debug`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
    /// Optional authenticated username recorded on login.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    /// Optional default workspace slug or UUID recorded for this profile.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace: Option<String>,
}

impl fmt::Debug for CliProfile {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CliProfile")
            .field("server_url", &self.server_url)
            .field("token", &self.token.as_ref().map(|_| "<redacted>"))
            .field("username", &self.username)
            .field("workspace", &self.workspace)
            .finish()
    }
}

/// On-disk JSON configuration file for `unbak-cli` profiles.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CliConfigFile {
    /// Schema version of the CLI config file (`1`).
    #[serde(default = "default_config_version")]
    pub version: u32,
    /// Active default profile name.
    #[serde(default = "default_profile_string")]
    pub default_profile: String,
    /// Named remote profiles keyed by profile name.
    #[serde(default)]
    pub profiles: BTreeMap<String, CliProfile>,
}

const fn default_config_version() -> u32 {
    1
}

fn default_profile_string() -> String {
    DEFAULT_PROFILE_NAME.to_owned()
}

impl Default for CliConfigFile {
    fn default() -> Self {
        Self {
            version: default_config_version(),
            default_profile: default_profile_string(),
            profiles: BTreeMap::new(),
        }
    }
}

/// Resolved remote control-plane connection context.
pub struct ResolvedRemoteContext {
    /// Resolved profile name.
    pub profile_name: String,
    /// Resolved path to the CLI config file.
    pub config_path: PathBuf,
    /// Optional resolved control-plane base URL.
    pub server_url: Option<String>,
    /// Optional resolved bearer token wrapped in [`Sensitive`].
    pub token: Option<Sensitive<String>>,
    /// Source of the bearer token (`"env"`, `"profile"`, or `"none"`).
    pub token_source: &'static str,
    /// Optional resolved workspace slug or UUID (`--workspace` > `UNBAK_WORKSPACE` > profile).
    pub workspace: Option<String>,
    /// Whether non-loopback plain `http://` endpoints are explicitly permitted.
    pub allow_insecure_http: bool,
}

impl fmt::Debug for ResolvedRemoteContext {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ResolvedRemoteContext")
            .field("profile_name", &self.profile_name)
            .field("config_path", &self.config_path)
            .field("server_url", &self.server_url)
            .field("token", &self.token.as_ref().map(|_| "<redacted>"))
            .field("token_source", &self.token_source)
            .field("workspace", &self.workspace)
            .field("allow_insecure_http", &self.allow_insecure_http)
            .finish()
    }
}

/// Resolve the path to the CLI configuration file.
///
/// Refuses to fall back to the current working directory so credentials are
/// never accidentally written into a project workspace.
pub fn resolve_config_path(
    overrides: &RemoteOverrides,
    env: &RemoteContextEnv,
) -> anyhow::Result<PathBuf> {
    if let Some(path) = &overrides.config_path {
        return Ok(path.clone());
    }
    if let Some(path) = &env.config_path {
        return Ok(path.clone());
    }
    if let Some(home) = &env.home_dir {
        return Ok(home.join(".config").join("unbak").join("config.json"));
    }
    bail!("cannot determine CLI config path: set `--config`, `UNBAK_CONFIG`, or `HOME`")
}

/// Load the CLI configuration file, returning an empty default if it does not exist yet.
pub fn load_config(path: &Path) -> anyhow::Result<CliConfigFile> {
    if !path.exists() {
        return Ok(CliConfigFile::default());
    }
    let raw = std::fs::read_to_string(path)
        .with_context(|| format!("failed to read CLI config `{}`", path.display()))?;
    let cfg: CliConfigFile = serde_json::from_str(&raw)
        .with_context(|| format!("failed to parse CLI config `{}`", path.display()))?;
    Ok(cfg)
}

/// Persist the CLI configuration file with owner-only (`0600`) permissions on Unix.
pub fn save_config(path: &Path, cfg: &CliConfigFile) -> anyhow::Result<()> {
    let serialized = serde_json::to_string_pretty(cfg)?;
    write_restricted_file(path, &format!("{serialized}\n"))
        .with_context(|| format!("failed to save CLI config `{}`", path.display()))
}

/// Write a secret value (such as a minted `unbak_pqt_` token) to disk with `0600` permissions.
pub fn write_secret_file(path: &Path, secret: &Sensitive<String>) -> anyhow::Result<()> {
    write_restricted_file(path, &format!("{}\n", secret.expose_secret()))
        .with_context(|| format!("failed to write secret file `{}`", path.display()))
}

fn write_restricted_file(path: &Path, content: &str) -> anyhow::Result<()> {
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        #[cfg(unix)]
        {
            use std::os::unix::fs::{DirBuilderExt, PermissionsExt};

            let existed = parent.exists();
            let mut builder = std::fs::DirBuilder::new();
            builder.recursive(true).mode(0o700);
            builder.create(parent)?;
            if !existed {
                std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700))?;
            }
        }
        #[cfg(not(unix))]
        {
            std::fs::create_dir_all(parent)?;
        }
    }
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

        let mut file = std::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .mode(0o600)
            .open(path)?;
        file.write_all(content.as_bytes())?;
        file.sync_all()?;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    }
    #[cfg(not(unix))]
    {
        std::fs::write(path, content)?;
    }
    Ok(())
}

/// Resolve the active server URL, profile name, and bearer token from flags, env, and profile file.
pub fn resolve_remote_context(
    overrides: &RemoteOverrides,
    env: &RemoteContextEnv,
) -> anyhow::Result<ResolvedRemoteContext> {
    let config_path = resolve_config_path(overrides, env)?;
    let cfg = load_config(&config_path)?;
    let profile_name = overrides
        .profile
        .as_deref()
        .or(env.profile.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| {
            if cfg.default_profile.trim().is_empty() {
                DEFAULT_PROFILE_NAME.to_owned()
            } else {
                cfg.default_profile.clone()
            }
        });

    let stored = cfg.profiles.get(&profile_name);
    let server_url = overrides
        .server_url
        .as_deref()
        .or(env.server_url.as_deref())
        .or_else(|| stored.map(|p| p.server_url.as_str()))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);

    let (token, token_source) = if let Some(tok) = env
        .token
        .as_ref()
        .filter(|t| !t.expose_secret().trim().is_empty())
    {
        (
            Some(Sensitive::new(tok.expose_secret().trim().to_owned())),
            "env",
        )
    } else if let Some(tok) = stored
        .and_then(|p| p.token.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        (Some(Sensitive::new(tok.to_owned())), "profile")
    } else {
        (None, "none")
    };

    let stored_matches_server = match (server_url.as_deref(), stored) {
        (Some(resolved), Some(profile)) => server_urls_match(resolved, &profile.server_url),
        _ => false,
    };

    let workspace = overrides
        .workspace
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            env.workspace
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .or_else(|| {
            stored_matches_server
                .then(|| stored.and_then(|p| p.workspace.as_deref()))
                .flatten()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .map(ToOwned::to_owned);

    Ok(ResolvedRemoteContext {
        profile_name,
        config_path,
        server_url,
        token,
        token_source,
        workspace,
        allow_insecure_http: overrides.allow_insecure_http || env.allow_insecure_http,
    })
}

fn server_urls_match(a: &str, b: &str) -> bool {
    let a_trimmed = a.trim().trim_end_matches('/');
    let b_trimmed = b.trim().trim_end_matches('/');
    match (
        reqwest::Url::parse(a_trimmed),
        reqwest::Url::parse(b_trimmed),
    ) {
        (Ok(ua), Ok(ub)) => ua.as_str().trim_end_matches('/') == ub.as_str().trim_end_matches('/'),
        _ => a_trimmed == b_trimmed,
    }
}

fn is_loopback_host(host: &str) -> bool {
    let trimmed = host.trim();
    if trimmed.eq_ignore_ascii_case("localhost") {
        return true;
    }
    let unbracketed = trimmed
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(trimmed);
    unbracketed
        .parse::<std::net::IpAddr>()
        .is_ok_and(|ip| ip.is_loopback())
}

/// Reports whether `raw` is a plain `http://` URL targeting a non-loopback host.
#[must_use]
pub fn is_non_loopback_http(raw: &str) -> bool {
    let trimmed = raw.trim().trim_end_matches('/');
    let Ok(parsed) = reqwest::Url::parse(trimmed) else {
        return false;
    };
    if parsed.scheme() != "http" {
        return false;
    }
    parsed.host_str().is_some_and(|h| !is_loopback_host(h))
}

/// Normalize and validate an `unbak-server` base URL (`https://`, or `http://` on loopback).
pub fn normalize_server_url(raw: &str) -> anyhow::Result<String> {
    normalize_server_url_with_options(raw, false)
}

/// Normalize and validate an `unbak-server` base URL, optionally permitting non-loopback `http://`.
pub fn normalize_server_url_with_options(
    raw: &str,
    allow_insecure_http: bool,
) -> anyhow::Result<String> {
    let trimmed = raw.trim().trim_end_matches('/');
    let parsed = reqwest::Url::parse(trimmed).map_err(|_| {
        anyhow::anyhow!("invalid server URL `{trimmed}`: expected `http://` or `https://` URL")
    })?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        bail!("invalid server URL `{trimmed}`: expected `http://` or `https://` scheme with host");
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        bail!("invalid server URL `{trimmed}`: query strings and fragments are not allowed");
    }
    if parsed.scheme() == "http"
        && parsed.host_str().is_some_and(|h| !is_loopback_host(h))
        && !allow_insecure_http
    {
        bail!(
            "refusing plain http:// server URL `{trimmed}` for non-loopback host: use https:// or explicitly pass `--allow-insecure-http` (or `UNBAK_ALLOW_INSECURE_HTTP=1`)"
        );
    }
    Ok(trimmed.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_config_path_refuses_cwd_fallback_when_unset() {
        let err = resolve_config_path(&RemoteOverrides::default(), &RemoteContextEnv::default())
            .expect_err("must refuse CWD fallback when --config, UNBAK_CONFIG, and HOME are unset");
        assert!(err.to_string().contains("HOME"));
    }

    #[cfg(unix)]
    #[test]
    fn save_config_creates_parent_dir_with_0700_and_file_with_0600() {
        use std::os::unix::fs::PermissionsExt;

        let base =
            std::env::temp_dir().join(format!("unbak-cli-cfg-test-{}", uuid::Uuid::new_v4()));
        let nested_parent = base.join("unbak-cfg-dir");
        let cfg_path = nested_parent.join("config.json");
        save_config(&cfg_path, &CliConfigFile::default()).expect("save_config");

        let dir_mode = std::fs::metadata(&nested_parent)
            .expect("parent metadata")
            .permissions()
            .mode()
            & 0o777;
        let file_mode = std::fs::metadata(&cfg_path)
            .expect("file metadata")
            .permissions()
            .mode()
            & 0o777;
        let _ = std::fs::remove_dir_all(&base);
        assert_eq!(dir_mode, 0o700);
        assert_eq!(file_mode, 0o600);
    }

    #[test]
    fn normalize_server_url_allows_https_and_loopback_http() {
        assert_eq!(
            normalize_server_url("https://unbak.example.com/").expect("https"),
            "https://unbak.example.com"
        );
        assert_eq!(
            normalize_server_url("http://127.0.0.1:8080/").expect("127.0.0.1"),
            "http://127.0.0.1:8080"
        );
        assert_eq!(
            normalize_server_url("http://localhost:8080").expect("localhost"),
            "http://localhost:8080"
        );
        assert_eq!(
            normalize_server_url("http://[::1]:8080").expect("ipv6 loopback"),
            "http://[::1]:8080"
        );
        assert!(!is_non_loopback_http("http://127.0.0.1:8080"));
        assert!(!is_non_loopback_http("https://unbak.internal:8080"));
    }

    #[test]
    fn normalize_server_url_rejects_non_loopback_plain_http_by_default() {
        for url in ["http://unbak.internal:8080", "http://10.0.0.5:8080"] {
            assert!(is_non_loopback_http(url));
            let err = normalize_server_url(url).expect_err("must reject non-loopback plain http");
            assert!(err.to_string().contains("--allow-insecure-http"));
            assert_eq!(
                normalize_server_url_with_options(url, true).expect("opt-in allow"),
                url
            );
        }
    }

    #[test]
    fn resolve_remote_context_workspace_precedence() {
        let base =
            std::env::temp_dir().join(format!("unbak-cli-ws-prec-test-{}", uuid::Uuid::new_v4()));
        let cfg_path = base.join("config.json");
        let mut cfg = CliConfigFile::default();
        cfg.profiles.insert(
            DEFAULT_PROFILE_NAME.to_owned(),
            CliProfile {
                server_url: "http://127.0.0.1:8080".to_owned(),
                token: None,
                username: Some("admin".to_owned()),
                workspace: Some("profile-ws".to_owned()),
            },
        );
        save_config(&cfg_path, &cfg).expect("save_config");

        // 1. Falls back to profile workspace when neither flag nor env is set.
        let ctx = resolve_remote_context(
            &RemoteOverrides {
                config_path: Some(cfg_path.clone()),
                ..RemoteOverrides::default()
            },
            &RemoteContextEnv::default(),
        )
        .expect("resolve profile");
        assert_eq!(ctx.workspace.as_deref(), Some("profile-ws"));

        // 2. UNBAK_WORKSPACE overrides profile workspace.
        let ctx = resolve_remote_context(
            &RemoteOverrides {
                config_path: Some(cfg_path.clone()),
                ..RemoteOverrides::default()
            },
            &RemoteContextEnv {
                workspace: Some("env-ws".to_owned()),
                ..RemoteContextEnv::default()
            },
        )
        .expect("resolve env");
        assert_eq!(ctx.workspace.as_deref(), Some("env-ws"));

        // 3. --workspace flag overrides both UNBAK_WORKSPACE and profile workspace.
        let ctx = resolve_remote_context(
            &RemoteOverrides {
                config_path: Some(cfg_path.clone()),
                workspace: Some("flag-ws".to_owned()),
                ..RemoteOverrides::default()
            },
            &RemoteContextEnv {
                workspace: Some("env-ws".to_owned()),
                ..RemoteContextEnv::default()
            },
        )
        .expect("resolve flag");
        assert_eq!(ctx.workspace.as_deref(), Some("flag-ws"));

        // 4. Empty/whitespace overrides fall through cleanly.
        let ctx = resolve_remote_context(
            &RemoteOverrides {
                config_path: Some(cfg_path.clone()),
                workspace: Some("   ".to_owned()),
                ..RemoteOverrides::default()
            },
            &RemoteContextEnv {
                workspace: Some("".to_owned()),
                ..RemoteContextEnv::default()
            },
        )
        .expect("resolve whitespace fallthrough");
        assert_eq!(ctx.workspace.as_deref(), Some("profile-ws"));

        // 5. Same server URL (even with trailing slash) retains stored profile workspace.
        let ctx = resolve_remote_context(
            &RemoteOverrides {
                config_path: Some(cfg_path.clone()),
                server_url: Some("http://127.0.0.1:8080/".to_owned()),
                ..RemoteOverrides::default()
            },
            &RemoteContextEnv::default(),
        )
        .expect("resolve same server");
        assert_eq!(ctx.workspace.as_deref(), Some("profile-ws"));

        // 6. Different --server URL ignores stored profile workspace unless explicitly overridden.
        let ctx = resolve_remote_context(
            &RemoteOverrides {
                config_path: Some(cfg_path.clone()),
                server_url: Some("http://127.0.0.1:9090".to_owned()),
                ..RemoteOverrides::default()
            },
            &RemoteContextEnv::default(),
        )
        .expect("resolve different server");
        assert_eq!(ctx.workspace, None);

        // 7. Explicit --workspace or UNBAK_WORKSPACE still applies when --server targets another URL.
        let ctx = resolve_remote_context(
            &RemoteOverrides {
                config_path: Some(cfg_path),
                server_url: Some("http://127.0.0.1:9090".to_owned()),
                workspace: Some("other-ws".to_owned()),
                ..RemoteOverrides::default()
            },
            &RemoteContextEnv::default(),
        )
        .expect("resolve different server with explicit workspace");
        assert_eq!(ctx.workspace.as_deref(), Some("other-ws"));

        let _ = std::fs::remove_dir_all(&base);
    }
}
