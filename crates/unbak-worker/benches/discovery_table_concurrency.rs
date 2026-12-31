//! Repeatable benchmark measuring multi-table snapshot discovery latency (wall-clock ms,
//! tables/sec, and speedup) comparing serial baseline (`concurrency = 1`) against bounded
//! concurrent execution (`concurrency = 4`) across 32 synthetic tables with realistic sample I/O
//! delay and classification work.
//!
//! Run with:
//! `cargo bench -p unbak-worker --bench discovery_table_concurrency`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used, clippy::cast_precision_loss)]

use std::sync::Arc;
use std::time::{Duration, Instant};

use arrow_array::{Int64Array, RecordBatch, StringArray};
use arrow_schema::{DataType, Field, Schema};
use async_trait::async_trait;
use serde_json::json;
use source_postgres::{InMemoryPostgresBackend, PostgresSource};
use tokio_util::sync::CancellationToken;
use unbak_core::{
    ByteBudget, Catalog, ColumnMeta, Ctx, Partition, ReadPlan, RunId, SampleRequest, Selection,
    SendableBatchStream, Source, SourceCaps, TableId, TableMeta,
};
use unbak_server::models::Connection;
use unbak_types::{LogicalType, NativeType};
use unbak_worker::{DEFAULT_BYTE_BUDGET, discover_and_classify_source_with_concurrency};

const TABLE_COUNT: usize = 32;
const ROWS_PER_TABLE: usize = 256;
const SAMPLE_IO_DELAY: Duration = Duration::from_millis(20);

struct DelayedDiscoverySource {
    inner: PostgresSource,
    sample_delay: Duration,
}

#[async_trait]
impl Source for DelayedDiscoverySource {
    fn kind(&self) -> &'static str {
        self.inner.kind()
    }

    async fn discover(&self, ctx: &Ctx) -> unbak_core::Result<Catalog> {
        self.inner.discover(ctx).await
    }

    async fn sample(
        &self,
        ctx: &Ctx,
        req: SampleRequest,
    ) -> unbak_core::Result<SendableBatchStream> {
        let stream = self.inner.sample(ctx, req).await?;
        tokio::time::sleep(self.sample_delay).await;
        Ok(stream)
    }

    async fn plan(&self, ctx: &Ctx, sel: &Selection) -> unbak_core::Result<ReadPlan> {
        self.inner.plan(ctx, sel).await
    }

    async fn read(&self, ctx: &Ctx, part: &Partition) -> unbak_core::Result<SendableBatchStream> {
        self.inner.read(ctx, part).await
    }

    fn capabilities(&self) -> SourceCaps {
        self.inner.capabilities()
    }
}

