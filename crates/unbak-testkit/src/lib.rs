//! Shared test harness, canonical Arrow oracle loader, byte-exact comparator, synthetic PHI
//! generator, and canary leak scanner for unbak.
//!
//! # Data safety (ADR 0009)
//!
//! - All generated data is 100% synthetic (SSA-invalid `900-xx-xxxx` SSNs and RFC 2606
//!   `@synthetic.invalid` emails).
//! - [`OracleDiff`] never stores or displays raw row/cell values — only structural schema
//!   differences, row counts, and `(row_idx, column_name, reason)`.
//! - [`CanaryRegistry`] and [`CanaryScanner`] keep planted canary strings inside
//!   [`unbak_core::Sensitive`], and [`CanaryHit`] / [`CanaryLeakError`] never echo raw canary
//!   values.

#![forbid(unsafe_code)]

pub mod canary;
pub mod diff;
pub mod error;
pub mod factory;
pub mod oracle;

pub use canary::{
    CanaryEntry, CanaryHit, CanaryLeakError, CanaryLocation, CanaryRegistry, CanaryScanner,
    SyntheticPatientBatch,
};
pub use diff::{
    CellMismatch, CellMismatchReason, CompareOrder, OracleDiff, compare_batch_slices,
    compare_batches,
};
pub use error::{Result, TestkitError};
pub use factory::{
    ArtifactDigest, FactoryCache, FactoryManifest, factory_cache_dir, factory_cache_dir_from_env,
};
pub use oracle::{
    OracleColumnSpec, OracleMetadata, OracleTable, batch_from_ipc_file, batch_from_ipc_stream,
    batch_to_ipc_file, batch_to_ipc_stream, batches_from_ipc_file, batches_from_ipc_stream,
    batches_to_ipc_file, batches_to_ipc_stream, load_oracle_file, load_oracle_json,
    load_p0_synthetic_patients, load_p0_types_matrix, p0_canaries_path,
    p0_synthetic_patients_oracle_path, p0_types_matrix_oracle_path, parse_mssql_native_type,
    workspace_oracle_dir,
};
