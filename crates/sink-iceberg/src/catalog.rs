//! Apache Iceberg SQL Catalog abstraction (`LakeCatalog`), canonical Postgres SQL queries
//! targeting `iceberg.iceberg_tables`, and an exact compare-and-swap (CAS) in-memory catalog
//! implementation (ADR 0004).

#[cfg(any(test, feature = "test-support"))]
use std::collections::BTreeMap;
#[cfg(any(test, feature = "test-support"))]
use std::sync::Mutex;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use thiserror::Error;
use unbak_core::Error;

#[cfg(any(test, feature = "test-support"))]
use crate::type_mapper::validate_ident;

/// Canonical Postgres DDL creating the dedicated `iceberg` schema inside unbak's metadata DB
/// (ADR 0004).
pub const SQL_CREATE_ICEBERG_SCHEMA: &str = "CREATE SCHEMA IF NOT EXISTS iceberg";

/// Canonical Postgres DDL creating `iceberg.iceberg_tables` matching the iceberg-rust / JDBC SQL
/// catalog layout.
pub const SQL_CREATE_ICEBERG_TABLES_DDL: &str = "\
CREATE TABLE IF NOT EXISTS iceberg.iceberg_tables (
    catalog_name VARCHAR(255) NOT NULL,
    table_namespace VARCHAR(255) NOT NULL,
    table_name VARCHAR(255) NOT NULL,
    metadata_location VARCHAR(1000) NOT NULL,
    previous_metadata_location VARCHAR(1000),
    PRIMARY KEY (catalog_name, table_namespace, table_name)
)";

/// Canonical Postgres query to load a table's current metadata pointer from
/// `iceberg.iceberg_tables`.
pub const SQL_LOAD_TABLE: &str = "\
SELECT catalog_name, table_namespace, table_name, metadata_location, previous_metadata_location \
FROM iceberg.iceberg_tables \
WHERE catalog_name = $1 AND table_namespace = $2 AND table_name = $3";

/// Canonical Postgres query to register a new Iceberg table in `iceberg.iceberg_tables`.
pub const SQL_CREATE_TABLE: &str = "\
INSERT INTO iceberg.iceberg_tables \
(catalog_name, table_namespace, table_name, metadata_location, previous_metadata_location) \
VALUES ($1, $2, $3, $4, NULL)";

/// Canonical Postgres compare-and-swap (CAS) statement advancing `metadata_location` atomically
/// only when the currently stored `metadata_location` still equals `$2`.
pub const SQL_COMMIT_METADATA_CAS: &str = "\
UPDATE iceberg.iceberg_tables \
SET metadata_location = $1, previous_metadata_location = $2 \
WHERE catalog_name = $3 AND table_namespace = $4 AND table_name = $5 AND metadata_location = $2";

/// Canonical Postgres query listing all Iceberg tables registered under a catalog in deterministic
/// order.
pub const SQL_LIST_TABLES: &str = "\
SELECT catalog_name, table_namespace, table_name, metadata_location, previous_metadata_location \
FROM iceberg.iceberg_tables \
WHERE catalog_name = $1 \
ORDER BY table_namespace, table_name";

/// Row stored in `iceberg.iceberg_tables` identifying a table's current and previous Iceberg v2
/// metadata locations.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CatalogTableEntry {
    /// Catalog name (`iceberg.iceberg_tables.catalog_name`).
    pub catalog_name: String,
    /// Table namespace (`iceberg.iceberg_tables.table_namespace`).
    pub namespace: String,
    /// Table name (`iceberg.iceberg_tables.table_name`).
    pub table_name: String,
    /// Current atomic Iceberg v2 `metadata.json` path or URI.
    pub metadata_location: String,
    /// Previous Iceberg v2 `metadata.json` path or URI (`None` on initial table creation).
    pub previous_metadata_location: Option<String>,
}

