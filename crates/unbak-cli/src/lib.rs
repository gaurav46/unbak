//! Embeddable `unbak` CLI library (`--json` contract for goal G9).
//!
//! All commands return a structured [`CliOutput`] envelope that renders cleanly as either
//! human-readable text or deterministic JSON (`schema_version: "1"`).

#![forbid(unsafe_code)]

pub mod client;
pub mod config;
pub mod mcp;
pub mod remote;

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use anyhow::{Context, bail};
use arrow_array::{Int64Array, RecordBatch, StringArray};
use arrow_schema::{DataType, Field, Schema, SchemaRef};
use async_trait::async_trait;
use clap::{Args, Parser, Subcommand};
use futures::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio_util::sync::CancellationToken;
use unbak_core::{
    ByteBudget, Catalog, ColumnMeta, CommitInfo, Ctx, Error, Partition, PartitionId, PartitionSpec,
    PartitionWrite, Projection, ReadMode, ReadPlan, RunId, SampleRequest, Selection,
    SendableBatchStream, Sink, Source, SourceCaps, StageHandle, TableId, TableMeta, TargetSchema,
    TypeMapper, WriteMode,
};
use unbak_server::models::{AuditEntry, PolicyDefinition, PolicyEnvironment};
use unbak_server::{
    openapi_json_pretty, render_duckdb_views_sql, validate_object_store_url,
    validate_policy_definition, validate_sql_ident, verify_chain,
};
use unbak_types::{LogicalType, NativeType, TypeError};
use unbak_worker::WorkerRunner;

pub use crate::config::{RemoteContextEnv, RemoteOverrides};
pub use crate::mcp::McpArgs;
pub use crate::remote::{
    AuthArgs, ConnectionsArgs, KeysArgs, PipelinesArgs, PoliciesArgs, RunsArgs, SinksArgs,
    SystemArgs, WorkspacesArgs,
};

/// Top-level `unbak` CLI arguments.
#[derive(Debug, Parser)]
#[command(
    name = "unbak",
    version,
    about = "unbak: backups & databases -> governed, documented, de-identified datasets"
)]
pub struct Cli {
    /// Emit machine-readable JSON output for host embedding (G9).
    #[arg(long, global = true)]
    pub json: bool,

    /// Remote `unbak-server` base URL override (falls back to `UNBAK_SERVER_URL` or active profile).
    #[arg(long, global = true)]
    pub server: Option<String>,

    /// Named CLI profile override (falls back to `UNBAK_PROFILE` or config default).
    #[arg(long, global = true)]
    pub profile: Option<String>,

    /// Target workspace slug or UUID override (falls back to `UNBAK_WORKSPACE` or active profile).
    #[arg(long, global = true)]
    pub workspace: Option<String>,

    /// Path to the CLI profile config file (falls back to `UNBAK_CONFIG` or `~/.config/unbak/config.json`).
    #[arg(long, global = true)]
    pub config: Option<PathBuf>,

    /// Permit plain `http://` requests to non-loopback hosts (falls back to `UNBAK_ALLOW_INSECURE_HTTP=1`).
    #[arg(long, global = true, default_value_t = false)]
    pub allow_insecure_http: bool,

    /// Subcommand to execute.
    #[command(subcommand)]
    pub command: Command,
}

/// Supported top-level subcommands.
#[derive(Debug, Subcommand)]
pub enum Command {
    /// Inspect a local synthetic demo catalog for a source snapshot (requires `--demo`; no source I/O).
    Catalog(CatalogArgs),
    /// Compute a deterministic synthetic dry-run read plan (requires `--demo`; no source I/O).
    Plan(PlanArgs),
    /// Execute a synthetic local pipeline simulation under a bounded ByteBudget (requires `--demo`; no source I/O or sink writes).
    Run(RunArgs),
    /// Verify hash-chained audit logs or validate policy definitions.
    Verify(VerifyArgs),
    /// Emit or export the OpenAPI 3.1.0 specification JSON.
    Openapi(OpenapiArgs),
    /// Lake / Iceberg helpers (DuckDB view generation).
    Lake(LakeArgs),
    /// Authenticate and manage remote CLI profiles and `unbak_pqt_` API tokens.
    Auth(AuthArgs),
    /// List accessible workspaces or switch the active profile workspace on a live `unbak-server`.
    Workspaces(WorkspacesArgs),
    /// Manage remote source connections on a live `unbak-server`.
    Connections(ConnectionsArgs),
    /// Manage remote target sinks on a live `unbak-server`.
    Sinks(SinksArgs),
    /// Manage remote governance policies and draft versions on a live `unbak-server`.
    Policies(PoliciesArgs),
    /// Manage remote pipelines and trigger runs on a live `unbak-server`.
    Pipelines(PipelinesArgs),
    /// Inspect and manage pipeline runs on a live `unbak-server`.
    Runs(RunsArgs),
    /// Manage remote envelope-encrypted secret references on a live `unbak-server`.
    Keys(KeysArgs),
    /// Inspect live `unbak-server` system status and governance readiness.
    System(SystemArgs),
    /// Run the built-in Model Context Protocol (MCP) JSON-RPC 2.0 stdio server for AI agents.
    Mcp(McpArgs),
}

