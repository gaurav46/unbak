//! Unit and property tests for `unbak-keys` envelope encryption, KEK loading, and key rotation.

#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::collections::BTreeMap;
use std::fs;
use std::sync::Arc;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use proptest::prelude::*;
use unbak_core::KeyProvider;
use unbak_keys::{
    EnvelopeCipher, EnvelopeKeyProvider, FileKekProvider, KekMaterial, KekProvider, KeyError,
    WrappedSecret,
};

fn test_kek(seed: u8) -> Vec<u8> {
    (0..32_u8)
        .map(|i| seed.wrapping_add(i.wrapping_mul(7)))
        .collect()
}

fn two_kek_provider(active: &str) -> Arc<FileKekProvider> {
    let mut map = BTreeMap::new();
    map.insert("kek-v1".to_owned(), test_kek(0x11));
    map.insert("kek-v2".to_owned(), test_kek(0x77));
    Arc::new(FileKekProvider::from_map(active, map).expect("valid KEK map"))
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(64))]

    #[test]
    fn envelope_round_trip_arbitrary_plaintext(
        plaintext in prop::collection::vec(any::<u8>(), 0..512),
        secret_id in "[a-z][a-z0-9_-]{1,24}",
        purpose in "[a-z][a-z0-9_-]{1,16}",
    ) {
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .expect("tokio runtime");
        rt.block_on(async {
            let cipher = EnvelopeCipher::new(two_kek_provider("kek-v1"));
            let wrapped = cipher
                .wrap_secret(&secret_id, &purpose, &plaintext)
                .await
                .expect("wrap");

            // JSON round-trip of WrappedSecret (simulates metadata DB persistence).
            let json = serde_json::to_string(&wrapped).expect("serialize");
            let decoded: WrappedSecret = serde_json::from_str(&json).expect("deserialize");
            prop_assert_eq!(&decoded, &wrapped);

            let unwrapped = cipher.unwrap_secret(&decoded).await.expect("unwrap");
            prop_assert_eq!(unwrapped.expose_secret(), plaintext.as_slice());

            // Fresh wrap uses a new random DEK and nonces, producing distinct ciphertext.
            let wrapped2 = cipher
                .wrap_secret(&secret_id, &purpose, &plaintext)
                .await
                .expect("wrap2");
            prop_assert_ne!(wrapped.data_nonce, wrapped2.data_nonce);
            prop_assert_ne!(wrapped.dek_nonce, wrapped2.dek_nonce);
            Ok(())
        })?;
    }

    #[test]
    fn kek_rotation_preserves_secret_without_touching_ciphertext(
        plaintext in prop::collection::vec(any::<u8>(), 1..256),
        secret_id in "[a-z][a-z0-9_-]{1,20}",
    ) {
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .expect("tokio runtime");
        rt.block_on(async {
            let cipher_both = EnvelopeCipher::new(two_kek_provider("kek-v1"));
            let original = cipher_both
                .wrap_secret(&secret_id, "tokenize", &plaintext)
                .await
                .expect("wrap");

            let rotated = cipher_both
                .rewrap_dek(&original, Some("kek-v2"))
                .await
                .expect("rewrap");

            prop_assert_eq!(&rotated.kek_id, "kek-v2");
            prop_assert_eq!(&rotated.ciphertext, &original.ciphertext);
            prop_assert_eq!(rotated.data_nonce, original.data_nonce);
            prop_assert_ne!(rotated.dek_nonce, original.dek_nonce);

            // Drop kek-v1 completely: rotated secret must still unwrap with only kek-v2!
            let mut v2_only = BTreeMap::new();
            v2_only.insert("kek-v2".to_owned(), test_kek(0x77));
            let cipher_v2 = EnvelopeCipher::new(Arc::new(
                FileKekProvider::from_map("kek-v2", v2_only).expect("v2 provider"),
            ));
            let unwrapped = cipher_v2.unwrap_secret(&rotated).await.expect("unwrap v2");
            prop_assert_eq!(unwrapped.expose_secret(), plaintext.as_slice());
            Ok(())
        })?;
    }
}

