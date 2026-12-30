//! Canonical logical type system, Arrow schema mapping, and connector type mappers.
//!
//! `unbak-types` sits at the bottom of the workspace dependency graph. Sources translate their
//! native column types into [`LogicalType`] using a [`TypeMapper`], Arrow [`arrow_schema::Field`]
//! values carry lossless logical semantics across pipeline stages, and sinks translate
//! [`LogicalType`] into target DDL.

#![forbid(unsafe_code)]

pub mod error;
pub mod logical;
pub mod mapper;
pub mod mssql;

pub use error::TypeError;
pub use logical::{
    LOGICAL_TYPE_METADATA_KEY, LOGICAL_TYPE_UUID_TAG, LogicalType, MAX_DECIMAL_PRECISION,
    MAX_LIST_DEPTH, SOURCE_COLUMN_METADATA_KEY,
};
pub use mapper::{NativeType, TypeMapper};
pub use mssql::MssqlTypeMapper;