/// Arguments for `unbak catalog` (local synthetic simulation; requires `--demo`).
#[derive(Debug, Args)]
pub struct CatalogArgs {
    /// Required: run local synthetic simulation (no real source files are read).
    #[arg(long)]
    pub demo: bool,
    /// Source connector kind (`mssql-bak` or `postgres`, not a file path).
    #[arg(long, default_value = "mssql-bak")]
    pub source: String,
    /// Optional database name label for the synthetic catalog.
    #[arg(long, default_value = "SyntheticClinic")]
    pub database: String,
    /// Optional snapshot key label for the synthetic catalog.
    #[arg(long, default_value = "snap-local-v1")]
    pub snapshot_id: String,
}

/// Arguments for `unbak plan` (local synthetic simulation; requires `--demo`).
#[derive(Debug, Args)]
pub struct PlanArgs {
    /// Required: run local synthetic simulation (no real source files are read).
    #[arg(long)]
    pub demo: bool,
    /// Source connector kind (`mssql-bak` or `postgres`, not a file path).
    #[arg(long, default_value = "mssql-bak")]
    pub source: String,
    /// Schema-qualified table name (`schema.table`).
    #[arg(long, default_value = "dbo.patients")]
    pub table: String,
    /// Comma-separated allow-listed column names (deny-by-default).
    #[arg(long, value_delimiter = ',', default_value = "patient_id,status")]
    pub columns: Vec<String>,
    /// Number of deterministic partitions to plan.
    #[arg(long, default_value_t = 4)]
    pub partitions: u64,
}

/// Arguments for `unbak run` (local synthetic simulation; requires `--demo`).
#[derive(Debug, Args)]
pub struct RunArgs {
    /// Required: run local synthetic simulation (no real source I/O or sink writes).
    #[arg(long)]
    pub demo: bool,
    /// Source connector kind (`mssql-bak` or `postgres`, not a file path).
    #[arg(long, default_value = "mssql-bak")]
    pub source: String,
    /// Schema-qualified table name (`schema.table`).
    #[arg(long, default_value = "dbo.patients")]
    pub table: String,
    /// Comma-separated allow-listed column names (deny-by-default).
    #[arg(long, value_delimiter = ',', default_value = "patient_id,status")]
    pub columns: Vec<String>,
    /// Number of concurrent worker tasks.
    #[arg(long, default_value_t = 2)]
    pub workers: usize,
    /// Number of deterministic partitions.
    #[arg(long, default_value_t = 4)]
    pub partitions: u64,
    /// Per-worker memory limit in bytes (`ByteBudget`).
    #[arg(long, default_value_t = 4 * 1024 * 1024)]
    pub memory_limit_bytes: usize,
}

/// Arguments for `unbak verify`.
#[derive(Debug, Args)]
pub struct VerifyArgs {
    /// Path to a JSON file containing an array of `AuditEntry` objects (or `AuditListResponse`).
    #[arg(long)]
    pub audit_file: Option<PathBuf>,
    /// Path to a JSON file containing a `PolicyDefinition`.
    #[arg(long)]
    pub policy_file: Option<PathBuf>,
    /// Policy target environment (`lower-env` or `prod-analytics`) when verifying `--policy-file`.
    #[arg(long, default_value = "lower-env")]
    pub environment: String,
}

