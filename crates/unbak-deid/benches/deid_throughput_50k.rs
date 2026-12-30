//! 50k-row array-level de-identification throughput benchmark covering standard tokenization,
//! format-preserving tokenization (FPE), email faking, per-entity date shifting, and unkeyed
//! character scrambling.
//!
//! Run with:
//! `cargo bench -p unbak-deid --bench deid_throughput_50k`

#![forbid(unsafe_code)]
#![expect(clippy::unwrap_used)]

use std::hint::black_box;
use std::time::Instant;

use arrow_array::{Date32Array, Float64Array, StringArray};
use unbak_core::{SecretBytes, Sensitive};
use unbak_deid::{
    ContinuousProfiler, ContinuousProfilerConfig, DEFAULT_REFERENCE_DATE_DAYS,
    character_scramble_array, continuous_arrays_partitioned, date_shift_array, days_from_civil,
    fake_array_with_link_group, tokenize_array,
};
use unbak_policy::{EntityType, FakeKind};
use unbak_types::LogicalType;

fn bench_key(seed: u8) -> SecretBytes {
    SecretBytes::new(
        (0..32_u8)
            .map(|i| seed.wrapping_add(i.wrapping_mul(17)))
            .collect::<Vec<_>>(),
    )
}

fn main() {
    const ROWS: usize = 50_000;
    let key = bench_key(0x5A);
    let ent = EntityType::Patient;

    let std_tok_input = StringArray::from_iter_values((0..ROWS).map(|i| format!("SYN-ID-{i:08}")));
    let fpe_input = StringArray::from_iter_values((0..ROWS).map(|i| {
        format!(
            "NY-{:03}-{:04}-{}",
            i % 1000,
            (i * 7) % 10_000,
            if i.is_multiple_of(2) { "AB" } else { "cd" }
        )
    }));
    let email_input =
        StringArray::from_iter_values((0..ROWS).map(|i| format!("user{i}@example.invalid")));
    let date_input = Date32Array::from_iter_values((0..ROWS).map(|i| {
        let year = 1940 + i32::try_from(i % 70).unwrap();
        let month = 1 + u32::try_from(i % 12).unwrap();
        let day = 1 + u32::try_from(i % 28).unwrap();
        days_from_civil(year, month, day)
    }));
    let scramble_input =
        StringArray::from_iter_values((0..ROWS).map(|i| format!("SYN-{i:08}-AbCdEfGh-0123456789")));
    let entity_keys: Vec<Option<Sensitive<String>>> = (0..ROWS)
        .map(|i| {
            if i.is_multiple_of(100) {
                None
            } else {
                Some(Sensitive::new(format!("pat-{}", i % 10_000)))
            }
        })
        .collect();

    // Warm up once
    let _ = black_box(
        tokenize_array("id", &std_tok_input, &LogicalType::Utf8, &ent, &key, false).unwrap(),
    );

    let t0 = Instant::now();
    let tok_out = black_box(
        tokenize_array("id", &std_tok_input, &LogicalType::Utf8, &ent, &key, false).unwrap(),
    );
    let tok_ms = t0.elapsed().as_secs_f64() * 1000.0;

    let t1 = Instant::now();
    let fpe_out =
        black_box(tokenize_array("fpe", &fpe_input, &LogicalType::Utf8, &ent, &key, true).unwrap());
    let fpe_ms = t1.elapsed().as_secs_f64() * 1000.0;

    let t2 = Instant::now();
    let fake_out = black_box(
        fake_array_with_link_group(
            "email",
            &email_input,
            FakeKind::Email,
            &ent,
            &entity_keys,
            None,
            &key,
        )
        .unwrap(),
    );
    let fake_ms = t2.elapsed().as_secs_f64() * 1000.0;

    let t3 = Instant::now();
    let shift_out = black_box(
        date_shift_array(
            "dob",
            &date_input,
            &ent,
            &entity_keys,
            &key,
            180,
            true,
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .unwrap(),
    );
    let shift_ms = t3.elapsed().as_secs_f64() * 1000.0;

    let t4 = Instant::now();
    let scramble_out = black_box(
        character_scramble_array("scramble", &scramble_input, true, &ent, None, None).unwrap(),
    );
    let scramble_ms = t4.elapsed().as_secs_f64() * 1000.0;

    let cont_dense = Float64Array::from_iter_values((0..ROWS).map(|i| 100.0 + (i % 1_000) as f64));
    let cont_sparse = Float64Array::from_iter((0..ROWS).map(|i| {
        if i.is_multiple_of(10) {
            Some(100.0 + (i % 1_000) as f64)
        } else {
            None
        }
    }));
    let cont_parts = StringArray::from_iter_values((0..ROWS).map(|i| match i % 8 {
        0 => "p0",
        1 => "p1",
        2 => "p2",
        3 => "p3",
        4 => "p4",
        5 => "p5",
        6 => "p6",
        _ => "p7",
    }));

    let t5 = Instant::now();
    let mut prof_unpart = ContinuousProfiler::new(ContinuousProfilerConfig::univariate(
        "amount".to_owned(),
        Some(0.0),
        Some(10_000.0),
        Some(64),
        false,
        None,
        None,
    ));
    prof_unpart
        .observe_arrays_with_partitions(&[&cont_dense], &[])
        .unwrap();
    let prof_unpart_ms = t5.elapsed().as_secs_f64() * 1000.0;
    let profile_unpart = prof_unpart.finish().unwrap();

    let t6 = Instant::now();
    let mut prof_part = ContinuousProfiler::new(ContinuousProfilerConfig::univariate(
        "amount".to_owned(),
        Some(0.0),
        Some(10_000.0),
        Some(64),
        false,
        None,
        None,
    ));
    prof_part
        .observe_arrays_with_partitions(&[&cont_dense], &[&cont_parts])
        .unwrap();
    let prof_part_ms = t6.elapsed().as_secs_f64() * 1000.0;
    let profile_part = prof_part.finish().unwrap();

    let t7 = Instant::now();
    let cont_unpart_out = black_box(
        continuous_arrays_partitioned(
            "amount",
            &[&cont_dense],
            &profile_unpart,
            &[],
            &[(Some(0.0), Some(10_000.0))],
            &[true],
            &ent,
            Some(&entity_keys),
            Some(&key),
        )
        .unwrap(),
    );
    let cont_unpart_ms = t7.elapsed().as_secs_f64() * 1000.0;

    let t8 = Instant::now();
    let cont_part_out = black_box(
        continuous_arrays_partitioned(
            "amount",
            &[&cont_dense],
            &profile_part,
            &[&cont_parts],
            &[(Some(0.0), Some(10_000.0))],
            &[true],
            &ent,
            Some(&entity_keys),
            Some(&key),
        )
        .unwrap(),
    );
    let cont_part_ms = t8.elapsed().as_secs_f64() * 1000.0;

    let t9 = Instant::now();
    let cont_sparse_out = black_box(
        continuous_arrays_partitioned(
            "amount",
            &[&cont_sparse],
            &profile_unpart,
            &[],
            &[(Some(0.0), Some(10_000.0))],
            &[true],
            &ent,
            Some(&entity_keys),
            Some(&key),
        )
        .unwrap(),
    );
    let cont_sparse_ms = t9.elapsed().as_secs_f64() * 1000.0;

    let total_ms = tok_ms + fpe_ms + fake_ms + shift_ms + scramble_ms;
    assert_eq!(tok_out.len(), ROWS);
    assert_eq!(fpe_out.len(), ROWS);
    assert_eq!(fake_out.len(), ROWS);
    assert_eq!(shift_out.len(), ROWS);
    assert_eq!(scramble_out.len(), ROWS);
    assert_eq!(cont_unpart_out[0].len(), ROWS);
    assert_eq!(cont_part_out[0].len(), ROWS);
    assert_eq!(cont_sparse_out[0].len(), ROWS);

    println!(
        "50k-row benchmark: tokenize={tok_ms:.2}ms, fpe={fpe_ms:.2}ms, fake_email={fake_ms:.2}ms, date_shift={shift_ms:.2}ms, scramble_unkeyed={scramble_ms:.2}ms, total={total_ms:.2}ms"
    );
    println!(
        "50k-row continuous: pass1_unpart={prof_unpart_ms:.2}ms, pass1_part={prof_part_ms:.2}ms, pass2_unpart_keyed={cont_unpart_ms:.2}ms, pass2_part_keyed={cont_part_ms:.2}ms, pass2_sparse_null_keyed={cont_sparse_ms:.2}ms"
    );
}
