//! Clean-room PostgreSQL logical replication (`pgoutput` v1) WAL CDC wire decoder,
//! Arrow batch builder, and bounded LSN-checkpointed streaming types.
//!
//! All parsing uses checked arithmetic and enforces [`unbak_core::ByteBudget`] plus
//! bomb-protection caps (`#![forbid(unsafe_code)]`). Never logs raw row values or PII
//! (ADR 0006/0008/0009).

use std::collections::BTreeMap;
use std::fmt;
use std::pin::Pin;
use std::str::FromStr;
use std::sync::Arc;

use arrow_array::builder::{
    BooleanBuilder, GenericBinaryBuilder, GenericStringBuilder, PrimitiveBuilder,
};
use arrow_array::types::{
    ArrowPrimitiveType, Date32Type, Float32Type, Float64Type, Int8Type, Int16Type, Int32Type,
    Int64Type, TimestampMicrosecondType, UInt8Type,
};
use arrow_array::{ArrayRef, BooleanArray, Int64Array, OffsetSizeTrait, RecordBatch};
use arrow_schema::{DataType, Field, Schema, SchemaRef, TimeUnit};
use futures::Stream;
use tokio_util::sync::CancellationToken;
use unbak_core::{
    BudgetPermit, ByteBudget, Error as CoreError, Result as CoreResult, TableId, format_pg_lsn,
};
use unbak_policy::WalDeleteMode;

use crate::copy_binary::MAX_FIELD_BYTES;
use crate::error::{PgResult, PgSourceError};

/// Default operational warning threshold for replication slot lag (`256 MiB`).
pub const DEFAULT_SLOT_LAG_WARNING_BYTES: u64 = 256 * 1024 * 1024;

/// Maximum number of columns permitted in a single `pgoutput` `Relation` or `TupleData` message.
pub const MAX_WAL_COLUMNS: usize = 1_600;

/// Maximum length in bytes of a single `pgoutput` wire message (`64 MiB`).
pub const MAX_WAL_MESSAGE_BYTES: usize = 64 * 1024 * 1024;

/// Maximum number of distinct PostgreSQL relation OIDs cached by a single [`WalCdcBatchDecoder`].
pub const MAX_WAL_RELATIONS: usize = 4_096;

/// Maximum byte length of a PostgreSQL exported transaction snapshot identifier (`SET TRANSACTION
/// SNAPSHOT`).
pub const MAX_PG_SNAPSHOT_NAME_LEN: usize = 64;

/// Validate a PostgreSQL exported transaction snapshot identifier (`00000003-00000001-1`) before
/// interpolating it into `SET TRANSACTION SNAPSHOT '<name>'`.
///
/// # Errors
/// Returns [`PgSourceError::InvalidIdentifier`] if `snapshot_name` is empty, exceeds
/// [`MAX_PG_SNAPSHOT_NAME_LEN`], or contains characters outside `[0-9A-Fa-f-]`.
pub fn validate_pg_snapshot_name(snapshot_name: &str) -> PgResult<()> {
    if snapshot_name.is_empty()
        || snapshot_name.len() > MAX_PG_SNAPSHOT_NAME_LEN
        || !snapshot_name
            .bytes()
            .all(|b| b.is_ascii_hexdigit() || b == b'-')
    {
        return Err(PgSourceError::InvalidIdentifier {
            reason: "PostgreSQL snapshot_name must be 1..=64 characters of [0-9A-Fa-f-]",
        });
    }
    Ok(())
}

/// Synthetic CDC metadata column recording the monotonic LSN version (`Int64`).
pub const CDC_VERSION_COLUMN: &str = "_version";

/// Synthetic CDC metadata column marking soft-deleted rows (`Boolean`).
pub const CDC_IS_DELETED_COLUMN: &str = "_is_deleted";

/// Boxed, `Send` stream of raw `pgoutput` WAL messages paired with their WAL LSN.
pub type PgWalByteStream = Pin<Box<dyn Stream<Item = PgResult<PgWalMessage>> + Send>>;

/// Initial snapshot strategy when starting a WAL CDC table without a persisted LSN checkpoint.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Hash)]
pub enum InitialSnapshotMode {
    /// Perform a consistent initial `COPY` snapshot at slot creation LSN when no checkpoint exists.
    #[default]
    Initial,
    /// Skip initial snapshot and stream only WAL changes after the current slot LSN.
    Never,
    /// Force a fresh consistent initial snapshot even if a prior LSN checkpoint was supplied.
    Always,
}

impl InitialSnapshotMode {
    /// Parse from canonical `snake_case` configuration string.
    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "initial" => Some(Self::Initial),
            "never" => Some(Self::Never),
            "always" => Some(Self::Always),
            _ => None,
        }
    }

    /// Return the canonical `snake_case` configuration string.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Initial => "initial",
            Self::Never => "never",
            Self::Always => "always",
        }
    }
}

impl fmt::Display for InitialSnapshotMode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Configuration for a bounded PostgreSQL WAL CDC (`pgoutput`) run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WalCdcConfig {
    /// Logical replication slot name (`pg_create_logical_replication_slot`).
    pub replication_slot: String,
    /// Logical replication publication name (`CREATE PUBLICATION ...`).
    pub publication_name: String,
    /// Whether to perform a consistent initial binary `COPY` snapshot when no LSN is saved.
    pub initial_snapshot_mode: InitialSnapshotMode,
    /// How source `DELETE` events are represented (`tombstone` or `hard_delete`).
    pub delete_mode: WalDeleteMode,
    /// Emit an operational `tracing::warn!` when replication slot lag exceeds this byte threshold.
    pub slot_lag_warning_bytes: u64,
}

impl WalCdcConfig {
    /// Construct a [`WalCdcConfig`] with default `Initial` snapshot mode, `Tombstone` delete mode,
    /// and [`DEFAULT_SLOT_LAG_WARNING_BYTES`].
    #[must_use]
    pub fn new(replication_slot: impl Into<String>, publication_name: impl Into<String>) -> Self {
        Self {
            replication_slot: replication_slot.into(),
            publication_name: publication_name.into(),
            initial_snapshot_mode: InitialSnapshotMode::Initial,
            delete_mode: WalDeleteMode::Tombstone,
            slot_lag_warning_bytes: DEFAULT_SLOT_LAG_WARNING_BYTES,
        }
    }
}

/// Result of verifying PostgreSQL logical replication prerequisites (`wal_level`, role privilege,
/// and publication visibility).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WalPreflightReport {
    /// Observed PostgreSQL `wal_level` setting (must be `"logical"`).
    pub wal_level: String,
    /// Whether the connected role has `REPLICATION` (or superuser) privilege.
    pub has_replication_privilege: bool,
    /// Whether the configured publication exists and is visible.
    pub publication_exists: bool,
    /// Whether the configured replication slot already exists.
    pub slot_exists: bool,
}

impl WalPreflightReport {
    /// Validate that all mandatory logical replication prerequisites are satisfied.
    ///
    /// # Errors
    /// Returns [`PgSourceError::WalPreflightFailed`] with an actionable, value-free message.
    pub fn validate(&self, publication_name: &str) -> PgResult<()> {
        if !self.wal_level.eq_ignore_ascii_case("logical") {
            return Err(PgSourceError::WalPreflightFailed {
                reason: format!(
                    "PostgreSQL `wal_level` is `{}` (required: `logical`); set `wal_level = logical` in postgresql.conf and restart PostgreSQL",
                    self.wal_level
                ),
            });
        }
        if !self.has_replication_privilege {
            return Err(PgSourceError::WalPreflightFailed {
                reason: "PostgreSQL role lacks `REPLICATION` privilege; run `ALTER ROLE <user> WITH REPLICATION`"
                    .to_owned(),
            });
        }
        if !self.publication_exists {
            return Err(PgSourceError::WalPreflightFailed {
                reason: format!(
                    "PostgreSQL publication `{publication_name}` does not exist; create it with `CREATE PUBLICATION {publication_name} FOR TABLE ...`"
                ),
            });
        }
        Ok(())
    }
}

/// Replication slot state returned by [`crate::PostgresBackend::ensure_replication_slot`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WalSlotInfo {
    /// Replication slot name.
    pub slot_name: String,
    /// Confirmed flush LSN persisted by PostgreSQL on this slot (`0` if newly created).
    pub confirmed_flush_lsn: u64,
    /// Current WAL head LSN at run start (the upper bound for this bounded incremental run).
    pub current_wal_lsn: u64,
    /// Consistent snapshot LSN established when creating a new slot (used for initial `COPY`).
    pub consistent_point_lsn: u64,
    /// Optional exported PostgreSQL transaction snapshot identifier (`SET TRANSACTION SNAPSHOT`).
    pub snapshot_name: Option<String>,
}

impl WalSlotInfo {
    /// Compute replication slot lag in bytes (`current_wal_lsn.saturating_sub(confirmed_flush_lsn)`).
    #[must_use]
    pub const fn slot_lag_bytes(&self) -> u64 {
        self.current_wal_lsn
            .saturating_sub(self.confirmed_flush_lsn)
    }
}

/// Bounded WAL streaming request passed to [`crate::PostgresBackend::stream_wal_changes`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WalStreamRequest {
    /// Logical replication slot name.
    pub replication_slot: String,
    /// Logical replication publication name.
    pub publication_name: String,
    /// Exclusive lower-bound LSN (stream changes strictly after `start_lsn`).
    pub start_lsn: u64,
    /// Inclusive upper-bound LSN for this bounded incremental run.
    pub target_lsn: u64,
    /// Target table to filter decoded events for.
    pub table: TableId,
}

/// Raw `pgoutput` logical replication message paired with its WAL LSN.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PgWalMessage {
    /// Monotonic 64-bit PostgreSQL WAL LSN of this message.
    pub lsn: u64,
    /// Raw `pgoutput` protocol v1 payload bytes.
    pub payload: Vec<u8>,
}

/// Summary metadata for a bounded WAL CDC run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WalRunSummary {
    /// Replication slot used for the run.
    pub replication_slot: String,
    /// Publication used for the run.
    pub publication_name: String,
    /// Whether an initial consistent `COPY` snapshot was executed during this run.
    pub performed_initial_snapshot: bool,
    /// Target upper-bound LSN for this bounded run (to confirm only after durable sink commit).
    pub target_lsn: u64,
    /// Observed slot lag in bytes at run start.
    pub slot_lag_bytes: u64,
    /// Whether `slot_lag_bytes` exceeded `slot_lag_warning_bytes`.
    pub slot_lag_warning_emitted: bool,
}

/// Column metadata carried in a `pgoutput` `Relation ('R')` message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PgOutputColumn {
    /// Column flags (`bit 0` = part of replica identity key).
    pub flags: u8,
    /// Column name.
    pub name: String,
    /// PostgreSQL type OID.
    pub type_oid: u32,
    /// PostgreSQL type modifier (`atttypmod`).
    pub type_modifier: i32,
}

/// Single column value inside a `pgoutput` `TupleData` payload.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PgTupleColumn {
    /// SQL `NULL` (`'n'`).
    Null,
    /// Unchanged `TOASTed` value (`'u'`).
    UnchangedToast,
    /// Text-encoded value bytes (`'t'`).
    Text(Vec<u8>),
    /// Binary-encoded value bytes (`'b'`).
    Binary(Vec<u8>),
}

