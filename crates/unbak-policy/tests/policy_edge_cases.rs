//! Comprehensive edge-case tests for `unbak-policy` model, serialization, compiler validation,
//! and row-predicate lexer/parser/Arrow evaluator across all supported Arrow types and operators.

#![forbid(unsafe_code)]

use std::collections::BTreeMap;
use std::str::FromStr;
use std::sync::Arc;

use arrow_array::{
    Array, BinaryArray, BooleanArray, Date32Array, Float32Array, Float64Array, Int8Array,
    Int16Array, Int32Array, Int64Array, LargeStringArray, RecordBatch, StringArray,
    TimestampMicrosecondArray, TimestampNanosecondArray, UInt8Array,
};
use arrow_schema::{ArrowError, DataType, Field, Schema, TimeUnit};
use unbak_core::{ColumnMeta, TableId, TableMeta};
use unbak_policy::{
    ClassificationLabel, ColumnPolicy, ColumnRule, CompiledInList, EntityBinding, EntityType,
    EnvironmentTag, FakeKind, GeneralizeMode, Literal, MAX_PREDICATE_TOKENS, PolicyCompiler,
    PolicyError, PolicySpec, PolicyState, PredicateExpr, RowPredicate, RowRule, TablePolicy,
};
use unbak_types::{LogicalType, NativeType};

fn col(ordinal: u32, name: &str, logical_type: LogicalType, nullable: bool) -> ColumnMeta {
    ColumnMeta {
        name: name.to_owned(),
        ordinal,
        native_type: NativeType::new(logical_type.to_string()),
        logical_type,
        nullable,
        is_primary_key: ordinal == 0,
    }
}

fn rich_table_meta() -> TableMeta {
    TableMeta {
        id: TableId::new("dbo", "clinical"),
        columns: vec![
            col(0, "patient_id", LogicalType::Int32, false),
            col(1, "member_id", LogicalType::Int32, false),
            col(2, "name", LogicalType::Utf8, false),
            col(3, "ssn", LogicalType::Utf8, true),
            col(4, "dob", LogicalType::Date32, true),
            col(5, "ts_us", LogicalType::TimestampMicrosecond, true),
            col(6, "ts_ns", LogicalType::TimestampNanosecond, true),
            col(7, "age", LogicalType::Int16, true),
            col(8, "score", LogicalType::Float64, true),
            col(9, "zip", LogicalType::Utf8, true),
            col(10, "tag", LogicalType::Utf8, true),
            col(11, "secret_val", LogicalType::Utf8, true),
        ],
        primary_key: vec!["patient_id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: None,
        estimated_bytes: None,
    }
}

fn rich_classifications() -> BTreeMap<String, ClassificationLabel> {
    BTreeMap::from([
        ("patient_id".to_owned(), ClassificationLabel::Pii),
        ("member_id".to_owned(), ClassificationLabel::Pii),
        ("name".to_owned(), ClassificationLabel::PhiDirect),
        ("ssn".to_owned(), ClassificationLabel::PhiDirect),
        ("dob".to_owned(), ClassificationLabel::PhiQuasi),
        ("ts_us".to_owned(), ClassificationLabel::PhiQuasi),
        ("ts_ns".to_owned(), ClassificationLabel::PhiQuasi),
        ("age".to_owned(), ClassificationLabel::PhiQuasi),
        ("score".to_owned(), ClassificationLabel::Public),
        ("zip".to_owned(), ClassificationLabel::PhiQuasi),
        ("tag".to_owned(), ClassificationLabel::Public),
        ("secret_val".to_owned(), ClassificationLabel::Secret),
    ])
}

#[test]
fn model_labels_environments_entities_states_and_error_arrow() {
    // ClassificationLabel methods, FromStr, and JSON serde
    let label_cases = [
        ("phi.direct", ClassificationLabel::PhiDirect, true),
        ("phi.quasi", ClassificationLabel::PhiQuasi, false),
        ("pii", ClassificationLabel::Pii, false),
        ("secret", ClassificationLabel::Secret, true),
        ("confidential", ClassificationLabel::Confidential, false),
        ("public", ClassificationLabel::Public, false),
        (
            "free_text_possible_phi",
            ClassificationLabel::FreeTextPossiblePhi,
            true,
        ),
    ];
    for (s, expected, forbidden) in label_cases {
        assert_eq!(expected.as_str(), s);
        assert_eq!(expected.to_string(), s);
        assert_eq!(expected.is_forbidden_to_keep_in_lower_env(), forbidden);
        assert_eq!(
            ClassificationLabel::from_str(s).expect("parse label"),
            expected
        );
        let json_encoded = serde_json::to_string(&expected).expect("serialize label json");
        assert_eq!(json_encoded, format!("\"{s}\""));
        assert_eq!(
            serde_json::from_str::<ClassificationLabel>(&json_encoded)
                .expect("deserialize label json"),
            expected
        );
    }
    let parse_err = ClassificationLabel::from_str("unknown.label").unwrap_err();
    assert!(matches!(
        PolicyError::from(parse_err),
        PolicyError::Serialization {
            format: "label",
            ..
        }
    ));

    // EnvironmentTag Display
    assert_eq!(EnvironmentTag::ProdAnalytics.to_string(), "prod-analytics");
    assert_eq!(EnvironmentTag::LowerEnv.to_string(), "lower-env");

    // PolicyState Display
    assert_eq!(PolicyState::Draft.to_string(), "draft");
    assert_eq!(PolicyState::InReview.to_string(), "in_review");
    assert_eq!(PolicyState::Approved.to_string(), "approved");
    assert_eq!(PolicyState::Retired.to_string(), "retired");

    // EntityType custom, validate, domain_tag, Display, serde errors
    assert_eq!(EntityType::custom("patient").unwrap(), EntityType::Patient);
    assert_eq!(EntityType::custom("member").unwrap(), EntityType::Member);
    let custom = EntityType::custom("provider").unwrap();
    assert_eq!(custom.domain_tag(), "provider");
    assert_eq!(custom.to_string(), "provider");

    assert!(matches!(
        EntityType::custom("   "),
        Err(PolicyError::InvalidEntityType { .. })
    ));
    assert!(matches!(
        EntityType::custom("bad|entity"),
        Err(PolicyError::InvalidEntityType { .. })
    ));
    assert!(matches!(
        EntityType::custom("bad\0entity"),
        Err(PolicyError::InvalidEntityType { .. })
    ));
    assert!(serde_json::from_str::<EntityType>(r#""bad|id""#).is_err());

    // PolicyError::arrow scrubs raw Arrow error messages.
    let arrow_err = ArrowError::InvalidArgumentError("sensitive-value-900-11-2222".to_owned());
    let scrubbed = PolicyError::arrow("eval_pred", &arrow_err);
    assert!(matches!(
        scrubbed,
        PolicyError::Arrow {
            context: "eval_pred",
            ..
        }
    ));
    assert!(!scrubbed.to_string().contains("900-11-2222"));
}

#[test]
fn model_serde_roundtrips_all_logical_types_and_table_id_variants_and_errors() {
    let all_types = vec![
        LogicalType::Boolean,
        LogicalType::Int8,
        LogicalType::Int16,
        LogicalType::Int32,
        LogicalType::Int64,
        LogicalType::UInt8,
        LogicalType::Float32,
        LogicalType::Float64,
        LogicalType::decimal(18, 4).unwrap(),
        LogicalType::Utf8,
        LogicalType::LargeUtf8,
        LogicalType::Binary,
        LogicalType::LargeBinary,
        LogicalType::fixed_size_binary(16).unwrap(),
        LogicalType::Date32,
        LogicalType::Time64Nanosecond,
        LogicalType::TimestampMicrosecond,
        LogicalType::TimestampNanosecond,
        LogicalType::Uuid,
    ];

    let cols: Vec<ColumnPolicy> = all_types
        .into_iter()
        .enumerate()
        .map(|(i, lt)| ColumnPolicy::new(format!("c{i}"), ColumnRule::Cast(lt)))
        .collect();

    let policy = PolicySpec {
        subsetting: None,
        id: "all-types-serde".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::ProdAnalytics,
        tables: vec![TablePolicy {
            mode: unbak_policy::TableMode::DeIdentify,
            table: TableId::new("dbo", "all_types"),
            columns: cols,
            row_rules: vec![],
            entity_binding: None,
            extra_entity_keys: BTreeMap::new(),
            incremental: None,
            where_filter: None,
        }],
        virtual_foreign_keys: Vec::new(),
    };

    let json = serde_json::to_string_pretty(&policy).expect("to_json");
    assert_eq!(
        serde_json::from_str::<PolicySpec>(&json).expect("from_json"),
        policy
    );

    // TableId struct representation `{ "schema": "dbo", "name": "tbl" }` in JSON
    let struct_table_json = r#"{
        "id": "p1",
        "version": 1,
        "state": "approved",
        "environment": "prod-analytics",
        "tables": [{
            "table": {"schema": "dbo", "name": "patients"},
            "columns": [{"name": "id", "rule": "keep"}]
        }]
    }"#;
    let parsed: PolicySpec = serde_json::from_str(struct_table_json).expect("struct table_id");
    assert_eq!(parsed.tables[0].table, TableId::new("dbo", "patients"));

    // TableId deserialization errors: missing dot, empty schema/name in dotted and struct forms
    for bad_table in [
        r#""nodot""#,
        r#"".noname""#,
        r#""noschema.""#,
        r#"{"schema": "", "name": "t"}"#,
        r#"{"schema": "dbo", "name": ""}"#,
    ] {
        let j = format!(
            r#"{{"id":"p","version":1,"state":"approved","environment":"prod-analytics","tables":[{{"table":{bad_table},"columns":[]}}]}}"#
        );
        assert!(serde_json::from_str::<PolicySpec>(&j).is_err());
    }

    // Invalid decimal & fixed_size_binary LogicalType in JSON
    let bad_decimal = r#"{
        "id":"p","version":1,"state":"approved","environment":"prod-analytics",
        "tables":[{"table":"dbo.t","columns":[{"name":"c","rule":{"cast":{"decimal":{"precision":0,"scale":0}}}}]}]
    }"#;
    assert!(serde_json::from_str::<PolicySpec>(bad_decimal).is_err());

    let bad_fsb = r#"{
        "id":"p","version":1,"state":"approved","environment":"prod-analytics",
        "tables":[{"table":"dbo.t","columns":[{"name":"c","rule":{"cast":{"fixed_size_binary":0}}}]}]
    }"#;
    assert!(serde_json::from_str::<PolicySpec>(bad_fsb).is_err());
}

