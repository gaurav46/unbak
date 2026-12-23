//! Clean-room AES-256 Backup Stream & Transparent Data Encryption (TDE) 8 KiB Page Decryption.
//!
//! Reference:
//! - Microsoft SQL Server Documentation (*Backup Encryption*, *Transparent Data Encryption (TDE)*).
//! - NIST FIPS 197 (AES-256), NIST SP 800-38A (CBC and CTR block cipher modes).
//! - ADR 0008 (Keys and secrets stored encrypted in the metadata DB — keys are consumed strictly
//!   as [`unbak_core::SecretBytes`] retrieved via [`unbak_core::KeyProvider`]).
//!
//! # Security Invariants
//! - Pure-Rust `aes`, `cbc`, and `ctr` (`RustCrypto`, MIT / Apache-2.0) — zero `openssl`, zero
//!   `unsafe`.
//! - EKM-held keys (Hardware Security Module / Extensible Key Management) are refused upfront
//!   with [`BakError::UnsupportedFeature`] (`"EKM-held keys are unsupported"`).
//! - Key bytes are copied only into stack [`Zeroizing`] arrays when initializing cipher schedules
//!   and are never cloned into plain `Vec<u8>` or formatted into `Debug`, `Display`, logs, or
//!   errors.
//! - TDE page decryption preserves the unencrypted 96-byte [`PageHeader`], decrypts the
//!   8096-byte (`506 * 16`) page body, and validates page slot structure and optional SQL Server
//!   page checksum (`m_flagBits & 0x0200`) so wrong keys fail closed.

use std::fmt;

use aes::Aes256;
#[cfg(any(test, feature = "test-support"))]
use cipher::BlockModeEncrypt;
use cipher::block_padding::{NoPadding, Pkcs7};
use cipher::{BlockModeDecrypt, KeyIvInit, StreamCipher};
use unbak_core::{BudgetPermit, ByteBudget, Error as CoreError, KeyProvider, SecretBytes};
use zeroize::Zeroizing;

use crate::error::{BakError, BakResult};
use crate::page::{PAGE_HEADER_SIZE, PAGE_SIZE, Page, PageHeader, parse_page_header};

/// Required AES-256 key length in bytes (256 bits).
pub const AES_256_KEY_LEN: usize = 32;

/// AES block and IV / nonce length in bytes (128 bits).
pub const AES_BLOCK_LEN: usize = 16;

/// Size of the encrypted body of an 8 KiB SQL Server TDE page (`8192 - 96 = 8096 = 506 * 16`).
pub const TDE_PAGE_BODY_LEN: usize = PAGE_SIZE - PAGE_HEADER_SIZE;

/// `PageHeader::flag_bits` bit 9 (`0x0200`): SQL Server 32-bit page checksum is stored in
/// `m_tornBits` (header bytes `+60..64`).
pub const PAGE_FLAG_CHECKSUM: u16 = 0x0200;

/// Byte offset of `m_tornBits` (page checksum / torn-page bits) inside the 96-byte page header.
const PAGE_TORN_BITS_OFFSET: usize = 60;

/// Number of 512-byte sectors per 8 KiB SQL Server page (used for page checksum computation).
const PAGE_SECTORS: usize = PAGE_SIZE / 512;

/// Static error message for EKM-held key refusal.
pub const EKM_UNSUPPORTED_DETAIL: &str = "EKM-held keys are unsupported";

#[cfg(any(test, feature = "test-support"))]
type Aes256CbcEnc = cbc::Encryptor<Aes256>;
type Aes256CbcDec = cbc::Decryptor<Aes256>;
type Aes256Ctr = ctr::Ctr128BE<Aes256>;

/// Supported AES-256 cipher modes for SQL Server backup stream and TDE page decryption.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum BackupCipherMode {
    /// AES-256 in Cipher Block Chaining (CBC) mode (PKCS#7 for streams; no-padding for 8096 B TDE
    /// page bodies).
    Aes256Cbc,
    /// AES-256 in 128-bit big-endian Counter (CTR) mode.
    Aes256Ctr,
}

/// Origin of the backup or TDE encryption key (ADR 0008).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EncryptionKeySource {
    /// Backup certificate private key / symmetric key stored wrapped in [`KeyProvider`].
    Certificate {
        /// Secret identifier in [`KeyProvider`].
        key_id: String,
    },
    /// Asymmetric key stored wrapped in [`KeyProvider`].
    AsymmetricKey {
        /// Secret identifier in [`KeyProvider`].
        key_id: String,
    },
    /// TDE Database Encryption Key (DEK) stored wrapped in [`KeyProvider`].
    DatabaseEncryptionKey {
        /// Secret identifier in [`KeyProvider`].
        key_id: String,
    },
    /// Extensible Key Management (EKM / HSM)-held key — explicitly unsupported and refused upfront.
    ExtensibleKeyManagement {
        /// EKM provider name (metadata only).
        provider_name: String,
    },
}