/// Decoded `pgoutput` v1 logical replication protocol message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PgOutputMessage {
    /// Transaction begin (`'B'`).
    Begin {
        /// Final LSN of the transaction.
        final_lsn: u64,
        /// Commit timestamp in microseconds since PostgreSQL epoch (2000-01-01).
        commit_ts_micros: i64,
        /// Transaction XID.
        xid: u32,
    },
    /// Transaction commit (`'C'`).
    Commit {
        /// Commit flags (currently 0).
        flags: u8,
        /// LSN of the commit record.
        commit_lsn: u64,
        /// End LSN of the transaction.
        end_lsn: u64,
        /// Commit timestamp in microseconds since PostgreSQL epoch.
        commit_ts_micros: i64,
    },
    /// Relation schema descriptor (`'R'`).
    Relation {
        /// Relation OID.
        relation_id: u32,
        /// Schema namespace (empty string means `pg_catalog`).
        namespace: String,
        /// Table name.
        name: String,
        /// Replica identity setting (`'d'`, `'n'`, `'f'`, `'i'`).
        replica_identity: u8,
        /// Ordered table columns.
        columns: Vec<PgOutputColumn>,
    },
    /// Row insertion (`'I'`).
    Insert {
        /// Relation OID.
        relation_id: u32,
        /// New tuple values.
        tuple: Vec<PgTupleColumn>,
    },
    /// Row update (`'U'`).
    Update {
        /// Relation OID.
        relation_id: u32,
        /// Optional old key/tuple (`'K'` or `'O'`).
        old_tuple: Option<Vec<PgTupleColumn>>,
        /// New tuple values (`'N'`).
        new_tuple: Vec<PgTupleColumn>,
    },
    /// Row deletion (`'D'`).
    Delete {
        /// Relation OID.
        relation_id: u32,
        /// Whether the tuple is a key-only tuple (`'K'`) vs full old tuple (`'O'`).
        is_key_only: bool,
        /// Key or full old tuple values.
        old_tuple: Vec<PgTupleColumn>,
    },
    /// Table truncation (`'T'`).
    Truncate {
        /// Truncate option bitmask (`1` = CASCADE, `2` = RESTART IDENTITY).
        options: u8,
        /// Truncated relation OIDs.
        relation_ids: Vec<u32>,
    },
}

struct WireReader<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> WireReader<'a> {
    const fn new(buf: &'a [u8]) -> Self {
        Self { buf, pos: 0 }
    }

    fn read_u8(&mut self) -> PgResult<u8> {
        let b = *self.buf.get(self.pos).ok_or(PgSourceError::UnexpectedEof {
            offset: self.pos,
            reason: "expected u8 in pgoutput message",
        })?;
        self.pos = self.pos.saturating_add(1);
        Ok(b)
    }

    fn read_u16(&mut self) -> PgResult<u16> {
        let bytes = self.read_exact::<2>("expected u16 in pgoutput message")?;
        Ok(u16::from_be_bytes(bytes))
    }

    fn read_u32(&mut self) -> PgResult<u32> {
        let bytes = self.read_exact::<4>("expected u32 in pgoutput message")?;
        Ok(u32::from_be_bytes(bytes))
    }

    fn read_i32(&mut self) -> PgResult<i32> {
        let bytes = self.read_exact::<4>("expected i32 in pgoutput message")?;
        Ok(i32::from_be_bytes(bytes))
    }

    fn read_u64(&mut self) -> PgResult<u64> {
        let bytes = self.read_exact::<8>("expected u64 in pgoutput message")?;
        Ok(u64::from_be_bytes(bytes))
    }

    fn read_i64(&mut self) -> PgResult<i64> {
        let bytes = self.read_exact::<8>("expected i64 in pgoutput message")?;
        Ok(i64::from_be_bytes(bytes))
    }

    fn read_exact<const N: usize>(&mut self, reason: &'static str) -> PgResult<[u8; N]> {
        let end = self
            .pos
            .checked_add(N)
            .ok_or(PgSourceError::UnexpectedEof {
                offset: self.pos,
                reason,
            })?;
        let slice = self
            .buf
            .get(self.pos..end)
            .ok_or(PgSourceError::UnexpectedEof {
                offset: self.pos,
                reason,
            })?;
        let mut out = [0u8; N];
        out.copy_from_slice(slice);
        self.pos = end;
        Ok(out)
    }

    fn read_cstr(&mut self) -> PgResult<String> {
        let rest = &self.buf[self.pos..];
        let nul_offset = rest
            .iter()
            .position(|&b| b == 0)
            .ok_or(PgSourceError::UnexpectedEof {
                offset: self.pos,
                reason: "unterminated C string in pgoutput message",
            })?;
        let s = std::str::from_utf8(&rest[..nul_offset])
            .map_err(|_| PgSourceError::MalformedWalMessage {
                offset: self.pos,
                reason: "invalid UTF-8 in pgoutput C string".to_owned(),
            })?
            .to_owned();
        self.pos = self.pos.saturating_add(nul_offset).saturating_add(1);
        Ok(s)
    }

    fn read_bytes(&mut self, len: usize) -> PgResult<Vec<u8>> {
        if len > MAX_FIELD_BYTES {
            return Err(PgSourceError::LimitExceeded {
                offset: self.pos,
                reason: format!("pgoutput field length {len} exceeds cap {MAX_FIELD_BYTES}"),
            });
        }
        let end = self
            .pos
            .checked_add(len)
            .ok_or(PgSourceError::UnexpectedEof {
                offset: self.pos,
                reason: "pgoutput field length overflow",
            })?;
        let slice = self
            .buf
            .get(self.pos..end)
            .ok_or(PgSourceError::UnexpectedEof {
                offset: self.pos,
                reason: "truncated pgoutput tuple field payload",
            })?;
        self.pos = end;
        Ok(slice.to_vec())
    }

    fn read_tuple_data(&mut self) -> PgResult<Vec<PgTupleColumn>> {
        let ncols = usize::from(self.read_u16()?);
        if ncols > MAX_WAL_COLUMNS {
            return Err(PgSourceError::LimitExceeded {
                offset: self.pos,
                reason: format!(
                    "pgoutput tuple column count {ncols} exceeds cap {MAX_WAL_COLUMNS}"
                ),
            });
        }
        let mut cols = Vec::with_capacity(ncols.min(64));
        for _ in 0..ncols {
            let kind = self.read_u8()?;
            match kind {
                b'n' => cols.push(PgTupleColumn::Null),
                b'u' => cols.push(PgTupleColumn::UnchangedToast),
                b't' => {
                    let len = usize::try_from(self.read_u32()?).map_err(|_| {
                        PgSourceError::LimitExceeded {
                            offset: self.pos,
                            reason: "pgoutput text field length overflows usize".to_owned(),
                        }
                    })?;
                    cols.push(PgTupleColumn::Text(self.read_bytes(len)?));
                }
                b'b' => {
                    let len = usize::try_from(self.read_u32()?).map_err(|_| {
                        PgSourceError::LimitExceeded {
                            offset: self.pos,
                            reason: "pgoutput binary field length overflows usize".to_owned(),
                        }
                    })?;
                    cols.push(PgTupleColumn::Binary(self.read_bytes(len)?));
                }
                other => {
                    return Err(PgSourceError::MalformedWalMessage {
                        offset: self.pos.saturating_sub(1),
                        reason: format!("unknown pgoutput tuple column kind byte 0x{other:02X}"),
                    });
                }
            }
        }
        Ok(cols)
    }
}

/// Decode a single PostgreSQL `pgoutput` protocol v1 message payload.
///
/// # Errors
/// Returns [`PgSourceError`] if the message is empty, truncated, malformed, or exceeds bounds.
pub fn decode_pgoutput_message(payload: &[u8]) -> PgResult<PgOutputMessage> {
    if payload.len() > MAX_WAL_MESSAGE_BYTES {
        return Err(PgSourceError::LimitExceeded {
            offset: 0,
            reason: format!(
                "pgoutput message length {} exceeds cap {MAX_WAL_MESSAGE_BYTES}",
                payload.len()
            ),
        });
    }
    let mut r = WireReader::new(payload);
    let tag = r.read_u8()?;
    match tag {
        b'B' => Ok(PgOutputMessage::Begin {
            final_lsn: r.read_u64()?,
            commit_ts_micros: r.read_i64()?,
            xid: r.read_u32()?,
        }),
        b'C' => Ok(PgOutputMessage::Commit {
            flags: r.read_u8()?,
            commit_lsn: r.read_u64()?,
            end_lsn: r.read_u64()?,
            commit_ts_micros: r.read_i64()?,
        }),
        b'R' => decode_relation(&mut r),
        b'I' => {
            let relation_id = r.read_u32()?;
            let marker = r.read_u8()?;
            if marker != b'N' {
                return Err(PgSourceError::MalformedWalMessage {
                    offset: r.pos.saturating_sub(1),
                    reason: format!("expected 'N' tuple marker in Insert, got 0x{marker:02X}"),
                });
            }
            let tuple = r.read_tuple_data()?;
            Ok(PgOutputMessage::Insert { relation_id, tuple })
        }
        b'U' => decode_update(&mut r),
        b'D' => {
            let relation_id = r.read_u32()?;
            let marker = r.read_u8()?;
            let is_key_only = match marker {
                b'K' => true,
                b'O' => false,
                other => {
                    return Err(PgSourceError::MalformedWalMessage {
                        offset: r.pos.saturating_sub(1),
                        reason: format!(
                            "expected 'K' or 'O' tuple marker in Delete, got 0x{other:02X}"
                        ),
                    });
                }
            };
            let old_tuple = r.read_tuple_data()?;
            Ok(PgOutputMessage::Delete {
                relation_id,
                is_key_only,
                old_tuple,
            })
        }
        b'T' => decode_truncate(&mut r),
        other => Err(PgSourceError::MalformedWalMessage {
            offset: 0,
            reason: format!("unsupported pgoutput message tag 0x{other:02X}"),
        }),
    }
}

fn decode_relation(r: &mut WireReader<'_>) -> PgResult<PgOutputMessage> {
    let relation_id = r.read_u32()?;
    let namespace = r.read_cstr()?;
    let name = r.read_cstr()?;
    let replica_identity = r.read_u8()?;
    let ncols = usize::from(r.read_u16()?);
    if ncols > MAX_WAL_COLUMNS {
        return Err(PgSourceError::LimitExceeded {
            offset: r.pos,
            reason: format!("pgoutput relation column count {ncols} exceeds cap {MAX_WAL_COLUMNS}"),
        });
    }
    let mut columns = Vec::with_capacity(ncols.min(64));
    for _ in 0..ncols {
        let flags = r.read_u8()?;
        let col_name = r.read_cstr()?;
        let type_oid = r.read_u32()?;
        let type_modifier = r.read_i32()?;
        columns.push(PgOutputColumn {
            flags,
            name: col_name,
            type_oid,
            type_modifier,
        });
    }
    Ok(PgOutputMessage::Relation {
        relation_id,
        namespace,
        name,
        replica_identity,
        columns,
    })
}

