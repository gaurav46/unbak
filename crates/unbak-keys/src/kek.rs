//! Key-encryption key (KEK) material, [`KekProvider`] trait, and [`FileKekProvider`].

use std::collections::BTreeMap;
use std::env;
use std::fmt;
use std::fs::{File, Metadata};
use std::io::Read;
use std::path::Path;

use async_trait::async_trait;
use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD, URL_SAFE, URL_SAFE_NO_PAD};
use serde::Deserialize;
use subtle::ConstantTimeEq;
use unbak_core::SecretBytes;
use zeroize::{Zeroize, Zeroizing};

use crate::error::{KeyError, Result};

/// Required byte length for AES-256 KEKs.
pub const KEK_LEN: usize = 32;

/// Maximum permitted byte size of a KEK file read by [`FileKekProvider`] (1 MiB).
pub const MAX_KEK_FILE_BYTES: u64 = 1024 * 1024;

/// Default environment variable pointing to the mounted KEK secret file (ADR 0008).
pub const UNBAK_KEK_FILE_ENV: &str = "UNBAK_KEK_FILE";

/// Default KEK identifier used when a KEK file contains only a single unnamed key.
pub const DEFAULT_KEK_ID: &str = "default";

/// Redacted, zeroizing 256-bit key-encryption key buffer.
///
/// Backed by [`SecretBytes`] (`Zeroizing<Box<[u8]>>`) so the key bytes never reallocate and are
/// wiped on drop. `Debug` and `Display` unconditionally render `<redacted>`.
pub struct KekMaterial(SecretBytes);

impl KekMaterial {
    /// Validate and wrap a 32-byte KEK.
    ///
    /// # Errors
    /// Returns [`KeyError::InvalidKekLength`] if `bytes.len() != 32`.
    pub fn from_bytes(kek_id: &str, bytes: impl Into<Vec<u8>>) -> Result<Self> {
        let mut raw = bytes.into();
        if raw.len() != KEK_LEN {
            let actual = raw.len();
            raw.zeroize();
            return Err(KeyError::InvalidKekLength {
                kek_id: kek_id.to_owned(),
                actual,
            });
        }
        Ok(Self(SecretBytes::new(raw)))
    }

    /// Borrow the raw 32-byte KEK slice.
    #[must_use]
    pub fn expose_secret(&self) -> &[u8] {
        self.0.expose_secret()
    }

    /// Constant-time comparison against another [`KekMaterial`].
    #[must_use]
    pub fn ct_eq(&self, other: &Self) -> bool {
        bool::from(self.expose_secret().ct_eq(other.expose_secret()))
    }
}

impl fmt::Debug for KekMaterial {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("<redacted>")
    }
}

impl fmt::Display for KekMaterial {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("<redacted>")
    }
}

/// Asynchronous provider of master key-encryption keys (KEKs) used to wrap/unwrap DEKs (ADR 0008).
///
/// Future cloud KMS / Vault integrations implement this same trait without changing
/// [`crate::EnvelopeCipher`] or metadata DB storage.
#[async_trait]
pub trait KekProvider: Send + Sync {
    /// Return the identifier of the currently active KEK for wrapping new or rotated DEKs.
    async fn active_kek_id(&self) -> Result<String>;

    /// Retrieve the 256-bit KEK material for `kek_id`.
    ///
    /// # Errors
    /// Returns [`KeyError::KekNotFound`] when `kek_id` is unknown.
    async fn get_kek(&self, kek_id: &str) -> Result<KekMaterial>;
}

/// File-backed [`KekProvider`] reading 256-bit KEKs from `UNBAK_KEK_FILE` or an explicit path.
///
/// Supports three file layouts (auto-detected):
/// 1. **Raw 32-byte binary key** (any file whose exact length is 32 bytes, registered under
///    [`DEFAULT_KEK_ID`]).
/// 2. **JSON keyring** (recommended for rotation):
///    ```json
///    {
///      "active_kek_id": "kek-2026-02",
///      "keys": {
///        "kek-2026-01": "<base64 or hex 32 bytes>",
///        "kek-2026-02": "<base64 or hex 32 bytes>"
///      }
///    }
///    ```
/// 3. **Line-delimited `kek_id=<hex-or-base64>`** (comments starting with `#` ignored; optional
///    `active=<kek_id>` directive; otherwise the first key line is active) or a single hex/base64
///    encoded 32-byte key line.
pub struct FileKekProvider {
    active_kek_id: String,
    keys: BTreeMap<String, SecretBytes>,
}

