//! Control-plane pre-flight validation, SSRF policy, and probe helpers for connection and sink tests.
//!
//! HTTP `/test` routes execute control-plane-only pre-flight checks
//! ([`preflight_connection_probe_for_user`] and [`preflight_sink_probe_for_user`]) before
//! dispatching live authenticated data-plane probes to `unbak-worker`:
//! 1. **Configuration schema & ADR 0008 check** — validates required connector fields and ensures
//!    no plaintext credentials or embedded URL credentials appear in `config` / `object_store_url`.
//! 2. **Secret reference verification** — verifies that `secret_id` (if provided) exists in the
//!    metadata key store without ever unwrapping or returning secret plaintext.
//! 3. **SSRF hostname policy pre-check** — enforces [`ProbePolicy`] against configured hosts
//!    without opening data-plane sockets or reading local filesystems on the control plane.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::path::Path;
use std::time::Instant;

use uuid::Uuid;

use crate::models::{
    ConnectionTestResponse, ProbeJob, ProbeJobTargetKind, ProbeStepResult, ProbeStepStatus,
    SecretRef, TestConnectionRequest, TestSinkRequest,
};
use crate::store::{
    MetadataStore, allowed_credential_secret_purposes_for_target, connector_supports_ssh_tunnel,
    extract_tls_client_secret_id, is_allowed_credential_secret_purpose_for_target,
    is_allowed_ssh_tunnel_secret_purpose, is_allowed_tls_client_secret_purpose, parse_azure_uri,
    parse_ssh_tunnel_config, reject_credential_keys_in_config, resolve_azure_account_name,
    validate_connection_config as validate_store_connection_config, validate_object_store_url,
    validate_pem_ca_certificate, validate_postgres_logical_replication_config,
};

/// Network policy governing control-plane pre-flight hostname checks and probe targets (SSRF and
/// DNS-rebinding defense).
///
/// By default, all loopback, link-local, cloud metadata, unspecified, multicast, broadcast,
/// reserved, and private/internal network addresses (RFC 1918, CGNAT `100.64.0.0/10`, IPv6 ULA
/// `fc00::/7`, plus IPv4-mapped/compatible IPv6 equivalents) are denied.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ProbePolicy {
    /// Allow probing RFC 1918 (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), CGNAT
    /// (`100.64.0.0/10`), and IPv6 ULA (`fc00::/7`, except cloud metadata `fd00:ec2::254`)
    /// addresses when explicitly enabled by server configuration.
    ///
    /// Loopback, link-local, cloud metadata, unspecified, multicast, broadcast, and reserved
    /// addresses remain strictly blocked.
    pub allow_private_networks: bool,
    /// Allow probing loopback addresses (`127.0.0.0/8`, `::1`).
    ///
    /// Intended strictly for integration tests binding ephemeral localhost listeners; never
    /// exposed as a production server CLI flag.
    pub allow_loopback: bool,
}

impl ProbePolicy {
    /// Strict production default: blocks all private, loopback, link-local, cloud metadata,
    /// unspecified, multicast, broadcast, and reserved addresses.
    #[must_use]
    pub const fn strict() -> Self {
        Self {
            allow_private_networks: false,
            allow_loopback: false,
        }
    }

    /// Explicit test-only policy allowing loopback targets (for ephemeral `127.0.0.1` listeners
    /// in integration tests) while keeping link-local, cloud metadata, and RFC 1918 networks
    /// blocked.
    #[cfg(any(test, feature = "test-support"))]
    #[must_use]
    pub const fn allow_loopback_for_tests() -> Self {
        Self {
            allow_private_networks: false,
            allow_loopback: true,
        }
    }

    /// Network policy for a database or warehouse target reached strictly over an authenticated
    /// SSH bastion tunnel.
    ///
    /// Permits private RFC 1918 (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), CGNAT
    /// (`100.64.0.0/10`), and IPv6 ULA (`fc00::/7`) targets behind the bastion while keeping
    /// link-local, cloud metadata (`169.254.0.0/16`, `fd00:ec2::254`), unspecified, multicast,
    /// broadcast, reserved, and (unless enabled) loopback addresses strictly blocked.
    #[must_use]
    pub const fn for_tunneled_target(self) -> Self {
        Self {
            allow_private_networks: true,
            allow_loopback: self.allow_loopback,
        }
    }
}

/// Result of control-plane-only pre-flight checks before dispatching a probe job to a worker.
#[derive(Debug, Clone)]
pub struct PreflightOutcome {
    /// Ordered control-plane pre-flight step results (`Configuration`, `Secret reference`,
    /// `Worker discovery` for source connections, and SSRF policy denial if blocked).
    pub steps: Vec<ProbeStepResult>,
    /// `true` when any pre-flight step is [`ProbeStepStatus::Fatal`] (no worker job should be enqueued).
    pub has_fatal: bool,
}

struct PreflightInput<'a> {
    target_kind: ProbeJobTargetKind,
    kind: &'a str,
    config: &'a serde_json::Value,
    secret_id: Option<Uuid>,
    ssh_tunnel_secret_id: Option<Uuid>,
    tls_client_secret_id: Option<Uuid>,
    policy: ProbePolicy,
    workspace_id: Uuid,
    can_read_keys: bool,
    config_step: ProbeStepResult,
    discovery_step: Option<ProbeStepResult>,
    target: Option<ProbeTarget>,
}

async fn run_preflight_probe(
    store: &dyn MetadataStore,
    input: PreflightInput<'_>,
) -> PreflightOutcome {
    let PreflightInput {
        target_kind,
        kind,
        config,
        secret_id,
        ssh_tunnel_secret_id,
        tls_client_secret_id,
        policy,
        workspace_id,
        can_read_keys,
        mut config_step,
        discovery_step,
        target,
    } = input;

    let mut steps = Vec::with_capacity(
        4 + usize::from(discovery_step.is_some()) + usize::from(tls_client_secret_id.is_some()),
    );
    config_step.name = "Configuration".to_owned();
    let mut config_fatal = config_step.status == ProbeStepStatus::Fatal;
    steps.push(config_step);

    let ssh_tunnel = if config_fatal {
        None
    } else {
        match parse_ssh_tunnel_config(config) {
            Ok(Some(cfg)) => {
                if !connector_supports_ssh_tunnel(target_kind, kind) {
                    config_fatal = true;
                    steps[0] = ProbeStepResult {
                        name: "Configuration".to_owned(),
                        status: ProbeStepStatus::Fatal,
                        message: format!(
                            "SSH tunneling is only supported for `postgres` sources and `clickhouse` sinks (not `{kind}`)"
                        ),
                        hint: Some(
                            "Set SSH Tunnel Method to No Tunnel for this connector kind."
                                .to_owned(),
                        ),
                        latency_ms: Some(0),
                    };
                    None
                } else {
                    Some(cfg)
                }
            }
            Ok(None) => {
                if ssh_tunnel_secret_id.is_some() {
                    config_fatal = true;
                    steps[0] = ProbeStepResult {
                        name: "Configuration".to_owned(),
                        status: ProbeStepStatus::Fatal,
                        message: "`ssh_tunnel_secret_id` cannot be set when SSH tunneling is disabled (`ssh_tunnel_method` is `none`)"
                            .to_owned(),
                        hint: Some(
                            "Select an SSH Tunnel Method or clear the SSH Tunnel Secret."
                                .to_owned(),
                        ),
                        latency_ms: Some(0),
                    };
                }
                None
            }
            Err(err) => {
                config_fatal = true;
                steps[0] = ProbeStepResult {
                    name: "Configuration".to_owned(),
                    status: ProbeStepStatus::Fatal,
                    message: err.to_string(),
                    hint: Some(
                        "Verify Tunnel Host, Tunnel Port, Tunnel User, and SHA256:<base64> Host Key Fingerprint."
                            .to_owned(),
                    ),
                    latency_ms: Some(0),
                };
                None
            }
        }
    };

    let mut secret_fatal = false;
    if let Some(secret_step) = check_secret_reference(
        store,
        secret_id,
        SecretReferenceCheck::Credential { target_kind, kind },
        workspace_id,
        can_read_keys,
    )
    .await
    {
        if secret_step.status == ProbeStepStatus::Fatal {
            secret_fatal = true;
        }
        steps.push(secret_step);
    }

    if let Some(tls_secret_step) = check_secret_reference(
        store,
        tls_client_secret_id,
        SecretReferenceCheck::TlsClientCert,
        workspace_id,
        can_read_keys,
    )
    .await
    {
        if tls_secret_step.status == ProbeStepStatus::Fatal {
            secret_fatal = true;
        }
        steps.push(tls_secret_step);
    }

    if let Some(step) = discovery_step {
        steps.push(step);
    }

    let mut ssh_secret_fatal = false;
    if !config_fatal
        && ssh_tunnel.is_some()
        && let Some(err_step) = check_secret_reference(
            store,
            ssh_tunnel_secret_id,
            SecretReferenceCheck::SshTunnel,
            workspace_id,
            can_read_keys,
        )
        .await
    {
        ssh_secret_fatal = true;
        steps.push(err_step);
    }

    let mut ssrf_fatal = false;
    if !config_fatal {
        if let Some(ref tunnel) = ssh_tunnel {
            if !ssh_secret_fatal
                && let Err(rejection) = validate_probe_hostname_classified(&tunnel.host, policy)
            {
                ssrf_fatal = true;
                steps.push(ProbeStepResult {
                    name: "SSH Tunnel".to_owned(),
                    status: ProbeStepStatus::Fatal,
                    message: format!(
                        "SSH bastion `{}:{}` is blocked by SSRF policy ({})",
                        tunnel.host, tunnel.port, rejection.reason
                    ),
                    hint: Some(ssrf_rejection_hint(rejection.kind)),
                    latency_ms: Some(0),
                });
            }
            if !ssrf_fatal
                && let Some(ProbeTarget { host, label }) = target
                && let Err(rejection) = validate_tunneled_target_host_classified(&host, policy)
            {
                ssrf_fatal = true;
                steps.push(ProbeStepResult {
                    name: "TLS & Credentials".to_owned(),
                    status: ProbeStepStatus::Fatal,
                    message: format!(
                        "Tunneled target `{label}` is blocked by SSRF policy ({})",
                        rejection.reason
                    ),
                    hint: Some(ssrf_rejection_hint(rejection.kind)),
                    latency_ms: Some(0),
                });
            }
        } else if let Some(ProbeTarget { host, label }) = target
            && let Err(rejection) = validate_probe_hostname_classified(&host, policy)
        {
            ssrf_fatal = true;
            steps.push(ProbeStepResult {
                name: "TLS & Credentials".to_owned(),
                status: ProbeStepStatus::Fatal,
                message: format!(
                    "Target `{label}` is blocked by SSRF policy ({})",
                    rejection.reason
                ),
                hint: Some(ssrf_rejection_hint(rejection.kind)),
                latency_ms: Some(0),
            });
        }
    }

    PreflightOutcome {
        steps,
        has_fatal: config_fatal || secret_fatal || ssh_secret_fatal || ssrf_fatal,
    }
}

/// Run control-plane-only pre-flight checks for a source connection (configuration syntax,
/// ADR 0008 inline-credential rejection, secret reference existence and credential purpose
/// verification without unwrapping, worker discovery readiness, and SSRF hostname policy
/// pre-check). Never opens data-plane sockets or reads local filesystems.
///
/// Gates secret metadata (`name`, `version`) disclosure in step messages on `can_read_keys`
/// (`Permission::KeysRead`).
pub async fn preflight_connection_probe_for_user(
    store: &dyn MetadataStore,
    req: &TestConnectionRequest,
    policy: ProbePolicy,
    workspace_id: Uuid,
    can_read_keys: bool,
) -> PreflightOutcome {
    let (config_step, discovery_step, target) =
        validate_connection_config(&req.kind, &req.config, store.allowed_backup_dir());
    let tls_client_secret_id = if req.kind.trim().eq_ignore_ascii_case("postgres") {
        extract_tls_client_secret_id(&req.config).ok().flatten()
    } else {
        None
    };
    run_preflight_probe(
        store,
        PreflightInput {
            target_kind: ProbeJobTargetKind::Connection,
            kind: req.kind.as_str(),
            config: &req.config,
            secret_id: req.secret_id,
            ssh_tunnel_secret_id: req.ssh_tunnel_secret_id,
            tls_client_secret_id,
            policy,
            workspace_id,
            can_read_keys,
            config_step,
            discovery_step,
            target,
        },
    )
    .await
}

/// Run control-plane-only pre-flight checks for a target sink (configuration syntax, ADR 0008
/// inline-credential rejection, secret reference existence and credential purpose verification
/// without unwrapping, and SSRF hostname policy pre-check). Never opens data-plane sockets or
/// reads local filesystems.
///
/// Gates secret metadata (`name`, `version`) disclosure in step messages on `can_read_keys`
/// (`Permission::KeysRead`).
pub async fn preflight_sink_probe_for_user(
    store: &dyn MetadataStore,
    req: &TestSinkRequest,
    policy: ProbePolicy,
    workspace_id: Uuid,
    can_read_keys: bool,
) -> PreflightOutcome {
    let (config_step, target) =
        validate_sink_config(&req.kind, req.object_store_url.as_deref(), &req.config);
    run_preflight_probe(
        store,
        PreflightInput {
            target_kind: ProbeJobTargetKind::Sink,
            kind: req.kind.as_str(),
            config: &req.config,
            secret_id: req.secret_id,
            ssh_tunnel_secret_id: req.ssh_tunnel_secret_id,
            tls_client_secret_id: None,
            policy,
            workspace_id,
            can_read_keys,
            config_step,
            discovery_step: None,
            target,
        },
    )
    .await
}

/// Build a `Partial check` response when control-plane pre-flight passed but no active worker
/// leased and completed the probe job within the long-poll window, optionally including a
/// skipped `SSH Tunnel` step before `TLS & Credentials`.
#[must_use]
pub fn partial_timeout_response_for_target(
    mut preflight_steps: Vec<ProbeStepResult>,
    target_kind: ProbeJobTargetKind,
    has_ssh_tunnel: bool,
    job_id: Uuid,
    started: Instant,
) -> ConnectionTestResponse {
    preflight_steps.push(ProbeStepResult {
        name: "Worker verification".to_owned(),
        status: ProbeStepStatus::Warning,
        message: "Live worker verification timed out; no active worker leased this probe job"
            .to_owned(),
        hint: Some(
            "Start an unbak-worker instance to verify TLS certificates, credentials, and storage permissions, or save without live verification."
                .to_owned(),
        ),
        latency_ms: Some(elapsed_ms(started)),
    });
    if has_ssh_tunnel {
        preflight_steps.push(ProbeStepResult {
            name: "SSH Tunnel".to_owned(),
            status: ProbeStepStatus::Skipped,
            message: "Skipped until an active worker leases this probe".to_owned(),
            hint: None,
            latency_ms: None,
        });
    }
    preflight_steps.push(ProbeStepResult {
        name: "TLS & Credentials".to_owned(),
        status: ProbeStepStatus::Skipped,
        message: "Skipped until an active worker leases this probe".to_owned(),
        hint: None,
        latency_ms: None,
    });
    preflight_steps.push(ProbeStepResult {
        name: "Read Access".to_owned(),
        status: ProbeStepStatus::Skipped,
        message: "Skipped until an active worker leases this probe".to_owned(),
        hint: None,
        latency_ms: None,
    });
    if target_kind == ProbeJobTargetKind::Sink {
        preflight_steps.push(ProbeStepResult {
            name: "Write Access".to_owned(),
            status: ProbeStepStatus::Skipped,
            message: "Skipped until an active worker leases this probe".to_owned(),
            hint: None,
            latency_ms: None,
        });
    }
    finalize_response_with_meta(preflight_steps, elapsed_ms(started), Some(job_id), None)
}

