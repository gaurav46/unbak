//! Synthetic PHI fixture generator and planted canary leak scanner.
//!
//! Loads planted canary definitions from `testdata/factory/oracle/canaries.json`, scans Arrow
//! [`RecordBatch`]es, raw byte slices, and log/error text for any leaked canary value, and
//! generates deterministic 100% synthetic patient [`RecordBatch`]es for downstream de-identification
//! and sink tests.
//!
//! # Data safety (ADR 0009)
//!
//! - Every canary value is wrapped inside [`unbak_core::Sensitive`].
//! - [`CanaryHit`] and [`CanaryLeakError`] report only `(canary_id, location)` and hit counts —
//!   never the raw canary string itself.
//! - [`SyntheticPatientBatch`] generates only SSA-invalid `900-[1-4][0-9]-xxxx` SSNs (plus
//!   optional `900-00-0001..=0005` planted canaries) and RFC 2606 `@synthetic.invalid` emails.

use std::collections::BTreeSet;
use std::fmt;
use std::fs;
use std::path::Path;
use std::sync::Arc;

use arrow_array::builder::{
    Date32Builder, Int32Builder, StringBuilder, TimestampMicrosecondBuilder,
};
use arrow_array::{
    Array, ArrayRef, BinaryArray, FixedSizeBinaryArray, LargeBinaryArray, LargeStringArray,
    RecordBatch, StringArray,
};
use arrow_schema::{DataType, Schema, SchemaRef};
use serde::Deserialize;
use thiserror::Error;
use unbak_core::Sensitive;
use unbak_types::LogicalType;

use crate::error::{Result, TestkitError};
use crate::oracle::{days_from_civil, p0_canaries_path, parse_iso8601_timestamp_micros};

/// Supported `format_version` for `canaries.json`.
pub const CANARIES_FORMAT_VERSION: u32 = 1;

const PLANTED_CANARY_ROWS: [(&str, &str, &str, &str, &str, i32); 5] = [
    (
        "CanaryAlpha",
        "SyntheticOne",
        "900-00-0001",
        "CANARY-MRN-00001",
        "canary1@synthetic.invalid",
        1971,
    ),
    (
        "CanaryBravo",
        "SyntheticTwo",
        "900-00-0002",
        "CANARY-MRN-00002",
        "canary2@synthetic.invalid",
        1972,
    ),
    (
        "CanaryCharlie",
        "SyntheticThree",
        "900-00-0003",
        "CANARY-MRN-00003",
        "canary3@synthetic.invalid",
        1973,
    ),
    (
        "CanaryDelta",
        "SyntheticFour",
        "900-00-0004",
        "CANARY-MRN-00004",
        "canary4@synthetic.invalid",
        1974,
    ),
    (
        "CanaryEcho",
        "SyntheticFive",
        "900-00-0005",
        "CANARY-MRN-00005",
        "canary5@synthetic.invalid",
        1975,
    ),
];

/// A single planted canary entry whose raw value is wrapped in [`Sensitive`].
#[derive(Debug)]
pub struct CanaryEntry {
    /// Deterministic non-sensitive identifier (for example `"dbo.p0_synthetic_patients#1:ssn"`).
    pub canary_id: String,
    /// Origin table name.
    pub table: String,
    /// Origin synthetic patient identifier.
    pub patient_id: i32,
    /// Origin column name.
    pub column: String,
    /// Canary category (for example `"ssn"`, `"mrn"`, `"email"`, `"first_name"`, `"last_name"`).
    pub kind: String,
    value: Sensitive<String>,
}

impl CanaryEntry {
    /// Construct a new [`CanaryEntry`], wrapping the canary string inside [`Sensitive`].
    ///
    /// # Errors
    /// Returns [`TestkitError::InvalidConfig`] if `value` is empty.
    pub fn new(
        canary_id: impl Into<String>,
        table: impl Into<String>,
        patient_id: i32,
        column: impl Into<String>,
        kind: impl Into<String>,
        value: impl Into<String>,
    ) -> Result<Self> {
        let raw = value.into();
        if raw.is_empty() {
            return Err(TestkitError::InvalidConfig {
                reason: "canary value must be non-empty",
            });
        }
        Ok(Self {
            canary_id: canary_id.into(),
            table: table.into(),
            patient_id,
            column: column.into(),
            kind: kind.into(),
            value: Sensitive::new(raw),
        })
    }

    /// Borrow the underlying canary value as a [`Sensitive`] wrapper.
    pub fn value(&self) -> &Sensitive<String> {
        &self.value
    }
}

#[derive(Deserialize)]
struct CanariesDocument {
    format_version: u32,
    canary_count: usize,
    exact_values: Vec<String>,
    entries: Vec<CanaryJsonEntry>,
}

#[derive(Deserialize)]
struct CanaryJsonEntry {
    table: String,
    patient_id: i32,
    column: String,
    kind: String,
    value: String,
}

/// Collection of planted canary definitions loaded from `canaries.json`.
///
/// `Debug` prints only the canary count — never raw canary values.
pub struct CanaryRegistry {
    entries: Vec<CanaryEntry>,
}

impl fmt::Debug for CanaryRegistry {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CanaryRegistry")
            .field("canary_count", &self.entries.len())
            .finish()
    }
}

impl CanaryRegistry {
    /// Load the committed P0 canary definitions from `testdata/factory/oracle/canaries.json`.
    ///
    /// # Errors
    /// Returns [`TestkitError`] if the file cannot be read or fails validation.
    pub fn load_p0() -> Result<Self> {
        Self::from_file(p0_canaries_path())
    }

