//! Binary entrypoint for `unbak`.

#![forbid(unsafe_code)]

use std::path::PathBuf;

use clap::Parser;
use unbak_cli::{Cli, RemoteContextEnv, execute_with_env};
use unbak_core::Sensitive;

fn env_string(name: &str) -> Option<String> {
    std::env::var_os(name)
        .and_then(|v| v.into_string().ok())
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
}

fn env_path(name: &str) -> Option<PathBuf> {
    std::env::var_os(name)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let cli = Cli::parse();
    let emit_json = cli.json;
    let env = RemoteContextEnv {
        server_url: env_string("UNBAK_SERVER_URL"),
        token: env_string("UNBAK_TOKEN").map(Sensitive::new),
        profile: env_string("UNBAK_PROFILE"),
        config_path: env_path("UNBAK_CONFIG"),
        home_dir: env_path("HOME"),
    };
    let output = execute_with_env(cli, env).await?;
    if emit_json {
        println!("{}", serde_json::to_string_pretty(&output)?);
    } else {
        println!("{}", output.human_text);
    }
    Ok(())
}
