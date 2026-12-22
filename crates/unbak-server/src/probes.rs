//! Control-plane pre-flight validation, SSRF policy, and probe helpers for connection and sink tests.
//!
//! HTTP `/test` routes execute control-plane-only pre-flight checks
//! ([`preflight_connection_probe`] and [`preflight_sink_probe`]) before dispatching live
//! authenticated data-plane probes to `unbak-worker`:
//! 1. **Configuration schema & ADR 0008 check** — validates required connector fields and ensures
//!    no plaintext credentials or embedded URL credentials appear in `config` / `object_store_url`.
//! 2. **Secret reference verification** — verifies that `secret_id` (if provided) exists in the
//!    metadata key store without ever unwrapping or returning secret plaintext.
//! 3. **SSRF hostname policy pre-check** — enforces [`ProbePolicy`] against configured hosts
//!    without opening data-plane sockets or reading local filesystems on the control plane.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::path::Path;
use std::time::{Duration, Instant};

use tokio::net::{TcpStream, lookup_host};
use tokio::time::timeout;
use uuid::Uuid;

use crate::models::{
    ConnectionTestResponse, ProbeJob, ProbeJobTargetKind, ProbeStepResult, ProbeStepStatus,
    TestConnectionRequest, TestSinkRequest,
};
use crate::store::{
    MetadataStore, allowed_credential_secret_purposes_for_target,
    is_allowed_credential_secret_purpose_for_target, reject_credential_keys_in_config,
    validate_connection_config as validate_store_connection_config, validate_object_store_url,
};

/// Hard upper bound on total wall-clock execution time for bounded direct probe helpers (5 seconds).
pub const PROBE_TOTAL_TIMEOUT: Duration = Duration::from_secs(5);