#[test]
fn compiler_covers_all_validation_errors_and_prod_analytics_and_generalize_modes() {
    let tbl = rich_table_meta();
    let cls = rich_classifications();

    let make_policy = |env: EnvironmentTag, tp: TablePolicy| PolicySpec {
        subsetting: None,
        id: "pol-val".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: env,
        tables: vec![tp],
        virtual_foreign_keys: Vec::new(),
    };

    let base_tp = |columns: Vec<ColumnPolicy>| TablePolicy {
        mode: unbak_policy::TableMode::DeIdentify,
        table: tbl.id.clone(),
        columns,
        row_rules: vec![],
        entity_binding: Some(EntityBinding {
            table: tbl.id.clone(),
            primary_entity: EntityType::Patient,
            key_column: "patient_id".to_owned(),
            link_entity: Some(EntityType::Member),
        }),
        extra_entity_keys: BTreeMap::from([(EntityType::Member, "member_id".to_owned())]),
        incremental: None,
        where_filter: None,
    };

    // 1. ProdAnalytics allows Keep on PhiDirect and Secret, plus Cast and all Generalize modes.
    let prod_policy = make_policy(
        EnvironmentTag::ProdAnalytics,
        base_tp(vec![
            ColumnPolicy::new("ssn", ColumnRule::Keep),
            ColumnPolicy::new("secret_val", ColumnRule::Keep),
            ColumnPolicy::new(
                "dob",
                ColumnRule::Generalize {
                    mode: GeneralizeMode::YearOnly,
                },
            ),
            ColumnPolicy::new(
                "ts_us",
                ColumnRule::Generalize {
                    mode: GeneralizeMode::YearOnly,
                },
            ),
            ColumnPolicy::new(
                "ts_ns",
                ColumnRule::Generalize {
                    mode: GeneralizeMode::YearOnly,
                },
            ),
            ColumnPolicy::new(
                "age",
                ColumnRule::Generalize {
                    mode: GeneralizeMode::Bucket(10),
                },
            ),
            ColumnPolicy::new("score", ColumnRule::Cast(LogicalType::Float32)),
        ]),
    );
    let plan = PolicyCompiler::compile(&prod_policy, &tbl, &cls).expect("prod compile");
    assert_eq!(plan.output_columns.len(), 7);

    // 2. DuplicateTable
    let dup_table = PolicySpec {
        subsetting: None,
        id: "dup-tbl".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::ProdAnalytics,
        tables: vec![
            base_tp(vec![ColumnPolicy::new("tag", ColumnRule::Keep)]),
            base_tp(vec![ColumnPolicy::new("tag", ColumnRule::Keep)]),
        ],
        virtual_foreign_keys: Vec::new(),
    };
    assert!(matches!(
        PolicyCompiler::compile(&dup_table, &tbl, &cls),
        Err(PolicyError::DuplicateTable { .. })
    ));

    // 3. DuplicateColumn
    let dup_col = make_policy(
        EnvironmentTag::ProdAnalytics,
        base_tp(vec![
            ColumnPolicy::new("tag", ColumnRule::Keep),
            ColumnPolicy::new("tag", ColumnRule::Keep),
        ]),
    );
    assert!(matches!(
        PolicyCompiler::compile(&dup_col, &tbl, &cls),
        Err(PolicyError::DuplicateColumn { .. })
    ));

    // 4. UnknownColumn in columns, ExcludeWhen, ConditionalColumn when, entity_binding, extra_entity_keys
    let unk_col = make_policy(
        EnvironmentTag::ProdAnalytics,
        base_tp(vec![ColumnPolicy::new("ghost", ColumnRule::Keep)]),
    );
    assert!(matches!(
        PolicyCompiler::compile(&unk_col, &tbl, &cls),
        Err(PolicyError::UnknownColumn { .. })
    ));

    let mut unk_excl = base_tp(vec![ColumnPolicy::new("tag", ColumnRule::Keep)]);
    unk_excl.row_rules.push(RowRule::ExcludeWhen(
        RowPredicate::parse("ghost = 1").unwrap(),
    ));
    assert!(matches!(
        PolicyCompiler::compile(
            &make_policy(EnvironmentTag::ProdAnalytics, unk_excl),
            &tbl,
            &cls
        ),
        Err(PolicyError::UnknownColumn { .. })
    ));

    let mut unk_cond_when = base_tp(vec![ColumnPolicy::new("tag", ColumnRule::Keep)]);
    unk_cond_when.row_rules.push(RowRule::ConditionalColumn {
        when: RowPredicate::parse("ghost = 1").unwrap(),
        column: "tag".to_owned(),
        rule: ColumnRule::Null,
    });
    assert!(matches!(
        PolicyCompiler::compile(
            &make_policy(EnvironmentTag::ProdAnalytics, unk_cond_when),
            &tbl,
            &cls
        ),
        Err(PolicyError::UnknownColumn { .. })
    ));

    let mut unk_eb = base_tp(vec![ColumnPolicy::new("tag", ColumnRule::Keep)]);
    unk_eb.entity_binding.as_mut().unwrap().key_column = "missing_pk".to_owned();
    assert!(matches!(
        PolicyCompiler::compile(
            &make_policy(EnvironmentTag::ProdAnalytics, unk_eb),
            &tbl,
            &cls
        ),
        Err(PolicyError::UnknownColumn { .. })
    ));

    let mut unk_extra = base_tp(vec![ColumnPolicy::new("tag", ColumnRule::Keep)]);
    unk_extra.extra_entity_keys.insert(
        EntityType::custom("provider").unwrap(),
        "missing_prov".to_owned(),
    );
    assert!(matches!(
        PolicyCompiler::compile(
            &make_policy(EnvironmentTag::ProdAnalytics, unk_extra),
            &tbl,
            &cls
        ),
        Err(PolicyError::UnknownColumn { .. })
    ));

    // 5. EmptyOutput (all Drop)
    let all_drop = make_policy(
        EnvironmentTag::LowerEnv,
        base_tp(vec![ColumnPolicy::new("tag", ColumnRule::Drop)]),
    );
    assert!(matches!(
        PolicyCompiler::compile(&all_drop, &tbl, &cls),
        Err(PolicyError::EmptyOutput { .. })
    ));

    // 6. ConditionalColumn errors: non-output target, Drop rule, mismatched output type
    let mut cond_non_out = base_tp(vec![ColumnPolicy::new("tag", ColumnRule::Keep)]);
    cond_non_out.row_rules.push(RowRule::ConditionalColumn {
        when: RowPredicate::parse("tag = 'x'").unwrap(),
        column: "name".to_owned(),
        rule: ColumnRule::Null,
    });
    assert!(matches!(
        PolicyCompiler::compile(
            &make_policy(EnvironmentTag::ProdAnalytics, cond_non_out),
            &tbl,
            &cls
        ),
        Err(PolicyError::InvalidRule { .. })
    ));

    let mut cond_drop = base_tp(vec![ColumnPolicy::new("tag", ColumnRule::Keep)]);
    cond_drop.row_rules.push(RowRule::ConditionalColumn {
        when: RowPredicate::parse("tag = 'x'").unwrap(),
        column: "tag".to_owned(),
        rule: ColumnRule::Drop,
    });
    assert!(matches!(
        PolicyCompiler::compile(
            &make_policy(EnvironmentTag::ProdAnalytics, cond_drop),
            &tbl,
            &cls
        ),
        Err(PolicyError::InvalidRule { .. })
    ));

    let mut cond_mismatch = base_tp(vec![ColumnPolicy::new("tag", ColumnRule::Keep)]);
    cond_mismatch.row_rules.push(RowRule::ConditionalColumn {
        when: RowPredicate::parse("tag = 'x'").unwrap(),
        column: "tag".to_owned(),
        rule: ColumnRule::Cast(LogicalType::LargeUtf8),
    });
    assert!(matches!(
        PolicyCompiler::compile(
            &make_policy(EnvironmentTag::ProdAnalytics, cond_mismatch),
            &tbl,
            &cls
        ),
        Err(PolicyError::InvalidRule { .. })
    ));

    // ConditionalColumn adding a hidden entity key helper column (line 351!)
    let mut cond_with_entity = base_tp(vec![ColumnPolicy::new("name", ColumnRule::Null)]);
    cond_with_entity.row_rules.push(RowRule::ConditionalColumn {
        when: RowPredicate::parse("tag = 'fake'").unwrap(),
        column: "name".to_owned(),
        rule: ColumnRule::Fake {
            key_ref: "fake-k".to_owned(),
            kind: FakeKind::FirstName,
            link_group: None,
            consistent_with: None,
            email_domain: None,
        },
    });
    let cond_plan = PolicyCompiler::compile(
        &make_policy(EnvironmentTag::LowerEnv, cond_with_entity),
        &tbl,
        &cls,
    )
    .expect("cond entity compile");
    assert!(cond_plan.hidden_columns.contains(&"patient_id".to_owned()));

    // 7. MissingEntityBinding (no primary binding, or unbound entity override)
    let no_binding = TablePolicy {
        mode: unbak_policy::TableMode::DeIdentify,
        table: tbl.id.clone(),
        columns: vec![ColumnPolicy::new(
            "name",
            ColumnRule::Fake {
                key_ref: "fk".to_owned(),
                kind: FakeKind::FirstName,
                link_group: None,
                consistent_with: None,
                email_domain: None,
            },
        )],
        row_rules: vec![],
        entity_binding: None,
        extra_entity_keys: BTreeMap::new(),
        incremental: None,
        where_filter: None,
    };
    assert!(matches!(
        PolicyCompiler::compile(
            &make_policy(EnvironmentTag::LowerEnv, no_binding),
            &tbl,
            &cls
        ),
        Err(PolicyError::MissingEntityBinding { .. })
    ));

    let unbound_override = base_tp(vec![
        ColumnPolicy::new(
            "name",
            ColumnRule::Fake {
                key_ref: "fk".to_owned(),
                kind: FakeKind::FirstName,
                link_group: None,
                consistent_with: None,
                email_domain: None,
            },
        )
        .with_entity(EntityType::custom("provider").unwrap()),
    ]);
    assert!(matches!(
        PolicyCompiler::compile(
            &make_policy(EnvironmentTag::LowerEnv, unbound_override),
            &tbl,
            &cls
        ),
        Err(PolicyError::MissingEntityBinding { .. })
    ));

    // 8. Rule-specific InvalidRule checks:
    // - require_utf8 failure on Redact, FPE Tokenize, Fake
    // - require_key_ref empty failure
    // - DateShift max_days == 0 and non-date column
    // - Generalize Zip3 on non-UTF8, YearOnly on non-date, Bucket <= 0, Bucket on Utf8
    let invalid_col_rules = vec![
        ColumnPolicy::new(
            "age",
            ColumnRule::Redact {
                mask_char: '*',
                keep_last: 2,
            },
        ),
        ColumnPolicy::new(
            "age",
            ColumnRule::Tokenize {
                key_ref: "k".to_owned(),
                format_preserving: true,
            },
        ),
        ColumnPolicy::new(
            "ssn",
            ColumnRule::Tokenize {
                key_ref: "   ".to_owned(),
                format_preserving: false,
            },
        ),
        ColumnPolicy::new(
            "age",
            ColumnRule::Fake {
                key_ref: "k".to_owned(),
                kind: FakeKind::FirstName,
                link_group: None,
                consistent_with: None,
                email_domain: None,
            },
        ),
        ColumnPolicy::new(
            "dob",
            ColumnRule::DateShift {
                key_ref: "k".to_owned(),
                max_days: 0,
                entity_type: None,
                generalize_over_89: false,
                consistent_with: None,
            },
        ),
        ColumnPolicy::new(
            "name",
            ColumnRule::DateShift {
                key_ref: "k".to_owned(),
                max_days: 30,
                entity_type: None,
                generalize_over_89: false,
                consistent_with: None,
            },
        ),
        ColumnPolicy::new(
            "age",
            ColumnRule::Generalize {
                mode: GeneralizeMode::Zip3SafeHarbor,
            },
        ),
        ColumnPolicy::new(
            "name",
            ColumnRule::Generalize {
                mode: GeneralizeMode::YearOnly,
            },
        ),
        ColumnPolicy::new(
            "age",
            ColumnRule::Generalize {
                mode: GeneralizeMode::Bucket(0),
            },
        ),
        ColumnPolicy::new(
            "name",
            ColumnRule::Generalize {
                mode: GeneralizeMode::Bucket(10),
            },
        ),
    ];

    for bad_col in invalid_col_rules {
        let p = make_policy(EnvironmentTag::LowerEnv, base_tp(vec![bad_col]));
        assert!(
            matches!(
                PolicyCompiler::compile(&p, &tbl, &cls),
                Err(PolicyError::InvalidRule { .. })
            ),
            "expected InvalidRule"
        );
    }
}

