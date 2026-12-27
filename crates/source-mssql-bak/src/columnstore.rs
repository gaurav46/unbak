//! Clean-room SQL Server Columnstore Segment & Dictionary Reader (`CSSEG` / `CSDICT`),
//! bounded row-slice Arrow decoder under [`ByteBudget`], and deterministic
//! [`PartitionSpec::Columnstore`] rowgroup partitioning.
//!
//! Reference:
//! - Microsoft SQL Server Documentation (*Columnstore Indexes: Architecture*, *Columnstore
//!   Indexes — Data Loading Guidance*).
//! - Clean-room specification in `docs/formats/mssql-columnstore.md` (ADR 0007).
//!
//! # Invariants
//! - `#![forbid(unsafe_code)]`, checked arithmetic, and `.get(a..b)` bounds checks throughout.
//! - Mandatory projection pushdown (ADR 0006): unselected column segments are never parsed,
//!   bit-unpacked, or dictionary-resolved.
//! - Rowgroups are decoded in bounded row slices (`slice_rows`), acquiring [`ByteBudget`] permits
//!   before allocating Arrow arrays so peak memory remains flat even for full 1,048,576-row
//!   columnstore rowgroups.
//! - Rowgroup partition planning emits deterministic data-only [`PartitionSpec::Columnstore`]
//!   bounds (ADR 0010).

use std::collections::BTreeMap;
use std::sync::Arc;

use arrow_array::builder::{
    BinaryBuilder, BooleanBuilder, Date32Builder, Float64Builder, Int32Builder, Int64Builder,
    StringBuilder, TimestampMicrosecondBuilder,
};
use arrow_array::{ArrayRef, RecordBatch};
use arrow_schema::SchemaRef;
use tokio_util::sync::CancellationToken;
use unbak_core::{
    BudgetPermit, ByteBudget, Error as CoreError, Partition, PartitionSpec, Projection, Selection,
};
use unbak_types::LogicalType;

use crate::error::{BakError, BakResult};

/// 4-byte magic identifying a clean-room columnstore segment payload.
pub const SEGMENT_MAGIC: [u8; 4] = *b"CSSG";

/// 4-byte magic identifying a clean-room columnstore dictionary payload.
pub const DICTIONARY_MAGIC: [u8; 4] = *b"CSDC";

/// Fixed byte size of the columnstore segment header (`56` bytes).
pub const SEGMENT_HEADER_SIZE: usize = 56;

/// Fixed byte size of the columnstore dictionary header (`12` bytes).
pub const DICTIONARY_HEADER_SIZE: usize = 12;

/// Maximum rows allowed in a single SQL Server columnstore rowgroup (`2^20 = 1,048,576`).
pub const MAX_ROWGROUP_ROWS: u32 = 1_048_576;

/// Maximum RLE runs accepted in a single columnstore segment (loop cap).
pub const MAX_RLE_RUNS: usize = 1_048_576;

/// Maximum dictionary entries accepted in a single columnstore dictionary (loop cap).
pub const MAX_DICTIONARY_ENTRIES: usize = 1_048_576;

/// Hard upper bound on total byte size of a single columnstore dictionary (64 MiB).
pub const MAX_DICTIONARY_BYTES: usize = 64 * 1024 * 1024;

/// Maximum Arrow `Utf8`/`Binary` buffer offset (`i32::MAX` bytes).
const MAX_ARROW_BYTE_OFFSET: usize = 0x7fff_ffff;

/// Segment header flag bit 0 (`0x01`): an explicit validity/NULL bitmap precedes the payload.
pub const SEGMENT_FLAG_HAS_NULL_BITMAP: u8 = 0x01;

/// Encoding algorithm of a SQL Server columnstore column segment.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ColumnstoreEncoding {
    /// Bit-packed unsigned offsets (`bit_width` in `0..=64`) added to signed `base_value`.
    ValueBitPacked {
        /// Bit width per row (`0..=64`).
        bit_width: u8,
        /// Base offset added to each unpacked unsigned code.
        base_value: i64,
    },
    /// Bit-packed unsigned dictionary IDs (`bit_width` in `0..=32`) indexing a
    /// [`ColumnstoreDictionary`].
    DictionaryBitPacked {
        /// Bit width per dictionary ID (`0..=32`).
        bit_width: u8,
    },
    /// Run-Length Encoded `(value_offset, run_length)` pairs added to signed `base_value`.
    ValueRle {
        /// Base offset added to each run's unsigned code.
        base_value: i64,
    },
    /// Run-Length Encoded `(dict_id, run_length)` pairs indexing a [`ColumnstoreDictionary`].
    DictionaryRle,
}

/// Parsed 56-byte columnstore segment header including min/max metadata for segment elimination.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ColumnstoreSegmentHeader {
    /// Segment identifier within the columnstore partition.
    pub segment_id: u32,
    /// 1-based SQL Server `column_id`.
    pub column_id: i32,
    /// Zero-based rowgroup identifier.
    pub rowgroup_id: u64,
    /// Number of logical rows in this segment (`<= MAX_ROWGROUP_ROWS`).
    pub row_count: u32,
    /// Whether an explicit validity bitmap (`1` = non-null, `0` = null) precedes the payload.
    pub has_null_bitmap: bool,
    /// Segment encoding algorithm and parameters.
    pub encoding: ColumnstoreEncoding,
    /// Minimum value stored in this segment (for segment elimination).
    pub min_value: i64,
    /// Maximum value stored in this segment (for segment elimination).
    pub max_value: i64,
    /// Declared byte length of the encoded payload following the optional null bitmap.
    pub payload_len: u32,
}

/// Parsed columnstore primary or local dictionary table.
#[derive(Debug, Clone, PartialEq)]
pub enum ColumnstoreDictionary {
    /// 64-bit signed integer dictionary (used by `int`, `bigint`, `date`, `datetime*`, etc.).
    Int64(Vec<i64>),
    /// 64-bit floating-point dictionary (`float` / `real`).
    Float64(Vec<f64>),
    /// UTF-8 string dictionary (`varchar` / `nvarchar` / `char` / `nchar`) stored in a single
    /// contiguous buffer with `u32` byte offsets (`offsets.len() == entry_count + 1`).
    Utf8 {
        /// Concatenated UTF-8 bytes of all dictionary entries.
        data: String,
        /// Byte offset boundaries (`offsets[i]..offsets[i + 1]` is entry `i`).
        offsets: Vec<u32>,
    },
    /// Raw binary dictionary (`varbinary` / `binary`) stored in a single contiguous buffer with
    /// `u32` byte offsets (`offsets.len() == entry_count + 1`).
    Binary {
        /// Concatenated raw bytes of all dictionary entries.
        data: Vec<u8>,
        /// Byte offset boundaries (`offsets[i]..offsets[i + 1]` is entry `i`).
        offsets: Vec<u32>,
    },
}

impl ColumnstoreDictionary {
    /// Build a flat UTF-8 dictionary from an iterator of string slices.
    ///
    /// # Errors
    /// Returns [`BakError::Overflow`] if the total byte length exceeds `u32::MAX`.
    pub fn from_utf8<I, S>(entries: I) -> BakResult<Self>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
    {
        let iter = entries.into_iter();
        let (lower, _) = iter.size_hint();
        let mut data = String::new();
        let mut offsets = Vec::with_capacity(lower.saturating_add(1));
        offsets.push(0);
        for entry in iter {
            data.push_str(entry.as_ref());
            let end = u32::try_from(data.len()).map_err(|_| BakError::Overflow {
                context: "columnstore_utf8_dict_offset",
            })?;
            offsets.push(end);
        }
        Ok(Self::Utf8 { data, offsets })
    }

    /// Build a flat binary dictionary from an iterator of byte slices.
    ///
    /// # Errors
    /// Returns [`BakError::Overflow`] if the total byte length exceeds `u32::MAX`.
    pub fn from_binary<I, B>(entries: I) -> BakResult<Self>
    where
        I: IntoIterator<Item = B>,
        B: AsRef<[u8]>,
    {
        let iter = entries.into_iter();
        let (lower, _) = iter.size_hint();
        let mut data = Vec::new();
        let mut offsets = Vec::with_capacity(lower.saturating_add(1));
        offsets.push(0);
        for entry in iter {
            data.extend_from_slice(entry.as_ref());
            let end = u32::try_from(data.len()).map_err(|_| BakError::Overflow {
                context: "columnstore_binary_dict_offset",
            })?;
            offsets.push(end);
        }
        Ok(Self::Binary { data, offsets })
    }

    /// Number of entries in this dictionary.
    #[must_use]
    pub fn len(&self) -> usize {
        match self {
            Self::Int64(v) => v.len(),
            Self::Float64(v) => v.len(),
            Self::Utf8 { offsets, .. } | Self::Binary { offsets, .. } => {
                offsets.len().saturating_sub(1)
            }
        }
    }

    /// Returns `true` if this dictionary has zero entries.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Look up UTF-8 entry `idx` from a [`Self::Utf8`] dictionary.
    ///
    /// # Errors
    /// Returns [`BakError::InvalidColumnstore`] if this dictionary is not `Utf8`, `idx` is out of
    /// bounds, or offset boundaries are invalid.
    pub fn get_utf8(&self, idx: usize) -> BakResult<&str> {
        let Self::Utf8 { data, offsets } = self else {
            return Err(BakError::InvalidColumnstore {
                detail: "columnstore dictionary kind does not match projected LogicalType",
            });
        };
        lookup_flat_utf8(data, offsets, idx)
    }

    /// Look up binary entry `idx` from a [`Self::Binary`] dictionary.
    ///
    /// # Errors
    /// Returns [`BakError::InvalidColumnstore`] if this dictionary is not `Binary`, `idx` is out
    /// of bounds, or offset boundaries are invalid.
    pub fn get_binary(&self, idx: usize) -> BakResult<&[u8]> {
        let Self::Binary { data, offsets } = self else {
            return Err(BakError::InvalidColumnstore {
                detail: "columnstore dictionary kind does not match projected LogicalType",
            });
        };
        lookup_flat_binary(data, offsets, idx)
    }

    /// Parse a binary [`ColumnstoreDictionary`] payload while reserving memory from `budget`.
    ///
    /// # Errors
    /// Returns [`BakError::InvalidColumnstore`], [`BakError::DecompressionBomb`], or
    /// [`BakError::Core`] (`BudgetExceeded`).
    #[expect(clippy::too_many_lines)]
    pub fn parse_budgeted(bytes: &[u8], budget: &ByteBudget) -> BakResult<(Self, BudgetPermit)> {
        if bytes.len() > MAX_DICTIONARY_BYTES {
            return Err(BakError::DecompressionBomb {
                context: "columnstore_dictionary_bytes",
                actual: bytes.len(),
                limit: MAX_DICTIONARY_BYTES,
            });
        }
        let hdr = bytes
            .get(0..DICTIONARY_HEADER_SIZE)
            .ok_or(BakError::InvalidColumnstore {
                detail: "dictionary truncated before 12-byte header",
            })?;
        if hdr.get(0..4) != Some(DICTIONARY_MAGIC.as_slice()) {
            return Err(BakError::InvalidColumnstore {
                detail: "invalid columnstore dictionary magic (expected CSDC)",
            });
        }
        if hdr[4] != 1 {
            return Err(BakError::UnsupportedFeature {
                detail: "unsupported columnstore dictionary version",
            });
        }
        let value_kind = hdr[5];
        let entry_count = usize::try_from(u32::from_le_bytes([hdr[8], hdr[9], hdr[10], hdr[11]]))
            .map_err(|_| BakError::Overflow {
            context: "columnstore_dict_entry_count",
        })?;
        if entry_count > MAX_DICTIONARY_ENTRIES {
            return Err(BakError::DecompressionBomb {
                context: "columnstore_dict_entries",
                actual: entry_count,
                limit: MAX_DICTIONARY_ENTRIES,
            });
        }

        let body = bytes
            .get(DICTIONARY_HEADER_SIZE..)
            .ok_or(BakError::InvalidColumnstore {
                detail: "dictionary body missing",
            })?;

        let overhead_bytes = match value_kind {
            1 | 2 => entry_count.checked_mul(8).ok_or(BakError::Overflow {
                context: "columnstore_dict_reserve",
            })?,
            3 | 4 => entry_count
                .checked_add(1)
                .and_then(|n| n.checked_mul(std::mem::size_of::<u32>()))
                .ok_or(BakError::Overflow {
                    context: "columnstore_dict_reserve",
                })?,
            _ => {
                return Err(BakError::InvalidColumnstore {
                    detail: "unrecognized columnstore dictionary value_kind",
                });
            }
        };
        let reserve_bytes = body
            .len()
            .checked_add(overhead_bytes)
            .ok_or(BakError::Overflow {
                context: "columnstore_dict_reserve_total",
            })?;
        let permit = budget
            .try_acquire(reserve_bytes)?
            .ok_or(CoreError::BudgetExceeded {
                requested: reserve_bytes,
                capacity: budget.capacity(),
            })?;

        let dict = match value_kind {
            1 => {
                let needed = entry_count.checked_mul(8).ok_or(BakError::Overflow {
                    context: "dict_i64_bytes",
                })?;
                let slice = body.get(0..needed).ok_or(BakError::InvalidColumnstore {
                    detail: "Int64 dictionary truncated",
                })?;
                let mut vals = Vec::with_capacity(entry_count);
                for chunk in slice.as_chunks::<8>().0 {
                    vals.push(i64::from_le_bytes(*chunk));
                }
                Self::Int64(vals)
            }
            2 => {
                let needed = entry_count.checked_mul(8).ok_or(BakError::Overflow {
                    context: "dict_f64_bytes",
                })?;
                let slice = body.get(0..needed).ok_or(BakError::InvalidColumnstore {
                    detail: "Float64 dictionary truncated",
                })?;
                let mut vals = Vec::with_capacity(entry_count);
                for chunk in slice.as_chunks::<8>().0 {
                    vals.push(f64::from_le_bytes(*chunk));
                }
                Self::Float64(vals)
            }
            3 => {
                let data_cap = body.len().saturating_sub(entry_count.saturating_mul(4));
                let mut data = String::with_capacity(data_cap);
                let mut offsets = Vec::with_capacity(entry_count + 1);
                offsets.push(0);
                let mut off = 0usize;
                for _ in 0..entry_count {
                    let (val_bytes, next_off) = read_var_dict_entry(body, off)?;
                    let s = std::str::from_utf8(val_bytes).map_err(|_| {
                        BakError::InvalidColumnstore {
                            detail: "UTF-8 dictionary entry contains invalid UTF-8",
                        }
                    })?;
                    data.push_str(s);
                    let end = u32::try_from(data.len()).map_err(|_| BakError::Overflow {
                        context: "columnstore_utf8_dict_offset",
                    })?;
                    offsets.push(end);
                    off = next_off;
                }
                Self::Utf8 { data, offsets }
            }
            4 => {
                let data_cap = body.len().saturating_sub(entry_count.saturating_mul(4));
                let mut data = Vec::with_capacity(data_cap);
                let mut offsets = Vec::with_capacity(entry_count + 1);
                offsets.push(0);
                let mut off = 0usize;
                for _ in 0..entry_count {
                    let (val_bytes, next_off) = read_var_dict_entry(body, off)?;
                    data.extend_from_slice(val_bytes);
                    let end = u32::try_from(data.len()).map_err(|_| BakError::Overflow {
                        context: "columnstore_binary_dict_offset",
                    })?;
                    offsets.push(end);
                    off = next_off;
                }
                Self::Binary { data, offsets }
            }
            _ => {
                return Err(BakError::InvalidColumnstore {
                    detail: "unrecognized columnstore dictionary value_kind",
                });
            }
        };

        Ok((dict, permit))
    }