/// Maximum duration allocated to DNS resolution + TCP connect attempts within a probe.
const PROBE_CONNECT_TIMEOUT: Duration = Duration::from_secs(3);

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
    #[must_use]
    pub const fn allow_loopback_for_tests() -> Self {
        Self {
            allow_private_networks: false,
            allow_loopback: true,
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

/// Run control-plane-only pre-flight checks for a source connection (configuration syntax,
/// ADR 0008 inline-credential rejection, secret reference existence and credential purpose
/// verification without unwrapping, worker discovery readiness, and SSRF hostname policy
/// pre-check). Never opens data-plane sockets or reads local filesystems.
///
/// Omits secret metadata (`name`, `version`) from step messages (deny-by-default). Call
/// [`preflight_connection_probe_for_user`] when the authenticated caller's `Permission::KeysRead`
/// entitlement is known.
pub async fn preflight_connection_probe(
    store: &dyn MetadataStore,
    req: &TestConnectionRequest,
    policy: ProbePolicy,
) -> PreflightOutcome {
    preflight_connection_probe_for_user(store, req, policy, false).await
}

/// Run control-plane-only pre-flight checks for a source connection, gating secret metadata
/// (`name`, `version`) disclosure on `can_read_keys` (`Permission::KeysRead`).
pub async fn preflight_connection_probe_for_user(
    store: &dyn MetadataStore,
    req: &TestConnectionRequest,
    policy: ProbePolicy,
    can_read_keys: bool,
) -> PreflightOutcome {
    let mut steps = Vec::with_capacity(4);
    let (mut config_step, discovery_step, target) =
        validate_connection_config(&req.kind, &req.config, store.allowed_backup_dir());
    config_step.name = "Configuration".to_owned();
    let config_fatal = config_step.status == ProbeStepStatus::Fatal;
    steps.push(config_step);

    let secret_step = check_secret_reference(
        store,
        req.secret_id,
        ProbeJobTargetKind::Connection,
        req.kind.as_str(),
        can_read_keys,
    )
    .await;
    let secret_fatal = secret_step.status == ProbeStepStatus::Fatal;
    steps.push(secret_step);

    if let Some(step) = discovery_step {
        steps.push(step);
    }

    let mut ssrf_fatal = false;
    if !config_fatal
        && let Some(ProbeTarget::Tcp { host, label, .. }) = target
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

    PreflightOutcome {
        steps,
        has_fatal: config_fatal || secret_fatal || ssrf_fatal,
    }
}

/// Run control-plane-only pre-flight checks for a target sink (configuration syntax, ADR 0008
/// inline-credential rejection, secret reference existence and credential purpose verification
/// without unwrapping, and SSRF hostname policy pre-check). Never opens data-plane sockets or
/// reads local filesystems.
///
/// Omits secret metadata (`name`, `version`) from step messages (deny-by-default). Call
/// [`preflight_sink_probe_for_user`] when the authenticated caller's `Permission::KeysRead`
/// entitlement is known.
pub async fn preflight_sink_probe(
    store: &dyn MetadataStore,
    req: &TestSinkRequest,
    policy: ProbePolicy,
) -> PreflightOutcome {
    preflight_sink_probe_for_user(store, req, policy, false).await
}

/// Run control-plane-only pre-flight checks for a target sink, gating secret metadata
/// (`name`, `version`) disclosure on `can_read_keys` (`Permission::KeysRead`).
pub async fn preflight_sink_probe_for_user(
    store: &dyn MetadataStore,
    req: &TestSinkRequest,
    policy: ProbePolicy,
    can_read_keys: bool,
) -> PreflightOutcome {
    let mut steps = Vec::with_capacity(3);
    let (mut config_step, target) =
        validate_sink_config(&req.kind, req.object_store_url.as_deref(), &req.config);
    config_step.name = "Configuration".to_owned();
    let config_fatal = config_step.status == ProbeStepStatus::Fatal;
    steps.push(config_step);

    let secret_step = check_secret_reference(
        store,
        req.secret_id,
        ProbeJobTargetKind::Sink,
        req.kind.as_str(),
        can_read_keys,
    )
    .await;
    let secret_fatal = secret_step.status == ProbeStepStatus::Fatal;
    steps.push(secret_step);

    let mut ssrf_fatal = false;
    if !config_fatal
        && let Some(ProbeTarget::Tcp { host, label, .. }) = target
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

    PreflightOutcome {
        steps,
        has_fatal: config_fatal || secret_fatal || ssrf_fatal,
    }
}

/// Build a `Partial check` response when control-plane pre-flight passed but no active worker
/// leased and completed the probe job within the long-poll window.
#[must_use]
pub fn partial_timeout_response(
    mut preflight_steps: Vec<ProbeStepResult>,
    target_kind: ProbeJobTargetKind,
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
/// active worker holds the lease on `job`.
///
/// Preserves any intermediate steps already reported by the worker, includes `job.lease_owner`
/// as `worker_id`, and reports an in-progress message rather than claiming no active worker
/// leased the probe.
#[must_use]
pub fn partial_leased_timeout_response(
    job: ProbeJob,
    preflight_steps: Vec<ProbeStepResult>,
    target_kind: ProbeJobTargetKind,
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

/// Run a bounded synchronous multi-step test probe for a source connection configuration using the
/// strict default [`ProbePolicy`].
pub async fn probe_connection(
    store: &dyn MetadataStore,
    req: &TestConnectionRequest,
) -> ConnectionTestResponse {
    probe_connection_with_policy(store, req, ProbePolicy::strict()).await
}

#[derive(Debug, Clone, Copy)]
struct ProbeMessages {
    timeout_subject: &'static str,
    timeout_hint: &'static str,
    skipped_reachability_hint: &'static str,
    no_probe_message: &'static str,
}

const CONNECTION_PROBE_MESSAGES: ProbeMessages = ProbeMessages {
    timeout_subject: "connection",
    timeout_hint: "Verify network firewall rules and endpoint responsiveness; unreachable hosts that drop packets will time out.",
    skipped_reachability_hint: "Fix the required configuration fields above and re-run the test.",
    no_probe_message: "No network endpoint probe required for this configuration",
};

const SINK_PROBE_MESSAGES: ProbeMessages = ProbeMessages {
    timeout_subject: "sink",
    timeout_hint: "Verify sink endpoint reachability and network egress rules.",
    skipped_reachability_hint: "Fix the required sink configuration fields above and re-run the test.",
    no_probe_message: "No network endpoint probe required for this sink configuration",
};

/// Run a bounded synchronous multi-step test probe for a source connection configuration under an
/// explicit [`ProbePolicy`].
pub async fn probe_connection_with_policy(
    store: &dyn MetadataStore,
    req: &TestConnectionRequest,
    policy: ProbePolicy,
) -> ConnectionTestResponse {
    run_probe_with_policy(
        store,
        ProbeJobTargetKind::Connection,
        req.kind.as_str(),
        req.secret_id,
        policy,
        CONNECTION_PROBE_MESSAGES,
        || validate_connection_config(&req.kind, &req.config, store.allowed_backup_dir()),
    )
    .await
}

/// Run a bounded synchronous multi-step test probe for a target sink configuration using the
/// strict default [`ProbePolicy`].
pub async fn probe_sink(
    store: &dyn MetadataStore,
    req: &TestSinkRequest,
) -> ConnectionTestResponse {
    probe_sink_with_policy(store, req, ProbePolicy::strict()).await
}

/// Run a bounded synchronous multi-step test probe for a target sink configuration under an
/// explicit [`ProbePolicy`].
pub async fn probe_sink_with_policy(
    store: &dyn MetadataStore,
    req: &TestSinkRequest,
    policy: ProbePolicy,
) -> ConnectionTestResponse {
    run_probe_with_policy(
        store,
        ProbeJobTargetKind::Sink,
        req.kind.as_str(),
        req.secret_id,
        policy,
        SINK_PROBE_MESSAGES,
        || {
            let (config_step, target) =
                validate_sink_config(&req.kind, req.object_store_url.as_deref(), &req.config);
            (config_step, None, target)
        },
    )
    .await
}

async fn run_probe_with_policy<F>(
    store: &dyn MetadataStore,
    target_kind: ProbeJobTargetKind,
    kind: &str,
    secret_id: Option<Uuid>,
    policy: ProbePolicy,
    messages: ProbeMessages,
    validate_config: F,
) -> ConnectionTestResponse
where
    F: FnOnce() -> (
        ProbeStepResult,
        Option<ProbeStepResult>,
        Option<ProbeTarget>,
    ),
{
    let started = Instant::now();
    let probe_future = async {
        let mut steps = Vec::with_capacity(4);

        // Step 1: Configuration schema + ADR 0008 credential check + lexical backup path confinement
        let (config_step, discovery_step, target) = validate_config();
        let config_ok = config_step.status != ProbeStepStatus::Fatal;
        steps.push(config_step);

        // Step 2: Secret reference verification
        let secret_step = check_secret_reference(store, secret_id, target_kind, kind, false).await;
        steps.push(secret_step);

        // Step 3 (when configuration is valid for connections): Worker discovery readiness
        if let Some(step) = discovery_step {
            steps.push(step);
        }

        // Step 4: Network / storage reachability
        let reachability_step = if !config_ok {
            ProbeStepResult {
                name: "Network reachable".to_owned(),
                status: ProbeStepStatus::Fatal,
                message: "Skipped reachability check because configuration validation failed"
                    .to_owned(),
                hint: Some(messages.skipped_reachability_hint.to_owned()),
                latency_ms: Some(0),
            }
        } else if let Some(target) = target {
            probe_target(target, policy, remaining_budget(started)).await
        } else {
            ProbeStepResult {
                name: "Network reachable".to_owned(),
                status: ProbeStepStatus::Pass,
                message: messages.no_probe_message.to_owned(),
                hint: None,
                latency_ms: Some(0),
            }
        };
        steps.push(reachability_step);

        steps
    };

    match timeout(PROBE_TOTAL_TIMEOUT, probe_future).await {
        Ok(steps) => finalize_response(steps, started),
        Err(_) => finalize_response(vec![timeout_step(messages, elapsed_ms(started))], started),
    }
}

fn timeout_step(messages: ProbeMessages, elapsed: u64) -> ProbeStepResult {
    ProbeStepResult {
        name: "Probe timeout".to_owned(),
        status: ProbeStepStatus::Fatal,
        message: format!(
            "Synchronous {} test exceeded the {} s timeout cap",
            messages.timeout_subject,
            PROBE_TOTAL_TIMEOUT.as_secs()
        ),
        hint: Some(messages.timeout_hint.to_owned()),
        latency_ms: Some(elapsed),
    }
}

enum ProbeTarget {
    Tcp {
        host: String,
        port: u16,
        label: String,
    },
    LocalFile,
    CloudUri {
        scheme: String,
        bucket: String,
    },
}

fn is_local_mssql_bak_location(location: &str) -> bool {
    match location.split_once("://") {
        Some((scheme, _)) => scheme.eq_ignore_ascii_case("file"),
        None => true,
    }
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
                Some(ProbeTarget::Tcp {
                    host: host.to_owned(),
                    port,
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
                let hint = if allowed_backup_dir.is_none() {
                    "Use a relative local path (e.g. sample.bak), or configure `--allowed-backup-dir` on `unbak-server` to allow confined absolute `file:///` URIs."
                } else {
                    "Use a relative path (e.g. sample.bak), a `file:///` URI inside the configured allowed backup directory, or a supported cloud URI without `..` traversal."
                };
                return (
                    ProbeStepResult {
                        name: "Configuration valid".to_owned(),
                        status: ProbeStepStatus::Fatal,
                        message: err.to_string(),
                        hint: Some(hint.to_owned()),
                        latency_ms: Some(0),
                    },
                    None,
                    None,
                );
            }
            let target = if let Some(endpoint_url) = obj
                .get("endpoint")
                .or_else(|| obj.get("endpoint_url"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                match parse_http_host_port(endpoint_url) {
                    Some((host, port)) => Some(ProbeTarget::Tcp {
                        label: format!("{host}:{port}"),
                        host,
                        port,
                    }),
                    None => {
                        return (
                            ProbeStepResult {
                                name: "Configuration valid".to_owned(),
                                status: ProbeStepStatus::Fatal,
                                message: "Custom `endpoint_url` must be a valid http:// or https:// URL"
                                    .to_owned(),
                                hint: Some(
                                    "Specify an endpoint like https://s3.example.com:9000 or leave blank for default cloud endpoints."
                                        .to_owned(),
                                ),
                                latency_ms: Some(0),
                            },
                            None,
                            None,
                        );
                    }
                }
            } else {
                parse_uri_probe_target(location)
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
                Some(ProbeTarget::Tcp {
                    label: format!("{host}:{port}"),
                    host,
                    port,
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
            let target = if let Some(catalog_uri) = obj
                .get("catalog_url")
                .or_else(|| obj.get("catalog_uri"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                match parse_http_host_port(catalog_uri) {
                    Some((host, port)) => Some(ProbeTarget::Tcp {
                        label: format!("{host}:{port}"),
                        host,
                        port,
                    }),
                    None => {
                        return (
                            ProbeStepResult {
                                name: "Configuration valid".to_owned(),
                                status: ProbeStepStatus::Fatal,
                                message:
                                    "Iceberg `catalog_uri` must be a valid http:// or https:// URL"
                                        .to_owned(),
                                hint: Some(
                                    "Enter an http:// or https:// catalog URI or leave it blank to use the built-in SQL catalog."
                                        .to_owned(),
                                ),
                                latency_ms: Some(0),
                            },
                            None,
                        );
                    }
                }
            } else if let Some(endpoint_url) = obj
                .get("endpoint")
                .or_else(|| obj.get("endpoint_url"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                match parse_http_host_port(endpoint_url) {
                    Some((host, port)) => Some(ProbeTarget::Tcp {
                        label: format!("{host}:{port}"),
                        host,
                        port,
                    }),
                    None => {
                        return (
                            ProbeStepResult {
                                name: "Configuration valid".to_owned(),
                                status: ProbeStepStatus::Fatal,
                                message:
                                    "Iceberg custom `endpoint` must be a valid http:// or https:// URL"
                                        .to_owned(),
                                hint: Some(
                                    "Specify an endpoint like https://s3.example.com:9000 or leave blank for default cloud endpoints."
                                        .to_owned(),
                                ),
                                latency_ms: Some(0),
                            },
                            None,
                        );
                    }
                }
            } else {
                parse_uri_probe_target(warehouse)
            };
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

async fn check_secret_reference(
    store: &dyn MetadataStore,
    secret_id: Option<Uuid>,
    target_kind: ProbeJobTargetKind,
    kind: &str,
    can_read_keys: bool,
) -> ProbeStepResult {
    let step_start = Instant::now();
    match secret_id {
        Some(id) => match store.get_secret_metadata(id).await {
            Ok(Some(found)) => {
                if !is_allowed_credential_secret_purpose_for_target(
                    target_kind,
                    kind,
                    &found.purpose,
                ) {
                    let expected =
                        allowed_credential_secret_purposes_for_target(target_kind, kind)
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
                    return ProbeStepResult {
                        name: "Secret reference".to_owned(),
                        status: ProbeStepStatus::Fatal,
                        message,
                        hint: Some(format!(
                            "Attach a permitted credential secret ({expected}) rather than a de-identification or signing key."
                        )),
                        latency_ms: Some(elapsed_ms(step_start)),
                    };
                }
                let message = if can_read_keys {
                    format!(
                        "Envelope-encrypted key `{}` (v{}) verified",
                        found.name, found.version
                    )
                } else {
                    "Envelope-encrypted credential key verified".to_owned()
                };
                ProbeStepResult {
                    name: "Secret reference".to_owned(),
                    status: ProbeStepStatus::Pass,
                    message,
                    hint: None,
                    latency_ms: Some(elapsed_ms(step_start)),
                }
            }
            Ok(None) => ProbeStepResult {
                name: "Secret reference".to_owned(),
                status: ProbeStepStatus::Fatal,
                message: "Secret reference was not found in Keys".to_owned(),
                hint: Some(
                    "Select an existing credential key from the Secret Key dropdown or register one in Keys before saving."
                        .to_owned(),
                ),
                latency_ms: Some(elapsed_ms(step_start)),
            },
            Err(_) => ProbeStepResult {
                name: "Secret reference".to_owned(),
                status: ProbeStepStatus::Fatal,
                message: "Unable to query metadata key store to verify secret reference".to_owned(),
                hint: Some(
                    "Retry the test or inspect control-plane server logs for metadata store errors."
                        .to_owned(),
                ),
                latency_ms: Some(elapsed_ms(step_start)),
            },
        },
        None => ProbeStepResult {
            name: "Secret reference".to_owned(),
            status: ProbeStepStatus::Warning,
            message: format!("No Secret Key attached for `{kind}`"),
            hint: Some(
                "Attach an envelope-encrypted Secret Key if this endpoint requires credentials or pinned TLS certificates."
                    .to_owned(),
            ),
            latency_ms: Some(elapsed_ms(step_start)),
        },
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
    }
    Ok(())
}

async fn probe_target(
    target: ProbeTarget,
    policy: ProbePolicy,
    budget: Duration,
) -> ProbeStepResult {
    let step_start = Instant::now();
    let connect_budget = budget.min(PROBE_CONNECT_TIMEOUT);

    match target {
        ProbeTarget::Tcp { host, port, label } => {
            if let Err(rejection) = validate_probe_hostname_classified(&host, policy) {
                return ProbeStepResult {
                    name: "Network reachable".to_owned(),
                    status: ProbeStepStatus::Fatal,
                    message: format!(
                        "Target `{label}` is blocked by SSRF policy ({})",
                        rejection.reason
                    ),
                    hint: Some(ssrf_rejection_hint(rejection.kind)),
                    latency_ms: Some(elapsed_ms(step_start)),
                };
            }
            if connect_budget.is_zero() {
                return ProbeStepResult {
                    name: "Network reachable".to_owned(),
                    status: ProbeStepStatus::Fatal,
                    message: format!("Timed out before connecting to `{label}`"),
                    hint: Some(
                        "Check network latency and firewall rules for the target host.".to_owned(),
                    ),
                    latency_ms: Some(elapsed_ms(step_start)),
                };
            }

            // Resolve DNS first within the probe timeout budget, validate every resolved IP, and
            // connect directly to a validated SocketAddr so DNS rebinding cannot redirect the TCP
            // handshake to an internal or cloud-metadata address.
            let resolved_addrs: Vec<SocketAddr> =
                match timeout(connect_budget, lookup_host((host.as_str(), port))).await {
                    Ok(Ok(addrs)) => addrs.collect(),
                    Ok(Err(io_err)) => {
                        return ProbeStepResult {
                            name: "Network reachable".to_owned(),
                            status: ProbeStepStatus::Fatal,
                            message: format!(
                                "DNS resolution for `{label}` failed ({})",
                                io_err.kind()
                            ),
                            hint: Some(
                                "Verify the hostname spelling and control-plane DNS configuration."
                                    .to_owned(),
                            ),
                            latency_ms: Some(elapsed_ms(step_start)),
                        };
                    }
                    Err(_) => {
                        return ProbeStepResult {
                            name: "Network reachable".to_owned(),
                            status: ProbeStepStatus::Fatal,
                            message: format!(
                                "DNS resolution for `{label}` timed out after {} ms",
                                elapsed_ms(step_start)
                            ),
                            hint: Some(
                                "Verify DNS responsiveness from the control-plane network."
                                    .to_owned(),
                            ),
                            latency_ms: Some(elapsed_ms(step_start)),
                        };
                    }
                };

            if resolved_addrs.is_empty() {
                return ProbeStepResult {
                    name: "Network reachable".to_owned(),
                    status: ProbeStepStatus::Fatal,
                    message: format!("DNS resolution for `{label}` returned no addresses"),
                    hint: Some(
                        "Verify the hostname has a valid A or AAAA DNS record.".to_owned(),
                    ),
                    latency_ms: Some(elapsed_ms(step_start)),
                };
            }

            for addr in &resolved_addrs {
                if let Err(rejection) = validate_probe_ip_classified(addr.ip(), policy) {
                    return ProbeStepResult {
                        name: "Network reachable".to_owned(),
                        status: ProbeStepStatus::Fatal,
                        message: format!(
                            "Target `{label}` resolved to a blocked address ({})",
                            rejection.reason
                        ),
                        hint: Some(ssrf_rejection_hint(rejection.kind)),
                        latency_ms: Some(elapsed_ms(step_start)),
                    };
                }
            }

            let mut last_err_kind: Option<std::io::ErrorKind> = None;
            let mut timed_out = false;
            for addr in resolved_addrs {
                let remaining = connect_budget.saturating_sub(step_start.elapsed());
                if remaining.is_zero() {
                    timed_out = true;
                    break;
                }
                match timeout(remaining, TcpStream::connect(addr)).await {
                    Ok(Ok(_stream)) => {
                        return ProbeStepResult {
                            name: "Network reachable".to_owned(),
                            status: ProbeStepStatus::Pass,
                            message: format!(
                                "TCP handshake to `{label}` succeeded in {} ms",
                                elapsed_ms(step_start)
                            ),
                            hint: None,
                            latency_ms: Some(elapsed_ms(step_start)),
                        };
                    }
                    Ok(Err(io_err)) => {
                        last_err_kind = Some(io_err.kind());
                    }
                    Err(_) => {
                        timed_out = true;
                        break;
                    }
                }
            }

            if timed_out {
                ProbeStepResult {
                    name: "Network reachable".to_owned(),
                    status: ProbeStepStatus::Fatal,
                    message: format!(
                        "TCP connection to `{label}` timed out after {} ms",
                        elapsed_ms(step_start)
                    ),
                    hint: Some(
                        "Verify the host is reachable from the control plane and no firewall is dropping SYN packets."
                            .to_owned(),
                    ),
                    latency_ms: Some(elapsed_ms(step_start)),
                }
            } else {
                ProbeStepResult {
                    name: "Network reachable".to_owned(),
                    status: ProbeStepStatus::Fatal,
                    message: format!(
                        "TCP connection to `{label}` failed ({})",
                        last_err_kind.unwrap_or(std::io::ErrorKind::Other)
                    ),
                    hint: Some(
                        "Verify the hostname, port, DNS resolution, and firewall/security-group rules."
                            .to_owned(),
                    ),
                    latency_ms: Some(elapsed_ms(step_start)),
                }
            }
        }
        ProbeTarget::LocalFile => ProbeStepResult {
            name: "Storage reachable".to_owned(),
            status: ProbeStepStatus::Warning,
            message:
                "Local backup path parsed; local files are verified by workers at discovery time"
                    .to_owned(),
            hint: Some(
                "Ensure worker nodes have read permissions inside --allowed-backup-dir; the control plane does not probe local filesystems."
                    .to_owned(),
            ),
            latency_ms: Some(elapsed_ms(step_start)),
        },
        ProbeTarget::CloudUri { scheme, bucket } => ProbeStepResult {
            name: "Storage reachable".to_owned(),
            status: ProbeStepStatus::Warning,
            message: format!(
                "Object-store URI parsed (`{scheme}://{bucket}`); bucket access is verified by workers at discovery time"
            ),
            hint: Some(
                "Ensure worker workload identity or the attached Secret Key has read/write permissions for this bucket."
                    .to_owned(),
            ),
            latency_ms: Some(elapsed_ms(step_start)),
        },
    }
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
    let trimmed = uri.trim();
    if trimmed.is_empty() {
        return None;
    }
    if !trimmed.contains("://") {
        return Some(ProbeTarget::LocalFile);
    }
    if let Some((host, port)) = parse_http_host_port(trimmed) {
        return Some(ProbeTarget::Tcp {
            label: format!("{host}:{port}"),
            host,
            port,
        });
    }
    let (scheme, rest) = trimmed.split_once("://")?;
    if scheme.eq_ignore_ascii_case("file") {
        return Some(ProbeTarget::LocalFile);
    }
    let bucket = rest.split('/').next().unwrap_or("").trim();
    if bucket.is_empty() {
        return None;
    }
    Some(ProbeTarget::CloudUri {
        scheme: scheme.to_ascii_lowercase(),
        bucket: bucket.to_owned(),
    })
}

fn remaining_budget(started: Instant) -> Duration {
    PROBE_TOTAL_TIMEOUT.saturating_sub(started.elapsed())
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

fn finalize_response(steps: Vec<ProbeStepResult>, started: Instant) -> ConnectionTestResponse {
    finalize_response_with_meta(steps, elapsed_ms(started), None, None)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::store_memory::InMemoryStore;

    #[tokio::test]
    async fn connection_probe_skips_reachability_on_config_failure_and_checks_secret() {
        let store = InMemoryStore::new();
        let req = TestConnectionRequest {
            name: None,
            kind: "postgres".to_owned(),
            config: json!({ "database": "claims" }),
            secret_id: None,
        };

        let resp = probe_connection_with_policy(&store, &req, ProbePolicy::strict()).await;

        assert!(!resp.ok);
        assert_eq!(resp.status, ProbeStepStatus::Fatal);
        assert_eq!(resp.steps.len(), 3);
        assert_eq!(resp.steps[0].name, "Configuration valid");
        assert_eq!(resp.steps[0].status, ProbeStepStatus::Fatal);
        assert_eq!(resp.steps[1].name, "Secret reference");
        assert_eq!(resp.steps[1].status, ProbeStepStatus::Warning);
        assert_eq!(resp.steps[2].name, "Network reachable");
        assert_eq!(resp.steps[2].status, ProbeStepStatus::Fatal);
        assert_eq!(
            resp.steps[2].message,
            "Skipped reachability check because configuration validation failed"
        );
        assert_eq!(
            resp.steps[2].hint.as_deref(),
            Some("Fix the required configuration fields above and re-run the test.")
        );
        assert_eq!(resp.steps[2].latency_ms, Some(0));
    }

    #[tokio::test]
    async fn sink_probe_skips_reachability_on_config_failure_and_checks_secret() {
        let store = InMemoryStore::new();
        let req = TestSinkRequest {
            name: None,
            kind: "clickhouse".to_owned(),
            object_store_url: None,
            config: json!({ "database": "clinical" }),
            secret_id: None,
        };

        let resp = probe_sink_with_policy(&store, &req, ProbePolicy::strict()).await;

        assert!(!resp.ok);
        assert_eq!(resp.status, ProbeStepStatus::Fatal);
        assert_eq!(resp.steps.len(), 3);
        assert_eq!(resp.steps[0].name, "Configuration valid");
        assert_eq!(resp.steps[0].status, ProbeStepStatus::Fatal);
        assert_eq!(resp.steps[1].name, "Secret reference");
        assert_eq!(resp.steps[1].status, ProbeStepStatus::Warning);
        assert_eq!(resp.steps[2].name, "Network reachable");
        assert_eq!(resp.steps[2].status, ProbeStepStatus::Fatal);
        assert_eq!(
            resp.steps[2].message,
            "Skipped reachability check because configuration validation failed"
        );
        assert_eq!(
            resp.steps[2].hint.as_deref(),
            Some("Fix the required sink configuration fields above and re-run the test.")
        );
        assert_eq!(resp.steps[2].latency_ms, Some(0));
    }

    #[tokio::test]
    async fn orchestrator_passes_reachability_when_no_target_is_required() {
        let store = InMemoryStore::new();
        let cases = [
            (
                ProbeJobTargetKind::Connection,
                CONNECTION_PROBE_MESSAGES,
                "No network endpoint probe required for this configuration",
            ),
            (
                ProbeJobTargetKind::Sink,
                SINK_PROBE_MESSAGES,
                "No network endpoint probe required for this sink configuration",
            ),
        ];

        for (target_kind, messages, expected_message) in cases {
            let resp = run_probe_with_policy(
                &store,
                target_kind,
                "synthetic",
                None,
                ProbePolicy::strict(),
                messages,
                || {
                    (
                        ProbeStepResult {
                            name: "Configuration valid".to_owned(),
                            status: ProbeStepStatus::Pass,
                            message: "Valid".to_owned(),
                            hint: None,
                            latency_ms: Some(0),
                        },
                        None,
                        None,
                    )
                },
            )
            .await;

            assert!(!resp.ok);
            assert_eq!(resp.status, ProbeStepStatus::Warning);
            assert_eq!(resp.steps.len(), 3);
            assert_eq!(resp.steps[2].name, "Network reachable");
            assert_eq!(resp.steps[2].status, ProbeStepStatus::Pass);
            assert_eq!(resp.steps[2].message, expected_message);
            assert_eq!(resp.steps[2].hint, None);
            assert_eq!(resp.steps[2].latency_ms, Some(0));
        }
    }

    #[test]
    fn timeout_step_preserves_connection_and_sink_messages() {
        let conn_step = timeout_step(CONNECTION_PROBE_MESSAGES, 5000);
        assert_eq!(conn_step.name, "Probe timeout");
        assert_eq!(conn_step.status, ProbeStepStatus::Fatal);
        assert_eq!(
            conn_step.message,
            format!(
                "Synchronous connection test exceeded the {} s timeout cap",
                PROBE_TOTAL_TIMEOUT.as_secs()
            )
        );
        assert_eq!(
            conn_step.hint.as_deref(),
            Some(
                "Verify network firewall rules and endpoint responsiveness; unreachable hosts that drop packets will time out."
            )
        );
        assert_eq!(conn_step.latency_ms, Some(5000));

        let sink_step = timeout_step(SINK_PROBE_MESSAGES, 5000);
        assert_eq!(sink_step.name, "Probe timeout");
        assert_eq!(sink_step.status, ProbeStepStatus::Fatal);
        assert_eq!(
            sink_step.message,
            format!(
                "Synchronous sink test exceeded the {} s timeout cap",
                PROBE_TOTAL_TIMEOUT.as_secs()
            )
        );
        assert_eq!(
            sink_step.hint.as_deref(),
            Some("Verify sink endpoint reachability and network egress rules.")
        );
        assert_eq!(sink_step.latency_ms, Some(5000));
    }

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
        };
        let pg_pre = preflight_connection_probe(&store, &pg_req, ProbePolicy::strict()).await;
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
        };
        let cloud_pre = preflight_connection_probe(&store, &cloud_req, ProbePolicy::strict()).await;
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
        };
        let local_pre = preflight_connection_probe(&store, &local_req, ProbePolicy::strict()).await;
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
        };

        let resp = partial_leased_timeout_response(
            job,
            vec![],
            ProbeJobTargetKind::Connection,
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
        let admin = AuthUser { profile };

        let cred_secret = store
            .create_secret(
                &admin,
                CreateSecretRequest {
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

        // None -> Warning
        let none_res = check_secret_reference(
            &store,
            None,
            ProbeJobTargetKind::Connection,
            "postgres",
            true,
        )
        .await;
        assert_eq!(none_res.status, ProbeStepStatus::Warning);
        assert_eq!(none_res.message, "No Secret Key attached for `postgres`");

        // Unknown UUID -> Fatal missing message
        let missing_res = check_secret_reference(
            &store,
            Some(Uuid::new_v4()),
            ProbeJobTargetKind::Connection,
            "postgres",
            true,
        )
        .await;
        assert_eq!(missing_res.status, ProbeStepStatus::Fatal);
        assert_eq!(
            missing_res.message,
            "Secret reference was not found in Keys"
        );

        // Wrong purpose with can_read_keys = true -> Fatal with name/version/purpose
        let wrong_admin = check_secret_reference(
            &store,
            Some(tok_secret.id),
            ProbeJobTargetKind::Connection,
            "postgres",
            true,
        )
        .await;
        assert_eq!(wrong_admin.status, ProbeStepStatus::Fatal);
        assert!(wrong_admin.message.contains("tok-non-cred"));
        assert!(wrong_admin.message.contains("v1"));
        assert!(wrong_admin.message.contains("tokenization"));

        // Wrong purpose with can_read_keys = false -> Fatal redacted
        let wrong_redacted = check_secret_reference(
            &store,
            Some(tok_secret.id),
            ProbeJobTargetKind::Connection,
            "postgres",
            false,
        )
        .await;
        assert_eq!(wrong_redacted.status, ProbeStepStatus::Fatal);
        assert!(!wrong_redacted.message.contains("tok-non-cred"));
        assert!(
            wrong_redacted
                .message
                .starts_with("Referenced secret is not permitted for `postgres` credentials")
        );

        // Valid credential purpose with can_read_keys = true -> Pass with name/version
        let ok_admin = check_secret_reference(
            &store,
            Some(cred_secret.id),
            ProbeJobTargetKind::Connection,
            "postgres",
            true,
        )
        .await;
        assert_eq!(ok_admin.status, ProbeStepStatus::Pass);
        assert_eq!(
            ok_admin.message,
            "Envelope-encrypted key `pg-cred-secret` (v1) verified"
        );

        // Valid credential purpose with can_read_keys = false -> Pass redacted
        let ok_redacted = check_secret_reference(
            &store,
            Some(cred_secret.id),
            ProbeJobTargetKind::Connection,
            "postgres",
            false,
        )
        .await;
        assert_eq!(ok_redacted.status, ProbeStepStatus::Pass);
        assert_eq!(
            ok_redacted.message,
            "Envelope-encrypted credential key verified"
        );
    }
}
