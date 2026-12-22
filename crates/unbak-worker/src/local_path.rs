//! Crate-internal local `file://` URI decoding, path normalization, and `--allowed-backup-dir`
//! confinement shared across schema discovery and connection probes.

use std::path::{Component, Path, PathBuf};

/// Expected filesystem target kind for a confined local path.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LocalPathTarget {
    /// Target must resolve inside `allowed_backup_dir` and must not be `allowed_backup_dir`
    /// itself. Callers opening `.bak` files follow up with `BakReader::open_path_nofollow`.
    File,
    /// Target must resolve inside `allowed_backup_dir` (including `allowed_backup_dir` itself)
    /// and exist as a directory.
    Directory,
}

/// Structured crate-internal errors returned during local URI parsing, normalization, and
/// `--allowed-backup-dir` confinement.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum LocalPathError {
    /// Worker was started without `--allowed-backup-dir`.
    AllowedDirNotConfigured,
    /// Configured `--allowed-backup-dir` could not be canonicalized or is not a directory.
    AllowedDirUnavailable,
    /// Input path or URI was empty after trimming.
    EmptyPath,
    /// Input or percent-decoded path contained NUL or ASCII control characters.
    ControlCharacters,
    /// Input started with `file:` without `//`.
    MalformedFileUri,
    /// Input used a non-`file` URI scheme (contains the lowercased scheme name).
    UnsupportedScheme(String),
    /// `file://` URI had an empty path component, query string (`?`), or fragment (`#`).
    InvalidFileUri,
    /// `file://` URI specified a non-localhost authority.
    NonLocalhostAuthority,
    /// `file://` URI contained a truncated or non-hex percent-escape sequence.
    MalformedPercentEncoding,
    /// Percent-decoded `file://` URI path was not valid UTF-8.
    InvalidUtf8,
    /// Decoded path contained a backslash (`\`).
    BackslashNotAllowed,
    /// Path contained a parent-directory traversal component (`..`).
    TraversalNotAllowed,
    /// Path contained a platform-specific prefix component.
    PrefixNotAllowed,
    /// Path had no normal path component (for example `.` or `/`).
    NoPathComponent,
    /// Target candidate path could not be canonicalized (missing, broken symlink, or permission error).
    CanonicalizeFailed,
    /// Canonicalized candidate path escaped `allowed_backup_dir`.
    EscapesAllowedDir,
    /// Canonicalized candidate path resolved to `allowed_backup_dir` itself when a file was expected.
    TargetIsRootDir,
    /// Canonicalized candidate path did not exist as a directory when a directory was expected.
    NotADirectory,
    /// Background blocking filesystem task failed to join.
    TaskJoin(String),
}

/// Percent-decode a `file://` URI path, rejecting malformed escapes, invalid UTF-8, NUL bytes,
/// and ASCII control characters.
fn percent_decode_uri_path(input: &str) -> Result<String, LocalPathError> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while let Some(&b) = bytes.get(i) {
        if b == b'%' {
            let (Some(&hi_byte), Some(&lo_byte)) = (bytes.get(i + 1), bytes.get(i + 2)) else {
                return Err(LocalPathError::MalformedPercentEncoding);
            };
            let hi = (hi_byte as char).to_digit(16);
            let lo = (lo_byte as char).to_digit(16);
            let (Some(h), Some(l)) = (hi, lo) else {
                return Err(LocalPathError::MalformedPercentEncoding);
            };
            let decoded = u8::try_from((h << 4) | l).unwrap_or(0);
            if decoded == 0 || decoded < 0x20 || decoded == 0x7f {
                return Err(LocalPathError::ControlCharacters);
            }
            out.push(decoded);
            i += 3;
        } else {
            if b == 0 || b < 0x20 || b == 0x7f {
                return Err(LocalPathError::ControlCharacters);
            }
            out.push(b);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| LocalPathError::InvalidUtf8)
}

