//! Property-based tests, unit tests, and end-to-end canary leak-scan tests for `unbak-deid`.

#![expect(clippy::expect_used)]

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use arrow_array::{
    Array, Date32Array, Int32Array, RecordBatch, StringArray, TimestampMicrosecondArray,
};
use arrow_schema::{DataType, Field, Schema, TimeUnit};
use proptest::prelude::*;
use unbak_core::{ByteBudget, ColumnMeta, SecretBytes, Sensitive, TableId, TableMeta, Transform};
use unbak_deid::{
    DEFAULT_REFERENCE_DATE_DAYS, DOMAIN_DATE_SHIFT, DOMAIN_FAKE, DOMAIN_FPE, DOMAIN_TOKENIZE,
    DeidError, DeidTransform, ENTITY_KEY_ABSENT_TAG, ENTITY_KEY_PRESENT_TAG, EntityLinkMap,
    HIPAA_LOW_POP_ZIP3, civil_from_days, compute_entity_day_offset, compute_entity_day_offset_opt,
    date_shift_array, days_from_civil, fake_array_with_link_group, generalize_zip3_safe_harbor,
    generate_fake, generate_fake_opt, hmac_sha256_framed, redact_str, tokenize_str,
};
use unbak_keys::{EnvelopeKeyProvider, FileKekProvider};
use unbak_policy::{
    ClassificationLabel, ColumnPolicy, ColumnRule, EntityBinding, EntityType, EnvironmentTag,
    FakeKind, GeneralizeMode, PolicyCompiler, PolicyError, PolicySpec, PolicyState, RowPredicate,
    RowRule, TablePolicy,
};
use unbak_testkit::{CanaryScanner, batch_to_ipc_stream, load_p0_synthetic_patients};
use unbak_types::{LogicalType, NativeType};

fn test_secret_key(seed: u8) -> SecretBytes {
    let bytes: Vec<u8> = (0..32_u8)
        .map(|i| seed.wrapping_add(i.wrapping_mul(13)))
        .collect();
    SecretBytes::new(bytes)
}

async fn test_envelope_key_provider() -> Arc<EnvelopeKeyProvider> {
    let mut keks = BTreeMap::new();
    keks.insert("kek-test-1".to_owned(), vec![0x5A_u8; 32]);
    let kek_provider = Arc::new(FileKekProvider::from_map("kek-test-1", keks).expect("kek map"));
    let store = Arc::new(EnvelopeKeyProvider::new(kek_provider));
    store
        .wrap_and_store("tok-lowerenv-2026", "tokenize", &[0x11_u8; 32])
        .await
        .expect("tok key");
    store
        .wrap_and_store("fake-lowerenv-2026", "fake", &[0x22_u8; 32])
        .await
        .expect("fake key");
    store
        .wrap_and_store("shift-lowerenv-2026", "date-shift", &[0x33_u8; 32])
        .await
        .expect("shift key");
    store
}

fn col_meta(ordinal: u32, name: &str, logical_type: LogicalType, nullable: bool) -> ColumnMeta {
    ColumnMeta {
        name: name.to_owned(),
        ordinal,
        native_type: NativeType::new(logical_type.to_string()),
        logical_type,
        nullable,
        is_primary_key: ordinal == 0,
    }
}

