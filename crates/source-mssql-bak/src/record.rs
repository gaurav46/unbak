//! Clean-room SQL Server fixed + variable-length data record parser.
//!
//! Parses row records on data pages without heap allocation and supports **mandatory projection
//! pushdown (ADR 0006)**: variable-length column offset entries and payloads are only sliced for
//! columns explicitly requested by the active projection.
//!
//! Format details are documented in `docs/formats/mssql-page-record.md`.

use crate::error::{BakError, BakResult};
use crate::le::read_u16_le;

/// Minimum fixed-region length of a SQL Server data record (Status A + Status B + `fixed_len`).
const MIN_FIXED_LEN: usize = 4;

/// Maximum columns allowed in a SQL Server table record (hard loop/bounds cap).
const MAX_RECORD_COLUMNS: usize = 4096;

/// Status A bitmask indicating presence of a NULL bitmap (`0x10`).
const STATUS_A_HAS_NULL_BITMAP: u8 = 0x10;

/// Status A bitmask indicating presence of variable-length columns (`0x20`).
const STATUS_A_HAS_VARIABLE_COLUMNS: u8 = 0x20;

/// Bit 15 of a variable-column end offset marks a complex / row-overflow / LOB pointer entry.
const VAR_OFFSET_COMPLEX_FLAG: u16 = 0x8000;

/// Mask extracting the 15-bit byte offset from a variable-column offset entry.
const VAR_OFFSET_MASK: u16 = 0x7fff;

/// Byte length and leading column id of the back-pointer a forwarded record appends as its last
/// variable-length entry: `id(2) + page_id(4) + file_id(2) + slot(2)`.
const FORWARD_BACK_POINTER_SIZE: usize = 10;
const FORWARD_BACK_POINTER_ID: u16 = 1024;

/// SQL Server record type decoded from bits `1..=3` of Status A (`(status_a >> 1) & 0x07`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RecordType {
    /// Primary table data record (`0`).
    Primary,
    /// Forwarded heap data record (`1`).
    Forwarded,
    /// Forwarding stub pointing to a forwarded heap record (`2`; skip in heap scans).
    ForwardingStub,
    /// B-tree index record (`3`).
    Index,
    /// LOB / row-overflow fragment (`4`).
    BlobFragment,
    /// Ghost (logically deleted) index record (`5`).
    GhostIndex,
    /// Ghost (logically deleted) data record (`6`).
    GhostData,
    /// Ghost version record (`7`).
    GhostVersion,
}

impl RecordType {
    #[inline]
    fn from_status_a(status_a: u8) -> Self {
        match (status_a >> 1) & 0x07 {
            0 => Self::Primary,
            1 => Self::Forwarded,
            2 => Self::ForwardingStub,
            3 => Self::Index,
            4 => Self::BlobFragment,
            5 => Self::GhostIndex,
            6 => Self::GhostData,
            _ => Self::GhostVersion,
        }
    }

    /// Returns `true` for live row records (`Primary` or `Forwarded`) that carry table row data.
    #[must_use]
    pub fn is_live_data(self) -> bool {
        matches!(self, Self::Primary | Self::Forwarded)
    }
}

/// Zero-copy slice for a single variable-length column within a [`ParsedRecord`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct VarColumnSlice<'a> {
    /// Raw payload bytes inside the record.
    pub bytes: &'a [u8],
    /// `true` if bit 15 (`0x8000`) was set on the column's offset entry (row-overflow / LOB /
    /// sparse complex column).
    pub is_complex: bool,
}

/// Zero-copy parsed representation of a single SQL Server data record.
///
/// Only validates structural boundaries during [`parse_record`]; individual fixed or
/// variable-length columns are sliced lazily on demand so unselected columns are never touched.
#[derive(Debug, Clone, Copy)]
pub struct ParsedRecord<'a> {
    bytes: &'a [u8],
    file_id: i16,
    page_id: i32,
    slot: u16,
    status_a: u8,
    status_b: u8,
    record_type: RecordType,
    fixed_len: usize,
    num_columns: u16,
    null_bitmap: &'a [u8],
    var_col_count: u16,
    var_offsets_bytes: &'a [u8],
    var_data_start: usize,
}