fn decode_update(r: &mut WireReader<'_>) -> PgResult<PgOutputMessage> {
    let relation_id = r.read_u32()?;
    let marker = r.read_u8()?;
    let old_tuple = match marker {
        b'K' | b'O' => {
            let old = r.read_tuple_data()?;
            let new_marker = r.read_u8()?;
            if new_marker != b'N' {
                return Err(PgSourceError::MalformedWalMessage {
                    offset: r.pos.saturating_sub(1),
                    reason: format!("expected 'N' tuple marker in Update, got 0x{new_marker:02X}"),
                });
            }
            Some(old)
        }
        b'N' => None,
        other => {
            return Err(PgSourceError::MalformedWalMessage {
                offset: r.pos.saturating_sub(1),
                reason: format!("unexpected tuple marker 0x{other:02X} in Update"),
            });
        }
    };
    let new_tuple = r.read_tuple_data()?;
    Ok(PgOutputMessage::Update {
        relation_id,
        old_tuple,
        new_tuple,
    })
}

fn decode_truncate(r: &mut WireReader<'_>) -> PgResult<PgOutputMessage> {
    let nrels = usize::try_from(r.read_u32()?).map_err(|_| PgSourceError::LimitExceeded {
        offset: r.pos,
        reason: "pgoutput truncate relation count overflows usize".to_owned(),
    })?;
    if nrels > MAX_WAL_COLUMNS {
        return Err(PgSourceError::LimitExceeded {
            offset: r.pos,
            reason: format!("pgoutput truncate relation count {nrels} exceeds cap"),
        });
    }
    let options = r.read_u8()?;
    let mut relation_ids = Vec::with_capacity(nrels.min(64));
    for _ in 0..nrels {
        relation_ids.push(r.read_u32()?);
    }
    Ok(PgOutputMessage::Truncate {
        options,
        relation_ids,
    })
}

/// Build the CDC Arrow [`SchemaRef`] by appending non-nullable `_version` (`Int64`) and
/// `_is_deleted` (`Boolean`) columns to a projected table schema (if not already present).
///
/// For WAL CDC delete tombstones, non-PK columns are marked nullable in the CDC schema so
/// key-only `DELETE` tuples (`REPLICA IDENTITY DEFAULT`) can emit `NULL` for non-key columns.
#[must_use]
pub fn build_wal_cdc_arrow_schema(base: &SchemaRef, primary_key: &[String]) -> SchemaRef {
    let mut fields: Vec<Field> = base
        .fields()
        .iter()
        .map(|f| {
            let is_pk = primary_key.iter().any(|pk| pk == f.name());
            if is_pk {
                f.as_ref().clone()
            } else {
                f.as_ref().clone().with_nullable(true)
            }
        })
        .collect();
    if !fields.iter().any(|f| f.name() == CDC_VERSION_COLUMN) {
        fields.push(Field::new(CDC_VERSION_COLUMN, DataType::Int64, false));
    }
    if !fields.iter().any(|f| f.name() == CDC_IS_DELETED_COLUMN) {
        fields.push(Field::new(CDC_IS_DELETED_COLUMN, DataType::Boolean, false));
    }
    Arc::new(Schema::new_with_metadata(fields, base.metadata().clone()))
}

/// Attach constant `_version` (`lsn`) and `_is_deleted` (`false`) metadata columns to an initial
/// snapshot [`RecordBatch`].
///
/// # Errors
/// Returns [`PgSourceError`] if `lsn` overflows `i64` or Arrow batch construction fails.
pub fn attach_cdc_metadata_columns(
    batch: &RecordBatch,
    cdc_schema: &SchemaRef,
    lsn: u64,
    is_deleted: bool,
) -> PgResult<RecordBatch> {
    let version = i64::try_from(lsn).map_err(|_| PgSourceError::MalformedWalMessage {
        offset: 0,
        reason: format!("WAL LSN {} exceeds signed 64-bit range", format_pg_lsn(lsn)),
    })?;
    let nrows = batch.num_rows();
    let mut columns: Vec<ArrayRef> = batch.columns().to_vec();
    let version_arr: ArrayRef = Arc::new(Int64Array::from(vec![version; nrows]));
    let deleted_arr: ArrayRef = Arc::new(BooleanArray::from(vec![is_deleted; nrows]));
    columns.push(version_arr);
    columns.push(deleted_arr);
    RecordBatch::try_new(Arc::clone(cdc_schema), columns).map_err(|err| {
        PgSourceError::MalformedWalMessage {
            offset: 0,
            reason: format!("failed to attach CDC metadata columns: {err}"),
        }
    })
}

/// Stateful, `ByteBudget`-bounded converter turning `pgoutput` messages for a target table into
/// Arrow [`RecordBatch`]es with `_version` (LSN) and `_is_deleted` columns.
pub struct WalCdcBatchDecoder {
    table: TableId,
    cdc_schema: SchemaRef,
    /// Projected column names (excluding synthetic `_version` / `_is_deleted`).
    projected_columns: Vec<String>,
    /// Indices into `projected_columns` that belong to the table's primary key.
    primary_key_indices: Vec<usize>,
    /// Active relation metadata keyed by PostgreSQL relation OID (capped at [`MAX_WAL_RELATIONS`]).
    relations: BTreeMap<u32, RelationBinding>,
    /// Buffered decoded rows awaiting flush into an Arrow `RecordBatch`.
    buffered_rows: Vec<DecodedWalRow>,
    /// Estimated byte size of `buffered_rows`.
    buffered_bytes: usize,
    /// Target flush threshold in bytes (clamped to `budget.capacity()`).
    target_batch_bytes: usize,
    /// Maximum LSN observed among buffered rows.
    last_buffered_lsn: Option<u64>,
    /// Shared worker `ByteBudget` enforcing bounded WAL memory.
    budget: Arc<ByteBudget>,
    /// Budget permits held for currently buffered rows (dropped on flush).
    held_permits: Vec<BudgetPermit>,
}

struct RelationBinding {
    table: TableId,
    /// Map from projected column index -> index inside `pgoutput` `TupleData`.
    col_indices: Vec<Option<usize>>,
}

struct DecodedWalRow {
    values: Vec<PgTupleColumn>,
    lsn: i64,
    is_deleted: bool,
}

impl WalCdcBatchDecoder {
    /// Create a new WAL CDC batch decoder for `table` and `projected_schema`.
    #[must_use]
    pub fn new(
        table: TableId,
        projected_schema: &SchemaRef,
        primary_key: &[String],
        target_batch_bytes: usize,
        budget: Arc<ByteBudget>,
    ) -> Self {
        let projected_columns: Vec<String> = projected_schema
            .fields()
            .iter()
            .map(|f| f.name().clone())
            .collect();
        let primary_key_indices: Vec<usize> = primary_key
            .iter()
            .filter_map(|pk| projected_columns.iter().position(|col| col == pk))
            .collect();
        let cdc_schema = build_wal_cdc_arrow_schema(projected_schema, primary_key);
        let budget_cap = budget.capacity().max(1);
        let effective_target = target_batch_bytes.max(1).min(budget_cap);
        Self {
            table,
            cdc_schema,
            projected_columns,
            primary_key_indices,
            relations: BTreeMap::new(),
            buffered_rows: Vec::new(),
            buffered_bytes: 0,
            target_batch_bytes: effective_target,
            last_buffered_lsn: None,
            budget,
            held_permits: Vec::new(),
        }
    }

    /// Return the output CDC Arrow schema (projected columns + `_version` + `_is_deleted`).
    #[must_use]
    pub fn cdc_schema(&self) -> SchemaRef {
        Arc::clone(&self.cdc_schema)
    }

    /// Feed a single raw [`PgWalMessage`]. Returns any flushed `(RecordBatch, max_lsn)` batches
    /// (zero, one, or more when budget pressure or PK-updating `UPDATE`s trigger an immediate flush).
    ///
    /// # Errors
    /// Returns [`PgSourceError`] if wire decoding, budget acquisition, cancellation, `TRUNCATE` on
    /// the tracked table, unchanged `TOAST` column materialization, or Arrow conversion fails.
    pub async fn push_message(
        &mut self,
        msg: &PgWalMessage,
        cancel: &CancellationToken,
    ) -> PgResult<Vec<(RecordBatch, u64)>> {
        let decoded = decode_pgoutput_message(&msg.payload)?;
        match decoded {
            PgOutputMessage::Relation {
                relation_id,
                namespace,
                name,
                columns,
                ..
            } => {
                self.handle_relation(relation_id, namespace, name, &columns)?;
                Ok(Vec::new())
            }
            PgOutputMessage::Insert { relation_id, tuple } => {
                self.buffer_tuple(relation_id, &tuple, None, msg.lsn, false, cancel)
                    .await
            }
            PgOutputMessage::Update {
                relation_id,
                old_tuple,
                new_tuple,
                ..
            } => {
                let mut batches = Vec::new();
                if let Some(ref old) = old_tuple
                    && self.primary_key_changed(relation_id, old, &new_tuple)
                {
                    // Emit a delete tombstone for the old primary key before upserting the new key.
                    batches.extend(
                        self.buffer_tuple(relation_id, old, None, msg.lsn, true, cancel)
                            .await?,
                    );
                }
                batches.extend(
                    self.buffer_tuple(
                        relation_id,
                        &new_tuple,
                        old_tuple.as_deref(),
                        msg.lsn,
                        false,
                        cancel,
                    )
                    .await?,
                );
                Ok(batches)
            }
            PgOutputMessage::Delete {
                relation_id,
                old_tuple,
                ..
            } => {
                self.buffer_tuple(relation_id, &old_tuple, None, msg.lsn, true, cancel)
                    .await
            }
            PgOutputMessage::Truncate { relation_ids, .. } => {
                self.handle_truncate(&relation_ids)?;
                Ok(Vec::new())
            }
            PgOutputMessage::Begin { .. } | PgOutputMessage::Commit { .. } => Ok(Vec::new()),
        }
    }

    /// Blocking variant of [`Self::push_message`] intended for execution inside a dedicated
    /// `tokio::task::spawn_blocking` worker thread.
    ///
    /// Takes ownership of `msg` and its raw payload `msg_permit` so raw wire bytes are freed
    /// immediately after `pgoutput` decoding and `msg_permit` is released before any FIFO
    /// `ByteBudget` wait or downstream batch emit (`on_batch`).
    ///
    /// Returns `Ok(true)` to continue streaming or `Ok(false)` if `on_batch` indicated the
    /// downstream channel closed or was cancelled.
    #[expect(clippy::too_many_arguments)]
    pub(crate) fn push_message_blocking<F>(
        &mut self,
        handle: &tokio::runtime::Handle,
        msg: PgWalMessage,
        mut msg_permit: Option<BudgetPermit>,
        chunk_permit: &mut Option<BudgetPermit>,
        remaining_chunk_bytes: usize,
        cancel: &CancellationToken,
        mut on_batch: F,
    ) -> CoreResult<bool>
    where
        F: FnMut(RecordBatch, u64) -> CoreResult<bool>,
    {
        if cancel.is_cancelled() {
            return Err(CoreError::Cancelled);
        }
        let lsn = msg.lsn;
        let decoded = decode_pgoutput_message(&msg.payload).map_err(CoreError::from)?;
        drop(msg);

        match decoded {
            PgOutputMessage::Relation {
                relation_id,
                namespace,
                name,
                columns,
                ..
            } => {
                drop(msg_permit);
                self.handle_relation(relation_id, namespace, name, &columns)
                    .map_err(CoreError::from)?;
                Ok(true)
            }
            PgOutputMessage::Insert { relation_id, tuple } => self.buffer_tuple_blocking(
                handle,
                relation_id,
                &tuple,
                None,
                lsn,
                false,
                &mut msg_permit,
                chunk_permit,
                remaining_chunk_bytes,
                cancel,
                &mut on_batch,
            ),
            PgOutputMessage::Update {
                relation_id,
                old_tuple,
                new_tuple,
                ..
            } => {
                if let Some(ref old) = old_tuple
                    && self.primary_key_changed(relation_id, old, &new_tuple)
                    && !self.buffer_tuple_blocking(
                        handle,
                        relation_id,
                        old,
                        None,
                        lsn,
                        true,
                        &mut msg_permit,
                        chunk_permit,
                        remaining_chunk_bytes,
                        cancel,
                        &mut on_batch,
                    )?
                {
                    return Ok(false);
                }
                self.buffer_tuple_blocking(
                    handle,
                    relation_id,
                    &new_tuple,
                    old_tuple.as_deref(),
                    lsn,
                    false,
                    &mut msg_permit,
                    chunk_permit,
                    remaining_chunk_bytes,
                    cancel,
                    &mut on_batch,
                )
            }
            PgOutputMessage::Delete {
                relation_id,
                old_tuple,
                ..
            } => self.buffer_tuple_blocking(
                handle,
                relation_id,
                &old_tuple,
                None,
                lsn,
                true,
                &mut msg_permit,
                chunk_permit,
                remaining_chunk_bytes,
                cancel,
                &mut on_batch,
            ),
            PgOutputMessage::Truncate { relation_ids, .. } => {
                drop(msg_permit);
                self.handle_truncate(&relation_ids)
                    .map_err(CoreError::from)?;
                Ok(true)
            }
            PgOutputMessage::Begin { .. } | PgOutputMessage::Commit { .. } => {
                drop(msg_permit);
                Ok(true)
            }
        }
    }