    /// Load a canary registry from a JSON file on disk.
    ///
    /// # Errors
    /// Returns [`TestkitError`] on I/O, JSON, or schema validation failure.
    pub fn from_file(path: impl AsRef<Path>) -> Result<Self> {
        let path_ref = path.as_ref();
        let json = fs::read_to_string(path_ref).map_err(|source| TestkitError::Io {
            path: path_ref.to_path_buf(),
            source,
        })?;
        Self::from_json(&json)
    }

    /// Parse a canary registry from a `canaries.json` document string.
    ///
    /// # Errors
    /// Returns [`TestkitError`] if the format version, count, or entries are invalid.
    pub fn from_json(json: &str) -> Result<Self> {
        let doc: CanariesDocument =
            serde_json::from_str(json).map_err(|source| TestkitError::Json {
                context: "canaries.json".to_owned(),
                source,
            })?;

        if doc.format_version != CANARIES_FORMAT_VERSION {
            return Err(TestkitError::UnsupportedFormatVersion {
                context: "canaries.json".to_owned(),
                expected: CANARIES_FORMAT_VERSION,
                actual: doc.format_version,
            });
        }

        if doc.canary_count != doc.entries.len() {
            return Err(TestkitError::CountMismatch {
                context: "canaries.json entries".to_owned(),
                declared: doc.canary_count,
                actual: doc.entries.len(),
            });
        }

        if doc.canary_count != doc.exact_values.len() {
            return Err(TestkitError::CountMismatch {
                context: "canaries.json exact_values".to_owned(),
                declared: doc.canary_count,
                actual: doc.exact_values.len(),
            });
        }

        if doc.entries.is_empty() {
            return Err(TestkitError::InvalidFixture {
                context: "canaries.json".to_owned(),
                reason: "canary registry must contain at least one entry".to_owned(),
            });
        }

        let exact_set: BTreeSet<&str> = doc.exact_values.iter().map(String::as_str).collect();
        let mut entries = Vec::with_capacity(doc.entries.len());
        let mut seen_values = BTreeSet::new();

        for item in doc.entries {
            if !exact_set.contains(item.value.as_str()) {
                return Err(TestkitError::InvalidFixture {
                    context: "canaries.json".to_owned(),
                    reason: format!(
                        "entry for {}#{} column `{}` is missing from exact_values",
                        item.table, item.patient_id, item.column
                    ),
                });
            }
            seen_values.insert(item.value.clone());
            let canary_id = format!("{}#{}:{}", item.table, item.patient_id, item.column);
            entries.push(CanaryEntry::new(
                canary_id,
                item.table,
                item.patient_id,
                item.column,
                item.kind,
                item.value,
            )?);
        }

        if seen_values.len() != exact_set.len() {
            return Err(TestkitError::InvalidFixture {
                context: "canaries.json".to_owned(),
                reason: "exact_values and entries do not describe the same canary set".to_owned(),
            });
        }

        Ok(Self { entries })
    }

    /// Build a registry directly from validated [`CanaryEntry`] items.
    ///
    /// # Errors
    /// Returns [`TestkitError::InvalidConfig`] if `entries` is empty.
    pub fn from_entries(entries: Vec<CanaryEntry>) -> Result<Self> {
        if entries.is_empty() {
            return Err(TestkitError::InvalidConfig {
                reason: "canary registry must contain at least one entry",
            });
        }
        Ok(Self { entries })
    }

    /// Number of canary entries registered.
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    /// Returns `true` when zero canary entries are registered.
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// Borrow all registered [`CanaryEntry`] items.
    pub fn entries(&self) -> &[CanaryEntry] {
        &self.entries
    }
}

/// Where a planted canary was detected by [`CanaryScanner`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CanaryLocation {
    /// Detected inside a cell of a single [`RecordBatch`].
    BatchCell {
        /// Zero-based row index.
        row_idx: usize,
        /// Column name.
        column_name: String,
    },
    /// Detected inside a cell of a multi-batch slice.
    BatchSliceCell {
        /// Zero-based batch index within the slice.
        batch_idx: usize,
        /// Zero-based row index within that batch.
        row_idx: usize,
        /// Column name.
        column_name: String,
    },
    /// Detected in a raw byte buffer (for example IPC bytes, JSON payload, or serialized output).
    Bytes {
        /// Caller-supplied label identifying the buffer.
        source: String,
        /// Zero-based byte offset where the canary bytes began.
        byte_offset: usize,
    },
    /// Detected in a UTF-8 text string (for example logs, traces, metrics, or error text).
    Text {
        /// Caller-supplied label identifying the text stream.
        source: String,
        /// Zero-based byte offset where the canary string began.
        byte_offset: usize,
    },
}

impl fmt::Display for CanaryLocation {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::BatchCell {
                row_idx,
                column_name,
            } => write!(f, "batch row {row_idx}, column `{column_name}`"),
            Self::BatchSliceCell {
                batch_idx,
                row_idx,
                column_name,
            } => write!(
                f,
                "batch[{batch_idx}] row {row_idx}, column `{column_name}`"
            ),
            Self::Bytes {
                source,
                byte_offset,
            } => write!(f, "bytes `{source}` at offset {byte_offset}"),
            Self::Text {
                source,
                byte_offset,
            } => write!(f, "text `{source}` at offset {byte_offset}"),
        }
    }
}

