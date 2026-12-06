//! Binary entrypoint for `unbak`.

#![forbid(unsafe_code)]

use clap::Parser;
use unbak_cli::{Cli, execute};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let cli = Cli::parse();
    let emit_json = cli.json;
    let output = execute(cli).await?;
    if emit_json {
        println!("{}", serde_json::to_string_pretty(&output)?);
    } else {
        println!("{}", output.human_text);
    }
    Ok(())
}
