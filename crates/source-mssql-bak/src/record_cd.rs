//! Clean-room SQL Server `ROW` data-compression (`CD` — Column Descriptor) record parser and
//! compressed wire-value decoders.
//!
//! Reference: Microsoft SQL Server Documentation (*Row Compression Implementation*, *Data
//! Compression*) and clean-room specification in `docs/formats/mssql-row-compression.md`.
//!
//! # Invariants
//! - Zero-copy parsing with lazy per-column slicing for mandatory projection pushdown (ADR 0006).
//! - Checked arithmetic and `.get(a..b)` bounds checks on every offset and length read from input.
//! - Zero raw row values embedded in error messages or logs.

use crate::error::{BakError, BakResult};
use crate::record::VarColumnSlice;
use crate::values::{
    decode_cp1252_into, decode_date, decode_datetime_us, decode_datetime2_ns, decode_datetime2_us,
    decode_smalldatetime_us, decode_time_ns, decode_uniqueidentifier, decode_utf16le_into,
};

/// Mask selecting the 3-bit CD record format tag in header byte 0.
pub const CD_TAG_MASK: u8 = 0x07;

/// Format tag identifying a SQL Server `ROW`-compressed (`CD`) data record (`0x05`).
pub const CD_TAG_PRIMARY: u8 = 0x05;

/// CD header bit 3 (`0x08`): indicates a Long Data Region follows the Short Data Region.
pub const CD_FLAG_HAS_LONG_DATA: u8 = 0x08;

/// CD header bit 4 (`0x10`): indicates a 14-byte versioning tag is present at record end.
pub const CD_FLAG_VERSIONING: u8 = 0x10;

/// CD header bit 5 (`0x20`): indicates a forwarded heap record.
pub const CD_FLAG_FORWARDED: u8 = 0x20;

/// CD header bit 6 (`0x40`): indicates a ghost (logically deleted) CD record.
pub const CD_FLAG_GHOST: u8 = 0x40;

/// Hard upper bound on columns allowed inside a single CD record (loop cap).
pub const MAX_CD_COLUMNS: usize = 4096;

/// Bit 15 of a long-column offset entry flags a complex (row-overflow / LOB) payload.
const LONG_OFFSET_COMPLEX_FLAG: u16 = 0x8000;

/// Mask extracting the 15-bit byte offset from a long-column offset entry.
const LONG_OFFSET_MASK: u16 = 0x7fff;

/// 4-bit Column Descriptor (`CD`) entry decoded from the CD nibble array.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CdDescriptor {
    /// `0x0`: SQL `NULL` (0 bytes in short/long regions).
    Null,
    /// `0x1`: 0-byte value (`0` for numerics, `false` for `bit`, empty string/binary).
    ShortZero,
    /// `0x2..=0x9`: Short inline payload of `1..=8` bytes (for `bit`, `0x2` encodes `true` in 0 bytes).
    ShortLen(u8),
    /// `0xA`: Value resides in the Long Data Region (length `> 8` bytes or complex pointer).
    Long,
    /// `0xB`: Page-dictionary symbol reference (used by `PAGE` compression; reserved for P3).
    PageSymbol,
}

impl CdDescriptor {
    /// Decode a 4-bit CD nibble (`0x0..=0xF`).
    fn from_nibble(nibble: u8, file_id: i16, page_id: i32, slot: u16) -> BakResult<Self> {
        match nibble & 0x0f {
            0x0 => Ok(Self::Null),
            0x1 => Ok(Self::ShortZero),
            n @ 0x2..=0x9 => Ok(Self::ShortLen(n - 1)),
            0xa => Ok(Self::Long),
            0xb => Ok(Self::PageSymbol),
            _ => Err(BakError::InvalidRecord {
                file_id,
                page_id,
                slot,
                detail: "unrecognized 4-bit CD column descriptor nibble",
            }),
        }
    }

    /// Number of bytes consumed in the Short Data Region by this descriptor.
    #[inline]
    fn short_byte_len(self, is_bit: bool, allow_page_symbols: bool) -> BakResult<usize> {
        match self {
            Self::Null | Self::ShortZero | Self::Long => Ok(0),
            Self::ShortLen(_) if is_bit => Ok(0),
            Self::ShortLen(len) => Ok(usize::from(len)),
            Self::PageSymbol if allow_page_symbols => Ok(0),
            Self::PageSymbol => Err(BakError::UnsupportedFeature {
                detail: "PAGE compression dictionary symbols (CD 0xB) require PAGE CI context",
            }),
        }
    }
}

/// Lazily sliced column payload from a [`ParsedCdRecord`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CdColumnValue<'a> {
    /// Column is SQL `NULL`.
    Null,
    /// Column has a 0-byte short descriptor (`0` / empty / `bit = false`).
    ZeroOrEmpty,
    /// `bit` column decoded directly from its 4-bit CD nibble (`0x1` = `false`, `0x2` = `true`).
    Bit(bool),
    /// Short inline payload (`1..=8` bytes) from the Short Data Region.
    Short(&'a [u8]),
    /// Long payload (`> 8` bytes or complex row-overflow/LOB pointer) from the Long Data Region.
    Long(VarColumnSlice<'a>),
    /// `PAGE`-compression symbol token (`0xB`) referencing the page's CI Anchor / Dictionary.
    PageSymbol(&'a [u8]),
}

/// Returns `true` if `record_bytes` begins with the SQL Server `ROW`-compression (`CD`) format
/// tag (`(byte0 & 0x07) == 0x05`).
///
/// Uncompressed SQL Server records always have bit 0 equal to `0`, so this check never collides
/// with uncompressed `Primary`, `Forwarded`, `ForwardingStub`, `Index`, `BlobFragment`, or
/// `Ghost` records.
#[must_use]
#[inline]
pub fn is_cd_record(record_bytes: &[u8]) -> bool {
    record_bytes
        .first()
        .is_some_and(|&b| (b & CD_TAG_MASK) == CD_TAG_PRIMARY)
}

/// Reusable scratch buffer for zero-allocation `ROW`-compressed (`CD`) record parsing.
///
/// Owns the precomputed per-column short-region byte offsets / long-column indices so repeated
/// calls to [`parse_cd_record_into`] and [`parse_cd_record_page_into`] reuse existing heap
/// capacity without allocating a new `Vec<u16>` per row.
#[derive(Debug, Default, Clone)]
pub struct CdRecordScratch {
    col_offsets: Vec<u16>,
}

impl CdRecordScratch {
    /// Create an empty scratch buffer with zero initial heap allocation.
    #[must_use]
    pub const fn new() -> Self {
        Self {
            col_offsets: Vec::new(),
        }
    }

    /// Create a scratch buffer pre-sized for `capacity` column offset entries.
    #[must_use]
    pub fn with_capacity(capacity: usize) -> Self {
        Self {
            col_offsets: Vec::with_capacity(capacity),
        }
    }

    /// Clear logical entries while retaining allocated heap capacity.
    #[inline]
    pub fn clear(&mut self) {
        self.col_offsets.clear();
    }

    /// Allocated capacity of the internal column-offset buffer.
    #[must_use]
    #[inline]
    pub fn capacity(&self) -> usize {
        self.col_offsets.capacity()
    }

    /// Borrow the currently populated column-offset entries.
    #[must_use]
    #[inline]
    pub fn col_offsets(&self) -> &[u16] {
        &self.col_offsets
    }
}

/// Borrowed zero-copy parsed representation of a single SQL Server `ROW`-compressed (`CD`) record.
///
/// Structural boundaries (header, column count, CD nibble array, short data region, and optional
/// long data offset array) are validated during [`parse_cd_record_into`] or
/// [`parse_cd_record_page_into`], with precomputed column offsets stored in a caller-owned
/// [`CdRecordScratch`]. Individual projected columns are sliced lazily via [`Self::column_value`].
#[derive(Debug, Clone, Copy)]
pub struct ParsedCdRecordRef<'a, 's> {
    bytes: &'a [u8],
    bit_columns: &'a [bool],
    file_id: i16,
    page_id: i32,
    slot: u16,
    header: u8,
    num_columns: u16,
    cd_array: &'a [u8],
    col_offsets: &'s [u16],
    short_data_end: usize,
    long_col_count: u16,
    long_offsets_bytes: &'a [u8],
    long_data_start: usize,
    allow_page_symbols: bool,
}

/// Owned-offset parsed representation of a single SQL Server `ROW`-compressed (`CD`) record.
///
/// Structural boundaries (header, column count, CD nibble array, short data region, and optional
/// long data offset array) are validated once during [`parse_cd_record`]; individual projected
/// columns are sliced lazily via [`Self::column_value`].
///
/// For hot loops, prefer [`parse_cd_record_into`] / [`parse_cd_record_page_into`] with a reusable
/// [`CdRecordScratch`] to avoid per-row `Vec<u16>` allocations.
#[derive(Debug, Clone)]
pub struct ParsedCdRecord<'a> {
    bytes: &'a [u8],
    bit_columns: &'a [bool],
    file_id: i16,
    page_id: i32,
    slot: u16,
    header: u8,
    num_columns: u16,
    cd_array: &'a [u8],
    col_offsets: Vec<u16>,
    short_data_end: usize,
    long_col_count: u16,
    long_offsets_bytes: &'a [u8],
    long_data_start: usize,
    allow_page_symbols: bool,
}

/// Internal parsed metadata independent of whether `col_offsets` is owned or borrowed.
struct ParsedCdMeta<'a> {
    bytes: &'a [u8],
    bit_columns: &'a [bool],
    file_id: i16,
    page_id: i32,
    slot: u16,
    header: u8,
    num_columns: u16,
    cd_array: &'a [u8],
    short_data_end: usize,
    long_col_count: u16,
    long_offsets_bytes: &'a [u8],
    long_data_start: usize,
    allow_page_symbols: bool,
}