/// A single planted canary match returned by [`CanaryScanner`].
///
/// Carries only `canary_id` and `location` — NEVER the matched canary value itself (ADR 0009).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CanaryHit {
    /// Deterministic identifier of the matched canary entry.
    pub canary_id: String,
    /// Location where the canary occurred.
    pub location: CanaryLocation,
}

impl fmt::Display for CanaryHit {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "canary `{}` at {}", self.canary_id, self.location)
    }
}

/// Error returned when one or more planted canaries leak into an output, log, or buffer.
///
/// Formats only the hit count, `canary_id`s, and locations — NEVER raw canary values (ADR 0009).
#[derive(Debug, Clone, PartialEq, Eq, Error)]
#[error("{}", format_leak_error(&self.hits))]
pub struct CanaryLeakError {
    /// All canary hits detected during the scan.
    pub hits: Vec<CanaryHit>,
}

fn format_leak_error(hits: &[CanaryHit]) -> String {
    match hits.first() {
        Some(first) => format!(
            "canary leak detected: {} hit(s); first: {first}",
            hits.len()
        ),
        None => "canary leak detected: 0 hit(s)".to_owned(),
    }
}

/// Scans Arrow [`RecordBatch`]es, byte buffers, and log/error text for planted canary values.
///
/// `Debug` prints only the registered canary count — never raw canary values.
pub struct CanaryScanner {
    registry: CanaryRegistry,
}

impl fmt::Debug for CanaryScanner {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CanaryScanner")
            .field("canary_count", &self.registry.len())
            .finish()
    }
}

impl CanaryScanner {
    /// Create a scanner backed by the given [`CanaryRegistry`].
    pub fn new(registry: CanaryRegistry) -> Self {
        Self { registry }
    }

    /// Create a scanner loaded from the committed P0 `testdata/factory/oracle/canaries.json`.
    ///
    /// # Errors
    /// Returns [`TestkitError`] if `canaries.json` cannot be loaded or validated.
    pub fn load_p0() -> Result<Self> {
        Ok(Self::new(CanaryRegistry::load_p0()?))
    }

    /// Number of planted canaries watched by this scanner.
    pub fn canary_count(&self) -> usize {
        self.registry.len()
    }

    /// Scan an arbitrary byte slice for any planted canary's UTF-8 byte sequence.
    pub fn scan_bytes(&self, source_label: &str, haystack: &[u8]) -> Vec<CanaryHit> {
        let mut hits = Vec::new();
        for entry in self.registry.entries() {
            let needle = entry.value().expose_secret().as_bytes();
            for offset in find_all_subslices(haystack, needle) {
                hits.push(CanaryHit {
                    canary_id: entry.canary_id.clone(),
                    location: CanaryLocation::Bytes {
                        source: source_label.to_owned(),
                        byte_offset: offset,
                    },
                });
            }
        }
        hits
    }

    /// Scan arbitrary UTF-8 text (logs, traces, metric labels, error messages) for planted
    /// canaries.
    pub fn scan_text(&self, source_label: &str, text: &str) -> Vec<CanaryHit> {
        let mut hits = Vec::new();
        for entry in self.registry.entries() {
            let needle = entry.value().expose_secret().as_str();
            for (offset, _) in text.match_indices(needle) {
                hits.push(CanaryHit {
                    canary_id: entry.canary_id.clone(),
                    location: CanaryLocation::Text {
                        source: source_label.to_owned(),
                        byte_offset: offset,
                    },
                });
            }
        }
        hits
    }

    /// Scan every string and binary column (`Utf8`, `LargeUtf8`, `Binary`, `LargeBinary`,
    /// `FixedSizeBinary`) of an Arrow [`RecordBatch`] for planted canaries.
    pub fn scan_batch(&self, batch: &RecordBatch) -> Vec<CanaryHit> {
        let mut hits = Vec::new();
        self.scan_batch_into(batch, None, &mut hits);
        hits
    }

    /// Scan a slice of Arrow [`RecordBatch`]es for planted canaries.
    pub fn scan_batches(&self, batches: &[RecordBatch]) -> Vec<CanaryHit> {
        let mut hits = Vec::new();
        for (batch_idx, batch) in batches.iter().enumerate() {
            self.scan_batch_into(batch, Some(batch_idx), &mut hits);
        }
        hits
    }

    /// Assert that a byte slice contains zero planted canaries.
    ///
    /// # Errors
    /// Returns [`CanaryLeakError`] (without raw canary values) if any canary is found.
    pub fn assert_clean_bytes(
        &self,
        source_label: &str,
        bytes: &[u8],
    ) -> std::result::Result<(), CanaryLeakError> {
        let hits = self.scan_bytes(source_label, bytes);
        if hits.is_empty() {
            Ok(())
        } else {
            Err(CanaryLeakError { hits })
        }
    }

    /// Assert that a text string contains zero planted canaries.
    ///
    /// # Errors
    /// Returns [`CanaryLeakError`] (without raw canary values) if any canary is found.
    pub fn assert_clean_text(
        &self,
        source_label: &str,
        text: &str,
    ) -> std::result::Result<(), CanaryLeakError> {
        let hits = self.scan_text(source_label, text);
        if hits.is_empty() {
            Ok(())
        } else {
            Err(CanaryLeakError { hits })
        }
    }

    /// Assert that an Arrow [`RecordBatch`] contains zero planted canaries.
    ///
    /// # Errors
    /// Returns [`CanaryLeakError`] (without raw canary values) if any canary is found.
    pub fn assert_clean_batch(
        &self,
        batch: &RecordBatch,
    ) -> std::result::Result<(), CanaryLeakError> {
        let hits = self.scan_batch(batch);
        if hits.is_empty() {
            Ok(())
        } else {
            Err(CanaryLeakError { hits })
        }
    }