fn build_synthetic_table(table_name: &str, rows: usize) -> (TableMeta, RecordBatch) {
    let schema = Arc::new(Schema::new(vec![
        Field::new("patient_id", DataType::Int64, false),
        Field::new("full_name", DataType::Utf8, false),
        Field::new("ssn", DataType::Utf8, false),
        Field::new("email", DataType::Utf8, false),
        Field::new("phone", DataType::Utf8, false),
        Field::new("notes", DataType::Utf8, false),
        Field::new("status", DataType::Utf8, false),
    ]));

    let ids: Vec<i64> = (0..rows)
        .map(|i| i64::try_from(i + 1).expect("i64"))
        .collect();
    let names: Vec<String> = (0..rows)
        .map(|i| format!("SynthPerson{i:04} Sample{i:04}"))
        .collect();
    let ssns: Vec<String> = (0..rows)
        .map(|i| {
            format!(
                "{:03}-{:02}-{:04}",
                (i % 899) + 100,
                (i % 89) + 10,
                (i * 7) % 10_000
            )
        })
        .collect();
    let emails: Vec<String> = (0..rows)
        .map(|i| format!("synth.user{i:04}@example.com"))
        .collect();
    let phones: Vec<String> = (0..rows)
        .map(|i| format!("555-{:03}-{:04}", (i % 899) + 100, (i * 13) % 10_000))
        .collect();
    let notes: Vec<String> = (0..rows)
        .map(|i| format!("Synthetic clinical intake note #{i:04} for benchmark coverage"))
        .collect();
    let statuses: Vec<&str> = (0..rows)
        .map(|i| {
            if i.is_multiple_of(2) {
                "active"
            } else {
                "archived"
            }
        })
        .collect();

    let batch = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(Int64Array::from(ids)),
            Arc::new(StringArray::from(names)),
            Arc::new(StringArray::from(ssns)),
            Arc::new(StringArray::from(emails)),
            Arc::new(StringArray::from(phones)),
            Arc::new(StringArray::from(notes)),
            Arc::new(StringArray::from(statuses)),
        ],
    )
    .expect("synthetic batch");

    let meta = TableMeta {
        id: TableId::new("dbo", table_name),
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
                name: "full_name".to_owned(),
                ordinal: 1,
                native_type: NativeType::new("varchar(128)"),
                logical_type: LogicalType::Utf8,
                nullable: false,
                is_primary_key: false,
            },
            ColumnMeta {
                name: "ssn".to_owned(),
                ordinal: 2,
                native_type: NativeType::new("varchar(16)"),
                logical_type: LogicalType::Utf8,
                nullable: false,
                is_primary_key: false,
            },
            ColumnMeta {
                name: "email".to_owned(),
                ordinal: 3,
                native_type: NativeType::new("varchar(128)"),
                logical_type: LogicalType::Utf8,
                nullable: false,
                is_primary_key: false,
            },
            ColumnMeta {
                name: "phone".to_owned(),
                ordinal: 4,
                native_type: NativeType::new("varchar(32)"),
                logical_type: LogicalType::Utf8,
                nullable: false,
                is_primary_key: false,
            },
            ColumnMeta {
                name: "notes".to_owned(),
                ordinal: 5,
                native_type: NativeType::new("varchar(256)"),
                logical_type: LogicalType::Utf8,
                nullable: false,
                is_primary_key: false,
            },
            ColumnMeta {
                name: "status".to_owned(),
                ordinal: 6,
                native_type: NativeType::new("varchar(32)"),
                logical_type: LogicalType::Utf8,
                nullable: false,
                is_primary_key: false,
            },
        ],
        primary_key: vec!["patient_id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: Some(rows as u64),
        estimated_bytes: None,
    };

    (meta, batch)
}