/// Build a lease-aware `Partial check` response when the long-poll window expired while an
/// active worker holds the lease on `job`, optionally including a pending `SSH Tunnel` step.
///
/// Preserves any intermediate steps already reported by the worker, includes `job.lease_owner`
/// as `worker_id`, and reports an in-progress message rather than claiming no active worker
/// leased the probe.
#[must_use]
pub fn partial_leased_timeout_response_for_target(
    job: ProbeJob,
    preflight_steps: Vec<ProbeStepResult>,
    target_kind: ProbeJobTargetKind,
    has_ssh_tunnel: bool,
    started: Instant,
) -> ConnectionTestResponse {
    let elapsed = elapsed_ms(started);
    let mut steps = if job.steps.is_empty() {
        preflight_steps
    } else {
        job.steps
    };
    let owner_label = job.lease_owner.as_deref();
    let verification_message = match owner_label {
        Some(owner) => format!(
            "Worker `{owner}` leased this probe and is still running live verification; updates will appear automatically."
        ),
        None => "An active worker leased this probe and is still running live verification; updates will appear automatically."
            .to_owned(),
    };
    steps.push(ProbeStepResult {
        name: "Worker verification".to_owned(),
        status: ProbeStepStatus::Warning,
        message: verification_message,
        hint: Some(
            "Live verification continues on the worker in the background, or you can save without waiting for live verification."
                .to_owned(),
        ),
        latency_ms: Some(elapsed),
    });

    if has_ssh_tunnel && !steps.iter().any(|s| s.name == "SSH Tunnel") {
        let ssh_message = match owner_label {
            Some(owner) => format!("Worker `{owner}` is establishing SSH bastion tunnel..."),
            None => "Worker is establishing SSH bastion tunnel...".to_owned(),
        };
        steps.push(ProbeStepResult {
            name: "SSH Tunnel".to_owned(),
            status: ProbeStepStatus::Skipped,
            message: ssh_message,
            hint: None,
            latency_ms: None,
        });
    }

    let has_tls = steps.iter().any(|s| s.name == "TLS & Credentials");
    if !has_tls {
        let tls_message = match owner_label {
            Some(owner) => {
                format!("Worker `{owner}` is verifying TLS handshake and credentials...")
            }
            None => "Worker is verifying TLS handshake and credentials...".to_owned(),
        };
        steps.push(ProbeStepResult {
            name: "TLS & Credentials".to_owned(),
            status: ProbeStepStatus::Skipped,
            message: tls_message,
            hint: None,
            latency_ms: None,
        });
    }

    let has_stage2 = steps.iter().any(|s| {
        matches!(
            s.name.as_str(),
            "Read Access"
                | "Write Access"
                | "Target Database"
                | "Warehouse Write Access"
                | "Data-Plane Access"
        )
    });
    if !has_stage2 {
        let stage2_name = match target_kind {
            ProbeJobTargetKind::Connection => "Read Access",
            ProbeJobTargetKind::Sink => "Write Access",
        };
        let stage2_message = if has_tls {
            match owner_label {
                Some(owner) => format!("Worker `{owner}` is verifying {stage2_name}..."),
                None => format!("Worker is verifying {stage2_name}..."),
            }
        } else {
            "Waiting for TLS & Credentials".to_owned()
        };
        steps.push(ProbeStepResult {
            name: stage2_name.to_owned(),
            status: ProbeStepStatus::Skipped,
            message: stage2_message,
            hint: None,
            latency_ms: None,
        });
    }

    finalize_response_with_meta(steps, elapsed, Some(job.id), job.lease_owner)
}

struct ProbeTarget {
    host: String,
    label: String,
}

fn parse_optional_http_probe_target(
    obj: &serde_json::Map<String, serde_json::Value>,
    primary_key: &str,
    alias_key: &str,
    invalid_message: &str,
    invalid_hint: &str,
) -> std::result::Result<Option<ProbeTarget>, ProbeStepResult> {
    let Some(url) = obj
        .get(primary_key)
        .or_else(|| obj.get(alias_key))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Ok(None);
    };
    match parse_http_host_port(url) {
        Some((host, port)) => Ok(Some(ProbeTarget {
            label: format!("{host}:{port}"),
            host,
        })),
        None => Err(ProbeStepResult {
            name: "Configuration valid".to_owned(),
            status: ProbeStepStatus::Fatal,
            message: invalid_message.to_owned(),
            hint: Some(invalid_hint.to_owned()),
            latency_ms: Some(0),
        }),
    }
}

fn is_local_mssql_bak_location(location: &str) -> bool {
    location
        .split_once("://")
        .is_none_or(|(scheme, _)| scheme.eq_ignore_ascii_case("file"))
}

fn validate_connection_config(
    kind: &str,
    config: &serde_json::Value,
    allowed_backup_dir: Option<&Path>,
) -> (
    ProbeStepResult,
    Option<ProbeStepResult>,
    Option<ProbeTarget>,
) {
    if let Err(err) = reject_credential_keys_in_config(config) {
        return (
            ProbeStepResult {
                name: "Configuration valid".to_owned(),
                status: ProbeStepStatus::Fatal,
                message: err.to_string(),
                hint: Some(
                    "Remove plaintext credential fields from config and attach an envelope-encrypted Secret Key instead (ADR 0008)."
                        .to_owned(),
                ),
                latency_ms: Some(0),
            },
            None,
            None,
        );
    }

    let Some(obj) = config.as_object() else {
        return (
            ProbeStepResult {
                name: "Configuration valid".to_owned(),
                status: ProbeStepStatus::Fatal,
                message: "Connector config must be a JSON object".to_owned(),
                hint: Some(
                    "Provide structured connector settings as a key-value object.".to_owned(),
                ),
                latency_ms: Some(0),
            },
            None,
            None,
        );
    };

    match kind.trim() {
        "postgres" => {
            let host = obj
                .get("host")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("");
            let database = obj
                .get("database")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("");
            if host.is_empty() {
                return (
                    ProbeStepResult {
                        name: "Configuration valid".to_owned(),
                        status: ProbeStepStatus::Fatal,
                        message: "PostgreSQL connection requires a non-empty `host`".to_owned(),
                        hint: Some(
                            "Enter the PostgreSQL server hostname or IP address in the Host field."
                                .to_owned(),
                        ),
                        latency_ms: Some(0),
                    },
                    None,
                    None,
                );
            }
            if database.is_empty() {
                return (
                    ProbeStepResult {
                        name: "Configuration valid".to_owned(),
                        status: ProbeStepStatus::Fatal,
                        message: "PostgreSQL connection requires a non-empty `database`".to_owned(),
                        hint: Some(
                            "Enter the target PostgreSQL database name in the Database field."
                                .to_owned(),
                        ),
                        latency_ms: Some(0),
                    },
                    None,
                    None,
                );
            }
            let port = match parse_optional_port(obj.get("port"), 5432) {
                Ok(p) => p,
                Err(msg) => {
                    return (
                        ProbeStepResult {
                            name: "Configuration valid".to_owned(),
                            status: ProbeStepStatus::Fatal,
                            message: msg,
                            hint: Some(
                                "Specify a valid TCP port number between 1 and 65535 (default 5432)."
                                    .to_owned(),
                            ),
                            latency_ms: Some(0),
                        },
                        None,
                        None,
                    );
                }
            };
            let sslmode = obj
                .get("sslmode")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .map(str::to_ascii_lowercase)
                .unwrap_or_else(|| "prefer".to_owned());
            let requires_ca = sslmode == "verify-ca" || sslmode == "verify-full";
            match obj.get("ca_certificate") {
                Some(val) if !val.is_null() => {
                    let Some(pem) = val.as_str() else {
                        return (
                            ProbeStepResult {
                                name: "Configuration valid".to_owned(),
                                status: ProbeStepStatus::Fatal,
                                message: "PostgreSQL `ca_certificate` must be a PEM string"
                                    .to_owned(),
                                hint: Some(
                                    "Paste one or more PEM-encoded `-----BEGIN CERTIFICATE-----` blocks."
                                        .to_owned(),
                                ),
                                latency_ms: Some(0),
                            },
                            None,
                            None,
                        );
                    };
                    if let Err(err) = validate_pem_ca_certificate(pem) {
                        return (
                            ProbeStepResult {
                                name: "Configuration valid".to_owned(),
                                status: ProbeStepStatus::Fatal,
                                message: err.to_string(),
                                hint: Some(
                                    "Paste the public PEM CA certificate chain (`-----BEGIN CERTIFICATE-----`), never a private key."
                                        .to_owned(),
                                ),
                                latency_ms: Some(0),
                            },
                            None,
                            None,
                        );
                    }
                }
                _ if requires_ca => {
                    return (
                        ProbeStepResult {
                            name: "Configuration valid".to_owned(),
                            status: ProbeStepStatus::Fatal,
                            message: format!(
                                "PostgreSQL `sslmode={sslmode}` requires a non-empty PEM `ca_certificate`"
                            ),
                            hint: Some(
                                "Paste the server's CA certificate PEM bundle in the CA Certificate field, or switch SSL Mode to `require`."
                                    .to_owned(),
                            ),
                            latency_ms: Some(0),
                        },
                        None,
                        None,
                    );
                }
                _ => {}
            }
            if let Err(err) = extract_tls_client_secret_id(config) {
                return (
                    ProbeStepResult {
                        name: "Configuration valid".to_owned(),
                        status: ProbeStepStatus::Fatal,
                        message: err.to_string(),
                        hint: Some(
                            "Select an existing `tls_client_cert` secret or enter its valid UUID."
                                .to_owned(),
                        ),
                        latency_ms: Some(0),
                    },
                    None,
                    None,
                );
            }
            if let Err(err) = validate_postgres_logical_replication_config(obj) {
                return (
                    ProbeStepResult {
                        name: "Configuration valid".to_owned(),
                        status: ProbeStepStatus::Fatal,
                        message: err.to_string(),
                        hint: Some(
                            "Provide both a lowercase replication slot (`[a-z0-9_]`) and a valid publication name to enable WAL CDC."
                                .to_owned(),
                        ),
                        latency_ms: Some(0),
                    },
                    None,
                    None,
                );
            }
            (
                ProbeStepResult {
                    name: "Configuration valid".to_owned(),
                    status: ProbeStepStatus::Pass,
                    message: format!(
                        "Required PostgreSQL fields verified (`{host}:{port}/{database}`)"
                    ),
                    hint: None,
                    latency_ms: Some(0),
                },
                Some(ProbeStepResult {
                    name: "Worker discovery".to_owned(),
                    status: ProbeStepStatus::Warning,
                    message: "unbak-worker currently discovers local .bak files only; live PostgreSQL snapshot discovery is not yet enabled."
                        .to_owned(),
                    hint: Some(
                        "You can still save this PostgreSQL source, or register a local SQL Server .bak source to run worker snapshot discovery."
                            .to_owned(),
                    ),
                    latency_ms: Some(0),
                }),
                Some(ProbeTarget {
                    host: host.to_owned(),
                    label: format!("{host}:{port}"),
                }),
            )
        }
        "mssql-bak" => {
            let location = ["uri", "backup_uri", "backup_path", "path"]
                .iter()
                .find_map(|k| {
                    obj.get(*k)
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                })
                .unwrap_or("");
            if location.is_empty() {
                return (
                    ProbeStepResult {
                        name: "Configuration valid".to_owned(),
                        status: ProbeStepStatus::Fatal,
                        message: "SQL Server backup connection requires a non-empty `uri`"
                            .to_owned(),
                        hint: Some(
                            "Enter a relative path (e.g. sample.bak), a file:/// URI inside the configured backup directory, or a cloud URI (s3://, gs://, az://, abfss://)."
                                .to_owned(),
                        ),
                        latency_ms: Some(0),
                    },
                    None,
                    None,
                );
            }
            if let Err(err) =
                validate_store_connection_config("mssql-bak", config, allowed_backup_dir)
            {
                let msg = err.to_string();
                let hint = if msg.contains("Azure") || msg.contains("account_name") {
                    "Provide a valid 3-24 character lowercase alphanumeric `account_name`, embed `@<account>.dfs.core.windows.net` in an `abfss://` URI, or configure a custom `endpoint_url`."
                } else if allowed_backup_dir.is_none() {
                    "Use a relative local path (e.g. sample.bak), or configure `--allowed-backup-dir` on `unbak-server` to allow confined absolute `file:///` URIs."
                } else {
                    "Use a relative path (e.g. sample.bak), a `file:///` URI inside the configured allowed backup directory, or a supported cloud URI without `..` traversal."
                };
                return (
                    ProbeStepResult {
                        name: "Configuration valid".to_owned(),
                        status: ProbeStepStatus::Fatal,
                        message: msg,
                        hint: Some(hint.to_owned()),
                        latency_ms: Some(0),
                    },
                    None,
                    None,
                );
            }
            let target = match parse_optional_http_probe_target(
                obj,
                "endpoint",
                "endpoint_url",
                "Custom `endpoint_url` must be a valid http:// or https:// URL",
                "Specify an endpoint like https://s3.example.com:9000 or leave blank for default cloud endpoints.",
            ) {
                Ok(Some(target)) => Some(target),
                Ok(None) => parse_uri_probe_target(location),
                Err(step) => return (step, None, None),
            };
            let is_local = is_local_mssql_bak_location(location);
            let config_message = if is_local {
                if allowed_backup_dir.is_some() {
                    "Local backup path matches the server allowed backup directory.".to_owned()
                } else {
                    "Relative local backup path verified; workers resolve it inside --allowed-backup-dir."
                        .to_owned()
                }
            } else {
                "Required SQL Server backup URI and ADR 0008 rules verified".to_owned()
            };
            let discovery_step = if is_local {
                ProbeStepResult {
                    name: "Worker discovery".to_owned(),
                    status: ProbeStepStatus::Pass,
                    message: "Ready for local .bak snapshot discovery.".to_owned(),
                    hint: None,
                    latency_ms: Some(0),
                }
            } else {
                ProbeStepResult {
                    name: "Worker discovery".to_owned(),
                    status: ProbeStepStatus::Warning,
                    message: "unbak-worker currently discovers local .bak files only; cloud object-store URI discovery is not yet enabled."
                        .to_owned(),
                    hint: Some(
                        "Place a synthetic .bak file inside the worker's --allowed-backup-dir and use a relative path (e.g. sample.bak) or a confined file:/// URI for local discovery."
                            .to_owned(),
                    ),
                    latency_ms: Some(0),
                }
            };
            (
                ProbeStepResult {
                    name: "Configuration valid".to_owned(),
                    status: ProbeStepStatus::Pass,
                    message: config_message,
                    hint: None,
                    latency_ms: Some(0),
                },
                Some(discovery_step),
                target,
            )
        }
        other => (
            ProbeStepResult {
                name: "Configuration valid".to_owned(),
                status: ProbeStepStatus::Fatal,
                message: format!("Unsupported source connector kind `{other}`"),
                hint: Some(
                    "Choose one of the supported source kinds: `mssql-bak` or `postgres`."
                        .to_owned(),
                ),
                latency_ms: Some(0),
            },
            None,
            None,
        ),
    }
}