impl<'a> ParsedCdMeta<'a> {
    #[inline]
    fn with_borrowed_offsets<'s>(self, col_offsets: &'s [u16]) -> ParsedCdRecordRef<'a, 's> {
        ParsedCdRecordRef {
            bytes: self.bytes,
            bit_columns: self.bit_columns,
            file_id: self.file_id,
            page_id: self.page_id,
            slot: self.slot,
            header: self.header,
            num_columns: self.num_columns,
            cd_array: self.cd_array,
            col_offsets,
            short_data_end: self.short_data_end,
            long_col_count: self.long_col_count,
            long_offsets_bytes: self.long_offsets_bytes,
            long_data_start: self.long_data_start,
            allow_page_symbols: self.allow_page_symbols,
        }
    }

    #[inline]
    fn with_owned_offsets(self, col_offsets: Vec<u16>) -> ParsedCdRecord<'a> {
        ParsedCdRecord {
            bytes: self.bytes,
            bit_columns: self.bit_columns,
            file_id: self.file_id,
            page_id: self.page_id,
            slot: self.slot,
            header: self.header,
            num_columns: self.num_columns,
            cd_array: self.cd_array,
            col_offsets,
            short_data_end: self.short_data_end,
            long_col_count: self.long_col_count,
            long_offsets_bytes: self.long_offsets_bytes,
            long_data_start: self.long_data_start,
            allow_page_symbols: self.allow_page_symbols,
        }
    }
}

/// Parse a SQL Server `ROW`-compressed (`CD`) record from `record_bytes` with full-record
/// validation, allocating an owned offset table.
///
/// `bit_columns` indicates which 0-based CD column ordinals have SQL type `bit` (since `bit`
/// columns store `true` in the CD nibble `0x2` using 0 payload bytes in the Short Data Region).
/// Any column ordinal `>= bit_columns.len()` is treated as non-`bit`.
///
/// For hot loops, prefer [`parse_cd_record_into`] with a reusable [`CdRecordScratch`].
///
/// # Errors
/// Returns [`BakError::InvalidRecord`] if the CD header, column count, CD nibble array, short
/// data region, or long offset array are truncated or malformed, or
/// [`BakError::UnsupportedFeature`] if a `PAGE`-compression dictionary symbol (`0xB`) is present
/// without using [`parse_cd_record_page`].
pub fn parse_cd_record<'a>(
    record_bytes: &'a [u8],
    bit_columns: &'a [bool],
    file_id: i16,
    page_id: i32,
    slot: u16,
) -> BakResult<ParsedCdRecord<'a>> {
    let mut scratch = CdRecordScratch::new();
    let meta = parse_cd_record_into_scratch(
        record_bytes,
        bit_columns,
        file_id,
        page_id,
        slot,
        false,
        None,
        &mut scratch,
    )?;
    Ok(meta.with_owned_offsets(scratch.col_offsets))
}

/// Parse a SQL Server `PAGE`-compressed `CD` record that may contain `0xB` (`PageSymbol`)
/// references resolved against a [`crate::page_compression::PageCompressionInfo`] structure,
/// with full-record validation and an owned offset table.
///
/// For hot loops, prefer [`parse_cd_record_page_into`] with a reusable [`CdRecordScratch`].
///
/// # Errors
/// Returns [`BakError::InvalidRecord`] if the CD header, column count, CD nibble array, short
/// data region, or long/symbol offset array are truncated or malformed.
pub fn parse_cd_record_page<'a>(
    record_bytes: &'a [u8],
    bit_columns: &'a [bool],
    file_id: i16,
    page_id: i32,
    slot: u16,
) -> BakResult<ParsedCdRecord<'a>> {
    let mut scratch = CdRecordScratch::new();
    let meta = parse_cd_record_into_scratch(
        record_bytes,
        bit_columns,
        file_id,
        page_id,
        slot,
        true,
        None,
        &mut scratch,
    )?;
    Ok(meta.with_owned_offsets(scratch.col_offsets))
}

/// Parse a SQL Server `ROW`-compressed (`CD`) record into a caller-owned [`CdRecordScratch`],
/// optionally stopping nibble decoding at `max_col_idx`.
///
/// When `max_col_idx` is `Some(max_idx)`:
/// - Only columns `0..=(max_idx.min(num_columns - 1))` are written into `scratch`.
/// - If `CD_FLAG_HAS_LONG_DATA` is clear or no column up to `max_idx` is [`CdDescriptor::Long`],
///   nibble decoding stops immediately after `max_idx` and **unprojected trailing nibbles are not
///   validated** (unlike unbounded [`parse_cd_record`], which always validates the full record).
/// - If `CD_FLAG_HAS_LONG_DATA` is set and at least one column up to `max_idx` is
///   [`CdDescriptor::Long`], trailing nibbles are scanned only to advance `short_offset` and
///   `expected_long_cols` so `short_data_end` and the Long Data Region stay exact without writing
///   trailing entries to `scratch`.
///
/// # Errors
/// Returns [`BakError::InvalidRecord`] if the CD header, column count, CD nibble array, scanned
/// descriptors, short data region, or required long offset array are truncated or malformed, or
/// [`BakError::UnsupportedFeature`] if a `PAGE`-compression dictionary symbol (`0xB`) is
/// encountered in the scanned portion without using [`parse_cd_record_page_into`].
pub fn parse_cd_record_into<'a, 's>(
    record_bytes: &'a [u8],
    bit_columns: &'a [bool],
    file_id: i16,
    page_id: i32,
    slot: u16,
    max_col_idx: Option<usize>,
    scratch: &'s mut CdRecordScratch,
) -> BakResult<ParsedCdRecordRef<'a, 's>> {
    let meta = parse_cd_record_into_scratch(
        record_bytes,
        bit_columns,
        file_id,
        page_id,
        slot,
        false,
        max_col_idx,
        scratch,
    )?;
    Ok(meta.with_borrowed_offsets(&scratch.col_offsets))
}

/// Parse a SQL Server `PAGE`-compressed `CD` record into a caller-owned [`CdRecordScratch`],
/// optionally stopping nibble decoding at `max_col_idx`.
///
/// Semantics for `max_col_idx` match [`parse_cd_record_into`], treating both
/// [`CdDescriptor::Long`] (`0xA`) and [`CdDescriptor::PageSymbol`] (`0xB`) as Long Data Region
/// entries:
/// - When `CD_FLAG_HAS_LONG_DATA` is clear or no column up to `max_idx` is `Long` or `PageSymbol`,
///   nibble decoding stops immediately after `max_idx` and **unprojected trailing nibbles are not
///   validated** (unlike unbounded [`parse_cd_record_page`]).
/// - When `CD_FLAG_HAS_LONG_DATA` is set and a column up to `max_idx` is `Long` or `PageSymbol`,
///   remaining nibbles are scanned only to locate `short_data_end` and validate the Long Data
///   Region without writing trailing `col_offsets` entries.
///
/// # Errors
/// Returns [`BakError::InvalidRecord`] if the CD header, column count, CD nibble array, scanned
/// descriptors, short data region, or required long/symbol offset array are truncated or malformed.
pub fn parse_cd_record_page_into<'a, 's>(
    record_bytes: &'a [u8],
    bit_columns: &'a [bool],
    file_id: i16,
    page_id: i32,
    slot: u16,
    max_col_idx: Option<usize>,
    scratch: &'s mut CdRecordScratch,
) -> BakResult<ParsedCdRecordRef<'a, 's>> {
    let meta = parse_cd_record_into_scratch(
        record_bytes,
        bit_columns,
        file_id,
        page_id,
        slot,
        true,
        max_col_idx,
        scratch,
    )?;
    Ok(meta.with_borrowed_offsets(&scratch.col_offsets))
}

