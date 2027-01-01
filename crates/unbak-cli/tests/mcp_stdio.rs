//! End-to-end integration tests for `unbak mcp` stdio server against a live
//! TCP-bound `unbak-server` and mock error-injection HTTP servers.

#![forbid(unsafe_code)]
#![expect(clippy::expect_used)]

use std::collections::BTreeSet;
use std::io::Write as _;
use std::net::SocketAddr;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use axum::Router;
use axum::http::StatusCode;
use axum::routing::get;
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper_util::rt::{TokioIo, TokioTimer};
use hyper_util::service::TowerToHyperService;
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tower::ServiceExt as _;
use unbak_cli::client::UnbakClient;
use unbak_cli::mcp::{McpArgs, McpServer, McpToolPolicy};
use unbak_core::Sensitive;
use unbak_server::models::{
    CreateApiTokenRequest, LeasePartitionResponse, LoginRequest, Permission, Role,
};
use unbak_server::{
    AppState, InMemoryStore, MetadataStore, NewUser, build_router, hash_password_async,
    secret_string,
};
use uuid::Uuid;

async fn spawn_axum(app: Router) -> String {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind ephemeral port");
    let addr: SocketAddr = listener.local_addr().expect("local addr");

    tokio::spawn(async move {
        loop {
            let Ok((stream, _peer)) = listener.accept().await else {
                break;
            };
            let svc = app.clone();
            tokio::spawn(async move {
                let io = TokioIo::new(stream);
                let hyper_svc = TowerToHyperService::new(svc.map_request(
                    |req: axum::http::Request<Incoming>| req.map(axum::body::Body::new),
                ));
                let _ = http1::Builder::new()
                    .timer(TokioTimer::new())
                    .serve_connection(io, hyper_svc)
                    .await;
            });
        }
    });

    format!("http://{addr}")
}

async fn spawn_live_server() -> (String, Arc<InMemoryStore>, String, String) {
    let store = Arc::new(InMemoryStore::new());
    let admin_pw = format!("admin-pw-{}", Uuid::new_v4());
    let approver_pw = format!("approver-pw-{}", Uuid::new_v4());

    let admin_hash = hash_password_async(secret_string(&admin_pw))
        .await
        .expect("hash admin");
    store
        .create_user(NewUser {
            username: "mcp_admin".to_owned(),
            display_name: "MCP Admin".to_owned(),
            password_hash: admin_hash,
            roles: vec![Role::Admin],
        })
        .await
        .expect("create admin");

    let approver_hash = hash_password_async(secret_string(&approver_pw))
        .await
        .expect("hash approver");
    store
        .create_user(NewUser {
            username: "mcp_approver".to_owned(),
            display_name: "MCP Approver".to_owned(),
            password_hash: approver_hash,
            roles: vec![Role::Approver],
        })
        .await
        .expect("create approver");

    let base_url = spawn_axum(build_router(AppState::new(store.clone()))).await;
    (base_url, store, admin_pw, approver_pw)
}

async fn send_messages(server: &McpServer, messages: &[Value]) -> Vec<Value> {
    let mut input = String::new();
    for msg in messages {
        input.push_str(&serde_json::to_string(msg).expect("serialize request"));
        input.push('\n');
    }
    let mut output = Vec::new();
    server
        .serve_stdio(input.as_bytes(), &mut output)
        .await
        .expect("serve_stdio");
    let text = String::from_utf8(output).expect("valid utf8 stdout");
    text.lines()
        .map(|line| serde_json::from_str::<Value>(line).expect("valid JSON-RPC line"))
        .collect()
}

fn parse_tool_result_json(resp: &Value) -> Value {
    assert_eq!(
        resp["result"]["isError"], false,
        "unexpected tool error: {resp}"
    );
    let text = resp["result"]["content"][0]["text"]
        .as_str()
        .expect("content[0].text");
    serde_json::from_str(text).expect("tool output JSON")
}