    /// Assert that a slice of Arrow [`RecordBatch`]es contains zero planted canaries.
    ///
    /// # Errors
    /// Returns [`CanaryLeakError`] (without raw canary values) if any canary is found.
    pub fn assert_clean_batches(
        &self,
        batches: &[RecordBatch],
    ) -> std::result::Result<(), CanaryLeakError> {
        let hits = self.scan_batches(batches);
        if hits.is_empty() {
            Ok(())
        } else {
            Err(CanaryLeakError { hits })
        }
    }

    fn scan_batch_into(
        &self,
        batch: &RecordBatch,
        batch_idx: Option<usize>,
        hits: &mut Vec<CanaryHit>,
    ) {
        let schema = batch.schema();
        for (col_idx, field) in schema.fields().iter().enumerate() {
            let col = batch.column(col_idx).as_ref();
            let col_name = field.name();
            match field.data_type() {
                DataType::Utf8 => {
                    if let Some(arr) = col.as_any().downcast_ref::<StringArray>() {
                        for row_idx in 0..arr.len() {
                            if !arr.is_null(row_idx) {
                                self.scan_cell_bytes(
                                    arr.value(row_idx).as_bytes(),
                                    batch_idx,
                                    row_idx,
                                    col_name,
                                    hits,
                                );
                            }
                        }
                    }
                }
                DataType::LargeUtf8 => {
                    if let Some(arr) = col.as_any().downcast_ref::<LargeStringArray>() {
                        for row_idx in 0..arr.len() {
                            if !arr.is_null(row_idx) {
                                self.scan_cell_bytes(
                                    arr.value(row_idx).as_bytes(),
                                    batch_idx,
                                    row_idx,
                                    col_name,
                                    hits,
                                );
                            }
                        }
                    }
                }
                DataType::Binary => {
                    if let Some(arr) = col.as_any().downcast_ref::<BinaryArray>() {
                        for row_idx in 0..arr.len() {
                            if !arr.is_null(row_idx) {
                                self.scan_cell_bytes(
                                    arr.value(row_idx),
                                    batch_idx,
                                    row_idx,
                                    col_name,
                                    hits,
                                );
                            }
                        }
                    }
                }
                DataType::LargeBinary => {
                    if let Some(arr) = col.as_any().downcast_ref::<LargeBinaryArray>() {
                        for row_idx in 0..arr.len() {
                            if !arr.is_null(row_idx) {
                                self.scan_cell_bytes(
                                    arr.value(row_idx),
                                    batch_idx,
                                    row_idx,
                                    col_name,
                                    hits,
                                );
                            }
                        }
                    }
                }
                DataType::FixedSizeBinary(_) => {
                    if let Some(arr) = col.as_any().downcast_ref::<FixedSizeBinaryArray>() {
                        for row_idx in 0..arr.len() {
                            if !arr.is_null(row_idx) {
                                self.scan_cell_bytes(
                                    arr.value(row_idx),
                                    batch_idx,
                                    row_idx,
                                    col_name,
                                    hits,
                                );
                            }
                        }
                    }
                }
                _ => {}
            }
        }
    }

    fn scan_cell_bytes(
        &self,
        cell: &[u8],
        batch_idx: Option<usize>,
        row_idx: usize,
        col_name: &str,
        hits: &mut Vec<CanaryHit>,
    ) {
        for entry in self.registry.entries() {
            let needle = entry.value().expose_secret().as_bytes();
            if contains_subslice(cell, needle) {
                let location = match batch_idx {
                    Some(idx) => CanaryLocation::BatchSliceCell {
                        batch_idx: idx,
                        row_idx,
                        column_name: col_name.to_owned(),
                    },
                    None => CanaryLocation::BatchCell {
                        row_idx,
                        column_name: col_name.to_owned(),
                    },
                };
                hits.push(CanaryHit {
                    canary_id: entry.canary_id.clone(),
                    location,
                });
            }
        }
    }
}

fn contains_subslice(haystack: &[u8], needle: &[u8]) -> bool {
    if needle.is_empty() || needle.len() > haystack.len() {
        return false;
    }
    haystack.windows(needle.len()).any(|w| w == needle)
}

fn find_all_subslices(haystack: &[u8], needle: &[u8]) -> Vec<usize> {
    let mut offsets = Vec::new();
    if needle.is_empty() || needle.len() > haystack.len() {
        return offsets;
    }
    let mut i = 0_usize;
    let last_start = haystack.len() - needle.len();
    while i <= last_start {
        if let Some(window) = haystack.get(i..i + needle.len())
            && window == needle
        {
            offsets.push(i);
            i += needle.len();
        } else {
            i += 1;
        }
    }
    offsets
}

/// Deterministic generator of 100% synthetic healthcare patient [`RecordBatch`]es matching the
/// canonical `dbo.p0_synthetic_patients` schema.
///
/// Generated SSNs strictly use the SSA-invalid `900-[1-4][0-9]-xxxx` range (or
/// `900-00-0001..=0005` for optional planted canary rows) and RFC 2606 `@synthetic.invalid`
/// email addresses.
#[derive(Debug, Clone)]
pub struct SyntheticPatientBatch {
    row_count: usize,
    seed: u64,
    include_canaries: bool,
}

impl SyntheticPatientBatch {
    /// Create a generator for `row_count` deterministic synthetic patient rows (seed `0`, no
    /// planted canaries by default).
    pub fn new(row_count: usize) -> Self {
        Self {
            row_count,
            seed: 0,
            include_canaries: false,
        }
    }

