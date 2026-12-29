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
    Date32Type, Float32Type, Float64Type, Int8Type, Int16Type, Int32Type, Int64Type,
    TimestampMicrosecondType, UInt8Type,
};
use arrow_array::{ArrayRef, BooleanArray, Int64Array, RecordBatch};
use arrow_schema::{DataType, Field, Schema, SchemaRef, TimeUnit};
use futures::Stream;
use tokio_util::sync::CancellationToken;
use unbak_core::{
    BudgetPermit, ByteBudget, Error as CoreError, Result as CoreResult, TableId,
    compute_initial_capacities, fixed_row_bytes, format_pg_lsn, is_varlen_logical, scale_bytes,
};
use unbak_policy::WalDeleteMode;
use unbak_types::LogicalType;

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
            let create_hint = match crate::query::quote_ident(publication_name) {
                Ok(quoted_pub) => {
                    format!("create it with `CREATE PUBLICATION {quoted_pub} FOR TABLE ...`")
                }
                Err(_) => {
                    "create a valid publication with `CREATE PUBLICATION \"<name>\" FOR TABLE ...`"
                        .to_owned()
                }
            };
            return Err(PgSourceError::WalPreflightFailed {
                reason: format!(
                    "PostgreSQL publication `{publication_name}` does not exist; {create_hint}"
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

    fn read_slice(&mut self, len: usize) -> PgResult<&'a [u8]> {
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
        Ok(slice)
    }

    fn read_bytes(&mut self, len: usize) -> PgResult<Vec<u8>> {
        self.read_slice(len).map(<[u8]>::to_vec)
    }

    fn read_field_len(&mut self, kind_label: &'static str) -> PgResult<usize> {
        usize::try_from(self.read_u32()?).map_err(|_| PgSourceError::LimitExceeded {
            offset: self.pos,
            reason: format!("pgoutput {kind_label} field length overflows usize"),
        })
    }

    fn read_tuple_column_count(&mut self) -> PgResult<usize> {
        let ncols = usize::from(self.read_u16()?);
        if ncols > MAX_WAL_COLUMNS {
            return Err(PgSourceError::LimitExceeded {
                offset: self.pos,
                reason: format!(
                    "pgoutput tuple column count {ncols} exceeds cap {MAX_WAL_COLUMNS}"
                ),
            });
        }
        Ok(ncols)
    }

    fn read_tuple_data(&mut self) -> PgResult<Vec<PgTupleColumn>> {
        let ncols = self.read_tuple_column_count()?;
        let mut cols = Vec::with_capacity(ncols.min(64));
        for _ in 0..ncols {
            let kind = self.read_u8()?;
            match kind {
                b'n' => cols.push(PgTupleColumn::Null),
                b'u' => cols.push(PgTupleColumn::UnchangedToast),
                b't' => {
                    let len = self.read_field_len("text")?;
                    cols.push(PgTupleColumn::Text(self.read_bytes(len)?));
                }
                b'b' => {
                    let len = self.read_field_len("binary")?;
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

    fn read_tuple_spans(&mut self, out: &mut Vec<TupleColSpan>) -> PgResult<()> {
        out.clear();
        let ncols = self.read_tuple_column_count()?;
        if out.capacity() < ncols.min(64) {
            out.reserve(ncols.min(64).saturating_sub(out.len()));
        }
        for _ in 0..ncols {
            let kind = self.read_u8()?;
            match kind {
                b'n' => out.push(TupleColSpan::Null),
                b'u' => out.push(TupleColSpan::UnchangedToast),
                b't' => {
                    let len = self.read_field_len("text")?;
                    let start = self.pos;
                    let _ = self.read_slice(len)?;
                    out.push(TupleColSpan::Text {
                        start,
                        end: self.pos,
                    });
                }
                b'b' => {
                    let len = self.read_field_len("binary")?;
                    let start = self.pos;
                    let _ = self.read_slice(len)?;
                    out.push(TupleColSpan::Binary {
                        start,
                        end: self.pos,
                    });
                }
                other => {
                    return Err(PgSourceError::MalformedWalMessage {
                        offset: self.pos.saturating_sub(1),
                        reason: format!("unknown pgoutput tuple column kind byte 0x{other:02X}"),
                    });
                }
            }
        }
        Ok(())
    }

    fn skip_tuple_data(&mut self) -> PgResult<()> {
        let ncols = self.read_tuple_column_count()?;
        for _ in 0..ncols {
            let kind = self.read_u8()?;
            match kind {
                b'n' | b'u' => {}
                b't' => {
                    let len = self.read_field_len("text")?;
                    let _ = self.read_slice(len)?;
                }
                b'b' => {
                    let len = self.read_field_len("binary")?;
                    let _ = self.read_slice(len)?;
                }
                other => {
                    return Err(PgSourceError::MalformedWalMessage {
                        offset: self.pos.saturating_sub(1),
                        reason: format!("unknown pgoutput tuple column kind byte 0x{other:02X}"),
                    });
                }
            }
        }
        Ok(())
    }
}

/// Zero-copy borrowed reference to a single column inside a `pgoutput` `TupleData` payload.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BorrowedTupleColumn<'a> {
    Null,
    UnchangedToast,
    Text(&'a [u8]),
    Binary(&'a [u8]),
}

/// Byte-offset span into `PgWalMessage::payload` for reusable zero-allocation tuple decoding.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TupleColSpan {
    Null,
    UnchangedToast,
    Text { start: usize, end: usize },
    Binary { start: usize, end: usize },
}

impl TupleColSpan {
    fn as_borrowed(self, payload: &[u8]) -> BorrowedTupleColumn<'_> {
        match self {
            Self::Null => BorrowedTupleColumn::Null,
            Self::UnchangedToast => BorrowedTupleColumn::UnchangedToast,
            Self::Text { start, end } => {
                BorrowedTupleColumn::Text(payload.get(start..end).unwrap_or(&[]))
            }
            Self::Binary { start, end } => {
                BorrowedTupleColumn::Binary(payload.get(start..end).unwrap_or(&[]))
            }
        }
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
    table_name: String,
    cdc_schema: SchemaRef,
    /// Projected column names (excluding synthetic `_version` / `_is_deleted`).
    projected_columns: Vec<String>,
    /// Indices into `projected_columns` that belong to the table's primary key.
    primary_key_indices: Vec<usize>,
    /// Active relation metadata keyed by PostgreSQL relation OID (capped at [`MAX_WAL_RELATIONS`]).
    relations: BTreeMap<u32, RelationBinding>,
    /// Persistent per-column Arrow builders awaiting flush into a `RecordBatch`.
    builders: WalColumnBuilders,
    /// Reusable span buffer for the primary tuple (`Insert`, `Update` new, or `Delete` old).
    tuple_scratch: Vec<TupleColSpan>,
    /// Reusable span buffer for the optional `Update` old tuple.
    old_tuple_scratch: Vec<TupleColSpan>,
    /// Reusable validated row buffer committed atomically to `builders`.
    parsed_row_scratch: Vec<ParsedCellSpan>,
    /// Reusable validated row buffer for PK-changing `Update` delete tombstones.
    old_parsed_row_scratch: Vec<ParsedCellSpan>,
    /// Estimated byte size of rows currently buffered in `builders`.
    buffered_bytes: usize,
    /// Target flush threshold in bytes (clamped to `budget.capacity()`).
    target_batch_bytes: usize,
    /// Maximum LSN observed among buffered rows.
    last_buffered_lsn: Option<u64>,
    /// Shared worker `ByteBudget` enforcing bounded WAL memory.
    budget: Arc<ByteBudget>,
    /// Single coalesced budget permit held for the active batch (dropped on flush).
    held_permit: Option<BudgetPermit>,
}

struct RelationBinding {
    table: TableId,
    /// Map from projected column index -> index inside `pgoutput` `TupleData`.
    col_indices: Vec<Option<usize>>,
}

#[derive(Clone, Copy)]
enum ParsedCellSpan {
    Null,
    Boolean(bool),
    Int8(i8),
    Int16(i16),
    Int32(i32),
    Int64(i64),
    UInt8(u8),
    Float32(f32),
    Float64(f64),
    Utf8 { start: usize, end: usize },
    Binary { start: usize, end: usize },
    Date32(i32),
    TimestampMicrosecond(i64),
}

enum WalColumnBuilder {
    Boolean(BooleanBuilder),
    Int8(PrimitiveBuilder<Int8Type>),
    Int16(PrimitiveBuilder<Int16Type>),
    Int32(PrimitiveBuilder<Int32Type>),
    Int64(PrimitiveBuilder<Int64Type>),
    UInt8(PrimitiveBuilder<UInt8Type>),
    Float32(PrimitiveBuilder<Float32Type>),
    Float64(PrimitiveBuilder<Float64Type>),
    Utf8(GenericStringBuilder<i32>),
    LargeUtf8(GenericStringBuilder<i64>),
    Binary(GenericBinaryBuilder<i32>),
    LargeBinary(GenericBinaryBuilder<i64>),
    Date32(PrimitiveBuilder<Date32Type>),
    TimestampMicrosecond(PrimitiveBuilder<TimestampMicrosecondType>),
    Unsupported { arrow_type: String },
}

struct WalColumnSlot {
    name: String,
    data_type: DataType,
    logical: Option<LogicalType>,
    data_bytes: usize,
    prev_data_bytes: usize,
    builder: WalColumnBuilder,
}

struct WalColumnBuilders {
    cdc_schema: SchemaRef,
    slots: Vec<WalColumnSlot>,
    versions: PrimitiveBuilder<Int64Type>,
    is_deleted: BooleanBuilder,
    row_count: usize,
    prev_rows: usize,
    prepared_for_batch: bool,
}

impl WalColumnBuilders {
    fn new(projected_schema: &SchemaRef, cdc_schema: &SchemaRef) -> Self {
        let slots = projected_schema
            .fields()
            .iter()
            .map(|field| {
                let data_type = field.data_type().clone();
                let logical = logical_type_for_wal(&data_type);
                let builder = make_wal_builder(&data_type, 0, 0);
                WalColumnSlot {
                    name: field.name().clone(),
                    data_type,
                    logical,
                    data_bytes: 0,
                    prev_data_bytes: 0,
                    builder,
                }
            })
            .collect();
        Self {
            cdc_schema: Arc::clone(cdc_schema),
            slots,
            versions: PrimitiveBuilder::<Int64Type>::with_capacity(0),
            is_deleted: BooleanBuilder::with_capacity(0),
            row_count: 0,
            prev_rows: 0,
            prepared_for_batch: false,
        }
    }

    const fn row_count(&self) -> usize {
        self.row_count
    }

    fn prepare_for_batch(&mut self, budget_bytes: usize) {
        if self.prepared_for_batch {
            return;
        }
        self.prepared_for_batch = true;

        if self.prev_rows == 0 {
            let mut logical_types = Vec::with_capacity(self.slots.len().saturating_add(2));
            for slot in &self.slots {
                if let Some(ref logical) = slot.logical {
                    logical_types.push(logical.clone());
                }
            }
            logical_types.push(LogicalType::Int64);
            logical_types.push(LogicalType::Boolean);

            let (row_cap, varlen_data_cap) =
                compute_initial_capacities(&logical_types, budget_bytes, None);
            for slot in &mut self.slots {
                let data_cap = if slot.logical.as_ref().is_some_and(is_varlen_logical) {
                    varlen_data_cap
                } else {
                    0
                };
                slot.data_bytes = 0;
                slot.builder = make_wal_builder(&slot.data_type, row_cap, data_cap);
            }
            self.versions = PrimitiveBuilder::<Int64Type>::with_capacity(row_cap);
            self.is_deleted = BooleanBuilder::with_capacity(row_cap);
            return;
        }

        let total_fixed_bytes = self
            .slots
            .iter()
            .map(|slot| slot.logical.as_ref().map_or(8, fixed_row_bytes))
            .fold(9usize, usize::saturating_add); // 8 (_version) + 1 (_is_deleted)

        let mut next_rows = self.prev_rows;
        if let Some(max_rows) = budget_bytes.checked_div(total_fixed_bytes) {
            next_rows = next_rows.min(max_rows);
        }

        let fixed_total = next_rows.saturating_mul(total_fixed_bytes);
        let mut remaining_data_budget = budget_bytes.saturating_sub(fixed_total);

        for slot in &mut self.slots {
            slot.data_bytes = 0;
            let data_cap = if slot.logical.as_ref().is_some_and(is_varlen_logical) && next_rows > 0
            {
                let scaled = if next_rows < self.prev_rows {
                    scale_bytes(slot.prev_data_bytes, next_rows, self.prev_rows)
                } else {
                    slot.prev_data_bytes
                };
                let cap = scaled.min(remaining_data_budget);
                remaining_data_budget = remaining_data_budget.saturating_sub(cap);
                cap
            } else {
                0
            };
            slot.builder = make_wal_builder(&slot.data_type, next_rows, data_cap);
        }
        self.versions = PrimitiveBuilder::<Int64Type>::with_capacity(next_rows);
        self.is_deleted = BooleanBuilder::with_capacity(next_rows);
    }

    fn append_parsed_row(
        &mut self,
        payload: &[u8],
        cells: &[ParsedCellSpan],
        version: i64,
        is_deleted: bool,
    ) -> PgResult<()> {
        for (slot, &cell) in self.slots.iter_mut().zip(cells.iter()) {
            match (&mut slot.builder, cell) {
                (WalColumnBuilder::Boolean(b), ParsedCellSpan::Null) => b.append_null(),
                (WalColumnBuilder::Boolean(b), ParsedCellSpan::Boolean(v)) => b.append_value(v),
                (WalColumnBuilder::Int8(b), ParsedCellSpan::Null) => b.append_null(),
                (WalColumnBuilder::Int8(b), ParsedCellSpan::Int8(v)) => b.append_value(v),
                (WalColumnBuilder::Int16(b), ParsedCellSpan::Null) => b.append_null(),
                (WalColumnBuilder::Int16(b), ParsedCellSpan::Int16(v)) => b.append_value(v),
                (WalColumnBuilder::Int32(b), ParsedCellSpan::Null) => b.append_null(),
                (WalColumnBuilder::Int32(b), ParsedCellSpan::Int32(v)) => b.append_value(v),
                (WalColumnBuilder::Int64(b), ParsedCellSpan::Null) => b.append_null(),
                (WalColumnBuilder::Int64(b), ParsedCellSpan::Int64(v)) => b.append_value(v),
                (WalColumnBuilder::UInt8(b), ParsedCellSpan::Null) => b.append_null(),
                (WalColumnBuilder::UInt8(b), ParsedCellSpan::UInt8(v)) => b.append_value(v),
                (WalColumnBuilder::Float32(b), ParsedCellSpan::Null) => b.append_null(),
                (WalColumnBuilder::Float32(b), ParsedCellSpan::Float32(v)) => b.append_value(v),
                (WalColumnBuilder::Float64(b), ParsedCellSpan::Null) => b.append_null(),
                (WalColumnBuilder::Float64(b), ParsedCellSpan::Float64(v)) => b.append_value(v),
                (WalColumnBuilder::Utf8(b), ParsedCellSpan::Null) => b.append_null(),
                (WalColumnBuilder::Utf8(b), ParsedCellSpan::Utf8 { start, end }) => {
                    let slice = payload.get(start..end).unwrap_or(&[]);
                    let s = parse_text_str(slice, &slot.name, self.row_count)?;
                    slot.data_bytes = slot.data_bytes.saturating_add(s.len());
                    b.append_value(s);
                }
                (WalColumnBuilder::LargeUtf8(b), ParsedCellSpan::Null) => b.append_null(),
                (WalColumnBuilder::LargeUtf8(b), ParsedCellSpan::Utf8 { start, end }) => {
                    let slice = payload.get(start..end).unwrap_or(&[]);
                    let s = parse_text_str(slice, &slot.name, self.row_count)?;
                    slot.data_bytes = slot.data_bytes.saturating_add(s.len());
                    b.append_value(s);
                }
                (WalColumnBuilder::Binary(b), ParsedCellSpan::Null) => b.append_null(),
                (WalColumnBuilder::Binary(b), ParsedCellSpan::Binary { start, end }) => {
                    let slice = payload.get(start..end).unwrap_or(&[]);
                    slot.data_bytes = slot.data_bytes.saturating_add(slice.len());
                    b.append_value(slice);
                }
                (WalColumnBuilder::LargeBinary(b), ParsedCellSpan::Null) => b.append_null(),
                (WalColumnBuilder::LargeBinary(b), ParsedCellSpan::Binary { start, end }) => {
                    let slice = payload.get(start..end).unwrap_or(&[]);
                    slot.data_bytes = slot.data_bytes.saturating_add(slice.len());
                    b.append_value(slice);
                }
                (WalColumnBuilder::Date32(b), ParsedCellSpan::Null) => b.append_null(),
                (WalColumnBuilder::Date32(b), ParsedCellSpan::Date32(v)) => b.append_value(v),
                (WalColumnBuilder::TimestampMicrosecond(b), ParsedCellSpan::Null) => {
                    b.append_null();
                }
                (
                    WalColumnBuilder::TimestampMicrosecond(b),
                    ParsedCellSpan::TimestampMicrosecond(v),
                ) => b.append_value(v),
                (WalColumnBuilder::Unsupported { arrow_type }, _) => {
                    return Err(PgSourceError::UnsupportedArrowType {
                        column: slot.name.clone(),
                        arrow_type: arrow_type.clone(),
                    });
                }
                _ => {
                    return Err(PgSourceError::MalformedWalMessage {
                        offset: 0,
                        reason: format!(
                            "internal WAL builder type mismatch for column `{}`",
                            slot.name
                        ),
                    });
                }
            }
        }
        self.versions.append_value(version);
        self.is_deleted.append_value(is_deleted);
        self.row_count = self.row_count.saturating_add(1);
        Ok(())
    }

    fn finish_batch(&mut self) -> PgResult<RecordBatch> {
        let mut arrays: Vec<ArrayRef> = Vec::with_capacity(self.cdc_schema.fields().len());
        for slot in &mut self.slots {
            let arr: ArrayRef = match &mut slot.builder {
                WalColumnBuilder::Boolean(b) => Arc::new(b.finish()),
                WalColumnBuilder::Int8(b) => Arc::new(b.finish()),
                WalColumnBuilder::Int16(b) => Arc::new(b.finish()),
                WalColumnBuilder::Int32(b) => Arc::new(b.finish()),
                WalColumnBuilder::Int64(b) => Arc::new(b.finish()),
                WalColumnBuilder::UInt8(b) => Arc::new(b.finish()),
                WalColumnBuilder::Float32(b) => Arc::new(b.finish()),
                WalColumnBuilder::Float64(b) => Arc::new(b.finish()),
                WalColumnBuilder::Utf8(b) => Arc::new(b.finish()),
                WalColumnBuilder::LargeUtf8(b) => Arc::new(b.finish()),
                WalColumnBuilder::Binary(b) => Arc::new(b.finish()),
                WalColumnBuilder::LargeBinary(b) => Arc::new(b.finish()),
                WalColumnBuilder::Date32(b) => Arc::new(b.finish()),
                WalColumnBuilder::TimestampMicrosecond(b) => Arc::new(b.finish()),
                WalColumnBuilder::Unsupported { arrow_type } => {
                    return Err(PgSourceError::UnsupportedArrowType {
                        column: slot.name.clone(),
                        arrow_type: arrow_type.clone(),
                    });
                }
            };
            slot.prev_data_bytes = slot.data_bytes;
            slot.data_bytes = 0;
            arrays.push(arr);
        }

        arrays.push(Arc::new(self.versions.finish()));
        arrays.push(Arc::new(self.is_deleted.finish()));

        self.prev_rows = self.row_count;
        self.row_count = 0;
        self.prepared_for_batch = false;

        RecordBatch::try_new(Arc::clone(&self.cdc_schema), arrays).map_err(|err| {
            PgSourceError::MalformedWalMessage {
                offset: 0,
                reason: format!("failed to build WAL CDC RecordBatch: {err}"),
            }
        })
    }
}

fn logical_type_for_wal(data_type: &DataType) -> Option<LogicalType> {
    match data_type {
        DataType::Boolean => Some(LogicalType::Boolean),
        DataType::Int8 => Some(LogicalType::Int8),
        DataType::Int16 => Some(LogicalType::Int16),
        DataType::Int32 => Some(LogicalType::Int32),
        DataType::Int64 => Some(LogicalType::Int64),
        DataType::UInt8 => Some(LogicalType::UInt8),
        DataType::Float32 => Some(LogicalType::Float32),
        DataType::Float64 => Some(LogicalType::Float64),
        DataType::Utf8 => Some(LogicalType::Utf8),
        DataType::LargeUtf8 => Some(LogicalType::LargeUtf8),
        DataType::Binary => Some(LogicalType::Binary),
        DataType::LargeBinary => Some(LogicalType::LargeBinary),
        DataType::Date32 => Some(LogicalType::Date32),
        DataType::Timestamp(TimeUnit::Microsecond, _) => Some(LogicalType::TimestampMicrosecond),
        _ => None,
    }
}

fn make_wal_builder(
    data_type: &DataType,
    row_capacity: usize,
    data_capacity: usize,
) -> WalColumnBuilder {
    match data_type {
        DataType::Boolean => WalColumnBuilder::Boolean(BooleanBuilder::with_capacity(row_capacity)),
        DataType::Int8 => {
            WalColumnBuilder::Int8(PrimitiveBuilder::<Int8Type>::with_capacity(row_capacity))
        }
        DataType::Int16 => {
            WalColumnBuilder::Int16(PrimitiveBuilder::<Int16Type>::with_capacity(row_capacity))
        }
        DataType::Int32 => {
            WalColumnBuilder::Int32(PrimitiveBuilder::<Int32Type>::with_capacity(row_capacity))
        }
        DataType::Int64 => {
            WalColumnBuilder::Int64(PrimitiveBuilder::<Int64Type>::with_capacity(row_capacity))
        }
        DataType::UInt8 => {
            WalColumnBuilder::UInt8(PrimitiveBuilder::<UInt8Type>::with_capacity(row_capacity))
        }
        DataType::Float32 => {
            WalColumnBuilder::Float32(PrimitiveBuilder::<Float32Type>::with_capacity(row_capacity))
        }
        DataType::Float64 => {
            WalColumnBuilder::Float64(PrimitiveBuilder::<Float64Type>::with_capacity(row_capacity))
        }
        DataType::Utf8 => WalColumnBuilder::Utf8(GenericStringBuilder::<i32>::with_capacity(
            row_capacity,
            data_capacity,
        )),
        DataType::LargeUtf8 => WalColumnBuilder::LargeUtf8(
            GenericStringBuilder::<i64>::with_capacity(row_capacity, data_capacity),
        ),
        DataType::Binary => WalColumnBuilder::Binary(GenericBinaryBuilder::<i32>::with_capacity(
            row_capacity,
            data_capacity,
        )),
        DataType::LargeBinary => WalColumnBuilder::LargeBinary(
            GenericBinaryBuilder::<i64>::with_capacity(row_capacity, data_capacity),
        ),
        DataType::Date32 => {
            WalColumnBuilder::Date32(PrimitiveBuilder::<Date32Type>::with_capacity(row_capacity))
        }
        DataType::Timestamp(TimeUnit::Microsecond, _) => WalColumnBuilder::TimestampMicrosecond(
            PrimitiveBuilder::<TimestampMicrosecondType>::with_capacity(row_capacity),
        ),
        other => WalColumnBuilder::Unsupported {
            arrow_type: format!("{other:?}"),
        },
    }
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
        let builders = WalColumnBuilders::new(projected_schema, &cdc_schema);
        let table_name = table.to_string();
        Self {
            table,
            table_name,
            cdc_schema,
            projected_columns,
            primary_key_indices,
            relations: BTreeMap::new(),
            builders,
            tuple_scratch: Vec::new(),
            old_tuple_scratch: Vec::new(),
            parsed_row_scratch: Vec::new(),
            old_parsed_row_scratch: Vec::new(),
            buffered_bytes: 0,
            target_batch_bytes: effective_target,
            last_buffered_lsn: None,
            budget,
            held_permit: None,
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
        let payload = msg.payload.as_slice();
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
            b'B' => {
                let _final_lsn = r.read_u64()?;
                let _commit_ts_micros = r.read_i64()?;
                let _xid = r.read_u32()?;
                Ok(Vec::new())
            }
            b'C' => {
                let _flags = r.read_u8()?;
                let _commit_lsn = r.read_u64()?;
                let _end_lsn = r.read_u64()?;
                let _commit_ts_micros = r.read_i64()?;
                Ok(Vec::new())
            }
            b'R' => self.handle_relation_message(&mut r),
            b'I' => {
                let relation_id = r.read_u32()?;
                let marker = r.read_u8()?;
                if marker != b'N' {
                    return Err(PgSourceError::MalformedWalMessage {
                        offset: r.pos.saturating_sub(1),
                        reason: format!("expected 'N' tuple marker in Insert, got 0x{marker:02X}"),
                    });
                }
                if !self.is_tracked_relation(relation_id) {
                    r.skip_tuple_data()?;
                    return Ok(Vec::new());
                }
                r.read_tuple_spans(&mut self.tuple_scratch)?;
                self.buffer_validated_single(relation_id, payload, msg.lsn, false, cancel)
                    .await
            }
            b'U' => {
                self.handle_update_message(&mut r, payload, msg.lsn, cancel)
                    .await
            }
            b'D' => {
                let relation_id = r.read_u32()?;
                let marker = r.read_u8()?;
                if !matches!(marker, b'K' | b'O') {
                    return Err(PgSourceError::MalformedWalMessage {
                        offset: r.pos.saturating_sub(1),
                        reason: format!(
                            "expected 'K' or 'O' tuple marker in Delete, got 0x{marker:02X}"
                        ),
                    });
                }
                if !self.is_tracked_relation(relation_id) {
                    r.skip_tuple_data()?;
                    return Ok(Vec::new());
                }
                r.read_tuple_spans(&mut self.tuple_scratch)?;
                self.buffer_validated_single(relation_id, payload, msg.lsn, true, cancel)
                    .await
            }
            b'T' => self.handle_truncate_message(&mut r),
            other => Err(PgSourceError::MalformedWalMessage {
                offset: 0,
                reason: format!("unsupported pgoutput message tag 0x{other:02X}"),
            }),
        }
    }

    /// Blocking variant of [`Self::push_message`] for use inside `tokio::task::spawn_blocking`.
    ///
    /// Parses directly from borrowed `msg.payload` slices into reusable scratch buffers and uses
    /// the single coalesced `held_permit`. Whenever a batch flush or blocking `ByteBudget`
    /// acquisition is required, all raw input permits (`msg_permit` and `chunk_permit`) and
    /// `self.held_permit` are released BEFORE awaiting `ByteBudget` or downstream channel permits
    /// so FIFO hold-and-wait deadlocks are impossible.
    ///
    /// Returns `Ok(true)` to continue streaming or `Ok(false)` when `on_batch` reports that the
    /// downstream consumer closed the output channel.
    ///
    /// # Errors
    /// Returns [`CoreError`] if wire decoding, budget acquisition, cancellation, `TRUNCATE` on the
    /// tracked table, unchanged `TOAST` column materialization, Arrow conversion, or downstream
    /// batch emission fails.
    #[expect(
        clippy::too_many_arguments,
        reason = "blocking WAL CDC entrypoint carries runtime handle, raw message permits, cancellation token, and batch sink"
    )]
    pub(crate) fn push_message_blocking<F>(
        &mut self,
        handle: &tokio::runtime::Handle,
        msg: &PgWalMessage,
        msg_permit: &mut Option<BudgetPermit>,
        chunk_permit: &mut Option<BudgetPermit>,
        remaining_chunk_bytes: usize,
        cancel: &CancellationToken,
        mut on_batch: F,
    ) -> CoreResult<bool>
    where
        F: FnMut(RecordBatch, u64) -> CoreResult<bool>,
    {
        let payload = msg.payload.as_slice();
        if payload.len() > MAX_WAL_MESSAGE_BYTES {
            return Err(CoreError::from(PgSourceError::LimitExceeded {
                offset: 0,
                reason: format!(
                    "pgoutput message length {} exceeds cap {MAX_WAL_MESSAGE_BYTES}",
                    payload.len()
                ),
            }));
        }
        let mut r = WireReader::new(payload);
        let tag = r.read_u8().map_err(CoreError::from)?;
        match tag {
            b'B' => {
                let _final_lsn = r.read_u64().map_err(CoreError::from)?;
                let _commit_ts_micros = r.read_i64().map_err(CoreError::from)?;
                let _xid = r.read_u32().map_err(CoreError::from)?;
                Ok(true)
            }
            b'C' => {
                let _flags = r.read_u8().map_err(CoreError::from)?;
                let _commit_lsn = r.read_u64().map_err(CoreError::from)?;
                let _end_lsn = r.read_u64().map_err(CoreError::from)?;
                let _commit_ts_micros = r.read_i64().map_err(CoreError::from)?;
                Ok(true)
            }
            b'R' => {
                let _ = self
                    .handle_relation_message(&mut r)
                    .map_err(CoreError::from)?;
                Ok(true)
            }
            b'I' => self.handle_single_tuple_message_blocking(
                handle,
                &mut r,
                payload,
                msg.lsn,
                false,
                msg_permit,
                chunk_permit,
                remaining_chunk_bytes,
                cancel,
                &mut on_batch,
            ),
            b'U' => self.handle_update_message_blocking(
                handle,
                &mut r,
                payload,
                msg.lsn,
                msg_permit,
                chunk_permit,
                remaining_chunk_bytes,
                cancel,
                &mut on_batch,
            ),
            b'D' => self.handle_single_tuple_message_blocking(
                handle,
                &mut r,
                payload,
                msg.lsn,
                true,
                msg_permit,
                chunk_permit,
                remaining_chunk_bytes,
                cancel,
                &mut on_batch,
            ),
            b'T' => {
                let _ = self
                    .handle_truncate_message(&mut r)
                    .map_err(CoreError::from)?;
                Ok(true)
            }
            other => Err(CoreError::from(PgSourceError::MalformedWalMessage {
                offset: 0,
                reason: format!("unsupported pgoutput message tag 0x{other:02X}"),
            })),
        }
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "internal blocking insert/delete handler carries runtime handle, wire reader, payload, permits, cancellation token, and flush sink"
    )]
    fn handle_single_tuple_message_blocking<F>(
        &mut self,
        handle: &tokio::runtime::Handle,
        r: &mut WireReader<'_>,
        payload: &[u8],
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
        let relation_id = r.read_u32().map_err(CoreError::from)?;
        let marker = r.read_u8().map_err(CoreError::from)?;
        let valid_marker = if is_deleted {
            matches!(marker, b'K' | b'O')
        } else {
            marker == b'N'
        };
        if !valid_marker {
            let expected = if is_deleted {
                "expected 'K' or 'O' tuple marker in Delete"
            } else {
                "expected 'N' tuple marker in Insert"
            };
            return Err(CoreError::from(PgSourceError::MalformedWalMessage {
                offset: r.pos.saturating_sub(1),
                reason: format!("{expected}, got 0x{marker:02X}"),
            }));
        }
        if !self.is_tracked_relation(relation_id) {
            r.skip_tuple_data().map_err(CoreError::from)?;
            return Ok(true);
        }
        r.read_tuple_spans(&mut self.tuple_scratch)
            .map_err(CoreError::from)?;
        self.buffer_validated_single_blocking(
            handle,
            relation_id,
            payload,
            lsn,
            is_deleted,
            msg_permit,
            chunk_permit,
            remaining_chunk_bytes,
            cancel,
            on_batch,
        )
    }

    fn handle_relation_message(
        &mut self,
        r: &mut WireReader<'_>,
    ) -> PgResult<Vec<(RecordBatch, u64)>> {
        let PgOutputMessage::Relation {
            relation_id,
            namespace,
            name,
            columns,
            ..
        } = decode_relation(r)?
        else {
            return Ok(Vec::new());
        };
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
        Ok(Vec::new())
    }

    async fn handle_update_message(
        &mut self,
        r: &mut WireReader<'_>,
        payload: &[u8],
        lsn: u64,
        cancel: &CancellationToken,
    ) -> PgResult<Vec<(RecordBatch, u64)>> {
        let relation_id = r.read_u32()?;
        let marker = r.read_u8()?;
        if !self.is_tracked_relation(relation_id) {
            match marker {
                b'K' | b'O' => {
                    r.skip_tuple_data()?;
                    let new_marker = r.read_u8()?;
                    if new_marker != b'N' {
                        return Err(PgSourceError::MalformedWalMessage {
                            offset: r.pos.saturating_sub(1),
                            reason: format!(
                                "expected 'N' tuple marker in Update, got 0x{new_marker:02X}"
                            ),
                        });
                    }
                    r.skip_tuple_data()?;
                }
                b'N' => {
                    r.skip_tuple_data()?;
                }
                other => {
                    return Err(PgSourceError::MalformedWalMessage {
                        offset: r.pos.saturating_sub(1),
                        reason: format!("unexpected tuple marker 0x{other:02X} in Update"),
                    });
                }
            }
            return Ok(Vec::new());
        }

        let has_old = match marker {
            b'K' | b'O' => {
                r.read_tuple_spans(&mut self.old_tuple_scratch)?;
                let new_marker = r.read_u8()?;
                if new_marker != b'N' {
                    return Err(PgSourceError::MalformedWalMessage {
                        offset: r.pos.saturating_sub(1),
                        reason: format!(
                            "expected 'N' tuple marker in Update, got 0x{new_marker:02X}"
                        ),
                    });
                }
                true
            }
            b'N' => false,
            other => {
                return Err(PgSourceError::MalformedWalMessage {
                    offset: r.pos.saturating_sub(1),
                    reason: format!("unexpected tuple marker 0x{other:02X} in Update"),
                });
            }
        };
        r.read_tuple_spans(&mut self.tuple_scratch)?;
        self.buffer_validated_update(relation_id, payload, has_old, lsn, cancel)
            .await
    }

    fn handle_truncate_message(&self, r: &mut WireReader<'_>) -> PgResult<Vec<(RecordBatch, u64)>> {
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
        let _options = r.read_u8()?;
        let mut hit_tracked = false;
        for _ in 0..nrels {
            let rel_id = r.read_u32()?;
            if self.is_tracked_relation(rel_id) {
                hit_tracked = true;
            }
        }
        if hit_tracked {
            return Err(PgSourceError::UnsupportedWalTruncate {
                table: self.table_name.clone(),
            });
        }
        Ok(Vec::new())
    }

    /// Flush any remaining buffered WAL rows into a final `(RecordBatch, max_lsn)`.
    ///
    /// # Errors
    /// Returns [`PgSourceError`] if Arrow batch construction fails.
    pub fn finish(&mut self) -> PgResult<Option<(RecordBatch, u64)>> {
        if self.builders.row_count() == 0 {
            self.held_permit = None;
            return Ok(None);
        }
        self.flush_buffered()
    }

    fn is_tracked_relation(&self, relation_id: u32) -> bool {
        self.relations
            .get(&relation_id)
            .is_some_and(|binding| binding.table == self.table)
    }

    fn primary_key_changed(
        &self,
        relation_id: u32,
        payload: &[u8],
        old_tuple: &[TupleColSpan],
        new_tuple: &[TupleColSpan],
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
            let old_val = old_tuple.get(tuple_idx).map(|s| s.as_borrowed(payload));
            let new_val = new_tuple.get(tuple_idx).map(|s| s.as_borrowed(payload));
            // Only treat concrete differing values as a PK change (ignore Null/UnchangedToast).
            matches!(
                (old_val, new_val),
                (
                    Some(BorrowedTupleColumn::Text(_) | BorrowedTupleColumn::Binary(_)),
                    Some(BorrowedTupleColumn::Text(_) | BorrowedTupleColumn::Binary(_))
                )
            ) && old_val != new_val
        })
    }

    async fn buffer_validated_single(
        &mut self,
        relation_id: u32,
        payload: &[u8],
        lsn: u64,
        is_deleted: bool,
        cancel: &CancellationToken,
    ) -> PgResult<Vec<(RecordBatch, u64)>> {
        let version = lsn_to_version(lsn)?;
        let row_idx = self.builders.row_count();
        let row_bytes = {
            let Some(binding) = self.relations.get(&relation_id) else {
                return Ok(Vec::new());
            };
            validate_tuple_spans_into(
                &self.table_name,
                &self.builders.slots,
                &binding.col_indices,
                payload,
                &self.tuple_scratch,
                None,
                is_deleted,
                row_idx,
                &mut self.parsed_row_scratch,
            )?
        };

        let mut flushed = Vec::new();
        self.commit_parsed_row(
            payload,
            false,
            row_bytes,
            version,
            lsn,
            is_deleted,
            cancel,
            &mut flushed,
        )
        .await?;
        Ok(flushed)
    }

    async fn buffer_validated_update(
        &mut self,
        relation_id: u32,
        payload: &[u8],
        has_old: bool,
        lsn: u64,
        cancel: &CancellationToken,
    ) -> PgResult<Vec<(RecordBatch, u64)>> {
        let version = lsn_to_version(lsn)?;
        let pk_changed = has_old
            && self.primary_key_changed(
                relation_id,
                payload,
                &self.old_tuple_scratch,
                &self.tuple_scratch,
            );
        let base_row_idx = self.builders.row_count();

        // Validate both rows (when PK changed) BEFORE mutating any column builders so a failed
        // new_tuple never leaves a dangling delete tombstone.
        let (old_row_bytes, new_row_bytes) = {
            let Some(binding) = self.relations.get(&relation_id) else {
                return Ok(Vec::new());
            };
            let old_bytes = if pk_changed {
                Some(validate_tuple_spans_into(
                    &self.table_name,
                    &self.builders.slots,
                    &binding.col_indices,
                    payload,
                    &self.old_tuple_scratch,
                    None,
                    true,
                    base_row_idx,
                    &mut self.old_parsed_row_scratch,
                )?)
            } else {
                None
            };
            let new_row_idx = if pk_changed {
                base_row_idx.saturating_add(1)
            } else {
                base_row_idx
            };
            let fallback_old = has_old.then_some(self.old_tuple_scratch.as_slice());
            let new_bytes = validate_tuple_spans_into(
                &self.table_name,
                &self.builders.slots,
                &binding.col_indices,
                payload,
                &self.tuple_scratch,
                fallback_old,
                false,
                new_row_idx,
                &mut self.parsed_row_scratch,
            )?;
            (old_bytes, new_bytes)
        };

        let mut flushed = Vec::new();
        if let Some(old_bytes) = old_row_bytes {
            self.commit_parsed_row(
                payload,
                true,
                old_bytes,
                version,
                lsn,
                true,
                cancel,
                &mut flushed,
            )
            .await?;
        }
        self.commit_parsed_row(
            payload,
            false,
            new_row_bytes,
            version,
            lsn,
            false,
            cancel,
            &mut flushed,
        )
        .await?;
        Ok(flushed)
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "internal row commit helper carries payload, scratch selector, budget estimate, LSN metadata, and flush sink"
    )]
    async fn commit_parsed_row(
        &mut self,
        payload: &[u8],
        use_old_scratch: bool,
        row_bytes: usize,
        version: i64,
        lsn: u64,
        is_deleted: bool,
        cancel: &CancellationToken,
        flushed: &mut Vec<(RecordBatch, u64)>,
    ) -> PgResult<()> {
        self.ensure_budget_for_row(row_bytes, cancel, flushed)
            .await?;
        let batch_budget_bytes = self
            .held_permit
            .as_ref()
            .map_or(self.target_batch_bytes, |p| {
                p.bytes().min(self.target_batch_bytes)
            });
        self.builders.prepare_for_batch(batch_budget_bytes);

        let cells = if use_old_scratch {
            self.old_parsed_row_scratch.as_slice()
        } else {
            self.parsed_row_scratch.as_slice()
        };
        self.builders
            .append_parsed_row(payload, cells, version, is_deleted)?;
        self.buffered_bytes = self.buffered_bytes.saturating_add(row_bytes);
        self.last_buffered_lsn = Some(self.last_buffered_lsn.map_or(lsn, |prev| prev.max(lsn)));

        if self.buffered_bytes >= self.target_batch_bytes
            && let Some(batch) = self.flush_buffered()?
        {
            flushed.push(batch);
        }
        Ok(())
    }

    async fn ensure_budget_for_row(
        &mut self,
        row_bytes: usize,
        cancel: &CancellationToken,
        flushed: &mut Vec<(RecordBatch, u64)>,
    ) -> PgResult<()> {
        let cap = self.budget.capacity();
        if row_bytes > cap {
            let _ = self.budget.try_acquire(row_bytes)?;
        }

        if let Some(ref mut permit) = self.held_permit {
            let total_needed = self.buffered_bytes.saturating_add(row_bytes);
            if total_needed <= permit.bytes() {
                return Ok(());
            }

            if total_needed <= cap {
                let needed = total_needed.saturating_sub(permit.bytes());
                let avail = self.budget.available();
                if avail >= needed {
                    let desired = self
                        .target_batch_bytes
                        .saturating_sub(permit.bytes())
                        .max(needed)
                        .min(cap.saturating_sub(permit.bytes()));
                    let chunk = desired.min(avail).max(needed);
                    if let Some(extra) = self.budget.try_acquire(chunk)? {
                        permit.merge(extra)?;
                        return Ok(());
                    }
                    if chunk > needed
                        && let Some(extra) = self.budget.try_acquire(needed)?
                    {
                        permit.merge(extra)?;
                        return Ok(());
                    }
                }
            }

            // Flush buffered builders and release the held permit BEFORE blocking on ByteBudget
            // so we never self-deadlock on FIFO permits already held by this decoder.
            if self.builders.row_count() > 0
                && let Some(batch) = self.flush_buffered()?
            {
                flushed.push(batch);
            }
            self.held_permit = None;
        }

        let want = self.target_batch_bytes.max(row_bytes).min(cap);
        let avail = self.budget.available();
        if avail >= row_bytes {
            let chunk = want.min(avail).max(row_bytes);
            if let Some(permit) = self.budget.try_acquire(chunk)? {
                self.held_permit = Some(permit);
                return Ok(());
            }
            if chunk > row_bytes
                && let Some(permit) = self.budget.try_acquire(row_bytes)?
            {
                self.held_permit = Some(permit);
                return Ok(());
            }
        }

        let permit = self.budget.acquire_cancellable(row_bytes, cancel).await?;
        self.held_permit = Some(permit);
        Ok(())
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "internal blocking update handler carries runtime handle, wire reader, payload, permits, cancellation token, and flush sink"
    )]
    fn handle_update_message_blocking<F>(
        &mut self,
        handle: &tokio::runtime::Handle,
        r: &mut WireReader<'_>,
        payload: &[u8],
        lsn: u64,
        msg_permit: &mut Option<BudgetPermit>,
        chunk_permit: &mut Option<BudgetPermit>,
        remaining_chunk_bytes: usize,
        cancel: &CancellationToken,
        on_batch: &mut F,
    ) -> CoreResult<bool>
    where
        F: FnMut(RecordBatch, u64) -> CoreResult<bool>,
    {
        let relation_id = r.read_u32().map_err(CoreError::from)?;
        let marker = r.read_u8().map_err(CoreError::from)?;
        if !self.is_tracked_relation(relation_id) {
            match marker {
                b'K' | b'O' => {
                    r.skip_tuple_data().map_err(CoreError::from)?;
                    let new_marker = r.read_u8().map_err(CoreError::from)?;
                    if new_marker != b'N' {
                        return Err(CoreError::from(PgSourceError::MalformedWalMessage {
                            offset: r.pos.saturating_sub(1),
                            reason: format!(
                                "expected 'N' tuple marker in Update, got 0x{new_marker:02X}"
                            ),
                        }));
                    }
                    r.skip_tuple_data().map_err(CoreError::from)?;
                }
                b'N' => {
                    r.skip_tuple_data().map_err(CoreError::from)?;
                }
                other => {
                    return Err(CoreError::from(PgSourceError::MalformedWalMessage {
                        offset: r.pos.saturating_sub(1),
                        reason: format!("unexpected tuple marker 0x{other:02X} in Update"),
                    }));
                }
            }
            return Ok(true);
        }

        let has_old = match marker {
            b'K' | b'O' => {
                r.read_tuple_spans(&mut self.old_tuple_scratch)
                    .map_err(CoreError::from)?;
                let new_marker = r.read_u8().map_err(CoreError::from)?;
                if new_marker != b'N' {
                    return Err(CoreError::from(PgSourceError::MalformedWalMessage {
                        offset: r.pos.saturating_sub(1),
                        reason: format!(
                            "expected 'N' tuple marker in Update, got 0x{new_marker:02X}"
                        ),
                    }));
                }
                true
            }
            b'N' => false,
            other => {
                return Err(CoreError::from(PgSourceError::MalformedWalMessage {
                    offset: r.pos.saturating_sub(1),
                    reason: format!("unexpected tuple marker 0x{other:02X} in Update"),
                }));
            }
        };
        r.read_tuple_spans(&mut self.tuple_scratch)
            .map_err(CoreError::from)?;
        self.buffer_validated_update_blocking(
            handle,
            relation_id,
            payload,
            has_old,
            lsn,
            msg_permit,
            chunk_permit,
            remaining_chunk_bytes,
            cancel,
            on_batch,
        )
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "internal blocking single-row helper carries runtime handle, payload, LSN metadata, permits, cancellation token, and flush sink"
    )]
    fn buffer_validated_single_blocking<F>(
        &mut self,
        handle: &tokio::runtime::Handle,
        relation_id: u32,
        payload: &[u8],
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
        let version = lsn_to_version(lsn).map_err(CoreError::from)?;
        let row_idx = self.builders.row_count();
        let row_bytes = {
            let Some(binding) = self.relations.get(&relation_id) else {
                return Ok(true);
            };
            validate_tuple_spans_into(
                &self.table_name,
                &self.builders.slots,
                &binding.col_indices,
                payload,
                &self.tuple_scratch,
                None,
                is_deleted,
                row_idx,
                &mut self.parsed_row_scratch,
            )
            .map_err(CoreError::from)?
        };

        self.commit_parsed_row_blocking(
            handle,
            payload,
            false,
            row_bytes,
            version,
            lsn,
            is_deleted,
            msg_permit,
            chunk_permit,
            remaining_chunk_bytes,
            cancel,
            on_batch,
        )
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "internal blocking update helper carries runtime handle, payload, LSN metadata, permits, cancellation token, and flush sink"
    )]
    fn buffer_validated_update_blocking<F>(
        &mut self,
        handle: &tokio::runtime::Handle,
        relation_id: u32,
        payload: &[u8],
        has_old: bool,
        lsn: u64,
        msg_permit: &mut Option<BudgetPermit>,
        chunk_permit: &mut Option<BudgetPermit>,
        remaining_chunk_bytes: usize,
        cancel: &CancellationToken,
        on_batch: &mut F,
    ) -> CoreResult<bool>
    where
        F: FnMut(RecordBatch, u64) -> CoreResult<bool>,
    {
        let version = lsn_to_version(lsn).map_err(CoreError::from)?;
        let pk_changed = has_old
            && self.primary_key_changed(
                relation_id,
                payload,
                &self.old_tuple_scratch,
                &self.tuple_scratch,
            );
        let base_row_idx = self.builders.row_count();

        let (old_row_bytes, new_row_bytes) = {
            let Some(binding) = self.relations.get(&relation_id) else {
                return Ok(true);
            };
            let old_bytes = if pk_changed {
                Some(
                    validate_tuple_spans_into(
                        &self.table_name,
                        &self.builders.slots,
                        &binding.col_indices,
                        payload,
                        &self.old_tuple_scratch,
                        None,
                        true,
                        base_row_idx,
                        &mut self.old_parsed_row_scratch,
                    )
                    .map_err(CoreError::from)?,
                )
            } else {
                None
            };
            let new_row_idx = if pk_changed {
                base_row_idx.saturating_add(1)
            } else {
                base_row_idx
            };
            let fallback_old = has_old.then_some(self.old_tuple_scratch.as_slice());
            let new_bytes = validate_tuple_spans_into(
                &self.table_name,
                &self.builders.slots,
                &binding.col_indices,
                payload,
                &self.tuple_scratch,
                fallback_old,
                false,
                new_row_idx,
                &mut self.parsed_row_scratch,
            )
            .map_err(CoreError::from)?;
            (old_bytes, new_bytes)
        };

        if let Some(old_bytes) = old_row_bytes
            && !self.commit_parsed_row_blocking(
                handle,
                payload,
                true,
                old_bytes,
                version,
                lsn,
                true,
                msg_permit,
                chunk_permit,
                remaining_chunk_bytes,
                cancel,
                on_batch,
            )?
        {
            return Ok(false);
        }

        self.commit_parsed_row_blocking(
            handle,
            payload,
            false,
            new_row_bytes,
            version,
            lsn,
            false,
            msg_permit,
            chunk_permit,
            remaining_chunk_bytes,
            cancel,
            on_batch,
        )
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "internal blocking row commit helper carries payload, scratch selector, permits, LSN metadata, and flush sink"
    )]
    fn commit_parsed_row_blocking<F>(
        &mut self,
        handle: &tokio::runtime::Handle,
        payload: &[u8],
        use_old_scratch: bool,
        row_bytes: usize,
        version: i64,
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
        if !self.ensure_budget_for_row_blocking(
            handle,
            row_bytes,
            msg_permit,
            chunk_permit,
            remaining_chunk_bytes,
            cancel,
            on_batch,
        )? {
            return Ok(false);
        }

        let batch_budget_bytes = self
            .held_permit
            .as_ref()
            .map_or(self.target_batch_bytes, |p| {
                p.bytes().min(self.target_batch_bytes)
            });
        self.builders.prepare_for_batch(batch_budget_bytes);

        let cells = if use_old_scratch {
            self.old_parsed_row_scratch.as_slice()
        } else {
            self.parsed_row_scratch.as_slice()
        };
        self.builders
            .append_parsed_row(payload, cells, version, is_deleted)
            .map_err(CoreError::from)?;
        self.buffered_bytes = self.buffered_bytes.saturating_add(row_bytes);
        self.last_buffered_lsn = Some(self.last_buffered_lsn.map_or(lsn, |prev| prev.max(lsn)));

        if self.buffered_bytes >= self.target_batch_bytes
            && let Some((batch, max_lsn)) = self.flush_buffered().map_err(CoreError::from)?
        {
            // Release all raw input permits before awaiting downstream batch permits.
            drop(msg_permit.take());
            drop(chunk_permit.take());
            if !on_batch(batch, max_lsn)? {
                return Ok(false);
            }
            // Best-effort non-blocking re-acquire for remaining chunk bytes; never block or
            // hold-and-wait under tight budgets when chunks are queued in `msg_tx`.
            if remaining_chunk_bytes > 0 && remaining_chunk_bytes <= self.budget.capacity() {
                *chunk_permit = self.budget.try_acquire(remaining_chunk_bytes)?;
            }
        }
        Ok(true)
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "internal blocking budget helper coordinates raw input permits, coalesced batch permit, and flush sink"
    )]
    fn ensure_budget_for_row_blocking<F>(
        &mut self,
        handle: &tokio::runtime::Handle,
        row_bytes: usize,
        msg_permit: &mut Option<BudgetPermit>,
        chunk_permit: &mut Option<BudgetPermit>,
        remaining_chunk_bytes: usize,
        cancel: &CancellationToken,
        on_batch: &mut F,
    ) -> CoreResult<bool>
    where
        F: FnMut(RecordBatch, u64) -> CoreResult<bool>,
    {
        let cap = self.budget.capacity();
        if row_bytes > cap {
            let _ = self.budget.try_acquire(row_bytes)?;
        }

        if let Some(ref mut permit) = self.held_permit {
            let total_needed = self.buffered_bytes.saturating_add(row_bytes);
            if total_needed <= permit.bytes() {
                return Ok(true);
            }

            if total_needed <= cap {
                let needed = total_needed.saturating_sub(permit.bytes());
                let avail = self.budget.available();
                if avail >= needed {
                    let desired = self
                        .target_batch_bytes
                        .saturating_sub(permit.bytes())
                        .max(needed)
                        .min(cap.saturating_sub(permit.bytes()));
                    let chunk = desired.min(avail).max(needed);
                    if let Some(extra) = self.budget.try_acquire(chunk)? {
                        permit.merge(extra)?;
                        return Ok(true);
                    }
                    if chunk > needed
                        && let Some(extra) = self.budget.try_acquire(needed)?
                    {
                        permit.merge(extra)?;
                        return Ok(true);
                    }
                }
            }

            // Release raw input permits and flush buffered builders (releasing held_permit)
            // BEFORE awaiting downstream batch permits or blocking on FIFO ByteBudget.
            drop(msg_permit.take());
            drop(chunk_permit.take());
            if self.builders.row_count() > 0
                && let Some((batch, max_lsn)) = self.flush_buffered().map_err(CoreError::from)?
                && !on_batch(batch, max_lsn)?
            {
                return Ok(false);
            }
            self.held_permit = None;
        }

        let want = self.target_batch_bytes.max(row_bytes).min(cap);
        let avail = self.budget.available();
        if avail >= row_bytes {
            let chunk = want.min(avail).max(row_bytes);
            if let Some(permit) = self.budget.try_acquire(chunk)? {
                self.held_permit = Some(permit);
                return Ok(true);
            }
            if chunk > row_bytes
                && let Some(permit) = self.budget.try_acquire(row_bytes)?
            {
                self.held_permit = Some(permit);
                return Ok(true);
            }
        }

        // Release all raw input permits before blocking on FIFO ByteBudget so we never
        // hold-and-wait or request `row_bytes + remaining_chunk_bytes` atomically.
        drop(msg_permit.take());
        drop(chunk_permit.take());
        let permit = handle.block_on(self.budget.acquire_cancellable(row_bytes, cancel))?;
        self.held_permit = Some(permit);
        if remaining_chunk_bytes > 0 && remaining_chunk_bytes <= cap {
            *chunk_permit = self.budget.try_acquire(remaining_chunk_bytes)?;
        }
        Ok(true)
    }

    fn flush_buffered(&mut self) -> PgResult<Option<(RecordBatch, u64)>> {
        self.buffered_bytes = 0;
        let max_lsn = self.last_buffered_lsn.take().unwrap_or(0);
        if self.builders.row_count() == 0 {
            self.held_permit = None;
            return Ok(None);
        }

        let batch = self.builders.finish_batch()?;
        // Release the coalesced batch permit only after batch construction finishes.
        self.held_permit = None;
        Ok(Some((batch, max_lsn)))
    }
}

