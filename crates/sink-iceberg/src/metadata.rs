//! Apache Iceberg v2 table metadata builder, snapshot data-file manifests, and atomic
//! `v<seq>-<hash>.metadata.json` serialization.
//!
//! # Data safety (ADR 0009)
//!
//! Metadata files and column metrics record only structural identifiers, file paths, row counts,
//! byte sizes, null counts, and NaN counts — never raw cell values or min/max value bounds.

use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use unbak_core::{Error, Result};

use crate::type_mapper::IcebergSchema;

/// Apache Iceberg table format version emitted by `sink-iceberg`.
pub const ICEBERG_FORMAT_VERSION: u8 = 2;

/// Default Iceberg v2 `last-partition-id` for unpartitioned tables (per Iceberg spec).
pub const DEFAULT_LAST_PARTITION_ID: i32 = 999;

/// Iceberg v2 table property bounding the maximum number of entries retained in `metadata-log`.
pub const PROP_METADATA_PREVIOUS_VERSIONS_MAX: &str = "write.metadata.previous-versions-max";

/// Iceberg v2 table property bounding the maximum number of snapshots retained in `snapshots`.
pub const PROP_MAX_SNAPSHOTS: &str = "history.expire.min-snapshots-to-keep";

/// Table property bounding the maximum number of entries retained in `snapshot-log`.
pub const PROP_MAX_SNAPSHOT_LOG: &str = "unbak.metadata.max-snapshot-log";

/// Default maximum number of previous metadata file entries kept in `metadata-log`.
pub const DEFAULT_METADATA_PREVIOUS_VERSIONS_MAX: usize = 100;

/// Default maximum number of historical snapshots kept in `snapshots` (always `>= 1`).
pub const DEFAULT_MAX_SNAPSHOTS: usize = 100;

/// Default maximum number of entries kept in `snapshot-log` (always `>= 1`).
pub const DEFAULT_MAX_SNAPSHOT_LOG: usize = 100;

const TABLE_UUID_DOMAIN: &[u8] = b"unbak:iceberg:table-uuid:v1\0";
const SNAPSHOT_ID_DOMAIN: &[u8] = b"unbak:iceberg:snapshot-id:v1\0";

static TMP_FILE_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Iceberg v2 partition field descriptor.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PartitionFieldV2 {
    /// Source column field ID in the table schema.
    #[serde(rename = "source-id")]
    pub source_id: i32,
    /// Partition field ID.
    #[serde(rename = "field-id")]
    pub field_id: i32,
    /// Partition field name.
    pub name: String,
    /// Iceberg transform name (for example `"identity"`, `"day"`).
    pub transform: String,
}

/// Iceberg v2 partition spec descriptor.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PartitionSpecV2 {
    /// Partition spec identifier (`0` for the initial default spec).
    #[serde(rename = "spec-id")]
    pub spec_id: i32,
    /// Partition fields (empty for unpartitioned tables).
    pub fields: Vec<PartitionFieldV2>,
}

impl PartitionSpecV2 {
    /// Return the default unpartitioned Iceberg v2 partition spec (`spec-id: 0`, `fields: []`).
    #[must_use]
    pub const fn unpartitioned() -> Self {
        Self {
            spec_id: 0,
            fields: Vec::new(),
        }
    }
}

/// Iceberg v2 sort field descriptor.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SortFieldV2 {
    /// Sort transform name.
    pub transform: String,
    /// Source column field ID.
    #[serde(rename = "source-id")]
    pub source_id: i32,
    /// Sort direction (`"asc"` or `"desc"`).
    pub direction: String,
    /// Null ordering (`"nulls-first"` or `"nulls-last"`).
    #[serde(rename = "null-order")]
    pub null_order: String,
}

/// Iceberg v2 sort order descriptor.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SortOrderV2 {
    /// Sort order identifier (`0` for unsorted).
    #[serde(rename = "order-id")]
    pub order_id: i32,
    /// Sort fields (empty for unsorted).
    pub fields: Vec<SortFieldV2>,
}

impl SortOrderV2 {
    /// Return the default unsorted Iceberg v2 sort order (`order-id: 0`, `fields: []`).
    #[must_use]
    pub const fn unsorted() -> Self {
        Self {
            order_id: 0,
            fields: Vec::new(),
        }
    }
}

/// Data-safe per-column metrics for a single Parquet data file.
///
/// Records only counts and byte sizes — never raw cell values or min/max bounds (ADR 0009).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ColumnMetric {
    /// Deterministic Iceberg column field ID (`1..=N`).
    #[serde(rename = "field-id")]
    pub field_id: i32,
    /// Encoded column size in bytes inside the Parquet file.
    #[serde(rename = "column-size-bytes")]
    pub column_size_bytes: u64,
    /// Total number of values (including nulls) in this column.
    #[serde(rename = "value-count")]
    pub value_count: u64,
    /// Number of `NULL` values in this column.
    #[serde(rename = "null-value-count")]
    pub null_value_count: u64,
    /// Number of IEEE 754 `NaN` values in this column (`0` for non-floating types).
    #[serde(rename = "nan-value-count")]
    pub nan_value_count: u64,
}

/// Manifest entry describing a single Parquet data file belonging to an Iceberg v2 snapshot.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DataFileEntry {
    /// Full path or URI of the Parquet data file.
    #[serde(rename = "file-path")]
    pub file_path: String,
    /// Data file format (`"PARQUET"`).
    #[serde(rename = "file-format")]
    pub file_format: String,
    /// Number of rows stored in this Parquet file.
    #[serde(rename = "record-count")]
    pub record_count: u64,
    /// Exact byte size of the Parquet file on storage.
    #[serde(rename = "file-size-in-bytes")]
    pub file_size_in_bytes: u64,
    /// Partition key-value map (empty for unpartitioned tables).
    #[serde(default)]
    pub partition: BTreeMap<String, String>,
    /// Per-column counts and byte sizes ordered by deterministic Iceberg field ID.
    #[serde(rename = "column-metrics", default)]
    pub column_metrics: Vec<ColumnMetric>,
}

/// Immutable per-commit delta manifest file (`manifest-<snapshot_id>-v<sequence_number>.json`)
/// storing only the [`DataFileEntry`] records added (or compacted) in that commit.
///
/// Records only structural identifiers, file paths, row counts, byte sizes, and column counts —
/// never raw cell values or min/max value bounds (ADR 0009).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeltaManifest {
    /// Iceberg format version (`2`).
    #[serde(rename = "format-version")]
    pub format_version: u8,
    /// Snapshot ID that created this delta manifest.
    #[serde(rename = "snapshot-id")]
    pub snapshot_id: i64,
    /// Monotonic table sequence number of this delta manifest.
    #[serde(rename = "sequence-number")]
    pub sequence_number: i64,
    /// Schema ID active when this delta manifest was written.
    #[serde(rename = "schema-id")]
    pub schema_id: i32,
    /// Ordered list of Parquet data files recorded in this delta manifest.
    #[serde(rename = "data-files", default)]
    pub data_files: Vec<DataFileEntry>,
}

impl DeltaManifest {
    /// Serialize this delta manifest atomically with compact JSON to
    /// `<metadata_dir>/manifest-<snapshot_id>-v<sequence_number>.json`.
    ///
    /// # Errors
    /// Returns [`Error::InvalidInput`] on JSON serialization failure or [`Error::Io`] on disk
    /// failure.
    pub fn write_atomic(&self, metadata_dir: &Path) -> Result<PathBuf> {
        let json = serde_json::to_vec(self).map_err(|_| {
            Error::data(
                "DeltaManifest::write_atomic",
                "failed to serialize delta manifest JSON",
            )
        })?;
        let filename = format!(
            "manifest-{}-v{}.json",
            self.snapshot_id, self.sequence_number
        );
        let path = metadata_dir.join(filename);
        atomic_write_bytes(&path, &json)?;
        Ok(path)
    }

    /// Load and validate a [`DeltaManifest`] from disk.
    ///
    /// # Errors
    /// Returns [`Error::Io`] if reading fails, or [`Error::InvalidInput`] if JSON parsing or
    /// format-version validation fails.
    pub fn load_from_file(path: &Path) -> Result<Self> {
        let bytes = fs::read(path)?;
        let manifest: Self = serde_json::from_slice(&bytes).map_err(|_| {
            Error::data(
                "DeltaManifest::load_from_file",
                "invalid Iceberg delta manifest JSON",
            )
        })?;
        if manifest.format_version != ICEBERG_FORMAT_VERSION {
            return Err(Error::data(
                "DeltaManifest::load_from_file",
                format!(
                    "unsupported delta manifest format-version {}; expected {ICEBERG_FORMAT_VERSION}",
                    manifest.format_version
                ),
            ));
        }
        Ok(manifest)
    }
}

/// Compact reference to an immutable [`DeltaManifest`] stored inside a [`SnapshotManifest`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ManifestFileRef {
    /// Path or URI of the referenced [`DeltaManifest`] file.
    #[serde(rename = "manifest-path")]
    pub manifest_path: String,
    /// Sequence number of the commit that created the referenced delta manifest.
    #[serde(rename = "sequence-number")]
    pub sequence_number: i64,
    /// Number of data files recorded in the referenced delta manifest.
    #[serde(rename = "added-files-count")]
    pub added_files_count: u64,
    /// Total row count across all data files in the referenced delta manifest.
    #[serde(rename = "added-rows-count")]
    pub added_rows_count: u64,
    /// Total byte size across all data files in the referenced delta manifest.
    #[serde(rename = "added-bytes-count")]
    pub added_bytes_count: u64,
}

