//! Full End-to-End P1 Vertical Slice Verification Suite (P1 Workstream W1.7).
//!
//! Exercises the complete P1 pipeline end-to-end across all workspace crates:
//! `Source` (`.bak` via `MssqlBakSource` or canonical synthetic oracle fallback)
//! -> `unbak-classify` (`Classifier` + `SampleMasker`)
//! -> `unbak-keys` (`FileKekProvider` with `0o600` KEK file + `EnvelopeCipher` + `EnvelopeKeyProvider`)
//! -> `unbak-policy` (`PolicyCompiler` enforcing `LowerEnv` deny-by-default rules)
//! -> `unbak-deid` (`DeidTransform`: Tokenize, FPE, Fake, DateShift, Safe Harbor ZIP3, Drop)
//! -> `unbak-worker` (`WorkerRunner::run_coordinated_pool` with 1 vs 4 concurrent workers)
//! -> `sink-clickhouse` (`ClickHouseSink` mock HTTP + live Docker ClickHouse 26.7 `EXCHANGE TABLES`)
//! -> `unbak-testkit` (`CanaryScanner` verifying 0 of 25 planted PHI canaries survive anywhere).

#![forbid(unsafe_code)]
#![expect(clippy::expect_used, clippy::unwrap_used, clippy::panic)]

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::env;
use std::fs::{self, OpenOptions};
use std::io::Write as _;
use std::path::PathBuf;
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use arrow_array::cast::AsArray;
use arrow_array::types::{Date32Type, Int32Type};
use arrow_array::{Array, Int32Array, RecordBatch};
use arrow_schema::{Field, Schema, SchemaRef};
use async_trait::async_trait;
use futures::{StreamExt, TryStreamExt};
use serde_json::Value;
use sink_clickhouse::{ClickHouseConfig, ClickHouseCredentials, ClickHouseSink};
use source_mssql_bak::MssqlBakSource;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;
use unbak_classify::{ClassificationSuggestion, Classifier, SampleMasker, SensitivityLabel};
use unbak_core::{
    ByteBudget, Catalog, ColumnMeta, CommitInfo, Ctx, Error, KeyProvider, Partition, PartitionId,
    PartitionSpec, PartitionWrite, Projection, ReadMode, ReadPlan, RunId, SampleRequest, Selection,
    SendableBatchStream, Sink, Source, SourceCaps, StageHandle, TableId, TableMeta, TargetSchema,
    Transform, TypeMapper, WriteMode,
};
use unbak_deid::{DeidTransform, tokenize_array, tokenize_str};
use unbak_keys::{EnvelopeKeyProvider, FileKekProvider};
use unbak_policy::{
    ClassificationLabel, ColumnPolicy, ColumnRule, CompiledTablePlan, EntityBinding, EntityType,
    EnvironmentTag, FakeKind, GeneralizeMode, PolicyCompiler, PolicyError, PolicySpec, PolicyState,
    TablePolicy,
};
use unbak_testkit::{
    CanaryScanner, CompareOrder, OracleTable, batches_to_ipc_stream, compare_batch_slices,
    load_p0_synthetic_patients, parse_mssql_native_type,
};
use unbak_types::{LogicalType, TypeError};
use unbak_worker::WorkerRunner;
use uuid::Uuid;

const KEY_REF_TOKENIZE: &str = "key-p1-e2e-tokenize";
const KEY_REF_FAKE: &str = "key-p1-e2e-fake";
const KEY_REF_DATE_SHIFT: &str = "key-p1-e2e-date-shift";

// Keep in step with the `clickhouse` service in deploy/docker-compose.yml (tag and digest).
const CLICKHOUSE_IMAGE: &str = "clickhouse/clickhouse-server:26.7-alpine@sha256:6bbe0bff74fb1456b8113c30371aea860c5a8c7a84116b5b5508999ff838c474";
const CH_ADMIN_USER: &str = "default";
const CH_ADMIN_PASS: &str = "unbak_synthetic_e2e_admin_pw";
const CH_WRITER_USER: &str = "unbak_e2e_writer";
const CH_WRITER_PASS: &str = "unbak_synthetic_e2e_writer_pw";
/// Per-worker `ByteBudget` for the live ClickHouse smoke pool.
const SMOKE_WORKER_BUDGET_BYTES: usize = 16 * 1024 * 1024;
/// Coalesced `INSERT` target: leaves 12 MiB of the worker budget for queued batches.
const SMOKE_TARGET_INSERT_BYTES: usize = 4 * 1024 * 1024;
/// Upper bound for the 50-row live pool run (it normally takes well under a second).
const SMOKE_POOL_TIMEOUT: Duration = Duration::from_mins(2);

// ---------------------------------------------------------------------------
// Environment & RAII Helpers (Zero Hardcoded Host Paths)
// ---------------------------------------------------------------------------

fn resolve_p0_xpress_bak() -> Option<PathBuf> {
    let cache_dir = env::var_os("UNBAK_TESTDATA_CACHE")?;
    let path = PathBuf::from(cache_dir).join("p0").join("p0_xpress.bak");
    path.is_file().then_some(path)
}

/// RAII temporary KEK file created with strict `0o600` permissions on Unix and removed on drop.
struct TempKekFileGuard {
    path: PathBuf,
}

impl TempKekFileGuard {
    fn create_0600(contents: &[u8]) -> Self {
        let filename = format!("unbak-p1-e2e-kek-{}.json", Uuid::new_v4());
        let path = env::temp_dir().join(filename);

        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }

        let mut file = opts.open(&path).expect("create temp 0o600 KEK file");
        let guard = Self { path };
        file.write_all(contents).expect("write temp KEK file");
        file.sync_all().expect("sync temp KEK file");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&guard.path, fs::Permissions::from_mode(0o600))
                .expect("enforce 0o600 permissions on temp KEK file");
        }

        guard
    }
}

impl Drop for TempKekFileGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