    fn handle_relation(
        &mut self,
        relation_id: u32,
        namespace: String,
        name: String,
        columns: &[PgOutputColumn],
    ) -> PgResult<()> {
        if !self.relations.contains_key(&relation_id) && self.relations.len() >= MAX_WAL_RELATIONS {
            return Err(PgSourceError::LimitExceeded {
                offset: 0,
                reason: format!(
                    "pgoutput relation cache exceeded maximum of {MAX_WAL_RELATIONS} entries"
                ),
            });
        }
        let rel_table = TableId::new(namespace, name);
        let col_indices = self
            .projected_columns
            .iter()
            .map(|proj_name| columns.iter().position(|c| c.name == *proj_name))
            .collect();
        self.relations.insert(
            relation_id,
            RelationBinding {
                table: rel_table,
                col_indices,
            },
        );
        Ok(())
    }

    fn handle_truncate(&self, relation_ids: &[u32]) -> PgResult<()> {
        if relation_ids.iter().any(|rel_id| {
            self.relations
                .get(rel_id)
                .is_some_and(|binding| binding.table == self.table)
        }) {
            return Err(PgSourceError::UnsupportedWalTruncate {
                table: self.table.to_string(),
            });
        }
        Ok(())
    }

    /// Flush any remaining buffered WAL rows into a final `(RecordBatch, max_lsn)`.
    ///
    /// # Errors
    /// Returns [`PgSourceError`] if Arrow batch construction fails.
    pub fn finish(&mut self) -> PgResult<Option<(RecordBatch, u64)>> {
        if self.buffered_rows.is_empty() {
            return Ok(None);
        }
        self.flush_buffered()
    }

    fn primary_key_changed(
        &self,
        relation_id: u32,
        old_tuple: &[PgTupleColumn],
        new_tuple: &[PgTupleColumn],
    ) -> bool {
        if self.primary_key_indices.is_empty() {
            return false;
        }
        let Some(binding) = self.relations.get(&relation_id) else {
            return false;
        };
        if binding.table != self.table {
            return false;
        }
        self.primary_key_indices.iter().any(|&proj_idx| {
            let Some(tuple_idx) = binding.col_indices.get(proj_idx).and_then(|opt| *opt) else {
                return false;
            };
            let old_val = old_tuple.get(tuple_idx);
            let new_val = new_tuple.get(tuple_idx);
            // Only treat concrete differing values as a PK change (ignore Null/UnchangedToast).
            matches!(
                (old_val, new_val),
                (
                    Some(PgTupleColumn::Text(_) | PgTupleColumn::Binary(_)),
                    Some(PgTupleColumn::Text(_) | PgTupleColumn::Binary(_))
                )
            ) && old_val != new_val
        })
    }

    fn prepare_buffered_row(
        &self,
        relation_id: u32,
        tuple: &[PgTupleColumn],
        fallback_old_tuple: Option<&[PgTupleColumn]>,
        lsn: u64,
        is_deleted: bool,
    ) -> PgResult<Option<(DecodedWalRow, usize)>> {
        let Some(binding) = self.relations.get(&relation_id) else {
            return Ok(None);
        };
        if binding.table != self.table {
            return Ok(None);
        }
        let version = i64::try_from(lsn).map_err(|_| PgSourceError::MalformedWalMessage {
            offset: 0,
            reason: format!("WAL LSN {} exceeds signed 64-bit range", format_pg_lsn(lsn)),
        })?;

        let mut projected_vals = Vec::with_capacity(self.projected_columns.len());
        let mut row_bytes: usize = 32;
        for (proj_idx, col_idx_opt) in binding.col_indices.iter().enumerate() {
            let mut val = col_idx_opt
                .and_then(|idx| tuple.get(idx))
                .cloned()
                .unwrap_or(PgTupleColumn::Null);
            if matches!(val, PgTupleColumn::UnchangedToast) {
                if is_deleted {
                    // Delete tombstones only identify rows by key; non-key columns are null.
                    val = PgTupleColumn::Null;
                } else if let Some(old_val) = col_idx_opt
                    .and_then(|idx| fallback_old_tuple.and_then(|old| old.get(idx)))
                    .filter(|v| !matches!(v, PgTupleColumn::UnchangedToast))
                {
                    val = old_val.clone();
                } else {
                    return Err(PgSourceError::UnchangedToastColumn {
                        table: self.table.to_string(),
                        column: self.projected_columns[proj_idx].clone(),
                    });
                }
            }
            row_bytes = row_bytes.saturating_add(match &val {
                PgTupleColumn::Text(b) | PgTupleColumn::Binary(b) => b.len().saturating_add(16),
                PgTupleColumn::Null | PgTupleColumn::UnchangedToast => 8,
            });
            projected_vals.push(val);
        }

        Ok(Some((
            DecodedWalRow {
                values: projected_vals,
                lsn: version,
                is_deleted,
            },
            row_bytes,
        )))
    }

    async fn buffer_tuple(
        &mut self,
        relation_id: u32,
        tuple: &[PgTupleColumn],
        fallback_old_tuple: Option<&[PgTupleColumn]>,
        lsn: u64,
        is_deleted: bool,
        cancel: &CancellationToken,
    ) -> PgResult<Vec<(RecordBatch, u64)>> {
        let Some((row, row_bytes)) =
            self.prepare_buffered_row(relation_id, tuple, fallback_old_tuple, lsn, is_deleted)?
        else {
            return Ok(Vec::new());
        };

        let mut flushed = Vec::new();
        let permit = if let Some(permit) = self.budget.try_acquire(row_bytes)? {
            permit
        } else {
            // Flush buffered rows and release held permits BEFORE blocking on ByteBudget so
            // we never self-deadlock on FIFO permits already held by this decoder.
            if !self.buffered_rows.is_empty()
                && let Some(batch) = self.flush_buffered()?
            {
                flushed.push(batch);
            }
            self.budget.acquire_cancellable(row_bytes, cancel).await?
        };
        self.held_permits.push(permit);
        self.buffered_rows.push(row);
        self.buffered_bytes = self.buffered_bytes.saturating_add(row_bytes);
        self.last_buffered_lsn = Some(self.last_buffered_lsn.map_or(lsn, |prev| prev.max(lsn)));

        if self.buffered_bytes >= self.target_batch_bytes
            && let Some(batch) = self.flush_buffered()?
        {
            flushed.push(batch);
        }
        Ok(flushed)
    }

    #[expect(clippy::too_many_arguments)]
    fn buffer_tuple_blocking<F>(
        &mut self,
        handle: &tokio::runtime::Handle,
        relation_id: u32,
        tuple: &[PgTupleColumn],
        fallback_old_tuple: Option<&[PgTupleColumn]>,
        lsn: u64,
        is_deleted: bool,
        msg_permit: &mut Option<BudgetPermit>,
        chunk_permit: &mut Option<BudgetPermit>,
        remaining_chunk_bytes: usize,
        cancel: &CancellationToken,
        on_batch: &mut F,
    ) -> CoreResult<bool>
    where
        F: FnMut(RecordBatch, u64) -> CoreResult<bool>,
    {
        let Some((row, row_bytes)) = self
            .prepare_buffered_row(relation_id, tuple, fallback_old_tuple, lsn, is_deleted)
            .map_err(CoreError::from)?
        else {
            return Ok(true);
        };

        let Some(permit) = self.acquire_row_permit_blocking(
            handle,
            row_bytes,
            msg_permit,
            chunk_permit,
            remaining_chunk_bytes,
            cancel,
            on_batch,
        )?
        else {
            return Ok(false);
        };

        self.held_permits.push(permit);
        self.buffered_rows.push(row);
        self.buffered_bytes = self.buffered_bytes.saturating_add(row_bytes);
        self.last_buffered_lsn = Some(self.last_buffered_lsn.map_or(lsn, |prev| prev.max(lsn)));

        if self.buffered_bytes >= self.target_batch_bytes
            && let Some((batch, max_lsn)) = self.flush_buffered().map_err(CoreError::from)?
        {
            // Release all raw message permits before awaiting downstream batch permits.
            drop(msg_permit.take());
            drop(chunk_permit.take());
            if !on_batch(batch, max_lsn)? {
                return Ok(false);
            }
            if remaining_chunk_bytes > 0 {
                *chunk_permit = Some(
                    handle.block_on(
                        self.budget
                            .acquire_cancellable(remaining_chunk_bytes, cancel),
                    )?,
                );
            }
        }
        Ok(true)
    }

    #[expect(clippy::too_many_arguments)]
    fn acquire_row_permit_blocking<F>(
        &mut self,
        handle: &tokio::runtime::Handle,
        row_bytes: usize,
        msg_permit: &mut Option<BudgetPermit>,
        chunk_permit: &mut Option<BudgetPermit>,
        remaining_chunk_bytes: usize,
        cancel: &CancellationToken,
        on_batch: &mut F,
    ) -> CoreResult<Option<BudgetPermit>>
    where
        F: FnMut(RecordBatch, u64) -> CoreResult<bool>,
    {
        if let Some(mut permit) = msg_permit.take() {
            if permit.bytes() >= row_bytes {
                let excess = permit.bytes() - row_bytes;
                if excess > 0 {
                    permit.release(excess)?;
                }
                return Ok(Some(permit));
            }
            let shortfall = row_bytes - permit.bytes();
            if let Some(extra) = self.budget.try_acquire(shortfall)? {
                permit.merge(extra)?;
                return Ok(Some(permit));
            }
            // Drop raw message permit before flushing or blocking on the FIFO ByteBudget.
            drop(permit);
        } else if let Some(permit) = self.budget.try_acquire(row_bytes)? {
            return Ok(Some(permit));
        }

        // Release remaining chunk permit before flushing or blocking to prevent FIFO hold-and-wait.
        drop(chunk_permit.take());

        if !self.buffered_rows.is_empty()
            && let Some((batch, max_lsn)) = self.flush_buffered().map_err(CoreError::from)?
            && !on_batch(batch, max_lsn)?
        {
            return Ok(None);
        }

        if remaining_chunk_bytes == 0 {
            let permit = handle.block_on(self.budget.acquire_cancellable(row_bytes, cancel))?;
            return Ok(Some(permit));
        }

        let total = row_bytes.saturating_add(remaining_chunk_bytes);
        let mut combined = handle.block_on(self.budget.acquire_cancellable(total, cancel))?;
        let row_permit = combined.split(row_bytes)?;
        *chunk_permit = Some(combined);
        Ok(Some(row_permit))
    }

