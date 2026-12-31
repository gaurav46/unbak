//! Built-in Model Context Protocol (MCP) stdio server for `unbak-cli`.
//!
//! Serves JSON-RPC 2.0 over newline-delimited stdin/stdout so AI coding and
//! operations agents (Claude Desktop, Claude Code, Cursor, VS Code Copilot)
//! can inspect and manage `unbak-server` resources using existing `unbak_pqt_`
//! tokens and CLI profiles.
//!
//! # Safety guarantees
//!
//! - All protocol messages are written to stdout as single-line JSON-RPC 2.0
//!   frames; diagnostic warnings are written exclusively to stderr.
//! - Every exposed tool carries explicit MCP annotations (`readOnlyHint`,
//!   `destructiveHint`, `idempotentHint`, `openWorldHint`).
//! - Destructive (`delete_*`) tools are disabled by default unless
//!   `--allow-destructive` is explicitly passed.
//! - `--read-only`, `--allow-tools`, `--deny-tools`, and `--allow-destructive`
//!   are enforced before any HTTP request leaves the CLI.
//! - High-risk identity, role, secret-material mutation, sample unmask, and
//!   four-eyes policy approval endpoints (`users:manage`, `roles:manage`,
//!   `samples:unmask`, `policies:approve`, `keys:manage`) are excluded from
//!   the MCP tool catalog.
//! - Raw `unbak_pqt_` tokens and control characters are scrubbed from all
//!   returned error messages.

#![forbid(unsafe_code)]

use std::collections::BTreeSet;

use anyhow::{Context, bail};
use clap::Args;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use unbak_server::models::{
    AbortRunRequest, CreateConnectionRequest, CreatePipelineRequest, CreatePolicyRequest,
    CreatePolicyVersionRequest, CreateSinkRequest, PolicyDefinition, PolicyEnvironment,
    StartRunRequest, TargetMode, UpdateConnectionRequest, UpdatePipelineRequest,
    UpdatePolicyRequest, UpdateSinkRequest,
};
use uuid::Uuid;

use crate::CliOutput;
use crate::client::{UnbakClient, sanitize_error_text};
use crate::config::{RemoteContextEnv, RemoteOverrides, resolve_remote_context};
use crate::remote::build_client;

/// Supported MCP protocol versions ordered from newest to oldest.
const SUPPORTED_PROTOCOL_VERSIONS: &[&str] = &["2025-06-18", "2025-03-26", "2024-11-05"];

/// Default MCP protocol version advertised when the client requests an unknown version.
const DEFAULT_PROTOCOL_VERSION: &str = "2025-03-26";

/// JSON-RPC 2.0 Parse Error code.
const JSONRPC_PARSE_ERROR: i64 = -32700;
/// JSON-RPC 2.0 Invalid Request code.
const JSONRPC_INVALID_REQUEST: i64 = -32600;
/// JSON-RPC 2.0 Method Not Found code.
const JSONRPC_METHOD_NOT_FOUND: i64 = -32601;
/// JSON-RPC 2.0 Invalid Params code.
const JSONRPC_INVALID_PARAMS: i64 = -32602;

/// Maximum characters preserved in sanitized MCP error messages.
const MAX_ERROR_CHARS: usize = 400;

/// Maximum raw byte length accepted for a single newline-delimited MCP JSON-RPC stdin frame (1 MiB).
///
/// Frames larger than this cap are drained to the next `\n` (or EOF) without buffering the
/// remainder in memory, and answered with a JSON-RPC `-32600` Invalid Request error.
pub const MAX_MCP_LINE_BYTES: usize = 1024 * 1024;

/// Arguments for `unbak mcp`.
#[derive(Debug, Default, Clone, Args)]
pub struct McpArgs {
    /// Expose only read-only tools and reject all mutating or destructive tool calls.
    #[arg(long, default_value_t = false)]
    pub read_only: bool,

    /// Comma-separated allowlist of MCP tool names to expose and allow.
    #[arg(long, value_delimiter = ',')]
    pub allow_tools: Option<Vec<String>>,

    /// Comma-separated denylist of MCP tool names to hide and reject (takes precedence over `--allow-tools`).
    #[arg(long, value_delimiter = ',')]
    pub deny_tools: Vec<String>,

    /// Explicitly enable destructive (`delete_*`) tools (disabled by default).
    #[arg(long, default_value_t = false)]
    pub allow_destructive: bool,
}

/// MCP tool safety and behavioral annotations (`ToolAnnotations`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct McpToolAnnotations {
    /// Human-readable display title for the tool.
    pub title: String,
    /// If `true`, the tool does not modify control-plane state.
    pub read_only_hint: bool,
    /// If `true`, the tool performs a destructive mutation (such as deletion).
    pub destructive_hint: bool,
    /// If `true`, repeated identical calls have no additional effect.
    pub idempotent_hint: bool,
    /// If `true`, the tool interacts with open-world external entities beyond the configured server.
    pub open_world_hint: bool,
}

/// MCP tool definition returned by `tools/list`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct McpToolDefinition {
    /// Stable tool identifier used in `tools/call`.
    pub name: String,
    /// Concise description of the tool and its RBAC/safety behavior.
    pub description: String,
    /// JSON Schema describing the tool's input arguments object.
    pub input_schema: Value,
    /// Safety annotations consumed by MCP agent clients.
    pub annotations: McpToolAnnotations,
}

/// Validated tool-filtering policy enforced on both `tools/list` and `tools/call`.
#[derive(Debug, Clone)]
pub struct McpToolPolicy {
    read_only: bool,
    allow_destructive: bool,
    allow_tools: Option<BTreeSet<String>>,
    deny_tools: BTreeSet<String>,
}

impl McpToolPolicy {
    /// Build and validate a tool-filtering policy from [`McpArgs`].
    ///
    /// Returns an error if `--allow-tools` or `--deny-tools` references an unknown tool name.
    pub fn from_args(args: &McpArgs) -> anyhow::Result<Self> {
        let known: BTreeSet<&'static str> = ALL_TOOL_NAMES.iter().copied().collect();

        let allow_tools = match &args.allow_tools {
            Some(list) => {
                let mut set = BTreeSet::new();
                for raw in list {
                    let name = raw.trim();
                    if name.is_empty() {
                        continue;
                    }
                    if !known.contains(name) {
                        bail!("unknown tool `{name}` in `--allow-tools`");
                    }
                    set.insert(name.to_owned());
                }
                Some(set)
            }
            None => None,
        };

        let mut deny_tools = BTreeSet::new();
        for raw in &args.deny_tools {
            let name = raw.trim();
            if name.is_empty() {
                continue;
            }
            if !known.contains(name) {
                bail!("unknown tool `{name}` in `--deny-tools`");
            }
            deny_tools.insert(name.to_owned());
        }

        Ok(Self {
            read_only: args.read_only,
            allow_destructive: args.allow_destructive,
            allow_tools,
            deny_tools,
        })
    }

    /// Check whether `tool` is allowed under this policy, returning a rejection reason if blocked.
    pub fn check(&self, tool: &McpToolDefinition) -> Result<(), String> {
        if self.read_only && !tool.annotations.read_only_hint {
            return Err(format!(
                "tool `{}` is blocked because `--read-only` mode is enabled",
                tool.name
            ));
        }
        if tool.annotations.destructive_hint && !self.allow_destructive {
            return Err(format!(
                "destructive tool `{}` is disabled by default; pass `--allow-destructive` to enable",
                tool.name
            ));
        }
        if self.deny_tools.contains(&tool.name) {
            return Err(format!("tool `{}` is blocked by `--deny-tools`", tool.name));
        }
        if let Some(allow) = &self.allow_tools
            && !allow.contains(&tool.name)
        {
            return Err(format!(
                "tool `{}` is not permitted by `--allow-tools`",
                tool.name
            ));
        }
        Ok(())
    }

    /// Return the filtered list of tools exposed to `tools/list`.
    #[must_use]
    pub fn visible_tools(&self) -> Vec<McpToolDefinition> {
        all_tool_definitions()
            .into_iter()
            .filter(|tool| self.check(tool).is_ok())
            .collect()
    }
}

