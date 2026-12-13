//! Bounded synchronous connection and sink test probes.
//!
//! Each probe executes up to three fast, non-destructive steps capped at [`PROBE_TOTAL_TIMEOUT`]
//! (5 seconds total) so synchronous test requests never exhaust server worker threads:
//! 1. **Configuration schema & ADR 0008 check** — validates required connector fields and ensures
//!    no plaintext credentials or embedded URL credentials appear in `config` / `object_store_url`.
//! 2. **Secret reference verification** — verifies that `secret_id` (if provided) exists in the
//!    metadata key store without ever unwrapping or returning secret plaintext.
//! 3. **Network / storage reachability** — performs a bounded TCP handshake (or local path / URI
//!    verification for object-store URIs) within the remaining timeout budget.

use std::time::{Duration, Instant};

use tokio::net::TcpStream;
use tokio::time::timeout;
use uuid::Uuid;

use crate::models::{
    ConnectionTestResponse, ProbeStepResult, ProbeStepStatus, TestConnectionRequest,
    TestSinkRequest,
};
use crate::store::{MetadataStore, reject_credential_keys_in_config, validate_object_store_url};

/// Hard upper bound on total wall-clock execution time for any synchronous test probe (5 seconds).
pub const PROBE_TOTAL_TIMEOUT: Duration = Duration::from_secs(5);

/// Maximum duration allocated to a single TCP connect attempt within a probe.
const PROBE_CONNECT_TIMEOUT: Duration = Duration::from_secs(3);

/// Run a bounded synchronous multi-step test probe for a source connection configuration.
pub async fn probe_connection(
    store: &dyn MetadataStore,
    req: &TestConnectionRequest,
) -> ConnectionTestResponse {
    let started = Instant::now();
    let probe_future = run_connection_probe_steps(store, req, started);
    match timeout(PROBE_TOTAL_TIMEOUT, probe_future).await {
        Ok(steps) => finalize_response(steps, started),
        Err(_) => {
            let elapsed = elapsed_ms(started);
            finalize_response(
                vec![ProbeStepResult {
                    name: "Probe timeout".to_owned(),
                    status: ProbeStepStatus::Fatal,
                    message: format!(
                        "Synchronous connection test exceeded the {} s timeout cap",
                        PROBE_TOTAL_TIMEOUT.as_secs()
                    ),
                    hint: Some(
                        "Verify network firewall rules and endpoint responsiveness; unreachable hosts that drop packets will time out."
                            .to_owned(),
                    ),
                    latency_ms: Some(elapsed),
                }],
                started,
            )
        }
    }
}

/// Run a bounded synchronous multi-step test probe for a target sink configuration.
pub async fn probe_sink(
    store: &dyn MetadataStore,
    req: &TestSinkRequest,
) -> ConnectionTestResponse {
    let started = Instant::now();
    let probe_future = run_sink_probe_steps(store, req, started);
    match timeout(PROBE_TOTAL_TIMEOUT, probe_future).await {
        Ok(steps) => finalize_response(steps, started),
        Err(_) => {
            let elapsed = elapsed_ms(started);
            finalize_response(
                vec![ProbeStepResult {
                    name: "Probe timeout".to_owned(),
                    status: ProbeStepStatus::Fatal,
                    message: format!(
                        "Synchronous sink test exceeded the {} s timeout cap",
                        PROBE_TOTAL_TIMEOUT.as_secs()
                    ),
                    hint: Some(
                        "Verify sink endpoint reachability and network egress rules.".to_owned(),
                    ),
                    latency_ms: Some(elapsed),
                }],
                started,
            )
        }
    }
}

async fn run_connection_probe_steps(
    store: &dyn MetadataStore,
    req: &TestConnectionRequest,
    started: Instant,
) -> Vec<ProbeStepResult> {
    let mut steps = Vec::with_capacity(3);

    // Step 1: Configuration schema + ADR 0008 credential check
    let (config_step, target) = validate_connection_config(&req.kind, &req.config);
    let config_ok = config_step.status != ProbeStepStatus::Fatal;
    steps.push(config_step);

    // Step 2: Secret reference verification
    let secret_step = check_secret_reference(store, req.secret_id, req.kind.as_str()).await;
    steps.push(secret_step);

    // Step 3: Network / storage reachability
    let reachability_step = if !config_ok {
        ProbeStepResult {
            name: "Network reachable".to_owned(),
            status: ProbeStepStatus::Fatal,
            message: "Skipped reachability check because configuration validation failed"
                .to_owned(),
            hint: Some(
                "Fix the required configuration fields above and re-run the test.".to_owned(),
            ),
            latency_ms: Some(0),
        }
    } else if let Some(target) = target {
        probe_target(target, remaining_budget(started)).await
    } else {
        ProbeStepResult {
            name: "Network reachable".to_owned(),
            status: ProbeStepStatus::Pass,
            message: "No network endpoint probe required for this configuration".to_owned(),
            hint: None,
            latency_ms: Some(0),
        }
    };
    steps.push(reachability_step);

    steps
}