impl EncryptionKeySource {
    /// Resolve the [`KeyProvider`] secret identifier, refusing EKM-held keys upfront.
    ///
    /// # Errors
    /// Returns [`BakError::UnsupportedFeature`] with `"EKM-held keys are unsupported"` for
    /// [`Self::ExtensibleKeyManagement`].
    pub fn key_id(&self) -> BakResult<&str> {
        match self {
            Self::Certificate { key_id }
            | Self::AsymmetricKey { key_id }
            | Self::DatabaseEncryptionKey { key_id } => Ok(key_id.as_str()),
            Self::ExtensibleKeyManagement { .. } => Err(BakError::UnsupportedFeature {
                detail: EKM_UNSUPPORTED_DETAIL,
            }),
        }
    }
}

/// Validate and copy a 32-byte AES-256 key from [`SecretBytes`] into a stack [`Zeroizing`] array.
fn extract_aes256_key(secret: &SecretBytes) -> BakResult<Zeroizing<[u8; AES_256_KEY_LEN]>> {
    let raw = secret.expose_secret();
    if raw.len() != AES_256_KEY_LEN {
        return Err(BakError::Crypto {
            detail: "AES-256 key must be exactly 32 bytes",
        });
    }
    let mut key = Zeroizing::new([0u8; AES_256_KEY_LEN]);
    key.copy_from_slice(raw);
    Ok(key)
}

/// Decryptor for AES-256 encrypted SQL Server backup streams (CBC or CTR), holding its key
/// strictly in [`SecretBytes`].
pub struct BackupStreamDecryptor {
    key: SecretBytes,
    mode: BackupCipherMode,
}

impl fmt::Debug for BackupStreamDecryptor {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("BackupStreamDecryptor")
            .field("mode", &self.mode)
            .field("key", &self.key)
            .finish()
    }
}

impl BackupStreamDecryptor {
    /// Retrieve key material via [`KeyProvider`] (refusing EKM-held keys upfront) and construct a
    /// [`BackupStreamDecryptor`].
    ///
    /// # Errors
    /// Returns [`BakError::UnsupportedFeature`] for EKM-held keys, [`BakError::Core`] if key
    /// retrieval fails, or [`BakError::Crypto`] if the key is not 32 bytes.
    pub async fn from_key_provider(
        provider: &dyn KeyProvider,
        source: &EncryptionKeySource,
        mode: BackupCipherMode,
    ) -> BakResult<Self> {
        let key_id = source.key_id()?;
        let key = provider.get_key(key_id).await.map_err(BakError::Core)?;
        Self::from_secret_bytes(key, mode)
    }

    /// Construct a [`BackupStreamDecryptor`] directly from a [`SecretBytes`] buffer.
    ///
    /// # Errors
    /// Returns [`BakError::Crypto`] if `key` is not 32 bytes.
    pub fn from_secret_bytes(key: SecretBytes, mode: BackupCipherMode) -> BakResult<Self> {
        let _ = extract_aes256_key(&key)?;
        Ok(Self { key, mode })
    }

    /// Active cipher mode.
    #[must_use]
    pub const fn mode(&self) -> BackupCipherMode {
        self.mode
    }

    /// Decrypt an AES-256 encrypted backup stream payload, reserving output memory from `budget`
    /// when provided.
    ///
    /// # Errors
    /// Returns [`BakError::Crypto`] on invalid block alignment, bad PKCS#7 padding (wrong key or
    /// corrupt ciphertext), or [`BakError::Core`] (`BudgetExceeded`) if `budget` is exhausted.
    pub fn decrypt_stream(
        &self,
        ciphertext: &[u8],
        iv: &[u8; AES_BLOCK_LEN],
        budget: Option<&ByteBudget>,
    ) -> BakResult<(Vec<u8>, Option<BudgetPermit>)> {
        decrypt_backup_stream(ciphertext, iv, &self.key, self.mode, budget)
    }
}