#[allow(clippy::too_many_arguments, clippy::too_many_lines)]
fn parse_cd_record_into_scratch<'a>(
    record_bytes: &'a [u8],
    bit_columns: &'a [bool],
    file_id: i16,
    page_id: i32,
    slot: u16,
    allow_page_symbols: bool,
    max_col_idx: Option<usize>,
    scratch: &mut CdRecordScratch,
) -> BakResult<ParsedCdMeta<'a>> {
    let header = *record_bytes.first().ok_or(BakError::InvalidRecord {
        file_id,
        page_id,
        slot,
        detail: "empty CD record slice",
    })?;

    if (header & CD_TAG_MASK) != CD_TAG_PRIMARY {
        return Err(BakError::InvalidRecord {
            file_id,
            page_id,
            slot,
            detail: "record does not carry CD format tag 0x05",
        });
    }

    // Read 1-byte or 2-byte column count starting at offset 1.
    let count_b0 = *record_bytes.get(1).ok_or(BakError::InvalidRecord {
        file_id,
        page_id,
        slot,
        detail: "CD record truncated before column count",
    })?;

    let (num_columns, cd_start) = if (count_b0 & 0x80) == 0 {
        (u16::from(count_b0), 2usize)
    } else {
        let count_b1 = *record_bytes.get(2).ok_or(BakError::InvalidRecord {
            file_id,
            page_id,
            slot,
            detail: "CD record truncated in 2-byte column count",
        })?;
        let combined = (u16::from(count_b0 & 0x7f) << 8) | u16::from(count_b1);
        (combined, 3usize)
    };

    let num_cols_usize = usize::from(num_columns);
    if num_cols_usize > MAX_CD_COLUMNS {
        return Err(BakError::InvalidRecord {
            file_id,
            page_id,
            slot,
            detail: "CD record column count exceeds maximum supported cap",
        });
    }

    // Validate 4-bit CD nibble array (2 columns per byte).
    let cd_array_len = num_cols_usize.div_ceil(2);
    let short_data_start = cd_start
        .checked_add(cd_array_len)
        .ok_or(BakError::Overflow {
            context: "cd_array_end",
        })?;
    let cd_array = record_bytes
        .get(cd_start..short_data_start)
        .ok_or(BakError::InvalidRecord {
            file_id,
            page_id,
            slot,
            detail: "CD nibble array truncated",
        })?;

    // Phase 1: precompute per-column short offsets / long indices for columns up to `scan_limit`.
    let scan_limit = match max_col_idx {
        Some(max_idx) => max_idx.saturating_add(1).min(num_cols_usize),
        None => num_cols_usize,
    };
    scratch.col_offsets.clear();
    if scratch.col_offsets.capacity() < scan_limit {
        scratch.col_offsets.reserve(scan_limit);
    }

    let mut short_offset = short_data_start;
    let mut expected_long_cols = 0usize;

    for col_idx in 0..scan_limit {
        let nibble = read_cd_nibble(cd_array, col_idx);
        let desc = CdDescriptor::from_nibble(nibble, file_id, page_id, slot)?;
        let is_bit = bit_columns.get(col_idx).copied().unwrap_or(false);
        if desc == CdDescriptor::Long || (allow_page_symbols && desc == CdDescriptor::PageSymbol) {
            let long_idx = u16::try_from(expected_long_cols).map_err(|_| BakError::Overflow {
                context: "cd_long_col_idx",
            })?;
            scratch.col_offsets.push(long_idx);
            expected_long_cols += 1;
        } else {
            let step = desc.short_byte_len(is_bit, allow_page_symbols)?;
            if step > 0 {
                let offset = u16::try_from(short_offset).map_err(|_| BakError::Overflow {
                    context: "cd_short_offset",
                })?;
                scratch.col_offsets.push(offset);
                short_offset = short_offset.checked_add(step).ok_or(BakError::Overflow {
                    context: "cd_short_region_end",
                })?;
            } else {
                scratch.col_offsets.push(0);
            }
        }
    }

    let has_long_flag = (header & CD_FLAG_HAS_LONG_DATA) != 0;
    let bounded_early_stop =
        scan_limit < num_cols_usize && (!has_long_flag || expected_long_cols == 0);

    // Phase 2: when bounded parsing still requires the Long Data Region (because `CD_FLAG_HAS_LONG_DATA`
    // is set and at least one column in `0..scan_limit` is Long or PageSymbol), scan the remaining
    // nibbles only to advance `short_offset` and `expected_long_cols` without pushing trailing
    // `col_offsets` entries.
    if scan_limit < num_cols_usize && has_long_flag && expected_long_cols > 0 {
        for col_idx in scan_limit..num_cols_usize {
            let nibble = read_cd_nibble(cd_array, col_idx);
            let desc = CdDescriptor::from_nibble(nibble, file_id, page_id, slot)?;
            let is_bit = bit_columns.get(col_idx).copied().unwrap_or(false);
            if desc == CdDescriptor::Long
                || (allow_page_symbols && desc == CdDescriptor::PageSymbol)
            {
                expected_long_cols += 1;
            } else {
                let step = desc.short_byte_len(is_bit, allow_page_symbols)?;
                if step > 0 {
                    short_offset = short_offset.checked_add(step).ok_or(BakError::Overflow {
                        context: "cd_short_region_end",
                    })?;
                }
            }
        }
    }

    let short_data_end = short_offset;
    if short_data_end > record_bytes.len() {
        return Err(BakError::InvalidRecord {
            file_id,
            page_id,
            slot,
            detail: "CD short data region extends past record bounds",
        });
    }

    // Parse optional Long Data Region when header bit 3 (`0x08`) is set and not skipped by
    // bounded early stop.
    let mut long_col_count = 0u16;
    let mut long_offsets_bytes: &'a [u8] = &[];
    let mut long_data_start = short_data_end;

    if has_long_flag && !bounded_early_stop {
        let lc_end = short_data_end.checked_add(2).ok_or(BakError::Overflow {
            context: "cd_long_count_end",
        })?;
        let lc_bytes = record_bytes
            .get(short_data_end..lc_end)
            .ok_or(BakError::InvalidRecord {
                file_id,
                page_id,
                slot,
                detail: "CD long data region missing column count",
            })?;
        long_col_count = u16::from_le_bytes([lc_bytes[0], lc_bytes[1]]);
        let lc_usize = usize::from(long_col_count);
        if lc_usize > MAX_CD_COLUMNS {
            return Err(BakError::InvalidRecord {
                file_id,
                page_id,
                slot,
                detail: "CD long column count exceeds maximum supported cap",
            });
        }
        if lc_usize < expected_long_cols {
            return Err(BakError::InvalidRecord {
                file_id,
                page_id,
                slot,
                detail: "CD long column count smaller than number of 0xA descriptors",
            });
        }

        let offs_len = lc_usize.checked_mul(2).ok_or(BakError::Overflow {
            context: "cd_long_offsets_len",
        })?;
        let offs_end = lc_end.checked_add(offs_len).ok_or(BakError::Overflow {
            context: "cd_long_offsets_end",
        })?;
        long_offsets_bytes = record_bytes
            .get(lc_end..offs_end)
            .ok_or(BakError::InvalidRecord {
                file_id,
                page_id,
                slot,
                detail: "CD long offset array truncated",
            })?;
        long_data_start = offs_end;
    } else if !has_long_flag && expected_long_cols > 0 {
        return Err(BakError::InvalidRecord {
            file_id,
            page_id,
            slot,
            detail: "CD record has 0xA long descriptors without CD_FLAG_HAS_LONG_DATA",
        });
    }

    Ok(ParsedCdMeta {
        bytes: record_bytes,
        bit_columns,
        file_id,
        page_id,
        slot,
        header,
        num_columns,
        cd_array,
        short_data_end,
        long_col_count,
        long_offsets_bytes,
        long_data_start,
        allow_page_symbols,
    })
}

impl<'a> ParsedCdRecord<'a> {
    /// Borrow this parsed record as a zero-copy [`ParsedCdRecordRef`].
    #[must_use]
    #[inline]
    pub fn as_ref(&self) -> ParsedCdRecordRef<'a, '_> {
        ParsedCdRecordRef {
            bytes: self.bytes,
            bit_columns: self.bit_columns,
            file_id: self.file_id,
            page_id: self.page_id,
            slot: self.slot,
            header: self.header,
            num_columns: self.num_columns,
            cd_array: self.cd_array,
            col_offsets: &self.col_offsets,
            short_data_end: self.short_data_end,
            long_col_count: self.long_col_count,
            long_offsets_bytes: self.long_offsets_bytes,
            long_data_start: self.long_data_start,
            allow_page_symbols: self.allow_page_symbols,
        }
    }

    /// Raw CD header byte (`@ +0`).
    #[must_use]
    pub fn header(&self) -> u8 {
        self.header
    }

    /// Returns `true` if this is a live (non-ghost) CD data record.
    #[must_use]
    pub fn is_live_data(&self) -> bool {
        (self.header & CD_FLAG_GHOST) == 0
    }

    /// Returns `true` if the CD record contains a Long Data Region (`header & 0x08 != 0`).
    #[must_use]
    pub fn has_long_data(&self) -> bool {
        (self.header & CD_FLAG_HAS_LONG_DATA) != 0
    }

    /// Number of columns encoded in the CD nibble array.
    #[must_use]
    pub fn num_columns(&self) -> u16 {
        self.num_columns
    }

    /// Number of entries in the Long Data Region offset array (`0` if absent).
    #[must_use]
    pub fn long_col_count(&self) -> u16 {
        self.long_col_count
    }

    /// Return the decoded 4-bit [`CdDescriptor`] for zero-based column ordinal `col_idx`.
    ///
    /// Columns with `col_idx >= self.num_columns` are treated as trailing `NULL` (SQL Server omits
    /// trailing NULL columns added by `ALTER TABLE`).
    ///
    /// # Errors
    /// Returns [`BakError::InvalidRecord`] on an unrecognized descriptor nibble.
    pub fn descriptor(&self, col_idx: usize) -> BakResult<CdDescriptor> {
        self.as_ref().descriptor(col_idx)
    }

    /// Lazily slice the value for zero-based CD column ordinal `col_idx`.
    ///
    /// Unselected columns are never sliced or decoded (ADR 0006).
    ///
    /// # Errors
    /// Returns [`BakError::InvalidRecord`] if short/long offsets are malformed or out of bounds.
    pub fn column_value(&self, col_idx: usize) -> BakResult<CdColumnValue<'a>> {
        self.as_ref().column_value(col_idx)
    }
}