async fn run_sink_probe_steps(
    store: &dyn MetadataStore,
    req: &TestSinkRequest,
    started: Instant,
) -> Vec<ProbeStepResult> {
    let mut steps = Vec::with_capacity(3);

    // Step 1: Configuration schema + ADR 0008 credential check
    let (config_step, target) =
        validate_sink_config(&req.kind, req.object_store_url.as_deref(), &req.config);
    let config_ok = config_step.status != ProbeStepStatus::Fatal;
    steps.push(config_step);

    // Step 2: Secret reference verification
    let secret_step = check_secret_reference(store, req.secret_id, req.kind.as_str()).await;
    steps.push(secret_step);

    // Step 3: Network / storage reachability
    let reachability_step = if !config_ok {
        ProbeStepResult {
            name: "Network reachable".to_owned(),
            status: ProbeStepStatus::Fatal,
            message: "Skipped reachability check because configuration validation failed"
                .to_owned(),
            hint: Some(
                "Fix the required sink configuration fields above and re-run the test.".to_owned(),
            ),
            latency_ms: Some(0),
        }
    } else if let Some(target) = target {
        probe_target(target, remaining_budget(started)).await
    } else {
        ProbeStepResult {
            name: "Network reachable".to_owned(),
            status: ProbeStepStatus::Pass,
            message: "No network endpoint probe required for this sink configuration".to_owned(),
            hint: None,
            latency_ms: Some(0),
        }
    };
    steps.push(reachability_step);

    steps
}

enum ProbeTarget {
    Tcp {
        host: String,
        port: u16,
        label: String,
    },
    LocalFile {
        path: String,
    },
    CloudUri {
        scheme: String,
        bucket: String,
    },
}

