//! Integration tests for governed object-store dead-letter capture (`fail_partition` default,
//! `quarantine_continue` with AES-256-GCM envelope encryption + Parquet round-trip, and
//! `max_rejected_rows_per_partition` threshold abort without partial sink commit).

#![expect(clippy::expect_used)]

use std::sync::{Arc, Mutex};

use arrow_array::{Array, Int64Array, RecordBatch, StringArray};
use arrow_schema::{DataType, Field, Schema, SchemaRef};
use async_trait::async_trait;
use futures::StreamExt;
use parquet::arrow::arrow_reader::ParquetRecordBatchReaderBuilder;
use tokio_util::bytes::Bytes;
use tokio_util::sync::CancellationToken;
use unbak_core::{
    ByteBudget, Catalog, CommitInfo, Ctx, Error, Partition, PartitionSpec, PartitionWrite,
    Projection, ReadMode, ReadPlan, RunId, SampleRequest, Selection, SendableBatchStream, Sink,
    Source, SourceCaps, StageHandle, TableId, TargetSchema, Transform, TypeMapper, WriteMode,
};
use unbak_keys::{KekMaterial, KekProvider, KeyError};
use unbak_server::models::{DeadLetterMode, DeadLetterPolicy};
use unbak_types::{LogicalType, TypeError};
use unbak_worker::dead_letter::{
    DeadLetterContext, InMemoryDeadLetterStore, decrypt_dead_letter_artifact,
};
use unbak_worker::{WorkerConfig, WorkerError, WorkerRunner};

fn patient_schema() -> SchemaRef {
    Arc::new(Schema::new(vec![
        Field::new("id", DataType::Int64, false),
        Field::new("email", DataType::Utf8, false),
    ]))
}

fn patient_batch(rows: &[(i64, &str)]) -> RecordBatch {
    let ids: Vec<i64> = rows.iter().map(|(id, _)| *id).collect();
    let emails: Vec<&str> = rows.iter().map(|(_, e)| *e).collect();
    RecordBatch::try_new(
        patient_schema(),
        vec![
            Arc::new(Int64Array::from(ids)),
            Arc::new(StringArray::from(emails)),
        ],
    )
    .expect("valid patient batch")
}

fn test_partition() -> Partition {
    let table = TableId::new("dbo", "Patients");
    let proj =
        Projection::for_table(&table, vec!["id".to_owned(), "email".to_owned()]).expect("proj");
    Partition::new(
        "test-src",
        Selection::new(table, proj),
        PartitionSpec::Range {
            ordinal: 0,
            start_offset: 0,
            end_offset: 100,
        },
        None,
    )
}

fn test_stage() -> StageHandle {
    StageHandle {
        stage_id: "stage-dlq".to_owned(),
        target_table: TableId::new("dbo", "Patients"),
        mode: WriteMode::Raw,
    }
}

struct TestSource {
    batches: Vec<RecordBatch>,
}

#[async_trait]
impl Source for TestSource {
    fn kind(&self) -> &'static str {
        "test-src"
    }

    async fn discover(&self, _ctx: &Ctx) -> unbak_core::Result<Catalog> {
        Ok(Catalog::default())
    }

    async fn sample(
        &self,
        _ctx: &Ctx,
        _req: SampleRequest,
    ) -> unbak_core::Result<SendableBatchStream> {
        Ok(Box::pin(futures::stream::empty()))
    }

    async fn plan(&self, _ctx: &Ctx, _sel: &Selection) -> unbak_core::Result<ReadPlan> {
        Ok(ReadPlan {
            mode: ReadMode::Selective,
            partitions: vec![test_partition()],
            estimated_bytes: None,
            estimated_rows: None,
            warnings: vec![],
        })
    }

    async fn read(&self, _ctx: &Ctx, _part: &Partition) -> unbak_core::Result<SendableBatchStream> {
        let items: Vec<unbak_core::Result<RecordBatch>> =
            self.batches.iter().cloned().map(Ok).collect();
        Ok(Box::pin(futures::stream::iter(items)))
    }

    fn capabilities(&self) -> SourceCaps {
        SourceCaps {
            projection_pushdown: true,
            ..SourceCaps::default()
        }
    }
}

