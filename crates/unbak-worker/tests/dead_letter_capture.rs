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
use unbak_policy::{
    ClassificationLabel, ColumnRule, CompiledColumnPlan, CompiledTablePlan, EnvironmentTag,
    TableMode,
};
use unbak_server::models::{DeadLetterMode, DeadLetterPolicy};
use unbak_types::{LogicalType, TypeError};
use unbak_worker::dead_letter::{
    DeadLetterContext, InMemoryDeadLetterStore, decrypt_dead_letter_artifact,
    excluded_columns_from_compiled_policy,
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
        Ok(PartitionWrite {
            partition_id: partition.id,
            rows_written: rows,
            bytes_written,
            artifact_ids: vec!["artifact-valid-0".to_owned()],
        })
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
            uri_prefix: Some("s3://clinical-dlq-prod/unbak/dlq".to_owned()),
            encryption_key_id: Some("dlq-kek".to_owned()),
            encryption_key_version: Some(3),
            allowed_columns: vec!["id".to_owned()],
        },
        store: dlq_store.clone(),
        kek_provider: Some(Arc::clone(&kek)),
        run_id: "run-test".to_owned(),
        partition_id: "part-02".to_owned(),
        attempt: 1,
        excluded_columns: std::collections::BTreeSet::new(),
    };

    let ctx = test_ctx();
    let report = runner
        .execute_partition_with_dead_letter(
            &ctx,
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

    // ByteBudget accounting must have observed usage and returned to zero after completion.
    assert!(ctx.budget().stats().peak_in_use > 0);
    assert_eq!(ctx.budget().stats().in_use, 0);

    // Valid rows streamed to sink.
    assert_eq!(sink.ids(), vec![10, 12]);
    assert_eq!(report.stats.rows_in, 4);
    assert_eq!(report.stats.rows_out, 2);
    assert_eq!(report.stats.rows_rejected, 2);
    assert_eq!(report.write.rows_written, 2);

    // Control-plane rejection_reasons must use closed structured codes (no raw rejected values).
    assert_eq!(report.stats.rejection_reasons.values().sum::<u64>(), 2);
    assert_eq!(
        report
            .stats
            .rejection_reasons
            .get("validate_email:invalid_input"),
        Some(&2)
    );
    for reason in report.stats.rejection_reasons.keys() {
        assert!(
            !reason.contains("123-45-6789") && !reason.contains("another-bad-value"),
            "rejection reason must never leak raw row values: {reason}"
        );
    }

    // Encrypted dead-letter artifact recorded and stored with run_id + attempt + chunk URI.
    assert_eq!(report.stats.dead_letter_artifacts.len(), 1);
    let artifact = &report.stats.dead_letter_artifacts[0];
    assert_eq!(
        artifact.uri,
        "s3://clinical-dlq-prod/unbak/dlq/run-test/part-02-attempt-1-chunk-0000.dlq.parquet.enc"
    );
    assert_eq!(artifact.row_count, 2);
    assert!(artifact.byte_size > 0);
    assert_eq!(artifact.key_id.as_deref(), Some("dlq-kek"));
    assert_eq!(artifact.key_version, Some(3));

    // Decrypt envelope and verify Parquet payload contains ONLY allowlisted `id` + metadata columns
    // (NOT the unapproved `email` column — ADR 0006 deny-by-default).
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
    assert!(schema.index_of("id").is_ok());
    assert!(
        schema.index_of("email").is_err(),
        "non-allowlisted column `email` must NOT be quarantined (ADR 0006)"
    );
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
    let kek: Arc<dyn KekProvider> = Arc::new(StaticTestKekProvider {
        kek_id: "dlq-kek".to_owned(),
        key: [0x33; 32],
    });

    let dlq_ctx = DeadLetterContext {
        policy: DeadLetterPolicy {
            mode: DeadLetterMode::QuarantineContinue,
            max_rejected_rows_per_partition: Some(2),
            uri_prefix: Some("s3://clinical-dlq-prod/unbak/dlq".to_owned()),
            encryption_key_id: Some("dlq-kek".to_owned()),
            encryption_key_version: Some(1),
            allowed_columns: Vec::new(),
        },
        store: dlq_store.clone(),
        kek_provider: Some(kek),
        run_id: "run-abort".to_owned(),
        partition_id: "part-04".to_owned(),
        attempt: 2,
        excluded_columns: std::collections::BTreeSet::new(),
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
                "s3://clinical-dlq-prod/unbak/dlq/run-abort/part-04-attempt-2-chunk-0000.dlq.parquet.enc"
            );
            assert_eq!(info.dead_letter_artifacts[0].row_count, 3);
            assert_eq!(
                info.dead_letter_artifacts[0].key_id.as_deref(),
                Some("dlq-kek")
            );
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

#[tokio::test]
async fn quarantine_continue_fails_closed_without_encryption_or_matching_kek() {
    let runner = WorkerRunner::new(WorkerConfig::new("worker-dlq-4")).expect("runner");
    let source = TestSource {
        batches: vec![patient_batch(&[(1, "bad-no-at-sign")])],
    };
    let sink = RecordingSink::new();
    let transforms: Vec<Arc<dyn Transform>> = vec![Arc::new(EmailValidationTransform)];
    let dlq_store = Arc::new(InMemoryDeadLetterStore::new());

    // Missing KEK provider & encryption_key_id must fail closed (ADR 0008).
    let no_enc_ctx = DeadLetterContext {
        policy: DeadLetterPolicy {
            mode: DeadLetterMode::QuarantineContinue,
            max_rejected_rows_per_partition: Some(10),
            uri_prefix: Some("s3://clinical-dlq-prod/unbak/dlq".to_owned()),
            encryption_key_id: None,
            encryption_key_version: None,
            allowed_columns: Vec::new(),
        },
        store: dlq_store.clone(),
        kek_provider: None,
        run_id: "run-no-enc".to_owned(),
        partition_id: "part-no-enc".to_owned(),
        attempt: 1,
        excluded_columns: std::collections::BTreeSet::new(),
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
            Some(no_enc_ctx),
        )
        .await
        .expect_err("plaintext dead-letter fallback must be forbidden");
    assert!(matches!(err, WorkerError::InvalidConfig(_)));
    assert!(dlq_store.uris().is_empty());

    // Mismatched active KEK ID must fail closed.
    let wrong_kek: Arc<dyn KekProvider> = Arc::new(StaticTestKekProvider {
        kek_id: "other-kek".to_owned(),
        key: [0x55; 32],
    });
    let mismatched_ctx = DeadLetterContext {
        policy: DeadLetterPolicy {
            mode: DeadLetterMode::QuarantineContinue,
            max_rejected_rows_per_partition: Some(10),
            uri_prefix: Some("s3://clinical-dlq-prod/unbak/dlq".to_owned()),
            encryption_key_id: Some("expected-kek".to_owned()),
            encryption_key_version: Some(1),
            allowed_columns: Vec::new(),
        },
        store: dlq_store.clone(),
        kek_provider: Some(wrong_kek),
        run_id: "run-mismatch".to_owned(),
        partition_id: "part-mismatch".to_owned(),
        attempt: 1,
        excluded_columns: std::collections::BTreeSet::new(),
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
            Some(mismatched_ctx),
        )
        .await
        .expect_err("KEK ID mismatch must fail closed");
    assert!(matches!(err, WorkerError::InvalidConfig(_)));
    assert!(dlq_store.uris().is_empty());
}

#[test]
fn local_file_dead_letter_store_confines_writes_rejects_symlinks_and_sets_restricted_modes() {
    use unbak_worker::{DeadLetterStore, LocalFileDeadLetterStore};

    let base = std::env::temp_dir().join(format!("unbak-dlq-confine-{}", uuid::Uuid::new_v4()));
    let allowed = base.join("allowed");
    let outside = base.join("outside");
    std::fs::create_dir_all(&allowed).expect("create allowed");
    std::fs::create_dir_all(&outside).expect("create outside");
    let allowed = std::fs::canonicalize(&allowed).expect("canonicalize allowed");
    let outside = std::fs::canonicalize(&outside).expect("canonicalize outside");

    let store = LocalFileDeadLetterStore::new(allowed.clone());

    // Write outside allowed_root must be rejected.
    let outside_uri = format!("file://{}/escape.dlq.parquet.enc", outside.display());
    assert!(store.write_object(&outside_uri, b"cipher").is_err());

    // Traversal must be rejected.
    let traversal_uri = format!(
        "file://{}/../outside/escape.dlq.parquet.enc",
        allowed.display()
    );
    assert!(store.write_object(&traversal_uri, b"cipher").is_err());

    // Symlink escape inside allowed_root must be rejected.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let sym_dir = allowed.join("sym-escape");
        std::os::unix::fs::symlink(&outside, &sym_dir).expect("symlink");
        let sym_uri = format!("file://{}/pwn.dlq.parquet.enc", sym_dir.display());
        assert!(store.write_object(&sym_uri, b"cipher").is_err());

        // Valid write inside confined subdirectory creates 0o700 dir and 0o600 file.
        let valid_dir = allowed.join("nested");
        let valid_file = valid_dir.join("part-01-attempt-1-chunk-0000.dlq.parquet.enc");
        let valid_uri = format!("file://{}", valid_file.display());
        store
            .write_object(&valid_uri, b"encrypted-payload")
            .expect("confined write should succeed");

        let dir_mode = std::fs::metadata(&valid_dir)
            .expect("dir meta")
            .permissions()
            .mode()
            & 0o777;
        let file_mode = std::fs::metadata(&valid_file)
            .expect("file meta")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(dir_mode, 0o700);
        assert_eq!(file_mode, 0o600);

        // Refuses overwrite of existing artifact.
        assert!(store.write_object(&valid_uri, b"overwrite").is_err());
    }

    let _ = std::fs::remove_dir_all(&base);
}

