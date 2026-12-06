//! Single-core throughput benchmark for P0 Exit Gate #2:
//! 1. MS-XCA XPRESS decompression throughput (MB/s compressed input & MB/s decompressed output).
//! 2. Full end-to-end `.bak` XPRESS -> MTF -> Page -> Record -> Arrow decode throughput.
//! 3. Extrapolated worker cores required for the 1.4 GB/s (10 TB / 2 h) scale target.
//!
//! Run with:
//! `UNBAK_TESTDATA_CACHE=<path> cargo bench -p source-mssql-bak --bench decode_throughput`

#![forbid(unsafe_code)]
#![allow(clippy::expect_used, clippy::disallowed_methods)]

use std::env;
use std::fs;
use std::hint::black_box;
use std::path::PathBuf;
use std::time::{Duration, Instant};

use source_mssql_bak::{
    BakContainer, XpressHuffmanDecoder, discover_catalog, extract_mqda_pages,
    source::decode_projected_from_mtf,
};
use tokio_util::sync::CancellationToken;
use unbak_core::{Projection, TableId};

const TARGET_THROUGHPUT_MB_PER_SEC: f64 = 1400.0; // ~1.4 GB/s (10 TB / 2 h)
const MIN_BENCH_DURATION: Duration = Duration::from_secs(2);

fn resolve_xpress_bak() -> Option<PathBuf> {
    if let Ok(cache) = env::var("UNBAK_TESTDATA_CACHE") {
        let p = PathBuf::from(cache).join("p0").join("p0_xpress.bak");
        if p.is_file() {
            return Some(p);
        }
    }
    if let Ok(home) = env::var("HOME") {
        let p = PathBuf::from(home)
            .join(".cache")
            .join("unbak-testdata")
            .join("p0")
            .join("p0_xpress.bak");
        if p.is_file() {
            return Some(p);
        }
    }
    None
}