impl<'a> ParsedCdRecordRef<'a, '_> {
    /// Raw CD header byte (`@ +0`).
    #[must_use]
    pub const fn header(&self) -> u8 {
        self.header
    }

    /// Returns `true` if this is a live (non-ghost) CD data record.
    #[must_use]
    pub const fn is_live_data(&self) -> bool {
        (self.header & CD_FLAG_GHOST) == 0
    }

    /// Returns `true` if the CD record contains a Long Data Region (`header & 0x08 != 0`).
    #[must_use]
    pub const fn has_long_data(&self) -> bool {
        (self.header & CD_FLAG_HAS_LONG_DATA) != 0
    }

    /// Number of columns encoded in the CD nibble array.
    #[must_use]
    pub const fn num_columns(&self) -> u16 {
        self.num_columns
    }

    /// Number of entries in the Long Data Region offset array (`0` if absent or skipped by bounded
    /// parsing when no scanned column required the Long Data Region).
    #[must_use]
    pub const fn long_col_count(&self) -> u16 {
        self.long_col_count
    }

    /// Return the decoded 4-bit [`CdDescriptor`] for zero-based column ordinal `col_idx`.
    ///
    /// Columns with `col_idx >= self.num_columns` are treated as trailing `NULL` (SQL Server omits
    /// trailing NULL columns added by `ALTER TABLE`).
    ///
    /// # Errors
    /// Returns [`BakError::InvalidRecord`] on an unrecognized descriptor nibble.
    pub fn descriptor(&self, col_idx: usize) -> BakResult<CdDescriptor> {
        if col_idx >= usize::from(self.num_columns) {
            return Ok(CdDescriptor::Null);
        }
        CdDescriptor::from_nibble(
            read_cd_nibble(self.cd_array, col_idx),
            self.file_id,
            self.page_id,
            self.slot,
        )
    }

    /// Lazily slice the value for zero-based CD column ordinal `col_idx`.
    ///
    /// Unselected columns are never sliced or decoded (ADR 0006).
    ///
    /// # Errors
    /// Returns [`BakError::InvalidRecord`] if short/long offsets are malformed or out of bounds
    /// (including if `col_idx` exceeds the `max_col_idx` bound passed to [`parse_cd_record_into`]).
    #[allow(clippy::too_many_lines)]
    pub fn column_value(&self, col_idx: usize) -> BakResult<CdColumnValue<'a>> {
        if col_idx >= usize::from(self.num_columns) {
            return Ok(CdColumnValue::Null);
        }

        let target_desc = self.descriptor(col_idx)?;
        let target_is_bit = self.bit_columns.get(col_idx).copied().unwrap_or(false);

        match target_desc {
            CdDescriptor::Null => return Ok(CdColumnValue::Null),
            CdDescriptor::ShortZero => {
                return if target_is_bit {
                    Ok(CdColumnValue::Bit(false))
                } else {
                    Ok(CdColumnValue::ZeroOrEmpty)
                };
            }
            CdDescriptor::ShortLen(1) if target_is_bit => {
                return Ok(CdColumnValue::Bit(true));
            }
            CdDescriptor::ShortLen(_) if target_is_bit => {
                return Err(BakError::InvalidRecord {
                    file_id: self.file_id,
                    page_id: self.page_id,
                    slot: self.slot,
                    detail: "invalid CD descriptor nibble for bit column",
                });
            }
            CdDescriptor::PageSymbol if !self.allow_page_symbols => {
                return Err(BakError::UnsupportedFeature {
                    detail: "PAGE compression dictionary symbols (CD 0xB) require PAGE CI context",
                });
            }
            CdDescriptor::ShortLen(_) | CdDescriptor::Long | CdDescriptor::PageSymbol => {}
        }

        // O(1) lookup of the precomputed short-region byte offset or long-column index.
        let offset_or_idx = usize::from(*self.col_offsets.get(col_idx).ok_or(
            BakError::InvalidRecord {
                file_id: self.file_id,
                page_id: self.page_id,
                slot: self.slot,
                detail: "CD column offset index out of bounds",
            },
        )?);

        match target_desc {
            CdDescriptor::ShortLen(len) => {
                let end =
                    offset_or_idx
                        .checked_add(usize::from(len))
                        .ok_or(BakError::Overflow {
                            context: "cd_short_slice_end",
                        })?;
                if end > self.short_data_end {
                    return Err(BakError::InvalidRecord {
                        file_id: self.file_id,
                        page_id: self.page_id,
                        slot: self.slot,
                        detail: "CD short column slice exceeds short data region",
                    });
                }
                let slice = self
                    .bytes
                    .get(offset_or_idx..end)
                    .ok_or(BakError::InvalidRecord {
                        file_id: self.file_id,
                        page_id: self.page_id,
                        slot: self.slot,
                        detail: "CD short column slice out of record bounds",
                    })?;
                Ok(CdColumnValue::Short(slice))
            }
            CdDescriptor::Long => {
                let var = self.long_slice(offset_or_idx)?;
                Ok(CdColumnValue::Long(var))
            }
            CdDescriptor::PageSymbol => {
                let var = self.long_slice(offset_or_idx)?;
                if var.is_complex {
                    return Err(BakError::InvalidRecord {
                        file_id: self.file_id,
                        page_id: self.page_id,
                        slot: self.slot,
                        detail: "CD 0xB page symbol cannot carry complex LOB flag",
                    });
                }
                Ok(CdColumnValue::PageSymbol(var.bytes))
            }
            CdDescriptor::Null | CdDescriptor::ShortZero => Err(BakError::InvalidRecord {
                file_id: self.file_id,
                page_id: self.page_id,
                slot: self.slot,
                detail: "unexpected CD descriptor state",
            }),
        }
    }

    fn long_slice(&self, long_idx: usize) -> BakResult<VarColumnSlice<'a>> {
        if long_idx >= usize::from(self.long_col_count) {
            return Err(BakError::InvalidRecord {
                file_id: self.file_id,
                page_id: self.page_id,
                slot: self.slot,
                detail: "CD long column index exceeds long_col_count",
            });
        }

        let start = if long_idx == 0 {
            self.long_data_start
        } else {
            let prev = self.read_long_offset_entry(long_idx - 1)?;
            usize::from(prev & LONG_OFFSET_MASK)
        };

        let cur = self.read_long_offset_entry(long_idx)?;
        let is_complex = (cur & LONG_OFFSET_COMPLEX_FLAG) != 0;
        let end = usize::from(cur & LONG_OFFSET_MASK);

        if start < self.long_data_start || end < start || end > self.bytes.len() {
            return Err(BakError::InvalidRecord {
                file_id: self.file_id,
                page_id: self.page_id,
                slot: self.slot,
                detail: "CD long column offset range is invalid or out of bounds",
            });
        }

        let bytes = self.bytes.get(start..end).ok_or(BakError::InvalidRecord {
            file_id: self.file_id,
            page_id: self.page_id,
            slot: self.slot,
            detail: "CD long column slice out of bounds",
        })?;

        Ok(VarColumnSlice { bytes, is_complex })
    }

    fn read_long_offset_entry(&self, idx: usize) -> BakResult<u16> {
        let pos = idx.checked_mul(2).ok_or(BakError::Overflow {
            context: "cd_long_offset_pos",
        })?;
        let end = pos.checked_add(2).ok_or(BakError::Overflow {
            context: "cd_long_offset_end",
        })?;
        let pair = self
            .long_offsets_bytes
            .get(pos..end)
            .ok_or(BakError::InvalidRecord {
                file_id: self.file_id,
                page_id: self.page_id,
                slot: self.slot,
                detail: "CD long offset entry out of bounds",
            })?;
        Ok(u16::from_le_bytes([pair[0], pair[1]]))
    }
}

#[inline]
fn read_cd_nibble(cd_array: &[u8], col_idx: usize) -> u8 {
    let byte = cd_array.get(col_idx / 2).copied().unwrap_or(0);
    if col_idx.is_multiple_of(2) {
        byte & 0x0f
    } else {
        (byte >> 4) & 0x0f
    }
}

// ---------------------------------------------------------------------------
// ROW-compression wire-value decoders for all P0 + P1 SQL Server data types
// ---------------------------------------------------------------------------

#[inline]
fn cd_val_err(column: &str, sql_type: &str, detail: &'static str) -> BakError {
    BakError::InvalidValue {
        column: column.to_owned(),
        sql_type: sql_type.to_owned(),
        detail,
    }
}

/// Decode a SQL Server `ROW`-compressed variable-width signed integer (`0..=8` bytes).
///
/// Format: empty slice represents `0`. Non-empty slices (`1..=8` bytes) are stored big-endian
/// with the sign bit (MSB of byte 0) flipped (`^ 0x80`) so compressed values preserve B-tree
/// byte-comparison order.
///
/// # Errors
/// Returns [`BakError::InvalidValue`] if `raw.len() > 8`.
pub fn decode_cd_signed_int(raw: &[u8], column: &str, sql_type: &str) -> BakResult<i64> {
    if raw.is_empty() {
        return Ok(0);
    }
    if raw.len() > 8 {
        return Err(cd_val_err(
            column,
            sql_type,
            "CD signed integer payload exceeds 8 bytes",
        ));
    }
    let first_signed = i8::from_ne_bytes([raw[0] ^ 0x80]);
    let mut acc = i64::from(first_signed);
    for &b in &raw[1..] {
        acc = (acc << 8) | i64::from(b);
    }
    Ok(acc)
}

/// Decode a `ROW`-compressed `tinyint` (`0` bytes -> `0`, `1` byte -> `u8`).
///
/// # Errors
/// Returns [`BakError::InvalidValue`] if `raw.len() > 1`.
pub fn decode_cd_tinyint(raw: &[u8], column: &str) -> BakResult<u8> {
    match raw {
        [] => Ok(0),
        [b] => Ok(*b),
        _ => Err(cd_val_err(column, "tinyint", "expected 0 or 1 byte in CD")),
    }
}

/// Decode a `ROW`-compressed `smallint` (`0..=2` bytes) into `i16`.
///
/// # Errors
/// Returns [`BakError::InvalidValue`] if length `> 2` or value overflows `i16`.
pub fn decode_cd_smallint(raw: &[u8], column: &str) -> BakResult<i16> {
    if raw.len() > 2 {
        return Err(cd_val_err(column, "smallint", "expected 0..=2 bytes in CD"));
    }
    let v = decode_cd_signed_int(raw, column, "smallint")?;
    i16::try_from(v).map_err(|_| cd_val_err(column, "smallint", "CD value overflows i16"))
}

/// Decode a `ROW`-compressed `int` (`0..=4` bytes) into `i32`.
///
/// # Errors
/// Returns [`BakError::InvalidValue`] if length `> 4` or value overflows `i32`.
pub fn decode_cd_int(raw: &[u8], column: &str) -> BakResult<i32> {
    if raw.len() > 4 {
        return Err(cd_val_err(column, "int", "expected 0..=4 bytes in CD"));
    }
    let v = decode_cd_signed_int(raw, column, "int")?;
    i32::try_from(v).map_err(|_| cd_val_err(column, "int", "CD value overflows i32"))
}

/// Decode a `ROW`-compressed `bigint` (`0..=8` bytes) into `i64`.
///
/// # Errors
/// Returns [`BakError::InvalidValue`] if length `> 8`.
pub fn decode_cd_bigint(raw: &[u8], column: &str) -> BakResult<i64> {
    decode_cd_signed_int(raw, column, "bigint")
}