#[tokio::test]
async fn mcp_handshake_tools_and_run_troubleshooting_against_live_server() {
    let (base_url, store, admin_pw, approver_pw) = spawn_live_server().await;

    // Login as admin and mint a personal API token.
    let login_client = UnbakClient::new(&base_url, None).expect("login client");
    let admin_login = login_client
        .login(&LoginRequest {
            username: "mcp_admin".to_owned(),
            password: Some(admin_pw),
            pqc_encrypted_password: None,
        })
        .await
        .expect("admin login");
    let admin_session_client =
        UnbakClient::new(&base_url, Some(Sensitive::new(admin_login.access_token)))
            .expect("admin session client");
    let admin_pqt = admin_session_client
        .create_api_token(&CreateApiTokenRequest {
            name: "mcp-full-agent".to_owned(),
            expires_in_days: 30,
            scopes: None,
            workspace_id: None,
        })
        .await
        .expect("create admin token");
    assert!(admin_pqt.access_token.starts_with("unbak_pqt_"));

    // Mint a read-only scoped token (`catalog:read`) for RBAC enforcement testing.
    let ro_pqt = admin_session_client
        .create_api_token(&CreateApiTokenRequest {
            name: "mcp-readonly-agent".to_owned(),
            expires_in_days: 30,
            scopes: Some(vec![Permission::CatalogRead]),
            workspace_id: None,
        })
        .await
        .expect("create scoped token");

    // 1. Handshake, tools/list annotations, and resource lifecycle via MCP server.
    let mcp_client = UnbakClient::new(
        &base_url,
        Some(Sensitive::new(admin_pqt.access_token.clone())),
    )
    .expect("mcp client");
    let server = McpServer::new(
        mcp_client,
        McpToolPolicy::from_args(&McpArgs::default()).expect("default policy"),
    );

    let responses = send_messages(
        &server,
        &[
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": { "protocolVersion": "2025-03-26", "clientInfo": { "name": "test", "version": "1.0" } }
            }),
            json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
            json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }),
            json!({ "jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": { "name": "get_system_status", "arguments": {} } }),
            json!({ "jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": { "name": "get_governance_readiness", "arguments": {} } }),
            json!({
                "jsonrpc": "2.0",
                "id": 5,
                "method": "tools/call",
                "params": {
                    "name": "create_connection",
                    "arguments": {
                        "name": "mcp-pg-source",
                        "kind": "postgres",
                        "config": { "host": "pg.example.internal", "port": 5432, "database": "clinic" }
                    }
                }
            }),
            json!({
                "jsonrpc": "2.0",
                "id": 6,
                "method": "tools/call",
                "params": {
                    "name": "create_sink",
                    "arguments": {
                        "name": "mcp-iceberg-sink",
                        "kind": "iceberg",
                        "object_store_url": "s3://unbak-test-lake/warehouse",
                        "config": {}
                    }
                }
            }),
        ],
    )
    .await;

    // Notification produced no response, so 6 responses total.
    assert_eq!(responses.len(), 6);
    assert_eq!(responses[0]["result"]["protocolVersion"], "2025-03-26");
    assert_eq!(responses[0]["result"]["serverInfo"]["name"], "unbak");

    let tools = responses[1]["result"]["tools"]
        .as_array()
        .expect("tools array");
    assert!(!tools.is_empty());
    for tool in tools {
        assert_eq!(tool["inputSchema"]["type"], "object");
        assert!(tool["annotations"]["readOnlyHint"].is_boolean());
        assert!(tool["annotations"]["destructiveHint"].is_boolean());
        assert!(tool["annotations"]["idempotentHint"].is_boolean());
        assert!(tool["annotations"]["openWorldHint"].is_boolean());
        // Default mode hides destructive delete_* tools.
        assert_eq!(tool["annotations"]["destructiveHint"], false);
    }

    let status_json = parse_tool_result_json(&responses[2]);
    assert!(status_json.get("storage_mode").is_some());

    let readiness_json = parse_tool_result_json(&responses[3]);
    assert!(readiness_json.get("has_approver").is_some());

    let conn_json = parse_tool_result_json(&responses[4]);
    let conn_id = conn_json["id"].as_str().expect("conn id").to_owned();
    let sink_json = parse_tool_result_json(&responses[5]);
    let sink_id = sink_json["id"].as_str().expect("sink id").to_owned();

    // Create policy, draft v1, submit v1 via MCP.
    let policy_resps = send_messages(
        &server,
        &[json!({
            "jsonrpc": "2.0",
            "id": 10,
            "method": "tools/call",
            "params": {
                "name": "create_policy",
                "arguments": {
                    "name": "mcp-policy",
                    "description": "Synthetic MCP test policy",
                    "connection_id": conn_id,
                    "sink_id": sink_id,
                    "environment": "lower-env",
                    "target_mode": "lake"
                }
            }
        })],
    )
    .await;
    let policy_id = parse_tool_result_json(&policy_resps[0])["id"]
        .as_str()
        .expect("policy id")
        .to_owned();

    let version_resps = send_messages(
        &server,
        &[
            json!({
                "jsonrpc": "2.0",
                "id": 11,
                "method": "tools/call",
                "params": {
                    "name": "create_policy_version",
                    "arguments": {
                        "policy_id": policy_id,
                        "definition": {
                            "tables": [{
                                "schema_name": "dbo",
                                "table_name": "patients",
                                "columns": [
                                    { "column": "patient_id", "action": "keep", "classification": "public" },
                                    { "column": "status", "action": "keep", "classification": "public" }
                                ],
                                "row_rules": []
                            }]
                        }
                    }
                }
            }),
            json!({
                "jsonrpc": "2.0",
                "id": 12,
                "method": "tools/call",
                "params": {
                    "name": "submit_policy_version",
                    "arguments": { "policy_id": policy_id, "version": 1 }
                }
            }),
        ],
    )
    .await;
    assert_eq!(parse_tool_result_json(&version_resps[0])["version"], 1);
    assert_eq!(
        parse_tool_result_json(&version_resps[1])["state"],
        "in_review"
    );

    // Peer approver approves v1 directly on server (four-eyes separation).
    let approver_login = login_client
        .login(&LoginRequest {
            username: "mcp_approver".to_owned(),
            password: Some(approver_pw),
            pqc_encrypted_password: None,
        })
        .await
        .expect("approver login");
    let http = reqwest::Client::new();
    let approve_status = http
        .post(format!(
            "{base_url}/api/policies/{policy_id}/versions/1/approve"
        ))
        .bearer_auth(&approver_login.access_token)
        .json(&json!({ "comment": "peer approved for mcp test" }))
        .send()
        .await
        .expect("approve request")
        .status();
    assert!(approve_status.is_success());

    // Create pipeline and trigger a 1-partition run via MCP.
    let pipe_resps = send_messages(
        &server,
        &[json!({
            "jsonrpc": "2.0",
            "id": 20,
            "method": "tools/call",
            "params": {
                "name": "create_pipeline",
                "arguments": {
                    "name": "mcp-pipeline",
                    "connection_id": conn_id,
                    "sink_id": sink_id,
                    "policy_id": policy_id,
                    "policy_version": 1,
                    "target_mode": "lake"
                }
            }
        })],
    )
    .await;
    let pipeline_id = parse_tool_result_json(&pipe_resps[0])["id"]
        .as_str()
        .expect("pipeline id")
        .to_owned();

    let run_resps = send_messages(
        &server,
        &[json!({
            "jsonrpc": "2.0",
            "id": 21,
            "method": "tools/call",
            "params": {
                "name": "start_pipeline_run",
                "arguments": {
                    "pipeline_id": pipeline_id,
                    "partition_count": 1
                }
            }
        })],
    )
    .await;
    let run_id_str = parse_tool_result_json(&run_resps[0])["id"]
        .as_str()
        .expect("run id")
        .to_owned();

    // Lease, complete partition with lineage, and commit run via HTTP so compliance report + lineage exist.
    let lease_resp: LeasePartitionResponse = http
        .post(format!("{base_url}/api/worker/lease"))
        .bearer_auth(&admin_pqt.access_token)
        .json(&json!({
            "worker_id": "mcp-test-worker",
            "run_id": run_id_str,
            "lease_ttl_secs": 60
        }))
        .send()
        .await
        .expect("lease request")
        .error_for_status()
        .expect("lease status")
        .json()
        .await
        .expect("lease json");
    let leased = lease_resp.partition.expect("partition available");

    http.post(format!(
        "{base_url}/api/worker/partitions/{}/complete",
        leased.id
    ))
    .bearer_auth(&admin_pqt.access_token)
    .json(&json!({
        "worker_id": "mcp-test-worker",
        "write_manifest": {
            "partition_id": leased.partition_id,
            "rows_in": 42,
            "rows_out": 42,
            "bytes_written": 1024,
            "artifact_ids": ["part-0.parquet"]
        },
        "lineage_edges": [{
            "source_table": "dbo.patients",
            "source_column": "patient_id",
            "rule": "keep",
            "dest_table": "dbo.patients",
            "dest_column": "patient_id"
        }]
    }))
    .send()
    .await
    .expect("complete request")
    .error_for_status()
    .expect("complete status");

    http.post(format!("{base_url}/api/runs/{run_id_str}/commit"))
        .bearer_auth(&admin_pqt.access_token)
        .json(&json!({
            "commit_id": "commit-mcp-test",
            "leak_scan_passed": true
        }))
        .send()
        .await
        .expect("commit request")
        .error_for_status()
        .expect("commit status");

    let _ = store;

    // 2. Inspect compliance report & column lineage using scoped read-only `unbak_pqt_` token!
    let scoped_client =
        UnbakClient::new(&base_url, Some(Sensitive::new(ro_pqt.access_token.clone())))
            .expect("scoped client");
    let scoped_server = McpServer::new(
        scoped_client,
        McpToolPolicy::from_args(&McpArgs::default()).expect("default policy"),
    );
    let inspect_resps = send_messages(
        &scoped_server,
        &[
            json!({
                "jsonrpc": "2.0",
                "id": 30,
                "method": "tools/call",
                "params": { "name": "get_run_compliance_report", "arguments": { "id": run_id_str } }
            }),
            json!({
                "jsonrpc": "2.0",
                "id": 31,
                "method": "tools/call",
                "params": { "name": "get_run_lineage", "arguments": { "id": run_id_str } }
            }),
            // Attempt mutating call with `catalog:read`-only token -> server RBAC returns HTTP 403.
            json!({
                "jsonrpc": "2.0",
                "id": 32,
                "method": "tools/call",
                "params": {
                    "name": "create_connection",
                    "arguments": { "name": "blocked-by-rbac", "kind": "postgres", "config": {} }
                }
            }),
        ],
    )
    .await;

    let report_json = parse_tool_result_json(&inspect_resps[0]);
    assert_eq!(report_json["run_id"], run_id_str);
    assert_eq!(report_json["leak_scan_passed"], true);

    let lineage_json = parse_tool_result_json(&inspect_resps[1]);
    let edges = lineage_json["edges"].as_array().expect("edges array");
    assert_eq!(edges.len(), 1);
    assert_eq!(edges[0]["source_column"], "patient_id");

    // Server-side RBAC rejected `create_connection` with HTTP 403 and no token leak.
    assert_eq!(inspect_resps[2]["result"]["isError"], true);
    let rbac_err = inspect_resps[2]["result"]["content"][0]["text"]
        .as_str()
        .expect("error text");
    assert!(
        rbac_err.contains("403"),
        "expected HTTP 403, got: {rbac_err}"
    );
    assert!(
        rbac_err.contains("forbidden"),
        "expected forbidden error code, got: {rbac_err}"
    );
    assert!(!rbac_err.contains("unbak_pqt_"));

    // 3. Delete pipeline succeeds ONLY when --allow-destructive is enabled.
    let destructive_server = McpServer::new(
        UnbakClient::new(&base_url, Some(Sensitive::new(admin_pqt.access_token)))
            .expect("destructive client"),
        McpToolPolicy::from_args(&McpArgs {
            allow_destructive: true,
            ..McpArgs::default()
        })
        .expect("destructive policy"),
    );
    let del_resps = send_messages(
        &destructive_server,
        &[json!({
            "jsonrpc": "2.0",
            "id": 40,
            "method": "tools/call",
            "params": { "name": "delete_pipeline", "arguments": { "id": pipeline_id } }
        })],
    )
    .await;
    let del_json = parse_tool_result_json(&del_resps[0]);
    assert_eq!(del_json["deleted"], true);
}