/// Arguments for `unbak openapi`.
#[derive(Debug, Args)]
pub struct OpenapiArgs {
    /// Optional output path to write the OpenAPI 3.1.0 JSON file (prints to stdout if omitted).
    #[arg(long)]
    pub output: Option<PathBuf>,
}

/// Arguments for `unbak lake`.
#[derive(Debug, Args)]
pub struct LakeArgs {
    /// Lake subcommand.
    #[command(subcommand)]
    pub command: LakeCommand,
}

/// Supported `unbak lake` subcommands.
#[derive(Debug, Subcommand)]
pub enum LakeCommand {
    /// Generate DuckDB SQL view definitions over Iceberg `iceberg_scan(...)`.
    Views(LakeViewsArgs),
}

/// Arguments for `unbak lake views`.
#[derive(Debug, Args)]
pub struct LakeViewsArgs {
    /// Sink name label.
    #[arg(long, default_value = "iceberg-lake")]
    pub sink: String,
    /// Base object-store warehouse URL.
    #[arg(long, default_value = "s3://unbak-lake/warehouse")]
    pub warehouse_url: String,
    /// Comma-separated table names (`schema.table` or `table`).
    #[arg(long, value_delimiter = ',', default_value = "dbo.patients")]
    pub tables: Vec<String>,
}

/// Stable machine-readable JSON output envelope (`schema_version = "1"`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct CliOutput {
    /// Contract schema version (`"1"`).
    pub schema_version: String,
    /// Executed command identifier (for example `"plan"`, `"run"`, `"lake.views"`).
    pub command: String,
    /// Command-specific structured JSON payload.
    pub data: serde_json::Value,
    /// Human-readable summary used when `--json` is not passed.
    #[serde(skip_serializing)]
    pub human_text: String,
}

/// Execute a parsed [`Cli`] command with default (empty) environment overrides.
pub async fn execute(cli: Cli) -> anyhow::Result<CliOutput> {
    execute_with_env(cli, RemoteContextEnv::default()).await
}

/// Execute a parsed [`Cli`] command using explicit process environment inputs.
pub async fn execute_with_env(cli: Cli, env: RemoteContextEnv) -> anyhow::Result<CliOutput> {
    let overrides = RemoteOverrides {
        server_url: cli.server,
        profile: cli.profile,
        workspace: cli.workspace,
        config_path: cli.config,
        allow_insecure_http: cli.allow_insecure_http,
    };
    match cli.command {
        Command::Catalog(args) => run_catalog(args),
        Command::Plan(args) => run_plan(args),
        Command::Run(args) => run_pipeline(args).await,
        Command::Verify(args) => run_verify(args),
        Command::Openapi(args) => run_openapi(args),
        Command::Lake(LakeArgs {
            command: LakeCommand::Views(args),
        }) => run_lake_views(args),
        Command::Auth(args) => remote::run_auth(args, &overrides, &env).await,
        Command::Workspaces(args) => remote::run_workspaces(args, &overrides, &env).await,
        Command::Connections(args) => remote::run_connections(args, &overrides, &env).await,
        Command::Sinks(args) => remote::run_sinks(args, &overrides, &env).await,
        Command::Policies(args) => remote::run_policies(args, &overrides, &env).await,
        Command::Pipelines(args) => remote::run_pipelines(args, &overrides, &env).await,
        Command::Runs(args) => remote::run_runs(args, &overrides, &env).await,
        Command::Keys(args) => remote::run_keys(args, &overrides, &env).await,
        Command::System(args) => remote::run_system(args, &overrides, &env).await,
        Command::Mcp(args) => mcp::run_mcp(args, &overrides, &env).await,
    }
}

fn parse_table_id(raw: &str) -> anyhow::Result<TableId> {
    let trimmed = raw.trim();
    if let Some((schema, name)) = trimmed.split_once('.') {
        if schema.is_empty() || name.is_empty() {
            bail!("invalid table identifier `{raw}`: expected `schema.table`");
        }
        Ok(TableId::new(schema, name))
    } else if !trimmed.is_empty() {
        Ok(TableId::new("dbo", trimmed))
    } else {
        bail!("table identifier must not be empty");
    }
}

const SUPPORTED_SOURCE_KINDS: &[&str] = &["mssql-bak", "postgres"];