/// Build an [`EnvelopeKeyProvider`] backed by a strict `0o600` [`FileKekProvider`] and wrap three
/// deterministic synthetic 256-bit de-identification keys via [`unbak_keys::EnvelopeCipher`].
async fn build_envelope_key_provider() -> (TempKekFileGuard, EnvelopeKeyProvider) {
    // Deterministic 32-byte synthetic test KEK (64 hex chars).
    let kek_hex = "0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20";
    let keyring_json =
        format!(r#"{{"active_kek_id":"kek-p1-e2e","keys":{{"kek-p1-e2e":"{kek_hex}"}}}}"#);
    let guard = TempKekFileGuard::create_0600(keyring_json.as_bytes());

    let kek_provider = FileKekProvider::from_path(&guard.path, true)
        .expect("load FileKekProvider with strict 0o600 check");
    assert_eq!(kek_provider.active_id(), "kek-p1-e2e");

    let provider = EnvelopeKeyProvider::new(Arc::new(kek_provider));

    // Wrap 256-bit tokenization, fake, and date-shift keys through EnvelopeCipher.
    let tok_key_bytes = [0xA1u8; 32];
    let fake_key_bytes = [0xB2u8; 32];
    let date_key_bytes = [0xC3u8; 32];

    let wrapped_tok = provider
        .cipher()
        .wrap_secret(KEY_REF_TOKENIZE, "deid.tokenize", &tok_key_bytes)
        .await
        .expect("wrap tokenize key");
    let wrapped_fake = provider
        .cipher()
        .wrap_secret(KEY_REF_FAKE, "deid.fake", &fake_key_bytes)
        .await
        .expect("wrap fake key");
    let wrapped_date = provider
        .cipher()
        .wrap_secret(KEY_REF_DATE_SHIFT, "deid.date_shift", &date_key_bytes)
        .await
        .expect("wrap date_shift key");

    // Verify debug formatting never leaks plaintext key bytes.
    let wrapped_debug = format!("{wrapped_tok:?}");
    assert!(!wrapped_debug.contains("a1a1a1a1"));

    provider
        .insert_wrapped(wrapped_tok)
        .expect("store wrapped tokenize key");
    provider
        .insert_wrapped(wrapped_fake)
        .expect("store wrapped fake key");
    provider
        .insert_wrapped(wrapped_date)
        .expect("store wrapped date_shift key");

    (guard, provider)
}

// ---------------------------------------------------------------------------
// Oracle / Partitioned Synthetic Source (Strictly Honors Projection Pushdown)
// ---------------------------------------------------------------------------

fn table_meta_from_oracle(oracle: &OracleTable) -> TableMeta {
    let meta = oracle.metadata();
    let columns = meta
        .columns
        .iter()
        .zip(oracle.logical_types().iter())
        .enumerate()
        .map(|(idx, (col_spec, logical))| {
            let native_type = parse_mssql_native_type(&col_spec.sql_type, col_spec.nullable)
                .expect("parse oracle sql_type");
            ColumnMeta {
                name: col_spec.name.clone(),
                ordinal: u32::try_from(idx).expect("ordinal"),
                native_type,
                logical_type: logical.clone(),
                nullable: col_spec.nullable,
                is_primary_key: meta.order_by.iter().any(|pk| pk == &col_spec.name),
            }
        })
        .collect();

    TableMeta {
        id: TableId::new(&meta.schema, &meta.table),
        columns,
        primary_key: meta.order_by.clone(),
        foreign_keys: Vec::new(),
        estimated_rows: Some(u64::try_from(meta.row_count).expect("row_count")),
        estimated_bytes: None,
    }
}

/// Multi-partition in-memory [`Source`] over `dbo.p0_synthetic_patients` that strictly applies
/// `Selection::projection` (ADR 0006) and splits rows deterministically across `partition_count`
/// partitions so 1-worker vs 4-worker pool execution runs genuine concurrent partitions offline.
struct PartitionedPatientsSource {
    table: TableMeta,
    full_batch: RecordBatch,
    partition_count: usize,
}

impl PartitionedPatientsSource {
    fn new(table: TableMeta, full_batch: RecordBatch, partition_count: usize) -> Self {
        assert!(partition_count >= 1);
        Self {
            table,
            full_batch,
            partition_count,
        }
    }

    fn project_slice(
        batch: &RecordBatch,
        projection: &Projection,
        offset: usize,
        len: usize,
    ) -> unbak_core::Result<RecordBatch> {
        let sliced = batch.slice(offset, len);
        let src_schema = sliced.schema();
        let mut fields: Vec<Field> = Vec::with_capacity(projection.columns().len());
        let mut arrays = Vec::with_capacity(projection.columns().len());
        for col_name in projection.columns() {
            let idx = src_schema.index_of(col_name).map_err(|_| {
                Error::data(
                    "PartitionedPatientsSource",
                    format!("unknown projected column `{col_name}`"),
                )
            })?;
            fields.push(src_schema.field(idx).clone());
            arrays.push(sliced.column(idx).clone());
        }
        RecordBatch::try_new(Arc::new(Schema::new(fields)), arrays)
            .map_err(|e| Error::arrow("PartitionedPatientsSource", &e))
    }
}

#[async_trait]
impl Source for PartitionedPatientsSource {
    fn kind(&self) -> &'static str {
        "synthetic-patients-partitioned"
    }

    async fn discover(&self, _ctx: &Ctx) -> unbak_core::Result<Catalog> {
        Ok(Catalog {
            source_kind: self.kind().to_owned(),
            database_name: Some("unbak_p1_e2e".to_owned()),
            snapshot_id: Some("snap-p1-e2e".to_owned()),
            tables: vec![self.table.clone()],
        })
    }

    async fn sample(
        &self,
        _ctx: &Ctx,
        req: SampleRequest,
    ) -> unbak_core::Result<SendableBatchStream> {
        let count = req.max_rows.min(self.full_batch.num_rows());
        let batch = Self::project_slice(&self.full_batch, &req.projection, 0, count)?;
        Ok(Box::pin(futures::stream::iter(vec![Ok(batch)])))
    }

    async fn plan(&self, _ctx: &Ctx, sel: &Selection) -> unbak_core::Result<ReadPlan> {
        let total = self.full_batch.num_rows();
        let rows_per_part = total.div_ceil(self.partition_count);
        let mut partitions = Vec::new();
        for ordinal in 0..self.partition_count {
            let start = (ordinal * rows_per_part).min(total);
            let end = ((ordinal + 1) * rows_per_part).min(total);
            if start >= end {
                break;
            }
            let spec = PartitionSpec::Range {
                ordinal: u64::try_from(ordinal).expect("ordinal"),
                start_offset: u64::try_from(start).expect("start"),
                end_offset: u64::try_from(end).expect("end"),
            };
            partitions.push(Partition::new(
                self.kind(),
                sel.clone(),
                spec,
                Some(u64::try_from((end - start) * 128).expect("est")),
            ));
        }

        Ok(ReadPlan {
            mode: ReadMode::Selective,
            partitions,
            estimated_bytes: Some(u64::try_from(total * 128).expect("est")),
            estimated_rows: Some(u64::try_from(total).expect("rows")),
            warnings: Vec::new(),
        })
    }

    async fn read(&self, ctx: &Ctx, part: &Partition) -> unbak_core::Result<SendableBatchStream> {
        if ctx.is_cancelled() {
            return Err(Error::Cancelled);
        }
        let (start, end) = match part.spec {
            PartitionSpec::Range {
                start_offset,
                end_offset,
                ..
            } => (
                usize::try_from(start_offset).expect("start"),
                usize::try_from(end_offset).expect("end"),
            ),
            _ => {
                return Err(Error::data(
                    "PartitionedPatientsSource::read",
                    "expected Range partition spec",
                ));
            }
        };

        // Emit in small 5-row sub-batches to exercise streaming & ByteBudget across workers.
        let mut batches = Vec::new();
        let mut cursor = start;
        while cursor < end {
            let next = (cursor + 5).min(end);
            let batch = Self::project_slice(
                &self.full_batch,
                &part.selection.projection,
                cursor,
                next - cursor,
            )?;
            batches.push(Ok(batch));
            cursor = next;
        }
        Ok(Box::pin(futures::stream::iter(batches)))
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

/// Concatenate multiple Arrow [`RecordBatch`]es with identical schemas into a single batch.
fn concat_batches(schema: &SchemaRef, batches: &[RecordBatch]) -> RecordBatch {
    assert!(!batches.is_empty(), "expected at least one batch");
    let ipc = batches_to_ipc_stream(schema, batches).expect("encode ipc");
    let reader = arrow_ipc::reader::StreamReader::try_new(std::io::Cursor::new(ipc), None)
        .expect("ipc reader");
    let decoded: Vec<RecordBatch> = reader.map(|r| r.expect("batch")).collect();
    arrow_select::concat::concat_batches(schema, &decoded).expect("concat batches")
}

// ---------------------------------------------------------------------------
// Classification & Policy Helpers
// ---------------------------------------------------------------------------

fn verify_classification_and_masking(
    table: &TableMeta,
    sample_batches: &[RecordBatch],
    scanner: &CanaryScanner,
) -> BTreeMap<String, ClassificationLabel> {
    let classifier = Classifier::with_builtin_packs().expect("builtin classifier");
    let suggestions = classifier.classify_table(table, sample_batches);

    let by_col: BTreeMap<&str, &ClassificationSuggestion> =
        suggestions.iter().map(|s| (s.column.as_str(), s)).collect();

    for direct_col in [
        "ssn",
        "mrn",
        "email",
        "first_name",
        "last_name",
        "patient_id",
        "member_id",
    ] {
        let s = by_col
            .get(direct_col)
            .unwrap_or_else(|| panic!("expected classifier suggestion for `{direct_col}`"));
        assert_eq!(
            s.suggested_label,
            SensitivityLabel::PhiDirect,
            "column `{direct_col}` must be classified as PhiDirect"
        );
    }

    for quasi_col in ["dob", "zip_code"] {
        let s = by_col
            .get(quasi_col)
            .unwrap_or_else(|| panic!("expected classifier suggestion for `{quasi_col}`"));
        assert_eq!(
            s.suggested_label,
            SensitivityLabel::PhiQuasi,
            "column `{quasi_col}` must be classified as PhiQuasi"
        );
    }

    // Zero planted canaries may appear in Display, Debug, or JSON of any suggestion!
    for suggestion in &suggestions {
        scanner
            .assert_clean_text("suggestion.display", &format!("{suggestion}"))
            .expect("zero canary leaks in suggestion Display");
        scanner
            .assert_clean_text("suggestion.debug", &format!("{suggestion:?}"))
            .expect("zero canary leaks in suggestion Debug");
        let json = serde_json::to_string(suggestion).expect("serialize suggestion");
        scanner
            .assert_clean_text("suggestion.json", &json)
            .expect("zero canary leaks in suggestion JSON");
    }

    // Zero planted canaries may appear in SampleMasker previews across every column!
    let masker = SampleMasker::new();
    for batch in sample_batches {
        for col in &table.columns {
            let label = by_col
                .get(col.name.as_str())
                .map_or(SensitivityLabel::Public, |s| s.suggested_label);
            let previews = masker.mask_column(batch, &col.name, label, 50);
            let serialized = serde_json::to_string(&previews).expect("serialize previews");
            scanner
                .assert_clean_text(&format!("sample_masker.{}", col.name), &serialized)
                .expect("zero canary leaks in SampleMasker previews");
        }
    }

    // Pass steward-approved canonical labels directly from classifier to PolicyCompiler.
    let mut approved = BTreeMap::new();
    for col in &table.columns {
        let label = by_col
            .get(col.name.as_str())
            .map_or(ClassificationLabel::Public, |s| s.suggested_label);
        approved.insert(col.name.clone(), label);
    }
    approved
}

fn build_patients_policy(keep_ssn: bool, state: PolicyState) -> PolicySpec {
    let table_id = TableId::new("dbo", "p0_synthetic_patients");
    let mut extra_entity_keys = BTreeMap::new();
    extra_entity_keys.insert(EntityType::Member, "member_id".to_owned());

    let ssn_rule = if keep_ssn {
        ColumnRule::Keep
    } else {
        ColumnRule::Tokenize {
            key_ref: KEY_REF_TOKENIZE.to_owned(),
            format_preserving: true,
        }
    };

    PolicySpec {
        subsetting: None,
        id: "pol-p1-e2e-lower-env".to_owned(),
        version: 1,
        state,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            mode: unbak_policy::TableMode::DeIdentify,
            table: table_id.clone(),
            columns: vec![
                ColumnPolicy::new(
                    "patient_id",
                    ColumnRule::Tokenize {
                        key_ref: KEY_REF_TOKENIZE.to_owned(),
                        format_preserving: false,
                    },
                )
                .with_entity(EntityType::Patient),
                ColumnPolicy::new(
                    "member_id",
                    ColumnRule::Tokenize {
                        key_ref: KEY_REF_TOKENIZE.to_owned(),
                        format_preserving: false,
                    },
                )
                .with_entity(EntityType::Member),
                ColumnPolicy::new(
                    "first_name",
                    ColumnRule::Fake {
                        key_ref: KEY_REF_FAKE.to_owned(),
                        kind: FakeKind::FirstName,
                        link_group: None,
                        consistent_with: None,
                        email_domain: None,
                    },
                ),
                ColumnPolicy::new(
                    "last_name",
                    ColumnRule::Fake {
                        key_ref: KEY_REF_FAKE.to_owned(),
                        kind: FakeKind::LastName,
                        link_group: None,
                        consistent_with: None,
                        email_domain: None,
                    },
                ),
                ColumnPolicy::new(
                    "dob",
                    ColumnRule::DateShift {
                        key_ref: KEY_REF_DATE_SHIFT.to_owned(),
                        max_days: 180,
                        entity_type: None,
                        generalize_over_89: true,
                        consistent_with: None,
                    },
                ),
                ColumnPolicy::new("ssn", ssn_rule),
                ColumnPolicy::new(
                    "mrn",
                    ColumnRule::Tokenize {
                        key_ref: KEY_REF_TOKENIZE.to_owned(),
                        format_preserving: false,
                    },
                ),
                ColumnPolicy::new(
                    "email",
                    ColumnRule::Fake {
                        key_ref: KEY_REF_FAKE.to_owned(),
                        kind: FakeKind::Email,
                        link_group: None,
                        consistent_with: None,
                        email_domain: None,
                    },
                ),
                ColumnPolicy::new(
                    "zip_code",
                    ColumnRule::Generalize {
                        mode: GeneralizeMode::Zip3SafeHarbor,
                    },
                ),
                ColumnPolicy::new("notes", ColumnRule::Drop),
                ColumnPolicy::new("created_at", ColumnRule::Keep),
            ],
            row_rules: Vec::new(),
            entity_binding: Some(EntityBinding {
                table: table_id,
                primary_entity: EntityType::Patient,
                key_column: "patient_id".to_owned(),
                link_entity: None,
            }),
            extra_entity_keys,
            incremental: None,
            where_filter: None,
        }],
        virtual_foreign_keys: Vec::new(),
    }
}