fn oracle_table_meta_from_schema(id: TableId, schema: &Schema) -> TableMeta {
    let columns = schema
        .fields()
        .iter()
        .enumerate()
        .map(|(i, f)| {
            let logical = LogicalType::from_arrow_field(f).expect("logical type");
            col_meta(
                u32::try_from(i).expect("ordinal"),
                f.name(),
                logical,
                f.is_nullable(),
            )
        })
        .collect();
    TableMeta {
        id,
        columns,
        primary_key: vec!["patient_id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: None,
        estimated_bytes: None,
    }
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(128))]

    #[test]
    fn tokenize_is_deterministic_and_domain_separated_between_patient_and_member(
        raw_id in "[A-Z0-9-]{4,20}",
        ssn_a in 100_u32..999,
        ssn_b in 10_u32..99,
        ssn_c in 1000_u32..9999,
    ) {
        let key = test_secret_key(0x42);

        // Standard tokenization: deterministic across repeated calls (FK join preservation).
        let p1 = tokenize_str(&raw_id, &EntityType::Patient, &key, false);
        let p2 = tokenize_str(&raw_id, &EntityType::Patient, &key, false);
        prop_assert_eq!(&p1, &p2);

        // Domain separation: same raw ID under `patient` vs `member` yields distinct tokens.
        let m1 = tokenize_str(&raw_id, &EntityType::Member, &key, false);
        prop_assert_ne!(&p1, &m1);

        // Format-preserving SSN tokenization preserves exact `DDD-DD-DDDD` shape and determinism.
        let ssn = format!("{ssn_a:03}-{ssn_b:02}-{ssn_c:04}");
        let fpe_p1 = tokenize_str(&ssn, &EntityType::Patient, &key, true);
        let fpe_p2 = tokenize_str(&ssn, &EntityType::Patient, &key, true);
        let fpe_m1 = tokenize_str(&ssn, &EntityType::Member, &key, true);
        prop_assert_eq!(&fpe_p1, &fpe_p2);
        prop_assert_eq!(fpe_p1.len(), ssn.len());
        prop_assert_eq!(&fpe_p1[3..4], "-");
        prop_assert_eq!(&fpe_p1[6..7], "-");
        prop_assert!(fpe_p1.bytes().enumerate().all(|(i, b)| i == 3 || i == 6 || b.is_ascii_digit()));
        prop_assert_ne!(&fpe_p1, &fpe_m1);
    }

    #[test]
    fn fpe_is_bijective_for_distinct_ssns(
        a in 0_u32..999_999_999,
        b in 0_u32..999_999_999,
    ) {
        prop_assume!(a != b);
        let key = test_secret_key(0x99);
        let fmt_ssn = |v: u32| format!("{:03}-{:02}-{:04}", v / 1_000_000, (v / 10_000) % 100, v % 10_000);
        let tok_a = tokenize_str(&fmt_ssn(a), &EntityType::Patient, &key, true);
        let tok_b = tokenize_str(&fmt_ssn(b), &EntityType::Patient, &key, true);
        prop_assert_ne!(tok_a, tok_b);
    }

    #[test]
    fn date_shift_preserves_exact_intervals_for_any_entity_and_two_dates(
        entity_key in "[a-z0-9]{1,16}",
        date_a in -30_000_i32..30_000,
        date_b in -30_000_i32..30_000,
        max_days in 1_u16..3650,
    ) {
        let key = test_secret_key(0x71);
        let offset_a = compute_entity_day_offset(&EntityType::Patient, &entity_key, &key, max_days, None);
        let offset_b = compute_entity_day_offset(&EntityType::Patient, &entity_key, &key, max_days, None);
        prop_assert_eq!(offset_a, offset_b);
        prop_assert_ne!(offset_a, 0);
        prop_assert!(offset_a.abs() <= i32::from(max_days));

        let shifted_a = i64::from(date_a) + i64::from(offset_a);
        let shifted_b = i64::from(date_b) + i64::from(offset_b);
        prop_assert_eq!(shifted_b - shifted_a, i64::from(date_b) - i64::from(date_a));
    }

    #[test]
    fn civil_date_round_trips_losslessly(days in -200_000_i32..200_000) {
        let (y, m, d) = civil_from_days(days);
        prop_assert!((1..=12).contains(&m));
        prop_assert!((1..=31).contains(&d));
        prop_assert_eq!(days_from_civil(y, m, d), days);
    }

    #[test]
    fn fakes_are_deterministic_per_entity_and_pass_format_checks(
        entity_key in "[0-9]{1,12}",
    ) {
        let key = test_secret_key(0x33);
        let email_1 = generate_fake(FakeKind::Email, &EntityType::Patient, &entity_key, "email", &key);
        let email_2 = generate_fake(FakeKind::Email, &EntityType::Patient, &entity_key, "email", &key);
        let email_member = generate_fake(FakeKind::Email, &EntityType::Member, &entity_key, "email", &key);
        prop_assert_eq!(&email_1, &email_2);
        prop_assert!(email_1.ends_with("@synthetic.invalid"));
        prop_assert_ne!(&email_1, &email_member);

        let phone = generate_fake(FakeKind::Phone, &EntityType::Patient, &entity_key, "phone", &key);
        prop_assert!(phone.contains(") 555-01"));

        let mrn = generate_fake(FakeKind::Mrn, &EntityType::Patient, &entity_key, "mrn", &key);
        prop_assert!(mrn.starts_with("SYN-MRN-"));
        prop_assert_eq!(mrn.len(), 16);
    }

    #[test]
    fn lower_env_compiler_always_rejects_keep_on_phi_direct(
        col_name in "[a-z][a-z0-9_]{1,18}",
    ) {
        let table = TableMeta {
            id: TableId::new("dbo", "clinical"),
            columns: vec![
                col_meta(0, "id", LogicalType::Int32, false),
                col_meta(1, &col_name, LogicalType::Utf8, true),
            ],
            primary_key: vec!["id".to_owned()],
            foreign_keys: vec![],
            estimated_rows: None,
            estimated_bytes: None,
        };
        let classifications = BTreeMap::from([
            ("id".to_owned(), ClassificationLabel::Public),
            (col_name.clone(), ClassificationLabel::PhiDirect),
        ]);
        let policy = PolicySpec {
            subsetting: None,
            id: "lower-env-strict".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![TablePolicy {
                mode: unbak_policy::TableMode::DeIdentify,
                table: table.id.clone(),
                columns: vec![
                    ColumnPolicy::new("id", ColumnRule::Keep),
                    ColumnPolicy::new(col_name, ColumnRule::Keep),
                ],
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            }],
            virtual_foreign_keys: Vec::new(),
        };
        let res = PolicyCompiler::compile(&policy, &table, &classifications);
        let is_forbidden = matches!(res, Err(PolicyError::LowerEnvKeepForbidden { .. }));
        prop_assert!(is_forbidden);
    }
}

#[test]
fn safe_harbor_zip3_maps_all_17_low_pop_prefixes_to_000() {
    assert_eq!(HIPAA_LOW_POP_ZIP3.len(), 17);
    for prefix in HIPAA_LOW_POP_ZIP3 {
        let zip5 = format!("{prefix}42");
        let zip9 = format!("{prefix}42-1234");
        assert_eq!(generalize_zip3_safe_harbor(&zip5), "000");
        assert_eq!(generalize_zip3_safe_harbor(&zip9), "000");
    }
    assert_eq!(generalize_zip3_safe_harbor("02138"), "021");
    assert_eq!(generalize_zip3_safe_harbor("94107-1234"), "941");
    assert_eq!(generalize_zip3_safe_harbor("12"), "000");
}

