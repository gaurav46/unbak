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
        workspace: None,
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

#[tokio::test]
async fn keys_create_enforces_secret_input_and_uploads_pqc_from_file_and_stdin() {
    use std::io::Write as _;
    use std::process::{Command, Stdio};

    let (base_url, store, admin_pw, _approver_pw) = spawn_live_server().await;
    let tmp = std::env::temp_dir().join(format!("unbak-cli-keys-pqc-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&tmp).expect("mkdir tmp");
    let config_path = tmp.join("config.json");
    let pw_file = tmp.join("admin.pw");
    let secret_file = tmp.join("ssh_key.pem");
    let empty_file = tmp.join("empty.secret");

    std::fs::write(&pw_file, format!("{admin_pw}\n")).expect("write pw");
    let pem_secret = "-----BEGIN OPENSSH PRIVATE KEY-----\nsynthetic-pem-line-1\nsynthetic-pem-line-2\n-----END OPENSSH PRIVATE KEY-----\n";
    std::fs::write(&secret_file, pem_secret).expect("write secret file");
    std::fs::write(&empty_file, b"").expect("write empty file");

    let cfg_str = config_path.to_string_lossy().into_owned();
    let pw_str = pw_file.to_string_lossy().into_owned();
    let secret_file_str = secret_file.to_string_lossy().into_owned();
    let empty_file_str = empty_file.to_string_lossy().into_owned();

    // Authenticate and mint a bearer token via login profile.
    run_cli(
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

    let run_err = |args: Vec<String>| async move {
        let cli = Cli::try_parse_from(args).expect("parse cli args");
        execute_with_env(cli, RemoteContextEnv::default())
            .await
            .expect_err("expected CLI error")
    };

    // 1. Missing secret input for non-server-generated internal_envelope purpose is rejected with clear guidance.
    let err = run_err(vec![
        "unbak".to_owned(),
        "--json".to_owned(),
        "--config".to_owned(),
        cfg_str.clone(),
        "keys".to_owned(),
        "create".to_owned(),
        "--name".to_owned(),
        "pg-missing-secret".to_owned(),
        "--purpose".to_owned(),
        "connection_credential".to_owned(),
    ])
    .await;
    let err_msg = format!("{err:#}");
    assert!(
        err_msg.contains("--secret-file")
            && err_msg.contains("--secret-stdin")
            && err_msg.contains("--storage-backend")
            && err_msg.contains("--external-ref"),
        "missing-secret error must guide operators to PQC flags or external backend, got: {err_msg}"
    );

    // 2. Reject --secret-file on server-generated purposes.
    let err = run_err(vec![
        "unbak".to_owned(),
        "--json".to_owned(),
        "--config".to_owned(),
        cfg_str.clone(),
        "keys".to_owned(),
        "create".to_owned(),
        "--name".to_owned(),
        "tok-with-file".to_owned(),
        "--purpose".to_owned(),
        "tokenization".to_owned(),
        "--secret-file".to_owned(),
        secret_file_str.clone(),
    ])
    .await;
    assert!(
        format!("{err:#}").contains("server-generated"),
        "expected server-generated rejection, got: {err:#}"
    );

    // 3. Reject --secret-file on external storage backends.
    let err = run_err(vec![
        "unbak".to_owned(),
        "--json".to_owned(),
        "--config".to_owned(),
        cfg_str.clone(),
        "keys".to_owned(),
        "create".to_owned(),
        "--name".to_owned(),
        "ext-with-file".to_owned(),
        "--purpose".to_owned(),
        "connection_credential".to_owned(),
        "--storage-backend".to_owned(),
        "aws_secrets_manager".to_owned(),
        "--external-ref".to_owned(),
        "arn:aws:secretsmanager:us-east-1:123456789012:secret:synthetic-db-cred".to_owned(),
        "--secret-file".to_owned(),
        secret_file_str.clone(),
    ])
    .await;
    assert!(
        format!("{err:#}").contains("external storage backend"),
        "expected external-backend rejection, got: {err:#}"
    );

    // 4. Reject empty secret file.
    let err = run_err(vec![
        "unbak".to_owned(),
        "--json".to_owned(),
        "--config".to_owned(),
        cfg_str.clone(),
        "keys".to_owned(),
        "create".to_owned(),
        "--name".to_owned(),
        "pg-empty-file".to_owned(),
        "--purpose".to_owned(),
        "connection_credential".to_owned(),
        "--secret-file".to_owned(),
        empty_file_str,
    ])
    .await;
    assert!(
        format!("{err:#}").contains("must not be empty"),
        "expected empty-secret rejection, got: {err:#}"
    );

    // 5. --secret-file seals with ML-KEM-768 and preserves exact multi-line PEM bytes on the server.
    let file_out = run_cli(
        &[
            "unbak",
            "--json",
            "--config",
            &cfg_str,
            "keys",
            "create",
            "--name",
            "bastion-pem-file",
            "--purpose",
            "ssh_tunnel_credential",
            "--secret-file",
            &secret_file_str,
        ],
        RemoteContextEnv::default(),
    )
    .await;
    assert_eq!(file_out.command, "keys.create");
    assert_eq!(file_out.data["name"], "bastion-pem-file");
    assert_eq!(file_out.data["purpose"], "ssh_tunnel_credential");
    assert!(
        !file_out.data.to_string().contains("synthetic-pem-line-1")
            && !file_out.human_text.contains("synthetic-pem-line-1"),
        "CLI output must never leak plaintext secret"
    );
    let file_key_id: Uuid = file_out.data["id"]
        .as_str()
        .expect("file key id")
        .parse()
        .expect("uuid");
    let unwrapped_file = store
        .unwrap_secret_bytes(file_key_id, |_| true)
        .await
        .expect("unwrap secret uploaded via --secret-file");
    assert_eq!(unwrapped_file.expose_secret(), pem_secret.as_bytes());

    // 6. --secret-stdin seals with ML-KEM-768 via the compiled `unbak` binary and preserves exact bytes.
    let stdin_secret = "synthetic-pg-password-via-stdin-2026!";
    let bin = env!("CARGO_BIN_EXE_unbak").to_owned();
    let cfg_for_child = cfg_str.clone();
    let stdin_bytes = stdin_secret.as_bytes().to_vec();
    let output = tokio::task::spawn_blocking(move || {
        let mut child = Command::new(bin)
            .args([
                "--json",
                "--config",
                &cfg_for_child,
                "keys",
                "create",
                "--name",
                "pg-stdin-cred",
                "--purpose",
                "connection_credential",
                "--secret-stdin",
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn unbak binary");
        child
            .stdin
            .take()
            .expect("child stdin")
            .write_all(&stdin_bytes)
            .expect("write secret to stdin");
        child.wait_with_output().expect("wait for unbak binary")
    })
    .await
    .expect("join child task");
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        output.status.success(),
        "unbak keys create --secret-stdin failed: stdout={stdout} stderr={stderr}"
    );
    assert!(
        !stdout.contains(stdin_secret) && !stderr.contains(stdin_secret),
        "binary output must never leak plaintext secret"
    );
    let stdin_json: serde_json::Value =
        serde_json::from_str(&stdout).expect("parse binary json output");
    assert_eq!(stdin_json["command"], "keys.create");
    assert_eq!(stdin_json["data"]["name"], "pg-stdin-cred");
    let stdin_key_id: Uuid = stdin_json["data"]["id"]
        .as_str()
        .expect("stdin key id")
        .parse()
        .expect("uuid");
    let unwrapped_stdin = store
        .unwrap_secret_bytes(stdin_key_id, |_| true)
        .await
        .expect("unwrap secret uploaded via --secret-stdin");
    assert_eq!(unwrapped_stdin.expose_secret(), stdin_secret.as_bytes());

    // 7. External storage backend with --external-ref continues to work without secret input flags.
    let ext_out = run_cli(
        &[
            "unbak",
            "--json",
            "--config",
            &cfg_str,
            "keys",
            "create",
            "--name",
            "aws-pg-cred",
            "--purpose",
            "connection_credential",
            "--storage-backend",
            "aws_secrets_manager",
            "--external-ref",
            "arn:aws:secretsmanager:us-east-1:123456789012:secret:synthetic-db-cred",
        ],
        RemoteContextEnv::default(),
    )
    .await;
    assert_eq!(ext_out.command, "keys.create");
    assert_eq!(ext_out.data["storage_backend"], "aws_secrets_manager");

    let _ = std::fs::remove_dir_all(&tmp);
}

#[tokio::test]
async fn remote_cli_multi_workspace_context_isolation_and_pinned_tokens() {
    use unbak_server::AuthUser;
    use unbak_server::models::{CreateWorkspaceRequest, DEFAULT_WORKSPACE_ID};

    let (base_url, store, admin_pw, _approver_pw) = spawn_live_server().await;

    // Create a second workspace (`analytics`) directly in the store as the platform admin.
    let users = store.list_users().await.expect("list users");
    let admin_profile = users
        .into_iter()
        .find(|u| u.username == "cli_admin")
        .expect("find cli_admin");
    let admin_actor = AuthUser::interactive(admin_profile);
    let analytics_ws = store
        .create_workspace(
            &admin_actor,
            CreateWorkspaceRequest {
                slug: "analytics".to_owned(),
                display_name: "Analytics Workspace".to_owned(),
                description: "Synthetic analytics workspace".to_owned(),
            },
        )
        .await
        .expect("create analytics workspace");

    let tmp = std::env::temp_dir().join(format!("unbak-cli-ws-live-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&tmp).expect("mkdir tmp");
    let config_path = tmp.join("config.json");
    let pw_file = tmp.join("admin.pw");
    let slug_pqt_file = tmp.join("analytics-slug.token");
    let uuid_pqt_file = tmp.join("analytics-uuid.token");
    std::fs::write(&pw_file, format!("{admin_pw}\n")).expect("write pw");

    let cfg_str = config_path.to_string_lossy().into_owned();
    let pw_str = pw_file.to_string_lossy().into_owned();
    let slug_pqt_str = slug_pqt_file.to_string_lossy().into_owned();
    let uuid_pqt_str = uuid_pqt_file.to_string_lossy().into_owned();

    // 0. Login targeting an unknown workspace fails verification, revokes the freshly minted session,
    // and does not persist a profile.
    let bad_login_cli = Cli::try_parse_from([
        "unbak",
        "--json",
        "--server",
        &base_url,
        "--config",
        &cfg_str,
        "auth",
        "login",
        "--workspace",
        "nonexistent-ws",
        "--username",
        "cli_admin",
        "--password-file",
        &pw_str,
    ])
    .expect("parse bad login");
    execute_with_env(bad_login_cli, RemoteContextEnv::default())
        .await
        .expect_err("auth login with unknown workspace must fail verification");
    let leaked_sessions = store
        .list_user_sessions(admin_actor.id(), &[0u8; 32])
        .await
        .expect("list user sessions after failed login");
    assert!(
        leaked_sessions.is_empty(),
        "failed auth login must best-effort logout the newly minted session, found {leaked_sessions:?}"
    );
    assert!(
        !config_path.exists(),
        "failed auth login must not write CLI config file"
    );

    // 1. Login targeting `--workspace analytics` saves workspace in profile and reports active_workspace_id.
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
            "--workspace",
            "analytics",
            "--username",
            "cli_admin",
            "--password-file",
            &pw_str,
        ],
        RemoteContextEnv::default(),
    )
    .await;
    assert_eq!(login_out.command, "auth.login");
    assert_eq!(login_out.data["workspace"], "analytics");
    assert_eq!(
        login_out.data["active_workspace_id"],
        analytics_ws.id.to_string()
    );
    assert!(
        login_out.human_text.contains(&analytics_ws.id.to_string()),
        "login human text should include active workspace ID: {}",
        login_out.human_text
    );

    // 2. `auth status` shows both configured workspace and active_workspace_id in JSON and human text.
    let status_out = run_cli(
        &["unbak", "--json", "--config", &cfg_str, "auth", "status"],
        RemoteContextEnv::default(),
    )
    .await;
    assert_eq!(status_out.command, "auth.status");
    assert_eq!(status_out.data["workspace"], "analytics");
    assert_eq!(
        status_out.data["active_workspace_id"],
        analytics_ws.id.to_string()
    );
    assert!(
        status_out.human_text.contains("analytics")
            && status_out.human_text.contains(&analytics_ws.id.to_string()),
        "auth status human text should display configured and active workspace: {}",
        status_out.human_text
    );

    // 3. `workspaces list` returns both default and analytics workspaces.
    let list_ws = run_cli(
        &[
            "unbak",
            "--json",
            "--config",
            &cfg_str,
            "workspaces",
            "list",
        ],
        RemoteContextEnv::default(),
    )
    .await;
    assert_eq!(list_ws.command, "workspaces.list");
    let ws_slugs: Vec<&str> = list_ws.data["workspaces"]
        .as_array()
        .expect("workspaces array")
        .iter()
        .filter_map(|w| w["slug"].as_str())
        .collect();
    assert!(ws_slugs.contains(&"default"));
    assert!(ws_slugs.contains(&"analytics"));

    // 4. `workspaces use` rejects unknown workspaces without clobbering the saved profile.
    let bad_use_cli = Cli::try_parse_from([
        "unbak",
        "--json",
        "--config",
        &cfg_str,
        "workspaces",
        "use",
        "nonexistent-ws",
    ])
    .expect("parse bad use");
    execute_with_env(bad_use_cli, RemoteContextEnv::default())
        .await
        .expect_err("unknown workspace must fail verification");

    // Switch profile to `default` and verify persistence.
    let use_default = run_cli(
        &[
            "unbak",
            "--json",
            "--config",
            &cfg_str,
            "workspaces",
            "use",
            "default",
        ],
        RemoteContextEnv::default(),
    )
    .await;
    assert_eq!(use_default.command, "workspaces.use");
    assert_eq!(use_default.data["workspace"], "default");
    assert_eq!(
        use_default.data["active_workspace_id"],
        DEFAULT_WORKSPACE_ID.to_string()
    );

    // 5. Create one connection in `default` (from profile) and another in `analytics` (via `--workspace`).
    let default_conn = run_cli(
        &[
            "unbak",
            "--json",
            "--config",
            &cfg_str,
            "connections",
            "create",
            "--name",
            "default-ws-conn",
            "--kind",
            "postgres",
        ],
        RemoteContextEnv::default(),
    )
    .await;
    assert_eq!(default_conn.command, "connections.create");

    let analytics_conn = run_cli(
        &[
            "unbak",
            "--json",
            "--config",
            &cfg_str,
            "--workspace",
            "analytics",
            "connections",
            "create",
            "--name",
            "analytics-ws-conn",
            "--kind",
            "postgres",
        ],
        RemoteContextEnv::default(),
    )
    .await;
    assert_eq!(analytics_conn.command, "connections.create");

    // Verify isolation: default profile sees only `default-ws-conn`.
    let default_list = run_cli(
        &[
            "unbak",
            "--json",
            "--config",
            &cfg_str,
            "connections",
            "list",
        ],
        RemoteContextEnv::default(),
    )
    .await;
    let default_names: Vec<&str> = default_list.data["connections"]
        .as_array()
        .expect("default connections")
        .iter()
        .filter_map(|c| c["name"].as_str())
        .collect();
    assert_eq!(default_names, vec!["default-ws-conn"]);

    // Verify `UNBAK_WORKSPACE=analytics` overrides profile and sees only `analytics-ws-conn`.
    let env_analytics_list = run_cli(
        &[
            "unbak",
            "--json",
            "--config",
            &cfg_str,
            "connections",
            "list",
        ],
        RemoteContextEnv {
            workspace: Some("analytics".to_owned()),
            ..RemoteContextEnv::default()
        },
    )
    .await;
    let analytics_names: Vec<&str> = env_analytics_list.data["connections"]
        .as_array()
        .expect("analytics connections")
        .iter()
        .filter_map(|c| c["name"].as_str())
        .collect();
    assert_eq!(analytics_names, vec!["analytics-ws-conn"]);

    // 6. Mint workspace-pinned tokens by slug (with `--save-profile`) and by UUID.
    let slug_tok_out = run_cli(
        &[
            "unbak",
            "--json",
            "--config",
            &cfg_str,
            "auth",
            "token",
            "create",
            "--name",
            "analytics-ci-slug",
            "--workspace",
            "analytics",
            "--output-file",
            &slug_pqt_str,
            "--save-profile",
            "analytics-bot",
        ],
        RemoteContextEnv::default(),
    )
    .await;
    assert_eq!(slug_tok_out.command, "auth.token.create");
    assert_eq!(
        slug_tok_out.data["token"]["workspace_id"],
        analytics_ws.id.to_string()
    );
    assert!(
        !slug_tok_out.data.to_string().contains("unbak_pqt_")
            && !slug_tok_out.human_text.contains("unbak_pqt_"),
        "token output must never print raw token"
    );

    let analytics_ws_uuid = analytics_ws.id.to_string();
    let uuid_tok_out = run_cli(
        &[
            "unbak",
            "--json",
            "--config",
            &cfg_str,
            "auth",
            "token",
            "create",
            "--name",
            "analytics-ci-uuid",
            "--workspace",
            &analytics_ws_uuid,
            "--output-file",
            &uuid_pqt_str,
        ],
        RemoteContextEnv::default(),
    )
    .await;
    assert_eq!(uuid_tok_out.command, "auth.token.create");
    assert_eq!(
        uuid_tok_out.data["token"]["workspace_id"],
        analytics_ws.id.to_string()
    );

    // Verify saved profile includes workspace.
    let saved_cfg = unbak_cli::config::load_config(&config_path).expect("load saved config");
    assert_eq!(
        saved_cfg
            .profiles
            .get("analytics-bot")
            .and_then(|p| p.workspace.as_deref()),
        Some("analytics")
    );

    // Verify the pinned token stays locked to `analytics` even when NO `--workspace` or `UNBAK_WORKSPACE` is passed.
    let pinned_pqt = std::fs::read_to_string(&slug_pqt_file)
        .expect("read pinned token")
        .trim()
        .to_owned();
    let pinned_list = run_cli(
        &[
            "unbak",
            "--json",
            "--config",
            &cfg_str,
            "connections",
            "list",
        ],
        RemoteContextEnv {
            server_url: Some(base_url.clone()),
            token: Some(Sensitive::new(pinned_pqt.clone())),
            profile: Some("unconfigured-empty-profile".to_owned()),
            ..RemoteContextEnv::default()
        },
    )
    .await;
    let pinned_names: Vec<&str> = pinned_list.data["connections"]
        .as_array()
        .expect("pinned connections")
        .iter()
        .filter_map(|c| c["name"].as_str())
        .collect();
    assert_eq!(pinned_names, vec!["analytics-ws-conn"]);

    // Verify passing a conflicting `--workspace default` with the analytics-pinned token is rejected.
    let conflict_cli = Cli::try_parse_from([
        "unbak",
        "--json",
        "--config",
        &cfg_str,
        "--workspace",
        "default",
        "connections",
        "list",
    ])
    .expect("parse conflict cli");
    execute_with_env(
        conflict_cli,
        RemoteContextEnv {
            server_url: Some(base_url),
            token: Some(Sensitive::new(pinned_pqt)),
            ..RemoteContextEnv::default()
        },
    )
    .await
    .expect_err("pinned token must reject requests targeting another workspace");

    let _ = std::fs::remove_dir_all(&tmp);
}