/// Typed errors returned by [`LakeCatalog`] operations.
///
/// Messages identify catalog coordinates and metadata file locations only; they never embed row
/// values or credentials.
#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum CatalogError {
    /// Attempted to create a table that already exists in the catalog.
    #[error("iceberg table `{catalog}.{namespace}.{table}` already exists")]
    TableAlreadyExists {
        /// Catalog name.
        catalog: String,
        /// Namespace name.
        namespace: String,
        /// Table name.
        table: String,
    },

    /// Attempted to update a table that does not exist in the catalog.
    #[error("iceberg table `{catalog}.{namespace}.{table}` does not exist")]
    TableNotFound {
        /// Catalog name.
        catalog: String,
        /// Namespace name.
        namespace: String,
        /// Table name.
        table: String,
    },

    /// Compare-and-swap commit failed because another coordinator advanced `metadata_location`.
    #[error(
        "CAS conflict committing `{catalog}.{namespace}.{table}`: expected `{expected_location}`, found `{actual_location}`"
    )]
    CasConflict {
        /// Catalog name.
        catalog: String,
        /// Namespace name.
        namespace: String,
        /// Table name.
        table: String,
        /// Metadata location the coordinator expected to replace.
        expected_location: String,
        /// Current metadata location committed by a competing coordinator.
        actual_location: String,
    },

    /// Invalid catalog, namespace, table identifier, or empty metadata location.
    #[error("invalid catalog input ({role}): {detail}")]
    InvalidInput {
        /// Field or parameter role.
        role: &'static str,
        /// Safe description of the validation failure.
        detail: String,
    },

    /// Internal lock poisoned in an in-memory catalog.
    #[error("catalog state lock poisoned")]
    LockPoisoned,

    /// Transient storage or SQL backend error.
    #[error("catalog backend failure: {detail}")]
    Backend {
        /// Safe operational description.
        detail: String,
    },
}

impl From<CatalogError> for Error {
    fn from(err: CatalogError) -> Self {
        match err {
            CatalogError::TableAlreadyExists { .. }
            | CatalogError::TableNotFound { .. }
            | CatalogError::InvalidInput { .. } => Error::data("iceberg_catalog", err.to_string()),
            CatalogError::CasConflict { .. } | CatalogError::Backend { .. } => {
                Error::transient("iceberg_catalog", err.to_string())
            }
            CatalogError::LockPoisoned => Error::bug("iceberg catalog lock poisoned"),
        }
    }
}

/// Asynchronous Iceberg SQL catalog contract (ADR 0004).
///
/// Implementations store `(catalog_name, table_namespace, table_name) -> metadata_location` and
/// guarantee atomic compare-and-swap updates via [`Self::commit_metadata_cas`].
#[async_trait]
pub trait LakeCatalog: Send + Sync {
    /// Logical catalog name recorded in `iceberg.iceberg_tables.catalog_name`.
    fn catalog_name(&self) -> &str;

    /// Load the current catalog entry for `(namespace, table)`, returning `Ok(None)` if absent.
    ///
    /// # Errors
    /// Returns [`CatalogError::InvalidInput`] on invalid identifiers or a backend error.
    async fn load_table(
        &self,
        namespace: &str,
        table: &str,
    ) -> std::result::Result<Option<CatalogTableEntry>, CatalogError>;

    /// Register a newly initialized Iceberg table pointing at `initial_metadata_location`.
    ///
    /// # Errors
    /// Returns [`CatalogError::TableAlreadyExists`] if the table is already registered, or
    /// [`CatalogError::InvalidInput`] on invalid identifiers/location.
    async fn create_table(
        &self,
        namespace: &str,
        table: &str,
        initial_metadata_location: &str,
    ) -> std::result::Result<CatalogTableEntry, CatalogError>;

    /// Atomically advance `metadata_location` from `expected_prev_location` to `new_location`
    /// using compare-and-swap semantics (`SQL_COMMIT_METADATA_CAS`).
    ///
    /// # Errors
    /// Returns [`CatalogError::TableNotFound`] if the table is missing,
    /// [`CatalogError::CasConflict`] if the stored `metadata_location` does not match
    /// `expected_prev_location`, or [`CatalogError::InvalidInput`] for invalid parameters.
    async fn commit_metadata_cas(
        &self,
        namespace: &str,
        table: &str,
        expected_prev_location: &str,
        new_location: &str,
    ) -> std::result::Result<CatalogTableEntry, CatalogError>;

    /// List all tables currently registered in this catalog in deterministic `(namespace, table)`
    /// order.
    ///
    /// # Errors
    /// Returns [`CatalogError`] on backend failure.
    async fn list_tables(&self) -> std::result::Result<Vec<CatalogTableEntry>, CatalogError>;
}