/// Decrypt an AES-256-CBC (PKCS#7) or AES-256-CTR backup stream payload using a [`SecretBytes`]
/// key, accounting output allocation through `budget` when provided.
///
/// # Errors
/// Returns [`BakError::Crypto`] on bad key length, unaligned CBC ciphertext, or invalid PKCS#7
/// padding (wrong key / tampered payload), or [`BakError::Core`] if `budget` rejects reservation.
pub fn decrypt_backup_stream(
    ciphertext: &[u8],
    iv: &[u8; AES_BLOCK_LEN],
    key: &SecretBytes,
    mode: BackupCipherMode,
    budget: Option<&ByteBudget>,
) -> BakResult<(Vec<u8>, Option<BudgetPermit>)> {
    let key_arr = extract_aes256_key(key)?;

    let permit = if let Some(b) = budget {
        Some(
            b.try_acquire(ciphertext.len())?
                .ok_or(CoreError::BudgetExceeded {
                    requested: ciphertext.len(),
                    capacity: b.capacity(),
                })?,
        )
    } else {
        None
    };

    match mode {
        BackupCipherMode::Aes256Cbc => {
            if ciphertext.is_empty() || !ciphertext.len().is_multiple_of(AES_BLOCK_LEN) {
                return Err(BakError::Crypto {
                    detail: "AES-256-CBC ciphertext must be a non-empty multiple of 16 bytes",
                });
            }
            let mut out = Zeroizing::new(vec![0u8; ciphertext.len()]);
            let decryptor = Aes256CbcDec::new(&(*key_arr).into(), &(*iv).into());
            let pt_len = decryptor
                .decrypt_padded_b2b::<Pkcs7>(ciphertext, &mut out)
                .map_err(|_| BakError::Crypto {
                    detail: "AES-256-CBC decryption or PKCS#7 unpadding failed (wrong key or corrupt ciphertext)",
                })?
                .len();
            out.truncate(pt_len);
            let plaintext = std::mem::take(&mut *out);
            Ok((plaintext, permit))
        }
        BackupCipherMode::Aes256Ctr => {
            let mut out = Zeroizing::new(vec![0u8; ciphertext.len()]);
            let mut cipher = Aes256Ctr::new(&(*key_arr).into(), &(*iv).into());
            cipher
                .try_apply_keystream_b2b(ciphertext, &mut out)
                .map_err(|_| BakError::Crypto {
                    detail: "AES-256-CTR keystream application failed",
                })?;
            let plaintext = std::mem::take(&mut *out);
            Ok((plaintext, permit))
        }
    }
}

/// Encrypt a synthetic backup stream payload with AES-256-CBC (PKCS#7) or AES-256-CTR.
///
/// Intended for clean-room synthetic backup test fixtures.
///
/// # Errors
/// Returns [`BakError::Crypto`] if `key` is not 32 bytes or encryption fails.
#[cfg(any(test, feature = "test-support"))]
pub fn encrypt_backup_stream(
    plaintext: &[u8],
    iv: &[u8; AES_BLOCK_LEN],
    key: &SecretBytes,
    mode: BackupCipherMode,
) -> BakResult<Vec<u8>> {
    let key_arr = extract_aes256_key(key)?;

    match mode {
        BackupCipherMode::Aes256Cbc => {
            let padded_len = plaintext
                .len()
                .checked_add(AES_BLOCK_LEN - (plaintext.len() % AES_BLOCK_LEN))
                .ok_or(BakError::Overflow {
                    context: "aes_cbc_padded_len",
                })?;
            let mut out = vec![0u8; padded_len];
            let encryptor = Aes256CbcEnc::new(&(*key_arr).into(), &(*iv).into());
            let ct_len = encryptor
                .encrypt_padded_b2b::<Pkcs7>(plaintext, &mut out)
                .map_err(|_| BakError::Crypto {
                    detail: "AES-256-CBC encryption failed",
                })?
                .len();
            out.truncate(ct_len);
            Ok(out)
        }
        BackupCipherMode::Aes256Ctr => {
            let mut out = vec![0u8; plaintext.len()];
            let mut cipher = Aes256Ctr::new(&(*key_arr).into(), &(*iv).into());
            cipher
                .try_apply_keystream_b2b(plaintext, &mut out)
                .map_err(|_| BakError::Crypto {
                    detail: "AES-256-CTR encryption failed",
                })?;
            Ok(out)
        }
    }
}