#[test]
fn predicate_lexer_parser_errors_and_ast_helpers() {
    // Valid syntax edge cases: quoted identifier, escaped single quote, `<>`, `!=`, `<`, `>`,
    // negative int, negative float, TRUE, Display, expr(), CompiledRegex::pattern().
    let p = RowPredicate::parse(
        r#""weird col" = 'it''s' OR (num <> -5 AND num != -1 AND score < 3.5 AND score > -1.25 AND flag = TRUE)"#,
    )
    .expect("parse complex predicate");
    assert!(p.to_string().contains("weird col"));
    assert!(matches!(p.expr(), PredicateExpr::Or(_, _)));
    let cols = p.referenced_columns();
    assert!(cols.contains("weird col"));
    assert!(cols.contains("num"));
    assert!(cols.contains("score"));
    assert!(cols.contains("flag"));

    let rlike = RowPredicate::parse("tag RLIKE '^abc$'").expect("rlike");
    if let PredicateExpr::Rlike { regex, .. } = rlike.expr() {
        assert_eq!(regex.pattern(), "^abc$");
    } else {
        panic!("expected Rlike expr");
    }

    // Syntax/lexer error matrix
    let bad_preds = [
        "",
        "   ",
        "a = 1 b = 2",                       // trailing tokens
        "a ! 1",                             // bare `!`
        "a @ 1",                             // unexpected char
        "\"\" = 1",                          // empty quoted ident
        "a = 'unterminated",                 // unterminated string
        "\"unterminated = 1",                // unterminated quoted ident
        "a = -abc",                          // `-` without digits
        "a = 12.",                           // `.` without fractional digits
        "a = 99999999999999999999999999999", // i64 overflow
        "(a = 1",                            // missing `)`
        "= 1",                               // expected column identifier
        "a IS 1",                            // expected NULL after IS
        "a NOT = 1",                         // expected IN after column NOT
        "a RLIKE 123",                       // expected string literal after RLIKE
        "a 123",                             // expected comparison operator
        "a IN 123",                          // expected `(` after IN
        "a IN (1 2)",                        // expected `,` or `)`
        "a = )",                             // expected scalar literal
    ];
    for expr in bad_preds {
        assert!(
            matches!(
                RowPredicate::parse(expr),
                Err(PolicyError::InvalidPredicate { .. })
            ),
            "expected InvalidPredicate for `{expr}`"
        );
    }

    // Exceeding MAX_PREDICATE_TOKENS rejected cleanly.
    let too_many_tokens = std::iter::repeat_n("a = 1", MAX_PREDICATE_TOKENS / 3 + 5)
        .collect::<Vec<_>>()
        .join(" OR ");
    assert!(matches!(
        RowPredicate::parse(too_many_tokens),
        Err(PolicyError::InvalidPredicate { .. })
    ));
}

#[test]
fn predicate_evaluator_covers_all_arrow_types_3vl_and_errors() {
    let schema = Arc::new(Schema::new(vec![
        Field::new("s", DataType::Utf8, true),
        Field::new("ls", DataType::LargeUtf8, true),
        Field::new("b", DataType::Boolean, true),
        Field::new("i8", DataType::Int8, true),
        Field::new("i16", DataType::Int16, true),
        Field::new("i32", DataType::Int32, true),
        Field::new("i64", DataType::Int64, true),
        Field::new("u8", DataType::UInt8, true),
        Field::new("d32", DataType::Date32, true),
        Field::new(
            "ts_us",
            DataType::Timestamp(TimeUnit::Microsecond, None),
            true,
        ),
        Field::new(
            "ts_ns",
            DataType::Timestamp(TimeUnit::Nanosecond, None),
            true,
        ),
        Field::new("f32", DataType::Float32, true),
        Field::new("f64", DataType::Float64, true),
        Field::new("bin", DataType::Binary, true),
    ]));

    let batch = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(StringArray::from(vec![Some("alpha"), Some("beta"), None])),
            Arc::new(LargeStringArray::from(vec![
                Some("alpha"),
                Some("beta"),
                None,
            ])),
            Arc::new(BooleanArray::from(vec![Some(true), Some(false), None])),
            Arc::new(Int8Array::from(vec![Some(-10), Some(10), None])),
            Arc::new(Int16Array::from(vec![Some(-100), Some(100), None])),
            Arc::new(Int32Array::from(vec![Some(1), Some(2), None])),
            Arc::new(Int64Array::from(vec![Some(1000), Some(2000), None])),
            Arc::new(UInt8Array::from(vec![Some(5), Some(50), None])),
            Arc::new(Date32Array::from(vec![Some(10), Some(20), None])),
            Arc::new(TimestampMicrosecondArray::from(vec![
                Some(100),
                Some(200),
                None,
            ])),
            Arc::new(TimestampNanosecondArray::from(vec![
                Some(1000),
                Some(2000),
                None,
            ])),
            Arc::new(Float32Array::from(vec![Some(1.5), Some(2.5), None])),
            Arc::new(Float64Array::from(vec![Some(1.5), Some(2.5), None])),
            Arc::new(BinaryArray::from(vec![Some(b"x".as_slice()), None, None])),
        ],
    )
    .expect("batch");

    // 3VL evaluate() preserves NULL on OR/AND/NOT
    let p_or = RowPredicate::parse("b = false OR s = 'missing'").unwrap();
    let r_or = p_or.evaluate(&batch).unwrap();
    assert!(!r_or.is_null(0) && !r_or.value(0));
    assert!(!r_or.is_null(1) && r_or.value(1));
    assert!(r_or.is_null(2)); // NULL OR NULL -> NULL

    let p_and = RowPredicate::parse("b = true AND s = 'alpha'").unwrap();
    let r_and = p_and.evaluate(&batch).unwrap();
    assert!(r_and.value(0));
    assert!(!r_and.is_null(1) && !r_and.value(1));
    assert!(r_and.is_null(2)); // NULL AND NULL -> NULL

    let p_not = RowPredicate::parse("NOT b = true").unwrap();
    let r_not = p_not.evaluate(&batch).unwrap();
    assert!(!r_not.value(0));
    assert!(r_not.value(1));
    assert!(r_not.is_null(2));

    // LargeUtf8 compare & RLIKE
    let ls_cmp = RowPredicate::parse("ls != 'alpha' AND ls RLIKE '^be'").unwrap();
    let ls_res = ls_cmp.evaluate_mask(&batch).unwrap();
    assert_eq!(
        (0..3).map(|i| ls_res.value(i)).collect::<Vec<_>>(),
        vec![false, true, false]
    );

    // All integer / date / timestamp types with int literal AND float literal
    for (expr, expected) in [
        ("i8 < 0", vec![true, false, false]),
        ("i16 > 0", vec![false, true, false]),
        ("i32 != 1", vec![false, true, false]),
        ("i64 >= 1500.5", vec![false, true, false]),
        ("u8 <= 10.0", vec![true, false, false]),
        ("d32 = 20", vec![false, true, false]),
        ("ts_us > 150", vec![false, true, false]),
        ("ts_ns < 1500", vec![true, false, false]),
        ("f32 = 1.5", vec![true, false, false]),
        ("f32 != 1.5", vec![false, true, false]),
        ("f32 < 2", vec![true, false, false]),
        ("f64 <= 1.5", vec![true, false, false]),
        ("f64 > 2", vec![false, true, false]),
        ("f64 >= 2.5", vec![false, true, false]),
    ] {
        let pred = RowPredicate::parse(expr).expect(expr);
        let mask = pred.evaluate_mask(&batch).expect(expr);
        assert_eq!(
            (0..3).map(|i| mask.value(i)).collect::<Vec<_>>(),
            expected,
            "mismatch for `{expr}`"
        );
    }

    // Evaluation error paths: missing column, type mismatches, unsupported Arrow types
    for bad_eval in [
        "missing_col = 1",
        "s = 123",             // string col vs int literal
        "b = 'true'",          // bool col vs string literal
        "i32 = 'abc'",         // int col vs string literal
        "f64 = 'abc'",         // float col vs string literal
        "bin = 'x'",           // unsupported Binary column in Compare
        "i32 RLIKE '^[0-9]$'", // RLIKE on non-UTF8 column
    ] {
        let pred = RowPredicate::parse(bad_eval).expect(bad_eval);
        assert!(
            matches!(
                pred.evaluate(&batch),
                Err(PolicyError::PredicateEvaluation { .. })
            ),
            "expected PredicateEvaluation error for `{bad_eval}`"
        );
    }
}