    fn flush_buffered(&mut self) -> PgResult<Option<(RecordBatch, u64)>> {
        let rows = std::mem::take(&mut self.buffered_rows);
        self.buffered_bytes = 0;
        let max_lsn = self.last_buffered_lsn.take().unwrap_or(0);
        let nrows = rows.len();
        if nrows == 0 {
            self.held_permits.clear();
            return Ok(None);
        }

        let mut arrays: Vec<ArrayRef> = Vec::with_capacity(self.cdc_schema.fields().len());
        let table_name = self.table.to_string();
        for (col_idx, col_name) in self.projected_columns.iter().enumerate() {
            let field = self.cdc_schema.field(col_idx);
            let arr = build_arrow_column(&table_name, field, col_name, col_idx, &rows)?;
            arrays.push(arr);
        }

        let versions: Vec<i64> = rows.iter().map(|r| r.lsn).collect();
        let deleted: Vec<bool> = rows.iter().map(|r| r.is_deleted).collect();
        arrays.push(Arc::new(Int64Array::from(versions)));
        arrays.push(Arc::new(BooleanArray::from(deleted)));

        let batch = RecordBatch::try_new(Arc::clone(&self.cdc_schema), arrays).map_err(|err| {
            PgSourceError::MalformedWalMessage {
                offset: 0,
                reason: format!("failed to build WAL CDC RecordBatch: {err}"),
            }
        })?;
        // Release row permits only after batch construction finishes.
        self.held_permits.clear();
        Ok(Some((batch, max_lsn)))
    }
}

fn unchanged_toast_err(table: &str, col_name: &str) -> PgSourceError {
    PgSourceError::UnchangedToastColumn {
        table: table.to_owned(),
        column: col_name.to_owned(),
    }
}

fn build_arrow_column(
    table: &str,
    field: &Field,
    col_name: &str,
    col_idx: usize,
    rows: &[DecodedWalRow],
) -> PgResult<ArrayRef> {
    match field.data_type() {
        DataType::Boolean => build_bool_col(table, col_name, col_idx, rows),
        DataType::Int8 => build_primitive_col::<Int8Type, 1>(
            table,
            col_name,
            col_idx,
            rows,
            i8::from_be_bytes,
            "invalid int8 value in pgoutput",
            "expected 1-byte binary int8",
        ),
        DataType::Int16 => build_primitive_col::<Int16Type, 2>(
            table,
            col_name,
            col_idx,
            rows,
            i16::from_be_bytes,
            "invalid int16 value in pgoutput",
            "expected 2-byte binary int16",
        ),
        DataType::Int32 => build_primitive_col::<Int32Type, 4>(
            table,
            col_name,
            col_idx,
            rows,
            i32::from_be_bytes,
            "invalid int32 value in pgoutput",
            "expected 4-byte binary int32",
        ),
        DataType::Int64 => build_primitive_col::<Int64Type, 8>(
            table,
            col_name,
            col_idx,
            rows,
            i64::from_be_bytes,
            "invalid int64 value in pgoutput",
            "expected 8-byte binary int64",
        ),
        DataType::UInt8 => build_primitive_col::<UInt8Type, 1>(
            table,
            col_name,
            col_idx,
            rows,
            u8::from_be_bytes,
            "invalid uint8 value in pgoutput",
            "expected 1-byte binary uint8",
        ),
        DataType::Float32 => build_primitive_col::<Float32Type, 4>(
            table,
            col_name,
            col_idx,
            rows,
            f32::from_be_bytes,
            "invalid float32 value in pgoutput",
            "expected 4-byte binary float32",
        ),
        DataType::Float64 => build_primitive_col::<Float64Type, 8>(
            table,
            col_name,
            col_idx,
            rows,
            f64::from_be_bytes,
            "invalid float64 value in pgoutput",
            "expected 8-byte binary float64",
        ),
        DataType::Utf8 => build_utf8_col::<i32>(table, col_name, col_idx, rows),
        DataType::LargeUtf8 => build_utf8_col::<i64>(table, col_name, col_idx, rows),
        DataType::Binary => build_binary_col::<i32>(table, col_name, col_idx, rows),
        DataType::LargeBinary => build_binary_col::<i64>(table, col_name, col_idx, rows),
        DataType::Date32 => build_primitive_col::<Date32Type, 4>(
            table,
            col_name,
            col_idx,
            rows,
            i32::from_be_bytes,
            "invalid date32 days value in pgoutput",
            "expected 4-byte binary date32",
        ),
        DataType::Timestamp(TimeUnit::Microsecond, _) => {
            build_primitive_col::<TimestampMicrosecondType, 8>(
                table,
                col_name,
                col_idx,
                rows,
                i64::from_be_bytes,
                "invalid timestamp microseconds value in pgoutput",
                "expected 8-byte binary timestamp",
            )
        }
        other => Err(PgSourceError::UnsupportedArrowType {
            column: col_name.to_owned(),
            arrow_type: format!("{other:?}"),
        }),
    }
}

fn parse_text_str<'a>(bytes: &'a [u8], col_name: &str, row_idx: usize) -> PgResult<&'a str> {
    std::str::from_utf8(bytes).map_err(|_| PgSourceError::MalformedField {
        row_index: row_idx,
        col_index: 0,
        column: col_name.to_owned(),
        offset: 0,
        reason: "invalid UTF-8 in pgoutput text value".to_owned(),
    })
}

fn build_bool_col(
    table: &str,
    col_name: &str,
    col_idx: usize,
    rows: &[DecodedWalRow],
) -> PgResult<ArrayRef> {
    let mut b = BooleanBuilder::with_capacity(rows.len());
    for (row_idx, row) in rows.iter().enumerate() {
        match &row.values[col_idx] {
            PgTupleColumn::Null => b.append_null(),
            PgTupleColumn::UnchangedToast => return Err(unchanged_toast_err(table, col_name)),
            PgTupleColumn::Text(bytes) => {
                let s = parse_text_str(bytes, col_name, row_idx)?;
                let val = matches!(s, "t" | "true" | "1");
                b.append_value(val);
            }
            PgTupleColumn::Binary(bytes) => {
                let [byte]: [u8; 1] =
                    bytes
                        .as_slice()
                        .try_into()
                        .map_err(|_| PgSourceError::MalformedField {
                            row_index: row_idx,
                            col_index: col_idx,
                            column: col_name.to_owned(),
                            offset: 0,
                            reason: "expected 1-byte binary boolean".to_owned(),
                        })?;
                b.append_value(byte != 0);
            }
        }
    }
    Ok(Arc::new(b.finish()))
}

fn build_primitive_col<T: ArrowPrimitiveType, const N: usize>(
    table: &str,
    col_name: &str,
    col_idx: usize,
    rows: &[DecodedWalRow],
    from_be_bytes: fn([u8; N]) -> T::Native,
    invalid_text_reason: &str,
    invalid_binary_reason: &str,
) -> PgResult<ArrayRef>
where
    T::Native: FromStr,
{
    let mut b = PrimitiveBuilder::<T>::with_capacity(rows.len());
    for (row_idx, row) in rows.iter().enumerate() {
        match &row.values[col_idx] {
            PgTupleColumn::Null => b.append_null(),
            PgTupleColumn::UnchangedToast => return Err(unchanged_toast_err(table, col_name)),
            PgTupleColumn::Text(bytes) => {
                let s = parse_text_str(bytes, col_name, row_idx)?;
                let v = s
                    .parse::<T::Native>()
                    .map_err(|_| PgSourceError::MalformedField {
                        row_index: row_idx,
                        col_index: col_idx,
                        column: col_name.to_owned(),
                        offset: 0,
                        reason: invalid_text_reason.to_owned(),
                    })?;
                b.append_value(v);
            }
            PgTupleColumn::Binary(bytes) => {
                let arr: [u8; N] =
                    bytes
                        .as_slice()
                        .try_into()
                        .map_err(|_| PgSourceError::MalformedField {
                            row_index: row_idx,
                            col_index: col_idx,
                            column: col_name.to_owned(),
                            offset: 0,
                            reason: invalid_binary_reason.to_owned(),
                        })?;
                b.append_value(from_be_bytes(arr));
            }
        }
    }
    Ok(Arc::new(b.finish()))
}

fn build_utf8_col<O: OffsetSizeTrait>(
    table: &str,
    col_name: &str,
    col_idx: usize,
    rows: &[DecodedWalRow],
) -> PgResult<ArrayRef> {
    let mut b = GenericStringBuilder::<O>::new();
    for (row_idx, row) in rows.iter().enumerate() {
        match &row.values[col_idx] {
            PgTupleColumn::Null => b.append_null(),
            PgTupleColumn::UnchangedToast => return Err(unchanged_toast_err(table, col_name)),
            PgTupleColumn::Text(bytes) | PgTupleColumn::Binary(bytes) => {
                let s = parse_text_str(bytes, col_name, row_idx)?;
                b.append_value(s);
            }
        }
    }
    Ok(Arc::new(b.finish()))
}

fn build_binary_col<O: OffsetSizeTrait>(
    table: &str,
    col_name: &str,
    col_idx: usize,
    rows: &[DecodedWalRow],
) -> PgResult<ArrayRef> {
    let mut b = GenericBinaryBuilder::<O>::new();
    for row in rows {
        match &row.values[col_idx] {
            PgTupleColumn::Null => b.append_null(),
            PgTupleColumn::UnchangedToast => return Err(unchanged_toast_err(table, col_name)),
            PgTupleColumn::Text(bytes) | PgTupleColumn::Binary(bytes) => b.append_value(bytes),
        }
    }
    Ok(Arc::new(b.finish()))
}

// ---------------------------------------------------------------------------
// Test-support pgoutput v1 wire encoders for deterministic offline CDC tests
// ---------------------------------------------------------------------------

/// Encode a `pgoutput` `Relation ('R')` wire message for offline tests.
#[cfg(any(test, feature = "test-support"))]
#[must_use]
pub fn encode_pgoutput_relation(
    relation_id: u32,
    namespace: &str,
    name: &str,
    replica_identity: u8,
    columns: &[PgOutputColumn],
) -> Vec<u8> {
    let mut buf = Vec::new();
    buf.push(b'R');
    buf.extend_from_slice(&relation_id.to_be_bytes());
    buf.extend_from_slice(namespace.as_bytes());
    buf.push(0);
    buf.extend_from_slice(name.as_bytes());
    buf.push(0);
    buf.push(replica_identity);
    let ncols = u16::try_from(columns.len()).unwrap_or(u16::MAX);
    buf.extend_from_slice(&ncols.to_be_bytes());
    for col in columns {
        buf.push(col.flags);
        buf.extend_from_slice(col.name.as_bytes());
        buf.push(0);
        buf.extend_from_slice(&col.type_oid.to_be_bytes());
        buf.extend_from_slice(&col.type_modifier.to_be_bytes());
    }
    buf
}