struct RecordingSink {
    written_ids: Mutex<Vec<i64>>,
    aborted_on_error: Mutex<bool>,
}

impl RecordingSink {
    fn new() -> Self {
        Self {
            written_ids: Mutex::new(Vec::new()),
            aborted_on_error: Mutex::new(false),
        }
    }

    fn ids(&self) -> Vec<i64> {
        self.written_ids.lock().expect("lock").clone()
    }
}

struct NoopTypeMapper;

impl TypeMapper for NoopTypeMapper {
    fn kind(&self) -> &'static str {
        "recording-sink"
    }

    fn to_sink_ddl(&self, logical: &LogicalType, _nullable: bool) -> Result<String, TypeError> {
        Ok(logical.to_string())
    }
}

#[async_trait]
impl Sink for RecordingSink {
    fn kind(&self) -> &'static str {
        "recording-sink"
    }

    async fn prepare(
        &self,
        _ctx: &Ctx,
        _target: &TargetSchema,
        _mode: WriteMode,
    ) -> unbak_core::Result<StageHandle> {
        Ok(test_stage())
    }

    async fn write(
        &self,
        _ctx: &Ctx,
        _stage: &StageHandle,
        partition: &Partition,
        mut stream: SendableBatchStream,
    ) -> unbak_core::Result<PartitionWrite> {
        let mut staged_ids = Vec::new();
        let mut bytes_written = 0u64;
        while let Some(item) = stream.next().await {
            match item {
                Ok(batch) => {
                    bytes_written =
                        bytes_written.saturating_add(batch.get_array_memory_size() as u64);
                    let id_col = batch
                        .column(0)
                        .as_any()
                        .downcast_ref::<Int64Array>()
                        .expect("id col");
                    for idx in 0..id_col.len() {
                        staged_ids.push(id_col.value(idx));
                    }
                }
                Err(err) => {
                    // Abort staged data so no partial writes are published on error.
                    *self.aborted_on_error.lock().expect("lock") = true;
                    return Err(err);
                }
            }
        }
        let rows = staged_ids.len() as u64;
        self.written_ids.lock().expect("lock").extend(staged_ids);
        Ok(PartitionWrite::new(
            partition.id,
            rows,
            bytes_written,
            vec!["artifact-valid-0".to_owned()],
        ))
    }

    async fn commit(
        &self,
        _ctx: &Ctx,
        _stage: StageHandle,
        writes: Vec<PartitionWrite>,
    ) -> unbak_core::Result<CommitInfo> {
        let total_rows = writes.iter().map(|w| w.rows_written).sum();
        let total_bytes = writes.iter().map(|w| w.bytes_written).sum();
        let partitions_committed = writes.len();
        Ok(CommitInfo {
            commit_id: "commit-test".to_owned(),
            total_rows,
            total_bytes,
            partitions_committed,
        })
    }

    async fn abort(&self, _ctx: &Ctx, _stage: StageHandle) -> unbak_core::Result<()> {
        Ok(())
    }

    fn type_mapper(&self) -> &dyn TypeMapper {
        &NoopTypeMapper
    }
}

/// Transform that fails with a non-retryable `Error::data` whenever an email lacks `@`.
struct EmailValidationTransform;

impl Transform for EmailValidationTransform {
    fn name(&self) -> &'static str {
        "validate_email"
    }

    fn output_schema(&self, input: &SchemaRef) -> unbak_core::Result<SchemaRef> {
        Ok(Arc::clone(input))
    }

    fn apply(&self, batch: RecordBatch) -> unbak_core::Result<RecordBatch> {
        let emails = batch
            .column(1)
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("email column");
        for idx in 0..emails.len() {
            let val = emails.value(idx);
            if !val.contains('@') {
                return Err(Error::data(
                    "validate_email",
                    format!("invalid email format for value '{val}'"),
                ));
            }
        }
        Ok(batch)
    }
}

struct StaticTestKekProvider {
    kek_id: String,
    key: [u8; 32],
}

#[async_trait]
impl KekProvider for StaticTestKekProvider {
    async fn active_kek_id(&self) -> unbak_keys::Result<String> {
        Ok(self.kek_id.clone())
    }