const SYNTHETIC_BANNER: &str = "[DEMO / SYNTHETIC] Local simulation only — no real source files were read and no sink files were written.";

const SYNTHETIC_PLAN_WARNING: &str = "Running in --demo synthetic mode: no real source files were read and no sink files will be written.";

fn require_demo_mode(command: &str, demo: bool) -> anyhow::Result<()> {
    if demo {
        return Ok(());
    }
    bail!(
        "`unbak {command}` currently supports local synthetic demo simulations only and requires `--demo` \
         (no real source I/O or sink writes are performed). \
         Re-run with `unbak {command} --demo ...` to try standalone demo mode, or see `docs/DEVELOPMENT.md` \
         to start the full control-plane stack."
    );
}

fn validate_source_kind(source: &str) -> anyhow::Result<()> {
    if SUPPORTED_SOURCE_KINDS.contains(&source) {
        return Ok(());
    }
    bail!(
        "unsupported `--source` connector kind `{source}`: expected one of [{}] \
         (pass a connector kind, not a file path)",
        SUPPORTED_SOURCE_KINDS.join(", ")
    );
}

fn run_catalog(args: CatalogArgs) -> anyhow::Result<CliOutput> {
    require_demo_mode("catalog", args.demo)?;
    validate_source_kind(&args.source)?;
    let data = json!({
        "mode": "synthetic",
        "synthetic": true,
        "source_kind": args.source,
        "database_name": args.database,
        "snapshot_id": args.snapshot_id,
        "tables": [
            {
                "schema": "dbo",
                "name": "patients",
                "primary_key": ["patient_id"],
                "columns": [
                    { "name": "patient_id", "native_type": "bigint", "logical_type": "int64", "nullable": false },
                    { "name": "status", "native_type": "varchar(32)", "logical_type": "string", "nullable": false }
                ]
            }
        ]
    });
    let human_text = format!(
        "{SYNTHETIC_BANNER}\nCatalog {} ({}) snapshot={} tables=1 (dbo.patients: 2 columns)",
        args.database, args.source, args.snapshot_id
    );
    Ok(CliOutput {
        schema_version: "1".to_owned(),
        command: "catalog".to_owned(),
        data,
        human_text,
    })
}

fn run_plan(args: PlanArgs) -> anyhow::Result<CliOutput> {
    require_demo_mode("plan", args.demo)?;
    validate_source_kind(&args.source)?;
    if args.partitions == 0 {
        bail!("--partitions must be >= 1");
    }
    let table = parse_table_id(&args.table)?;
    let projection = Projection::for_table(&table, args.columns)?;
    let selection = Selection::new(table.clone(), projection.clone());

    let mut partition_ids = Vec::with_capacity(usize::try_from(args.partitions).unwrap_or(4));
    for ordinal in 0..args.partitions {
        let start = ordinal.saturating_mul(100);
        let end = start.saturating_add(100);
        let spec = PartitionSpec::Range {
            ordinal,
            start_offset: start,
            end_offset: end,
        };
        partition_ids.push(PartitionId::compute(&args.source, &selection, &spec).to_hex());
    }

    let estimated_rows = args.partitions.saturating_mul(100);
    let estimated_bytes = estimated_rows.saturating_mul(64);
    let data = json!({
        "mode": "synthetic",
        "synthetic": true,
        "source_kind": args.source,
        "table": table.to_string(),
        "columns": projection.columns(),
        "read_mode": "selective",
        "partition_count": partition_ids.len(),
        "estimated_rows": estimated_rows,
        "estimated_bytes": estimated_bytes,
        "partition_ids": partition_ids,
        "warnings": [SYNTHETIC_PLAN_WARNING]
    });
    let human_text = format!(
        "{SYNTHETIC_BANNER}\nPlan table={} mode=selective partitions={} estimated_rows={}",
        table, args.partitions, estimated_rows
    );
    Ok(CliOutput {
        schema_version: "1".to_owned(),
        command: "plan".to_owned(),
        data,
        human_text,
    })
}

struct CliSyntheticSource {
    kind: String,
    rows_per_partition: u64,
    partition_count: u64,
}