/// Derive a deterministic 16-byte per-page TDE IV from the unencrypted 96-byte [`PageHeader`]:
/// `(file_id: i16 LE, page_id: i32 LE, lsn.vlf_seq: u32 LE, lsn.block_offset: u32 LE, lsn.slot_number: u16 LE)`.
///
/// Note: this layout is a clean-room synthetic IV construction per ADR 0007 (distinct from SQL
/// Server's proprietary, undocumented internal TDE IV derivation); callers targeting a specific
/// wire IV scheme can supply an explicit IV via `iv_override`.
#[must_use]
pub fn derive_tde_page_iv(hdr: &PageHeader) -> [u8; AES_BLOCK_LEN] {
    let mut iv = [0u8; AES_BLOCK_LEN];
    iv[0..2].copy_from_slice(&hdr.file_id.to_le_bytes());
    iv[2..6].copy_from_slice(&hdr.page_id.to_le_bytes());
    iv[6..10].copy_from_slice(&hdr.lsn.vlf_seq.to_le_bytes());
    iv[10..14].copy_from_slice(&hdr.lsn.block_offset.to_le_bytes());
    iv[14..16].copy_from_slice(&hdr.lsn.slot_number.to_le_bytes());
    iv
}

/// Compute the SQL Server 32-bit rotated-XOR page checksum over an 8 KiB page, masking out
/// `m_tornBits` (bytes `+60..64`) per SQL Server Storage Engine page-protection semantics.
///
/// # Errors
/// Returns [`BakError::InvalidPage`] if `page.len() != PAGE_SIZE`.
pub fn compute_page_checksum(page: &[u8]) -> BakResult<u32> {
    if page.len() != PAGE_SIZE {
        return Err(BakError::InvalidPage {
            file_id: 0,
            page_id: 0,
            detail: "checksum requires exactly 8192 bytes",
        });
    }

    let mut page_checksum = 0u32;
    for sector in 0..PAGE_SECTORS {
        let sec_start = sector.checked_mul(512).ok_or(BakError::Overflow {
            context: "checksum_sector_start",
        })?;
        let sec_end = sec_start.checked_add(512).ok_or(BakError::Overflow {
            context: "checksum_sector_end",
        })?;
        let sec = page.get(sec_start..sec_end).ok_or(BakError::InvalidPage {
            file_id: 0,
            page_id: 0,
            detail: "sector slice out of page bounds",
        })?;

        let mut sec_xor = 0u32;
        for (word_idx, chunk) in sec.as_chunks::<4>().0.iter().enumerate() {
            let abs_off = sec_start + word_idx * 4;
            if abs_off == PAGE_TORN_BITS_OFFSET {
                continue;
            }
            let word = u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
            sec_xor ^= word;
        }

        let shift = u32::try_from((PAGE_SECTORS - 1 - sector) % 32).unwrap_or(0);
        page_checksum ^= sec_xor.rotate_left(shift);
    }

    Ok(page_checksum)
}

/// Stamp a valid SQL Server page checksum (`m_tornBits` + `PAGE_FLAG_CHECKSUM`) onto an 8 KiB
/// plaintext page buffer.
///
/// # Errors
/// Returns [`BakError::InvalidPage`] if `page.len() != PAGE_SIZE`.
#[cfg(any(test, feature = "test-support"))]
pub fn stamp_page_checksum(page: &mut [u8]) -> BakResult<u32> {
    if page.len() != PAGE_SIZE {
        return Err(BakError::InvalidPage {
            file_id: 0,
            page_id: 0,
            detail: "stamp_page_checksum requires exactly 8192 bytes",
        });
    }
    let flags = u16::from_le_bytes([page[4], page[5]]) | PAGE_FLAG_CHECKSUM;
    page[4..6].copy_from_slice(&flags.to_le_bytes());
    page[PAGE_TORN_BITS_OFFSET..PAGE_TORN_BITS_OFFSET + 4].copy_from_slice(&0u32.to_le_bytes());
    let csum = compute_page_checksum(page)?;
    page[PAGE_TORN_BITS_OFFSET..PAGE_TORN_BITS_OFFSET + 4].copy_from_slice(&csum.to_le_bytes());
    Ok(csum)
}

/// Transparent Data Encryption (TDE) 8 KiB SQL Server page decryptor, holding its DEK strictly in
/// [`SecretBytes`].
pub struct TdePageDecryptor {
    dek: SecretBytes,
    mode: BackupCipherMode,
}

impl fmt::Debug for TdePageDecryptor {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TdePageDecryptor")
            .field("mode", &self.mode)
            .field("dek", &self.dek)
            .finish()
    }
}