    async fn get_kek(&self, kek_id: &str) -> unbak_keys::Result<KekMaterial> {
        if kek_id != self.kek_id {
            return Err(KeyError::KekNotFound {
                kek_id: kek_id.to_owned(),
            });
        }
        KekMaterial::from_bytes(kek_id, self.key.to_vec())
    }
}

fn test_ctx() -> Ctx {
    let budget = Arc::new(ByteBudget::new(8 * 1024 * 1024).expect("budget"));
    Ctx::new(RunId::new("run-dlq-test"), budget, CancellationToken::new())
}

#[tokio::test]
async fn default_fail_partition_aborts_on_malformed_row() {
    let runner = WorkerRunner::new(WorkerConfig::new("worker-dlq-1")).expect("runner");
    let source = TestSource {
        batches: vec![patient_batch(&[
            (1, "alice@example.org"),
            (2, "malformed-not-an-email"),
            (3, "carol@example.org"),
        ])],
    };
    let sink = RecordingSink::new();
    let transforms: Vec<Arc<dyn Transform>> = vec![Arc::new(EmailValidationTransform)];

    let err = runner
        .execute_partition(
            &test_ctx(),
            &source,
            &transforms,
            &sink,
            &test_stage(),
            &test_partition(),
        )
        .await
        .expect_err("default fail_partition must fail on malformed row");

    assert!(!err.is_retryable());
    assert_eq!(err.kind_label(), "data");
    assert!(
        sink.ids().is_empty(),
        "no partial rows should be committed on fail_partition"
    );
}

#[tokio::test]
async fn quarantine_continue_streams_valid_rows_and_writes_encrypted_parquet_dlq() {
    let runner = WorkerRunner::new(WorkerConfig::new("worker-dlq-2")).expect("runner");
    let source = TestSource {
        batches: vec![patient_batch(&[
            (10, "alice@example.org"),
            (11, "secret-bad-ssn-123-45-6789"),
            (12, "bob@example.org"),
            (13, "another-bad-value"),
        ])],
    };
    let sink = RecordingSink::new();
    let transforms: Vec<Arc<dyn Transform>> = vec![Arc::new(EmailValidationTransform)];
    let dlq_store = Arc::new(InMemoryDeadLetterStore::new());
    let kek: Arc<dyn KekProvider> = Arc::new(StaticTestKekProvider {
        kek_id: "dlq-kek".to_owned(),
        key: [0x42; 32],
    });

    let dlq_ctx = DeadLetterContext {
        policy: DeadLetterPolicy {
            mode: DeadLetterMode::QuarantineContinue,
            max_rejected_rows_per_partition: Some(500),
            uri_prefix: Some("s3://clinical-dlq-prod/unbak/run-test".to_owned()),
            encryption_key_id: Some("dlq-kek".to_owned()),
            encryption_key_version: Some(3),
        },
        store: dlq_store.clone(),
        kek_provider: Some(Arc::clone(&kek)),
        partition_id: "part-02".to_owned(),
    };

    let report = runner
        .execute_partition_with_dead_letter(
            &test_ctx(),
            &source,
            &transforms,
            &sink,
            &test_stage(),
            &test_partition(),
            None,
            None,
            Some(dlq_ctx),
        )
        .await
        .expect("quarantine_continue should complete partition");

    // Valid rows streamed to sink.
    assert_eq!(sink.ids(), vec![10, 12]);
    assert_eq!(report.stats.rows_in, 4);
    assert_eq!(report.stats.rows_out, 2);
    assert_eq!(report.stats.rows_rejected, 2);
    assert_eq!(report.write.rows_written, 2);
    assert_eq!(report.write.rows_rejected, 2);

    // Control-plane rejection_reasons must be value-free (no raw rejected values).
    assert_eq!(report.write.rejection_reasons.values().sum::<u64>(), 2);
    for reason in report.write.rejection_reasons.keys() {
        assert!(
            !reason.contains("123-45-6789") && !reason.contains("another-bad-value"),
            "rejection reason must never leak raw row values: {reason}"
        );
    }

    // Encrypted dead-letter artifact recorded and stored.
    assert_eq!(report.write.dead_letter_artifacts.len(), 1);
    let artifact = &report.write.dead_letter_artifacts[0];
    assert_eq!(
        artifact.uri,
        "s3://clinical-dlq-prod/unbak/run-test/part-02-dlq.parquet.enc"
    );
    assert_eq!(artifact.row_count, 2);
    assert!(artifact.byte_size > 0);
    assert_eq!(artifact.key_id.as_deref(), Some("dlq-kek"));
    assert_eq!(artifact.key_version, Some(3));

    // Decrypt envelope and verify Parquet payload contains the 2 rejected rows + metadata columns.
    let encrypted_bytes = dlq_store
        .get(&artifact.uri)
        .expect("artifact present in store");
    let plaintext = decrypt_dead_letter_artifact(kek, &encrypted_bytes)
        .await
        .expect("decrypt dead-letter envelope");
    let reader =
        ParquetRecordBatchReaderBuilder::try_new(Bytes::copy_from_slice(plaintext.expose_secret()))
            .expect("valid parquet")
            .build()
            .expect("parquet reader");
    let batches: Vec<RecordBatch> = reader.map(|b| b.expect("batch")).collect();
    let total_dlq_rows: usize = batches.iter().map(RecordBatch::num_rows).sum();
    assert_eq!(total_dlq_rows, 2);

    let first = &batches[0];
    let schema = first.schema();
    assert!(schema.index_of("_unbak_error_stage").is_ok());
    assert!(schema.index_of("_unbak_error_reason").is_ok());
    assert!(schema.index_of("_unbak_partition_id").is_ok());

    let dlq_ids = first
        .column(schema.index_of("id").expect("id"))
        .as_any()
        .downcast_ref::<Int64Array>()
        .expect("id array");
    assert_eq!(dlq_ids.value(0), 11);
    assert_eq!(dlq_ids.value(1), 13);
}

