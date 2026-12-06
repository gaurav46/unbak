//! Binary entrypoint for `unbak-worker`.

#![forbid(unsafe_code)]

use std::path::PathBuf;
use std::time::Duration;

use anyhow::Context;
use clap::Parser;
use tokio_util::sync::CancellationToken;
use tracing_subscriber::EnvFilter;
use unbak_core::{Sensitive, Zeroizing};
use unbak_server::models::PartitionWriteManifest;
use unbak_worker::{HttpLeaseClient, WorkerConfig, WorkerRunner};

#[derive(Debug, Parser)]
#[command(
    name = "unbak-worker",
    version,
    about = "unbak stateless partition worker (ADR 0010)"
)]
struct WorkerArgs {
    /// Control-plane server base URL.
    #[arg(long, default_value = "http://127.0.0.1:8080")]
    server_url: String,

    /// Unique worker instance identifier.
    #[arg(long, default_value = "worker-local-1")]
    worker_id: String,

    /// Path to a file containing the worker bearer token.
    #[arg(long)]
    token_file: PathBuf,

    /// Per-worker ByteBudget memory limit in bytes.
    #[arg(long, default_value_t = 64 * 1024 * 1024)]
    memory_limit_bytes: usize,

    /// Poll interval in milliseconds when the partition queue is empty.
    #[arg(long, default_value_t = 500)]
    poll_interval_ms: u64,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::from_default_env())
        .init();

    let args = WorkerArgs::parse();
    let raw_token = std::fs::read_to_string(&args.token_file)
        .with_context(|| format!("failed to read token file `{}`", args.token_file.display()))?;
    let token = Sensitive::new(Zeroizing::new(raw_token.trim().to_owned()));

    let client = HttpLeaseClient::new(args.server_url, token)?;
    let mut cfg = WorkerConfig::new(args.worker_id.clone());
    cfg.byte_budget_bytes = args.memory_limit_bytes;
    cfg.poll_interval = Duration::from_millis(args.poll_interval_ms);
    let runner = WorkerRunner::new(cfg)?;

    let cancel = CancellationToken::new();
    let cancel_signal = cancel.clone();
    tokio::spawn(async move {
        let _ = tokio::signal::ctrl_c().await;
        tracing::info!("worker received shutdown signal");
        cancel_signal.cancel();
    });

    tracing::info!(worker_id = %args.worker_id, "unbak-worker starting lease loop");
    let completed = runner
        .run_lease_loop(&client, None, &cancel, None, |part| async move {
            tracing::info!(partition_id = %part.partition_id, table = %part.table_name, "leased partition");
            let manifest = PartitionWriteManifest {
                partition_id: part.partition_id.clone(),
                rows_in: 0,
                rows_out: 0,
                bytes_written: 0,
                artifact_ids: vec![format!("noop-{}", part.partition_id)],
            };
            Ok((manifest, Vec::new()))
        })
        .await?;

    tracing::info!(
        completed_partitions = completed,
        "unbak-worker stopped cleanly"
    );
    Ok(())
}