impl TdePageDecryptor {
    /// Retrieve the Database Encryption Key (DEK) from [`KeyProvider`] (refusing EKM-held keys
    /// upfront) and construct a [`TdePageDecryptor`].
    ///
    /// # Errors
    /// Returns [`BakError::UnsupportedFeature`] for EKM-held keys, [`BakError::Core`] if key
    /// retrieval fails, or [`BakError::Crypto`] if the DEK is not 32 bytes.
    pub async fn from_key_provider(
        provider: &dyn KeyProvider,
        source: &EncryptionKeySource,
        mode: BackupCipherMode,
    ) -> BakResult<Self> {
        let key_id = source.key_id()?;
        let dek = provider.get_key(key_id).await.map_err(BakError::Core)?;
        Self::from_secret_bytes(dek, mode)
    }

    /// Construct a [`TdePageDecryptor`] directly from a [`SecretBytes`] DEK.
    ///
    /// # Errors
    /// Returns [`BakError::Crypto`] if `dek` is not 32 bytes.
    pub fn from_secret_bytes(dek: SecretBytes, mode: BackupCipherMode) -> BakResult<Self> {
        let _ = extract_aes256_key(&dek)?;
        Ok(Self { dek, mode })
    }

    /// Decrypt one TDE-encrypted 8 KiB SQL Server page (`[0..96]` header in the clear;
    /// `[96..8192]` encrypted body) and verify structural + checksum integrity.
    ///
    /// # Errors
    /// Returns [`BakError::InvalidPage`] if `encrypted_page.len() != PAGE_SIZE` or its clear
    /// header is invalid, or [`BakError::Crypto`] if decryption fails or the decrypted page fails
    /// checksum / slot-offset integrity verification (for example, wrong key).
    pub fn decrypt_page(
        &self,
        encrypted_page: &[u8],
        iv_override: Option<&[u8; AES_BLOCK_LEN]>,
    ) -> BakResult<[u8; PAGE_SIZE]> {
        if encrypted_page.len() != PAGE_SIZE {
            return Err(BakError::InvalidPage {
                file_id: 0,
                page_id: 0,
                detail: "TDE page must be exactly 8192 bytes",
            });
        }

        let hdr = parse_page_header(encrypted_page)?;
        let iv = iv_override
            .copied()
            .unwrap_or_else(|| derive_tde_page_iv(&hdr));
        let key_arr = extract_aes256_key(&self.dek)?;

        let mut out = Zeroizing::new([0u8; PAGE_SIZE]);
        out[0..PAGE_HEADER_SIZE].copy_from_slice(&encrypted_page[0..PAGE_HEADER_SIZE]);

        let ct_body =
            encrypted_page
                .get(PAGE_HEADER_SIZE..PAGE_SIZE)
                .ok_or(BakError::InvalidPage {
                    file_id: hdr.file_id,
                    page_id: hdr.page_id,
                    detail: "TDE page body out of bounds",
                })?;
        let pt_body = out
            .get_mut(PAGE_HEADER_SIZE..PAGE_SIZE)
            .ok_or(BakError::Overflow {
                context: "tde_pt_body",
            })?;

        match self.mode {
            BackupCipherMode::Aes256Cbc => {
                let decryptor = Aes256CbcDec::new(&(*key_arr).into(), &iv.into());
                let dec_len = decryptor
                    .decrypt_padded_b2b::<NoPadding>(ct_body, pt_body)
                    .map_err(|_| BakError::Crypto {
                        detail: "TDE AES-256-CBC page body decryption failed",
                    })?
                    .len();
                if dec_len != TDE_PAGE_BODY_LEN {
                    return Err(BakError::Crypto {
                        detail: "TDE AES-256-CBC decrypted page body length mismatch",
                    });
                }
            }
            BackupCipherMode::Aes256Ctr => {
                let mut cipher = Aes256Ctr::new(&(*key_arr).into(), &iv.into());
                cipher
                    .try_apply_keystream_b2b(ct_body, pt_body)
                    .map_err(|_| BakError::Crypto {
                        detail: "TDE AES-256-CTR page body decryption failed",
                    })?;
            }
        }

        // Fail closed on wrong-key decryption (any early error drops and zeroizes `out`):
        // 1. Verify SQL Server page checksum when `PAGE_FLAG_CHECKSUM` (`0x0200`) is set.
        if (hdr.flag_bits & PAGE_FLAG_CHECKSUM) != 0 {
            let stored = u32::from_le_bytes([
                out[PAGE_TORN_BITS_OFFSET],
                out[PAGE_TORN_BITS_OFFSET + 1],
                out[PAGE_TORN_BITS_OFFSET + 2],
                out[PAGE_TORN_BITS_OFFSET + 3],
            ]);
            let computed = compute_page_checksum(&*out)?;
            if stored != computed {
                return Err(BakError::Crypto {
                    detail: "decrypted TDE page checksum mismatch (wrong key or corrupt page)",
                });
            }
        }

        // 2. Verify all reverse slot-array offsets land cleanly inside `[96..slot_array_start)`.
        let parsed = Page::parse(&*out)?;
        for slot in 0..hdr.slot_count {
            parsed.slot_offset(slot).map_err(|_| BakError::Crypto {
                detail: "decrypted TDE page slot array invalid (wrong key or corrupt page)",
            })?;
        }

        Ok(*out)
    }