/// Static list of all tool names in the MCP catalog (used for validation without allocations).
const ALL_TOOL_NAMES: &[&str] = &[
    "list_connections",
    "get_connection",
    "create_connection",
    "update_connection",
    "delete_connection",
    "list_sinks",
    "get_sink",
    "create_sink",
    "update_sink",
    "delete_sink",
    "list_policies",
    "get_policy",
    "create_policy",
    "update_policy",
    "list_policy_versions",
    "create_policy_version",
    "submit_policy_version",
    "list_pipelines",
    "get_pipeline",
    "create_pipeline",
    "update_pipeline",
    "delete_pipeline",
    "start_pipeline_run",
    "list_runs",
    "get_run",
    "get_run_compliance_report",
    "get_run_lineage",
    "abort_run",
    "list_keys",
    "get_key",
    "get_system_status",
    "get_governance_readiness",
];

/// In-process MCP JSON-RPC 2.0 server backed by [`UnbakClient`].
pub struct McpServer {
    client: UnbakClient,
    policy: McpToolPolicy,
    tools: Vec<McpToolDefinition>,
}

impl McpServer {
    /// Construct a new [`McpServer`] with the given HTTP client and tool policy.
    #[must_use]
    pub fn new(client: UnbakClient, policy: McpToolPolicy) -> Self {
        Self {
            client,
            policy,
            tools: all_tool_definitions(),
        }
    }

    /// Return the filtered tool definitions exposed by `tools/list`.
    #[must_use]
    pub fn visible_tools(&self) -> Vec<McpToolDefinition> {
        self.tools
            .iter()
            .filter(|tool| self.policy.check(tool).is_ok())
            .cloned()
            .collect()
    }

    /// Serve newline-delimited JSON-RPC 2.0 messages until `reader` reaches EOF.
    ///
    /// Every response is written as a single UTF-8 JSON line terminated by `\n`.
    /// Notifications (messages without an `id` field) never produce stdout output.
    /// Incoming frames larger than [`MAX_MCP_LINE_BYTES`] are drained to the next
    /// newline without unbounded allocation and answered with a JSON-RPC error.
    pub async fn serve_stdio<R, W>(&self, mut reader: R, mut writer: W) -> anyhow::Result<()>
    where
        R: AsyncBufRead + Unpin,
        W: AsyncWrite + Unpin,
    {
        let mut buf = Vec::new();
        loop {
            match read_bounded_line(&mut reader, &mut buf, MAX_MCP_LINE_BYTES)
                .await
                .context("failed to read MCP JSON-RPC message from stdin")?
            {
                BoundedLineRead::Eof => break,
                BoundedLineRead::Oversized => {
                    let resp = jsonrpc_error(
                        Value::Null,
                        JSONRPC_INVALID_REQUEST,
                        &format!(
                            "JSON-RPC frame exceeds maximum size of {MAX_MCP_LINE_BYTES} bytes"
                        ),
                    );
                    write_jsonrpc_frame(&mut writer, &resp).await?;
                }
                BoundedLineRead::Line => {
                    let Ok(line) = std::str::from_utf8(&buf) else {
                        let resp = jsonrpc_error(
                            Value::Null,
                            JSONRPC_PARSE_ERROR,
                            "JSON-RPC payload must be valid UTF-8",
                        );
                        write_jsonrpc_frame(&mut writer, &resp).await?;
                        continue;
                    };
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    if let Some(resp) = self.handle_raw_line(trimmed).await {
                        write_jsonrpc_frame(&mut writer, &resp).await?;
                    }
                }
            }
        }
        Ok(())
    }

    /// Process a single JSON-RPC 2.0 line and return an optional JSON-RPC response.
    ///
    /// Returns `None` for valid notifications (messages with no `id` key).
    pub async fn handle_raw_line(&self, raw: &str) -> Option<Value> {
        let parsed: Value = match serde_json::from_str(raw) {
            Ok(v) => v,
            Err(_) => {
                return Some(jsonrpc_error(
                    Value::Null,
                    JSONRPC_PARSE_ERROR,
                    "invalid JSON-RPC payload",
                ));
            }
        };

        let Some(obj) = parsed.as_object() else {
            return Some(jsonrpc_error(
                Value::Null,
                JSONRPC_INVALID_REQUEST,
                "JSON-RPC message must be a JSON object",
            ));
        };

        let id_opt = match obj.get("id") {
            None => None,
            Some(id) if is_valid_request_id(id) => Some(id.clone()),
            Some(_) => {
                return Some(jsonrpc_error(
                    Value::Null,
                    JSONRPC_INVALID_REQUEST,
                    "`id` field must be a string or integer",
                ));
            }
        };

        let jsonrpc_ok = obj
            .get("jsonrpc")
            .and_then(Value::as_str)
            .is_some_and(|v| v == "2.0");
        let Some(method) = obj.get("method").and_then(Value::as_str) else {
            return Some(jsonrpc_error(
                id_opt.unwrap_or(Value::Null),
                JSONRPC_INVALID_REQUEST,
                "missing or non-string `method` field",
            ));
        };
        if !jsonrpc_ok {
            return Some(jsonrpc_error(
                id_opt.unwrap_or(Value::Null),
                JSONRPC_INVALID_REQUEST,
                "`jsonrpc` field must be \"2.0\"",
            ));
        }

        // JSON-RPC 2.0 notifications omit `id` and must not emit a response.
        let id = id_opt?;

        let params = obj.get("params").cloned().unwrap_or_else(|| json!({}));

        match method {
            "initialize" => Some(jsonrpc_result(id, handle_initialize(&params))),
            "ping" => Some(jsonrpc_result(id, json!({}))),
            "tools/list" => Some(jsonrpc_result(id, json!({ "tools": self.visible_tools() }))),
            "tools/call" => Some(self.handle_tools_call(id, &params).await),
            other => Some(jsonrpc_error(
                id,
                JSONRPC_METHOD_NOT_FOUND,
                &format!("method not found: {}", sanitize_error_text(other, 64)),
            )),
        }
    }

    async fn handle_tools_call(&self, id: Value, params: &Value) -> Value {
        let Some(params_obj) = params.as_object() else {
            return jsonrpc_error(id, JSONRPC_INVALID_PARAMS, "`params` must be a JSON object");
        };
        let Some(tool_name) = params_obj.get("name").and_then(Value::as_str) else {
            return jsonrpc_error(
                id,
                JSONRPC_INVALID_PARAMS,
                "`params.name` must be a non-empty string",
            );
        };

        let Some(tool_def) = self.tools.iter().find(|t| t.name == tool_name) else {
            return jsonrpc_error(
                id,
                JSONRPC_INVALID_PARAMS,
                &format!("unknown tool: {}", sanitize_error_text(tool_name, 64)),
            );
        };

        if let Err(reason) = self.policy.check(tool_def) {
            return jsonrpc_error(id, JSONRPC_INVALID_PARAMS, &reason);
        }

        let empty_args = Map::new();
        let args_map = match params_obj.get("arguments") {
            None | Some(Value::Null) => &empty_args,
            Some(Value::Object(map)) => map,
            Some(_) => {
                return jsonrpc_error(
                    id,
                    JSONRPC_INVALID_PARAMS,
                    "`params.arguments` must be a JSON object",
                );
            }
        };

        match self.dispatch_tool(tool_def, args_map).await {
            Ok(payload) => {
                let text =
                    serde_json::to_string_pretty(&payload).unwrap_or_else(|_| payload.to_string());
                jsonrpc_result(
                    id,
                    json!({
                        "content": [{ "type": "text", "text": text }],
                        "isError": false
                    }),
                )
            }
            Err(ToolDispatchError::InvalidParams(msg)) => jsonrpc_error(
                id,
                JSONRPC_INVALID_PARAMS,
                &sanitize_error_text(&msg, MAX_ERROR_CHARS),
            ),
            Err(ToolDispatchError::Execution(err)) => {
                let sanitized = sanitize_error_text(&err.to_string(), MAX_ERROR_CHARS);
                jsonrpc_result(
                    id,
                    json!({
                        "content": [{ "type": "text", "text": sanitized }],
                        "isError": true
                    }),
                )
            }
        }
    }