#[tokio::test]
async fn exceeding_max_rejected_rows_fails_partition_without_committing_partial_data() {
    let runner = WorkerRunner::new(WorkerConfig::new("worker-dlq-3")).expect("runner");
    let source = TestSource {
        batches: vec![patient_batch(&[
            (1, "ok@example.org"),
            (2, "bad-row-1"),
            (3, "bad-row-2"),
            (4, "bad-row-3"),
        ])],
    };
    let sink = RecordingSink::new();
    let transforms: Vec<Arc<dyn Transform>> = vec![Arc::new(EmailValidationTransform)];
    let dlq_store = Arc::new(InMemoryDeadLetterStore::new());

    let dlq_ctx = DeadLetterContext {
        policy: DeadLetterPolicy {
            mode: DeadLetterMode::QuarantineContinue,
            max_rejected_rows_per_partition: Some(2),
            uri_prefix: Some("s3://clinical-dlq-prod/unbak/run-abort".to_owned()),
            encryption_key_id: None,
            encryption_key_version: None,
        },
        store: dlq_store.clone(),
        kek_provider: None,
        partition_id: "part-04".to_owned(),
    };

    let err = runner
        .execute_partition_with_dead_letter(
            &test_ctx(),
            &source,
            &transforms,
            &sink,
            &test_stage(),
            &test_partition(),
            None,
            None,
            Some(dlq_ctx),
        )
        .await
        .expect_err("exceeding max_rejected_rows_per_partition must fail");

    match err {
        WorkerError::DeadLetterThresholdExceeded(info) => {
            assert_eq!(info.partition_id, "part-04");
            assert_eq!(info.rows_rejected, 3);
            assert_eq!(info.max_rejected_rows, 2);
            assert_eq!(info.dead_letter_artifacts.len(), 1);
            assert_eq!(
                info.dead_letter_artifacts[0].uri,
                "s3://clinical-dlq-prod/unbak/run-abort/part-04-dlq.parquet"
            );
            assert_eq!(info.dead_letter_artifacts[0].row_count, 3);
        }
        other => panic!("expected DeadLetterThresholdExceeded, got {other:?}"),
    }

    assert!(
        sink.ids().is_empty(),
        "sink must not publish partial rows when dead-letter threshold is exceeded"
    );
    assert!(
        *sink.aborted_on_error.lock().expect("lock"),
        "sink stream must observe abort error on threshold violation"
    );
}