/// Parse a SQL Server data record from a bounded `record_bytes` slice (starting at the slot
/// offset and bounded by the start of the page's reverse slot array).
///
/// # Errors
/// Returns [`BakError::InvalidRecord`] if headers, NULL bitmap, or variable-length offset array
/// extend past `record_bytes` or exceed column caps.
#[expect(clippy::too_many_lines)]
pub fn parse_record<'a>(
    record_bytes: &'a [u8],
    file_id: i16,
    page_id: i32,
    slot: u16,
) -> BakResult<ParsedRecord<'a>> {
    let hdr_err = || BakError::InvalidRecord {
        file_id,
        page_id,
        slot,
        detail: "record shorter than 4-byte fixed header",
    };
    let hdr = record_bytes.get(0..MIN_FIXED_LEN).ok_or_else(hdr_err)?;

    let status_a = hdr[0];
    let status_b = hdr[1];
    let record_type = RecordType::from_status_a(status_a);
    if record_type == RecordType::ForwardingStub {
        // A stub is only the address of the moved row, with no fixed length or columns.
        return Ok(ParsedRecord {
            bytes: record_bytes,
            file_id,
            page_id,
            slot,
            status_a,
            status_b,
            record_type,
            fixed_len: MIN_FIXED_LEN,
            num_columns: 0,
            null_bitmap: &[],
            var_col_count: 0,
            var_offsets_bytes: &[],
            var_data_start: MIN_FIXED_LEN,
        });
    }
    let fixed_len = usize::from(read_u16_le(hdr, 2).ok_or_else(hdr_err)?);

    if fixed_len < MIN_FIXED_LEN || fixed_len > record_bytes.len() {
        return Err(BakError::InvalidRecord {
            file_id,
            page_id,
            slot,
            detail: "record fixed_len out of bounds",
        });
    }

    let mut cursor = fixed_len;
    let mut num_columns = 0u16;
    let mut null_bitmap: &'a [u8] = &[];

    if (status_a & STATUS_A_HAS_NULL_BITMAP) != 0 {
        num_columns = read_u16_le(record_bytes, cursor).ok_or(BakError::InvalidRecord {
            file_id,
            page_id,
            slot,
            detail: "truncated column count before NULL bitmap",
        })?;
        if usize::from(num_columns) > MAX_RECORD_COLUMNS {
            return Err(BakError::InvalidRecord {
                file_id,
                page_id,
                slot,
                detail: "record column count exceeds maximum supported cap",
            });
        }
        cursor = cursor.checked_add(2).ok_or(BakError::Overflow {
            context: "record_null_bm_start",
        })?;

        let nb_len = usize::from(num_columns).div_ceil(8);
        let nb_end = cursor.checked_add(nb_len).ok_or(BakError::Overflow {
            context: "record_null_bm_end",
        })?;
        null_bitmap = record_bytes
            .get(cursor..nb_end)
            .ok_or(BakError::InvalidRecord {
                file_id,
                page_id,
                slot,
                detail: "truncated NULL bitmap",
            })?;
        cursor = nb_end;
    }

    let mut var_col_count = 0u16;
    let mut var_offsets_bytes: &'a [u8] = &[];
    let mut var_data_start = cursor;

    if (status_a & STATUS_A_HAS_VARIABLE_COLUMNS) != 0 {
        // Some records have the has-variable flag set only when var columns are present after the
        // NULL bitmap; validate exact bounds.
        var_col_count = read_u16_le(record_bytes, cursor).ok_or(BakError::InvalidRecord {
            file_id,
            page_id,
            slot,
            detail: "truncated variable column count",
        })?;
        if usize::from(var_col_count) > MAX_RECORD_COLUMNS {
            return Err(BakError::InvalidRecord {
                file_id,
                page_id,
                slot,
                detail: "variable column count exceeds maximum supported cap",
            });
        }
        cursor = cursor.checked_add(2).ok_or(BakError::Overflow {
            context: "record_var_offsets_start",
        })?;

        let offs_len = usize::from(var_col_count)
            .checked_mul(2)
            .ok_or(BakError::Overflow {
                context: "record_var_offsets_len",
            })?;
        let offs_end = cursor.checked_add(offs_len).ok_or(BakError::Overflow {
            context: "record_var_offsets_end",
        })?;
        var_offsets_bytes = record_bytes
            .get(cursor..offs_end)
            .ok_or(BakError::InvalidRecord {
                file_id,
                page_id,
                slot,
                detail: "truncated variable column offset array",
            })?;
        var_data_start = offs_end;
    }

    let mut record = ParsedRecord {
        bytes: record_bytes,
        file_id,
        page_id,
        slot,
        status_a,
        status_b,
        record_type,
        fixed_len,
        num_columns,
        null_bitmap,
        var_col_count,
        var_offsets_bytes,
        var_data_start,
    };
    if record_type == RecordType::Forwarded && record.ends_with_back_pointer()? {
        record.var_col_count -= 1;
    }
    Ok(record)
}

