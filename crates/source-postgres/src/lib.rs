//! Clean-room PostgreSQL source connector for unbak (`COPY ... TO STDOUT (FORMAT binary)`).
//!
//! Proves Goal G5 (modular sources with zero changes to `unbak-core` or `unbak-types`):
//! - [`PostgresTypeMapper`]: implements [`unbak_types::TypeMapper`] (`kind() == "postgres"`).
//! - [`copy_binary`]: clean-room `PGCOPY\n\xff\r\n\0` wire parser and encoder with `ByteBudget`
//!   reservation, bomb-protection caps, checked arithmetic, and PostgreSQL base-10000 `numeric`
//!   support.
//! - [`query`]: injection-safe `COPY (SELECT ...) TO STDOUT (FORMAT binary)` SQL generator
//!   enforcing projection pushdown and AST-validated predicate pushdown.
//! - [`PostgresSource`]: implements [`unbak_core::Source`] (`kind() == "postgres"`) with
//!   deterministic key-range partitioning (`PartitionSpec::Range`) over a pluggable
//!   [`PostgresBackend`] trait (plus `InMemoryPostgresBackend` under the `test-support` feature
//!   for deterministic offline tests).

#![forbid(unsafe_code)]
#![warn(clippy::pedantic)]

pub mod copy_binary;
pub mod error;
pub mod query;
pub mod source;
pub mod type_mapper;
pub mod wal_cdc;

pub use copy_binary::{
    CopyBinaryConfig, DEFAULT_TARGET_BATCH_BYTES, MAX_FIELD_BYTES, MAX_HEADER_EXTENSION_BYTES,
    MAX_NUMERIC_DIGITS, MAX_PG_TIME_MICROS, MAX_ROWS_PER_STREAM, PG_EPOCH_UNIX_DAYS,
    PG_EPOCH_UNIX_MICROS, PGCOPY_HEADER_LEN, PGCOPY_SIGNATURE, PgCopyStreamDecoder,
    decode_copy_binary, decode_pg_numeric,
};
#[cfg(any(test, feature = "test-support"))]
pub use copy_binary::{encode_copy_binary, encode_copy_binary_batch, encode_pg_numeric};
pub use error::{PgResult, PgSourceError};
pub use query::{
    BoundParsedPredicate, CopyQuery, CtidFilter, KeyRangeFilter, ParsedPredicate, build_copy_query,
    build_copy_query_with_ctid, quote_ident, quote_literal,
};
#[cfg(any(test, feature = "test-support"))]
pub use source::InMemoryPostgresBackend;
pub use source::{
    CopyRequest, DEFAULT_CATALOG_CACHE_TTL, DEFAULT_COPY_CHUNK_BYTES,
    DEFAULT_STREAM_CHANNEL_CAPACITY, DEFAULT_TARGET_PARTITIONS, KeyBounds, PgCopyByteStream,
    PostgresBackend, PostgresConfig, PostgresSource,
};
pub use type_mapper::{
    DEFAULT_NUMERIC_PRECISION, DEFAULT_NUMERIC_SCALE, MAX_PG_TEMPORAL_SCALE, PostgresTypeMapper,
};
pub use wal_cdc::{
    CDC_IS_DELETED_COLUMN, CDC_VERSION_COLUMN, DEFAULT_SLOT_LAG_WARNING_BYTES, InitialSnapshotMode,
    MAX_PG_SNAPSHOT_NAME_LEN, MAX_WAL_COLUMNS, MAX_WAL_MESSAGE_BYTES, MAX_WAL_RELATIONS,
    PgOutputColumn, PgOutputMessage, PgTupleColumn, PgWalByteStream, PgWalMessage,
    WalCdcBatchDecoder, WalCdcConfig, WalPreflightReport, WalRunSummary, WalSlotInfo,
    WalStreamRequest, attach_cdc_metadata_columns, build_wal_cdc_arrow_schema,
    decode_pgoutput_message, validate_pg_snapshot_name,
};
#[cfg(any(test, feature = "test-support"))]
pub use wal_cdc::{
    encode_pgoutput_delete, encode_pgoutput_insert, encode_pgoutput_relation,
    encode_pgoutput_update,
};
