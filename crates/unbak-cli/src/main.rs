//! Binary entrypoint for `unbak`.

#![forbid(unsafe_code)]

use std::path::PathBuf;

use clap::Parser;
use unbak_cli::{Cli, Command, RemoteContextEnv, execute_with_env};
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

fn env_bool(name: &str) -> bool {
    env_string(name).is_some_and(|v| {
        v == "1" || v.eq_ignore_ascii_case("true") || v.eq_ignore_ascii_case("yes")
    })
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let cli = Cli::parse();
    let emit_json = cli.json;
    let is_mcp = matches!(cli.command, Command::Mcp(_));
    let env = RemoteContextEnv {
        server_url: env_string("UNBAK_SERVER_URL"),
        token: env_string("UNBAK_TOKEN").map(Sensitive::new),
        profile: env_string("UNBAK_PROFILE"),
        workspace: env_string("UNBAK_WORKSPACE"),
        config_path: env_path("UNBAK_CONFIG"),
        home_dir: env_path("HOME"),
        allow_insecure_http: env_bool("UNBAK_ALLOW_INSECURE_HTTP"),
    };
    let output = execute_with_env(cli, env).await?;
    if !is_mcp {
        if emit_json {
            println!("{}", serde_json::to_string_pretty(&output)?);
        } else {
            println!("{}", output.human_text);
        }
    }
    Ok(())
}