#[test]
fn in_list_covers_all_arrow_types_3vl_float_edge_cases_precision_and_errors() {
    let schema = Arc::new(Schema::new(vec![
        Field::new("s", DataType::Utf8, true),
        Field::new("ls", DataType::LargeUtf8, true),
        Field::new("b", DataType::Boolean, true),
        Field::new("i8", DataType::Int8, true),
        Field::new("i16", DataType::Int16, true),
        Field::new("i32", DataType::Int32, true),
        Field::new("i64", DataType::Int64, true),
        Field::new("u8", DataType::UInt8, true),
        Field::new("d32", DataType::Date32, true),
        Field::new(
            "ts_us",
            DataType::Timestamp(TimeUnit::Microsecond, None),
            true,
        ),
        Field::new(
            "ts_ns",
            DataType::Timestamp(TimeUnit::Nanosecond, None),
            true,
        ),
        Field::new("f32", DataType::Float32, true),
        Field::new("f64", DataType::Float64, true),
        Field::new("bin", DataType::Binary, true),
    ]));

    let batch = RecordBatch::try_new(
        Arc::clone(&schema),
        vec![
            Arc::new(StringArray::from(vec![
                Some("alpha"),
                Some("beta"),
                Some("gamma"),
                None,
            ])),
            Arc::new(LargeStringArray::from(vec![
                Some("alpha"),
                Some("beta"),
                Some("gamma"),
                None,
            ])),
            Arc::new(BooleanArray::from(vec![
                Some(true),
                Some(false),
                Some(true),
                None,
            ])),
            Arc::new(Int8Array::from(vec![Some(-10), Some(0), Some(10), None])),
            Arc::new(Int16Array::from(vec![Some(-100), Some(0), Some(100), None])),
            Arc::new(Int32Array::from(vec![Some(1), Some(2), Some(3), None])),
            Arc::new(Int64Array::from(vec![
                Some(9_007_199_254_740_992),
                Some(9_007_199_254_740_993),
                Some(0),
                None,
            ])),
            Arc::new(UInt8Array::from(vec![Some(5), Some(50), Some(200), None])),
            Arc::new(Date32Array::from(vec![Some(10), Some(20), Some(30), None])),
            Arc::new(TimestampMicrosecondArray::from(vec![
                Some(100),
                Some(200),
                Some(300),
                None,
            ])),
            Arc::new(TimestampNanosecondArray::from(vec![
                Some(1000),
                Some(2000),
                Some(3000),
                None,
            ])),
            Arc::new(Float32Array::from(vec![
                Some(-0.0_f32),
                Some(1.5_f32),
                Some(f32::NAN),
                None,
            ])),
            Arc::new(Float64Array::from(vec![
                Some(-0.0_f64),
                Some(2.5_f64),
                Some(f64::NAN),
                None,
            ])),
            Arc::new(BinaryArray::from(vec![
                Some(b"x".as_slice()),
                None,
                None,
                None,
            ])),
        ],
    )
    .expect("batch");

    let collect_3vl = |arr: &BooleanArray| -> Vec<Option<bool>> {
        (0..arr.len())
            .map(|i| (!arr.is_null(i)).then(|| arr.value(i)))
            .collect()
    };

    // Helper: assert IN / NOT IN matches equivalent OR / AND chain and expected 3VL output.
    let cases: Vec<(&str, &str, Vec<Option<bool>>)> = vec![
        (
            "s IN ('alpha', 'gamma', 'alpha')",
            "s = 'alpha' OR s = 'gamma' OR s = 'alpha'",
            vec![Some(true), Some(false), Some(true), None],
        ),
        (
            "s NOT IN ('alpha', 'gamma')",
            "s != 'alpha' AND s != 'gamma'",
            vec![Some(false), Some(true), Some(false), None],
        ),
        (
            "ls IN ('beta', 'missing')",
            "ls = 'beta' OR ls = 'missing'",
            vec![Some(false), Some(true), Some(false), None],
        ),
        (
            "ls NOT IN ('beta', 'missing')",
            "ls != 'beta' AND ls != 'missing'",
            vec![Some(true), Some(false), Some(true), None],
        ),
        (
            "b IN (TRUE, TRUE)",
            "b = TRUE OR b = TRUE",
            vec![Some(true), Some(false), Some(true), None],
        ),
        (
            "b NOT IN (FALSE)",
            "b != FALSE",
            vec![Some(true), Some(false), Some(true), None],
        ),
        (
            "b IN (TRUE, FALSE)",
            "b = TRUE OR b = FALSE",
            vec![Some(true), Some(true), Some(true), None],
        ),
        (
            "b NOT IN (TRUE, FALSE)",
            "b != TRUE AND b != FALSE",
            vec![Some(false), Some(false), Some(false), None],
        ),
        (
            "i8 IN (-10, 10)",
            "i8 = -10 OR i8 = 10",
            vec![Some(true), Some(false), Some(true), None],
        ),
        (
            "i16 NOT IN (-100, 100)",
            "i16 != -100 AND i16 != 100",
            vec![Some(false), Some(true), Some(false), None],
        ),
        (
            "i32 IN (1, 3.0)",
            "i32 = 1 OR i32 = 3.0",
            vec![Some(true), Some(false), Some(true), None],
        ),
        (
            "i32 NOT IN (2.0, 2)",
            "i32 != 2.0 AND i32 != 2",
            vec![Some(true), Some(false), Some(true), None],
        ),
        // Exact i64 equality: 9007199254740992 (2^53) must NOT match 9007199254740993 (2^53 + 1),
        // even when a float literal is also present in the same IN list.
        (
            "i64 IN (9007199254740992, 1.5)",
            "i64 = 9007199254740992 OR i64 = 1.5",
            vec![Some(true), Some(false), Some(false), None],
        ),
        // Float literal 9007199254740992.0 uses IEEE 754 comparison (v as f64 == 2^53),
        // matching both 2^53 and 2^53 + 1 just like eval_compare.
        (
            "i64 IN (9007199254740992.0)",
            "i64 = 9007199254740992.0",
            vec![Some(true), Some(true), Some(false), None],
        ),
        // Negative zero float literal matches integer 0.
        (
            "i64 IN (-0.0)",
            "i64 = -0.0",
            vec![Some(false), Some(false), Some(true), None],
        ),
        (
            "u8 IN (5, 200.0)",
            "u8 = 5 OR u8 = 200.0",
            vec![Some(true), Some(false), Some(true), None],
        ),
        (
            "d32 IN (10, 30)",
            "d32 = 10 OR d32 = 30",
            vec![Some(true), Some(false), Some(true), None],
        ),
        (
            "ts_us IN (100, 300)",
            "ts_us = 100 OR ts_us = 300",
            vec![Some(true), Some(false), Some(true), None],
        ),
        (
            "ts_ns NOT IN (2000)",
            "ts_ns != 2000",
            vec![Some(true), Some(false), Some(true), None],
        ),
        // Float32: -0.0 equals 0 / 0.0, NaN never matches IN and always matches NOT IN.
        (
            "f32 IN (0, 1.5)",
            "f32 = 0 OR f32 = 1.5",
            vec![Some(true), Some(true), Some(false), None],
        ),
        (
            "f32 NOT IN (0.0, 1.5)",
            "f32 != 0.0 AND f32 != 1.5",
            vec![Some(false), Some(false), Some(true), None],
        ),
        // Float64: -0.0 equals 0.0 and 0, NaN never matches.
        (
            "f64 IN (0.0, 2.5)",
            "f64 = 0.0 OR f64 = 2.5",
            vec![Some(true), Some(true), Some(false), None],
        ),
        (
            "f64 NOT IN (0, 2.5)",
            "f64 != 0 AND f64 != 2.5",
            vec![Some(false), Some(false), Some(true), None],
        ),
    ];

    for (in_expr, ref_expr, expected) in cases {
        let p_in = RowPredicate::parse(in_expr).expect(in_expr);
        let p_ref = RowPredicate::parse(ref_expr).expect(ref_expr);
        let got_in = collect_3vl(&p_in.evaluate(&batch).expect(in_expr));
        let got_ref = collect_3vl(&p_ref.evaluate(&batch).expect(ref_expr));
        assert_eq!(got_in, expected, "unexpected 3VL result for `{in_expr}`");
        assert_eq!(
            got_in, got_ref,
            "`{in_expr}` diverged from reference `{ref_expr}`"
        );
        // Also verify evaluate_mask collapses NULL to false identically.
        let mask_in = p_in.evaluate_mask(&batch).expect(in_expr);
        let mask_ref = p_ref.evaluate_mask(&batch).expect(ref_expr);
        assert_eq!(mask_in, mask_ref, "mask diverged for `{in_expr}`");
    }

    // Direct CompiledInList with NaN literal: NaN never matches even against NaN column values.
    let nan_expr = PredicateExpr::InList {
        column: "f64".to_owned(),
        values: CompiledInList::new(vec![Literal::Float(f64::NAN)]),
        negated: false,
    };
    assert_eq!(
        collect_3vl(&nan_expr.evaluate(&batch).expect("nan in")),
        vec![Some(false), Some(false), Some(false), None]
    );
    let not_nan_expr = PredicateExpr::InList {
        column: "f64".to_owned(),
        values: CompiledInList::new(vec![Literal::Float(f64::NAN)]),
        negated: true,
    };
    assert_eq!(
        collect_3vl(&not_nan_expr.evaluate(&batch).expect("nan not in")),
        vec![Some(true), Some(true), Some(true), None]
    );

    // CompiledInList preserves original literal ordering and duplicates.
    let ordered = RowPredicate::parse("s IN ('c', 'a', 'b', 'a')").expect("parse ordered");
    if let PredicateExpr::InList { values, .. } = ordered.expr() {
        assert_eq!(values.len(), 4);
        assert!(!values.is_empty());
        assert_eq!(
            values.values(),
            &[
                Literal::String("c".to_owned()),
                Literal::String("a".to_owned()),
                Literal::String("b".to_owned()),
                Literal::String("a".to_owned()),
            ]
        );
    } else {
        panic!("expected PredicateExpr::InList");
    }

    // Large IN list evaluated across repeated batches.
    let large_vals = (0..200)
        .map(|i| i.to_string())
        .collect::<Vec<_>>()
        .join(", ");
    let large_pred = RowPredicate::parse(format!("i32 IN ({large_vals})")).expect("large IN");
    for _ in 0..5 {
        let got = collect_3vl(&large_pred.evaluate(&batch).expect("large eval"));
        assert_eq!(got, vec![Some(true), Some(true), Some(true), None]);
    }

    // Strict type-mismatch and unsupported column errors (including mixed-category lists).
    let empty_batch = RecordBatch::new_empty(schema);
    for bad_in in [
        "missing_col IN (1, 2)",
        "s IN (1, 2)",
        "s IN ('alpha', 1)",
        "ls IN ('alpha', TRUE)",
        "b IN ('true')",
        "b IN (TRUE, 1)",
        "i8 IN ('1')",
        "i32 IN (1, '2')",
        "i64 IN (1, TRUE)",
        "f32 IN ('1.5')",
        "f64 IN (1.5, FALSE)",
        "bin IN ('x')",
    ] {
        let pred = RowPredicate::parse(bad_in).expect(bad_in);
        assert!(
            matches!(
                pred.evaluate(&batch),
                Err(PolicyError::PredicateEvaluation { .. })
            ),
            "expected PredicateEvaluation error for `{bad_in}`"
        );
        // Type validation must also fire on empty (0-row) batches.
        assert!(
            matches!(
                pred.evaluate(&empty_batch),
                Err(PolicyError::PredicateEvaluation { .. })
            ),
            "expected PredicateEvaluation error on empty batch for `{bad_in}`"
        );
    }
}