/// Decode a `ROW`-compressed `smallmoney` (`0..=4` bytes) into unscaled `i128` (`10^-4`).
///
/// # Errors
/// Returns [`BakError::InvalidValue`] if length `> 4` or value overflows `i32`.
pub fn decode_cd_smallmoney(raw: &[u8], column: &str) -> BakResult<i128> {
    if raw.len() > 4 {
        return Err(cd_val_err(
            column,
            "smallmoney",
            "expected 0..=4 bytes in CD",
        ));
    }
    let v = decode_cd_signed_int(raw, column, "smallmoney")?;
    let i32_v =
        i32::try_from(v).map_err(|_| cd_val_err(column, "smallmoney", "CD value overflows i32"))?;
    Ok(i128::from(i32_v))
}

/// Decode a `ROW`-compressed `money` (`0..=8` bytes) into unscaled `i128` (`10^-4`).
///
/// # Errors
/// Returns [`BakError::InvalidValue`] if length `> 8`.
pub fn decode_cd_money(raw: &[u8], column: &str) -> BakResult<i128> {
    let v = decode_cd_signed_int(raw, column, "money")?;
    Ok(i128::from(v))
}

/// Decode a `ROW`-compressed `real` (`0..=4` bytes; restores trailing stripped `0x00` bytes).
///
/// # Errors
/// Returns [`BakError::InvalidValue`] if `raw.len() > 4`.
pub fn decode_cd_real(raw: &[u8], column: &str) -> BakResult<f32> {
    if raw.len() > 4 {
        return Err(cd_val_err(column, "real", "expected 0..=4 bytes in CD"));
    }
    let mut buf = [0u8; 4];
    buf[..raw.len()].copy_from_slice(raw);
    Ok(f32::from_le_bytes(buf))
}

/// Decode a `ROW`-compressed `float` (`0..=8` bytes; restores trailing stripped `0x00` bytes).
///
/// # Errors
/// Returns [`BakError::InvalidValue`] if `raw.len() > 8`.
pub fn decode_cd_float(raw: &[u8], column: &str) -> BakResult<f64> {
    if raw.len() > 8 {
        return Err(cd_val_err(column, "float", "expected 0..=8 bytes in CD"));
    }
    let mut buf = [0u8; 8];
    buf[..raw.len()].copy_from_slice(raw);
    Ok(f64::from_le_bytes(buf))
}

/// Decode a `ROW`-compressed `decimal`/`numeric` value into an unscaled `i128`.
///
/// Accepts:
/// - 0 bytes (`ShortZero`): returns `0`.
/// - `2..=17` bytes: 1-byte sign (`1` = non-negative, `0` = negative) followed by `1..=16`
///   little-endian unsigned magnitude bytes with trailing zero bytes stripped.
///
/// # Errors
/// Returns [`BakError::InvalidValue`] on invalid length, sign byte, or magnitude overflow.
pub fn decode_cd_decimal(raw: &[u8], column: &str, sql_type: &str) -> BakResult<i128> {
    if raw.is_empty() {
        return Ok(0);
    }
    if raw.len() < 2 || raw.len() > 17 {
        return Err(cd_val_err(
            column,
            sql_type,
            "CD decimal byte length must be 0 or in 2..=17",
        ));
    }
    let sign = raw[0];
    if sign != 0 && sign != 1 {
        return Err(cd_val_err(
            column,
            sql_type,
            "CD decimal sign byte must be 0 (negative) or 1 (positive)",
        ));
    }
    let mut mag_bytes = [0u8; 16];
    let mag_slice = raw
        .get(1..)
        .ok_or_else(|| cd_val_err(column, sql_type, "missing CD decimal magnitude"))?;
    mag_bytes[..mag_slice.len()].copy_from_slice(mag_slice);
    let mag = u128::from_le_bytes(mag_bytes);
    let signed = i128::try_from(mag)
        .map_err(|_| cd_val_err(column, sql_type, "CD decimal magnitude overflows i128"))?;
    if sign == 1 {
        Ok(signed)
    } else {
        signed
            .checked_neg()
            .ok_or_else(|| cd_val_err(column, sql_type, "CD decimal negation overflow"))
    }
}

/// Decode a `ROW`-compressed `char(n)` or `varchar(n)` value (CP1252) into `scratch`.
///
/// For fixed-length `char(n)` (`fixed_char_len = Some(n)`), trailing ASCII spaces stripped by
/// `ROW` compression are restored up to `n` characters.
pub fn decode_cd_char_into<'a>(
    raw: &[u8],
    fixed_char_len: Option<usize>,
    scratch: &'a mut String,
) -> &'a str {
    scratch.clear();
    if raw.is_ascii()
        && let Ok(s) = std::str::from_utf8(raw)
    {
        if let Some(target_len) = fixed_char_len {
            scratch.reserve(target_len.max(s.len()));
            scratch.push_str(s);
            for _ in s.len()..target_len {
                scratch.push(' ');
            }
        } else {
            scratch.push_str(s);
        }
        return scratch.as_str();
    }

    let _ = decode_cp1252_into(raw, scratch);
    if let Some(target_len) = fixed_char_len {
        let char_count = scratch.chars().count();
        if char_count < target_len {
            scratch.reserve(target_len - char_count);
            for _ in char_count..target_len {
                scratch.push(' ');
            }
        }
    }
    scratch.as_str()
}

/// Decode a `ROW`-compressed `nchar(n)` or `nvarchar(n)` value (UTF-16LE) into `scratch`.
///
/// For fixed-length `nchar(n)` (`fixed_char_len = Some(n)`), trailing Unicode spaces stripped by
/// `ROW` compression are restored up to `n` characters.
///
/// # Errors
/// Returns [`BakError::InvalidValue`] if `raw` has an odd byte length or invalid UTF-16LE.
pub fn decode_cd_nchar_into<'a>(
    raw: &[u8],
    fixed_char_len: Option<usize>,
    scratch: &'a mut String,
    column: &str,
    sql_type: &str,
) -> BakResult<&'a str> {
    let _ = decode_utf16le_into(raw, scratch, column, sql_type)?;
    if let Some(target_len) = fixed_char_len {
        let char_count = scratch.chars().count();
        if char_count < target_len {
            scratch.reserve(target_len - char_count);
            for _ in char_count..target_len {
                scratch.push(' ');
            }
        }
    }
    Ok(scratch.as_str())
}

/// Decode a `ROW`-compressed fixed-length `binary(n)` value into `out`, restoring trailing `0x00`
/// bytes stripped by `ROW` compression.
///
/// # Errors
/// Returns [`BakError::InvalidValue`] if `raw.len() > fixed_len`.
pub fn decode_cd_fixed_binary<'a>(
    raw: &[u8],
    fixed_len: usize,
    out: &'a mut Vec<u8>,
    column: &str,
) -> BakResult<&'a [u8]> {
    if raw.len() > fixed_len {
        return Err(cd_val_err(
            column,
            "binary",
            "CD binary payload exceeds declared fixed length",
        ));
    }
    out.clear();
    out.reserve(fixed_len);
    out.extend_from_slice(raw);
    out.resize(fixed_len, 0);
    Ok(out.as_slice())
}

/// Decode a `ROW`-compressed `uniqueidentifier` (0 bytes -> nil UUID, 16 bytes -> RFC 4122 BE).
///
/// # Errors
/// Returns [`BakError::InvalidValue`] if `raw.len()` is neither `0` nor `16`.
pub fn decode_cd_uniqueidentifier(raw: &[u8], column: &str) -> BakResult<[u8; 16]> {
    if raw.is_empty() {
        return Ok([0u8; 16]);
    }
    decode_uniqueidentifier(raw, column)
}

/// Decode a `ROW`-compressed `date` (`0..=3` bytes LE unsigned days since `0001-01-01`).
///
/// # Errors
/// Returns [`BakError::InvalidValue`] if length `> 3` or date exceeds `9999-12-31`.
pub fn decode_cd_date(raw: &[u8], column: &str) -> BakResult<i32> {
    if raw.len() > 3 {
        return Err(cd_val_err(column, "date", "expected 0..=3 bytes in CD"));
    }
    let mut buf = [0u8; 3];
    buf[..raw.len()].copy_from_slice(raw);
    decode_date(&buf, column)
}

/// Decode a `ROW`-compressed `time(scale)` (`0..=expected` bytes LE ticks).
///
/// # Errors
/// Returns [`BakError::InvalidValue`] if length exceeds scale width or time is out of range.
pub fn decode_cd_time_ns(raw: &[u8], scale: u8, column: &str) -> BakResult<i64> {
    let expected = match scale {
        0..=2 => 3,
        3..=4 => 4,
        5..=7 => 5,
        _ => {
            return Err(cd_val_err(
                column,
                "time",
                "temporal scale must be in 0..=7",
            ));
        }
    };
    if raw.len() > expected {
        return Err(cd_val_err(
            column,
            "time",
            "CD time payload exceeds scale byte width",
        ));
    }
    let mut buf = [0u8; 5];
    buf[..raw.len()].copy_from_slice(raw);
    decode_time_ns(&buf[..expected], scale, column)
}

/// Decode a `ROW`-compressed `smalldatetime` (`0..=4` bytes).
///
/// # Errors
/// Returns [`BakError::InvalidValue`] if length `> 4` or minutes out of range.
pub fn decode_cd_smalldatetime_us(raw: &[u8], column: &str) -> BakResult<i64> {
    if raw.len() > 4 {
        return Err(cd_val_err(
            column,
            "smalldatetime",
            "expected 0..=4 bytes in CD",
        ));
    }
    let mut buf = [0u8; 4];
    buf[..raw.len()].copy_from_slice(raw);
    decode_smalldatetime_us(&buf, column)
}

/// Decode a `ROW`-compressed `datetime` (`0..=8` bytes).
///
/// # Errors
/// Returns [`BakError::InvalidValue`] if length `> 8` or ticks out of range.
pub fn decode_cd_datetime_us(raw: &[u8], column: &str) -> BakResult<i64> {
    if raw.len() > 8 {
        return Err(cd_val_err(column, "datetime", "expected 0..=8 bytes in CD"));
    }
    let mut buf = [0u8; 8];
    buf[..raw.len()].copy_from_slice(raw);
    decode_datetime_us(&buf, column)
}

