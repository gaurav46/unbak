//! Goal G5 Governance & De-ID Parity Proof for `source-postgres`.
//!
//! Proves that adding PostgreSQL as a new source connector requires **zero** changes to
//! `unbak-core`, `unbak-types`, `unbak-classify`, `unbak-policy`, or `unbak-deid`, and that the
//! exact same governance, classification, lower-env policy enforcement, and de-identification
//! suite passes 100% unchanged over genuine PostgreSQL `PGCOPY` binary bytes:
//!
//! 1. Synthetic patients (`SyntheticPatientBatch`, 50 rows + 25 planted canaries) encoded into
//!    genuine PostgreSQL `PGCOPY\n\xff\r\n\0` binary wire bytes -> `PostgresSource` ->
//!    `unbak_classify::Classifier` -> `unbak_policy::PolicyCompiler` ->
//!    `unbak_deid::DeidTransform` -> `unbak_testkit::CanaryScanner`.
//! 2. **0 of 25 planted canaries survive** in de-identified Arrow batches or serialized Arrow IPC
//!    output, while `patient_id` and `member_id` FK joins across tables and per-entity date
//!    intervals hold exactly.
//! 3. **Projection pushdown** emits strictly the projected columns in exact order and generates
//!    `COPY (SELECT ...)` SQL referencing only those columns.
//! 4. **Multi-partition key-range reads** (`PartitionSpec::Range`) union cleanly to exact row
//!    counts with zero duplicates/gaps, identical deterministic SHA-256 `PartitionId`s, and
//!    byte-identical re-reads (ADR 0010).
//! 5. **Predicate pushdown** executes both direct predicates and `PolicyCompiler` `ExcludeWhen`
//!    conjunctions at the SQL layer.
//! 6. **Full PostgreSQL type matrix** round-trips losslessly through `PostgresTypeMapper`,
//!    `encode_copy_binary`, and `PostgresSource`, plus `proptest` numeric/temporal round-trips.

#![expect(clippy::expect_used)]

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use arrow_array::builder::FixedSizeBinaryBuilder;
use arrow_array::{
    Array, BooleanArray, Date32Array, Decimal128Array, Float32Array, Float64Array, Int16Array,
    Int32Array, Int64Array, RecordBatch, StringArray, Time64NanosecondArray,
    TimestampMicrosecondArray,
};
use arrow_select::concat::concat_batches;
use futures::TryStreamExt;
use proptest::prelude::*;
use source_postgres::{
    CopyBinaryConfig, InMemoryPostgresBackend, PG_EPOCH_UNIX_DAYS, PG_EPOCH_UNIX_MICROS,
    PGCOPY_SIGNATURE, PostgresBackend, PostgresConfig, PostgresSource, PostgresTypeMapper,
    decode_copy_binary, decode_pg_numeric, encode_copy_binary_batch, encode_pg_numeric,
};
use tokio_util::sync::CancellationToken;
use unbak_classify::{ClassificationSuggestion, Classifier, SensitivityLabel};
use unbak_core::{
    ByteBudget, ColumnMeta, Ctx, ForeignKeyMeta, PartitionSpec, Projection, ReadMode, RunId,
    SampleRequest, Selection, Source, TableId, TableMeta, Transform,
};
use unbak_deid::{DEFAULT_REFERENCE_DATE_DAYS, DeidTransform, MICROS_PER_DAY, is_age_over_89};
use unbak_keys::{EnvelopeKeyProvider, FileKekProvider};
use unbak_policy::{
    ClassificationLabel, ColumnPolicy, ColumnRule, EntityBinding, EntityType, EnvironmentTag,
    FakeKind, GeneralizeMode, PolicyCompiler, PolicyError, PolicySpec, PolicyState, RowPredicate,
    RowRule, TablePolicy,
};
use unbak_testkit::{CanaryScanner, SyntheticPatientBatch, batch_to_ipc_stream, compare_batches};
use unbak_types::{LogicalType, NativeType, TypeMapper};

fn test_ctx(run_id: &str) -> Ctx {
    Ctx::new(
        RunId::new(run_id),
        Arc::new(ByteBudget::new(32 * 1024 * 1024).expect("budget")),
        CancellationToken::new(),
    )
}

async fn test_key_provider() -> Arc<EnvelopeKeyProvider> {
    let mut keks = BTreeMap::new();
    keks.insert("kek-pg-g5".to_owned(), vec![0x6A_u8; 32]);
    let kek = Arc::new(FileKekProvider::from_map("kek-pg-g5", keks).expect("kek provider"));
    let store = Arc::new(EnvelopeKeyProvider::new(kek));
    store
        .wrap_and_store("tok-pg-lowerenv-2026", "tokenize", &[0x11_u8; 32])
        .await
        .expect("tok key");
    store
        .wrap_and_store("fake-pg-lowerenv-2026", "fake", &[0x22_u8; 32])
        .await
        .expect("fake key");
    store
        .wrap_and_store("shift-pg-lowerenv-2026", "date-shift", &[0x33_u8; 32])
        .await
        .expect("shift key");
    store
}

fn pg_column(
    mapper: &PostgresTypeMapper,
    ordinal: u32,
    name: &str,
    pg_type: &str,
    nullable: bool,
    is_primary_key: bool,
) -> ColumnMeta {
    let native_type = NativeType::new(pg_type).with_nullable(nullable);
    let logical_type = mapper
        .to_logical(&native_type)
        .expect("valid postgres type");
    ColumnMeta {
        name: name.to_owned(),
        ordinal,
        native_type,
        logical_type,
        nullable,
        is_primary_key,
    }
}

