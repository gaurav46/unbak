//! ClickHouse sink connector for unbak.
//!
//! Provides:
//! - [`ClickHouseTypeMapper`] and DDL builders ([`build_create_table_ddl`],
//!   [`build_stage_table_ddl`], [`quote_ident`], [`validate_ident`]).
//! - Pure-Rust ClickHouse `FORMAT Native` binary encoder ([`encode_record_batch`],
//!   [`encode_record_batch_with_options`], [`EncodedBlock`], [`PreparedNativeBlock`]) bounded by
//!   [`unbak_core::ByteBudget`].
//! - Partition-aware, stage-and-swap [`ClickHouseSink`] implementing [`unbak_core::Sink`] with
//!   separate insert and commit credentials, multi-block Native payload coalescing, and
//!   deterministic `insert_deduplication_token` headers for idempotent retries.

#![forbid(unsafe_code)]

pub mod native;
pub mod sink;
pub mod type_mapper;

pub use native::{
    EncodedBlock, PreparedNativeBlock, encode_record_batch, encode_record_batch_with_options,
    encode_uuid_clickhouse, leb128_u64_len, write_leb128_u64,
};
pub use sink::{
    ClickHouseConfig, ClickHouseCredentials, ClickHouseSink, DEFAULT_BATCH_BUDGET_BYTES,
    DEFAULT_DEDUP_WINDOW, DEFAULT_MAX_IN_FLIGHT_FLUSHES, DEFAULT_REQUEST_TIMEOUT,
    DEFAULT_TARGET_INSERT_BYTES,
};
pub use type_mapper::{
    ClickHouseTypeMapper, DecimalWireWidth, MAX_IDENT_LEN, build_create_table_ddl,
    build_stage_table_ddl, decimal_wire_width, quote_ident, sanitize_run_id_segment,
    validate_ident,
};
