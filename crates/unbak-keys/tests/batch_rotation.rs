//! Regression tests verifying batched KEK resolution in `EnvelopeCipher::rewrap_deks`,
//! `EnvelopeCipher::rewrap_deks_pqc`, and `EnvelopeKeyProvider::rotate_all`, as well as
//! single-fetch / concurrent-fetch optimization in `EnvelopeCipher::rewrap_dek` and
//! `EnvelopeCipher::rewrap_dek_pqc`.

#![forbid(unsafe_code)]
#![expect(clippy::expect_used)]

use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use unbak_core::KeyProvider;
use unbak_keys::{
    EnvelopeCipher, EnvelopeKeyProvider, FileKekProvider, KekMaterial, KekProvider, KeyError,
    MlKem768Keypair, Result, WrappedSecret,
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

#[tokio::test]
async fn rotate_all_batches_kek_lookups_and_reduces_latency() {
    // Wrap 100 secrets across U = 2 source KEKs without delay during setup.
    let mut originals: Vec<(String, Vec<u8>, WrappedSecret)> = Vec::with_capacity(100);
    let cipher_old_1 = EnvelopeCipher::new(Arc::new(build_file_keks("kek-old-1")));
    let cipher_old_2 = EnvelopeCipher::new(Arc::new(build_file_keks("kek-old-2")));

    for idx in 0..100_u32 {
        let secret_id = format!("sec-{idx:03}");
        let plaintext = format!("synthetic-secret-payload-{idx:03}").into_bytes();
        let cipher = if idx % 2 == 0 {
            &cipher_old_1
        } else {
            &cipher_old_2
        };
        let wrapped = cipher
            .wrap_secret(&secret_id, "tokenize", &plaintext)
            .await
            .expect("wrap secret");
        originals.push((secret_id, plaintext, wrapped));
    }

    let delay = Duration::from_millis(20);
    let mock_kek = Arc::new(CountingLatencyKekProvider::new(
        build_file_keks("kek-new"),
        delay,
    ));
    let store = EnvelopeKeyProvider::new(Arc::clone(&mock_kek) as Arc<dyn KekProvider>);
    for (_, _, wrapped) in &originals {
        store.insert_wrapped(wrapped.clone()).expect("insert");
    }
    mock_kek.reset_counters();

    // Rotate S = 100 secrets across U = 2 source KEKs to distinct active target KEK ("kek-new").
    let start = Instant::now();
    let rotated_count = store.rotate_all(None).await.expect("rotate_all");
    let elapsed = start.elapsed();

    assert_eq!(rotated_count, 100);
    assert_eq!(
        mock_kek.active_calls(),
        1,
        "rotate_all must resolve active_kek_id at most once"
    );
    assert_eq!(
        mock_kek.get_calls(),
        3,
        "rotate_all over U=2 source KEKs + 1 distinct target KEK must issue exactly 3 get_kek calls"
    );
    assert!(
        mock_kek.peak_in_flight() >= 2,
        "distinct KEKs should be fetched concurrently (peak_in_flight={})",
        mock_kek.peak_in_flight()
    );
    // Sequential rotation of 100 secrets at 20ms/call would take >= 4000ms (200-300 calls).
    // Batched resolution takes ~40ms (1 active_kek_id + 1 parallel get_kek wave) + local AES-GCM.
    assert!(
        elapsed < Duration::from_millis(500),
        "batched rotate_all took {elapsed:?}; expected well under sequential 4000ms baseline"
    );

    // Verify all cryptographic invariants and plaintext round-trip for every secret.
    let verify_store = EnvelopeKeyProvider::new(Arc::new(build_file_keks("kek-new")));
    for (secret_id, expected_pt, original_env) in &originals {
        let rotated_env = store.get_wrapped(secret_id).expect("get rotated");
        assert_eq!(rotated_env.kek_id, "kek-new");
        assert_eq!(rotated_env.ciphertext, original_env.ciphertext);
        assert_eq!(rotated_env.data_nonce, original_env.data_nonce);
        assert_ne!(rotated_env.dek_nonce, original_env.dek_nonce);
        verify_store
            .insert_wrapped(rotated_env)
            .expect("insert verify");
        let unwrapped = verify_store.get_key(secret_id).await.expect("unwrap");
        assert_eq!(unwrapped.expose_secret(), expected_pt.as_slice());
    }
}

#[tokio::test]
async fn rotate_all_deduplicates_when_target_is_among_source_keks() {
    let cipher_old_1 = EnvelopeCipher::new(Arc::new(build_file_keks("kek-old-1")));
    let cipher_old_2 = EnvelopeCipher::new(Arc::new(build_file_keks("kek-old-2")));

    let mock_kek = Arc::new(CountingLatencyKekProvider::new(
        build_file_keks("kek-new"),
        Duration::from_millis(10),
    ));
    let store = EnvelopeKeyProvider::new(Arc::clone(&mock_kek) as Arc<dyn KekProvider>);

    for idx in 0..20_u32 {
        let cipher = if idx % 2 == 0 {
            &cipher_old_1
        } else {
            &cipher_old_2
        };
        let wrapped = cipher
            .wrap_secret(format!("s-{idx}"), "tokenize", &[idx as u8; 16])
            .await
            .expect("wrap");
        store.insert_wrapped(wrapped).expect("insert");
    }
    mock_kek.reset_counters();

    // Target KEK ("kek-old-1") is already one of the U=2 source KEKs.
    let count = store
        .rotate_all(Some("kek-old-1"))
        .await
        .expect("rotate_all");
    assert_eq!(count, 20);
    assert_eq!(mock_kek.active_calls(), 0);
    assert_eq!(
        mock_kek.get_calls(),
        2,
        "when target KEK is among U=2 source KEKs, only U=2 get_kek calls should occur"
    );
}

#[tokio::test]
async fn rotate_all_empty_makes_zero_kek_calls() {
    let mock_kek = Arc::new(CountingLatencyKekProvider::new(
        build_file_keks("kek-new"),
        Duration::from_millis(10),
    ));
    let store = EnvelopeKeyProvider::new(Arc::clone(&mock_kek) as Arc<dyn KekProvider>);

    let count = store.rotate_all(None).await.expect("empty rotate_all");
    assert_eq!(count, 0);
    assert_eq!(mock_kek.active_calls(), 0);
    assert_eq!(mock_kek.get_calls(), 0);
}

#[tokio::test]
async fn rotate_all_is_atomic_on_missing_kek_or_tampered_envelope() {
    let cipher_old = EnvelopeCipher::new(Arc::new(build_file_keks("kek-old-1")));
    let good = cipher_old
        .wrap_secret("good-sec", "tokenize", b"good-plaintext")
        .await
        .expect("wrap good");
    let mut missing_kek_env = cipher_old
        .wrap_secret("missing-kek-sec", "tokenize", b"other-plaintext")
        .await
        .expect("wrap missing");
    missing_kek_env.kek_id = "kek-does-not-exist".to_owned();

    let store = EnvelopeKeyProvider::new(Arc::new(build_file_keks("kek-new")));
    store.insert_wrapped(good.clone()).expect("insert good");
    store
        .insert_wrapped(missing_kek_env.clone())
        .expect("insert missing");

    let err = store.rotate_all(None).await.unwrap_err();
    assert!(matches!(
        err,
        KeyError::KekNotFound { ref kek_id } if kek_id == "kek-does-not-exist"
    ));
    // Good secret must remain completely unchanged.
    assert_eq!(store.get_wrapped("good-sec").expect("get good"), good);

    // Now test tampered wrapped_dek on second secret.
    let mut tampered = cipher_old
        .wrap_secret("tampered-sec", "tokenize", b"tampered-plaintext")
        .await
        .expect("wrap tampered");
    tampered.wrapped_dek[0] ^= 0xFF;

    let store2 = EnvelopeKeyProvider::new(Arc::new(build_file_keks("kek-new")));
    store2.insert_wrapped(good.clone()).expect("insert good");
    store2
        .insert_wrapped(tampered.clone())
        .expect("insert tampered");

    let err2 = store2.rotate_all(None).await.unwrap_err();
    assert!(matches!(
        err2,
        KeyError::DecryptionFailed {
            ref secret_id,
            stage: "dek-unwrap"
        } if secret_id == "tampered-sec"
    ));
    assert_eq!(store2.get_wrapped("good-sec").expect("get good"), good);
}

#[tokio::test]
async fn rewrap_dek_same_kek_fetches_once_and_different_keks_fetch_concurrently() {
    let delay = Duration::from_millis(60);
    let mock_kek = Arc::new(CountingLatencyKekProvider::new(
        build_file_keks("kek-old-1"),
        delay,
    ));
    let cipher = EnvelopeCipher::new(Arc::clone(&mock_kek) as Arc<dyn KekProvider>);

    let wrapped = EnvelopeCipher::new(Arc::new(build_file_keks("kek-old-1")))
        .wrap_secret("single-sec", "tokenize", b"secret-bytes")
        .await
        .expect("wrap");

    // 1. Same KEK with explicit Some("kek-old-1"): 0 active_kek_id, 1 get_kek.
    mock_kek.reset_counters();
    let rewrapped_same = cipher
        .rewrap_dek(&wrapped, Some("kek-old-1"))
        .await
        .expect("rewrap same");
    assert_eq!(mock_kek.active_calls(), 0);
    assert_eq!(mock_kek.get_calls(), 1);
    assert_eq!(rewrapped_same.kek_id, "kek-old-1");
    assert_eq!(rewrapped_same.ciphertext, wrapped.ciphertext);
    assert_eq!(rewrapped_same.data_nonce, wrapped.data_nonce);
    assert_ne!(rewrapped_same.dek_nonce, wrapped.dek_nonce);
    assert_eq!(
        cipher
            .unwrap_secret(&rewrapped_same)
            .await
            .expect("unwrap")
            .expose_secret(),
        b"secret-bytes"
    );

    // 2. Different KEK with explicit Some("kek-new"): 0 active_kek_id, 2 concurrent get_kek.
    mock_kek.reset_counters();
    let start = Instant::now();
    let rewrapped_diff = cipher
        .rewrap_dek(&wrapped, Some("kek-new"))
        .await
        .expect("rewrap diff");
    let elapsed = start.elapsed();
    assert_eq!(mock_kek.active_calls(), 0);
    assert_eq!(mock_kek.get_calls(), 2);
    assert_eq!(
        mock_kek.peak_in_flight(),
        2,
        "distinct source and target KEKs must be fetched concurrently via try_join"
    );
    // Sequential would take >= 2 * 60ms = 120ms; concurrent takes ~60ms.
    assert!(
        elapsed < Duration::from_millis(110),
        "concurrent single-secret rewrap took {elapsed:?}; expected < 110ms (sequential >= 120ms)"
    );
    assert_eq!(rewrapped_diff.kek_id, "kek-new");
    assert_eq!(rewrapped_diff.ciphertext, wrapped.ciphertext);
    assert_eq!(rewrapped_diff.data_nonce, wrapped.data_nonce);
    assert_eq!(
        cipher
            .unwrap_secret(&rewrapped_diff)
            .await
            .expect("unwrap diff")
            .expose_secret(),
        b"secret-bytes"
    );

    // 3. Same KEK with None (active == "kek-old-1"): 1 active_kek_id, 1 get_kek.
    mock_kek.reset_counters();
    let _ = cipher
        .rewrap_dek(&wrapped, None)
        .await
        .expect("rewrap active same");
    assert_eq!(mock_kek.active_calls(), 1);
    assert_eq!(mock_kek.get_calls(), 1);

    // 4. Different KEK with None (active == "kek-new", source == "kek-old-1"):
    //    1 active_kek_id, 2 concurrent get_kek.
    let mock_kek_new = Arc::new(CountingLatencyKekProvider::new(
        build_file_keks("kek-new"),
        Duration::from_millis(30),
    ));
    let cipher_new = EnvelopeCipher::new(Arc::clone(&mock_kek_new) as Arc<dyn KekProvider>);
    let _ = cipher_new
        .rewrap_dek(&wrapped, None)
        .await
        .expect("rewrap active diff");
    assert_eq!(mock_kek_new.active_calls(), 1);
    assert_eq!(mock_kek_new.get_calls(), 2);
    assert_eq!(mock_kek_new.peak_in_flight(), 2);
}

#[tokio::test]
async fn rewrap_deks_pqc_and_rewrap_dek_pqc_batch_and_concurrent_fetches() {
    let kem1 = MlKem768Keypair::generate("pqc-k1").expect("kem1");
    let kem2 = MlKem768Keypair::generate("pqc-k2").expect("kem2");

    let cipher_old_1 = EnvelopeCipher::new(Arc::new(build_file_keks("kek-old-1")));
    let cipher_old_2 = EnvelopeCipher::new(Arc::new(build_file_keks("kek-old-2")));

    let mut envelopes = Vec::with_capacity(10);
    let mut plaintexts = Vec::with_capacity(10);
    for idx in 0..10_u32 {
        let pt = format!("pqc-secret-{idx:02}").into_bytes();
        let cipher = if idx % 2 == 0 {
            &cipher_old_1
        } else {
            &cipher_old_2
        };
        let env = cipher
            .wrap_secret_pqc(&kem1, format!("pqc-sec-{idx:02}"), "tokenize", &pt)
            .await
            .expect("wrap pqc");
        envelopes.push(env);
        plaintexts.push(pt);
    }

    let mock_kek = Arc::new(CountingLatencyKekProvider::new(
        build_file_keks("kek-new"),
        Duration::from_millis(20),
    ));
    let cipher = EnvelopeCipher::new(Arc::clone(&mock_kek) as Arc<dyn KekProvider>);

    // Batch v2 PQC rotation across U=2 source KEKs + 1 distinct target KEK.
    let rotated = cipher
        .rewrap_deks_pqc(&kem1, &kem2, &envelopes, Some("kek-new"))
        .await
        .expect("rewrap_deks_pqc");
    assert_eq!(rotated.len(), 10);
    assert_eq!(mock_kek.active_calls(), 0);
    assert_eq!(mock_kek.get_calls(), 3);
    assert!(mock_kek.peak_in_flight() >= 2);

    let verify_cipher = EnvelopeCipher::new(Arc::new(build_file_keks("kek-new")));
    for ((orig, rot), expected_pt) in envelopes.iter().zip(rotated.iter()).zip(plaintexts.iter()) {
        assert_eq!(rot.kek_id, "kek-new");
        assert_eq!(rot.pqc_key_id.as_deref(), Some("pqc-k2"));
        assert_eq!(rot.ciphertext, orig.ciphertext);
        assert_eq!(rot.data_nonce, orig.data_nonce);
        assert_ne!(rot.dek_nonce, orig.dek_nonce);
        let unwrapped = verify_cipher
            .unwrap_secret_pqc(&kem2, rot)
            .await
            .expect("unwrap pqc");
        assert_eq!(unwrapped.expose_secret(), expected_pt.as_slice());
    }

    // Single-secret rewrap_dek_pqc: same KEK fetches once; different KEK fetches concurrently.
    mock_kek.reset_counters();
    let _ = cipher
        .rewrap_dek_pqc(&kem2, &kem1, &rotated[0], Some("kek-new"))
        .await
        .expect("rewrap_dek_pqc same");
    assert_eq!(mock_kek.get_calls(), 1);

    mock_kek.reset_counters();
    let _ = cipher
        .rewrap_dek_pqc(&kem2, &kem1, &rotated[0], Some("kek-old-1"))
        .await
        .expect("rewrap_dek_pqc diff");
    assert_eq!(mock_kek.get_calls(), 2);
    assert_eq!(mock_kek.peak_in_flight(), 2);
}