/// Snapshot manifest file referenced by [`SnapshotV2::manifest_list`], storing either a two-tier
/// list of compact [`ManifestFileRef`] entries or (for legacy single-file fixtures) inline
/// [`DataFileEntry`] records.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SnapshotManifest {
    /// Iceberg format version (`2`).
    #[serde(rename = "format-version")]
    pub format_version: u8,
    /// Snapshot ID owning this manifest.
    #[serde(rename = "snapshot-id")]
    pub snapshot_id: i64,
    /// Monotonic table sequence number of this snapshot.
    #[serde(rename = "sequence-number")]
    pub sequence_number: i64,
    /// Schema ID active when this snapshot was committed.
    #[serde(rename = "schema-id")]
    pub schema_id: i32,
    /// Ordered list of active Parquet data files in this snapshot (inline for legacy single-file
    /// manifests, or populated in-memory by [`TableMetadataV2::load_current_manifest`]).
    #[serde(rename = "data-files", default, skip_serializing_if = "Vec::is_empty")]
    pub data_files: Vec<DataFileEntry>,
    /// Ordered list of compact references to immutable [`DeltaManifest`] files composing this
    /// snapshot.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub manifests: Vec<ManifestFileRef>,
}

impl SnapshotManifest {
    /// Serialize this manifest atomically with compact JSON to
    /// `<metadata_dir>/snap-<snapshot_id>-v<sequence_number>.manifest.json`.
    ///
    /// # Errors
    /// Returns [`Error::InvalidInput`] on JSON serialization failure or [`Error::Io`] on disk
    /// failure.
    pub fn write_atomic(&self, metadata_dir: &Path) -> Result<PathBuf> {
        let json = serde_json::to_vec(self).map_err(|_| {
            Error::data(
                "SnapshotManifest::write_atomic",
                "failed to serialize snapshot manifest JSON",
            )
        })?;
        let filename = format!(
            "snap-{}-v{}.manifest.json",
            self.snapshot_id, self.sequence_number
        );
        let path = metadata_dir.join(filename);
        atomic_write_bytes(&path, &json)?;
        Ok(path)
    }

    /// Load and validate a [`SnapshotManifest`] from disk.
    ///
    /// # Errors
    /// Returns [`Error::Io`] if reading fails, or [`Error::InvalidInput`] if JSON parsing or
    /// format-version validation fails.
    pub fn load_from_file(path: &Path) -> Result<Self> {
        let bytes = fs::read(path)?;
        let manifest: Self = serde_json::from_slice(&bytes).map_err(|_| {
            Error::data(
                "SnapshotManifest::load_from_file",
                "invalid Iceberg snapshot manifest JSON",
            )
        })?;
        if manifest.format_version != ICEBERG_FORMAT_VERSION {
            return Err(Error::data(
                "SnapshotManifest::load_from_file",
                format!(
                    "unsupported manifest format-version {}; expected {ICEBERG_FORMAT_VERSION}",
                    manifest.format_version
                ),
            ));
        }
        Ok(manifest)
    }
}

#[derive(Deserialize)]
struct PathOnlyDataFileEntry {
    #[serde(rename = "file-path")]
    file_path: String,
}

#[derive(Deserialize)]
struct PathOnlyManifestFileRef {
    #[serde(rename = "manifest-path")]
    manifest_path: String,
}

#[derive(Deserialize)]
struct PathOnlySnapshotManifest {
    #[serde(rename = "format-version")]
    format_version: u8,
    #[serde(rename = "data-files", default)]
    data_files: Vec<PathOnlyDataFileEntry>,
    #[serde(default)]
    manifests: Vec<PathOnlyManifestFileRef>,
}

impl PathOnlySnapshotManifest {
    fn load_from_file(path: &Path) -> Result<Self> {
        let bytes = fs::read(path)?;
        let manifest: Self = serde_json::from_slice(&bytes).map_err(|_| {
            Error::data(
                "TableMetadataV2::load_current_manifest_paths",
                "invalid Iceberg snapshot manifest JSON",
            )
        })?;
        if manifest.format_version != ICEBERG_FORMAT_VERSION {
            return Err(Error::data(
                "TableMetadataV2::load_current_manifest_paths",
                format!(
                    "unsupported manifest format-version {}; expected {ICEBERG_FORMAT_VERSION}",
                    manifest.format_version
                ),
            ));
        }
        Ok(manifest)
    }
}

#[derive(Deserialize)]
struct PathOnlyDeltaManifest {
    #[serde(rename = "format-version")]
    format_version: u8,
    #[serde(rename = "data-files", default)]
    data_files: Vec<PathOnlyDataFileEntry>,
}

impl PathOnlyDeltaManifest {
    fn load_from_file(path: &Path) -> Result<Self> {
        let bytes = fs::read(path)?;
        let manifest: Self = serde_json::from_slice(&bytes).map_err(|_| {
            Error::data(
                "TableMetadataV2::load_current_manifest_paths",
                "invalid Iceberg delta manifest JSON",
            )
        })?;
        if manifest.format_version != ICEBERG_FORMAT_VERSION {
            return Err(Error::data(
                "TableMetadataV2::load_current_manifest_paths",
                format!(
                    "unsupported delta manifest format-version {}; expected {ICEBERG_FORMAT_VERSION}",
                    manifest.format_version
                ),
            ));
        }
        Ok(manifest)
    }
}

/// Apache Iceberg v2 snapshot record embedded in [`TableMetadataV2::snapshots`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SnapshotV2 {
    /// Unique positive 64-bit snapshot identifier.
    #[serde(rename = "snapshot-id")]
    pub snapshot_id: i64,
    /// Parent snapshot ID (`None` for the table's first snapshot).
    #[serde(
        rename = "parent-snapshot-id",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub parent_snapshot_id: Option<i64>,
    /// Monotonic sequence number assigned to this snapshot.
    #[serde(rename = "sequence-number")]
    pub sequence_number: i64,
    /// Commit timestamp in milliseconds since Unix epoch.
    #[serde(rename = "timestamp-ms")]
    pub timestamp_ms: i64,
    /// Path or URI to the snapshot's [`SnapshotManifest`] file.
    #[serde(rename = "manifest-list")]
    pub manifest_list: String,
    /// Standard Iceberg snapshot summary metrics (operation, added/total file, row, and byte
    /// counts, plus run metadata).
    pub summary: BTreeMap<String, String>,
    /// Schema ID active for this snapshot.
    #[serde(rename = "schema-id")]
    pub schema_id: i32,
}

/// Entry in [`TableMetadataV2::snapshot_log`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SnapshotLogEntry {
    /// Timestamp when the snapshot became current (ms since Unix epoch).
    #[serde(rename = "timestamp-ms")]
    pub timestamp_ms: i64,
    /// Snapshot identifier.
    #[serde(rename = "snapshot-id")]
    pub snapshot_id: i64,
}

/// Entry in [`TableMetadataV2::metadata_log`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MetadataLogEntry {
    /// Timestamp when the previous metadata file was last updated (ms since Unix epoch).
    #[serde(rename = "timestamp-ms")]
    pub timestamp_ms: i64,
    /// Path or URI of the previous `metadata.json` file.
    #[serde(rename = "metadata-file")]
    pub metadata_file: String,
}

/// Aggregate active file, record, and byte totals recorded in a snapshot summary.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SnapshotTotals {
    /// Total active Parquet data files in the snapshot.
    pub total_data_files: u64,
    /// Total rows across all active data files in the snapshot.
    pub total_records: u64,
    /// Total byte size across all active data files in the snapshot.
    pub total_files_size: u64,
}

/// Parameters required to append a new snapshot onto an existing [`TableMetadataV2`].
#[derive(Debug, Clone)]
pub struct SnapshotCommitParams<'a> {
    /// Metadata file path that preceded this commit (recorded in `metadata-log`).
    pub previous_metadata_file: &'a str,
    /// Deterministic snapshot ID for the new snapshot.
    pub snapshot_id: i64,
    /// Sequence number for the new snapshot (must equal `base.last_sequence_number + 1`).
    pub sequence_number: i64,
    /// Path or URI of the written [`SnapshotManifest`] file.
    pub manifest_list_path: &'a str,
    /// Newly added data files in this commit.
    pub added_files: &'a [DataFileEntry],
    /// Optional explicit aggregate totals after this commit. When `None`, totals are computed
    /// incrementally from the parent snapshot summary plus `added_files`.
    pub totals: Option<SnapshotTotals>,
    /// Sanitized run identifier recorded in snapshot summary.
    pub run_id: &'a str,
    /// Number of distinct partitions committed in this run.
    pub partitions_committed: usize,
    /// Commit timestamp in milliseconds since Unix epoch.
    pub timestamp_ms: i64,
}