impl<'a> ParsedRecord<'a> {
    /// Raw Status A byte (`@ +0`).
    #[must_use]
    pub fn status_a(&self) -> u8 {
        self.status_a
    }

    /// Raw Status B byte (`@ +1`).
    #[must_use]
    pub fn status_b(&self) -> u8 {
        self.status_b
    }

    /// Decoded [`RecordType`].
    #[must_use]
    pub fn record_type(&self) -> RecordType {
        self.record_type
    }

    /// Byte length of the fixed-length region (including the 4-byte record header).
    #[must_use]
    pub fn fixed_len(&self) -> usize {
        self.fixed_len
    }

    /// Total column count recorded before the NULL bitmap (`0` if no NULL bitmap is present).
    #[must_use]
    pub fn num_columns(&self) -> u16 {
        self.num_columns
    }

    /// Number of variable-length columns present in this record's offset array, not counting the
    /// back-pointer of a forwarded record.
    #[must_use]
    pub fn var_col_count(&self) -> u16 {
        self.var_col_count
    }

    fn ends_with_back_pointer(&self) -> BakResult<bool> {
        let Some(last) = usize::from(self.var_col_count).checked_sub(1) else {
            return Ok(false);
        };
        let slice = self.var_slice(last)?;
        Ok(slice.is_complex
            && slice.bytes.len() == FORWARD_BACK_POINTER_SIZE
            && read_u16_le(slice.bytes, 0) == Some(FORWARD_BACK_POINTER_ID))
    }

    /// Check whether a column with 1-based `leaf_null_bit` is `NULL` in this record.
    ///
    /// Returns `false` if `leaf_null_bit == 0` or the column is past the record's column count.
    /// Bitmap bits past that count are not meaningful; see [`Self::predates_column`].
    #[must_use]
    pub fn is_null(&self, leaf_null_bit: u16) -> bool {
        if leaf_null_bit == 0 || leaf_null_bit > self.num_columns {
            return false;
        }
        let bit_index = usize::from(leaf_null_bit - 1);
        let byte_index = bit_index / 8;
        let bit_offset = bit_index % 8;
        self.null_bitmap
            .get(byte_index)
            .is_some_and(|&byte| ((byte >> bit_offset) & 1) != 0)
    }

    /// Whether this record was written before the column with 1-based `leaf_null_bit` was added.
    #[must_use]
    pub fn predates_column(&self, leaf_null_bit: u16) -> bool {
        self.num_columns > 0 && leaf_null_bit > self.num_columns
    }