    async fn dispatch_tool(
        &self,
        tool_def: &McpToolDefinition,
        args: &Map<String, Value>,
    ) -> Result<Value, ToolDispatchError> {
        validate_no_additional_properties(tool_def, args)?;
        match tool_def.name.as_str() {
            // ---- Connections ----
            "list_connections" => {
                let items = self.client.list_connections().await?;
                Ok(json!({ "connections": items }))
            }
            "get_connection" => {
                let id = req_uuid(args, "id")?;
                let item = self.client.get_connection(id).await?;
                to_json_value(&item)
            }
            "create_connection" => {
                let name = req_string(args, "name")?;
                let kind = req_string(args, "kind")?;
                let config = opt_object(args, "config")?.unwrap_or_else(|| json!({}));
                let secret_id = opt_uuid(args, "secret_id")?;
                let ssh_tunnel_secret_id = opt_uuid(args, "ssh_tunnel_secret_id")?;
                let worker_zone = opt_string(args, "worker_zone")?;
                let item = self
                    .client
                    .create_connection(&CreateConnectionRequest {
                        name,
                        kind,
                        config,
                        secret_id,
                        ssh_tunnel_secret_id,
                        worker_zone,
                    })
                    .await?;
                to_json_value(&item)
            }
            "update_connection" => {
                let id = req_uuid(args, "id")?;
                let name = opt_string(args, "name")?;
                let kind = opt_string(args, "kind")?;
                let config = opt_object(args, "config")?;
                let secret_id = opt_uuid(args, "secret_id")?.map(Some);
                let ssh_tunnel_secret_id = opt_uuid(args, "ssh_tunnel_secret_id")?.map(Some);
                let worker_zone = opt_string(args, "worker_zone")?.map(Some);
                let item = self
                    .client
                    .update_connection(
                        id,
                        &UpdateConnectionRequest {
                            name,
                            kind,
                            config,
                            secret_id,
                            ssh_tunnel_secret_id,
                            worker_zone,
                        },
                    )
                    .await?;
                to_json_value(&item)
            }
            "delete_connection" => {
                let id = req_uuid(args, "id")?;
                let resp = self.client.delete_connection(id).await?;
                to_json_value(&resp)
            }

            // ---- Sinks ----
            "list_sinks" => {
                let items = self.client.list_sinks().await?;
                Ok(json!({ "sinks": items }))
            }
            "get_sink" => {
                let id = req_uuid(args, "id")?;
                let item = self.client.get_sink(id).await?;
                to_json_value(&item)
            }
            "create_sink" => {
                let name = req_string(args, "name")?;
                let kind = req_string(args, "kind")?;
                let object_store_url = opt_string(args, "object_store_url")?;
                let config = opt_object(args, "config")?.unwrap_or_else(|| json!({}));
                let secret_id = opt_uuid(args, "secret_id")?;
                let ssh_tunnel_secret_id = opt_uuid(args, "ssh_tunnel_secret_id")?;
                let worker_zone = opt_string(args, "worker_zone")?;
                let item = self
                    .client
                    .create_sink(&CreateSinkRequest {
                        name,
                        kind,
                        object_store_url,
                        config,
                        secret_id,
                        ssh_tunnel_secret_id,
                        worker_zone,
                    })
                    .await?;
                to_json_value(&item)
            }
            "update_sink" => {
                let id = req_uuid(args, "id")?;
                let name = opt_string(args, "name")?;
                let kind = opt_string(args, "kind")?;
                let object_store_url = opt_string(args, "object_store_url")?.map(Some);
                let config = opt_object(args, "config")?;
                let secret_id = opt_uuid(args, "secret_id")?.map(Some);
                let ssh_tunnel_secret_id = opt_uuid(args, "ssh_tunnel_secret_id")?.map(Some);
                let worker_zone = opt_string(args, "worker_zone")?.map(Some);
                let item = self
                    .client
                    .update_sink(
                        id,
                        &UpdateSinkRequest {
                            name,
                            kind,
                            object_store_url,
                            config,
                            secret_id,
                            ssh_tunnel_secret_id,
                            worker_zone,
                        },
                    )
                    .await?;
                to_json_value(&item)
            }
            "delete_sink" => {
                let id = req_uuid(args, "id")?;
                let resp = self.client.delete_sink(id).await?;
                to_json_value(&resp)
            }

            // ---- Policies & Versions ----
            "list_policies" => {
                let include_archived = opt_bool(args, "include_archived")?.unwrap_or(false);
                let items = self.client.list_policies(include_archived).await?;
                Ok(json!({ "policies": items }))
            }
            "get_policy" => {
                let id = req_uuid(args, "id")?;
                let item = self.client.get_policy(id).await?;
                to_json_value(&item)
            }
            "create_policy" => {
                let name = req_string(args, "name")?;
                let description = opt_string(args, "description")?.unwrap_or_default();
                let connection_id = req_uuid(args, "connection_id")?;
                let sink_id = req_uuid(args, "sink_id")?;
                let environment = match opt_string(args, "environment")? {
                    Some(raw) => parse_policy_env(&raw)?,
                    None => PolicyEnvironment::LowerEnv,
                };
                let target_mode = match opt_string(args, "target_mode")? {
                    Some(raw) => parse_target_mode(&raw)?,
                    None => TargetMode::Lake,
                };
                let item = self
                    .client
                    .create_policy(&CreatePolicyRequest {
                        name,
                        description,
                        connection_id,
                        sink_id,
                        environment,
                        target_mode,
                    })
                    .await?;
                to_json_value(&item)
            }
            "update_policy" => {
                let id = req_uuid(args, "id")?;
                let name = opt_string(args, "name")?;
                let description = opt_string(args, "description")?;
                let item = self
                    .client
                    .update_policy(
                        id,
                        &UpdatePolicyRequest {
                            name,
                            description,
                            ..UpdatePolicyRequest::default()
                        },
                    )
                    .await?;
                to_json_value(&item)
            }
            "list_policy_versions" => {
                let policy_id = req_uuid(args, "policy_id")?;
                let items = self.client.list_policy_versions(policy_id).await?;
                Ok(json!({ "versions": items }))
            }
            "create_policy_version" => {
                let policy_id = req_uuid(args, "policy_id")?;
                let def_val = args.get("definition").cloned().ok_or_else(|| {
                    ToolDispatchError::InvalidParams(
                        "missing required parameter `definition`".to_owned(),
                    )
                })?;
                let definition: PolicyDefinition =
                    serde_json::from_value(def_val).map_err(|e| {
                        ToolDispatchError::InvalidParams(format!(
                            "invalid `definition` payload: {e}"
                        ))
                    })?;
                let item = self
                    .client
                    .create_policy_version(
                        policy_id,
                        &CreatePolicyVersionRequest {
                            definition,
                            override_patch: None,
                        },
                    )
                    .await?;
                to_json_value(&item)
            }
            "submit_policy_version" => {
                let policy_id = req_uuid(args, "policy_id")?;
                let version = req_u32(args, "version")?;
                let item = self
                    .client
                    .submit_policy_version(policy_id, version)
                    .await?;
                to_json_value(&item)
            }

            // ---- Pipelines ----
            "list_pipelines" => {
                let items = self.client.list_pipelines().await?;
                Ok(json!({ "pipelines": items }))
            }
            "get_pipeline" => {
                let id = req_uuid(args, "id")?;
                let item = self.client.get_pipeline(id).await?;
                to_json_value(&item)
            }
            "create_pipeline" => {
                let name = req_string(args, "name")?;
                let connection_id = req_uuid(args, "connection_id")?;
                let sink_id = req_uuid(args, "sink_id")?;
                let policy_id = req_uuid(args, "policy_id")?;
                let policy_version = req_u32(args, "policy_version")?;
                let target_mode = match opt_string(args, "target_mode")? {
                    Some(raw) => parse_target_mode(&raw)?,
                    None => TargetMode::Lake,
                };
                let schedule_cron = opt_string(args, "schedule_cron")?;
                let item = self
                    .client
                    .create_pipeline(&CreatePipelineRequest {
                        name,
                        connection_id,
                        sink_id,
                        policy_id,
                        policy_version,
                        target_mode,
                        drift_policy: None,
                        pre_run_freshness_check_enabled: None,
                        pre_run_freshness_limit_secs: None,
                        schedule_cron,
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
                to_json_value(&item)
            }
            "update_pipeline" => {
                let id = req_uuid(args, "id")?;
                let name = opt_string(args, "name")?;
                let policy_version = opt_u32(args, "policy_version")?;
                let item = self
                    .client
                    .update_pipeline(
                        id,
                        &UpdatePipelineRequest {
                            name,
                            policy_version,
                            ..UpdatePipelineRequest::default()
                        },
                    )
                    .await?;
                to_json_value(&item)
            }
            "delete_pipeline" => {
                let id = req_uuid(args, "id")?;
                let resp = self.client.delete_pipeline(id).await?;
                to_json_value(&resp)
            }
            "start_pipeline_run" => {
                let pipeline_id = req_uuid(args, "pipeline_id")?;
                let snapshot_id = opt_uuid(args, "snapshot_id")?;
                let partition_count = opt_u32(args, "partition_count")?;
                let run = self
                    .client
                    .start_run(
                        pipeline_id,
                        &StartRunRequest {
                            snapshot_id,
                            partition_count,
                            selected_tables: None,
                            diagnostic_logging: false,
                            diagnostic_reason: None,
                        },
                    )
                    .await?;
                to_json_value(&run)
            }

            // ---- Runs ----
            "list_runs" => {
                let pipeline_id = opt_uuid(args, "pipeline_id")?;
                let resp = self.client.list_runs(pipeline_id).await?;
                to_json_value(&resp)
            }
            "get_run" => {
                let id = req_uuid(args, "id")?;
                let run = self.client.get_run(id).await?;
                to_json_value(&run)
            }
            "get_run_compliance_report" => {
                let id = req_uuid(args, "id")?;
                let report = self.client.get_run_compliance_report(id).await?;
                to_json_value(&report)
            }
            "get_run_lineage" => {
                let id = req_uuid(args, "id")?;
                let edges = self.client.get_run_lineage(id).await?;
                Ok(json!({ "edges": edges }))
            }
            "abort_run" => {
                let id = req_uuid(args, "id")?;
                let reason = opt_string(args, "reason")?
                    .unwrap_or_else(|| "aborted via unbak mcp".to_owned());
                let run = self
                    .client
                    .abort_run(id, &AbortRunRequest { reason })
                    .await?;
                to_json_value(&run)
            }

            // ---- Keys metadata (read-only) ----
            "list_keys" => {
                let items = self.client.list_keys().await?;
                Ok(json!({ "keys": items }))
            }
            "get_key" => {
                let id = req_uuid(args, "id")?;
                let item = self.client.get_key(id).await?;
                to_json_value(&item)
            }

            // ---- System & governance ----
            "get_system_status" => {
                let status = self.client.get_system_status().await?;
                to_json_value(&status)
            }
            "get_governance_readiness" => {
                let readiness = self.client.get_governance_readiness().await?;
                to_json_value(&readiness)
            }

            other => Err(ToolDispatchError::InvalidParams(format!(
                "unknown tool `{other}`"
            ))),
        }
    }
}

/// Execute `unbak mcp`: resolve remote context, build the HTTP client, and serve MCP over stdio.
pub async fn run_mcp(
    args: McpArgs,
    overrides: &RemoteOverrides,
    env: &RemoteContextEnv,
) -> anyhow::Result<CliOutput> {
    let policy = McpToolPolicy::from_args(&args)?;
    let ctx = resolve_remote_context(overrides, env)?;
    let client = build_client(&ctx, false)?;
    if ctx.token.is_none() {
        eprintln!(
            "warning: no bearer token configured for profile `{}`; authenticated unbak-server tools will return HTTP 401 until `unbak auth login` or `UNBAK_TOKEN` is set",
            ctx.profile_name
        );
    }
    let server = McpServer::new(client, policy);
    let stdin = BufReader::new(tokio::io::stdin());
    let stdout = tokio::io::stdout();
    server.serve_stdio(stdin, stdout).await?;
    Ok(CliOutput {
        schema_version: "1".to_owned(),
        command: "mcp".to_owned(),
        data: json!({ "status": "stopped" }),
        human_text: String::new(),
    })
}

enum BoundedLineRead {
    Eof,
    Line,
    Oversized,
}

async fn read_bounded_line<R: AsyncBufRead + Unpin>(
    reader: &mut R,
    buf: &mut Vec<u8>,
    max_bytes: usize,
) -> std::io::Result<BoundedLineRead> {
    buf.clear();
    let mut oversized = false;
    let mut read_any = false;

    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            if !read_any {
                return Ok(BoundedLineRead::Eof);
            }
            return Ok(if oversized {
                BoundedLineRead::Oversized
            } else {
                BoundedLineRead::Line
            });
        }
        read_any = true;

        let (chunk_len, found_newline) = match available.iter().position(|&b| b == b'\n') {
            Some(idx) => (idx + 1, true),
            None => (available.len(), false),
        };

        if !oversized {
            if buf
                .len()
                .checked_add(chunk_len)
                .is_none_or(|total| total > max_bytes)
            {
                oversized = true;
                buf.clear();
            } else {
                buf.extend_from_slice(&available[..chunk_len]);
            }
        }

        reader.consume(chunk_len);
        if found_newline {
            return Ok(if oversized {
                BoundedLineRead::Oversized
            } else {
                BoundedLineRead::Line
            });
        }
    }
}