/// Complete Apache Iceberg v2 table metadata document (`metadata.json`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TableMetadataV2 {
    /// Always `2` for Apache Iceberg v2.
    #[serde(rename = "format-version")]
    pub format_version: u8,
    /// Stable RFC 4122 UUID identifying the table.
    #[serde(rename = "table-uuid")]
    pub table_uuid: String,
    /// Root storage path or URI for the table.
    pub location: String,
    /// Highest committed snapshot sequence number (`0` before the first commit).
    #[serde(rename = "last-sequence-number")]
    pub last_sequence_number: i64,
    /// Last update timestamp in milliseconds since Unix epoch.
    #[serde(rename = "last-updated-ms")]
    pub last_updated_ms: i64,
    /// Highest column field ID across all schemas (`N`).
    #[serde(rename = "last-column-id")]
    pub last_column_id: i32,
    /// Active schema ID.
    #[serde(rename = "current-schema-id")]
    pub current_schema_id: i32,
    /// All schemas associated with this table.
    pub schemas: Vec<IcebergSchema>,
    /// Active default partition spec ID.
    #[serde(rename = "default-spec-id")]
    pub default_spec_id: i32,
    /// Table partition specifications.
    #[serde(rename = "partition-specs")]
    pub partition_specs: Vec<PartitionSpecV2>,
    /// Highest assigned partition field ID.
    #[serde(rename = "last-partition-id")]
    pub last_partition_id: i32,
    /// Active default sort order ID.
    #[serde(rename = "default-sort-order-id")]
    pub default_sort_order_id: i32,
    /// Table sort order definitions.
    #[serde(rename = "sort-orders")]
    pub sort_orders: Vec<SortOrderV2>,
    /// Table configuration properties (Parquet + ZSTD defaults).
    #[serde(default)]
    pub properties: BTreeMap<String, String>,
    /// Currently active snapshot ID (`None` before the first commit).
    #[serde(
        rename = "current-snapshot-id",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub current_snapshot_id: Option<i64>,
    /// Historical and current snapshots.
    #[serde(default)]
    pub snapshots: Vec<SnapshotV2>,
    /// Append-only log of snapshot transitions.
    #[serde(rename = "snapshot-log", default)]
    pub snapshot_log: Vec<SnapshotLogEntry>,
    /// Append-only log of previous metadata file locations.
    #[serde(rename = "metadata-log", default)]
    pub metadata_log: Vec<MetadataLogEntry>,
}

impl TableMetadataV2 {
    /// Create initial `v0` Iceberg v2 metadata for a newly created empty table.
    ///
    /// # Errors
    /// Returns [`Error::InvalidInput`] if `table_uuid`, `location`, or `schema.fields` is empty.
    pub fn new_empty(
        table_uuid: impl Into<String>,
        location: impl Into<String>,
        schema: IcebergSchema,
        timestamp_ms: i64,
    ) -> Result<Self> {
        let table_uuid = table_uuid.into();
        let location = location.into();
        if table_uuid.is_empty() {
            return Err(Error::data(
                "TableMetadataV2::new_empty",
                "table_uuid must not be empty",
            ));
        }
        if location.is_empty() {
            return Err(Error::data(
                "TableMetadataV2::new_empty",
                "table location must not be empty",
            ));
        }
        if schema.fields.is_empty() {
            return Err(Error::data(
                "TableMetadataV2::new_empty",
                "table schema must contain at least one column",
            ));
        }

        let last_column_id = schema.last_column_id();
        let current_schema_id = schema.schema_id;
        let mut properties = BTreeMap::new();
        properties.insert("write.format.default".to_owned(), "parquet".to_owned());
        properties.insert(
            "write.parquet.compression-codec".to_owned(),
            "zstd".to_owned(),
        );
        properties.insert(
            PROP_METADATA_PREVIOUS_VERSIONS_MAX.to_owned(),
            DEFAULT_METADATA_PREVIOUS_VERSIONS_MAX.to_string(),
        );
        properties.insert(
            PROP_MAX_SNAPSHOTS.to_owned(),
            DEFAULT_MAX_SNAPSHOTS.to_string(),
        );
        properties.insert(
            PROP_MAX_SNAPSHOT_LOG.to_owned(),
            DEFAULT_MAX_SNAPSHOT_LOG.to_string(),
        );

        Ok(Self {
            format_version: ICEBERG_FORMAT_VERSION,
            table_uuid,
            location,
            last_sequence_number: 0,
            last_updated_ms: timestamp_ms,
            last_column_id,
            current_schema_id,
            schemas: vec![schema],
            default_spec_id: 0,
            partition_specs: vec![PartitionSpecV2::unpartitioned()],
            last_partition_id: DEFAULT_LAST_PARTITION_ID,
            default_sort_order_id: 0,
            sort_orders: vec![SortOrderV2::unsorted()],
            properties,
            current_snapshot_id: None,
            snapshots: Vec::new(),
            snapshot_log: Vec::new(),
            metadata_log: Vec::new(),
        })
    }

    /// Compute the next monotonic sequence number (`last_sequence_number + 1`) using checked
    /// arithmetic.
    ///
    /// # Errors
    /// Returns [`Error::InvalidInput`] on `i64` overflow.
    pub fn next_sequence_number(&self) -> Result<i64> {
        self.last_sequence_number.checked_add(1).ok_or_else(|| {
            Error::data(
                "TableMetadataV2::next_sequence_number",
                "sequence number overflow",
            )
        })
    }

    /// Return a reference to the currently active [`SnapshotV2`], if any.
    #[must_use]
    pub fn current_snapshot(&self) -> Option<&SnapshotV2> {
        let current_id = self.current_snapshot_id?;
        self.snapshots.iter().find(|s| s.snapshot_id == current_id)
    }

    /// Load the raw [`SnapshotManifest`] (manifest list) referenced by the currently active
    /// snapshot without resolving referenced [`DeltaManifest`] files, or `Ok(None)` if the table
    /// has no committed snapshots yet.
    ///
    /// Enforces that `manifest-list` resolves strictly inside `<table_location>/metadata/` before
    /// reading.
    ///
    /// # Errors
    /// Returns [`Error::InvalidInput`] if `current_snapshot_id` points to a missing snapshot,
    /// `manifest-list` escapes `<table_location>/metadata/`, or manifest JSON is invalid; or
    /// [`Error::Io`] if reading the manifest fails.
    pub fn load_current_manifest_list(&self) -> Result<Option<SnapshotManifest>> {
        let Some((manifest, _canonical_meta_dir)) = self.load_current_manifest_list_with_dir()?
        else {
            return Ok(None);
        };
        Ok(Some(manifest))
    }

    fn resolve_current_manifest_list_path(
        &self,
        context: &'static str,
    ) -> Result<Option<(PathBuf, PathBuf)>> {
        let Some(current_id) = self.current_snapshot_id else {
            return Ok(None);
        };
        let snapshot = self
            .snapshots
            .iter()
            .find(|s| s.snapshot_id == current_id)
            .ok_or_else(|| {
                Error::data(
                    context,
                    format!("current-snapshot-id {current_id} not found in snapshots"),
                )
            })?;
        let metadata_dir = Path::new(&self.location).join("metadata");
        let canonical_meta_dir = fs::canonicalize(&metadata_dir)?;
        let canonical_manifest = fs::canonicalize(&snapshot.manifest_list)?;
        if !canonical_manifest.starts_with(&canonical_meta_dir) {
            return Err(Error::data(
                context,
                "snapshot manifest-list path escapes table metadata directory",
            ));
        }
        Ok(Some((canonical_manifest, canonical_meta_dir)))
    }

    fn load_current_manifest_list_with_dir(&self) -> Result<Option<(SnapshotManifest, PathBuf)>> {
        let Some((canonical_manifest, canonical_meta_dir)) =
            self.resolve_current_manifest_list_path("TableMetadataV2::load_current_manifest")?
        else {
            return Ok(None);
        };
        let manifest = SnapshotManifest::load_from_file(&canonical_manifest)?;
        Ok(Some((manifest, canonical_meta_dir)))
    }

    /// Load only the active Parquet data-file paths (`file-path`) referenced by the currently
    /// active snapshot, or an empty set if the table has no committed snapshots yet.
    ///
    /// Uses a minimal `serde` projection that skips `column-metrics`, `partition`, and numeric
    /// fields while still supporting both legacy single-file manifests (`data-files`) and two-tier
    /// manifest lists (`manifests`). Enforces canonical path containment inside
    /// `<table_location>/metadata/` for both `manifest-list` and every referenced delta manifest.
    ///
    /// # Errors
    /// Returns [`Error::InvalidInput`] if `current_snapshot_id` points to a missing snapshot,
    /// `manifest-list` or any referenced delta manifest path escapes
    /// `<table_location>/metadata/`, or manifest JSON/format-version validation fails; or
    /// [`Error::Io`] if reading a manifest file fails.
    pub fn load_current_manifest_paths(&self) -> Result<BTreeSet<String>> {
        let Some((canonical_manifest, canonical_meta_dir)) = self
            .resolve_current_manifest_list_path("TableMetadataV2::load_current_manifest_paths")?
        else {
            return Ok(BTreeSet::new());
        };

        let manifest = PathOnlySnapshotManifest::load_from_file(&canonical_manifest)?;
        let mut paths = BTreeSet::new();
        for entry in manifest.data_files {
            paths.insert(entry.file_path);
        }
        for manifest_ref in &manifest.manifests {
            let canonical_delta = fs::canonicalize(&manifest_ref.manifest_path)?;
            if !canonical_delta.starts_with(&canonical_meta_dir) {
                return Err(Error::data(
                    "TableMetadataV2::load_current_manifest_paths",
                    "delta manifest path escapes table metadata directory",
                ));
            }
            let delta = PathOnlyDeltaManifest::load_from_file(&canonical_delta)?;
            for entry in delta.data_files {
                paths.insert(entry.file_path);
            }
        }
        Ok(paths)
    }