/// Parse and normalize a local path or `file://` URI without touching the filesystem.
///
/// Rejects control characters, malformed `file:` URIs, non-`file` schemes, query strings,
/// fragments, non-localhost `file://` authorities, malformed percent-escapes, invalid UTF-8,
/// backslashes, `..` traversal components, platform prefixes, and empty component sets.
pub(crate) fn parse_normalized_local_path(raw: &str) -> Result<PathBuf, LocalPathError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(LocalPathError::EmptyPath);
    }
    if trimmed.bytes().any(|b| b == 0 || b < 0x20 || b == 0x7f) {
        return Err(LocalPathError::ControlCharacters);
    }

    if trimmed
        .as_bytes()
        .get(..5)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(b"file:"))
        && !trimmed
            .as_bytes()
            .get(5..)
            .is_some_and(|rest| rest.starts_with(b"//"))
    {
        return Err(LocalPathError::MalformedFileUri);
    }

    let decoded = if let Some(idx) = trimmed.find("://") {
        let scheme = trimmed
            .get(..idx)
            .ok_or(LocalPathError::MalformedFileUri)?
            .to_ascii_lowercase();
        if scheme != "file" {
            return Err(LocalPathError::UnsupportedScheme(scheme));
        }
        let rest = trimmed
            .get(idx + 3..)
            .ok_or(LocalPathError::InvalidFileUri)?
            .trim();
        if rest.is_empty() || rest.contains('?') || rest.contains('#') {
            return Err(LocalPathError::InvalidFileUri);
        }
        let stripped = if rest
            .as_bytes()
            .get(..10)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case(b"localhost/"))
        {
            rest.get(9..).ok_or(LocalPathError::InvalidFileUri)?
        } else if rest.starts_with('/') {
            rest
        } else {
            return Err(LocalPathError::NonLocalhostAuthority);
        };
        percent_decode_uri_path(stripped)?
    } else {
        trimmed.to_owned()
    };

    if decoded.contains('\\') {
        return Err(LocalPathError::BackslashNotAllowed);
    }

    let is_abs = decoded.starts_with('/');
    let mut normalized = PathBuf::new();
    if is_abs {
        normalized.push("/");
    }
    let mut has_normal = false;
    for comp in Path::new(&decoded).components() {
        match comp {
            Component::RootDir | Component::CurDir => {}
            Component::Normal(seg) => {
                has_normal = true;
                normalized.push(seg);
            }
            Component::ParentDir => return Err(LocalPathError::TraversalNotAllowed),
            Component::Prefix(_) => return Err(LocalPathError::PrefixNotAllowed),
        }
    }
    if !has_normal {
        return Err(LocalPathError::NoPathComponent);
    }
    Ok(normalized)
}

/// Parse, normalize, and canonically confine a local path or `file://` URI within
/// `allowed_backup_dir` on a blocking thread pool.
///
/// Fails closed with [`LocalPathError::AllowedDirNotConfigured`] when `allowed_backup_dir` is
/// `None`. Verifies that `allowed_backup_dir` exists as a directory, canonicalizes the resolved
/// candidate path, ensures it stays inside the canonical root, and enforces `target` semantics.
pub(crate) async fn confine_local_path(
    raw: &str,
    allowed_backup_dir: Option<&Path>,
    target: LocalPathTarget,
) -> Result<PathBuf, LocalPathError> {
    let Some(root) = allowed_backup_dir else {
        return Err(LocalPathError::AllowedDirNotConfigured);
    };
    let normalized = parse_normalized_local_path(raw)?;
    let root_owned = root.to_path_buf();
    tokio::task::spawn_blocking(move || -> Result<PathBuf, LocalPathError> {
        let canonical_root = std::fs::canonicalize(&root_owned)
            .map_err(|_| LocalPathError::AllowedDirUnavailable)?;
        let root_meta = std::fs::metadata(&canonical_root)
            .map_err(|_| LocalPathError::AllowedDirUnavailable)?;
        if !root_meta.is_dir() {
            return Err(LocalPathError::AllowedDirUnavailable);
        }

        let resolved = if normalized.is_absolute() {
            normalized
        } else {
            canonical_root.join(&normalized)
        };
        let canon =
            std::fs::canonicalize(&resolved).map_err(|_| LocalPathError::CanonicalizeFailed)?;
        if !canon.starts_with(&canonical_root) {
            return Err(LocalPathError::EscapesAllowedDir);
        }

        match target {
            LocalPathTarget::Directory => {
                let meta = std::fs::metadata(&canon).map_err(|_| LocalPathError::NotADirectory)?;
                if !meta.is_dir() {
                    return Err(LocalPathError::NotADirectory);
                }
            }
            LocalPathTarget::File => {
                if canon == canonical_root {
                    return Err(LocalPathError::TargetIsRootDir);
                }
            }
        }

        Ok(canon)
    })
    .await
    .map_err(|err| LocalPathError::TaskJoin(err.to_string()))?
}

#[cfg(test)]
mod tests {
    use uuid::Uuid;

    use super::*;

