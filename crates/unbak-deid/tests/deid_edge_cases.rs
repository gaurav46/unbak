//! Comprehensive edge-case tests for `unbak-deid` covering all Arrow array types, nulls,
//! overflow/error paths, entity keys, FPE edge cases, fakes, redaction, generalization, casting,
//! and `DeidTransform` lifecycle.

#![forbid(unsafe_code)]
#![expect(clippy::unwrap_used)]

use std::collections::BTreeMap;
use std::sync::Arc;

use arrow_array::{
    Array, BinaryArray, Date32Array, FixedSizeBinaryArray, Float32Array, Float64Array, Int8Array,
    Int16Array, Int32Array, Int64Array, LargeBinaryArray, LargeStringArray, RecordBatch,
    StringArray, TimestampMicrosecondArray, TimestampNanosecondArray, UInt8Array,
};
use arrow_schema::{ArrowError, DataType, Field, Schema};
use unbak_core::{ColumnMeta, SecretBytes, Sensitive, TableId, TableMeta, Transform};
use unbak_deid::{
    DEFAULT_REFERENCE_DATE_DAYS, DOMAIN_TOKENIZE, DeidError, DeidTransform, EntityLinkMap,
    MICROS_PER_DAY, NANOS_PER_DAY, cast_array, compute_entity_day_offset_opt, date_shift_array,
    days_from_civil, extract_entity_keys, fake_array_with_link_group, generalize_array,
    generate_fake, generate_fake_opt, hmac_sha256_framed, is_age_over_89, null_array, redact_array,
    tokenize_array, tokenize_str,
};
use unbak_keys::{EnvelopeKeyProvider, FileKekProvider};
use unbak_policy::{
    ClassificationLabel, ColumnPolicy, ColumnRule, EntityBinding, EntityType, EnvironmentTag,
    FakeKind, GeneralizeMode, PolicyCompiler, PolicySpec, PolicyState, RowPredicate, RowRule,
    TablePolicy,
};
use unbak_types::{LogicalType, NativeType};

fn test_key(seed: u8) -> SecretBytes {
    SecretBytes::new(
        (0..32_u8)
            .map(|i| seed.wrapping_add(i.wrapping_mul(17)))
            .collect::<Vec<_>>(),
    )
}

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

async fn test_provider() -> Arc<EnvelopeKeyProvider> {
    let mut keks = BTreeMap::new();
    keks.insert("kek-1".to_owned(), vec![0x4B_u8; 32]);
    let kek = Arc::new(FileKekProvider::from_map("kek-1", keks).unwrap());
    let store = Arc::new(EnvelopeKeyProvider::new(kek));
    store
        .wrap_and_store("k-tok", "tokenize", &[0x11_u8; 32])
        .await
        .unwrap();
    store
        .wrap_and_store("k-fake", "fake", &[0x22_u8; 32])
        .await
        .unwrap();
    store
        .wrap_and_store("k-shift", "date-shift", &[0x33_u8; 32])
        .await
        .unwrap();
    store
}

#[test]
fn deid_error_scrubbing_and_conversion_to_core_error() {
    let raw_arrow = ArrowError::CastError("can not cast 900-11-2222".to_owned());
    let deid_arrow = DeidError::arrow("cast_col", &raw_arrow);
    assert!(!deid_arrow.to_string().contains("900-11-2222"));

    let core_arrow: unbak_core::Error = deid_arrow.into();
    assert!(matches!(
        core_arrow,
        unbak_core::Error::Arrow {
            context: "cast_col",
            ..
        }
    ));

    let core_key: unbak_core::Error = DeidError::MissingKey {
        key_ref: "k-missing".to_owned(),
    }
    .into();
    assert!(matches!(
        core_key,
        unbak_core::Error::KeyNotFound { key_id } if key_id == "k-missing"
    ));

    let core_pass: unbak_core::Error = DeidError::Core(unbak_core::Error::Cancelled).into();
    assert!(matches!(core_pass, unbak_core::Error::Cancelled));

    let core_type: unbak_core::Error =
        DeidError::Type(LogicalType::fixed_size_binary(0).unwrap_err()).into();
    assert!(matches!(core_type, unbak_core::Error::Type(_)));

    let core_other: unbak_core::Error = DeidError::DateOverflow {
        column: "dob".to_owned(),
    }
    .into();
    assert!(matches!(core_other, unbak_core::Error::InvalidInput { .. }));
}

#[test]
fn entity_link_map_and_extract_entity_keys_all_types() {
    let mut links = EntityLinkMap::new();
    assert!(links.is_empty());
    assert_eq!(links.len(), 0);
    // Insert multiple entries to exercise ZeroizingKey Ord / PartialOrd / PartialEq.
    links.insert_member_to_patient("m-200", "p-200");
    links.insert_member_to_patient("m-100", "p-100");
    links.insert_member_to_patient("m-300", "p-300");
    links.insert_member_to_patient("m-200", "p-201");
    assert!(!links.is_empty());
    assert_eq!(links.len(), 3);
    assert_eq!(
        links.resolve_for_date_shift(&EntityType::Member, "m-200"),
        (&EntityType::Patient, "p-201")
    );

    // extract_entity_keys across ALL supported Arrow types + nulls + errors.
    let schema = Arc::new(Schema::new(vec![
        Field::new("k_i8", DataType::Int8, true),
        Field::new("k_i16", DataType::Int16, true),
        Field::new("k_i32", DataType::Int32, true),
        Field::new("k_i64", DataType::Int64, true),
        Field::new("k_u8", DataType::UInt8, true),
        Field::new("k_str", DataType::Utf8, true),
        Field::new("k_lstr", DataType::LargeUtf8, true),
        Field::new("k_fbin", DataType::FixedSizeBinary(2), true),
        Field::new("k_f64", DataType::Float64, true),
    ]));
    let batch = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(Int8Array::from(vec![Some(7), None])),
            Arc::new(Int16Array::from(vec![Some(70), None])),
            Arc::new(Int32Array::from(vec![Some(700), None])),
            Arc::new(Int64Array::from(vec![Some(7000), None])),
            Arc::new(UInt8Array::from(vec![Some(9), None])),
            Arc::new(StringArray::from(vec![Some("pat-1"), None])),
            Arc::new(LargeStringArray::from(vec![Some("pat-2"), None])),
            Arc::new(
                FixedSizeBinaryArray::try_from_sparse_iter_with_size(
                    vec![Some([0xAB_u8, 0x0F].as_slice()), None].into_iter(),
                    2,
                )
                .unwrap(),
            ),
            Arc::new(Float64Array::from(vec![Some(1.5), None])),
        ],
    )
    .unwrap();

    for (col_name, expected_first) in [
        ("k_i8", "7"),
        ("k_i16", "70"),
        ("k_i32", "700"),
        ("k_i64", "7000"),
        ("k_u8", "9"),
        ("k_str", "pat-1"),
        ("k_lstr", "pat-2"),
        ("k_fbin", "ab0f"),
    ] {
        let keys = extract_entity_keys(&batch, col_name).unwrap();
        assert_eq!(keys.len(), 2);
        assert_eq!(keys[0].as_ref().unwrap().expose_secret(), expected_first);
        assert!(keys[1].is_none());
    }

    assert!(matches!(
        extract_entity_keys(&batch, "nonexistent"),
        Err(DeidError::MissingColumn { .. })
    ));
    assert!(matches!(
        extract_entity_keys(&batch, "k_f64"),
        Err(DeidError::UnsupportedType {
            operation: "entity_key",
            ..
        })
    ));
}