#[test]
fn compiler_validates_fake_link_groups_format_key_ref_and_entity_type() {
    let tid = TableId::new("dbo", "Patients");
    let tbl = TableMeta {
        id: tid.clone(),
        columns: vec![
            col(0, "patient_id", LogicalType::Int64, false),
            col(1, "member_id", LogicalType::Int64, false),
            col(2, "first_name", LogicalType::Utf8, true),
            col(3, "last_name", LogicalType::Utf8, true),
            col(4, "full_name", LogicalType::Utf8, true),
            col(5, "email", LogicalType::Utf8, true),
            col(6, "emergency_name", LogicalType::Utf8, true),
        ],
        primary_key: vec!["patient_id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: None,
        estimated_bytes: None,
    };
    let cls: BTreeMap<String, ClassificationLabel> = [
        ("patient_id", ClassificationLabel::Public),
        ("member_id", ClassificationLabel::Public),
        ("first_name", ClassificationLabel::PhiDirect),
        ("last_name", ClassificationLabel::PhiDirect),
        ("full_name", ClassificationLabel::PhiDirect),
        ("email", ClassificationLabel::PhiDirect),
        ("emergency_name", ClassificationLabel::PhiDirect),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_owned(), v))
    .collect();

    let make_tp = |columns: Vec<ColumnPolicy>| TablePolicy {
        mode: unbak_policy::TableMode::DeIdentify,
        table: tid.clone(),
        columns,
        row_rules: vec![],
        entity_binding: Some(EntityBinding {
            table: tid.clone(),
            primary_entity: EntityType::Patient,
            key_column: "patient_id".to_owned(),
            link_entity: None,
        }),
        extra_entity_keys: BTreeMap::from([(EntityType::Member, "member_id".to_owned())]),
        incremental: None,
        where_filter: None,
    };

    // Valid: two distinct link groups on the same table (including whitespace trimming).
    let valid_policy = PolicySpec {
        subsetting: None,
        id: "pol-link-groups".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![make_tp(vec![
            ColumnPolicy::new(
                "first_name",
                ColumnRule::Fake {
                    key_ref: "k-fake".to_owned(),
                    kind: FakeKind::FirstName,
                    link_group: Some(" patient_identity ".to_owned()),
                    consistent_with: None,
                    email_domain: None,
                },
            ),
            ColumnPolicy::new(
                "last_name",
                ColumnRule::Fake {
                    key_ref: "k-fake".to_owned(),
                    kind: FakeKind::LastName,
                    link_group: Some("patient_identity".to_owned()),
                    consistent_with: None,
                    email_domain: None,
                },
            ),
            ColumnPolicy::new(
                "full_name",
                ColumnRule::Fake {
                    key_ref: "k-fake".to_owned(),
                    kind: FakeKind::FullName,
                    link_group: Some("patient_identity".to_owned()),
                    consistent_with: None,
                    email_domain: None,
                },
            ),
            ColumnPolicy::new(
                "email",
                ColumnRule::Fake {
                    key_ref: "k-fake".to_owned(),
                    kind: FakeKind::Email,
                    link_group: Some("patient_identity".to_owned()),
                    consistent_with: None,
                    email_domain: None,
                },
            ),
            ColumnPolicy::new(
                "emergency_name",
                ColumnRule::Fake {
                    key_ref: "k-other".to_owned(),
                    kind: FakeKind::FullName,
                    link_group: Some("emergency-contact_1".to_owned()),
                    consistent_with: None,
                    email_domain: None,
                },
            ),
        ])],
        virtual_foreign_keys: Vec::new(),
    };
    let compiled = PolicyCompiler::compile(&valid_policy, &tbl, &cls).expect("valid link groups");
    assert_eq!(
        compiled.output_columns[0].link_group.as_deref(),
        Some("patient_identity")
    );
    assert_eq!(
        compiled.output_columns[4].link_group.as_deref(),
        Some("emergency-contact_1")
    );

    // Invalid link_group names: empty, whitespace, space inside, invalid char, > 64 chars.
    let too_long = "a".repeat(65);
    for bad in [
        "",
        "   ",
        "bad group",
        "patient$id",
        "a/b",
        too_long.as_str(),
    ] {
        let p = PolicySpec {
            subsetting: None,
            id: "pol-bad-group".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![make_tp(vec![ColumnPolicy::new(
                "first_name",
                ColumnRule::Fake {
                    key_ref: "k-fake".to_owned(),
                    kind: FakeKind::FirstName,
                    link_group: Some(bad.to_owned()),
                    consistent_with: None,
                    email_domain: None,
                },
            )])],
            virtual_foreign_keys: Vec::new(),
        };
        assert!(
            matches!(
                PolicyCompiler::compile(&p, &tbl, &cls),
                Err(PolicyError::InvalidRule { .. })
            ),
            "expected InvalidRule for bad link_group `{bad}`"
        );
    }

    // Mismatched key_ref within same link_group.
    let bad_key = PolicySpec {
        subsetting: None,
        id: "pol-bad-key".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![make_tp(vec![
            ColumnPolicy::new(
                "first_name",
                ColumnRule::Fake {
                    key_ref: "k-fake-1".to_owned(),
                    kind: FakeKind::FirstName,
                    link_group: Some("patient_identity".to_owned()),
                    consistent_with: None,
                    email_domain: None,
                },
            ),
            ColumnPolicy::new(
                "last_name",
                ColumnRule::Fake {
                    key_ref: "k-fake-2".to_owned(),
                    kind: FakeKind::LastName,
                    link_group: Some("patient_identity".to_owned()),
                    consistent_with: None,
                    email_domain: None,
                },
            ),
        ])],
        virtual_foreign_keys: Vec::new(),
    };
    let err = PolicyCompiler::compile(&bad_key, &tbl, &cls).unwrap_err();
    assert!(
        matches!(err, PolicyError::InvalidRule { ref reason, .. } if reason.contains("key_ref")),
        "expected mismatched key_ref error, got {err:?}"
    );

    // Mismatched entity_type within same link_group.
    let bad_entity = PolicySpec {
        subsetting: None,
        id: "pol-bad-entity".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![make_tp(vec![
            ColumnPolicy::new(
                "first_name",
                ColumnRule::Fake {
                    key_ref: "k-fake".to_owned(),
                    kind: FakeKind::FirstName,
                    link_group: Some("patient_identity".to_owned()),
                    consistent_with: None,
                    email_domain: None,
                },
            ),
            ColumnPolicy::new(
                "last_name",
                ColumnRule::Fake {
                    key_ref: "k-fake".to_owned(),
                    kind: FakeKind::LastName,
                    link_group: Some("patient_identity".to_owned()),
                    consistent_with: None,
                    email_domain: None,
                },
            )
            .with_entity(EntityType::Member),
        ])],
        virtual_foreign_keys: Vec::new(),
    };
    let err = PolicyCompiler::compile(&bad_entity, &tbl, &cls).unwrap_err();
    assert!(
        matches!(err, PolicyError::InvalidRule { ref reason, .. } if reason.contains("entity_type")),
        "expected mismatched entity_type error, got {err:?}"
    );
}

#[test]
fn categorical_custom_categorical_and_new_fake_kinds_validation() {
    use unbak_policy::{CustomCategoryValue, TableMode};

    let tbl = rich_table_meta();
    let cls = rich_classifications();
    let make_policy = |cols: Vec<ColumnPolicy>| PolicySpec {
        subsetting: None,
        id: "pol-cat".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            table: tbl.id.clone(),
            mode: TableMode::default(),
            columns: cols,
            row_rules: vec![],
            entity_binding: Some(EntityBinding {
                table: tbl.id.clone(),
                primary_entity: EntityType::Patient,
                key_column: "patient_id".to_owned(),
                link_entity: None,
            }),
            extra_entity_keys: BTreeMap::new(),
            incremental: None,
            where_filter: None,
        }],
        virtual_foreign_keys: Vec::new(),
    };

    // Valid: Categorical on quasi-identifier + CustomCategorical on phi.direct + new FakeKinds.
    let valid = make_policy(vec![
        ColumnPolicy::new("patient_id", ColumnRule::Keep),
        ColumnPolicy::new("member_id", ColumnRule::Keep),
        ColumnPolicy::new(
            "name",
            ColumnRule::CustomCategorical {
                values: vec![
                    CustomCategoryValue {
                        value: "Gold".into(),
                        weight: Some(60),
                    },
                    CustomCategoryValue {
                        value: "Silver".into(),
                        weight: Some(40),
                    },
                ],
                consistent: true,
                key_ref: Some("k-cat".to_owned()),
                consistent_with: None,
            },
        ),
        ColumnPolicy::new(
            "ssn",
            ColumnRule::Fake {
                key_ref: "k-fake".to_owned(),
                kind: FakeKind::Ssn,
                link_group: None,
                consistent_with: None,
                email_domain: None,
            },
        ),
        ColumnPolicy::new("dob", ColumnRule::Null),
        ColumnPolicy::new("ts_us", ColumnRule::Null),
        ColumnPolicy::new("ts_ns", ColumnRule::Null),
        ColumnPolicy::new("age", ColumnRule::Null),
        ColumnPolicy::new("score", ColumnRule::Keep),
        ColumnPolicy::new(
            "zip",
            ColumnRule::Categorical {
                consistent: false,
                key_ref: None,
                max_categories: Some(500),
                consistent_with: None,
                partition_by: Vec::new(),
                max_partitions: None,
                differential_privacy: false,
                dp_epsilon: None,
                dp_min_category_count: None,
            },
        ),
        ColumnPolicy::new(
            "tag",
            ColumnRule::Fake {
                key_ref: "k-fake".to_owned(),
                kind: FakeKind::CreditCard,
                link_group: None,
                consistent_with: None,
                email_domain: None,
            },
        ),
        ColumnPolicy::new(
            "secret_val",
            ColumnRule::Fake {
                key_ref: "k-fake".to_owned(),
                kind: FakeKind::Uuid,
                link_group: None,
                consistent_with: None,
                email_domain: None,
            },
        ),
    ]);
    let compiled = PolicyCompiler::compile(&valid, &tbl, &cls).expect("valid policy must compile");
    assert!(compiled.required_key_refs.contains("k-cat"));
    assert!(compiled.required_key_refs.contains("k-fake"));

    // Categorical on phi.direct in lower-env must be rejected.
    let mut bad_phi_cat = valid.clone();
    bad_phi_cat.tables[0].columns[2] = ColumnPolicy::new(
        "name",
        ColumnRule::Categorical {
            consistent: false,
            key_ref: None,
            max_categories: None,
            consistent_with: None,
            partition_by: Vec::new(),
            max_partitions: None,
            differential_privacy: false,
            dp_epsilon: None,
            dp_min_category_count: None,
        },
    );
    let err = PolicyCompiler::compile(&bad_phi_cat, &tbl, &cls).unwrap_err();
    assert!(
        matches!(err, PolicyError::LowerEnvKeepForbidden { .. }),
        "expected LowerEnvKeepForbidden for categorical on phi.direct, got {err:?}"
    );

    // Categorical on secret in lower-env must be rejected.
    let mut bad_secret_cat = valid.clone();
    bad_secret_cat.tables[0].columns[11] = ColumnPolicy::new(
        "secret_val",
        ColumnRule::Categorical {
            consistent: false,
            key_ref: None,
            max_categories: None,
            consistent_with: None,
            partition_by: Vec::new(),
            max_partitions: None,
            differential_privacy: false,
            dp_epsilon: None,
            dp_min_category_count: None,
        },
    );
    let err = PolicyCompiler::compile(&bad_secret_cat, &tbl, &cls).unwrap_err();
    assert!(
        matches!(err, PolicyError::LowerEnvKeepForbidden { .. }),
        "expected LowerEnvKeepForbidden for categorical on secret, got {err:?}"
    );

    // Empty CustomCategorical values must be rejected.
    let mut empty_vals = valid.clone();
    empty_vals.tables[0].columns[2] = ColumnPolicy::new(
        "name",
        ColumnRule::CustomCategorical {
            values: vec![],
            consistent: false,
            key_ref: None,
            consistent_with: None,
        },
    );
    let err = PolicyCompiler::compile(&empty_vals, &tbl, &cls).unwrap_err();
    assert!(
        matches!(err, PolicyError::InvalidRule { .. }),
        "expected InvalidRule for empty values, got {err:?}"
    );

    // Zero weight must be rejected.
    let mut zero_weight = valid.clone();
    zero_weight.tables[0].columns[2] = ColumnPolicy::new(
        "name",
        ColumnRule::CustomCategorical {
            values: vec![CustomCategoryValue {
                value: "Gold".into(),
                weight: Some(0),
            }],
            consistent: false,
            key_ref: None,
            consistent_with: None,
        },
    );
    let err = PolicyCompiler::compile(&zero_weight, &tbl, &cls).unwrap_err();
    assert!(
        matches!(err, PolicyError::InvalidRule { .. }),
        "expected InvalidRule for zero weight, got {err:?}"
    );

    // key_ref without consistent: true must be rejected.
    let mut bad_key_ref = valid;
    bad_key_ref.tables[0].columns[9] = ColumnPolicy::new(
        "zip",
        ColumnRule::Categorical {
            consistent: false,
            key_ref: Some("k-cat".to_owned()),
            max_categories: None,
            consistent_with: None,
            partition_by: Vec::new(),
            max_partitions: None,
            differential_privacy: false,
            dp_epsilon: None,
            dp_min_category_count: None,
        },
    );
    let err = PolicyCompiler::compile(&bad_key_ref, &tbl, &cls).unwrap_err();
    assert!(
        matches!(err, PolicyError::InvalidRule { .. }),
        "expected InvalidRule for key_ref with consistent=false, got {err:?}"
    );
}