#[tokio::test]
async fn mcp_read_only_destructive_guard_and_allowlist_block_before_http() {
    let request_hits = Arc::new(AtomicUsize::new(0));
    let hits_clone = request_hits.clone();
    let app = Router::new().fallback(move || {
        let hits = hits_clone.clone();
        async move {
            hits.fetch_add(1, Ordering::SeqCst);
            (StatusCode::OK, "{}")
        }
    });
    let base_url = spawn_axum(app).await;

    // 1. --read-only hides mutating tools and rejects direct tools/call before any HTTP request.
    let ro_server = McpServer::new(
        UnbakClient::new(&base_url, Some(Sensitive::new("unbak_pqt_test".to_owned())))
            .expect("client"),
        McpToolPolicy::from_args(&McpArgs {
            read_only: true,
            ..McpArgs::default()
        })
        .expect("ro policy"),
    );
    let ro_resps = send_messages(
        &ro_server,
        &[
            json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" }),
            json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": { "name": "create_connection", "arguments": { "name": "x", "kind": "postgres" } }
            }),
            json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": { "name": "delete_pipeline", "arguments": { "id": Uuid::new_v4().to_string() } }
            }),
        ],
    )
    .await;

    let ro_tools = ro_resps[0]["result"]["tools"].as_array().expect("tools");
    assert!(
        ro_tools
            .iter()
            .all(|t| t["annotations"]["readOnlyHint"] == true)
    );
    assert_eq!(ro_resps[1]["error"]["code"], -32602);
    assert!(
        ro_resps[1]["error"]["message"]
            .as_str()
            .expect("msg")
            .contains("--read-only")
    );
    assert_eq!(ro_resps[2]["error"]["code"], -32602);

    // 2. Default mode without --allow-destructive blocks delete_* before any HTTP request.
    let default_server = McpServer::new(
        UnbakClient::new(&base_url, Some(Sensitive::new("unbak_pqt_test".to_owned())))
            .expect("client"),
        McpToolPolicy::from_args(&McpArgs::default()).expect("default policy"),
    );
    let del_resps = send_messages(
        &default_server,
        &[
            json!({
                "jsonrpc": "2.0",
                "id": 10,
                "method": "tools/call",
                "params": { "name": "delete_connection", "arguments": { "id": Uuid::new_v4().to_string() } }
            }),
            json!({
                "jsonrpc": "2.0",
                "id": 11,
                "method": "tools/call",
                "params": { "name": "delete_sink", "arguments": { "id": Uuid::new_v4().to_string() } }
            }),
            json!({
                "jsonrpc": "2.0",
                "id": 12,
                "method": "tools/call",
                "params": { "name": "delete_pipeline", "arguments": { "id": Uuid::new_v4().to_string() } }
            }),
        ],
    )
    .await;
    for resp in &del_resps {
        assert_eq!(resp["error"]["code"], -32602);
        assert!(
            resp["error"]["message"]
                .as_str()
                .expect("msg")
                .contains("--allow-destructive")
        );
    }

    // 3. --allow-tools restricts both tools/list and tools/call.
    let allow_server = McpServer::new(
        UnbakClient::new(&base_url, Some(Sensitive::new("unbak_pqt_test".to_owned())))
            .expect("client"),
        McpToolPolicy::from_args(&McpArgs {
            allow_tools: Some(vec![
                "list_connections".to_owned(),
                "get_system_status".to_owned(),
            ]),
            ..McpArgs::default()
        })
        .expect("allow policy"),
    );
    let allow_resps = send_messages(
        &allow_server,
        &[
            json!({ "jsonrpc": "2.0", "id": 20, "method": "tools/list" }),
            json!({
                "jsonrpc": "2.0",
                "id": 21,
                "method": "tools/call",
                "params": { "name": "list_sinks", "arguments": {} }
            }),
        ],
    )
    .await;
    let allowed_names: BTreeSet<String> = allow_resps[0]["result"]["tools"]
        .as_array()
        .expect("tools")
        .iter()
        .map(|t| t["name"].as_str().expect("name").to_owned())
        .collect();
    assert_eq!(
        allowed_names,
        BTreeSet::from([
            "get_system_status".to_owned(),
            "list_connections".to_owned()
        ])
    );
    assert_eq!(allow_resps[1]["error"]["code"], -32602);
    assert!(
        allow_resps[1]["error"]["message"]
            .as_str()
            .expect("msg")
            .contains("--allow-tools")
    );

    // Zero HTTP requests must have reached the server across all blocked calls!
    assert_eq!(
        request_hits.load(Ordering::SeqCst),
        0,
        "blocked MCP tool calls must never emit HTTP requests"
    );
}

