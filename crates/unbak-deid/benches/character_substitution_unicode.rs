//! Benchmark for `character_substitution_array` on multilingual and CJK Arrow `StringArray`
//! batches spanning >128 distinct Unicode blocks (CJK Unified Ideographs, Hangul Syllables,
//! and standard multilingual scripts).
//!
//! Run with:
//! `cargo bench -p unbak-deid --bench character_substitution_unicode`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used, clippy::cast_precision_loss)]

use std::hint::black_box;
use std::time::Instant;

use arrow_array::{Array, StringArray};
use sha2::{Digest, Sha256};
use unbak_core::SecretBytes;
use unbak_deid::character_substitution_array;
use unbak_policy::EntityType;

const ROW_COUNT: usize = 4_096;
const RUNS: usize = 7;

fn build_multilingual_cjk_batch() -> (StringArray, usize) {
    // 82 aligned 256-codepoint CJK Unified Ideographs blocks (U+4E00..=U+9FFF)
    // + 44 Hangul Syllables blocks (U+AC00..=U+D7AF)
    // + standard scripts (Greek, Cyrillic, Arabic, Devanagari, Hiragana, Katakana, Latin-1).
    let mut cjk_samples: Vec<char> = Vec::with_capacity(82 * 4);
    for block in 0x4E_u32..=0x9F_u32 {
        let base = block << 8;
        for offset in [0x00_u32, 0x2A, 0x77, 0xC3] {
            if let Some(ch) = char::from_u32(base | offset) {
                cjk_samples.push(ch);
            }
        }
    }

    let mut hangul_samples: Vec<char> = Vec::with_capacity(44 * 2);
    for block in 0xAC_u32..=0xD7_u32 {
        let base = block << 8;
        for offset in [0x00_u32, 0x45] {
            if let Some(ch) = char::from_u32(base | offset) {
                hangul_samples.push(ch);
            }
        }
    }

    let scripts = [
        "ΑΒΓΔΕΖΗΘαβγδεζηθ",
        "АБВГДЕЖЗабвгдежз",
        "ابتثجحخدذرزسشصضط",
        "अआइईउऊएऐ०१२३४५६७",
        "あいうえおかきくけこ",
        "アイウエオカキクケコ",
        "Café-Naïve-Résumé-2026",
    ];

    let mut rows = Vec::with_capacity(ROW_COUNT);
    let mut total_chars = 0usize;
    for i in 0..ROW_COUNT {
        let mut s = String::with_capacity(96);
        // 8 CJK chars across different blocks
        for k in 0..8 {
            let ch = cjk_samples[(i * 7 + k * 19) % cjk_samples.len()];
            s.push(ch);
        }
        s.push('-');
        // 4 Hangul chars across different blocks
        for k in 0..4 {
            let ch = hangul_samples[(i * 5 + k * 11) % hangul_samples.len()];
            s.push(ch);
        }
        s.push('-');
        // Standard script run
        s.push_str(scripts[i % scripts.len()]);
        total_chars += s.chars().count();
        rows.push(s);
    }

    (StringArray::from(rows), total_chars)
}

fn digest_string_array(arr: &StringArray) -> String {
    let mut hasher = Sha256::new();
    for i in 0..arr.len() {
        if arr.is_null(i) {
            hasher.update([0_u8]);
        } else {
            let val = arr.value(i).as_bytes();
            hasher.update([1_u8]);
            hasher.update((val.len() as u64).to_be_bytes());
            hasher.update(val);
        }
    }
    let digest = hasher.finalize();
    let mut out = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

fn median_and_range(samples: &[f64]) -> (f64, f64, f64) {
    let mut sorted = samples.to_vec();
    sorted.sort_by(f64::total_cmp);
    let mid = sorted.len() / 2;
    let median = if sorted.len().is_multiple_of(2) {
        0.5 * (sorted[mid - 1] + sorted[mid])
    } else {
        sorted[mid]
    };
    (median, sorted[0], sorted[sorted.len() - 1])
}

fn main() {
    let key_bytes: Vec<u8> = (0..32_u8)
        .map(|i| i.wrapping_mul(17).wrapping_add(3))
        .collect();
    let key = SecretBytes::new(key_bytes);
    let (batch, total_chars) = build_multilingual_cjk_batch();

    // Warmup + output digest
    let first = character_substitution_array("text", &batch, true, &EntityType::Patient, &key)
        .expect("character_substitution_array should succeed");
    let first_str = first
        .as_any()
        .downcast_ref::<StringArray>()
        .expect("output must be StringArray");
    assert_eq!(first_str.len(), ROW_COUNT);
    let output_sha256 = digest_string_array(first_str);

    let mut samples_ms = Vec::with_capacity(RUNS);
    for _ in 0..RUNS {
        let t0 = Instant::now();
        let out = character_substitution_array("text", &batch, true, &EntityType::Patient, &key)
            .expect("character_substitution_array should succeed");
        black_box(out);
        samples_ms.push(t0.elapsed().as_secs_f64() * 1000.0);
    }

    let (med_ms, min_ms, max_ms) = median_and_range(&samples_ms);
    let rows_per_sec = (ROW_COUNT as f64) / (med_ms / 1000.0);
    let chars_per_sec = (total_chars as f64) / (med_ms / 1000.0);

    println!(
        "character_substitution_unicode benchmark (rows={ROW_COUNT}, chars={total_chars}, runs={RUNS})"
    );
    println!("  output_sha256: {output_sha256}");
    println!(
        "  median={med_ms:.2} ms (range {min_ms:.2}..{max_ms:.2} ms) | {rows_per_sec:.0} rows/s | {chars_per_sec:.0} chars/s"
    );
}