/// Thread-safe in-memory [`LakeCatalog`] mirroring Postgres `iceberg.iceberg_tables` with exact
/// atomic compare-and-swap (CAS) semantics.
#[cfg(any(test, feature = "test-support"))]
#[derive(Debug)]
pub struct InMemorySqlCatalog {
    catalog_name: String,
    tables: Mutex<BTreeMap<(String, String), CatalogTableEntry>>,
}

#[cfg(any(test, feature = "test-support"))]
impl InMemorySqlCatalog {
    /// Construct a new empty [`InMemorySqlCatalog`] with a validated `catalog_name`.
    ///
    /// # Errors
    /// Returns [`CatalogError::InvalidInput`] if `catalog_name` fails identifier validation.
    pub fn new(catalog_name: impl Into<String>) -> std::result::Result<Self, CatalogError> {
        let catalog_name = catalog_name.into();
        validate_catalog_ident(&catalog_name, "catalog_name")?;
        Ok(Self {
            catalog_name,
            tables: Mutex::new(BTreeMap::new()),
        })
    }
}

#[cfg(any(test, feature = "test-support"))]
fn validate_catalog_ident(
    ident: &str,
    role: &'static str,
) -> std::result::Result<(), CatalogError> {
    validate_ident(ident, role).map_err(|err| CatalogError::InvalidInput {
        role,
        detail: err.to_string(),
    })
}

#[cfg(any(test, feature = "test-support"))]
fn validate_metadata_location(
    location: &str,
    role: &'static str,
) -> std::result::Result<(), CatalogError> {
    if location.is_empty() {
        return Err(CatalogError::InvalidInput {
            role,
            detail: "metadata location must not be empty".to_owned(),
        });
    }
    if location.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err(CatalogError::InvalidInput {
            role,
            detail: "metadata location must not contain control characters".to_owned(),
        });
    }
    Ok(())
}

#[cfg(any(test, feature = "test-support"))]
#[async_trait]
impl LakeCatalog for InMemorySqlCatalog {
    fn catalog_name(&self) -> &str {
        &self.catalog_name
    }

    async fn load_table(
        &self,
        namespace: &str,
        table: &str,
    ) -> std::result::Result<Option<CatalogTableEntry>, CatalogError> {
        validate_catalog_ident(namespace, "namespace")?;
        validate_catalog_ident(table, "table")?;

        let guard = self.tables.lock().map_err(|_| CatalogError::LockPoisoned)?;
        Ok(guard
            .get(&(namespace.to_owned(), table.to_owned()))
            .cloned())
    }

    async fn create_table(
        &self,
        namespace: &str,
        table: &str,
        initial_metadata_location: &str,
    ) -> std::result::Result<CatalogTableEntry, CatalogError> {
        validate_catalog_ident(namespace, "namespace")?;
        validate_catalog_ident(table, "table")?;
        validate_metadata_location(initial_metadata_location, "initial_metadata_location")?;

        let mut guard = self.tables.lock().map_err(|_| CatalogError::LockPoisoned)?;
        let key = (namespace.to_owned(), table.to_owned());
        if guard.contains_key(&key) {
            return Err(CatalogError::TableAlreadyExists {
                catalog: self.catalog_name.clone(),
                namespace: namespace.to_owned(),
                table: table.to_owned(),
            });
        }

        let entry = CatalogTableEntry {
            catalog_name: self.catalog_name.clone(),
            namespace: namespace.to_owned(),
            table_name: table.to_owned(),
            metadata_location: initial_metadata_location.to_owned(),
            previous_metadata_location: None,
        };
        guard.insert(key, entry.clone());
        Ok(entry)
    }