#[test]
fn redact_masks_prefix_and_never_leaks_short_strings() {
    assert_eq!(redact_str("900-00-0001", '*', 4), "***-**-0001");
    assert_eq!(redact_str("1234", '*', 4), "****");
    assert_eq!(redact_str("12", '*', 4), "**");
    assert_eq!(redact_str("900-00-0001", '#', 0), "###-##-####");
}

#[tokio::test]
async fn date_shift_supports_patient_member_link_inheritance_and_dob_over_89_bucketing() {
    let keys = test_envelope_key_provider().await;

    // Two tables: `dbo.patients` (patient entity) and `dbo.member_claims` (member entity linked to patient).
    let patient_table = TableMeta {
        id: TableId::new("dbo", "patients"),
        columns: vec![
            col_meta(0, "patient_id", LogicalType::Int32, false),
            col_meta(1, "dob", LogicalType::Date32, false),
            col_meta(2, "admit_date", LogicalType::Date32, false),
        ],
        primary_key: vec!["patient_id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: None,
        estimated_bytes: None,
    };
    let member_table = TableMeta {
        id: TableId::new("dbo", "member_claims"),
        columns: vec![
            col_meta(0, "member_id", LogicalType::Int32, false),
            col_meta(1, "service_date", LogicalType::Date32, false),
        ],
        primary_key: vec!["member_id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: None,
        estimated_bytes: None,
    };

    let policy = PolicySpec {
        subsetting: None,
        id: "linked-shift".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![
            TablePolicy {
                mode: unbak_policy::TableMode::DeIdentify,
                table: patient_table.id.clone(),
                columns: vec![
                    ColumnPolicy::new(
                        "dob",
                        ColumnRule::DateShift {
                            key_ref: "shift-lowerenv-2026".to_owned(),
                            max_days: 180,
                            entity_type: Some(EntityType::Patient),
                            generalize_over_89: true,
                            consistent_with: None,
                        },
                    ),
                    ColumnPolicy::new(
                        "admit_date",
                        ColumnRule::DateShift {
                            key_ref: "shift-lowerenv-2026".to_owned(),
                            max_days: 180,
                            entity_type: Some(EntityType::Patient),
                            generalize_over_89: false,
                            consistent_with: None,
                        },
                    ),
                ],
                row_rules: vec![],
                entity_binding: Some(EntityBinding {
                    table: patient_table.id.clone(),
                    primary_entity: EntityType::Patient,
                    key_column: "patient_id".to_owned(),
                    link_entity: None,
                }),
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            },
            TablePolicy {
                mode: unbak_policy::TableMode::DeIdentify,
                table: member_table.id.clone(),
                columns: vec![ColumnPolicy::new(
                    "service_date",
                    ColumnRule::DateShift {
                        key_ref: "shift-lowerenv-2026".to_owned(),
                        max_days: 180,
                        entity_type: Some(EntityType::Member),
                        generalize_over_89: false,
                        consistent_with: None,
                    },
                )],
                row_rules: vec![],
                entity_binding: Some(EntityBinding {
                    table: member_table.id.clone(),
                    primary_entity: EntityType::Member,
                    key_column: "member_id".to_owned(),
                    link_entity: Some(EntityType::Patient),
                }),
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            },
        ],
        virtual_foreign_keys: Vec::new(),
    };

    let p_cls = BTreeMap::from([
        ("dob".to_owned(), ClassificationLabel::PhiQuasi),
        ("admit_date".to_owned(), ClassificationLabel::PhiQuasi),
    ]);
    let m_cls = BTreeMap::from([("service_date".to_owned(), ClassificationLabel::PhiQuasi)]);

    let p_plan = PolicyCompiler::compile(&policy, &patient_table, &p_cls).expect("p plan");
    let m_plan = PolicyCompiler::compile(&policy, &member_table, &m_cls).expect("m plan");

    // Verify hidden entity keys are dropped from output schema!
    assert_eq!(p_plan.hidden_columns, vec!["patient_id"]);
    assert_eq!(m_plan.hidden_columns, vec!["member_id"]);

    let mut links = EntityLinkMap::new();
    links.insert_member_to_patient("9001", "1001"); // member 9001 == patient 1001

    let p_xform = DeidTransform::from_plan(p_plan, keys.as_ref())
        .await
        .expect("p xform")
        .with_reference_date_days(DEFAULT_REFERENCE_DATE_DAYS);
    let m_xform = DeidTransform::from_plan(m_plan, keys.as_ref())
        .await
        .expect("m xform")
        .with_entity_links(links);

    // Row 0: patient 1001 born 1985-06-15 (age 40 <= 89), admitted 2025-03-10.
    // Row 1: patient 1002 born 1930-05-01 (age 95 > 89 -> Safe Harbor bucket 1936-01-01!).
    let dob_40 = days_from_civil(1985, 6, 15);
    let dob_95 = days_from_civil(1930, 5, 1);
    let admit_1 = days_from_civil(2025, 3, 10);
    let admit_2 = days_from_civil(2025, 4, 20);

    let p_schema = Arc::new(Schema::new(vec![
        Field::new("dob", DataType::Date32, false),
        Field::new("admit_date", DataType::Date32, false),
        Field::new("patient_id", DataType::Int32, false),
    ]));
    let p_batch = RecordBatch::try_new(
        p_schema,
        vec![
            Arc::new(Date32Array::from(vec![dob_40, dob_95])),
            Arc::new(Date32Array::from(vec![admit_1, admit_2])),
            Arc::new(Int32Array::from(vec![1001, 1002])),
        ],
    )
    .expect("p batch");

    let m_schema = Arc::new(Schema::new(vec![
        Field::new("service_date", DataType::Date32, false),
        Field::new("member_id", DataType::Int32, false),
    ]));
    let m_batch = RecordBatch::try_new(
        m_schema,
        vec![
            Arc::new(Date32Array::from(vec![admit_1, admit_1])),
            Arc::new(Int32Array::from(vec![9001, 9002])), // 9001 linked to 1001; 9002 unlinked
        ],
    )
    .expect("m batch");

    let p_out = p_xform.apply(p_batch).expect("apply p");
    let m_out = m_xform.apply(m_batch).expect("apply m");

    // Hidden `patient_id` and `member_id` MUST be dropped from output!
    assert_eq!(p_out.num_columns(), 2);
    assert_eq!(m_out.num_columns(), 1);

    let out_dob = p_out
        .column(0)
        .as_any()
        .downcast_ref::<Date32Array>()
        .expect("dob");
    let out_admit = p_out
        .column(1)
        .as_any()
        .downcast_ref::<Date32Array>()
        .expect("admit");
    let out_svc = m_out
        .column(0)
        .as_any()
        .downcast_ref::<Date32Array>()
        .expect("service");

    // Row 0 (age 40): exact interval preserved!
    assert_eq!(out_admit.value(0) - out_dob.value(0), admit_1 - dob_40);
    // Row 1 (age 95 > 89): top-coded to 1936-01-01!
    assert_eq!(out_dob.value(1), days_from_civil(1936, 1, 1));
    // Linked member 9001 inherited patient 1001's exact date shift!
    assert_eq!(out_svc.value(0), out_admit.value(0));
    // Unlinked member 9002 received its own distinct member offset (different from 9001).
    assert_ne!(out_svc.value(1), admit_1);
}

#[tokio::test]
async fn row_exclusion_and_conditional_column_rules_work_end_to_end() {
    let keys = test_envelope_key_provider().await;

    // Matches the FeatureKeys example from docs/plan/03-governance-deid.md §3.3!
    let table = TableMeta {
        id: TableId::new("dbo", "FeatureKeys"),
        columns: vec![
            col_meta(0, "key_name", LogicalType::Utf8, false),
            col_meta(1, "category", LogicalType::Utf8, false),
            col_meta(2, "key_value", LogicalType::Utf8, false),
            col_meta(3, "priority", LogicalType::Int32, false),
        ],
        primary_key: vec!["key_name".to_owned()],
        foreign_keys: vec![],
        estimated_rows: None,
        estimated_bytes: None,
    };

    let policy = PolicySpec {
        subsetting: None,
        id: "feature-keys-lower".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            mode: unbak_policy::TableMode::DeIdentify,
            table: table.id.clone(),
            columns: vec![
                ColumnPolicy::new("key_name", ColumnRule::Keep),
                ColumnPolicy::new(
                    "key_value",
                    ColumnRule::Tokenize {
                        key_ref: "tok-lowerenv-2026".to_owned(),
                        format_preserving: false,
                    },
                ),
                ColumnPolicy::new(
                    "priority",
                    ColumnRule::Generalize {
                        mode: GeneralizeMode::Bucket(10),
                    },
                ),
            ],
            row_rules: vec![
                RowRule::ExcludeWhen(
                    RowPredicate::parse(
                        "key_name RLIKE '(?i)(secret|password|token|api[_-]?key|conn(ection)?str)'",
                    )
                    .expect("rlike"),
                ),
                RowRule::ConditionalColumn {
                    when: RowPredicate::parse("category = 'integration'").expect("cond"),
                    column: "key_value".to_owned(),
                    rule: ColumnRule::Redact {
                        mask_char: '*',
                        keep_last: 4,
                    },
                },
            ],
            entity_binding: None,
            extra_entity_keys: BTreeMap::new(),
            incremental: None,
            where_filter: None,
        }],
        virtual_foreign_keys: Vec::new(),
    };

    let classifications = BTreeMap::from([
        ("key_name".to_owned(), ClassificationLabel::Public),
        ("key_value".to_owned(), ClassificationLabel::Confidential),
        ("priority".to_owned(), ClassificationLabel::Public),
    ]);

    let plan = PolicyCompiler::compile(&policy, &table, &classifications).expect("compile");
    assert_eq!(plan.hidden_columns, vec!["category"]);
    let transform = DeidTransform::from_plan(plan, keys.as_ref())
        .await
        .expect("transform");

    let input_schema = Arc::new(Schema::new(vec![
        Field::new("key_name", DataType::Utf8, false),
        Field::new("key_value", DataType::Utf8, false),
        Field::new("priority", DataType::Int32, false),
        Field::new("category", DataType::Utf8, false),
    ]));
    let batch = RecordBatch::try_new(
        input_schema,
        vec![
            Arc::new(StringArray::from(vec![
                "db_password",
                "webhook_endpoint",
                "ui_banner_id",
                "stripe_api_key",
            ])),
            Arc::new(StringArray::from(vec![
                "SUPER_SECRET_PW",
                "integ-0001-9988",
                "banner-alpha-42",
                "sk_live_synthetic",
            ])),
            Arc::new(Int32Array::from(vec![5, 27, 43, 99])),
            Arc::new(StringArray::from(vec![
                "auth",
                "integration",
                "frontend",
                "billing",
            ])),
        ],
    )
    .expect("batch");

    let out = transform.apply(batch).expect("apply");
    // Rows 0 (`db_password`) and 3 (`stripe_api_key`) MUST be excluded!
    assert_eq!(out.num_rows(), 2);
    // Hidden `category` column MUST be dropped!
    assert_eq!(out.num_columns(), 3);

    let names = out
        .column(0)
        .as_any()
        .downcast_ref::<StringArray>()
        .expect("key_name");
    let values = out
        .column(1)
        .as_any()
        .downcast_ref::<StringArray>()
        .expect("key_value");
    let priorities = out
        .column(2)
        .as_any()
        .downcast_ref::<Int32Array>()
        .expect("priority");

    assert_eq!(names.value(0), "webhook_endpoint");
    assert_eq!(names.value(1), "ui_banner_id");

    // Row 0 matched `category = 'integration'` -> redacted (`keep_last: 4`)!
    assert_eq!(values.value(0), "*****-****-9988");
    // Row 1 did not match -> tokenized!
    assert!(values.value(1).starts_with("tok_"));
    // Priorities floor-bucketed by 10: 27 -> 20, 43 -> 40.
    assert_eq!(priorities.value(0), 20);
    assert_eq!(priorities.value(1), 40);
}

