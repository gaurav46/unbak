//! Integration and property tests for NIST FIPS 203 (`ML-KEM-768`), FIPS 204 (`ML-DSA-65`),
//! and hybrid PQC v2 envelope encryption in `unbak-keys`.

#![forbid(unsafe_code)]

use std::collections::BTreeMap;
use std::sync::Arc;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use unbak_keys::{
    ENVELOPE_ALGORITHM_ML_KEM_768_AES_256_GCM, ENVELOPE_VERSION_V2, EnvelopeCipher,
    FileKekProvider, KeyError, ML_DSA_65_SIG_LEN, ML_DSA_65_VK_LEN, ML_KEM_768_EK_LEN,
    MlDsa65Keypair, MlDsa65VerifyingKey, MlKem768Keypair, PQC_AUDIT_SIG_CONTEXT,
    PQC_CREDENTIAL_ENVELOPE_ALGORITHM, decapsulate_open, encapsulate_seal,
    encapsulate_seal_deterministic, verify_ml_dsa_65, verify_ml_dsa_65_b64,
};

#[test]
fn ml_kem_768_credential_envelope_round_trip_and_tamper_detection() {
    let kp = MlKem768Keypair::generate("pqc-kem-test-1").expect("generate ML-KEM-768");
    assert_eq!(kp.key_id(), "pqc-kem-test-1");
    assert_eq!(kp.encapsulation_key_bytes().len(), ML_KEM_768_EK_LEN);
    assert_eq!(kp.fingerprint_sha256().len(), 64);
    assert!(format!("{kp:?}").contains("MlKem768Keypair"));

    let aad = b"auth.login:casey.admin";
    let secret = b"synthetic-pqc-passphrase-2026!";
    let env = encapsulate_seal(kp.encapsulation_key_bytes(), kp.key_id(), aad, secret)
        .expect("seal credential");
    assert_eq!(env.algorithm, PQC_CREDENTIAL_ENVELOPE_ALGORITHM);
    assert!(!format!("{env:?}").contains("synthetic-pqc-passphrase"));

    let opened = decapsulate_open(&kp, aad, &env).expect("open credential");
    assert_eq!(opened.expose_secret(), secret);

    // Wrong AAD must fail closed.
    let err = decapsulate_open(&kp, b"auth.login:other.user", &env)
        .expect_err("wrong AAD must fail authentication");
    assert!(matches!(
        err,
        KeyError::PqcCrypto {
            stage: "ml-kem-decap",
            ..
        }
    ));

    // Wrong keypair with matching key_id must fail closed (implicit rejection yields different ss).
    let wrong_kp = MlKem768Keypair::generate("pqc-kem-test-1").expect("wrong kp");
    let err = decapsulate_open(&wrong_kp, aad, &env).expect_err("wrong key must fail");
    assert!(matches!(
        err,
        KeyError::PqcCrypto {
            stage: "ml-kem-decap",
            ..
        }
    ));

    // Key ID mismatch fails early.
    let mut bad_kid = env.clone();
    bad_kid.key_id = "other-key".to_owned();
    assert!(matches!(
        decapsulate_open(&kp, aad, &bad_kid),
        Err(KeyError::PqcCrypto {
            stage: "ml-kem-decap",
            ..
        })
    ));

    // Unsupported algorithm fails.
    let mut bad_alg = env.clone();
    bad_alg.algorithm = "RSA-OAEP".to_owned();
    assert!(matches!(
        decapsulate_open(&kp, aad, &bad_alg),
        Err(KeyError::PqcCrypto {
            stage: "ml-kem-decap",
            ..
        })
    ));

    // Flipping a bit in KEM ciphertext fails authentication.
    let mut ct_bytes = STANDARD
        .decode(&env.kem_ciphertext_b64)
        .expect("decode kem_ct");
    ct_bytes[0] ^= 0x01;
    let mut bad_kem = env.clone();
    bad_kem.kem_ciphertext_b64 = STANDARD.encode(&ct_bytes);
    assert!(decapsulate_open(&kp, aad, &bad_kem).is_err());

    // Malformed base64 / lengths fail cleanly.
    let mut bad_b64 = env.clone();
    bad_b64.kem_ciphertext_b64 = "%%%not-b64%%%".to_owned();
    assert!(decapsulate_open(&kp, aad, &bad_b64).is_err());

    let mut bad_nonce = env.clone();
    bad_nonce.nonce_b64 = STANDARD.encode([0_u8; 4]);
    assert!(matches!(
        decapsulate_open(&kp, aad, &bad_nonce),
        Err(KeyError::InvalidNonceLength { .. })
    ));

    let mut bad_ct_b64 = env.clone();
    bad_ct_b64.ciphertext_b64 = "%%%".to_owned();
    assert!(decapsulate_open(&kp, aad, &bad_ct_b64).is_err());

    let mut short_kem = env;
    short_kem.kem_ciphertext_b64 = STANDARD.encode([1_u8; 16]);
    assert!(decapsulate_open(&kp, aad, &short_kem).is_err());

    // Malformed public key fails encapsulate_seal.
    assert!(encapsulate_seal(&[0_u8; 16], "k", aad, secret).is_err());
}

