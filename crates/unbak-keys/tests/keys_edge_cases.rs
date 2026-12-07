//! Comprehensive edge-case and error-path tests for `unbak-keys`.

#![forbid(unsafe_code)]
#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD, URL_SAFE, URL_SAFE_NO_PAD};
use unbak_core::KeyProvider;
use unbak_keys::{
    DEFAULT_KEK_ID, EnvelopeCipher, EnvelopeKeyProvider, FileKekProvider, KekMaterial, KekProvider,
    KeyError, MAX_KEK_FILE_BYTES, WrappedSecret,
};

static DIR_COUNTER: AtomicU64 = AtomicU64::new(0);

fn unique_temp_dir(label: &str) -> PathBuf {
    let seq = DIR_COUNTER.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!(
        "unbak-keys-edge-{label}-{}-{seq}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

fn synth_kek(seed: u8) -> Vec<u8> {
    (0..32_u8)
        .map(|i| seed.wrapping_add(i.wrapping_mul(11)))
        .collect()
}

fn build_provider(active: &str) -> Arc<FileKekProvider> {
    let mut map = BTreeMap::new();
    map.insert("kek-a".to_owned(), synth_kek(0x10));
    map.insert("kek-b".to_owned(), synth_kek(0x55));
    Arc::new(FileKekProvider::from_map(active, map).expect("valid kek map"))
}

fn push_len_prefixed(out: &mut Vec<u8>, bytes: &[u8]) {
    let len = u32::try_from(bytes.len()).unwrap_or(u32::MAX);
    out.extend_from_slice(&len.to_be_bytes());
    out.extend_from_slice(bytes);
}

#[test]
fn kek_material_validation_and_constant_time_equality() {
    let err = KekMaterial::from_bytes("short-kek", vec![0xAA; 16]).unwrap_err();
    assert!(matches!(
        err,
        KeyError::InvalidKekLength { ref kek_id, actual: 16 } if kek_id == "short-kek"
    ));
    assert!(err.to_string().contains("expected 32 bytes, got 16"));

    let k1 = KekMaterial::from_bytes("k1", synth_kek(0x01)).expect("k1");
    let k1_dup = KekMaterial::from_bytes("k1", synth_kek(0x01)).expect("k1 dup");
    let k2 = KekMaterial::from_bytes("k2", synth_kek(0x02)).expect("k2");
    assert!(k1.ct_eq(&k1_dup));
    assert!(!k1.ct_eq(&k2));
    assert_eq!(format!("{k1}"), "<redacted>");
    assert_eq!(format!("{k1:?}"), "<redacted>");
}

#[test]
fn key_error_conversion_to_core_error_and_display_variants() {
    let not_found: unbak_core::Error = KeyError::SecretNotFound {
        secret_id: "sec-1".to_owned(),
    }
    .into();
    assert!(matches!(
        not_found,
        unbak_core::Error::KeyNotFound { key_id } if key_id == "sec-1"
    ));

    let io_err: unbak_core::Error = KeyError::Io {
        context: "opening KEK file",
        source: std::io::Error::new(std::io::ErrorKind::NotFound, "missing"),
    }
    .into();
    assert!(matches!(io_err, unbak_core::Error::Io(_)));

    let poisoned: unbak_core::Error = KeyError::LockPoisoned.into();
    assert!(matches!(poisoned, unbak_core::Error::Invariant { .. }));

    let data_err: unbak_core::Error = KeyError::UnsupportedFormat {
        algorithm: "UNKNOWN".to_owned(),
        version: 99,
    }
    .into();
    assert!(matches!(data_err, unbak_core::Error::InvalidInput { .. }));

    // Exercise Display formatting on additional error variants (no secrets).
    let rng = KeyError::RngFailed;
    assert!(rng.to_string().contains("CSPRNG"));
    let nonce = KeyError::InvalidNonceLength {
        context: "dek_nonce",
        expected: 12,
        actual: 8,
    };
    assert!(nonce.to_string().contains("expected 12 bytes, got 8"));
    let enc = KeyError::EncryptionFailed {
        secret_id: "sec-x".to_owned(),
        stage: "dek-wrap",
    };
    assert!(enc.to_string().contains("dek-wrap"));
}

#[tokio::test]
async fn file_kek_provider_from_map_accessors_and_errors() {
    let empty: BTreeMap<String, Vec<u8>> = BTreeMap::new();
    assert!(matches!(
        FileKekProvider::from_map("kek-a", empty),
        Err(KeyError::NoActiveKek)
    ));

    let mut non_empty = BTreeMap::new();
    non_empty.insert("kek-a".to_owned(), synth_kek(0x11));
    assert!(matches!(
        FileKekProvider::from_map("", non_empty),
        Err(KeyError::NoActiveKek)
    ));

    let mut empty_id = BTreeMap::new();
    empty_id.insert(String::new(), synth_kek(0x11));
    assert!(matches!(
        FileKekProvider::from_map("kek-a", empty_id),
        Err(KeyError::InvalidMetadata { .. })
    ));

    let mut bad_len = BTreeMap::new();
    bad_len.insert("kek-a".to_owned(), vec![1_u8; 8]);
    assert!(matches!(
        FileKekProvider::from_map("kek-a", bad_len),
        Err(KeyError::InvalidKekLength { actual: 8, .. })
    ));

    let mut missing_active = BTreeMap::new();
    missing_active.insert("kek-a".to_owned(), synth_kek(0x11));
    assert!(matches!(
        FileKekProvider::from_map("kek-missing", missing_active),
        Err(KeyError::KekNotFound { ref kek_id }) if kek_id == "kek-missing"
    ));

    let provider = build_provider("kek-a");
    assert_eq!(provider.active_id(), "kek-a");
    assert_eq!(provider.len(), 2);
    assert!(!provider.is_empty());
    assert!(matches!(
        provider.get_kek("unknown-kek").await,
        Err(KeyError::KekNotFound { ref kek_id }) if kek_id == "unknown-kek"
    ));
}

#[test]
fn file_kek_provider_from_env_missing_returns_missing_env_var() {
    if std::env::var_os(unbak_keys::UNBAK_KEK_FILE_ENV).is_none() {
        assert!(matches!(
            FileKekProvider::from_env(),
            Err(KeyError::MissingEnvVar { var }) if var == unbak_keys::UNBAK_KEK_FILE_ENV
        ));
    }
}

#[tokio::test]
async fn file_kek_provider_parses_all_single_key_encodings_and_kv_defaults() {
    let dir = unique_temp_dir("encodings");
    let raw_key = synth_kek(0x3A);

    // 1. Single-line uppercase+lowercase hex (covers all hex_nibble arms).
    let hex_mixed: String = raw_key
        .iter()
        .enumerate()
        .map(|(i, b)| {
            if i % 2 == 0 {
                format!("{b:02X}")
            } else {
                format!("{b:02x}")
            }
        })
        .collect();
    let hex_path = dir.join("single.hex");
    fs::write(&hex_path, format!("  {hex_mixed}\n")).expect("write hex");
    let p_hex = FileKekProvider::from_path(&hex_path, false).expect("load hex");
    assert_eq!(p_hex.active_id(), DEFAULT_KEK_ID);
    assert_eq!(
        p_hex.get_kek(DEFAULT_KEK_ID).await.unwrap().expose_secret(),
        raw_key.as_slice()
    );

    // 2. Single-line standard base64 (44 chars ending with '=' -> looks_like_single_base64 == true).
    let b64_std = STANDARD.encode(&raw_key);
    assert_eq!(b64_std.len(), 44);
    assert!(b64_std.ends_with('='));
    let std_path = dir.join("single.b64");
    fs::write(&std_path, format!("{b64_std}\n")).expect("write b64");
    let p_std = FileKekProvider::from_path(&std_path, false).expect("load b64");
    assert_eq!(
        p_std.get_kek(DEFAULT_KEK_ID).await.unwrap().expose_secret(),
        raw_key.as_slice()
    );

    // 3. Single-line standard base64 without padding (43 chars).
    let b64_nopad = STANDARD_NO_PAD.encode(&raw_key);
    let nopad_path = dir.join("single_nopad.b64");
    fs::write(&nopad_path, &b64_nopad).expect("write nopad");
    let p_nopad = FileKekProvider::from_path(&nopad_path, false).expect("load nopad");
    assert_eq!(
        p_nopad
            .get_kek(DEFAULT_KEK_ID)
            .await
            .unwrap()
            .expose_secret(),
        raw_key.as_slice()
    );

    // 4. URL-safe base64 (choose bytes that produce '-' and '_' in URL-safe encoding, not valid in STANDARD).
    let url_key = vec![0xFB_u8, 0xFF, 0xFE, 0xFB, 0xFF, 0xFE, 0x01, 0x02]
        .into_iter()
        .cycle()
        .take(32)
        .collect::<Vec<u8>>();
    let url_b64 = URL_SAFE.encode(&url_key);
    assert!(url_b64.contains('-') || url_b64.contains('_'));
    let url_path = dir.join("single_url.b64");
    fs::write(&url_path, &url_b64).expect("write url b64");
    let p_url = FileKekProvider::from_path(&url_path, false).expect("load url b64");
    assert_eq!(
        p_url.get_kek(DEFAULT_KEK_ID).await.unwrap().expose_secret(),
        url_key.as_slice()
    );

    // 5. URL-safe base64 without padding.
    let url_nopad = URL_SAFE_NO_PAD.encode(&url_key);
    let url_nopad_path = dir.join("single_url_nopad.b64");
    fs::write(&url_nopad_path, &url_nopad).expect("write url nopad");
    let p_url_np = FileKekProvider::from_path(&url_nopad_path, false).expect("load url nopad");
    assert_eq!(
        p_url_np
            .get_kek(DEFAULT_KEK_ID)
            .await
            .unwrap()
            .expose_secret(),
        url_key.as_slice()
    );

    // 6. KV file without `active=` directive defaults to first key line, ignoring blank/comment lines.
    let kv_path = dir.join("kv_default.env");
    fs::write(
        &kv_path,
        format!("\n# comment line\nfirst-kek = {b64_std}\n\nsecond-kek = {hex_mixed}\n"),
    )
    .expect("write kv");
    let p_kv = FileKekProvider::from_path(&kv_path, false).expect("load kv");
    assert_eq!(p_kv.active_id(), "first-kek");
    assert_eq!(p_kv.len(), 2);

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn file_kek_provider_rejects_malformed_oversized_empty_and_invalid_files() {
    let dir = unique_temp_dir("errors");

    // 1. Nonexistent path -> Io error.
    let missing = dir.join("does-not-exist.kek");
    assert!(matches!(
        FileKekProvider::from_path(&missing, false),
        Err(KeyError::Io {
            context: "opening KEK file",
            ..
        })
    ));

    // 2. Empty file -> InvalidKeyFile.
    let empty_path = dir.join("empty.kek");
    fs::write(&empty_path, b"").expect("write empty");
    assert!(matches!(
        FileKekProvider::from_path(&empty_path, false),
        Err(KeyError::InvalidKeyFile { .. })
    ));

    // 3. Oversized file (> MAX_KEK_FILE_BYTES) -> InvalidKeyFile.
    let oversized_path = dir.join("huge.kek");
    let huge_len = usize::try_from(MAX_KEK_FILE_BYTES).expect("fits usize") + 1;
    fs::write(&oversized_path, vec![b'a'; huge_len]).expect("write huge");
    assert!(matches!(
        FileKekProvider::from_path(&oversized_path, false),
        Err(KeyError::InvalidKeyFile { .. })
    ));

    // 4. Invalid UTF-8 of length != 32 -> InvalidKeyFile.
    let bad_utf8 = dir.join("bad_utf8.kek");
    fs::write(&bad_utf8, [0xFF_u8; 40]).expect("write bad utf8");
    assert!(matches!(
        FileKekProvider::from_path(&bad_utf8, false),
        Err(KeyError::InvalidKeyFile { .. })
    ));

    // 5. Undecodable single-line material -> InvalidKeyFile.
    let garbage = dir.join("garbage.kek");
    fs::write(&garbage, "not-valid-hex-or-base64!!!@@@").expect("write garbage");
    assert!(matches!(
        FileKekProvider::from_path(&garbage, false),
        Err(KeyError::InvalidKeyFile { .. })
    ));

    // 6. Malformed JSON keyring -> InvalidKeyFile.
    let bad_json = dir.join("bad.json");
    fs::write(&bad_json, "{not valid json").expect("write bad json");
    assert!(matches!(
        FileKekProvider::from_path(&bad_json, false),
        Err(KeyError::InvalidKeyFile { .. })
    ));

    // 7. JSON keyring with empty keys -> NoActiveKek.
    let empty_json = dir.join("empty_keys.json");
    fs::write(&empty_json, r#"{ "active_kek_id": "k1", "keys": {} }"#).expect("write empty keys");
    assert!(matches!(
        FileKekProvider::from_path(&empty_json, false),
        Err(KeyError::NoActiveKek)
    ));

    // 8. JSON keyring with empty kek_id -> InvalidKeyFile.
    let empty_id_json = dir.join("empty_id.json");
    let k_b64 = STANDARD.encode(synth_kek(0x12));
    fs::write(
        &empty_id_json,
        format!(r#"{{"active_kek_id":"k1","keys":{{"":"{k_b64}"}}}}"#),
    )
    .expect("write empty id json");
    assert!(matches!(
        FileKekProvider::from_path(&empty_id_json, false),
        Err(KeyError::InvalidKeyFile { .. })
    ));

    // 9. JSON keyring whose active_kek_id is missing from keys -> KekNotFound.
    let missing_active_json = dir.join("missing_active.json");
    fs::write(
        &missing_active_json,
        format!(r#"{{"active_kek_id":"missing","keys":{{"k1":"{k_b64}"}}}}"#),
    )
    .expect("write missing active json");
    assert!(matches!(
        FileKekProvider::from_path(&missing_active_json, false),
        Err(KeyError::KekNotFound { ref kek_id }) if kek_id == "missing"
    ));

    // 10. KV line missing `=` -> InvalidKeyFile.
    let kv_no_eq = dir.join("kv_no_eq.env");
    fs::write(&kv_no_eq, format!("k1={k_b64}\nline_without_equals\n")).expect("write kv_no_eq");
    assert!(matches!(
        FileKekProvider::from_path(&kv_no_eq, false),
        Err(KeyError::InvalidKeyFile { .. })
    ));

    // 11. KV line with empty kek_id (`=val`) -> InvalidKeyFile.
    let kv_empty_id = dir.join("kv_empty_id.env");
    fs::write(&kv_empty_id, format!("={k_b64}\n")).expect("write kv_empty_id");
    assert!(matches!(
        FileKekProvider::from_path(&kv_empty_id, false),
        Err(KeyError::InvalidKeyFile { .. })
    ));

    // 12. KV file with active pointing to absent key -> KekNotFound.
    let kv_missing_active = dir.join("kv_missing_active.env");
    fs::write(&kv_missing_active, format!("active=nope\nk1={k_b64}\n"))
        .expect("write kv_missing_active");
    assert!(matches!(
        FileKekProvider::from_path(&kv_missing_active, false),
        Err(KeyError::KekNotFound { ref kek_id }) if kek_id == "nope"
    ));

    // 13. KV file with only comments containing '=' -> NoActiveKek.
    let kv_only_comment = dir.join("kv_only_comment.env");
    fs::write(&kv_only_comment, "# active=none\n").expect("write kv_only_comment");
    assert!(matches!(
        FileKekProvider::from_path(&kv_only_comment, false),
        Err(KeyError::NoActiveKek)
    ));

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn envelope_cipher_error_paths_rewrap_default_and_serde_validation() {
    let provider = build_provider("kek-a");
    let cipher = EnvelopeCipher::new(provider);
    assert!(format!("{cipher:?}").contains("EnvelopeCipher"));

    // Empty secret_id / purpose rejected.
    assert!(matches!(
        cipher.wrap_secret("", "tokenize", b"data").await,
        Err(KeyError::InvalidMetadata { .. })
    ));
    assert!(matches!(
        cipher.wrap_secret("sec-1", "", b"data").await,
        Err(KeyError::InvalidMetadata { .. })
    ));

    let wrapped = cipher
        .wrap_secret("sec-1", "tokenize", b"synthetic-secret")
        .await
        .expect("wrap");

    // Unsupported algorithm and version rejected on unwrap and rewrap.
    let mut bad_alg = wrapped.clone();
    bad_alg.algorithm = "CHACHA20-POLY1305".to_owned();
    assert!(matches!(
        cipher.unwrap_secret(&bad_alg).await,
        Err(KeyError::UnsupportedFormat { .. })
    ));

    let mut bad_ver = wrapped.clone();
    bad_ver.version = 2;
    assert!(matches!(
        cipher.unwrap_secret(&bad_ver).await,
        Err(KeyError::UnsupportedFormat { version: 2, .. })
    ));

    // rewrap_dek with `None` targets active KEK.
    let provider_b_active = build_provider("kek-b");
    let cipher_b = EnvelopeCipher::new(provider_b_active);
    let rewrapped = cipher_b
        .rewrap_dek(&wrapped, None)
        .await
        .expect("rewrap to active kek-b");
    assert_eq!(rewrapped.kek_id, "kek-b");
    assert_eq!(rewrapped.ciphertext, wrapped.ciphertext);
    assert_eq!(
        cipher_b
            .unwrap_secret(&rewrapped)
            .await
            .unwrap()
            .expose_secret(),
        b"synthetic-secret"
    );

    // Crafted wrapped_dek decrypting to wrong DEK length (16 bytes instead of 32) fails closed.
    let kek_a_bytes = synth_kek(0x10);
    let kek_cipher = Aes256Gcm::new_from_slice(&kek_a_bytes).expect("aes");
    let mut dek_aad = Vec::new();
    dek_aad.extend_from_slice(b"unbak:dek-wrap:v1\0");
    push_len_prefixed(&mut dek_aad, b"sec-1");
    push_len_prefixed(&mut dek_aad, b"kek-a");
    push_len_prefixed(&mut dek_aad, b"dek-wrap");
    let short_dek_ct = kek_cipher
        .encrypt(
            &Nonce::from(wrapped.dek_nonce),
            Payload {
                msg: &[0x42_u8; 16],
                aad: &dek_aad,
            },
        )
        .expect("encrypt short dek");
    let mut wrong_dek_len = wrapped.clone();
    wrong_dek_len.wrapped_dek = short_dek_ct;
    assert!(matches!(
        cipher.unwrap_secret(&wrong_dek_len).await,
        Err(KeyError::DecryptionFailed {
            stage: "dek-unwrap",
            ..
        })
    ));

    // WrappedSecret deserialization rejects invalid nonce length and invalid base64.
    let mut val = serde_json::to_value(&wrapped).expect("to_value");
    val["dek_nonce"] = serde_json::Value::String(STANDARD.encode([0_u8; 8]));
    let bad_nonce_json = serde_json::to_string(&val).expect("to_string");
    let err = serde_json::from_str::<WrappedSecret>(&bad_nonce_json).unwrap_err();
    assert!(
        err.to_string()
            .contains("expected 12-byte nonce, got 8 bytes")
    );

    let mut val2 = serde_json::to_value(&wrapped).expect("to_value");
    val2["ciphertext"] = serde_json::Value::String("!!!invalid-base64!!!".to_owned());
    let bad_b64_json = serde_json::to_string(&val2).expect("to_string");
    assert!(serde_json::from_str::<WrappedSecret>(&bad_b64_json).is_err());
}

#[tokio::test]
async fn envelope_key_provider_cipher_accessor_insert_and_rotate_active() {
    let provider = build_provider("kek-a");
    let store = EnvelopeKeyProvider::new(provider);

    // Exercise cipher() accessor and insert_wrapped().
    let wrapped = store
        .cipher()
        .wrap_secret("direct-sec", "fake", b"synthetic-fake-seed")
        .await
        .expect("wrap");
    store.insert_wrapped(wrapped).expect("insert");

    let key = store.get_key("direct-sec").await.expect("get_key");
    assert_eq!(key.expose_secret(), b"synthetic-fake-seed");

    // rotate_all(None) rotates under active KEK.
    let count = store.rotate_all(None).await.expect("rotate_all active");
    assert_eq!(count, 1);

    // Tampered envelope returns unbak_core::Error::Data via KeyProvider::get_key.
    let mut tampered = store.get_wrapped("direct-sec").expect("get_wrapped");
    tampered.ciphertext[0] ^= 0xFF;
    store.insert_wrapped(tampered).expect("overwrite tampered");
    assert!(matches!(
        store.get_key("direct-sec").await,
        Err(unbak_core::Error::InvalidInput { .. })
    ));
}