    #[test]
    fn parse_normalized_local_path_accepts_valid_relative_and_file_uris() {
        assert_eq!(
            parse_normalized_local_path("valid.bak"),
            Ok(PathBuf::from("valid.bak"))
        );
        assert_eq!(
            parse_normalized_local_path("nested/./dir/sample.bak"),
            Ok(PathBuf::from("nested/dir/sample.bak"))
        );
        assert_eq!(
            parse_normalized_local_path("file:///var/lib/unbak/my%20backup.bak"),
            Ok(PathBuf::from("/var/lib/unbak/my backup.bak"))
        );
        assert_eq!(
            parse_normalized_local_path("file:////var/lib/unbak/a.bak"),
            Ok(PathBuf::from("/var/lib/unbak/a.bak"))
        );
        assert_eq!(
            parse_normalized_local_path("file://localhost/var/lib/unbak/a.bak"),
            Ok(PathBuf::from("/var/lib/unbak/a.bak"))
        );
        assert_eq!(
            parse_normalized_local_path("FILE://LOCALHOST/var/lib/unbak/a.bak"),
            Ok(PathBuf::from("/var/lib/unbak/a.bak"))
        );
    }

    #[test]
    fn parse_normalized_local_path_rejects_non_localhost_authorities() {
        for uri in [
            "file://example.com/var/lib/unbak/a.bak",
            "file://127.0.0.1/var/lib/unbak/a.bak",
            "file://🔥🔥🔥/a.bak",
            "file://localhost",
        ] {
            assert_eq!(
                parse_normalized_local_path(uri),
                Err(LocalPathError::NonLocalhostAuthority),
                "expected NonLocalhostAuthority for {uri}"
            );
        }
    }

    #[test]
    fn parse_normalized_local_path_rejects_malformed_uris_and_percent_escapes() {
        assert_eq!(
            parse_normalized_local_path(""),
            Err(LocalPathError::EmptyPath)
        );
        assert_eq!(
            parse_normalized_local_path("   "),
            Err(LocalPathError::EmptyPath)
        );
        assert_eq!(
            parse_normalized_local_path("FILE:/etc/passwd"),
            Err(LocalPathError::MalformedFileUri)
        );
        assert_eq!(
            parse_normalized_local_path("s3://bucket/a.bak"),
            Err(LocalPathError::UnsupportedScheme("s3".to_owned()))
        );
        assert_eq!(
            parse_normalized_local_path("file:///a.bak?foo=bar"),
            Err(LocalPathError::InvalidFileUri)
        );
        assert_eq!(
            parse_normalized_local_path("file:///a.bak#frag"),
            Err(LocalPathError::InvalidFileUri)
        );
        assert_eq!(
            parse_normalized_local_path("file://"),
            Err(LocalPathError::InvalidFileUri)
        );
        assert_eq!(
            parse_normalized_local_path("file:///a%2"),
            Err(LocalPathError::MalformedPercentEncoding)
        );
        assert_eq!(
            parse_normalized_local_path("file:///a%ZZ.bak"),
            Err(LocalPathError::MalformedPercentEncoding)
        );
        assert_eq!(
            parse_normalized_local_path("file:///a%+1.bak"),
            Err(LocalPathError::MalformedPercentEncoding)
        );
        assert_eq!(
            parse_normalized_local_path("file:///%ff.bak"),
            Err(LocalPathError::InvalidUtf8)
        );
    }

    #[test]
    fn parse_normalized_local_path_rejects_control_bytes_backslashes_and_traversal() {
        assert_eq!(
            parse_normalized_local_path("valid.bak\0.txt"),
            Err(LocalPathError::ControlCharacters)
        );
        assert_eq!(
            parse_normalized_local_path("valid\n.bak"),
            Err(LocalPathError::ControlCharacters)
        );
        assert_eq!(
            parse_normalized_local_path("file:///a%00b.bak"),
            Err(LocalPathError::ControlCharacters)
        );
        assert_eq!(
            parse_normalized_local_path("file:///a%0ab.bak"),
            Err(LocalPathError::ControlCharacters)
        );
        assert_eq!(
            parse_normalized_local_path("file:///a%7fb.bak"),
            Err(LocalPathError::ControlCharacters)
        );
        assert_eq!(
            parse_normalized_local_path("dir\\file.bak"),
            Err(LocalPathError::BackslashNotAllowed)
        );
        assert_eq!(
            parse_normalized_local_path("file:///dir%5cfile.bak"),
            Err(LocalPathError::BackslashNotAllowed)
        );
        assert_eq!(
            parse_normalized_local_path("../outside/canary.txt"),
            Err(LocalPathError::TraversalNotAllowed)
        );
        assert_eq!(
            parse_normalized_local_path("file:///backups/%2e%2e/outside/canary.txt"),
            Err(LocalPathError::TraversalNotAllowed)
        );
        assert_eq!(
            parse_normalized_local_path("."),
            Err(LocalPathError::NoPathComponent)
        );
        assert_eq!(
            parse_normalized_local_path("file:///"),
            Err(LocalPathError::NoPathComponent)
        );
    }