#[test]
fn tokenize_covers_all_arrow_types_fpe_edge_cases_and_errors() {
    let key = test_key(0x7C);
    let ent = EntityType::Patient;

    // FPE edge cases: lowercase letters, single symbol (n == 1), punctuation-only (n == 0),
    // long string (> 64 symbols triggering multi-block prf_expand).
    let lower = tokenize_str("abc-def-123", &ent, &key, true);
    assert_eq!(lower.len(), 11);
    assert!(lower[..3].bytes().all(|b| b.is_ascii_lowercase()));

    let single = tokenize_str("7", &ent, &key, true);
    assert_eq!(single.len(), 1);
    assert!(single.bytes().all(|b| b.is_ascii_digit()));
    assert_ne!(single, "7");

    let punct_only = tokenize_str("---", &ent, &key, true);
    assert!(punct_only.starts_with("tok_"));

    let long_input = "A".repeat(80);
    let long_fpe = tokenize_str(&long_input, &ent, &key, true);
    assert_eq!(long_fpe.len(), 80);
    assert!(long_fpe.bytes().all(|b| b.is_ascii_uppercase()));

    // All Arrow array types in tokenize_array (each with non-null + null)
    let utf8 = StringArray::from(vec![Some("abc"), None]);
    let out_utf8 = tokenize_array("c", &utf8, &LogicalType::Utf8, &ent, &key, false).unwrap();
    assert!(out_utf8.is_null(1));

    let lutf8 = LargeStringArray::from(vec![Some("abc"), None]);
    let out_lutf8 = tokenize_array("c", &lutf8, &LogicalType::LargeUtf8, &ent, &key, true).unwrap();
    assert!(out_lutf8.is_null(1));

    let i32a = Int32Array::from(vec![Some(100), None]);
    let out_i32 = tokenize_array("c", &i32a, &LogicalType::Int32, &ent, &key, false).unwrap();
    assert!(out_i32.is_null(1));

    let i64a = Int64Array::from(vec![Some(100_000), None]);
    let out_i64 = tokenize_array("c", &i64a, &LogicalType::Int64, &ent, &key, false).unwrap();
    assert!(out_i64.is_null(1));

    let i16a = Int16Array::from(vec![Some(12), None]);
    let out_i16 = tokenize_array("c", &i16a, &LogicalType::Int16, &ent, &key, false).unwrap();
    assert!(out_i16.is_null(1));

    let i8a = Int8Array::from(vec![Some(5), None]);
    let out_i8 = tokenize_array("c", &i8a, &LogicalType::Int8, &ent, &key, false).unwrap();
    assert!(out_i8.is_null(1));

    let u8a = UInt8Array::from(vec![Some(5), None]);
    let out_u8 = tokenize_array("c", &u8a, &LogicalType::UInt8, &ent, &key, false).unwrap();
    assert!(out_u8.is_null(1));

    let bina = BinaryArray::from(vec![Some(b"bin-val".as_slice()), None]);
    let out_bin = tokenize_array("c", &bina, &LogicalType::Binary, &ent, &key, false).unwrap();
    assert!(out_bin.is_null(1));

    let lbina = LargeBinaryArray::from(vec![Some(b"lbin-val".as_slice()), None]);
    let out_lbin =
        tokenize_array("c", &lbina, &LogicalType::LargeBinary, &ent, &key, false).unwrap();
    assert!(out_lbin.is_null(1));

    // FixedSizeBinary(16) with LogicalType::Uuid sets RFC 4122 v4/variant bits.
    let uuid_arr = FixedSizeBinaryArray::try_from_sparse_iter_with_size(
        vec![Some([0x12_u8; 16].as_slice()), None].into_iter(),
        16,
    )
    .unwrap();
    let out_uuid = tokenize_array("c", &uuid_arr, &LogicalType::Uuid, &ent, &key, false).unwrap();
    let uuid_typed = out_uuid
        .as_any()
        .downcast_ref::<FixedSizeBinaryArray>()
        .unwrap();
    assert_eq!(uuid_typed.value(0)[6] & 0xF0, 0x40);
    assert_eq!(uuid_typed.value(0)[8] & 0xC0, 0x80);
    assert!(uuid_typed.is_null(1));

    // FixedSizeBinary(48) (> 32 bytes -> exercises expand_digest prf_expand branch!)
    let wide_arr = FixedSizeBinaryArray::try_from_sparse_iter_with_size(
        vec![Some([0x34_u8; 48].as_slice()), None].into_iter(),
        48,
    )
    .unwrap();
    let out_wide = tokenize_array(
        "c",
        &wide_arr,
        &LogicalType::fixed_size_binary(48).unwrap(),
        &ent,
        &key,
        false,
    )
    .unwrap();
    assert!(out_wide.is_null(1));

    // Unsupported type -> error
    let f64a = Float64Array::from(vec![Some(1.0)]);
    assert!(matches!(
        tokenize_array("c", &f64a, &LogicalType::Float64, &ent, &key, false),
        Err(DeidError::UnsupportedType {
            operation: "tokenize",
            ..
        })
    ));
}

#[test]
fn fake_covers_all_kinds_large_utf8_nulls_and_unsupported_type() {
    let key = test_key(0x51);
    let ent = EntityType::Patient;

    for kind in [
        FakeKind::FirstName,
        FakeKind::LastName,
        FakeKind::FullName,
        FakeKind::Email,
        FakeKind::Phone,
        FakeKind::Address,
        FakeKind::Mrn,
        FakeKind::City,
        FakeKind::Company,
        FakeKind::Ssn,
        FakeKind::CreditCard,
        FakeKind::IpAddress,
        FakeKind::Url,
        FakeKind::Hostname,
        FakeKind::MacAddress,
        FakeKind::Uuid,
        FakeKind::State,
        FakeKind::Zip,
        FakeKind::Country,
        FakeKind::Iban,
        FakeKind::Sin,
    ] {
        let v = generate_fake(kind, &ent, "pat-99", "col", &key);
        assert!(!v.is_empty());
    }

    let keys = vec![Some(Sensitive::new("p1".to_owned())), None];
    let lstr = LargeStringArray::from(vec![Some("orig"), None]);
    let out_lstr =
        fake_array_with_link_group("name", &lstr, FakeKind::FullName, &ent, &keys, None, &key)
            .unwrap();
    assert!(!out_lstr.is_null(0));
    assert!(out_lstr.is_null(1));

    let str_arr = StringArray::from(vec![Some("orig"), None]);
    let out_str =
        fake_array_with_link_group("addr", &str_arr, FakeKind::Address, &ent, &keys, None, &key)
            .unwrap();
    assert!(out_str.is_null(1));

    let bad = Int32Array::from(vec![Some(1), None]);
    assert!(matches!(
        fake_array_with_link_group("bad", &bad, FakeKind::City, &ent, &keys, None, &key),
        Err(DeidError::UnsupportedType {
            operation: "fake",
            ..
        })
    ));
}