#[tokio::test]
async fn reruns_include_run_id_in_uri_and_do_not_conflate_envelope_version_with_key_version() {
    let runner = WorkerRunner::new(WorkerConfig::new("worker-dlq-5")).expect("runner");
    let source = TestSource {
        batches: vec![patient_batch(&[(1, "bad-email-1")])],
    };
    let transforms: Vec<Arc<dyn Transform>> = vec![Arc::new(EmailValidationTransform)];
    let dlq_store = Arc::new(InMemoryDeadLetterStore::new());
    let kek: Arc<dyn KekProvider> = Arc::new(StaticTestKekProvider {
        kek_id: "dlq-kek".to_owned(),
        key: [0x21; 32],
    });

    let policy = DeadLetterPolicy {
        mode: DeadLetterMode::QuarantineContinue,
        max_rejected_rows_per_partition: Some(10),
        uri_prefix: Some("s3://clinical-dlq-prod/unbak/shared-prefix".to_owned()),
        encryption_key_id: Some("dlq-kek".to_owned()),
        encryption_key_version: None,
        allowed_columns: Vec::new(),
    };

    let run_a_ctx = DeadLetterContext {
        policy: policy.clone(),
        store: dlq_store.clone(),
        kek_provider: Some(Arc::clone(&kek)),
        run_id: "run-001".to_owned(),
        partition_id: "part-01".to_owned(),
        attempt: 1,
        excluded_columns: std::collections::BTreeSet::new(),
    };
    let run_b_ctx = DeadLetterContext {
        policy,
        store: dlq_store.clone(),
        kek_provider: Some(kek),
        run_id: "run-002".to_owned(),
        partition_id: "part-01".to_owned(),
        attempt: 1,
        excluded_columns: std::collections::BTreeSet::new(),
    };

    let sink_a = RecordingSink::new();
    let report_a = runner
        .execute_partition_with_dead_letter(
            &test_ctx(),
            &source,
            &transforms,
            &sink_a,
            &test_stage(),
            &test_partition(),
            None,
            None,
            Some(run_a_ctx),
        )
        .await
        .expect("run A succeeds");

    let sink_b = RecordingSink::new();
    let report_b = runner
        .execute_partition_with_dead_letter(
            &test_ctx(),
            &source,
            &transforms,
            &sink_b,
            &test_stage(),
            &test_partition(),
            None,
            None,
            Some(run_b_ctx),
        )
        .await
        .expect("run B succeeds");

    let art_a = &report_a.stats.dead_letter_artifacts[0];
    let art_b = &report_b.stats.dead_letter_artifacts[0];
    assert_eq!(
        art_a.uri,
        "s3://clinical-dlq-prod/unbak/shared-prefix/run-001/part-01-attempt-1-chunk-0000.dlq.parquet.enc"
    );
    assert_eq!(
        art_b.uri,
        "s3://clinical-dlq-prod/unbak/shared-prefix/run-002/part-01-attempt-1-chunk-0000.dlq.parquet.enc"
    );
    assert_ne!(art_a.uri, art_b.uri);
    assert_eq!(dlq_store.uris().len(), 2);

    // Must not fall back to envelope format version (`wrapped.version == 1`).
    assert_eq!(art_a.key_version, None);
    assert_eq!(art_b.key_version, None);
}