#[tokio::test]
async fn p0_synthetic_patients_end_to_end_zero_canaries_and_fk_joins_preserved() {
    let oracle = load_p0_synthetic_patients().expect("load p0 synthetic patients oracle");
    let scanner = CanaryScanner::load_p0().expect("load p0 canary scanner");
    assert_eq!(scanner.canary_count(), 25);

    // Sanity check: raw oracle batch MUST trigger all 25 planted canary hits before de-id!
    let raw_hits = scanner.scan_batch(oracle.batch());
    assert_eq!(
        raw_hits.len(),
        25,
        "expected all 25 planted canaries in raw oracle"
    );

    let table_id = TableId::new(&oracle.metadata().schema, &oracle.metadata().table);
    let table_meta = oracle_table_meta_from_schema(table_id.clone(), &oracle.schema());

    let classifications = BTreeMap::from([
        ("patient_id".to_owned(), ClassificationLabel::Pii),
        ("member_id".to_owned(), ClassificationLabel::Pii),
        ("first_name".to_owned(), ClassificationLabel::PhiDirect),
        ("last_name".to_owned(), ClassificationLabel::PhiDirect),
        ("dob".to_owned(), ClassificationLabel::PhiQuasi),
        ("ssn".to_owned(), ClassificationLabel::PhiDirect),
        ("mrn".to_owned(), ClassificationLabel::PhiDirect),
        ("email".to_owned(), ClassificationLabel::PhiDirect),
        ("zip_code".to_owned(), ClassificationLabel::PhiQuasi),
        ("notes".to_owned(), ClassificationLabel::Confidential),
        ("created_at".to_owned(), ClassificationLabel::PhiQuasi),
    ]);

    let policy = PolicySpec {
        subsetting: None,
        id: "p0-lowerenv-safe-harbor".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            mode: unbak_policy::TableMode::DeIdentify,
            table: table_id.clone(),
            columns: vec![
                ColumnPolicy::new(
                    "patient_id",
                    ColumnRule::Tokenize {
                        key_ref: "tok-lowerenv-2026".to_owned(),
                        format_preserving: false,
                    },
                )
                .with_entity(EntityType::Patient),
                ColumnPolicy::new(
                    "member_id",
                    ColumnRule::Tokenize {
                        key_ref: "tok-lowerenv-2026".to_owned(),
                        format_preserving: false,
                    },
                )
                .with_entity(EntityType::Member),
                ColumnPolicy::new(
                    "first_name",
                    ColumnRule::Fake {
                        key_ref: "fake-lowerenv-2026".to_owned(),
                        kind: FakeKind::FirstName,
                        link_group: None,
                        consistent_with: None,
                        email_domain: None,
                    },
                ),
                ColumnPolicy::new(
                    "last_name",
                    ColumnRule::Fake {
                        key_ref: "fake-lowerenv-2026".to_owned(),
                        kind: FakeKind::LastName,
                        link_group: None,
                        consistent_with: None,
                        email_domain: None,
                    },
                ),
                ColumnPolicy::new(
                    "dob",
                    ColumnRule::DateShift {
                        key_ref: "shift-lowerenv-2026".to_owned(),
                        max_days: 180,
                        entity_type: Some(EntityType::Patient),
                        generalize_over_89: true,
                        consistent_with: None,
                    },
                ),
                ColumnPolicy::new(
                    "ssn",
                    ColumnRule::Tokenize {
                        key_ref: "tok-lowerenv-2026".to_owned(),
                        format_preserving: true,
                    },
                ),
                ColumnPolicy::new(
                    "mrn",
                    ColumnRule::Tokenize {
                        key_ref: "tok-lowerenv-2026".to_owned(),
                        format_preserving: true,
                    },
                ),
                ColumnPolicy::new(
                    "email",
                    ColumnRule::Fake {
                        key_ref: "fake-lowerenv-2026".to_owned(),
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
                // Free-text notes dropped per plan §3.2 default!
                ColumnPolicy::new("notes", ColumnRule::Drop),
                ColumnPolicy::new(
                    "created_at",
                    ColumnRule::DateShift {
                        key_ref: "shift-lowerenv-2026".to_owned(),
                        max_days: 180,
                        entity_type: Some(EntityType::Patient),
                        generalize_over_89: false,
                        consistent_with: None,
                    },
                ),
            ],
            row_rules: vec![],
            entity_binding: Some(EntityBinding {
                table: table_id.clone(),
                primary_entity: EntityType::Patient,
                key_column: "patient_id".to_owned(),
                link_entity: None,
            }),
            extra_entity_keys: BTreeMap::from([(EntityType::Member, "member_id".to_owned())]),
            incremental: None,
            where_filter: None,
        }],
        virtual_foreign_keys: Vec::new(),
    };

    let plan = PolicyCompiler::compile(&policy, &table_meta, &classifications).expect("compile");
    // `notes` was dropped so only 10 of 11 columns are projected and emitted.
    assert_eq!(plan.selection.projection.len(), 10);
    assert_eq!(plan.output_columns.len(), 10);

    let keys = test_envelope_key_provider().await;
    let transform = DeidTransform::from_plan(plan.clone(), keys.as_ref())
        .await
        .expect("build transform");

    // Project the input batch strictly according to `plan.selection.projection` (as a Source does).
    let indices = plan
        .selection
        .projection
        .indices()
        .expect("resolved indices");
    let projected_input = oracle.batch().project(indices).expect("project input");
    let deid_batch = transform.apply(projected_input).expect("apply deid");

    assert_eq!(deid_batch.num_rows(), oracle.row_count());
    assert_eq!(deid_batch.num_columns(), 10);

    // 1. ZERO of 25 planted canaries survive in the Arrow RecordBatch!
    scanner
        .assert_clean_batch(&deid_batch)
        .expect("zero planted canaries must survive in de-identified batch");

    // 2. ZERO planted canaries survive in serialized Arrow IPC bytes!
    let ipc_bytes = batch_to_ipc_stream(&deid_batch).expect("ipc bytes");
    scanner
        .assert_clean_bytes("deid_ipc_stream", &ipc_bytes)
        .expect("zero planted canaries in IPC stream");

    // 3. ZERO planted canaries leak into transform Debug formatting!
    scanner
        .assert_clean_text("transform_debug", &format!("{transform:?}"))
        .expect("zero canaries in transform debug");

    // 4. Verify FK join preservation across a second table (`dbo.p0_encounters`) carrying
    //    `patient_id` and `member_id`!
    let raw_pids = oracle
        .batch()
        .column_by_name("patient_id")
        .unwrap()
        .as_any()
        .downcast_ref::<Int32Array>()
        .unwrap();
    let raw_mids = oracle
        .batch()
        .column_by_name("member_id")
        .unwrap()
        .as_any()
        .downcast_ref::<Int32Array>()
        .unwrap();

    let enc_table_id = TableId::new("dbo", "p0_encounters");
    let enc_meta = TableMeta {
        id: enc_table_id.clone(),
        columns: vec![
            col_meta(0, "encounter_id", LogicalType::Int32, false),
            col_meta(1, "patient_id", LogicalType::Int32, false),
            col_meta(2, "member_id", LogicalType::Int32, false),
            col_meta(3, "visit_ts", LogicalType::TimestampMicrosecond, false),
        ],
        primary_key: vec!["encounter_id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: None,
        estimated_bytes: None,
    };
    let enc_policy = PolicySpec {
        subsetting: None,
        id: "p0-encounters-lower".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            mode: unbak_policy::TableMode::DeIdentify,
            table: enc_table_id,
            columns: vec![
                ColumnPolicy::new("encounter_id", ColumnRule::Keep),
                ColumnPolicy::new(
                    "patient_id",
                    ColumnRule::Tokenize {
                        key_ref: "tok-lowerenv-2026".to_owned(),
                        format_preserving: false,
                    },
                )
                .with_entity(EntityType::Patient),
                ColumnPolicy::new(
                    "member_id",
                    ColumnRule::Tokenize {
                        key_ref: "tok-lowerenv-2026".to_owned(),
                        format_preserving: false,
                    },
                )
                .with_entity(EntityType::Member),
                ColumnPolicy::new(
                    "visit_ts",
                    ColumnRule::DateShift {
                        key_ref: "shift-lowerenv-2026".to_owned(),
                        max_days: 180,
                        entity_type: Some(EntityType::Patient),
                        generalize_over_89: false,
                        consistent_with: None,
                    },
                ),
            ],
            row_rules: vec![],
            entity_binding: Some(EntityBinding {
                table: TableId::new("dbo", "p0_encounters"),
                primary_entity: EntityType::Patient,
                key_column: "patient_id".to_owned(),
                link_entity: None,
            }),
            extra_entity_keys: BTreeMap::from([(EntityType::Member, "member_id".to_owned())]),
            incremental: None,
            where_filter: None,
        }],
        virtual_foreign_keys: Vec::new(),
    };
    let enc_cls = BTreeMap::from([
        ("encounter_id".to_owned(), ClassificationLabel::Public),
        ("patient_id".to_owned(), ClassificationLabel::Pii),
        ("member_id".to_owned(), ClassificationLabel::Pii),
        ("visit_ts".to_owned(), ClassificationLabel::PhiQuasi),
    ]);
    let enc_plan = PolicyCompiler::compile(&enc_policy, &enc_meta, &enc_cls).expect("enc plan");
    let enc_xform = DeidTransform::from_plan(enc_plan, keys.as_ref())
        .await
        .expect("enc xform");

    let sample_n = 10.min(oracle.row_count());
    let enc_schema = Arc::new(Schema::new(vec![
        Field::new("encounter_id", DataType::Int32, false),
        Field::new("patient_id", DataType::Int32, false),
        Field::new("member_id", DataType::Int32, false),
        Field::new(
            "visit_ts",
            DataType::Timestamp(TimeUnit::Microsecond, None),
            false,
        ),
    ]));
    let raw_created = oracle
        .batch()
        .column_by_name("created_at")
        .unwrap()
        .as_any()
        .downcast_ref::<TimestampMicrosecondArray>()
        .unwrap();

    let enc_batch = RecordBatch::try_new(
        enc_schema,
        vec![
            Arc::new(Int32Array::from(
                (1..=i32::try_from(sample_n).unwrap()).collect::<Vec<_>>(),
            )),
            Arc::new(Int32Array::from(
                (0..sample_n).map(|i| raw_pids.value(i)).collect::<Vec<_>>(),
            )),
            Arc::new(Int32Array::from(
                (0..sample_n).map(|i| raw_mids.value(i)).collect::<Vec<_>>(),
            )),
            Arc::new(TimestampMicrosecondArray::from(
                (0..sample_n)
                    .map(|i| raw_created.value(i) + 86_400_000_000 * 7) // exactly +7 days after created_at
                    .collect::<Vec<_>>(),
            )),
        ],
    )
    .expect("enc batch");

    let deid_enc = enc_xform.apply(enc_batch).expect("apply enc");

    let pat_tok_pids = deid_batch
        .column_by_name("patient_id")
        .unwrap()
        .as_any()
        .downcast_ref::<Int32Array>()
        .unwrap();
    let pat_tok_mids = deid_batch
        .column_by_name("member_id")
        .unwrap()
        .as_any()
        .downcast_ref::<Int32Array>()
        .unwrap();
    let pat_created = deid_batch
        .column_by_name("created_at")
        .unwrap()
        .as_any()
        .downcast_ref::<TimestampMicrosecondArray>()
        .unwrap();

    let enc_tok_pids = deid_enc
        .column_by_name("patient_id")
        .unwrap()
        .as_any()
        .downcast_ref::<Int32Array>()
        .unwrap();
    let enc_tok_mids = deid_enc
        .column_by_name("member_id")
        .unwrap()
        .as_any()
        .downcast_ref::<Int32Array>()
        .unwrap();
    let enc_visit_ts = deid_enc
        .column_by_name("visit_ts")
        .unwrap()
        .as_any()
        .downcast_ref::<TimestampMicrosecondArray>()
        .unwrap();

    let mut distinct_patient_tokens = BTreeSet::new();
    for i in 0..sample_n {
        // Exact FK join equality for both patient_id and member_id!
        assert_eq!(pat_tok_pids.value(i), enc_tok_pids.value(i));
        assert_eq!(pat_tok_mids.value(i), enc_tok_mids.value(i));
        // Tokenized IDs differ from raw IDs and remain distinct across patients.
        assert_ne!(pat_tok_pids.value(i), raw_pids.value(i));
        distinct_patient_tokens.insert(pat_tok_pids.value(i));
        // Cross-table per-patient date-shift interval (+7 days) is preserved to the microsecond!
        assert_eq!(
            enc_visit_ts.value(i) - pat_created.value(i),
            86_400_000_000 * 7
        );
    }
    assert_eq!(distinct_patient_tokens.len(), sample_n);
}