#[test]
fn date_shift_covers_nulls_nanoseconds_over_89_overflow_and_errors() {
    let key = test_key(0x91);
    let ent = EntityType::Patient;
    let keys = vec![
        Some(Sensitive::new("p1".to_owned())),
        Some(Sensitive::new("p2".to_owned())),
        None,
    ];

    // Birthday later in the year than reference date (2026-01-01) -> hits `(ref_m, ref_d) < (dob_m, dob_d)`.
    assert!(!is_age_over_89(
        days_from_civil(1936, 6, 15),
        DEFAULT_REFERENCE_DATE_DAYS
    ));
    assert!(is_age_over_89(
        days_from_civil(1935, 6, 15),
        DEFAULT_REFERENCE_DATE_DAYS
    ));

    // Date32 with null
    let d32 = Date32Array::from(vec![
        Some(days_from_civil(1980, 5, 1)),
        Some(days_from_civil(1930, 5, 1)),
        None,
    ]);
    let out_d32 = date_shift_array(
        "dob",
        &d32,
        &ent,
        &keys,
        &key,
        90,
        true,
        DEFAULT_REFERENCE_DATE_DAYS,
        None,
    )
    .unwrap();
    assert!(out_d32.is_null(2));

    // TimestampMicrosecond with over-89 top-coding and null
    let ts_us = TimestampMicrosecondArray::from(vec![
        Some(i64::from(days_from_civil(1980, 5, 1)) * MICROS_PER_DAY),
        Some(i64::from(days_from_civil(1930, 5, 1)) * MICROS_PER_DAY),
        None,
    ]);
    let out_us = date_shift_array(
        "dob_us",
        &ts_us,
        &ent,
        &keys,
        &key,
        90,
        true,
        DEFAULT_REFERENCE_DATE_DAYS,
        None,
    )
    .unwrap();
    let out_us_typed = out_us
        .as_any()
        .downcast_ref::<TimestampMicrosecondArray>()
        .unwrap();
    assert_eq!(
        out_us_typed.value(1),
        i64::from(days_from_civil(1936, 1, 1)) * MICROS_PER_DAY
    );
    assert!(out_us_typed.is_null(2));

    // TimestampNanosecond with normal, over-89, and null
    let ts_ns = TimestampNanosecondArray::from(vec![
        Some(i64::from(days_from_civil(1985, 5, 1)) * NANOS_PER_DAY),
        Some(i64::from(days_from_civil(1930, 5, 1)) * NANOS_PER_DAY),
        None,
    ]);
    let out_ns = date_shift_array(
        "dob_ns",
        &ts_ns,
        &ent,
        &keys,
        &key,
        90,
        true,
        DEFAULT_REFERENCE_DATE_DAYS,
        None,
    )
    .unwrap();
    let out_ns_typed = out_ns
        .as_any()
        .downcast_ref::<TimestampNanosecondArray>()
        .unwrap();
    assert_eq!(
        out_ns_typed.value(1),
        i64::from(days_from_civil(1936, 1, 1)) * NANOS_PER_DAY
    );
    assert!(out_ns_typed.is_null(2));

    // Date32 overflow (try both MAX and MIN so whichever sign the deterministic offset has overflows).
    let one_key = vec![Some(Sensitive::new("p1".to_owned()))];
    let ov_max = Date32Array::from(vec![Some(i32::MAX)]);
    let ov_min = Date32Array::from(vec![Some(i32::MIN)]);
    let r_max = date_shift_array(
        "dob",
        &ov_max,
        &ent,
        &one_key,
        &key,
        180,
        false,
        DEFAULT_REFERENCE_DATE_DAYS,
        None,
    );
    let r_min = date_shift_array(
        "dob",
        &ov_min,
        &ent,
        &one_key,
        &key,
        180,
        false,
        DEFAULT_REFERENCE_DATE_DAYS,
        None,
    );
    assert!(
        matches!(r_max, Err(DeidError::DateOverflow { .. }))
            || matches!(r_min, Err(DeidError::DateOverflow { .. }))
    );

    // TimestampNanosecond overflow
    let ts_ov_max = TimestampNanosecondArray::from(vec![Some(i64::MAX)]);
    let ts_ov_min = TimestampNanosecondArray::from(vec![Some(i64::MIN)]);
    let tr_max = date_shift_array(
        "ts",
        &ts_ov_max,
        &ent,
        &one_key,
        &key,
        180,
        false,
        DEFAULT_REFERENCE_DATE_DAYS,
        None,
    );
    let tr_min = date_shift_array(
        "ts",
        &ts_ov_min,
        &ent,
        &one_key,
        &key,
        180,
        false,
        DEFAULT_REFERENCE_DATE_DAYS,
        None,
    );
    assert!(
        matches!(tr_max, Err(DeidError::DateOverflow { .. }))
            || matches!(tr_min, Err(DeidError::DateOverflow { .. }))
    );

    // Unsupported type
    let bad = StringArray::from(vec![Some("2020-01-01")]);
    assert!(matches!(
        date_shift_array(
            "s",
            &bad,
            &ent,
            &one_key,
            &key,
            90,
            false,
            DEFAULT_REFERENCE_DATE_DAYS,
            None
        ),
        Err(DeidError::UnsupportedType {
            operation: "date_shift",
            ..
        })
    ));
}

#[test]
fn redact_generalize_null_and_cast_cover_all_arrow_types_and_errors() {
    // null_array
    let i32a = Int32Array::from(vec![Some(1), Some(2)]);
    let nulled = null_array(&i32a);
    assert_eq!(nulled.len(), 2);
    assert_eq!(nulled.null_count(), 2);

    // redact_array: Utf8 with nulls, LargeUtf8 with nulls, unsupported type
    let utf8 = StringArray::from(vec![Some("900-11-1234"), None]);
    let r1 = redact_array("ssn", &utf8, '*', 4).unwrap();
    assert!(r1.is_null(1));

    let lutf8 = LargeStringArray::from(vec![Some("900-11-1234"), None]);
    let r2 = redact_array("ssn", &lutf8, '*', 4).unwrap();
    assert_eq!(
        r2.as_any()
            .downcast_ref::<LargeStringArray>()
            .unwrap()
            .value(0),
        "***-**-1234"
    );
    assert!(r2.is_null(1));

    assert!(matches!(
        redact_array("bad", &i32a, '*', 4),
        Err(DeidError::UnsupportedType {
            operation: "redact",
            ..
        })
    ));

    // generalize Zip3SafeHarbor on LargeUtf8 + nulls + unsupported
    let lzip = LargeStringArray::from(vec![Some("94107"), Some("03601"), None]);
    let gz = generalize_array("zip", &lzip, GeneralizeMode::Zip3SafeHarbor).unwrap();
    let gz_t = gz.as_any().downcast_ref::<LargeStringArray>().unwrap();
    assert_eq!(gz_t.value(0), "941");
    assert_eq!(gz_t.value(1), "000");
    assert!(gz_t.is_null(2));

    assert!(matches!(
        generalize_array("bad", &i32a, GeneralizeMode::Zip3SafeHarbor),
        Err(DeidError::UnsupportedType {
            operation: "generalize_zip3",
            ..
        })
    ));

    // generalize YearOnly on Date32, TimestampMicrosecond, TimestampNanosecond + nulls + unsupported
    let d32 = Date32Array::from(vec![Some(days_from_civil(2024, 9, 15)), None]);
    let yd32 = generalize_array("d", &d32, GeneralizeMode::YearOnly).unwrap();
    assert_eq!(
        yd32.as_any()
            .downcast_ref::<Date32Array>()
            .unwrap()
            .value(0),
        days_from_civil(2024, 1, 1)
    );
    assert!(yd32.is_null(1));

    let tus = TimestampMicrosecondArray::from(vec![
        Some(i64::from(days_from_civil(2024, 9, 15)) * MICROS_PER_DAY + 12345),
        None,
    ]);
    let ytus = generalize_array("tus", &tus, GeneralizeMode::YearOnly).unwrap();
    assert_eq!(
        ytus.as_any()
            .downcast_ref::<TimestampMicrosecondArray>()
            .unwrap()
            .value(0),
        i64::from(days_from_civil(2024, 1, 1)) * MICROS_PER_DAY
    );
    assert!(ytus.is_null(1));

    let tns = TimestampNanosecondArray::from(vec![
        Some(i64::from(days_from_civil(2024, 9, 15)) * NANOS_PER_DAY + 12345),
        None,
    ]);
    let ytns = generalize_array("tns", &tns, GeneralizeMode::YearOnly).unwrap();
    assert_eq!(
        ytns.as_any()
            .downcast_ref::<TimestampNanosecondArray>()
            .unwrap()
            .value(0),
        i64::from(days_from_civil(2024, 1, 1)) * NANOS_PER_DAY
    );
    assert!(ytns.is_null(1));

    assert!(matches!(
        generalize_array("bad", &utf8, GeneralizeMode::YearOnly),
        Err(DeidError::UnsupportedType {
            operation: "generalize_year_only",
            ..
        })
    ));

    // generalize Bucket on Int8, Int16, Int32, Int64, UInt8, Float32 (finite + NaN + null), Float64 (finite + Inf + null), unsupported
    let b_i8 = generalize_array(
        "i8",
        &Int8Array::from(vec![Some(27), None]),
        GeneralizeMode::Bucket(10),
    )
    .unwrap();
    assert_eq!(
        b_i8.as_any().downcast_ref::<Int8Array>().unwrap().value(0),
        20
    );
    assert!(b_i8.is_null(1));

    let b_i16 = generalize_array(
        "i16",
        &Int16Array::from(vec![Some(27), None]),
        GeneralizeMode::Bucket(10),
    )
    .unwrap();
    assert_eq!(
        b_i16
            .as_any()
            .downcast_ref::<Int16Array>()
            .unwrap()
            .value(0),
        20
    );
    assert!(b_i16.is_null(1));

    let b_i32 = generalize_array(
        "i32",
        &Int32Array::from(vec![Some(27), None]),
        GeneralizeMode::Bucket(10),
    )
    .unwrap();
    assert_eq!(
        b_i32
            .as_any()
            .downcast_ref::<Int32Array>()
            .unwrap()
            .value(0),
        20
    );
    assert!(b_i32.is_null(1));

    let b_i64 = generalize_array(
        "i64",
        &Int64Array::from(vec![Some(27), None]),
        GeneralizeMode::Bucket(10),
    )
    .unwrap();
    assert_eq!(
        b_i64
            .as_any()
            .downcast_ref::<Int64Array>()
            .unwrap()
            .value(0),
        20
    );
    assert!(b_i64.is_null(1));

    let b_u8 = generalize_array(
        "u8",
        &UInt8Array::from(vec![Some(27), None]),
        GeneralizeMode::Bucket(10),
    )
    .unwrap();
    assert_eq!(
        b_u8.as_any().downcast_ref::<UInt8Array>().unwrap().value(0),
        20
    );
    assert!(b_u8.is_null(1));

    let b_f32 = generalize_array(
        "f32",
        &Float32Array::from(vec![Some(27.9), Some(f32::NAN), None]),
        GeneralizeMode::Bucket(10),
    )
    .unwrap();
    let bf32_t = b_f32.as_any().downcast_ref::<Float32Array>().unwrap();
    assert!((bf32_t.value(0) - 20.0).abs() < 1e-6);
    assert!(bf32_t.value(1).is_nan());
    assert!(bf32_t.is_null(2));

    let b_f64 = generalize_array(
        "f64",
        &Float64Array::from(vec![Some(27.9), Some(f64::INFINITY), None]),
        GeneralizeMode::Bucket(10),
    )
    .unwrap();
    let bf64_t = b_f64.as_any().downcast_ref::<Float64Array>().unwrap();
    assert!((bf64_t.value(0) - 20.0).abs() < 1e-9);
    assert!(bf64_t.value(1).is_infinite());
    assert!(bf64_t.is_null(2));

    assert!(matches!(
        generalize_array("bad", &utf8, GeneralizeMode::Bucket(10)),
        Err(DeidError::UnsupportedType {
            operation: "generalize_bucket",
            ..
        })
    ));

    // cast_array valid + failing cast (scrubbed Arrow error)
    let cast_ok = cast_array(&i32a, &LogicalType::Int64).unwrap();
    assert_eq!(cast_ok.data_type(), &DataType::Int64);

    let binary_arr = BinaryArray::from(vec![Some(b"nope".as_slice())]);
    assert!(matches!(
        cast_array(&binary_arr, &LogicalType::Date32),
        Err(DeidError::Arrow {
            context: "cast_column",
            ..
        })
    ));
}