fn test_compiled_col(
    name: &str,
    logical_type: LogicalType,
    classification: ClassificationLabel,
    rule: ColumnRule,
) -> CompiledColumnPlan {
    CompiledColumnPlan {
        name: name.to_owned(),
        output_name: name.to_owned(),
        source_type: logical_type.clone(),
        output_type: logical_type,
        nullable: true,
        classification,
        rule,
        entity_type: None,
        entity_key_column: None,
        link_group: None,
        consistency_key_column: None,
    }
}

#[test]
fn compiled_policy_populates_excluded_columns_when_allowed_columns_non_empty() {
    let table = TableId::new("dbo", "Patients");
    let proj = Projection::for_table(
        &table,
        vec![
            "id".to_owned(),
            "ssn".to_owned(),
            "api_secret".to_owned(),
            "clinical_note".to_owned(),
            "entity_helper".to_owned(),
        ],
    )
    .expect("proj");
    let plan = CompiledTablePlan {
        policy_id: "pol-1".to_owned(),
        policy_version: 1,
        environment: EnvironmentTag::LowerEnv,
        table: table.clone(),
        mode: TableMode::DeIdentify,
        selection: Selection::new(table, proj),
        output_columns: vec![
            test_compiled_col(
                "id",
                LogicalType::Int64,
                ClassificationLabel::Public,
                ColumnRule::Keep,
            ),
            test_compiled_col(
                "ssn",
                LogicalType::Utf8,
                ClassificationLabel::PhiDirect,
                ColumnRule::Tokenize {
                    key_ref: "k1".to_owned(),
                    format_preserving: false,
                },
            ),
            test_compiled_col(
                "api_secret",
                LogicalType::Utf8,
                ClassificationLabel::Secret,
                ColumnRule::Null,
            ),
            test_compiled_col(
                "clinical_note",
                LogicalType::Utf8,
                ClassificationLabel::FreeTextPossiblePhi,
                ColumnRule::Null,
            ),
        ],
        evaluation_order: vec![0, 1, 2, 3],
        hidden_columns: vec!["entity_helper".to_owned()],
        exclude_predicates: Vec::new(),
        conditional_rules: Vec::new(),
        entity_binding: None,
        required_key_refs: std::collections::BTreeSet::new(),
        primary_key: vec!["id".to_owned()],
        incremental: None,
        watermark_column_type: None,
        where_filter: None,
    };

    // Empty allowed_columns -> metadata-only DLQ, empty excluded set.
    assert!(excluded_columns_from_compiled_policy(&plan, &[]).is_empty());

    // Non-empty allowed_columns -> excludes PhiDirect, Secret, FreeTextPossiblePhi,
    // hidden_columns, and dropped/unapproved columns, while preserving safe emitted `id`.
    let allowed = vec![
        "id".to_owned(),
        "ssn".to_owned(),
        "api_secret".to_owned(),
        "clinical_note".to_owned(),
        "entity_helper".to_owned(),
        "dropped_col".to_owned(),
    ];
    let excluded = excluded_columns_from_compiled_policy(&plan, &allowed);
    assert!(!excluded.contains("id"));
    assert!(excluded.contains("ssn"));
    assert!(excluded.contains("api_secret"));
    assert!(excluded.contains("clinical_note"));
    assert!(excluded.contains("entity_helper"));
    assert!(excluded.contains("dropped_col"));
}