impl CliSyntheticSource {
    fn schema_for(cols: &[String]) -> SchemaRef {
        let fields: Vec<Field> = cols
            .iter()
            .enumerate()
            .map(|(i, name)| {
                if i == 0 {
                    Field::new(name, DataType::Int64, false)
                } else {
                    Field::new(name, DataType::Utf8, false)
                }
            })
            .collect();
        Arc::new(Schema::new(fields))
    }
}

#[async_trait]
impl Source for CliSyntheticSource {
    fn kind(&self) -> &'static str {
        "cli-synthetic"
    }

    async fn discover(&self, _ctx: &Ctx) -> unbak_core::Result<Catalog> {
        Ok(Catalog {
            source_kind: self.kind.clone(),
            database_name: Some("SyntheticClinic".to_owned()),
            snapshot_id: Some("snap-local".to_owned()),
            tables: vec![TableMeta {
                id: TableId::new("dbo", "patients"),
                columns: vec![
                    ColumnMeta {
                        name: "patient_id".to_owned(),
                        ordinal: 0,
                        native_type: NativeType::new("bigint"),
                        logical_type: LogicalType::Int64,
                        nullable: false,
                        is_primary_key: true,
                    },
                    ColumnMeta {
                        name: "status".to_owned(),
                        ordinal: 1,
                        native_type: NativeType::new("varchar(32)"),
                        logical_type: LogicalType::Utf8,
                        nullable: false,
                        is_primary_key: false,
                    },
                ],
                primary_key: vec!["patient_id".to_owned()],
                foreign_keys: vec![],
                estimated_rows: Some(self.rows_per_partition * self.partition_count),
                estimated_bytes: None,
            }],
        })
    }

    async fn sample(
        &self,
        _ctx: &Ctx,
        _req: SampleRequest,
    ) -> unbak_core::Result<SendableBatchStream> {
        Ok(Box::pin(futures::stream::empty()))
    }

    async fn plan(&self, _ctx: &Ctx, sel: &Selection) -> unbak_core::Result<ReadPlan> {
        let mut partitions = Vec::new();
        for ordinal in 0..self.partition_count {
            let start = ordinal.saturating_mul(self.rows_per_partition);
            let end = start.saturating_add(self.rows_per_partition);
            let spec = PartitionSpec::Range {
                ordinal,
                start_offset: start,
                end_offset: end,
            };
            partitions.push(Partition::new(
                &self.kind,
                sel.clone(),
                spec,
                Some(self.rows_per_partition.saturating_mul(32)),
            ));
        }
        Ok(ReadPlan {
            mode: ReadMode::Selective,
            partitions,
            estimated_bytes: Some(
                self.rows_per_partition
                    .saturating_mul(self.partition_count)
                    .saturating_mul(32),
            ),
            estimated_rows: Some(self.rows_per_partition.saturating_mul(self.partition_count)),
            warnings: vec![],
        })
    }

    async fn read(&self, _ctx: &Ctx, part: &Partition) -> unbak_core::Result<SendableBatchStream> {
        let (start, end) = match part.spec {
            PartitionSpec::Range {
                start_offset,
                end_offset,
                ..
            } => (start_offset, end_offset),
            _ => return Err(Error::data("cli_source", "expected Range partition spec")),
        };
        let cols = part.selection.projection.columns();
        let schema = Self::schema_for(cols);
        let mut arrays: Vec<arrow_array::ArrayRef> = Vec::with_capacity(cols.len());
        for (idx, _) in cols.iter().enumerate() {
            if idx == 0 {
                let ids: Vec<i64> = (start..end)
                    .map(|v| i64::try_from(v).unwrap_or(0))
                    .collect();
                arrays.push(Arc::new(Int64Array::from(ids)));
            } else {
                let vals: Vec<String> = (start..end).map(|v| format!("status_{}", v % 4)).collect();
                arrays.push(Arc::new(StringArray::from(vals)));
            }
        }
        let batch =
            RecordBatch::try_new(schema, arrays).map_err(|e| Error::arrow("cli_source", &e))?;
        Ok(Box::pin(futures::stream::once(async move { Ok(batch) })))
    }

    fn capabilities(&self) -> SourceCaps {
        SourceCaps {
            projection_pushdown: true,
            predicate_pushdown: false,
            partitionable: true,
            selective_read: true,
            columnstore: false,
            incremental: false,
        }
    }
}

struct CliNullMapper;