#[test]
fn ml_dsa_65_sign_verify_and_tamper_detection() {
    let kp = MlDsa65Keypair::generate("pqc-dsa-test-1").expect("generate ML-DSA-65");
    assert_eq!(kp.key_id(), "pqc-dsa-test-1");
    assert_eq!(kp.verifying_key_bytes().len(), ML_DSA_65_VK_LEN);
    assert_eq!(kp.fingerprint_sha256().len(), 64);
    assert!(format!("{kp:?}").contains("MlDsa65Keypair"));

    let digest = b"a3f1c9e07b2d4f68a1e5c3b7d9f20e4c6b8a1d3f5e7c9b0a2d4f6e8c0b1a3d5f";
    let sig_raw = kp
        .sign_raw_with_context(PQC_AUDIT_SIG_CONTEXT, digest)
        .expect("sign raw audit digest");
    assert_eq!(sig_raw.len(), ML_DSA_65_SIG_LEN);
    kp.verify_raw_with_context(PQC_AUDIT_SIG_CONTEXT, digest, &sig_raw)
        .expect("raw signature verifies");

    let cached_vk = kp.verifying_key();
    assert!(format!("{cached_vk:?}").contains("MlDsa65VerifyingKey"));
    cached_vk
        .verify_raw(PQC_AUDIT_SIG_CONTEXT, digest, &sig_raw)
        .expect("cached vk verifies raw signature");
    let decoded_vk =
        MlDsa65VerifyingKey::from_bytes(kp.verifying_key_bytes()).expect("decode vk bytes");
    decoded_vk
        .verify_raw(PQC_AUDIT_SIG_CONTEXT, digest, &sig_raw)
        .expect("decoded vk bytes verifies raw signature");
    let decoded_vk_b64 =
        MlDsa65VerifyingKey::from_b64(&kp.verifying_key_b64()).expect("decode vk b64");
    decoded_vk_b64
        .verify_raw(PQC_AUDIT_SIG_CONTEXT, digest, &sig_raw)
        .expect("decoded vk b64 verifies raw signature");

    let sig_b64 = kp
        .sign_with_context(PQC_AUDIT_SIG_CONTEXT, digest)
        .expect("sign audit digest");
    assert_eq!(STANDARD.decode(&sig_b64).expect("b64"), sig_raw);

    kp.verify_with_context(PQC_AUDIT_SIG_CONTEXT, digest, &sig_b64)
        .expect("valid signature verifies");
    cached_vk
        .verify_b64(PQC_AUDIT_SIG_CONTEXT, digest, &sig_b64)
        .expect("cached vk verifies b64 signature");
    verify_ml_dsa_65_b64(
        &kp.verifying_key_b64(),
        PQC_AUDIT_SIG_CONTEXT,
        digest,
        &sig_b64,
    )
    .expect("base64 vk verifies");

    // Modified message must fail verification.
    assert!(
        kp.verify_with_context(PQC_AUDIT_SIG_CONTEXT, b"tampered-digest", &sig_b64)
            .is_err()
    );

    // Wrong FIPS 204 domain context must fail verification.
    assert!(
        kp.verify_with_context(b"wrong-context", digest, &sig_b64)
            .is_err()
    );

    // Wrong verifying key must fail verification.
    let other = MlDsa65Keypair::generate("pqc-dsa-test-2").expect("other kp");
    assert!(
        other
            .verify_with_context(PQC_AUDIT_SIG_CONTEXT, digest, &sig_b64)
            .is_err()
    );

    // Malformed inputs fail cleanly.
    assert!(verify_ml_dsa_65(&[0_u8; 10], PQC_AUDIT_SIG_CONTEXT, digest, &sig_b64).is_err());
    assert!(
        verify_ml_dsa_65(
            kp.verifying_key_bytes(),
            PQC_AUDIT_SIG_CONTEXT,
            digest,
            "%%%"
        )
        .is_err()
    );
    assert!(
        verify_ml_dsa_65(
            kp.verifying_key_bytes(),
            PQC_AUDIT_SIG_CONTEXT,
            digest,
            &STANDARD.encode([0_u8; 10]),
        )
        .is_err()
    );
    assert!(verify_ml_dsa_65_b64("%%%", PQC_AUDIT_SIG_CONTEXT, digest, &sig_b64).is_err());
    // Overlong context (>255 bytes) fails cleanly.
    assert!(kp.sign_with_context(&[b'x'; 256], digest).is_err());
}