#[tokio::test]
async fn aad_and_ciphertext_tampering_fail_closed() {
    let cipher = EnvelopeCipher::new(two_kek_provider("kek-v1"));
    let secret = b"synthetic-token-key-material-32b";
    let wrapped = cipher
        .wrap_secret("tok-key-1", "tokenize", secret)
        .await
        .expect("wrap");

    // 1. Tamper secret_id (breaks DEK-wrap AAD)
    let mut bad_id = wrapped.clone();
    bad_id.secret_id = "tok-key-2".to_owned();
    assert!(matches!(
        cipher.unwrap_secret(&bad_id).await,
        Err(KeyError::DecryptionFailed {
            stage: "dek-unwrap",
            ..
        })
    ));

    // 2. Tamper purpose (breaks data AAD)
    let mut bad_purpose = wrapped.clone();
    bad_purpose.purpose = "date-shift".to_owned();
    assert!(matches!(
        cipher.unwrap_secret(&bad_purpose).await,
        Err(KeyError::DecryptionFailed {
            stage: "secret-decrypt",
            ..
        })
    ));

    // 3. Tamper kek_id to another existing KEK (wrong key + AAD mismatch)
    let mut bad_kek_id = wrapped.clone();
    bad_kek_id.kek_id = "kek-v2".to_owned();
    assert!(matches!(
        cipher.unwrap_secret(&bad_kek_id).await,
        Err(KeyError::DecryptionFailed {
            stage: "dek-unwrap",
            ..
        })
    ));

    // 4. Flip a bit in wrapped_dek
    let mut bad_dek = wrapped.clone();
    bad_dek.wrapped_dek[0] ^= 0x01;
    assert!(matches!(
        cipher.unwrap_secret(&bad_dek).await,
        Err(KeyError::DecryptionFailed {
            stage: "dek-unwrap",
            ..
        })
    ));

    // 5. Flip a bit in ciphertext
    let mut bad_ct = wrapped.clone();
    bad_ct.ciphertext[0] ^= 0x80;
    assert!(matches!(
        cipher.unwrap_secret(&bad_ct).await,
        Err(KeyError::DecryptionFailed {
            stage: "secret-decrypt",
            ..
        })
    ));

    // 6. Flip a bit in data_nonce
    let mut bad_nonce = wrapped.clone();
    bad_nonce.data_nonce[11] ^= 0x01;
    assert!(matches!(
        cipher.unwrap_secret(&bad_nonce).await,
        Err(KeyError::DecryptionFailed {
            stage: "secret-decrypt",
            ..
        })
    ));
}

#[tokio::test]
async fn wrong_kek_fails_closed() {
    let provider_a = two_kek_provider("kek-v1");
    let cipher_a = EnvelopeCipher::new(provider_a);
    let wrapped = cipher_a
        .wrap_secret("cert-1", "backup-cert", b"SYNTHETIC-CERT-PAYLOAD")
        .await
        .expect("wrap");

    let mut wrong_map = BTreeMap::new();
    wrong_map.insert("kek-v1".to_owned(), test_kek(0xEE));
    let provider_wrong =
        Arc::new(FileKekProvider::from_map("kek-v1", wrong_map).expect("wrong map"));
    let cipher_wrong = EnvelopeCipher::new(provider_wrong);

    assert!(matches!(
        cipher_wrong.unwrap_secret(&wrapped).await,
        Err(KeyError::DecryptionFailed {
            stage: "dek-unwrap",
            ..
        })
    ));
}

#[tokio::test]
async fn zero_plaintext_leaks_in_debug_and_display() {
    let secret_marker = "CANARY_SECRET_PLAINTEXT_987654321";
    let kek_bytes = b"CANARY_KEK_MATERIAL_32BYTES_XXXX".to_vec();

    let mut map = BTreeMap::new();
    map.insert("kek-canary".to_owned(), kek_bytes.clone());
    let kek_provider = Arc::new(FileKekProvider::from_map("kek-canary", map).expect("map"));
    let kek_mat = KekMaterial::from_bytes("kek-canary", kek_bytes).expect("mat");

    assert_eq!(format!("{kek_mat}"), "<redacted>");
    assert_eq!(format!("{kek_mat:?}"), "<redacted>");
    assert!(!format!("{kek_provider:?}").contains("CANARY_KEK"));

    let key_provider = EnvelopeKeyProvider::new(kek_provider);
    let wrapped = key_provider
        .wrap_and_store("sec-canary", "tokenize", secret_marker.as_bytes())
        .await
        .expect("wrap_and_store");

    assert!(!format!("{wrapped:?}").contains(secret_marker));
    assert!(!format!("{key_provider:?}").contains(secret_marker));

    let unwrapped = key_provider.get_key("sec-canary").await.expect("get_key");
    assert_eq!(format!("{unwrapped}"), "<redacted>");
    assert_eq!(format!("{unwrapped:?}"), "<redacted>");
    assert!(!format!("{unwrapped:?}").contains(secret_marker));
    assert_eq!(unwrapped.expose_secret(), secret_marker.as_bytes());
}

