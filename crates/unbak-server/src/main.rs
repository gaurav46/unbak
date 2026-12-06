//! Binary entrypoint for `unbak-server`.

#![forbid(unsafe_code)]

use std::net::SocketAddr;
use std::sync::Arc;

use anyhow::Context;
use clap::Parser;
use tracing_subscriber::EnvFilter;
use unbak_server::models::Role;
use unbak_server::{
    AppState, InMemoryStore, MetadataStore, NewUser, build_router, hash_password_async,
    secret_string,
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
    #[arg(long)]
    bootstrap_admin_user: Option<String>,

    /// Path to a file containing the bootstrap admin password (preferred over CLI flags/env).
    #[arg(long)]
    bootstrap_admin_password_file: Option<std::path::PathBuf>,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::from_default_env())
        .init();

    let args = ServerArgs::parse();
    let store = Arc::new(InMemoryStore::new());

    if let (Some(username), Some(pw_path)) = (
        args.bootstrap_admin_user,
        args.bootstrap_admin_password_file,
    ) {
        let raw_pw = std::fs::read_to_string(&pw_path).with_context(|| {
            format!(
                "failed to read bootstrap password file `{}`",
                pw_path.display()
            )
        })?;
        let trimmed = secret_string(raw_pw.trim_end_matches(&['\r', '\n'][..]));
        let password_hash = hash_password_async(trimmed).await?;
        store
            .create_user(NewUser {
                username: username.clone(),
                display_name: "Bootstrap Administrator".to_owned(),
                password_hash,
                roles: vec![Role::Admin, Role::Operator, Role::DataSteward],
            })
            .await?;
        tracing::info!(username = %username, "bootstrapped local admin user");
    }

    let app = build_router(AppState::new(store).with_allowed_origins(args.cors_origins));
    let listener = tokio::net::TcpListener::bind(args.bind)
        .await
        .with_context(|| format!("failed to bind unbak-server on {}", args.bind))?;
    tracing::info!(addr = %args.bind, "unbak-server listening");

    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await
        .context("unbak-server exited with error")?;
    Ok(())
}

async fn shutdown_signal() {
    let _ = tokio::signal::ctrl_c().await;
    tracing::info!("received shutdown signal, draining unbak-server");
}