#[cfg(any(test, feature = "test-support"))]
fn write_tuple_data(buf: &mut Vec<u8>, tuple: &[PgTupleColumn]) {
    let ncols = u16::try_from(tuple.len()).unwrap_or(u16::MAX);
    buf.extend_from_slice(&ncols.to_be_bytes());
    for col in tuple {
        match col {
            PgTupleColumn::Null => buf.push(b'n'),
            PgTupleColumn::UnchangedToast => buf.push(b'u'),
            PgTupleColumn::Text(bytes) => {
                buf.push(b't');
                let len = u32::try_from(bytes.len()).unwrap_or(u32::MAX);
                buf.extend_from_slice(&len.to_be_bytes());
                buf.extend_from_slice(bytes);
            }
            PgTupleColumn::Binary(bytes) => {
                buf.push(b'b');
                let len = u32::try_from(bytes.len()).unwrap_or(u32::MAX);
                buf.extend_from_slice(&len.to_be_bytes());
                buf.extend_from_slice(bytes);
            }
        }
    }
}

/// Encode a `pgoutput` `Insert ('I')` wire message for offline tests.
#[cfg(any(test, feature = "test-support"))]
#[must_use]
pub fn encode_pgoutput_insert(relation_id: u32, tuple: &[PgTupleColumn]) -> Vec<u8> {
    let mut buf = Vec::new();
    buf.push(b'I');
    buf.extend_from_slice(&relation_id.to_be_bytes());
    buf.push(b'N');
    write_tuple_data(&mut buf, tuple);
    buf
}

/// Encode a `pgoutput` `Update ('U')` wire message for offline tests.
#[cfg(any(test, feature = "test-support"))]
#[must_use]
pub fn encode_pgoutput_update(
    relation_id: u32,
    old_tuple: Option<&[PgTupleColumn]>,
    new_tuple: &[PgTupleColumn],
) -> Vec<u8> {
    let mut buf = Vec::new();
    buf.push(b'U');
    buf.extend_from_slice(&relation_id.to_be_bytes());
    if let Some(old) = old_tuple {
        buf.push(b'O');
        write_tuple_data(&mut buf, old);
    }
    buf.push(b'N');
    write_tuple_data(&mut buf, new_tuple);
    buf
}

/// Encode a `pgoutput` `Delete ('D')` wire message for offline tests.
#[cfg(any(test, feature = "test-support"))]
#[must_use]
pub fn encode_pgoutput_delete(
    relation_id: u32,
    is_key_only: bool,
    old_tuple: &[PgTupleColumn],
) -> Vec<u8> {
    let mut buf = Vec::new();
    buf.push(b'D');
    buf.extend_from_slice(&relation_id.to_be_bytes());
    buf.push(if is_key_only { b'K' } else { b'O' });
    write_tuple_data(&mut buf, old_tuple);
    buf
}

#[cfg(test)]
mod tests {
    use arrow_array::{Array, StringArray};

    use super::*;

    fn sample_orders_wal_messages() -> Vec<(u64, Vec<u8>)> {
        vec![
            (
                0x100_u64,
                encode_pgoutput_relation(
                    16384,
                    "public",
                    "orders",
                    b'd',
                    &[
                        PgOutputColumn {
                            flags: 1,
                            name: "order_id".to_owned(),
                            type_oid: 20,
                            type_modifier: -1,
                        },
                        PgOutputColumn {
                            flags: 0,
                            name: "status".to_owned(),
                            type_oid: 25,
                            type_modifier: -1,
                        },
                    ],
                ),
            ),
            (
                0x200,
                encode_pgoutput_insert(
                    16384,
                    &[
                        PgTupleColumn::Text(b"101".to_vec()),
                        PgTupleColumn::Text(b"open".to_vec()),
                    ],
                ),
            ),
            (
                0x300,
                encode_pgoutput_update(
                    16384,
                    None,
                    &[
                        PgTupleColumn::Text(b"101".to_vec()),
                        PgTupleColumn::Text(b"shipped".to_vec()),
                    ],
                ),
            ),
            (
                0x400,
                encode_pgoutput_delete(
                    16384,
                    true,
                    &[PgTupleColumn::Text(b"101".to_vec()), PgTupleColumn::Null],
                ),
            ),
        ]
    }

    #[tokio::test]
    async fn decodes_pgoutput_relation_insert_update_delete_into_arrow_batches() {
        let cancel = CancellationToken::new();
        let base_schema = Arc::new(Schema::new(vec![
            Field::new("order_id", DataType::Int64, false),
            Field::new("status", DataType::Utf8, true),
        ]));
        let budget = Arc::new(ByteBudget::new(1024 * 1024).expect("budget"));
        let mut decoder = WalCdcBatchDecoder::new(
            TableId::new("public", "orders"),
            &base_schema,
            &["order_id".to_owned()],
            64 * 1024,
            budget,
        );

        for (lsn, payload) in sample_orders_wal_messages() {
            decoder
                .push_message(&PgWalMessage { lsn, payload }, &cancel)
                .await
                .expect("wal decode");
        }

        let (batch, max_lsn) = decoder.finish().expect("finish").expect("non-empty batch");
        assert_eq!(max_lsn, 0x400);
        assert_eq!(batch.num_rows(), 3);

        let ids = batch
            .column(0)
            .as_any()
            .downcast_ref::<Int64Array>()
            .expect("order_id");
        let statuses = batch
            .column(1)
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("status");
        let versions = batch
            .column(2)
            .as_any()
            .downcast_ref::<Int64Array>()
            .expect("_version");
        let deleted = batch
            .column(3)
            .as_any()
            .downcast_ref::<BooleanArray>()
            .expect("_is_deleted");

        assert_eq!(ids.value(0), 101);
        assert_eq!(statuses.value(0), "open");
        assert_eq!(versions.value(0), 0x200);
        assert!(!deleted.value(0));

        assert_eq!(ids.value(1), 101);
        assert_eq!(statuses.value(1), "shipped");
        assert_eq!(versions.value(1), 0x300);
        assert!(!deleted.value(1));

        assert_eq!(ids.value(2), 101);
        assert!(statuses.is_null(2));
        assert_eq!(versions.value(2), 0x400);
        assert!(deleted.value(2));
    }

    #[test]
    fn wal_preflight_report_reports_actionable_errors() {
        let bad_wal = WalPreflightReport {
            wal_level: "replica".to_owned(),
            has_replication_privilege: true,
            publication_exists: true,
            slot_exists: true,
        };
        let err = bad_wal.validate("unbak_pub").unwrap_err().to_string();
        assert!(err.contains("wal_level"));
        assert!(err.contains("logical"));

        let no_priv = WalPreflightReport {
            wal_level: "logical".to_owned(),
            has_replication_privilege: false,
            publication_exists: true,
            slot_exists: true,
        };
        assert!(
            no_priv
                .validate("unbak_pub")
                .unwrap_err()
                .to_string()
                .contains("REPLICATION")
        );

        let no_pub = WalPreflightReport {
            wal_level: "logical".to_owned(),
            has_replication_privilege: true,
            publication_exists: false,
            slot_exists: false,
        };
        assert!(
            no_pub
                .validate("unbak_pub")
                .unwrap_err()
                .to_string()
                .contains("unbak_pub")
        );

        let ok = WalPreflightReport {
            wal_level: "logical".to_owned(),
            has_replication_privilege: true,
            publication_exists: true,
            slot_exists: true,
        };
        assert!(ok.validate("unbak_pub").is_ok());
    }

    fn encode_pgoutput_truncate(options: u8, relation_ids: &[u32]) -> Vec<u8> {
        let mut buf = Vec::new();
        buf.push(b'T');
        let nrels = u32::try_from(relation_ids.len()).unwrap_or(u32::MAX);
        buf.extend_from_slice(&nrels.to_be_bytes());
        buf.push(options);
        for &rel_id in relation_ids {
            buf.extend_from_slice(&rel_id.to_be_bytes());
        }
        buf
    }

    #[tokio::test]
    async fn unchanged_toast_is_rejected_without_old_tuple_and_resolved_with_replica_identity_full()
    {
        let cancel = CancellationToken::new();
        let base_schema = Arc::new(Schema::new(vec![
            Field::new("order_id", DataType::Int64, false),
            Field::new("payload", DataType::Utf8, true),
        ]));
        let budget = Arc::new(ByteBudget::new(1024 * 1024).expect("budget"));
        let mut decoder = WalCdcBatchDecoder::new(
            TableId::new("public", "orders"),
            &base_schema,
            &["order_id".to_owned()],
            64 * 1024,
            budget,
        );

        let rel = encode_pgoutput_relation(
            16384,
            "public",
            "orders",
            b'd',
            &[
                PgOutputColumn {
                    flags: 1,
                    name: "order_id".to_owned(),
                    type_oid: 20,
                    type_modifier: -1,
                },
                PgOutputColumn {
                    flags: 0,
                    name: "payload".to_owned(),
                    type_oid: 25,
                    type_modifier: -1,
                },
            ],
        );
        decoder
            .push_message(
                &PgWalMessage {
                    lsn: 0x100,
                    payload: rel,
                },
                &cancel,
            )
            .await
            .expect("relation");

        // UPDATE with UnchangedToast and no old_tuple must fail cleanly rather than corrupting to NULL.
        let bad_update = encode_pgoutput_update(
            16384,
            None,
            &[
                PgTupleColumn::Text(b"101".to_vec()),
                PgTupleColumn::UnchangedToast,
            ],
        );
        let err = decoder
            .push_message(
                &PgWalMessage {
                    lsn: 0x200,
                    payload: bad_update,
                },
                &cancel,
            )
            .await
            .expect_err("UnchangedToast must be rejected");
        assert!(matches!(err, PgSourceError::UnchangedToastColumn { .. }));
        assert!(err.to_string().contains("REPLICA IDENTITY FULL"));

        // UPDATE with REPLICA IDENTITY FULL carrying the concrete value in old_tuple resolves safely.
        let full_update = encode_pgoutput_update(
            16384,
            Some(&[
                PgTupleColumn::Text(b"101".to_vec()),
                PgTupleColumn::Text(b"large-toasted-json".to_vec()),
            ]),
            &[
                PgTupleColumn::Text(b"101".to_vec()),
                PgTupleColumn::UnchangedToast,
            ],
        );
        decoder
            .push_message(
                &PgWalMessage {
                    lsn: 0x300,
                    payload: full_update,
                },
                &cancel,
            )
            .await
            .expect("old_tuple concrete fallback");
        let (batch, max_lsn) = decoder.finish().expect("finish").expect("batch");
        assert_eq!(max_lsn, 0x300);
        let payloads = batch
            .column(1)
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("payload");
        assert_eq!(payloads.value(0), "large-toasted-json");
    }