    #[tokio::test]
    async fn confine_local_path_enforces_root_confinement_modes_and_symlink_escapes() {
        let base = std::env::temp_dir().join(format!("unbak-local-path-{}", Uuid::new_v4()));
        let backups = base.join("backups");
        let outside = base.join("outside");
        let warehouse = backups.join("warehouse");
        std::fs::create_dir_all(&warehouse).expect("mkdir backups/warehouse");
        std::fs::create_dir_all(&outside).expect("mkdir outside");

        let inside_file = backups.join("valid.bak");
        let outside_file = outside.join("canary.txt");
        std::fs::write(&inside_file, b"synthetic").expect("write inside");
        std::fs::write(&outside_file, b"canary").expect("write outside");

        let canonical_backups = std::fs::canonicalize(&backups).expect("canonicalize backups");
        let canonical_inside = std::fs::canonicalize(&inside_file).expect("canonicalize inside");
        let canonical_warehouse =
            std::fs::canonicalize(&warehouse).expect("canonicalize warehouse");

        // Fails closed when allowed_backup_dir is None.
        assert_eq!(
            confine_local_path("valid.bak", None, LocalPathTarget::File).await,
            Err(LocalPathError::AllowedDirNotConfigured)
        );

        // Fails when allowed_backup_dir does not exist or is a regular file.
        let missing_root = base.join("does-not-exist");
        assert_eq!(
            confine_local_path("valid.bak", Some(&missing_root), LocalPathTarget::File).await,
            Err(LocalPathError::AllowedDirUnavailable)
        );
        assert_eq!(
            confine_local_path("valid.bak", Some(&inside_file), LocalPathTarget::File).await,
            Err(LocalPathError::AllowedDirUnavailable)
        );

        // Relative path, file:///, and file://localhost/ succeed for File target.
        assert_eq!(
            confine_local_path("valid.bak", Some(&backups), LocalPathTarget::File).await,
            Ok(canonical_inside.clone())
        );
        let file_uri = format!("file://{}", inside_file.display());
        assert_eq!(
            confine_local_path(&file_uri, Some(&backups), LocalPathTarget::File).await,
            Ok(canonical_inside.clone())
        );
        let localhost_uri = format!("file://localhost{}", inside_file.display());
        assert_eq!(
            confine_local_path(&localhost_uri, Some(&backups), LocalPathTarget::File).await,
            Ok(canonical_inside)
        );

        // File mode rejects resolving to allowed_backup_dir itself.
        let root_uri = format!("file://{}", backups.display());
        assert_eq!(
            confine_local_path(&root_uri, Some(&backups), LocalPathTarget::File).await,
            Err(LocalPathError::TargetIsRootDir)
        );

        // Directory mode accepts allowed_backup_dir itself and subdirectories, but rejects regular files.
        assert_eq!(
            confine_local_path(&root_uri, Some(&backups), LocalPathTarget::Directory).await,
            Ok(canonical_backups)
        );
        assert_eq!(
            confine_local_path("warehouse", Some(&backups), LocalPathTarget::Directory).await,
            Ok(canonical_warehouse)
        );
        assert_eq!(
            confine_local_path("valid.bak", Some(&backups), LocalPathTarget::Directory).await,
            Err(LocalPathError::NotADirectory)
        );

        // Outside path, missing file, and non-localhost authority are rejected.
        assert_eq!(
            confine_local_path(
                &outside_file.display().to_string(),
                Some(&backups),
                LocalPathTarget::File
            )
            .await,
            Err(LocalPathError::EscapesAllowedDir)
        );
        assert_eq!(
            confine_local_path("missing.bak", Some(&backups), LocalPathTarget::File).await,
            Err(LocalPathError::CanonicalizeFailed)
        );
        assert_eq!(
            confine_local_path(
                "file://example.com/valid.bak",
                Some(&backups),
                LocalPathTarget::File
            )
            .await,
            Err(LocalPathError::NonLocalhostAuthority)
        );

        // Symlink inside backups/ pointing outside backups/ must be rejected.
        #[cfg(unix)]
        {
            let link_path = backups.join("escape.bak");
            std::os::unix::fs::symlink(&outside_file, &link_path).expect("create symlink");
            assert_eq!(
                confine_local_path("escape.bak", Some(&backups), LocalPathTarget::File).await,
                Err(LocalPathError::EscapesAllowedDir)
            );
        }

        let _ = std::fs::remove_dir_all(&base);
    }
}