impl fmt::Debug for FileKekProvider {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("FileKekProvider")
            .field("active_kek_id", &self.active_kek_id)
            .field("kek_count", &self.keys.len())
            .finish()
    }
}

#[derive(Deserialize)]
struct JsonKeyring {
    active_kek_id: String,
    keys: BTreeMap<String, String>,
}

impl Drop for JsonKeyring {
    fn drop(&mut self) {
        for value in self.keys.values_mut() {
            value.zeroize();
        }
    }
}

impl FileKekProvider {
    /// Load KEKs from the path specified in `UNBAK_KEK_FILE` with strict Unix permission checks
    /// enabled.
    ///
    /// # Errors
    /// Returns [`KeyError::MissingEnvVar`], [`KeyError::InsecurePermissions`],
    /// [`KeyError::InvalidKeyFile`], or [`KeyError::Io`].
    pub fn from_env() -> Result<Self> {
        // ADR 0008 designates `UNBAK_KEK_FILE` as the mounted secret file path (never the raw key).
        #[expect(clippy::disallowed_methods)]
        let path = env::var(UNBAK_KEK_FILE_ENV).map_err(|_| KeyError::MissingEnvVar {
            var: UNBAK_KEK_FILE_ENV,
        })?;
        if path.trim().is_empty() {
            return Err(KeyError::MissingEnvVar {
                var: UNBAK_KEK_FILE_ENV,
            });
        }
        Self::from_path(Path::new(&path), true)
    }

    /// Load KEKs from `path` using file-descriptor-based metadata validation.
    ///
    /// - Rejects non-regular files (directories, FIFOs, devices).
    /// - Caps reads at [`MAX_KEK_FILE_BYTES`] (1 MiB).
    /// - When `strict_permissions` is `true` on Unix, rejects world-accessible or group-writable
    ///   files (`mode & 0o027 != 0`).
    ///
    /// # Errors
    /// Returns [`KeyError::InsecurePermissions`], [`KeyError::InvalidKeyFile`],
    /// [`KeyError::InvalidKekLength`], or [`KeyError::Io`].
    pub fn from_path(path: impl AsRef<Path>, strict_permissions: bool) -> Result<Self> {
        let path_ref = path.as_ref();
        let path_display = path_ref.display().to_string();

        let file = File::open(path_ref).map_err(|source| KeyError::Io {
            context: "opening KEK file",
            source,
        })?;
        let meta = file.metadata().map_err(|source| KeyError::Io {
            context: "checking KEK file descriptor metadata",
            source,
        })?;
        if !meta.is_file() {
            return Err(KeyError::InvalidKeyFile {
                path: path_display,
                reason: "KEK path is not a regular file".to_owned(),
            });
        }
        if strict_permissions {
            check_fd_permissions(&meta, &path_display)?;
        }

        let mut raw = Zeroizing::new(Vec::new());
        let read_limit = MAX_KEK_FILE_BYTES.saturating_add(1);
        file.take(read_limit)
            .read_to_end(&mut raw)
            .map_err(|source| KeyError::Io {
                context: "reading KEK file",
                source,
            })?;
        if u64::try_from(raw.len()).unwrap_or(u64::MAX) > MAX_KEK_FILE_BYTES {
            return Err(KeyError::InvalidKeyFile {
                path: path_display,
                reason: format!("KEK file exceeds maximum size ({MAX_KEK_FILE_BYTES} bytes)"),
            });
        }

        Self::parse_bytes(&mut raw, &path_display)
    }