fn compile_and_verify_lower_env_policy(
    table: &TableMeta,
    classifications: &BTreeMap<String, ClassificationLabel>,
) -> CompiledTablePlan {
    // 1. Prove LowerEnv rejects `Keep` on `ssn` (`PhiDirect`).
    let unsafe_policy = build_patients_policy(true, PolicyState::Approved);
    let err = PolicyCompiler::compile(&unsafe_policy, table, classifications)
        .expect_err("LowerEnv must reject Keep on PhiDirect column `ssn`");
    assert!(
        matches!(
            err,
            PolicyError::LowerEnvKeepForbidden {
                ref column,
                label: ClassificationLabel::PhiDirect,
                ..
            } if column == "ssn"
        ),
        "expected LowerEnvKeepForbidden on `ssn`, got: {err:?}"
    );

    // 2. Prove unapproved Draft policy is rejected for execution.
    let draft_policy = build_patients_policy(false, PolicyState::Draft);
    let draft_err = PolicyCompiler::compile(&draft_policy, table, classifications)
        .expect_err("Draft policy must be rejected by PolicyCompiler::compile");
    assert!(matches!(
        draft_err,
        PolicyError::PolicyNotApproved {
            state: PolicyState::Draft,
            ..
        }
    ));

    // 3. Compile approved LowerEnv policy.
    let approved_policy = build_patients_policy(false, PolicyState::Approved);
    let plan = PolicyCompiler::compile(&approved_policy, table, classifications)
        .expect("compile approved LowerEnv policy");

    // ADR 0006 deny-by-default: dropped `notes` column is neither projected nor emitted!
    assert!(
        !plan
            .selection
            .projection
            .columns()
            .iter()
            .any(|c| c == "notes"),
        "dropped `notes` must not appear in source projection"
    );
    let out_schema = plan.output_schema().expect("output schema");
    assert!(
        out_schema.index_of("notes").is_err(),
        "dropped `notes` must not appear in output schema"
    );
    assert_eq!(out_schema.fields().len(), 10);

    plan
}

// ---------------------------------------------------------------------------
// Verifying In-Memory Sink (Captures Canonical Arrow IPC Bytes)
// ---------------------------------------------------------------------------

struct DummyTypeMapper;

impl TypeMapper for DummyTypeMapper {
    fn kind(&self) -> &'static str {
        "memory-ipc"
    }

    fn to_sink_ddl(&self, logical: &LogicalType, nullable: bool) -> Result<String, TypeError> {
        let base = format!("{logical}");
        if nullable {
            Ok(format!("Nullable({base})"))
        } else {
            Ok(base)
        }
    }
}

struct DeterministicMemorySink {
    mapper: DummyTypeMapper,
    schema: Mutex<Option<SchemaRef>>,
    staged: Mutex<BTreeMap<PartitionId, Vec<RecordBatch>>>,
    committed_ipc: Mutex<Vec<u8>>,
    committed_batches: Mutex<Vec<RecordBatch>>,
}

impl DeterministicMemorySink {
    fn new() -> Self {
        Self {
            mapper: DummyTypeMapper,
            schema: Mutex::new(None),
            staged: Mutex::new(BTreeMap::new()),
            committed_ipc: Mutex::new(Vec::new()),
            committed_batches: Mutex::new(Vec::new()),
        }
    }

    fn committed_ipc_bytes(&self) -> Vec<u8> {
        self.committed_ipc.lock().expect("lock").clone()
    }

    fn committed_batches(&self) -> Vec<RecordBatch> {
        self.committed_batches.lock().expect("lock").clone()
    }
}