    #[tokio::test]
    async fn byte_budget_flushes_before_blocking_to_prevent_deadlock() {
        let cancel = CancellationToken::new();
        let base_schema = Arc::new(Schema::new(vec![
            Field::new("order_id", DataType::Int64, false),
            Field::new("status", DataType::Utf8, true),
        ]));
        // Deliberately tiny budget (160 bytes) with oversized target_batch_bytes (64 KiB) AND
        // a concurrent permit holding 64 bytes so remaining budget (96 bytes) fits only 1 row.
        let budget = Arc::new(ByteBudget::new(160).expect("budget"));
        let _external_permit = budget.acquire(64).await.expect("external permit");

        let mut decoder = WalCdcBatchDecoder::new(
            TableId::new("public", "orders"),
            &base_schema,
            &["order_id".to_owned()],
            64 * 1024,
            Arc::clone(&budget),
        );

        let mut emitted = Vec::new();
        for (lsn, payload) in sample_orders_wal_messages() {
            let batches = tokio::time::timeout(
                std::time::Duration::from_secs(2),
                decoder.push_message(&PgWalMessage { lsn, payload }, &cancel),
            )
            .await
            .expect("must not deadlock on ByteBudget")
            .expect("decode");
            emitted.extend(batches);
        }
        if let Some(last) = decoder.finish().expect("finish") {
            emitted.push(last);
        }

        let total_rows: usize = emitted.iter().map(|(b, _)| b.num_rows()).sum();
        assert_eq!(total_rows, 3);
        assert!(
            emitted.len() >= 2,
            "expected mid-batch flushes under tight ByteBudget"
        );
    }

    #[tokio::test]
    async fn relation_cache_enforces_max_wal_relations_cap() {
        let cancel = CancellationToken::new();
        let base_schema = Arc::new(Schema::new(vec![Field::new("id", DataType::Int64, false)]));
        let budget = Arc::new(ByteBudget::new(1024 * 1024).expect("budget"));
        let mut decoder = WalCdcBatchDecoder::new(
            TableId::new("public", "orders"),
            &base_schema,
            &["id".to_owned()],
            64 * 1024,
            budget,
        );
        let cols = [PgOutputColumn {
            flags: 1,
            name: "id".to_owned(),
            type_oid: 20,
            type_modifier: -1,
        }];
        for oid in 0..u32::try_from(MAX_WAL_RELATIONS).expect("u32") {
            let payload = encode_pgoutput_relation(oid, "public", "other", b'd', &cols);
            decoder
                .push_message(&PgWalMessage { lsn: 1, payload }, &cancel)
                .await
                .expect("within cap");
        }
        // Updating an existing OID is still permitted.
        let update_existing = encode_pgoutput_relation(0, "public", "other", b'd', &cols);
        decoder
            .push_message(
                &PgWalMessage {
                    lsn: 2,
                    payload: update_existing,
                },
                &cancel,
            )
            .await
            .expect("in-place relation update allowed");

        // Adding one more distinct OID beyond MAX_WAL_RELATIONS fails cleanly.
        let overflow_oid = u32::try_from(MAX_WAL_RELATIONS).expect("u32");
        let overflow_payload =
            encode_pgoutput_relation(overflow_oid, "public", "overflow", b'd', &cols);
        let err = decoder
            .push_message(
                &PgWalMessage {
                    lsn: 3,
                    payload: overflow_payload,
                },
                &cancel,
            )
            .await
            .expect_err("relation cap exceeded");
        assert!(matches!(err, PgSourceError::LimitExceeded { .. }));
    }

    fn sample_items_relation() -> Vec<u8> {
        encode_pgoutput_relation(
            1,
            "public",
            "items",
            b'd',
            &[
                PgOutputColumn {
                    flags: 1,
                    name: "id".to_owned(),
                    type_oid: 18,
                    type_modifier: -1,
                },
                PgOutputColumn {
                    flags: 0,
                    name: "flag".to_owned(),
                    type_oid: 16,
                    type_modifier: -1,
                },
                PgOutputColumn {
                    flags: 0,
                    name: "code".to_owned(),
                    type_oid: 18,
                    type_modifier: -1,
                },
            ],
        )
    }