#[allow(clippy::cast_precision_loss)]
fn main() {
    let Some(bak_path) = resolve_xpress_bak() else {
        eprintln!(
            "Skipping decode_throughput benchmark: p0_xpress.bak not found \
             (set UNBAK_TESTDATA_CACHE or populate $HOME/.cache/unbak-testdata/p0)."
        );
        return;
    };

    let raw = fs::read(&bak_path).expect("read p0_xpress.bak");
    let container = BakContainer::parse(&raw).expect("parse MSSQLBAK v2 container");
    let compressed_bytes = raw.len();
    let uncompressed_bytes =
        usize::try_from(container.total_uncompressed_bytes).expect("u64->usize");
    let ratio = uncompressed_bytes as f64 / compressed_bytes as f64;

    println!("=== unbak P0 single-core decode throughput benchmark ===");
    println!(
        "Input: p0_xpress.bak ({compressed_bytes} B compressed -> {uncompressed_bytes} B MTF, \
         ratio {ratio:.2}x, {} chunks)",
        container.chunks.len()
    );

    // Warm-up + discover catalog once to obtain full-table projections.
    let mut decoder = XpressHuffmanDecoder::new();
    let mut mtf_buf = Vec::with_capacity(uncompressed_bytes);
    container
        .decompress_chunk_range(
            &raw,
            0,
            container.chunks.len(),
            uncompressed_bytes,
            &mut decoder,
            &mut mtf_buf,
        )
        .expect("warmup decompress");
    let pages = extract_mqda_pages(&mtf_buf).expect("warmup mtf");
    let discovered = discover_catalog(&pages).expect("warmup catalog");

    let matrix_id = TableId::new("dbo", "p0_types_matrix");
    let matrix_cols: Vec<String> = discovered
        .catalog
        .table(&matrix_id)
        .expect("p0_types_matrix")
        .columns
        .iter()
        .map(|c| c.name.clone())
        .collect();
    let matrix_proj = Projection::for_table(&matrix_id, matrix_cols).expect("matrix proj");

    let patients_id = TableId::new("dbo", "p0_synthetic_patients");
    let patients_cols: Vec<String> = discovered
        .catalog
        .table(&patients_id)
        .expect("p0_synthetic_patients")
        .columns
        .iter()
        .map(|c| c.name.clone())
        .collect();
    let patients_proj = Projection::for_table(&patients_id, patients_cols).expect("patients proj");

    // 1) Pure single-core MS-XCA XPRESS decompression throughput.
    let mut xpress_iters: u64 = 0;
    let start = Instant::now();
    while start.elapsed() < MIN_BENCH_DURATION {
        container
            .decompress_chunk_range(
                black_box(&raw),
                0,
                container.chunks.len(),
                uncompressed_bytes,
                &mut decoder,
                &mut mtf_buf,
            )
            .expect("xpress decompress");
        black_box(mtf_buf.as_slice());
        xpress_iters += 1;
    }
    let xpress_elapsed = start.elapsed().as_secs_f64();
    let xpress_comp_mb_s =
        (xpress_iters as f64 * compressed_bytes as f64) / (1_000_000.0 * xpress_elapsed);
    let xpress_uncomp_mb_s =
        (xpress_iters as f64 * uncompressed_bytes as f64) / (1_000_000.0 * xpress_elapsed);
    let xpress_cores = (TARGET_THROUGHPUT_MB_PER_SEC / xpress_comp_mb_s).ceil();

    println!("\n[1] XPRESS Decompression Only ({xpress_iters} iters in {xpress_elapsed:.2} s):");
    println!("    Compressed input   : {xpress_comp_mb_s:8.2} MB/s per core");
    println!("    Decompressed output: {xpress_uncomp_mb_s:8.2} MB/s per core");
    println!("    Cores for 1.4 GB/s : {xpress_cores:.0} cores (compressed input)");

    // 2) Full end-to-end `.bak` XPRESS -> MTF -> Page -> Record -> Arrow (both tables).
    let cancel = CancellationToken::new();
    let mut e2e_iters: u64 = 0;
    let mut total_rows_per_iter = 0usize;
    let start = Instant::now();
    while start.elapsed() < MIN_BENCH_DURATION {
        container
            .decompress_chunk_range(
                black_box(&raw),
                0,
                container.chunks.len(),
                uncompressed_bytes,
                &mut decoder,
                &mut mtf_buf,
            )
            .expect("e2e decompress");
        let b1 = decode_projected_from_mtf(
            &mtf_buf,
            &discovered,
            &matrix_id,
            &matrix_proj,
            4 * 1024 * 1024,
            None,
            &cancel,
        )
        .expect("decode matrix");
        let b2 = decode_projected_from_mtf(
            &mtf_buf,
            &discovered,
            &patients_id,
            &patients_proj,
            4 * 1024 * 1024,
            None,
            &cancel,
        )
        .expect("decode patients");
        total_rows_per_iter = b1
            .iter()
            .map(arrow_array::RecordBatch::num_rows)
            .sum::<usize>()
            + b2.iter()
                .map(arrow_array::RecordBatch::num_rows)
                .sum::<usize>();
        black_box((&b1, &b2));
        e2e_iters += 1;
    }
    let e2e_elapsed = start.elapsed().as_secs_f64();
    let e2e_comp_mb_s = (e2e_iters as f64 * compressed_bytes as f64) / (1_000_000.0 * e2e_elapsed);
    let e2e_uncomp_mb_s =
        (e2e_iters as f64 * uncompressed_bytes as f64) / (1_000_000.0 * e2e_elapsed);
    let e2e_cores = (TARGET_THROUGHPUT_MB_PER_SEC / e2e_comp_mb_s).ceil();

    println!(
        "\n[2] Full E2E XPRESS -> MTF -> Page -> Record -> Arrow ({e2e_iters} iters, \
         {total_rows_per_iter} rows/iter in {e2e_elapsed:.2} s):"
    );
    println!("    Compressed input   : {e2e_comp_mb_s:8.2} MB/s per core");
    println!("    Decompressed output: {e2e_uncomp_mb_s:8.2} MB/s per core");
    println!("    Cores for 1.4 GB/s : {e2e_cores:.0} cores (compressed input)");
}