fn validate_sink_config(
    kind: &str,
    object_store_url: Option<&str>,
    config: &serde_json::Value,
) -> (ProbeStepResult, Option<ProbeTarget>) {
    if let Err(err) = reject_credential_keys_in_config(config) {
        return (
            ProbeStepResult {
                name: "Configuration valid".to_owned(),
                status: ProbeStepStatus::Fatal,
                message: err.to_string(),
                hint: Some(
                    "Remove plaintext credential fields from sink config and attach an envelope-encrypted Secret Key instead (ADR 0008)."
                        .to_owned(),
                ),
                latency_ms: Some(0),
            },
            None,
        );
    }

    if let Some(url) = object_store_url.map(str::trim).filter(|s| !s.is_empty())
        && let Err(err) = validate_object_store_url(url)
    {
        return (
            ProbeStepResult {
                name: "Configuration valid".to_owned(),
                status: ProbeStepStatus::Fatal,
                message: err.to_string(),
                hint: Some(
                    "Use an allowed object store scheme (s3://, gs://, az://, abfss://, file://, https://) without query parameters or embedded credentials."
                        .to_owned(),
                ),
                latency_ms: Some(0),
            },
            None,
        );
    }

    let Some(obj) = config.as_object() else {
        return (
            ProbeStepResult {
                name: "Configuration valid".to_owned(),
                status: ProbeStepStatus::Fatal,
                message: "Sink config must be a JSON object".to_owned(),
                hint: Some("Provide structured sink settings as a key-value object.".to_owned()),
                latency_ms: Some(0),
            },
            None,
        );
    };

    match kind.trim() {
        "clickhouse" => {
            let endpoint = obj
                .get("url")
                .or_else(|| obj.get("endpoint"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("");
            let database = obj
                .get("database")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("");
            if endpoint.is_empty() {
                return (
                    ProbeStepResult {
                        name: "Configuration valid".to_owned(),
                        status: ProbeStepStatus::Fatal,
                        message: "ClickHouse sink requires a non-empty `endpoint` URL".to_owned(),
                        hint: Some(
                            "Enter the ClickHouse HTTP(S) endpoint (for example http://clickhouse.example.com:8123)."
                                .to_owned(),
                        ),
                        latency_ms: Some(0),
                    },
                    None,
                );
            }
            let Some((host, port)) = parse_http_host_port(endpoint) else {
                return (
                    ProbeStepResult {
                        name: "Configuration valid".to_owned(),
                        status: ProbeStepStatus::Fatal,
                        message: "ClickHouse `endpoint` must be a valid http:// or https:// URL"
                            .to_owned(),
                        hint: Some(
                            "Format the ClickHouse endpoint as http://host:8123 or https://host:8443 without embedded credentials."
                                .to_owned(),
                        ),
                        latency_ms: Some(0),
                    },
                    None,
                );
            };
            if database.is_empty() {
                return (
                    ProbeStepResult {
                        name: "Configuration valid".to_owned(),
                        status: ProbeStepStatus::Fatal,
                        message: "ClickHouse sink requires a non-empty `database`".to_owned(),
                        hint: Some(
                            "Specify the target ClickHouse database name in the Database field."
                                .to_owned(),
                        ),
                        latency_ms: Some(0),
                    },
                    None,
                );
            }
            (
                ProbeStepResult {
                    name: "Configuration valid".to_owned(),
                    status: ProbeStepStatus::Pass,
                    message: format!(
                        "Required ClickHouse fields verified (`{host}:{port}/{database}`)"
                    ),
                    hint: None,
                    latency_ms: Some(0),
                },
                Some(ProbeTarget {
                    label: format!("{host}:{port}"),
                    host,
                }),
            )
        }
        "iceberg" => {
            let warehouse = object_store_url.map(str::trim).unwrap_or("");
            let namespace = obj
                .get("namespace")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("");
            if warehouse.is_empty() {
                return (
                    ProbeStepResult {
                        name: "Configuration valid".to_owned(),
                        status: ProbeStepStatus::Fatal,
                        message: "Apache Iceberg sink requires a non-empty `object_store_url`"
                            .to_owned(),
                        hint: Some(
                            "Enter the Iceberg warehouse base URL (for example s3://warehouse-bucket/iceberg/)."
                                .to_owned(),
                        ),
                        latency_ms: Some(0),
                    },
                    None,
                );
            }
            if namespace.is_empty() {
                return (
                    ProbeStepResult {
                        name: "Configuration valid".to_owned(),
                        status: ProbeStepStatus::Fatal,
                        message: "Apache Iceberg sink requires a non-empty `namespace`".to_owned(),
                        hint: Some(
                            "Specify the Iceberg catalog namespace in the Namespace field."
                                .to_owned(),
                        ),
                        latency_ms: Some(0),
                    },
                    None,
                );
            }
            let catalog_target = match parse_optional_http_probe_target(
                obj,
                "catalog_url",
                "catalog_uri",
                "Iceberg `catalog_uri` must be a valid http:// or https:// URL",
                "Enter an http:// or https:// catalog URI or leave it blank to use the built-in SQL catalog.",
            ) {
                Ok(target) => target,
                Err(step) => return (step, None),
            };
            let parsed_azure = match parse_azure_uri(warehouse) {
                Ok(parsed) => parsed,
                Err(msg) => {
                    return (
                        ProbeStepResult {
                            name: "Configuration valid".to_owned(),
                            status: ProbeStepStatus::Fatal,
                            message: msg,
                            hint: Some(
                                "Use `az://<container>/<prefix>` with `account_name` or `abfss://<container>@<account>.dfs.core.windows.net/<prefix>`."
                                    .to_owned(),
                            ),
                            latency_ms: Some(0),
                        },
                        None,
                    );
                }
            };
            let storage_target = if catalog_target.is_none() || parsed_azure.is_some() {
                match parse_optional_http_probe_target(
                    obj,
                    "endpoint",
                    "endpoint_url",
                    "Iceberg custom `endpoint` must be a valid http:// or https:// URL",
                    "Specify an endpoint like https://s3.example.com:9000 or leave blank for default cloud endpoints.",
                ) {
                    Ok(target) => target,
                    Err(step) => return (step, None),
                }
            } else {
                None
            };
            if let Some(parsed) = parsed_azure {
                let config_account = match obj.get("account_name") {
                    None | Some(serde_json::Value::Null) => None,
                    Some(serde_json::Value::String(s)) => {
                        let trimmed = s.trim();
                        if trimmed.is_empty() {
                            None
                        } else {
                            Some(trimmed)
                        }
                    }
                    Some(_) => {
                        return (
                            ProbeStepResult {
                                name: "Configuration valid".to_owned(),
                                status: ProbeStepStatus::Fatal,
                                message: "Iceberg config `account_name` must be a string"
                                    .to_owned(),
                                hint: Some(
                                    "Provide a valid 3-24 character lowercase alphanumeric Azure `account_name`."
                                        .to_owned(),
                                ),
                                latency_ms: Some(0),
                            },
                            None,
                        );
                    }
                };
                if let Err(msg) = resolve_azure_account_name(
                    parsed.uri_account.as_deref(),
                    config_account,
                    storage_target.is_some(),
                ) {
                    return (
                        ProbeStepResult {
                            name: "Configuration valid".to_owned(),
                            status: ProbeStepStatus::Fatal,
                            message: msg,
                            hint: Some(
                                "Provide a valid 3-24 character lowercase alphanumeric `account_name`, embed `@<account>.dfs.core.windows.net` in an `abfss://` URI, or configure a custom `endpoint_url`."
                                    .to_owned(),
                            ),
                            latency_ms: Some(0),
                        },
                        None,
                    );
                }
            }
            let target = catalog_target
                .or(storage_target)
                .or_else(|| parse_uri_probe_target(warehouse));
            (
                ProbeStepResult {
                    name: "Configuration valid".to_owned(),
                    status: ProbeStepStatus::Pass,
                    message: format!(
                        "Required Apache Iceberg warehouse URL and namespace `{namespace}` verified"
                    ),
                    hint: None,
                    latency_ms: Some(0),
                },
                target,
            )
        }
        other => (
            ProbeStepResult {
                name: "Configuration valid".to_owned(),
                status: ProbeStepStatus::Fatal,
                message: format!("Unsupported sink engine `{other}`"),
                hint: Some(
                    "Choose one of the supported sink engines: `clickhouse` or `iceberg`."
                        .to_owned(),
                ),
                latency_ms: Some(0),
            },
            None,
        ),
    }
}

#[derive(Clone, Copy)]
enum SecretReferenceCheck<'a> {
    Credential {
        target_kind: ProbeJobTargetKind,
        kind: &'a str,
    },
    TlsClientCert,
    SshTunnel,
}

impl SecretReferenceCheck<'_> {
    const fn step_name(self) -> &'static str {
        match self {
            Self::Credential { .. } => "Secret reference",
            Self::TlsClientCert => "TLS Client Certificate",
            Self::SshTunnel => "SSH Tunnel",
        }
    }

    fn missing_id_step(self, step_start: Instant) -> Option<ProbeStepResult> {
        match self {
            Self::Credential { kind, .. } => Some(ProbeStepResult {
                name: self.step_name().to_owned(),
                status: ProbeStepStatus::Warning,
                message: format!("No Secret Key attached for `{kind}`"),
                hint: Some(
                    "Attach an envelope-encrypted Secret Key if this endpoint requires credentials or pinned TLS certificates."
                        .to_owned(),
                ),
                latency_ms: Some(elapsed_ms(step_start)),
            }),
            Self::TlsClientCert => None,
            Self::SshTunnel => Some(ProbeStepResult {
                name: self.step_name().to_owned(),
                status: ProbeStepStatus::Fatal,
                message: "SSH tunneling requires an envelope-encrypted SSH Tunnel Secret (`ssh_tunnel_credential`)"
                    .to_owned(),
                hint: Some(
                    "Select or create an `ssh_tunnel_credential` secret containing the bastion private key or password."
                        .to_owned(),
                ),
                latency_ms: Some(elapsed_ms(step_start)),
            }),
        }
    }

    fn is_allowed_purpose(self, purpose: &str) -> bool {
        match self {
            Self::Credential { target_kind, kind } => {
                is_allowed_credential_secret_purpose_for_target(target_kind, kind, purpose)
            }
            Self::TlsClientCert => is_allowed_tls_client_secret_purpose(purpose),
            Self::SshTunnel => is_allowed_ssh_tunnel_secret_purpose(purpose),
        }
    }

    fn purpose_mismatch(self, found: &SecretRef, can_read_keys: bool) -> (String, String) {
        match self {
            Self::Credential { target_kind, kind } => {
                let expected = allowed_credential_secret_purposes_for_target(target_kind, kind)
                    .iter()
                    .map(|p| format!("`{p}`"))
                    .collect::<Vec<_>>()
                    .join(", ");
                let message = if can_read_keys {
                    format!(
                        "Secret `{}` (v{}) has purpose `{}` which is not permitted for `{kind}` credentials; expected one of {expected}",
                        found.name, found.version, found.purpose
                    )
                } else {
                    format!(
                        "Referenced secret is not permitted for `{kind}` credentials; expected one of {expected}"
                    )
                };
                let hint = format!(
                    "Attach a permitted credential secret ({expected}) rather than a de-identification or signing key."
                );
                (message, hint)
            }
            Self::TlsClientCert => {
                let message = if can_read_keys {
                    format!(
                        "mTLS secret `{}` (v{}) has purpose `{}` which is not permitted for TLS client authentication; expected `tls_client_cert`",
                        found.name, found.version, found.purpose
                    )
                } else {
                    "Referenced mTLS secret does not have purpose `tls_client_cert`".to_owned()
                };
                let hint = "Attach a secret with purpose `tls_client_cert` containing the client PEM certificate and private key."
                    .to_owned();
                (message, hint)
            }
            Self::SshTunnel => {
                let message = if can_read_keys {
                    format!(
                        "SSH tunnel secret `{}` (v{}) has purpose `{}` which is not permitted; expected `ssh_tunnel_credential`",
                        found.name, found.version, found.purpose
                    )
                } else {
                    "Referenced SSH tunnel secret is not permitted; expected purpose `ssh_tunnel_credential`"
                        .to_owned()
                };
                let hint =
                    "Attach an envelope-encrypted secret with purpose `ssh_tunnel_credential`."
                        .to_owned();
                (message, hint)
            }
        }
    }

    fn pass_message(self, found: &SecretRef, can_read_keys: bool) -> Option<String> {
        match self {
            Self::Credential { .. } => Some(if can_read_keys {
                format!(
                    "Envelope-encrypted key `{}` (v{}) verified",
                    found.name, found.version
                )
            } else {
                "Envelope-encrypted credential key verified".to_owned()
            }),
            Self::TlsClientCert => Some(if can_read_keys {
                format!(
                    "Envelope-encrypted mTLS secret `{}` (v{}) verified",
                    found.name, found.version
                )
            } else {
                "Envelope-encrypted mTLS client certificate secret verified".to_owned()
            }),
            Self::SshTunnel => None,
        }
    }

    const fn not_found_message(self) -> &'static str {
        match self {
            Self::Credential { .. } => "Secret reference was not found in Keys",
            Self::TlsClientCert => "mTLS client certificate secret reference was not found in Keys",
            Self::SshTunnel => "SSH tunnel secret reference was not found in Keys",
        }
    }

    const fn not_found_hint(self) -> &'static str {
        match self {
            Self::Credential { .. } => {
                "Select an existing credential key from the Secret Key dropdown or register one in Keys before saving."
            }
            Self::TlsClientCert => {
                "Select an existing `tls_client_cert` secret or create one in Keys & Secrets."
            }
            Self::SshTunnel => {
                "Select an existing `ssh_tunnel_credential` secret or create one before testing."
            }
        }
    }

    const fn store_error_message(self) -> &'static str {
        match self {
            Self::Credential { .. } => {
                "Unable to query metadata key store to verify secret reference"
            }
            Self::TlsClientCert => {
                "Unable to query metadata key store to verify mTLS secret reference"
            }
            Self::SshTunnel => {
                "Unable to query metadata key store to verify SSH tunnel secret reference"
            }
        }
    }
}