impl TypeMapper for CliNullMapper {
    fn kind(&self) -> &'static str {
        "cli-memory"
    }

    fn to_sink_ddl(&self, logical: &LogicalType, _nullable: bool) -> Result<String, TypeError> {
        Ok(format!("{logical:?}"))
    }
}

struct CliMemorySink {
    mapper: CliNullMapper,
    writes: Mutex<BTreeMap<PartitionId, u64>>,
}

impl CliMemorySink {
    fn new() -> Self {
        Self {
            mapper: CliNullMapper,
            writes: Mutex::new(BTreeMap::new()),
        }
    }
}

#[async_trait]
impl Sink for CliMemorySink {
    fn kind(&self) -> &'static str {
        "cli-memory"
    }

    async fn prepare(
        &self,
        ctx: &Ctx,
        schema: &TargetSchema,
        mode: WriteMode,
    ) -> unbak_core::Result<StageHandle> {
        Ok(StageHandle {
            stage_id: format!("cli-stage-{}", ctx.run_id()),
            target_table: schema.table.clone(),
            mode,
        })
    }

    async fn write(
        &self,
        _ctx: &Ctx,
        _handle: &StageHandle,
        part: &Partition,
        mut batches: SendableBatchStream,
    ) -> unbak_core::Result<PartitionWrite> {
        let mut rows = 0u64;
        let mut bytes = 0u64;
        while let Some(item) = batches.next().await {
            let batch = item?;
            rows = rows.saturating_add(u64::try_from(batch.num_rows()).unwrap_or(0));
            bytes = bytes.saturating_add(u64::try_from(batch.get_array_memory_size()).unwrap_or(0));
        }
        if let Ok(mut guard) = self.writes.lock() {
            guard.insert(part.id, rows);
        }
        Ok(PartitionWrite {
            partition_id: part.id,
            rows_written: rows,
            bytes_written: bytes,
            artifact_ids: vec![format!("part-{}", part.id.to_hex())],
        })
    }

    async fn commit(
        &self,
        _ctx: &Ctx,
        handle: StageHandle,
        writes: Vec<PartitionWrite>,
    ) -> unbak_core::Result<CommitInfo> {
        let total_rows = writes.iter().map(|w| w.rows_written).sum();
        let total_bytes = writes.iter().map(|w| w.bytes_written).sum();
        Ok(CommitInfo {
            commit_id: format!("commit-{}", handle.stage_id),
            partitions_committed: writes.len(),
            total_rows,
            total_bytes,
        })
    }

    async fn abort(&self, _ctx: &Ctx, _handle: StageHandle) -> unbak_core::Result<()> {
        Ok(())
    }

    fn type_mapper(&self) -> &dyn TypeMapper {
        &self.mapper
    }
}

async fn run_pipeline(args: RunArgs) -> anyhow::Result<CliOutput> {
    require_demo_mode("run", args.demo)?;
    validate_source_kind(&args.source)?;
    if args.workers == 0 {
        bail!("--workers must be >= 1");
    }
    if args.partitions == 0 {
        bail!("--partitions must be >= 1");
    }
    let table = parse_table_id(&args.table)?;
    let projection = Projection::for_table(&table, args.columns.clone())?;
    let selection = Selection::new(table.clone(), projection);

    let source = Arc::new(CliSyntheticSource {
        kind: args.source.clone(),
        rows_per_partition: 50,
        partition_count: args.partitions,
    });
    let sink = Arc::new(CliMemorySink::new());
    let budget = Arc::new(ByteBudget::new(args.memory_limit_bytes)?);
    let cancel = CancellationToken::new();
    let ctx = Ctx::new(RunId::new("cli-local-run"), budget, cancel);

    let plan = source.plan(&ctx, &selection).await?;
    let target_schema = TargetSchema {
        table: table.clone(),
        arrow_schema: CliSyntheticSource::schema_for(&args.columns),
        primary_key: vec![args.columns[0].clone()],
        destination_naming: None,
    };
    let stage = sink.prepare(&ctx, &target_schema, WriteMode::Lake).await?;
    let (commit, reports) = WorkerRunner::run_coordinated_pool(
        &ctx,
        args.workers,
        args.memory_limit_bytes,
        source,
        Arc::new(Vec::new()),
        sink,
        stage,
        plan.partitions,
    )
    .await?;

    let data = json!({
        "mode": "synthetic",
        "synthetic": true,
        "status": "committed",
        "commit_id": commit.commit_id,
        "table": table.to_string(),
        "workers": args.workers,
        "partitions_committed": commit.partitions_committed,
        "rows_written": commit.total_rows,
        "bytes_written": commit.total_bytes,
        "partition_ids": reports.iter().map(|r| r.write.partition_id.to_hex()).collect::<Vec<_>>()
    });
    let human_text = format!(
        "{SYNTHETIC_BANNER}\nCommitted {} ({} partitions, {} rows, {} workers)",
        commit.commit_id, commit.partitions_committed, commit.total_rows, args.workers
    );
    Ok(CliOutput {
        schema_version: "1".to_owned(),
        command: "run".to_owned(),
        data,
        human_text,
    })
}