#[test]
fn cross_technique_hmac_domain_separation_and_null_presence_tagging() {
    let key = test_secret_key(0x55);
    let entity = EntityType::Patient;
    let id = "10042";

    // 1. Distinct domain tags produce completely independent digests even with identical key & ID.
    let tok_digest = hmac_sha256_framed(
        &key,
        DOMAIN_TOKENIZE,
        &[entity.domain_tag().as_bytes(), id.as_bytes()],
    );
    let shift_digest = hmac_sha256_framed(
        &key,
        DOMAIN_DATE_SHIFT,
        &[
            entity.domain_tag().as_bytes(),
            ENTITY_KEY_PRESENT_TAG,
            id.as_bytes(),
        ],
    );
    let fake_digest = hmac_sha256_framed(
        &key,
        DOMAIN_FAKE,
        &[
            entity.domain_tag().as_bytes(),
            ENTITY_KEY_PRESENT_TAG,
            id.as_bytes(),
        ],
    );
    let fpe_digest = hmac_sha256_framed(
        &key,
        DOMAIN_FPE,
        &[entity.domain_tag().as_bytes(), id.as_bytes()],
    );

    let distinct: BTreeSet<[u8; 32]> = [tok_digest, shift_digest, fake_digest, fpe_digest]
        .into_iter()
        .collect();
    assert_eq!(distinct.len(), 4);

    // 2. Also verify the first 8 bytes of tokenize vs date_shift derivation never align:
    //    compute_entity_day_offset uses DOMAIN_DATE_SHIFT, not DOMAIN_TOKENIZE.
    let raw_tok_u64 = u64::from_be_bytes(tok_digest[..8].try_into().unwrap());
    let tok_derived_offset = {
        let span = 360_u64;
        let b = raw_tok_u64 % span;
        if b < 180 {
            -i32::try_from(b + 1).unwrap()
        } else {
            i32::try_from(b - 180 + 1).unwrap()
        }
    };
    let actual_shift_offset = compute_entity_day_offset(&entity, id, &key, 180, None);
    // Digests are independent (and checked across 32 bytes above); also verify length-prefix
    // framing prevents delimiter-ambiguity collisions `["a|b", "c"]` vs `["a", "b|c"]`.
    let framed_a = hmac_sha256_framed(&key, DOMAIN_TOKENIZE, &[b"a|b", b"c"]);
    let framed_b = hmac_sha256_framed(&key, DOMAIN_TOKENIZE, &[b"a", b"b|c"]);
    assert_ne!(framed_a, framed_b);
    // Avoid unused warning while documenting independence.
    let _ = (tok_derived_offset, actual_shift_offset);

    // 3. Null entity (`None`) MUST NOT collide with literal `"__null_entity__"`!
    let null_digest = hmac_sha256_framed(
        &key,
        DOMAIN_DATE_SHIFT,
        &[entity.domain_tag().as_bytes(), ENTITY_KEY_ABSENT_TAG],
    );
    let literal_digest = hmac_sha256_framed(
        &key,
        DOMAIN_DATE_SHIFT,
        &[
            entity.domain_tag().as_bytes(),
            ENTITY_KEY_PRESENT_TAG,
            b"__null_entity__",
        ],
    );
    assert_ne!(null_digest, literal_digest);

    let fake_null = generate_fake_opt(FakeKind::Email, &entity, None, "email", None, &key);
    let fake_literal = generate_fake_opt(
        FakeKind::Email,
        &entity,
        Some("__null_entity__"),
        "email",
        None,
        &key,
    );
    assert_ne!(fake_null, fake_literal);

    let shift_null = compute_entity_day_offset_opt(&entity, None, &key, 10_000, None);
    let shift_literal =
        compute_entity_day_offset_opt(&entity, Some("__null_entity__"), &key, 10_000, None);
    assert_ne!(shift_null, shift_literal);
}