#[tokio::test]
async fn mcp_sanitizes_http_401_403_404_409_422_errors_and_redacts_tokens() {
    let secret_token = "unbak_pqt_super_secret_token_987654321";
    let tok_401 = secret_token.to_owned();
    let tok_403 = secret_token.to_owned();
    let tok_404 = secret_token.to_owned();
    let tok_409 = secret_token.to_owned();
    let tok_422 = secret_token.to_owned();

    let app = Router::new()
        .route(
            "/api/system/status",
            get(move || {
                let tok = tok_401.clone();
                async move {
                    (
                        StatusCode::UNAUTHORIZED,
                        axum::Json(json!({
                            "error": {
                                "code": "unauthorized\x1b[31m",
                                "message": format!("bad token {tok}\r\nnext\x07line")
                            }
                        })),
                    )
                }
            }),
        )
        .route(
            "/api/governance/readiness",
            get(move || {
                let tok = tok_403.clone();
                async move {
                    (
                        StatusCode::FORBIDDEN,
                        axum::Json(json!({
                            "error": {
                                "code": "forbidden",
                                "message": format!("denied for {tok}\x1b[0m")
                            }
                        })),
                    )
                }
            }),
        )
        .route(
            "/api/connections",
            get(move || {
                let tok = tok_404.clone();
                async move {
                    (
                        StatusCode::NOT_FOUND,
                        axum::Json(json!({
                            "error": {
                                "code": "not_found",
                                "message": format!("missing resource {tok}")
                            }
                        })),
                    )
                }
            }),
        )
        .route(
            "/api/sinks",
            get(move || {
                let tok = tok_409.clone();
                async move {
                    (
                        StatusCode::CONFLICT,
                        axum::Json(json!({
                            "error": {
                                "code": "conflict",
                                "message": format!("duplicate name with {tok}\nctrl")
                            }
                        })),
                    )
                }
            }),
        )
        .route(
            "/api/pipelines",
            get(move || {
                let tok = tok_422.clone();
                async move {
                    (
                        StatusCode::UNPROCESSABLE_ENTITY,
                        axum::Json(json!({
                            "error": {
                                "code": "validation_error",
                                "message": format!("invalid field {tok}\t\x1b[33mwarn")
                            }
                        })),
                    )
                }
            }),
        );

    let base_url = spawn_axum(app).await;
    let client =
        UnbakClient::new(&base_url, Some(Sensitive::new(secret_token.to_owned()))).expect("client");
    let server = McpServer::new(
        client,
        McpToolPolicy::from_args(&McpArgs {
            read_only: true,
            ..McpArgs::default()
        })
        .expect("policy"),
    );

    let cases = [
        ("get_system_status", "401", "unauthorized"),
        ("get_governance_readiness", "403", "forbidden"),
        ("list_connections", "404", "not_found"),
        ("list_sinks", "409", "conflict"),
        ("list_pipelines", "422", "validation_error"),
    ];

    for (idx, (tool, status_str, code_str)) in cases.iter().enumerate() {
        let resps = send_messages(
            &server,
            &[json!({
                "jsonrpc": "2.0",
                "id": idx + 1,
                "method": "tools/call",
                "params": { "name": tool, "arguments": {} }
            })],
        )
        .await;
        assert_eq!(resps.len(), 1);
        assert_eq!(resps[0]["result"]["isError"], true);
        let text = resps[0]["result"]["content"][0]["text"]
            .as_str()
            .expect("error text");
        assert!(
            text.contains(status_str),
            "expected HTTP {status_str} in {text}"
        );
        assert!(
            text.contains(code_str),
            "expected error code {code_str} in {text}"
        );
        assert!(
            !text.contains("unbak_pqt_"),
            "bearer token must be redacted from error: {text}"
        );
        assert!(
            !text.chars().any(char::is_control),
            "control characters must be stripped from error: {text:?}"
        );
    }
}