async fn check_secret_reference(
    store: &dyn MetadataStore,
    secret_id: Option<Uuid>,
    check: SecretReferenceCheck<'_>,
    workspace_id: Uuid,
    can_read_keys: bool,
) -> Option<ProbeStepResult> {
    let step_start = Instant::now();
    let Some(id) = secret_id else {
        return check.missing_id_step(step_start);
    };
    match store.get_secret_metadata(id).await {
        Ok(Some(found)) if found.workspace_id == workspace_id => {
            if !check.is_allowed_purpose(&found.purpose) {
                let (message, hint) = check.purpose_mismatch(&found, can_read_keys);
                return Some(ProbeStepResult {
                    name: check.step_name().to_owned(),
                    status: ProbeStepStatus::Fatal,
                    message,
                    hint: Some(hint),
                    latency_ms: Some(elapsed_ms(step_start)),
                });
            }
            check
                .pass_message(&found, can_read_keys)
                .map(|message| ProbeStepResult {
                    name: check.step_name().to_owned(),
                    status: ProbeStepStatus::Pass,
                    message,
                    hint: None,
                    latency_ms: Some(elapsed_ms(step_start)),
                })
        }
        Ok(Some(_) | None) => Some(ProbeStepResult {
            name: check.step_name().to_owned(),
            status: ProbeStepStatus::Fatal,
            message: check.not_found_message().to_owned(),
            hint: Some(check.not_found_hint().to_owned()),
            latency_ms: Some(elapsed_ms(step_start)),
        }),
        Err(_) => Some(ProbeStepResult {
            name: check.step_name().to_owned(),
            status: ProbeStepStatus::Fatal,
            message: check.store_error_message().to_owned(),
            hint: Some(
                "Retry the test or inspect control-plane server logs for metadata store errors."
                    .to_owned(),
            ),
            latency_ms: Some(elapsed_ms(step_start)),
        }),
    }
}

/// Classification of an SSRF policy denial for generating targeted remediation hints.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SsrfBlockKind {
    /// RFC 1918, CGNAT (`100.64.0.0/10`), or IPv6 ULA (`fc00::/7`) private network.
    PrivateNetwork,
    /// Loopback hostname or address (`localhost`, `127.0.0.0/8`, `::1`).
    Loopback,
    /// Unconditionally blocked address (link-local, cloud metadata, unspecified, multicast,
    /// broadcast, or reserved).
    AlwaysBlocked,
}

/// Classified SSRF policy rejection returned by [`validate_probe_hostname_classified`] and
/// [`validate_probe_ip_classified`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SsrfRejection {
    /// Category of the SSRF denial.
    pub kind: SsrfBlockKind,
    /// Static human-readable reason describing the blocked address or hostname range.
    pub reason: &'static str,
}

impl SsrfRejection {
    const fn new(kind: SsrfBlockKind, reason: &'static str) -> Self {
        Self { kind, reason }
    }
}

/// Return a deployment-neutral remediation hint for an [`SsrfBlockKind`] denial.
#[must_use]
pub fn ssrf_rejection_hint(kind: SsrfBlockKind) -> String {
    match kind {
        SsrfBlockKind::PrivateNetwork => {
            "Probing private RFC 1918, CGNAT, or IPv6 ULA addresses is blocked by default. For native or custom deployments, start unbak-server with --probe-allow-private-networks and unbak-worker with --allow-private-probe-networks. In Helm, set probes.allowPrivateNetworks=true in values.yaml. In Docker Compose, both flags are enabled for bundled services."
                .to_owned()
        }
        SsrfBlockKind::Loopback => {
            "Probing loopback addresses (localhost, 127.0.0.0/8, ::1) is blocked by security policy. For native local development, start unbak-server with --probe-allow-loopback and unbak-worker with --allow-loopback-probes (dev-only). In Docker Compose, use the container service hostname (for example, postgres, clickhouse, or minio) instead of localhost or 127.0.0.1. In Helm, target a ClusterIP Service or VPC address rather than loopback."
                .to_owned()
        }
        SsrfBlockKind::AlwaysBlocked => {
            "Probing link-local, cloud metadata, and reserved addresses is unconditionally blocked by security policy."
                .to_owned()
        }
    }
}

/// Validate a single resolved IP address against the SSRF [`ProbePolicy`].
///
/// Always denies unspecified (`0.0.0.0/8`, `::`), link-local and cloud metadata
/// (`169.254.0.0/16`, `fe80::/10`, `fec0::/10`, `fd00:ec2::254`), multicast, broadcast, and
/// reserved ranges (including IPv4-mapped and IPv4-compatible IPv6 equivalents). Denies loopback
/// unless `policy.allow_loopback` is set, and denies RFC 1918 / CGNAT (`100.64.0.0/10`) / IPv6
/// ULA (`fc00::/7`) unless `policy.allow_private_networks` is set.
pub fn validate_probe_ip(ip: IpAddr, policy: ProbePolicy) -> std::result::Result<(), &'static str> {
    validate_probe_ip_classified(ip, policy).map_err(|rej| rej.reason)
}

/// Validate a single resolved IP address against [`ProbePolicy`], returning a classified
/// [`SsrfRejection`] when blocked.
pub fn validate_probe_ip_classified(
    ip: IpAddr,
    policy: ProbePolicy,
) -> std::result::Result<(), SsrfRejection> {
    match ip {
        IpAddr::V4(v4) => validate_ipv4(v4, policy),
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return validate_ipv4(mapped, policy);
            }
            if !v6.is_unspecified()
                && !v6.is_loopback()
                && let Some(compat) = v6.to_ipv4()
            {
                return validate_ipv4(compat, policy);
            }
            validate_ipv6(v6, policy)
        }
    }
}

fn validate_ipv4(v4: Ipv4Addr, policy: ProbePolicy) -> std::result::Result<(), SsrfRejection> {
    let octets = v4.octets();
    if v4.is_unspecified() || octets[0] == 0 {
        return Err(SsrfRejection::new(
            SsrfBlockKind::AlwaysBlocked,
            "unspecified address (0.0.0.0/8)",
        ));
    }
    if v4.is_loopback() {
        if policy.allow_loopback {
            return Ok(());
        }
        return Err(SsrfRejection::new(
            SsrfBlockKind::Loopback,
            "loopback address (127.0.0.0/8)",
        ));
    }
    if v4.is_link_local() {
        return Err(SsrfRejection::new(
            SsrfBlockKind::AlwaysBlocked,
            "link-local or cloud metadata address (169.254.0.0/16)",
        ));
    }
    if v4.is_multicast() {
        return Err(SsrfRejection::new(
            SsrfBlockKind::AlwaysBlocked,
            "multicast address (224.0.0.0/4)",
        ));
    }
    if v4.is_broadcast() {
        return Err(SsrfRejection::new(
            SsrfBlockKind::AlwaysBlocked,
            "broadcast address (255.255.255.255)",
        ));
    }
    if octets[0] >= 240 {
        return Err(SsrfRejection::new(
            SsrfBlockKind::AlwaysBlocked,
            "reserved address (240.0.0.0/4)",
        ));
    }
    if octets[0] == 192 && octets[1] == 0 && octets[2] == 0 {
        return Err(SsrfRejection::new(
            SsrfBlockKind::AlwaysBlocked,
            "IETF protocol assignment address (192.0.0.0/24)",
        ));
    }
    if octets[0] == 198 && (octets[1] == 18 || octets[1] == 19) {
        return Err(SsrfRejection::new(
            SsrfBlockKind::AlwaysBlocked,
            "benchmarking address (198.18.0.0/15)",
        ));
    }
    if v4.is_documentation() {
        return Err(SsrfRejection::new(
            SsrfBlockKind::AlwaysBlocked,
            "documentation address (TEST-NET)",
        ));
    }
    if v4.is_private() {
        if policy.allow_private_networks {
            return Ok(());
        }
        return Err(SsrfRejection::new(
            SsrfBlockKind::PrivateNetwork,
            "private RFC 1918 network address",
        ));
    }
    // RFC 6598 Shared Address Space / CGNAT: 100.64.0.0/10
    if octets[0] == 100 && (octets[1] & 0b1100_0000) == 64 {
        if policy.allow_private_networks {
            return Ok(());
        }
        return Err(SsrfRejection::new(
            SsrfBlockKind::PrivateNetwork,
            "shared CGNAT network address (100.64.0.0/10)",
        ));
    }
    Ok(())
}

fn validate_ipv6(v6: Ipv6Addr, policy: ProbePolicy) -> std::result::Result<(), SsrfRejection> {
    let segments = v6.segments();
    if v6.is_unspecified() {
        return Err(SsrfRejection::new(
            SsrfBlockKind::AlwaysBlocked,
            "unspecified IPv6 address (::)",
        ));
    }
    if v6.is_loopback() {
        if policy.allow_loopback {
            return Ok(());
        }
        return Err(SsrfRejection::new(
            SsrfBlockKind::Loopback,
            "loopback IPv6 address (::1)",
        ));
    }
    // AWS EC2 IPv6 IMDS endpoint: fd00:ec2::254 (unconditionally blocked even if ULA is allowed)
    if segments == [0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x0254] {
        return Err(SsrfRejection::new(
            SsrfBlockKind::AlwaysBlocked,
            "cloud metadata IPv6 address (fd00:ec2::254)",
        ));
    }
    // Link-local fe80::/10
    if (segments[0] & 0xffc0) == 0xfe80 {
        return Err(SsrfRejection::new(
            SsrfBlockKind::AlwaysBlocked,
            "link-local IPv6 address (fe80::/10)",
        ));
    }
    // Deprecated site-local fec0::/10
    if (segments[0] & 0xffc0) == 0xfec0 {
        return Err(SsrfRejection::new(
            SsrfBlockKind::AlwaysBlocked,
            "site-local IPv6 address (fec0::/10)",
        ));
    }
    if v6.is_multicast() {
        return Err(SsrfRejection::new(
            SsrfBlockKind::AlwaysBlocked,
            "multicast IPv6 address (ff00::/8)",
        ));
    }
    // NAT64 well-known prefix 64:ff9b::/96 (RFC 6052) and local-use 64:ff9b:1::/48 (RFC 8215)
    if segments[0] == 0x0064
        && segments[1] == 0xff9b
        && ((segments[2] == 0 && segments[3] == 0 && segments[4] == 0 && segments[5] == 0)
            || segments[2] == 0x0001)
    {
        return Err(SsrfRejection::new(
            SsrfBlockKind::AlwaysBlocked,
            "NAT64 translated IPv6 address (64:ff9b::/96 or 64:ff9b:1::/48)",
        ));
    }
    // IPv4-translated addresses ::ffff:0:0:0/96 (RFC 2765)
    if segments[0] == 0
        && segments[1] == 0
        && segments[2] == 0
        && segments[3] == 0
        && segments[4] == 0xffff
        && segments[5] == 0
    {
        return Err(SsrfRejection::new(
            SsrfBlockKind::AlwaysBlocked,
            "IPv4-translated IPv6 address (::ffff:0:0:0/96)",
        ));
    }
    // Discard-only prefix 100::/64 (RFC 6666)
    if segments[0] == 0x0100 && segments[1] == 0 && segments[2] == 0 && segments[3] == 0 {
        return Err(SsrfRejection::new(
            SsrfBlockKind::AlwaysBlocked,
            "discard-only IPv6 address (100::/64)",
        ));
    }
    // Teredo 2001::/32 (RFC 4380) and 6to4 2002::/16 (RFC 3056) tunneling prefixes
    if (segments[0] == 0x2001 && segments[1] == 0x0000) || segments[0] == 0x2002 {
        return Err(SsrfRejection::new(
            SsrfBlockKind::AlwaysBlocked,
            "IPv6 tunneling prefix (Teredo/6to4)",
        ));
    }
    // Documentation prefix 2001:db8::/32 (RFC 3849)
    if segments[0] == 0x2001 && segments[1] == 0x0db8 {
        return Err(SsrfRejection::new(
            SsrfBlockKind::AlwaysBlocked,
            "documentation IPv6 address (2001:db8::/32)",
        ));
    }
    // Unique Local Address fc00::/7
    if (segments[0] & 0xfe00) == 0xfc00 {
        if policy.allow_private_networks {
            return Ok(());
        }
        return Err(SsrfRejection::new(
            SsrfBlockKind::PrivateNetwork,
            "unique-local IPv6 address (fc00::/7)",
        ));
    }
    Ok(())
}

/// Validate a probe target hostname or literal IP string against [`ProbePolicy`].
///
/// Rejects scoped IPv6 zone identifiers, empty hostnames, cloud metadata hostnames
/// (`metadata.google.internal`, `metadata.goog`), `localhost` (unless `policy.allow_loopback`),
/// and literal IPs disallowed by [`validate_probe_ip`].
pub fn validate_probe_hostname(
    host: &str,
    policy: ProbePolicy,
) -> std::result::Result<(), &'static str> {
    validate_probe_hostname_classified(host, policy).map_err(|r| r.reason)
}

/// Return `true` when `part` is a numeric IPv4 component in decimal, octal (`0...`), or
/// hexadecimal (`0x...`, including bare `"0x"` per WHATWG URL §3.5.3).
fn is_numeric_ipv4_part(part: &str) -> bool {
    if part.is_empty() {
        return false;
    }
    if let Some(hex) = part.strip_prefix("0x") {
        return hex.bytes().all(|b| b.is_ascii_hexdigit());
    }
    part.bytes().all(|b| b.is_ascii_digit())
}

/// Detect non-canonical IPv4 literal forms (hexadecimal, octal, decimal integer, leading-zero
/// dotted quads, and 1-to-3-part dotted shorthand such as `127.1`, `0x7f000001`, `0177.0.0.1`,
/// `2130706433`, `0xa9fea9fe`, and `2852039166`).
///
/// Assumes canonical dotted-quad IPv4 (`normalized.parse::<IpAddr>()`) has already been checked.
/// Valid DNS hostnames containing numeric labels (for example `db.1234.example.com` or
/// `host.123abc`) return `false` because at least one label is not purely numeric / `0x` hex.
fn is_non_canonical_ipv4_literal(normalized: &str) -> bool {
    let mut count = 0usize;
    for part in normalized.split('.') {
        count += 1;
        if count > 4 || !is_numeric_ipv4_part(part) {
            return false;
        }
    }
    count > 0
}

/// Validate a probe target hostname or literal IP string against [`ProbePolicy`], returning a
/// classified [`SsrfRejection`] when blocked.
pub fn validate_probe_hostname_classified(
    host: &str,
    policy: ProbePolicy,
) -> std::result::Result<(), SsrfRejection> {
    let trimmed = host.trim();
    if trimmed.contains('%') {
        return Err(SsrfRejection::new(
            SsrfBlockKind::AlwaysBlocked,
            "scoped IPv6 zone identifier is not permitted",
        ));
    }
    let unbracketed = trimmed
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(trimmed);
    let normalized = unbracketed.trim_end_matches('.').to_ascii_lowercase();
    if normalized.is_empty() {
        return Err(SsrfRejection::new(
            SsrfBlockKind::AlwaysBlocked,
            "empty target hostname",
        ));
    }
    if normalized == "metadata.google.internal"
        || normalized.ends_with(".metadata.google.internal")
        || normalized == "metadata.goog"
        || normalized.ends_with(".metadata.goog")
    {
        return Err(SsrfRejection::new(
            SsrfBlockKind::AlwaysBlocked,
            "cloud metadata hostname",
        ));
    }
    if !policy.allow_loopback && (normalized == "localhost" || normalized.ends_with(".localhost")) {
        return Err(SsrfRejection::new(
            SsrfBlockKind::Loopback,
            "loopback hostname (localhost)",
        ));
    }
    if let Ok(ip) = normalized.parse::<IpAddr>() {
        validate_probe_ip_classified(ip, policy)?;
        return Ok(());
    }
    if normalized.contains(':') {
        return Err(SsrfRejection::new(
            SsrfBlockKind::AlwaysBlocked,
            "malformed or non-canonical IPv6 literal is not permitted",
        ));
    }
    if is_non_canonical_ipv4_literal(&normalized) {
        return Err(SsrfRejection::new(
            SsrfBlockKind::AlwaysBlocked,
            "non-canonical IPv4 literal is not permitted",
        ));
    }
    Ok(())
}

