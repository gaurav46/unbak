//! P0 backup factory cache locator, SHA-256 manifest verification, and Docker `smoke_*` tests.
//!
//! Resolves cached `.bak` and manifest artifacts produced by `testdata/factory/generate.py`
//! under `$UNBAK_TESTDATA_CACHE/p0` or `$HOME/.cache/unbak-testdata/p0` with zero hardcoded
//! usernames or host-specific paths (ADR 0009).

use std::collections::BTreeMap;
use std::env;
use std::ffi::OsStr;
use std::fmt::Write as _;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Component, Path, PathBuf};

use serde::Deserialize;
use sha2::{Digest, Sha256};

use crate::error::{Result, TestkitError};

/// Environment variable overriding the backup factory cache root directory.
pub const UNBAK_TESTDATA_CACHE_ENV: &str = "UNBAK_TESTDATA_CACHE";

/// Supported `format_version` for `manifest.json`.
pub const MANIFEST_FORMAT_VERSION: u32 = 1;

/// Filename for the uncompressed P0 factory backup.
pub const P0_NONE_BAK_FILENAME: &str = "p0_none.bak";

/// Filename for the XPRESS-compressed P0 factory backup.
pub const P0_XPRESS_BAK_FILENAME: &str = "p0_xpress.bak";

/// Filename for the factory SHA-256 manifest.
pub const MANIFEST_FILENAME: &str = "manifest.json";

/// Filename for the SQL Server catalog/allocation diagnostics JSON.
pub const CATALOG_DIAGNOSTICS_FILENAME: &str = "catalog_diagnostics.json";

/// Resolve the P0 backup factory cache directory from environment variables.
///
/// Precedence:
/// 1. `$UNBAK_TESTDATA_CACHE/p0` when `UNBAK_TESTDATA_CACHE` is set and non-empty.
/// 2. `$HOME/.cache/unbak-testdata/p0` when `HOME` is set and non-empty.
///
/// # Errors
/// Returns [`TestkitError::InvalidConfig`] when neither `UNBAK_TESTDATA_CACHE` nor `HOME` is set.
pub fn factory_cache_dir() -> Result<PathBuf> {
    let cache_env = env::var_os(UNBAK_TESTDATA_CACHE_ENV);
    let home_env = env::var_os("HOME");
    factory_cache_dir_from_os(cache_env.as_deref(), home_env.as_deref())
}

/// Pure helper implementing [`factory_cache_dir`] precedence for deterministic offline testing.
///
/// # Errors
/// Returns [`TestkitError::InvalidConfig`] if neither `cache_env` nor `home_env` is non-empty.
pub fn factory_cache_dir_from_env(
    cache_env: Option<&str>,
    home_env: Option<&str>,
) -> Result<PathBuf> {
    factory_cache_dir_from_os(cache_env.map(OsStr::new), home_env.map(OsStr::new))
}

fn factory_cache_dir_from_os(
    cache_env: Option<&OsStr>,
    home_env: Option<&OsStr>,
) -> Result<PathBuf> {
    if let Some(base) = non_blank_os_path(cache_env) {
        return Ok(base.join("p0"));
    }
    if let Some(home) = non_blank_os_path(home_env) {
        return Ok(home.join(".cache").join("unbak-testdata").join("p0"));
    }
    Err(TestkitError::InvalidConfig {
        reason: "neither UNBAK_TESTDATA_CACHE nor HOME is set",
    })
}

fn non_blank_os_path(val: Option<&OsStr>) -> Option<PathBuf> {
    let raw = val?;
    match raw.to_str() {
        Some(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(PathBuf::from(trimmed))
            }
        }
        None if !raw.is_empty() => Some(PathBuf::from(raw)),
        None => None,
    }
}

/// Resolve the workspace path to `testdata/factory/generate.py`.
pub fn workspace_factory_script_path() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("testdata")
        .join("factory")
        .join("generate.py")
}