    /// Encode this dictionary into the binary `CSDC` wire representation (for synthetic tests).
    ///
    /// # Errors
    /// Returns [`BakError::Overflow`] if entry count or item length exceeds `u32::MAX`.
    #[cfg(any(test, feature = "test-support"))]
    pub fn to_bytes(&self) -> BakResult<Vec<u8>> {
        let value_kind: u8 = match self {
            Self::Int64(_) => 1,
            Self::Float64(_) => 2,
            Self::Utf8 { .. } => 3,
            Self::Binary { .. } => 4,
        };
        let entry_count = u32::try_from(self.len()).map_err(|_| BakError::Overflow {
            context: "encode_dict_count",
        })?;
        let mut out = Vec::with_capacity(DICTIONARY_HEADER_SIZE);
        out.extend_from_slice(&DICTIONARY_MAGIC);
        out.push(1); // version
        out.push(value_kind);
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&entry_count.to_le_bytes());

        match self {
            Self::Int64(vals) => {
                for &v in vals {
                    out.extend_from_slice(&v.to_le_bytes());
                }
            }
            Self::Float64(vals) => {
                for &v in vals {
                    out.extend_from_slice(&v.to_le_bytes());
                }
            }
            Self::Utf8 { data, offsets } => {
                for i in 0..self.len() {
                    let s = lookup_flat_utf8(data, offsets, i)?;
                    let len = u32::try_from(s.len()).map_err(|_| BakError::Overflow {
                        context: "encode_dict_str_len",
                    })?;
                    out.extend_from_slice(&len.to_le_bytes());
                    out.extend_from_slice(s.as_bytes());
                }
            }
            Self::Binary { data, offsets } => {
                for i in 0..self.len() {
                    let b = lookup_flat_binary(data, offsets, i)?;
                    let len = u32::try_from(b.len()).map_err(|_| BakError::Overflow {
                        context: "encode_dict_bin_len",
                    })?;
                    out.extend_from_slice(&len.to_le_bytes());
                    out.extend_from_slice(b);
                }
            }
        }
        Ok(out)
    }
}

/// Zero-copy validated view of a single SQL Server columnstore column segment.
#[derive(Debug, Clone, Copy)]
pub struct ColumnstoreSegment<'a> {
    header: ColumnstoreSegmentHeader,
    null_bitmap: Option<&'a [u8]>,
    payload: &'a [u8],
}

impl<'a> ColumnstoreSegment<'a> {
    /// Parse and validate a columnstore segment header, optional null bitmap, and payload slice.
    ///
    /// Does not expand any rows eagerly; decoding occurs lazily in bounded slices via
    /// [`Self::decode_slice_to_arrow`].
    ///
    /// # Errors
    /// Returns [`BakError::InvalidColumnstore`], [`BakError::UnsupportedFeature`], or
    /// [`BakError::DecompressionBomb`] on malformed headers, invalid bit widths, or truncated
    /// buffers.
    #[expect(clippy::too_many_lines)]
    pub fn parse(bytes: &'a [u8]) -> BakResult<Self> {
        let hdr = bytes
            .get(0..SEGMENT_HEADER_SIZE)
            .ok_or(BakError::InvalidColumnstore {
                detail: "columnstore segment shorter than 56-byte header",
            })?;
        if hdr.get(0..4) != Some(SEGMENT_MAGIC.as_slice()) {
            return Err(BakError::InvalidColumnstore {
                detail: "invalid columnstore segment magic (expected CSSG)",
            });
        }
        if hdr[4] != 1 {
            return Err(BakError::UnsupportedFeature {
                detail: "unsupported columnstore segment version",
            });
        }

        let encoding_tag = hdr[5];
        let bit_width = hdr[6];
        let flags = hdr[7];
        let segment_id = u32::from_le_bytes([hdr[8], hdr[9], hdr[10], hdr[11]]);
        let column_id = i32::from_le_bytes([hdr[12], hdr[13], hdr[14], hdr[15]]);
        let rowgroup_id = u64::from_le_bytes([
            hdr[16], hdr[17], hdr[18], hdr[19], hdr[20], hdr[21], hdr[22], hdr[23],
        ]);
        let row_count = u32::from_le_bytes([hdr[24], hdr[25], hdr[26], hdr[27]]);
        if row_count > MAX_ROWGROUP_ROWS {
            return Err(BakError::DecompressionBomb {
                context: "columnstore_row_count",
                actual: usize::try_from(row_count).unwrap_or(usize::MAX),
                limit: usize::try_from(MAX_ROWGROUP_ROWS).unwrap_or(usize::MAX),
            });
        }

        let base_value = i64::from_le_bytes([
            hdr[28], hdr[29], hdr[30], hdr[31], hdr[32], hdr[33], hdr[34], hdr[35],
        ]);
        let min_value = i64::from_le_bytes([
            hdr[36], hdr[37], hdr[38], hdr[39], hdr[40], hdr[41], hdr[42], hdr[43],
        ]);
        let max_value = i64::from_le_bytes([
            hdr[44], hdr[45], hdr[46], hdr[47], hdr[48], hdr[49], hdr[50], hdr[51],
        ]);
        let payload_len = u32::from_le_bytes([hdr[52], hdr[53], hdr[54], hdr[55]]);

        let encoding = match encoding_tag {
            1 => {
                if bit_width > 64 {
                    return Err(BakError::InvalidColumnstore {
                        detail: "ValueBitPacked bit_width exceeds 64 bits",
                    });
                }
                ColumnstoreEncoding::ValueBitPacked {
                    bit_width,
                    base_value,
                }
            }
            2 => {
                if bit_width > 32 {
                    return Err(BakError::InvalidColumnstore {
                        detail: "DictionaryBitPacked bit_width exceeds 32 bits",
                    });
                }
                ColumnstoreEncoding::DictionaryBitPacked { bit_width }
            }
            3 => ColumnstoreEncoding::ValueRle { base_value },
            4 => ColumnstoreEncoding::DictionaryRle,
            _ => {
                return Err(BakError::InvalidColumnstore {
                    detail: "unrecognized columnstore segment encoding_tag",
                });
            }
        };

        let has_null_bitmap = (flags & SEGMENT_FLAG_HAS_NULL_BITMAP) != 0;
        let rows_usize = usize::try_from(row_count).map_err(|_| BakError::Overflow {
            context: "columnstore_rows_usize",
        })?;
        let bitmap_bytes = if has_null_bitmap {
            rows_usize.div_ceil(8)
        } else {
            0
        };

        let payload_start =
            SEGMENT_HEADER_SIZE
                .checked_add(bitmap_bytes)
                .ok_or(BakError::Overflow {
                    context: "columnstore_payload_start",
                })?;
        let null_bitmap = if has_null_bitmap {
            Some(bytes.get(SEGMENT_HEADER_SIZE..payload_start).ok_or(
                BakError::InvalidColumnstore {
                    detail: "columnstore segment null bitmap truncated",
                },
            )?)
        } else {
            None
        };

        let payload_len_usize = usize::try_from(payload_len).map_err(|_| BakError::Overflow {
            context: "columnstore_payload_len",
        })?;
        let payload_end =
            payload_start
                .checked_add(payload_len_usize)
                .ok_or(BakError::Overflow {
                    context: "columnstore_payload_end",
                })?;
        let payload =
            bytes
                .get(payload_start..payload_end)
                .ok_or(BakError::InvalidColumnstore {
                    detail: "columnstore segment payload truncated",
                })?;

        // Validate payload structural sufficiency for bit-packed or RLE encodings.
        match encoding {
            ColumnstoreEncoding::ValueBitPacked { bit_width, .. }
            | ColumnstoreEncoding::DictionaryBitPacked { bit_width } => {
                let total_bits =
                    rows_usize
                        .checked_mul(usize::from(bit_width))
                        .ok_or(BakError::Overflow {
                            context: "columnstore_bitpack_bits",
                        })?;
                let required_bytes = total_bits.div_ceil(8);
                if payload.len() < required_bytes {
                    return Err(BakError::InvalidColumnstore {
                        detail: "bit-packed columnstore payload shorter than required bit width",
                    });
                }
            }
            ColumnstoreEncoding::ValueRle { .. } | ColumnstoreEncoding::DictionaryRle => {
                let rc_raw = payload.get(0..4).ok_or(BakError::InvalidColumnstore {
                    detail: "RLE segment missing 4-byte run_count",
                })?;
                let run_count = usize::try_from(u32::from_le_bytes([
                    rc_raw[0], rc_raw[1], rc_raw[2], rc_raw[3],
                ]))
                .map_err(|_| BakError::Overflow {
                    context: "columnstore_rle_run_count",
                })?;
                if run_count > MAX_RLE_RUNS {
                    return Err(BakError::DecompressionBomb {
                        context: "columnstore_rle_runs",
                        actual: run_count,
                        limit: MAX_RLE_RUNS,
                    });
                }
                let needed = 4usize
                    .checked_add(run_count.checked_mul(12).ok_or(BakError::Overflow {
                        context: "columnstore_rle_bytes",
                    })?)
                    .ok_or(BakError::Overflow {
                        context: "columnstore_rle_total",
                    })?;
                if payload.len() < needed {
                    return Err(BakError::InvalidColumnstore {
                        detail: "RLE columnstore payload truncated before declared run_count",
                    });
                }
            }
        }

        Ok(Self {
            header: ColumnstoreSegmentHeader {
                segment_id,
                column_id,
                rowgroup_id,
                row_count,
                has_null_bitmap,
                encoding,
                min_value,
                max_value,
                payload_len,
            },
            null_bitmap,
            payload,
        })
    }

    /// Borrow the parsed [`ColumnstoreSegmentHeader`].
    #[must_use]
    pub const fn header(&self) -> &ColumnstoreSegmentHeader {
        &self.header
    }

    /// Returns `true` if logical row `row_idx` is valid (non-null).
    #[must_use]
    pub fn is_valid(&self, row_idx: usize) -> bool {
        let Some(bmp) = self.null_bitmap else {
            return true;
        };
        let byte_idx = row_idx / 8;
        let bit = row_idx % 8;
        bmp.get(byte_idx)
            .is_some_and(|&byte| ((byte >> bit) & 1) != 0)
    }

    /// Decode ONLY the bounded row slice `[start_row .. start_row + slice_rows)` into an Arrow
    /// [`ArrayRef`], reserving estimated output memory from `budget` before allocating.
    ///
    /// # Errors
    /// Returns [`BakError::InvalidColumnstore`], [`BakError::UnsupportedFeature`], or
    /// [`BakError::Core`] (`BudgetExceeded`).
    pub fn decode_slice_to_arrow(
        &self,
        logical_type: &LogicalType,
        dictionary: Option<&ColumnstoreDictionary>,
        start_row: usize,
        slice_rows: usize,
        budget: &ByteBudget,
    ) -> BakResult<(ArrayRef, BudgetPermit)> {
        self.decode_slice_to_arrow_internal(
            logical_type,
            start_row,
            slice_rows,
            budget,
            SliceDecodeOptions {
                dictionary,
                max_var_len: compute_dict_max_var_len(logical_type, dictionary),
                rle_cursor: None,
                codes_scratch: None,
            },
        )
    }

    fn decode_slice_to_arrow_internal(
        &self,
        logical_type: &LogicalType,
        start_row: usize,
        slice_rows: usize,
        budget: &ByteBudget,
        options: SliceDecodeOptions<'_>,
    ) -> BakResult<(ArrayRef, BudgetPermit)> {
        let total_rows =
            usize::try_from(self.header.row_count).map_err(|_| BakError::Overflow {
                context: "columnstore_total_rows",
            })?;
        let end_row = start_row
            .checked_add(slice_rows)
            .ok_or(BakError::Overflow {
                context: "columnstore_slice_end",
            })?;
        if end_row > total_rows {
            return Err(BakError::InvalidColumnstore {
                detail: "requested row slice exceeds segment row_count",
            });
        }

        // Unpack ONLY the codes for `[start_row..end_row)` into a bounded buffer accounted in ByteBudget.
        let est_array_bytes = estimate_arrow_slice_bytes_with_max_var_len(
            logical_type,
            slice_rows,
            options.max_var_len,
        )?;
        let (code_bytes, reserve_total) = if options.codes_scratch.is_some() {
            (0usize, est_array_bytes)
        } else {
            let cb = slice_rows.checked_mul(8).ok_or(BakError::Overflow {
                context: "columnstore_codes_bytes",
            })?;
            let total = cb.checked_add(est_array_bytes).ok_or(BakError::Overflow {
                context: "columnstore_reserve_total",
            })?;
            (cb, total)
        };
        let mut permit = budget
            .try_acquire(reserve_total)?
            .ok_or(CoreError::BudgetExceeded {
                requested: reserve_total,
                capacity: budget.capacity(),
            })?;

        let mut owned_codes: Option<Vec<u64>> = None;
        let codes: &mut Vec<u64> = if let Some(scratch) = options.codes_scratch {
            scratch.clear();
            scratch
        } else {
            owned_codes.insert(Vec::with_capacity(slice_rows))
        };
        match self.header.encoding {
            ColumnstoreEncoding::ValueBitPacked { bit_width, .. }
            | ColumnstoreEncoding::DictionaryBitPacked { bit_width } => {
                unpack_bitpacked_slice(self.payload, bit_width, start_row, slice_rows, codes)?;
            }
            ColumnstoreEncoding::ValueRle { .. } | ColumnstoreEncoding::DictionaryRle => {
                if let Some(cursor) = options.rle_cursor {
                    unpack_rle_slice_with_cursor(
                        self.payload,
                        cursor,
                        start_row,
                        slice_rows,
                        codes,
                    )?;
                } else {
                    unpack_rle_slice(self.payload, total_rows, start_row, slice_rows, codes)?;
                }
            }
        }

        let array: ArrayRef = match self.header.encoding {
            ColumnstoreEncoding::ValueBitPacked { base_value, .. }
            | ColumnstoreEncoding::ValueRle { base_value } => {
                build_value_arrow_array(logical_type, self, start_row, codes, base_value)?
            }
            ColumnstoreEncoding::DictionaryBitPacked { .. }
            | ColumnstoreEncoding::DictionaryRle => {
                let dict = options.dictionary.ok_or(BakError::InvalidColumnstore {
                    detail: "dictionary-encoded segment requires a ColumnstoreDictionary",
                })?;
                build_dict_arrow_array(logical_type, self, start_row, codes, dict)?
            }
        };

        // Release standalone `codes` scratch reservation (if owned); retain permit for the returned Arrow array.
        drop(owned_codes);
        if code_bytes > 0 {
            permit.release(code_bytes)?;
        }

        Ok((array, permit))
    }
}

