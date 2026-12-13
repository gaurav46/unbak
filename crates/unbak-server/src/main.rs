//! Binary entrypoint for `unbak-server`.

#![forbid(unsafe_code)]

use std::net::SocketAddr;
use std::sync::Arc;

use anyhow::Context;
use clap::Parser;
use tokio_util::sync::CancellationToken;
use tracing_subscriber::EnvFilter;
use unbak_server::models::Role;
use unbak_server::{
    AppState, EventHub, InMemoryStore, MetadataStore, NewUser, build_router,
    dummy_password_hash_async, secret_string,
};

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

    /// Explicit allowed CORS origins (repeatable; empty = same-origin only).
    #[arg(long = "cors-origin")]
    cors_origins: Vec<String>,

    /// Optional local dev bootstrap admin username (never use static dev credentials in prod).
    #[arg(long, requires = "bootstrap_admin_password_file")]
    bootstrap_admin_user: Option<String>,

    /// Path to a file containing the bootstrap admin password (preferred over CLI flags/env).
    #[arg(long, requires = "bootstrap_admin_user")]
    bootstrap_admin_password_file: Option<std::path::PathBuf>,

    /// Optional bootstrap approver username (provisions initial `approver` role under strict SoD).
    #[arg(long, requires = "bootstrap_approver_password_file")]
    bootstrap_approver_user: Option<String>,

    /// Path to a file containing the bootstrap approver password.
    #[arg(long, requires = "bootstrap_approver_user")]
    bootstrap_approver_password_file: Option<std::path::PathBuf>,
}

async fn bootstrap_account(
    store: &InMemoryStore,
    username: &str,
    display_name: &str,
    pw_path: &std::path::Path,
    roles: Vec<Role>,
) -> anyhow::Result<()> {
    let raw_pw = std::fs::read_to_string(pw_path).with_context(|| {
        format!(
            "failed to read bootstrap password file `{}`",
            pw_path.display()
        )
    })?;
    let trimmed = secret_string(raw_pw.trim_end_matches(&['\r', '\n'][..]));
    let password_hash = store.argon2_limiter().hash_password_async(trimmed).await?;
    store
        .create_user(NewUser {
            username: username.to_owned(),
            display_name: display_name.to_owned(),
            password_hash,
            roles,
        })
        .await?;
    Ok(())
}

async fn build_app(args: &ServerArgs, shutdown: CancellationToken) -> anyhow::Result<axum::Router> {
    let store = Arc::new(InMemoryStore::new());
    let argon2_limiter = store.argon2_limiter();
    // Pre-initialize the dummy Argon2id hash once at startup so concurrent first login requests
    // for nonexistent accounts do not pay or race on initialization.
    let _ = dummy_password_hash_async().await?;

    if let (Some(username), Some(pw_path)) = (
        args.bootstrap_admin_user.as_ref(),
        args.bootstrap_admin_password_file.as_ref(),
    ) {
        bootstrap_account(
            &store,
            username,
            "Bootstrap Administrator",
            pw_path,
            vec![Role::Admin, Role::Operator, Role::DataSteward],
        )
        .await?;
        tracing::info!(username = %username, "bootstrapped local admin user");
    }

    if let (Some(username), Some(pw_path)) = (
        args.bootstrap_approver_user.as_ref(),
        args.bootstrap_approver_password_file.as_ref(),
    ) {
        bootstrap_account(
            &store,
            username,
            "Bootstrap Approver",
            pw_path,
            vec![Role::Approver],
        )
        .await?;
        tracing::info!(username = %username, "bootstrapped local approver user");
    }

    Ok(build_router(
        AppState::new(store)
            .with_argon2_limiter(argon2_limiter)
            .with_events(EventHub::new().with_shutdown_token(shutdown))
            .with_allowed_origins(args.cors_origins.clone()),
    ))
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

    axum::serve(listener, app)
        .with_graceful_shutdown(async move {
            shutdown.await;
            shutdown_token.cancel();
        })
        .await
        .context("unbak-server exited with error")?;
    Ok(())
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::from_default_env())
        .init();

    let args = ServerArgs::parse();
    let shutdown_token = CancellationToken::new();
    let app = build_app(&args, shutdown_token.clone()).await?;
    serve_app(args.bind, app, shutdown_token, shutdown_signal()).await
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
    }
}