struct CountingEmailValidationTransform {
    calls: Arc<std::sync::atomic::AtomicUsize>,
}

impl Transform for CountingEmailValidationTransform {
    fn name(&self) -> &'static str {
        "validate_email"
    }

    fn output_schema(&self, input: &SchemaRef) -> unbak_core::Result<SchemaRef> {
        Ok(Arc::clone(input))
    }

    fn apply(&self, batch: RecordBatch) -> unbak_core::Result<RecordBatch> {
        self.calls
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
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

/// Transform that allocates a new `StringArray` for the `email` column (lowercased) so tests
/// exercise newly allocated Arrow buffer accounting alongside zero-copy pass-through columns.
struct AllocatingEmailNormalizeTransform;

impl Transform for AllocatingEmailNormalizeTransform {
    fn name(&self) -> &'static str {
        "normalize_email"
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
        let normalized: Vec<String> = (0..emails.len())
            .map(|idx| emails.value(idx).to_ascii_lowercase())
            .collect();
        RecordBatch::try_new(
            batch.schema(),
            vec![
                Arc::clone(batch.column(0)),
                Arc::new(StringArray::from(normalized)),
            ],
        )
        .map_err(|err| Error::data("normalize_email", err.to_string()))
    }
}

/// Transform that filters out all rows with `id < min_id`, which can produce 0-row batches on
/// valid bisected slices.
struct MinIdFilterTransform {
    min_id: i64,
}

