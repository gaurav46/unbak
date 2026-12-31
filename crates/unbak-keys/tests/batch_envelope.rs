//! Regression tests for batched envelope encryption/decryption in `EnvelopeCipher`
//! (`prepare_wrap_batch`, `prepare_unwrap_batch`, `WrapBatch`, and `UnwrapBatch`).

#![forbid(unsafe_code)]
#![expect(clippy::expect_used)]

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use async_trait::async_trait;
use unbak_keys::{
    ENVELOPE_ALGORITHM_AES_256_GCM, ENVELOPE_VERSION_V1, EnvelopeCipher, FileKekProvider,
    KekMaterial, KekProvider, KeyError, Result, WrappedSecret,
};

struct InFlightGuard<'a>(&'a AtomicUsize);

impl Drop for InFlightGuard<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

struct CountingLatencyKekProvider {
    inner: FileKekProvider,
    delay: Duration,
    active_kek_id_calls: AtomicUsize,
    get_kek_calls: AtomicUsize,
    in_flight: AtomicUsize,
    peak_in_flight: AtomicUsize,
}

impl CountingLatencyKekProvider {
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

    fn reset(&self) {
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
impl KekProvider for CountingLatencyKekProvider {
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
        .map(|i| seed.wrapping_add(i.wrapping_mul(17)))
        .collect()
}

fn build_file_keks(active: &str) -> FileKekProvider {
    let mut map = BTreeMap::new();
    map.insert("kek-1".to_owned(), synth_kek(0x11));
    map.insert("kek-2".to_owned(), synth_kek(0x22));
    map.insert("kek-3".to_owned(), synth_kek(0x33));
    FileKekProvider::from_map(active, map).expect("valid kek map")
}

#[tokio::test]
async fn prepare_wrap_batch_resolves_active_kek_once_and_uses_unique_deks_and_nonces() {
    let provider = Arc::new(CountingLatencyKekProvider::new(
        build_file_keks("kek-1"),
        Duration::ZERO,
    ));
    let cipher = EnvelopeCipher::new(Arc::clone(&provider) as Arc<dyn KekProvider>);

    let owned_inputs: Vec<(String, Vec<u8>)> = (0..200_u32)
        .map(|i| {
            (
                format!("diag-entry-{i:03}"),
                format!("synthetic payload {i}").into_bytes(),
            )
        })
        .collect();
    let borrowed_inputs: Vec<(&str, &str, &[u8])> = owned_inputs
        .iter()
        .map(|(id, pt)| (id.as_str(), "diagnostic_run_log", pt.as_slice()))
        .collect();

    let wrap_batch = cipher
        .prepare_wrap_batch()
        .await
        .expect("prepare_wrap_batch");
    let wrapped = wrap_batch.wrap_all(borrowed_inputs).expect("wrap_all");

    assert_eq!(wrapped.len(), 200);
    assert_eq!(provider.active_calls(), 1);
    assert_eq!(provider.get_calls(), 1);

    let mut dek_nonces = BTreeSet::new();
    let mut data_nonces = BTreeSet::new();
    let mut wrapped_deks = BTreeSet::new();
    for (env, (expected_id, _)) in wrapped.iter().zip(&owned_inputs) {
        assert_eq!(env.secret_id, *expected_id);
        assert_eq!(env.purpose, "diagnostic_run_log");
        assert_eq!(env.kek_id, "kek-1");
        assert_eq!(env.algorithm, ENVELOPE_ALGORITHM_AES_256_GCM);
        assert_eq!(env.version, ENVELOPE_VERSION_V1);
        assert!(dek_nonces.insert(env.dek_nonce));
        assert!(data_nonces.insert(env.data_nonce));
        assert!(wrapped_deks.insert(env.wrapped_dek.clone()));
    }

    // Verify single-item unwrap_secret compatibility and batch unwrap round-trip.
    provider.reset();
    let refs: Vec<&WrappedSecret> = wrapped.iter().collect();
    let unwrap_batch = cipher
        .prepare_unwrap_batch(&refs)
        .await
        .expect("prepare_unwrap_batch");
    let unwrapped_all = unwrap_batch.unwrap_all(wrapped.iter()).expect("unwrap_all");
    assert_eq!(provider.active_calls(), 0);
    assert_eq!(provider.get_calls(), 1);
    for (pt, (_, expected)) in unwrapped_all.iter().zip(&owned_inputs) {
        assert_eq!(pt.expose_secret(), expected.as_slice());
    }

    let first_single = cipher
        .unwrap_secret(&wrapped[0])
        .await
        .expect("single unwrap_secret");
    assert_eq!(first_single.expose_secret(), owned_inputs[0].1.as_slice());
}

#[tokio::test]
async fn prepare_unwrap_batch_fetches_each_unique_kek_once_concurrently() {
    let c1 = EnvelopeCipher::new(Arc::new(build_file_keks("kek-1")));
    let c2 = EnvelopeCipher::new(Arc::new(build_file_keks("kek-2")));
    let c3 = EnvelopeCipher::new(Arc::new(build_file_keks("kek-3")));

    let mut envelopes = Vec::with_capacity(90);
    let mut expected_plaintexts = Vec::with_capacity(90);
    for i in 0..90_u32 {
        let id = format!("sec-{i:03}");
        let pt = format!("payload-{i:03}").into_bytes();
        let cipher = match i % 3 {
            0 => &c1,
            1 => &c2,
            _ => &c3,
        };
        envelopes.push(
            cipher
                .wrap_secret(&id, "diagnostic_run_log", &pt)
                .await
                .expect("wrap"),
        );
        expected_plaintexts.push(pt);
    }

    let provider = Arc::new(CountingLatencyKekProvider::new(
        build_file_keks("kek-3"),
        Duration::from_millis(15),
    ));
    let batch_cipher = EnvelopeCipher::new(Arc::clone(&provider) as Arc<dyn KekProvider>);

    let refs: Vec<&WrappedSecret> = envelopes.iter().collect();
    let unwrap_batch = batch_cipher
        .prepare_unwrap_batch(&refs)
        .await
        .expect("prepare_unwrap_batch");
    let plaintexts = unwrap_batch
        .unwrap_all(envelopes.iter())
        .expect("unwrap_all");

    assert_eq!(plaintexts.len(), 90);
    assert_eq!(provider.active_calls(), 0);
    assert_eq!(provider.get_calls(), 3);
    assert!(
        provider.peak_in_flight() >= 2,
        "distinct KEKs should be fetched concurrently (peak_in_flight={})",
        provider.peak_in_flight()
    );
    for (pt, expected) in plaintexts.iter().zip(&expected_plaintexts) {
        assert_eq!(pt.expose_secret(), expected.as_slice());
    }
}

#[tokio::test]
async fn prepared_batches_work_inside_spawn_blocking_and_empty_batches_make_zero_calls() {
    let provider = Arc::new(CountingLatencyKekProvider::new(
        build_file_keks("kek-2"),
        Duration::ZERO,
    ));
    let cipher = EnvelopeCipher::new(Arc::clone(&provider) as Arc<dyn KekProvider>);

    let empty_unwrap = cipher
        .prepare_unwrap_batch(&[])
        .await
        .expect("empty prepare_unwrap_batch");
    assert!(
        empty_unwrap
            .unwrap_all(std::iter::empty::<&WrappedSecret>())
            .expect("empty unwrap_all")
            .is_empty()
    );
    assert_eq!(provider.active_calls(), 0);
    assert_eq!(provider.get_calls(), 0);

    // Offload wrap_all and unwrap_all to tokio::task::spawn_blocking.
    let wrap_batch = cipher
        .prepare_wrap_batch()
        .await
        .expect("prepare_wrap_batch");
    let wrapped = tokio::task::spawn_blocking(move || {
        wrap_batch.wrap_all([
            ("s-1", "diagnostic_run_log", b"alpha".as_slice()),
            ("s-2", "diagnostic_run_log", b"beta".as_slice()),
        ])
    })
    .await
    .expect("join wrap")
    .expect("wrap_all");
    assert_eq!(provider.active_calls(), 1);
    assert_eq!(provider.get_calls(), 1);

    provider.reset();
    let refs: Vec<&WrappedSecret> = wrapped.iter().collect();
    let unwrap_batch = cipher
        .prepare_unwrap_batch(&refs)
        .await
        .expect("prepare_unwrap_batch");
    let plaintexts = tokio::task::spawn_blocking(move || unwrap_batch.unwrap_all(wrapped.iter()))
        .await
        .expect("join unwrap")
        .expect("unwrap_all");
    assert_eq!(provider.active_calls(), 0);
    assert_eq!(provider.get_calls(), 1);
    assert_eq!(plaintexts[0].expose_secret(), b"alpha");
    assert_eq!(plaintexts[1].expose_secret(), b"beta");
}

#[tokio::test]
async fn batch_wrap_and_unwrap_reject_invalid_metadata_tampering_and_missing_kek() {
    let provider = Arc::new(CountingLatencyKekProvider::new(
        build_file_keks("kek-1"),
        Duration::ZERO,
    ));
    let cipher = EnvelopeCipher::new(Arc::clone(&provider) as Arc<dyn KekProvider>);

    // Empty secret_id is rejected by WrapBatch::wrap_all after prepare_wrap_batch.
    let wrap_batch = cipher
        .prepare_wrap_batch()
        .await
        .expect("prepare_wrap_batch");
    let err = wrap_batch
        .wrap_all([("", "diagnostic_run_log", b"data".as_slice())])
        .expect_err("empty secret_id must fail");
    assert!(matches!(err, KeyError::InvalidMetadata { .. }));

    // Tampered ciphertext fails authentication.
    let mut wrapped = cipher
        .prepare_wrap_batch()
        .await
        .expect("prepare_wrap_batch")
        .wrap_all([("s-1", "diagnostic_run_log", b"authentic".as_slice())])
        .expect("wrap_all");
    wrapped[0].ciphertext[0] ^= 0xFF;
    let refs: Vec<&WrappedSecret> = wrapped.iter().collect();
    let err = cipher
        .prepare_unwrap_batch(&refs)
        .await
        .expect("prepare_unwrap_batch")
        .unwrap_all(wrapped.iter())
        .expect_err("tampered ciphertext must fail");
    assert!(matches!(
        err,
        KeyError::DecryptionFailed {
            stage: "secret-decrypt",
            ..
        }
    ));

    // Tampered AAD purpose fails authentication.
    let mut wrong_purpose = cipher
        .prepare_wrap_batch()
        .await
        .expect("prepare_wrap_batch")
        .wrap_all([("s-2", "diagnostic_run_log", b"authentic".as_slice())])
        .expect("wrap_all");
    wrong_purpose[0].purpose = "other".to_owned();
    let refs: Vec<&WrappedSecret> = wrong_purpose.iter().collect();
    let err = cipher
        .prepare_unwrap_batch(&refs)
        .await
        .expect("prepare_unwrap_batch")
        .unwrap_all(wrong_purpose.iter())
        .expect_err("purpose mismatch must fail");
    assert!(matches!(
        err,
        KeyError::DecryptionFailed {
            stage: "secret-decrypt",
            ..
        }
    ));

    // Missing KEK returns KekNotFound during prepare_unwrap_batch.
    let mut missing_kek = cipher
        .prepare_wrap_batch()
        .await
        .expect("prepare_wrap_batch")
        .wrap_all([("s-3", "diagnostic_run_log", b"authentic".as_slice())])
        .expect("wrap_all");
    missing_kek[0].kek_id = "kek-unknown".to_owned();
    let refs: Vec<&WrappedSecret> = missing_kek.iter().collect();
    let err = cipher
        .prepare_unwrap_batch(&refs)
        .await
        .expect_err("missing KEK must fail");
    assert!(matches!(err, KeyError::KekNotFound { .. }));
}