fn lsn_to_version(lsn: u64) -> PgResult<i64> {
    i64::try_from(lsn).map_err(|_| PgSourceError::MalformedWalMessage {
        offset: 0,
        reason: format!("WAL LSN {} exceeds signed 64-bit range", format_pg_lsn(lsn)),
    })
}

fn unchanged_toast_err(table: &str, col_name: &str) -> PgSourceError {
    PgSourceError::UnchangedToastColumn {
        table: table.to_owned(),
        column: col_name.to_owned(),
    }
}

#[derive(Clone, Copy)]
struct CellContext<'a> {
    table: &'a str,
    col_name: &'a str,
    row_idx: usize,
    col_idx: usize,
}

#[expect(
    clippy::too_many_arguments,
    reason = "internal row validator borrows decoder metadata and scratch buffers to avoid allocations"
)]
fn validate_tuple_spans_into(
    table_name: &str,
    slots: &[WalColumnSlot],
    col_indices: &[Option<usize>],
    payload: &[u8],
    tuple: &[TupleColSpan],
    fallback_old_tuple: Option<&[TupleColSpan]>,
    is_deleted: bool,
    row_idx: usize,
    out_cells: &mut Vec<ParsedCellSpan>,
) -> PgResult<usize> {
    out_cells.clear();
    if out_cells.capacity() < slots.len() {
        out_cells.reserve(slots.len().saturating_sub(out_cells.len()));
    }

    let mut row_bytes: usize = 32;
    for (proj_idx, (slot, col_idx_opt)) in slots.iter().zip(col_indices.iter()).enumerate() {
        let mut span = col_idx_opt
            .and_then(|idx| tuple.get(idx).copied())
            .unwrap_or(TupleColSpan::Null);
        if matches!(span, TupleColSpan::UnchangedToast) {
            if is_deleted {
                // Delete tombstones only identify rows by key; non-key columns are null.
                span = TupleColSpan::Null;
            } else if let Some(old_span) = col_idx_opt
                .and_then(|idx| fallback_old_tuple.and_then(|old| old.get(idx).copied()))
                .filter(|s| !matches!(s, TupleColSpan::UnchangedToast))
            {
                span = old_span;
            } else {
                return Err(unchanged_toast_err(table_name, &slot.name));
            }
        }

        let ctx = CellContext {
            table: table_name,
            col_name: &slot.name,
            row_idx,
            col_idx: proj_idx,
        };
        let parsed = parse_cell_span(&slot.data_type, span, payload, ctx)?;
        row_bytes = row_bytes.saturating_add(match span {
            TupleColSpan::Text { start, end } | TupleColSpan::Binary { start, end } => {
                end.saturating_sub(start).saturating_add(16)
            }
            TupleColSpan::Null | TupleColSpan::UnchangedToast => 8,
        });
        out_cells.push(parsed);
    }

    Ok(row_bytes)
}