    /// Construct an in-memory [`FileKekProvider`] directly from a map of `kek_id -> 32-byte key`.
    ///
    /// All input key buffers are moved into zeroizing containers so no transient copies remain
    /// unzeroized even on error paths.
    ///
    /// # Errors
    /// Returns [`KeyError::NoActiveKek`], [`KeyError::KekNotFound`], or
    /// [`KeyError::InvalidKekLength`].
    pub fn from_map(
        active_kek_id: impl Into<String>,
        entries: BTreeMap<String, Vec<u8>>,
    ) -> Result<Self> {
        // Wrap all incoming Vec<u8> buffers immediately so every buffer is zeroized on any early return.
        let mut guarded: Vec<(String, Zeroizing<Vec<u8>>)> = entries
            .into_iter()
            .map(|(id, buf)| (id, Zeroizing::new(buf)))
            .collect();

        let active = active_kek_id.into();
        if active.is_empty() || guarded.is_empty() {
            return Err(KeyError::NoActiveKek);
        }
        let mut keys = BTreeMap::new();
        for (id, raw) in &mut guarded {
            if id.is_empty() {
                return Err(KeyError::InvalidMetadata {
                    reason: "kek_id must be non-empty",
                });
            }
            let mat = KekMaterial::from_bytes(id, std::mem::take(&mut **raw))?;
            keys.insert(std::mem::take(id), mat.0);
        }
        if !keys.contains_key(&active) {
            return Err(KeyError::KekNotFound { kek_id: active });
        }
        Ok(Self {
            active_kek_id: active,
            keys,
        })
    }

    /// Return the configured active KEK identifier.
    #[must_use]
    pub fn active_id(&self) -> &str {
        &self.active_kek_id
    }

    /// Return the number of loaded KEKs.
    #[must_use]
    pub fn len(&self) -> usize {
        self.keys.len()
    }

    /// Returns `true` if no KEKs are loaded.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.keys.is_empty()
    }

    fn parse_bytes(raw: &mut Zeroizing<Vec<u8>>, path_display: &str) -> Result<Self> {
        if raw.is_empty() {
            return Err(KeyError::InvalidKeyFile {
                path: path_display.to_owned(),
                reason: "file is empty".to_owned(),
            });
        }

        // Exact 32-byte file is unconditionally treated as a raw binary 256-bit KEK so arbitrary
        // random bytes (which may happen to start with `{` or contain `=`) are never misparsed.
        if raw.len() == KEK_LEN {
            let mut map = BTreeMap::new();
            map.insert(
                DEFAULT_KEK_ID.to_owned(),
                SecretBytes::new(std::mem::take(&mut **raw)),
            );
            return Ok(Self {
                active_kek_id: DEFAULT_KEK_ID.to_owned(),
                keys: map,
            });
        }

        let text = Zeroizing::new(
            std::str::from_utf8(raw)
                .map_err(|_| KeyError::InvalidKeyFile {
                    path: path_display.to_owned(),
                    reason: "file is neither 32 raw bytes nor valid UTF-8".to_owned(),
                })?
                .to_owned(),
        );
        let trimmed = text.trim();

        if trimmed.starts_with('{') {
            return Self::parse_json(trimmed, path_display);
        }

        if trimmed.contains('=') && !looks_like_single_base64(trimmed) {
            return Self::parse_kv_lines(trimmed, path_display);
        }

        let decoded = decode_key_material(trimmed, DEFAULT_KEK_ID, path_display)?;
        let mut map = BTreeMap::new();
        map.insert(DEFAULT_KEK_ID.to_owned(), decoded.0);
        Ok(Self {
            active_kek_id: DEFAULT_KEK_ID.to_owned(),
            keys: map,
        })
    }

    fn parse_json(trimmed: &str, path_display: &str) -> Result<Self> {
        let mut doc: JsonKeyring =
            serde_json::from_str(trimmed).map_err(|_| KeyError::InvalidKeyFile {
                path: path_display.to_owned(),
                reason: "malformed JSON keyring structure".to_owned(),
            })?;
        if doc.keys.is_empty() || doc.active_kek_id.is_empty() {
            return Err(KeyError::NoActiveKek);
        }
        let mut map = BTreeMap::new();
        for (id, encoded) in &mut doc.keys {
            if id.is_empty() {
                return Err(KeyError::InvalidKeyFile {
                    path: path_display.to_owned(),
                    reason: "empty kek_id in JSON keyring".to_owned(),
                });
            }
            let mat = decode_key_material(encoded.trim(), id, path_display)?;
            encoded.zeroize();
            map.insert(id.clone(), mat.0);
        }
        if !map.contains_key(&doc.active_kek_id) {
            return Err(KeyError::KekNotFound {
                kek_id: doc.active_kek_id.clone(),
            });
        }
        Ok(Self {
            active_kek_id: doc.active_kek_id.clone(),
            keys: map,
        })
    }

    fn parse_kv_lines(trimmed: &str, path_display: &str) -> Result<Self> {
        let mut active: Option<String> = None;
        let mut first_id: Option<String> = None;
        let mut map = BTreeMap::new();

        for line in trimmed.lines() {
            let line = line.trim();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            let (lhs, rhs) = line
                .split_once('=')
                .ok_or_else(|| KeyError::InvalidKeyFile {
                    path: path_display.to_owned(),
                    reason: "expected `kek_id=<key>` line format".to_owned(),
                })?;
            let id = lhs.trim();
            let val = rhs.trim();
            if id == "active" {
                active = Some(val.to_owned());
                continue;
            }
            if id.is_empty() {
                return Err(KeyError::InvalidKeyFile {
                    path: path_display.to_owned(),
                    reason: "empty kek_id on key line".to_owned(),
                });
            }
            if first_id.is_none() {
                first_id = Some(id.to_owned());
            }
            let mat = decode_key_material(val, id, path_display)?;
            map.insert(id.to_owned(), mat.0);
        }

        let active_kek_id = active.or(first_id).ok_or(KeyError::NoActiveKek)?;
        if !map.contains_key(&active_kek_id) {
            return Err(KeyError::KekNotFound {
                kek_id: active_kek_id,
            });
        }
        Ok(Self {
            active_kek_id,
            keys: map,
        })
    }
}