impl Transform for MinIdFilterTransform {
    fn name(&self) -> &'static str {
        "filter_min_id"
    }

    fn output_schema(&self, input: &SchemaRef) -> unbak_core::Result<SchemaRef> {
        Ok(Arc::clone(input))
    }

    fn apply(&self, batch: RecordBatch) -> unbak_core::Result<RecordBatch> {
        let ids = batch
            .column(0)
            .as_any()
            .downcast_ref::<Int64Array>()
            .expect("id column");
        let mask = arrow_array::BooleanArray::from_iter(
            (0..ids.len()).map(|i| Some(ids.value(i) >= self.min_id)),
        );
        arrow_select::filter::filter_record_batch(&batch, &mask)
            .map_err(|err| Error::data("filter_min_id", err.to_string()))
    }
}

fn synthetic_patient_batch(num_rows: usize, bad_indices: &[usize]) -> RecordBatch {
    let bad_set: std::collections::BTreeSet<usize> = bad_indices.iter().copied().collect();
    let ids: Vec<i64> = (0..num_rows)
        .map(|i| i64::try_from(i).expect("i64"))
        .collect();
    let emails: Vec<String> = (0..num_rows)
        .map(|i| {
            if bad_set.contains(&i) {
                format!("malformed-row-{i:05}")
            } else {
                format!("User{i:05}@example.org")
            }
        })
        .collect();
    RecordBatch::try_new(
        patient_schema(),
        vec![
            Arc::new(Int64Array::from(ids)),
            Arc::new(StringArray::from(emails)),
        ],
    )
    .expect("valid synthetic patient batch")
}

fn make_dlq_ctx(
    store: Arc<InMemoryDeadLetterStore>,
    kek: Arc<dyn KekProvider>,
    run_id: &str,
    partition_id: &str,
    max_rejected: u64,
    allowed_columns: Vec<String>,
) -> DeadLetterContext {
    DeadLetterContext {
        policy: DeadLetterPolicy {
            mode: DeadLetterMode::QuarantineContinue,
            max_rejected_rows_per_partition: Some(max_rejected),
            uri_prefix: Some("s3://clinical-dlq-prod/unbak/dlq".to_owned()),
            encryption_key_id: Some("dlq-kek".to_owned()),
            encryption_key_version: Some(1),
            allowed_columns,
        },
        store,
        kek_provider: Some(kek),
        run_id: run_id.to_owned(),
        partition_id: partition_id.to_owned(),
        attempt: 1,
        excluded_columns: std::collections::BTreeSet::new(),
    }
}