async fn write_jsonrpc_frame<W: AsyncWrite + Unpin>(
    writer: &mut W,
    resp: &Value,
) -> anyhow::Result<()> {
    let encoded = serde_json::to_string(resp).context("failed to encode JSON-RPC response")?;
    writer
        .write_all(encoded.as_bytes())
        .await
        .context("failed to write MCP JSON-RPC response to stdout")?;
    writer
        .write_all(b"\n")
        .await
        .context("failed to write newline delimiter to stdout")?;
    writer
        .flush()
        .await
        .context("failed to flush MCP JSON-RPC stdout")?;
    Ok(())
}

fn is_valid_request_id(id: &Value) -> bool {
    match id {
        Value::String(_) => true,
        Value::Number(n) => n.is_i64() || n.is_u64(),
        Value::Null | Value::Bool(_) | Value::Array(_) | Value::Object(_) => false,
    }
}

fn validate_no_additional_properties(
    tool_def: &McpToolDefinition,
    args: &Map<String, Value>,
) -> Result<(), ToolDispatchError> {
    if tool_def.input_schema.get("additionalProperties") != Some(&Value::Bool(false)) {
        return Ok(());
    }
    let allowed = tool_def
        .input_schema
        .get("properties")
        .and_then(Value::as_object);
    for key in args.keys() {
        let is_known = allowed.is_some_and(|props| props.contains_key(key));
        if !is_known {
            return Err(ToolDispatchError::InvalidParams(format!(
                "unexpected parameter `{}` for tool `{}`",
                sanitize_error_text(key, 64),
                tool_def.name
            )));
        }
    }
    Ok(())
}

enum ToolDispatchError {
    InvalidParams(String),
    Execution(anyhow::Error),
}

impl From<anyhow::Error> for ToolDispatchError {
    fn from(value: anyhow::Error) -> Self {
        Self::Execution(value)
    }
}

fn to_json_value<T: Serialize>(value: &T) -> Result<Value, ToolDispatchError> {
    serde_json::to_value(value).map_err(|e| {
        ToolDispatchError::Execution(anyhow::anyhow!("failed to serialize response: {e}"))
    })
}

fn handle_initialize(params: &Value) -> Value {
    let requested = params
        .get("protocolVersion")
        .and_then(Value::as_str)
        .unwrap_or(DEFAULT_PROTOCOL_VERSION);
    let protocol_version = if SUPPORTED_PROTOCOL_VERSIONS.contains(&requested) {
        requested
    } else {
        DEFAULT_PROTOCOL_VERSION
    };
    json!({
        "protocolVersion": protocol_version,
        "capabilities": {
            "tools": {
                "listChanged": false
            }
        },
        "serverInfo": {
            "name": "unbak",
            "version": env!("CARGO_PKG_VERSION")
        },
        "instructions": "Model Context Protocol server for unbak control-plane inspection and governed pipeline operations. All calls enforce unbak-server RBAC for the configured bearer token."
    })
}