/// Zero-allocation incremental cursor tracking position across RLE runs during sequential
/// rowgroup slice streaming.
#[derive(Debug, Clone, Copy)]
struct RleSliceCursor {
    run_count: usize,
    next_run_idx: usize,
    next_pos: usize,
    row_cursor: usize,
    current_code: u64,
    remaining_in_run: usize,
}

impl RleSliceCursor {
    const fn new(run_count: usize) -> Self {
        Self {
            run_count,
            next_run_idx: 0,
            next_pos: 4,
            row_cursor: 0,
            current_code: 0,
            remaining_in_run: 0,
        }
    }
}

struct SliceDecodeOptions<'a> {
    dictionary: Option<&'a ColumnstoreDictionary>,
    max_var_len: Option<usize>,
    rle_cursor: Option<&'a mut RleSliceCursor>,
    codes_scratch: Option<&'a mut Vec<u64>>,
}

fn flat_entry_bounds(offsets: &[u32], idx: usize) -> BakResult<(usize, usize)> {
    let next_idx = idx.checked_add(1).ok_or(BakError::InvalidColumnstore {
        detail: "dictionary index out of bounds",
    })?;
    let (&start, &end) =
        offsets
            .get(idx)
            .zip(offsets.get(next_idx))
            .ok_or(BakError::InvalidColumnstore {
                detail: "dictionary index out of bounds",
            })?;
    let start = usize::try_from(start).map_err(|_| BakError::Overflow {
        context: "columnstore_dict_offset_start",
    })?;
    let end = usize::try_from(end).map_err(|_| BakError::Overflow {
        context: "columnstore_dict_offset_end",
    })?;
    Ok((start, end))
}

fn lookup_flat_utf8<'a>(data: &'a str, offsets: &[u32], idx: usize) -> BakResult<&'a str> {
    let (start, end) = flat_entry_bounds(offsets, idx)?;
    data.get(start..end).ok_or(BakError::InvalidColumnstore {
        detail: "UTF-8 dictionary offset out of bounds",
    })
}

fn lookup_flat_binary<'a>(data: &'a [u8], offsets: &[u32], idx: usize) -> BakResult<&'a [u8]> {
    let (start, end) = flat_entry_bounds(offsets, idx)?;
    data.get(start..end).ok_or(BakError::InvalidColumnstore {
        detail: "binary dictionary offset out of bounds",
    })
}

fn dict_code_to_index(code: u64) -> BakResult<usize> {
    usize::try_from(code).map_err(|_| BakError::InvalidColumnstore {
        detail: "dictionary index exceeds usize",
    })
}

fn read_var_dict_entry(body: &[u8], off: usize) -> BakResult<(&[u8], usize)> {
    let len_end = off.checked_add(4).ok_or(BakError::Overflow {
        context: "dict_var_len_end",
    })?;
    let len_b = body.get(off..len_end).ok_or(BakError::InvalidColumnstore {
        detail: "variable dictionary truncated at entry length",
    })?;
    let len = usize::try_from(u32::from_le_bytes([len_b[0], len_b[1], len_b[2], len_b[3]]))
        .map_err(|_| BakError::Overflow {
            context: "dict_var_entry_len",
        })?;
    let val_end = len_end.checked_add(len).ok_or(BakError::Overflow {
        context: "dict_var_val_end",
    })?;
    let val_bytes = body
        .get(len_end..val_end)
        .ok_or(BakError::InvalidColumnstore {
            detail: "variable dictionary entry payload truncated",
        })?;
    Ok((val_bytes, val_end))
}

fn compute_dict_max_var_len(
    logical_type: &LogicalType,
    dictionary: Option<&ColumnstoreDictionary>,
) -> Option<usize> {
    match (logical_type, dictionary) {
        (LogicalType::Utf8, Some(ColumnstoreDictionary::Utf8 { offsets, .. }))
        | (LogicalType::Binary, Some(ColumnstoreDictionary::Binary { offsets, .. }))
            if offsets.len() > 1 =>
        {
            offsets
                .array_windows()
                .map(|&[prev, next]| {
                    usize::try_from(next.saturating_sub(prev)).unwrap_or(usize::MAX)
                })
                .max()
        }
        _ => None,
    }
}

fn estimate_arrow_slice_bytes_with_max_var_len(
    logical_type: &LogicalType,
    slice_rows: usize,
    max_var_len: Option<usize>,
) -> BakResult<usize> {
    let (per_row, is_var_i32_offset): (usize, bool) = match logical_type {
        LogicalType::Boolean => (1, false),
        LogicalType::Int32 | LogicalType::Date32 => (4, false),
        LogicalType::Int64 | LogicalType::Float64 | LogicalType::TimestampMicrosecond => (8, false),
        LogicalType::Utf8 | LogicalType::Binary => {
            let max_len = max_var_len.unwrap_or(28);
            (max_len.saturating_add(4), true)
        }
        _ => (16, false),
    };
    let data = slice_rows.checked_mul(per_row).ok_or(BakError::Overflow {
        context: "columnstore_est_arrow_bytes",
    })?;
    if is_var_i32_offset && data > MAX_ARROW_BYTE_OFFSET {
        return Err(BakError::DecompressionBomb {
            context: "columnstore_arrow_i32_offset_limit",
            actual: data,
            limit: MAX_ARROW_BYTE_OFFSET,
        });
    }
    let validity = slice_rows.div_ceil(8);
    data.checked_add(validity).ok_or(BakError::Overflow {
        context: "columnstore_est_arrow_total",
    })
}

fn unpack_bitpacked_slice(
    payload: &[u8],
    bit_width: u8,
    start_row: usize,
    slice_rows: usize,
    out: &mut Vec<u64>,
) -> BakResult<()> {
    if bit_width > 64 {
        return Err(BakError::InvalidColumnstore {
            detail: "bit-packed bit_width exceeds 64",
        });
    }
    let bw = usize::from(bit_width);
    let end_row = start_row
        .checked_add(slice_rows)
        .ok_or(BakError::Overflow {
            context: "bitpack_end_row",
        })?;
    let end_bits = end_row.checked_mul(bw).ok_or(BakError::Overflow {
        context: "bitpack_end_bits",
    })?;
    let required_bytes = end_bits.div_ceil(8);
    if payload.len() < required_bytes {
        return Err(BakError::InvalidColumnstore {
            detail: "bit-packed payload out of bounds",
        });
    }
    if slice_rows == 0 {
        return Ok(());
    }
    if bw == 0 {
        let new_len = out
            .len()
            .checked_add(slice_rows)
            .ok_or(BakError::Overflow {
                context: "bitpack_out_len",
            })?;
        out.resize(new_len, 0);
        return Ok(());
    }

    out.reserve(slice_rows);
    match bit_width {
        8 => {
            out.extend(payload[start_row..end_row].iter().map(|&b| u64::from(b)));
        }
        16 => {
            let start_byte = start_row * 2;
            let end_byte = end_row * 2;
            out.extend(
                payload[start_byte..end_byte]
                    .as_chunks::<2>()
                    .0
                    .iter()
                    .map(|&c| u64::from(u16::from_le_bytes(c))),
            );
        }
        32 => {
            let start_byte = start_row * 4;
            let end_byte = end_row * 4;
            out.extend(
                payload[start_byte..end_byte]
                    .as_chunks::<4>()
                    .0
                    .iter()
                    .map(|&c| u64::from(u32::from_le_bytes(c))),
            );
        }
        64 => {
            let start_byte = start_row * 8;
            let end_byte = end_row * 8;
            out.extend(
                payload[start_byte..end_byte]
                    .as_chunks::<8>()
                    .0
                    .iter()
                    .map(|&c| u64::from_le_bytes(c)),
            );
        }
        1..=57 => {
            unpack_bitpacked_unaligned_le57(payload, bw, start_row * bw, slice_rows, out);
        }
        58..=63 => {
            unpack_bitpacked_unaligned_58_to_63(payload, bw, start_row * bw, slice_rows, out);
        }
        // `bit_width == 0` and `bit_width > 64` are handled above.
        0 | 65..=u8::MAX => {}
    }

    Ok(())
}

fn unpack_bitpacked_unaligned_le57(
    payload: &[u8],
    bw: usize,
    mut bit_pos: usize,
    slice_rows: usize,
    out: &mut Vec<u64>,
) {
    let mask = (1u64 << bw) - 1;
    let mut remaining = slice_rows;
    while remaining > 0 {
        let byte_idx = bit_pos >> 3;
        let Some(w) = payload.get(byte_idx..byte_idx + 8) else {
            break;
        };
        let word = u64::from_le_bytes([w[0], w[1], w[2], w[3], w[4], w[5], w[6], w[7]]);
        out.push((word >> (bit_pos & 7)) & mask);
        bit_pos += bw;
        remaining -= 1;
    }
    if remaining > 0 {
        unpack_bitpacked_tail_scalar(payload, bw, bit_pos, remaining, out);
    }
}

fn unpack_bitpacked_unaligned_58_to_63(
    payload: &[u8],
    bw: usize,
    mut bit_pos: usize,
    slice_rows: usize,
    out: &mut Vec<u64>,
) {
    let mask = (1u64 << bw) - 1;
    let mut remaining = slice_rows;
    while remaining > 0 {
        let byte_idx = bit_pos >> 3;
        let Some(w) = payload.get(byte_idx..byte_idx + 9) else {
            break;
        };
        let bit_in_byte = bit_pos & 7;
        let word = u64::from_le_bytes([w[0], w[1], w[2], w[3], w[4], w[5], w[6], w[7]]);
        let mut val = word >> bit_in_byte;
        if bit_in_byte + bw > 64 {
            val |= u64::from(w[8]) << (64 - bit_in_byte);
        }
        out.push(val & mask);
        bit_pos += bw;
        remaining -= 1;
    }
    if remaining > 0 {
        unpack_bitpacked_tail_scalar(payload, bw, bit_pos, remaining, out);
    }
}

fn unpack_bitpacked_tail_scalar(
    payload: &[u8],
    bw: usize,
    mut bit_pos: usize,
    remaining_rows: usize,
    out: &mut Vec<u64>,
) {
    for _ in 0..remaining_rows {
        let mut val = 0u64;
        let mut bits_read = 0usize;
        while bits_read < bw {
            let cur_bit = bit_pos + bits_read;
            let byte_idx = cur_bit >> 3;
            let bit_in_byte = cur_bit & 7;
            let take = (8 - bit_in_byte).min(bw - bits_read);
            let byte = payload[byte_idx];
            let chunk_mask: u8 = if take == 8 { 0xff } else { (1u8 << take) - 1 };
            let chunk = u64::from((byte >> bit_in_byte) & chunk_mask);
            val |= chunk << bits_read;
            bits_read += take;
        }
        out.push(val);
        bit_pos += bw;
    }
}

fn read_rle_run_count(payload: &[u8]) -> BakResult<usize> {
    let rc_raw = payload.get(0..4).ok_or(BakError::InvalidColumnstore {
        detail: "RLE payload missing run_count",
    })?;
    usize::try_from(u32::from_le_bytes([
        rc_raw[0], rc_raw[1], rc_raw[2], rc_raw[3],
    ]))
    .map_err(|_| BakError::Overflow {
        context: "rle_run_count",
    })
}

fn read_rle_run_entry(payload: &[u8], pos: usize) -> BakResult<(u64, usize, usize)> {
    let entry_end = pos.checked_add(12).ok_or(BakError::Overflow {
        context: "rle_entry_end",
    })?;
    let entry = payload
        .get(pos..entry_end)
        .ok_or(BakError::InvalidColumnstore {
            detail: "RLE run entry truncated",
        })?;
    let code = u64::from_le_bytes([
        entry[0], entry[1], entry[2], entry[3], entry[4], entry[5], entry[6], entry[7],
    ]);
    let run_len = usize::try_from(u32::from_le_bytes([
        entry[8], entry[9], entry[10], entry[11],
    ]))
    .map_err(|_| BakError::Overflow {
        context: "rle_run_len",
    })?;
    if run_len == 0 {
        return Err(BakError::InvalidColumnstore {
            detail: "RLE run has zero length",
        });
    }
    Ok((code, run_len, entry_end))
}