#[async_trait]
impl Sink for DeterministicMemorySink {
    fn kind(&self) -> &'static str {
        "memory-ipc"
    }

    async fn prepare(
        &self,
        ctx: &Ctx,
        schema: &TargetSchema,
        mode: WriteMode,
    ) -> unbak_core::Result<StageHandle> {
        *self.schema.lock().expect("lock") = Some(Arc::clone(&schema.arrow_schema));
        Ok(StageHandle {
            stage_id: format!("stage-{}", ctx.run_id()),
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
        let mut collected = Vec::new();
        let mut rows = 0u64;
        while let Some(item) = batches.next().await {
            let batch = item?;
            rows += u64::try_from(batch.num_rows()).expect("rows");
            collected.push(batch);
        }

        let schema = self
            .schema
            .lock()
            .expect("lock")
            .clone()
            .ok_or_else(|| Error::data("memory_sink", "prepare not called"))?;
        let ipc = batches_to_ipc_stream(&schema, &collected)
            .map_err(|e| Error::data("memory_sink", e.to_string()))?;
        let bytes_written = u64::try_from(ipc.len()).expect("len");

        self.staged.lock().expect("lock").insert(part.id, collected);

        Ok(PartitionWrite {
            partition_id: part.id,
            rows_written: rows,
            bytes_written,
            artifact_ids: vec![format!("part-{}.arrow", part.id.to_hex())],
        })
    }

    async fn commit(
        &self,
        _ctx: &Ctx,
        handle: StageHandle,
        writes: Vec<PartitionWrite>,
    ) -> unbak_core::Result<CommitInfo> {
        let schema = self
            .schema
            .lock()
            .expect("lock")
            .clone()
            .ok_or_else(|| Error::data("memory_sink", "prepare not called"))?;
        let staged = self.staged.lock().expect("lock");
        let mut all_batches = Vec::new();
        let mut total_rows = 0u64;
        let mut total_bytes = 0u64;

        for w in &writes {
            let batches = staged
                .get(&w.partition_id)
                .ok_or_else(|| Error::data("memory_sink_commit", "missing staged partition"))?;
            all_batches.extend(batches.iter().cloned());
            total_rows += w.rows_written;
            total_bytes += w.bytes_written;
        }

        let canonical_ipc = batches_to_ipc_stream(&schema, &all_batches)
            .map_err(|e| Error::data("memory_sink_commit", e.to_string()))?;
        *self.committed_ipc.lock().expect("lock") = canonical_ipc;
        *self.committed_batches.lock().expect("lock") = all_batches;

        Ok(CommitInfo {
            commit_id: format!("commit-{}", handle.stage_id),
            partitions_committed: writes.len(),
            total_rows,
            total_bytes,
        })
    }

    async fn abort(&self, _ctx: &Ctx, _handle: StageHandle) -> unbak_core::Result<()> {
        self.staged.lock().expect("lock").clear();
        Ok(())
    }

    fn type_mapper(&self) -> &dyn TypeMapper {
        &self.mapper
    }
}

// ---------------------------------------------------------------------------
// Local Mock ClickHouse HTTP/1.1 Server for Offline Sink Verification
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct RecordedHttpRequest {
    method: String,
    target: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

struct MockClickHouseServer {
    endpoint: String,
    requests: Arc<Mutex<Vec<RecordedHttpRequest>>>,
    shutdown: CancellationToken,
}

impl MockClickHouseServer {
    async fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind mock");
        let addr = listener.local_addr().expect("local_addr");
        let requests = Arc::new(Mutex::new(Vec::new()));
        let shutdown = CancellationToken::new();

        let reqs_clone = Arc::clone(&requests);
        let cancel_clone = shutdown.clone();

        tokio::spawn(async move {
            loop {
                tokio::select! {
                    () = cancel_clone.cancelled() => break,
                    accept = listener.accept() => {
                        let Ok((mut stream, _)) = accept else { break };
                        let reqs = Arc::clone(&reqs_clone);
                        tokio::spawn(async move {
                            if let Some(req) = read_http_request(&mut stream).await {
                                reqs.lock().expect("lock").push(req);
                                let resp = "HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                                let _ = stream.write_all(resp.as_bytes()).await;
                                let _ = stream.shutdown().await;
                            }
                        });
                    }
                }
            }
        });

        Self {
            endpoint: format!("http://{addr}"),
            requests,
            shutdown,
        }
    }

    fn recorded(&self) -> Vec<RecordedHttpRequest> {
        self.requests.lock().expect("lock").clone()
    }
}

impl Drop for MockClickHouseServer {
    fn drop(&mut self) {
        self.shutdown.cancel();
    }
}

async fn read_http_request(stream: &mut tokio::net::TcpStream) -> Option<RecordedHttpRequest> {
    let mut buf = Vec::new();
    let mut tmp = [0u8; 4096];

    let header_end = loop {
        let n = stream.read(&mut tmp).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = buf.array_windows().position(|w| w == b"\r\n\r\n") {
            break pos;
        }
    };

    let header_text = std::str::from_utf8(&buf[..header_end]).ok()?;
    let mut lines = header_text.split("\r\n");
    let request_line = lines.next()?;
    let mut parts = request_line.split_whitespace();
    let method = parts.next()?.to_owned();
    let target = parts.next()?.to_owned();

    let mut headers = HashMap::new();
    let mut content_length: usize = 0;
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim().to_owned();
            if key == "content-length" {
                content_length = val.parse().unwrap_or(0);
            }
            headers.insert(key, val);
        }
    }

    let body_start = header_end.checked_add(4)?;
    let body_end = body_start.checked_add(content_length)?;
    while buf.len() < body_end {
        let n = stream.read(&mut tmp).await.ok()?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&tmp[..n]);
    }

    let body = buf.get(body_start..body_end)?.to_vec();
    Some(RecordedHttpRequest {
        method,
        target,
        headers,
        body,
    })
}

// ---------------------------------------------------------------------------
// De-Identification, FK Join, Entity Domain Separation, & Canary Verification
// ---------------------------------------------------------------------------