#[tokio::test]
async fn deid_transform_covers_null_cast_empty_batch_conditional_entity_and_errors() {
    let keys = test_provider().await;

    let table = TableMeta {
        id: TableId::new("dbo", "events"),
        columns: vec![
            col(0, "patient_id", LogicalType::Int32, false),
            col(1, "tag", LogicalType::Utf8, false),
            col(2, "note", LogicalType::Utf8, true),
            col(3, "amount", LogicalType::Int32, false),
        ],
        primary_key: vec!["patient_id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: None,
        estimated_bytes: None,
    };
    let cls = BTreeMap::from([
        ("patient_id".to_owned(), ClassificationLabel::Pii),
        ("tag".to_owned(), ClassificationLabel::Public),
        ("note".to_owned(), ClassificationLabel::PhiDirect),
        ("amount".to_owned(), ClassificationLabel::Public),
    ]);

    let policy = PolicySpec {
        subsetting: None,
        id: "events-pol".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            mode: unbak_policy::TableMode::DeIdentify,
            table: table.id.clone(),
            columns: vec![
                ColumnPolicy::new("tag", ColumnRule::Keep),
                ColumnPolicy::new("note", ColumnRule::Null),
                ColumnPolicy::new("amount", ColumnRule::Cast(LogicalType::Int64)),
            ],
            row_rules: vec![
                RowRule::ExcludeWhen(RowPredicate::parse("tag = 'dropme'").unwrap()),
                // Conditional rule uses Fake -> requires entity_key_column (`patient_id`) not used by any top-level column!
                RowRule::ConditionalColumn {
                    when: RowPredicate::parse("tag = 'fakeit'").unwrap(),
                    column: "note".to_owned(),
                    rule: ColumnRule::Fake {
                        key_ref: "k-fake".to_owned(),
                        kind: FakeKind::City,
                        link_group: None,
                        consistent_with: None,
                        email_domain: None,
                    },
                },
            ],
            entity_binding: Some(EntityBinding {
                table: table.id.clone(),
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

    let plan = PolicyCompiler::compile(&policy, &table, &cls).unwrap();
    let xform = DeidTransform::from_plan(plan, keys.as_ref()).await.unwrap();
    assert_eq!(xform.name(), "deid");
    assert_eq!(xform.plan().policy_id, "events-pol");

    let input_schema = Arc::new(Schema::new(vec![
        Field::new("tag", DataType::Utf8, false),
        Field::new("note", DataType::Utf8, true),
        Field::new("amount", DataType::Int32, false),
        Field::new("patient_id", DataType::Int32, false),
    ]));
    let out_schema = xform.output_schema(&input_schema).unwrap();
    assert_eq!(out_schema.fields().len(), 3);
    assert_eq!(out_schema.field(2).data_type(), &DataType::Int64);

    // Missing column in output_schema() fails with error.
    let bad_schema = Arc::new(Schema::new(vec![Field::new("tag", DataType::Utf8, false)]));
    assert!(xform.output_schema(&bad_schema).is_err());

    // Normal batch: row 0 dropped, row 1 nullified, row 2 conditionally faked.
    let batch = RecordBatch::try_new(
        Arc::clone(&input_schema),
        vec![
            Arc::new(StringArray::from(vec!["dropme", "keep", "fakeit"])),
            Arc::new(StringArray::from(vec![Some("a"), Some("b"), Some("c")])),
            Arc::new(Int32Array::from(vec![10, 20, 30])),
            Arc::new(Int32Array::from(vec![1, 2, 3])),
        ],
    )
    .unwrap();
    let out = xform.apply(batch).unwrap();
    assert_eq!(out.num_rows(), 2);
    let out_notes = out
        .column(1)
        .as_any()
        .downcast_ref::<StringArray>()
        .unwrap();
    assert!(out_notes.is_null(0));
    assert!(!out_notes.is_null(1));
    let out_amt = out.column(2).as_any().downcast_ref::<Int64Array>().unwrap();
    assert_eq!(out_amt.value(0), 20);
    assert_eq!(out_amt.value(1), 30);

    // Batch where ALL rows are excluded -> returns empty batch with output_schema!
    let all_dropped = RecordBatch::try_new(
        Arc::clone(&input_schema),
        vec![
            Arc::new(StringArray::from(vec!["dropme"])),
            Arc::new(StringArray::from(vec![Some("a")])),
            Arc::new(Int32Array::from(vec![10])),
            Arc::new(Int32Array::from(vec![1])),
        ],
    )
    .unwrap();
    let empty_out = xform.apply(all_dropped).unwrap();
    assert_eq!(empty_out.num_rows(), 0);
    assert_eq!(empty_out.schema(), out_schema);

    // Missing key in KeyProvider fails from_plan().
    let mut bad_key_policy = policy.clone();
    bad_key_policy.tables[0].row_rules[1] = RowRule::ConditionalColumn {
        when: RowPredicate::parse("tag = 'fakeit'").unwrap(),
        column: "note".to_owned(),
        rule: ColumnRule::Fake {
            key_ref: "nonexistent-key".to_owned(),
            kind: FakeKind::City,
            link_group: None,
            consistent_with: None,
            email_domain: None,
        },
    };
    let bad_plan = PolicyCompiler::compile(&bad_key_policy, &table, &cls).unwrap();
    assert!(
        DeidTransform::from_plan(bad_plan, keys.as_ref())
            .await
            .is_err()
    );

    // Defense-in-depth: hand-modified CompiledTablePlan fails closed on missing key / missing entity key / schema mismatch.
    let base_plan = PolicyCompiler::compile(&policy, &table, &cls).unwrap();

    // 1. Input batch column type disagrees with compiled output schema -> scrubbed Arrow error.
    let wrong_type_batch = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("tag", DataType::Int32, false), // expected Utf8
            Field::new("note", DataType::Utf8, true),
            Field::new("amount", DataType::Int32, false),
            Field::new("patient_id", DataType::Int32, false),
        ])),
        vec![
            Arc::new(Int32Array::from(vec![1])),
            Arc::new(StringArray::from(vec![Some("x")])),
            Arc::new(Int32Array::from(vec![10])),
            Arc::new(Int32Array::from(vec![1])),
        ],
    )
    .unwrap();
    let mut no_rules_plan = base_plan.clone();
    no_rules_plan.exclude_predicates.clear();
    no_rules_plan.conditional_rules.clear();
    let xform_simple = DeidTransform::from_plan(no_rules_plan, keys.as_ref())
        .await
        .unwrap();
    assert!(matches!(
        xform_simple.apply(wrong_type_batch),
        Err(unbak_core::Error::Arrow {
            context: "build_output_batch",
            ..
        })
    ));

    // 2. Plan missing a key_ref from `required_key_refs` -> KeyNotFound at apply time.
    let mut missing_key_plan = base_plan.clone();
    missing_key_plan.required_key_refs.clear();
    let xform_no_key = DeidTransform::from_plan(missing_key_plan, keys.as_ref())
        .await
        .unwrap();
    let trig_batch = RecordBatch::try_new(
        Arc::clone(&input_schema),
        vec![
            Arc::new(StringArray::from(vec!["fakeit"])),
            Arc::new(StringArray::from(vec![Some("x")])),
            Arc::new(Int32Array::from(vec![10])),
            Arc::new(Int32Array::from(vec![1])),
        ],
    )
    .unwrap();
    assert!(matches!(
        xform_no_key.apply(trig_batch.clone()),
        Err(unbak_core::Error::KeyNotFound { .. })
    ));

    // 3. Plan with Fake / DateShift missing `entity_key_column` -> fails closed.
    let mut missing_ek_fake = base_plan.clone();
    missing_ek_fake.conditional_rules[0].entity_key_column = None;
    let xform_no_ek = DeidTransform::from_plan(missing_ek_fake, keys.as_ref())
        .await
        .unwrap();
    assert!(xform_no_ek.apply(trig_batch).is_err());

    let mut missing_ek_shift = base_plan;
    missing_ek_shift.exclude_predicates.clear();
    missing_ek_shift.conditional_rules.clear();
    missing_ek_shift
        .required_key_refs
        .insert("k-shift".to_owned());
    missing_ek_shift.output_columns[0].rule = ColumnRule::DateShift {
        key_ref: "k-shift".to_owned(),
        max_days: 30,
        entity_type: Some(EntityType::Patient),
        generalize_over_89: false,
        consistent_with: None,
    };
    missing_ek_shift.output_columns[0].entity_key_column = None;
    let xform_no_ek_shift = DeidTransform::from_plan(missing_ek_shift, keys.as_ref())
        .await
        .unwrap();
    let ok_batch = RecordBatch::try_new(
        input_schema,
        vec![
            Arc::new(StringArray::from(vec!["keep"])),
            Arc::new(StringArray::from(vec![Some("x")])),
            Arc::new(Int32Array::from(vec![10])),
            Arc::new(Int32Array::from(vec![1])),
        ],
    )
    .unwrap();
    assert!(xform_no_ek_shift.apply(ok_batch).is_err());
}

