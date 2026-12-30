//! End-to-end integration test exercising `unbak-cli` remote subcommands against a live
//! TCP-bound `unbak-server` instance.

#![forbid(unsafe_code)]
#![expect(clippy::expect_used)]

use std::net::SocketAddr;
use std::sync::Arc;

use clap::Parser;
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper_util::rt::{TokioIo, TokioTimer};
use hyper_util::service::TowerToHyperService;
use tokio::net::TcpListener;
use tower::ServiceExt as _;
use unbak_cli::{Cli, RemoteContextEnv, execute_with_env};
use unbak_core::Sensitive;
use unbak_server::models::Role;
use unbak_server::{
    AppState, InMemoryStore, MetadataStore, NewUser, build_router, hash_password_async,
    secret_string,
};
use uuid::Uuid;

async fn spawn_live_server() -> (String, Arc<InMemoryStore>, String, String) {
    let store = Arc::new(InMemoryStore::new());
    let admin_pw = format!("admin-pw-{}", Uuid::new_v4());
    let approver_pw = format!("approver-pw-{}", Uuid::new_v4());

    let admin_hash = hash_password_async(secret_string(&admin_pw))
        .await
        .expect("hash admin");
    store
        .create_user(NewUser {
            username: "cli_admin".to_owned(),
            display_name: "CLI Admin".to_owned(),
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
            username: "cli_approver".to_owned(),
            display_name: "CLI Approver".to_owned(),
            password_hash: approver_hash,
            roles: vec![Role::Approver],
        })
        .await
        .expect("create approver");

    let app = build_router(AppState::new(store.clone()));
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

    (format!("http://{addr}"), store, admin_pw, approver_pw)
}

async fn run_cli(args: &[&str], env: RemoteContextEnv) -> unbak_cli::CliOutput {
    let cli = Cli::try_parse_from(args).expect("parse cli args");
    execute_with_env(cli, env).await.expect("execute cli")
}