#[tokio::test]
async fn envelope_key_provider_rotates_and_implements_core_trait() {
    let kek_provider = two_kek_provider("kek-v1");
    let store = EnvelopeKeyProvider::new(kek_provider);

    let w1 = store
        .generate_and_store("tok-lowerenv-2026", "tokenize")
        .await
        .expect("generate");
    assert_eq!(w1.kek_id, "kek-v1");

    let key_before = store
        .get_key("tok-lowerenv-2026")
        .await
        .expect("get before");
    assert_eq!(key_before.len(), 32);

    let rotated_count = store.rotate_all(Some("kek-v2")).await.expect("rotate");
    assert_eq!(rotated_count, 1);

    let w2 = store.get_wrapped("tok-lowerenv-2026").expect("wrapped");
    assert_eq!(w2.kek_id, "kek-v2");
    assert_eq!(w2.ciphertext, w1.ciphertext);

    let key_after = store.get_key("tok-lowerenv-2026").await.expect("get after");
    assert_eq!(key_before.expose_secret(), key_after.expose_secret());

    let missing = store.get_key("nonexistent").await;
    assert!(matches!(
        missing,
        Err(unbak_core::Error::KeyNotFound { .. })
    ));
}

#[tokio::test]
async fn file_kek_provider_loads_json_kv_and_enforces_unix_permissions() {
    let dir = std::env::temp_dir().join(format!("unbak-keys-test-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).expect("mkdir");

    let k1_b64 = STANDARD.encode(test_kek(0x21));
    let k2_hex: String = test_kek(0x42).iter().map(|b| format!("{b:02x}")).collect();

    // 1. JSON keyring
    let json_path = dir.join("kek.json");
    let json_body =
        format!(r#"{{"active_kek_id":"kek-2","keys":{{"kek-1":"{k1_b64}","kek-2":"{k2_hex}"}}}}"#);
    fs::write(&json_path, json_body).expect("write json");

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;

        // World-readable file MUST be rejected in strict mode.
        fs::set_permissions(&json_path, fs::Permissions::from_mode(0o644)).expect("chmod 644");
        assert!(matches!(
            FileKekProvider::from_path(&json_path, true),
            Err(KeyError::InsecurePermissions { .. })
        ));

        // Group-writable file (0o620 / 0o660) MUST also be rejected in strict mode.
        fs::set_permissions(&json_path, fs::Permissions::from_mode(0o660)).expect("chmod 660");
        assert!(matches!(
            FileKekProvider::from_path(&json_path, true),
            Err(KeyError::InsecurePermissions { .. })
        ));

        // Non-strict mode allows reading when explicitly opted out.
        assert!(FileKekProvider::from_path(&json_path, false).is_ok());

        // Owner-only 0o600 (or group-read-only 0o640) passes strict mode.
        fs::set_permissions(&json_path, fs::Permissions::from_mode(0o640)).expect("chmod 640");
        assert!(FileKekProvider::from_path(&json_path, true).is_ok());
        fs::set_permissions(&json_path, fs::Permissions::from_mode(0o600)).expect("chmod 600");
    }

    // Directories are rejected as non-regular files.
    assert!(matches!(
        FileKekProvider::from_path(&dir, false),
        Err(KeyError::InvalidKeyFile { .. })
    ));

    let loaded = FileKekProvider::from_path(&json_path, true).expect("load strict json");
    assert_eq!(loaded.active_kek_id().await.expect("active"), "kek-2");
    assert_eq!(loaded.len(), 2);
    assert_eq!(
        loaded.get_kek("kek-1").await.expect("k1").expose_secret(),
        test_kek(0x21).as_slice()
    );
    assert_eq!(
        loaded.get_kek("kek-2").await.expect("k2").expose_secret(),
        test_kek(0x42).as_slice()
    );

    // 2. Line-delimited key=value file
    let kv_path = dir.join("kek.env");
    fs::write(
        &kv_path,
        format!("# synthetic test KEKs\nactive=kek-b\nkek-a={k1_b64}\nkek-b={k2_hex}\n"),
    )
    .expect("write kv");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&kv_path, fs::Permissions::from_mode(0o600)).expect("chmod");
    }
    let kv_loaded = FileKekProvider::from_path(&kv_path, true).expect("load kv");
    assert_eq!(kv_loaded.active_kek_id().await.expect("active"), "kek-b");

    // 3. Exact 32-byte binary KEK file — even if bytes start with `{` and contain `=`!
    let mut tricky_raw = test_kek(0x99);
    tricky_raw[0] = b'{';
    tricky_raw[1] = b'=';
    let raw_path = dir.join("kek.bin");
    fs::write(&raw_path, &tricky_raw).expect("write raw");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&raw_path, fs::Permissions::from_mode(0o600)).expect("chmod");
    }
    let raw_loaded = FileKekProvider::from_path(&raw_path, true).expect("load raw");
    assert_eq!(
        raw_loaded.active_kek_id().await.expect("active"),
        unbak_keys::DEFAULT_KEK_ID
    );
    assert_eq!(
        raw_loaded
            .get_kek(unbak_keys::DEFAULT_KEK_ID)
            .await
            .expect("default")
            .expose_secret(),
        tricky_raw.as_slice()
    );

    let _ = fs::remove_dir_all(&dir);
}