#[tokio::test]
async fn hybrid_pqc_envelope_wrap_unwrap_and_key_rotation() {
    let mut map = BTreeMap::new();
    map.insert("kek-v1".to_owned(), vec![0x11_u8; 32]);
    map.insert("kek-v2".to_owned(), vec![0x22_u8; 32]);
    let provider = Arc::new(FileKekProvider::from_map("kek-v1", map).expect("kek provider"));
    let cipher = EnvelopeCipher::new(provider);

    let kem1 = MlKem768Keypair::generate("pqc-kek-1").expect("kem1");
    let kem2 = MlKem768Keypair::generate("pqc-kek-2").expect("kem2");

    let plaintext = b"synthetic-tokenization-key-material-32bytes!";
    let wrapped = cipher
        .wrap_secret_pqc(&kem1, "tok-pqc-1", "tokenization", plaintext)
        .await
        .expect("wrap v2 hybrid secret");

    assert_eq!(wrapped.version, ENVELOPE_VERSION_V2);
    assert_eq!(wrapped.algorithm, ENVELOPE_ALGORITHM_ML_KEM_768_AES_256_GCM);
    assert_eq!(wrapped.pqc_key_id.as_deref(), Some("pqc-kek-1"));
    assert!(wrapped.kem_ciphertext.is_some());

    // JSON round-trip preserves v2 fields.
    let json = serde_json::to_string(&wrapped).expect("serialize");
    let roundtrip: unbak_keys::WrappedSecret = serde_json::from_str(&json).expect("deserialize");
    assert_eq!(roundtrip, wrapped);

    let unwrapped = cipher
        .unwrap_secret_pqc(&kem1, &roundtrip)
        .await
        .expect("unwrap v2 secret");
    assert_eq!(unwrapped.expose_secret(), plaintext);

    // Wrong KEM key fails.
    assert!(cipher.unwrap_secret_pqc(&kem2, &wrapped).await.is_err());
    // Classical v1 unwrap rejects v2 envelope.
    assert!(matches!(
        cipher.unwrap_secret(&wrapped).await,
        Err(KeyError::UnsupportedFormat { version: 2, .. })
    ));

    // Rotate both classical KEK and ML-KEM-768 key without touching ciphertext.
    let rotated = cipher
        .rewrap_dek_pqc(&kem1, &kem2, &wrapped, Some("kek-v2"))
        .await
        .expect("rewrap v2");
    assert_eq!(rotated.ciphertext, wrapped.ciphertext);
    assert_eq!(rotated.data_nonce, wrapped.data_nonce);
    assert_eq!(rotated.kek_id, "kek-v2");
    assert_eq!(rotated.pqc_key_id.as_deref(), Some("pqc-kek-2"));

    let unwrapped_after = cipher
        .unwrap_secret_pqc(&kem2, &rotated)
        .await
        .expect("unwrap after rotation");
    assert_eq!(unwrapped_after.expose_secret(), plaintext);

    // Passing `None` for `new_kek_id` re-wraps under the currently active classical KEK (`kek-v1`).
    let rotated_to_active = cipher
        .rewrap_dek_pqc(&kem2, &kem1, &rotated, None)
        .await
        .expect("rewrap v2 to active kek");
    assert_eq!(rotated_to_active.ciphertext, wrapped.ciphertext);
    assert_eq!(rotated_to_active.data_nonce, wrapped.data_nonce);
    assert_eq!(rotated_to_active.kek_id, "kek-v1");
    assert_eq!(rotated_to_active.pqc_key_id.as_deref(), Some("pqc-kek-1"));

    let unwrapped_active = cipher
        .unwrap_secret_pqc(&kem1, &rotated_to_active)
        .await
        .expect("unwrap after active-kek rotation");
    assert_eq!(unwrapped_active.expose_secret(), plaintext);
}