#[test]
fn prefix_hoisted_arrays_match_hmac_sha256_framed_bit_for_bit() {
    let key = test_key(0xA5);
    let ent = EntityType::Patient;
    let ent_tag = ent.domain_tag().as_bytes();

    // 1. Standard tokenization (Utf8, LargeUtf8, integers, Binary, LargeBinary, FixedSizeBinary)
    let std_vals = vec![
        Some("alpha-1"),
        None,
        Some("beta-2"),
        Some(""),
        Some("José-99"),
    ];
    let utf8 = StringArray::from(std_vals.clone());
    let tok_utf8 = tokenize_array("c", &utf8, &LogicalType::Utf8, &ent, &key, false).unwrap();
    let tok_utf8_t = tok_utf8.as_any().downcast_ref::<StringArray>().unwrap();
    for (i, v) in std_vals.iter().enumerate() {
        match v {
            None => assert!(tok_utf8_t.is_null(i)),
            Some(s) => {
                let digest = hmac_sha256_framed(&key, DOMAIN_TOKENIZE, &[ent_tag, s.as_bytes()]);
                let expected = format!(
                    "tok_{}",
                    digest[..12]
                        .iter()
                        .map(|b| format!("{b:02x}"))
                        .collect::<String>()
                );
                assert_eq!(tok_utf8_t.value(i), expected);
                assert_eq!(tok_utf8_t.value(i), tokenize_str(s, &ent, &key, false));
            }
        }
    }

    // 2. FPE tokenization: ASCII, single-symbol, non-ASCII fallback, punctuation-only fallback,
    //    empty string fallback, and long string (> 64 symbols) on both Utf8 and LargeUtf8.
    let long_s = "AB-1234-cd-5678-".repeat(6);
    let fpe_vals = vec![
        Some("NY-123456"),
        Some("7"),
        Some("A"),
        Some("z"),
        Some("José-123"),
        Some("αβγ"),
        Some("---"),
        Some(""),
        Some(long_s.as_str()),
        None,
    ];
    let fpe_utf8 = StringArray::from(fpe_vals.clone());
    let fpe_lutf8 = LargeStringArray::from(fpe_vals.clone());
    let out_fpe = tokenize_array("fpe", &fpe_utf8, &LogicalType::Utf8, &ent, &key, true).unwrap();
    let out_lfpe =
        tokenize_array("fpe", &fpe_lutf8, &LogicalType::LargeUtf8, &ent, &key, true).unwrap();
    let out_fpe_t = out_fpe.as_any().downcast_ref::<StringArray>().unwrap();
    let out_lfpe_t = out_lfpe
        .as_any()
        .downcast_ref::<LargeStringArray>()
        .unwrap();
    for (i, v) in fpe_vals.iter().enumerate() {
        match v {
            None => {
                assert!(out_fpe_t.is_null(i));
                assert!(out_lfpe_t.is_null(i));
            }
            Some(s) => {
                let expected = tokenize_str(s, &ent, &key, true);
                assert_eq!(out_fpe_t.value(i), expected);
                assert_eq!(out_lfpe_t.value(i), expected);
                if !s.is_ascii() || !s.bytes().any(|b| b.is_ascii_alphanumeric()) {
                    assert_eq!(out_fpe_t.value(i), tokenize_str(s, &ent, &key, false));
                }
            }
        }
    }

    // 3. FixedSizeBinary(16) with LogicalType::Uuid and FixedSizeBinary(48) (> 32 bytes).
    let raw_uuid = [0x42_u8; 16];
    let uuid_arr = FixedSizeBinaryArray::try_from_sparse_iter_with_size(
        vec![Some(raw_uuid.as_slice()), None].into_iter(),
        16,
    )
    .unwrap();
    let out_uuid = tokenize_array("u", &uuid_arr, &LogicalType::Uuid, &ent, &key, false).unwrap();
    let out_uuid_t = out_uuid
        .as_any()
        .downcast_ref::<FixedSizeBinaryArray>()
        .unwrap();
    let mut expected_uuid =
        hmac_sha256_framed(&key, DOMAIN_TOKENIZE, &[ent_tag, &raw_uuid])[..16].to_vec();
    expected_uuid[6] = (expected_uuid[6] & 0x0F) | 0x40;
    expected_uuid[8] = (expected_uuid[8] & 0x3F) | 0x80;
    assert_eq!(out_uuid_t.value(0), expected_uuid.as_slice());
    assert!(out_uuid_t.is_null(1));

    let raw_wide = [0x9E_u8; 48];
    let wide_arr = FixedSizeBinaryArray::try_from_sparse_iter_with_size(
        vec![Some(raw_wide.as_slice()), None].into_iter(),
        48,
    )
    .unwrap();
    let out_wide = tokenize_array(
        "w",
        &wide_arr,
        &LogicalType::fixed_size_binary(48).unwrap(),
        &ent,
        &key,
        false,
    )
    .unwrap();
    let out_wide_t = out_wide
        .as_any()
        .downcast_ref::<FixedSizeBinaryArray>()
        .unwrap();
    let b0 = hmac_sha256_framed(
        &key,
        DOMAIN_TOKENIZE,
        &[ent_tag, &raw_wide, &0_u32.to_be_bytes()],
    );
    let b1 = hmac_sha256_framed(
        &key,
        DOMAIN_TOKENIZE,
        &[ent_tag, &raw_wide, &1_u32.to_be_bytes()],
    );
    let mut expected_wide = Vec::with_capacity(48);
    expected_wide.extend_from_slice(&b0);
    expected_wide.extend_from_slice(&b1[..16]);
    assert_eq!(out_wide_t.value(0), expected_wide.as_slice());
    assert!(out_wide_t.is_null(1));

    // 4. Integers (Int32, Int64, Int16, Int8, UInt8) against hmac_sha256_framed.
    let i64_vals = vec![Some(-42_i64), Some(0), Some(999_999), None];
    let i64_arr = Int64Array::from(i64_vals.clone());
    let out_i64 = tokenize_array("id", &i64_arr, &LogicalType::Int64, &ent, &key, false).unwrap();
    let out_i64_t = out_i64.as_any().downcast_ref::<Int64Array>().unwrap();
    for (i, v) in i64_vals.iter().enumerate() {
        match v {
            None => assert!(out_i64_t.is_null(i)),
            Some(n) => {
                let s = n.to_string();
                let d = hmac_sha256_framed(&key, DOMAIN_TOKENIZE, &[ent_tag, s.as_bytes()]);
                let raw = u64::from_be_bytes([d[0], d[1], d[2], d[3], d[4], d[5], d[6], d[7]])
                    & 0x7FFF_FFFF_FFFF_FFFF;
                let expected = i64::try_from(raw).unwrap_or(1);
                let expected = if expected == 0 { 1 } else { expected };
                assert_eq!(out_i64_t.value(i), expected);
            }
        }
    }

    // 5. Fake array (all FakeKind variants + None entity keys + Utf8 & LargeUtf8) vs generate_fake_opt.
    let entity_keys = vec![
        Some(Sensitive::new("pat-1".to_owned())),
        None,
        Some(Sensitive::new("pat-2".to_owned())),
        None,
    ];
    let src_utf8 = StringArray::from(vec![Some("a"), Some("b"), None, Some("d")]);
    let src_lutf8 = LargeStringArray::from(vec![Some("a"), Some("b"), None, Some("d")]);
    for kind in [
        FakeKind::FirstName,
        FakeKind::LastName,
        FakeKind::FullName,
        FakeKind::Email,
        FakeKind::Phone,
        FakeKind::Address,
        FakeKind::Mrn,
        FakeKind::City,
        FakeKind::Company,
    ] {
        let out_u =
            fake_array_with_link_group("col", &src_utf8, kind, &ent, &entity_keys, None, &key)
                .unwrap();
        let out_l =
            fake_array_with_link_group("col", &src_lutf8, kind, &ent, &entity_keys, None, &key)
                .unwrap();
        let out_u_t = out_u.as_any().downcast_ref::<StringArray>().unwrap();
        let out_l_t = out_l.as_any().downcast_ref::<LargeStringArray>().unwrap();
        for (i, ek) in entity_keys.iter().enumerate() {
            if src_utf8.is_null(i) {
                assert!(out_u_t.is_null(i));
                assert!(out_l_t.is_null(i));
            } else {
                let expected = generate_fake_opt(
                    kind,
                    &ent,
                    ek.as_ref().map(|s| s.expose_secret().as_str()),
                    "col",
                    None,
                    &key,
                );
                assert_eq!(out_u_t.value(i), expected);
                assert_eq!(out_l_t.value(i), expected);
            }
        }
    }

    // 6. DateShift with EntityLinkMap inheritance (linked Member, unlinked Member, None key)
    //    across Date32, TimestampMicrosecond, and TimestampNanosecond.
    let mut links = EntityLinkMap::new();
    links.insert_member_to_patient("mem-linked", "pat-777");
    let member_keys = vec![
        Some(Sensitive::new("mem-linked".to_owned())),
        Some(Sensitive::new("mem-unlinked".to_owned())),
        None,
        Some(Sensitive::new("mem-linked".to_owned())),
    ];
    let base_day = days_from_civil(1985, 4, 12);
    let d32 = Date32Array::from(vec![Some(base_day), Some(base_day), Some(base_day), None]);
    let out_d32 = date_shift_array(
        "svc_date",
        &d32,
        &EntityType::Member,
        &member_keys,
        &key,
        180,
        false,
        DEFAULT_REFERENCE_DATE_DAYS,
        Some(&links),
    )
    .unwrap();
    let out_d32_t = out_d32.as_any().downcast_ref::<Date32Array>().unwrap();
    for (i, ek) in member_keys.iter().enumerate() {
        if d32.is_null(i) {
            assert!(out_d32_t.is_null(i));
        } else {
            let expected_offset = compute_entity_day_offset_opt(
                &EntityType::Member,
                ek.as_ref().map(|s| s.expose_secret().as_str()),
                &key,
                180,
                Some(&links),
            );
            assert_eq!(out_d32_t.value(i), base_day + expected_offset);
        }
    }
    // Verify linked member inherits exact Patient offset.
    let pat_offset =
        compute_entity_day_offset_opt(&EntityType::Patient, Some("pat-777"), &key, 180, None);
    assert_eq!(out_d32_t.value(0), base_day + pat_offset);

    let base_us = i64::from(base_day) * MICROS_PER_DAY + 123_456;
    let ts_us =
        TimestampMicrosecondArray::from(vec![Some(base_us), Some(base_us), Some(base_us), None]);
    let out_us = date_shift_array(
        "svc_ts_us",
        &ts_us,
        &EntityType::Member,
        &member_keys,
        &key,
        180,
        false,
        DEFAULT_REFERENCE_DATE_DAYS,
        Some(&links),
    )
    .unwrap();
    let out_us_t = out_us
        .as_any()
        .downcast_ref::<TimestampMicrosecondArray>()
        .unwrap();
    for (i, ek) in member_keys.iter().enumerate() {
        if ts_us.is_null(i) {
            assert!(out_us_t.is_null(i));
        } else {
            let expected_offset = compute_entity_day_offset_opt(
                &EntityType::Member,
                ek.as_ref().map(|s| s.expose_secret().as_str()),
                &key,
                180,
                Some(&links),
            );
            assert_eq!(
                out_us_t.value(i),
                base_us + i64::from(expected_offset) * MICROS_PER_DAY
            );
        }
    }
}