fn run_verify(args: VerifyArgs) -> anyhow::Result<CliOutput> {
    if args.audit_file.is_none() && args.policy_file.is_none() {
        bail!("specify at least one of --audit-file or --policy-file");
    }

    let mut checks = serde_json::Map::new();
    if let Some(audit_path) = args.audit_file {
        let raw = std::fs::read_to_string(&audit_path)
            .with_context(|| format!("failed to read audit file `{}`", audit_path.display()))?;
        let val: serde_json::Value = serde_json::from_str(&raw)?;
        let entries: Vec<AuditEntry> = if val.is_array() {
            serde_json::from_value(val)?
        } else if let Some(arr) = val.get("entries") {
            serde_json::from_value(arr.clone())?
        } else {
            bail!("audit file must be a JSON array or an object with `entries`");
        };
        verify_chain(&entries)?;
        checks.insert(
            "audit_chain".to_owned(),
            json!({ "valid": true, "entry_count": entries.len() }),
        );
    }

    if let Some(policy_path) = args.policy_file {
        let raw = std::fs::read_to_string(&policy_path)
            .with_context(|| format!("failed to read policy file `{}`", policy_path.display()))?;
        let def: PolicyDefinition = serde_json::from_str(&raw)?;
        let env = match args.environment.as_str() {
            "lower-env" => PolicyEnvironment::LowerEnv,
            "prod-analytics" => PolicyEnvironment::ProdAnalytics,
            other => bail!(
                "unsupported environment `{other}` (expected `lower-env` or `prod-analytics`)"
            ),
        };
        validate_policy_definition(env, &def)?;
        checks.insert(
            "policy".to_owned(),
            json!({ "valid": true, "environment": args.environment, "table_count": def.tables.len() }),
        );
    }

    let data = json!({
        "verified": true,
        "checks": checks
    });
    Ok(CliOutput {
        schema_version: "1".to_owned(),
        command: "verify".to_owned(),
        data,
        human_text: "Verification passed.".to_owned(),
    })
}