    /// Load and resolve the [`SnapshotManifest`] referenced by the currently active snapshot, or
    /// `Ok(None)` if the table has no committed snapshots yet.
    ///
    /// Supports both legacy single-file manifests (`data-files`) and two-tier manifest lists
    /// (`manifests`), resolving every referenced [`DeltaManifest`] into
    /// [`SnapshotManifest::data_files`]. Enforces canonical path containment inside
    /// `<table_location>/metadata/` for both `manifest-list` and every referenced delta manifest.
    ///
    /// # Errors
    /// Returns [`Error::InvalidInput`] if `current_snapshot_id` points to a missing snapshot,
    /// `manifest-list` or any referenced delta manifest path escapes
    /// `<table_location>/metadata/`, or manifest JSON is invalid; or [`Error::Io`] if reading a
    /// manifest file fails.
    pub fn load_current_manifest(&self) -> Result<Option<SnapshotManifest>> {
        let Some((mut manifest, canonical_meta_dir)) =
            self.load_current_manifest_list_with_dir()?
        else {
            return Ok(None);
        };

        if manifest.manifests.is_empty() {
            return Ok(Some(manifest));
        }

        let mut resolved_files = std::mem::take(&mut manifest.data_files);
        for manifest_ref in &manifest.manifests {
            let canonical_delta = fs::canonicalize(&manifest_ref.manifest_path)?;
            if !canonical_delta.starts_with(&canonical_meta_dir) {
                return Err(Error::data(
                    "TableMetadataV2::load_current_manifest",
                    "delta manifest path escapes table metadata directory",
                ));
            }
            let delta = DeltaManifest::load_from_file(&canonical_delta)?;
            resolved_files.extend(delta.data_files);
        }
        manifest.data_files = resolved_files;
        Ok(Some(manifest))
    }

    /// Produce an updated [`TableMetadataV2`] by consuming `self`, appending a new snapshot,
    /// recording `snapshot-log` and `metadata-log` entries, and enforcing configured metadata
    /// history retention bounds.
    ///
    /// # Errors
    /// Returns [`Error::InvalidInput`] on sequence-number mismatch, invalid retention property,
    /// missing parent summary metrics when `params.totals` is `None`, or counter overflow.
    pub fn with_appended_snapshot(
        mut self,
        params: &SnapshotCommitParams<'_>,
    ) -> Result<(Self, SnapshotV2)> {
        let expected_seq = self.next_sequence_number()?;
        if params.sequence_number != expected_seq {
            return Err(Error::data(
                "TableMetadataV2::with_appended_snapshot",
                format!(
                    "expected sequence number {expected_seq}, got {}",
                    params.sequence_number
                ),
            ));
        }

        let max_previous_versions = parse_usize_property(
            &self.properties,
            PROP_METADATA_PREVIOUS_VERSIONS_MAX,
            DEFAULT_METADATA_PREVIOUS_VERSIONS_MAX,
        )?;
        let max_snapshots =
            parse_usize_property(&self.properties, PROP_MAX_SNAPSHOTS, DEFAULT_MAX_SNAPSHOTS)?
                .max(1);
        let max_snapshot_log = parse_usize_property(
            &self.properties,
            PROP_MAX_SNAPSHOT_LOG,
            DEFAULT_MAX_SNAPSHOT_LOG,
        )?
        .max(1);

        let added_file_count = u64::try_from(params.added_files.len()).map_err(|_| {
            Error::data(
                "TableMetadataV2::with_appended_snapshot",
                "added data file count overflow",
            )
        })?;
        let (added_records, added_bytes) = sum_file_stats(params.added_files)?;

        let totals = resolve_snapshot_totals(
            self.current_snapshot(),
            params.totals,
            added_file_count,
            added_records,
            added_bytes,
        )?;

        let mut summary = BTreeMap::new();
        summary.insert("operation".to_owned(), "append".to_owned());
        summary.insert("added-data-files".to_owned(), added_file_count.to_string());
        summary.insert("added-records".to_owned(), added_records.to_string());
        summary.insert("added-files-size".to_owned(), added_bytes.to_string());
        summary.insert(
            "total-data-files".to_owned(),
            totals.total_data_files.to_string(),
        );
        summary.insert("total-records".to_owned(), totals.total_records.to_string());
        summary.insert(
            "total-files-size".to_owned(),
            totals.total_files_size.to_string(),
        );
        summary.insert("unbak.run-id".to_owned(), params.run_id.to_owned());
        summary.insert(
            "unbak.partitions-committed".to_owned(),
            params.partitions_committed.to_string(),
        );

        let snapshot = SnapshotV2 {
            snapshot_id: params.snapshot_id,
            parent_snapshot_id: self.current_snapshot_id,
            sequence_number: params.sequence_number,
            timestamp_ms: params.timestamp_ms,
            manifest_list: params.manifest_list_path.to_owned(),
            summary,
            schema_id: self.current_schema_id,
        };

        let previous_updated_ms = self.last_updated_ms;
        self.last_sequence_number = params.sequence_number;
        self.last_updated_ms = params.timestamp_ms;
        self.current_snapshot_id = Some(snapshot.snapshot_id);
        self.snapshots.push(snapshot.clone());
        prune_vec_to_max(&mut self.snapshots, max_snapshots);
        self.snapshot_log.push(SnapshotLogEntry {
            timestamp_ms: params.timestamp_ms,
            snapshot_id: snapshot.snapshot_id,
        });
        prune_vec_to_max(&mut self.snapshot_log, max_snapshot_log);
        self.metadata_log.push(MetadataLogEntry {
            timestamp_ms: previous_updated_ms,
            metadata_file: params.previous_metadata_file.to_owned(),
        });
        prune_vec_to_max(&mut self.metadata_log, max_previous_versions);

        Ok((self, snapshot))
    }

    /// Serialize this metadata atomically with compact JSON to
    /// `<metadata_dir>/v<seq>-<hash>.metadata.json`, where `<hash>` is the first 16 lowercase hex
    /// characters of the JSON payload's SHA-256 digest.
    ///
    /// # Errors
    /// Returns [`Error::InvalidInput`] on serialization failure or [`Error::Io`] on disk I/O
    /// failure.
    pub fn write_atomic(&self, metadata_dir: &Path) -> Result<PathBuf> {
        let json = serde_json::to_vec(self).map_err(|_| {
            Error::data(
                "TableMetadataV2::write_atomic",
                "failed to serialize Iceberg v2 metadata JSON",
            )
        })?;
        let digest = Sha256::digest(&json);
        let hash_prefix = hex_encode(&digest[..8]);
        let filename = format!("v{}-{hash_prefix}.metadata.json", self.last_sequence_number);
        let target = metadata_dir.join(filename);
        atomic_write_bytes(&target, &json)?;
        Ok(target)
    }

    /// Load and validate an Apache Iceberg v2 `metadata.json` file from disk.
    ///
    /// # Errors
    /// Returns [`Error::Io`] on file read failure or [`Error::InvalidInput`] if JSON parsing or
    /// format-version validation fails.
    pub fn load_from_file(path: &Path) -> Result<Self> {
        let bytes = fs::read(path)?;
        let metadata: Self = serde_json::from_slice(&bytes).map_err(|_| {
            Error::data(
                "TableMetadataV2::load_from_file",
                "invalid Iceberg v2 metadata JSON",
            )
        })?;
        if metadata.format_version != ICEBERG_FORMAT_VERSION {
            return Err(Error::data(
                "TableMetadataV2::load_from_file",
                format!(
                    "unsupported Iceberg format-version {}; expected {ICEBERG_FORMAT_VERSION}",
                    metadata.format_version
                ),
            ));
        }
        Ok(metadata)
    }
}

/// Compute a deterministic RFC 4122 UUID string for `(catalog_name, namespace, table)`.
#[must_use]
pub fn deterministic_table_uuid(catalog_name: &str, namespace: &str, table: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(TABLE_UUID_DOMAIN);
    hash_str(&mut hasher, catalog_name);
    hash_str(&mut hasher, namespace);
    hash_str(&mut hasher, table);
    let digest = hasher.finalize();

    let mut bytes = [0_u8; 16];
    bytes.copy_from_slice(&digest[..16]);
    // Set RFC 4122 version 5 and standard variant bits.
    bytes[6] = (bytes[6] & 0x0f) | 0x50;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;

    format!(
        "{}-{}-{}-{}-{}",
        hex_encode(&bytes[0..4]),
        hex_encode(&bytes[4..6]),
        hex_encode(&bytes[6..8]),
        hex_encode(&bytes[8..10]),
        hex_encode(&bytes[10..16]),
    )
}

/// Compute a deterministic positive 63-bit Iceberg snapshot ID from table UUID, sequence number,
/// run ID, and committed data file descriptors.
#[must_use]
pub fn deterministic_snapshot_id(
    table_uuid: &str,
    sequence_number: i64,
    run_id: &str,
    added_files: &[DataFileEntry],
) -> i64 {
    let mut hasher = Sha256::new();
    hasher.update(SNAPSHOT_ID_DOMAIN);
    hash_str(&mut hasher, table_uuid);
    hasher.update(sequence_number.to_be_bytes());
    hash_str(&mut hasher, run_id);

    let file_count = u64::try_from(added_files.len()).unwrap_or(u64::MAX);
    hasher.update(file_count.to_be_bytes());
    for file in added_files {
        hash_str(&mut hasher, &file.file_path);
        hasher.update(file.record_count.to_be_bytes());
        hasher.update(file.file_size_in_bytes.to_be_bytes());
    }

    let digest = hasher.finalize();
    let mut raw = [0_u8; 8];
    raw.copy_from_slice(&digest[..8]);
    let positive = u64::from_be_bytes(raw) & 0x7fff_ffff_ffff_ffff;
    let non_zero = if positive == 0 { 1 } else { positive };
    i64::try_from(non_zero).unwrap_or(1)
}

/// Return current wall-clock timestamp in milliseconds since Unix epoch (saturating cleanly).
#[must_use]
pub fn current_timestamp_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|d| i64::try_from(d.as_millis()).ok())
        .unwrap_or(0)
}