#[tokio::test]
async fn unbak_mcp_binary_stdout_is_strictly_valid_jsonrpc_stdio() {
    let (base_url, _store, admin_pw, _approver_pw) = spawn_live_server().await;
    let login_client = UnbakClient::new(&base_url, None).expect("login client");
    let admin_login = login_client
        .login(&LoginRequest {
            username: "mcp_admin".to_owned(),
            password: Some(admin_pw),
            pqc_encrypted_password: None,
        })
        .await
        .expect("admin login");

    let bin = env!("CARGO_BIN_EXE_unbak").to_owned();
    let token = admin_login.access_token.clone();
    let output = tokio::task::spawn_blocking(move || {
        let mut child = Command::new(&bin)
            .args(["--server", &base_url, "mcp", "--read-only"])
            .env("UNBAK_TOKEN", &token)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn unbak mcp");

        {
            let mut stdin = child.stdin.take().expect("child stdin");
            let payload = concat!(
                "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\",\"params\":{\"protocolVersion\":\"2025-03-26\"}}\n",
                "{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}\n",
                "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/call\",\"params\":{\"name\":\"get_system_status\",\"arguments\":{}}}\n"
            );
            stdin.write_all(payload.as_bytes()).expect("write stdin");
        }

        child.wait_with_output().expect("wait unbak mcp")
    })
    .await
    .expect("spawn_blocking");
    assert!(
        output.status.success(),
        "unbak mcp failed: stderr={}",
        String::from_utf8_lossy(&output.stderr)
    );

    let stdout = String::from_utf8(output.stdout).expect("utf8 stdout");
    let lines: Vec<&str> = stdout.lines().collect();
    assert_eq!(
        lines.len(),
        2,
        "expected exactly 2 JSON-RPC responses on stdout, got: {stdout:?}"
    );
    let init_resp: Value = serde_json::from_str(lines[0]).expect("parse init response");
    assert_eq!(init_resp["jsonrpc"], "2.0");
    assert_eq!(init_resp["id"], 1);
    assert_eq!(init_resp["result"]["serverInfo"]["name"], "unbak");

    let status_resp: Value = serde_json::from_str(lines[1]).expect("parse status response");
    assert_eq!(status_resp["jsonrpc"], "2.0");
    assert_eq!(status_resp["id"], 2);
    assert_eq!(status_resp["result"]["isError"], false);
    assert!(
        !stdout.contains(&admin_login.access_token) && !stdout.contains("unbak_pqt_"),
        "stdout must never contain raw tokens"
    );
}