/// Size and SHA-256 digest entry recorded in `manifest.json`.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct ArtifactDigest {
    /// Artifact filename relative to the factory cache directory.
    pub filename: String,
    /// Expected file size in bytes.
    pub size_bytes: u64,
    /// Expected lowercase hex SHA-256 digest.
    pub sha256: String,
}

/// Parsed `manifest.json` emitted by `testdata/factory/generate.py`.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct FactoryManifest {
    /// Manifest format version (expected `1`).
    pub format_version: u32,
    /// Factory generator version tag (for example `"p0-v0"`).
    pub factory_version: String,
    /// Container image reference used during generation.
    pub image: String,
    /// Optional container image digest.
    pub image_digest: Option<String>,
    /// Number of planted canaries recorded by the factory.
    pub canary_count: usize,
    /// Map of artifact filename to size and SHA-256 digest.
    pub artifacts: BTreeMap<String, ArtifactDigest>,
}

/// Handle to a P0 backup factory cache directory.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FactoryCache {
    root: PathBuf,
}

impl FactoryCache {
    /// Construct a [`FactoryCache`] from an explicit directory path.
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    /// Construct a [`FactoryCache`] using [`factory_cache_dir`].
    ///
    /// # Errors
    /// Returns [`TestkitError::InvalidConfig`] if cache directory resolution fails.
    pub fn from_env() -> Result<Self> {
        Ok(Self::new(factory_cache_dir()?))
    }

    /// Root directory of this P0 factory cache.
    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Path to `p0_none.bak`.
    pub fn none_bak(&self) -> PathBuf {
        self.root.join(P0_NONE_BAK_FILENAME)
    }

    /// Path to `p0_xpress.bak`.
    pub fn xpress_bak(&self) -> PathBuf {
        self.root.join(P0_XPRESS_BAK_FILENAME)
    }

    /// Path to `manifest.json`.
    pub fn manifest_path(&self) -> PathBuf {
        self.root.join(MANIFEST_FILENAME)
    }

    /// Path to `catalog_diagnostics.json`.
    pub fn catalog_diagnostics_path(&self) -> PathBuf {
        self.root.join(CATALOG_DIAGNOSTICS_FILENAME)
    }

    /// Path to cached `p0_types_matrix.oracle.json`.
    pub fn types_matrix_oracle_path(&self) -> PathBuf {
        self.root.join("p0_types_matrix.oracle.json")
    }

    /// Path to cached `p0_synthetic_patients.oracle.json`.
    pub fn synthetic_patients_oracle_path(&self) -> PathBuf {
        self.root.join("p0_synthetic_patients.oracle.json")
    }

    /// Path to cached `canaries.json`.
    pub fn canaries_path(&self) -> PathBuf {
        self.root.join("canaries.json")
    }

    /// Return `true` if `manifest.json`, `p0_none.bak`, and `p0_xpress.bak` all exist on disk.
    pub fn is_populated(&self) -> bool {
        self.manifest_path().is_file() && self.none_bak().is_file() && self.xpress_bak().is_file()
    }

