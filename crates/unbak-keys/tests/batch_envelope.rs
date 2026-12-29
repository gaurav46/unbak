//! Regression tests for batched envelope encryption/decryption in `EnvelopeCipher`
//! (`wrap_secrets`, `unwrap_secrets`, `prepare_wrap_batch`, `prepare_unwrap_batch`,
//! `WrapBatch`, and `UnwrapBatch`).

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
async fn wrap_secrets_resolves_active_kek_once_and_uses_unique_deks_and_nonces() {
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

    let wrapped = cipher
        .wrap_secrets(&borrowed_inputs)
        .await
        .expect("wrap_secrets");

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

    // Verify single-item unwrap_secret compatibility and batch unwrap_secrets round-trip.
    provider.reset();
    let unwrapped_all = cipher
        .unwrap_secrets(&wrapped)
        .await
        .expect("unwrap_secrets");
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
async fn unwrap_secrets_fetches_each_unique_kek_once_concurrently() {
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

    let plaintexts = batch_cipher
        .unwrap_secrets(&envelopes)
        .await
        .expect("unwrap_secrets");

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

    assert!(
        cipher
            .wrap_secrets(&[])
            .await
            .expect("empty wrap")
            .is_empty()
    );
    assert!(
        cipher
            .unwrap_secrets(&[])
            .await
            .expect("empty unwrap")
            .is_empty()
    );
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

    // Empty secret_id fails before KEK lookup.
    let err = cipher
        .wrap_secrets(&[("", "diagnostic_run_log", b"data")])
        .await
        .expect_err("empty secret_id must fail");
    assert!(matches!(err, KeyError::InvalidMetadata { .. }));
    assert_eq!(provider.active_calls(), 0);
    assert_eq!(provider.get_calls(), 0);

    // Tampered ciphertext fails authentication.
    let mut wrapped = cipher
        .wrap_secrets(&[("s-1", "diagnostic_run_log", b"authentic")])
        .await
        .expect("wrap");
    wrapped[0].ciphertext[0] ^= 0xFF;
    let err = cipher
        .unwrap_secrets(&wrapped)
        .await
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
        .wrap_secrets(&[("s-2", "diagnostic_run_log", b"authentic")])
        .await
        .expect("wrap");
    wrong_purpose[0].purpose = "other".to_owned();
    let err = cipher
        .unwrap_secrets(&wrong_purpose)
        .await
        .expect_err("purpose mismatch must fail");
    assert!(matches!(
        err,
        KeyError::DecryptionFailed {
            stage: "secret-decrypt",
            ..
        }
    ));

    // Missing KEK returns KekNotFound.
    let mut missing_kek = cipher
        .wrap_secrets(&[("s-3", "diagnostic_run_log", b"authentic")])
        .await
        .expect("wrap");
    missing_kek[0].kek_id = "kek-unknown".to_owned();
    let err = cipher
        .unwrap_secrets(&missing_kek)
        .await
        .expect_err("missing KEK must fail");
    assert!(matches!(err, KeyError::KekNotFound { .. }));
}

struct InflatedSizeHint<I>(I);

impl<I: Iterator> Iterator for InflatedSizeHint<I> {
    type Item = I::Item;

    fn next(&mut self) -> Option<Self::Item> {
        self.0.next()
    }

    fn size_hint(&self) -> (usize, Option<usize>) {
        (usize::MAX, None)
    }
}

#[tokio::test]
async fn batch_wrap_and_unwrap_bound_untrusted_size_hint_and_stream_items() {
    let provider = Arc::new(CountingLatencyKekProvider::new(
        build_file_keks("kek-1"),
        Duration::ZERO,
    ));
    let cipher = EnvelopeCipher::new(Arc::clone(&provider) as Arc<dyn KekProvider>);

    let wrap_batch = cipher
        .prepare_wrap_batch()
        .await
        .expect("prepare_wrap_batch");
    let wrapped = wrap_batch
        .wrap_all(InflatedSizeHint(
            [
                ("s-1", "diagnostic_run_log", b"keep: alpha".as_slice()),
                ("s-2", "diagnostic_run_log", b"drop: beta".as_slice()),
                ("s-3", "diagnostic_run_log", b"keep: gamma".as_slice()),
            ]
            .into_iter(),
        ))
        .expect("wrap_all with inflated size_hint must not OOM");
    assert_eq!(wrapped.len(), 3);

    let refs: Vec<&WrappedSecret> = wrapped.iter().collect();
    let unwrap_batch = cipher
        .prepare_unwrap_batch(&refs)
        .await
        .expect("prepare_unwrap_batch");
    let unwrapped = unwrap_batch
        .unwrap_all(InflatedSizeHint(wrapped.iter()))
        .expect("unwrap_all with inflated size_hint must not OOM");
    assert_eq!(unwrapped.len(), 3);

    // Verify streaming decryption via try_for_each_item.
    let unwrap_batch = cipher
        .prepare_unwrap_batch(&refs)
        .await
        .expect("prepare_unwrap_batch");
    let mut kept = Vec::new();
    unwrap_batch
        .try_for_each_item(
            wrapped.into_iter().enumerate(),
            |(_, envelope)| envelope,
            |(idx, _), plaintext| {
                if plaintext.expose_secret().starts_with(b"keep:") {
                    kept.push((idx, plaintext.expose_secret().to_vec()));
                }
                Ok(())
            },
        )
        .expect("try_for_each_item");
    assert_eq!(
        kept,
        vec![(0, b"keep: alpha".to_vec()), (2, b"keep: gamma".to_vec()),]
    );
}