fn jsonrpc_result(id: Value, result: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": result
    })
}

fn jsonrpc_error(id: Value, code: i64, message: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {
            "code": code,
            "message": message
        }
    })
}

fn req_string(args: &Map<String, Value>, field: &str) -> Result<String, ToolDispatchError> {
    let val = args.get(field).and_then(Value::as_str).ok_or_else(|| {
        ToolDispatchError::InvalidParams(format!(
            "missing or non-string required parameter `{field}`"
        ))
    })?;
    let trimmed = val.trim();
    if trimmed.is_empty() {
        return Err(ToolDispatchError::InvalidParams(format!(
            "parameter `{field}` must not be empty"
        )));
    }
    Ok(trimmed.to_owned())
}

fn opt_string(args: &Map<String, Value>, field: &str) -> Result<Option<String>, ToolDispatchError> {
    match args.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        Some(_) => Err(ToolDispatchError::InvalidParams(format!(
            "parameter `{field}` must be a string"
        ))),
    }
}

fn req_uuid(args: &Map<String, Value>, field: &str) -> Result<Uuid, ToolDispatchError> {
    let raw = req_string(args, field)?;
    Uuid::parse_str(&raw).map_err(|_| {
        ToolDispatchError::InvalidParams(format!("parameter `{field}` must be a valid UUID"))
    })
}

fn opt_uuid(args: &Map<String, Value>, field: &str) -> Result<Option<Uuid>, ToolDispatchError> {
    match opt_string(args, field)? {
        None => Ok(None),
        Some(raw) => Uuid::parse_str(raw.trim()).map(Some).map_err(|_| {
            ToolDispatchError::InvalidParams(format!("parameter `{field}` must be a valid UUID"))
        }),
    }
}

fn opt_bool(args: &Map<String, Value>, field: &str) -> Result<Option<bool>, ToolDispatchError> {
    match args.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Bool(b)) => Ok(Some(*b)),
        Some(_) => Err(ToolDispatchError::InvalidParams(format!(
            "parameter `{field}` must be a boolean"
        ))),
    }
}

fn req_u32(args: &Map<String, Value>, field: &str) -> Result<u32, ToolDispatchError> {
    let raw = args.get(field).and_then(Value::as_u64).ok_or_else(|| {
        ToolDispatchError::InvalidParams(format!(
            "missing or invalid unsigned integer parameter `{field}`"
        ))
    })?;
    u32::try_from(raw).map_err(|_| {
        ToolDispatchError::InvalidParams(format!("parameter `{field}` out of u32 range"))
    })
}

fn opt_u32(args: &Map<String, Value>, field: &str) -> Result<Option<u32>, ToolDispatchError> {
    match args.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => {
            let raw = v.as_u64().ok_or_else(|| {
                ToolDispatchError::InvalidParams(format!(
                    "parameter `{field}` must be an unsigned integer"
                ))
            })?;
            u32::try_from(raw).map(Some).map_err(|_| {
                ToolDispatchError::InvalidParams(format!("parameter `{field}` out of u32 range"))
            })
        }
    }
}

fn opt_object(args: &Map<String, Value>, field: &str) -> Result<Option<Value>, ToolDispatchError> {
    match args.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(v) if v.is_object() => Ok(Some(v.clone())),
        Some(_) => Err(ToolDispatchError::InvalidParams(format!(
            "parameter `{field}` must be a JSON object"
        ))),
    }
}

fn parse_policy_env(raw: &str) -> Result<PolicyEnvironment, ToolDispatchError> {
    match raw {
        "lower-env" => Ok(PolicyEnvironment::LowerEnv),
        "prod-analytics" => Ok(PolicyEnvironment::ProdAnalytics),
        other => Err(ToolDispatchError::InvalidParams(format!(
            "unsupported environment `{other}` (expected `lower-env` or `prod-analytics`)"
        ))),
    }
}

fn parse_target_mode(raw: &str) -> Result<TargetMode, ToolDispatchError> {
    match raw {
        "raw" => Ok(TargetMode::Raw),
        "lake" => Ok(TargetMode::Lake),
        other => Err(ToolDispatchError::InvalidParams(format!(
            "unsupported target_mode `{other}` (expected `raw` or `lake`)"
        ))),
    }
}

fn ann_read_only(title: &str) -> McpToolAnnotations {
    McpToolAnnotations {
        title: title.to_owned(),
        read_only_hint: true,
        destructive_hint: false,
        idempotent_hint: true,
        open_world_hint: false,
    }
}

fn ann_create(title: &str) -> McpToolAnnotations {
    McpToolAnnotations {
        title: title.to_owned(),
        read_only_hint: false,
        destructive_hint: false,
        idempotent_hint: false,
        open_world_hint: false,
    }
}

fn ann_update(title: &str) -> McpToolAnnotations {
    McpToolAnnotations {
        title: title.to_owned(),
        read_only_hint: false,
        destructive_hint: false,
        idempotent_hint: true,
        open_world_hint: false,
    }
}

fn ann_destructive(title: &str) -> McpToolAnnotations {
    McpToolAnnotations {
        title: title.to_owned(),
        read_only_hint: false,
        destructive_hint: true,
        idempotent_hint: true,
        open_world_hint: false,
    }
}

fn empty_schema() -> Value {
    json!({
        "type": "object",
        "properties": {},
        "additionalProperties": false
    })
}

fn id_schema(description: &str) -> Value {
    json!({
        "type": "object",
        "properties": {
            "id": {
                "type": "string",
                "format": "uuid",
                "description": description
            }
        },
        "required": ["id"],
        "additionalProperties": false
    })
}