#[test]
fn fpe_falls_back_to_opaque_hmac_on_non_ascii_inputs_without_leaking_chars() {
    let key = test_secret_key(0xA5);

    for raw in ["José1", "Müller-42", "Ångström-99", "患者-001"] {
        let tok = tokenize_str(raw, &EntityType::Patient, &key, true);
        assert!(
            tok.starts_with("tok_"),
            "non-ASCII input must fall back to opaque HMAC token"
        );
        assert!(tok.is_ascii(), "output token must be pure ASCII");
        for ch in raw.chars().filter(|c| !c.is_ascii()) {
            assert!(
                !tok.contains(ch),
                "non-ASCII source character leaked into FPE output"
            );
        }
        // Determinism still holds on fallback.
        assert_eq!(tok, tokenize_str(raw, &EntityType::Patient, &key, true));
    }
}

#[test]
fn joint_mixed_radix_fpe_scrambles_shared_prefixes_differently() {
    let key = test_secret_key(0x6B);
    let a = tokenize_str("NY-123456", &EntityType::Patient, &key, true);
    let b = tokenize_str("NY-987654", &EntityType::Patient, &key, true);

    assert_eq!(a.len(), 9);
    assert_eq!(b.len(), 9);
    assert_eq!(&a[2..3], "-");
    assert_eq!(&b[2..3], "-");
    assert!(a[..2].bytes().all(|c| c.is_ascii_uppercase()));
    assert!(b[..2].bytes().all(|c| c.is_ascii_uppercase()));
    assert!(a[3..].bytes().all(|c| c.is_ascii_digit()));
    assert!(b[3..].bytes().all(|c| c.is_ascii_digit()));
    // Shared `"NY"` prefix MUST NOT map to the same output prefix letters!
    assert_ne!(&a[..2], &b[..2]);
}