/// Compute a unique sibling temporary path `.tmp-<pid>-<seq>-<filename>` next to `target_path`.
///
/// # Errors
/// Returns [`Error::InvalidInput`] if `target_path` lacks a parent directory or valid UTF-8
/// filename.
pub(crate) fn create_unique_tmp_path(target_path: &Path) -> Result<PathBuf> {
    let parent = target_path.parent().ok_or_else(|| {
        Error::data(
            "create_unique_tmp_path",
            "target file path must have a parent directory",
        )
    })?;
    let file_name = target_path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| {
            Error::data(
                "create_unique_tmp_path",
                "target file path must have a valid UTF-8 filename",
            )
        })?;

    let seq = TMP_FILE_COUNTER.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    Ok(parent.join(format!(".tmp-{pid}-{seq}-{file_name}")))
}

/// Atomically write `bytes` to `target_path` by writing to a unique sibling temp file, syncing it
/// to disk, and renaming it into place.
///
/// # Errors
/// Returns [`Error::InvalidInput`] if `target_path` has no parent directory or filename, or
/// [`Error::Io`] on filesystem failure.
pub(crate) fn atomic_write_bytes(target_path: &Path, bytes: &[u8]) -> Result<()> {
    let tmp_path = create_unique_tmp_path(target_path)?;

    let write_res = (|| -> std::io::Result<()> {
        let mut file = File::create(&tmp_path)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(Error::Io(err));
    }

    if let Err(err) = fs::rename(&tmp_path, target_path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(Error::Io(err));
    }

    Ok(())
}

pub(crate) fn sum_file_stats(files: &[DataFileEntry]) -> Result<(u64, u64)> {
    let mut rows: u64 = 0;
    let mut bytes: u64 = 0;
    for file in files {
        rows = rows.checked_add(file.record_count).ok_or_else(|| {
            Error::data("sum_file_stats", "snapshot record count counter overflow")
        })?;
        bytes = bytes
            .checked_add(file.file_size_in_bytes)
            .ok_or_else(|| Error::data("sum_file_stats", "snapshot file size counter overflow"))?;
    }
    Ok((rows, bytes))
}

pub(crate) fn parse_snapshot_totals(snapshot: &SnapshotV2) -> Option<SnapshotTotals> {
    let total_data_files = snapshot
        .summary
        .get("total-data-files")?
        .parse::<u64>()
        .ok()?;
    let total_records = snapshot.summary.get("total-records")?.parse::<u64>().ok()?;
    let total_files_size = snapshot
        .summary
        .get("total-files-size")?
        .parse::<u64>()
        .ok()?;
    Some(SnapshotTotals {
        total_data_files,
        total_records,
        total_files_size,
    })
}

fn parse_usize_property(
    properties: &BTreeMap<String, String>,
    key: &str,
    default: usize,
) -> Result<usize> {
    let Some(raw) = properties.get(key) else {
        return Ok(default);
    };
    raw.parse::<usize>().map_err(|_| {
        Error::data(
            "TableMetadataV2::with_appended_snapshot",
            format!("invalid integer value for table property `{key}`"),
        )
    })
}

fn resolve_snapshot_totals(
    parent_snapshot: Option<&SnapshotV2>,
    explicit: Option<SnapshotTotals>,
    added_file_count: u64,
    added_records: u64,
    added_bytes: u64,
) -> Result<SnapshotTotals> {
    if let Some(totals) = explicit {
        return Ok(totals);
    }
    let prior = if let Some(parent) = parent_snapshot {
        parse_snapshot_totals(parent).ok_or_else(|| {
            Error::data(
                "TableMetadataV2::with_appended_snapshot",
                "parent snapshot summary is missing valid total metrics",
            )
        })?
    } else {
        SnapshotTotals {
            total_data_files: 0,
            total_records: 0,
            total_files_size: 0,
        }
    };
    Ok(SnapshotTotals {
        total_data_files: prior
            .total_data_files
            .checked_add(added_file_count)
            .ok_or_else(|| {
                Error::data(
                    "TableMetadataV2::with_appended_snapshot",
                    "total data file count overflow",
                )
            })?,
        total_records: prior
            .total_records
            .checked_add(added_records)
            .ok_or_else(|| {
                Error::data(
                    "TableMetadataV2::with_appended_snapshot",
                    "total record count overflow",
                )
            })?,
        total_files_size: prior
            .total_files_size
            .checked_add(added_bytes)
            .ok_or_else(|| {
                Error::data(
                    "TableMetadataV2::with_appended_snapshot",
                    "total file size overflow",
                )
            })?,
    })
}

fn prune_vec_to_max<T>(items: &mut Vec<T>, max_len: usize) {
    if items.len() > max_len {
        let excess = items.len() - max_len;
        items.drain(..excess);
    }
}

fn hash_str(hasher: &mut Sha256, value: &str) {
    let bytes = value.as_bytes();
    let len = u32::try_from(bytes.len()).unwrap_or(u32::MAX);
    hasher.update(len.to_be_bytes());
    hasher.update(bytes);
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len().saturating_mul(2));
    for &b in bytes {
        out.push(char::from(HEX[usize::from(b >> 4)]));
        out.push(char::from(HEX[usize::from(b & 0x0f)]));
    }
    out
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use arrow_schema::Schema;
    use unbak_core::{TableId, TargetSchema, WriteMode};
    use unbak_types::LogicalType;

    use super::*;
    use crate::type_mapper::IcebergTypeMapper;

    #[test]
    fn table_uuid_and_snapshot_id_are_deterministic_and_valid() {
        let uuid_a = deterministic_table_uuid("unbak_lake", "dbo", "patients");
        let uuid_b = deterministic_table_uuid("unbak_lake", "dbo", "patients");
        let uuid_c = deterministic_table_uuid("unbak_lake", "dbo", "orders");
        assert_eq!(uuid_a, uuid_b);
        assert_ne!(uuid_a, uuid_c);
        assert_eq!(uuid_a.len(), 36);
        assert_eq!(uuid_a.as_bytes()[14], b'5');

        let snap_a = deterministic_snapshot_id(&uuid_a, 1, "run-1", &[]);
        let snap_b = deterministic_snapshot_id(&uuid_a, 1, "run-1", &[]);
        let snap_c = deterministic_snapshot_id(&uuid_a, 2, "run-1", &[]);
        assert!(snap_a > 0);
        assert_eq!(snap_a, snap_b);
        assert_ne!(snap_a, snap_c);
    }

    #[test]
    fn metadata_v2_serializes_required_spec_fields_and_roundtrips() {
        let mapper = IcebergTypeMapper;
        let arrow_schema = Arc::new(Schema::new(vec![
            LogicalType::Int64.to_arrow_field("id", false).expect("id"),
            LogicalType::Utf8
                .to_arrow_field("label", true)
                .expect("lbl"),
        ]));
        let target = TargetSchema {
            table: TableId::new("dbo", "events"),
            arrow_schema,
            primary_key: vec!["id".to_owned()],
            destination_naming: None,
        };
        let iceberg_schema = mapper
            .build_iceberg_schema(&target, WriteMode::Raw)
            .expect("iceberg schema");

        let uuid = deterministic_table_uuid("lake", "dbo", "events");
        let v0 = TableMetadataV2::new_empty(
            uuid,
            "/warehouse/dbo/events",
            iceberg_schema,
            1_700_000_000_000,
        )
        .expect("v0");
        assert_eq!(v0.format_version, 2);
        assert_eq!(v0.last_sequence_number, 0);
        assert_eq!(v0.last_column_id, 2);
        assert_eq!(v0.current_snapshot_id, None);

        let data_file = DataFileEntry {
            file_path: "/warehouse/dbo/events/data/p1-000000.parquet".to_owned(),
            file_format: "PARQUET".to_owned(),
            record_count: 10,
            file_size_in_bytes: 512,
            partition: BTreeMap::new(),
            column_metrics: vec![
                ColumnMetric {
                    field_id: 1,
                    column_size_bytes: 200,
                    value_count: 10,
                    null_value_count: 0,
                    nan_value_count: 0,
                },
                ColumnMetric {
                    field_id: 2,
                    column_size_bytes: 312,
                    value_count: 10,
                    null_value_count: 2,
                    nan_value_count: 0,
                },
            ],
        };

        let seq = v0.next_sequence_number().expect("seq");
        let snap_id = deterministic_snapshot_id(
            &v0.table_uuid,
            seq,
            "run-01",
            std::slice::from_ref(&data_file),
        );
        let (v1, snap) = v0
            .with_appended_snapshot(&SnapshotCommitParams {
                previous_metadata_file: "/warehouse/dbo/events/metadata/v0-abc.metadata.json",
                snapshot_id: snap_id,
                sequence_number: seq,
                manifest_list_path: "/warehouse/dbo/events/metadata/snap-1.manifest.json",
                added_files: std::slice::from_ref(&data_file),
                totals: None,
                run_id: "run-01",
                partitions_committed: 1,
                timestamp_ms: 1_700_000_001_000,
            })
            .expect("v1");

        assert_eq!(v1.last_sequence_number, 1);
        assert_eq!(v1.current_snapshot_id, Some(snap.snapshot_id));
        assert_eq!(v1.snapshots.len(), 1);
        assert_eq!(v1.snapshot_log.len(), 1);
        assert_eq!(v1.metadata_log.len(), 1);
        assert_eq!(
            v1.snapshots[0]
                .summary
                .get("added-records")
                .map(String::as_str),
            Some("10")
        );

        let json = serde_json::to_string_pretty(&v1).expect("serialize");
        assert!(json.contains("\"format-version\": 2"));
        assert!(json.contains("\"table-uuid\""));
        assert!(json.contains("\"last-sequence-number\": 1"));
        assert!(json.contains("\"last-column-id\": 2"));
        assert!(json.contains("\"partition-specs\""));
        assert!(json.contains("\"current-snapshot-id\""));
        assert!(json.contains("\"snapshot-log\""));
        assert!(json.contains("\"metadata-log\""));

        let parsed: TableMetadataV2 = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(parsed, v1);
    }

    #[test]
    fn load_current_manifest_rejects_path_escaping_metadata_dir() {
        let base = std::env::temp_dir().join(format!(
            "unbak-iceberg-manifest-escape-{}",
            std::process::id()
        ));
        let table_dir = base.join("dbo").join("events");
        let meta_dir = table_dir.join("metadata");
        fs::create_dir_all(&meta_dir).expect("mkdir");

        // Place a valid manifest JSON *outside* `<table_location>/metadata/`.
        let outside_manifest = SnapshotManifest {
            format_version: ICEBERG_FORMAT_VERSION,
            snapshot_id: 42,
            sequence_number: 1,
            schema_id: 0,
            data_files: Vec::new(),
            manifests: Vec::new(),
        };
        let outside_path = base.join("outside.manifest.json");
        fs::write(
            &outside_path,
            serde_json::to_vec(&outside_manifest).expect("json"),
        )
        .expect("write outside");

        let mapper = IcebergTypeMapper;
        let arrow_schema = Arc::new(Schema::new(vec![
            LogicalType::Int64.to_arrow_field("id", false).expect("id"),
        ]));
        let target = TargetSchema {
            table: TableId::new("dbo", "events"),
            arrow_schema,
            primary_key: vec!["id".to_owned()],
            destination_naming: None,
        };
        let iceberg_schema = mapper
            .build_iceberg_schema(&target, WriteMode::Raw)
            .expect("schema");
        let v0 = TableMetadataV2::new_empty(
            deterministic_table_uuid("lake", "dbo", "events"),
            table_dir.to_str().expect("utf8"),
            iceberg_schema,
            1_700_000_000_000,
        )
        .expect("v0");
        let (v1, _) = v0
            .with_appended_snapshot(&SnapshotCommitParams {
                previous_metadata_file: "v0.metadata.json",
                snapshot_id: 42,
                sequence_number: 1,
                manifest_list_path: outside_path.to_str().expect("utf8"),
                added_files: &[],
                totals: None,
                run_id: "run-1",
                partitions_committed: 0,
                timestamp_ms: 1_700_000_001_000,
            })
            .expect("v1");

        let err = v1
            .load_current_manifest()
            .expect_err("manifest outside metadata dir must be rejected");
        assert!(matches!(err, Error::InvalidInput { .. }));

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn metadata_and_manifest_validation_overflow_and_atomic_write_errors() {
        let mapper = IcebergTypeMapper;
        let arrow_schema = Arc::new(Schema::new(vec![
            LogicalType::Int64.to_arrow_field("id", false).expect("id"),
        ]));
        let target = TargetSchema {
            table: TableId::new("dbo", "events"),
            arrow_schema,
            primary_key: vec!["id".to_owned()],
            destination_naming: None,
        };
        let valid_schema = mapper
            .build_iceberg_schema(&target, WriteMode::Raw)
            .expect("schema");

        // TableMetadataV2::new_empty rejects empty uuid, empty location, and empty fields.
        assert!(TableMetadataV2::new_empty("", "/wh", valid_schema.clone(), 0).is_err());
        assert!(TableMetadataV2::new_empty("uuid-1", "", valid_schema.clone(), 0).is_err());
        let empty_schema = IcebergSchema {
            schema_type: "struct".to_owned(),
            schema_id: 0,
            identifier_field_ids: vec![],
            fields: vec![],
        };
        assert!(TableMetadataV2::new_empty("uuid-1", "/wh", empty_schema, 0).is_err());

        // Sequence number overflow and mismatch.
        let mut meta = TableMetadataV2::new_empty("uuid-1", "/wh", valid_schema, 1_700_000_000_000)
            .expect("v0");
        assert!(meta.current_snapshot().is_none());
        assert!(meta.load_current_manifest().expect("no snap").is_none());

        let wrong_seq = meta.clone().with_appended_snapshot(&SnapshotCommitParams {
            previous_metadata_file: "v0.json",
            snapshot_id: 1,
            sequence_number: 99,
            manifest_list_path: "snap-1.manifest.json",
            added_files: &[],
            totals: None,
            run_id: "r1",
            partitions_committed: 0,
            timestamp_ms: 1_700_000_001_000,
        });
        assert!(matches!(wrong_seq, Err(Error::InvalidInput { .. })));

        // Record count and file size overflow in sum_file_stats.
        let max_rows_file = DataFileEntry {
            file_path: "a.parquet".to_owned(),
            file_format: "PARQUET".to_owned(),
            record_count: u64::MAX,
            file_size_in_bytes: 10,
            partition: BTreeMap::new(),
            column_metrics: vec![],
        };
        let one_row_file = DataFileEntry {
            file_path: "b.parquet".to_owned(),
            file_format: "PARQUET".to_owned(),
            record_count: 1,
            file_size_in_bytes: u64::MAX,
            partition: BTreeMap::new(),
            column_metrics: vec![],
        };
        assert!(sum_file_stats(&[max_rows_file.clone(), one_row_file.clone()]).is_err());
        let small_rows_max_bytes = DataFileEntry {
            record_count: 1,
            file_size_in_bytes: u64::MAX,
            ..max_rows_file
        };
        assert!(sum_file_stats(&[small_rows_max_bytes, one_row_file]).is_err());

        // Sequence number overflow at i64::MAX.
        meta.last_sequence_number = i64::MAX;
        assert!(meta.next_sequence_number().is_err());

        // Missing snapshot ID referenced by current_snapshot_id.
        meta.last_sequence_number = 1;
        meta.current_snapshot_id = Some(999_999);
        assert!(meta.current_snapshot().is_none());
        assert!(matches!(
            meta.load_current_manifest(),
            Err(Error::InvalidInput { .. })
        ));
    }

    #[test]
    fn metadata_and_manifest_file_loading_and_atomic_write_reject_corrupt_and_io_errors() {
        let mapper = IcebergTypeMapper;
        let arrow_schema = Arc::new(Schema::new(vec![
            LogicalType::Int64.to_arrow_field("id", false).expect("id"),
        ]));
        let target = TargetSchema {
            table: TableId::new("dbo", "events"),
            arrow_schema,
            primary_key: vec!["id".to_owned()],
            destination_naming: None,
        };
        let valid_schema = mapper
            .build_iceberg_schema(&target, WriteMode::Raw)
            .expect("schema");
        let meta = TableMetadataV2::new_empty("uuid-1", "/wh", valid_schema, 1_700_000_000_000)
            .expect("v0");

        // Corrupt JSON & wrong format-version for both metadata and manifest files.
        let base =
            std::env::temp_dir().join(format!("unbak-iceberg-meta-errors-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).expect("mkdir");

        let bad_json = base.join("bad.json");
        fs::write(&bad_json, b"{not valid json").expect("write bad json");
        assert!(matches!(
            TableMetadataV2::load_from_file(&bad_json),
            Err(Error::InvalidInput { .. })
        ));
        assert!(matches!(
            SnapshotManifest::load_from_file(&bad_json),
            Err(Error::InvalidInput { .. })
        ));

        let mut v1_meta = meta.clone();
        v1_meta.format_version = 1;
        let v1_meta_path = base.join("v1.metadata.json");
        fs::write(&v1_meta_path, serde_json::to_vec(&v1_meta).expect("json")).expect("write");
        assert!(matches!(
            TableMetadataV2::load_from_file(&v1_meta_path),
            Err(Error::InvalidInput { .. })
        ));

        let v1_manifest = SnapshotManifest {
            format_version: 1,
            snapshot_id: 1,
            sequence_number: 1,
            schema_id: 0,
            data_files: vec![],
            manifests: vec![],
        };
        let v1_manifest_path = base.join("v1.manifest.json");
        fs::write(
            &v1_manifest_path,
            serde_json::to_vec(&v1_manifest).expect("json"),
        )
        .expect("write");
        assert!(matches!(
            SnapshotManifest::load_from_file(&v1_manifest_path),
            Err(Error::InvalidInput { .. })
        ));

        // create_unique_tmp_path rejects root path (no parent/filename) and empty path.
        assert!(create_unique_tmp_path(Path::new("/")).is_err());
        assert!(create_unique_tmp_path(Path::new("")).is_err());
        #[cfg(unix)]
        {
            use std::ffi::OsString;
            use std::os::unix::ffi::OsStringExt;
            let non_utf8 = base.join(OsString::from_vec(vec![0xff, 0xfe]));
            assert!(create_unique_tmp_path(&non_utf8).is_err());
        }

        // atomic_write_bytes cleans up on create/write failure (missing parent dir).
        let missing_dir_target = base.join("nonexistent_dir").join("file.json");
        assert!(matches!(
            atomic_write_bytes(&missing_dir_target, b"{}"),
            Err(Error::Io(_))
        ));

        // atomic_write_bytes cleans up on rename failure (target is a non-empty directory).
        let blocking_dir = base.join("blocking_dir");
        fs::create_dir_all(&blocking_dir).expect("mkdir blocking");
        fs::write(blocking_dir.join("child"), b"x").expect("write child");
        assert!(matches!(
            atomic_write_bytes(&blocking_dir, b"{}"),
            Err(Error::Io(_))
        ));

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn legacy_single_file_manifest_loads_exact_data_files() {
        let base = std::env::temp_dir().join(format!(
            "unbak-iceberg-legacy-manifest-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&base);
        let table_dir = base.join("dbo").join("legacy_tbl");
        let meta_dir = table_dir.join("metadata");
        fs::create_dir_all(&meta_dir).expect("mkdir");

        let expected_files = vec![
            DataFileEntry {
                file_path: table_dir
                    .join("data/run1-p0-000000.parquet")
                    .to_string_lossy()
                    .into_owned(),
                file_format: "PARQUET".to_owned(),
                record_count: 15,
                file_size_in_bytes: 1024,
                partition: BTreeMap::new(),
                column_metrics: vec![ColumnMetric {
                    field_id: 1,
                    column_size_bytes: 256,
                    value_count: 15,
                    null_value_count: 0,
                    nan_value_count: 0,
                }],
            },
            DataFileEntry {
                file_path: table_dir
                    .join("data/run1-p1-000000.parquet")
                    .to_string_lossy()
                    .into_owned(),
                file_format: "PARQUET".to_owned(),
                record_count: 25,
                file_size_in_bytes: 2048,
                partition: BTreeMap::new(),
                column_metrics: vec![ColumnMetric {
                    field_id: 1,
                    column_size_bytes: 512,
                    value_count: 25,
                    null_value_count: 1,
                    nan_value_count: 0,
                }],
            },
        ];

        // Hand-craft a legacy single-file manifest JSON with `data-files` and NO `manifests` key.
        let legacy_json = serde_json::json!({
            "format-version": ICEBERG_FORMAT_VERSION,
            "snapshot-id": 77,
            "sequence-number": 1,
            "schema-id": 0,
            "data-files": expected_files,
        });
        let legacy_manifest_path = meta_dir.join("snap-77-v1.manifest.json");
        fs::write(
            &legacy_manifest_path,
            serde_json::to_vec_pretty(&legacy_json).expect("json"),
        )
        .expect("write legacy manifest");

        let mapper = IcebergTypeMapper;
        let arrow_schema = Arc::new(Schema::new(vec![
            LogicalType::Int64.to_arrow_field("id", false).expect("id"),
        ]));
        let target = TargetSchema {
            table: TableId::new("dbo", "legacy_tbl"),
            arrow_schema,
            primary_key: vec!["id".to_owned()],
            destination_naming: None,
        };
        let iceberg_schema = mapper
            .build_iceberg_schema(&target, WriteMode::Raw)
            .expect("schema");
        let v0 = TableMetadataV2::new_empty(
            deterministic_table_uuid("lake", "dbo", "legacy_tbl"),
            table_dir.to_str().expect("utf8"),
            iceberg_schema,
            1_700_000_000_000,
        )
        .expect("v0");
        let (v1, _) = v0
            .with_appended_snapshot(&SnapshotCommitParams {
                previous_metadata_file: "v0.metadata.json",
                snapshot_id: 77,
                sequence_number: 1,
                manifest_list_path: legacy_manifest_path.to_str().expect("utf8"),
                added_files: &expected_files,
                totals: None,
                run_id: "legacy-run",
                partitions_committed: 2,
                timestamp_ms: 1_700_000_001_000,
            })
            .expect("v1");

        let loaded = v1
            .load_current_manifest()
            .expect("load legacy manifest")
            .expect("manifest exists");
        assert_eq!(loaded.manifests, Vec::new());
        assert_eq!(loaded.data_files, expected_files);

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn load_current_manifest_rejects_delta_manifest_path_escaping_metadata_dir() {
        let base =
            std::env::temp_dir().join(format!("unbak-iceberg-delta-escape-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let table_dir = base.join("dbo").join("events");
        let meta_dir = table_dir.join("metadata");
        fs::create_dir_all(&meta_dir).expect("mkdir");

        // Write a valid DeltaManifest *outside* `<table_location>/metadata/`.
        let outside_delta = DeltaManifest {
            format_version: ICEBERG_FORMAT_VERSION,
            snapshot_id: 99,
            sequence_number: 1,
            schema_id: 0,
            data_files: Vec::new(),
        };
        let outside_delta_path = base.join("escaped-delta.json");
        fs::write(
            &outside_delta_path,
            serde_json::to_vec(&outside_delta).expect("json"),
        )
        .expect("write outside delta");

        // Write a SnapshotManifest *inside* `metadata/` referencing the escaping delta manifest.
        let manifest_list = SnapshotManifest {
            format_version: ICEBERG_FORMAT_VERSION,
            snapshot_id: 99,
            sequence_number: 1,
            schema_id: 0,
            data_files: Vec::new(),
            manifests: vec![ManifestFileRef {
                manifest_path: outside_delta_path.to_str().expect("utf8").to_owned(),
                sequence_number: 1,
                added_files_count: 0,
                added_rows_count: 0,
                added_bytes_count: 0,
            }],
        };
        let manifest_list_path = manifest_list.write_atomic(&meta_dir).expect("write list");

        let mapper = IcebergTypeMapper;
        let arrow_schema = Arc::new(Schema::new(vec![
            LogicalType::Int64.to_arrow_field("id", false).expect("id"),
        ]));
        let target = TargetSchema {
            table: TableId::new("dbo", "events"),
            arrow_schema,
            primary_key: vec!["id".to_owned()],
            destination_naming: None,
        };
        let iceberg_schema = mapper
            .build_iceberg_schema(&target, WriteMode::Raw)
            .expect("schema");
        let v0 = TableMetadataV2::new_empty(
            deterministic_table_uuid("lake", "dbo", "events"),
            table_dir.to_str().expect("utf8"),
            iceberg_schema,
            1_700_000_000_000,
        )
        .expect("v0");
        let (v1, _) = v0
            .with_appended_snapshot(&SnapshotCommitParams {
                previous_metadata_file: "v0.metadata.json",
                snapshot_id: 99,
                sequence_number: 1,
                manifest_list_path: manifest_list_path.to_str().expect("utf8"),
                added_files: &[],
                totals: None,
                run_id: "run-escape",
                partitions_committed: 0,
                timestamp_ms: 1_700_000_001_000,
            })
            .expect("v1");

        let err = v1
            .load_current_manifest()
            .expect_err("delta manifest outside metadata dir must be rejected");
        assert!(matches!(err, Error::InvalidInput { .. }));

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn with_appended_snapshot_enforces_retention_caps_and_incremental_totals() {
        let mapper = IcebergTypeMapper;
        let arrow_schema = Arc::new(Schema::new(vec![
            LogicalType::Int64.to_arrow_field("id", false).expect("id"),
        ]));
        let target = TargetSchema {
            table: TableId::new("dbo", "bounded"),
            arrow_schema,
            primary_key: vec!["id".to_owned()],
            destination_naming: None,
        };
        let iceberg_schema = mapper
            .build_iceberg_schema(&target, WriteMode::Raw)
            .expect("schema");
        let mut meta = TableMetadataV2::new_empty(
            deterministic_table_uuid("lake", "dbo", "bounded"),
            "/warehouse/dbo/bounded",
            iceberg_schema,
            1_700_000_000_000,
        )
        .expect("v0");
        meta.properties.insert(
            PROP_METADATA_PREVIOUS_VERSIONS_MAX.to_owned(),
            "3".to_owned(),
        );
        meta.properties
            .insert(PROP_MAX_SNAPSHOTS.to_owned(), "4".to_owned());
        meta.properties
            .insert(PROP_MAX_SNAPSHOT_LOG.to_owned(), "5".to_owned());

        for seq in 1..=10_i64 {
            let file = DataFileEntry {
                file_path: format!("/warehouse/dbo/bounded/data/f-{seq}.parquet"),
                file_format: "PARQUET".to_owned(),
                record_count: 10,
                file_size_in_bytes: 100,
                partition: BTreeMap::new(),
                column_metrics: Vec::new(),
            };
            let prev_file = format!("/warehouse/dbo/bounded/metadata/v{}.metadata.json", seq - 1);
            let manifest_path =
                format!("/warehouse/dbo/bounded/metadata/snap-{seq}-v{seq}.manifest.json");
            let (next_meta, snap) = meta
                .with_appended_snapshot(&SnapshotCommitParams {
                    previous_metadata_file: &prev_file,
                    snapshot_id: seq * 100,
                    sequence_number: seq,
                    manifest_list_path: &manifest_path,
                    added_files: std::slice::from_ref(&file),
                    totals: None,
                    run_id: "run-bounded",
                    partitions_committed: 1,
                    timestamp_ms: 1_700_000_000_000 + seq * 1_000,
                })
                .expect("append");
            meta = next_meta;

            assert_eq!(
                snap.summary.get("total-data-files").map(String::as_str),
                Some(seq.to_string().as_str())
            );
            assert_eq!(
                snap.summary.get("total-records").map(String::as_str),
                Some((seq * 10).to_string().as_str())
            );
            assert_eq!(
                snap.summary.get("total-files-size").map(String::as_str),
                Some((seq * 100).to_string().as_str())
            );
            assert!(meta.current_snapshot().is_some());
        }

        assert_eq!(meta.metadata_log.len(), 3);
        assert_eq!(meta.snapshots.len(), 4);
        assert_eq!(meta.snapshot_log.len(), 5);
        assert_eq!(meta.current_snapshot_id, Some(1000));
        assert_eq!(meta.snapshots.last().map(|s| s.snapshot_id), Some(1000));
        assert_eq!(
            meta.metadata_log.last().map(|m| m.metadata_file.as_str()),
            Some("/warehouse/dbo/bounded/metadata/v9.metadata.json")
        );
    }

    #[test]
    fn delta_manifest_validation_rejects_corrupt_json_and_wrong_version() {
        let base =
            std::env::temp_dir().join(format!("unbak-iceberg-delta-errors-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).expect("mkdir");

        let bad_json = base.join("bad-delta.json");
        fs::write(&bad_json, b"{invalid").expect("write");
        assert!(matches!(
            DeltaManifest::load_from_file(&bad_json),
            Err(Error::InvalidInput { .. })
        ));

        let v1_delta = DeltaManifest {
            format_version: 1,
            snapshot_id: 1,
            sequence_number: 1,
            schema_id: 0,
            data_files: Vec::new(),
        };
        let v1_path = base.join("v1-delta.json");
        fs::write(&v1_path, serde_json::to_vec(&v1_delta).expect("json")).expect("write");
        assert!(matches!(
            DeltaManifest::load_from_file(&v1_path),
            Err(Error::InvalidInput { .. })
        ));

        let _ = fs::remove_dir_all(&base);
    }

    fn build_single_col_v0_metadata(table_dir: &Path) -> TableMetadataV2 {
        let mapper = IcebergTypeMapper;
        let arrow_schema = Arc::new(Schema::new(vec![
            LogicalType::Int64.to_arrow_field("id", false).expect("id"),
        ]));
        let target = TargetSchema {
            table: TableId::new("dbo", "events"),
            arrow_schema,
            primary_key: vec!["id".to_owned()],
            destination_naming: None,
        };
        let iceberg_schema = mapper
            .build_iceberg_schema(&target, WriteMode::Raw)
            .expect("schema");
        TableMetadataV2::new_empty(
            deterministic_table_uuid("lake", "dbo", "events"),
            table_dir.to_str().expect("utf8"),
            iceberg_schema,
            1_700_000_000_000,
        )
        .expect("v0")
    }

    #[test]
    fn load_current_manifest_paths_reads_empty_two_tier_and_legacy_manifests() {
        let base = std::env::temp_dir().join(format!(
            "unbak-iceberg-path-only-scan-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&base);
        let table_dir = base.join("dbo").join("events");
        let meta_dir = table_dir.join("metadata");
        fs::create_dir_all(&meta_dir).expect("mkdir meta");

        let v0 = build_single_col_v0_metadata(&table_dir);
        assert!(
            v0.load_current_manifest_paths()
                .expect("empty table paths")
                .is_empty()
        );

        let delta1 = DeltaManifest {
            format_version: ICEBERG_FORMAT_VERSION,
            snapshot_id: 10,
            sequence_number: 1,
            schema_id: 0,
            data_files: vec![DataFileEntry {
                file_path: "/warehouse/dbo/events/data/run1-p0.parquet".to_owned(),
                file_format: "PARQUET".to_owned(),
                record_count: 10,
                file_size_in_bytes: 512,
                partition: BTreeMap::from([("day".to_owned(), "2026-01-01".to_owned())]),
                column_metrics: vec![ColumnMetric {
                    field_id: 1,
                    column_size_bytes: 128,
                    value_count: 10,
                    null_value_count: 0,
                    nan_value_count: 0,
                }],
            }],
        };
        let delta1_path = delta1.write_atomic(&meta_dir).expect("write delta1");
        let delta2 = DeltaManifest {
            format_version: ICEBERG_FORMAT_VERSION,
            snapshot_id: 20,
            sequence_number: 2,
            schema_id: 0,
            data_files: vec![DataFileEntry {
                file_path: "/warehouse/dbo/events/data/run2-p0.parquet".to_owned(),
                file_format: "PARQUET".to_owned(),
                record_count: 20,
                file_size_in_bytes: 1024,
                partition: BTreeMap::new(),
                column_metrics: Vec::new(),
            }],
        };
        let delta2_path = delta2.write_atomic(&meta_dir).expect("write delta2");
        let manifest_list = SnapshotManifest {
            format_version: ICEBERG_FORMAT_VERSION,
            snapshot_id: 20,
            sequence_number: 2,
            schema_id: 0,
            data_files: Vec::new(),
            manifests: vec![
                ManifestFileRef {
                    manifest_path: delta1_path.to_str().expect("utf8").to_owned(),
                    sequence_number: 1,
                    added_files_count: 1,
                    added_rows_count: 10,
                    added_bytes_count: 512,
                },
                ManifestFileRef {
                    manifest_path: delta2_path.to_str().expect("utf8").to_owned(),
                    sequence_number: 2,
                    added_files_count: 1,
                    added_rows_count: 20,
                    added_bytes_count: 1024,
                },
            ],
        };
        let manifest_list_path = manifest_list.write_atomic(&meta_dir).expect("write list");
        let (v1, _) = v0
            .clone()
            .with_appended_snapshot(&SnapshotCommitParams {
                previous_metadata_file: "v0.metadata.json",
                snapshot_id: 20,
                sequence_number: 1,
                manifest_list_path: manifest_list_path.to_str().expect("utf8"),
                added_files: &[],
                totals: None,
                run_id: "run-two-tier",
                partitions_committed: 2,
                timestamp_ms: 1_700_000_001_000,
            })
            .expect("v1");
        assert_eq!(
            v1.load_current_manifest_paths().expect("two-tier paths"),
            BTreeSet::from([
                "/warehouse/dbo/events/data/run1-p0.parquet".to_owned(),
                "/warehouse/dbo/events/data/run2-p0.parquet".to_owned(),
            ])
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn load_current_manifest_paths_reads_legacy_single_file_manifest() {
        let base = std::env::temp_dir().join(format!(
            "unbak-iceberg-path-only-legacy-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&base);
        let table_dir = base.join("dbo").join("events");
        let meta_dir = table_dir.join("metadata");
        fs::create_dir_all(&meta_dir).expect("mkdir meta");

        let v0 = build_single_col_v0_metadata(&table_dir);
        let legacy_manifest = SnapshotManifest {
            format_version: ICEBERG_FORMAT_VERSION,
            snapshot_id: 30,
            sequence_number: 1,
            schema_id: 0,
            data_files: vec![DataFileEntry {
                file_path: "/warehouse/dbo/events/data/legacy-p0.parquet".to_owned(),
                file_format: "PARQUET".to_owned(),
                record_count: 5,
                file_size_in_bytes: 256,
                partition: BTreeMap::new(),
                column_metrics: Vec::new(),
            }],
            manifests: Vec::new(),
        };
        let legacy_path = legacy_manifest
            .write_atomic(&meta_dir)
            .expect("write legacy");
        let (v_legacy, _) = v0
            .with_appended_snapshot(&SnapshotCommitParams {
                previous_metadata_file: "v0.metadata.json",
                snapshot_id: 30,
                sequence_number: 1,
                manifest_list_path: legacy_path.to_str().expect("utf8"),
                added_files: &[],
                totals: None,
                run_id: "run-legacy",
                partitions_committed: 1,
                timestamp_ms: 1_700_000_002_000,
            })
            .expect("v_legacy");
        assert_eq!(
            v_legacy
                .load_current_manifest_paths()
                .expect("legacy paths"),
            BTreeSet::from(["/warehouse/dbo/events/data/legacy-p0.parquet".to_owned()])
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn load_current_manifest_paths_rejects_escaping_paths() {
        let base = std::env::temp_dir().join(format!(
            "unbak-iceberg-path-only-escape-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&base);
        let table_dir = base.join("dbo").join("events");
        let meta_dir = table_dir.join("metadata");
        fs::create_dir_all(&meta_dir).expect("mkdir meta");

        let v0 = build_single_col_v0_metadata(&table_dir);
        let outside_list = base.join("outside.manifest.json");
        let dummy_manifest = SnapshotManifest {
            format_version: ICEBERG_FORMAT_VERSION,
            snapshot_id: 40,
            sequence_number: 1,
            schema_id: 0,
            data_files: Vec::new(),
            manifests: Vec::new(),
        };
        fs::write(
            &outside_list,
            serde_json::to_vec(&dummy_manifest).expect("json"),
        )
        .expect("write outside list");
        let (v_escape_list, _) = v0
            .clone()
            .with_appended_snapshot(&SnapshotCommitParams {
                previous_metadata_file: "v0.metadata.json",
                snapshot_id: 40,
                sequence_number: 1,
                manifest_list_path: outside_list.to_str().expect("utf8"),
                added_files: &[],
                totals: None,
                run_id: "run-escape-list",
                partitions_committed: 0,
                timestamp_ms: 1_700_000_003_000,
            })
            .expect("v_escape_list");
        assert!(matches!(
            v_escape_list.load_current_manifest_paths(),
            Err(Error::InvalidInput { .. })
        ));

        let outside_delta = base.join("outside-delta.json");
        let dummy_delta = DeltaManifest {
            format_version: ICEBERG_FORMAT_VERSION,
            snapshot_id: 50,
            sequence_number: 1,
            schema_id: 0,
            data_files: Vec::new(),
        };
        fs::write(
            &outside_delta,
            serde_json::to_vec(&dummy_delta).expect("json"),
        )
        .expect("write outside delta");
        let escaping_list = SnapshotManifest {
            format_version: ICEBERG_FORMAT_VERSION,
            snapshot_id: 50,
            sequence_number: 1,
            schema_id: 0,
            data_files: Vec::new(),
            manifests: vec![ManifestFileRef {
                manifest_path: outside_delta.to_str().expect("utf8").to_owned(),
                sequence_number: 1,
                added_files_count: 0,
                added_rows_count: 0,
                added_bytes_count: 0,
            }],
        };
        let escaping_list_path = escaping_list
            .write_atomic(&meta_dir)
            .expect("write escaping list");
        let (v_escape_delta, _) = v0
            .with_appended_snapshot(&SnapshotCommitParams {
                previous_metadata_file: "v0.metadata.json",
                snapshot_id: 50,
                sequence_number: 1,
                manifest_list_path: escaping_list_path.to_str().expect("utf8"),
                added_files: &[],
                totals: None,
                run_id: "run-escape-delta",
                partitions_committed: 0,
                timestamp_ms: 1_700_000_004_000,
            })
            .expect("v_escape_delta");
        assert!(matches!(
            v_escape_delta.load_current_manifest_paths(),
            Err(Error::InvalidInput { .. })
        ));

        let _ = fs::remove_dir_all(&base);
    }
}
