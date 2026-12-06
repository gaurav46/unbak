//! Identifiers: runs, tables and partitions.

use std::fmt;

use sha2::{Digest, Sha256};

use crate::error::{Error, Result};

/// Longest accepted [`RunId`], in bytes.
const MAX_RUN_ID_LEN: usize = 128;

/// Identifies one run (one plan, many partitions, one commit). Assigned by the control plane.
///
/// Restricted to ASCII letters, digits, `-`, `_` and `.` (1..=128 bytes) so that it is safe in
/// file names, dedup tokens and logs.
///
/// ```
/// use unbak_core::RunId;
///
/// assert!(RunId::new("run-2026-12-06.1").is_ok());
/// assert!(RunId::new("../etc").is_err());
/// ```
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct RunId(String);

impl RunId {
    /// Validates and wraps a run id.
    ///
    /// # Errors
    /// [`Error::InvalidInput`] if the id is empty, too long or has other characters.
    pub fn new(id: impl Into<String>) -> Result<Self> {
        let id = id.into();
        let valid_chars = id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'));
        if id.is_empty() || id.len() > MAX_RUN_ID_LEN || !valid_chars || id.starts_with('.') {
            return Err(Error::invalid_input(
                "run id",
                "must be 1..=128 characters of [A-Za-z0-9._-], not starting with '.'",
            ));
        }
        Ok(Self(id))
    }

    /// The id as text.
    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for RunId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// A schema-qualified table name. Identifiers are metadata and may be logged.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct TableRef {
    /// Schema (namespace), for example `dbo`.
    pub schema: String,
    /// Table name.
    pub name: String,
}

impl TableRef {
    /// Builds a table reference.
    #[must_use]
    pub fn new(schema: impl Into<String>, name: impl Into<String>) -> Self {
        Self {
            schema: schema.into(),
            name: name.into(),
        }
    }
}

impl fmt::Display for TableRef {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}.{}", self.schema, self.name)
    }
}

/// Domain separator for [`PartitionId`] hashing. Bump the suffix only with an ADR: it changes
/// every partition id, and with them sink file names and dedup tokens.
const PARTITION_ID_DOMAIN: &[u8] = b"unbak.partition.v0";

/// A deterministic partition id: SHA-256 over the source kind, the table (if any) and the
/// source's partition descriptor.
///
/// It depends **only on data** (ADR 0010), never on time, randomness or the worker, so a
/// re-leased partition gets the same id and the sink rewrites the same blocks and files.
#[derive(Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct PartitionId([u8; 32]);

impl PartitionId {
    /// Derives the id. Every field is length-prefixed so different inputs never collide by
    /// concatenation.
    #[must_use]
    pub fn derive(source_kind: &str, table: Option<&TableRef>, descriptor: &[u8]) -> Self {
        fn field(hasher: &mut Sha256, bytes: &[u8]) {
            let len = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
            hasher.update(len.to_le_bytes());
            hasher.update(bytes);
        }
        let mut hasher = Sha256::new();
        field(&mut hasher, PARTITION_ID_DOMAIN);
        field(&mut hasher, source_kind.as_bytes());
        match table {
            Some(t) => {
                hasher.update([1_u8]);
                field(&mut hasher, t.schema.as_bytes());
                field(&mut hasher, t.name.as_bytes());
            }
            None => hasher.update([0_u8]),
        }
        field(&mut hasher, descriptor);
        Self(hasher.finalize().into())
    }

    /// The raw 32 bytes.
    #[must_use]
    pub fn as_bytes(&self) -> &[u8; 32] {
        &self.0
    }

    /// Lowercase hex (64 characters); safe for file names and dedup tokens.
    #[must_use]
    pub fn to_hex(&self) -> String {
        self.0.iter().map(|b| format!("{b:02x}")).collect()
    }
}

impl fmt::Display for PartitionId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.to_hex())
    }
}

impl fmt::Debug for PartitionId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "PartitionId({})", self.to_hex())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn run_id_validation() {
        assert!(RunId::new("abc_DEF-1.2").is_ok());
        for bad in ["", ".hidden", "a/b", "a b", "ü", &"x".repeat(129)] {
            assert!(RunId::new(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn partition_id_is_pinned() {
        // This value is part of the v0 contract: changing it changes sink file names and dedup
        // tokens of every existing run.
        let id = PartitionId::derive(
            "mssql-bak",
            Some(&TableRef::new("dbo", "t")),
            b"stripe=0;blocks=0..16",
        );
        assert_eq!(id.to_hex().len(), 64);
        assert_eq!(id.to_hex(), PINNED);
    }

    const PINNED: &str = "ef95b3bc2200667ff370c13a03dce167a4d721bae1305bd40fa2526bf0d1b832";

    #[test]
    fn partition_id_separates_fields() {
        let a = PartitionId::derive("k", Some(&TableRef::new("ab", "c")), b"d");
        let b = PartitionId::derive("k", Some(&TableRef::new("a", "bc")), b"d");
        let c = PartitionId::derive("k", None, b"d");
        let d = PartitionId::derive("kd", None, b"");
        assert_ne!(a, b);
        assert_ne!(a, c);
        assert_ne!(c, d);
        assert_eq!(c, PartitionId::derive("k", None, b"d"));
    }
}