fn for_each_rle_run<F>(payload: &[u8], expected_total_rows: usize, mut visit: F) -> BakResult<usize>
where
    F: FnMut(u64, usize, usize),
{
    let run_count = read_rle_run_count(payload)?;
    let mut pos = 4usize;
    let mut row_cursor = 0usize;

    for _ in 0..run_count {
        let (code, run_len, entry_end) = read_rle_run_entry(payload, pos)?;
        let next_cursor = row_cursor.checked_add(run_len).ok_or(BakError::Overflow {
            context: "rle_row_cursor",
        })?;
        if next_cursor > expected_total_rows {
            return Err(BakError::InvalidColumnstore {
                detail: "RLE run lengths exceed segment row_count",
            });
        }
        visit(code, row_cursor, next_cursor);
        row_cursor = next_cursor;
        pos = entry_end;
    }

    if row_cursor != expected_total_rows {
        return Err(BakError::InvalidColumnstore {
            detail: "RLE total run lengths do not equal segment row_count",
        });
    }

    Ok(run_count)
}

fn validate_rle_payload(payload: &[u8], expected_total_rows: usize) -> BakResult<usize> {
    for_each_rle_run(payload, expected_total_rows, |_, _, _| {})
}

fn unpack_rle_slice_with_cursor(
    payload: &[u8],
    cursor: &mut RleSliceCursor,
    start_row: usize,
    slice_rows: usize,
    out: &mut Vec<u64>,
) -> BakResult<()> {
    if cursor.row_cursor != start_row {
        return Err(BakError::InvalidColumnstore {
            detail: "RLE cursor position out of sync with requested slice",
        });
    }

    let mut needed = slice_rows;
    while needed > 0 {
        if cursor.remaining_in_run == 0 {
            if cursor.next_run_idx >= cursor.run_count {
                return Err(BakError::InvalidColumnstore {
                    detail: "RLE decoded slice row count mismatch",
                });
            }
            let (code, run_len, entry_end) = read_rle_run_entry(payload, cursor.next_pos)?;
            cursor.current_code = code;
            cursor.remaining_in_run = run_len;
            cursor.next_pos = entry_end;
            cursor.next_run_idx += 1;
        }

        let take = needed.min(cursor.remaining_in_run);
        out.extend(std::iter::repeat_n(cursor.current_code, take));
        cursor.remaining_in_run -= take;
        cursor.row_cursor = cursor
            .row_cursor
            .checked_add(take)
            .ok_or(BakError::Overflow {
                context: "rle_row_cursor",
            })?;
        needed -= take;
    }

    if out.len() != slice_rows {
        return Err(BakError::InvalidColumnstore {
            detail: "RLE decoded slice row count mismatch",
        });
    }

    Ok(())
}

fn unpack_rle_slice(
    payload: &[u8],
    expected_total_rows: usize,
    start_row: usize,
    slice_rows: usize,
    out: &mut Vec<u64>,
) -> BakResult<()> {
    let end_row = start_row
        .checked_add(slice_rows)
        .ok_or(BakError::Overflow {
            context: "rle_end_row",
        })?;

    for_each_rle_run(
        payload,
        expected_total_rows,
        |code, row_cursor, next_cursor| {
            // Emit ONLY the intersection of `[row_cursor..next_cursor)` with `[start_row..end_row)`.
            if next_cursor > start_row && row_cursor < end_row {
                let emit_start = row_cursor.max(start_row);
                let emit_end = next_cursor.min(end_row);
                let emit_count = emit_end - emit_start;
                out.extend(std::iter::repeat_n(code, emit_count));
            }
        },
    )?;

    if out.len() != slice_rows {
        return Err(BakError::InvalidColumnstore {
            detail: "RLE decoded slice row count mismatch",
        });
    }

    Ok(())
}

fn add_base_checked(base: i64, offset: u64) -> BakResult<i64> {
    let val = i128::from(base)
        .checked_add(i128::from(offset))
        .ok_or(BakError::Overflow {
            context: "columnstore_base_add",
        })?;
    i64::try_from(val).map_err(|_| BakError::Overflow {
        context: "columnstore_base_i64",
    })
}

fn narrow_i64_to_i32(value: i64, detail: &'static str) -> BakResult<i32> {
    i32::try_from(value).map_err(|_| BakError::InvalidColumnstore { detail })
}

fn for_each_value_row<F>(
    seg: &ColumnstoreSegment<'_>,
    start_row: usize,
    codes: &[u64],
    base_value: i64,
    mut on_row: F,
) -> BakResult<()>
where
    F: FnMut(Option<i64>) -> BakResult<()>,
{
    for (i, &c) in codes.iter().enumerate() {
        let value = if seg.is_valid(start_row + i) {
            Some(add_base_checked(base_value, c)?)
        } else {
            None
        };
        on_row(value)?;
    }
    Ok(())
}

fn lookup_dict_entry<T>(entries: &[T], code: u64) -> BakResult<&T> {
    let idx = usize::try_from(code).map_err(|_| BakError::InvalidColumnstore {
        detail: "dictionary index exceeds usize",
    })?;
    entries.get(idx).ok_or(BakError::InvalidColumnstore {
        detail: "dictionary index out of bounds",
    })
}

fn check_arrow_byte_offset(
    total_bytes: &mut usize,
    len: usize,
    overflow_context: &'static str,
) -> BakResult<()> {
    let next_total = total_bytes.checked_add(len).ok_or(BakError::Overflow {
        context: overflow_context,
    })?;
    if next_total > MAX_ARROW_BYTE_OFFSET {
        return Err(BakError::DecompressionBomb {
            context: "columnstore_arrow_i32_offset_limit",
            actual: next_total,
            limit: MAX_ARROW_BYTE_OFFSET,
        });
    }
    *total_bytes = next_total;
    Ok(())
}

fn for_each_dict_row<T, F>(
    seg: &ColumnstoreSegment<'_>,
    start_row: usize,
    codes: &[u64],
    entries: &[T],
    mut on_row: F,
) -> BakResult<()>
where
    F: FnMut(Option<&T>) -> BakResult<()>,
{
    for (i, &c) in codes.iter().enumerate() {
        let entry = if seg.is_valid(start_row + i) {
            Some(lookup_dict_entry(entries, c)?)
        } else {
            None
        };
        on_row(entry)?;
    }
    Ok(())
}

fn build_value_arrow_array(
    logical_type: &LogicalType,
    seg: &ColumnstoreSegment<'_>,
    start_row: usize,
    codes: &[u64],
    base_value: i64,
) -> BakResult<ArrayRef> {
    match *logical_type {
        LogicalType::Boolean => {
            let mut b = BooleanBuilder::with_capacity(codes.len());
            for_each_value_row(seg, start_row, codes, base_value, |value| {
                b.append_option(value.map(|v| v != 0));
                Ok(())
            })?;
            Ok(Arc::new(b.finish()))
        }
        LogicalType::Int32 => {
            let mut b = Int32Builder::with_capacity(codes.len());
            for_each_value_row(seg, start_row, codes, base_value, |value| {
                b.append_option(
                    value
                        .map(|v| narrow_i64_to_i32(v, "value-encoded Int32 out of range"))
                        .transpose()?,
                );
                Ok(())
            })?;
            Ok(Arc::new(b.finish()))
        }
        LogicalType::Int64 => {
            let mut b = Int64Builder::with_capacity(codes.len());
            for_each_value_row(seg, start_row, codes, base_value, |value| {
                b.append_option(value);
                Ok(())
            })?;
            Ok(Arc::new(b.finish()))
        }
        LogicalType::Date32 => {
            let mut b = Date32Builder::with_capacity(codes.len());
            for_each_value_row(seg, start_row, codes, base_value, |value| {
                b.append_option(
                    value
                        .map(|v| narrow_i64_to_i32(v, "value-encoded Date32 out of range"))
                        .transpose()?,
                );
                Ok(())
            })?;
            Ok(Arc::new(b.finish()))
        }
        LogicalType::TimestampMicrosecond => {
            let mut b = TimestampMicrosecondBuilder::with_capacity(codes.len());
            for_each_value_row(seg, start_row, codes, base_value, |value| {
                b.append_option(value);
                Ok(())
            })?;
            Ok(Arc::new(b.finish()))
        }
        _ => Err(BakError::UnsupportedFeature {
            detail: "unsupported LogicalType for value-encoded columnstore segment",
        }),
    }
}

fn estimate_var_builder_capacity(
    row_count: usize,
    dict_data_len: usize,
    entry_count: usize,
) -> usize {
    if row_count == 0 || entry_count == 0 {
        return 0;
    }
    let avg_len = dict_data_len.div_ceil(entry_count);
    row_count.saturating_mul(avg_len).min(MAX_ARROW_BYTE_OFFSET)
}

fn build_dict_arrow_array(
    logical_type: &LogicalType,
    seg: &ColumnstoreSegment<'_>,
    start_row: usize,
    codes: &[u64],
    dict: &ColumnstoreDictionary,
) -> BakResult<ArrayRef> {
    match (logical_type, dict) {
        (LogicalType::Int32, ColumnstoreDictionary::Int64(entries)) => {
            let mut b = Int32Builder::with_capacity(codes.len());
            for_each_dict_row(seg, start_row, codes, entries, |entry| {
                b.append_option(
                    entry
                        .map(|&v| narrow_i64_to_i32(v, "dictionary Int32 entry out of range"))
                        .transpose()?,
                );
                Ok(())
            })?;
            Ok(Arc::new(b.finish()))
        }
        (LogicalType::Int64, ColumnstoreDictionary::Int64(entries)) => {
            let mut b = Int64Builder::with_capacity(codes.len());
            for_each_dict_row(seg, start_row, codes, entries, |entry| {
                b.append_option(entry.copied());
                Ok(())
            })?;
            Ok(Arc::new(b.finish()))
        }
        (LogicalType::Float64, ColumnstoreDictionary::Float64(entries)) => {
            let mut b = Float64Builder::with_capacity(codes.len());
            for_each_dict_row(seg, start_row, codes, entries, |entry| {
                b.append_option(entry.copied());
                Ok(())
            })?;
            Ok(Arc::new(b.finish()))
        }
        (LogicalType::Utf8, ColumnstoreDictionary::Utf8 { data, offsets }) => {
            let data_cap = estimate_var_builder_capacity(codes.len(), data.len(), dict.len());
            let mut b = StringBuilder::with_capacity(codes.len(), data_cap);
            let mut total_bytes = 0usize;
            for (i, &c) in codes.iter().enumerate() {
                if seg.is_valid(start_row + i) {
                    let idx = dict_code_to_index(c)?;
                    let s = lookup_flat_utf8(data, offsets, idx)?;
                    check_arrow_byte_offset(
                        &mut total_bytes,
                        s.len(),
                        "columnstore_utf8_offset_bytes",
                    )?;
                    b.append_value(s);
                } else {
                    b.append_null();
                }
            }
            Ok(Arc::new(b.finish()))
        }
        (LogicalType::Binary, ColumnstoreDictionary::Binary { data, offsets }) => {
            let data_cap = estimate_var_builder_capacity(codes.len(), data.len(), dict.len());
            let mut b = BinaryBuilder::with_capacity(codes.len(), data_cap);
            let mut total_bytes = 0usize;
            for (i, &c) in codes.iter().enumerate() {
                if seg.is_valid(start_row + i) {
                    let idx = dict_code_to_index(c)?;
                    let bytes = lookup_flat_binary(data, offsets, idx)?;
                    check_arrow_byte_offset(
                        &mut total_bytes,
                        bytes.len(),
                        "columnstore_binary_offset_bytes",
                    )?;
                    b.append_value(bytes);
                } else {
                    b.append_null();
                }
            }
            Ok(Arc::new(b.finish()))
        }
        _ => Err(BakError::InvalidColumnstore {
            detail: "columnstore dictionary kind does not match projected LogicalType",
        }),
    }
}

/// Column definition inside a [`ColumnstoreRowgroup`], pairing raw segment bytes with an optional
/// primary/local dictionary.
#[derive(Debug, Clone)]
pub struct ColumnstoreColumnData {
    /// Logical column type.
    pub logical_type: LogicalType,
    /// Raw binary `CSSG` segment bytes (parsed lazily ONLY when projected!).
    pub segment_bytes: Vec<u8>,
    /// Optional binary `CSDC` dictionary bytes (parsed lazily ONLY when projected!).
    pub dictionary_bytes: Option<Vec<u8>>,
}

/// A single SQL Server Columnstore rowgroup holding per-column encoded segments and dictionaries.
#[derive(Debug, Clone)]
pub struct ColumnstoreRowgroup {
    /// Zero-based rowgroup identifier.
    pub rowgroup_id: u64,
    /// Number of logical rows in this rowgroup (`<= MAX_ROWGROUP_ROWS`).
    pub row_count: u32,
    /// Per-column raw segments keyed by column name.
    pub columns: BTreeMap<String, ColumnstoreColumnData>,
}

struct ParsedProjectedColumn<'a> {
    logical_type: &'a LogicalType,
    segment: ColumnstoreSegment<'a>,
    dictionary: Option<(ColumnstoreDictionary, BudgetPermit)>,
    max_var_len: Option<usize>,
    rle_cursor: Option<RleSliceCursor>,
}