fn main() {
    let worker_threads = 4;
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(worker_threads)
        .enable_all()
        .build()
        .expect("tokio multi-thread runtime");

    rt.block_on(async {
        let mut backend = InMemoryPostgresBackend::new();
        for idx in 0..TABLE_COUNT {
            let (meta, batch) =
                build_synthetic_table(&format!("bench_table_{idx:02}"), ROWS_PER_TABLE);
            backend
                .add_table_batches(meta, &[batch])
                .expect("insert bench table");
        }
        let source = DelayedDiscoverySource {
            inner: PostgresSource::new(Arc::new(backend)),
            sample_delay: SAMPLE_IO_DELAY,
        };

        let conn = Connection {
            id: uuid::Uuid::new_v4(),
            workspace_id: unbak_server::models::DEFAULT_WORKSPACE_ID,
            name: "bench-discovery-pg".to_owned(),
            kind: "postgres".to_owned(),
            config: json!({ "host": "db.example.invalid" }),
            secret_id: None,
            ssh_tunnel_secret_id: None,
            created_by: None,
            created_at: jiff::Timestamp::now(),
            latest_snapshot_id: None,
            is_sample: false,
            worker_zone: None,
        };

        // Warm up the lazily initialized built-in classifier OnceCell before timing.
        let mut warmup_backend = InMemoryPostgresBackend::new();
        let (warmup_meta, warmup_batch) = build_synthetic_table("warmup_table", 8);
        warmup_backend
            .add_table_batches(warmup_meta, &[warmup_batch])
            .expect("insert warmup table");
        let warmup_source = PostgresSource::new(Arc::new(warmup_backend));
        let warmup_ctx = Ctx::new(
            RunId::new("bench-warmup"),
            Arc::new(ByteBudget::new(DEFAULT_BYTE_BUDGET).expect("warmup budget")),
            CancellationToken::new(),
        );
        discover_and_classify_source_with_concurrency(
            &warmup_ctx,
            "bench-warmup",
            &conn,
            &warmup_source,
            &[],
            1,
        )
        .await
        .expect("warmup discovery");

        // 1. Baseline: concurrency = 1 (serial).
        let serial_budget = Arc::new(ByteBudget::new(DEFAULT_BYTE_BUDGET).expect("serial budget"));
        let serial_ctx = Ctx::new(
            RunId::new("bench-discovery-c1"),
            Arc::clone(&serial_budget),
            CancellationToken::new(),
        );
        let t_serial = Instant::now();
        let serial_res = discover_and_classify_source_with_concurrency(
            &serial_ctx,
            "bench-worker-c1",
            &conn,
            &source,
            &[],
            1,
        )
        .await
        .expect("serial discovery");
        let serial_wall = t_serial.elapsed();
        assert_eq!(serial_budget.stats().in_use, 0);

        // 2. Concurrent: concurrency = 4.
        let conc_budget = Arc::new(ByteBudget::new(DEFAULT_BYTE_BUDGET).expect("conc budget"));
        let conc_ctx = Ctx::new(
            RunId::new("bench-discovery-c4"),
            Arc::clone(&conc_budget),
            CancellationToken::new(),
        );
        let t_conc = Instant::now();
        let conc_res = discover_and_classify_source_with_concurrency(
            &conc_ctx,
            "bench-worker-c4",
            &conn,
            &source,
            &[],
            4,
        )
        .await
        .expect("concurrent discovery");
        let conc_wall = t_conc.elapsed();
        assert_eq!(conc_budget.stats().in_use, 0);

        // Verify deterministic output parity.
        assert_eq!(serial_res.tables.len(), TABLE_COUNT);
        assert_eq!(conc_res.tables.len(), TABLE_COUNT);
        let serial_keys: Vec<_> = serial_res
            .suggestions
            .iter()
            .map(|s| {
                (
                    s.table_ref.as_str(),
                    s.column_name.as_str(),
                    s.suggested_label,
                    s.detector.as_str(),
                )
            })
            .collect();
        let conc_keys: Vec<_> = conc_res
            .suggestions
            .iter()
            .map(|s| {
                (
                    s.table_ref.as_str(),
                    s.column_name.as_str(),
                    s.suggested_label,
                    s.detector.as_str(),
                )
            })
            .collect();
        assert_eq!(
            conc_keys, serial_keys,
            "concurrent discovery must produce identical suggestion ordering to serial baseline"
        );

        let serial_ms = serial_wall.as_secs_f64() * 1000.0;
        let conc_ms = conc_wall.as_secs_f64() * 1000.0;
        let serial_tps = TABLE_COUNT as f64 / serial_wall.as_secs_f64();
        let conc_tps = TABLE_COUNT as f64 / conc_wall.as_secs_f64();
        let speedup = serial_ms / conc_ms;

        println!("=== discovery_table_concurrency benchmark ===");
        println!(
            "config: tables={TABLE_COUNT}, rows_per_table={ROWS_PER_TABLE}, \
             sample_io_delay_ms={}, worker_threads={worker_threads}, suggestions={}",
            SAMPLE_IO_DELAY.as_millis(),
            conc_res.suggestions.len()
        );
        println!(
            "baseline (concurrency=1): wall_ms={serial_ms:.2}, tables_per_sec={serial_tps:.2}, \
             peak_budget_bytes={}",
            serial_budget.stats().peak_in_use
        );
        println!(
            "concurrent (concurrency=4): wall_ms={conc_ms:.2}, tables_per_sec={conc_tps:.2}, \
             peak_budget_bytes={}, speedup={speedup:.2}x",
            conc_budget.stats().peak_in_use
        );
    });
}