/// Validate a database or sink target host reached over an authenticated SSH bastion tunnel and
/// return its canonical [`IpAddr`].
///
/// Unlike direct probes (where the worker resolves DNS locally and validates every returned
/// address), SSH `direct-tcpip` forwarding delegates hostname resolution to the remote bastion.
/// Requiring a canonical IP literal validated against [`ProbePolicy::for_tunneled_target`]
/// prevents bastion-side DNS resolution and non-canonical IPv4 literals from reaching loopback or
/// cloud metadata services.
pub fn validate_tunneled_target_host_classified(
    host: &str,
    policy: ProbePolicy,
) -> std::result::Result<IpAddr, SsrfRejection> {
    let tunneled_policy = policy.for_tunneled_target();
    validate_probe_hostname_classified(host, tunneled_policy)?;

    let trimmed = host.trim();
    let unbracketed = trimmed
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(trimmed);
    let Ok(ip) = unbracketed.parse::<IpAddr>() else {
        return Err(SsrfRejection::new(
            SsrfBlockKind::AlwaysBlocked,
            "SSH-tunneled targets must be canonical IPv4 or IPv6 literals (bastion-side DNS resolution is not permitted)",
        ));
    };
    validate_probe_ip_classified(ip, tunneled_policy)?;
    Ok(ip)
}

fn parse_optional_port(
    val: Option<&serde_json::Value>,
    default_port: u16,
) -> std::result::Result<u16, String> {
    let Some(v) = val else {
        return Ok(default_port);
    };
    if v.is_null() {
        return Ok(default_port);
    }
    if let Some(n) = v.as_u64() {
        return u16::try_from(n)
            .ok()
            .filter(|&p| p > 0)
            .ok_or_else(|| "Port must be an integer between 1 and 65535".to_owned());
    }
    if let Some(s) = v.as_str() {
        let trimmed = s.trim();
        if trimmed.is_empty() {
            return Ok(default_port);
        }
        return trimmed
            .parse::<u16>()
            .ok()
            .filter(|&p| p > 0)
            .ok_or_else(|| "Port must be an integer between 1 and 65535".to_owned());
    }
    Err("Port must be an integer between 1 and 65535".to_owned())
}

/// Parse an `http://` or `https://` URL into `(host, port)`, rejecting embedded credentials.
#[must_use]
pub fn parse_http_host_port(url: &str) -> Option<(String, u16)> {
    let trimmed = url.trim();
    let (default_port, rest) = if let Some(r) = trimmed.strip_prefix("http://") {
        (80u16, r)
    } else {
        let r = trimmed.strip_prefix("https://")?;
        (443u16, r)
    };
    let authority = rest.split(['/', '?', '#']).next()?;
    if authority.is_empty() || authority.contains('@') {
        return None;
    }
    // IPv6 bracket notation: [::1]:8123 or [::1]
    if let Some(ipv6_rest) = authority.strip_prefix('[') {
        let (host, after_bracket) = ipv6_rest.split_once(']')?;
        if host.is_empty() {
            return None;
        }
        let port = if after_bracket.is_empty() {
            default_port
        } else {
            let port_str = after_bracket.strip_prefix(':')?;
            port_str.parse::<u16>().ok().filter(|&p| p > 0)?
        };
        return Some((host.to_owned(), port));
    }
    if let Some((host, port_str)) = authority.rsplit_once(':') {
        if host.is_empty() {
            return None;
        }
        let port = port_str.parse::<u16>().ok().filter(|&p| p > 0)?;
        Some((host.to_owned(), port))
    } else {
        Some((authority.to_owned(), default_port))
    }
}

fn parse_uri_probe_target(uri: &str) -> Option<ProbeTarget> {
    let (host, port) = parse_http_host_port(uri)?;
    Some(ProbeTarget {
        label: format!("{host}:{port}"),
        host,
    })
}

fn elapsed_ms(started: Instant) -> u64 {
    u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX)
}