#[tokio::test]
async fn quarantine_bisects_single_bad_row_in_large_batch_in_logarithmic_calls() {
    let num_rows = 4_096usize;
    let bad_idx = 2_777usize;
    let runner = WorkerRunner::new(WorkerConfig::new("worker-dlq-bisect-1")).expect("runner");
    let source = TestSource {
        batches: vec![synthetic_patient_batch(num_rows, &[bad_idx])],
    };
    let sink = RecordingSink::new();
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let transforms: Vec<Arc<dyn Transform>> = vec![Arc::new(CountingEmailValidationTransform {
        calls: Arc::clone(&calls),
    })];
    let dlq_store = Arc::new(InMemoryDeadLetterStore::new());
    let kek: Arc<dyn KekProvider> = Arc::new(StaticTestKekProvider {
        kek_id: "dlq-kek".to_owned(),
        key: [0x11; 32],
    });
    let dlq_ctx = make_dlq_ctx(
        Arc::clone(&dlq_store),
        Arc::clone(&kek),
        "run-bisect-1",
        "part-01",
        100,
        vec!["id".to_owned()],
    );

    let ctx = test_ctx();
    let report = runner
        .execute_partition_with_dead_letter(
            &ctx,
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
        .expect("bisection should complete partition");

    assert_eq!(report.stats.rows_in, num_rows as u64);
    assert_eq!(report.stats.rows_out, (num_rows - 1) as u64);
    assert_eq!(report.stats.rows_rejected, 1);
    assert_eq!(ctx.budget().stats().in_use, 0);

    // Exact ascending row order must be preserved.
    let expected_ids: Vec<i64> = (0..num_rows)
        .filter(|&i| i != bad_idx)
        .map(|i| i64::try_from(i).expect("i64"))
        .collect();
    assert_eq!(sink.ids(), expected_ids);

    // 1 initial call + 2 * log2(4096) = 25 calls; fails if row-by-row fallback (4,097 calls) returns.
    let total_calls = calls.load(std::sync::atomic::Ordering::Relaxed);
    assert!(
        total_calls <= 32,
        "expected O(log N) transform calls for 1 bad row in {num_rows}-row batch, got {total_calls}"
    );
}

#[tokio::test]
async fn quarantine_skips_retransform_on_single_row_failing_batch() {
    let runner = WorkerRunner::new(WorkerConfig::new("worker-dlq-single-row")).expect("runner");
    let source = TestSource {
        batches: vec![patient_batch(&[(99, "bad-single-row")])],
    };
    let sink = RecordingSink::new();
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let transforms: Vec<Arc<dyn Transform>> = vec![Arc::new(CountingEmailValidationTransform {
        calls: Arc::clone(&calls),
    })];
    let dlq_store = Arc::new(InMemoryDeadLetterStore::new());
    let kek: Arc<dyn KekProvider> = Arc::new(StaticTestKekProvider {
        kek_id: "dlq-kek".to_owned(),
        key: [0x12; 32],
    });
    let dlq_ctx = make_dlq_ctx(
        Arc::clone(&dlq_store),
        Arc::clone(&kek),
        "run-single-row",
        "part-01",
        10,
        vec!["id".to_owned()],
    );

    let ctx = test_ctx();
    let report = runner
        .execute_partition_with_dead_letter(
            &ctx,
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
        .expect("single-row failing batch should quarantine cleanly");

    assert!(sink.ids().is_empty());
    assert_eq!(report.stats.rows_in, 1);
    assert_eq!(report.stats.rows_out, 0);
    assert_eq!(report.stats.rows_rejected, 1);
    assert_eq!(ctx.budget().stats().in_use, 0);
    assert_eq!(
        calls.load(std::sync::atomic::Ordering::Relaxed),
        1,
        "1-row failing batch must not re-run transforms during quarantine"
    );
}

#[tokio::test]
async fn quarantine_bisects_multiple_bad_rows_preserving_order_and_logarithmic_calls() {
    let num_rows = 4_096usize;
    let bad_indices = [0usize, 1, 1_024, 2_047, 4_095];
    let runner = WorkerRunner::new(WorkerConfig::new("worker-dlq-bisect-multi")).expect("runner");
    let source = TestSource {
        batches: vec![synthetic_patient_batch(num_rows, &bad_indices)],
    };
    let sink = RecordingSink::new();
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let transforms: Vec<Arc<dyn Transform>> = vec![Arc::new(CountingEmailValidationTransform {
        calls: Arc::clone(&calls),
    })];
    let dlq_store = Arc::new(InMemoryDeadLetterStore::new());
    let kek: Arc<dyn KekProvider> = Arc::new(StaticTestKekProvider {
        kek_id: "dlq-kek".to_owned(),
        key: [0x13; 32],
    });
    let dlq_ctx = make_dlq_ctx(
        Arc::clone(&dlq_store),
        Arc::clone(&kek),
        "run-bisect-multi",
        "part-02",
        100,
        vec!["id".to_owned()],
    );

    let ctx = test_ctx();
    let report = runner
        .execute_partition_with_dead_letter(
            &ctx,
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
        .expect("multi-bad-row bisection should succeed");

    assert_eq!(report.stats.rows_in, num_rows as u64);
    assert_eq!(report.stats.rows_out, (num_rows - bad_indices.len()) as u64);
    assert_eq!(report.stats.rows_rejected, bad_indices.len() as u64);
    assert_eq!(ctx.budget().stats().in_use, 0);

    let bad_set: std::collections::BTreeSet<usize> = bad_indices.iter().copied().collect();
    let expected_valid: Vec<i64> = (0..num_rows)
        .filter(|i| !bad_set.contains(i))
        .map(|i| i64::try_from(i).expect("i64"))
        .collect();
    assert_eq!(sink.ids(), expected_valid);

    // Verify rejected rows were quarantined in exact ascending order.
    let artifact = &report.stats.dead_letter_artifacts[0];
    let encrypted = dlq_store.get(&artifact.uri).expect("dlq artifact");
    let plaintext = decrypt_dead_letter_artifact(kek, &encrypted)
        .await
        .expect("decrypt");
    let reader =
        ParquetRecordBatchReaderBuilder::try_new(Bytes::copy_from_slice(plaintext.expose_secret()))
            .expect("parquet")
            .build()
            .expect("reader");
    let mut quarantined_ids = Vec::new();
    for batch in reader {
        let batch = batch.expect("batch");
        let id_col = batch
            .column(batch.schema().index_of("id").expect("id col"))
            .as_any()
            .downcast_ref::<Int64Array>()
            .expect("id array");
        for idx in 0..id_col.len() {
            quarantined_ids.push(id_col.value(idx));
        }
    }
    let expected_rejected: Vec<i64> = bad_indices
        .iter()
        .map(|&i| i64::try_from(i).expect("i64"))
        .collect();
    assert_eq!(quarantined_ids, expected_rejected);

    let total_calls = calls.load(std::sync::atomic::Ordering::Relaxed);
    assert!(
        total_calls <= 130,
        "expected O(K log N) transform calls for K={} in {num_rows}-row batch, got {total_calls}",
        bad_indices.len()
    );
}

#[tokio::test]
async fn quarantine_deduplicates_shared_buffers_under_tight_byte_budget() {
    let num_rows = 4_096usize;
    let batch = synthetic_patient_batch(num_rows, &[1_234, 3_456]);
    let batch_bytes = batch.get_array_memory_size();
    // Tight budget (~3x the single batch size): would fail with Error::BudgetExceeded after ~2
    // rows if zero-copy pass-through slices double-counted parent Arrow buffer capacities.
    let tight_budget_bytes = batch_bytes * 3;
    let budget = Arc::new(ByteBudget::new(tight_budget_bytes).expect("budget"));
    let ctx = Ctx::new(
        RunId::new("run-tight-budget"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );

    let runner = WorkerRunner::new(WorkerConfig::new("worker-dlq-tight")).expect("runner");
    let source = TestSource {
        batches: vec![batch],
    };
    let sink = RecordingSink::new();
    let transforms: Vec<Arc<dyn Transform>> = vec![
        Arc::new(EmailValidationTransform),
        Arc::new(AllocatingEmailNormalizeTransform),
    ];
    let dlq_store = Arc::new(InMemoryDeadLetterStore::new());
    let kek: Arc<dyn KekProvider> = Arc::new(StaticTestKekProvider {
        kek_id: "dlq-kek".to_owned(),
        key: [0x14; 32],
    });
    let dlq_ctx = make_dlq_ctx(
        Arc::clone(&dlq_store),
        Arc::clone(&kek),
        "run-tight-budget",
        "part-03",
        100,
        Vec::new(),
    );

    let report = runner
        .execute_partition_with_dead_letter(
            &ctx,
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
        .expect("tight ByteBudget must succeed with deduplicated Arrow buffer accounting");

    assert_eq!(report.stats.rows_out, (num_rows - 2) as u64);
    assert_eq!(report.stats.rows_rejected, 2);
    assert_eq!(budget.stats().in_use, 0);
    assert!(budget.stats().peak_in_use > 0);
    assert!(budget.stats().peak_in_use <= tight_budget_bytes);
}

#[tokio::test]
async fn quarantine_bisection_aborts_immediately_on_rejection_threshold() {
    let num_rows = 1_024usize;
    let bad_indices = [10usize, 200, 400, 600, 800];
    let runner = WorkerRunner::new(WorkerConfig::new("worker-dlq-thresh")).expect("runner");
    let source = TestSource {
        batches: vec![synthetic_patient_batch(num_rows, &bad_indices)],
    };
    let sink = RecordingSink::new();
    let transforms: Vec<Arc<dyn Transform>> = vec![Arc::new(EmailValidationTransform)];
    let dlq_store = Arc::new(InMemoryDeadLetterStore::new());
    let kek: Arc<dyn KekProvider> = Arc::new(StaticTestKekProvider {
        kek_id: "dlq-kek".to_owned(),
        key: [0x15; 32],
    });
    let dlq_ctx = make_dlq_ctx(
        Arc::clone(&dlq_store),
        Arc::clone(&kek),
        "run-bisect-thresh",
        "part-04",
        3,
        Vec::new(),
    );

    let ctx = test_ctx();
    let err = runner
        .execute_partition_with_dead_letter(
            &ctx,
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
        .expect_err("exceeding max_rejected_rows_per_partition during bisection must abort");

    match err {
        WorkerError::DeadLetterThresholdExceeded(info) => {
            assert_eq!(info.rows_rejected, 4);
            assert_eq!(info.max_rejected_rows, 3);
        }
        other => panic!("expected DeadLetterThresholdExceeded, got {other:?}"),
    }
    assert!(sink.ids().is_empty());
    assert!(*sink.aborted_on_error.lock().expect("lock"));
    assert_eq!(ctx.budget().stats().in_use, 0);
}

#[tokio::test]
async fn quarantine_bisection_skips_empty_filtered_slices() {
    let num_rows = 256usize;
    let bad_idx = 200usize;
    let runner = WorkerRunner::new(WorkerConfig::new("worker-dlq-filter")).expect("runner");
    let source = TestSource {
        batches: vec![synthetic_patient_batch(num_rows, &[bad_idx])],
    };
    let sink = RecordingSink::new();
    // Filter removes the entire left half [0..128) so its valid bisected slice has 0 rows.
    let transforms: Vec<Arc<dyn Transform>> = vec![
        Arc::new(EmailValidationTransform),
        Arc::new(MinIdFilterTransform { min_id: 128 }),
    ];
    let dlq_store = Arc::new(InMemoryDeadLetterStore::new());
    let kek: Arc<dyn KekProvider> = Arc::new(StaticTestKekProvider {
        kek_id: "dlq-kek".to_owned(),
        key: [0x16; 32],
    });
    let dlq_ctx = make_dlq_ctx(
        Arc::clone(&dlq_store),
        Arc::clone(&kek),
        "run-bisect-filter",
        "part-05",
        10,
        Vec::new(),
    );

    let ctx = test_ctx();
    let report = runner
        .execute_partition_with_dead_letter(
            &ctx,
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
        .expect("empty filtered slices during bisection must be skipped cleanly");

    let expected_ids: Vec<i64> = (128..num_rows)
        .filter(|&i| i != bad_idx)
        .map(|i| i64::try_from(i).expect("i64"))
        .collect();
    assert_eq!(sink.ids(), expected_ids);
    assert_eq!(report.stats.rows_out, expected_ids.len() as u64);
    assert_eq!(report.stats.rows_rejected, 1);
    assert_eq!(ctx.budget().stats().in_use, 0);
}