fn parse_cell_span(
    data_type: &DataType,
    span: TupleColSpan,
    payload: &[u8],
    ctx: CellContext<'_>,
) -> PgResult<ParsedCellSpan> {
    let val = span.as_borrowed(payload);
    match data_type {
        DataType::Boolean => parse_bool_cell(val, ctx),
        DataType::Int8 => parse_primitive_cell::<i8, 1>(
            val,
            ctx,
            i8::from_be_bytes,
            "invalid int8 value in pgoutput",
            "expected 1-byte binary int8",
            ParsedCellSpan::Int8,
        ),
        DataType::Int16 => parse_primitive_cell::<i16, 2>(
            val,
            ctx,
            i16::from_be_bytes,
            "invalid int16 value in pgoutput",
            "expected 2-byte binary int16",
            ParsedCellSpan::Int16,
        ),
        DataType::Int32 => parse_primitive_cell::<i32, 4>(
            val,
            ctx,
            i32::from_be_bytes,
            "invalid int32 value in pgoutput",
            "expected 4-byte binary int32",
            ParsedCellSpan::Int32,
        ),
        DataType::Int64 => parse_primitive_cell::<i64, 8>(
            val,
            ctx,
            i64::from_be_bytes,
            "invalid int64 value in pgoutput",
            "expected 8-byte binary int64",
            ParsedCellSpan::Int64,
        ),
        DataType::UInt8 => parse_primitive_cell::<u8, 1>(
            val,
            ctx,
            u8::from_be_bytes,
            "invalid uint8 value in pgoutput",
            "expected 1-byte binary uint8",
            ParsedCellSpan::UInt8,
        ),
        DataType::Float32 => parse_primitive_cell::<f32, 4>(
            val,
            ctx,
            f32::from_be_bytes,
            "invalid float32 value in pgoutput",
            "expected 4-byte binary float32",
            ParsedCellSpan::Float32,
        ),
        DataType::Float64 => parse_primitive_cell::<f64, 8>(
            val,
            ctx,
            f64::from_be_bytes,
            "invalid float64 value in pgoutput",
            "expected 8-byte binary float64",
            ParsedCellSpan::Float64,
        ),
        DataType::Utf8 | DataType::LargeUtf8 => match span {
            TupleColSpan::Null => Ok(ParsedCellSpan::Null),
            TupleColSpan::UnchangedToast => Err(unchanged_toast_err(ctx.table, ctx.col_name)),
            TupleColSpan::Text { start, end } | TupleColSpan::Binary { start, end } => {
                let slice = payload.get(start..end).unwrap_or(&[]);
                let _ = parse_text_str(slice, ctx.col_name, ctx.row_idx)?;
                Ok(ParsedCellSpan::Utf8 { start, end })
            }
        },
        DataType::Binary | DataType::LargeBinary => match span {
            TupleColSpan::Null => Ok(ParsedCellSpan::Null),
            TupleColSpan::UnchangedToast => Err(unchanged_toast_err(ctx.table, ctx.col_name)),
            TupleColSpan::Text { start, end } | TupleColSpan::Binary { start, end } => {
                Ok(ParsedCellSpan::Binary { start, end })
            }
        },
        DataType::Date32 => parse_primitive_cell::<i32, 4>(
            val,
            ctx,
            i32::from_be_bytes,
            "invalid date32 days value in pgoutput",
            "expected 4-byte binary date32",
            ParsedCellSpan::Date32,
        ),
        DataType::Timestamp(TimeUnit::Microsecond, _) => parse_primitive_cell::<i64, 8>(
            val,
            ctx,
            i64::from_be_bytes,
            "invalid timestamp microseconds value in pgoutput",
            "expected 8-byte binary timestamp",
            ParsedCellSpan::TimestampMicrosecond,
        ),
        other => Err(PgSourceError::UnsupportedArrowType {
            column: ctx.col_name.to_owned(),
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

fn parse_bool_cell(val: BorrowedTupleColumn<'_>, ctx: CellContext<'_>) -> PgResult<ParsedCellSpan> {
    match val {
        BorrowedTupleColumn::Null => Ok(ParsedCellSpan::Null),
        BorrowedTupleColumn::UnchangedToast => Err(unchanged_toast_err(ctx.table, ctx.col_name)),
        BorrowedTupleColumn::Text(bytes) => {
            let s = parse_text_str(bytes, ctx.col_name, ctx.row_idx)?;
            Ok(ParsedCellSpan::Boolean(matches!(s, "t" | "true" | "1")))
        }
        BorrowedTupleColumn::Binary(bytes) => {
            let [byte]: [u8; 1] = bytes
                .try_into()
                .map_err(|_| PgSourceError::MalformedField {
                    row_index: ctx.row_idx,
                    col_index: ctx.col_idx,
                    column: ctx.col_name.to_owned(),
                    offset: 0,
                    reason: "expected 1-byte binary boolean".to_owned(),
                })?;
            Ok(ParsedCellSpan::Boolean(byte != 0))
        }
    }
}

fn parse_primitive_cell<T, const N: usize>(
    val: BorrowedTupleColumn<'_>,
    ctx: CellContext<'_>,
    from_be_bytes: fn([u8; N]) -> T,
    invalid_text_reason: &str,
    invalid_binary_reason: &str,
    wrap: fn(T) -> ParsedCellSpan,
) -> PgResult<ParsedCellSpan>
where
    T: FromStr,
{
    match val {
        BorrowedTupleColumn::Null => Ok(ParsedCellSpan::Null),
        BorrowedTupleColumn::UnchangedToast => Err(unchanged_toast_err(ctx.table, ctx.col_name)),
        BorrowedTupleColumn::Text(bytes) => {
            let s = parse_text_str(bytes, ctx.col_name, ctx.row_idx)?;
            let v = s.parse::<T>().map_err(|_| PgSourceError::MalformedField {
                row_index: ctx.row_idx,
                col_index: ctx.col_idx,
                column: ctx.col_name.to_owned(),
                offset: 0,
                reason: invalid_text_reason.to_owned(),
            })?;
            Ok(wrap(v))
        }
        BorrowedTupleColumn::Binary(bytes) => {
            let arr: [u8; N] = bytes
                .try_into()
                .map_err(|_| PgSourceError::MalformedField {
                    row_index: ctx.row_idx,
                    col_index: ctx.col_idx,
                    column: ctx.col_name.to_owned(),
                    offset: 0,
                    reason: invalid_binary_reason.to_owned(),
                })?;
            Ok(wrap(from_be_bytes(arr)))
        }
    }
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
        let no_pub_err = no_pub.validate("unbak_pub").unwrap_err().to_string();
        assert!(no_pub_err.contains("unbak_pub"));
        assert!(no_pub_err.contains("CREATE PUBLICATION \"unbak_pub\" FOR TABLE ..."));

        let mixed_pub_err = no_pub.validate("MyPub").unwrap_err().to_string();
        assert!(mixed_pub_err.contains("MyPub"));
        assert!(mixed_pub_err.contains("CREATE PUBLICATION \"MyPub\" FOR TABLE ..."));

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

        // Empty binary int8 slice must fail eagerly during push_message without buffering a partial row.
        let empty_int8 = encode_pgoutput_insert(
            1,
            &[
                PgTupleColumn::Binary(vec![]),
                PgTupleColumn::Binary(vec![1]),
                PgTupleColumn::Binary(vec![1]),
            ],
        );
        let err = decoder
            .push_message(
                &PgWalMessage {
                    lsn: 0x600,
                    payload: empty_int8,
                },
                &cancel,
            )
            .await
            .expect_err("empty binary int8 must fail");
        assert!(matches!(err, PgSourceError::MalformedField { .. }));
        assert!(decoder.finish().expect("finish").is_none());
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

    fn build_column_via_wal_builders(
        table: &str,
        field: &Field,
        col_idx: usize,
        values: &[PgTupleColumn],
    ) -> PgResult<ArrayRef> {
        let mut fields = Vec::with_capacity(col_idx + 1);
        for i in 0..col_idx {
            fields.push(Field::new(format!("pad_{i}"), DataType::Int8, true));
        }
        fields.push(field.clone());
        let projected_schema = Arc::new(Schema::new(fields));
        let cdc_schema = build_wal_cdc_arrow_schema(&projected_schema, &[]);
        let mut builders = WalColumnBuilders::new(&projected_schema, &cdc_schema);
        builders.prepare_for_batch(64 * 1024);

        let col_indices: Vec<Option<usize>> = (0..=col_idx).map(Some).collect();
        let mut cells = Vec::new();
        for (row_idx, value) in values.iter().enumerate() {
            let mut payload = Vec::new();
            let mut spans = vec![TupleColSpan::Null; col_idx];
            match value {
                PgTupleColumn::Null => spans.push(TupleColSpan::Null),
                PgTupleColumn::UnchangedToast => spans.push(TupleColSpan::UnchangedToast),
                PgTupleColumn::Text(bytes) => {
                    let start = payload.len();
                    payload.extend_from_slice(bytes);
                    spans.push(TupleColSpan::Text {
                        start,
                        end: payload.len(),
                    });
                }
                PgTupleColumn::Binary(bytes) => {
                    let start = payload.len();
                    payload.extend_from_slice(bytes);
                    spans.push(TupleColSpan::Binary {
                        start,
                        end: payload.len(),
                    });
                }
            }
            validate_tuple_spans_into(
                table,
                &builders.slots,
                &col_indices,
                &payload,
                &spans,
                None,
                false,
                row_idx,
                &mut cells,
            )?;
            builders.append_parsed_row(&payload, &cells, 1, false)?;
        }

        // Finish just the target column builder (avoiding RecordBatch schema TZ strictness on
        // Timestamp(Microsecond, Some("UTC")) unit test cases).
        let slot = &mut builders.slots[col_idx];
        let arr: ArrayRef = match &mut slot.builder {
            WalColumnBuilder::Boolean(b) => Arc::new(b.finish()),
            WalColumnBuilder::Int8(b) => Arc::new(b.finish()),
            WalColumnBuilder::Int16(b) => Arc::new(b.finish()),
            WalColumnBuilder::Int32(b) => Arc::new(b.finish()),
            WalColumnBuilder::Int64(b) => Arc::new(b.finish()),
            WalColumnBuilder::UInt8(b) => Arc::new(b.finish()),
            WalColumnBuilder::Float32(b) => Arc::new(b.finish()),
            WalColumnBuilder::Float64(b) => Arc::new(b.finish()),
            WalColumnBuilder::Utf8(b) => Arc::new(b.finish()),
            WalColumnBuilder::LargeUtf8(b) => Arc::new(b.finish()),
            WalColumnBuilder::Binary(b) => Arc::new(b.finish()),
            WalColumnBuilder::LargeBinary(b) => Arc::new(b.finish()),
            WalColumnBuilder::Date32(b) => Arc::new(b.finish()),
            WalColumnBuilder::TimestampMicrosecond(b) => Arc::new(b.finish()),
            WalColumnBuilder::Unsupported { arrow_type } => {
                return Err(PgSourceError::UnsupportedArrowType {
                    column: slot.name.clone(),
                    arrow_type: arrow_type.clone(),
                });
            }
        };
        Ok(arr)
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
        T: arrow_array::types::ArrowPrimitiveType,
        T::Native: PartialEq + fmt::Debug,
    {
        use arrow_array::PrimitiveArray;

        let field = Field::new(case.col_name, case.data_type.clone(), true);
        let rows = vec![
            PgTupleColumn::Text(case.text_val.to_vec()),
            PgTupleColumn::Binary(case.bin_val.clone()),
            PgTupleColumn::Null,
        ];
        let arr = build_column_via_wal_builders("public.metrics", &field, 1, &rows)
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

        let toast_rows = vec![PgTupleColumn::UnchangedToast];
        let err = build_column_via_wal_builders("public.metrics", &field, 1, &toast_rows)
            .expect_err("UnchangedToast must fail");
        assert_unchanged_toast(err, "public.metrics", case.col_name);

        let invalid_text_rows = vec![
            PgTupleColumn::Null,
            PgTupleColumn::Text(b"not-a-number".to_vec()),
        ];
        let err = build_column_via_wal_builders("public.metrics", &field, 1, &invalid_text_rows)
            .expect_err("invalid text must fail");
        assert_malformed_field(err, 1, 1, case.col_name, case.expected_text_reason);

        let invalid_utf8_rows = vec![PgTupleColumn::Null, PgTupleColumn::Text(vec![0xff, 0xfe])];
        let err = build_column_via_wal_builders("public.metrics", &field, 1, &invalid_utf8_rows)
            .expect_err("invalid utf-8 text must fail");
        assert_malformed_field(
            err,
            1,
            0,
            case.col_name,
            "invalid UTF-8 in pgoutput text value",
        );

        let bad_bin_rows = vec![
            PgTupleColumn::Null,
            PgTupleColumn::Binary(case.bad_bin.clone()),
        ];
        let err = build_column_via_wal_builders("public.metrics", &field, 1, &bad_bin_rows)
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

    fn verify_utf8<O: arrow_array::OffsetSizeTrait>(data_type: &DataType, col_name: &str) {
        use arrow_array::GenericStringArray;

        let field = Field::new(col_name, data_type.clone(), true);
        let rows = vec![
            PgTupleColumn::Text(b"alpha".to_vec()),
            PgTupleColumn::Binary(b"beta".to_vec()),
            PgTupleColumn::Null,
        ];
        let arr = build_column_via_wal_builders("public.docs", &field, 1, &rows)
            .expect("valid utf8 rows");
        assert_eq!(arr.data_type(), data_type);
        let typed = arr
            .as_any()
            .downcast_ref::<GenericStringArray<O>>()
            .expect("matching string array");
        assert_eq!(typed.len(), 3);
        assert_eq!(typed.value(0), "alpha");
        assert_eq!(typed.value(1), "beta");
        assert!(typed.is_null(2));

        let toast_rows = vec![PgTupleColumn::UnchangedToast];
        let err = build_column_via_wal_builders("public.docs", &field, 1, &toast_rows)
            .expect_err("UnchangedToast must fail");
        assert_unchanged_toast(err, "public.docs", col_name);

        let bad_text_rows = vec![PgTupleColumn::Null, PgTupleColumn::Text(vec![0xff, 0xfe])];
        let err = build_column_via_wal_builders("public.docs", &field, 1, &bad_text_rows)
            .expect_err("invalid utf-8 text must fail");
        assert_malformed_field(err, 1, 0, col_name, "invalid UTF-8 in pgoutput text value");

        let bad_bin_rows = vec![PgTupleColumn::Null, PgTupleColumn::Binary(vec![0x80, 0x81])];
        let err = build_column_via_wal_builders("public.docs", &field, 1, &bad_bin_rows)
            .expect_err("invalid utf-8 binary must fail");
        assert_malformed_field(err, 1, 0, col_name, "invalid UTF-8 in pgoutput text value");
    }

    fn verify_binary<O: arrow_array::OffsetSizeTrait>(data_type: &DataType, col_name: &str) {
        use arrow_array::GenericBinaryArray;

        let field = Field::new(col_name, data_type.clone(), true);
        let rows = vec![
            PgTupleColumn::Text(b"raw-text".to_vec()),
            PgTupleColumn::Binary(vec![0x00, 0xff, 0xfe]),
            PgTupleColumn::Null,
        ];
        let arr = build_column_via_wal_builders("public.docs", &field, 1, &rows)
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

        let toast_rows = vec![PgTupleColumn::UnchangedToast];
        let err = build_column_via_wal_builders("public.docs", &field, 1, &toast_rows)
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

    #[expect(clippy::too_many_lines)]
    #[tokio::test]
    async fn untracked_relations_skip_tuple_allocations_and_preserve_wire_limits() {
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
            Arc::clone(&budget),
        );

        let cols = orders_relation_cols();
        // Register an untracked sibling table (OID 20001).
        let rel_untracked = encode_pgoutput_relation(20001, "public", "audit_log", b'd', &cols);
        decoder
            .push_message(
                &PgWalMessage {
                    lsn: 0x100,
                    payload: rel_untracked,
                },
                &cancel,
            )
            .await
            .expect("untracked relation");

        let large_tuple = vec![
            PgTupleColumn::Text(b"999".to_vec()),
            PgTupleColumn::Text(vec![b'x'; 4096]),
        ];
        for payload in [
            encode_pgoutput_insert(20001, &large_tuple),
            encode_pgoutput_update(20001, Some(&large_tuple), &large_tuple),
            encode_pgoutput_update(20001, None, &large_tuple),
            encode_pgoutput_delete(20001, true, &large_tuple),
            encode_pgoutput_insert(99999, &large_tuple),
        ] {
            let batches = decoder
                .push_message(
                    &PgWalMessage {
                        lsn: 0x200,
                        payload,
                    },
                    &cancel,
                )
                .await
                .expect("untracked message ignored");
            assert_eq!(batches.len(), 0);
        }

        // Untracked messages must never touch tuple scratch, parsed scratch, builders, or budget.
        assert_eq!(decoder.tuple_scratch.capacity(), 0);
        assert_eq!(decoder.old_tuple_scratch.capacity(), 0);
        assert_eq!(decoder.parsed_row_scratch.capacity(), 0);
        assert_eq!(decoder.old_parsed_row_scratch.capacity(), 0);
        assert_eq!(decoder.builders.row_count(), 0);
        assert!(decoder.held_permit.is_none());
        assert_eq!(budget.stats().in_use, 0);
        assert_eq!(budget.stats().peak_in_use, 0);

        // Wire validation limits must still be enforced on untracked relations:
        // 1. Exceeding MAX_WAL_COLUMNS in TupleData.
        let mut too_many_cols = Vec::new();
        too_many_cols.push(b'I');
        too_many_cols.extend_from_slice(&20001_u32.to_be_bytes());
        too_many_cols.push(b'N');
        let over_cols = u16::try_from(MAX_WAL_COLUMNS + 1).expect("u16");
        too_many_cols.extend_from_slice(&over_cols.to_be_bytes());
        let err = decoder
            .push_message(
                &PgWalMessage {
                    lsn: 0x300,
                    payload: too_many_cols,
                },
                &cancel,
            )
            .await
            .expect_err("untracked tuple exceeding MAX_WAL_COLUMNS must fail");
        assert!(matches!(err, PgSourceError::LimitExceeded { .. }));

        // 2. Exceeding MAX_FIELD_BYTES in TupleData.
        let mut oversized_field = Vec::new();
        oversized_field.push(b'I');
        oversized_field.extend_from_slice(&20001_u32.to_be_bytes());
        oversized_field.push(b'N');
        oversized_field.extend_from_slice(&1_u16.to_be_bytes());
        oversized_field.push(b't');
        let over_field = u32::try_from(MAX_FIELD_BYTES + 1).expect("u32");
        oversized_field.extend_from_slice(&over_field.to_be_bytes());
        let err = decoder
            .push_message(
                &PgWalMessage {
                    lsn: 0x310,
                    payload: oversized_field,
                },
                &cancel,
            )
            .await
            .expect_err("untracked field exceeding MAX_FIELD_BYTES must fail");
        assert!(matches!(err, PgSourceError::LimitExceeded { .. }));

        // 3. Truncated tuple payload on untracked relation.
        let mut truncated = Vec::new();
        truncated.push(b'D');
        truncated.extend_from_slice(&20001_u32.to_be_bytes());
        truncated.push(b'K');
        truncated.extend_from_slice(&1_u16.to_be_bytes());
        truncated.push(b't');
        truncated.extend_from_slice(&100_u32.to_be_bytes());
        truncated.extend_from_slice(b"short");
        let err = decoder
            .push_message(
                &PgWalMessage {
                    lsn: 0x320,
                    payload: truncated,
                },
                &cancel,
            )
            .await
            .expect_err("truncated untracked tuple must fail");
        assert!(matches!(err, PgSourceError::UnexpectedEof { .. }));
    }

    #[expect(clippy::too_many_lines)]
    #[tokio::test]
    async fn failed_rows_leave_no_partial_values_in_subsequent_batches() {
        use arrow_array::Int32Array;

        let cancel = CancellationToken::new();
        let base_schema = Arc::new(Schema::new(vec![
            Field::new("order_id", DataType::Int64, false),
            Field::new("status", DataType::Utf8, true),
            Field::new("qty", DataType::Int32, true),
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
                    name: "status".to_owned(),
                    type_oid: 25,
                    type_modifier: -1,
                },
                PgOutputColumn {
                    flags: 0,
                    name: "qty".to_owned(),
                    type_oid: 23,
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

        // Valid row 1.
        decoder
            .push_message(
                &PgWalMessage {
                    lsn: 0x200,
                    payload: encode_pgoutput_insert(
                        16384,
                        &[
                            PgTupleColumn::Text(b"1".to_vec()),
                            PgTupleColumn::Text(b"open".to_vec()),
                            PgTupleColumn::Text(b"10".to_vec()),
                        ],
                    ),
                },
                &cancel,
            )
            .await
            .expect("row 1");

        // Failing row A: valid col 0 & col 1, invalid int32 on col 2.
        let err = decoder
            .push_message(
                &PgWalMessage {
                    lsn: 0x210,
                    payload: encode_pgoutput_insert(
                        16384,
                        &[
                            PgTupleColumn::Text(b"2".to_vec()),
                            PgTupleColumn::Text(b"corrupt".to_vec()),
                            PgTupleColumn::Text(b"not-an-int".to_vec()),
                        ],
                    ),
                },
                &cancel,
            )
            .await
            .expect_err("invalid int32 must fail");
        assert!(matches!(err, PgSourceError::MalformedField { .. }));

        // Failing row B: invalid UTF-8 on col 1.
        let err = decoder
            .push_message(
                &PgWalMessage {
                    lsn: 0x220,
                    payload: encode_pgoutput_insert(
                        16384,
                        &[
                            PgTupleColumn::Text(b"3".to_vec()),
                            PgTupleColumn::Text(vec![0xff, 0xfe]),
                            PgTupleColumn::Text(b"5".to_vec()),
                        ],
                    ),
                },
                &cancel,
            )
            .await
            .expect_err("invalid utf8 must fail");
        assert!(matches!(err, PgSourceError::MalformedField { .. }));

        // Failing row C: UnchangedToast on col 1 without old_tuple.
        let err = decoder
            .push_message(
                &PgWalMessage {
                    lsn: 0x230,
                    payload: encode_pgoutput_update(
                        16384,
                        None,
                        &[
                            PgTupleColumn::Text(b"4".to_vec()),
                            PgTupleColumn::UnchangedToast,
                            PgTupleColumn::Text(b"7".to_vec()),
                        ],
                    ),
                },
                &cancel,
            )
            .await
            .expect_err("unchanged toast must fail");
        assert!(matches!(err, PgSourceError::UnchangedToastColumn { .. }));

        // Failing row D: PK-changing UPDATE where old_tuple is valid but new_tuple fails col 2.
        // Neither the delete tombstone nor the upsert may be committed.
        let err = decoder
            .push_message(
                &PgWalMessage {
                    lsn: 0x240,
                    payload: encode_pgoutput_update(
                        16384,
                        Some(&[
                            PgTupleColumn::Text(b"1".to_vec()),
                            PgTupleColumn::Text(b"open".to_vec()),
                            PgTupleColumn::Text(b"10".to_vec()),
                        ]),
                        &[
                            PgTupleColumn::Text(b"99".to_vec()),
                            PgTupleColumn::Text(b"bad-pk-update".to_vec()),
                            PgTupleColumn::Text(b"NaN".to_vec()),
                        ],
                    ),
                },
                &cancel,
            )
            .await
            .expect_err("pk update with invalid new_tuple must fail");
        assert!(matches!(err, PgSourceError::MalformedField { .. }));

        // Valid row 2 after all failures.
        decoder
            .push_message(
                &PgWalMessage {
                    lsn: 0x300,
                    payload: encode_pgoutput_insert(
                        16384,
                        &[
                            PgTupleColumn::Text(b"5".to_vec()),
                            PgTupleColumn::Text(b"closed".to_vec()),
                            PgTupleColumn::Text(b"20".to_vec()),
                        ],
                    ),
                },
                &cancel,
            )
            .await
            .expect("row 2");

        let (batch, max_lsn) = decoder.finish().expect("finish").expect("batch");
        assert_eq!(max_lsn, 0x300);
        assert_eq!(batch.num_rows(), 2);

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
        let qtys = batch
            .column(2)
            .as_any()
            .downcast_ref::<Int32Array>()
            .expect("qty");
        let versions = batch
            .column(3)
            .as_any()
            .downcast_ref::<Int64Array>()
            .expect("_version");
        let deleted = batch
            .column(4)
            .as_any()
            .downcast_ref::<BooleanArray>()
            .expect("_is_deleted");

        assert_eq!(
            (ids.value(0), statuses.value(0), qtys.value(0)),
            (1, "open", 10)
        );
        assert_eq!((versions.value(0), deleted.value(0)), (0x200, false));
        assert_eq!(
            (ids.value(1), statuses.value(1), qtys.value(1)),
            (5, "closed", 20)
        );
        assert_eq!((versions.value(1), deleted.value(1)), (0x300, false));
    }

    #[tokio::test]
    async fn coalesced_budget_permit_reserves_once_per_batch_and_enforces_capacity() {
        let cancel = CancellationToken::new();
        let base_schema = Arc::new(Schema::new(vec![
            Field::new("order_id", DataType::Int64, false),
            Field::new("status", DataType::Utf8, true),
        ]));
        let budget = Arc::new(ByteBudget::new(64 * 1024).expect("budget"));
        let target_batch_bytes = 4 * 1024;
        let mut decoder = WalCdcBatchDecoder::new(
            TableId::new("public", "orders"),
            &base_schema,
            &["order_id".to_owned()],
            target_batch_bytes,
            Arc::clone(&budget),
        );

        let rel =
            encode_pgoutput_relation(16384, "public", "orders", b'd', &orders_relation_cols());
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

        // Push 20 rows into a single batch; the decoder should reserve one batch-sized permit
        // on row 1 and reuse it with zero additional semaphore waits or rejections.
        for i in 0_u64..20 {
            let payload = encode_pgoutput_insert(
                16384,
                &[
                    PgTupleColumn::Text(i.to_string().into_bytes()),
                    PgTupleColumn::Text(b"active".to_vec()),
                ],
            );
            let flushed = decoder
                .push_message(
                    &PgWalMessage {
                        lsn: 0x200 + i,
                        payload,
                    },
                    &cancel,
                )
                .await
                .expect("insert");
            assert_eq!(flushed.len(), 0);
            assert_eq!(
                decoder.held_permit.as_ref().map(BudgetPermit::bytes),
                Some(target_batch_bytes)
            );
            assert_eq!(budget.stats().in_use, target_batch_bytes);
        }

        assert_eq!(budget.stats().waits, 0);
        assert_eq!(budget.stats().rejections, 0);
        assert!(budget.stats().peak_in_use <= budget.capacity());

        // Oversized single row (> budget.capacity()) fails immediately with BudgetExceeded
        // without corrupting already-buffered rows.
        let huge_payload = encode_pgoutput_insert(
            16384,
            &[
                PgTupleColumn::Text(b"999".to_vec()),
                PgTupleColumn::Text(vec![b'z'; 70 * 1024]),
            ],
        );
        let err = decoder
            .push_message(
                &PgWalMessage {
                    lsn: 0x500,
                    payload: huge_payload,
                },
                &cancel,
            )
            .await
            .expect_err("oversized row must exceed budget");
        assert!(matches!(
            err,
            PgSourceError::Core(unbak_core::Error::BudgetExceeded { .. })
        ));

        let (batch, max_lsn) = decoder.finish().expect("finish").expect("batch");
        assert_eq!(batch.num_rows(), 20);
        assert_eq!(max_lsn, 0x200 + 19);
        assert!(decoder.held_permit.is_none());
        assert_eq!(budget.stats().in_use, 0);
        assert!(budget.stats().peak_in_use <= budget.capacity());
    }
}