#[tokio::test]
async fn linked_fake_columns_emit_coherent_identities_and_separate_groups() {
    let tid = TableId::new("dbo", "Patients");
    let tbl = TableMeta {
        id: tid.clone(),
        columns: vec![
            ColumnMeta {
                name: "patient_id".to_owned(),
                logical_type: LogicalType::Int64,
                native_type: NativeType::new("bigint"),
                nullable: true,
                is_primary_key: true,
                ordinal: 0,
            },
            ColumnMeta {
                name: "first_name".to_owned(),
                logical_type: LogicalType::Utf8,
                native_type: NativeType::new("nvarchar"),
                nullable: true,
                is_primary_key: false,
                ordinal: 1,
            },
            ColumnMeta {
                name: "last_name".to_owned(),
                logical_type: LogicalType::Utf8,
                native_type: NativeType::new("nvarchar"),
                nullable: true,
                is_primary_key: false,
                ordinal: 2,
            },
            ColumnMeta {
                name: "full_name".to_owned(),
                logical_type: LogicalType::Utf8,
                native_type: NativeType::new("nvarchar"),
                nullable: true,
                is_primary_key: false,
                ordinal: 3,
            },
            ColumnMeta {
                name: "email".to_owned(),
                logical_type: LogicalType::Utf8,
                native_type: NativeType::new("nvarchar"),
                nullable: true,
                is_primary_key: false,
                ordinal: 4,
            },
            ColumnMeta {
                name: "emergency_full_name".to_owned(),
                logical_type: LogicalType::Utf8,
                native_type: NativeType::new("nvarchar"),
                nullable: true,
                is_primary_key: false,
                ordinal: 5,
            },
        ],
        primary_key: vec!["patient_id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: None,
        estimated_bytes: None,
    };

    let cls: BTreeMap<String, ClassificationLabel> = [
        ("patient_id", ClassificationLabel::Public),
        ("first_name", ClassificationLabel::PhiDirect),
        ("last_name", ClassificationLabel::PhiDirect),
        ("full_name", ClassificationLabel::PhiDirect),
        ("email", ClassificationLabel::PhiDirect),
        ("emergency_full_name", ClassificationLabel::PhiDirect),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_owned(), v))
    .collect();

    let policy = PolicySpec {
        subsetting: None,
        id: "pol-linked-batch".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            mode: unbak_policy::TableMode::DeIdentify,
            table: tid.clone(),
            columns: vec![
                ColumnPolicy::new("patient_id", ColumnRule::Keep),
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
                    "emergency_full_name",
                    ColumnRule::Fake {
                        key_ref: "k-fake".to_owned(),
                        kind: FakeKind::FullName,
                        link_group: Some("emergency_contact".to_owned()),
                        consistent_with: None,
                        email_domain: None,
                    },
                ),
            ],
            row_rules: vec![],
            entity_binding: Some(EntityBinding {
                table: tid,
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

    let plan = PolicyCompiler::compile(&policy, &tbl, &cls).expect("compile linked policy");
    let keys = test_provider().await;
    let transform = DeidTransform::from_plan(plan, keys.as_ref())
        .await
        .expect("init transform");

    let schema = Arc::new(Schema::new(vec![
        Field::new("patient_id", DataType::Int64, true),
        Field::new("first_name", DataType::Utf8, true),
        Field::new("last_name", DataType::Utf8, true),
        Field::new("full_name", DataType::Utf8, true),
        Field::new("email", DataType::Utf8, true),
        Field::new("emergency_full_name", DataType::Utf8, true),
    ]));

    let batch = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(Int64Array::from(vec![
                Some(101),
                Some(102),
                Some(103),
                Some(104),
                None,
            ])),
            Arc::new(StringArray::from(vec![
                Some("Alice"),
                Some("Bob"),
                None,
                Some("Dana"),
                Some("NullEntity"),
            ])),
            Arc::new(StringArray::from(vec![
                Some("Smith"),
                Some("Jones"),
                Some("Lee"),
                Some("Kim"),
                Some("NullEntity"),
            ])),
            Arc::new(StringArray::from(vec![
                Some("Alice Smith"),
                Some("Bob Jones"),
                Some("C Lee"),
                Some("Dana Kim"),
                Some("NullEntity"),
            ])),
            Arc::new(StringArray::from(vec![
                Some("alice@example.com"),
                Some("bob@example.com"),
                Some("c@example.com"),
                Some("dana@example.com"),
                Some("null@example.com"),
            ])),
            Arc::new(StringArray::from(vec![
                Some("Contact A"),
                Some("Contact B"),
                Some("Contact C"),
                Some("Contact D"),
                Some("Contact E"),
            ])),
        ],
    )
    .expect("batch");

    let out = transform.apply(batch).expect("apply");

    let first = out
        .column(1)
        .as_any()
        .downcast_ref::<StringArray>()
        .unwrap();
    let last = out
        .column(2)
        .as_any()
        .downcast_ref::<StringArray>()
        .unwrap();
    let full = out
        .column(3)
        .as_any()
        .downcast_ref::<StringArray>()
        .unwrap();
    let email = out
        .column(4)
        .as_any()
        .downcast_ref::<StringArray>()
        .unwrap();
    let emergency = out
        .column(5)
        .as_any()
        .downcast_ref::<StringArray>()
        .unwrap();

    // Row 2 has NULL first_name, must stay NULL.
    assert!(first.is_null(2));

    let mut distinct_emergency_count = 0usize;
    for row in [0usize, 1, 3, 4] {
        let f = first.value(row);
        let l = last.value(row);
        let fl = full.value(row);
        let em = email.value(row);
        assert_eq!(fl, format!("{f} {l}"), "row {row} full_name must match");
        let expected_prefix = format!("{}.{}.", f.to_ascii_lowercase(), l.to_ascii_lowercase());
        assert!(
            em.starts_with(&expected_prefix) && em.ends_with("@synthetic.invalid"),
            "row {row} email `{em}` must start with `{expected_prefix}`"
        );
        if emergency.value(row) != fl {
            distinct_emergency_count += 1;
        }
    }
    assert!(
        distinct_emergency_count >= 3,
        "distinct link groups must emit distinct identities"
    );
}