fn run_openapi(args: OpenapiArgs) -> anyhow::Result<CliOutput> {
    let spec_pretty = openapi_json_pretty()?;
    if let Some(out_path) = args.output {
        if let Some(parent) = out_path.parent()
            && !parent.as_os_str().is_empty()
        {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(&out_path, &spec_pretty)
            .with_context(|| format!("failed to write OpenAPI spec to `{}`", out_path.display()))?;
        let data = json!({
            "openapi": "3.1.0",
            "written_to": out_path.display().to_string(),
            "bytes": spec_pretty.len()
        });
        Ok(CliOutput {
            schema_version: "1".to_owned(),
            command: "openapi".to_owned(),
            data,
            human_text: format!("Wrote OpenAPI 3.1.0 spec to {}", out_path.display()),
        })
    } else {
        let spec_val: serde_json::Value = serde_json::from_str(&spec_pretty)?;
        Ok(CliOutput {
            schema_version: "1".to_owned(),
            command: "openapi".to_owned(),
            data: spec_val,
            human_text: spec_pretty,
        })
    }
}

fn run_lake_views(args: LakeViewsArgs) -> anyhow::Result<CliOutput> {
    validate_object_store_url(&args.warehouse_url)?;
    let base_url = args.warehouse_url.trim().trim_end_matches('/');

    let mut table_pairs = Vec::with_capacity(args.tables.len());
    let mut views = Vec::with_capacity(args.tables.len());
    for raw_table in &args.tables {
        let tid = parse_table_id(raw_table)?;
        validate_sql_ident("schema", &tid.schema)?;
        validate_sql_ident("table", &tid.name)?;
        let view_name = format!("{}_{}", tid.schema, tid.name);
        let metadata_path = format!("{base_url}/{view_name}/metadata/v1.metadata.json");
        views.push(json!({
            "view_name": view_name,
            "metadata_location": metadata_path
        }));
        table_pairs.push((tid.schema, tid.name));
    }

    let sql = render_duckdb_views_sql(&args.sink, base_url, &table_pairs)?;
    let data = json!({
        "sink": args.sink,
        "warehouse_url": base_url,
        "views": views,
        "sql": sql
    });
    Ok(CliOutput {
        schema_version: "1".to_owned(),
        command: "lake.views".to_owned(),
        data,
        human_text: sql,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn require_demo_mode_and_validate_source_kind_fail_closed() {
        assert!(require_demo_mode("catalog", true).is_ok());
        let err = require_demo_mode("catalog", false)
            .expect_err("missing --demo must fail")
            .to_string();
        assert!(err.contains("--demo"));
        assert!(err.contains("docs/DEVELOPMENT.md"));

        assert!(validate_source_kind("mssql-bak").is_ok());
        assert!(validate_source_kind("postgres").is_ok());
        let src_err = validate_source_kind("/nonexistent/prod.bak")
            .expect_err("file path must fail source validation")
            .to_string();
        assert!(src_err.contains("/nonexistent/prod.bak"));
        assert!(src_err.contains("mssql-bak"));
        assert!(src_err.contains("postgres"));
    }

    #[test]
    fn parse_table_id_handles_qualified_bare_and_invalid_inputs() {
        assert_eq!(
            parse_table_id("sales.orders").expect("qualified"),
            TableId::new("sales", "orders")
        );
        assert_eq!(
            parse_table_id("patients").expect("bare defaults to dbo"),
            TableId::new("dbo", "patients")
        );
        assert!(parse_table_id("").is_err());
        assert!(parse_table_id("   ").is_err());
        assert!(parse_table_id(".patients").is_err());
        assert!(parse_table_id("dbo.").is_err());
    }

    #[tokio::test]
    async fn synthetic_source_and_memory_sink_implement_full_core_contracts() {
        let src = CliSyntheticSource {
            kind: "mssql-bak".to_owned(),
            rows_per_partition: 4,
            partition_count: 1,
        };
        assert_eq!(src.kind(), "cli-synthetic");
        assert!(src.capabilities().projection_pushdown);

        let budget = Arc::new(ByteBudget::new(1024 * 1024).expect("budget"));
        let ctx = Ctx::new(RunId::new("cli-unit"), budget, CancellationToken::new());

        let cat = src.discover(&ctx).await.expect("discover");
        assert_eq!(cat.tables.len(), 1);
        assert_eq!(cat.tables[0].id, TableId::new("dbo", "patients"));

        let table = TableId::new("dbo", "patients");
        let proj = Projection::for_table(&table, vec!["patient_id".to_owned()]).expect("proj");
        let sample_stream = src
            .sample(
                &ctx,
                SampleRequest::new(table.clone(), proj.clone(), 5).expect("req"),
            )
            .await
            .expect("sample");
        assert_eq!(sample_stream.collect::<Vec<_>>().await.len(), 0);

        let bad_part = Partition::new(
            "mssql-bak",
            Selection::new(table.clone(), proj),
            PartitionSpec::Columnstore {
                start_rowgroup: 0,
                end_rowgroup: 1,
            },
            None,
        );
        assert!(src.read(&ctx, &bad_part).await.is_err());

        let sink = CliMemorySink::new();
        assert_eq!(sink.kind(), "cli-memory");
        assert_eq!(sink.type_mapper().kind(), "cli-memory");
        assert_eq!(
            sink.type_mapper()
                .to_sink_ddl(&LogicalType::Int64, false)
                .expect("ddl"),
            "Int64"
        );
        let stage = StageHandle {
            stage_id: "s1".to_owned(),
            target_table: table,
            mode: WriteMode::Lake,
        };
        sink.abort(&ctx, stage).await.expect("abort");
    }
}