    async fn commit_metadata_cas(
        &self,
        namespace: &str,
        table: &str,
        expected_prev_location: &str,
        new_location: &str,
    ) -> std::result::Result<CatalogTableEntry, CatalogError> {
        validate_catalog_ident(namespace, "namespace")?;
        validate_catalog_ident(table, "table")?;
        validate_metadata_location(expected_prev_location, "expected_prev_location")?;
        validate_metadata_location(new_location, "new_location")?;

        let mut guard = self.tables.lock().map_err(|_| CatalogError::LockPoisoned)?;
        let key = (namespace.to_owned(), table.to_owned());
        let Some(entry) = guard.get_mut(&key) else {
            return Err(CatalogError::TableNotFound {
                catalog: self.catalog_name.clone(),
                namespace: namespace.to_owned(),
                table: table.to_owned(),
            });
        };

        if entry.metadata_location != expected_prev_location {
            return Err(CatalogError::CasConflict {
                catalog: self.catalog_name.clone(),
                namespace: namespace.to_owned(),
                table: table.to_owned(),
                expected_location: expected_prev_location.to_owned(),
                actual_location: entry.metadata_location.clone(),
            });
        }

        entry.previous_metadata_location = Some(entry.metadata_location.clone());
        new_location.clone_into(&mut entry.metadata_location);
        Ok(entry.clone())
    }