#[tokio::test]
async fn remote_cli_auth_tokens_crud_and_runs_against_live_server() {
    let (base_url, _store, admin_pw, approver_pw) = spawn_live_server().await;
    let tmp = std::env::temp_dir().join(format!("unbak-cli-live-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&tmp).expect("mkdir tmp");
    let config_path = tmp.join("config.json");
    let pw_file = tmp.join("admin.pw");
    let pqt_file = tmp.join("pqt.token");
    let def_file = tmp.join("policy_def.json");

    std::fs::write(&pw_file, format!("{admin_pw}\n")).expect("write pw");
    std::fs::write(
        &def_file,
        serde_json::json!({
            "tables": [{
                "schema_name": "dbo",
                "table_name": "patients",
                "columns": [
                    { "column": "patient_id", "action": "keep", "classification": "public" },
                    { "column": "status", "action": "keep", "classification": "public" }
                ],
                "row_rules": []
            }]
        })
        .to_string(),
    )
    .expect("write policy def");

    let cfg_str = config_path.to_string_lossy().into_owned();
    let pw_str = pw_file.to_string_lossy().into_owned();
    let pqt_str = pqt_file.to_string_lossy().into_owned();
    let def_str = def_file.to_string_lossy().into_owned();

    // 1. Login and persist interactive session token to profile
    let login_out = run_cli(
        &[
            "unbak",
            "--json",
            "--server",
            &base_url,
            "--config",
            &cfg_str,
            "auth",
            "login",
            "--username",
            "cli_admin",
            "--password-file",
            &pw_str,
        ],
        RemoteContextEnv::default(),
    )
    .await;
    assert_eq!(login_out.schema_version, "1");
    assert_eq!(login_out.command, "auth.login");
    assert_eq!(login_out.data["authenticated"], true);
    assert!(
        !login_out.data.to_string().contains("unbak_pqt_")
            && !login_out.human_text.contains("unbak_pqt_"),
        "login output must never contain raw token"
    );

    // 2. Auth status using saved profile
    let status_out = run_cli(
        &["unbak", "--json", "--config", &cfg_str, "auth", "status"],
        RemoteContextEnv::default(),
    )
    .await;
    assert_eq!(status_out.schema_version, "1");
    assert_eq!(status_out.command, "auth.status");
    assert_eq!(status_out.data["authenticated"], true);
    assert_eq!(status_out.data["user"]["username"], "cli_admin");
    assert!(
        !status_out.data.to_string().contains("unbak_pqt_"),
        "auth status must never leak raw token"
    );

    // 3. Mint personal API token (`unbak_pqt_`) saved to file (never printed)
    let tok_out = run_cli(
        &[
            "unbak",
            "--json",
            "--config",
            &cfg_str,
            "auth",
            "token",
            "create",
            "--name",
            "cli-automation",
            "--expires-in-days",
            "30",
            "--output-file",
            &pqt_str,
        ],
        RemoteContextEnv::default(),
    )
    .await;
    assert_eq!(tok_out.schema_version, "1");
    assert_eq!(tok_out.command, "auth.token.create");
    assert!(
        !tok_out.data.to_string().contains("unbak_pqt_")
            && !tok_out.human_text.contains("unbak_pqt_"),
        "token create output must never print raw unbak_pqt_ token"
    );
    let raw_pqt = std::fs::read_to_string(&pqt_file)
        .expect("read pqt file")
        .trim()
        .to_owned();
    assert!(raw_pqt.starts_with("unbak_pqt_"));

    // Use UNBAK_SERVER_URL + UNBAK_TOKEN env for all subsequent commands
    let pqt_env = || RemoteContextEnv {
        server_url: Some(base_url.clone()),
        token: Some(Sensitive::new(raw_pqt.clone())),
        profile: None,
        config_path: Some(tmp.join("unused.json")),
        home_dir: None,
        allow_insecure_http: false,
    };

    // 4. Keys CRUD
    let key_out = run_cli(
        &[
            "unbak",
            "--json",
            "keys",
            "create",
            "--name",
            "cli-tok-key",
            "--purpose",
            "tokenization",
        ],
        pqt_env(),
    )
    .await;
    assert_eq!(key_out.schema_version, "1");
    let key_id = key_out.data["id"].as_str().expect("key id").to_owned();
    let key_get = run_cli(
        &["unbak", "--json", "keys", "get", "--id", &key_id],
        pqt_env(),
    )
    .await;
    assert_eq!(key_get.data["name"], "cli-tok-key");

    // 5. Connections CRUD
    let conn_out = run_cli(
        &[
            "unbak",
            "--json",
            "connections",
            "create",
            "--name",
            "cli-pg-conn",
            "--kind",
            "postgres",
            "--config-json",
            r#"{"host":"pg.example.internal","port":5432,"database":"clinic"}"#,
        ],
        pqt_env(),
    )
    .await;
    let conn_id = conn_out.data["id"].as_str().expect("conn id").to_owned();
    let conn_get = run_cli(
        &["unbak", "--json", "connections", "get", "--id", &conn_id],
        pqt_env(),
    )
    .await;
    assert_eq!(conn_get.data["name"], "cli-pg-conn");

    // 6. Sinks CRUD
    let sink_out = run_cli(
        &[
            "unbak",
            "--json",
            "sinks",
            "create",
            "--name",
            "cli-lake-sink",
            "--kind",
            "iceberg",
            "--object-store-url",
            "s3://unbak-cli-test/warehouse",
        ],
        pqt_env(),
    )
    .await;
    let sink_id = sink_out.data["id"].as_str().expect("sink id").to_owned();
    let sink_get = run_cli(
        &["unbak", "--json", "sinks", "get", "--id", &sink_id],
        pqt_env(),
    )
    .await;
    assert_eq!(sink_get.data["name"], "cli-lake-sink");

    // 7. Policy + draft version + submit (four-eyes enforced: stays in_review)
    let pol_out = run_cli(
        &[
            "unbak",
            "--json",
            "policies",
            "create",
            "--name",
            "cli-policy",
            "--description",
            "managed by cli",
            "--connection-id",
            &conn_id,
            "--sink-id",
            &sink_id,
            "--environment",
            "lower-env",
            "--target-mode",
            "lake",
        ],
        pqt_env(),
    )
    .await;
    let pol_id = pol_out.data["id"].as_str().expect("pol id").to_owned();

    let pv_out = run_cli(
        &[
            "unbak",
            "--json",
            "policies",
            "versions",
            "create",
            "--policy-id",
            &pol_id,
            "--definition-file",
            &def_str,
        ],
        pqt_env(),
    )
    .await;
    assert_eq!(pv_out.data["version"], 1);
    assert_eq!(pv_out.data["state"], "draft");

    let submit_out = run_cli(
        &[
            "unbak",
            "--json",
            "policies",
            "versions",
            "submit",
            "--policy-id",
            &pol_id,
            "--version",
            "1",
        ],
        pqt_env(),
    )
    .await;
    assert_eq!(submit_out.data["state"], "in_review");

    // Approve via distinct approver user over HTTP (four-eyes)
    let approver_client = reqwest::Client::new();
    let approver_login: unbak_server::models::LoginResponse = approver_client
        .post(format!("{base_url}/api/auth/login"))
        .json(&serde_json::json!({ "username": "cli_approver", "password": approver_pw }))
        .send()
        .await
        .expect("approver login")
        .json()
        .await
        .expect("approver login json");
    let approve_resp = approver_client
        .post(format!(
            "{base_url}/api/policies/{pol_id}/versions/1/approve"
        ))
        .bearer_auth(&approver_login.access_token)
        .json(&serde_json::json!({ "comment": "approved by distinct approver" }))
        .send()
        .await
        .expect("approve request");
    assert!(approve_resp.status().is_success(), "approve failed");

    // 8. Pipeline CRUD + run trigger + runs get
    let pipe_out = run_cli(
        &[
            "unbak",
            "--json",
            "pipelines",
            "create",
            "--name",
            "cli-pipeline",
            "--connection-id",
            &conn_id,
            "--sink-id",
            &sink_id,
            "--policy-id",
            &pol_id,
            "--policy-version",
            "1",
            "--target-mode",
            "lake",
        ],
        pqt_env(),
    )
    .await;
    let pipe_id = pipe_out.data["id"].as_str().expect("pipe id").to_owned();

    let run_out = run_cli(
        &["unbak", "--json", "pipelines", "run", "--id", &pipe_id],
        pqt_env(),
    )
    .await;
    assert_eq!(run_out.schema_version, "1");
    assert_eq!(run_out.command, "pipelines.run");
    let run_id = run_out.data["id"].as_str().expect("run id").to_owned();

    let run_get = run_cli(
        &["unbak", "--json", "runs", "get", "--id", &run_id],
        pqt_env(),
    )
    .await;
    assert_eq!(run_get.schema_version, "1");
    assert_eq!(run_get.command, "runs.get");
    assert_eq!(run_get.data["id"], run_id);

    // 9. System status & governance readiness
    let sys_out = run_cli(&["unbak", "--json", "system", "status"], pqt_env()).await;
    assert_eq!(sys_out.schema_version, "1");
    assert_eq!(sys_out.command, "system.status");

    let ready_out = run_cli(&["unbak", "--json", "system", "readiness"], pqt_env()).await;
    assert_eq!(ready_out.schema_version, "1");
    assert_eq!(ready_out.data["has_connections"], true);
    assert_eq!(ready_out.data["has_approver"], true);

    let _ = std::fs::remove_dir_all(&tmp);
}