    /// Read `manifest.json` and verify the byte size and SHA-256 digest of every listed artifact.
    ///
    /// # Errors
    /// Returns [`TestkitError`] if `manifest.json` is missing/invalid, any artifact is missing or
    /// mismatched in size, or any SHA-256 digest fails to match.
    pub fn verify_manifest(&self) -> Result<FactoryManifest> {
        let manifest_path = self.manifest_path();
        let json = fs::read_to_string(&manifest_path).map_err(|source| TestkitError::Io {
            path: manifest_path.clone(),
            source,
        })?;
        let manifest: FactoryManifest =
            serde_json::from_str(&json).map_err(|source| TestkitError::Json {
                context: "factory manifest.json".to_owned(),
                source,
            })?;

        if manifest.format_version != MANIFEST_FORMAT_VERSION {
            return Err(TestkitError::UnsupportedFormatVersion {
                context: "factory manifest.json".to_owned(),
                expected: MANIFEST_FORMAT_VERSION,
                actual: manifest.format_version,
            });
        }

        if manifest.artifacts.is_empty() {
            return Err(TestkitError::InvalidFixture {
                context: "factory manifest.json".to_owned(),
                reason: "manifest lists zero artifacts".to_owned(),
            });
        }

        for (key, digest) in &manifest.artifacts {
            if key != &digest.filename || !is_safe_artifact_filename(&digest.filename) {
                return Err(TestkitError::InvalidFixture {
                    context: "factory manifest.json".to_owned(),
                    reason: format!("invalid artifact filename `{}`", digest.filename),
                });
            }

            let artifact_path = self.root.join(&digest.filename);
            let meta = fs::metadata(&artifact_path).map_err(|source| TestkitError::Io {
                path: artifact_path.clone(),
                source,
            })?;
            if meta.len() != digest.size_bytes {
                return Err(TestkitError::InvalidFixture {
                    context: format!("artifact `{}`", digest.filename),
                    reason: format!(
                        "size mismatch: expected {} bytes, actual {} bytes",
                        digest.size_bytes,
                        meta.len()
                    ),
                });
            }

            let actual_sha = sha256_file_hex(&artifact_path)?;
            if !actual_sha.eq_ignore_ascii_case(&digest.sha256) {
                return Err(TestkitError::ChecksumMismatch {
                    artifact: digest.filename.clone(),
                    expected: digest.sha256.clone(),
                    actual: actual_sha,
                });
            }
        }

        Ok(manifest)
    }
}

fn is_safe_artifact_filename(filename: &str) -> bool {
    if filename.is_empty() || filename.contains('\\') {
        return false;
    }
    let mut components = Path::new(filename).components();
    matches!(
        (components.next(), components.next()),
        (Some(Component::Normal(_)), None)
    )
}