    /// Slice a fixed-length column at `leaf_offset` of width `len` bytes inside the fixed region.
    ///
    /// # Errors
    /// Returns [`BakError::InvalidRecord`] if `leaf_offset..leaf_offset + len` exceeds `fixed_len`.
    pub fn fixed_slice(&self, leaf_offset: usize, len: usize) -> BakResult<&'a [u8]> {
        let end = leaf_offset.checked_add(len).ok_or(BakError::Overflow {
            context: "record_fixed_slice_end",
        })?;
        if leaf_offset < MIN_FIXED_LEN || end > self.fixed_len {
            return Err(BakError::InvalidRecord {
                file_id: self.file_id,
                page_id: self.page_id,
                slot: self.slot,
                detail: "fixed column slice outside valid fixed region [4..fixed_len)",
            });
        }
        self.bytes
            .get(leaf_offset..end)
            .ok_or(BakError::InvalidRecord {
                file_id: self.file_id,
                page_id: self.page_id,
                slot: self.slot,
                detail: "fixed column slice out of record bounds",
            })
    }

    /// Lazily slice the zero-based `var_index`-th variable-length column (`(-leaf_offset) - 1`).
    ///
    /// If `var_index >= self.var_col_count` (SQL Server omits trailing NULL/empty variable
    /// columns from the offset array), returns an empty non-complex slice.
    ///
    /// # Errors
    /// Returns [`BakError::InvalidRecord`] if the variable-length column offsets are non-monotonic
    /// or extend outside the record buffer.
    pub fn var_slice(&self, var_index: usize) -> BakResult<VarColumnSlice<'a>> {
        if var_index >= usize::from(self.var_col_count) {
            return Ok(VarColumnSlice {
                bytes: &[],
                is_complex: false,
            });
        }

        let start = if var_index == 0 {
            self.var_data_start
        } else {
            let prev_entry = self.read_var_offset_entry(var_index - 1)?;
            usize::from(prev_entry & VAR_OFFSET_MASK)
        };

        let cur_entry = self.read_var_offset_entry(var_index)?;
        let is_complex = (cur_entry & VAR_OFFSET_COMPLEX_FLAG) != 0;
        let end = usize::from(cur_entry & VAR_OFFSET_MASK);

        if start < self.var_data_start || end < start || end > self.bytes.len() {
            return Err(BakError::InvalidRecord {
                file_id: self.file_id,
                page_id: self.page_id,
                slot: self.slot,
                detail: "variable column offset range is invalid or out of bounds",
            });
        }

        let bytes = self.bytes.get(start..end).ok_or(BakError::InvalidRecord {
            file_id: self.file_id,
            page_id: self.page_id,
            slot: self.slot,
            detail: "variable column slice out of bounds",
        })?;

        Ok(VarColumnSlice { bytes, is_complex })
    }

    fn read_var_offset_entry(&self, idx: usize) -> BakResult<u16> {
        let pos = idx.checked_mul(2).ok_or(BakError::Overflow {
            context: "var_offset_entry_pos",
        })?;
        read_u16_le(self.var_offsets_bytes, pos).ok_or(BakError::InvalidRecord {
            file_id: self.file_id,
            page_id: self.page_id,
            slot: self.slot,
            detail: "variable offset entry out of bounds",
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn craft_sample_record() -> Vec<u8> {
        // Primary record with NULL bitmap (0x10) and variable columns (0x20) -> status_a = 0x30.
        // Fixed region: 4-byte header + 4-byte i32 = 8 bytes.
        let mut rec = Vec::new();
        rec.push(0x30); // status_a
        rec.push(0x00); // status_b
        rec.extend_from_slice(&8u16.to_le_bytes()); // fixed_len = 8
        rec.extend_from_slice(&42i32.to_le_bytes()); // fixed col 1 @ offset 4
        // NULL bitmap: 3 columns, col 2 (bit 1) is NULL -> bitmap byte = 0b0000_0010 = 0x02
        rec.extend_from_slice(&3u16.to_le_bytes());
        rec.push(0x02);
        // Variable columns: 2 columns ("", "hello")
        // var_data_start = 8 + 2 + 1 + 2 + 4 = 17
        // var 0: end = 17 (empty), var 1: end = 22 ("hello")
        rec.extend_from_slice(&2u16.to_le_bytes());
        rec.extend_from_slice(&17u16.to_le_bytes());
        rec.extend_from_slice(&22u16.to_le_bytes());
        rec.extend_from_slice(b"hello");
        rec
    }

    #[test]
    fn parses_fixed_null_and_variable_columns() {
        let raw = craft_sample_record();
        let rec = parse_record(&raw, 1, 100, 0).expect("valid record");
        assert_eq!(rec.record_type(), RecordType::Primary);
        assert!(rec.record_type().is_live_data());
        assert!(!rec.is_null(1));
        assert!(rec.is_null(2));
        assert!(!rec.is_null(3));
        assert_eq!(rec.fixed_slice(4, 4).expect("fixed"), &42i32.to_le_bytes());
        assert_eq!(rec.var_slice(0).expect("var 0").bytes, b"");
        assert_eq!(rec.var_slice(1).expect("var 1").bytes, b"hello");
        // Trailing omitted variable column returns empty slice cleanly.
        assert_eq!(rec.var_slice(5).expect("var 5").bytes, b"");
    }

    #[test]
    fn rejects_truncated_and_non_monotonic_records() {
        assert!(matches!(
            parse_record(&[0x30, 0x00], 1, 1, 0),
            Err(BakError::InvalidRecord { .. })
        ));

        let mut bad = craft_sample_record();
        // Corrupt var 1 end offset to be smaller than var 0 end offset (17 -> 10).
        bad[15..17].copy_from_slice(&10u16.to_le_bytes());
        let rec = parse_record(&bad, 1, 1, 0).expect("header parses");
        assert!(matches!(
            rec.var_slice(1),
            Err(BakError::InvalidRecord { .. })
        ));
        assert!(matches!(
            rec.fixed_slice(0, 4),
            Err(BakError::InvalidRecord { .. })
        ));
    }
}
