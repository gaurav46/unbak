//! Release benchmark for batched KEK resolution in `EnvelopeKeyProvider::rotate_all`
//! and concurrent KEK fetch in `EnvelopeCipher::rewrap_dek`.
//!
//! Run with:
//! `cargo bench -p unbak-keys --bench batch_rotation`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used)]

use std::collections::BTreeMap;
use std::hint::black_box;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use unbak_keys::{
    EnvelopeCipher, EnvelopeKeyProvider, FileKekProvider, KekMaterial, KekProvider, Result,
    WrappedSecret,
};

struct InFlightGuard<'a>(&'a AtomicUsize);

impl Drop for InFlightGuard<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

struct LatencyKekProvider {
    inner: FileKekProvider,
    delay: Duration,
    active_kek_id_calls: AtomicUsize,
    get_kek_calls: AtomicUsize,
    in_flight: AtomicUsize,
    peak_in_flight: AtomicUsize,
}

impl LatencyKekProvider {
    fn new(inner: FileKekProvider, delay: Duration) -> Self {
        Self {
            inner,
            delay,
            active_kek_id_calls: AtomicUsize::new(0),
            get_kek_calls: AtomicUsize::new(0),
            in_flight: AtomicUsize::new(0),
            peak_in_flight: AtomicUsize::new(0),
        }
    }

    fn reset_counters(&self) {
        self.active_kek_id_calls.store(0, Ordering::SeqCst);
        self.get_kek_calls.store(0, Ordering::SeqCst);
        self.in_flight.store(0, Ordering::SeqCst);
        self.peak_in_flight.store(0, Ordering::SeqCst);
    }

    fn active_calls(&self) -> usize {
        self.active_kek_id_calls.load(Ordering::SeqCst)
    }

    fn get_calls(&self) -> usize {
        self.get_kek_calls.load(Ordering::SeqCst)
    }

    fn peak_in_flight(&self) -> usize {
        self.peak_in_flight.load(Ordering::SeqCst)
    }
}

#[async_trait]
impl KekProvider for LatencyKekProvider {
    async fn active_kek_id(&self) -> Result<String> {
        self.active_kek_id_calls.fetch_add(1, Ordering::SeqCst);
        if !self.delay.is_zero() {
            tokio::time::sleep(self.delay).await;
        }
        self.inner.active_kek_id().await
    }

    async fn get_kek(&self, kek_id: &str) -> Result<KekMaterial> {
        self.get_kek_calls.fetch_add(1, Ordering::SeqCst);
        let current = self.in_flight.fetch_add(1, Ordering::SeqCst) + 1;
        let _guard = InFlightGuard(&self.in_flight);
        self.peak_in_flight.fetch_max(current, Ordering::SeqCst);
        if !self.delay.is_zero() {
            tokio::time::sleep(self.delay).await;
        }
        self.inner.get_kek(kek_id).await
    }
}

fn synth_kek(seed: u8) -> Vec<u8> {
    (0..32_u8)
        .map(|i| seed.wrapping_add(i.wrapping_mul(13)))
        .collect()
}

fn build_file_keks(active: &str) -> FileKekProvider {
    let mut map = BTreeMap::new();
    map.insert("kek-old-1".to_owned(), synth_kek(0x11));
    map.insert("kek-old-2".to_owned(), synth_kek(0x22));
    map.insert("kek-new".to_owned(), synth_kek(0x33));
    FileKekProvider::from_map(active, map).expect("valid kek map")
}

async fn run_benchmark() {
    let mut originals: Vec<WrappedSecret> = Vec::with_capacity(100);
    let cipher_old_1 = EnvelopeCipher::new(Arc::new(build_file_keks("kek-old-1")));
    let cipher_old_2 = EnvelopeCipher::new(Arc::new(build_file_keks("kek-old-2")));

    for idx in 0..100_u32 {
        let secret_id = format!("sec-{idx:03}");
        let plaintext = format!("synthetic-secret-payload-{idx:03}").into_bytes();
        let cipher = if idx.is_multiple_of(2) {
            &cipher_old_1
        } else {
            &cipher_old_2
        };
        let wrapped = cipher
            .wrap_secret(&secret_id, "tokenize", &plaintext)
            .await
            .expect("wrap secret");
        originals.push(wrapped);
    }

    let delay = Duration::from_millis(20);
    let mock_kek = Arc::new(LatencyKekProvider::new(build_file_keks("kek-new"), delay));
    let store = EnvelopeKeyProvider::new(Arc::clone(&mock_kek) as Arc<dyn KekProvider>);
    for wrapped in &originals {
        store.insert_wrapped(wrapped.clone()).expect("insert");
    }
    mock_kek.reset_counters();

    let start = Instant::now();
    let rotated = store.rotate_all(None).await.expect("rotate_all");
    let elapsed = start.elapsed();
    let _ = black_box(rotated);
    println!(
        "batch_rotation[rotate_all_100]: rotated={rotated} active_calls={} get_calls={} peak_in_flight={} elapsed_ms={:.2}",
        mock_kek.active_calls(),
        mock_kek.get_calls(),
        mock_kek.peak_in_flight(),
        elapsed.as_secs_f64() * 1_000.0,
    );

    let rewrap_delay = Duration::from_millis(60);
    let rewrap_kek = Arc::new(LatencyKekProvider::new(
        build_file_keks("kek-old-1"),
        rewrap_delay,
    ));
    let cipher = EnvelopeCipher::new(Arc::clone(&rewrap_kek) as Arc<dyn KekProvider>);
    let single_wrapped = originals[0].clone();
    rewrap_kek.reset_counters();
    let rewrap_start = Instant::now();
    let rewrapped = cipher
        .rewrap_dek(&single_wrapped, Some("kek-new"))
        .await
        .expect("rewrap diff");
    let rewrap_elapsed = rewrap_start.elapsed();
    let _ = black_box(rewrapped);
    println!(
        "batch_rotation[rewrap_dek_diff]: get_calls={} peak_in_flight={} elapsed_ms={:.2}",
        rewrap_kek.get_calls(),
        rewrap_kek.peak_in_flight(),
        rewrap_elapsed.as_secs_f64() * 1_000.0,
    );
}

fn main() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .expect("build tokio runtime");
    rt.block_on(run_benchmark());
}