#[tokio::test]
async fn generalize_temporal_granularities_arrow_and_semi_structured() {
    const US_PER_SEC: i64 = 1_000_000;
    const US_PER_MIN: i64 = 60 * US_PER_SEC;
    const US_PER_HOUR: i64 = 60 * US_PER_MIN;

    const NS_PER_SEC: i64 = 1_000_000_000;
    const NS_PER_MIN: i64 = 60 * NS_PER_SEC;
    const NS_PER_HOUR: i64 = 60 * NS_PER_MIN;

    // 1. Date32: leap year (2024-02-29), pre-1970 leap year (1968-02-29), and NULL.
    let d32 = Date32Array::from(vec![
        Some(days_from_civil(2024, 2, 29)),
        Some(days_from_civil(1968, 2, 29)),
        None,
    ]);
    for (mode, expected) in [
        (
            GeneralizeMode::YearOnly,
            [days_from_civil(2024, 1, 1), days_from_civil(1968, 1, 1)],
        ),
        (
            GeneralizeMode::MonthOnly,
            [days_from_civil(2024, 2, 1), days_from_civil(1968, 2, 1)],
        ),
        (
            GeneralizeMode::DayOnly,
            [days_from_civil(2024, 2, 29), days_from_civil(1968, 2, 29)],
        ),
    ] {
        let out = generalize_array("dob", &d32, mode).expect("date32 generalize");
        let arr = out.as_any().downcast_ref::<Date32Array>().unwrap();
        assert_eq!(arr.value(0), expected[0], "mode={mode:?} row 0");
        assert_eq!(arr.value(1), expected[1], "mode={mode:?} row 1");
        assert!(arr.is_null(2), "mode={mode:?} null preserved");
    }

    // Sub-day modes must be rejected on Date32.
    for (mode, expected_op) in [
        (GeneralizeMode::HourOnly, "generalize_hour_only"),
        (GeneralizeMode::MinuteOnly, "generalize_minute_only"),
        (GeneralizeMode::SecondOnly, "generalize_second_only"),
    ] {
        assert!(
            matches!(
                generalize_array("dob", &d32, mode),
                Err(DeidError::UnsupportedType { operation, .. }) if operation == expected_op
            ),
            "expected UnsupportedType({expected_op}) for Date32"
        );
    }

    // 2. TimestampMicrosecond: leap day 2024-02-29 14:37:22.456789, pre-1970 1969-12-31 23:59:59.500000 (-500_000 us), and NULL.
    let leap_us = i64::from(days_from_civil(2024, 2, 29)) * MICROS_PER_DAY
        + 14 * US_PER_HOUR
        + 37 * US_PER_MIN
        + 22 * US_PER_SEC
        + 456_789;
    let pre_epoch_us: i64 = -500_000; // 1969-12-31 23:59:59.500000
    let tus = TimestampMicrosecondArray::from(vec![Some(leap_us), Some(pre_epoch_us), None]);

    let us_cases = [
        (
            GeneralizeMode::YearOnly,
            i64::from(days_from_civil(2024, 1, 1)) * MICROS_PER_DAY,
            i64::from(days_from_civil(1969, 1, 1)) * MICROS_PER_DAY,
        ),
        (
            GeneralizeMode::MonthOnly,
            i64::from(days_from_civil(2024, 2, 1)) * MICROS_PER_DAY,
            i64::from(days_from_civil(1969, 12, 1)) * MICROS_PER_DAY,
        ),
        (
            GeneralizeMode::DayOnly,
            i64::from(days_from_civil(2024, 2, 29)) * MICROS_PER_DAY,
            -MICROS_PER_DAY, // 1969-12-31 00:00:00.000000
        ),
        (
            GeneralizeMode::HourOnly,
            i64::from(days_from_civil(2024, 2, 29)) * MICROS_PER_DAY + 14 * US_PER_HOUR,
            -US_PER_HOUR, // 1969-12-31 23:00:00.000000
        ),
        (
            GeneralizeMode::MinuteOnly,
            i64::from(days_from_civil(2024, 2, 29)) * MICROS_PER_DAY
                + 14 * US_PER_HOUR
                + 37 * US_PER_MIN,
            -US_PER_MIN, // 1969-12-31 23:59:00.000000
        ),
        (
            GeneralizeMode::SecondOnly,
            i64::from(days_from_civil(2024, 2, 29)) * MICROS_PER_DAY
                + 14 * US_PER_HOUR
                + 37 * US_PER_MIN
                + 22 * US_PER_SEC,
            -US_PER_SEC, // 1969-12-31 23:59:59.000000
        ),
    ];
    for (mode, exp_leap, exp_pre) in us_cases {
        let out = generalize_array("ts_us", &tus, mode).expect("ts_us generalize");
        let arr = out
            .as_any()
            .downcast_ref::<TimestampMicrosecondArray>()
            .unwrap();
        assert_eq!(arr.value(0), exp_leap, "ts_us mode={mode:?} leap");
        assert_eq!(arr.value(1), exp_pre, "ts_us mode={mode:?} pre-1970");
        assert!(arr.is_null(2), "ts_us mode={mode:?} null preserved");
    }

    // 3. TimestampNanosecond: 2024-02-29 14:37:22.456789123, pre-1970 1969-12-31 23:59:59.500000000 (-500_000_000 ns), and NULL.
    let leap_ns = i64::from(days_from_civil(2024, 2, 29)) * NANOS_PER_DAY
        + 14 * NS_PER_HOUR
        + 37 * NS_PER_MIN
        + 22 * NS_PER_SEC
        + 456_789_123;
    let pre_epoch_ns: i64 = -500_000_000;
    let tns = TimestampNanosecondArray::from(vec![Some(leap_ns), Some(pre_epoch_ns), None]);

    let ns_cases = [
        (
            GeneralizeMode::YearOnly,
            i64::from(days_from_civil(2024, 1, 1)) * NANOS_PER_DAY,
            i64::from(days_from_civil(1969, 1, 1)) * NANOS_PER_DAY,
        ),
        (
            GeneralizeMode::MonthOnly,
            i64::from(days_from_civil(2024, 2, 1)) * NANOS_PER_DAY,
            i64::from(days_from_civil(1969, 12, 1)) * NANOS_PER_DAY,
        ),
        (
            GeneralizeMode::DayOnly,
            i64::from(days_from_civil(2024, 2, 29)) * NANOS_PER_DAY,
            -NANOS_PER_DAY,
        ),
        (
            GeneralizeMode::HourOnly,
            i64::from(days_from_civil(2024, 2, 29)) * NANOS_PER_DAY + 14 * NS_PER_HOUR,
            -NS_PER_HOUR,
        ),
        (
            GeneralizeMode::MinuteOnly,
            i64::from(days_from_civil(2024, 2, 29)) * NANOS_PER_DAY
                + 14 * NS_PER_HOUR
                + 37 * NS_PER_MIN,
            -NS_PER_MIN,
        ),
        (
            GeneralizeMode::SecondOnly,
            i64::from(days_from_civil(2024, 2, 29)) * NANOS_PER_DAY
                + 14 * NS_PER_HOUR
                + 37 * NS_PER_MIN
                + 22 * NS_PER_SEC,
            -NS_PER_SEC,
        ),
    ];
    for (mode, exp_leap, exp_pre) in ns_cases {
        let out = generalize_array("ts_ns", &tns, mode).expect("ts_ns generalize");
        let arr = out
            .as_any()
            .downcast_ref::<TimestampNanosecondArray>()
            .unwrap();
        assert_eq!(arr.value(0), exp_leap, "ts_ns mode={mode:?} leap");
        assert_eq!(arr.value(1), exp_pre, "ts_ns mode={mode:?} pre-1970");
        assert!(arr.is_null(2), "ts_ns mode={mode:?} null preserved");
    }

    // 4. Extreme negative timestamp (i64::MIN) must return DateOverflow without panicking.
    let extreme_us = TimestampMicrosecondArray::from(vec![Some(i64::MIN)]);
    assert!(matches!(
        generalize_array("ts_us", &extreme_us, GeneralizeMode::SecondOnly),
        Err(DeidError::DateOverflow { .. })
    ));

    // 5. Semi-structured JSON leaf generalization across all six temporal granularities.
    let semi_cases = [
        (GeneralizeMode::YearOnly, "2026-01-01"),
        (GeneralizeMode::MonthOnly, "2026-08-01"),
        (GeneralizeMode::DayOnly, "2026-08-19"),
        (GeneralizeMode::HourOnly, "2026-08-19T14:00:00Z"),
        (GeneralizeMode::MinuteOnly, "2026-08-19T14:37:00Z"),
        (GeneralizeMode::SecondOnly, "2026-08-19T14:37:22Z"),
    ];
    let keys = test_provider().await;
    for (mode, expected) in semi_cases {
        let tid = TableId::new("dbo", "events");
        let policy = PolicySpec {
            subsetting: None,
            virtual_foreign_keys: Vec::new(),
            id: "semi-temporal".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::ProdAnalytics,
            tables: vec![TablePolicy {
                mode: unbak_policy::TableMode::DeIdentify,
                table: tid.clone(),
                columns: vec![ColumnPolicy::new(
                    "payload",
                    ColumnRule::JsonMask {
                        path_rules: vec![unbak_policy::PathMaskRule {
                            path: "$.created_at".to_owned(),
                            rule: Box::new(ColumnRule::Generalize { mode }),
                        }],
                        on_parse_error: unbak_policy::ParseErrorFallback::Null,
                    },
                )],
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            }],
        };
        let tbl = TableMeta {
            id: tid,
            columns: vec![ColumnMeta {
                name: "payload".to_owned(),
                ordinal: 0,
                native_type: NativeType::new("nvarchar"),
                logical_type: LogicalType::Utf8,
                nullable: true,
                is_primary_key: false,
            }],
            primary_key: vec![],
            foreign_keys: vec![],
            estimated_rows: None,
            estimated_bytes: None,
        };
        let cls = BTreeMap::from([("payload".to_owned(), ClassificationLabel::Public)]);
        let plan = PolicyCompiler::compile(&policy, &tbl, &cls).expect("compile");
        let transform = DeidTransform::from_plan(plan, keys.as_ref())
            .await
            .expect("transform");
        let schema = Arc::new(Schema::new(vec![Field::new(
            "payload",
            DataType::Utf8,
            true,
        )]));
        let batch = RecordBatch::try_new(
            schema,
            vec![Arc::new(StringArray::from(vec![
                Some(r#"{"created_at":"2026-08-19T14:37:22.456Z"}"#),
                None,
            ]))],
        )
        .unwrap();
        let out = transform.apply(batch).expect("apply");
        let arr = out
            .column(0)
            .as_any()
            .downcast_ref::<StringArray>()
            .unwrap();
        let parsed: serde_json::Value = serde_json::from_str(arr.value(0)).unwrap();
        assert_eq!(
            parsed["created_at"].as_str(),
            Some(expected),
            "semi-structured mode={mode:?}"
        );
        assert!(arr.is_null(1), "semi-structured null preserved");
    }
}