    #[tokio::test]
    async fn lsn_tracking_is_monotonic_and_empty_binary_primitives_are_rejected() {
        let cancel = CancellationToken::new();
        let base_schema = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int8, false),
            Field::new("flag", DataType::Boolean, true),
            Field::new("code", DataType::UInt8, true),
        ]));
        let budget = Arc::new(ByteBudget::new(1024 * 1024).expect("budget"));
        let mut decoder = WalCdcBatchDecoder::new(
            TableId::new("public", "items"),
            &base_schema,
            &["id".to_owned()],
            64 * 1024,
            budget,
        );
        decoder
            .push_message(
                &PgWalMessage {
                    lsn: 0x10,
                    payload: sample_items_relation(),
                },
                &cancel,
            )
            .await
            .expect("relation");

        // Out-of-order LSN (0x500 then 0x300) must retain max LSN (0x500).
        for (lsn, id, flag, code) in [(0x500_u64, 7_u8, 1_u8, 9_u8), (0x300, 8, 0, 10)] {
            let payload = encode_pgoutput_insert(
                1,
                &[
                    PgTupleColumn::Binary(vec![id]),
                    PgTupleColumn::Binary(vec![flag]),
                    PgTupleColumn::Binary(vec![code]),
                ],
            );
            decoder
                .push_message(&PgWalMessage { lsn, payload }, &cancel)
                .await
                .expect("row");
        }
        let (_, max_lsn) = decoder.finish().expect("finish").expect("batch");
        assert_eq!(max_lsn, 0x500);

        // Empty binary int8 slice must fail rather than silently becoming 0.
        let empty_int8 = encode_pgoutput_insert(
            1,
            &[
                PgTupleColumn::Binary(vec![]),
                PgTupleColumn::Binary(vec![1]),
                PgTupleColumn::Binary(vec![1]),
            ],
        );
        decoder
            .push_message(
                &PgWalMessage {
                    lsn: 0x600,
                    payload: empty_int8,
                },
                &cancel,
            )
            .await
            .expect("buffered");
        let err = decoder.finish().expect_err("empty binary int8 must fail");
        assert!(matches!(err, PgSourceError::MalformedField { .. }));
    }

    fn orders_decoder() -> WalCdcBatchDecoder {
        let base_schema = Arc::new(Schema::new(vec![
            Field::new("order_id", DataType::Int64, false),
            Field::new("status", DataType::Utf8, true),
        ]));
        let budget = Arc::new(ByteBudget::new(1024 * 1024).expect("budget"));
        WalCdcBatchDecoder::new(
            TableId::new("public", "orders"),
            &base_schema,
            &["order_id".to_owned()],
            64 * 1024,
            budget,
        )
    }

    fn orders_relation_cols() -> [PgOutputColumn; 2] {
        [
            PgOutputColumn {
                flags: 1,
                name: "order_id".to_owned(),
                type_oid: 20,
                type_modifier: -1,
            },
            PgOutputColumn {
                flags: 0,
                name: "status".to_owned(),
                type_oid: 25,
                type_modifier: -1,
            },
        ]
    }

    #[tokio::test]
    async fn update_pk_change_emits_tombstone_and_truncate_on_tracked_table_is_rejected() {
        let cancel = CancellationToken::new();
        let mut decoder = orders_decoder();
        let cols = orders_relation_cols();
        for (oid, name) in [(16384_u32, "orders"), (16385, "other_tbl")] {
            let payload = encode_pgoutput_relation(oid, "public", name, b'd', &cols);
            decoder
                .push_message(
                    &PgWalMessage {
                        lsn: 0x100,
                        payload,
                    },
                    &cancel,
                )
                .await
                .expect("rel");
        }

        // PK update (101 -> 202) emits delete tombstone for 101 followed by upsert for 202.
        let pk_update = encode_pgoutput_update(
            16384,
            Some(&[
                PgTupleColumn::Text(b"101".to_vec()),
                PgTupleColumn::Text(b"open".to_vec()),
            ]),
            &[
                PgTupleColumn::Text(b"202".to_vec()),
                PgTupleColumn::Text(b"migrated".to_vec()),
            ],
        );
        decoder
            .push_message(
                &PgWalMessage {
                    lsn: 0x200,
                    payload: pk_update,
                },
                &cancel,
            )
            .await
            .expect("pk update");
        let (batch, max_lsn) = decoder.finish().expect("finish").expect("batch");
        assert_eq!(max_lsn, 0x200);
        assert_eq!(batch.num_rows(), 2);
        let ids = batch
            .column(0)
            .as_any()
            .downcast_ref::<Int64Array>()
            .expect("order_id");
        let deleted = batch
            .column(3)
            .as_any()
            .downcast_ref::<BooleanArray>()
            .expect("_is_deleted");
        assert_eq!((ids.value(0), deleted.value(0)), (101, true));
        assert_eq!((ids.value(1), deleted.value(1)), (202, false));

        // TRUNCATE on an unrelated table is ignored; on the tracked table it fails closed.
        decoder
            .push_message(
                &PgWalMessage {
                    lsn: 0x300,
                    payload: encode_pgoutput_truncate(0, &[16385]),
                },
                &cancel,
            )
            .await
            .expect("unrelated truncate ignored");
        let err = decoder
            .push_message(
                &PgWalMessage {
                    lsn: 0x400,
                    payload: encode_pgoutput_truncate(0, &[16384]),
                },
                &cancel,
            )
            .await
            .expect_err("tracked truncate must fail");
        assert!(matches!(err, PgSourceError::UnsupportedWalTruncate { .. }));
    }

    #[test]
    fn snapshot_name_validation_accepts_pg_format_and_rejects_injection() {
        assert!(validate_pg_snapshot_name("00000003-00000001-1").is_ok());
        assert!(validate_pg_snapshot_name("0000000A-000000FF-12").is_ok());
        assert!(validate_pg_snapshot_name("").is_err());
        assert!(validate_pg_snapshot_name("00000003-00000001-1'; DROP TABLE x; --").is_err());
        assert!(validate_pg_snapshot_name(&"a".repeat(MAX_PG_SNAPSHOT_NAME_LEN + 1)).is_err());
    }

    fn row_at_col1(value: PgTupleColumn) -> DecodedWalRow {
        DecodedWalRow {
            values: vec![PgTupleColumn::Null, value],
            lsn: 1,
            is_deleted: false,
        }
    }

    fn assert_malformed_field(
        err: PgSourceError,
        expected_row: usize,
        expected_col: usize,
        expected_column: &str,
        expected_reason: &str,
    ) {
        match err {
            PgSourceError::MalformedField {
                row_index,
                col_index,
                column,
                offset,
                reason,
            } => {
                assert_eq!(row_index, expected_row);
                assert_eq!(col_index, expected_col);
                assert_eq!(column, expected_column);
                assert_eq!(offset, 0);
                assert_eq!(reason, expected_reason);
            }
            other => panic!("expected MalformedField, got {other:?}"),
        }
    }

    fn assert_unchanged_toast(err: PgSourceError, expected_table: &str, expected_column: &str) {
        match err {
            PgSourceError::UnchangedToastColumn { table, column } => {
                assert_eq!(table, expected_table);
                assert_eq!(column, expected_column);
            }
            other => panic!("expected UnchangedToastColumn, got {other:?}"),
        }
    }

    struct PrimitiveCase<'a, N> {
        data_type: DataType,
        expected_array_type: DataType,
        col_name: &'a str,
        text_val: &'a [u8],
        expected_text: N,
        bin_val: Vec<u8>,
        expected_bin: N,
        bad_bin: Vec<u8>,
        expected_text_reason: &'a str,
        expected_bin_reason: &'a str,
    }

    fn verify_primitive<T>(case: &PrimitiveCase<'_, T::Native>)
    where
        T: ArrowPrimitiveType,
        T::Native: PartialEq + fmt::Debug,
    {
        use arrow_array::PrimitiveArray;

        let field = Field::new(case.col_name, case.data_type.clone(), true);
        let rows = vec![
            row_at_col1(PgTupleColumn::Text(case.text_val.to_vec())),
            row_at_col1(PgTupleColumn::Binary(case.bin_val.clone())),
            row_at_col1(PgTupleColumn::Null),
        ];
        let arr = build_arrow_column("public.metrics", &field, case.col_name, 1, &rows)
            .expect("valid primitive rows");
        assert_eq!(arr.data_type(), &case.expected_array_type);
        let typed = arr
            .as_any()
            .downcast_ref::<PrimitiveArray<T>>()
            .expect("matching primitive array");
        assert_eq!(typed.len(), 3);
        assert_eq!(typed.value(0), case.expected_text);
        assert_eq!(typed.value(1), case.expected_bin);
        assert!(typed.is_null(2));

        let toast_rows = vec![row_at_col1(PgTupleColumn::UnchangedToast)];
        let err = build_arrow_column("public.metrics", &field, case.col_name, 1, &toast_rows)
            .expect_err("UnchangedToast must fail");
        assert_unchanged_toast(err, "public.metrics", case.col_name);

        let invalid_text_rows = vec![
            row_at_col1(PgTupleColumn::Null),
            row_at_col1(PgTupleColumn::Text(b"not-a-number".to_vec())),
        ];
        let err = build_arrow_column(
            "public.metrics",
            &field,
            case.col_name,
            1,
            &invalid_text_rows,
        )
        .expect_err("invalid text must fail");
        assert_malformed_field(err, 1, 1, case.col_name, case.expected_text_reason);

        let invalid_utf8_rows = vec![
            row_at_col1(PgTupleColumn::Null),
            row_at_col1(PgTupleColumn::Text(vec![0xff, 0xfe])),
        ];
        let err = build_arrow_column(
            "public.metrics",
            &field,
            case.col_name,
            1,
            &invalid_utf8_rows,
        )
        .expect_err("invalid utf-8 text must fail");
        assert_malformed_field(
            err,
            1,
            0,
            case.col_name,
            "invalid UTF-8 in pgoutput text value",
        );

        let bad_bin_rows = vec![
            row_at_col1(PgTupleColumn::Null),
            row_at_col1(PgTupleColumn::Binary(case.bad_bin.clone())),
        ];
        let err = build_arrow_column("public.metrics", &field, case.col_name, 1, &bad_bin_rows)
            .expect_err("wrong-length binary must fail");
        assert_malformed_field(err, 1, 1, case.col_name, case.expected_bin_reason);
    }

    #[test]
    fn build_arrow_column_consolidates_integer_primitive_types() {
        verify_primitive::<Int8Type>(&PrimitiveCase {
            data_type: DataType::Int8,
            expected_array_type: DataType::Int8,
            col_name: "c_i8",
            text_val: b"-42",
            expected_text: -42,
            bin_val: 12_i8.to_be_bytes().to_vec(),
            expected_bin: 12,
            bad_bin: vec![1, 2],
            expected_text_reason: "invalid int8 value in pgoutput",
            expected_bin_reason: "expected 1-byte binary int8",
        });
        verify_primitive::<Int16Type>(&PrimitiveCase {
            data_type: DataType::Int16,
            expected_array_type: DataType::Int16,
            col_name: "c_i16",
            text_val: b"-1234",
            expected_text: -1234,
            bin_val: 5678_i16.to_be_bytes().to_vec(),
            expected_bin: 5678,
            bad_bin: vec![1],
            expected_text_reason: "invalid int16 value in pgoutput",
            expected_bin_reason: "expected 2-byte binary int16",
        });
        verify_primitive::<Int32Type>(&PrimitiveCase {
            data_type: DataType::Int32,
            expected_array_type: DataType::Int32,
            col_name: "c_i32",
            text_val: b"-100000",
            expected_text: -100_000,
            bin_val: 200_000_i32.to_be_bytes().to_vec(),
            expected_bin: 200_000,
            bad_bin: vec![1, 2, 3],
            expected_text_reason: "invalid int32 value in pgoutput",
            expected_bin_reason: "expected 4-byte binary int32",
        });
        verify_primitive::<Int64Type>(&PrimitiveCase {
            data_type: DataType::Int64,
            expected_array_type: DataType::Int64,
            col_name: "c_i64",
            text_val: b"-9000000000",
            expected_text: -9_000_000_000,
            bin_val: 9_000_000_001_i64.to_be_bytes().to_vec(),
            expected_bin: 9_000_000_001,
            bad_bin: vec![1, 2, 3, 4],
            expected_text_reason: "invalid int64 value in pgoutput",
            expected_bin_reason: "expected 8-byte binary int64",
        });
        verify_primitive::<UInt8Type>(&PrimitiveCase {
            data_type: DataType::UInt8,
            expected_array_type: DataType::UInt8,
            col_name: "c_u8",
            text_val: b"200",
            expected_text: 200,
            bin_val: vec![250],
            expected_bin: 250,
            bad_bin: vec![],
            expected_text_reason: "invalid uint8 value in pgoutput",
            expected_bin_reason: "expected 1-byte binary uint8",
        });
    }

    #[test]
    fn build_arrow_column_consolidates_float_and_temporal_primitive_types() {
        verify_primitive::<Float32Type>(&PrimitiveCase {
            data_type: DataType::Float32,
            expected_array_type: DataType::Float32,
            col_name: "c_f32",
            text_val: b"3.5",
            expected_text: 3.5_f32,
            bin_val: (-1.25_f32).to_be_bytes().to_vec(),
            expected_bin: -1.25_f32,
            bad_bin: vec![1, 2],
            expected_text_reason: "invalid float32 value in pgoutput",
            expected_bin_reason: "expected 4-byte binary float32",
        });
        verify_primitive::<Float64Type>(&PrimitiveCase {
            data_type: DataType::Float64,
            expected_array_type: DataType::Float64,
            col_name: "c_f64",
            text_val: b"123.75",
            expected_text: 123.75_f64,
            bin_val: (-456.125_f64).to_be_bytes().to_vec(),
            expected_bin: -456.125_f64,
            bad_bin: vec![1, 2, 3],
            expected_text_reason: "invalid float64 value in pgoutput",
            expected_bin_reason: "expected 8-byte binary float64",
        });
        verify_primitive::<Date32Type>(&PrimitiveCase {
            data_type: DataType::Date32,
            expected_array_type: DataType::Date32,
            col_name: "c_date",
            text_val: b"19723",
            expected_text: 19_723,
            bin_val: (-10_i32).to_be_bytes().to_vec(),
            expected_bin: -10,
            bad_bin: vec![1, 2],
            expected_text_reason: "invalid date32 days value in pgoutput",
            expected_bin_reason: "expected 4-byte binary date32",
        });
        verify_primitive::<TimestampMicrosecondType>(&PrimitiveCase {
            data_type: DataType::Timestamp(TimeUnit::Microsecond, Some("UTC".into())),
            expected_array_type: DataType::Timestamp(TimeUnit::Microsecond, None),
            col_name: "c_ts",
            text_val: b"1700000000000000",
            expected_text: 1_700_000_000_000_000,
            bin_val: 1_700_000_000_123_456_i64.to_be_bytes().to_vec(),
            expected_bin: 1_700_000_000_123_456,
            bad_bin: vec![1, 2, 3, 4],
            expected_text_reason: "invalid timestamp microseconds value in pgoutput",
            expected_bin_reason: "expected 8-byte binary timestamp",
        });
    }

    fn verify_utf8<O: OffsetSizeTrait>(data_type: &DataType, col_name: &str) {
        use arrow_array::GenericStringArray;

        let field = Field::new(col_name, data_type.clone(), true);
        let rows = vec![
            row_at_col1(PgTupleColumn::Text(b"alpha".to_vec())),
            row_at_col1(PgTupleColumn::Binary(b"beta".to_vec())),
            row_at_col1(PgTupleColumn::Null),
        ];
        let arr =
            build_arrow_column("public.docs", &field, col_name, 1, &rows).expect("valid utf8 rows");
        assert_eq!(arr.data_type(), data_type);
        let typed = arr
            .as_any()
            .downcast_ref::<GenericStringArray<O>>()
            .expect("matching string array");
        assert_eq!(typed.len(), 3);
        assert_eq!(typed.value(0), "alpha");
        assert_eq!(typed.value(1), "beta");
        assert!(typed.is_null(2));

        let toast_rows = vec![row_at_col1(PgTupleColumn::UnchangedToast)];
        let err = build_arrow_column("public.docs", &field, col_name, 1, &toast_rows)
            .expect_err("UnchangedToast must fail");
        assert_unchanged_toast(err, "public.docs", col_name);

        let bad_text_rows = vec![
            row_at_col1(PgTupleColumn::Null),
            row_at_col1(PgTupleColumn::Text(vec![0xff, 0xfe])),
        ];
        let err = build_arrow_column("public.docs", &field, col_name, 1, &bad_text_rows)
            .expect_err("invalid utf-8 text must fail");
        assert_malformed_field(err, 1, 0, col_name, "invalid UTF-8 in pgoutput text value");

        let bad_bin_rows = vec![
            row_at_col1(PgTupleColumn::Null),
            row_at_col1(PgTupleColumn::Binary(vec![0x80, 0x81])),
        ];
        let err = build_arrow_column("public.docs", &field, col_name, 1, &bad_bin_rows)
            .expect_err("invalid utf-8 binary must fail");
        assert_malformed_field(err, 1, 0, col_name, "invalid UTF-8 in pgoutput text value");
    }

    fn verify_binary<O: OffsetSizeTrait>(data_type: &DataType, col_name: &str) {
        use arrow_array::GenericBinaryArray;

        let field = Field::new(col_name, data_type.clone(), true);
        let rows = vec![
            row_at_col1(PgTupleColumn::Text(b"raw-text".to_vec())),
            row_at_col1(PgTupleColumn::Binary(vec![0x00, 0xff, 0xfe])),
            row_at_col1(PgTupleColumn::Null),
        ];
        let arr = build_arrow_column("public.docs", &field, col_name, 1, &rows)
            .expect("valid binary rows");
        assert_eq!(arr.data_type(), data_type);
        let typed = arr
            .as_any()
            .downcast_ref::<GenericBinaryArray<O>>()
            .expect("matching binary array");
        assert_eq!(typed.len(), 3);
        assert_eq!(typed.value(0), b"raw-text");
        assert_eq!(typed.value(1), &[0x00, 0xff, 0xfe]);
        assert!(typed.is_null(2));

        let toast_rows = vec![row_at_col1(PgTupleColumn::UnchangedToast)];
        let err = build_arrow_column("public.docs", &field, col_name, 1, &toast_rows)
            .expect_err("UnchangedToast must fail");
        assert_unchanged_toast(err, "public.docs", col_name);
    }

    #[test]
    fn build_arrow_column_consolidates_utf8_and_binary_standard_and_large_types() {
        verify_utf8::<i32>(&DataType::Utf8, "c_utf8");
        verify_utf8::<i64>(&DataType::LargeUtf8, "c_large_utf8");
        verify_binary::<i32>(&DataType::Binary, "c_binary");
        verify_binary::<i64>(&DataType::LargeBinary, "c_large_binary");
    }
}