/// Decode a `ROW`-compressed `datetime2(scale)` (`scale <= 6`, `0..=expected` bytes).
///
/// # Errors
/// Returns [`BakError::InvalidValue`] on invalid length, scale, or range.
pub fn decode_cd_datetime2_us(raw: &[u8], scale: u8, column: &str) -> BakResult<i64> {
    let time_len = match scale {
        0..=2 => 3,
        3..=4 => 4,
        5..=6 => 5,
        _ => {
            return Err(cd_val_err(
                column,
                "datetime2",
                "microsecond decoder requires scale in 0..=6",
            ));
        }
    };
    let expected = time_len + 3;
    if raw.len() > expected {
        return Err(cd_val_err(
            column,
            "datetime2",
            "CD datetime2 payload exceeds scale byte width",
        ));
    }
    let mut buf = [0u8; 8];
    buf[..raw.len()].copy_from_slice(raw);
    decode_datetime2_us(&buf[..expected], scale, column)
}

/// Decode a `ROW`-compressed `datetime2(7)` (`0..=8` bytes).
///
/// # Errors
/// Returns [`BakError::InvalidValue`] on invalid length or out-of-range timestamp.
pub fn decode_cd_datetime2_ns(raw: &[u8], column: &str) -> BakResult<i64> {
    if raw.len() > 8 {
        return Err(cd_val_err(
            column,
            "datetime2",
            "expected 0..=8 bytes in CD for datetime2(7)",
        ));
    }
    let mut buf = [0u8; 8];
    buf[..raw.len()].copy_from_slice(raw);
    decode_datetime2_ns(&buf, column)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Encode a signed integer using SQL Server ROW compression's big-endian sign-bit-flipped
    /// minimal-width encoding (`0` -> empty, otherwise `1..=8` bytes).
    fn encode_cd_signed_int(value: i64) -> Vec<u8> {
        if value == 0 {
            return Vec::new();
        }
        let be = value.to_be_bytes();
        // Strip redundant sign-extension leading bytes while preserving sign bit in first kept byte.
        let mut start = 0usize;
        while start < 7 {
            let cur = be[start];
            let next = be[start + 1];
            if (cur == 0x00 && (next & 0x80) == 0) || (cur == 0xff && (next & 0x80) != 0) {
                start += 1;
            } else {
                break;
            }
        }
        let mut out = be[start..].to_vec();
        out[0] ^= 0x80;
        out
    }

    fn pack_cd_nibbles(nibbles: &[u8]) -> Vec<u8> {
        let mut out = vec![0u8; nibbles.len().div_ceil(2)];
        for (i, &n) in nibbles.iter().enumerate() {
            if i % 2 == 0 {
                out[i / 2] |= n & 0x0f;
            } else {
                out[i / 2] |= (n & 0x0f) << 4;
            }
        }
        out
    }

    #[test]
    fn roundtrips_cd_signed_integers_across_widths_and_extremes() {
        let cases: &[i64] = &[
            0,
            1,
            -1,
            127,
            -128,
            128,
            -129,
            255,
            256,
            -256,
            i64::from(i16::MAX),
            i64::from(i16::MIN),
            i64::from(i32::MAX),
            i64::from(i32::MIN),
            i64::MAX,
            i64::MIN,
            42_000_000_000,
            -42_000_000_000,
        ];
        for &v in cases {
            let encoded = encode_cd_signed_int(v);
            assert!(encoded.len() <= 8);
            let decoded = decode_cd_signed_int(&encoded, "c", "bigint").expect("decode");
            assert_eq!(decoded, v, "roundtrip mismatch for {v}");
        }
    }

    #[test]
    fn parses_synthetic_cd_record_with_nulls_zero_bits_short_ints_decimals_and_long_strings() {
        // 8 columns:
        // col 0: int = 0                 -> CD 0x1 (ShortZero, 0 bytes)
        // col 1: int = NULL              -> CD 0x0 (Null, 0 bytes)
        // col 2: int = 42                -> CD 0x2 (1 byte: 0x80 ^ 42 = 0xAA)
        // col 3: bit = true              -> CD 0x2 (bit true, 0 bytes!)
        // col 4: bit = false             -> CD 0x1 (bit false, 0 bytes!)
        // col 5: decimal(10,2) = -123.45 -> CD 0x4 (3 bytes: sign=0, 12345u16 LE = [0x39, 0x30])
        // col 6: varchar(50) = "hi"      -> CD 0x3 (2 bytes: b"hi")
        // col 7: varchar(100) = "hello compressed world!" -> CD 0xA (Long Data Region, 23 bytes)
        let bit_mask = [false, false, false, true, true, false, false, false];
        let nibbles = [0x1, 0x0, 0x2, 0x2, 0x1, 0x4, 0x3, 0xa];

        let mut rec = Vec::new();
        rec.push(CD_TAG_PRIMARY | CD_FLAG_HAS_LONG_DATA); // 0x0d
        rec.push(8u8); // 8 columns
        rec.extend_from_slice(&pack_cd_nibbles(&nibbles));

        // Short data region:
        let col2_bytes = encode_cd_signed_int(42);
        assert_eq!(col2_bytes.len(), 1);
        rec.extend_from_slice(&col2_bytes); // col 2 (1 byte)
        // col 3 (bit=true) & col 4 (bit=false) consume 0 bytes!
        rec.extend_from_slice(&[0x00, 0x39, 0x30]); // col 5: decimal -12345 (3 bytes)
        rec.extend_from_slice(b"hi"); // col 6 (2 bytes)

        // Long data region:
        let long_str = b"hello compressed world!";
        rec.extend_from_slice(&1u16.to_le_bytes()); // long_col_count = 1
        let long_data_start = rec.len() + 2;
        let long_end = u16::try_from(long_data_start + long_str.len()).expect("u16");
        rec.extend_from_slice(&long_end.to_le_bytes());
        rec.extend_from_slice(long_str);

        assert!(is_cd_record(&rec));
        let parsed = parse_cd_record(&rec, &bit_mask, 1, 500, 0).expect("valid CD record");
        assert!(parsed.is_live_data());
        assert!(parsed.has_long_data());
        assert_eq!(parsed.num_columns(), 8);
        assert_eq!(parsed.long_col_count(), 1);

        assert_eq!(
            parsed.column_value(0).expect("c0"),
            CdColumnValue::ZeroOrEmpty
        );
        assert_eq!(decode_cd_int(&[], "c0").expect("c0 int"), 0);

        assert_eq!(parsed.column_value(1).expect("c1"), CdColumnValue::Null);

        let CdColumnValue::Short(c2) = parsed.column_value(2).expect("c2") else {
            panic!("expected short col 2");
        };
        assert_eq!(decode_cd_int(c2, "c2").expect("c2 int"), 42);

        assert_eq!(
            parsed.column_value(3).expect("c3"),
            CdColumnValue::Bit(true)
        );
        assert_eq!(
            parsed.column_value(4).expect("c4"),
            CdColumnValue::Bit(false)
        );

        let CdColumnValue::Short(c5) = parsed.column_value(5).expect("c5") else {
            panic!("expected short col 5");
        };
        assert_eq!(
            decode_cd_decimal(c5, "c5", "decimal").expect("c5 dec"),
            -12_345
        );

        let CdColumnValue::Short(c6) = parsed.column_value(6).expect("c6") else {
            panic!("expected short col 6");
        };
        let mut scratch = String::new();
        assert_eq!(decode_cd_char_into(c6, None, &mut scratch), "hi");
        assert_eq!(decode_cd_char_into(c6, Some(5), &mut scratch), "hi   ");

        let CdColumnValue::Long(c7) = parsed.column_value(7).expect("c7") else {
            panic!("expected long col 7");
        };
        assert!(!c7.is_complex);
        assert_eq!(c7.bytes, long_str);

        // Trailing column beyond num_columns resolves cleanly as NULL.
        assert_eq!(parsed.column_value(99).expect("c99"), CdColumnValue::Null);
    }

    #[test]
    fn parses_complex_long_column_and_two_byte_column_count_and_rejects_malformed() {
        // 130 columns (requires 2-byte column count with bit 7 set: 0x80, 0x82), all NULL except
        // col 129 which is Long + complex (0x8000 flag).
        let mut nibbles = vec![0x0u8; 130];
        nibbles[129] = 0xa;
        let mut rec = Vec::new();
        rec.push(CD_TAG_PRIMARY | CD_FLAG_HAS_LONG_DATA);
        rec.push(0x80); // high byte with bit 7 set -> (0 << 8) | 130 = 130
        rec.push(130u8);
        rec.extend_from_slice(&pack_cd_nibbles(&nibbles));
        rec.extend_from_slice(&1u16.to_le_bytes()); // 1 long col
        let payload = [0x02u8; 24];
        let end = u16::try_from(rec.len() + 2 + payload.len()).expect("u16");
        rec.extend_from_slice(&(end | LONG_OFFSET_COMPLEX_FLAG).to_le_bytes());
        rec.extend_from_slice(&payload);

        let parsed = parse_cd_record(&rec, &[], 1, 10, 0).expect("2-byte col count");
        assert_eq!(parsed.num_columns(), 130);
        let CdColumnValue::Long(v) = parsed.column_value(129).expect("col 129") else {
            panic!("expected long");
        };
        assert!(v.is_complex);
        assert_eq!(v.bytes.len(), 24);

        // Reject missing long flag when 0xA descriptor is present.
        let mut bad = rec.clone();
        bad[0] = CD_TAG_PRIMARY;
        assert!(matches!(
            parse_cd_record(&bad, &[], 1, 10, 0),
            Err(BakError::InvalidRecord { .. })
        ));

        // Reject PAGE dictionary symbol (0xB) cleanly as UnsupportedFeature.
        let page_sym_rec = [CD_TAG_PRIMARY, 1, 0x0b];
        assert!(matches!(
            parse_cd_record(&page_sym_rec, &[], 1, 10, 0),
            Err(BakError::UnsupportedFeature { .. })
        ));

        // Ghost flag marks record as not live.
        let ghost_rec = [CD_TAG_PRIMARY | CD_FLAG_GHOST, 0];
        let ghost = parse_cd_record(&ghost_rec, &[], 1, 10, 0).expect("ghost");
        assert!(!ghost.is_live_data());
    }

    #[test]
    #[allow(clippy::too_many_lines)]
    fn parses_4096_column_row_and_page_records_out_of_order_and_rejects_truncation() {
        // Build a MAX_CD_COLUMNS (4096) ROW record with mixed Null, ShortZero, Bit(false),
        // Bit(true), Short (1..=8 bytes), and Long (plain & complex) columns.
        let mut bit_mask = vec![false; MAX_CD_COLUMNS];
        let mut nibbles = Vec::with_capacity(MAX_CD_COLUMNS);
        let mut short_region = Vec::new();
        let mut long_entries: Vec<(Vec<u8>, bool)> = Vec::new();

        for (col, is_bit) in bit_mask.iter_mut().enumerate() {
            match col % 8 {
                0 => nibbles.push(0x0), // Null
                1 => nibbles.push(0x1), // ShortZero
                2 => {
                    *is_bit = true;
                    nibbles.push(0x1); // Bit(false)
                }
                3 => {
                    *is_bit = true;
                    nibbles.push(0x2); // Bit(true)
                }
                4 => {
                    nibbles.push(0x2); // ShortLen(1)
                    short_region.push(u8::try_from(col & 0xff).expect("u8"));
                }
                5 => {
                    nibbles.push(0x5); // ShortLen(4)
                    short_region
                        .extend_from_slice(&(u32::try_from(col).expect("u32")).to_le_bytes());
                }
                6 => {
                    nibbles.push(0x9); // ShortLen(8)
                    short_region
                        .extend_from_slice(&(u64::try_from(col).expect("u64")).to_le_bytes());
                }
                _ => {
                    nibbles.push(0xa); // Long
                    let is_complex = (col / 8) % 2 == 1;
                    let mut payload = [0u8; 10];
                    payload[..2].copy_from_slice(&(u16::try_from(col).expect("u16")).to_le_bytes());
                    long_entries.push((payload.to_vec(), is_complex));
                }
            }
        }

        let mut row_rec = Vec::new();
        row_rec.push(CD_TAG_PRIMARY | CD_FLAG_HAS_LONG_DATA);
        row_rec.push(u8::try_from((MAX_CD_COLUMNS >> 8) & 0x7f).expect("hi") | 0x80);
        row_rec.push(u8::try_from(MAX_CD_COLUMNS & 0xff).expect("lo"));
        row_rec.extend_from_slice(&pack_cd_nibbles(&nibbles));
        row_rec.extend_from_slice(&short_region);
        row_rec.extend_from_slice(
            &u16::try_from(long_entries.len())
                .expect("u16")
                .to_le_bytes(),
        );
        let long_data_start = row_rec.len() + long_entries.len() * 2;
        let mut cursor = long_data_start;
        for (payload, is_complex) in &long_entries {
            cursor += payload.len();
            let mut end = u16::try_from(cursor).expect("end u16");
            if *is_complex {
                end |= LONG_OFFSET_COMPLEX_FLAG;
            }
            row_rec.extend_from_slice(&end.to_le_bytes());
        }
        for (payload, _) in &long_entries {
            row_rec.extend_from_slice(payload);
        }

        let parsed = parse_cd_record(&row_rec, &bit_mask, 1, 42, 0).expect("4096-col ROW record");
        assert_eq!(parsed.num_columns(), 4096);
        assert_eq!(parsed.long_col_count(), 512);

        // Verify out-of-order / reverse projection across all 4096 columns.
        for col in (0..MAX_CD_COLUMNS).rev() {
            let val = parsed.column_value(col).expect("col value");
            match col % 8 {
                0 => assert_eq!(val, CdColumnValue::Null),
                1 => assert_eq!(val, CdColumnValue::ZeroOrEmpty),
                2 => assert_eq!(val, CdColumnValue::Bit(false)),
                3 => assert_eq!(val, CdColumnValue::Bit(true)),
                4 => assert_eq!(
                    val,
                    CdColumnValue::Short(&[u8::try_from(col & 0xff).expect("u8")])
                ),
                5 => assert_eq!(
                    val,
                    CdColumnValue::Short(&(u32::try_from(col).expect("u32")).to_le_bytes())
                ),
                6 => assert_eq!(
                    val,
                    CdColumnValue::Short(&(u64::try_from(col).expect("u64")).to_le_bytes())
                ),
                _ => {
                    let CdColumnValue::Long(v) = val else {
                        panic!("expected Long at col {col}");
                    };
                    let expected_complex = (col / 8) % 2 == 1;
                    assert_eq!(v.is_complex, expected_complex);
                    assert_eq!(v.bytes.len(), 10);
                    assert_eq!(
                        &v.bytes[..2],
                        &(u16::try_from(col).expect("u16")).to_le_bytes()
                    );
                }
            }
        }
        assert_eq!(
            parsed.column_value(MAX_CD_COLUMNS).expect("oob"),
            CdColumnValue::Null
        );

        // Truncated nibble array, truncated short region, and truncated long offset array must fail.
        assert!(matches!(
            parse_cd_record(&row_rec[..100], &bit_mask, 1, 42, 0),
            Err(BakError::InvalidRecord { .. })
        ));
        let short_end = 3 + MAX_CD_COLUMNS / 2 + short_region.len();
        assert!(matches!(
            parse_cd_record(&row_rec[..short_end - 1], &bit_mask, 1, 42, 0),
            Err(BakError::InvalidRecord { .. })
        ));
        assert!(matches!(
            parse_cd_record(&row_rec[..long_data_start - 1], &bit_mask, 1, 42, 0),
            Err(BakError::InvalidRecord { .. })
        ));

        // Build a 4096-column PAGE record with mixed Null, Bit, Short, Long, and PageSymbol (0xB).
        let mut page_nibbles = nibbles.clone();
        let mut page_longs: Vec<(Vec<u8>, bool)> = Vec::new();
        for (col, nibble) in page_nibbles.iter_mut().enumerate() {
            if col % 8 == 7 {
                if (col / 8) % 2 == 0 {
                    *nibble = 0xb; // PageSymbol
                    page_longs.push((
                        vec![0x80 | u8::try_from((col / 8) & 0x7f).expect("u8")],
                        false,
                    ));
                } else {
                    *nibble = 0xa; // Long
                    let mut payload = [0u8; 10];
                    payload[..2].copy_from_slice(&(u16::try_from(col).expect("u16")).to_le_bytes());
                    page_longs.push((payload.to_vec(), false));
                }
            }
        }

        let mut page_rec = Vec::new();
        page_rec.push(CD_TAG_PRIMARY | CD_FLAG_HAS_LONG_DATA);
        page_rec.push(u8::try_from((MAX_CD_COLUMNS >> 8) & 0x7f).expect("hi") | 0x80);
        page_rec.push(u8::try_from(MAX_CD_COLUMNS & 0xff).expect("lo"));
        page_rec.extend_from_slice(&pack_cd_nibbles(&page_nibbles));
        page_rec.extend_from_slice(&short_region);
        page_rec.extend_from_slice(&u16::try_from(page_longs.len()).expect("u16").to_le_bytes());
        let page_long_start = page_rec.len() + page_longs.len() * 2;
        let mut pcursor = page_long_start;
        for (payload, _) in &page_longs {
            pcursor += payload.len();
            page_rec.extend_from_slice(&u16::try_from(pcursor).expect("end u16").to_le_bytes());
        }
        for (payload, _) in &page_longs {
            page_rec.extend_from_slice(payload);
        }

        // ROW parser rejects 0xB PageSymbol.
        assert!(matches!(
            parse_cd_record(&page_rec, &bit_mask, 1, 42, 1),
            Err(BakError::UnsupportedFeature { .. })
        ));

        let parsed_page =
            parse_cd_record_page(&page_rec, &bit_mask, 1, 42, 1).expect("4096-col PAGE record");
        // Out-of-order checks on PageSymbol, Long, Short, Bit, and Null columns.
        for &col in &[
            4095usize, 4087, 4086, 4083, 4082, 4080, 15, 7, 6, 5, 4, 3, 2, 1, 0,
        ] {
            let val = parsed_page.column_value(col).expect("page col");
            match col % 8 {
                0 => assert_eq!(val, CdColumnValue::Null),
                1 => assert_eq!(val, CdColumnValue::ZeroOrEmpty),
                2 => assert_eq!(val, CdColumnValue::Bit(false)),
                3 => assert_eq!(val, CdColumnValue::Bit(true)),
                4 => assert_eq!(
                    val,
                    CdColumnValue::Short(&[u8::try_from(col & 0xff).expect("u8")])
                ),
                5 => assert_eq!(
                    val,
                    CdColumnValue::Short(&(u32::try_from(col).expect("u32")).to_le_bytes())
                ),
                6 => assert_eq!(
                    val,
                    CdColumnValue::Short(&(u64::try_from(col).expect("u64")).to_le_bytes())
                ),
                _ => {
                    if (col / 8) % 2 == 0 {
                        let expected_tok = 0x80 | u8::try_from((col / 8) & 0x7f).expect("u8");
                        assert_eq!(val, CdColumnValue::PageSymbol(&[expected_tok]));
                    } else {
                        let CdColumnValue::Long(v) = val else {
                            panic!("expected Long at col {col}");
                        };
                        assert_eq!(
                            &v.bytes[..2],
                            &(u16::try_from(col).expect("u16")).to_le_bytes()
                        );
                    }
                }
            }
        }
    }

    fn build_mixed_cd_record(
        num_cols: usize,
        include_long: bool,
        include_page_symbols: bool,
    ) -> (Vec<u8>, Vec<bool>) {
        let mut nibbles = Vec::with_capacity(num_cols);
        let mut bit_mask = vec![false; num_cols];
        let mut short_region = Vec::new();
        let mut long_entries: Vec<Vec<u8>> = Vec::new();

        for (col, is_bit) in bit_mask.iter_mut().enumerate() {
            match col % 8 {
                0 => nibbles.push(0x0), // Null
                1 => nibbles.push(0x1), // ShortZero
                2 => {
                    *is_bit = true;
                    nibbles.push(0x1); // Bit(false)
                }
                3 => {
                    *is_bit = true;
                    nibbles.push(0x2); // Bit(true)
                }
                4 => {
                    nibbles.push(0x2); // ShortLen(1)
                    short_region.push(u8::try_from(col & 0xff).expect("u8"));
                }
                5 => {
                    nibbles.push(0x5); // ShortLen(4)
                    short_region
                        .extend_from_slice(&(u32::try_from(col).expect("u32")).to_le_bytes());
                }
                6 if include_page_symbols => {
                    nibbles.push(0xb); // PageSymbol
                    long_entries.push(vec![0x80 | u8::try_from((col / 8) & 0x7f).expect("u8")]);
                }
                7 if include_long => {
                    nibbles.push(0xa); // Long (10 bytes)
                    let mut payload = [b'L'; 10];
                    payload[..2].copy_from_slice(&(u16::try_from(col).expect("u16")).to_le_bytes());
                    long_entries.push(payload.to_vec());
                }
                _ => {
                    nibbles.push(0x3); // ShortLen(2)
                    short_region
                        .extend_from_slice(&(u16::try_from(col).expect("u16")).to_le_bytes());
                }
            }
        }

        let mut rec = Vec::new();
        let flags = if long_entries.is_empty() {
            CD_TAG_PRIMARY
        } else {
            CD_TAG_PRIMARY | CD_FLAG_HAS_LONG_DATA
        };
        rec.push(flags);
        if num_cols < 0x80 {
            rec.push(u8::try_from(num_cols).expect("u8"));
        } else {
            rec.push(0x80 | u8::try_from((num_cols >> 8) & 0x7f).expect("hi"));
            rec.push(u8::try_from(num_cols & 0xff).expect("lo"));
        }
        rec.extend_from_slice(&pack_cd_nibbles(&nibbles));
        rec.extend_from_slice(&short_region);
        if !long_entries.is_empty() {
            rec.extend_from_slice(&u16::try_from(long_entries.len()).expect("lc").to_le_bytes());
            let mut cursor = rec.len() + long_entries.len() * 2;
            for entry in &long_entries {
                cursor += entry.len();
                rec.extend_from_slice(&u16::try_from(cursor).expect("end u16").to_le_bytes());
            }
            for entry in &long_entries {
                rec.extend_from_slice(entry);
            }
        }
        (rec, bit_mask)
    }

    fn assert_bounded_matches_full(
        rec: &[u8],
        bit_mask: &[bool],
        num_cols: usize,
        is_page: bool,
        scratch: &mut CdRecordScratch,
    ) {
        let full = if is_page {
            parse_cd_record_page(rec, bit_mask, 1, 10, 0).expect("full page parse")
        } else {
            parse_cd_record(rec, bit_mask, 1, 10, 0).expect("full row parse")
        };

        let bounds = [
            None,
            Some(0usize),
            Some(5usize.min(num_cols - 1)),
            Some(7usize.min(num_cols - 1)),
            Some(num_cols.saturating_add(4)),
        ];
        for bound in bounds {
            let parsed = if is_page {
                parse_cd_record_page_into(rec, bit_mask, 1, 10, 0, bound, scratch)
                    .expect("bounded page parse")
            } else {
                parse_cd_record_into(rec, bit_mask, 1, 10, 0, bound, scratch)
                    .expect("bounded row parse")
            };

            let check_end = bound.map_or(num_cols, |m| m.saturating_add(1).min(num_cols));
            assert_eq!(parsed.col_offsets.len(), check_end);
            for col in 0..check_end {
                assert_eq!(
                    parsed.column_value(col).expect("bounded col"),
                    full.column_value(col).expect("full col"),
                    "mismatch at col {col} (num_cols={num_cols}, bound={bound:?}, page={is_page})"
                );
            }
            // Trailing NULLs past `num_columns` (ALTER TABLE ADD COLUMN) must always return Null.
            assert_eq!(
                parsed.column_value(num_cols).expect("trailing null"),
                CdColumnValue::Null
            );
            assert_eq!(
                parsed.column_value(num_cols + 3).expect("trailing null 2"),
                CdColumnValue::Null
            );
        }
    }

    #[test]
    fn bounded_parse_matches_full_parse_across_row_and_page_widths() {
        let mut scratch = CdRecordScratch::new();
        for num_cols in [1usize, 64, 4096] {
            let (row_short, bits_short) = build_mixed_cd_record(num_cols, false, false);
            assert_bounded_matches_full(&row_short, &bits_short, num_cols, false, &mut scratch);

            let (row_long, bits_long) = build_mixed_cd_record(num_cols, true, false);
            assert_bounded_matches_full(&row_long, &bits_long, num_cols, false, &mut scratch);

            let (page_rec, bits_page) = build_mixed_cd_record(num_cols, true, true);
            assert_bounded_matches_full(&page_rec, &bits_page, num_cols, true, &mut scratch);
        }
    }

    #[test]
    fn scratch_reuse_preserves_capacity_and_buffer_pointer() {
        let (rec_4096, bits_4096) = build_mixed_cd_record(4096, true, false);
        let (rec_64, bits_64) = build_mixed_cd_record(64, true, false);
        let (rec_1, bits_1) = build_mixed_cd_record(1, false, false);
        let (page_64, pbits_64) = build_mixed_cd_record(64, true, true);

        let mut scratch = CdRecordScratch::new();
        let _ = parse_cd_record_into(&rec_4096, &bits_4096, 1, 1, 0, None, &mut scratch)
            .expect("warmup 4096");
        let warm_cap = scratch.capacity();
        let warm_ptr = scratch.col_offsets().as_ptr();
        assert!(warm_cap >= 4096);

        for _ in 0..8 {
            let _ = parse_cd_record_into(&rec_4096, &bits_4096, 1, 1, 0, None, &mut scratch)
                .expect("repeat 4096");
            assert_eq!(scratch.capacity(), warm_cap);
            assert_eq!(scratch.col_offsets().as_ptr(), warm_ptr);

            let _ = parse_cd_record_into(&rec_4096, &bits_4096, 1, 1, 0, Some(4), &mut scratch)
                .expect("bounded 4096");
            assert_eq!(scratch.capacity(), warm_cap);
            assert_eq!(scratch.col_offsets().as_ptr(), warm_ptr);

            let _ = parse_cd_record_into(&rec_64, &bits_64, 1, 1, 0, Some(7), &mut scratch)
                .expect("bounded 64");
            assert_eq!(scratch.capacity(), warm_cap);
            assert_eq!(scratch.col_offsets().as_ptr(), warm_ptr);

            let _ = parse_cd_record_page_into(&page_64, &pbits_64, 1, 1, 1, Some(6), &mut scratch)
                .expect("bounded page 64");
            assert_eq!(scratch.capacity(), warm_cap);
            assert_eq!(scratch.col_offsets().as_ptr(), warm_ptr);

            let _ = parse_cd_record_into(&rec_1, &bits_1, 1, 1, 0, Some(0), &mut scratch)
                .expect("narrow 1");
            assert_eq!(scratch.capacity(), warm_cap);
            assert_eq!(scratch.col_offsets().as_ptr(), warm_ptr);
        }

        // Also verify PageCompressionInfo::parse_ci_bytes_into reuses its anchor scratch buffer.
        let (anchor_64, anchor_bits) = build_mixed_cd_record(64, false, false);
        let ci_bytes =
            crate::page_compression::build_ci_bytes(Some(&anchor_64), &[], 1).expect("ci bytes");
        let mut anchor_scratch = CdRecordScratch::new();
        let _ = crate::page_compression::PageCompressionInfo::parse_ci_bytes_into(
            &ci_bytes,
            &anchor_bits,
            1,
            2,
            None,
            &mut anchor_scratch,
        )
        .expect("warmup ci");
        let anchor_cap = anchor_scratch.capacity();
        let anchor_ptr = anchor_scratch.col_offsets().as_ptr();
        for bound in [None, Some(10), Some(3), Some(0)] {
            let _ = crate::page_compression::PageCompressionInfo::parse_ci_bytes_into(
                &ci_bytes,
                &anchor_bits,
                1,
                2,
                bound,
                &mut anchor_scratch,
            )
            .expect("repeat ci");
            assert_eq!(anchor_scratch.capacity(), anchor_cap);
            assert_eq!(anchor_scratch.col_offsets().as_ptr(), anchor_ptr);
        }
    }

    #[test]
    fn bounded_parse_skips_trailing_invalid_nibbles_only_when_long_region_not_needed() {
        let (mut rec, bits) = build_mixed_cd_record(16, true, false);
        // Corrupt nibble for column 12 (byte index 2 + 12/2 = 8, low nibble) to invalid 0xF.
        rec[2 + 6] = (rec[2 + 6] & 0xf0) | 0x0f;

        // Unbounded full parse rejects the corrupted trailing nibble.
        assert!(matches!(
            parse_cd_record(&rec, &bits, 1, 3, 0),
            Err(BakError::InvalidRecord { .. })
        ));

        let mut scratch = CdRecordScratch::new();
        // Bounded parse up to col 5 has no Long column in 0..=5 -> stops early and succeeds.
        let early = parse_cd_record_into(&rec, &bits, 1, 3, 0, Some(5), &mut scratch)
            .expect("bounded early stop should skip unprojected trailing nibble");
        assert_eq!(
            early.column_value(5).expect("col 5"),
            CdColumnValue::Short(&5u32.to_le_bytes())
        );

        // Bounded parse up to col 7 includes Long at col 7 -> Phase 2 scans through col 12 and
        // rejects the corrupted trailing nibble.
        assert!(matches!(
            parse_cd_record_into(&rec, &bits, 1, 3, 0, Some(7), &mut scratch),
            Err(BakError::InvalidRecord { .. })
        ));
    }
}