    /// Decrypt a batch of TDE-encrypted 8 KiB pages into a contiguous `ByteBudget`-accounted
    /// buffer.
    ///
    /// # Errors
    /// Returns [`BakError::Core`] (`BudgetExceeded`), [`BakError::InvalidPage`], or
    /// [`BakError::Crypto`].
    pub fn decrypt_pages_budgeted(
        &self,
        encrypted_pages: &[&[u8]],
        budget: &ByteBudget,
    ) -> BakResult<(Vec<u8>, BudgetPermit)> {
        let total_bytes =
            encrypted_pages
                .len()
                .checked_mul(PAGE_SIZE)
                .ok_or(BakError::Overflow {
                    context: "tde_decrypt_batch_bytes",
                })?;
        let permit = budget
            .try_acquire(total_bytes)?
            .ok_or(CoreError::BudgetExceeded {
                requested: total_bytes,
                capacity: budget.capacity(),
            })?;

        let mut out = Vec::with_capacity(total_bytes);
        for &raw in encrypted_pages {
            let plain = self.decrypt_page(raw, None)?;
            out.extend_from_slice(&plain);
        }
        Ok((out, permit))
    }
}

/// Encrypt a synthetic 8 KiB SQL Server page in TDE format (leaving `[0..96]` in the clear and
/// encrypting `[96..8192]` with AES-256-CBC or AES-256-CTR).
///
/// # Errors
/// Returns [`BakError::InvalidPage`] or [`BakError::Crypto`].
#[cfg(any(test, feature = "test-support"))]
pub fn encrypt_tde_page(
    plain_page: &[u8],
    dek: &SecretBytes,
    mode: BackupCipherMode,
    iv_override: Option<&[u8; AES_BLOCK_LEN]>,
) -> BakResult<[u8; PAGE_SIZE]> {
    if plain_page.len() != PAGE_SIZE {
        return Err(BakError::InvalidPage {
            file_id: 0,
            page_id: 0,
            detail: "TDE page encryption requires exactly 8192 bytes",
        });
    }
    let hdr = parse_page_header(plain_page)?;
    let iv = iv_override
        .copied()
        .unwrap_or_else(|| derive_tde_page_iv(&hdr));
    let key_arr = extract_aes256_key(dek)?;

    let mut out = [0u8; PAGE_SIZE];
    out[0..PAGE_HEADER_SIZE].copy_from_slice(&plain_page[0..PAGE_HEADER_SIZE]);

    let pt_body = plain_page
        .get(PAGE_HEADER_SIZE..PAGE_SIZE)
        .ok_or(BakError::InvalidPage {
            file_id: hdr.file_id,
            page_id: hdr.page_id,
            detail: "plaintext page body out of bounds",
        })?;
    let ct_body = out
        .get_mut(PAGE_HEADER_SIZE..PAGE_SIZE)
        .ok_or(BakError::Overflow {
            context: "tde_ct_body",
        })?;

    match mode {
        BackupCipherMode::Aes256Cbc => {
            let encryptor = Aes256CbcEnc::new(&(*key_arr).into(), &iv.into());
            let enc_len = encryptor
                .encrypt_padded_b2b::<NoPadding>(pt_body, ct_body)
                .map_err(|_| BakError::Crypto {
                    detail: "TDE AES-256-CBC page body encryption failed",
                })?
                .len();
            if enc_len != TDE_PAGE_BODY_LEN {
                return Err(BakError::Crypto {
                    detail: "TDE AES-256-CBC encrypted page body length mismatch",
                });
            }
        }
        BackupCipherMode::Aes256Ctr => {
            let mut cipher = Aes256Ctr::new(&(*key_arr).into(), &iv.into());
            cipher
                .try_apply_keystream_b2b(pt_body, ct_body)
                .map_err(|_| BakError::Crypto {
                    detail: "TDE AES-256-CTR page body encryption failed",
                })?;
        }
    }

    Ok(out)
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::sync::Arc;

    use unbak_keys::{EnvelopeKeyProvider, FileKekProvider};

    use super::*;

    fn synthetic_data_page_with_checksum() -> [u8; PAGE_SIZE] {
        let mut raw = [0u8; PAGE_SIZE];
        raw[0] = 1; // header_version
        raw[1] = 1; // PageType::Data
        raw[22..24].copy_from_slice(&1u16.to_le_bytes()); // slot_count = 1
        raw[24..28].copy_from_slice(&500i32.to_le_bytes()); // m_objId
        raw[32..36].copy_from_slice(&42i32.to_le_bytes()); // m_pageId
        raw[36..38].copy_from_slice(&1i16.to_le_bytes()); // m_fileId
        raw[40..44].copy_from_slice(&7u32.to_le_bytes()); // lsn.vlf_seq
        raw[44..48].copy_from_slice(&128u32.to_le_bytes()); // lsn.block_offset
        raw[48..50].copy_from_slice(&3u16.to_le_bytes()); // lsn.slot_number
        raw[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&96u16.to_le_bytes()); // slot 0 @ 96
        // Primary record payload at offset 96.
        raw[96] = 0x10;
        raw[98..100].copy_from_slice(&8u16.to_le_bytes());
        raw[100..104].copy_from_slice(&123_456i32.to_le_bytes());
        raw[104..106].copy_from_slice(&1u16.to_le_bytes());
        let _ = stamp_page_checksum(&mut raw).expect("stamp checksum");
        raw
    }

    async fn build_envelope_provider(key_id: &str, key_bytes: &[u8]) -> EnvelopeKeyProvider {
        let kek = FileKekProvider::from_map(
            "kek-test-v1",
            BTreeMap::from([("kek-test-v1".to_owned(), vec![0x11u8; 32])]),
        )
        .expect("kek provider");
        let provider = EnvelopeKeyProvider::new(Arc::new(kek));
        let _ = provider
            .wrap_and_store(key_id, "mssql-bak-test", key_bytes)
            .await
            .expect("wrap key");
        provider
    }

    #[tokio::test]
    async fn roundtrips_aes256_cbc_and_ctr_backup_streams_via_key_provider() {
        let key_raw = [0x42u8; AES_256_KEY_LEN];
        let wrong_raw = [0x99u8; AES_256_KEY_LEN];
        let iv = [0x24u8; AES_BLOCK_LEN];
        let plaintext = b"TAPE synthetic MTF backup header stream payload with 55 bytes!";

        let provider = build_envelope_provider("bak-cert-key-1", &key_raw).await;
        let source = EncryptionKeySource::Certificate {
            key_id: "bak-cert-key-1".to_owned(),
        };
        let budget = ByteBudget::new(64 * 1024).expect("budget");

        for mode in [BackupCipherMode::Aes256Cbc, BackupCipherMode::Aes256Ctr] {
            let ct =
                encrypt_backup_stream(plaintext, &iv, &SecretBytes::new(key_raw.to_vec()), mode)
                    .expect("encrypt stream");
            assert_ne!(ct.as_slice(), plaintext);

            let dec = BackupStreamDecryptor::from_key_provider(&provider, &source, mode)
                .await
                .expect("build decryptor from KeyProvider");
            let (pt, permit) = dec
                .decrypt_stream(&ct, &iv, Some(&budget))
                .expect("decrypt stream");
            assert_eq!(pt.as_slice(), plaintext);
            assert!(permit.is_some());
            drop(permit);
            assert_eq!(budget.stats().in_use, 0);

            if mode == BackupCipherMode::Aes256Cbc {
                let wrong_dec = BackupStreamDecryptor::from_secret_bytes(
                    SecretBytes::new(wrong_raw.to_vec()),
                    mode,
                )
                .expect("wrong decryptor");
                assert!(matches!(
                    wrong_dec.decrypt_stream(&ct, &iv, None),
                    Err(BakError::Crypto { .. })
                ));
            }
        }
    }

    #[tokio::test]
    async fn roundtrips_tde_8k_page_decryption_and_rejects_wrong_key() {
        let dek_raw = [0x7Bu8; AES_256_KEY_LEN];
        let wrong_dek_raw = [0x33u8; AES_256_KEY_LEN];
        let plain_page = synthetic_data_page_with_checksum();

        let provider = build_envelope_provider("tde-dek-1", &dek_raw).await;
        let source = EncryptionKeySource::DatabaseEncryptionKey {
            key_id: "tde-dek-1".to_owned(),
        };
        let budget = ByteBudget::new(128 * 1024).expect("budget");

        for mode in [BackupCipherMode::Aes256Cbc, BackupCipherMode::Aes256Ctr] {
            let enc_page =
                encrypt_tde_page(&plain_page, &SecretBytes::new(dek_raw.to_vec()), mode, None)
                    .expect("encrypt tde page");

            // Header [0..96] stays in the clear; body [96..8192] is encrypted!
            assert_eq!(
                &enc_page[0..PAGE_HEADER_SIZE],
                &plain_page[0..PAGE_HEADER_SIZE]
            );
            assert_ne!(
                &enc_page[PAGE_HEADER_SIZE..],
                &plain_page[PAGE_HEADER_SIZE..]
            );

            let decryptor = TdePageDecryptor::from_key_provider(&provider, &source, mode)
                .await
                .expect("tde decryptor");
            let dec_page = decryptor
                .decrypt_page(&enc_page, None)
                .expect("decrypt tde");
            assert_eq!(dec_page, plain_page);

            let (batch_buf, permit) = decryptor
                .decrypt_pages_budgeted(&[&enc_page], &budget)
                .expect("budgeted batch decrypt");
            assert_eq!(batch_buf.as_slice(), plain_page.as_slice());
            assert_eq!(permit.bytes(), PAGE_SIZE);
            drop(permit);
            assert_eq!(budget.stats().in_use, 0);

            // Wrong key MUST fail closed (checksum + slot validation) for BOTH CBC and CTR!
            let wrong_dec =
                TdePageDecryptor::from_secret_bytes(SecretBytes::new(wrong_dek_raw.to_vec()), mode)
                    .expect("wrong tde decryptor");
            assert!(matches!(
                wrong_dec.decrypt_page(&enc_page, None),
                Err(BakError::Crypto { .. })
            ));
        }
    }

    #[tokio::test]
    async fn refuses_ekm_held_keys_upfront_and_never_leaks_key_material_in_debug_or_errors() {
        let canary_key: [u8; AES_256_KEY_LEN] = *b"CANARY_SECRET_KEY_MATERIAL_98765";
        let provider = build_envelope_provider("unused", &canary_key).await;

        let ekm = EncryptionKeySource::ExtensibleKeyManagement {
            provider_name: "AzureKeyVault_EKM".to_owned(),
        };

        let stream_err =
            BackupStreamDecryptor::from_key_provider(&provider, &ekm, BackupCipherMode::Aes256Cbc)
                .await
                .expect_err("EKM must be refused upfront");
        assert!(matches!(
            stream_err,
            BakError::UnsupportedFeature {
                detail: "EKM-held keys are unsupported"
            }
        ));
        assert!(
            stream_err
                .to_string()
                .contains("EKM-held keys are unsupported")
        );

        let tde_err =
            TdePageDecryptor::from_key_provider(&provider, &ekm, BackupCipherMode::Aes256Cbc)
                .await
                .expect_err("EKM must be refused upfront for TDE");
        assert!(matches!(
            tde_err,
            BakError::UnsupportedFeature {
                detail: "EKM-held keys are unsupported"
            }
        ));

        // Verify zero plaintext key material appears in Debug or error strings.
        let s_dec = BackupStreamDecryptor::from_secret_bytes(
            SecretBytes::new(canary_key.to_vec()),
            BackupCipherMode::Aes256Cbc,
        )
        .expect("stream dec");
        let t_dec = TdePageDecryptor::from_secret_bytes(
            SecretBytes::new(canary_key.to_vec()),
            BackupCipherMode::Aes256Cbc,
        )
        .expect("tde dec");

        let bad_len_err = BackupStreamDecryptor::from_secret_bytes(
            SecretBytes::new(b"CANARY_SHORT_KEY".to_vec()),
            BackupCipherMode::Aes256Cbc,
        )
        .expect_err("bad key len");

        for rendered in [
            format!("{s_dec:?}"),
            format!("{t_dec:?}"),
            format!("{bad_len_err}"),
            format!("{bad_len_err:?}"),
        ] {
            assert!(
                !rendered.contains("CANARY"),
                "key canary leaked into formatted string: {rendered}"
            );
            assert!(
                !rendered.contains("67, 65, 78"),
                "raw key bytes leaked into formatted string: {rendered}"
            );
        }
        assert!(format!("{s_dec:?}").contains("<redacted>"));
        assert!(format!("{t_dec:?}").contains("<redacted>"));
    }
}