async fn verify_deid_output_invariants(
    raw_batch: &RecordBatch,
    deid_schema: &SchemaRef,
    deid_batches: &[RecordBatch],
    deid_ipc_bytes: &[u8],
    scanner: &CanaryScanner,
    key_provider: &EnvelopeKeyProvider,
) {
    // 1. Zero of 25 planted canaries survive in Arrow batches or IPC stream bytes!
    scanner
        .assert_clean_batches(deid_batches)
        .expect("0 planted canaries must survive in de-identified Arrow batches");
    scanner
        .assert_clean_bytes("deid_output_ipc", deid_ipc_bytes)
        .expect("0 planted canaries must survive in de-identified Arrow IPC bytes");

    let combined = concat_batches(deid_schema, deid_batches);
    assert_eq!(combined.num_rows(), raw_batch.num_rows());
    assert_eq!(combined.num_columns(), 10);
    assert!(
        combined.schema().index_of("notes").is_err(),
        "dropped `notes` column must not exist in output"
    );

    // 2. FK join preservation: rows sharing `member_id` before de-id MUST share the exact same
    //    tokenized `member_id` after de-id; distinct member_ids stay distinct (injective).
    let raw_pids = raw_batch
        .column_by_name("patient_id")
        .unwrap()
        .as_primitive::<Int32Type>();
    let raw_mids = raw_batch
        .column_by_name("member_id")
        .unwrap()
        .as_primitive::<Int32Type>();
    let tok_pids = combined
        .column_by_name("patient_id")
        .unwrap()
        .as_primitive::<Int32Type>();
    let tok_mids = combined
        .column_by_name("member_id")
        .unwrap()
        .as_primitive::<Int32Type>();

    // Map raw patient_id -> (raw_member_id, tok_patient_id, tok_member_id) by matching row order
    // (Note: PartitionId ordering in commit may reorder partitions vs raw row order, so verify
    //  using deterministic direct tokenization match and cardinality/multiplicity invariants!)
    let mut raw_member_counts: BTreeMap<i32, usize> = BTreeMap::new();
    for i in 0..raw_mids.len() {
        *raw_member_counts.entry(raw_mids.value(i)).or_insert(0) += 1;
    }
    let shared_groups_raw = raw_member_counts.values().filter(|&&c| c > 1).count();
    assert_eq!(
        shared_groups_raw, 9,
        "expected 9 shared member_id pairs in p0_synthetic_patients"
    );

    // Compute expected tokenized values via the exact same wrapped key to prove exact row-level
    // FK join preservation regardless of partition commit ordering!
    let tok_key = key_provider
        .get_key(KEY_REF_TOKENIZE)
        .await
        .expect("unwrap tokenize key");

    let expected_pids_arr = tokenize_array(
        "patient_id",
        raw_pids,
        &LogicalType::Int32,
        &EntityType::Patient,
        &tok_key,
        false,
    )
    .expect("expected patient_id tokens");
    let expected_mids_arr = tokenize_array(
        "member_id",
        raw_mids,
        &LogicalType::Int32,
        &EntityType::Member,
        &tok_key,
        false,
    )
    .expect("expected member_id tokens");

    let expected_pids = expected_pids_arr.as_primitive::<Int32Type>();
    let expected_mids = expected_mids_arr.as_primitive::<Int32Type>();

    let mut expected_pairs: BTreeMap<i32, i32> = BTreeMap::new();
    let mut raw_to_tok_member: BTreeMap<i32, BTreeSet<i32>> = BTreeMap::new();
    for i in 0..raw_pids.len() {
        let rp = raw_pids.value(i);
        let rm = raw_mids.value(i);
        let tp = expected_pids.value(i);
        let tm = expected_mids.value(i);
        assert!(rp != tp, "patient_id at row {i} was not tokenized");
        assert!(rm != tm, "member_id at row {i} was not tokenized");
        expected_pairs.insert(tp, tm);
        raw_to_tok_member.entry(rm).or_default().insert(tm);
    }

    // Every shared raw member_id mapped to exactly 1 tokenized member_id.
    for (idx, tok_set) in raw_to_tok_member.values().enumerate() {
        assert_eq!(
            tok_set.len(),
            1,
            "raw member_id group #{idx} must map to a single deterministic token"
        );
    }

    // Actual output rows match the exact (tok_patient_id -> tok_member_id) relation & multiplicity!
    let mut actual_pairs: BTreeMap<i32, i32> = BTreeMap::new();
    let mut actual_member_counts: BTreeMap<i32, usize> = BTreeMap::new();
    for i in 0..tok_pids.len() {
        let tp = tok_pids.value(i);
        let tm = tok_mids.value(i);
        actual_pairs.insert(tp, tm);
        *actual_member_counts.entry(tm).or_insert(0) += 1;
    }
    assert_eq!(actual_pairs, expected_pairs);
    assert_eq!(actual_member_counts.len(), raw_member_counts.len());
    assert_eq!(
        actual_member_counts.values().filter(|&&c| c > 1).count(),
        shared_groups_raw,
        "all 9 shared member_id FK join groups must survive de-identification intact"
    );

    // 3. Entity domain separation (`patient` vs `member`): identical input IDs produce strictly
    //    different tokens under `EntityType::Patient` vs `EntityType::Member` with the SAME key!
    let shared_probe = Int32Array::from(vec![1, 42, 10009, 90001]);
    let patient_toks = tokenize_array(
        "id",
        &shared_probe,
        &LogicalType::Int32,
        &EntityType::Patient,
        &tok_key,
        false,
    )
    .expect("patient domain tokens");
    let member_toks = tokenize_array(
        "id",
        &shared_probe,
        &LogicalType::Int32,
        &EntityType::Member,
        &tok_key,
        false,
    )
    .expect("member domain tokens");
    let p_vals = patient_toks.as_primitive::<Int32Type>();
    let m_vals = member_toks.as_primitive::<Int32Type>();
    for i in 0..shared_probe.len() {
        assert_ne!(
            p_vals.value(i),
            m_vals.value(i),
            "patient vs member entity domain separation failed for probe index {i}"
        );
    }
    assert_ne!(
        tokenize_str("ENTITY-PROBE-001", &EntityType::Patient, &tok_key, false),
        tokenize_str("ENTITY-PROBE-001", &EntityType::Member, &tok_key, false),
        "string tokenization must domain-separate patient vs member"
    );

    // 4. FPE SSN format preserved (`DDD-DD-DDDD`), Safe Harbor ZIP3 generalized to 3 digits,
    //    Fake email uses `@synthetic.invalid`, DateShift produces valid shifted Date32 values.
    let ssn_arr = combined.column_by_name("ssn").unwrap().as_string::<i32>();
    let mut ssn_non_null = 0usize;
    for i in 0..ssn_arr.len() {
        if !ssn_arr.is_null(i) {
            ssn_non_null += 1;
            let s = ssn_arr.value(i);
            let bytes = s.as_bytes();
            assert_eq!(bytes.len(), 11, "FPE SSN must preserve 11-char length");
            assert_eq!(bytes[3], b'-');
            assert_eq!(bytes[6], b'-');
            for &idx in &[0usize, 1, 2, 4, 5, 7, 8, 9, 10] {
                assert!(bytes[idx].is_ascii_digit(), "FPE SSN digits expected");
            }
        }
    }
    assert!(ssn_non_null > 0, "expected non-null FPE SSN values");

    let zip_arr = combined
        .column_by_name("zip_code")
        .unwrap()
        .as_string::<i32>();
    let mut zip_non_null = 0usize;
    for i in 0..zip_arr.len() {
        if !zip_arr.is_null(i) {
            zip_non_null += 1;
            let z = zip_arr.value(i);
            assert_eq!(z.len(), 3, "Safe Harbor ZIP3 must be 3 chars");
            assert!(z.bytes().all(|b| b.is_ascii_digit()));
        }
    }
    assert!(zip_non_null > 0, "expected non-null ZIP3 values");

    let email_arr = combined.column_by_name("email").unwrap().as_string::<i32>();
    let mut email_non_null = 0usize;
    for i in 0..email_arr.len() {
        if !email_arr.is_null(i) {
            email_non_null += 1;
            assert!(
                email_arr.value(i).ends_with("@synthetic.invalid"),
                "Fake email must use RFC 2606 @synthetic.invalid"
            );
        }
    }
    assert!(email_non_null > 0, "expected non-null Fake email values");

    let dob_arr = combined
        .column_by_name("dob")
        .unwrap()
        .as_primitive::<Date32Type>();
    let raw_dob_arr = raw_batch
        .column_by_name("dob")
        .unwrap()
        .as_primitive::<Date32Type>();
    let mut raw_dobs: BTreeSet<i32> = BTreeSet::new();
    let mut deid_dobs: BTreeSet<i32> = BTreeSet::new();
    for i in 0..dob_arr.len() {
        raw_dobs.insert(raw_dob_arr.value(i));
        deid_dobs.insert(dob_arr.value(i));
    }
    assert!(raw_dobs != deid_dobs, "dob values must be shifted");
}

// ---------------------------------------------------------------------------
// Test 1: Full Offline P1 Vertical Slice — 0 Canary Leaks, 4-Worker Determinism,
//         FK Join Preservation, Entity Separation, & Mock ClickHouse Wire Check
// ---------------------------------------------------------------------------