fn sha256_file_hex(path: &Path) -> Result<String> {
    let mut file = File::open(path).map_err(|source| TestkitError::Io {
        path: path.to_path_buf(),
        source,
    })?;
    let mut hasher = Sha256::new();
    let mut buf = [0_u8; 64 * 1024];
    loop {
        let read_n = file.read(&mut buf).map_err(|source| TestkitError::Io {
            path: path.to_path_buf(),
            source,
        })?;
        if read_n == 0 {
            break;
        }
        hasher.update(&buf[..read_n]);
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest {
        let _ = write!(hex, "{byte:02x}");
    }
    Ok(hex)
}

#[cfg(test)]
mod tests {
    use std::process::Command;

    use super::*;
    use crate::diff::compare_batches;
    use crate::oracle::{load_oracle_file, load_p0_synthetic_patients, load_p0_types_matrix};

    #[test]
    fn factory_cache_dir_prefers_env_override_then_home_cache() {
        let from_override =
            factory_cache_dir_from_env(Some("/var/cache/custom-unbak"), Some("/home/tester"))
                .expect("override");
        assert_eq!(from_override, PathBuf::from("/var/cache/custom-unbak/p0"));

        let from_home =
            factory_cache_dir_from_env(None, Some("/home/tester")).expect("home fallback");
        assert_eq!(
            from_home,
            PathBuf::from("/home/tester/.cache/unbak-testdata/p0")
        );

        let from_empty_override =
            factory_cache_dir_from_env(Some("   "), Some("/home/tester")).expect("empty override");
        assert_eq!(
            from_empty_override,
            PathBuf::from("/home/tester/.cache/unbak-testdata/p0")
        );

        let missing = factory_cache_dir_from_env(None, None);
        assert!(matches!(missing, Err(TestkitError::InvalidConfig { .. })));
    }

    #[test]
    fn verify_manifest_checks_file_sizes_and_sha256_digests() {
        let unique = format!("unbak-testkit-manifest-test-{}", std::process::id());
        let dir = env::temp_dir().join(unique);
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp dir");

        let sample_path = dir.join("sample.bin");
        fs::write(&sample_path, b"synthetic-backup-bytes").expect("write sample");
        let sha = sha256_file_hex(&sample_path).expect("hash sample");

        let manifest_json = format!(
            r#"{{
              "format_version": 1,
              "factory_version": "p0-v0",
              "image": "mcr.microsoft.com/mssql/server:2022-latest",
              "image_digest": null,
              "canary_count": 25,
              "artifacts": {{
                "sample.bin": {{
                  "filename": "sample.bin",
                  "size_bytes": 22,
                  "sha256": "{sha}"
                }}
              }}
            }}"#
        );
        fs::write(dir.join(MANIFEST_FILENAME), manifest_json).expect("write manifest");

        let cache = FactoryCache::new(&dir);
        let verified = cache.verify_manifest().expect("valid manifest must verify");
        assert_eq!(verified.canary_count, 25);

        // Corrupt a single byte and verify checksum rejection.
        fs::write(&sample_path, b"synthetic-backup-byteX").expect("corrupt sample");
        let err = cache
            .verify_manifest()
            .expect_err("corrupted artifact must fail SHA-256 check");
        assert!(matches!(err, TestkitError::ChecksumMismatch { .. }));

        // Reject traversal, absolute paths, and backslash paths in manifest filenames.
        assert!(is_safe_artifact_filename("p0_none.bak"));
        assert!(!is_safe_artifact_filename(""));
        assert!(!is_safe_artifact_filename("."));
        assert!(!is_safe_artifact_filename(".."));
        assert!(!is_safe_artifact_filename("../evil.bak"));
        assert!(!is_safe_artifact_filename("sub/evil.bak"));
        assert!(!is_safe_artifact_filename("/etc/passwd"));
        assert!(!is_safe_artifact_filename(r"sub\evil.bak"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn factory_cache_accessors_from_env_and_manifest_validation_errors() {
        // Resolve cache dir & script path from active environment.
        let env_dir = factory_cache_dir().expect("env or home cache dir");
        assert!(env_dir.ends_with("p0"));
        let env_cache = FactoryCache::from_env().expect("from_env");
        assert_eq!(env_cache.root(), env_dir.as_path());
        assert!(workspace_factory_script_path().ends_with("generate.py"));

        // Exercise non_blank_os_path with empty OsStr and (on Unix) non-UTF-8 OsStr.
        assert!(non_blank_os_path(Some(OsStr::new(""))).is_none());
        #[cfg(unix)]
        {
            use std::os::unix::ffi::OsStrExt;
            let non_utf8 = OsStr::from_bytes(b"\xff\xfe");
            assert!(non_blank_os_path(Some(non_utf8)).is_some());
        }

        let dir = env::temp_dir().join(format!("unbak-testkit-fac-err-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("mkdir");
        let cache = FactoryCache::new(&dir);

        assert_eq!(cache.root(), dir.as_path());
        assert!(cache.none_bak().ends_with(P0_NONE_BAK_FILENAME));
        assert!(cache.xpress_bak().ends_with(P0_XPRESS_BAK_FILENAME));
        assert!(
            cache
                .catalog_diagnostics_path()
                .ends_with(CATALOG_DIAGNOSTICS_FILENAME)
        );
        assert!(
            cache
                .types_matrix_oracle_path()
                .ends_with("p0_types_matrix.oracle.json")
        );
        assert!(
            cache
                .synthetic_patients_oracle_path()
                .ends_with("p0_synthetic_patients.oracle.json")
        );
        assert!(cache.canaries_path().ends_with("canaries.json"));
        assert!(!cache.is_populated());

        // Missing manifest -> Io error.
        assert!(matches!(
            cache.verify_manifest(),
            Err(TestkitError::Io { .. })
        ));

        // Invalid JSON -> Json error.
        fs::write(cache.manifest_path(), "{bad json").expect("write");
        assert!(matches!(
            cache.verify_manifest(),
            Err(TestkitError::Json { .. })
        ));

        // Unsupported format_version.
        fs::write(
            cache.manifest_path(),
            r#"{"format_version":99,"factory_version":"p0","image":"x","image_digest":null,"canary_count":0,"artifacts":{}}"#,
        )
        .expect("write");
        assert!(matches!(
            cache.verify_manifest(),
            Err(TestkitError::UnsupportedFormatVersion { .. })
        ));

        // Empty artifacts map -> InvalidFixture.
        fs::write(
            cache.manifest_path(),
            r#"{"format_version":1,"factory_version":"p0","image":"x","image_digest":null,"canary_count":0,"artifacts":{}}"#,
        )
        .expect("write");
        assert!(matches!(
            cache.verify_manifest(),
            Err(TestkitError::InvalidFixture { .. })
        ));

        // Unsafe / mismatched artifact filename -> InvalidFixture.
        fs::write(
            cache.manifest_path(),
            r#"{"format_version":1,"factory_version":"p0","image":"x","image_digest":null,"canary_count":0,"artifacts":{"../evil.bak":{"filename":"../evil.bak","size_bytes":1,"sha256":"00"}}}"#,
        )
        .expect("write");
        assert!(matches!(
            cache.verify_manifest(),
            Err(TestkitError::InvalidFixture { .. })
        ));

        // Missing artifact file -> Io error.
        fs::write(
            cache.manifest_path(),
            r#"{"format_version":1,"factory_version":"p0","image":"x","image_digest":null,"canary_count":0,"artifacts":{"missing.bak":{"filename":"missing.bak","size_bytes":1,"sha256":"00"}}}"#,
        )
        .expect("write");
        assert!(matches!(
            cache.verify_manifest(),
            Err(TestkitError::Io { .. })
        ));

        // Size mismatch -> InvalidFixture.
        fs::write(cache.none_bak(), b"short").expect("write none");
        fs::write(cache.xpress_bak(), b"short").expect("write xpress");
        assert!(cache.is_populated());
        fs::write(
            cache.manifest_path(),
            r#"{"format_version":1,"factory_version":"p0","image":"x","image_digest":null,"canary_count":0,"artifacts":{"p0_none.bak":{"filename":"p0_none.bak","size_bytes":999,"sha256":"00"}}}"#,
        )
        .expect("write");
        assert!(matches!(
            cache.verify_manifest(),
            Err(TestkitError::InvalidFixture { .. })
        ));

        // sha256_file_hex on missing path returns Io error.
        assert!(matches!(
            sha256_file_hex(&dir.join("does-not-exist.bin")),
            Err(TestkitError::Io { .. })
        ));

        let _ = fs::remove_dir_all(&dir);
    }

    /// Docker integration smoke test: verifies the P0 factory cache exists and passes SHA-256
    /// manifest verification, invoking `testdata/factory/generate.py` if the cache is absent.
    #[test]
    #[ignore = "requires cached P0 .bak artifacts or Docker to run testdata/factory/generate.py"]
    fn smoke_factory_cache_present_or_generate() {
        let cache = FactoryCache::from_env().expect("resolve P0 factory cache dir");
        if !cache.is_populated() {
            let script = workspace_factory_script_path();
            let status = Command::new("python3")
                .arg(&script)
                .arg("--out")
                .arg(cache.root())
                .status()
                .expect("launch testdata/factory/generate.py");
            assert!(
                status.success(),
                "testdata/factory/generate.py failed with status {status}"
            );
        }

        let manifest = cache.verify_manifest().expect("verify factory manifest");
        assert_eq!(manifest.canary_count, 25);
        assert!(cache.none_bak().is_file());
        assert!(cache.xpress_bak().is_file());

        let committed_matrix = load_p0_types_matrix().expect("committed matrix oracle");
        let cached_matrix =
            load_oracle_file(cache.types_matrix_oracle_path()).expect("cached matrix oracle");
        compare_batches(committed_matrix.batch(), cached_matrix.batch())
            .expect("cached p0_types_matrix oracle must match committed oracle byte-exact");

        let committed_patients = load_p0_synthetic_patients().expect("committed patients oracle");
        let cached_patients = load_oracle_file(cache.synthetic_patients_oracle_path())
            .expect("cached patients oracle");
        compare_batches(committed_patients.batch(), cached_patients.batch())
            .expect("cached p0_synthetic_patients oracle must match committed oracle byte-exact");
    }
}