impl ColumnstoreRowgroup {
    fn parse_projected_columns<'a>(
        &'a self,
        projection: &Projection,
        total_rows: usize,
        budget: &ByteBudget,
    ) -> BakResult<Vec<ParsedProjectedColumn<'a>>> {
        // Parse ONLY projected segments & dictionaries (ADR 0006).
        let mut parsed_cols: Vec<ParsedProjectedColumn<'a>> = Vec::with_capacity(projection.len());

        for col_name in projection.columns() {
            let col_data = self.columns.get(col_name).ok_or_else(|| {
                BakError::Core(CoreError::UnknownColumn {
                    table: format!("rowgroup_{}", self.rowgroup_id),
                    column: col_name.clone(),
                })
            })?;
            let segment = ColumnstoreSegment::parse(&col_data.segment_bytes)?;
            if segment.header().row_count != self.row_count {
                return Err(BakError::InvalidColumnstore {
                    detail: "column segment row_count disagrees with rowgroup row_count",
                });
            }
            let rle_cursor = match segment.header().encoding {
                ColumnstoreEncoding::ValueRle { .. } | ColumnstoreEncoding::DictionaryRle => {
                    let run_count = validate_rle_payload(segment.payload, total_rows)?;
                    Some(RleSliceCursor::new(run_count))
                }
                ColumnstoreEncoding::ValueBitPacked { .. }
                | ColumnstoreEncoding::DictionaryBitPacked { .. } => None,
            };
            let dictionary = match col_data.dictionary_bytes.as_deref() {
                Some(raw_dict) => Some(ColumnstoreDictionary::parse_budgeted(raw_dict, budget)?),
                None => None,
            };
            let max_var_len = compute_dict_max_var_len(
                &col_data.logical_type,
                dictionary.as_ref().map(|(d, _)| d),
            );
            parsed_cols.push(ParsedProjectedColumn {
                logical_type: &col_data.logical_type,
                segment,
                dictionary,
                max_var_len,
                rle_cursor,
            });
        }

        Ok(parsed_cols)
    }

    /// Stream projected columns in bounded slices of at most `slice_rows` rows, invoking
    /// `on_slice(batch, permits)` once per slice so each slice's [`BudgetPermit`]s can be dropped
    /// before decoding the next slice (flat memory even for 1,048,576-row rowgroups).
    ///
    /// Unselected columns are NEVER parsed or decoded (mandatory projection pushdown, ADR 0006).
    ///
    /// Returns the number of slices emitted.
    ///
    /// # Errors
    /// Returns [`BakError`] on cancellation, unknown projected column, malformed
    /// segment/dictionary, callback error, or [`ByteBudget`] exhaustion.
    pub fn for_each_projected_slice<F>(
        &self,
        projected_schema: &SchemaRef,
        projection: &Projection,
        slice_rows: usize,
        budget: &ByteBudget,
        cancel: &CancellationToken,
        mut on_slice: F,
    ) -> BakResult<usize>
    where
        F: FnMut(RecordBatch, Vec<BudgetPermit>) -> BakResult<()>,
    {
        if slice_rows == 0 {
            return Err(BakError::InvalidColumnstore {
                detail: "slice_rows must be positive",
            });
        }
        let total_rows = usize::try_from(self.row_count).map_err(|_| BakError::Overflow {
            context: "rowgroup_total_rows",
        })?;
        if self.row_count > MAX_ROWGROUP_ROWS {
            return Err(BakError::DecompressionBomb {
                context: "rowgroup_row_count",
                actual: total_rows,
                limit: usize::try_from(MAX_ROWGROUP_ROWS).unwrap_or(usize::MAX),
            });
        }

        let mut parsed_cols = self.parse_projected_columns(projection, total_rows, budget)?;

        let max_slice_rows = slice_rows.min(total_rows);
        let scratch_bytes = max_slice_rows.checked_mul(8).ok_or(BakError::Overflow {
            context: "columnstore_codes_bytes",
        })?;
        let _scratch_permit =
            budget
                .try_acquire(scratch_bytes)?
                .ok_or(CoreError::BudgetExceeded {
                    requested: scratch_bytes,
                    capacity: budget.capacity(),
                })?;
        let mut codes_scratch = Vec::with_capacity(max_slice_rows);

        let mut emitted = 0usize;
        let mut start = 0usize;
        while start < total_rows {
            if cancel.is_cancelled() {
                return Err(BakError::Core(CoreError::Cancelled));
            }
            let count = slice_rows.min(total_rows - start);
            let mut arrays = Vec::with_capacity(parsed_cols.len());
            let mut slice_permits = Vec::with_capacity(parsed_cols.len());

            for col in &mut parsed_cols {
                let dict_ref = col.dictionary.as_ref().map(|(d, _)| d);
                let (arr, permit) = col.segment.decode_slice_to_arrow_internal(
                    col.logical_type,
                    start,
                    count,
                    budget,
                    SliceDecodeOptions {
                        dictionary: dict_ref,
                        max_var_len: col.max_var_len,
                        rle_cursor: col.rle_cursor.as_mut(),
                        codes_scratch: Some(&mut codes_scratch),
                    },
                )?;
                arrays.push(arr);
                slice_permits.push(permit);
            }

            let batch = RecordBatch::try_new(Arc::clone(projected_schema), arrays)
                .map_err(|e| BakError::Core(CoreError::arrow("columnstore_slice", &e)))?;
            on_slice(batch, slice_permits)?;
            emitted += 1;
            start = start.checked_add(count).ok_or(BakError::Overflow {
                context: "rowgroup_slice_cursor",
            })?;
        }

        Ok(emitted)
    }

    /// Convenience wrapper collecting all slices from [`Self::for_each_projected_slice`] into a
    /// `Vec`. For large rowgroups under tight [`ByteBudget`] limits, prefer
    /// [`Self::for_each_projected_slice`] so each slice's permits are released before the next
    /// slice is decoded.
    ///
    /// # Errors
    /// Returns [`BakError`] on cancellation, unknown projected column, malformed segment/dictionary,
    /// or [`ByteBudget`] exhaustion.
    #[cfg(any(test, feature = "test-support"))]
    pub fn decode_projected_slices(
        &self,
        projected_schema: &SchemaRef,
        projection: &Projection,
        slice_rows: usize,
        budget: &ByteBudget,
        cancel: &CancellationToken,
    ) -> BakResult<Vec<(RecordBatch, Vec<BudgetPermit>)>> {
        let mut batches = Vec::new();
        let _ = self.for_each_projected_slice(
            projected_schema,
            projection,
            slice_rows,
            budget,
            cancel,
            |batch, permits| {
                batches.push((batch, permits));
                Ok(())
            },
        )?;
        Ok(batches)
    }
}

/// Summary metadata for one columnstore rowgroup used during deterministic partition planning.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RowgroupMeta {
    /// Zero-based rowgroup identifier.
    pub rowgroup_id: u64,
    /// Number of rows in this rowgroup.
    pub row_count: u32,
    /// Compressed byte size of this rowgroup on disk.
    pub compressed_bytes: u64,
}

/// Deterministic half-open rowgroup range `[start_rowgroup, end_rowgroup)` mapping directly onto
/// [`PartitionSpec::Columnstore`] (ADR 0010).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct RowgroupPartitionSpec {
    /// Inclusive starting rowgroup index.
    pub start_rowgroup: u64,
    /// Exclusive ending rowgroup index.
    pub end_rowgroup: u64,
}

impl RowgroupPartitionSpec {
    /// Convert to [`PartitionSpec::Columnstore`].
    #[must_use]
    pub const fn to_partition_spec(self) -> PartitionSpec {
        PartitionSpec::Columnstore {
            start_rowgroup: self.start_rowgroup,
            end_rowgroup: self.end_rowgroup,
        }
    }

    /// Extract a validated [`RowgroupPartitionSpec`] from a [`PartitionSpec`].
    ///
    /// # Errors
    /// Returns [`BakError::InvalidColumnstore`] if `spec` is not [`PartitionSpec::Columnstore`] or
    /// its range is empty/inverted.
    #[cfg(any(test, feature = "test-support"))]
    pub fn from_partition_spec(spec: &PartitionSpec) -> BakResult<Self> {
        match *spec {
            PartitionSpec::Columnstore {
                start_rowgroup,
                end_rowgroup,
            } => {
                if end_rowgroup <= start_rowgroup {
                    return Err(BakError::InvalidColumnstore {
                        detail: "empty or inverted columnstore rowgroup partition range",
                    });
                }
                Ok(Self {
                    start_rowgroup,
                    end_rowgroup,
                })
            }
            _ => Err(BakError::InvalidColumnstore {
                detail: "expected PartitionSpec::Columnstore",
            }),
        }
    }
}

/// Plan deterministic, data-only [`PartitionSpec::Columnstore`] partitions grouping up to
/// `rowgroups_per_partition` contiguous rowgroups per partition (ADR 0010).
#[must_use]
pub fn plan_rowgroup_partitions(
    source_kind: &str,
    selection: &Selection,
    rowgroups: &[RowgroupMeta],
    rowgroups_per_partition: u64,
) -> Vec<Partition> {
    if rowgroups.is_empty() {
        return Vec::new();
    }
    let step = usize::try_from(rowgroups_per_partition.max(1)).unwrap_or(1);
    let mut partitions = Vec::new();
    let mut idx = 0usize;
    while idx < rowgroups.len() {
        let end_idx = idx.saturating_add(step).min(rowgroups.len());
        let slice = &rowgroups[idx..end_idx];
        let start_rg = slice[0].rowgroup_id;
        let end_rg = slice[slice.len() - 1].rowgroup_id.saturating_add(1);
        let est_bytes: u64 = slice
            .iter()
            .map(|r| r.compressed_bytes)
            .fold(0u64, u64::saturating_add);
        let spec = RowgroupPartitionSpec {
            start_rowgroup: start_rg,
            end_rowgroup: end_rg,
        }
        .to_partition_spec();
        partitions.push(Partition::new(
            source_kind,
            selection.clone(),
            spec,
            Some(est_bytes),
        ));
        idx = end_idx;
    }
    partitions
}

/// Encode a bit-packed columnstore segment (`ValueBitPacked` or `DictionaryBitPacked`) into the
/// binary `CSSG` format (for deterministic synthetic tests).
///
/// # Errors
/// Returns [`BakError::InvalidColumnstore`] or [`BakError::Overflow`] on invalid bit width or
/// oversized counts.
#[cfg(any(test, feature = "test-support"))]
#[expect(clippy::too_many_arguments)]
pub fn encode_bitpacked_segment(
    segment_id: u32,
    column_id: i32,
    rowgroup_id: u64,
    is_dictionary: bool,
    bit_width: u8,
    base_value: i64,
    codes: &[u64],
    valid_mask: Option<&[bool]>,
) -> BakResult<Vec<u8>> {
    let max_bw = if is_dictionary { 32 } else { 64 };
    if bit_width > max_bw {
        return Err(BakError::InvalidColumnstore {
            detail: "bit_width exceeds encoding maximum",
        });
    }
    let row_count = u32::try_from(codes.len()).map_err(|_| BakError::Overflow {
        context: "encode_bp_row_count",
    })?;
    let bw = usize::from(bit_width);
    let payload_bytes = codes
        .len()
        .checked_mul(bw)
        .ok_or(BakError::Overflow {
            context: "encode_bp_bits",
        })?
        .div_ceil(8);
    let mut payload = vec![0u8; payload_bytes];

    if bw > 0 {
        for (row_idx, &code) in codes.iter().enumerate() {
            let bit_offset = row_idx * bw;
            for b in 0..bw {
                if ((code >> b) & 1) != 0 {
                    let abs_bit = bit_offset + b;
                    payload[abs_bit / 8] |= 1u8 << (abs_bit % 8);
                }
            }
        }
    }

    let min_val = codes.iter().copied().min().unwrap_or(0);
    let max_val = codes.iter().copied().max().unwrap_or(0);
    let min_i64 = if is_dictionary {
        i64::try_from(min_val).unwrap_or(0)
    } else {
        add_base_checked(base_value, min_val).unwrap_or(base_value)
    };
    let max_i64 = if is_dictionary {
        i64::try_from(max_val).unwrap_or(0)
    } else {
        add_base_checked(base_value, max_val).unwrap_or(base_value)
    };

    assemble_segment_bytes(
        if is_dictionary { 2 } else { 1 },
        bit_width,
        segment_id,
        column_id,
        rowgroup_id,
        row_count,
        base_value,
        min_i64,
        max_i64,
        valid_mask,
        &payload,
    )
}

/// Encode an RLE columnstore segment (`ValueRle` or `DictionaryRle`) into the binary `CSSG` format
/// (for deterministic synthetic tests).
///
/// # Errors
/// Returns [`BakError::InvalidColumnstore`] or [`BakError::Overflow`] on zero-length runs or
/// overflow.
#[cfg(any(test, feature = "test-support"))]
pub fn encode_rle_segment(
    segment_id: u32,
    column_id: i32,
    rowgroup_id: u64,
    is_dictionary: bool,
    base_value: i64,
    runs: &[(u64, u32)],
    valid_mask: Option<&[bool]>,
) -> BakResult<Vec<u8>> {
    let mut total_rows = 0u32;
    let mut min_code = u64::MAX;
    let mut max_code = 0u64;
    let run_count = u32::try_from(runs.len()).map_err(|_| BakError::Overflow {
        context: "encode_rle_run_count",
    })?;
    let mut payload = Vec::with_capacity(4 + runs.len() * 12);
    payload.extend_from_slice(&run_count.to_le_bytes());

    for &(code, run_len) in runs {
        if run_len == 0 {
            return Err(BakError::InvalidColumnstore {
                detail: "cannot encode zero-length RLE run",
            });
        }
        total_rows = total_rows.checked_add(run_len).ok_or(BakError::Overflow {
            context: "encode_rle_total_rows",
        })?;
        min_code = min_code.min(code);
        max_code = max_code.max(code);
        payload.extend_from_slice(&code.to_le_bytes());
        payload.extend_from_slice(&run_len.to_le_bytes());
    }

    let (min_i64, max_i64) = if runs.is_empty() {
        (0, 0)
    } else if is_dictionary {
        (
            i64::try_from(min_code).unwrap_or(0),
            i64::try_from(max_code).unwrap_or(0),
        )
    } else {
        (
            add_base_checked(base_value, min_code).unwrap_or(base_value),
            add_base_checked(base_value, max_code).unwrap_or(base_value),
        )
    };

    assemble_segment_bytes(
        if is_dictionary { 4 } else { 3 },
        0,
        segment_id,
        column_id,
        rowgroup_id,
        total_rows,
        base_value,
        min_i64,
        max_i64,
        valid_mask,
        &payload,
    )
}

