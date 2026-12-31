//! Core runtime contracts, bounded memory accounting, and plugin traits for unbak.
//!
//! `unbak-core` defines the v0 modularity seam documented in ADR 0011:
//! - Plugin traits: [`Source`], [`Sink`], [`Transform`], [`KeyProvider`], and re-exported
//!   [`TypeMapper`].
//! - Bounded FIFO-fair memory allocator: [`ByteBudget`] and [`BudgetPermit`].
//! - Redacting wrappers for sensitive values and key material: [`Sensitive`] and [`SecretBytes`].
//! - Deny-by-default planning and deterministic partitioning: [`Projection`], [`Selection`],
//!   [`ReadPlan`], [`Partition`], [`PartitionSpec`], and [`PartitionId`].
//! - Canonical governance classification labels: [`ClassificationLabel`].
//! - Proleptic Gregorian civil calendar helpers: [`days_from_civil`], [`civil_from_days`], and
//!   [`civil_from_unix_days`].
//! - Cancellable bounded `mpsc` channel helpers: [`SendOutcome`], [`ReserveOutcome`],
//!   [`RecvOutcome`], [`send_cancellable`], [`send_cancellable_blocking`],
//!   [`reserve_cancellable`], and [`recv_cancellable`].
//! - Arrow batch capacity-sizing heuristics: [`INITIAL_VARLEN_BYTES_PER_ROW`],
//!   [`is_varlen_logical`], [`fixed_row_bytes`], [`scale_bytes`], and
//!   [`compute_initial_capacities`].

#![forbid(unsafe_code)]

pub mod batch_capacity;
pub mod budget;
pub mod calendar;
pub mod catalog;
pub mod channel;
pub mod checkpoint;
pub mod classification;
pub mod ctx;
pub mod error;
pub mod plan;
pub mod post_commit_sql;
pub mod sensitive;
pub mod sink;
pub mod traits;

pub use batch_capacity::{
    INITIAL_VARLEN_BYTES_PER_ROW, compute_initial_capacities, fixed_row_bytes, is_varlen_logical,
    scale_bytes,
};
pub use budget::{BudgetPermit, BudgetStats, ByteBudget, MAX_BUDGET_CAPACITY};
pub use calendar::{civil_from_days, civil_from_unix_days, days_from_civil};
pub use catalog::{Catalog, ColumnMeta, ForeignKeyMeta, SourceCaps, TableId, TableMeta};
pub use channel::{
    RecvOutcome, ReserveOutcome, SendOutcome, recv_cancellable, reserve_cancellable,
    send_cancellable, send_cancellable_blocking,
};
pub use checkpoint::{
    CheckpointCursor, CheckpointTracker, MAX_CHECKPOINT_ARTIFACT_ID_LEN, MAX_CHECKPOINT_ARTIFACTS,
    MAX_CHECKPOINT_TOTAL_ARTIFACT_BYTES, PartitionCheckpoint, ProgressSnapshot, format_pg_lsn,
    parse_pg_lsn,
};
pub use classification::{ClassificationLabel, ParseClassificationLabelError};
pub use ctx::{Ctx, KeyProvider, RunId};
pub use error::{Error, ErrorKind, FailureOrigin, Result};
pub use plan::{
    Partition, PartitionId, PartitionSpec, Projection, ReadMode, ReadPlan, SampleRequest, Selection,
};
pub use post_commit_sql::{split_sql_statements, validate_clickhouse_post_commit_sql};
pub use sensitive::{SecretBytes, Sensitive, secret_bytes};
pub use sink::{
    CommitInfo, CommitTally, DESTINATION_METADATA_COLUMNS,
    DESTINATION_METADATA_EXTRACTED_AT_COLUMN, DESTINATION_METADATA_RUN_ID_COLUMN,
    DestinationNamespaceMode, DestinationNamingConfig, DestinationSinkKind, MAX_IDENT_LEN,
    MAX_RUN_ID_SEGMENT_LEN, MAX_SANITIZED_SQL_ERROR_LEN, PartitionWrite, PostCommitSqlOutcome,
    PostCommitSqlRequest, ResolvedDestination, RunIdHyphenPolicy, SOURCE_NAMESPACE_TOKEN,
    StageHandle, TargetSchema, ValidatedTargetSchema, WriteMode,
    append_destination_metadata_fields, destination_metadata_fields, resolve_destination_target,
    sanitize_run_id_segment, sanitize_sql_error, validate_commit_writes,
    validate_destination_naming_config, validate_ident, validate_post_commit_sql,
    validate_target_schema,
};
pub use traits::{SendableBatchStream, Sink, Source, Transform};
pub use unbak_types::TypeMapper;
pub use zeroize::Zeroizing;
