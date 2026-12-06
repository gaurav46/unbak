//! unbak core: the plugin trait contracts, the byte budget and the shared runtime types.
//!
//! The contracts are **v0** and frozen by [ADR 0011] (the trait shapes, the versioning rule and
//! the [`ByteBudget`] semantics):
//!
//! | Trait | Role |
//! |---|---|
//! | [`Source`] | discover a catalog, plan partitions, read one leased partition as Arrow batches |
//! | [`Sink`] | prepare once, write partitions in parallel, commit or abort once |
//! | [`Transform`] | batch → batch (de-identification, filters, casts) |
//! | [`TypeMapper`] | native type ↔ logical type (re-exported from `unbak-types`) |
//! | [`KeyProvider`] | unwrapped keys for a leased partition |
//!
//! Connectors register factories in a [`ConnectorRegistry`]. Every call gets a [`Ctx`] with the
//! run id, the worker's [`ByteBudget`] and a cancellation token.
//!
//! [ADR 0011]: https://github.com/gaurav46/unbak/blob/main/docs/adr/0011-trait-contracts-v0.md
#![forbid(unsafe_code)]

pub mod budget;
mod catalog;
mod connector;
mod ctx;
mod error;
mod ids;
mod keys;
mod plan;
mod registry;
mod sensitive;

pub use budget::{BudgetError, BudgetPermit, BudgetStats, ByteBudget, MAX_REQUEST_BYTES};
pub use catalog::{Catalog, ColumnMeta, ForeignKey, TableMeta};
pub use connector::{
    CommitInfo, PartitionWrite, SendableBatchStream, Sink, Source, StageHandle, TargetSchema,
    TargetTable, Transform, WriteMode, batch_stream,
};
pub use ctx::Ctx;
pub use error::{Error, ErrorClass, Result};
pub use ids::{PartitionId, RunId, TableRef};
pub use keys::{KeyId, KeyMaterial, KeyProvider, KeyPurpose};
pub use plan::{
    Partition, PlanWarning, PlannedTable, Projection, ReadMode, ReadPlan, SampleRequest, Selection,
    SourceCaps, TableSelection,
};
pub use registry::{ConnectorConfig, ConnectorRegistry, SecretString, SinkFactory, SourceFactory};
pub use sensitive::{REDACTED, Sensitive};

/// The trait-contract version implemented by this crate (ADR 0011).
pub const CONTRACT_VERSION: u32 = 0;

/// Re-exports used in connector signatures, so connectors build against the same versions.
pub use async_trait::async_trait;
pub use unbak_types::{self as types, LogicalType, NativeType, TypeMapper};
pub use {arrow, tokio_util::sync::CancellationToken};