#[test]
fn deterministic_cross_language_test_vector_is_reproducible() {
    use sha2::{Digest as _, Sha256};

    // Fixed deterministic seeds shared with `ui/src/lib/pqc.test.ts` to prove byte-for-byte
    // interoperability between RustCrypto (`ml-kem`, `ml-dsa`) and `@noble/post-quantum`.
    let kem_seed = [0x42_u8; 64];
    let kem_kp = MlKem768Keypair::from_seed("interop-kem-v1", &kem_seed);
    assert_eq!(
        kem_kp.fingerprint_sha256(),
        "8cde1b49992415b527e361f52465634978fcc488d6f541c4a1fec97fd14b4661"
    );

    let m = [0x17_u8; 32];
    let nonce = [0x09_u8; 12];
    let aad = b"auth.login:interop.user";
    let msg = b"synthetic-interop-pass-42";

    let env = encapsulate_seal_deterministic(
        kem_kp.encapsulation_key_bytes(),
        "interop-kem-v1",
        aad,
        msg,
        &m,
        nonce,
    )
    .expect("deterministic seal");

    let kem_ct_bytes = STANDARD
        .decode(&env.kem_ciphertext_b64)
        .expect("decode kem ct");
    assert_eq!(
        hex::encode(Sha256::digest(&kem_ct_bytes)),
        "b705400fe14c8f448dd5412bf1857a60385049566303aa9f21a5d1a57e9030cd"
    );
    assert_eq!(
        env.ciphertext_b64,
        "HSM6qSFG9+AXq11KTE6Y5UQXrrnlfH9CIP9QBJmW8bAHZOyLVn04al0="
    );

    let opened = decapsulate_open(&kem_kp, aad, &env).expect("open deterministic");
    assert_eq!(opened.expose_secret(), msg);

    let dsa_seed = [0x24_u8; 32];
    let dsa_kp = MlDsa65Keypair::from_seed("interop-dsa-v1", &dsa_seed);
    assert_eq!(
        dsa_kp.fingerprint_sha256(),
        "a840920f30f6acb0cbf68e91fc532da5bbc805521a7704cbef71201a5aba7ff8"
    );

    let sig = dsa_kp
        .sign_with_context(PQC_AUDIT_SIG_CONTEXT, b"interop-audit-entry-hash")
        .expect("deterministic sign");
    let sig_bytes = STANDARD.decode(&sig).expect("decode sig");
    assert_eq!(
        hex::encode(Sha256::digest(&sig_bytes)),
        "66fa513b3356e867cb57c66aa41b32ec30e12ef83c7ff2ebd12ce59a640f29fc"
    );

    dsa_kp
        .verify_with_context(PQC_AUDIT_SIG_CONTEXT, b"interop-audit-entry-hash", &sig)
        .expect("deterministic verify");
}