#[test]
fn generalize_temporal_granularities_compile_and_reject_date32_subday() {
    let tbl = rich_table_meta();
    let cls = rich_classifications();
    let make_policy = |cols: Vec<ColumnPolicy>| PolicySpec {
        subsetting: None,
        virtual_foreign_keys: Vec::new(),
        id: "temporal-gen-pol".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            mode: unbak_policy::TableMode::DeIdentify,
            table: TableId::new("dbo", "clinical"),
            columns: cols,
            row_rules: vec![],
            entity_binding: None,
            extra_entity_keys: BTreeMap::new(),
            incremental: None,
            where_filter: None,
        }],
    };

    // Serde wire-format roundtrip for all six temporal granularities.
    let wire_cases = [
        (GeneralizeMode::YearOnly, "\"year_only\""),
        (GeneralizeMode::MonthOnly, "\"month_only\""),
        (GeneralizeMode::DayOnly, "\"day_only\""),
        (GeneralizeMode::HourOnly, "\"hour_only\""),
        (GeneralizeMode::MinuteOnly, "\"minute_only\""),
        (GeneralizeMode::SecondOnly, "\"second_only\""),
    ];
    for (mode, expected_json) in wire_cases {
        let json = serde_json::to_string(&mode).expect("serialize GeneralizeMode");
        assert_eq!(json, expected_json);
        let parsed: GeneralizeMode =
            serde_json::from_str(&json).expect("deserialize GeneralizeMode");
        assert_eq!(parsed, mode);
    }

    // Date-level granularities succeed on Date32, TimestampMicrosecond, and TimestampNanosecond.
    for mode in [
        GeneralizeMode::YearOnly,
        GeneralizeMode::MonthOnly,
        GeneralizeMode::DayOnly,
    ] {
        for col_name in ["dob", "ts_us", "ts_ns"] {
            let p = make_policy(vec![ColumnPolicy::new(
                col_name,
                ColumnRule::Generalize { mode },
            )]);
            PolicyCompiler::compile(&p, &tbl, &cls)
                .unwrap_or_else(|e| panic!("expected {mode:?} on {col_name} to compile: {e}"));
        }
    }

    // Sub-day granularities succeed on TimestampMicrosecond and TimestampNanosecond.
    for mode in [
        GeneralizeMode::HourOnly,
        GeneralizeMode::MinuteOnly,
        GeneralizeMode::SecondOnly,
    ] {
        for col_name in ["ts_us", "ts_ns"] {
            let p = make_policy(vec![ColumnPolicy::new(
                col_name,
                ColumnRule::Generalize { mode },
            )]);
            PolicyCompiler::compile(&p, &tbl, &cls)
                .unwrap_or_else(|e| panic!("expected {mode:?} on {col_name} to compile: {e}"));
        }
    }

    // Sub-day granularities must be rejected on Date32 with a clear InvalidRule error.
    for mode in [
        GeneralizeMode::HourOnly,
        GeneralizeMode::MinuteOnly,
        GeneralizeMode::SecondOnly,
    ] {
        let p = make_policy(vec![ColumnPolicy::new(
            "dob",
            ColumnRule::Generalize { mode },
        )]);
        let err = PolicyCompiler::compile(&p, &tbl, &cls).unwrap_err();
        match err {
            PolicyError::InvalidRule { column, reason, .. } => {
                assert_eq!(column, "dob");
                assert!(
                    reason.contains("TimestampMicrosecond or TimestampNanosecond"),
                    "unexpected reason for {mode:?} on Date32: {reason}"
                );
            }
            other => panic!("expected InvalidRule for {mode:?} on Date32, got {other:?}"),
        }
    }

    // Non-temporal columns must reject all temporal granularities.
    for mode in [
        GeneralizeMode::MonthOnly,
        GeneralizeMode::DayOnly,
        GeneralizeMode::HourOnly,
        GeneralizeMode::MinuteOnly,
        GeneralizeMode::SecondOnly,
    ] {
        let p = make_policy(vec![ColumnPolicy::new(
            "name",
            ColumnRule::Generalize { mode },
        )]);
        assert!(
            matches!(
                PolicyCompiler::compile(&p, &tbl, &cls),
                Err(PolicyError::InvalidRule { .. })
            ),
            "expected InvalidRule for {mode:?} on Utf8"
        );
    }
}