#[tokio::test]
async fn p1_vertical_slice_offline_e2e_zero_leaks_and_4_worker_determinism() {
    let scanner = CanaryScanner::load_p0().expect("load P0 canary scanner");
    assert_eq!(scanner.canary_count(), 25);

    let oracle = load_p0_synthetic_patients().expect("load p0_synthetic_patients oracle");
    let table_meta = table_meta_from_oracle(&oracle);

    // Use real `p0_xpress.bak` when cached, with offline synthetic oracle fallback so CI ALWAYS
    // executes the full P1 vertical slice offline!
    let raw_batch = if let Some(bak_path) = resolve_p0_xpress_bak() {
        let load_ctx = Ctx::new(
            RunId::new("p1-e2e-bak-load"),
            Arc::new(ByteBudget::new(64 * 1024 * 1024).unwrap()),
            CancellationToken::new(),
        );
        let bak_source = MssqlBakSource::from_path(&bak_path);
        let all_cols: Vec<String> = table_meta.columns.iter().map(|c| c.name.clone()).collect();
        let sel = Selection::new(
            table_meta.id.clone(),
            Projection::for_table(&table_meta.id, all_cols).expect("full projection"),
        );
        let plan = bak_source.plan(&load_ctx, &sel).await.expect("bak plan");
        let mut loaded = Vec::new();
        for part in &plan.partitions {
            let mut batch_list: Vec<RecordBatch> = bak_source
                .read(&load_ctx, part)
                .await
                .expect("bak read")
                .try_collect()
                .await
                .expect("bak collect");
            loaded.append(&mut batch_list);
        }
        assert_eq!(load_ctx.budget().stats().in_use, 0);
        concat_batches(&oracle.schema(), &loaded)
    } else {
        oracle.batch().clone()
    };

    assert_eq!(raw_batch.num_rows(), 50);
    // Sanity check: raw input DOES contain all 25 planted PHI canaries!
    assert!(
        scanner.scan_batch(&raw_batch).len() >= 25,
        "raw synthetic patients batch must contain all 25 planted canaries"
    );

    // 1. Classify + SampleMasker + Canary leak verification.
    let classifications =
        verify_classification_and_masking(&table_meta, std::slice::from_ref(&raw_batch), &scanner);

    // 2. Envelope-encrypted keys backed by strict 0o600 temp FileKekProvider.
    let (_kek_guard, key_provider) = build_envelope_key_provider().await;

    // 3. Policy compilation (proves LowerEnv rejects Keep on `ssn`, Draft rejected, `notes` dropped).
    let compiled_plan = compile_and_verify_lower_env_policy(&table_meta, &classifications);
    let out_schema = compiled_plan.output_schema().expect("output schema");

    // 4. Construct DeidTransform (unwraps keys into zeroizing SecretBytes).
    let deid = Arc::new(
        DeidTransform::from_plan(compiled_plan.clone(), &key_provider)
            .await
            .expect("build DeidTransform"),
    );
    let transforms: Arc<Vec<Arc<dyn Transform>>> = Arc::new(vec![deid]);

    // 5. Execute coordinated worker pool across 5 partitions: 1 worker vs 4 concurrent workers.
    let source: Arc<dyn Source> = Arc::new(PartitionedPatientsSource::new(
        table_meta.clone(),
        raw_batch.clone(),
        5,
    ));

    let run_memory_pool = |worker_count: usize, run_label: &'static str| {
        let source = Arc::clone(&source);
        let transforms = Arc::clone(&transforms);
        let sel = compiled_plan.selection.clone();
        let table_id = table_meta.id.clone();
        let out_schema = Arc::clone(&out_schema);
        async move {
            let budget = Arc::new(ByteBudget::new(16 * 1024 * 1024).unwrap());
            let ctx = Ctx::new(
                RunId::new(run_label),
                Arc::clone(&budget),
                CancellationToken::new(),
            );
            let plan = source.plan(&ctx, &sel).await.expect("plan");
            assert_eq!(plan.partitions.len(), 5);

            let sink = Arc::new(DeterministicMemorySink::new());
            let target_schema = TargetSchema {
                table: table_id,
                arrow_schema: out_schema,
                primary_key: vec!["patient_id".to_owned()],
                destination_naming: None,
            };
            let stage = sink
                .prepare(&ctx, &target_schema, WriteMode::Raw)
                .await
                .expect("prepare");

            let (commit, reports) = WorkerRunner::run_coordinated_pool(
                &ctx,
                worker_count,
                4 * 1024 * 1024,
                source,
                transforms,
                sink.clone(),
                stage,
                plan.partitions,
            )
            .await
            .expect("run_coordinated_pool");

            assert_eq!(commit.partitions_committed, 5);
            assert_eq!(commit.total_rows, 50);
            assert_eq!(reports.len(), 5);
            assert_eq!(
                budget.stats().in_use,
                0,
                "ByteBudget must return to in_use == 0"
            );

            (commit, sink.committed_ipc_bytes(), sink.committed_batches())
        }
    };

    let (commit_1, ipc_1, batches_1) = run_memory_pool(1, "p1-e2e-1w").await;
    let (commit_4, ipc_4, batches_4) = run_memory_pool(4, "p1-e2e-4w").await;

    // 4 concurrent workers MUST produce 100% byte-identical Arrow IPC output to 1 worker!
    assert_eq!(commit_1.total_rows, commit_4.total_rows);
    assert_eq!(commit_1.total_bytes, commit_4.total_bytes);
    assert_eq!(
        ipc_1, ipc_4,
        "4 concurrent workers must produce 100% byte-identical Arrow IPC output to 1 worker"
    );
    compare_batch_slices(&batches_1, &batches_4, CompareOrder::Exact)
        .expect("1-worker and 4-worker Arrow batches must match exactly");

    // Verify 0 canaries, FK join preservation, entity domain separation, FPE SSN, ZIP3, DateShift!
    verify_deid_output_invariants(
        &raw_batch,
        &out_schema,
        &batches_4,
        &ipc_4,
        &scanner,
        &key_provider,
    )
    .await;

    // 6. Execute 4 concurrent workers into ClickHouseSink against local mock HTTP server!
    let mock_ch = MockClickHouseServer::start().await;
    let ch_sink = Arc::new(
        ClickHouseSink::new(
            ClickHouseConfig::new(&mock_ch.endpoint, "analytics")
                .with_insert_credentials(ClickHouseCredentials::new(
                    "unbak_inserter",
                    "SYNTHETIC_INSERT_PW",
                ))
                .with_commit_credentials(ClickHouseCredentials::new(
                    "unbak_committer",
                    "SYNTHETIC_COMMIT_PW",
                )),
        )
        .expect("ClickHouseSink"),
    );

    let ch_budget = Arc::new(ByteBudget::new(16 * 1024 * 1024).unwrap());
    let ch_ctx = Ctx::new(
        RunId::new("p1-e2e-mock-ch"),
        Arc::clone(&ch_budget),
        CancellationToken::new(),
    );
    let ch_plan = source
        .plan(&ch_ctx, &compiled_plan.selection)
        .await
        .expect("plan for clickhouse");
    let ch_target = TargetSchema {
        table: table_meta.id.clone(),
        arrow_schema: Arc::clone(&out_schema),
        primary_key: vec!["patient_id".to_owned()],
        destination_naming: None,
    };
    let ch_stage = ch_sink
        .prepare(&ch_ctx, &ch_target, WriteMode::Raw)
        .await
        .expect("ch prepare");

    let (ch_commit, ch_reports) = WorkerRunner::run_coordinated_pool(
        &ch_ctx,
        4,
        4 * 1024 * 1024,
        source,
        transforms,
        ch_sink,
        ch_stage,
        ch_plan.partitions,
    )
    .await
    .expect("4-worker ClickHouseSink pool");

    assert_eq!(ch_commit.partitions_committed, 5);
    assert_eq!(ch_commit.total_rows, 50);
    assert_eq!(ch_reports.len(), 5);
    assert_eq!(ch_budget.stats().in_use, 0);

    // Inspect captured ClickHouse HTTP requests: verify DDL/EXCHANGE/DROP + credential split
    // AND prove 0 of 25 planted PHI canaries ever touched the ClickHouse HTTP wire!
    let recorded = mock_ch.recorded();
    // 3 prepare DDL + 10 INSERTs (5 partitions x 2 sub-batches) + 2 commit (EXCHANGE + DROP) = 15
    assert!(
        recorded.len() >= 10,
        "expected prepare + inserts + commit requests, got {}",
        recorded.len()
    );
    let mut saw_exchange = false;
    let mut insert_count = 0usize;
    for (idx, req) in recorded.iter().enumerate() {
        assert_eq!(req.method, "POST");
        scanner
            .assert_clean_bytes(&format!("mock_clickhouse_req[{idx}].body"), &req.body)
            .expect("zero planted canaries allowed on ClickHouse HTTP wire");
        scanner
            .assert_clean_text(&format!("mock_clickhouse_req[{idx}].target"), &req.target)
            .expect("zero planted canaries allowed in ClickHouse URL");

        if req.target.contains("FORMAT+Native") || req.target.contains("FORMAT%20Native") {
            insert_count += 1;
            assert_eq!(
                req.headers.get("x-clickhouse-user").map(String::as_str),
                Some("unbak_inserter"),
                "INSERT must use least-privilege insert credentials"
            );
            assert!(req.target.contains("insert_deduplication_token="));
        } else if let Ok(sql) = std::str::from_utf8(&req.body)
            && sql.starts_with("EXCHANGE TABLES")
        {
            saw_exchange = true;
            assert_eq!(
                req.headers.get("x-clickhouse-user").map(String::as_str),
                Some("unbak_committer"),
                "EXCHANGE TABLES must use commit credentials"
            );
        }
    }
    assert!(
        insert_count >= 5,
        "expected >= 5 Native INSERT requests, got {insert_count}"
    );
    assert!(saw_exchange, "commit must execute atomic EXCHANGE TABLES");
}

// ---------------------------------------------------------------------------
// Test 2: Real SQL Server 2022 `p0_xpress.bak` Selective Mode -> De-ID -> 0 Leaks
// ---------------------------------------------------------------------------