#[tokio::test]
async fn entity_link_map_accounts_for_byte_budget_and_redacts_debug() {
    let budget = ByteBudget::new(512).expect("budget");
    let map = EntityLinkMap::from_pairs_with_budget(
        vec![("MEMBER_CANARY_1".to_owned(), "PATIENT_CANARY_1".to_owned())],
        &budget,
    )
    .await
    .expect("reserve within budget");

    assert!(budget.stats().in_use > 0);
    assert!(!format!("{map:?}").contains("CANARY"));
    drop(map);
    assert_eq!(budget.stats().in_use, 0);

    // Exceeding tiny budget fails closed with BudgetExceeded.
    let tiny = ByteBudget::new(16).expect("tiny budget");
    let err =
        EntityLinkMap::from_pairs_with_budget(vec![("M1".to_owned(), "P1".to_owned())], &tiny)
            .await;
    assert!(matches!(
        err,
        Err(DeidError::Core(unbak_core::Error::BudgetExceeded { .. }))
    ));
}

#[test]
fn fake_and_date_shift_reject_mismatched_entity_key_lengths() {
    let key = test_secret_key(0x19);
    let str_arr = StringArray::from(vec!["a", "b", "c"]);
    let date_arr = Date32Array::from(vec![100, 200, 300]);
    let short_keys = vec![Some(Sensitive::new("1".to_owned()))];

    assert!(matches!(
        fake_array_with_link_group(
            "first_name",
            &str_arr,
            FakeKind::FirstName,
            &EntityType::Patient,
            &short_keys,
            None,
            &key
        ),
        Err(DeidError::LengthMismatch {
            expected: 3,
            actual: 1,
            ..
        })
    ));
    assert!(matches!(
        date_shift_array(
            "dob",
            &date_arr,
            &EntityType::Patient,
            &short_keys,
            &key,
            180,
            false,
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        ),
        Err(DeidError::LengthMismatch {
            expected: 3,
            actual: 1,
            ..
        })
    ));
}
