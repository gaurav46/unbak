//! Phase 1 `MSSQLBAK` v2 container indexing (`BakContainer::parse_from_reader`) latency and
//! `read_exact_at` call-count benchmark over a synthetic multi-thousand-chunk compressed backup,
//! measuring both local-disk (`BakReader::open_path`) and simulated high-latency `BakReadAt`
//! readers.
//!
//! Run with:
//! `cargo bench -p source-mssql-bak --bench container_index`

#![forbid(unsafe_code)]
#![warn(clippy::pedantic)]
#![expect(clippy::expect_used, clippy::cast_precision_loss)]

use std::hint::black_box;
use std::io;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use source_mssql_bak::container::{
    BakContainer, CHUNK_HEADER_SIZE, CONTAINER_HEADER_READ_BUF_BYTES, MSSQLBAK_HEADER_SIZE,
};
use source_mssql_bak::reader::{BakReadAt, BakReader};

const NUM_CHUNKS: usize = 2_000;
const CHUNK_SECTORS: u32 = 16; // 8 KiB uncompressed per chunk
const SECTOR_SIZE: usize = 512;
const TAPE_BLOCK_ALIGN: usize = 4096;
const FLAG_COMPRESSED_CHUNK: u8 = 0x21;
const FLAG_SEGMENT_END: u8 = 0x24;
const LOCAL_ITERATIONS: usize = 20;
const SIMULATED_LATENCY: Duration = Duration::from_micros(100);

fn build_synthetic_v2_xpress_bak(num_chunks: usize) -> Vec<u8> {
    let chunk_len = usize::try_from(CHUNK_SECTORS).expect("usize") * SECTOR_SIZE;
    // Single-symbol canonical Huffman table: 'A' has 1-bit code `0`.
    let mut table = [0u8; 256];
    let sym = usize::from(b'A');
    let byte_idx = sym / 2;
    if sym.is_multiple_of(2) {
        table[byte_idx] |= 1;
    } else {
        table[byte_idx] |= 1 << 4;
    }
    let mut payload = table.to_vec();
    payload.resize(table.len() + (chunk_len / 8) + 4, 0);
    let comp_len = u32::try_from(payload.len()).expect("payload len fits u16");

    let mut buf = vec![0u8; MSSQLBAK_HEADER_SIZE];
    buf[0..8].copy_from_slice(b"MSSQLBAK");
    buf[8..12].copy_from_slice(&2u32.to_le_bytes());
    buf[12..16].copy_from_slice(&3u32.to_le_bytes()); // XPRESS

    for _ in 0..num_chunks {
        let w0: u32 = u32::from(FLAG_COMPRESSED_CHUNK) | (CHUNK_SECTORS << 8) | (comp_len << 16);
        buf.extend_from_slice(&w0.to_le_bytes());
        buf.extend_from_slice(&[0u8; CHUNK_HEADER_SIZE - 4]);
        buf.extend_from_slice(&payload);
    }
    buf.extend_from_slice(&u32::from(FLAG_SEGMENT_END).to_le_bytes());
    let rem = buf.len() % TAPE_BLOCK_ALIGN;
    if rem != 0 {
        buf.resize(buf.len() + (TAPE_BLOCK_ALIGN - rem), 0);
    }
    buf
}

#[derive(Debug)]
struct CountingFileReader {
    inner: BakReader,
    read_calls: AtomicUsize,
    bytes_read: AtomicUsize,
}

impl CountingFileReader {
    fn new(inner: BakReader) -> Self {
        Self {
            inner,
            read_calls: AtomicUsize::new(0),
            bytes_read: AtomicUsize::new(0),
        }
    }

    fn reset(&self) {
        self.read_calls.store(0, Ordering::SeqCst);
        self.bytes_read.store(0, Ordering::SeqCst);
    }
}

impl BakReadAt for CountingFileReader {
    fn len(&self) -> u64 {
        self.inner.len()
    }

    fn read_exact_at(&self, offset: u64, buf: &mut [u8]) -> io::Result<()> {
        self.read_calls.fetch_add(1, Ordering::Relaxed);
        self.bytes_read.fetch_add(buf.len(), Ordering::Relaxed);
        self.inner.read_exact_at(offset, buf)
    }
}