    /// Set the deterministic PRNG seed.
    #[must_use]
    pub fn with_seed(mut self, seed: u64) -> Self {
        self.seed = seed;
        self
    }

    /// Control whether up to 5 planted P0 canary rows (matching `canaries.json`) are inserted at
    /// rows `0..min(row_count, 5)`.
    #[must_use]
    pub fn with_canaries(mut self, include_canaries: bool) -> Self {
        self.include_canaries = include_canaries;
        self
    }

    /// Canonical Arrow [`SchemaRef`] matching `dbo.p0_synthetic_patients`.
    ///
    /// # Errors
    /// Returns [`TestkitError::TypeMapping`] if schema field construction fails.
    pub fn schema() -> Result<SchemaRef> {
        let specs: [(&str, LogicalType, bool); 11] = [
            ("patient_id", LogicalType::Int32, false),
            ("member_id", LogicalType::Int32, false),
            ("first_name", LogicalType::Utf8, false),
            ("last_name", LogicalType::Utf8, false),
            ("dob", LogicalType::Date32, false),
            ("ssn", LogicalType::Utf8, true),
            ("mrn", LogicalType::Utf8, false),
            ("email", LogicalType::Utf8, true),
            ("zip_code", LogicalType::Utf8, true),
            ("notes", LogicalType::Utf8, true),
            ("created_at", LogicalType::TimestampMicrosecond, false),
        ];

        let mut fields = Vec::with_capacity(specs.len());
        for (name, logical, nullable) in specs {
            let field = logical.to_arrow_field(name, nullable).map_err(|source| {
                TestkitError::TypeMapping {
                    column: name.to_owned(),
                    sql_type: logical.to_string(),
                    source,
                }
            })?;
            fields.push(field);
        }
        Ok(Arc::new(Schema::new(fields)))
    }

    /// Generate the deterministic synthetic patient [`RecordBatch`].
    ///
    /// # Errors
    /// Returns [`TestkitError`] if Arrow batch construction fails.
    pub fn build(&self) -> Result<RecordBatch> {
        let schema = Self::schema()?;
        let n = self.row_count;

        let mut patient_id = Int32Builder::with_capacity(n);
        let mut member_id = Int32Builder::with_capacity(n);
        let mut first_name = StringBuilder::with_capacity(n, n.saturating_mul(16));
        let mut last_name = StringBuilder::with_capacity(n, n.saturating_mul(16));
        let mut dob = Date32Builder::with_capacity(n);
        let mut ssn = StringBuilder::with_capacity(n, n.saturating_mul(12));
        let mut mrn = StringBuilder::with_capacity(n, n.saturating_mul(16));
        let mut email = StringBuilder::with_capacity(n, n.saturating_mul(28));
        let mut zip_code = StringBuilder::with_capacity(n, n.saturating_mul(10));
        let mut notes = StringBuilder::with_capacity(n, n.saturating_mul(48));
        let mut created_at = TimestampMicrosecondBuilder::with_capacity(n);

        let base_ts = parse_iso8601_timestamp_micros("2026-01-01T08:00:00.000000")
            .map_err(|reason| TestkitError::InvalidConfig { reason })?;
        let mut rng = SplitMix64::new(self.seed ^ 0x554E_4241_4B5F_5030);

        for idx in 0..n {
            let id_num = i32::try_from(idx + 1).map_err(|_| TestkitError::InvalidConfig {
                reason: "synthetic row_count exceeds i32::MAX",
            })?;
            let row_offset_us = i64::try_from(idx + 1)
                .ok()
                .and_then(|v| v.checked_mul(1_000_001))
                .ok_or(TestkitError::InvalidConfig {
                    reason: "timestamp offset overflow",
                })?;
            let ts = base_ts
                .checked_add(row_offset_us)
                .ok_or(TestkitError::InvalidConfig {
                    reason: "timestamp overflow",
                })?;

            if self.include_canaries
                && let Some(&(c_first, c_last, c_ssn, c_mrn, c_email, c_year)) =
                    PLANTED_CANARY_ROWS.get(idx)
            {
                let month = u32::try_from(idx + 1).unwrap_or(1);
                let day = u32::try_from(idx + 11).unwrap_or(11);
                let c_dob = days_from_civil(c_year, month, day)
                    .map_err(|reason| TestkitError::InvalidConfig { reason })?;

                let canary_member_id =
                    90_000_i32
                        .checked_add(id_num)
                        .ok_or(TestkitError::InvalidConfig {
                            reason: "synthetic member_id overflows i32",
                        })?;
                patient_id.append_value(id_num);
                member_id.append_value(canary_member_id);
                first_name.append_value(c_first);
                last_name.append_value(c_last);
                dob.append_value(c_dob);
                ssn.append_value(c_ssn);
                mrn.append_value(c_mrn);
                email.append_value(c_email);
                zip_code.append_value(format!("{:05}", idx + 1));
                notes.append_value(format!(
                    "Planted canary {} for leak-scanner verification",
                    idx + 1
                ));
                created_at.append_value(ts);
            } else {
                let r1 = rng.next_u64();
                let r2 = rng.next_u64();

                // Strictly invalid SSA range: 900-[1-4][0-9]-xxxx
                let ssn_group = 10 + (r1 % 40);
                let ssn_serial = 1 + ((r1 >> 16) % 9999);
                let year = 1945 + i32::try_from(r2 % 55).unwrap_or(0);
                let month = 1 + u32::try_from((r2 >> 8) % 12).unwrap_or(0);
                let day = 1 + u32::try_from((r2 >> 16) % 28).unwrap_or(0);
                let row_dob = days_from_civil(year, month, day)
                    .map_err(|reason| TestkitError::InvalidConfig { reason })?;

                let synth_member_id =
                    10_000_i32
                        .checked_add(id_num)
                        .ok_or(TestkitError::InvalidConfig {
                            reason: "synthetic member_id overflows i32",
                        })?;
                patient_id.append_value(id_num);
                member_id.append_value(synth_member_id);
                first_name.append_value(format!("SynthFirst{:04}", idx + 1));
                last_name.append_value(format!("SynthLast{:04}", idx + 1));
                dob.append_value(row_dob);

                // Deterministic sparse NULLs for nullable columns.
                if (idx + 1).is_multiple_of(11) {
                    ssn.append_null();
                } else {
                    ssn.append_value(format!("900-{ssn_group:02}-{ssn_serial:04}"));
                }

                mrn.append_value(format!("SYN-MRN-{:06}", idx + 1));

                if (idx + 1).is_multiple_of(13) {
                    email.append_null();
                } else {
                    email.append_value(format!(
                        "patient{:04}_{:04x}@synthetic.invalid",
                        idx + 1,
                        r1 & 0xFFFF
                    ));
                }

                if (idx + 1).is_multiple_of(17) {
                    zip_code.append_null();
                } else {
                    // Strictly unassigned USPS ZIP prefix range: 00100..=00399.
                    zip_code.append_value(format!("{:05}", 100 + (r2 % 300)));
                }

                if (idx + 1).is_multiple_of(19) {
                    notes.append_null();
                } else {
                    notes.append_value(format!(
                        "Synthetic patient record #{} (non-production test data)",
                        idx + 1
                    ));
                }

                created_at.append_value(ts);
            }
        }

        let columns: Vec<ArrayRef> = vec![
            Arc::new(patient_id.finish()),
            Arc::new(member_id.finish()),
            Arc::new(first_name.finish()),
            Arc::new(last_name.finish()),
            Arc::new(dob.finish()),
            Arc::new(ssn.finish()),
            Arc::new(mrn.finish()),
            Arc::new(email.finish()),
            Arc::new(zip_code.finish()),
            Arc::new(notes.finish()),
            Arc::new(created_at.finish()),
        ];

        RecordBatch::try_new(schema, columns).map_err(|source| TestkitError::Arrow {
            context: "building SyntheticPatientBatch".to_owned(),
            source,
        })
    }
}