#[tokio::test]
async fn mcp_workspace_pinning_isolates_resources_and_exposes_read_only_list_workspaces() {
    use unbak_server::AuthUser;
    use unbak_server::models::{CreateConnectionRequest, CreateWorkspaceRequest};

    let (base_url, store, admin_pw, _approver_pw) = spawn_live_server().await;

    // Create a second workspace (`analytics`) and seed distinct connections in each workspace.
    let users = store.list_users().await.expect("list users");
    let admin_profile = users
        .into_iter()
        .find(|u| u.username == "mcp_admin")
        .expect("find mcp_admin");
    let admin_actor = AuthUser::interactive(admin_profile);
    let analytics_ws = store
        .create_workspace(
            &admin_actor,
            CreateWorkspaceRequest {
                slug: "analytics".to_owned(),
                display_name: "MCP Analytics".to_owned(),
                description: "Synthetic MCP analytics workspace".to_owned(),
            },
        )
        .await
        .expect("create analytics workspace");

    let login_client = UnbakClient::new(&base_url, None).expect("login client");
    let admin_login = login_client
        .login(&LoginRequest {
            username: "mcp_admin".to_owned(),
            password: Some(admin_pw),
            pqc_encrypted_password: None,
        })
        .await
        .expect("admin login");
    let token = admin_login.access_token.clone();

    let default_client =
        UnbakClient::new(&base_url, Some(Sensitive::new(token.clone()))).expect("default client");
    default_client
        .create_connection(&CreateConnectionRequest {
            name: "mcp-default-conn".to_owned(),
            kind: "postgres".to_owned(),
            config: json!({}),
            secret_id: None,
            ssh_tunnel_secret_id: None,
            worker_zone: None,
        })
        .await
        .expect("create default conn");

    let analytics_client = UnbakClient::new(&base_url, Some(Sensitive::new(token.clone())))
        .expect("analytics client")
        .with_workspace(Some("analytics".to_owned()));
    analytics_client
        .create_connection(&CreateConnectionRequest {
            name: "mcp-analytics-conn".to_owned(),
            kind: "postgres".to_owned(),
            config: json!({}),
            secret_id: None,
            ssh_tunnel_secret_id: None,
            worker_zone: None,
        })
        .await
        .expect("create analytics conn");

    // 1. Spawn the real `unbak mcp --workspace analytics --read-only` binary over stdio.
    let bin = env!("CARGO_BIN_EXE_unbak").to_owned();
    let base_url_clone = base_url.clone();
    let token_clone = token.clone();
    let output = tokio::task::spawn_blocking(move || {
        let mut child = Command::new(&bin)
            .args([
                "--server",
                &base_url_clone,
                "mcp",
                "--workspace",
                "analytics",
                "--read-only",
            ])
            .env("UNBAK_TOKEN", &token_clone)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn unbak mcp --workspace analytics");

        {
            let mut stdin = child.stdin.take().expect("child stdin");
            let payload = concat!(
                "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\",\"params\":{\"protocolVersion\":\"2025-03-26\"}}\n",
                "{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}\n",
                "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/call\",\"params\":{\"name\":\"list_workspaces\",\"arguments\":{}}}\n",
                "{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"tools/call\",\"params\":{\"name\":\"list_connections\",\"arguments\":{}}}\n"
            );
            stdin.write_all(payload.as_bytes()).expect("write stdin");
        }

        child.wait_with_output().expect("wait unbak mcp")
    })
    .await
    .expect("spawn_blocking");
    assert!(
        output.status.success(),
        "unbak mcp --workspace analytics failed: stderr={}",
        String::from_utf8_lossy(&output.stderr)
    );

    let stdout = String::from_utf8(output.stdout).expect("utf8 stdout");
    let lines: Vec<&str> = stdout.lines().collect();
    assert_eq!(lines.len(), 3, "expected 3 JSON-RPC responses: {stdout:?}");

    let ws_resp: Value = serde_json::from_str(lines[1]).expect("parse list_workspaces");
    let ws_payload = parse_tool_result_json(&ws_resp);
    let slugs: Vec<&str> = ws_payload["workspaces"]
        .as_array()
        .expect("workspaces array")
        .iter()
        .filter_map(|w| w["slug"].as_str())
        .collect();
    assert!(slugs.contains(&"default"));
    assert!(slugs.contains(&"analytics"));

    let conns_resp: Value = serde_json::from_str(lines[2]).expect("parse list_connections");
    let conns_payload = parse_tool_result_json(&conns_resp);
    let conn_names: Vec<&str> = conns_payload["connections"]
        .as_array()
        .expect("connections array")
        .iter()
        .filter_map(|c| c["name"].as_str())
        .collect();
    assert_eq!(
        conn_names,
        vec!["mcp-analytics-conn"],
        "MCP server pinned to `analytics` must only see analytics connections"
    );

    // 2. Verify write tool (`create_connection`) via analytics-pinned MCP server writes to `analytics`, not `default`.
    let write_server = McpServer::new(
        analytics_client,
        McpToolPolicy::from_args(&McpArgs::default()).expect("default policy"),
    );
    let write_responses = send_messages(
        &write_server,
        &[
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {
                    "name": "create_connection",
                    "arguments": {
                        "name": "mcp-analytics-created",
                        "kind": "postgres"
                    }
                }
            }),
            json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": { "name": "list_connections", "arguments": {} }
            }),
        ],
    )
    .await;
    let created = parse_tool_result_json(&write_responses[0]);
    assert_eq!(created["workspace_id"], analytics_ws.id.to_string());

    let default_conns = default_client
        .list_connections()
        .await
        .expect("default list_connections");
    let default_names: Vec<&str> = default_conns.iter().map(|c| c.name.as_str()).collect();
    assert_eq!(
        default_names,
        vec!["mcp-default-conn"],
        "default workspace must remain isolated from analytics MCP writes"
    );
}