fn validate_connection_config(
    kind: &str,
    config: &serde_json::Value,
) -> (ProbeStepResult, Option<ProbeTarget>) {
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
                Some(ProbeTarget::Tcp {
                    host: host.to_owned(),
                    port,
                    label: format!("{host}:{port}"),
                }),
            )
        }
        "mssql-bak" => {
            let uri = obj
                .get("uri")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("");
            if uri.is_empty() {
                return (
                    ProbeStepResult {
                        name: "Configuration valid".to_owned(),
                        status: ProbeStepStatus::Fatal,
                        message: "SQL Server backup connection requires a non-empty `uri`"
                            .to_owned(),
                        hint: Some(
                            "Provide a backup storage URI such as s3://bucket/prefix/, gs://bucket/prefix/, or file:///path/to/backups/."
                                .to_owned(),
                        ),
                        latency_ms: Some(0),
                    },
                    None,
                );
            }
            if let Err(err) = validate_object_store_url(uri) {
                return (
                    ProbeStepResult {
                        name: "Configuration valid".to_owned(),
                        status: ProbeStepStatus::Fatal,
                        message: err.to_string(),
                        hint: Some(
                            "Use an allowed URI scheme (s3://, gs://, az://, abfss://, file://, https://) without embedded credentials."
                                .to_owned(),
                        ),
                        latency_ms: Some(0),
                    },
                    None,
                );
            }
            let target = if let Some(endpoint) = obj
                .get("endpoint")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                match parse_http_host_port(endpoint) {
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
                                message: "Custom `endpoint` must be a valid http:// or https:// URL"
                                    .to_owned(),
                                hint: Some(
                                    "Specify an endpoint like https://s3.example.internal:9000 or leave blank for default cloud endpoints."
                                        .to_owned(),
                                ),
                                latency_ms: Some(0),
                            },
                            None,
                        );
                    }
                }
            } else {
                parse_uri_probe_target(uri)
            };
            (
                ProbeStepResult {
                    name: "Configuration valid".to_owned(),
                    status: ProbeStepStatus::Pass,
                    message: "Required SQL Server backup URI and ADR 0008 rules verified"
                        .to_owned(),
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
                message: format!("Unsupported source connector kind `{other}`"),
                hint: Some(
                    "Choose one of the supported source kinds: `mssql-bak` or `postgres`."
                        .to_owned(),
                ),
                latency_ms: Some(0),
            },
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
                .get("endpoint")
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
                            "Enter the ClickHouse HTTP(S) endpoint (for example http://clickhouse.internal:8123)."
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
                .get("catalog_uri")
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
    kind: &str,
) -> ProbeStepResult {
    let step_start = Instant::now();
    match secret_id {
        Some(id) => match store.list_secrets().await {
            Ok(secrets) => {
                if let Some(found) = secrets.into_iter().find(|s| s.id == id) {
                    ProbeStepResult {
                        name: "Secret reference".to_owned(),
                        status: ProbeStepStatus::Pass,
                        message: format!(
                            "Envelope-encrypted key `{}` (v{}) verified",
                            found.name, found.version
                        ),
                        hint: None,
                        latency_ms: Some(elapsed_ms(step_start)),
                    }
                } else {
                    ProbeStepResult {
                        name: "Secret reference".to_owned(),
                        status: ProbeStepStatus::Fatal,
                        message: format!("Secret reference `{id}` was not found in Keys"),
                        hint: Some(
                            "Select an existing key from the Secret Key dropdown or register one in Keys before saving."
                                .to_owned(),
                        ),
                        latency_ms: Some(elapsed_ms(step_start)),
                    }
                }
            }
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

async fn probe_target(target: ProbeTarget, budget: Duration) -> ProbeStepResult {
    let step_start = Instant::now();
    let connect_budget = budget.min(PROBE_CONNECT_TIMEOUT);

    match target {
        ProbeTarget::Tcp { host, port, label } => {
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
            match timeout(connect_budget, TcpStream::connect((host.as_str(), port))).await {
                Ok(Ok(_stream)) => ProbeStepResult {
                    name: "Network reachable".to_owned(),
                    status: ProbeStepStatus::Pass,
                    message: format!(
                        "TCP handshake to `{label}` succeeded in {} ms",
                        elapsed_ms(step_start)
                    ),
                    hint: None,
                    latency_ms: Some(elapsed_ms(step_start)),
                },
                Ok(Err(io_err)) => ProbeStepResult {
                    name: "Network reachable".to_owned(),
                    status: ProbeStepStatus::Fatal,
                    message: format!("TCP connection to `{label}` failed ({})", io_err.kind()),
                    hint: Some(
                        "Verify the hostname, port, DNS resolution, and firewall/security-group rules."
                            .to_owned(),
                    ),
                    latency_ms: Some(elapsed_ms(step_start)),
                },
                Err(_) => ProbeStepResult {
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
                },
            }
        }
        ProbeTarget::LocalFile { path } => {
            let path_for_fs = path.clone();
            let meta_res = tokio::task::spawn_blocking(move || std::fs::metadata(&path_for_fs)).await;
            match meta_res {
                Ok(Ok(_)) => ProbeStepResult {
                    name: "Storage reachable".to_owned(),
                    status: ProbeStepStatus::Pass,
                    message: format!("Local storage path `{path}` is accessible"),
                    hint: None,
                    latency_ms: Some(elapsed_ms(step_start)),
                },
                Ok(Err(io_err)) => ProbeStepResult {
                    name: "Storage reachable".to_owned(),
                    status: ProbeStepStatus::Fatal,
                    message: format!(
                        "Local storage path `{path}` is not accessible ({})",
                        io_err.kind()
                    ),
                    hint: Some(
                        "Verify the file:// path exists and is readable by the control-plane/worker process."
                            .to_owned(),
                    ),
                    latency_ms: Some(elapsed_ms(step_start)),
                },
                Err(_) => ProbeStepResult {
                    name: "Storage reachable".to_owned(),
                    status: ProbeStepStatus::Fatal,
                    message: format!("Failed to inspect local storage path `{path}`"),
                    hint: Some(
                        "Retry the test or verify control-plane filesystem permissions.".to_owned(),
                    ),
                    latency_ms: Some(elapsed_ms(step_start)),
                },
            }
        }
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

fn parse_http_host_port(url: &str) -> Option<(String, u16)> {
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
    if let Some(path) = trimmed.strip_prefix("file://") {
        return Some(ProbeTarget::LocalFile {
            path: path.to_owned(),
        });
    }
    if let Some((host, port)) = parse_http_host_port(trimmed) {
        return Some(ProbeTarget::Tcp {
            label: format!("{host}:{port}"),
            host,
            port,
        });
    }
    let (scheme, rest) = trimmed.split_once("://")?;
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

fn finalize_response(steps: Vec<ProbeStepResult>, started: Instant) -> ConnectionTestResponse {
    let mut status = ProbeStepStatus::Pass;
    for step in &steps {
        match step.status {
            ProbeStepStatus::Fatal => {
                status = ProbeStepStatus::Fatal;
                break;
            }
            ProbeStepStatus::Warning => {
                status = ProbeStepStatus::Warning;
            }
            ProbeStepStatus::Pass => {}
        }
    }
    ConnectionTestResponse {
        ok: status != ProbeStepStatus::Fatal,
        status,
        total_latency_ms: elapsed_ms(started),
        steps,
    }
}