/// Aggregate ordered probe steps into a [`ConnectionTestResponse`].
///
/// `ok` is `true` strictly when `steps` is non-empty and every step has [`ProbeStepStatus::Pass`].
/// Any [`ProbeStepStatus::Warning`] or [`ProbeStepStatus::Skipped`] step yields
/// `status == ProbeStepStatus::Warning` (`Partial check`) and `ok == false`.
#[must_use]
pub fn finalize_response_with_meta(
    steps: Vec<ProbeStepResult>,
    total_latency_ms: u64,
    job_id: Option<Uuid>,
    worker_id: Option<String>,
) -> ConnectionTestResponse {
    let mut status = if steps.is_empty() {
        ProbeStepStatus::Warning
    } else {
        ProbeStepStatus::Pass
    };
    for step in &steps {
        match step.status {
            ProbeStepStatus::Fatal => {
                status = ProbeStepStatus::Fatal;
                break;
            }
            ProbeStepStatus::Warning | ProbeStepStatus::Skipped => {
                status = ProbeStepStatus::Warning;
            }
            ProbeStepStatus::Pass => {}
        }
    }
    ConnectionTestResponse {
        ok: status == ProbeStepStatus::Pass,
        status,
        total_latency_ms,
        steps,
        job_id,
        worker_id,
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::models::DEFAULT_WORKSPACE_ID;
    use crate::store_memory::InMemoryStore;

    #[tokio::test]
    async fn preflight_connection_probe_preserves_worker_discovery_step() {
        let store = InMemoryStore::new();

        // PostgreSQL -> Worker discovery warning
        let pg_req = TestConnectionRequest {
            name: None,
            kind: "postgres".to_owned(),
            config: json!({
                "host": "pg.synthetic.example",
                "port": 5432,
                "database": "claims"
            }),
            secret_id: None,
            ssh_tunnel_secret_id: None,
            worker_zone: None,
        };
        let pg_pre = preflight_connection_probe_for_user(
            &store,
            &pg_req,
            ProbePolicy::strict(),
            DEFAULT_WORKSPACE_ID,
            false,
        )
        .await;
        assert!(!pg_pre.has_fatal);
        let pg_disc = pg_pre
            .steps
            .iter()
            .find(|s| s.name == "Worker discovery")
            .expect("postgres preflight must include Worker discovery step");
        assert_eq!(pg_disc.status, ProbeStepStatus::Warning);
        assert!(pg_disc.message.contains("PostgreSQL"));

        // Cloud mssql-bak -> Worker discovery warning
        let cloud_req = TestConnectionRequest {
            name: None,
            kind: "mssql-bak".to_owned(),
            config: json!({ "uri": "s3://synthetic-backups/sample.bak" }),
            secret_id: None,
            ssh_tunnel_secret_id: None,
            worker_zone: None,
        };
        let cloud_pre = preflight_connection_probe_for_user(
            &store,
            &cloud_req,
            ProbePolicy::strict(),
            DEFAULT_WORKSPACE_ID,
            false,
        )
        .await;
        assert!(!cloud_pre.has_fatal);
        let cloud_disc = cloud_pre
            .steps
            .iter()
            .find(|s| s.name == "Worker discovery")
            .expect("cloud mssql-bak preflight must include Worker discovery step");
        assert_eq!(cloud_disc.status, ProbeStepStatus::Warning);
        assert!(cloud_disc.message.contains("cloud object-store"));

        // Local mssql-bak -> Worker discovery pass
        let local_req = TestConnectionRequest {
            name: None,
            kind: "mssql-bak".to_owned(),
            config: json!({ "uri": "sample.bak" }),
            secret_id: None,
            ssh_tunnel_secret_id: None,
            worker_zone: None,
        };
        let local_pre = preflight_connection_probe_for_user(
            &store,
            &local_req,
            ProbePolicy::strict(),
            DEFAULT_WORKSPACE_ID,
            false,
        )
        .await;
        assert!(!local_pre.has_fatal);
        let local_disc = local_pre
            .steps
            .iter()
            .find(|s| s.name == "Worker discovery")
            .expect("local mssql-bak preflight must include Worker discovery step");
        assert_eq!(local_disc.status, ProbeStepStatus::Pass);
        assert!(local_disc.message.contains("local .bak"));
    }

    #[test]
    fn partial_leased_timeout_response_preserves_lease_owner_and_intermediate_steps() {
        use crate::models::ProbeJobStatus;
        use jiff::Timestamp;

        let job_id = Uuid::new_v4();
        let intermediate_steps = vec![
            ProbeStepResult {
                name: "Configuration".to_owned(),
                status: ProbeStepStatus::Pass,
                message: "Verified".to_owned(),
                hint: None,
                latency_ms: Some(0),
            },
            ProbeStepResult {
                name: "Worker discovery".to_owned(),
                status: ProbeStepStatus::Warning,
                message: "Local .bak only".to_owned(),
                hint: None,
                latency_ms: Some(0),
            },
            ProbeStepResult {
                name: "TLS & Credentials".to_owned(),
                status: ProbeStepStatus::Pass,
                message: "TLS 1.3 handshake succeeded".to_owned(),
                hint: None,
                latency_ms: Some(1200),
            },
        ];
        let job = ProbeJob {
            id: job_id,
            workspace_id: crate::models::DEFAULT_WORKSPACE_ID,
            target_kind: ProbeJobTargetKind::Connection,
            target_id: None,
            connector_kind: "postgres".to_owned(),
            status: ProbeJobStatus::Leased,
            requested_by: None,
            lease_owner: Some("worker-local-1".to_owned()),
            lease_expires_at: None,
            steps: intermediate_steps.clone(),
            result: None,
            error_detail: None,
            created_at: Timestamp::now(),
            started_at: Some(Timestamp::now()),
            finished_at: None,
            worker_zone: None,
        };

        let resp = partial_leased_timeout_response_for_target(
            job,
            vec![],
            ProbeJobTargetKind::Connection,
            false,
            Instant::now(),
        );

        assert!(!resp.ok);
        assert_eq!(resp.status, ProbeStepStatus::Warning);
        assert_eq!(resp.job_id, Some(job_id));
        assert_eq!(resp.worker_id.as_deref(), Some("worker-local-1"));
        // Must not duplicate TLS & Credentials since worker already reported it.
        assert_eq!(
            resp.steps
                .iter()
                .filter(|s| s.name == "TLS & Credentials")
                .count(),
            1
        );
        let verification = resp
            .steps
            .iter()
            .find(|s| s.name == "Worker verification")
            .expect("Worker verification step");
        assert!(verification.message.contains("worker-local-1"));
        assert!(!verification.message.contains("no active worker"));
        let read_access = resp
            .steps
            .iter()
            .find(|s| s.name == "Read Access")
            .expect("Read Access placeholder");
        assert_eq!(read_access.status, ProbeStepStatus::Skipped);
        assert!(read_access.message.contains("worker-local-1"));
    }

    #[tokio::test]
    async fn check_secret_reference_uses_direct_metadata_lookup_and_preserves_messages() {
        use crate::auth::AuthUser;
        use crate::models::{CreateSecretRequest, Role};
        use crate::store::{MetadataStore, NewUser};
        use crate::store_memory::InMemoryStore;

        let store = InMemoryStore::new();
        let profile = store
            .create_user(NewUser {
                username: "probe-ref-admin".to_owned(),
                display_name: "Probe Ref Admin".to_owned(),
                password_hash: "not-used".to_owned(),
                roles: vec![Role::Admin],
            })
            .await
            .expect("create user");
        let admin = AuthUser::interactive(profile);

        let cred_secret = store
            .create_secret(
                &admin,
                CreateSecretRequest {
                    storage_backend: crate::models::SecretStorageBackend::InternalEnvelope,
                    external_ref: None,
                    name: "pg-cred-secret".to_owned(),
                    purpose: "connection_auth".to_owned(),
                    kek_id: Some("default".to_owned()),
                    ciphertext_hex: Some("deadbeef".to_owned()),
                    wrapped_dek_hex: Some("cafebabe".to_owned()),
                    pqc_encrypted_secret: None,
                },
            )
            .await
            .expect("create credential secret");
        let tok_secret = store
            .create_secret(
                &admin,
                CreateSecretRequest {
                    storage_backend: crate::models::SecretStorageBackend::InternalEnvelope,
                    external_ref: None,
                    name: "tok-non-cred".to_owned(),
                    purpose: "tokenization".to_owned(),
                    kek_id: Some("default".to_owned()),
                    ciphertext_hex: None,
                    wrapped_dek_hex: None,
                    pqc_encrypted_secret: None,
                },
            )
            .await
            .expect("create tokenization secret");

        let ssh_secret = store
            .create_secret(
                &admin,
                CreateSecretRequest {
                    storage_backend: crate::models::SecretStorageBackend::InternalEnvelope,
                    external_ref: None,
                    name: "bastion-ssh-secret".to_owned(),
                    purpose: "ssh_tunnel_credential".to_owned(),
                    kek_id: Some("default".to_owned()),
                    ciphertext_hex: Some("deadbeef".to_owned()),
                    wrapped_dek_hex: Some("cafebabe".to_owned()),
                    pqc_encrypted_secret: None,
                },
            )
            .await
            .expect("create ssh tunnel secret");
        let tls_secret = store
            .create_secret(
                &admin,
                CreateSecretRequest {
                    storage_backend: crate::models::SecretStorageBackend::InternalEnvelope,
                    external_ref: None,
                    name: "pg-mtls-client-secret".to_owned(),
                    purpose: "tls_client_cert".to_owned(),
                    kek_id: Some("default".to_owned()),
                    ciphertext_hex: Some("deadbeef".to_owned()),
                    wrapped_dek_hex: Some("cafebabe".to_owned()),
                    pqc_encrypted_secret: None,
                },
            )
            .await
            .expect("create tls client cert secret");

        let cred_check = SecretReferenceCheck::Credential {
            target_kind: ProbeJobTargetKind::Connection,
            kind: "postgres",
        };

        // Credential: None -> Warning
        let none_res = check_secret_reference(&store, None, cred_check, DEFAULT_WORKSPACE_ID, true)
            .await
            .expect("credential warning step");
        assert_eq!(none_res.name, "Secret reference");
        assert_eq!(none_res.status, ProbeStepStatus::Warning);
        assert_eq!(none_res.message, "No Secret Key attached for `postgres`");

        // Credential: Unknown UUID -> Fatal missing message
        let missing_res = check_secret_reference(
            &store,
            Some(Uuid::new_v4()),
            cred_check,
            DEFAULT_WORKSPACE_ID,
            true,
        )
        .await
        .expect("credential missing step");
        assert_eq!(missing_res.name, "Secret reference");
        assert_eq!(missing_res.status, ProbeStepStatus::Fatal);
        assert_eq!(
            missing_res.message,
            "Secret reference was not found in Keys"
        );

        // Credential: Wrong purpose with can_read_keys = true -> Fatal with name/version/purpose
        let wrong_admin = check_secret_reference(
            &store,
            Some(tok_secret.id),
            cred_check,
            DEFAULT_WORKSPACE_ID,
            true,
        )
        .await
        .expect("credential wrong purpose admin step");
        assert_eq!(wrong_admin.name, "Secret reference");
        assert_eq!(wrong_admin.status, ProbeStepStatus::Fatal);
        assert!(wrong_admin.message.contains("tok-non-cred"));
        assert!(wrong_admin.message.contains("v1"));
        assert!(wrong_admin.message.contains("tokenization"));

        // Credential: Wrong purpose with can_read_keys = false -> Fatal redacted
        let wrong_redacted = check_secret_reference(
            &store,
            Some(tok_secret.id),
            cred_check,
            DEFAULT_WORKSPACE_ID,
            false,
        )
        .await
        .expect("credential wrong purpose redacted step");
        assert_eq!(wrong_redacted.name, "Secret reference");
        assert_eq!(wrong_redacted.status, ProbeStepStatus::Fatal);
        assert!(!wrong_redacted.message.contains("tok-non-cred"));
        assert!(!wrong_redacted.message.contains("v1"));
        assert!(!wrong_redacted.message.contains("tokenization"));
        assert!(
            wrong_redacted
                .message
                .starts_with("Referenced secret is not permitted for `postgres` credentials")
        );

        // Credential: Valid purpose with can_read_keys = true -> Pass with name/version
        let ok_admin = check_secret_reference(
            &store,
            Some(cred_secret.id),
            cred_check,
            DEFAULT_WORKSPACE_ID,
            true,
        )
        .await
        .expect("credential pass admin step");
        assert_eq!(ok_admin.name, "Secret reference");
        assert_eq!(ok_admin.status, ProbeStepStatus::Pass);
        assert_eq!(
            ok_admin.message,
            "Envelope-encrypted key `pg-cred-secret` (v1) verified"
        );

        // Credential: Valid purpose with can_read_keys = false -> Pass redacted
        let ok_redacted = check_secret_reference(
            &store,
            Some(cred_secret.id),
            cred_check,
            DEFAULT_WORKSPACE_ID,
            false,
        )
        .await
        .expect("credential pass redacted step");
        assert_eq!(ok_redacted.name, "Secret reference");
        assert_eq!(ok_redacted.status, ProbeStepStatus::Pass);
        assert!(!ok_redacted.message.contains("pg-cred-secret"));
        assert!(!ok_redacted.message.contains("v1"));
        assert_eq!(
            ok_redacted.message,
            "Envelope-encrypted credential key verified"
        );

        // SSH Tunnel: None -> Fatal
        let ssh_none = check_secret_reference(
            &store,
            None,
            SecretReferenceCheck::SshTunnel,
            DEFAULT_WORKSPACE_ID,
            true,
        )
        .await
        .expect("ssh missing id step");
        assert_eq!(ssh_none.name, "SSH Tunnel");
        assert_eq!(ssh_none.status, ProbeStepStatus::Fatal);
        assert_eq!(
            ssh_none.message,
            "SSH tunneling requires an envelope-encrypted SSH Tunnel Secret (`ssh_tunnel_credential`)"
        );

        // SSH Tunnel: Unknown UUID -> Fatal missing message
        let ssh_missing = check_secret_reference(
            &store,
            Some(Uuid::new_v4()),
            SecretReferenceCheck::SshTunnel,
            DEFAULT_WORKSPACE_ID,
            true,
        )
        .await
        .expect("ssh missing secret step");
        assert_eq!(ssh_missing.name, "SSH Tunnel");
        assert_eq!(ssh_missing.status, ProbeStepStatus::Fatal);
        assert_eq!(
            ssh_missing.message,
            "SSH tunnel secret reference was not found in Keys"
        );

        // SSH Tunnel: Wrong purpose with can_read_keys = true -> Fatal with name/version/purpose
        let ssh_wrong_admin = check_secret_reference(
            &store,
            Some(tok_secret.id),
            SecretReferenceCheck::SshTunnel,
            DEFAULT_WORKSPACE_ID,
            true,
        )
        .await
        .expect("ssh wrong purpose admin step");
        assert_eq!(ssh_wrong_admin.name, "SSH Tunnel");
        assert_eq!(ssh_wrong_admin.status, ProbeStepStatus::Fatal);
        assert_eq!(
            ssh_wrong_admin.message,
            "SSH tunnel secret `tok-non-cred` (v1) has purpose `tokenization` which is not permitted; expected `ssh_tunnel_credential`"
        );

        // SSH Tunnel: Wrong purpose with can_read_keys = false -> Fatal redacted
        let ssh_wrong_redacted = check_secret_reference(
            &store,
            Some(tok_secret.id),
            SecretReferenceCheck::SshTunnel,
            DEFAULT_WORKSPACE_ID,
            false,
        )
        .await
        .expect("ssh wrong purpose redacted step");
        assert_eq!(ssh_wrong_redacted.name, "SSH Tunnel");
        assert_eq!(ssh_wrong_redacted.status, ProbeStepStatus::Fatal);
        assert!(!ssh_wrong_redacted.message.contains("tok-non-cred"));
        assert!(!ssh_wrong_redacted.message.contains("v1"));
        assert!(!ssh_wrong_redacted.message.contains("tokenization"));
        assert_eq!(
            ssh_wrong_redacted.message,
            "Referenced SSH tunnel secret is not permitted; expected purpose `ssh_tunnel_credential`"
        );

        // SSH Tunnel: Valid purpose with can_read_keys = true/false -> None (no pass step)
        assert!(
            check_secret_reference(
                &store,
                Some(ssh_secret.id),
                SecretReferenceCheck::SshTunnel,
                DEFAULT_WORKSPACE_ID,
                true,
            )
            .await
            .is_none()
        );
        assert!(
            check_secret_reference(
                &store,
                Some(ssh_secret.id),
                SecretReferenceCheck::SshTunnel,
                DEFAULT_WORKSPACE_ID,
                false,
            )
            .await
            .is_none()
        );

        // TLS Client Certificate: None -> None (skipped)
        assert!(
            check_secret_reference(
                &store,
                None,
                SecretReferenceCheck::TlsClientCert,
                DEFAULT_WORKSPACE_ID,
                true
            )
            .await
            .is_none()
        );

        // TLS Client Certificate: Unknown UUID -> Fatal missing message
        let tls_missing = check_secret_reference(
            &store,
            Some(Uuid::new_v4()),
            SecretReferenceCheck::TlsClientCert,
            DEFAULT_WORKSPACE_ID,
            true,
        )
        .await
        .expect("tls missing secret step");
        assert_eq!(tls_missing.name, "TLS Client Certificate");
        assert_eq!(tls_missing.status, ProbeStepStatus::Fatal);
        assert_eq!(
            tls_missing.message,
            "mTLS client certificate secret reference was not found in Keys"
        );

        // TLS Client Certificate: Wrong purpose with can_read_keys = true -> Fatal with name/version/purpose
        let tls_wrong_admin = check_secret_reference(
            &store,
            Some(tok_secret.id),
            SecretReferenceCheck::TlsClientCert,
            DEFAULT_WORKSPACE_ID,
            true,
        )
        .await
        .expect("tls wrong purpose admin step");
        assert_eq!(tls_wrong_admin.name, "TLS Client Certificate");
        assert_eq!(tls_wrong_admin.status, ProbeStepStatus::Fatal);
        assert_eq!(
            tls_wrong_admin.message,
            "mTLS secret `tok-non-cred` (v1) has purpose `tokenization` which is not permitted for TLS client authentication; expected `tls_client_cert`"
        );

        // TLS Client Certificate: Wrong purpose with can_read_keys = false -> Fatal redacted
        let tls_wrong_redacted = check_secret_reference(
            &store,
            Some(tok_secret.id),
            SecretReferenceCheck::TlsClientCert,
            DEFAULT_WORKSPACE_ID,
            false,
        )
        .await
        .expect("tls wrong purpose redacted step");
        assert_eq!(tls_wrong_redacted.name, "TLS Client Certificate");
        assert_eq!(tls_wrong_redacted.status, ProbeStepStatus::Fatal);
        assert!(!tls_wrong_redacted.message.contains("tok-non-cred"));
        assert!(!tls_wrong_redacted.message.contains("v1"));
        assert!(!tls_wrong_redacted.message.contains("tokenization"));
        assert_eq!(
            tls_wrong_redacted.message,
            "Referenced mTLS secret does not have purpose `tls_client_cert`"
        );

        // TLS Client Certificate: Valid purpose with can_read_keys = true -> Pass with name/version
        let tls_ok_admin = check_secret_reference(
            &store,
            Some(tls_secret.id),
            SecretReferenceCheck::TlsClientCert,
            DEFAULT_WORKSPACE_ID,
            true,
        )
        .await
        .expect("tls pass admin step");
        assert_eq!(tls_ok_admin.name, "TLS Client Certificate");
        assert_eq!(tls_ok_admin.status, ProbeStepStatus::Pass);
        assert_eq!(
            tls_ok_admin.message,
            "Envelope-encrypted mTLS secret `pg-mtls-client-secret` (v1) verified"
        );

        // TLS Client Certificate: Valid purpose with can_read_keys = false -> Pass redacted
        let tls_ok_redacted = check_secret_reference(
            &store,
            Some(tls_secret.id),
            SecretReferenceCheck::TlsClientCert,
            DEFAULT_WORKSPACE_ID,
            false,
        )
        .await
        .expect("tls pass redacted step");
        assert_eq!(tls_ok_redacted.name, "TLS Client Certificate");
        assert_eq!(tls_ok_redacted.status, ProbeStepStatus::Pass);
        assert!(!tls_ok_redacted.message.contains("pg-mtls-client-secret"));
        assert!(!tls_ok_redacted.message.contains("v1"));
        assert_eq!(
            tls_ok_redacted.message,
            "Envelope-encrypted mTLS client certificate secret verified"
        );
    }

    #[tokio::test]
    async fn preflight_sink_probe_for_user_rejects_ssrf_targets() {
        let store = InMemoryStore::new();
        let req = TestSinkRequest {
            name: None,
            kind: "iceberg".to_owned(),
            object_store_url: Some("s3://synthetic-warehouse/iceberg/".to_owned()),
            config: json!({
                "namespace": "claims",
                "catalog_url": "http://127.0.0.1:8181"
            }),
            secret_id: None,
            ssh_tunnel_secret_id: None,
            worker_zone: None,
        };

        let outcome = preflight_sink_probe_for_user(
            &store,
            &req,
            ProbePolicy::strict(),
            DEFAULT_WORKSPACE_ID,
            false,
        )
        .await;
        assert!(outcome.has_fatal);
        assert_eq!(outcome.steps.len(), 3);
        assert_eq!(outcome.steps[0].name, "Configuration");
        assert_eq!(outcome.steps[0].status, ProbeStepStatus::Pass);
        assert_eq!(outcome.steps[1].name, "Secret reference");
        assert_eq!(outcome.steps[1].status, ProbeStepStatus::Warning);
        assert_eq!(outcome.steps[2].name, "TLS & Credentials");
        assert_eq!(outcome.steps[2].status, ProbeStepStatus::Fatal);
        assert!(
            outcome.steps[2]
                .message
                .contains("Target `127.0.0.1:8181` is blocked by SSRF policy")
        );
        assert_eq!(outcome.steps[2].latency_ms, Some(0));
    }

    #[tokio::test]
    async fn preflight_skips_ssrf_check_when_configuration_is_fatal() {
        let store = InMemoryStore::new();

        // Sink with fatal config (missing database) and loopback URL must not run SSRF step.
        let sink_req = TestSinkRequest {
            name: None,
            kind: "clickhouse".to_owned(),
            object_store_url: None,
            config: json!({
                "endpoint": "http://127.0.0.1:8123",
                "database": ""
            }),
            secret_id: None,
            ssh_tunnel_secret_id: None,
            worker_zone: None,
        };
        let sink_outcome = preflight_sink_probe_for_user(
            &store,
            &sink_req,
            ProbePolicy::strict(),
            DEFAULT_WORKSPACE_ID,
            false,
        )
        .await;
        assert!(sink_outcome.has_fatal);
        assert_eq!(sink_outcome.steps[0].name, "Configuration");
        assert_eq!(sink_outcome.steps[0].status, ProbeStepStatus::Fatal);
        assert!(
            !sink_outcome
                .steps
                .iter()
                .any(|s| s.name == "TLS & Credentials"),
            "SSRF step must be skipped when configuration is fatal"
        );

        // Connection with fatal config (missing uri) and loopback endpoint must not run SSRF step.
        let conn_req = TestConnectionRequest {
            name: None,
            kind: "mssql-bak".to_owned(),
            config: json!({
                "uri": "",
                "endpoint": "http://127.0.0.1:9000"
            }),
            secret_id: None,
            ssh_tunnel_secret_id: None,
            worker_zone: None,
        };
        let conn_outcome = preflight_connection_probe_for_user(
            &store,
            &conn_req,
            ProbePolicy::strict(),
            DEFAULT_WORKSPACE_ID,
            false,
        )
        .await;
        assert!(conn_outcome.has_fatal);
        assert_eq!(conn_outcome.steps[0].name, "Configuration");
        assert_eq!(conn_outcome.steps[0].status, ProbeStepStatus::Fatal);
        assert!(
            !conn_outcome
                .steps
                .iter()
                .any(|s| s.name == "TLS & Credentials"),
            "SSRF step must be skipped when configuration is fatal"
        );
    }

    #[tokio::test]
    async fn optional_http_url_alias_precedence_and_short_circuit_are_preserved() {
        let store = InMemoryStore::new();

        // mssql-bak: primary `endpoint` takes precedence over `endpoint_url`.
        let conn_primary = TestConnectionRequest {
            name: None,
            kind: "mssql-bak".to_owned(),
            config: json!({
                "uri": "s3://synthetic-backups/sample.bak",
                "endpoint": "http://127.0.0.1:9000",
                "endpoint_url": "https://s3.synthetic.example:9000"
            }),
            secret_id: None,
            ssh_tunnel_secret_id: None,
            worker_zone: None,
        };
        let res = preflight_connection_probe_for_user(
            &store,
            &conn_primary,
            ProbePolicy::strict(),
            DEFAULT_WORKSPACE_ID,
            false,
        )
        .await;
        assert!(res.has_fatal);
        assert!(
            res.steps
                .iter()
                .any(|s| s.name == "TLS & Credentials" && s.message.contains("127.0.0.1:9000"))
        );

        // mssql-bak: empty primary `endpoint` does not fall through to `endpoint_url`.
        let conn_empty_primary = TestConnectionRequest {
            name: None,
            kind: "mssql-bak".to_owned(),
            config: json!({
                "uri": "s3://synthetic-backups/sample.bak",
                "endpoint": "   ",
                "endpoint_url": "http://127.0.0.1:9000"
            }),
            secret_id: None,
            ssh_tunnel_secret_id: None,
            worker_zone: None,
        };
        let res = preflight_connection_probe_for_user(
            &store,
            &conn_empty_primary,
            ProbePolicy::strict(),
            DEFAULT_WORKSPACE_ID,
            false,
        )
        .await;
        assert!(!res.has_fatal);

        // mssql-bak: `endpoint_url` alias is used when `endpoint` is absent.
        let conn_alias = TestConnectionRequest {
            name: None,
            kind: "mssql-bak".to_owned(),
            config: json!({
                "uri": "s3://synthetic-backups/sample.bak",
                "endpoint_url": "http://127.0.0.1:9001"
            }),
            secret_id: None,
            ssh_tunnel_secret_id: None,
            worker_zone: None,
        };
        let res = preflight_connection_probe_for_user(
            &store,
            &conn_alias,
            ProbePolicy::strict(),
            DEFAULT_WORKSPACE_ID,
            false,
        )
        .await;
        assert!(res.has_fatal);
        assert!(
            res.steps
                .iter()
                .any(|s| s.name == "TLS & Credentials" && s.message.contains("127.0.0.1:9001"))
        );

        // iceberg: valid `catalog_url` short-circuits and skips parsing invalid `endpoint`.
        let iceberg_short_circuit = TestSinkRequest {
            name: None,
            kind: "iceberg".to_owned(),
            object_store_url: Some("s3://synthetic-warehouse/iceberg/".to_owned()),
            config: json!({
                "namespace": "claims",
                "catalog_url": "https://catalog.synthetic.example:8181",
                "endpoint": "not-a-valid-url"
            }),
            secret_id: None,
            ssh_tunnel_secret_id: None,
            worker_zone: None,
        };
        let res = preflight_sink_probe_for_user(
            &store,
            &iceberg_short_circuit,
            ProbePolicy::strict(),
            DEFAULT_WORKSPACE_ID,
            false,
        )
        .await;
        assert!(!res.has_fatal);

        // iceberg: empty `catalog_url` does not fall through to `catalog_uri`,
        // and proceeds to `endpoint_url` alias.
        let iceberg_empty_catalog = TestSinkRequest {
            name: None,
            kind: "iceberg".to_owned(),
            object_store_url: Some("s3://synthetic-warehouse/iceberg/".to_owned()),
            config: json!({
                "namespace": "claims",
                "catalog_url": "",
                "catalog_uri": "not-a-valid-url",
                "endpoint_url": "http://127.0.0.1:9002"
            }),
            secret_id: None,
            ssh_tunnel_secret_id: None,
            worker_zone: None,
        };
        let res = preflight_sink_probe_for_user(
            &store,
            &iceberg_empty_catalog,
            ProbePolicy::strict(),
            DEFAULT_WORKSPACE_ID,
            false,
        )
        .await;
        assert!(res.has_fatal);
        assert_eq!(res.steps[0].status, ProbeStepStatus::Pass);
        assert!(
            res.steps
                .iter()
                .any(|s| s.name == "TLS & Credentials" && s.message.contains("127.0.0.1:9002"))
        );
    }

    #[tokio::test]
    async fn optional_http_url_invalid_values_preserve_fatal_messages_and_hints() {
        let store = InMemoryStore::new();

        // mssql-bak invalid endpoint_url
        let mssql_req = TestConnectionRequest {
            name: None,
            kind: "mssql-bak".to_owned(),
            config: json!({
                "uri": "s3://synthetic-backups/sample.bak",
                "endpoint_url": "ftp://invalid.example:21"
            }),
            secret_id: None,
            ssh_tunnel_secret_id: None,
            worker_zone: None,
        };
        let mssql_res = preflight_connection_probe_for_user(
            &store,
            &mssql_req,
            ProbePolicy::strict(),
            DEFAULT_WORKSPACE_ID,
            false,
        )
        .await;
        assert!(mssql_res.has_fatal);
        assert_eq!(mssql_res.steps[0].name, "Configuration");
        assert_eq!(mssql_res.steps[0].status, ProbeStepStatus::Fatal);
        assert_eq!(
            mssql_res.steps[0].message,
            "Custom `endpoint_url` must be a valid http:// or https:// URL"
        );
        assert_eq!(
            mssql_res.steps[0].hint.as_deref(),
            Some(
                "Specify an endpoint like https://s3.example.com:9000 or leave blank for default cloud endpoints."
            )
        );

        // iceberg invalid catalog_uri
        let iceberg_cat_req = TestSinkRequest {
            name: None,
            kind: "iceberg".to_owned(),
            object_store_url: Some("s3://synthetic-warehouse/iceberg/".to_owned()),
            config: json!({
                "namespace": "claims",
                "catalog_uri": "invalid-catalog"
            }),
            secret_id: None,
            ssh_tunnel_secret_id: None,
            worker_zone: None,
        };
        let iceberg_cat_res = preflight_sink_probe_for_user(
            &store,
            &iceberg_cat_req,
            ProbePolicy::strict(),
            DEFAULT_WORKSPACE_ID,
            false,
        )
        .await;
        assert!(iceberg_cat_res.has_fatal);
        assert_eq!(iceberg_cat_res.steps[0].name, "Configuration");
        assert_eq!(iceberg_cat_res.steps[0].status, ProbeStepStatus::Fatal);
        assert_eq!(
            iceberg_cat_res.steps[0].message,
            "Iceberg `catalog_uri` must be a valid http:// or https:// URL"
        );
        assert_eq!(
            iceberg_cat_res.steps[0].hint.as_deref(),
            Some(
                "Enter an http:// or https:// catalog URI or leave it blank to use the built-in SQL catalog."
            )
        );

        // iceberg invalid endpoint
        let iceberg_ep_req = TestSinkRequest {
            name: None,
            kind: "iceberg".to_owned(),
            object_store_url: Some("s3://synthetic-warehouse/iceberg/".to_owned()),
            config: json!({
                "namespace": "claims",
                "endpoint": "ftp://invalid.example:9000"
            }),
            secret_id: None,
            ssh_tunnel_secret_id: None,
            worker_zone: None,
        };
        let iceberg_ep_res = preflight_sink_probe_for_user(
            &store,
            &iceberg_ep_req,
            ProbePolicy::strict(),
            DEFAULT_WORKSPACE_ID,
            false,
        )
        .await;
        assert!(iceberg_ep_res.has_fatal);
        assert_eq!(iceberg_ep_res.steps[0].name, "Configuration");
        assert_eq!(iceberg_ep_res.steps[0].status, ProbeStepStatus::Fatal);
        assert_eq!(
            iceberg_ep_res.steps[0].message,
            "Iceberg custom `endpoint` must be a valid http:// or https:// URL"
        );
        assert_eq!(
            iceberg_ep_res.steps[0].hint.as_deref(),
            Some(
                "Specify an endpoint like https://s3.example.com:9000 or leave blank for default cloud endpoints."
            )
        );
    }

    #[tokio::test]
    async fn ssh_tunnel_preflight_enforces_bastion_ssrf_and_permits_private_db_targets() {
        use crate::auth::AuthUser;
        use crate::models::{CreateSecretRequest, Role};
        use crate::store::NewUser;

        let store = InMemoryStore::new();
        let profile = store
            .create_user(NewUser {
                username: "test-admin".to_owned(),
                display_name: "Test Admin".to_owned(),
                password_hash: "not-used".to_owned(),
                roles: vec![Role::Admin],
            })
            .await
            .expect("create admin");
        let admin = AuthUser::interactive(profile);
        let ssh_secret = store
            .create_secret(
                &admin,
                CreateSecretRequest {
                    storage_backend: crate::models::SecretStorageBackend::InternalEnvelope,
                    external_ref: None,
                    name: "prod-bastion-ssh".to_owned(),
                    purpose: "ssh_tunnel_credential".to_owned(),
                    kek_id: None,
                    ciphertext_hex: Some("deadbeef".to_owned()),
                    wrapped_dek_hex: Some("cafebabe".to_owned()),
                    pqc_encrypted_secret: None,
                },
            )
            .await
            .expect("create ssh tunnel secret");
        let wrong_purpose_secret = store
            .create_secret(
                &admin,
                CreateSecretRequest {
                    storage_backend: crate::models::SecretStorageBackend::InternalEnvelope,
                    external_ref: None,
                    name: "pg-cred-only".to_owned(),
                    purpose: "connection_credential".to_owned(),
                    kek_id: None,
                    ciphertext_hex: Some("deadbeef".to_owned()),
                    wrapped_dek_hex: Some("cafebabe".to_owned()),
                    pqc_encrypted_secret: None,
                },
            )
            .await
            .expect("create pg secret");

        let valid_fp = "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

        // 1. Public bastion + private RFC 1918 PostgreSQL host passes preflight under strict policy.
        let ok_req = TestConnectionRequest {
            name: Some("prod-pg".to_owned()),
            kind: "postgres".to_owned(),
            config: json!({
                "host": "10.42.9.15",
                "port": 5432,
                "database": "claims_prod",
                "ssh_tunnel_method": "ssh_key",
                "ssh_tunnel_host": "bastion.prod.example.com",
                "ssh_tunnel_port": 22,
                "ssh_tunnel_user": "unbak-tunnel",
                "ssh_tunnel_host_key_fingerprint": valid_fp
            }),
            secret_id: Some(wrong_purpose_secret.id),
            ssh_tunnel_secret_id: Some(ssh_secret.id),
            worker_zone: None,
        };
        let ok_res = preflight_connection_probe_for_user(
            &store,
            &ok_req,
            ProbePolicy::strict(),
            DEFAULT_WORKSPACE_ID,
            true,
        )
        .await;
        assert!(
            !ok_res.has_fatal,
            "expected tunneled RFC 1918 target to pass preflight, got {:?}",
            ok_res.steps
        );

        // 2. Private bastion host is strictly blocked under ProbePolicy::strict() with Fatal SSH Tunnel step.
        let blocked_bastion_req = TestConnectionRequest {
            name: Some("bad-bastion".to_owned()),
            kind: "postgres".to_owned(),
            config: json!({
                "host": "10.42.9.15",
                "port": 5432,
                "database": "claims_prod",
                "ssh_tunnel_method": "ssh_key",
                "ssh_tunnel_host": "10.0.0.5",
                "ssh_tunnel_port": 22,
                "ssh_tunnel_user": "unbak-tunnel",
                "ssh_tunnel_host_key_fingerprint": valid_fp
            }),
            secret_id: Some(wrong_purpose_secret.id),
            ssh_tunnel_secret_id: Some(ssh_secret.id),
            worker_zone: None,
        };
        let blocked_bastion_res = preflight_connection_probe_for_user(
            &store,
            &blocked_bastion_req,
            ProbePolicy::strict(),
            DEFAULT_WORKSPACE_ID,
            true,
        )
        .await;
        assert!(blocked_bastion_res.has_fatal);
        assert!(
            blocked_bastion_res
                .steps
                .iter()
                .any(|s| s.name == "SSH Tunnel" && s.status == ProbeStepStatus::Fatal),
            "expected fatal SSH Tunnel SSRF step, got {:?}",
            blocked_bastion_res.steps
        );

        // 3. Cloud metadata target (169.254.169.254) stays blocked even over an authenticated SSH tunnel.
        let metadata_req = TestSinkRequest {
            name: Some("bad-meta-ch".to_owned()),
            kind: "clickhouse".to_owned(),
            object_store_url: None,
            config: json!({
                "endpoint": "http://169.254.169.254:8123",
                "database": "analytics",
                "ssh_tunnel_method": "password",
                "ssh_tunnel_host": "bastion.prod.example.com",
                "ssh_tunnel_port": 22,
                "ssh_tunnel_user": "unbak-tunnel",
                "ssh_tunnel_host_key_fingerprint": valid_fp
            }),
            secret_id: None,
            ssh_tunnel_secret_id: Some(ssh_secret.id),
            worker_zone: None,
        };
        let metadata_res = preflight_sink_probe_for_user(
            &store,
            &metadata_req,
            ProbePolicy::strict(),
            DEFAULT_WORKSPACE_ID,
            true,
        )
        .await;
        assert!(metadata_res.has_fatal);
        assert!(
            metadata_res
                .steps
                .iter()
                .any(|s| s.name == "TLS & Credentials" && s.status == ProbeStepStatus::Fatal),
            "expected metadata target to remain blocked, got {:?}",
            metadata_res.steps
        );

        // 4. Plaintext passphrase / ssh_key in config JSON is rejected by ADR 0008.
        let plaintext_req = TestConnectionRequest {
            name: Some("plaintext-key".to_owned()),
            kind: "postgres".to_owned(),
            config: json!({
                "host": "10.42.9.15",
                "port": 5432,
                "database": "claims_prod",
                "ssh_tunnel_method": "ssh_key",
                "ssh_tunnel_host": "bastion.prod.example.com",
                "ssh_tunnel_port": 22,
                "ssh_tunnel_user": "unbak-tunnel",
                "ssh_tunnel_host_key_fingerprint": valid_fp,
                "passphrase": "leaked"
            }),
            secret_id: None,
            ssh_tunnel_secret_id: Some(ssh_secret.id),
            worker_zone: None,
        };
        let plaintext_res = preflight_connection_probe_for_user(
            &store,
            &plaintext_req,
            ProbePolicy::strict(),
            DEFAULT_WORKSPACE_ID,
            true,
        )
        .await;
        assert!(plaintext_res.has_fatal);
        assert_eq!(plaintext_res.steps[0].name, "Configuration");
        assert_eq!(plaintext_res.steps[0].status, ProbeStepStatus::Fatal);

        // 5. Wrong-purpose SSH tunnel secret is rejected.
        let bad_purpose_req = TestConnectionRequest {
            ssh_tunnel_secret_id: Some(wrong_purpose_secret.id),
            ..ok_req.clone()
        };
        let bad_purpose_res = preflight_connection_probe_for_user(
            &store,
            &bad_purpose_req,
            ProbePolicy::strict(),
            DEFAULT_WORKSPACE_ID,
            true,
        )
        .await;
        assert!(bad_purpose_res.has_fatal);
        assert!(
            bad_purpose_res
                .steps
                .iter()
                .any(|s| s.name == "SSH Tunnel" && s.status == ProbeStepStatus::Fatal)
        );

        // 6. SecretTargetBinding & target_endpoint_changed detect bastion host, port, or fingerprint changes.
        let cfg_a = ok_req.config.clone();
        let mut cfg_b = cfg_a.clone();
        cfg_b["ssh_tunnel_host_key_fingerprint"] =
            json!("SHA256:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB");
        assert!(crate::store::target_endpoint_changed(
            ProbeJobTargetKind::Connection,
            "postgres",
            None,
            &cfg_a,
            "postgres",
            None,
            &cfg_b,
        ));
        let mut cfg_c = cfg_a.clone();
        cfg_c["ssh_tunnel_port"] = json!(2222);
        assert!(crate::store::target_endpoint_changed(
            ProbeJobTargetKind::Connection,
            "postgres",
            None,
            &cfg_a,
            "postgres",
            None,
            &cfg_c,
        ));

        // 7. partial_timeout_response_for_target emits SSH Tunnel before TLS & Credentials.
        let timeout_resp = partial_timeout_response_for_target(
            ok_res.steps,
            ProbeJobTargetKind::Connection,
            true,
            Uuid::new_v4(),
            Instant::now(),
        );
        let ssh_idx = timeout_resp
            .steps
            .iter()
            .position(|s| s.name == "SSH Tunnel")
            .expect("SSH Tunnel step");
        let tls_idx = timeout_resp
            .steps
            .iter()
            .position(|s| s.name == "TLS & Credentials")
            .expect("TLS & Credentials step");
        assert!(
            ssh_idx < tls_idx,
            "SSH Tunnel must precede TLS & Credentials"
        );
    }

    #[test]
    fn rejects_non_canonical_ipv4_and_malformed_ipv6_literals_while_allowing_numeric_dns_labels() {
        let non_canonical_inputs = [
            "127.1",
            "127.0.1",
            "0x7f000001",
            "0X7F000001",
            "0177.0.0.1",
            "0177.1",
            "2130706433",
            "0xa9fea9fe",
            "2852039166",
            "0x7f.0.0.1",
            "127.0.0.01",
            "0",
            "0x",
            "::ffff:127.1",
            "[::ffff:127.1]",
        ];

        for policy in [
            ProbePolicy::strict(),
            ProbePolicy::allow_loopback_for_tests(),
            ProbePolicy::strict().for_tunneled_target(),
        ] {
            for host in non_canonical_inputs {
                let err = validate_probe_hostname_classified(host, policy)
                    .expect_err(&format!("expected `{host}` rejected under {policy:?}"));
                assert_eq!(
                    err.kind,
                    SsrfBlockKind::AlwaysBlocked,
                    "expected AlwaysBlocked for `{host}`, got {err:?}"
                );
            }
        }

        // Valid DNS hostnames whose labels contain or start with digits must remain allowed
        // on direct (non-tunneled) probes.
        for valid_dns in [
            "db.1234.example.com",
            "1234.example.com",
            "host.123abc",
            "10.0.0.1.example.com",
            "clickhouse.example.com",
        ] {
            assert!(
                validate_probe_hostname_classified(valid_dns, ProbePolicy::strict()).is_ok(),
                "expected valid DNS hostname `{valid_dns}` to be allowed"
            );
        }
    }

    #[test]
    fn validate_tunneled_target_host_requires_canonical_ip_and_blocks_loopback_metadata_and_dns() {
        let policy = ProbePolicy::strict();

        for allowed in [
            "10.42.9.15",
            "172.16.0.10",
            "192.168.1.50",
            "100.64.0.1",
            "fd12:3456::1",
            "[fd12:3456::1]",
        ] {
            assert!(
                validate_tunneled_target_host_classified(allowed, policy).is_ok(),
                "expected canonical private tunneled target `{allowed}` to pass"
            );
        }

        for blocked in [
            "127.0.0.1",
            "::1",
            "169.254.169.254",
            "fd00:ec2::254",
            "fe80::1",
            "127.1",
            "0x7f000001",
            "0177.0.0.1",
            "2130706433",
            "0xa9fea9fe",
            "2852039166",
            "db.example.com",
            "db.1234.example.com",
            "localhost",
            "10.42.9.15.",
        ] {
            assert!(
                validate_tunneled_target_host_classified(blocked, policy).is_err(),
                "expected tunneled target `{blocked}` to be rejected"
            );
        }
    }

    #[tokio::test]
    async fn ssh_tunnel_preflight_blocks_non_canonical_ipv4_and_dns_for_postgres_and_clickhouse() {
        use crate::auth::AuthUser;
        use crate::models::{CreateSecretRequest, Role};
        use crate::store::NewUser;

        let store = InMemoryStore::new();
        let profile = store
            .create_user(NewUser {
                username: "ssrf-test-admin".to_owned(),
                display_name: "SSRF Test Admin".to_owned(),
                password_hash: "not-used".to_owned(),
                roles: vec![Role::Admin],
            })
            .await
            .expect("create admin");
        let admin = AuthUser::interactive(profile);
        let ssh_secret = store
            .create_secret(
                &admin,
                CreateSecretRequest {
                    storage_backend: crate::models::SecretStorageBackend::InternalEnvelope,
                    external_ref: None,
                    name: "bastion-key".to_owned(),
                    purpose: "ssh_tunnel_credential".to_owned(),
                    kek_id: None,
                    ciphertext_hex: Some("deadbeef".to_owned()),
                    wrapped_dek_hex: Some("cafebabe".to_owned()),
                    pqc_encrypted_secret: None,
                },
            )
            .await
            .expect("create ssh secret");

        let valid_fp = "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
        let blocked_hosts = [
            "127.0.0.1",
            "169.254.169.254",
            "127.1",
            "0x7f000001",
            "0177.0.0.1",
            "2130706433",
            "0xa9fea9fe",
            "2852039166",
            "db.example.com",
        ];

        for host in blocked_hosts {
            let pg_req = TestConnectionRequest {
                name: Some("tunneled-pg".to_owned()),
                kind: "postgres".to_owned(),
                config: json!({
                    "host": host,
                    "port": 5432,
                    "database": "claims_prod",
                    "ssh_tunnel_method": "ssh_key",
                    "ssh_tunnel_host": "bastion.prod.example.com",
                    "ssh_tunnel_port": 22,
                    "ssh_tunnel_user": "unbak-tunnel",
                    "ssh_tunnel_host_key_fingerprint": valid_fp
                }),
                secret_id: None,
                ssh_tunnel_secret_id: Some(ssh_secret.id),
                worker_zone: None,
            };
            let pg_res = preflight_connection_probe_for_user(
                &store,
                &pg_req,
                ProbePolicy::strict(),
                DEFAULT_WORKSPACE_ID,
                true,
            )
            .await;
            assert!(
                pg_res.has_fatal,
                "expected tunneled postgres host `{host}` to fail preflight"
            );
            assert!(
                pg_res.steps.iter().any(|s| {
                    s.status == ProbeStepStatus::Fatal
                        && s.message.contains("Tunneled target")
                        && s.message.contains("SSRF policy")
                }),
                "expected fatal Tunneled target SSRF policy step for postgres `{host}`, got {:?}",
                pg_res.steps
            );

            let ch_req = TestSinkRequest {
                name: Some("tunneled-ch".to_owned()),
                kind: "clickhouse".to_owned(),
                object_store_url: None,
                config: json!({
                    "endpoint": format!("http://{host}:8123"),
                    "database": "analytics",
                    "ssh_tunnel_method": "ssh_key",
                    "ssh_tunnel_host": "bastion.prod.example.com",
                    "ssh_tunnel_port": 22,
                    "ssh_tunnel_user": "unbak-tunnel",
                    "ssh_tunnel_host_key_fingerprint": valid_fp
                }),
                secret_id: None,
                ssh_tunnel_secret_id: Some(ssh_secret.id),
                worker_zone: None,
            };
            let ch_res = preflight_sink_probe_for_user(
                &store,
                &ch_req,
                ProbePolicy::strict(),
                DEFAULT_WORKSPACE_ID,
                true,
            )
            .await;
            assert!(
                ch_res.has_fatal,
                "expected tunneled clickhouse host `{host}` to fail preflight"
            );
            assert!(
                ch_res.steps.iter().any(|s| {
                    s.status == ProbeStepStatus::Fatal
                        && s.message.contains("Tunneled target")
                        && s.message.contains("SSRF policy")
                }),
                "expected fatal Tunneled target SSRF policy step for clickhouse `{host}`, got {:?}",
                ch_res.steps
            );
        }

        // Valid canonical RFC 1918 ClickHouse target continues to pass preflight.
        let ch_ok_req = TestSinkRequest {
            name: Some("tunneled-ch-ok".to_owned()),
            kind: "clickhouse".to_owned(),
            object_store_url: None,
            config: json!({
                "endpoint": "http://10.42.9.20:8123",
                "database": "analytics",
                "ssh_tunnel_method": "ssh_key",
                "ssh_tunnel_host": "bastion.prod.example.com",
                "ssh_tunnel_port": 22,
                "ssh_tunnel_user": "unbak-tunnel",
                "ssh_tunnel_host_key_fingerprint": valid_fp
            }),
            secret_id: None,
            ssh_tunnel_secret_id: Some(ssh_secret.id),
            worker_zone: None,
        };
        let ch_ok_res = preflight_sink_probe_for_user(
            &store,
            &ch_ok_req,
            ProbePolicy::strict(),
            DEFAULT_WORKSPACE_ID,
            true,
        )
        .await;
        assert!(
            !ch_ok_res.has_fatal,
            "expected canonical RFC 1918 clickhouse tunneled target to pass, got {:?}",
            ch_ok_res.steps
        );
    }

    #[test]
    fn azure_connection_and_sink_preflight_validation_fails_closed() {
        // Omitted account_name without endpoint_url fails closed for both connection and sink.
        let (conn_step, _, _) =
            validate_connection_config("mssql-bak", &json!({"uri": "az://backups/sql/"}), None);
        assert_eq!(conn_step.status, ProbeStepStatus::Fatal);
        assert!(conn_step.message.contains("account_name"));

        let (sink_step, _) = validate_sink_config(
            "iceberg",
            Some("az://warehouse/iceberg/"),
            &json!({"namespace": "clinical"}),
        );
        assert_eq!(sink_step.status, ProbeStepStatus::Fatal);
        assert!(sink_step.message.contains("account_name"));

        // Invalid account_name fails closed when no custom endpoint is configured.
        let (bad_acct_step, _) = validate_sink_config(
            "iceberg",
            Some("az://warehouse/iceberg/"),
            &json!({"namespace": "clinical", "account_name": "Bad_Acct"}),
        );
        assert_eq!(bad_acct_step.status, ProbeStepStatus::Fatal);
        assert!(
            bad_acct_step
                .message
                .contains("Invalid Azure storage account name")
        );

        // Conflicting URI authority and account_name fails closed.
        let (conflict_step, _) = validate_sink_config(
            "iceberg",
            Some("abfss://warehouse@prodacct01.dfs.core.windows.net/iceberg/"),
            &json!({"namespace": "clinical", "account_name": "otheracct02"}),
        );
        assert_eq!(conflict_step.status, ProbeStepStatus::Fatal);
        assert!(conflict_step.message.contains("mismatch"));

        // Standard @-authority URI passes without explicit account_name.
        let (ok_conn, _, _) = validate_connection_config(
            "mssql-bak",
            &json!({"uri": "abfss://backups@prodacct01.dfs.core.windows.net/sql/"}),
            None,
        );
        assert_eq!(ok_conn.status, ProbeStepStatus::Pass);

        let (ok_sink, _) = validate_sink_config(
            "iceberg",
            Some("abfss://warehouse@prodacct01.blob.core.windows.net/iceberg/"),
            &json!({"namespace": "clinical"}),
        );
        assert_eq!(ok_sink.status, ProbeStepStatus::Pass);

        // Custom endpoint_url allows omitted account_name (Azurite).
        let (azurite_sink, _) = validate_sink_config(
            "iceberg",
            Some("az://warehouse/iceberg/"),
            &json!({
                "namespace": "clinical",
                "endpoint_url": "http://127.0.0.1:10000/devstoreaccount1"
            }),
        );
        assert_eq!(azurite_sink.status, ProbeStepStatus::Pass);
    }

    #[tokio::test]
    async fn preflight_hides_cross_workspace_ssh_and_tls_secrets() {
        use crate::auth::AuthUser;
        use crate::models::{CreateSecretRequest, Role, SecretStorageBackend};
        use crate::store::NewUser;

        let store = InMemoryStore::new();
        let ws_a = Uuid::new_v4();
        let ws_b = Uuid::new_v4();
        let profile = store
            .create_user(NewUser {
                username: "ws_a_admin".to_owned(),
                display_name: "WS A Admin".to_owned(),
                password_hash: "not-used".to_owned(),
                roles: vec![Role::Admin],
            })
            .await
            .expect("create ws_a_admin");
        let mut ws_a_admin = AuthUser::interactive(profile);
        ws_a_admin.workspace_id = ws_a;

        let make_key = |name: &str, purpose: &str| CreateSecretRequest {
            storage_backend: SecretStorageBackend::InternalEnvelope,
            external_ref: None,
            name: name.to_owned(),
            purpose: purpose.to_owned(),
            kek_id: Some("kek-synthetic-01".to_owned()),
            ciphertext_hex: Some("deadbeef".to_owned()),
            wrapped_dek_hex: Some("cafebabe".to_owned()),
            pqc_encrypted_secret: None,
        };
        let cred_id = store
            .create_secret(
                &ws_a_admin,
                make_key("ws-a-db-key", "connection_credential"),
            )
            .await
            .expect("create cred key")
            .id;
        let ssh_id = store
            .create_secret(
                &ws_a_admin,
                make_key("ws-a-ssh-key", "ssh_tunnel_credential"),
            )
            .await
            .expect("create ssh key")
            .id;
        let tls_id = store
            .create_secret(&ws_a_admin, make_key("ws-a-tls-key", "tls_client_cert"))
            .await
            .expect("create tls key")
            .id;

        let fp = "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
        let conn_req = TestConnectionRequest {
            name: None,
            kind: "postgres".to_owned(),
            config: json!({
                "host": "10.42.9.15",
                "port": 5432,
                "database": "app",
                "sslmode": "require",
                "tls_client_secret_id": tls_id,
                "ssh_tunnel_method": "ssh_key",
                "ssh_tunnel_host": "bastion.synthetic.example",
                "ssh_tunnel_port": 22,
                "ssh_tunnel_user": "tunnel",
                "ssh_tunnel_host_key_fingerprint": fp
            }),
            secret_id: Some(cred_id),
            ssh_tunnel_secret_id: Some(ssh_id),
            worker_zone: None,
        };

        // Cross-workspace caller with can_read_keys=true must see not-found and zero metadata.
        let cross_conn = preflight_connection_probe_for_user(
            &store,
            &conn_req,
            ProbePolicy::strict(),
            ws_b,
            true,
        )
        .await;
        assert!(cross_conn.has_fatal);
        for step in &cross_conn.steps {
            assert!(!step.message.contains("ws-a-"));
        }
        assert!(cross_conn.steps.iter().any(|s| s.name == "Secret reference"
            && s.status == ProbeStepStatus::Fatal
            && s.message == "Secret reference was not found in Keys"));
        assert!(cross_conn.steps.iter().any(|s| {
            s.name == "TLS Client Certificate"
                && s.status == ProbeStepStatus::Fatal
                && s.message == "mTLS client certificate secret reference was not found in Keys"
        }));
        assert!(cross_conn.steps.iter().any(|s| {
            s.name == "SSH Tunnel"
                && s.status == ProbeStepStatus::Fatal
                && s.message == "SSH tunnel secret reference was not found in Keys"
        }));

        // Cross-workspace sink preflight also hides ws_a SSH tunnel key.
        let sink_req = TestSinkRequest {
            name: None,
            kind: "clickhouse".to_owned(),
            object_store_url: None,
            config: json!({
                "endpoint": "https://ch.synthetic.example:8443",
                "database": "analytics",
                "ssh_tunnel_method": "ssh_key",
                "ssh_tunnel_host": "bastion.synthetic.example",
                "ssh_tunnel_port": 22,
                "ssh_tunnel_user": "tunnel",
                "ssh_tunnel_host_key_fingerprint": fp
            }),
            secret_id: None,
            ssh_tunnel_secret_id: Some(ssh_id),
            worker_zone: None,
        };
        let cross_sink =
            preflight_sink_probe_for_user(&store, &sink_req, ProbePolicy::strict(), ws_b, true)
                .await;
        assert!(cross_sink.has_fatal);
        assert!(cross_sink.steps.iter().any(|s| {
            s.name == "SSH Tunnel"
                && s.status == ProbeStepStatus::Fatal
                && s.message == "SSH tunnel secret reference was not found in Keys"
        }));

        // Same-workspace caller still succeeds.
        let same_conn = preflight_connection_probe_for_user(
            &store,
            &conn_req,
            ProbePolicy::strict(),
            ws_a,
            true,
        )
        .await;
        assert!(
            !same_conn.has_fatal,
            "same-workspace preflight should pass, got steps: {:?}",
            same_conn.steps
        );
    }
}