/// Return the complete catalog of MCP tools supported by `unbak mcp`.
#[must_use]
pub fn all_tool_definitions() -> Vec<McpToolDefinition> {
    vec![
        // ---- Connections ----
        McpToolDefinition {
            name: "list_connections".to_owned(),
            description: "List registered source connections (requires `catalog:read`).".to_owned(),
            input_schema: empty_schema(),
            annotations: ann_read_only("List Connections"),
        },
        McpToolDefinition {
            name: "get_connection".to_owned(),
            description: "Get a single source connection by UUID (requires `catalog:read`)."
                .to_owned(),
            input_schema: id_schema("Source connection UUID."),
            annotations: ann_read_only("Get Connection"),
        },
        McpToolDefinition {
            name: "create_connection".to_owned(),
            description: "Create a new source connection with non-secret configuration and optional secret reference UUIDs (requires `connections:manage`).".to_owned(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "name": { "type": "string", "description": "Unique connection name." },
                    "kind": { "type": "string", "enum": ["mssql-bak", "postgres"], "description": "Source connector kind." },
                    "config": { "type": "object", "description": "Non-secret connector configuration object." },
                    "secret_id": { "type": "string", "format": "uuid", "description": "Optional encrypted credential secret UUID." },
                    "ssh_tunnel_secret_id": { "type": "string", "format": "uuid", "description": "Optional encrypted SSH tunnel secret UUID." },
                    "worker_zone": { "type": "string", "description": "Optional worker zone routing label." }
                },
                "required": ["name", "kind"],
                "additionalProperties": false
            }),
            annotations: ann_create("Create Connection"),
        },
        McpToolDefinition {
            name: "update_connection".to_owned(),
            description: "Update an existing source connection (requires `connections:manage`)."
                .to_owned(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "id": { "type": "string", "format": "uuid", "description": "Connection UUID." },
                    "name": { "type": "string", "description": "Optional updated connection name." },
                    "kind": { "type": "string", "enum": ["mssql-bak", "postgres"], "description": "Optional updated connector kind." },
                    "config": { "type": "object", "description": "Optional replacement non-secret configuration object." },
                    "secret_id": { "type": "string", "format": "uuid", "description": "Optional updated credential secret UUID." },
                    "ssh_tunnel_secret_id": { "type": "string", "format": "uuid", "description": "Optional updated SSH tunnel secret UUID." },
                    "worker_zone": { "type": "string", "description": "Optional updated worker zone routing label." }
                },
                "required": ["id"],
                "additionalProperties": false
            }),
            annotations: ann_update("Update Connection"),
        },
        McpToolDefinition {
            name: "delete_connection".to_owned(),
            description: "Delete an unused source connection by UUID (destructive; requires `--allow-destructive` and `connections:manage`).".to_owned(),
            input_schema: id_schema("Source connection UUID to delete."),
            annotations: ann_destructive("Delete Connection"),
        },

        // ---- Sinks ----
        McpToolDefinition {
            name: "list_sinks".to_owned(),
            description: "List registered target sinks (requires `catalog:read`).".to_owned(),
            input_schema: empty_schema(),
            annotations: ann_read_only("List Sinks"),
        },
        McpToolDefinition {
            name: "get_sink".to_owned(),
            description: "Get a single target sink by UUID (requires `catalog:read`).".to_owned(),
            input_schema: id_schema("Target sink UUID."),
            annotations: ann_read_only("Get Sink"),
        },
        McpToolDefinition {
            name: "create_sink".to_owned(),
            description: "Create a new target sink (requires `connections:manage`).".to_owned(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "name": { "type": "string", "description": "Unique sink name." },
                    "kind": { "type": "string", "enum": ["clickhouse", "iceberg"], "description": "Sink connector kind." },
                    "object_store_url": { "type": "string", "description": "Optional object-store warehouse URL for Iceberg lake sinks." },
                    "config": { "type": "object", "description": "Non-secret sink configuration object." },
                    "secret_id": { "type": "string", "format": "uuid", "description": "Optional encrypted credential secret UUID." },
                    "ssh_tunnel_secret_id": { "type": "string", "format": "uuid", "description": "Optional encrypted SSH tunnel secret UUID." },
                    "worker_zone": { "type": "string", "description": "Optional worker zone routing label." }
                },
                "required": ["name", "kind"],
                "additionalProperties": false
            }),
            annotations: ann_create("Create Sink"),
        },
        McpToolDefinition {
            name: "update_sink".to_owned(),
            description: "Update an existing target sink (requires `connections:manage`).".to_owned(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "id": { "type": "string", "format": "uuid", "description": "Sink UUID." },
                    "name": { "type": "string", "description": "Optional updated sink name." },
                    "kind": { "type": "string", "enum": ["clickhouse", "iceberg"], "description": "Optional updated sink kind." },
                    "object_store_url": { "type": "string", "description": "Optional updated object-store URL." },
                    "config": { "type": "object", "description": "Optional replacement non-secret configuration object." },
                    "secret_id": { "type": "string", "format": "uuid", "description": "Optional updated credential secret UUID." },
                    "ssh_tunnel_secret_id": { "type": "string", "format": "uuid", "description": "Optional updated SSH tunnel secret UUID." },
                    "worker_zone": { "type": "string", "description": "Optional updated worker zone routing label." }
                },
                "required": ["id"],
                "additionalProperties": false
            }),
            annotations: ann_update("Update Sink"),
        },
        McpToolDefinition {
            name: "delete_sink".to_owned(),
            description: "Delete an unused target sink by UUID (destructive; requires `--allow-destructive` and `connections:manage`).".to_owned(),
            input_schema: id_schema("Target sink UUID to delete."),
            annotations: ann_destructive("Delete Sink"),
        },

        // ---- Policies & Policy Versions ----
        McpToolDefinition {
            name: "list_policies".to_owned(),
            description: "List governance policies (requires `catalog:read`).".to_owned(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "include_archived": { "type": "boolean", "default": false, "description": "Include soft-archived policies." }
                },
                "additionalProperties": false
            }),
            annotations: ann_read_only("List Policies"),
        },
        McpToolDefinition {
            name: "get_policy".to_owned(),
            description: "Get a governance policy by UUID (requires `catalog:read`).".to_owned(),
            input_schema: id_schema("Policy UUID."),
            annotations: ann_read_only("Get Policy"),
        },
        McpToolDefinition {
            name: "create_policy".to_owned(),
            description: "Create a governance policy header bound to a connection and sink (requires `policies:author`).".to_owned(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "name": { "type": "string", "description": "Unique policy name." },
                    "description": { "type": "string", "description": "Optional human-readable description." },
                    "connection_id": { "type": "string", "format": "uuid", "description": "Source connection UUID." },
                    "sink_id": { "type": "string", "format": "uuid", "description": "Target sink UUID." },
                    "environment": { "type": "string", "enum": ["lower-env", "prod-analytics"], "default": "lower-env", "description": "Target environment." },
                    "target_mode": { "type": "string", "enum": ["raw", "lake"], "default": "lake", "description": "Target write mode." }
                },
                "required": ["name", "connection_id", "sink_id"],
                "additionalProperties": false
            }),
            annotations: ann_create("Create Policy"),
        },
        McpToolDefinition {
            name: "update_policy".to_owned(),
            description: "Update metadata on an active governance policy (requires `policies:author`).".to_owned(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "id": { "type": "string", "format": "uuid", "description": "Policy UUID." },
                    "name": { "type": "string", "description": "Optional updated policy name." },
                    "description": { "type": "string", "description": "Optional updated description." }
                },
                "required": ["id"],
                "additionalProperties": false
            }),
            annotations: ann_update("Update Policy"),
        },
        McpToolDefinition {
            name: "list_policy_versions".to_owned(),
            description: "List versions of a governance policy (requires `catalog:read`).".to_owned(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "policy_id": { "type": "string", "format": "uuid", "description": "Policy UUID." }
                },
                "required": ["policy_id"],
                "additionalProperties": false
            }),
            annotations: ann_read_only("List Policy Versions"),
        },
        McpToolDefinition {
            name: "create_policy_version".to_owned(),
            description: "Create a new draft policy version (requires `policies:author`; four-eyes approval is enforced separately on `unbak-server`).".to_owned(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "policy_id": { "type": "string", "format": "uuid", "description": "Policy UUID." },
                    "definition": { "type": "object", "description": "Declarative PolicyDefinition JSON object." }
                },
                "required": ["policy_id", "definition"],
                "additionalProperties": false
            }),
            annotations: ann_create("Create Policy Version"),
        },
        McpToolDefinition {
            name: "submit_policy_version".to_owned(),
            description: "Submit a draft policy version for peer four-eyes approval (requires `policies:author`).".to_owned(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "policy_id": { "type": "string", "format": "uuid", "description": "Policy UUID." },
                    "version": { "type": "integer", "minimum": 1, "description": "Draft policy version number." }
                },
                "required": ["policy_id", "version"],
                "additionalProperties": false
            }),
            annotations: ann_update("Submit Policy Version"),
        },

        // ---- Pipelines ----
        McpToolDefinition {
            name: "list_pipelines".to_owned(),
            description: "List configured pipelines (requires `catalog:read`).".to_owned(),
            input_schema: empty_schema(),
            annotations: ann_read_only("List Pipelines"),
        },
        McpToolDefinition {
            name: "get_pipeline".to_owned(),
            description: "Get a pipeline by UUID (requires `catalog:read`).".to_owned(),
            input_schema: id_schema("Pipeline UUID."),
            annotations: ann_read_only("Get Pipeline"),
        },
        McpToolDefinition {
            name: "create_pipeline".to_owned(),
            description: "Create a pipeline referencing an approved policy version (requires `pipelines:manage`).".to_owned(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "name": { "type": "string", "description": "Unique pipeline name." },
                    "connection_id": { "type": "string", "format": "uuid", "description": "Source connection UUID." },
                    "sink_id": { "type": "string", "format": "uuid", "description": "Target sink UUID." },
                    "policy_id": { "type": "string", "format": "uuid", "description": "Governance policy UUID." },
                    "policy_version": { "type": "integer", "minimum": 1, "description": "Approved policy version number." },
                    "target_mode": { "type": "string", "enum": ["raw", "lake"], "default": "lake", "description": "Target write mode." },
                    "schedule_cron": { "type": "string", "description": "Optional 5-field cron schedule." }
                },
                "required": ["name", "connection_id", "sink_id", "policy_id", "policy_version"],
                "additionalProperties": false
            }),
            annotations: ann_create("Create Pipeline"),
        },
        McpToolDefinition {
            name: "update_pipeline".to_owned(),
            description: "Update an idle pipeline (requires `pipelines:manage`).".to_owned(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "id": { "type": "string", "format": "uuid", "description": "Pipeline UUID." },
                    "name": { "type": "string", "description": "Optional updated pipeline name." },
                    "policy_version": { "type": "integer", "minimum": 1, "description": "Optional updated approved policy version number." }
                },
                "required": ["id"],
                "additionalProperties": false
            }),
            annotations: ann_update("Update Pipeline"),
        },
        McpToolDefinition {
            name: "delete_pipeline".to_owned(),
            description: "Delete an idle pipeline by UUID (destructive; requires `--allow-destructive` and `pipelines:manage`).".to_owned(),
            input_schema: id_schema("Pipeline UUID to delete."),
            annotations: ann_destructive("Delete Pipeline"),
        },
        McpToolDefinition {
            name: "start_pipeline_run".to_owned(),
            description: "Trigger a new run for a pipeline (requires `runs:execute`).".to_owned(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "pipeline_id": { "type": "string", "format": "uuid", "description": "Pipeline UUID." },
                    "snapshot_id": { "type": "string", "format": "uuid", "description": "Optional source snapshot UUID." },
                    "partition_count": { "type": "integer", "minimum": 1, "description": "Optional deterministic partition count override." }
                },
                "required": ["pipeline_id"],
                "additionalProperties": false
            }),
            annotations: ann_create("Start Pipeline Run"),
        },

        // ---- Runs ----
        McpToolDefinition {
            name: "list_runs".to_owned(),
            description: "List pipeline runs, optionally filtered by pipeline UUID (requires `catalog:read`).".to_owned(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "pipeline_id": { "type": "string", "format": "uuid", "description": "Optional pipeline UUID filter." }
                },
                "additionalProperties": false
            }),
            annotations: ann_read_only("List Runs"),
        },
        McpToolDefinition {
            name: "get_run".to_owned(),
            description: "Get detailed status and partition metadata for a pipeline run (requires `catalog:read`).".to_owned(),
            input_schema: id_schema("Run UUID."),
            annotations: ann_read_only("Get Run"),
        },
        McpToolDefinition {
            name: "get_run_compliance_report".to_owned(),
            description: "Get the immutable compliance report for a committed run (requires `catalog:read`).".to_owned(),
            input_schema: id_schema("Run UUID."),
            annotations: ann_read_only("Get Run Compliance Report"),
        },
        McpToolDefinition {
            name: "get_run_lineage".to_owned(),
            description: "Get column-level transformation lineage edges for a pipeline run (requires `catalog:read`).".to_owned(),
            input_schema: id_schema("Run UUID."),
            annotations: ann_read_only("Get Run Lineage"),
        },
        McpToolDefinition {
            name: "abort_run".to_owned(),
            description: "Abort an in-progress pipeline run (requires `runs:execute`).".to_owned(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "id": { "type": "string", "format": "uuid", "description": "Run UUID." },
                    "reason": { "type": "string", "description": "Operational reason for aborting the run." }
                },
                "required": ["id"],
                "additionalProperties": false
            }),
            annotations: ann_update("Abort Run"),
        },

        // ---- Keys Metadata (read-only) ----
        McpToolDefinition {
            name: "list_keys".to_owned(),
            description: "List envelope-encrypted key/secret metadata references without plaintext (requires `keys:read`).".to_owned(),
            input_schema: empty_schema(),
            annotations: ann_read_only("List Key References"),
        },
        McpToolDefinition {
            name: "get_key".to_owned(),
            description: "Get metadata for a single key/secret reference without plaintext (requires `keys:read`).".to_owned(),
            input_schema: id_schema("Key/secret reference UUID."),
            annotations: ann_read_only("Get Key Reference"),
        },

        // ---- System & Governance ----
        McpToolDefinition {
            name: "get_system_status".to_owned(),
            description: "Inspect live `unbak-server` storage and worker fleet status (requires `catalog:read`).".to_owned(),
            input_schema: empty_schema(),
            annotations: ann_read_only("Get System Status"),
        },
        McpToolDefinition {
            name: "get_governance_readiness".to_owned(),
            description: "Inspect workspace governance readiness summary (requires `catalog:read`).".to_owned(),
            input_schema: empty_schema(),
            annotations: ann_read_only("Get Governance Readiness"),
        },
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalog_defines_accurate_annotations_and_excludes_high_risk_endpoints() {
        let tools = all_tool_definitions();
        assert_eq!(tools.len(), ALL_TOOL_NAMES.len());

        let mut names = BTreeSet::new();
        for tool in &tools {
            assert!(
                names.insert(tool.name.as_str()),
                "duplicate tool name: {}",
                tool.name
            );
            assert_eq!(
                tool.input_schema.get("type").and_then(Value::as_str),
                Some("object"),
                "tool {} must have object inputSchema",
                tool.name
            );
            assert!(
                tool.input_schema.get("properties").is_some(),
                "tool {} must define inputSchema.properties",
                tool.name
            );
            assert_eq!(
                tool.input_schema
                    .get("additionalProperties")
                    .and_then(Value::as_bool),
                Some(false),
                "tool {} must set inputSchema.additionalProperties=false",
                tool.name
            );
            if tool.name.starts_with("delete_") {
                assert!(
                    tool.annotations.destructive_hint && !tool.annotations.read_only_hint,
                    "delete tool {} must have destructiveHint=true and readOnlyHint=false",
                    tool.name
                );
            } else {
                assert!(
                    !tool.annotations.destructive_hint,
                    "non-delete tool {} should have destructiveHint=false",
                    tool.name
                );
            }
            if tool.name.starts_with("list_") || tool.name.starts_with("get_") {
                assert!(
                    tool.annotations.read_only_hint,
                    "read tool {} must have readOnlyHint=true",
                    tool.name
                );
            }
        }

        let expected_names: BTreeSet<&str> = ALL_TOOL_NAMES.iter().copied().collect();
        assert_eq!(names, expected_names);

        // High-risk identity, role, secret-material mutation, sample unmask, and policy approval
        // endpoints must never be present in the catalog.
        for forbidden in [
            "approve_policy_version",
            "reject_policy_version",
            "unmask_sample",
            "create_user",
            "delete_user",
            "create_role",
            "create_key",
            "delete_key",
            "rotate_key",
        ] {
            assert!(
                !names.contains(forbidden),
                "high-risk tool {forbidden} must not be exposed"
            );
        }
    }

    #[test]
    fn policy_enforces_read_only_destructive_guard_and_allow_deny_lists() {
        // Default: destructive tools are hidden.
        let default_policy = McpToolPolicy::from_args(&McpArgs::default()).expect("default policy");
        let default_names: BTreeSet<String> = default_policy
            .visible_tools()
            .into_iter()
            .map(|t| t.name)
            .collect();
        assert!(default_names.contains("list_connections"));
        assert!(default_names.contains("create_connection"));
        assert!(!default_names.contains("delete_connection"));
        assert!(!default_names.contains("delete_sink"));
        assert!(!default_names.contains("delete_pipeline"));

        // --allow-destructive enables delete_* tools.
        let destructive_policy = McpToolPolicy::from_args(&McpArgs {
            allow_destructive: true,
            ..McpArgs::default()
        })
        .expect("destructive policy");
        let destructive_names: BTreeSet<String> = destructive_policy
            .visible_tools()
            .into_iter()
            .map(|t| t.name)
            .collect();
        assert!(destructive_names.contains("delete_connection"));
        assert!(destructive_names.contains("delete_sink"));
        assert!(destructive_names.contains("delete_pipeline"));

        // --read-only hides all mutating tools even if --allow-destructive is also set.
        let ro_policy = McpToolPolicy::from_args(&McpArgs {
            read_only: true,
            allow_destructive: true,
            ..McpArgs::default()
        })
        .expect("read-only policy");
        let ro_tools = ro_policy.visible_tools();
        assert!(!ro_tools.is_empty());
        assert!(ro_tools.iter().all(|t| t.annotations.read_only_hint));

        // --allow-tools + --deny-tools: deny wins and destructive guard still blocks deletes.
        let scoped_policy = McpToolPolicy::from_args(&McpArgs {
            read_only: false,
            allow_tools: Some(vec![
                "list_connections".to_owned(),
                "start_pipeline_run".to_owned(),
                "delete_pipeline".to_owned(),
            ]),
            deny_tools: vec!["start_pipeline_run".to_owned()],
            allow_destructive: false,
        })
        .expect("scoped policy");
        let scoped_names: Vec<String> = scoped_policy
            .visible_tools()
            .into_iter()
            .map(|t| t.name)
            .collect();
        assert_eq!(scoped_names, vec!["list_connections".to_owned()]);
    }

    #[test]
    fn policy_rejects_unknown_tool_names() {
        let err = McpToolPolicy::from_args(&McpArgs {
            allow_tools: Some(vec!["not_a_real_tool".to_owned()]),
            ..McpArgs::default()
        })
        .expect_err("unknown allow tool must fail");
        assert!(err.to_string().contains("not_a_real_tool"));

        let err = McpToolPolicy::from_args(&McpArgs {
            deny_tools: vec!["approve_policy_version".to_owned()],
            ..McpArgs::default()
        })
        .expect_err("unknown deny tool must fail");
        assert!(err.to_string().contains("approve_policy_version"));
    }

    #[tokio::test]
    async fn stdio_framing_handles_notifications_parse_errors_and_unknown_methods() {
        let client = UnbakClient::new("http://127.0.0.1:1", None).expect("client");
        let policy = McpToolPolicy::from_args(&McpArgs {
            read_only: true,
            ..McpArgs::default()
        })
        .expect("policy");
        let server = McpServer::new(client, policy);

        let input = concat!(
            "\n",
            "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\",\"params\":{\"protocolVersion\":\"2025-03-26\"}}\n",
            "{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}\n",
            "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"ping\"}\n",
            "not-valid-json\n",
            "{\"jsonrpc\":\"2.0\",\"id\":\"req-3\",\"method\":\"unknown/method\"}\n"
        );

        let mut output = Vec::new();
        server
            .serve_stdio(input.as_bytes(), &mut output)
            .await
            .expect("serve_stdio");

        let out_str = String::from_utf8(output).expect("valid utf8");
        let lines: Vec<&str> = out_str.lines().collect();
        // 4 responses (notification and blank line produce no output)
        assert_eq!(lines.len(), 4, "unexpected output lines: {lines:?}");

        let r1: Value = serde_json::from_str(lines[0]).expect("resp 1");
        assert_eq!(r1["id"], 1);
        assert_eq!(r1["result"]["protocolVersion"], "2025-03-26");
        assert_eq!(r1["result"]["serverInfo"]["name"], "unbak");

        let r2: Value = serde_json::from_str(lines[1]).expect("resp 2");
        assert_eq!(r2["id"], 2);
        assert_eq!(r2["result"], json!({}));

        let r3: Value = serde_json::from_str(lines[2]).expect("resp 3");
        assert_eq!(r3["id"], Value::Null);
        assert_eq!(r3["error"]["code"], JSONRPC_PARSE_ERROR);

        let r4: Value = serde_json::from_str(lines[3]).expect("resp 4");
        assert_eq!(r4["id"], "req-3");
        assert_eq!(r4["error"]["code"], JSONRPC_METHOD_NOT_FOUND);
    }

    #[tokio::test]
    async fn stdio_framing_bounds_oversized_frames_and_recovers_on_next_line() {
        let client = UnbakClient::new("http://127.0.0.1:1", None).expect("client");
        let policy = McpToolPolicy::from_args(&McpArgs {
            read_only: true,
            ..McpArgs::default()
        })
        .expect("policy");
        let server = McpServer::new(client, policy);

        let mut input = Vec::new();
        // Frame 1: exceeds MAX_MCP_LINE_BYTES and is terminated by '\n'.
        input.extend(std::iter::repeat_n(b'a', MAX_MCP_LINE_BYTES + 128));
        input.push(b'\n');
        // Frame 2: valid ping after the drained oversized frame.
        input.extend_from_slice(b"{\"jsonrpc\":\"2.0\",\"id\":7,\"method\":\"ping\"}\n");
        // Frame 3: invalid UTF-8 line.
        input.extend_from_slice(&[0xff, 0xfe, b'\n']);
        // Frame 4: oversized unterminated frame at EOF.
        input.extend(std::iter::repeat_n(b'b', MAX_MCP_LINE_BYTES + 64));

        let mut output = Vec::new();
        server
            .serve_stdio(input.as_slice(), &mut output)
            .await
            .expect("serve_stdio");

        let out_str = String::from_utf8(output).expect("valid utf8");
        let lines: Vec<&str> = out_str.lines().collect();
        assert_eq!(lines.len(), 4, "unexpected output lines: {lines:?}");

        let r1: Value = serde_json::from_str(lines[0]).expect("resp 1");
        assert_eq!(r1["id"], Value::Null);
        assert_eq!(r1["error"]["code"], JSONRPC_INVALID_REQUEST);
        assert!(
            r1["error"]["message"]
                .as_str()
                .unwrap_or("")
                .contains("exceeds maximum size")
        );

        let r2: Value = serde_json::from_str(lines[1]).expect("resp 2");
        assert_eq!(r2["id"], 7);
        assert_eq!(r2["result"], json!({}));

        let r3: Value = serde_json::from_str(lines[2]).expect("resp 3");
        assert_eq!(r3["id"], Value::Null);
        assert_eq!(r3["error"]["code"], JSONRPC_PARSE_ERROR);

        let r4: Value = serde_json::from_str(lines[3]).expect("resp 4");
        assert_eq!(r4["id"], Value::Null);
        assert_eq!(r4["error"]["code"], JSONRPC_INVALID_REQUEST);
    }

    #[tokio::test]
    async fn handle_raw_line_rejects_non_scalar_and_null_request_ids() {
        let client = UnbakClient::new("http://127.0.0.1:1", None).expect("client");
        let policy = McpToolPolicy::from_args(&McpArgs::default()).expect("policy");
        let server = McpServer::new(client, policy);

        for raw in [
            r#"{"jsonrpc":"2.0","id":null,"method":"ping"}"#,
            r#"{"jsonrpc":"2.0","id":true,"method":"ping"}"#,
            r#"{"jsonrpc":"2.0","id":[1],"method":"ping"}"#,
            r#"{"jsonrpc":"2.0","id":{"k":"v"},"method":"ping"}"#,
            r#"{"jsonrpc":"2.0","id":1.5,"method":"ping"}"#,
        ] {
            let resp = server
                .handle_raw_line(raw)
                .await
                .expect("invalid id must emit JSON-RPC error");
            assert_eq!(resp["id"], Value::Null, "raw={raw}");
            assert_eq!(resp["error"]["code"], JSONRPC_INVALID_REQUEST, "raw={raw}");
        }
    }

    #[tokio::test]
    async fn dispatch_tool_rejects_additional_properties_before_http() {
        let client = UnbakClient::new("http://127.0.0.1:1", None).expect("client");
        let policy = McpToolPolicy::from_args(&McpArgs::default()).expect("policy");
        let server = McpServer::new(client, policy);

        let resp = server
            .handle_raw_line(
                r#"{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"name":"list_connections","arguments":{"unexpected_flag":true}}}"#,
            )
            .await
            .expect("response");
        assert_eq!(resp["id"], 10);
        assert_eq!(resp["error"]["code"], JSONRPC_INVALID_PARAMS);
        assert!(
            resp["error"]["message"]
                .as_str()
                .unwrap_or("")
                .contains("unexpected parameter `unexpected_flag`")
        );

        let resp2 = server
            .handle_raw_line(
                r#"{"jsonrpc":"2.0","id":11,"method":"tools/call","params":{"name":"get_connection","arguments":{"id":"00000000-0000-0000-0000-000000000001","extra":"nope"}}}"#,
            )
            .await
            .expect("response");
        assert_eq!(resp2["id"], 11);
        assert_eq!(resp2["error"]["code"], JSONRPC_INVALID_PARAMS);
        assert!(
            resp2["error"]["message"]
                .as_str()
                .unwrap_or("")
                .contains("unexpected parameter `extra`")
        );
    }
}