fn patients_table_meta(mapper: &PostgresTypeMapper) -> TableMeta {
    TableMeta {
        id: TableId::new("public", "patients"),
        columns: vec![
            pg_column(mapper, 0, "patient_id", "int4", false, true),
            pg_column(mapper, 1, "member_id", "int4", false, false),
            pg_column(mapper, 2, "first_name", "varchar(100)", false, false),
            pg_column(mapper, 3, "last_name", "varchar(100)", false, false),
            pg_column(mapper, 4, "dob", "date", false, false),
            pg_column(mapper, 5, "ssn", "varchar(11)", true, false),
            pg_column(mapper, 6, "mrn", "varchar(32)", false, false),
            pg_column(mapper, 7, "email", "text", true, false),
            pg_column(mapper, 8, "zip_code", "varchar(10)", true, false),
            pg_column(mapper, 9, "notes", "text", true, false),
            pg_column(mapper, 10, "created_at", "timestamptz", false, false),
        ],
        primary_key: vec!["patient_id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: Some(50),
        estimated_bytes: Some(8192),
    }
}

fn encounters_table_meta(mapper: &PostgresTypeMapper) -> TableMeta {
    TableMeta {
        id: TableId::new("public", "encounters"),
        columns: vec![
            pg_column(mapper, 0, "encounter_id", "int4", false, true),
            pg_column(mapper, 1, "patient_id", "int4", false, false),
            pg_column(mapper, 2, "member_id", "int4", false, false),
            pg_column(mapper, 3, "encounter_date", "date", false, false),
            pg_column(mapper, 4, "visit_type", "text", false, false),
        ],
        primary_key: vec!["encounter_id".to_owned()],
        foreign_keys: vec![ForeignKeyMeta {
            name: "encounters_patient_id_fkey".to_owned(),
            columns: vec!["patient_id".to_owned()],
            referenced_table: TableId::new("public", "patients"),
            referenced_columns: vec!["patient_id".to_owned()],
        }],
        estimated_rows: Some(50),
        estimated_bytes: Some(4096),
    }
}

fn build_encounters_batch(patients: &RecordBatch, meta: &TableMeta) -> RecordBatch {
    let schema = meta.to_arrow_schema().expect("encounters schema");
    let pids = patients
        .column(0)
        .as_any()
        .downcast_ref::<Int32Array>()
        .expect("patient_id");
    let mids = patients
        .column(1)
        .as_any()
        .downcast_ref::<Int32Array>()
        .expect("member_id");
    let dobs = patients
        .column(4)
        .as_any()
        .downcast_ref::<Date32Array>()
        .expect("dob");

    let n = patients.num_rows();
    let enc_ids: Vec<i32> = (0..n)
        .map(|i| 1000 + i32::try_from(i).expect("idx"))
        .collect();
    let enc_pids: Vec<i32> = (0..n).map(|i| pids.value(i)).collect();
    let enc_mids: Vec<i32> = (0..n).map(|i| mids.value(i)).collect();
    // Each encounter occurs exactly (10_000 + i * 7) days after DOB so interval checks are exact.
    let enc_dates: Vec<i32> = (0..n)
        .map(|i| dobs.value(i) + 10_000 + i32::try_from(i * 7).expect("offset"))
        .collect();
    let visit_types: Vec<&str> = (0..n)
        .map(|i| {
            if i.is_multiple_of(2) {
                "outpatient"
            } else {
                "lab"
            }
        })
        .collect();

    RecordBatch::try_new(
        schema,
        vec![
            Arc::new(Int32Array::from(enc_ids)),
            Arc::new(Int32Array::from(enc_pids)),
            Arc::new(Int32Array::from(enc_mids)),
            Arc::new(Date32Array::from(enc_dates)),
            Arc::new(StringArray::from(visit_types)),
        ],
    )
    .expect("encounters batch")
}

#[tokio::test]
async fn g5_full_governance_and_deid_parity_zero_canaries_survive() {
    // 1. Generate 50 synthetic patients including all 25 planted P0 canaries (5 rows x 5 columns).
    let raw_patients = SyntheticPatientBatch::new(50)
        .with_seed(42)
        .with_canaries(true)
        .build()
        .expect("synthetic patients");
    assert_eq!(raw_patients.num_rows(), 50);

    // Sanity check: all 25 planted canaries ARE present before de-identification.
    let scanner = CanaryScanner::load_p0().expect("load p0 canary scanner");
    let pre_hits = scanner.scan_batch(&raw_patients);
    assert_eq!(
        pre_hits.len(),
        25,
        "expected exactly 25 planted canary hits before de-id"
    );

    // 2. Encode synthetic patients and companion encounters into genuine PostgreSQL PGCOPY bytes.
    let mapper = PostgresTypeMapper;

    let patients_meta = patients_table_meta(&mapper);
    let encounters_meta = encounters_table_meta(&mapper);
    let raw_encounters = build_encounters_batch(&raw_patients, &encounters_meta);

    let patients_pgcopy = encode_copy_binary_batch(&raw_patients).expect("encode patients pgcopy");
    assert!(patients_pgcopy.starts_with(PGCOPY_SIGNATURE));
    assert!(patients_pgcopy.ends_with(&(-1_i16).to_be_bytes()));

    let encounters_pgcopy =
        encode_copy_binary_batch(&raw_encounters).expect("encode encounters pgcopy");
    assert!(encounters_pgcopy.starts_with(PGCOPY_SIGNATURE));

    // 3. Load genuine PGCOPY bytes into InMemoryPostgresBackend and construct PostgresSource
    //    directly (zero core modifications!).
    let mut backend = InMemoryPostgresBackend::new()
        .with_database_name("clinical_pg")
        .with_snapshot_id("0/1A2B3C40");
    backend
        .add_table_pgcopy(patients_meta.clone(), patients_pgcopy)
        .expect("register patients pgcopy");
    backend
        .add_table_pgcopy(encounters_meta.clone(), encounters_pgcopy)
        .expect("register encounters pgcopy");
    let backend = Arc::new(backend);

    let source = PostgresSource::new(Arc::clone(&backend) as Arc<dyn PostgresBackend>).with_config(
        PostgresConfig {
            target_partitions: 4,
            ..PostgresConfig::default()
        },
    );

    let ctx = test_ctx("g5-governance-parity");

    // 4. Discover catalog and sample through PostgresSource -> run unbak-classify unchanged!
    let catalog = source.discover(&ctx).await.expect("discover");
    assert_eq!(catalog.source_kind, "postgres");
    let discovered_patients = catalog
        .table(&patients_meta.id)
        .expect("discovered public.patients");
    let discovered_encounters = catalog
        .table(&encounters_meta.id)
        .expect("discovered public.encounters");

    let all_patient_cols: Vec<String> = discovered_patients
        .columns
        .iter()
        .map(|c| c.name.clone())
        .collect();
    let sample_req = SampleRequest::new(
        patients_meta.id.clone(),
        Projection::new(all_patient_cols).expect("all cols"),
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

    let classifier = Classifier::with_builtin_packs().expect("builtin classifier");
    let suggestions = classifier.classify_table(discovered_patients, &sample_batches);
    let by_col: BTreeMap<&str, &ClassificationSuggestion> =
        suggestions.iter().map(|s| (s.column.as_str(), s)).collect();

    // Exact same HIPAA-18 classification detections as MSSQL source!
    for direct in [
        "ssn",
        "mrn",
        "email",
        "first_name",
        "last_name",
        "patient_id",
        "member_id",
    ] {
        assert_eq!(
            by_col[direct].suggested_label,
            SensitivityLabel::PhiDirect,
            "expected `{direct}` to classify as PhiDirect"
        );
    }
    for quasi in ["dob", "zip_code"] {
        assert_eq!(
            by_col[quasi].suggested_label,
            SensitivityLabel::PhiQuasi,
            "expected `{quasi}` to classify as PhiQuasi"
        );
    }

    // Value profilers fired on Postgres-decoded Arrow values just as on MSSQL oracle!
    assert!(by_col["ssn"].detector.contains("profiler.ssn"));
    assert!(by_col["email"].detector.contains("profiler.email"));
    assert!(by_col["dob"].detector.contains("profiler.dob"));
    assert!(by_col["zip_code"].detector.contains("profiler.us_zip"));
    assert!(
        !by_col.contains_key("created_at"),
        "system audit timestamp `created_at` must not be falsely flagged as DOB"
    );

    // Zero canaries leaked in classifier suggestions / rationales (Display + Debug)!
    for suggestion in &suggestions {
        scanner
            .assert_clean_text("suggestion.display", &format!("{suggestion}"))
            .expect("classifier Display must never leak canaries");
        scanner
            .assert_clean_text("suggestion.debug", &format!("{suggestion:?}"))
            .expect("classifier Debug must never leak canaries");
    }

    // 5. Build steward-approved classifications map from classifier output.
    let mut patient_classifications: BTreeMap<String, ClassificationLabel> = discovered_patients
        .columns
        .iter()
        .map(|col| {
            let label = by_col
                .get(col.name.as_str())
                .map_or(ClassificationLabel::Public, |s| s.suggested_label);
            (col.name.clone(), label)
        })
        .collect();
    patient_classifications.insert("created_at".to_owned(), ClassificationLabel::PhiQuasi);

    let encounter_classifications: BTreeMap<String, ClassificationLabel> = BTreeMap::from([
        ("encounter_id".to_owned(), ClassificationLabel::Public),
        ("patient_id".to_owned(), ClassificationLabel::PhiDirect),
        ("member_id".to_owned(), ClassificationLabel::PhiDirect),
        ("encounter_date".to_owned(), ClassificationLabel::PhiQuasi),
        ("visit_type".to_owned(), ClassificationLabel::Public),
    ]);

    // 6. Verify lower-env governance guards fail identically on source-postgres catalog!
    let draft_policy = PolicySpec {
        subsetting: None,
        id: "pg-lower-env".to_owned(),
        version: 1,
        state: PolicyState::Draft,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            where_filter: None,
            mode: unbak_policy::TableMode::DeIdentify,
            table: patients_meta.id.clone(),
            columns: vec![ColumnPolicy::new("zip_code", ColumnRule::Keep)],
            row_rules: vec![],
            entity_binding: None,
            extra_entity_keys: BTreeMap::new(),
            incremental: None,
        }],
        virtual_foreign_keys: Vec::new(),
    };
    assert!(matches!(
        PolicyCompiler::compile(&draft_policy, discovered_patients, &patient_classifications),
        Err(PolicyError::PolicyNotApproved { .. })
    ));

    let unsafe_keep_policy = PolicySpec {
        subsetting: None,
        id: "pg-lower-env".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            where_filter: None,
            mode: unbak_policy::TableMode::DeIdentify,
            table: patients_meta.id.clone(),
            columns: vec![ColumnPolicy::new("ssn", ColumnRule::Keep)],
            row_rules: vec![],
            entity_binding: None,
            extra_entity_keys: BTreeMap::new(),
            incremental: None,
        }],
        virtual_foreign_keys: Vec::new(),
    };
    assert!(matches!(
        PolicyCompiler::compile(
            &unsafe_keep_policy,
            discovered_patients,
            &patient_classifications
        ),
        Err(PolicyError::LowerEnvKeepForbidden { .. })
    ));

    // 7. Compile approved LowerEnv de-id policy covering both `public.patients` and
    //    `public.encounters` (all 4 de-id techniques + entity bindings for patient & member!).
    let approved_policy = PolicySpec {
        subsetting: None,
        id: "pg-lower-env-safe-harbor".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![
            TablePolicy {
                where_filter: None,
                mode: unbak_policy::TableMode::DeIdentify,
                table: patients_meta.id.clone(),
                columns: vec![
                    ColumnPolicy::new(
                        "patient_id",
                        ColumnRule::Tokenize {
                            key_ref: "tok-pg-lowerenv-2026".to_owned(),
                            format_preserving: false,
                        },
                    )
                    .with_entity(EntityType::Patient),
                    ColumnPolicy::new(
                        "member_id",
                        ColumnRule::Tokenize {
                            key_ref: "tok-pg-lowerenv-2026".to_owned(),
                            format_preserving: false,
                        },
                    )
                    .with_entity(EntityType::Member),
                    ColumnPolicy::new(
                        "first_name",
                        ColumnRule::Fake {
                            key_ref: "fake-pg-lowerenv-2026".to_owned(),
                            kind: FakeKind::FirstName,
                            link_group: None,
                            consistent_with: None,
                            email_domain: None,
                        },
                    ),
                    ColumnPolicy::new(
                        "last_name",
                        ColumnRule::Fake {
                            key_ref: "fake-pg-lowerenv-2026".to_owned(),
                            kind: FakeKind::LastName,
                            link_group: None,
                            consistent_with: None,
                            email_domain: None,
                        },
                    ),
                    ColumnPolicy::new(
                        "dob",
                        ColumnRule::DateShift {
                            key_ref: "shift-pg-lowerenv-2026".to_owned(),
                            max_days: 180,
                            entity_type: Some(EntityType::Patient),
                            generalize_over_89: true,
                            consistent_with: None,
                        },
                    ),
                    ColumnPolicy::new(
                        "ssn",
                        ColumnRule::Tokenize {
                            key_ref: "tok-pg-lowerenv-2026".to_owned(),
                            format_preserving: true,
                        },
                    ),
                    ColumnPolicy::new(
                        "mrn",
                        ColumnRule::Fake {
                            key_ref: "fake-pg-lowerenv-2026".to_owned(),
                            kind: FakeKind::Mrn,
                            link_group: None,
                            consistent_with: None,
                            email_domain: None,
                        },
                    ),
                    ColumnPolicy::new(
                        "email",
                        ColumnRule::Fake {
                            key_ref: "fake-pg-lowerenv-2026".to_owned(),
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
                    ColumnPolicy::new(
                        "created_at",
                        ColumnRule::DateShift {
                            key_ref: "shift-pg-lowerenv-2026".to_owned(),
                            max_days: 180,
                            entity_type: Some(EntityType::Patient),
                            generalize_over_89: false,
                            consistent_with: None,
                        },
                    ),
                ],
                row_rules: vec![],
                entity_binding: Some(EntityBinding {
                    table: patients_meta.id.clone(),
                    primary_entity: EntityType::Patient,
                    key_column: "patient_id".to_owned(),
                    link_entity: None,
                }),
                extra_entity_keys: BTreeMap::from([(EntityType::Member, "member_id".to_owned())]),
                incremental: None,
            },
            TablePolicy {
                where_filter: None,
                mode: unbak_policy::TableMode::DeIdentify,
                table: encounters_meta.id.clone(),
                columns: vec![
                    ColumnPolicy::new("encounter_id", ColumnRule::Keep),
                    ColumnPolicy::new(
                        "patient_id",
                        ColumnRule::Tokenize {
                            key_ref: "tok-pg-lowerenv-2026".to_owned(),
                            format_preserving: false,
                        },
                    )
                    .with_entity(EntityType::Patient),
                    ColumnPolicy::new(
                        "member_id",
                        ColumnRule::Tokenize {
                            key_ref: "tok-pg-lowerenv-2026".to_owned(),
                            format_preserving: false,
                        },
                    )
                    .with_entity(EntityType::Member),
                    ColumnPolicy::new(
                        "encounter_date",
                        ColumnRule::DateShift {
                            key_ref: "shift-pg-lowerenv-2026".to_owned(),
                            max_days: 180,
                            entity_type: Some(EntityType::Patient),
                            generalize_over_89: false,
                            consistent_with: None,
                        },
                    ),
                    ColumnPolicy::new("visit_type", ColumnRule::Keep),
                ],
                row_rules: vec![],
                entity_binding: Some(EntityBinding {
                    table: encounters_meta.id.clone(),
                    primary_entity: EntityType::Patient,
                    key_column: "patient_id".to_owned(),
                    link_entity: None,
                }),
                extra_entity_keys: BTreeMap::from([(EntityType::Member, "member_id".to_owned())]),
                incremental: None,
            },
        ],
        virtual_foreign_keys: Vec::new(),
    };

    let compiled_patients = PolicyCompiler::compile(
        &approved_policy,
        discovered_patients,
        &patient_classifications,
    )
    .expect("compile patients policy");
    let compiled_encounters = PolicyCompiler::compile(
        &approved_policy,
        discovered_encounters,
        &encounter_classifications,
    )
    .expect("compile encounters policy");

    // Verify deny-by-default: dropped `notes` is NOT in `selection.projection`!
    assert!(!compiled_patients.selection.projection.contains("notes"));

    let key_provider = test_key_provider().await;
    let patient_deid = DeidTransform::from_plan(compiled_patients.clone(), key_provider.as_ref())
        .await
        .expect("patient deid transform");
    let encounter_deid =
        DeidTransform::from_plan(compiled_encounters.clone(), key_provider.as_ref())
            .await
            .expect("encounter deid transform");

    // 8. Plan and stream all partitions from PostgresSource -> DeidTransform.
    let patient_plan = source
        .plan(&ctx, &compiled_patients.selection)
        .await
        .expect("plan patients");
    assert_eq!(patient_plan.mode, ReadMode::Selective);
    assert_eq!(patient_plan.partitions.len(), 4);

    let mut deid_patient_batches = Vec::new();
    for part in &patient_plan.partitions {
        let batches: Vec<RecordBatch> = source
            .read(&ctx, part)
            .await
            .expect("read patient partition")
            .try_collect()
            .await
            .expect("collect patient partition");
        for batch in batches {
            deid_patient_batches.push(patient_deid.apply(batch).expect("deid patients"));
        }
    }

    let encounter_plan = source
        .plan(&ctx, &compiled_encounters.selection)
        .await
        .expect("plan encounters");
    let mut deid_encounter_batches = Vec::new();
    for part in &encounter_plan.partitions {
        let batches: Vec<RecordBatch> = source
            .read(&ctx, part)
            .await
            .expect("read encounter partition")
            .try_collect()
            .await
            .expect("collect encounter partition");
        for batch in batches {
            deid_encounter_batches.push(encounter_deid.apply(batch).expect("deid encounters"));
        }
    }

    let deid_patients = concat_batches(&deid_patient_batches[0].schema(), &deid_patient_batches)
        .expect("concat deid patients");
    let deid_encounters =
        concat_batches(&deid_encounter_batches[0].schema(), &deid_encounter_batches)
            .expect("concat deid encounters");
    assert_eq!(deid_patients.num_rows(), 50);
    assert_eq!(deid_encounters.num_rows(), 50);

    // 9. ZERO of 25 planted canaries survive in Arrow batches OR serialized Arrow IPC stream!
    scanner
        .assert_clean_batch(&deid_patients)
        .expect("0 canaries must survive in deid patients batch");
    scanner
        .assert_clean_batch(&deid_encounters)
        .expect("0 canaries must survive in deid encounters batch");
    let ipc_bytes = batch_to_ipc_stream(&deid_patients).expect("ipc serialize");
    scanner
        .assert_clean_bytes("deid_patients_ipc", &ipc_bytes)
        .expect("0 canaries must survive in serialized Arrow IPC stream");

    // 10. Verify `patient_id` and `member_id` FK joins hold 100% between de-identified tables!
    let pat_tok_pids = deid_patients
        .column(deid_patients.schema().index_of("patient_id").unwrap())
        .as_any()
        .downcast_ref::<Int32Array>()
        .expect("tokenized patient_id");
    let pat_tok_mids = deid_patients
        .column(deid_patients.schema().index_of("member_id").unwrap())
        .as_any()
        .downcast_ref::<Int32Array>()
        .expect("tokenized member_id");

    let enc_tok_pids = deid_encounters
        .column(deid_encounters.schema().index_of("patient_id").unwrap())
        .as_any()
        .downcast_ref::<Int32Array>()
        .expect("enc tokenized patient_id");
    let enc_tok_mids = deid_encounters
        .column(deid_encounters.schema().index_of("member_id").unwrap())
        .as_any()
        .downcast_ref::<Int32Array>()
        .expect("enc tokenized member_id");

    let raw_pids = raw_patients
        .column(0)
        .as_any()
        .downcast_ref::<Int32Array>()
        .unwrap();

    for row in 0..50 {
        assert_eq!(
            pat_tok_pids.value(row),
            enc_tok_pids.value(row),
            "patient_id FK join broke at row {row}"
        );
        assert_eq!(
            pat_tok_mids.value(row),
            enc_tok_mids.value(row),
            "member_id FK join broke at row {row}"
        );
        // Tokenization replaces raw IDs and domain-separates patient vs member.
        assert_ne!(pat_tok_pids.value(row), raw_pids.value(row));
        assert_ne!(pat_tok_pids.value(row), pat_tok_mids.value(row));
    }

    // 11. Verify per-entity date intervals hold exactly across dob, created_at, and encounter_date!
    let raw_dobs = raw_patients
        .column(4)
        .as_any()
        .downcast_ref::<Date32Array>()
        .unwrap();
    let raw_created = raw_patients
        .column(10)
        .as_any()
        .downcast_ref::<TimestampMicrosecondArray>()
        .unwrap();
    let raw_enc_dates = raw_encounters
        .column(3)
        .as_any()
        .downcast_ref::<Date32Array>()
        .unwrap();

    let deid_dobs = deid_patients
        .column(deid_patients.schema().index_of("dob").unwrap())
        .as_any()
        .downcast_ref::<Date32Array>()
        .unwrap();
    let deid_created = deid_patients
        .column(deid_patients.schema().index_of("created_at").unwrap())
        .as_any()
        .downcast_ref::<TimestampMicrosecondArray>()
        .unwrap();
    let deid_enc_dates = deid_encounters
        .column(deid_encounters.schema().index_of("encounter_date").unwrap())
        .as_any()
        .downcast_ref::<Date32Array>()
        .unwrap();

    let mut verified_interval_rows = 0usize;
    for row in 0..50 {
        let raw_dob = raw_dobs.value(row);
        if is_age_over_89(raw_dob, DEFAULT_REFERENCE_DATE_DAYS) {
            // Safe Harbor DOB > 89 top-coding applies to DOB only; created_at and encounter_date
            // still share the exact same entity day shift.
            let enc_shift = deid_enc_dates.value(row) - raw_enc_dates.value(row);
            let ts_shift_us = deid_created.value(row) - raw_created.value(row);
            assert_eq!(ts_shift_us, i64::from(enc_shift) * MICROS_PER_DAY);
            continue;
        }
        // For every age <= 89 patient, exact intervals are preserved identically!
        assert_eq!(
            deid_enc_dates.value(row) - deid_dobs.value(row),
            raw_enc_dates.value(row) - raw_dob,
            "encounter_date - dob interval changed at row {row}"
        );
        let dob_shift = deid_dobs.value(row) - raw_dob;
        assert_ne!(dob_shift, 0);
        assert_eq!(
            deid_created.value(row) - raw_created.value(row),
            i64::from(dob_shift) * MICROS_PER_DAY,
            "created_at - dob interval changed at row {row}"
        );
        verified_interval_rows += 1;
    }
    assert!(verified_interval_rows > 0);
    assert_eq!(ctx.budget().stats().in_use, 0);
}

#[tokio::test]
async fn projection_pushdown_emits_only_projected_columns_in_exact_order() {
    let mapper = PostgresTypeMapper;
    let patients_meta = patients_table_meta(&mapper);
    let raw_patients = SyntheticPatientBatch::new(50)
        .with_seed(42)
        .with_canaries(true)
        .build()
        .expect("synthetic patients");
    let pgcopy = encode_copy_binary_batch(&raw_patients).expect("encode pgcopy");

    let mut backend = InMemoryPostgresBackend::new();
    backend
        .add_table_pgcopy(patients_meta.clone(), pgcopy)
        .expect("add pgcopy");
    let backend = Arc::new(backend);
    let source = PostgresSource::new(Arc::clone(&backend) as Arc<dyn PostgresBackend>);

    let ctx = test_ctx("projection-pushdown");
    // Request strictly 3 non-canary columns in reversed/custom order.
    let sel = Selection::new(
        patients_meta.id.clone(),
        Projection::new(vec![
            "zip_code".to_owned(),
            "patient_id".to_owned(),
            "dob".to_owned(),
        ])
        .expect("projection"),
    );

    let plan = source.plan(&ctx, &sel).await.expect("plan");
    let mut all_batches = Vec::new();
    for part in &plan.partitions {
        let batches: Vec<RecordBatch> = source
            .read(&ctx, part)
            .await
            .expect("read")
            .try_collect()
            .await
            .expect("collect");
        for b in batches {
            let schema = b.schema();
            let names: Vec<&str> = schema.fields().iter().map(|f| f.name().as_str()).collect();
            assert_eq!(names, vec!["zip_code", "patient_id", "dob"]);
            all_batches.push(b);
        }
    }

    let total_rows: usize = all_batches.iter().map(RecordBatch::num_rows).sum();
    assert_eq!(total_rows, 50);

    // Every executed COPY SQL statement selected strictly the 3 projected columns and NEVER touched
    // unselected PHI columns (`ssn`, `first_name`, `last_name`, `mrn`, `email`, `notes`).
    let queries = backend.executed_queries();
    assert!(!queries.is_empty());
    for sql in &queries {
        assert!(
            sql.starts_with(
                "COPY (SELECT \"zip_code\", \"patient_id\", \"dob\" FROM \"public\".\"patients\""
            ),
            "unexpected SQL: {sql}"
        );
        for forbidden in [
            "\"ssn\"",
            "\"first_name\"",
            "\"last_name\"",
            "\"mrn\"",
            "\"email\"",
            "\"notes\"",
        ] {
            assert!(
                !sql.contains(forbidden),
                "unselected column {forbidden} leaked into SQL"
            );
        }
    }

    // Zero canaries were even read or materialized.
    let scanner = CanaryScanner::load_p0().expect("scanner");
    scanner
        .assert_clean_batches(&all_batches)
        .expect("projected non-PHI columns must contain 0 canaries");
}

#[tokio::test]
async fn multi_partition_key_range_reads_union_cleanly_and_rereads_are_byte_identical() {
    let mapper = PostgresTypeMapper;
    let patients_meta = patients_table_meta(&mapper);
    let raw_patients = SyntheticPatientBatch::new(50)
        .with_seed(99)
        .with_canaries(true)
        .build()
        .expect("synthetic patients");
    let pgcopy = encode_copy_binary_batch(&raw_patients).expect("encode pgcopy");

    let mut backend = InMemoryPostgresBackend::new();
    backend
        .add_table_pgcopy(patients_meta.clone(), pgcopy)
        .expect("add pgcopy");
    let source = PostgresSource::new(Arc::new(backend)).with_config(PostgresConfig {
        target_partitions: 5,
        ..PostgresConfig::default()
    });

    let ctx = test_ctx("multi-partition-union");
    let all_cols: Vec<String> = patients_meta
        .columns
        .iter()
        .map(|c| c.name.clone())
        .collect();
    let sel = Selection::new(
        patients_meta.id.clone(),
        Projection::new(all_cols).expect("proj"),
    );

    let plan1 = source.plan(&ctx, &sel).await.expect("plan1");
    let plan2 = source.plan(&ctx, &sel).await.expect("plan2");
    assert_eq!(
        plan1, plan2,
        "repeated plans must produce identical PartitionIds"
    );
    assert_eq!(plan1.mode, ReadMode::Selective);
    assert_eq!(plan1.partitions.len(), 5);

    // Every partition has a distinct deterministic SHA-256 PartitionId and contiguous Range bounds.
    let unique_ids: BTreeSet<_> = plan1.partitions.iter().map(|p| p.id).collect();
    assert_eq!(unique_ids.len(), 5);
    let mut prev_end = 1_u64;
    for (idx, part) in plan1.partitions.iter().enumerate() {
        assert!(
            matches!(part.spec, PartitionSpec::Range { .. }),
            "expected PartitionSpec::Range"
        );
        if let PartitionSpec::Range {
            ordinal,
            start_offset,
            end_offset,
        } = part.spec
        {
            assert_eq!(ordinal, u64::try_from(idx).unwrap());
            assert_eq!(start_offset, prev_end);
            assert!(end_offset > start_offset);
            prev_end = end_offset;
        }
    }
    assert_eq!(prev_end, 51);

    let mut union_batches = Vec::new();
    for part in &plan1.partitions {
        // Read each partition TWICE and assert byte-identical Arrow IPC output (ADR 0010).
        let run_a: Vec<RecordBatch> = source
            .read(&ctx, part)
            .await
            .expect("read A")
            .try_collect()
            .await
            .expect("collect A");
        let run_b: Vec<RecordBatch> = source
            .read(&ctx, part)
            .await
            .expect("read B")
            .try_collect()
            .await
            .expect("collect B");
        assert_eq!(run_a.len(), run_b.len());
        for (a, b) in run_a.iter().zip(run_b.iter()) {
            assert_eq!(
                batch_to_ipc_stream(a).expect("ipc A"),
                batch_to_ipc_stream(b).expect("ipc B"),
                "re-reading partition {} must be byte-identical",
                part.id
            );
        }
        union_batches.extend(run_a);
    }

    let combined = concat_batches(&raw_patients.schema(), &union_batches).expect("concat");
    assert_eq!(combined.num_rows(), 50);

    // Byte-exact comparison against original 50 synthetic rows!
    compare_batches(&raw_patients, &combined).expect("partition union must match cell-for-cell");
    assert_eq!(ctx.budget().stats().in_use, 0);
}

#[tokio::test]
async fn predicate_pushdown_enforces_exclude_when_and_direct_filters_at_sql_layer() {
    let mapper = PostgresTypeMapper;
    let patients_meta = patients_table_meta(&mapper);
    let raw_patients = SyntheticPatientBatch::new(50)
        .with_seed(42)
        .with_canaries(true)
        .build()
        .expect("synthetic patients");
    let pgcopy = encode_copy_binary_batch(&raw_patients).expect("encode pgcopy");

    let mut backend = InMemoryPostgresBackend::new();
    backend
        .add_table_pgcopy(patients_meta.clone(), pgcopy)
        .expect("add pgcopy");
    let backend = Arc::new(backend);
    let source = PostgresSource::new(Arc::clone(&backend) as Arc<dyn PostgresBackend>);
    let ctx = test_ctx("predicate-pushdown");

    // 1. PolicyCompiler ExcludeWhen rule excluding the 5 planted canary rows (`patient_id <= 5`).
    let classifications = BTreeMap::from([
        ("patient_id".to_owned(), ClassificationLabel::Public),
        ("first_name".to_owned(), ClassificationLabel::Public),
    ]);
    let policy = PolicySpec {
        subsetting: None,
        id: "exclude-canaries".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::ProdAnalytics,
        tables: vec![TablePolicy {
            where_filter: None,
            mode: unbak_policy::TableMode::DeIdentify,
            table: patients_meta.id.clone(),
            columns: vec![
                ColumnPolicy::new("patient_id", ColumnRule::Keep),
                ColumnPolicy::new("first_name", ColumnRule::Keep),
            ],
            row_rules: vec![RowRule::ExcludeWhen(
                RowPredicate::parse("patient_id <= 5").expect("parse predicate"),
            )],
            entity_binding: None,
            extra_entity_keys: BTreeMap::new(),
            incremental: None,
        }],
        virtual_foreign_keys: Vec::new(),
    };
    let compiled =
        PolicyCompiler::compile(&policy, &patients_meta, &classifications).expect("compile");

    let plan = source.plan(&ctx, &compiled.selection).await.expect("plan");
    let mut batches = Vec::new();
    for part in &plan.partitions {
        let part_batches: Vec<RecordBatch> = source
            .read(&ctx, part)
            .await
            .expect("read")
            .try_collect()
            .await
            .expect("collect");
        batches.extend(part_batches);
    }

    let total_rows: usize = batches.iter().map(RecordBatch::num_rows).sum();
    assert_eq!(
        total_rows, 45,
        "rows 1..=5 must be excluded by SQL pushdown"
    );

    let scanner = CanaryScanner::load_p0().expect("scanner");
    scanner
        .assert_clean_batches(&batches)
        .expect("excluded canary rows must never be returned");

    let queries = backend.executed_queries();
    assert!(
        queries
            .iter()
            .all(|q| q.contains("NOT COALESCE((\"patient_id\" <= 5), FALSE)")),
        "expected SQL pushdown of ExcludeWhen predicate in all partition queries: {queries:?}"
    );
}

#[tokio::test]
async fn all_postgres_native_types_round_trip_through_source_postgres() {
    let mapper = PostgresTypeMapper;
    let meta = TableMeta {
        id: TableId::new("public", "pg_type_matrix"),
        columns: vec![
            pg_column(&mapper, 0, "id", "int4", false, true),
            pg_column(&mapper, 1, "flag", "bool", true, false),
            pg_column(&mapper, 2, "small_n", "int2", true, false),
            pg_column(&mapper, 3, "big_n", "int8", true, false),
            pg_column(&mapper, 4, "f4", "float4", true, false),
            pg_column(&mapper, 5, "f8", "double precision", true, false),
            pg_column(&mapper, 6, "num_std", "numeric(18, 4)", true, false),
            pg_column(&mapper, 7, "num_wide", "numeric(38, 10)", true, false),
            pg_column(&mapper, 8, "txt", "text", true, false),
            pg_column(&mapper, 9, "vc", "varchar(64)", true, false),
            pg_column(&mapper, 10, "bp", "bpchar", true, false),
            pg_column(&mapper, 11, "raw_bytes", "bytea", true, false),
            pg_column(&mapper, 12, "uid", "uuid", true, false),
            pg_column(&mapper, 13, "dt", "date", true, false),
            pg_column(&mapper, 14, "tm", "time", true, false),
            pg_column(&mapper, 15, "ts", "timestamp", true, false),
            pg_column(&mapper, 16, "tstz", "timestamptz", true, false),
        ],
        primary_key: vec!["id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: Some(3),
        estimated_bytes: Some(1024),
    };

    let schema = meta.to_arrow_schema().expect("schema");
    let mut uuid_builder = FixedSizeBinaryBuilder::new(16);
    uuid_builder
        .append_value([
            0x55, 0x0E, 0x84, 0x00, 0xE2, 0x9B, 0x41, 0xD4, 0xA7, 0x16, 0x44, 0x66, 0x55, 0x44,
            0x00, 0x00,
        ])
        .unwrap();
    uuid_builder.append_null();
    uuid_builder.append_value([0xFF; 16]).unwrap();

    let batch = RecordBatch::try_new(
        Arc::clone(&schema),
        vec![
            Arc::new(Int32Array::from(vec![1, 2, 3])),
            Arc::new(BooleanArray::from(vec![Some(true), None, Some(false)])),
            Arc::new(Int16Array::from(vec![Some(i16::MIN), None, Some(i16::MAX)])),
            Arc::new(Int64Array::from(vec![Some(i64::MIN), None, Some(i64::MAX)])),
            Arc::new(Float32Array::from(vec![
                Some(-1.5_f32),
                None,
                Some(2.75_f32),
            ])),
            Arc::new(Float64Array::from(vec![
                Some(123_456.789_012_5_f64),
                None,
                Some(-0.000_125_f64),
            ])),
            Arc::new(
                Decimal128Array::from(vec![Some(123_456_789_012_i128), None, Some(-50_i128)])
                    .with_precision_and_scale(18, 4)
                    .unwrap(),
            ),
            Arc::new(
                Decimal128Array::from(vec![
                    Some(98_765_432_109_876_543_210_123_456_789_i128),
                    None,
                    Some(0_i128),
                ])
                .with_precision_and_scale(38, 10)
                .unwrap(),
            ),
            Arc::new(StringArray::from(vec![
                Some("alpha"),
                None,
                Some("gamma-λ"),
            ])),
            Arc::new(StringArray::from(vec![Some("v1"), None, Some("")])),
            Arc::new(StringArray::from(vec![Some("CA"), None, Some("NY")])),
            Arc::new(arrow_array::BinaryArray::from_opt_vec(vec![
                Some(b"\x00\x01\x02\xFF"),
                None,
                Some(b""),
            ])),
            Arc::new(uuid_builder.finish()),
            Arc::new(Date32Array::from(vec![
                Some(-365), // 1969-01-01 (pre-Unix epoch!)
                None,
                Some(PG_EPOCH_UNIX_DAYS), // 2000-01-01 (PostgreSQL epoch)
            ])),
            Arc::new(Time64NanosecondArray::from(vec![
                Some(0),
                None,
                Some(86_399_999_999_000), // 23:59:59.999999
            ])),
            Arc::new(TimestampMicrosecondArray::from(vec![
                Some(0), // 1970-01-01T00:00:00
                None,
                Some(PG_EPOCH_UNIX_MICROS + 987_654_321), // post-2000
            ])),
            Arc::new(TimestampMicrosecondArray::from(vec![
                Some(PG_EPOCH_UNIX_MICROS - 1_000_000), // 1999-12-31T23:59:59Z
                None,
                Some(PG_EPOCH_UNIX_MICROS + 500_000_000),
            ])),
        ],
    )
    .expect("type matrix batch");

    let mut backend = InMemoryPostgresBackend::new();
    backend
        .add_table_batches(meta.clone(), std::slice::from_ref(&batch))
        .expect("add matrix");
    let source = PostgresSource::new(Arc::new(backend)).with_config(PostgresConfig {
        target_partitions: 2,
        ..PostgresConfig::default()
    });

    let ctx = test_ctx("type-matrix");
    let sel = Selection::new(
        meta.id.clone(),
        Projection::new(meta.columns.iter().map(|c| c.name.clone()).collect()).expect("proj"),
    );
    let plan = source.plan(&ctx, &sel).await.expect("plan");
    let mut out = Vec::new();
    for part in &plan.partitions {
        let part_batches: Vec<RecordBatch> = source
            .read(&ctx, part)
            .await
            .expect("read")
            .try_collect()
            .await
            .expect("collect");
        out.extend(part_batches);
    }

    let combined = concat_batches(&schema, &out).expect("concat");
    compare_batches(&batch, &combined).expect("type matrix must match cell-for-cell");
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(128))]

    #[test]
    fn pg_numeric_wire_codec_round_trips_arbitrary_decimals(
        raw in -999_999_999_999_999_999_i128..=999_999_999_999_999_999_i128,
        scale in 0_i8..=18_i8,
    ) {
        let encoded = encode_pg_numeric(raw, scale).expect("encode numeric");
        let decoded = decode_pg_numeric(&encoded, 38, scale, 0, 0, "num", 0).expect("decode numeric");
        prop_assert_eq!(decoded, raw);
    }

    #[test]
    fn pgcopy_dates_and_timestamps_round_trip_across_epochs(
        unix_days in -50_000_i32..100_000_i32,
        unix_micros in -1_000_000_000_000_000_i64..3_000_000_000_000_000_i64,
        time_micros in 0_i64..=86_400_000_000_i64,
    ) {
        let fields = vec![
            LogicalType::Date32.to_arrow_field("d", false).unwrap(),
            LogicalType::TimestampMicrosecond.to_arrow_field("ts", false).unwrap(),
            LogicalType::Time64Nanosecond.to_arrow_field("t", false).unwrap(),
        ];
        let schema = Arc::new(arrow_schema::Schema::new(fields));
        let batch = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![
                Arc::new(Date32Array::from(vec![unix_days])),
                Arc::new(TimestampMicrosecondArray::from(vec![unix_micros])),
                Arc::new(Time64NanosecondArray::from(vec![time_micros * 1_000])),
            ],
        )
        .unwrap();

        let encoded = encode_copy_binary_batch(&batch).expect("encode");
        let decoded = decode_copy_binary(
            &encoded,
            &schema,
            CopyBinaryConfig::default(),
            &CancellationToken::new(),
        )
        .expect("decode");
        prop_assert_eq!(decoded.len(), 1);
        prop_assert_eq!(&decoded[0], &batch);
    }
}