#[cfg(any(test, feature = "test-support"))]
#[expect(clippy::too_many_arguments)]
fn assemble_segment_bytes(
    encoding_tag: u8,
    bit_width: u8,
    segment_id: u32,
    column_id: i32,
    rowgroup_id: u64,
    row_count: u32,
    base_value: i64,
    min_value: i64,
    max_value: i64,
    valid_mask: Option<&[bool]>,
    payload: &[u8],
) -> BakResult<Vec<u8>> {
    let flags = if valid_mask.is_some() {
        SEGMENT_FLAG_HAS_NULL_BITMAP
    } else {
        0
    };
    let payload_len = u32::try_from(payload.len()).map_err(|_| BakError::Overflow {
        context: "encode_seg_payload_len",
    })?;

    let mut out = Vec::with_capacity(SEGMENT_HEADER_SIZE + payload.len());
    out.extend_from_slice(&SEGMENT_MAGIC);
    out.push(1); // version
    out.push(encoding_tag);
    out.push(bit_width);
    out.push(flags);
    out.extend_from_slice(&segment_id.to_le_bytes());
    out.extend_from_slice(&column_id.to_le_bytes());
    out.extend_from_slice(&rowgroup_id.to_le_bytes());
    out.extend_from_slice(&row_count.to_le_bytes());
    out.extend_from_slice(&base_value.to_le_bytes());
    out.extend_from_slice(&min_value.to_le_bytes());
    out.extend_from_slice(&max_value.to_le_bytes());
    out.extend_from_slice(&payload_len.to_le_bytes());

    if let Some(mask) = valid_mask {
        let mut bmp = vec![0u8; mask.len().div_ceil(8)];
        for (i, &valid) in mask.iter().enumerate() {
            if valid {
                bmp[i / 8] |= 1u8 << (i % 8);
            }
        }
        out.extend_from_slice(&bmp);
    }

    out.extend_from_slice(payload);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use arrow_array::{
        Array as _, BinaryArray, BooleanArray, Date32Array, Float64Array, Int32Array, Int64Array,
        StringArray, TimestampMicrosecondArray,
    };
    use arrow_schema::{DataType, Field, Schema};
    use unbak_core::TableId;

    use super::*;

    #[test]
    #[expect(clippy::too_many_lines)]
    fn decodes_rle_and_bitpacked_dictionary_rowgroup_in_bounded_arrow_slices() {
        // 100-row synthetic columnstore rowgroup:
        // - id:     ValueBitPacked (base=10_000, bit_width=7, values 10_000..10_100)
        // - dept:   DictionaryRle (runs: 40 x "CARDIOLOGY", 35 x "ONCOLOGY", 25 x "PEDIATRICS")
        // - score:  DictionaryBitPacked Float64 (bit_width=2, 4 distinct scores, row 5 & 99 NULL)
        // - unused: intentionally CORRUPT bytes — must NEVER be decoded when excluded from projection!
        let row_count = 100usize;
        let id_codes: Vec<u64> = (0..row_count as u64).collect();
        let id_seg =
            encode_bitpacked_segment(1, 1, 0, false, 7, 10_000, &id_codes, None).expect("id seg");

        let dept_dict = ColumnstoreDictionary::from_utf8(["CARDIOLOGY", "ONCOLOGY", "PEDIATRICS"])
            .expect("dept dict");
        let dept_seg = encode_rle_segment(2, 2, 0, true, 0, &[(0, 40), (1, 35), (2, 25)], None)
            .expect("dept seg");

        let score_dict = ColumnstoreDictionary::Float64(vec![1.5, 2.5, 3.5, 4.5]);
        let score_codes: Vec<u64> = (0..row_count).map(|i| (i % 4) as u64).collect();
        let mut score_valid = vec![true; row_count];
        score_valid[5] = false;
        score_valid[99] = false;
        let score_seg =
            encode_bitpacked_segment(3, 3, 0, true, 2, 0, &score_codes, Some(&score_valid))
                .expect("score seg");

        let mut columns = BTreeMap::new();
        columns.insert(
            "id".to_owned(),
            ColumnstoreColumnData {
                logical_type: LogicalType::Int64,
                segment_bytes: id_seg,
                dictionary_bytes: None,
            },
        );
        columns.insert(
            "dept".to_owned(),
            ColumnstoreColumnData {
                logical_type: LogicalType::Utf8,
                segment_bytes: dept_seg,
                dictionary_bytes: Some(dept_dict.to_bytes().expect("dept dict")),
            },
        );
        columns.insert(
            "score".to_owned(),
            ColumnstoreColumnData {
                logical_type: LogicalType::Float64,
                segment_bytes: score_seg,
                dictionary_bytes: Some(score_dict.to_bytes().expect("score dict")),
            },
        );
        columns.insert(
            "unselected_phi".to_owned(),
            ColumnstoreColumnData {
                logical_type: LogicalType::Utf8,
                segment_bytes: b"CORRUPT_UNSELECTED_SEGMENT".to_vec(),
                dictionary_bytes: Some(b"CORRUPT_DICT".to_vec()),
            },
        );

        let rg = ColumnstoreRowgroup {
            rowgroup_id: 0,
            row_count: 100,
            columns,
        };

        // Project ONLY (id, dept, score) — excluding `unselected_phi` (ADR 0006)!
        let proj = Projection::new(vec!["id".to_owned(), "dept".to_owned(), "score".to_owned()])
            .expect("projection");
        let schema = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, false),
            Field::new("dept", DataType::Utf8, false),
            Field::new("score", DataType::Float64, true),
        ]));

        let budget = ByteBudget::new(64 * 1024).expect("budget");
        let cancel = CancellationToken::new();

        // Decode in bounded 32-row slices -> 4 batches (32 + 32 + 32 + 4 = 100 rows)!
        let slices = rg
            .decode_projected_slices(&schema, &proj, 32, &budget, &cancel)
            .expect("decode columnstore slices");
        assert_eq!(slices.len(), 4);
        assert_eq!(slices[0].0.num_rows(), 32);
        assert_eq!(slices[1].0.num_rows(), 32);
        assert_eq!(slices[2].0.num_rows(), 32);
        assert_eq!(slices[3].0.num_rows(), 4);
        assert!(budget.stats().in_use > 0);

        let mut all_ids = Vec::new();
        let mut all_depts = Vec::new();
        let mut all_scores: Vec<Option<f64>> = Vec::new();

        for (batch, permits) in slices {
            let ids = batch
                .column(0)
                .as_any()
                .downcast_ref::<Int64Array>()
                .expect("ids");
            let depts = batch
                .column(1)
                .as_any()
                .downcast_ref::<StringArray>()
                .expect("depts");
            let scores = batch
                .column(2)
                .as_any()
                .downcast_ref::<Float64Array>()
                .expect("scores");
            for r in 0..batch.num_rows() {
                all_ids.push(ids.value(r));
                all_depts.push(depts.value(r).to_owned());
                all_scores.push((!scores.is_null(r)).then(|| scores.value(r)));
            }
            drop(permits);
        }
        assert_eq!(budget.stats().in_use, 0);

        assert_eq!(all_ids.len(), 100);
        assert_eq!(all_ids[0], 10_000);
        assert_eq!(all_ids[99], 10_099);
        assert_eq!(all_depts[0], "CARDIOLOGY");
        assert_eq!(all_depts[39], "CARDIOLOGY");
        assert_eq!(all_depts[40], "ONCOLOGY");
        assert_eq!(all_depts[74], "ONCOLOGY");
        assert_eq!(all_depts[75], "PEDIATRICS");
        assert_eq!(all_depts[99], "PEDIATRICS");
        assert_eq!(all_scores[0], Some(1.5));
        assert_eq!(all_scores[5], None);
        assert_eq!(all_scores[6], Some(3.5));
        assert_eq!(all_scores[99], None);
    }

    #[test]
    fn decodes_value_rle_int32_and_plans_deterministic_columnstore_partitions() {
        let seg_bytes =
            encode_rle_segment(1, 1, 7, false, -50, &[(0, 10), (50, 15), (100, 5)], None)
                .expect("value rle");
        let seg = ColumnstoreSegment::parse(&seg_bytes).expect("parse");
        let budget = ByteBudget::new(16 * 1024).expect("budget");

        // Slice across the boundary of runs 0, 1, and 2: rows [8..27) = 19 rows!
        let (arr, permit) = seg
            .decode_slice_to_arrow(&LogicalType::Int32, None, 8, 19, &budget)
            .expect("decode value rle slice");
        let ints = arr.as_any().downcast_ref::<Int32Array>().expect("i32");
        assert_eq!(ints.len(), 19);
        assert_eq!(&ints.values()[0..2], &[-50, -50]);
        assert_eq!(&ints.values()[2..17], &[0; 15]);
        assert_eq!(&ints.values()[17..19], &[50, 50]);
        drop(permit);
        assert_eq!(budget.stats().in_use, 0);

        // Deterministic PartitionSpec::Columnstore planning (ADR 0010).
        let sel = Selection::new(
            TableId::new("dbo", "cs_events"),
            Projection::new(vec!["id".to_owned()]).expect("proj"),
        );
        let metas: Vec<RowgroupMeta> = (0..5u64)
            .map(|id| RowgroupMeta {
                rowgroup_id: id,
                row_count: 1_048_576,
                compressed_bytes: 2_000_000,
            })
            .collect();
        let p1 = plan_rowgroup_partitions("mssql-bak", &sel, &metas, 2);
        let p2 = plan_rowgroup_partitions("mssql-bak", &sel, &metas, 2);
        assert_eq!(p1, p2);
        assert_eq!(p1.len(), 3);
        assert_eq!(
            RowgroupPartitionSpec::from_partition_spec(&p1[0].spec).expect("spec 0"),
            RowgroupPartitionSpec {
                start_rowgroup: 0,
                end_rowgroup: 2,
            }
        );
        assert_eq!(
            RowgroupPartitionSpec::from_partition_spec(&p1[2].spec).expect("spec 2"),
            RowgroupPartitionSpec {
                start_rowgroup: 4,
                end_rowgroup: 5,
            }
        );
    }

    #[test]
    fn rejects_malformed_segments_bad_bit_width_rle_mismatch_and_budget_exceeded() {
        // 1. Invalid magic
        assert!(matches!(
            ColumnstoreSegment::parse(&[0u8; SEGMENT_HEADER_SIZE]),
            Err(BakError::InvalidColumnstore { .. })
        ));

        // 2. Oversized row_count (> MAX_ROWGROUP_ROWS)
        let mut bomb = encode_bitpacked_segment(1, 1, 0, false, 1, 0, &[0, 1], None).expect("seg");
        bomb[24..28].copy_from_slice(&(MAX_ROWGROUP_ROWS + 1).to_le_bytes());
        assert!(matches!(
            ColumnstoreSegment::parse(&bomb),
            Err(BakError::DecompressionBomb { .. })
        ));

        // 3. Budget too small fails closed before allocation.
        let valid =
            encode_bitpacked_segment(1, 1, 0, false, 8, 0, &[1, 2, 3, 4], None).expect("seg");
        let seg = ColumnstoreSegment::parse(&valid).expect("parse");
        let tiny_budget = ByteBudget::new(8).expect("tiny budget");
        assert!(matches!(
            seg.decode_slice_to_arrow(&LogicalType::Int64, None, 0, 4, &tiny_budget),
            Err(BakError::Core(CoreError::BudgetExceeded { .. }))
        ));

        // 4. Arrow i32::MAX offset limit guard prevents StringBuilder/BinaryBuilder panic.
        let huge_dict = ColumnstoreDictionary::from_utf8(["A".repeat(4096)]).expect("huge dict");
        assert!(matches!(
            estimate_arrow_slice_bytes_with_max_var_len(
                &LogicalType::Utf8,
                600_000,
                compute_dict_max_var_len(&LogicalType::Utf8, Some(&huge_dict)),
            ),
            Err(BakError::DecompressionBomb {
                context: "columnstore_arrow_i32_offset_limit",
                ..
            })
        ));
    }

    #[test]
    fn streaming_columnstore_slices_succeed_under_tight_single_slice_budget() {
        // 100 rows of (id: Int64, label: Utf8 dict) decoded in 20-row slices (5 slices).
        // Each slice needs ~160B (id) + ~160B (codes) + ~1300B (label 20*64B) ~= 1.8 KiB.
        // Holding all 5 slices at once requires > 7 KiB, while streaming one slice at a time
        // fits comfortably inside a tight 3 KiB budget!
        let row_count = 100usize;
        let ids: Vec<u64> = (0..row_count as u64).collect();
        let label_str = "L".repeat(60);
        let label_dict =
            ColumnstoreDictionary::from_utf8([label_str.as_str()]).expect("label dict");
        let label_dict_bytes = label_dict.to_bytes().expect("dict bytes");

        let mut columns = BTreeMap::new();
        columns.insert(
            "id".to_owned(),
            ColumnstoreColumnData {
                logical_type: LogicalType::Int64,
                segment_bytes: encode_bitpacked_segment(1, 1, 0, false, 7, 0, &ids, None)
                    .expect("id seg"),
                dictionary_bytes: None,
            },
        );
        columns.insert(
            "label".to_owned(),
            ColumnstoreColumnData {
                logical_type: LogicalType::Utf8,
                segment_bytes: encode_rle_segment(2, 2, 0, true, 0, &[(0, 100)], None)
                    .expect("label seg"),
                dictionary_bytes: Some(label_dict_bytes),
            },
        );

        let rg = ColumnstoreRowgroup {
            rowgroup_id: 0,
            row_count: 100,
            columns,
        };
        let proj = Projection::new(vec!["id".to_owned(), "label".to_owned()]).expect("proj");
        let schema = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, false),
            Field::new("label", DataType::Utf8, false),
        ]));
        let cancel = CancellationToken::new();

        // Tight 3 KiB budget: enough for dictionary + 1 slice, NOT enough for all 5 slices at once!
        let tight_budget = ByteBudget::new(3072).expect("tight budget");
        assert!(matches!(
            rg.decode_projected_slices(&schema, &proj, 20, &tight_budget, &cancel),
            Err(BakError::Core(CoreError::BudgetExceeded { .. }))
        ));
        assert_eq!(tight_budget.stats().in_use, 0);

        let mut total_rows = 0usize;
        let emitted = rg
            .for_each_projected_slice(
                &schema,
                &proj,
                20,
                &tight_budget,
                &cancel,
                |batch, permits| {
                    total_rows += batch.num_rows();
                    let labels = batch
                        .column(1)
                        .as_any()
                        .downcast_ref::<StringArray>()
                        .expect("labels");
                    assert_eq!(labels.value(0), label_str);
                    drop(permits);
                    Ok(())
                },
            )
            .expect("streaming decode fits tight single-slice budget");
        assert_eq!(emitted, 5);
        assert_eq!(total_rows, 100);
        assert_eq!(tight_budget.stats().in_use, 0);
    }

    #[test]
    fn decodes_value_boolean_date32_and_timestamp_microsecond_with_nulls() {
        let budget = ByteBudget::new(16 * 1024).expect("budget");

        // Boolean with null row carrying a code that would overflow i64 if not skipped.
        let bool_bytes = encode_bitpacked_segment(
            1,
            1,
            0,
            false,
            64,
            i64::MAX - 1,
            &[0, 1, 10, 0],
            Some(&[true, true, false, true]),
        )
        .expect("bool seg");
        let bool_seg = ColumnstoreSegment::parse(&bool_bytes).expect("parse bool");
        let (arr, permit) = bool_seg
            .decode_slice_to_arrow(&LogicalType::Boolean, None, 0, 4, &budget)
            .expect("decode bool");
        let bools = arr.as_any().downcast_ref::<BooleanArray>().expect("bools");
        assert_eq!(
            (0..bools.len())
                .map(|i| (!bools.is_null(i)).then(|| bools.value(i)))
                .collect::<Vec<_>>(),
            vec![Some(true), Some(true), None, Some(true)]
        );
        drop(permit);

        // Boolean distinguishing zero (false) vs non-zero (true).
        let bool_zero_bytes =
            encode_bitpacked_segment(1, 1, 0, false, 2, 0, &[0, 1, 2], None).expect("bool zero");
        let bool_zero_seg = ColumnstoreSegment::parse(&bool_zero_bytes).expect("parse bool zero");
        let (arr, permit) = bool_zero_seg
            .decode_slice_to_arrow(&LogicalType::Boolean, None, 0, 3, &budget)
            .expect("decode bool zero");
        let bools = arr.as_any().downcast_ref::<BooleanArray>().expect("bools");
        assert_eq!(
            (0..bools.len()).map(|i| bools.value(i)).collect::<Vec<_>>(),
            vec![false, true, true]
        );
        drop(permit);

        // Date32 with null row.
        let date_bytes = encode_bitpacked_segment(
            2,
            2,
            0,
            false,
            8,
            19_000,
            &[0, 5, 10],
            Some(&[true, false, true]),
        )
        .expect("date seg");
        let date_seg = ColumnstoreSegment::parse(&date_bytes).expect("parse date");
        let (arr, permit) = date_seg
            .decode_slice_to_arrow(&LogicalType::Date32, None, 0, 3, &budget)
            .expect("decode date");
        let dates = arr.as_any().downcast_ref::<Date32Array>().expect("dates");
        assert_eq!(
            (0..dates.len())
                .map(|i| (!dates.is_null(i)).then(|| dates.value(i)))
                .collect::<Vec<_>>(),
            vec![Some(19_000), None, Some(19_010)]
        );
        drop(permit);

        // TimestampMicrosecond with negative base and null row.
        let ts_bytes = encode_bitpacked_segment(
            3,
            3,
            0,
            false,
            16,
            -1_000_000,
            &[0, 500, 1_000],
            Some(&[true, false, true]),
        )
        .expect("ts seg");
        let ts_seg = ColumnstoreSegment::parse(&ts_bytes).expect("parse ts");
        let (arr, permit) = ts_seg
            .decode_slice_to_arrow(&LogicalType::TimestampMicrosecond, None, 0, 3, &budget)
            .expect("decode ts");
        let timestamps = arr
            .as_any()
            .downcast_ref::<TimestampMicrosecondArray>()
            .expect("timestamps");
        assert_eq!(
            (0..timestamps.len())
                .map(|i| (!timestamps.is_null(i)).then(|| timestamps.value(i)))
                .collect::<Vec<_>>(),
            vec![Some(-1_000_000), None, Some(-999_000)]
        );
        drop(permit);
        assert_eq!(budget.stats().in_use, 0);
    }

    #[test]
    fn decodes_binary_and_int32_dictionaries_with_nulls() {
        let budget = ByteBudget::new(16 * 1024).expect("budget");

        // Binary dictionary: null row carries out-of-bounds code (99) to verify lookup is skipped.
        let bin_dict =
            ColumnstoreDictionary::from_binary([[0xDE, 0xAD], [0xBE, 0xEF]]).expect("bin dict");
        let bin_bytes =
            encode_bitpacked_segment(1, 1, 0, true, 8, 0, &[0, 99, 1], Some(&[true, false, true]))
                .expect("bin seg");
        let bin_seg = ColumnstoreSegment::parse(&bin_bytes).expect("parse bin");
        let (arr, permit) = bin_seg
            .decode_slice_to_arrow(&LogicalType::Binary, Some(&bin_dict), 0, 3, &budget)
            .expect("decode bin dict");
        let bins = arr.as_any().downcast_ref::<BinaryArray>().expect("bins");
        assert_eq!(
            (0..bins.len())
                .map(|i| (!bins.is_null(i)).then(|| bins.value(i)))
                .collect::<Vec<_>>(),
            vec![Some(&[0xDE, 0xAD][..]), None, Some(&[0xBE, 0xEF][..])]
        );
        drop(permit);

        // Int32 dictionary with null row carrying out-of-bounds code.
        let i32_dict = ColumnstoreDictionary::Int64(vec![-42, 7]);
        let i32_bytes =
            encode_bitpacked_segment(2, 2, 0, true, 8, 0, &[0, 99, 1], Some(&[true, false, true]))
                .expect("i32 seg");
        let i32_seg = ColumnstoreSegment::parse(&i32_bytes).expect("parse i32");
        let (arr, permit) = i32_seg
            .decode_slice_to_arrow(&LogicalType::Int32, Some(&i32_dict), 0, 3, &budget)
            .expect("decode i32 dict");
        let ints = arr.as_any().downcast_ref::<Int32Array>().expect("ints");
        assert_eq!(
            (0..ints.len())
                .map(|i| (!ints.is_null(i)).then(|| ints.value(i)))
                .collect::<Vec<_>>(),
            vec![Some(-42), None, Some(7)]
        );
        drop(permit);
        assert_eq!(budget.stats().in_use, 0);
    }

    #[test]
    fn rejects_out_of_range_i32_and_out_of_bounds_dictionary_indices() {
        let budget = ByteBudget::new(16 * 1024).expect("budget");

        // Value-encoded Int32 out of range.
        let oob_i32_bytes =
            encode_bitpacked_segment(1, 1, 0, false, 8, i64::from(i32::MAX), &[1], None)
                .expect("oob i32");
        let oob_i32_seg = ColumnstoreSegment::parse(&oob_i32_bytes).expect("parse oob i32");
        assert!(matches!(
            oob_i32_seg.decode_slice_to_arrow(&LogicalType::Int32, None, 0, 1, &budget),
            Err(BakError::InvalidColumnstore {
                detail: "value-encoded Int32 out of range",
            })
        ));

        // Value-encoded Date32 out of range.
        assert!(matches!(
            oob_i32_seg.decode_slice_to_arrow(&LogicalType::Date32, None, 0, 1, &budget),
            Err(BakError::InvalidColumnstore {
                detail: "value-encoded Date32 out of range",
            })
        ));

        // Dictionary-encoded Int32 entry out of range.
        let oob_dict = ColumnstoreDictionary::Int64(vec![i64::from(i32::MAX) + 1]);
        let dict_bytes =
            encode_bitpacked_segment(2, 2, 0, true, 8, 0, &[0], None).expect("dict seg");
        let dict_seg = ColumnstoreSegment::parse(&dict_bytes).expect("parse dict seg");
        assert!(matches!(
            dict_seg.decode_slice_to_arrow(&LogicalType::Int32, Some(&oob_dict), 0, 1, &budget),
            Err(BakError::InvalidColumnstore {
                detail: "dictionary Int32 entry out of range",
            })
        ));

        // Out-of-bounds dictionary index.
        let small_dict = ColumnstoreDictionary::from_binary([[1, 2, 3]]).expect("small dict");
        let oob_idx_bytes =
            encode_bitpacked_segment(3, 3, 0, true, 8, 0, &[5], None).expect("oob idx seg");
        let oob_idx_seg = ColumnstoreSegment::parse(&oob_idx_bytes).expect("parse oob idx");
        assert!(matches!(
            oob_idx_seg.decode_slice_to_arrow(
                &LogicalType::Binary,
                Some(&small_dict),
                0,
                1,
                &budget
            ),
            Err(BakError::InvalidColumnstore {
                detail: "dictionary index out of bounds",
            })
        ));
    }

    #[test]
    fn check_arrow_byte_offset_enforces_overflow_and_i32_limit() {
        let mut total = MAX_ARROW_BYTE_OFFSET - 4;
        check_arrow_byte_offset(&mut total, 4, "columnstore_utf8_offset_bytes")
            .expect("exact limit allowed");
        assert_eq!(total, MAX_ARROW_BYTE_OFFSET);

        assert!(matches!(
            check_arrow_byte_offset(&mut total, 1, "columnstore_utf8_offset_bytes"),
            Err(BakError::DecompressionBomb {
                context: "columnstore_arrow_i32_offset_limit",
                actual,
                limit: MAX_ARROW_BYTE_OFFSET,
            }) if actual == MAX_ARROW_BYTE_OFFSET + 1
        ));

        let mut max_total = usize::MAX;
        assert!(matches!(
            check_arrow_byte_offset(&mut max_total, 1, "columnstore_utf8_offset_bytes"),
            Err(BakError::Overflow {
                context: "columnstore_utf8_offset_bytes",
            })
        ));
        assert!(matches!(
            check_arrow_byte_offset(&mut max_total, 1, "columnstore_binary_offset_bytes"),
            Err(BakError::Overflow {
                context: "columnstore_binary_offset_bytes",
            })
        ));
    }

    #[test]
    #[expect(clippy::too_many_lines)]
    fn rle_cursor_produces_identical_arrays_across_slice_sizes_with_nulls_and_var_dicts() {
        // Multi-run ValueRle + DictionaryRle (Utf8 and Binary) with irregular run lengths and nulls.
        let val_runs: &[(u64, u32)] = &[
            (0, 1),
            (5, 3),
            (10, 17),
            (25, 64),
            (40, 2),
            (100, 113),
            (7, 50),
        ];
        let utf8_runs: &[(u64, u32)] = &[(0, 13), (1, 1), (2, 70), (3, 19), (0, 97), (2, 50)];
        let bin_runs: &[(u64, u32)] = &[(1, 5), (0, 88), (2, 33), (1, 124)];
        let total_rows = 250usize;

        let val_valid: Vec<bool> = (0..total_rows).map(|i| i % 11 != 0).collect();
        let utf8_valid: Vec<bool> = (0..total_rows).map(|i| i % 9 != 0).collect();
        let bin_valid: Vec<bool> = (0..total_rows).map(|i| i % 13 != 0).collect();

        let utf8_dict = ColumnstoreDictionary::from_utf8([
            String::new(),
            "A".to_owned(),
            "MEDIUM_DEPARTMENT_NAME".to_owned(),
            "L".repeat(96),
        ])
        .expect("utf8 dict");
        let bin_dict = ColumnstoreDictionary::from_binary([
            Vec::new(),
            vec![0xDE, 0xAD, 0xBE, 0xEF],
            vec![0x42; 48],
        ])
        .expect("bin dict");

        let mut columns = BTreeMap::new();
        columns.insert(
            "val".to_owned(),
            ColumnstoreColumnData {
                logical_type: LogicalType::Int64,
                segment_bytes: encode_rle_segment(1, 1, 0, false, -100, val_runs, Some(&val_valid))
                    .expect("val rle"),
                dictionary_bytes: None,
            },
        );
        columns.insert(
            "utf8_col".to_owned(),
            ColumnstoreColumnData {
                logical_type: LogicalType::Utf8,
                segment_bytes: encode_rle_segment(2, 2, 0, true, 0, utf8_runs, Some(&utf8_valid))
                    .expect("utf8 rle"),
                dictionary_bytes: Some(utf8_dict.to_bytes().expect("utf8 dict")),
            },
        );
        columns.insert(
            "bin_col".to_owned(),
            ColumnstoreColumnData {
                logical_type: LogicalType::Binary,
                segment_bytes: encode_rle_segment(3, 3, 0, true, 0, bin_runs, Some(&bin_valid))
                    .expect("bin rle"),
                dictionary_bytes: Some(bin_dict.to_bytes().expect("bin dict")),
            },
        );

        let rg = ColumnstoreRowgroup {
            rowgroup_id: 0,
            row_count: u32::try_from(total_rows).expect("rows fit u32"),
            columns,
        };
        let proj = Projection::new(vec![
            "val".to_owned(),
            "utf8_col".to_owned(),
            "bin_col".to_owned(),
        ])
        .expect("proj");
        let schema = Arc::new(Schema::new(vec![
            Field::new("val", DataType::Int64, true),
            Field::new("utf8_col", DataType::Utf8, true),
            Field::new("bin_col", DataType::Binary, true),
        ]));
        let budget = ByteBudget::new(1024 * 1024).expect("budget");
        let cancel = CancellationToken::new();

        let decode_all = |slice_rows: usize| {
            let mut vals: Vec<Option<i64>> = Vec::with_capacity(total_rows);
            let mut strs: Vec<Option<String>> = Vec::with_capacity(total_rows);
            let mut bins: Vec<Option<Vec<u8>>> = Vec::with_capacity(total_rows);
            let emitted = rg
                .for_each_projected_slice(
                    &schema,
                    &proj,
                    slice_rows,
                    &budget,
                    &cancel,
                    |batch, permits| {
                        let v_arr = batch
                            .column(0)
                            .as_any()
                            .downcast_ref::<Int64Array>()
                            .expect("i64");
                        let s_arr = batch
                            .column(1)
                            .as_any()
                            .downcast_ref::<StringArray>()
                            .expect("utf8");
                        let b_arr = batch
                            .column(2)
                            .as_any()
                            .downcast_ref::<BinaryArray>()
                            .expect("bin");
                        for r in 0..batch.num_rows() {
                            vals.push((!v_arr.is_null(r)).then(|| v_arr.value(r)));
                            strs.push((!s_arr.is_null(r)).then(|| s_arr.value(r).to_owned()));
                            bins.push((!b_arr.is_null(r)).then(|| b_arr.value(r).to_vec()));
                        }
                        drop(permits);
                        Ok(())
                    },
                )
                .expect("decode rowgroup");
            assert_eq!(emitted, total_rows.div_ceil(slice_rows));
            assert_eq!(budget.stats().in_use, 0);
            (vals, strs, bins)
        };

        let baseline = decode_all(1024);
        assert_eq!(baseline.0.len(), total_rows);
        for slice_rows in [1usize, 7, 64, 1024] {
            let decoded = decode_all(slice_rows);
            assert_eq!(
                decoded, baseline,
                "decoded rows diverged for slice_rows={slice_rows}"
            );
        }
    }

    #[test]
    fn for_each_projected_slice_rejects_malformed_rle_before_first_slice() {
        // Two runs totaling 10 rows; mutate the SECOND run (after slice 0 of 2 rows) so any
        // deferred validation would have already emitted slice 0.
        let valid_rle = encode_rle_segment(1, 1, 0, false, 0, &[(1, 4), (2, 6)], None)
            .expect("encode valid rle");
        let second_run_len_offset = SEGMENT_HEADER_SIZE + 4 + 12 + 8;

        let cases: &[(&str, u32, &str)] = &[
            ("zero-length run", 0, "RLE run has zero length"),
            (
                "over-length run",
                20,
                "RLE run lengths exceed segment row_count",
            ),
            (
                "under-length run",
                3,
                "RLE total run lengths do not equal segment row_count",
            ),
        ];

        let proj = Projection::new(vec!["col".to_owned()]).expect("proj");
        let schema = Arc::new(Schema::new(vec![Field::new("col", DataType::Int64, false)]));
        let budget = ByteBudget::new(64 * 1024).expect("budget");
        let cancel = CancellationToken::new();

        for &(label, mutated_len, expected_detail) in cases {
            let mut mutated = valid_rle.clone();
            mutated[second_run_len_offset..second_run_len_offset + 4]
                .copy_from_slice(&mutated_len.to_le_bytes());

            let mut columns = BTreeMap::new();
            columns.insert(
                "col".to_owned(),
                ColumnstoreColumnData {
                    logical_type: LogicalType::Int64,
                    segment_bytes: mutated,
                    dictionary_bytes: None,
                },
            );
            let rg = ColumnstoreRowgroup {
                rowgroup_id: 0,
                row_count: 10,
                columns,
            };

            let mut callback_calls = 0usize;
            let err = rg
                .for_each_projected_slice(&schema, &proj, 2, &budget, &cancel, |_batch, permits| {
                    callback_calls += 1;
                    drop(permits);
                    Ok(())
                })
                .expect_err(label);

            assert_eq!(
                callback_calls, 0,
                "{label}: malformed RLE must fail before emitting any slice"
            );
            assert!(
                matches!(err, BakError::InvalidColumnstore { detail } if detail == expected_detail),
                "{label}: unexpected error {err:?}"
            );
            assert_eq!(budget.stats().in_use, 0);
        }
    }

    #[test]
    fn unpack_rle_slice_rejects_malformed_payloads() {
        struct Case<'a> {
            label: &'a str,
            payload: &'a [u8],
            expected_total_rows: usize,
            start_row: usize,
            slice_rows: usize,
            expected_detail: &'a str,
        }

        let mut truncated_entry = Vec::new();
        truncated_entry.extend_from_slice(&1u32.to_le_bytes());
        truncated_entry.extend_from_slice(&42u64.to_le_bytes()); // missing 4-byte run_len

        let mut zero_len_run = Vec::new();
        zero_len_run.extend_from_slice(&1u32.to_le_bytes());
        zero_len_run.extend_from_slice(&7u64.to_le_bytes());
        zero_len_run.extend_from_slice(&0u32.to_le_bytes());

        let mut over_len_runs = Vec::new();
        over_len_runs.extend_from_slice(&2u32.to_le_bytes());
        over_len_runs.extend_from_slice(&1u64.to_le_bytes());
        over_len_runs.extend_from_slice(&4u32.to_le_bytes());
        over_len_runs.extend_from_slice(&2u64.to_le_bytes());
        over_len_runs.extend_from_slice(&8u32.to_le_bytes());

        let mut under_len_runs = Vec::new();
        under_len_runs.extend_from_slice(&1u32.to_le_bytes());
        under_len_runs.extend_from_slice(&1u64.to_le_bytes());
        under_len_runs.extend_from_slice(&4u32.to_le_bytes());

        let zero_runs = 0u32.to_le_bytes();

        let cases = [
            Case {
                label: "missing run_count (empty)",
                payload: &[],
                expected_total_rows: 0,
                start_row: 0,
                slice_rows: 0,
                expected_detail: "RLE payload missing run_count",
            },
            Case {
                label: "missing run_count (3 bytes)",
                payload: &[1, 0, 0],
                expected_total_rows: 1,
                start_row: 0,
                slice_rows: 1,
                expected_detail: "RLE payload missing run_count",
            },
            Case {
                label: "truncated run entry",
                payload: &truncated_entry,
                expected_total_rows: 1,
                start_row: 0,
                slice_rows: 1,
                expected_detail: "RLE run entry truncated",
            },
            Case {
                label: "zero-length run",
                payload: &zero_len_run,
                expected_total_rows: 1,
                start_row: 0,
                slice_rows: 1,
                expected_detail: "RLE run has zero length",
            },
            Case {
                label: "over-length run",
                payload: &over_len_runs,
                expected_total_rows: 10,
                start_row: 0,
                slice_rows: 5,
                expected_detail: "RLE run lengths exceed segment row_count",
            },
            Case {
                label: "under-length run",
                payload: &under_len_runs,
                expected_total_rows: 10,
                start_row: 0,
                slice_rows: 4,
                expected_detail: "RLE total run lengths do not equal segment row_count",
            },
            Case {
                label: "zero runs with non-zero expected_total_rows",
                payload: &zero_runs,
                expected_total_rows: 3,
                start_row: 0,
                slice_rows: 3,
                expected_detail: "RLE total run lengths do not equal segment row_count",
            },
        ];

        for case in &cases {
            let mut out = Vec::new();
            let err = unpack_rle_slice(
                case.payload,
                case.expected_total_rows,
                case.start_row,
                case.slice_rows,
                &mut out,
            )
            .expect_err(case.label);
            assert!(
                matches!(err, BakError::InvalidColumnstore { detail } if detail == case.expected_detail),
                "{}: unexpected error {err:?}",
                case.label
            );
        }
    }

    #[test]
    fn rle_zero_row_segment_with_zero_runs_succeeds() {
        let payload = 0u32.to_le_bytes();
        assert_eq!(
            validate_rle_payload(&payload, 0).expect("validate zero-row RLE"),
            0
        );
        let mut out = Vec::new();
        unpack_rle_slice(&payload, 0, 0, 0, &mut out).expect("unpack zero-row RLE");
        assert_eq!(out, Vec::<u64>::new());
    }

    fn unpack_bitpacked_reference(
        payload: &[u8],
        bit_width: u8,
        start_row: usize,
        slice_rows: usize,
    ) -> Vec<u64> {
        let bw = usize::from(bit_width);
        if bw == 0 {
            return vec![0; slice_rows];
        }
        let mut out = Vec::with_capacity(slice_rows);
        for rel in 0..slice_rows {
            let bit_offset = (start_row + rel) * bw;
            let mut val = 0u64;
            for b in 0..bw {
                let abs_bit = bit_offset + b;
                let bit = u64::from((payload[abs_bit / 8] >> (abs_bit % 8)) & 1);
                val |= bit << b;
            }
            out.push(val);
        }
        out
    }

    #[test]
    fn unpack_bitpacked_slice_matches_scalar_reference_for_all_widths_and_offsets() {
        // Deterministic pseudo-random byte buffer large enough for 128 rows * 64 bits = 1024 bytes.
        let mut full_payload = vec![0u8; 1024];
        let mut state = 0x1234_5678_9abc_def0u64;
        for byte in &mut full_payload {
            state = state
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1_442_695_040_888_963_407);
            *byte = u8::try_from(state >> 56).expect("top byte fits u8");
        }

        for bit_width in 0u8..=64 {
            let bw = usize::from(bit_width);
            // Test every start_row in 0..=15 across multiple slice sizes, including exact-length
            // payloads (no trailing padding bytes) to exercise short tail fallbacks and 9-byte
            // boundary crossings for bit_width 58..=64.
            for start_row in 0usize..=15 {
                for slice_rows in [0usize, 1, 2, 3, 7, 8, 9, 17, 65] {
                    let end_row = start_row + slice_rows;
                    let exact_len = (end_row * bw).div_ceil(8);
                    let exact_payload = &full_payload[..exact_len];

                    let expected =
                        unpack_bitpacked_reference(exact_payload, bit_width, start_row, slice_rows);
                    let mut actual = Vec::new();
                    unpack_bitpacked_slice(
                        exact_payload,
                        bit_width,
                        start_row,
                        slice_rows,
                        &mut actual,
                    )
                    .expect("unpack exact payload");
                    assert_eq!(
                        actual, expected,
                        "mismatch for bit_width={bit_width}, start_row={start_row}, slice_rows={slice_rows} (exact payload)"
                    );

                    // Also verify when payload has trailing bytes (exercises fast word path through
                    // the end of the slice without entering the tail fallback).
                    let padded_len = (exact_len + 16).min(full_payload.len());
                    let padded_payload = &full_payload[..padded_len];
                    let mut actual_padded = Vec::new();
                    unpack_bitpacked_slice(
                        padded_payload,
                        bit_width,
                        start_row,
                        slice_rows,
                        &mut actual_padded,
                    )
                    .expect("unpack padded payload");
                    assert_eq!(
                        actual_padded, expected,
                        "mismatch for bit_width={bit_width}, start_row={start_row}, slice_rows={slice_rows} (padded payload)"
                    );
                }
            }
        }
    }

    #[test]
    fn unpack_bitpacked_slice_rejects_invalid_width_overflow_and_truncation_upfront() {
        // 1. bit_width > 64 rejected upfront.
        let mut out = Vec::new();
        let err = unpack_bitpacked_slice(&[0u8; 64], 65, 0, 1, &mut out)
            .expect_err("bit_width > 64 must fail");
        assert!(matches!(err, BakError::InvalidColumnstore { .. }));
        assert_eq!(out, Vec::<u64>::new());

        // 2. start_row + slice_rows overflow rejected upfront.
        let err = unpack_bitpacked_slice(&[0u8; 64], 8, usize::MAX, 1, &mut out)
            .expect_err("start_row + slice_rows overflow must fail");
        assert!(matches!(
            err,
            BakError::Overflow {
                context: "bitpack_end_row"
            }
        ));
        assert_eq!(out, Vec::<u64>::new());

        // 3. end_row * bit_width overflow rejected upfront.
        let err = unpack_bitpacked_slice(&[0u8; 64], 64, usize::MAX / 32, 1, &mut out)
            .expect_err("end_row * bit_width overflow must fail");
        assert!(matches!(
            err,
            BakError::Overflow {
                context: "bitpack_end_bits"
            }
        ));
        assert_eq!(out, Vec::<u64>::new());

        // 4. Truncated payload rejected upfront before pushing any codes (even for 1 byte short).
        for &(bit_width, start_row, slice_rows) in &[
            (1u8, 0usize, 9usize), // needs 2 bytes
            (7, 3, 10),            // needs ceil(91/8) = 12 bytes
            (8, 2, 5),             // needs 7 bytes
            (16, 1, 4),            // needs 10 bytes
            (32, 0, 3),            // needs 12 bytes
            (59, 2, 5),            // needs ceil(413/8) = 52 bytes
            (64, 1, 2),            // needs 24 bytes
        ] {
            let needed = ((start_row + slice_rows) * usize::from(bit_width)).div_ceil(8);
            let short = vec![0xAAu8; needed - 1];
            let mut codes = Vec::new();
            let err = unpack_bitpacked_slice(&short, bit_width, start_row, slice_rows, &mut codes)
                .expect_err("truncated payload must fail");
            assert!(
                matches!(
                    err,
                    BakError::InvalidColumnstore {
                        detail: "bit-packed payload out of bounds"
                    }
                ),
                "unexpected error for bit_width={bit_width}: {err:?}"
            );
            assert_eq!(
                codes,
                Vec::<u64>::new(),
                "upfront validation must fail before pushing any codes (bit_width={bit_width})"
            );
        }
    }

    #[test]
    fn decode_slice_to_arrow_internal_reuses_codes_scratch_without_reallocation() {
        let row_count = 256usize;
        let slice_rows = 64usize;
        let bp_codes: Vec<u64> = (0..row_count as u64).collect();
        let bp_bytes =
            encode_bitpacked_segment(1, 1, 0, false, 8, 100, &bp_codes, None).expect("bp seg");
        let bp_seg = ColumnstoreSegment::parse(&bp_bytes).expect("parse bp");

        let rle_runs: &[(u64, u32)] = &[(0, 100), (1, 156)];
        let rle_bytes = encode_rle_segment(2, 2, 0, true, 0, rle_runs, None).expect("rle seg");
        let rle_seg = ColumnstoreSegment::parse(&rle_bytes).expect("parse rle");
        let dict = ColumnstoreDictionary::from_utf8(["alpha", "beta"]).expect("dict");
        let max_var_len = compute_dict_max_var_len(&LogicalType::Utf8, Some(&dict));
        let mut rle_cursor =
            RleSliceCursor::new(validate_rle_payload(rle_seg.payload, row_count).expect("rle"));

        let budget = ByteBudget::new(1024 * 1024).expect("budget");
        let mut scratch = Vec::with_capacity(slice_rows);
        let initial_ptr = scratch.as_ptr();
        let initial_cap = scratch.capacity();

        for start in (0..row_count).step_by(slice_rows) {
            let (bp_arr, bp_permit) = bp_seg
                .decode_slice_to_arrow_internal(
                    &LogicalType::Int64,
                    start,
                    slice_rows,
                    &budget,
                    SliceDecodeOptions {
                        dictionary: None,
                        max_var_len: None,
                        rle_cursor: None,
                        codes_scratch: Some(&mut scratch),
                    },
                )
                .expect("decode bp slice");
            assert_eq!(bp_arr.len(), slice_rows);
            assert_eq!(scratch.as_ptr(), initial_ptr);
            assert_eq!(scratch.capacity(), initial_cap);

            let (rle_arr, rle_permit) = rle_seg
                .decode_slice_to_arrow_internal(
                    &LogicalType::Utf8,
                    start,
                    slice_rows,
                    &budget,
                    SliceDecodeOptions {
                        dictionary: Some(&dict),
                        max_var_len,
                        rle_cursor: Some(&mut rle_cursor),
                        codes_scratch: Some(&mut scratch),
                    },
                )
                .expect("decode rle slice");
            assert_eq!(rle_arr.len(), slice_rows);
            assert_eq!(scratch.as_ptr(), initial_ptr);
            assert_eq!(scratch.capacity(), initial_cap);

            drop(bp_permit);
            drop(rle_permit);
        }
        assert_eq!(budget.stats().in_use, 0);
    }
}