#[tokio::test]
async fn p1_real_bak_to_deid_selective_e2e() {
    let Some(bak_path) = resolve_p0_xpress_bak() else {
        // Gracefully skip when $UNBAK_TESTDATA_CACHE is absent (offline public CI).
        return;
    };

    let scanner = CanaryScanner::load_p0().expect("load P0 canary scanner");
    let oracle = load_p0_synthetic_patients().expect("load oracle for FK comparison");

    let budget = Arc::new(ByteBudget::new(64 * 1024 * 1024).unwrap());
    let ctx = Ctx::new(
        RunId::new("p1-e2e-real-bak-selective"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );

    let bak_source = Arc::new(MssqlBakSource::from_path(&bak_path));

    // 1. Catalog discovery + fuzzy-backup check directly from real SQL Server 2022 `.bak`.
    let catalog = bak_source.discover(&ctx).await.expect("discover catalog");
    let table_meta = catalog
        .tables
        .iter()
        .find(|t| t.id == TableId::new("dbo", "p0_synthetic_patients"))
        .expect("dbo.p0_synthetic_patients discovered from p0_xpress.bak")
        .clone();

    let fuzzy = bak_source
        .measure_fuzzy_backup(&ctx)
        .await
        .expect("fuzzy backup measurement");
    assert!(!fuzzy.is_fuzzy());
    assert_eq!(fuzzy.pages_modified_during_backup, 0);

    // 2. Sample real `.bak` rows and run Classifier + SampleMasker (0 canary leaks).
    let sample_cols: Vec<String> = table_meta.columns.iter().map(|c| c.name.clone()).collect();
    let sample_req = SampleRequest::new(
        table_meta.id.clone(),
        Projection::for_table(&table_meta.id, sample_cols).expect("sample projection"),
        50,
    )
    .expect("sample request");
    let sample_batches: Vec<RecordBatch> = bak_source
        .sample(&ctx, sample_req)
        .await
        .expect("sample from bak")
        .try_collect()
        .await
        .expect("collect sample");
    assert!(!sample_batches.is_empty());

    let classifications = verify_classification_and_masking(&table_meta, &sample_batches, &scanner);

    // 3. Envelope keys + approved LowerEnv policy + DeidTransform.
    let (_kek_guard, key_provider) = build_envelope_key_provider().await;
    let compiled_plan = compile_and_verify_lower_env_policy(&table_meta, &classifications);
    let out_schema = compiled_plan.output_schema().expect("output schema");

    let deid = Arc::new(
        DeidTransform::from_plan(compiled_plan.clone(), &key_provider)
            .await
            .expect("build DeidTransform"),
    );
    let transforms: Arc<Vec<Arc<dyn Transform>>> = Arc::new(vec![deid]);

    // 4. Plan read in Selective Mode and prove <= 10% compressed chunks read!
    let read_plan = bak_source
        .plan(&ctx, &compiled_plan.selection)
        .await
        .expect("plan selective read");
    assert_eq!(read_plan.mode, ReadMode::Selective);
    assert!(!read_plan.partitions.is_empty());

    let mut total_chunks_decompressed = 0usize;
    let mut total_chunks = 0usize;
    for part in &read_plan.partitions {
        let stats = bak_source
            .selective_read_stats(&ctx, part)
            .await
            .expect("selective stats");
        total_chunks_decompressed += stats.chunks_decompressed;
        total_chunks = stats.total_chunks;
    }
    assert!(
        total_chunks > 0,
        "expected compressed chunks in p0_xpress.bak"
    );
    #[expect(clippy::cast_precision_loss)]
    let fraction = (total_chunks_decompressed as f64) / (total_chunks as f64);
    assert!(
        fraction <= 0.10,
        "Selective Mode must read <= 10% of compressed chunks, got {:.2}% ({total_chunks_decompressed}/{total_chunks})",
        fraction * 100.0
    );

    // 5. Execute through WorkerRunner into verifying sink!
    let sink = Arc::new(DeterministicMemorySink::new());
    let target_schema = TargetSchema {
        table: table_meta.id.clone(),
        arrow_schema: Arc::clone(&out_schema),
        primary_key: vec!["patient_id".to_owned()],
        destination_naming: None,
    };
    let stage = sink
        .prepare(&ctx, &target_schema, WriteMode::Raw)
        .await
        .expect("prepare");

    let (commit, _reports) = WorkerRunner::run_coordinated_pool(
        &ctx,
        4,
        16 * 1024 * 1024,
        bak_source,
        transforms,
        sink.clone(),
        stage,
        read_plan.partitions,
    )
    .await
    .expect("run real bak -> deid pool");

    assert_eq!(commit.total_rows, 50);
    assert_eq!(budget.stats().in_use, 0);

    verify_deid_output_invariants(
        oracle.batch(),
        &out_schema,
        &sink.committed_batches(),
        &sink.committed_ipc_bytes(),
        &scanner,
        &key_provider,
    )
    .await;
}

// ---------------------------------------------------------------------------
// Test 3: Live Docker ClickHouse 26.7 E2E Smoke Test (`#[ignore]`)
//         (.bak or oracle -> EnvelopeKeyProvider -> PolicyCompiler -> DeidTransform
//          -> ClickHouseSink EXCHANGE TABLES -> Query Back -> CanaryScanner 0 Leaks)
// ---------------------------------------------------------------------------

struct DockerContainerGuard {
    container_id: String,
}

impl Drop for DockerContainerGuard {
    fn drop(&mut self) {
        let _ = Command::new("docker")
            .args(["rm", "-f", &self.container_id])
            .output();
    }
}

async fn start_clickhouse_container() -> (DockerContainerGuard, String) {
    let run = Command::new("docker")
        .env("CLICKHOUSE_PASSWORD", CH_ADMIN_PASS)
        .args([
            "run",
            "-d",
            "--rm",
            "-p",
            "127.0.0.1::8123",
            "-e",
            &format!("CLICKHOUSE_USER={CH_ADMIN_USER}"),
            "-e",
            "CLICKHOUSE_PASSWORD",
            "-e",
            "CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT=1",
            CLICKHOUSE_IMAGE,
        ])
        .output()
        .expect("failed to invoke `docker run`");
    assert!(
        run.status.success(),
        "docker run failed: {}",
        String::from_utf8_lossy(&run.stderr)
    );
    let container_id = String::from_utf8(run.stdout)
        .expect("utf8 cid")
        .trim()
        .to_owned();
    assert!(!container_id.is_empty(), "empty container id");
    let guard = DockerContainerGuard {
        container_id: container_id.clone(),
    };

    let port_out = Command::new("docker")
        .args(["port", &container_id, "8123/tcp"])
        .output()
        .expect("docker port");
    assert!(
        port_out.status.success(),
        "docker port failed: {}",
        String::from_utf8_lossy(&port_out.stderr)
    );
    let mapping = String::from_utf8(port_out.stdout)
        .expect("utf8 port")
        .lines()
        .next()
        .expect("port mapping line")
        .trim()
        .to_owned();
    let endpoint = format!("http://{mapping}");

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(2))
        .build()
        .expect("reqwest client");
    let deadline = Instant::now() + Duration::from_secs(45);
    loop {
        if let Ok(resp) = client.get(format!("{endpoint}/ping")).send().await
            && resp.status().is_success()
        {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "ClickHouse container failed to become ready within 45s"
        );
        tokio::time::sleep(Duration::from_millis(250)).await;
    }

    (guard, endpoint)
}

async fn ch_query_admin(client: &reqwest::Client, endpoint: &str, sql: &str) -> String {
    let resp = client
        .post(format!("{endpoint}/?database=default"))
        .header("X-ClickHouse-User", CH_ADMIN_USER)
        .header("X-ClickHouse-Key", CH_ADMIN_PASS)
        .body(sql.to_owned())
        .send()
        .await
        .expect("http query");
    let status = resp.status();
    let body = resp.text().await.expect("body text");
    assert!(
        status.is_success(),
        "ClickHouse query failed ({status}): {body}"
    );
    body
}