#[async_trait]
impl KekProvider for FileKekProvider {
    async fn active_kek_id(&self) -> Result<String> {
        Ok(self.active_kek_id.clone())
    }

    async fn get_kek(&self, kek_id: &str) -> Result<KekMaterial> {
        let stored = self.keys.get(kek_id).ok_or_else(|| KeyError::KekNotFound {
            kek_id: kek_id.to_owned(),
        })?;
        KekMaterial::from_bytes(kek_id, stored.expose_secret().to_vec())
    }
}

fn looks_like_single_base64(s: &str) -> bool {
    // Standard base64 for 32 bytes is 44 chars ending in `=`, with no whitespace or newlines.
    !s.contains('\n')
        && !s.contains('\r')
        && s.len() == 44
        && s.ends_with('=')
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '/' | '-' | '_' | '='))
}

fn decode_key_material(encoded: &str, kek_id: &str, path_display: &str) -> Result<KekMaterial> {
    // 64-character hex string -> 32 bytes.
    if encoded.len() == KEK_LEN * 2 && encoded.bytes().all(|b| b.is_ascii_hexdigit()) {
        let mut bytes = Zeroizing::new(Vec::with_capacity(KEK_LEN));
        let (pairs, _) = encoded.as_bytes().as_chunks::<2>();
        for chunk in pairs {
            let hi = hex_nibble(chunk[0]);
            let lo = hex_nibble(chunk[1]);
            bytes.push((hi << 4) | lo);
        }
        return KekMaterial::from_bytes(kek_id, std::mem::take(&mut *bytes));
    }

    // Try standard and URL-safe base64 (with and without padding).
    for engine in [&STANDARD, &STANDARD_NO_PAD, &URL_SAFE, &URL_SAFE_NO_PAD] {
        if let Ok(decoded) = engine.decode(encoded) {
            let mut decoded = Zeroizing::new(decoded);
            return KekMaterial::from_bytes(kek_id, std::mem::take(&mut *decoded));
        }
    }

    Err(KeyError::InvalidKeyFile {
        path: path_display.to_owned(),
        reason: format!("unable to decode 32-byte hex or base64 material for KEK `{kek_id}`"),
    })
}

fn hex_nibble(byte: u8) -> u8 {
    match byte {
        b'0'..=b'9' => byte - b'0',
        b'a'..=b'f' => byte - b'a' + 10,
        b'A'..=b'F' => byte - b'A' + 10,
        _ => 0,
    }
}

#[cfg(unix)]
fn check_fd_permissions(meta: &Metadata, path_display: &str) -> Result<()> {
    use std::os::unix::fs::PermissionsExt;

    let mode = meta.permissions().mode() & 0o7777;
    if (mode & 0o027) != 0 {
        return Err(KeyError::InsecurePermissions {
            path: path_display.to_owned(),
            mode,
        });
    }
    Ok(())
}

#[cfg(not(unix))]
fn check_fd_permissions(_meta: &Metadata, _path_display: &str) -> Result<()> {
    Ok(())
}