#[test]
fn partitioned_categorical_validation_hidden_helpers_and_cycles() {
    use unbak_policy::{
        DEFAULT_MAX_CATEGORICAL_PARTITIONS, MAX_CATEGORICAL_PARTITIONS_LIMIT,
        validate_max_partitions,
    };

    assert_eq!(
        validate_max_partitions(None).unwrap(),
        DEFAULT_MAX_CATEGORICAL_PARTITIONS
    );
    assert_eq!(validate_max_partitions(Some(1)).unwrap(), 1);
    assert_eq!(
        validate_max_partitions(Some(MAX_CATEGORICAL_PARTITIONS_LIMIT)).unwrap(),
        MAX_CATEGORICAL_PARTITIONS_LIMIT
    );
    assert!(validate_max_partitions(Some(0)).is_err());
    assert!(validate_max_partitions(Some(MAX_CATEGORICAL_PARTITIONS_LIMIT + 1)).is_err());

    let tbl = TableMeta {
        id: TableId::new("dbo", "encounters"),
        columns: vec![
            col(0, "encounter_id", LogicalType::Int64, false),
            col(1, "department", LogicalType::Utf8, false),
            col(2, "age_band", LogicalType::Utf8, true),
            col(3, "region_code", LogicalType::Utf8, true),
            col(4, "diagnosis_code", LogicalType::Utf8, true),
            col(5, "sub_diagnosis", LogicalType::Utf8, true),
            col(6, "patient_name", LogicalType::Utf8, false),
        ],
        primary_key: vec!["encounter_id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: None,
        estimated_bytes: None,
    };
    let cls = BTreeMap::from([
        ("encounter_id".to_owned(), ClassificationLabel::Public),
        ("department".to_owned(), ClassificationLabel::PhiQuasi),
        ("age_band".to_owned(), ClassificationLabel::PhiQuasi),
        ("region_code".to_owned(), ClassificationLabel::PhiQuasi),
        ("diagnosis_code".to_owned(), ClassificationLabel::PhiQuasi),
        ("sub_diagnosis".to_owned(), ClassificationLabel::PhiQuasi),
        ("patient_name".to_owned(), ClassificationLabel::PhiDirect),
    ]);
    let policy_with_cols = |columns: Vec<ColumnPolicy>| PolicySpec {
        id: "pol-part".to_owned(),
        virtual_foreign_keys: Vec::new(),
        version: 1,
        environment: EnvironmentTag::LowerEnv,
        state: PolicyState::Approved,
        tables: vec![TablePolicy {
            table: TableId::new("dbo", "encounters"),
            mode: unbak_policy::TableMode::DeIdentify,
            incremental: None,
            entity_binding: None,
            extra_entity_keys: BTreeMap::new(),
            columns,
            row_rules: vec![],
            where_filter: None,
        }],
        subsetting: None,
    };

    // Valid: partition by Keep column (`department`) + hidden source column (`region_code`),
    // and chain `sub_diagnosis` partitioned by Categorical `diagnosis_code`.
    let valid = policy_with_cols(vec![
        ColumnPolicy::new("encounter_id", ColumnRule::Keep),
        ColumnPolicy::new("department", ColumnRule::Keep),
        ColumnPolicy::new(
            "diagnosis_code",
            ColumnRule::Categorical {
                consistent: false,
                key_ref: None,
                max_categories: Some(500),
                consistent_with: None,
                partition_by: vec!["department".to_owned(), "region_code".to_owned()],
                max_partitions: Some(512),
                differential_privacy: false,
                dp_epsilon: None,
                dp_min_category_count: None,
            },
        ),
        ColumnPolicy::new(
            "sub_diagnosis",
            ColumnRule::Categorical {
                consistent: false,
                key_ref: None,
                max_categories: None,
                consistent_with: None,
                partition_by: vec!["diagnosis_code".to_owned()],
                max_partitions: None,
                differential_privacy: false,
                dp_epsilon: None,
                dp_min_category_count: None,
            },
        ),
    ]);

    // YAML roundtrip preserves partition_by & max_partitions.
    let json = serde_json::to_string(&valid).expect("serialize policy JSON");
    let parsed: PolicySpec = serde_json::from_str(&json).expect("deserialize policy JSON");
    assert_eq!(parsed, valid);

    let compiled = PolicyCompiler::compile(&valid, &tbl, &cls).expect("valid policy must compile");
    assert!(
        compiled.hidden_columns.contains(&"region_code".to_owned()),
        "hidden partition column must be projected into hidden_columns"
    );
    assert!(
        !compiled
            .output_columns
            .iter()
            .any(|c| c.name == "region_code"),
        "hidden partition column must not appear in output_columns"
    );
    assert!(
        compiled
            .selection
            .projection
            .columns()
            .contains(&"region_code".to_owned()),
        "hidden partition column must be in source projection"
    );

    // Reject self-reference.
    let self_ref = policy_with_cols(vec![ColumnPolicy::new(
        "diagnosis_code",
        ColumnRule::Categorical {
            consistent: false,
            key_ref: None,
            max_categories: None,
            consistent_with: None,
            partition_by: vec!["diagnosis_code".to_owned()],
            max_partitions: None,
            differential_privacy: false,
            dp_epsilon: None,
            dp_min_category_count: None,
        },
    )]);
    assert!(matches!(
        PolicyCompiler::compile(&self_ref, &tbl, &cls).unwrap_err(),
        PolicyError::InvalidRule { .. }
    ));

    // Reject unknown column.
    let unknown_col = policy_with_cols(vec![ColumnPolicy::new(
        "diagnosis_code",
        ColumnRule::Categorical {
            consistent: false,
            key_ref: None,
            max_categories: None,
            consistent_with: None,
            partition_by: vec!["nonexistent_col".to_owned()],
            max_partitions: None,
            differential_privacy: false,
            dp_epsilon: None,
            dp_min_category_count: None,
        },
    )]);
    assert!(matches!(
        PolicyCompiler::compile(&unknown_col, &tbl, &cls).unwrap_err(),
        PolicyError::UnknownColumn { .. }
    ));

    // Reject duplicates.
    let dup_col = policy_with_cols(vec![
        ColumnPolicy::new("department", ColumnRule::Keep),
        ColumnPolicy::new(
            "diagnosis_code",
            ColumnRule::Categorical {
                consistent: false,
                key_ref: None,
                max_categories: None,
                consistent_with: None,
                partition_by: vec!["department".to_owned(), "department".to_owned()],
                max_partitions: None,
                differential_privacy: false,
                dp_epsilon: None,
                dp_min_category_count: None,
            },
        ),
    ]);
    assert!(matches!(
        PolicyCompiler::compile(&dup_col, &tbl, &cls).unwrap_err(),
        PolicyError::InvalidRule { .. }
    ));

    // Reject disallowed rule type on partition column (e.g. Tokenize).
    let bad_rule_type = policy_with_cols(vec![
        ColumnPolicy::new(
            "department",
            ColumnRule::Tokenize {
                key_ref: "k-tok".to_owned(),
                format_preserving: false,
            },
        ),
        ColumnPolicy::new(
            "diagnosis_code",
            ColumnRule::Categorical {
                consistent: false,
                key_ref: None,
                max_categories: None,
                consistent_with: None,
                partition_by: vec!["department".to_owned()],
                max_partitions: None,
                differential_privacy: false,
                dp_epsilon: None,
                dp_min_category_count: None,
            },
        ),
    ]);
    assert!(matches!(
        PolicyCompiler::compile(&bad_rule_type, &tbl, &cls).unwrap_err(),
        PolicyError::InvalidRule { .. }
    ));

    // Reject 2-node dependency cycle: diagnosis_code <-> sub_diagnosis.
    let cycle_2 = policy_with_cols(vec![
        ColumnPolicy::new(
            "diagnosis_code",
            ColumnRule::Categorical {
                consistent: false,
                key_ref: None,
                max_categories: None,
                consistent_with: None,
                partition_by: vec!["sub_diagnosis".to_owned()],
                max_partitions: None,
                differential_privacy: false,
                dp_epsilon: None,
                dp_min_category_count: None,
            },
        ),
        ColumnPolicy::new(
            "sub_diagnosis",
            ColumnRule::Categorical {
                consistent: false,
                key_ref: None,
                max_categories: None,
                consistent_with: None,
                partition_by: vec!["diagnosis_code".to_owned()],
                max_partitions: None,
                differential_privacy: false,
                dp_epsilon: None,
                dp_min_category_count: None,
            },
        ),
    ]);
    assert!(matches!(
        PolicyCompiler::compile(&cycle_2, &tbl, &cls).unwrap_err(),
        PolicyError::InvalidRule { .. }
    ));

    // Reject 3-node dependency cycle: age_band -> diagnosis_code -> sub_diagnosis -> age_band.
    let cycle_3 = policy_with_cols(vec![
        ColumnPolicy::new(
            "age_band",
            ColumnRule::Categorical {
                consistent: false,
                key_ref: None,
                max_categories: None,
                consistent_with: None,
                partition_by: vec!["diagnosis_code".to_owned()],
                max_partitions: None,
                differential_privacy: false,
                dp_epsilon: None,
                dp_min_category_count: None,
            },
        ),
        ColumnPolicy::new(
            "diagnosis_code",
            ColumnRule::Categorical {
                consistent: false,
                key_ref: None,
                max_categories: None,
                consistent_with: None,
                partition_by: vec!["sub_diagnosis".to_owned()],
                max_partitions: None,
                differential_privacy: false,
                dp_epsilon: None,
                dp_min_category_count: None,
            },
        ),
        ColumnPolicy::new(
            "sub_diagnosis",
            ColumnRule::Categorical {
                consistent: false,
                key_ref: None,
                max_categories: None,
                consistent_with: None,
                partition_by: vec!["age_band".to_owned()],
                max_partitions: None,
                differential_privacy: false,
                dp_epsilon: None,
                dp_min_category_count: None,
            },
        ),
    ]);
    assert!(matches!(
        PolicyCompiler::compile(&cycle_3, &tbl, &cls).unwrap_err(),
        PolicyError::InvalidRule { .. }
    ));

    // Reject max_partitions out of bounds.
    let bad_cap = policy_with_cols(vec![
        ColumnPolicy::new("department", ColumnRule::Keep),
        ColumnPolicy::new(
            "diagnosis_code",
            ColumnRule::Categorical {
                consistent: false,
                key_ref: None,
                max_categories: None,
                consistent_with: None,
                partition_by: vec!["department".to_owned()],
                max_partitions: Some(10_001),
                differential_privacy: false,
                dp_epsilon: None,
                dp_min_category_count: None,
            },
        ),
    ]);
    assert!(matches!(
        PolicyCompiler::compile(&bad_cap, &tbl, &cls).unwrap_err(),
        PolicyError::InvalidRule { .. }
    ));
}

#[test]
fn continuous_policy_compilation_and_guardrails() {
    let tbl = TableMeta {
        id: TableId::new("hr", "employees"),
        columns: vec![
            col(0, "emp_id", LogicalType::Int64, false),
            col(1, "department", LogicalType::Utf8, false),
            col(2, "salary", LogicalType::Float64, true),
            col(
                3,
                "bonus",
                LogicalType::Decimal {
                    precision: 10,
                    scale: 2,
                },
                true,
            ),
            col(4, "notes", LogicalType::Utf8, true),
            col(5, "payload", LogicalType::Utf8, true),
        ],
        primary_key: vec!["emp_id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: None,
        estimated_bytes: None,
    };
    let cls_direct = BTreeMap::from([
        ("emp_id".to_owned(), ClassificationLabel::Public),
        ("department".to_owned(), ClassificationLabel::Public),
        ("salary".to_owned(), ClassificationLabel::PhiDirect),
        ("bonus".to_owned(), ClassificationLabel::PhiQuasi),
        ("notes".to_owned(), ClassificationLabel::PhiQuasi),
        ("payload".to_owned(), ClassificationLabel::PhiQuasi),
    ]);
    let cls_quasi = BTreeMap::from([
        ("emp_id".to_owned(), ClassificationLabel::Public),
        ("department".to_owned(), ClassificationLabel::Public),
        ("salary".to_owned(), ClassificationLabel::PhiQuasi),
        ("bonus".to_owned(), ClassificationLabel::PhiQuasi),
        ("notes".to_owned(), ClassificationLabel::PhiQuasi),
        ("payload".to_owned(), ClassificationLabel::PhiQuasi),
    ]);

    let make_policy = |env: EnvironmentTag, columns: Vec<ColumnPolicy>| PolicySpec {
        id: "pol-cont".to_owned(),
        virtual_foreign_keys: Vec::new(),
        version: 1,
        environment: env,
        state: PolicyState::Approved,
        tables: vec![TablePolicy {
            table: TableId::new("hr", "employees"),
            mode: unbak_policy::TableMode::DeIdentify,
            incremental: None,
            entity_binding: Some(unbak_policy::EntityBinding {
                table: TableId::new("hr", "employees"),
                primary_entity: EntityType::custom("employee").unwrap(),
                key_column: "emp_id".to_owned(),
                link_entity: None,
            }),
            extra_entity_keys: BTreeMap::new(),
            columns,
            row_rules: vec![],
            where_filter: None,
        }],
        subsetting: None,
    };

    // Valid linked multivariate DP continuous rule on phi.direct in lower env.
    let valid_dp = make_policy(
        EnvironmentTag::LowerEnv,
        vec![
            ColumnPolicy::new("emp_id", ColumnRule::Keep),
            ColumnPolicy::new("department", ColumnRule::Keep),
            ColumnPolicy::new(
                "salary",
                ColumnRule::Continuous {
                    link_group: Some("comp_pair".to_owned()),
                    partition_by: vec!["department".to_owned()],
                    max_partitions: Some(128),
                    min: Some(unbak_policy::FiniteF64::new(30_000.0).unwrap()),
                    max: Some(unbak_policy::FiniteF64::new(300_000.0).unwrap()),
                    differential_privacy: true,
                    epsilon: Some(unbak_policy::FiniteF64::new(1.0).unwrap()),
                    min_partition_size: Some(25),
                    consistent: true,
                    key_ref: Some("k-cont".to_owned()),
                    consistent_with: None,
                    preserve_nulls: true,
                },
            ),
            ColumnPolicy::new(
                "bonus",
                ColumnRule::Continuous {
                    link_group: Some("comp_pair".to_owned()),
                    partition_by: vec!["department".to_owned()],
                    max_partitions: Some(128),
                    min: Some(unbak_policy::FiniteF64::new(0.0).unwrap()),
                    max: Some(unbak_policy::FiniteF64::new(80_000.0).unwrap()),
                    differential_privacy: true,
                    epsilon: Some(unbak_policy::FiniteF64::new(1.0).unwrap()),
                    min_partition_size: Some(25),
                    consistent: true,
                    key_ref: Some("k-cont".to_owned()),
                    consistent_with: None,
                    preserve_nulls: true,
                },
            ),
        ],
    );
    let plan = PolicyCompiler::compile(&valid_dp, &tbl, &cls_direct).expect("valid DP continuous");
    assert!(plan.required_key_refs.contains("k-cont"));

    // Lower-env guardrail unconditionally blocks continuous on `secret` even with valid DP.
    let mut cls_secret = cls_direct.clone();
    cls_secret.insert("salary".to_owned(), ClassificationLabel::Secret);
    assert!(matches!(
        PolicyCompiler::compile(&valid_dp, &tbl, &cls_secret).unwrap_err(),
        PolicyError::LowerEnvKeepForbidden { .. }
    ));

    // Lower-env guardrail blocks weak DP continuous (epsilon > 2.0 or min_partition_size < 25)
    // on phi.direct.
    let weak_dp = make_policy(
        EnvironmentTag::LowerEnv,
        vec![
            ColumnPolicy::new("emp_id", ColumnRule::Keep),
            ColumnPolicy::new(
                "salary",
                ColumnRule::Continuous {
                    link_group: None,
                    partition_by: vec![],
                    max_partitions: None,
                    min: Some(unbak_policy::FiniteF64::new(0.0).unwrap()),
                    max: Some(unbak_policy::FiniteF64::new(100.0).unwrap()),
                    differential_privacy: true,
                    epsilon: Some(unbak_policy::FiniteF64::new(5.0).unwrap()),
                    min_partition_size: Some(25),
                    consistent: false,
                    key_ref: None,
                    consistent_with: None,
                    preserve_nulls: true,
                },
            ),
        ],
    );
    assert!(matches!(
        PolicyCompiler::compile(&weak_dp, &tbl, &cls_direct).unwrap_err(),
        PolicyError::LowerEnvKeepForbidden { .. }
    ));

    // Lower-env guardrail blocks non-DP continuous on phi.direct.
    let blocked_non_dp = make_policy(
        EnvironmentTag::LowerEnv,
        vec![
            ColumnPolicy::new("emp_id", ColumnRule::Keep),
            ColumnPolicy::new(
                "salary",
                ColumnRule::Continuous {
                    link_group: None,
                    partition_by: vec![],
                    max_partitions: None,
                    min: None,
                    max: None,
                    differential_privacy: false,
                    epsilon: None,
                    min_partition_size: None,
                    consistent: false,
                    key_ref: None,
                    consistent_with: None,
                    preserve_nulls: true,
                },
            ),
        ],
    );
    assert!(matches!(
        PolicyCompiler::compile(&blocked_non_dp, &tbl, &cls_direct).unwrap_err(),
        PolicyError::LowerEnvKeepForbidden { .. }
    ));

    // Lower-env allows non-DP continuous on phi.quasi / pii.
    assert!(PolicyCompiler::compile(&blocked_non_dp, &tbl, &cls_quasi).is_ok());

    // Reject non-numeric column (notes is Utf8).
    let non_numeric = make_policy(
        EnvironmentTag::LowerEnv,
        vec![ColumnPolicy::new(
            "notes",
            ColumnRule::Continuous {
                link_group: None,
                partition_by: vec![],
                max_partitions: None,
                min: None,
                max: None,
                differential_privacy: false,
                epsilon: None,
                min_partition_size: None,
                consistent: false,
                key_ref: None,
                consistent_with: None,
                preserve_nulls: true,
            },
        )],
    );
    assert!(matches!(
        PolicyCompiler::compile(&non_numeric, &tbl, &cls_quasi).unwrap_err(),
        PolicyError::InvalidRule { .. }
    ));

    // Reject min >= max.
    let bad_bounds = make_policy(
        EnvironmentTag::LowerEnv,
        vec![ColumnPolicy::new(
            "salary",
            ColumnRule::Continuous {
                link_group: None,
                partition_by: vec![],
                max_partitions: None,
                min: Some(unbak_policy::FiniteF64::new(100.0).unwrap()),
                max: Some(unbak_policy::FiniteF64::new(100.0).unwrap()),
                differential_privacy: false,
                epsilon: None,
                min_partition_size: None,
                consistent: false,
                key_ref: None,
                consistent_with: None,
                preserve_nulls: true,
            },
        )],
    );
    assert!(matches!(
        PolicyCompiler::compile(&bad_bounds, &tbl, &cls_quasi).unwrap_err(),
        PolicyError::InvalidRule { .. }
    ));

    // Reject invalid epsilon <= 0 or min_partition_size == 0.
    let bad_eps = make_policy(
        EnvironmentTag::LowerEnv,
        vec![ColumnPolicy::new(
            "salary",
            ColumnRule::Continuous {
                link_group: None,
                partition_by: vec![],
                max_partitions: None,
                min: Some(unbak_policy::FiniteF64::new(0.0).unwrap()),
                max: Some(unbak_policy::FiniteF64::new(200_000.0).unwrap()),
                differential_privacy: true,
                epsilon: Some(unbak_policy::FiniteF64::new(0.0).unwrap()),
                min_partition_size: Some(25),
                consistent: false,
                key_ref: None,
                consistent_with: None,
                preserve_nulls: true,
            },
        )],
    );
    assert!(matches!(
        PolicyCompiler::compile(&bad_eps, &tbl, &cls_quasi).unwrap_err(),
        PolicyError::InvalidRule { .. }
    ));

    let bad_min_part = make_policy(
        EnvironmentTag::LowerEnv,
        vec![ColumnPolicy::new(
            "salary",
            ColumnRule::Continuous {
                link_group: None,
                partition_by: vec![],
                max_partitions: None,
                min: Some(unbak_policy::FiniteF64::new(0.0).unwrap()),
                max: Some(unbak_policy::FiniteF64::new(200_000.0).unwrap()),
                differential_privacy: true,
                epsilon: Some(unbak_policy::FiniteF64::new(1.0).unwrap()),
                min_partition_size: Some(0),
                consistent: false,
                key_ref: None,
                consistent_with: None,
                preserve_nulls: true,
            },
        )],
    );
    assert!(matches!(
        PolicyCompiler::compile(&bad_min_part, &tbl, &cls_quasi).unwrap_err(),
        PolicyError::InvalidRule { .. }
    ));

    // Reject mismatched link_group partition_by.
    let mismatched_group = make_policy(
        EnvironmentTag::LowerEnv,
        vec![
            ColumnPolicy::new("department", ColumnRule::Keep),
            ColumnPolicy::new(
                "salary",
                ColumnRule::Continuous {
                    link_group: Some("comp_pair".to_owned()),
                    partition_by: vec!["department".to_owned()],
                    max_partitions: None,
                    min: None,
                    max: None,
                    differential_privacy: false,
                    epsilon: None,
                    min_partition_size: None,
                    consistent: false,
                    key_ref: None,
                    consistent_with: None,
                    preserve_nulls: true,
                },
            ),
            ColumnPolicy::new(
                "bonus",
                ColumnRule::Continuous {
                    link_group: Some("comp_pair".to_owned()),
                    partition_by: vec![],
                    max_partitions: None,
                    min: None,
                    max: None,
                    differential_privacy: false,
                    epsilon: None,
                    min_partition_size: None,
                    consistent: false,
                    key_ref: None,
                    consistent_with: None,
                    preserve_nulls: true,
                },
            ),
        ],
    );
    assert!(matches!(
        PolicyCompiler::compile(&mismatched_group, &tbl, &cls_quasi).unwrap_err(),
        PolicyError::InvalidRule { .. }
    ));

    // Reject continuous inside json_mask.
    let nested_json = make_policy(
        EnvironmentTag::LowerEnv,
        vec![ColumnPolicy::new(
            "payload",
            ColumnRule::JsonMask {
                path_rules: vec![unbak_policy::PathMaskRule {
                    path: "$.salary".to_owned(),
                    rule: Box::new(ColumnRule::Continuous {
                        link_group: None,
                        partition_by: vec![],
                        max_partitions: None,
                        min: None,
                        max: None,
                        differential_privacy: false,
                        epsilon: None,
                        min_partition_size: None,
                        consistent: false,
                        key_ref: None,
                        consistent_with: None,
                        preserve_nulls: true,
                    }),
                }],
                on_parse_error: unbak_policy::ParseErrorFallback::default(),
            },
        )],
    );
    assert!(matches!(
        PolicyCompiler::compile(&nested_json, &tbl, &cls_quasi).unwrap_err(),
        PolicyError::InvalidRule { .. }
    ));
}

#[test]
fn fake_unique_email_and_email_domain_validation() {
    use unbak_policy::validate_email_domain;

    // Valid hostnames (including whitespace trimming and lowercasing)
    assert_eq!(
        validate_email_domain("qa.example.test").unwrap(),
        "qa.example.test"
    );
    assert_eq!(
        validate_email_domain("  QA.Example-1.Test  ").unwrap(),
        "qa.example-1.test"
    );
    assert_eq!(
        validate_email_domain("synthetic.invalid").unwrap(),
        "synthetic.invalid"
    );

    // Invalid hostnames: empty, spaces, '@', empty labels, leading/trailing hyphens, single label, too long
    for bad in [
        "",
        "   ",
        "qa example.test",
        "user@qa.example.test",
        ".qa.example.test",
        "qa.example.test.",
        "qa..example.test",
        "-qa.example.test",
        "qa-.example.test",
        "localhost",
        "qa.example.123",
        "qa.example.t",
        &format!("{}.test", "a".repeat(64)),
        &format!("{}.test", vec!["a".repeat(50); 6].join(".")),
    ] {
        assert!(
            validate_email_domain(bad).is_err(),
            "expected validate_email_domain({bad:?}) to fail"
        );
    }

    let tbl = rich_table_meta();
    let cls = rich_classifications();
    let make_policy = |env: EnvironmentTag, columns: Vec<ColumnPolicy>| PolicySpec {
        subsetting: None,
        id: "pol-unique-email".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: env,
        tables: vec![TablePolicy {
            mode: unbak_policy::TableMode::DeIdentify,
            table: tbl.id.clone(),
            columns,
            row_rules: vec![],
            entity_binding: Some(EntityBinding {
                table: tbl.id.clone(),
                primary_entity: EntityType::Patient,
                key_column: "patient_id".to_owned(),
                link_entity: None,
            }),
            extra_entity_keys: BTreeMap::new(),
            incremental: None,
            where_filter: None,
        }],
        virtual_foreign_keys: Vec::new(),
    };

    // Valid UniqueEmail with custom domain (normalized to lowercase) and link_group/consistent_with
    let valid_policy = make_policy(
        EnvironmentTag::LowerEnv,
        vec![
            ColumnPolicy::new(
                "name",
                ColumnRule::Fake {
                    key_ref: "k-fake".to_owned(),
                    kind: FakeKind::UniqueEmail,
                    link_group: Some("user_identity".to_owned()),
                    consistent_with: Some("patient_id".to_owned()),
                    email_domain: Some("  QA.Example.Test ".to_owned()),
                },
            ),
            ColumnPolicy::new(
                "ssn",
                ColumnRule::Fake {
                    key_ref: "k-fake".to_owned(),
                    kind: FakeKind::FirstName,
                    link_group: Some("user_identity".to_owned()),
                    consistent_with: None,
                    email_domain: None,
                },
            ),
        ],
    );
    let compiled = PolicyCompiler::compile(&valid_policy, &tbl, &cls).unwrap();
    let email_plan = compiled
        .output_columns
        .iter()
        .find(|c| c.name == "name")
        .unwrap();
    assert_eq!(
        email_plan.rule,
        ColumnRule::Fake {
            key_ref: "k-fake".to_owned(),
            kind: FakeKind::UniqueEmail,
            link_group: Some("user_identity".to_owned()),
            consistent_with: Some("patient_id".to_owned()),
            email_domain: Some("qa.example.test".to_owned()),
        }
    );

    // Reject email_domain on non-email FakeKind (top-level), including Iban and Sin
    for kind in [FakeKind::FirstName, FakeKind::Iban, FakeKind::Sin] {
        let bad_kind = make_policy(
            EnvironmentTag::LowerEnv,
            vec![ColumnPolicy::new(
                "name",
                ColumnRule::Fake {
                    key_ref: "k-fake".to_owned(),
                    kind,
                    link_group: None,
                    consistent_with: None,
                    email_domain: Some("qa.example.test".to_owned()),
                },
            )],
        );
        assert!(matches!(
            PolicyCompiler::compile(&bad_kind, &tbl, &cls).unwrap_err(),
            PolicyError::InvalidRule { .. }
        ));
    }

    // Valid Iban and Sin rules without email_domain compile cleanly
    for kind in [FakeKind::Iban, FakeKind::Sin] {
        let valid_kind = make_policy(
            EnvironmentTag::LowerEnv,
            vec![ColumnPolicy::new(
                "name",
                ColumnRule::Fake {
                    key_ref: "k-fake".to_owned(),
                    kind,
                    link_group: None,
                    consistent_with: None,
                    email_domain: None,
                },
            )],
        );
        assert!(PolicyCompiler::compile(&valid_kind, &tbl, &cls).is_ok());
    }

    // Reject invalid email_domain on UniqueEmail
    let bad_domain = make_policy(
        EnvironmentTag::LowerEnv,
        vec![ColumnPolicy::new(
            "name",
            ColumnRule::Fake {
                key_ref: "k-fake".to_owned(),
                kind: FakeKind::UniqueEmail,
                link_group: None,
                consistent_with: None,
                email_domain: Some("bad@domain.test".to_owned()),
            },
        )],
    );
    assert!(matches!(
        PolicyCompiler::compile(&bad_domain, &tbl, &cls).unwrap_err(),
        PolicyError::InvalidRule { .. }
    ));

    // Reject email_domain on non-email FakeKind inside JsonMask
    let bad_nested = make_policy(
        EnvironmentTag::LowerEnv,
        vec![ColumnPolicy::new(
            "name",
            ColumnRule::JsonMask {
                path_rules: vec![unbak_policy::PathMaskRule {
                    path: "$.name".to_owned(),
                    rule: Box::new(ColumnRule::Fake {
                        key_ref: "k-fake".to_owned(),
                        kind: FakeKind::FullName,
                        link_group: None,
                        consistent_with: None,
                        email_domain: Some("qa.example.test".to_owned()),
                    }),
                }],
                on_parse_error: unbak_policy::ParseErrorFallback::default(),
            },
        )],
    );
    assert!(matches!(
        PolicyCompiler::compile(&bad_nested, &tbl, &cls).unwrap_err(),
        PolicyError::InvalidRule { .. }
    ));
}