    async fn list_tables(&self) -> std::result::Result<Vec<CatalogTableEntry>, CatalogError> {
        let guard = self.tables.lock().map_err(|_| CatalogError::LockPoisoned)?;
        Ok(guard.values().cloned().collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_sql_targets_iceberg_tables_with_cas_predicate() {
        assert!(SQL_COMMIT_METADATA_CAS.contains("UPDATE iceberg.iceberg_tables"));
        assert!(
            SQL_COMMIT_METADATA_CAS
                .contains("SET metadata_location = $1, previous_metadata_location = $2")
        );
        assert!(SQL_COMMIT_METADATA_CAS.contains(
            "WHERE catalog_name = $3 AND table_namespace = $4 AND table_name = $5 AND metadata_location = $2"
        ));
        assert!(SQL_CREATE_ICEBERG_TABLES_DDL.contains("iceberg.iceberg_tables"));
    }

    #[tokio::test]
    async fn in_memory_sql_catalog_enforces_exact_cas_semantics() {
        let catalog = InMemorySqlCatalog::new("unbak_lake").expect("catalog");
        assert!(
            catalog
                .load_table("dbo", "orders")
                .await
                .expect("load")
                .is_none()
        );

        let created = catalog
            .create_table(
                "dbo",
                "orders",
                "/lake/dbo/orders/metadata/v0.metadata.json",
            )
            .await
            .expect("create");
        assert_eq!(created.previous_metadata_location, None);

        let dup = catalog
            .create_table(
                "dbo",
                "orders",
                "/lake/dbo/orders/metadata/v0b.metadata.json",
            )
            .await
            .expect_err("duplicate create must fail");
        assert!(matches!(dup, CatalogError::TableAlreadyExists { .. }));

        let updated = catalog
            .commit_metadata_cas(
                "dbo",
                "orders",
                "/lake/dbo/orders/metadata/v0.metadata.json",
                "/lake/dbo/orders/metadata/v1.metadata.json",
            )
            .await
            .expect("first CAS succeeds");
        assert_eq!(
            updated.metadata_location,
            "/lake/dbo/orders/metadata/v1.metadata.json"
        );
        assert_eq!(
            updated.previous_metadata_location.as_deref(),
            Some("/lake/dbo/orders/metadata/v0.metadata.json")
        );

        let stale = catalog
            .commit_metadata_cas(
                "dbo",
                "orders",
                "/lake/dbo/orders/metadata/v0.metadata.json",
                "/lake/dbo/orders/metadata/v1-loser.metadata.json",
            )
            .await
            .expect_err("stale CAS must fail");
        assert!(matches!(stale, CatalogError::CasConflict { .. }));

        let loaded = catalog
            .load_table("dbo", "orders")
            .await
            .expect("load")
            .expect("exists");
        assert_eq!(
            loaded.metadata_location,
            "/lake/dbo/orders/metadata/v1.metadata.json"
        );
    }

    #[tokio::test]
    async fn catalog_validates_inputs_handles_missing_tables_and_lists_deterministically() {
        assert!(matches!(
            InMemorySqlCatalog::new(""),
            Err(CatalogError::InvalidInput {
                role: "catalog_name",
                ..
            })
        ));
        assert!(matches!(
            InMemorySqlCatalog::new("1invalid"),
            Err(CatalogError::InvalidInput {
                role: "catalog_name",
                ..
            })
        ));

        let catalog = InMemorySqlCatalog::new("lake_main").expect("catalog");
        assert_eq!(catalog.catalog_name(), "lake_main");

        // Invalid namespace / table / metadata location errors.
        assert!(matches!(
            catalog.load_table("", "orders").await,
            Err(CatalogError::InvalidInput {
                role: "namespace",
                ..
            })
        ));
        assert!(matches!(
            catalog.load_table("dbo", "bad;table").await,
            Err(CatalogError::InvalidInput { role: "table", .. })
        ));
        assert!(matches!(
            catalog.create_table("dbo", "orders", "").await,
            Err(CatalogError::InvalidInput {
                role: "initial_metadata_location",
                ..
            })
        ));
        assert!(matches!(
            catalog
                .create_table("dbo", "orders", "/lake/v0\n.metadata.json")
                .await,
            Err(CatalogError::InvalidInput {
                role: "initial_metadata_location",
                ..
            })
        ));
        assert!(matches!(
            catalog
                .create_table("dbo", "orders", "/lake/v0\x7f.metadata.json")
                .await,
            Err(CatalogError::InvalidInput {
                role: "initial_metadata_location",
                ..
            })
        ));

        // CAS on missing table returns TableNotFound.
        let missing = catalog
            .commit_metadata_cas("dbo", "missing", "/lake/v0.json", "/lake/v1.json")
            .await
            .expect_err("missing table must fail");
        assert!(matches!(missing, CatalogError::TableNotFound { .. }));

        // CAS validates both expected_prev_location and new_location.
        assert!(matches!(
            catalog
                .commit_metadata_cas("dbo", "orders", "", "/lake/v1.json")
                .await,
            Err(CatalogError::InvalidInput {
                role: "expected_prev_location",
                ..
            })
        ));
        assert!(matches!(
            catalog
                .commit_metadata_cas("dbo", "orders", "/lake/v0.json", "/lake/v1\0.json")
                .await,
            Err(CatalogError::InvalidInput {
                role: "new_location",
                ..
            })
        ));

        // Deterministic (namespace, table) ordering in list_tables.
        catalog
            .create_table("z_ns", "b_tbl", "/lake/z/b/v0.json")
            .await
            .expect("create z.b");
        catalog
            .create_table("a_ns", "z_tbl", "/lake/a/z/v0.json")
            .await
            .expect("create a.z");
        catalog
            .create_table("a_ns", "a_tbl", "/lake/a/a/v0.json")
            .await
            .expect("create a.a");
        let listed = catalog.list_tables().await.expect("list");
        let names: Vec<(&str, &str)> = listed
            .iter()
            .map(|e| (e.namespace.as_str(), e.table_name.as_str()))
            .collect();
        assert_eq!(
            names,
            vec![("a_ns", "a_tbl"), ("a_ns", "z_tbl"), ("z_ns", "b_tbl")]
        );
    }

    #[test]
    fn catalog_error_converts_to_expected_core_error_kinds() {
        use unbak_core::ErrorKind;

        let already_exists: Error = CatalogError::TableAlreadyExists {
            catalog: "c".to_owned(),
            namespace: "n".to_owned(),
            table: "t".to_owned(),
        }
        .into();
        assert_eq!(already_exists.kind(), ErrorKind::Data);

        let not_found: Error = CatalogError::TableNotFound {
            catalog: "c".to_owned(),
            namespace: "n".to_owned(),
            table: "t".to_owned(),
        }
        .into();
        assert_eq!(not_found.kind(), ErrorKind::Data);

        let invalid: Error = CatalogError::InvalidInput {
            role: "table",
            detail: "bad".to_owned(),
        }
        .into();
        assert_eq!(invalid.kind(), ErrorKind::Data);

        let conflict: Error = CatalogError::CasConflict {
            catalog: "c".to_owned(),
            namespace: "n".to_owned(),
            table: "t".to_owned(),
            expected_location: "v0".to_owned(),
            actual_location: "v1".to_owned(),
        }
        .into();
        assert_eq!(conflict.kind(), ErrorKind::Transient);

        let backend: Error = CatalogError::Backend {
            detail: "connection reset".to_owned(),
        }
        .into();
        assert_eq!(backend.kind(), ErrorKind::Transient);

        let poisoned: Error = CatalogError::LockPoisoned.into();
        assert_eq!(poisoned.kind(), ErrorKind::Bug);
    }
}