/// Minimal deterministic 64-bit SplitMix64 generator (zero external RNG dependencies).
struct SplitMix64 {
    state: u64,
}

impl SplitMix64 {
    fn new(seed: u64) -> Self {
        Self { state: seed }
    }

    fn next_u64(&mut self) -> u64 {
        self.state = self.state.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.state;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::diff::compare_batches;
    use crate::oracle::{batch_to_ipc_stream, load_p0_synthetic_patients};

    fn redact_patient_batch(batch: &RecordBatch) -> RecordBatch {
        let schema = batch.schema();
        let n = batch.num_rows();
        let mut cols: Vec<ArrayRef> = Vec::with_capacity(batch.num_columns());
        for (col_idx, field) in schema.fields().iter().enumerate() {
            match field.name().as_str() {
                "first_name" | "last_name" | "ssn" | "mrn" | "email" => {
                    let mut b = StringBuilder::with_capacity(n, n * 12);
                    for row in 0..n {
                        if batch.column(col_idx).is_null(row) {
                            b.append_null();
                        } else {
                            b.append_value(format!("tok_{}_{row:04}", field.name()));
                        }
                    }
                    cols.push(Arc::new(b.finish()));
                }
                _ => cols.push(Arc::clone(batch.column(col_idx))),
            }
        }
        RecordBatch::try_new(schema, cols).expect("redacted batch")
    }

    #[test]
    fn canary_scanner_catches_all_25_planted_canaries_and_passes_on_redacted_batch() {
        let scanner = CanaryScanner::load_p0().expect("load p0 canaries");
        assert_eq!(scanner.canary_count(), 25);

        let patients = load_p0_synthetic_patients().expect("load p0_synthetic_patients");
        let hits = scanner.scan_batch(patients.batch());
        assert_eq!(hits.len(), 25);

        let unique_ids: BTreeSet<&str> = hits.iter().map(|h| h.canary_id.as_str()).collect();
        assert_eq!(unique_ids.len(), 25);

        // Error formatting MUST NOT echo any raw canary string!
        let leak_err = scanner
            .assert_clean_batch(patients.batch())
            .expect_err("unredacted batch must fail leak scan");
        let display = format!("{leak_err}");
        let debug = format!("{leak_err:?}");
        for entry in scanner.registry.entries() {
            let raw = entry.value().expose_secret();
            assert!(!display.contains(raw), "Display leaked a canary value");
            assert!(!debug.contains(raw), "Debug leaked a canary value");
        }
        assert!(!format!("{scanner:?}").contains("CANARY-MRN"));

        // Serialized Arrow IPC stream bytes of unredacted batch must also be caught.
        let ipc_bytes = batch_to_ipc_stream(patients.batch()).expect("ipc stream");
        let byte_hits = scanner.scan_bytes("ipc_stream", &ipc_bytes);
        assert_eq!(byte_hits.len(), 25);

        // Redacted batch must have zero hits in both cells and serialized IPC bytes.
        let redacted = redact_patient_batch(patients.batch());
        scanner
            .assert_clean_batch(&redacted)
            .expect("redacted batch must pass leak scan");
        let redacted_ipc = batch_to_ipc_stream(&redacted).expect("redacted ipc");
        scanner
            .assert_clean_bytes("redacted_ipc", &redacted_ipc)
            .expect("redacted IPC bytes must pass leak scan");
    }

    #[test]
    fn canary_scanner_detects_leaks_in_log_text_and_binary_columns() {
        let scanner = CanaryScanner::load_p0().expect("load canaries");
        let sample_log = "INFO run=42 msg=processing 900-00-0001 and canary5@synthetic.invalid ok";
        let hits = scanner.scan_text("worker.log", sample_log);
        assert_eq!(hits.len(), 2);
        assert!(matches!(hits[0].location, CanaryLocation::Text { .. }));

        scanner
            .assert_clean_text("clean.log", "INFO run=42 rows=50 status=ok")
            .expect("clean log passes");

        let bin_schema = Arc::new(Schema::new(vec![
            LogicalType::Binary
                .to_arrow_field("payload", false)
                .expect("payload"),
        ]));
        let bin_batch = RecordBatch::try_new(
            bin_schema,
            vec![Arc::new(BinaryArray::from(vec![
                b"header|CANARY-MRN-00003|tail".as_slice(),
            ]))],
        )
        .expect("bin batch");
        let bin_hits = scanner.scan_batch(&bin_batch);
        assert_eq!(bin_hits.len(), 1);
        assert_eq!(bin_hits[0].canary_id, "dbo.p0_synthetic_patients#3:mrn");
    }

    #[test]
    fn synthetic_patient_batch_is_deterministic_and_enforces_synthetic_formats() {
        let a = SyntheticPatientBatch::new(40)
            .with_seed(12345)
            .with_canaries(false)
            .build()
            .expect("build a");
        let b = SyntheticPatientBatch::new(40)
            .with_seed(12345)
            .with_canaries(false)
            .build()
            .expect("build b");
        compare_batches(&a, &b).expect("same seed must be byte-exact deterministic");

        // Zero planted canaries when with_canaries(false).
        let scanner = CanaryScanner::load_p0().expect("load canaries");
        scanner
            .assert_clean_batch(&a)
            .expect("non-canary synthetic batch must contain zero planted canaries");

        // Verify strictly SSA-invalid 900-[1-4][0-9]-xxxx SSNs and @synthetic.invalid emails.
        let ssn_col = a
            .column_by_name("ssn")
            .expect("ssn")
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("ssn utf8");
        for row in 0..a.num_rows() {
            if !ssn_col.is_null(row) {
                let s = ssn_col.value(row);
                let bytes = s.as_bytes();
                assert_eq!(bytes.len(), 11);
                assert!(s.starts_with("900-"));
                assert!((b'1'..=b'4').contains(&bytes[4]));
                assert!(bytes[5].is_ascii_digit());
                assert_eq!(bytes[6], b'-');
                assert!(bytes[7..11].iter().all(u8::is_ascii_digit));
            }
        }

        let email_col = a
            .column_by_name("email")
            .expect("email")
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("email utf8");
        for row in 0..a.num_rows() {
            if !email_col.is_null(row) {
                assert!(email_col.value(row).ends_with("@synthetic.invalid"));
            }
        }

        // With canaries enabled, all 25 planted canaries are present.
        let with_canaries = SyntheticPatientBatch::new(20)
            .with_seed(99)
            .with_canaries(true)
            .build()
            .expect("build with canaries");
        assert_eq!(scanner.scan_batch(&with_canaries).len(), 25);

        // Schema matches committed dbo.p0_synthetic_patients oracle schema exactly.
        let oracle_patients = load_p0_synthetic_patients().expect("oracle patients");
        assert_eq!(
            SyntheticPatientBatch::schema().expect("schema"),
            oracle_patients.schema()
        );
    }

    #[test]
    fn canary_scanner_handles_large_utf8_fixed_binary_and_multi_batch_slices() {
        let scanner = CanaryScanner::load_p0().expect("load canaries");
        let schema = Arc::new(Schema::new(vec![
            LogicalType::LargeUtf8
                .to_arrow_field("note", false)
                .expect("note"),
            LogicalType::FixedSizeBinary(16)
                .to_arrow_field("tag", false)
                .expect("tag"),
        ]));

        let batch0 = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![
                Arc::new(LargeStringArray::from(vec!["clean row"])),
                Arc::new(
                    FixedSizeBinaryArray::try_from_iter([b"0000000000000000"].into_iter())
                        .expect("clean fixed"),
                ),
            ],
        )
        .expect("batch0");

        let batch1 = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(LargeStringArray::from(vec!["leaked CanaryDelta here"])),
                Arc::new(
                    FixedSizeBinaryArray::try_from_iter([b"CANARY-MRN-00004"].into_iter())
                        .expect("canary fixed"),
                ),
            ],
        )
        .expect("batch1");

        let hits = scanner.scan_batches(&[batch0, batch1]);
        assert_eq!(hits.len(), 2);
        assert!(matches!(
            &hits[0].location,
            CanaryLocation::BatchSliceCell {
                batch_idx: 1,
                row_idx: 0,
                column_name
            } if column_name == "note"
        ));
        assert!(matches!(
            &hits[1].location,
            CanaryLocation::BatchSliceCell {
                batch_idx: 1,
                row_idx: 0,
                column_name
            } if column_name == "tag"
        ));
    }

    #[test]
    fn canary_registry_rejects_empty_json_fail_closed() {
        let empty_json = r#"{
            "format_version": 1,
            "canary_count": 0,
            "exact_values": [],
            "entries": []
        }"#;
        let err = CanaryRegistry::from_json(empty_json)
            .expect_err("empty canaries.json must fail closed");
        assert!(matches!(err, TestkitError::InvalidFixture { .. }));
    }

    #[test]
    fn canary_registry_validation_errors_from_entries_and_large_binary_scanning() {
        // Empty canary value rejected.
        assert!(matches!(
            CanaryEntry::new("id", "dbo.t", 1, "c", "ssn", ""),
            Err(TestkitError::InvalidConfig { .. })
        ));

        // Empty from_entries rejected; non-empty works + Debug redacts.
        assert!(matches!(
            CanaryRegistry::from_entries(vec![]),
            Err(TestkitError::InvalidConfig { .. })
        ));
        let entry = CanaryEntry::new("id1", "dbo.t", 1, "c", "ssn", "900-00-0001").expect("entry");
        let reg = CanaryRegistry::from_entries(vec![entry]).expect("reg");
        assert!(!reg.is_empty());
        let reg_dbg = format!("{reg:?}");
        assert!(reg_dbg.contains("CanaryRegistry"));
        assert!(!reg_dbg.contains("900-00-0001"));

        // Missing file -> Io error.
        assert!(matches!(
            CanaryRegistry::from_file(std::env::temp_dir().join("nonexistent-canaries-file.json")),
            Err(TestkitError::Io { .. })
        ));

        // Invalid JSON -> Json error.
        assert!(matches!(
            CanaryRegistry::from_json("{bad json"),
            Err(TestkitError::Json { .. })
        ));

        // Wrong format_version -> UnsupportedFormatVersion.
        assert!(matches!(
            CanaryRegistry::from_json(
                r#"{"format_version":9,"canary_count":0,"exact_values":[],"entries":[]}"#
            ),
            Err(TestkitError::UnsupportedFormatVersion { .. })
        ));

        // canary_count != entries.len() -> CountMismatch.
        assert!(matches!(
            CanaryRegistry::from_json(
                r#"{"format_version":1,"canary_count":2,"exact_values":["a","b"],"entries":[]}"#
            ),
            Err(TestkitError::CountMismatch { .. })
        ));

        // canary_count != exact_values.len() -> CountMismatch.
        assert!(matches!(
            CanaryRegistry::from_json(
                r#"{"format_version":1,"canary_count":1,"exact_values":[],"entries":[{"table":"dbo.t","patient_id":1,"column":"c","kind":"ssn","value":"900-00-0001"}]}"#
            ),
            Err(TestkitError::CountMismatch { .. })
        ));

        // Entry value missing from exact_values -> InvalidFixture.
        assert!(matches!(
            CanaryRegistry::from_json(
                r#"{"format_version":1,"canary_count":1,"exact_values":["other"],"entries":[{"table":"dbo.t","patient_id":1,"column":"c","kind":"ssn","value":"900-00-0001"}]}"#
            ),
            Err(TestkitError::InvalidFixture { .. })
        ));

        // Duplicate entry value while exact_values has 2 distinct values -> set mismatch InvalidFixture.
        assert!(matches!(
            CanaryRegistry::from_json(
                r#"{"format_version":1,"canary_count":2,"exact_values":["900-00-0001","900-00-0002"],"entries":[{"table":"dbo.t","patient_id":1,"column":"c","kind":"ssn","value":"900-00-0001"},{"table":"dbo.t","patient_id":2,"column":"c","kind":"ssn","value":"900-00-0001"}]}"#
            ),
            Err(TestkitError::InvalidFixture { .. })
        ));

        // LargeBinary scanning + assert_clean_{bytes,text,batches} failure & Display formatting.
        let scanner = CanaryScanner::new(reg);
        assert!(scanner.scan_bytes("tiny", b"x").is_empty());

        let err_bytes = scanner
            .assert_clean_bytes("buf", b"xx900-00-0001yy")
            .expect_err("bytes leak");
        assert!(err_bytes.to_string().contains("bytes `buf` at offset 2"));

        let err_text = scanner
            .assert_clean_text("log", "found 900-00-0001 here")
            .expect_err("text leak");
        assert!(err_text.to_string().contains("text `log` at offset 6"));

        let lbin_schema = Arc::new(Schema::new(vec![
            LogicalType::LargeBinary
                .to_arrow_field("blob", true)
                .expect("blob"),
        ]));
        let clean_batch = RecordBatch::try_new(
            Arc::clone(&lbin_schema),
            vec![Arc::new(LargeBinaryArray::from(vec![
                None,
                Some(b"safe-bytes".as_slice()),
            ]))],
        )
        .expect("clean");
        let leaky_batch = RecordBatch::try_new(
            lbin_schema,
            vec![Arc::new(LargeBinaryArray::from(vec![Some(
                b"prefix|900-00-0001|suffix".as_slice(),
            )]))],
        )
        .expect("leaky");

        scanner
            .assert_clean_batches(std::slice::from_ref(&clean_batch))
            .expect("clean slice passes");
        let err_slice = scanner
            .assert_clean_batches(&[clean_batch, leaky_batch])
            .expect_err("leaky slice fails");
        assert!(
            err_slice
                .to_string()
                .contains("batch[1] row 0, column `blob`")
        );

        let empty_leak = CanaryLeakError { hits: vec![] };
        assert_eq!(empty_leak.to_string(), "canary leak detected: 0 hit(s)");
    }
}
