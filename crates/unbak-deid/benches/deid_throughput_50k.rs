//! 50k-row array-level de-identification throughput benchmark covering standard tokenization,
//! format-preserving tokenization (FPE), email faking, per-entity date shifting, and unkeyed
//! character scrambling.
//!
//! Run with:
//! `cargo bench -p unbak-deid --bench deid_throughput_50k`

#![forbid(unsafe_code)]
#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::hint::black_box;
use std::time::Instant;

use arrow_array::{Date32Array, StringArray};
use unbak_core::{SecretBytes, Sensitive};
use unbak_deid::{
    DEFAULT_REFERENCE_DATE_DAYS, character_scramble_array, date_shift_array, days_from_civil,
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
            if i % 2 == 0 { "AB" } else { "cd" }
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
            if i % 100 == 0 {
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
    let scramble_out =
        black_box(character_scramble_array("scramble", &scramble_input, true, &ent, None).unwrap());
    let scramble_ms = t4.elapsed().as_secs_f64() * 1000.0;

    let total_ms = tok_ms + fpe_ms + fake_ms + shift_ms + scramble_ms;
    assert_eq!(tok_out.len(), ROWS);
    assert_eq!(fpe_out.len(), ROWS);
    assert_eq!(fake_out.len(), ROWS);
    assert_eq!(shift_out.len(), ROWS);
    assert_eq!(scramble_out.len(), ROWS);

    println!(
        "50k-row benchmark: tokenize={tok_ms:.2}ms, fpe={fpe_ms:.2}ms, fake_email={fake_ms:.2}ms, date_shift={shift_ms:.2}ms, scramble_unkeyed={scramble_ms:.2}ms, total={total_ms:.2}ms"
    );
}