#[derive(Debug)]
struct LatencyReader {
    data: Vec<u8>,
    per_read_latency: Duration,
    read_calls: AtomicUsize,
    bytes_read: AtomicUsize,
}

impl LatencyReader {
    fn new(data: Vec<u8>, per_read_latency: Duration) -> Self {
        Self {
            data,
            per_read_latency,
            read_calls: AtomicUsize::new(0),
            bytes_read: AtomicUsize::new(0),
        }
    }
}

impl BakReadAt for LatencyReader {
    fn len(&self) -> u64 {
        u64::try_from(self.data.len()).unwrap_or(u64::MAX)
    }

    fn read_exact_at(&self, offset: u64, buf: &mut [u8]) -> io::Result<()> {
        self.read_calls.fetch_add(1, Ordering::Relaxed);
        self.bytes_read.fetch_add(buf.len(), Ordering::Relaxed);
        std::thread::sleep(self.per_read_latency);
        let start = usize::try_from(offset)
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "offset"))?;
        let end = start
            .checked_add(buf.len())
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "overflow"))?;
        let slice = self
            .data
            .get(start..end)
            .ok_or_else(|| io::Error::new(io::ErrorKind::UnexpectedEof, "eof"))?;
        buf.copy_from_slice(slice);
        Ok(())
    }
}

fn main() {
    let bak = build_synthetic_v2_xpress_bak(NUM_CHUNKS);
    let file_size = bak.len();
    println!(
        "MSSQLBAK v2 container_index bench: chunks={NUM_CHUNKS}, file_size={file_size} B ({:.2} MiB), window_buf={CONTAINER_HEADER_READ_BUF_BYTES} B",
        file_size as f64 / (1024.0 * 1024.0)
    );

    // 1. Local file benchmark via BakReader::open_path
    let path = std::env::temp_dir().join(format!(
        "unbak_bench_container_index_{}.bak",
        std::process::id()
    ));
    std::fs::write(&path, &bak).expect("write temp synthetic bak");
    let file_reader = CountingFileReader::new(BakReader::open_path(&path).expect("open_path"));

    // Warmup
    let warmup = BakContainer::parse_from_reader(&file_reader, None).expect("warmup parse");
    assert_eq!(warmup.chunks.len(), NUM_CHUNKS);

    file_reader.reset();
    let t0 = Instant::now();
    for _ in 0..LOCAL_ITERATIONS {
        let parsed = BakContainer::parse_from_reader(&file_reader, None).expect("local parse");
        black_box(parsed.chunks.len());
    }
    let local_elapsed = t0.elapsed();
    let local_calls_per_iter = file_reader.read_calls.load(Ordering::SeqCst) / LOCAL_ITERATIONS;
    let local_bytes_per_iter = file_reader.bytes_read.load(Ordering::SeqCst) / LOCAL_ITERATIONS;
    let local_avg_us = local_elapsed.as_secs_f64() * 1_000_000.0 / LOCAL_ITERATIONS as f64;
    let _ = std::fs::remove_file(&path);

    println!(
        "  local file (BakReader::open_path, {LOCAL_ITERATIONS} iters): avg={local_avg_us:.1} us/parse, read_exact_at_calls={local_calls_per_iter}, bytes_read={local_bytes_per_iter} B"
    );

    // 2. Simulated high-latency reader (100 us per read)
    let latency_reader = LatencyReader::new(bak, SIMULATED_LATENCY);
    let t1 = Instant::now();
    let parsed_remote =
        BakContainer::parse_from_reader(&latency_reader, None).expect("latency parse");
    let remote_elapsed = t1.elapsed();
    assert_eq!(parsed_remote.chunks.len(), NUM_CHUNKS);
    let remote_calls = latency_reader.read_calls.load(Ordering::SeqCst);
    let remote_bytes = latency_reader.bytes_read.load(Ordering::SeqCst);

    println!(
        "  simulated remote ({} us/read): elapsed={:.2} ms, read_exact_at_calls={remote_calls}, bytes_read={remote_bytes} B",
        SIMULATED_LATENCY.as_micros(),
        remote_elapsed.as_secs_f64() * 1_000.0
    );
}
