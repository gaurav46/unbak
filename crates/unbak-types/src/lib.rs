//! unbak logical type system.
//!
//! Every source maps its native types to a [`LogicalType`], and every sink maps a [`LogicalType`] to
//! its own DDL. That keeps the number of mappers at N + M instead of N × M (ADR 0002). Each logical
//! type has exactly one Arrow representation ([`LogicalType::to_arrow`]), which is what flows
//! between pipeline stages.
//!
//! Connector-specific mappings implement [`TypeMapper`] and are registered by system name in a
//! [`TypeMapperRegistry`]. The canonical SQL Server mapping lives in [`mssql`] because the
//! `.bak` decoder and the backup test factory's oracle must agree on it exactly (ADR 0011).
//!
//! ```
//! use unbak_types::{LogicalType, NativeType, TypeMapperRegistry};
//! use arrow::datatypes::DataType;
//!
//! let registry = TypeMapperRegistry::with_builtins();
//! let mssql = registry.get("mssql").expect("built in");
//! let logical = mssql.to_logical(&NativeType::new("int"))?;
//! assert_eq!(logical, LogicalType::Int32);
//! assert_eq!(logical.to_arrow(), DataType::Int32);
//! # Ok::<(), unbak_types::TypeError>(())
//! ```
#![forbid(unsafe_code)]

mod error;
mod logical;
mod mapper;
pub mod mssql;
mod native;

pub use error::TypeError;
pub use logical::{LOGICAL_TYPE_METADATA_KEY, LogicalType, UuidByteOrder};
pub use mapper::{TypeMapper, TypeMapperRegistry};
pub use native::{NativeLength, NativeType};

/// Re-export of Arrow's time unit, used by [`LogicalType::Time`] and [`LogicalType::Timestamp`].
pub use arrow::datatypes::TimeUnit;