#[tokio::test]
#[ignore = "requires Docker (clickhouse/clickhouse-server:26.7-alpine); run in integration-smoke"]
async fn smoke_p1_e2e_bak_deid_clickhouse_docker() {
    let (_ch_guard, endpoint) = start_clickhouse_container().await;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()
        .expect("reqwest client");

    // Create least-privilege INSERT-only ClickHouse user.
    ch_query_admin(
        &client,
        &endpoint,
        &format!(
            "CREATE USER IF NOT EXISTS `{CH_WRITER_USER}` IDENTIFIED WITH plaintext_password BY '{CH_WRITER_PASS}'"
        ),
    )
    .await;
    ch_query_admin(
        &client,
        &endpoint,
        &format!("GRANT INSERT ON `default`.* TO `{CH_WRITER_USER}`"),
    )
    .await;

    let scanner = CanaryScanner::load_p0().expect("load P0 canary scanner");
    let oracle = load_p0_synthetic_patients().expect("load oracle");
    let budget = Arc::new(ByteBudget::new(64 * 1024 * 1024).unwrap());
    let ctx = Ctx::new(
        RunId::new("smoke-p1-e2e-docker"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );

    // Use real `p0_xpress.bak` if cached; otherwise fall back to synthetic oracle source.
    let (source, table_meta): (Arc<dyn Source>, TableMeta) =
        if let Some(bak_path) = resolve_p0_xpress_bak() {
            let bak = Arc::new(MssqlBakSource::from_path(&bak_path));
            let cat = bak.discover(&ctx).await.expect("discover bak");
            let meta = cat
                .tables
                .into_iter()
                .find(|t| t.id == TableId::new("dbo", "p0_synthetic_patients"))
                .expect("dbo.p0_synthetic_patients in bak");
            (bak, meta)
        } else {
            let meta = table_meta_from_oracle(&oracle);
            let src = Arc::new(PartitionedPatientsSource::new(
                meta.clone(),
                oracle.batch().clone(),
                4,
            ));
            (src, meta)
        };

    // 1. Classify + approve LowerEnv policy + wrap keys in EnvelopeKeyProvider.
    let sample_cols: Vec<String> = table_meta.columns.iter().map(|c| c.name.clone()).collect();
    let sample_req = SampleRequest::new(
        table_meta.id.clone(),
        Projection::for_table(&table_meta.id, sample_cols).expect("sample proj"),
        50,
    )
    .expect("sample req");
    let sample_batches: Vec<RecordBatch> = source
        .sample(&ctx, sample_req)
        .await
        .expect("sample")
        .try_collect()
        .await
        .expect("collect sample");

    let classifications = verify_classification_and_masking(&table_meta, &sample_batches, &scanner);
    let (_kek_guard, key_provider) = build_envelope_key_provider().await;
    let compiled_plan = compile_and_verify_lower_env_policy(&table_meta, &classifications);
    let out_schema = compiled_plan.output_schema().expect("output schema");

    let deid = Arc::new(
        DeidTransform::from_plan(compiled_plan.clone(), &key_provider)
            .await
            .expect("build DeidTransform"),
    );
    let transforms: Arc<Vec<Arc<dyn Transform>>> = Arc::new(vec![deid]);

    // 2. Prepare ClickHouse target & stage tables, run 4-worker pool, commit atomically!
    //
    // The sink and the worker's bounded channel share each worker's `ByteBudget`, so
    // `target_insert_bytes + (channel_capacity + 1) * max_batch_bytes` must fit in it (see
    // `ClickHouseConfig::target_insert_bytes`). The default 16 MiB target equals the 16 MiB
    // worker budget: the sink would wait for the whole budget up front while the producer holds
    // permits for queued batches, and the pool would hang before the first `INSERT`.
    let ch_sink = Arc::new(
        ClickHouseSink::new(
            ClickHouseConfig::new(&endpoint, "default")
                .with_target_insert_bytes(SMOKE_TARGET_INSERT_BYTES)
                .with_insert_credentials(ClickHouseCredentials::new(CH_WRITER_USER, CH_WRITER_PASS))
                .with_commit_credentials(ClickHouseCredentials::new(CH_ADMIN_USER, CH_ADMIN_PASS)),
        )
        .expect("ClickHouseSink"),
    );

    let read_plan = source
        .plan(&ctx, &compiled_plan.selection)
        .await
        .expect("plan");
    let target_schema = TargetSchema {
        table: table_meta.id.clone(),
        arrow_schema: Arc::clone(&out_schema),
        primary_key: vec!["patient_id".to_owned()],
        destination_naming: None,
    };
    let stage = ch_sink
        .prepare(&ctx, &target_schema, WriteMode::Raw)
        .await
        .expect("ch prepare");
    let stage_name = stage.stage_id.clone();

    // Fail fast (instead of hanging the integration-smoke job) if the pool ever stalls again.
    let (commit, _reports) = tokio::time::timeout(
        SMOKE_POOL_TIMEOUT,
        WorkerRunner::run_coordinated_pool(
            &ctx,
            4,
            SMOKE_WORKER_BUDGET_BYTES,
            source,
            transforms,
            ch_sink,
            stage,
            read_plan.partitions,
        ),
    )
    .await
    .expect("live ClickHouse E2E pool stalled; check the sink/worker ByteBudget sizing")
    .expect("run live ClickHouse E2E pool");

    assert_eq!(commit.total_rows, 50);
    assert_eq!(budget.stats().in_use, 0);

    // Confirm stage table was dropped after atomic EXCHANGE TABLES.
    let stage_exists = ch_query_admin(
        &client,
        &endpoint,
        &format!("EXISTS TABLE `default`.`{stage_name}`"),
    )
    .await;
    assert_eq!(
        stage_exists.trim(),
        "0",
        "staging table must be dropped after EXCHANGE TABLES"
    );

    // 3. Query landed ClickHouse table back and run CanaryScanner over the full query result!
    // ClickHouse 25.8 changed the default of `output_format_json_quote_64bit_integers` to 0, so
    // the query sets it explicitly: 64-bit integers stay JSON strings on every server version.
    let json_rows_text = ch_query_admin(
        &client,
        &endpoint,
        "SELECT * FROM `default`.`dbo_p0_synthetic_patients` ORDER BY `patient_id` \
         SETTINGS output_format_json_quote_64bit_integers = 1 FORMAT JSONEachRow",
    )
    .await;

    scanner
        .assert_clean_text("clickhouse_landed_table_json", &json_rows_text)
        .expect("0 planted PHI canaries may land in ClickHouse!");

    let rows: Vec<Value> = json_rows_text
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| serde_json::from_str::<Value>(l).expect("valid ClickHouse JSON row"))
        .collect();
    assert_eq!(
        rows.len(),
        50,
        "all 50 de-identified rows must land cleanly"
    );

    // Verify `notes` was never created in ClickHouse and exact tokenized FK pairs landed!
    let tok_key = key_provider
        .get_key(KEY_REF_TOKENIZE)
        .await
        .expect("unwrap tokenize key");
    let raw_pids = oracle
        .batch()
        .column_by_name("patient_id")
        .unwrap()
        .as_primitive::<Int32Type>();
    let raw_mids = oracle
        .batch()
        .column_by_name("member_id")
        .unwrap()
        .as_primitive::<Int32Type>();
    let expected_pids_arr = tokenize_array(
        "patient_id",
        raw_pids,
        &LogicalType::Int32,
        &EntityType::Patient,
        &tok_key,
        false,
    )
    .expect("expected patient_id tokens");
    let expected_mids_arr = tokenize_array(
        "member_id",
        raw_mids,
        &LogicalType::Int32,
        &EntityType::Member,
        &tok_key,
        false,
    )
    .expect("expected member_id tokens");
    let expected_pids = expected_pids_arr.as_primitive::<Int32Type>();
    let expected_mids = expected_mids_arr.as_primitive::<Int32Type>();
    let mut expected_pairs: BTreeMap<i64, i64> = BTreeMap::new();
    for i in 0..expected_pids.len() {
        expected_pairs.insert(
            i64::from(expected_pids.value(i)),
            i64::from(expected_mids.value(i)),
        );
    }

    let mut landed_pairs: BTreeMap<i64, i64> = BTreeMap::new();
    let mut member_counts: BTreeMap<i64, usize> = BTreeMap::new();
    let mut zip_non_null = 0usize;
    let mut email_non_null = 0usize;
    for row in &rows {
        let obj = row.as_object().expect("json object");
        assert!(
            !obj.contains_key("notes"),
            "dropped `notes` column must not exist in ClickHouse"
        );
        assert_eq!(obj.len(), 10, "expected exactly 10 de-identified columns");

        let pid = row["patient_id"].as_i64().expect("patient_id int");
        let mid = row["member_id"].as_i64().expect("member_id int");
        landed_pairs.insert(pid, mid);
        *member_counts.entry(mid).or_insert(0) += 1;

        if let Some(zip) = row["zip_code"].as_str() {
            zip_non_null += 1;
            assert_eq!(zip.len(), 3, "ClickHouse zip_code must be Safe Harbor ZIP3");
        }
        if let Some(email) = row["email"].as_str() {
            email_non_null += 1;
            assert!(email.ends_with("@synthetic.invalid"));
        }
    }

    assert!(
        zip_non_null > 0,
        "expected non-null ZIP3 rows in ClickHouse"
    );
    assert!(
        email_non_null > 0,
        "expected non-null Fake email rows in ClickHouse"
    );
    assert_eq!(
        landed_pairs, expected_pairs,
        "landed ClickHouse (patient_id -> member_id) pairs must match expected tokenized pairs"
    );
    assert_eq!(member_counts.len(), 41);
    assert_eq!(
        member_counts.values().filter(|&&c| c > 1).count(),
        9,
        "all 9 shared member_id FK join groups must survive into ClickHouse"
    );
}
