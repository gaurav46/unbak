//! Clean-room SQL Server `PAGE` Data Compression decoder (Compression Information `CI` structure,
//! Anchor Record, Column Prefix matching, and Page Dictionary symbol resolution).
//!
//! Reference:
//! - Microsoft SQL Server Documentation (*Page Compression Implementation*, *Data Compression*).
//! - Clean-room specification in `docs/formats/mssql-page-compression.md` (ADR 0007).
//!
//! # Invariants
//! - Zero `unsafe`, checked arithmetic, and `.get(a..b)` bounds checks on every offset and length.
//! - Mandatory projection pushdown (ADR 0006): dictionary lookups and prefix expansions are
//!   executed lazily ONLY for projected columns.
//! - Anchor records are parsed with `allow_page_symbols = false` so recursive symbol expansion is
//!   structurally impossible.
//! - Every expanded column payload is capped at [`MAX_PAGE_EXPANDED_COLUMN_BYTES`].

use crate::error::{BakError, BakResult};
use crate::le::read_u16_le;
use crate::page::{PAGE_HEADER_SIZE, PAGE_SIZE, Page, PageType};
use crate::record::VarColumnSlice;
use crate::record_cd::{CdColumnValue, CdRecordScratch, ParsedCdRecordRef, parse_cd_record_into};

/// `PageHeader::flag_bits` bit 14 (`0x4000`): marks a `PAGE`-compressed data page whose slot 0
/// holds the Compression Information (`CI`) structure.
pub const PAGE_FLAG_HAS_CI: u16 = 0x4000;

/// Mask for the 3-bit format tag in CI header byte 0.
pub const CI_TAG_MASK: u8 = 0x07;

/// Format tag identifying a Compression Information (`CI`) structure (`0x07`).
pub const CI_TAG: u8 = 0x07;

/// CI header bit 3 (`0x08`): Anchor Record (for Column Prefix compression) is present.
pub const CI_FLAG_HAS_ANCHOR: u8 = 0x08;

/// CI header bit 4 (`0x10`): Page Dictionary symbol table is present.
pub const CI_FLAG_HAS_DICTIONARY: u8 = 0x10;

/// Fixed byte length of the CI header (`13` bytes).
pub const CI_HEADER_SIZE: usize = 13;

/// Hard upper bound on entries in a single Page Dictionary (loop cap).
pub const MAX_PAGE_DICT_ENTRIES: usize = 4096;

/// Hard upper bound on a single expanded column value on an 8 KiB page.
pub const MAX_PAGE_EXPANDED_COLUMN_BYTES: usize = PAGE_SIZE;

/// `0xB` `PageSymbol` tag (`0x01`): `[0x01, idx_lo, idx_hi]` — Page Dictionary literal lookup.
pub const PAGE_SYM_DICT_LITERAL: u8 = 0x01;

/// `0xB` `PageSymbol` tag (`0x02`): `[0x02, prefix_len_lo, prefix_len_hi, suffix...]` —
/// Column Prefix match against the Anchor Record (`anchor[..prefix_len] || suffix`).
pub const PAGE_SYM_ANCHOR_PREFIX: u8 = 0x02;

/// `0xB` `PageSymbol` tag (`0x03`): `[0x03, idx_lo, idx_hi]` — Page Dictionary entry holding a
/// prefix-coded `[prefix_len_lo, prefix_len_hi, suffix...]` expanded against the Anchor Record.
pub const PAGE_SYM_DICT_PREFIX: u8 = 0x03;

/// High-bit compact 1-byte `0xB` `PageSymbol` tag (`0x80..=0xFF`): direct Page Dictionary literal
/// index `usize::from(byte & 0x7F)` (`0..=127`).
pub const PAGE_SYM_COMPACT_DICT_BIT: u8 = 0x80;

/// Returns `true` if `page` is a leaf data page that starts with a Compression Information (`CI`)
/// structure.
///
/// Uncompressed pages can carry [`PAGE_FLAG_HAS_CI`] too, but bit 0 of their first record is `0`.
#[must_use]
pub fn is_page_compressed(page: &Page<'_>) -> bool {
    let hdr = page.header();
    hdr.page_type == PageType::Data
        && hdr.level == 0
        && (hdr.flag_bits & PAGE_FLAG_HAS_CI) != 0
        && !matches!(page.record_slice(0), Ok(Some(&[status_a, ..])) if status_a & 1 == 0)
}

/// Zero-copy validated Page Dictionary symbol table parsed from a `CI` structure.
#[derive(Debug, Clone, Copy)]
pub struct PageDictionary<'a> {
    bytes: &'a [u8],
    entry_count: u16,
    offsets_bytes: &'a [u8],
    data_start: usize,
    file_id: i16,
    page_id: i32,
}

impl<'a> PageDictionary<'a> {
    /// Parse and validate a Page Dictionary slice from a `CI` structure.
    ///
    /// Layout:
    /// - `+0..2`: `entry_count: u16 LE` (`<= MAX_PAGE_DICT_ENTRIES`)
    /// - `+2 .. 2 + entry_count * 2`: `[u16 LE; entry_count]` monotonically non-decreasing end
    ///   offsets relative to the start of the dictionary slice (`>= data_start` and `<= bytes.len()`)
    /// - `data_start..`: contiguous symbol payload bytes.
    ///
    /// # Errors
    /// Returns [`BakError::InvalidPage`] if truncated, oversized, or offsets are non-monotonic /
    /// out of bounds.
    pub fn parse(bytes: &'a [u8], file_id: i16, page_id: i32) -> BakResult<Self> {
        let entry_count = read_u16_le(bytes, 0).ok_or(BakError::InvalidPage {
            file_id,
            page_id,
            detail: "PAGE dictionary truncated before entry_count",
        })?;
        let count_usize = usize::from(entry_count);
        if count_usize > MAX_PAGE_DICT_ENTRIES {
            return Err(BakError::InvalidPage {
                file_id,
                page_id,
                detail: "PAGE dictionary entry_count exceeds maximum cap",
            });
        }

        let offs_len = count_usize.checked_mul(2).ok_or(BakError::Overflow {
            context: "page_dict_offsets_len",
        })?;
        let data_start = 2usize.checked_add(offs_len).ok_or(BakError::Overflow {
            context: "page_dict_data_start",
        })?;
        let offsets_bytes = bytes.get(2..data_start).ok_or(BakError::InvalidPage {
            file_id,
            page_id,
            detail: "PAGE dictionary offset table truncated",
        })?;

        // Validate all offsets up front so lookups are guaranteed safe and monotonic.
        let mut prev_end = data_start;
        for chunk in offsets_bytes.as_chunks::<2>().0 {
            let end = usize::from(u16::from_le_bytes(*chunk));
            if end < prev_end || end > bytes.len() {
                return Err(BakError::InvalidPage {
                    file_id,
                    page_id,
                    detail: "PAGE dictionary offset entry is non-monotonic or out of bounds",
                });
            }
            prev_end = end;
        }

        Ok(Self {
            bytes,
            entry_count,
            offsets_bytes,
            data_start,
            file_id,
            page_id,
        })
    }

    /// Number of symbol entries in this Page Dictionary.
    #[must_use]
    pub fn len(&self) -> usize {
        usize::from(self.entry_count)
    }

    /// Returns `true` if this Page Dictionary contains zero entries.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.entry_count == 0
    }

    /// Borrow the raw bytes for dictionary symbol `index` (`0..self.len()`).
    ///
    /// # Errors
    /// Returns [`BakError::InvalidPage`] if `index` is out of bounds.
    pub fn entry(&self, index: usize) -> BakResult<&'a [u8]> {
        if index >= usize::from(self.entry_count) {
            return Err(BakError::InvalidPage {
                file_id: self.file_id,
                page_id: self.page_id,
                detail: "PAGE dictionary symbol index out of bounds",
            });
        }

        let start = if index == 0 {
            self.data_start
        } else {
            self.read_end_offset(index - 1)?
        };
        let end = self.read_end_offset(index)?;
        self.bytes.get(start..end).ok_or(BakError::InvalidPage {
            file_id: self.file_id,
            page_id: self.page_id,
            detail: "PAGE dictionary entry slice out of bounds",
        })
    }

    fn read_end_offset(&self, index: usize) -> BakResult<usize> {
        let pos = index.checked_mul(2).ok_or(BakError::Overflow {
            context: "page_dict_offset_pos",
        })?;
        let _end = pos.checked_add(2).ok_or(BakError::Overflow {
            context: "page_dict_offset_end",
        })?;
        read_u16_le(self.offsets_bytes, pos)
            .map(usize::from)
            .ok_or(BakError::InvalidPage {
                file_id: self.file_id,
                page_id: self.page_id,
                detail: "PAGE dictionary offset index out of bounds",
            })
    }
}

/// Borrowed parsed SQL Server `PAGE` Compression Information (`CI`) structure whose optional
/// Anchor Record offsets live in a caller-owned [`CdRecordScratch`].
#[derive(Debug, Clone, Copy)]
pub struct PageCompressionInfoRef<'a, 's> {
    file_id: i16,
    page_id: i32,
    page_mod_count: u16,
    anchor: Option<ParsedCdRecordRef<'a, 's>>,
    dictionary: Option<PageDictionary<'a>>,
}

struct ParsedCiParts<'a> {
    page_mod_count: u16,
    anchor_slice: Option<&'a [u8]>,
    dictionary: Option<PageDictionary<'a>>,
}

#[expect(clippy::too_many_lines)]
fn parse_ci_parts(ci_slice: &[u8], file_id: i16, page_id: i32) -> BakResult<ParsedCiParts<'_>> {
    let hdr_err = || BakError::InvalidPage {
        file_id,
        page_id,
        detail: "CI structure shorter than 13-byte header",
    };
    let hdr = ci_slice.get(0..CI_HEADER_SIZE).ok_or_else(hdr_err)?;

    let flags = hdr[0];
    if (flags & CI_TAG_MASK) != CI_TAG {
        return Err(BakError::InvalidPage {
            file_id,
            page_id,
            detail: "CI structure header does not carry tag 0x07",
        });
    }

    let ci_len = usize::from(read_u16_le(hdr, 1).ok_or_else(hdr_err)?);
    let max_ci = PAGE_SIZE - PAGE_HEADER_SIZE;
    if ci_len < CI_HEADER_SIZE || ci_len > ci_slice.len() || ci_len > max_ci {
        return Err(BakError::InvalidPage {
            file_id,
            page_id,
            detail: "CI declared length out of bounds",
        });
    }
    let ci_bytes = ci_slice.get(0..ci_len).ok_or(BakError::InvalidPage {
        file_id,
        page_id,
        detail: "CI slice truncated",
    })?;

    let page_mod_count = read_u16_le(hdr, 3).ok_or_else(hdr_err)?;
    let anchor_offset = usize::from(read_u16_le(hdr, 5).ok_or_else(hdr_err)?);
    let anchor_len = usize::from(read_u16_le(hdr, 7).ok_or_else(hdr_err)?);
    let dict_offset = usize::from(read_u16_le(hdr, 9).ok_or_else(hdr_err)?);
    let dict_len = usize::from(read_u16_le(hdr, 11).ok_or_else(hdr_err)?);

    let has_anchor = (flags & CI_FLAG_HAS_ANCHOR) != 0;
    let has_dict = (flags & CI_FLAG_HAS_DICTIONARY) != 0;

    let anchor_range = if has_anchor {
        if anchor_offset < CI_HEADER_SIZE || anchor_len == 0 {
            return Err(BakError::InvalidPage {
                file_id,
                page_id,
                detail: "CI anchor offset overlaps header or has zero length",
            });
        }
        let anchor_end = anchor_offset
            .checked_add(anchor_len)
            .ok_or(BakError::Overflow {
                context: "ci_anchor_end",
            })?;
        Some((anchor_offset, anchor_end))
    } else {
        None
    };

    let dict_range = if has_dict {
        if dict_offset < CI_HEADER_SIZE || dict_len == 0 {
            return Err(BakError::InvalidPage {
                file_id,
                page_id,
                detail: "CI dictionary offset overlaps header or has zero length",
            });
        }
        let dict_end = dict_offset
            .checked_add(dict_len)
            .ok_or(BakError::Overflow {
                context: "ci_dict_end",
            })?;
        Some((dict_offset, dict_end))
    } else {
        None
    };

    if let (Some((a_start, a_end)), Some((d_start, d_end))) = (anchor_range, dict_range)
        && !(a_end <= d_start || d_end <= a_start)
    {
        return Err(BakError::InvalidPage {
            file_id,
            page_id,
            detail: "CI anchor and dictionary regions overlap",
        });
    }

    let anchor_slice = if let Some((a_start, a_end)) = anchor_range {
        Some(ci_bytes.get(a_start..a_end).ok_or(BakError::InvalidPage {
            file_id,
            page_id,
            detail: "CI anchor record extends past CI length",
        })?)
    } else {
        None
    };

    let dictionary = if let Some((d_start, d_end)) = dict_range {
        let dict_slice = ci_bytes.get(d_start..d_end).ok_or(BakError::InvalidPage {
            file_id,
            page_id,
            detail: "CI dictionary extends past CI length",
        })?;
        Some(PageDictionary::parse(dict_slice, file_id, page_id)?)
    } else {
        None
    };

    Ok(ParsedCiParts {
        page_mod_count,
        anchor_slice,
        dictionary,
    })
}

fn extract_page_ci_slot0<'a>(page: &Page<'a>) -> BakResult<(&'a [u8], i16, i32)> {
    let hdr = page.header();
    if !is_page_compressed(page) {
        return Err(BakError::InvalidPage {
            file_id: hdr.file_id,
            page_id: hdr.page_id,
            detail: "page is not marked PAGE-compressed (m_flagBits & 0x4000 == 0)",
        });
    }
    if hdr.slot_count == 0 {
        return Err(BakError::InvalidPage {
            file_id: hdr.file_id,
            page_id: hdr.page_id,
            detail: "PAGE-compressed page has zero slots (missing slot 0 CI structure)",
        });
    }
    let slot0 = page.record_slice(0)?.ok_or(BakError::InvalidPage {
        file_id: hdr.file_id,
        page_id: hdr.page_id,
        detail: "PAGE-compressed page slot 0 (CI structure) is empty",
    })?;
    Ok((slot0, hdr.file_id, hdr.page_id))
}

impl<'a, 's> PageCompressionInfoRef<'a, 's> {
    /// Parse the `CI` structure from slot 0 of a `PAGE`-compressed [`Page`], storing Anchor Record
    /// column offsets in a caller-owned `anchor_scratch` buffer and optionally bounding Anchor
    /// Record nibble decoding to `max_col_idx`.
    ///
    /// # Errors
    /// Returns [`BakError::InvalidPage`] or [`BakError::InvalidRecord`] if `page` is not marked
    /// `PAGE`-compressed, slot 0 is missing, or the CI header / Anchor Record / Page Dictionary is
    /// malformed.
    pub fn parse_into(
        page: &Page<'a>,
        bit_columns: &'a [bool],
        max_col_idx: Option<usize>,
        anchor_scratch: &'s mut CdRecordScratch,
    ) -> BakResult<Self> {
        let (slot0, file_id, page_id) = extract_page_ci_slot0(page)?;
        Self::parse_ci_bytes_into(
            slot0,
            bit_columns,
            file_id,
            page_id,
            max_col_idx,
            anchor_scratch,
        )
    }

    /// Parse a raw Compression Information (`CI`) byte slice into a borrowed
    /// [`PageCompressionInfoRef`], storing Anchor Record column offsets in `anchor_scratch` and
    /// optionally bounding Anchor Record nibble decoding to `max_col_idx`.
    ///
    /// # Errors
    /// Returns [`BakError::InvalidPage`] or [`BakError::InvalidRecord`] if the CI header, anchor
    /// record, or dictionary is truncated, overlapping, or malformed.
    pub fn parse_ci_bytes_into(
        ci_slice: &'a [u8],
        bit_columns: &'a [bool],
        file_id: i16,
        page_id: i32,
        max_col_idx: Option<usize>,
        anchor_scratch: &'s mut CdRecordScratch,
    ) -> BakResult<Self> {
        let parts = parse_ci_parts(ci_slice, file_id, page_id)?;
        let anchor = if let Some(anchor_slice) = parts.anchor_slice {
            // Parse anchor with `allow_page_symbols = false` so recursive 0xB is forbidden!
            Some(parse_cd_record_into(
                anchor_slice,
                bit_columns,
                file_id,
                page_id,
                0,
                max_col_idx,
                anchor_scratch,
            )?)
        } else {
            None
        };

        Ok(Self {
            file_id,
            page_id,
            page_mod_count: parts.page_mod_count,
            anchor,
            dictionary: parts.dictionary,
        })
    }

    /// Page modification counter from the CI header (`page_mod_count`).
    #[must_use]
    pub const fn page_mod_count(&self) -> u16 {
        self.page_mod_count
    }

    /// Borrow the parsed Anchor Record, if present.
    #[must_use]
    pub const fn anchor(&self) -> Option<ParsedCdRecordRef<'a, 's>> {
        self.anchor
    }

    /// Borrow the parsed Page Dictionary, if present.
    #[must_use]
    pub const fn dictionary(&self) -> Option<&PageDictionary<'a>> {
        self.dictionary.as_ref()
    }

    /// Borrow the raw CD byte slice of column `col_idx` from the Anchor Record (for prefix
    /// matching).
    ///
    /// # Errors
    /// Returns [`BakError::InvalidPage`] if no anchor record is present or the anchor column is
    /// complex/non-byte-sliceable.
    pub fn anchor_column_bytes(&self, col_idx: usize) -> BakResult<&'a [u8]> {
        let anchor = self.anchor.as_ref().ok_or(BakError::InvalidPage {
            file_id: self.file_id,
            page_id: self.page_id,
            detail: "prefix symbol references Anchor Record, but CI has no anchor",
        })?;
        match anchor.column_value(col_idx)? {
            CdColumnValue::ZeroOrEmpty => Ok(&[]),
            CdColumnValue::Short(b) => Ok(b),
            CdColumnValue::Long(v) if !v.is_complex => Ok(v.bytes),
            _ => Err(BakError::InvalidPage {
                file_id: self.file_id,
                page_id: self.page_id,
                detail: "anchor column is NULL, bit, or complex and cannot supply a prefix",
            }),
        }
    }

    /// Resolve a `0xB` (`PageSymbol`) token for column `col_idx`, returning the reconstructed
    /// logical CD wire bytes.
    ///
    /// Dictionary literals and single-sided prefix expansions (empty prefix or empty suffix) are
    /// returned directly as borrowed slices from the page buffer or `symbol_token` without
    /// touching `out`. `out` is only cleared and populated as scratch storage when joining a
    /// non-empty anchor prefix with a non-empty suffix, so callers must read the returned slice
    /// rather than inspecting `out`.
    ///
    /// # Errors
    /// Returns [`BakError::InvalidPage`] or [`BakError::DecompressionBomb`] if the symbol token is
    /// malformed, references a missing dictionary/anchor entry, or exceeds
    /// [`MAX_PAGE_EXPANDED_COLUMN_BYTES`].
    pub fn resolve_symbol<'out>(
        &self,
        col_idx: usize,
        symbol_token: &'out [u8],
        out: &'out mut Vec<u8>,
    ) -> BakResult<&'out [u8]>
    where
        'a: 'out,
    {
        let tag = *symbol_token.first().ok_or(BakError::InvalidPage {
            file_id: self.file_id,
            page_id: self.page_id,
            detail: "empty 0xB page symbol token",
        })?;

        // Compact 1-byte Page Dictionary literal reference (`0x80..=0xFF`).
        if (tag & PAGE_SYM_COMPACT_DICT_BIT) != 0 {
            if symbol_token.len() != 1 {
                return Err(BakError::InvalidPage {
                    file_id: self.file_id,
                    page_id: self.page_id,
                    detail: "compact 1-byte page dictionary symbol has trailing bytes",
                });
            }
            let dict = self.dictionary.as_ref().ok_or(BakError::InvalidPage {
                file_id: self.file_id,
                page_id: self.page_id,
                detail: "page symbol references Page Dictionary, but CI has no dictionary",
            })?;
            let idx = usize::from(tag & 0x7f);
            let entry = dict.entry(idx)?;
            if entry.len() > MAX_PAGE_EXPANDED_COLUMN_BYTES {
                return Err(BakError::DecompressionBomb {
                    context: "page_dict_entry_len",
                    actual: entry.len(),
                    limit: MAX_PAGE_EXPANDED_COLUMN_BYTES,
                });
            }
            return Ok(entry);
        }

        match tag {
            PAGE_SYM_DICT_LITERAL => {
                if symbol_token.len() != 3 {
                    return Err(BakError::InvalidPage {
                        file_id: self.file_id,
                        page_id: self.page_id,
                        detail: "extended dictionary literal symbol must be exactly 3 bytes",
                    });
                }
                let idx =
                    usize::from(read_u16_le(symbol_token, 1).ok_or(BakError::InvalidPage {
                        file_id: self.file_id,
                        page_id: self.page_id,
                        detail: "extended dictionary literal symbol must be exactly 3 bytes",
                    })?);
                let dict = self.dictionary.as_ref().ok_or(BakError::InvalidPage {
                    file_id: self.file_id,
                    page_id: self.page_id,
                    detail: "page symbol references Page Dictionary, but CI has no dictionary",
                })?;
                let entry = dict.entry(idx)?;
                if entry.len() > MAX_PAGE_EXPANDED_COLUMN_BYTES {
                    return Err(BakError::DecompressionBomb {
                        context: "page_dict_literal_len",
                        actual: entry.len(),
                        limit: MAX_PAGE_EXPANDED_COLUMN_BYTES,
                    });
                }
                Ok(entry)
            }
            PAGE_SYM_ANCHOR_PREFIX => {
                let prefix_payload = symbol_token.get(1..).ok_or(BakError::InvalidPage {
                    file_id: self.file_id,
                    page_id: self.page_id,
                    detail: "anchor prefix symbol truncated",
                })?;
                self.expand_prefix_payload(col_idx, prefix_payload, out)
            }
            PAGE_SYM_DICT_PREFIX => {
                if symbol_token.len() != 3 {
                    return Err(BakError::InvalidPage {
                        file_id: self.file_id,
                        page_id: self.page_id,
                        detail: "dictionary-prefix symbol must be exactly 3 bytes",
                    });
                }
                let idx =
                    usize::from(read_u16_le(symbol_token, 1).ok_or(BakError::InvalidPage {
                        file_id: self.file_id,
                        page_id: self.page_id,
                        detail: "dictionary-prefix symbol must be exactly 3 bytes",
                    })?);
                let dict = self.dictionary.as_ref().ok_or(BakError::InvalidPage {
                    file_id: self.file_id,
                    page_id: self.page_id,
                    detail: "dictionary-prefix symbol references missing Page Dictionary",
                })?;
                let entry = dict.entry(idx)?;
                self.expand_prefix_payload(col_idx, entry, out)
            }
            _ => Err(BakError::InvalidPage {
                file_id: self.file_id,
                page_id: self.page_id,
                detail: "unrecognized 0xB page symbol token tag",
            }),
        }
    }

    fn expand_prefix_payload<'out>(
        &self,
        col_idx: usize,
        payload: &'out [u8],
        out: &'out mut Vec<u8>,
    ) -> BakResult<&'out [u8]>
    where
        'a: 'out,
    {
        let prefix_len = usize::from(read_u16_le(payload, 0).ok_or(BakError::InvalidPage {
            file_id: self.file_id,
            page_id: self.page_id,
            detail: "prefix payload truncated before 2-byte prefix_len",
        })?);
        let suffix = payload.get(2..).unwrap_or(&[]);

        let anchor_bytes = self.anchor_column_bytes(col_idx)?;
        let prefix = anchor_bytes
            .get(0..prefix_len)
            .ok_or(BakError::InvalidPage {
                file_id: self.file_id,
                page_id: self.page_id,
                detail: "prefix_len exceeds Anchor Record column byte length",
            })?;

        let total_len = prefix
            .len()
            .checked_add(suffix.len())
            .ok_or(BakError::Overflow {
                context: "page_prefix_expanded_len",
            })?;
        if total_len > MAX_PAGE_EXPANDED_COLUMN_BYTES {
            return Err(BakError::DecompressionBomb {
                context: "page_prefix_expanded_len",
                actual: total_len,
                limit: MAX_PAGE_EXPANDED_COLUMN_BYTES,
            });
        }

        if prefix.is_empty() {
            return Ok(suffix);
        }
        if suffix.is_empty() {
            return Ok(prefix);
        }

        out.clear();
        out.reserve(total_len);
        out.extend_from_slice(prefix);
        out.extend_from_slice(suffix);
        Ok(out.as_slice())
    }
}

/// Fully resolved logical column value from a `PAGE`-compressed CD record.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResolvedPageColumn<'a> {
    /// Column is SQL `NULL`.
    Null,
    /// Column is `0` / empty / `bit = false`.
    ZeroOrEmpty,
    /// Column is a `bit` value decoded from the CD nibble.
    Bit(bool),
    /// Resolved logical CD wire bytes (from short region, long region, dictionary, or prefix
    /// expansion against the page's Anchor Record).
    Bytes(&'a [u8]),
    /// Complex row-overflow / LOB pointer in the Long Data Region (`0xA` with bit 15 set).
    Complex(VarColumnSlice<'a>),
}

/// Resolve a single projected column `col_idx` of a borrowed `PAGE`-compressed CD `record`
/// against a borrowed [`PageCompressionInfoRef`].
///
/// Dictionary literals and single-sided prefix expansions borrow directly from the page buffer or
/// symbol token; `scratch` is only written when prefix expansion joins a non-empty anchor prefix
/// with a non-empty suffix. Callers must read the returned [`ResolvedPageColumn`] slice rather
/// than inspecting `scratch`.
///
/// Unselected columns are never touched or expanded (ADR 0006).
///
/// # Errors
/// Returns [`BakError`] if the CD record or `0xB` page symbol is malformed.
pub fn resolve_page_cd_column_ref<'a>(
    record: ParsedCdRecordRef<'a, '_>,
    ci: PageCompressionInfoRef<'a, '_>,
    col_idx: usize,
    scratch: &'a mut Vec<u8>,
) -> BakResult<ResolvedPageColumn<'a>> {
    match record.column_value(col_idx)? {
        CdColumnValue::Null => Ok(ResolvedPageColumn::Null),
        CdColumnValue::ZeroOrEmpty => Ok(ResolvedPageColumn::ZeroOrEmpty),
        CdColumnValue::Bit(flag) => Ok(ResolvedPageColumn::Bit(flag)),
        CdColumnValue::Short(raw) => Ok(ResolvedPageColumn::Bytes(raw)),
        CdColumnValue::Long(var) => {
            if var.is_complex {
                Ok(ResolvedPageColumn::Complex(var))
            } else {
                Ok(ResolvedPageColumn::Bytes(var.bytes))
            }
        }
        CdColumnValue::PageSymbol(token) => {
            let expanded = ci.resolve_symbol(col_idx, token, scratch)?;
            Ok(ResolvedPageColumn::Bytes(expanded))
        }
    }
}

/// Build a valid Compression Information (`CI`) byte payload from an optional Anchor CD record
/// and optional Page Dictionary symbol entries (for deterministic synthetic tests).
///
/// # Errors
/// Returns [`BakError::Overflow`] if the constructed CI structure exceeds `u16::MAX` or page size.
#[cfg(any(test, feature = "test-support"))]
pub fn build_ci_bytes(
    anchor_cd: Option<&[u8]>,
    dict_entries: &[&[u8]],
    page_mod_count: u16,
) -> BakResult<Vec<u8>> {
    let mut flags = CI_TAG;
    let mut out = vec![0u8; CI_HEADER_SIZE];

    let (anchor_offset, anchor_len) = if let Some(anchor) = anchor_cd {
        flags |= CI_FLAG_HAS_ANCHOR;
        let off = u16::try_from(out.len()).map_err(|_| BakError::Overflow {
            context: "build_ci_anchor_off",
        })?;
        let len = u16::try_from(anchor.len()).map_err(|_| BakError::Overflow {
            context: "build_ci_anchor_len",
        })?;
        out.extend_from_slice(anchor);
        (off, len)
    } else {
        (0u16, 0u16)
    };

    let (dict_offset, dict_len) = if dict_entries.is_empty() {
        (0u16, 0u16)
    } else {
        flags |= CI_FLAG_HAS_DICTIONARY;
        let off = u16::try_from(out.len()).map_err(|_| BakError::Overflow {
            context: "build_ci_dict_off",
        })?;
        let entry_count = u16::try_from(dict_entries.len()).map_err(|_| BakError::Overflow {
            context: "build_ci_dict_count",
        })?;
        let data_start = 2usize
            .checked_add(
                dict_entries
                    .len()
                    .checked_mul(2)
                    .ok_or(BakError::Overflow {
                        context: "build_ci_dict_offs",
                    })?,
            )
            .ok_or(BakError::Overflow {
                context: "build_ci_dict_start",
            })?;

        let mut dict_buf = Vec::new();
        dict_buf.extend_from_slice(&entry_count.to_le_bytes());
        let mut cursor = data_start;
        for entry in dict_entries {
            cursor = cursor.checked_add(entry.len()).ok_or(BakError::Overflow {
                context: "build_ci_dict_cursor",
            })?;
            let end_u16 = u16::try_from(cursor).map_err(|_| BakError::Overflow {
                context: "build_ci_dict_end_u16",
            })?;
            dict_buf.extend_from_slice(&end_u16.to_le_bytes());
        }
        for entry in dict_entries {
            dict_buf.extend_from_slice(entry);
        }

        let len = u16::try_from(dict_buf.len()).map_err(|_| BakError::Overflow {
            context: "build_ci_dict_len",
        })?;
        out.extend_from_slice(&dict_buf);
        (off, len)
    };

    let ci_len = u16::try_from(out.len()).map_err(|_| BakError::Overflow {
        context: "build_ci_len",
    })?;
    out[0] = flags;
    out[1..3].copy_from_slice(&ci_len.to_le_bytes());
    out[3..5].copy_from_slice(&page_mod_count.to_le_bytes());
    out[5..7].copy_from_slice(&anchor_offset.to_le_bytes());
    out[7..9].copy_from_slice(&anchor_len.to_le_bytes());
    out[9..11].copy_from_slice(&dict_offset.to_le_bytes());
    out[11..13].copy_from_slice(&dict_len.to_le_bytes());

    Ok(out)
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use arrow_array::{Array as _, Int32Array, StringArray};
    use arrow_schema::{DataType, Field, Schema};
    use unbak_types::LogicalType;

    use super::*;
    use crate::arrow_builder::ProjectedBatchBuilder;
    use crate::catalog::{AddedColumnDefault, PhysicalColumn};
    use crate::record_cd::{
        CD_FLAG_HAS_LONG_DATA, CD_TAG_PRIMARY, decode_cd_int, parse_cd_record_page_into,
    };

    fn pack_nibbles(nibbles: &[u8]) -> Vec<u8> {
        let mut out = vec![0u8; nibbles.len().div_ceil(2)];
        for (i, &n) in nibbles.iter().enumerate() {
            if i.is_multiple_of(2) {
                out[i / 2] |= n & 0x0f;
            } else {
                out[i / 2] |= (n & 0x0f) << 4;
            }
        }
        out
    }

    fn encode_cd_i32(v: i32) -> Vec<u8> {
        if v == 0 {
            return Vec::new();
        }
        let be = v.to_be_bytes();
        let mut start = 0usize;
        while start < 3 {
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

    /// Craft a CD record with `nibbles`, `short_data`, and `long_entries` (for both 0xA and 0xB).
    fn craft_cd_record(nibbles: &[u8], short_data: &[u8], long_entries: &[&[u8]]) -> Vec<u8> {
        let mut rec = Vec::new();
        let has_long = !long_entries.is_empty();
        rec.push(if has_long {
            CD_TAG_PRIMARY | CD_FLAG_HAS_LONG_DATA
        } else {
            CD_TAG_PRIMARY
        });
        rec.push(u8::try_from(nibbles.len()).expect("col count fits u8"));
        rec.extend_from_slice(&pack_nibbles(nibbles));
        rec.extend_from_slice(short_data);
        if has_long {
            let lcnt = u16::try_from(long_entries.len()).expect("u16");
            rec.extend_from_slice(&lcnt.to_le_bytes());
            let mut cursor = rec.len() + long_entries.len() * 2;
            for e in long_entries {
                cursor += e.len();
                rec.extend_from_slice(&u16::try_from(cursor).expect("u16").to_le_bytes());
            }
            for e in long_entries {
                rec.extend_from_slice(e);
            }
        }
        rec
    }

    fn craft_page_compressed_page(ci_bytes: &[u8], row_records: &[&[u8]]) -> [u8; PAGE_SIZE] {
        let mut raw = [0u8; PAGE_SIZE];
        raw[0] = 1; // header_version
        raw[1] = 1; // PageType::Data
        raw[4..6].copy_from_slice(&PAGE_FLAG_HAS_CI.to_le_bytes());
        let slot_cnt = u16::try_from(1 + row_records.len()).expect("slot count");
        raw[22..24].copy_from_slice(&slot_cnt.to_le_bytes());
        raw[24..28].copy_from_slice(&777i32.to_le_bytes()); // m_objId
        raw[32..36].copy_from_slice(&200i32.to_le_bytes()); // m_pageId
        raw[36..38].copy_from_slice(&1i16.to_le_bytes()); // m_fileId

        let mut cursor = PAGE_HEADER_SIZE;
        let mut write_slot = |slot_idx: usize, payload: &[u8]| {
            let start = cursor;
            let end = start + payload.len();
            raw[start..end].copy_from_slice(payload);
            let slot_pos = PAGE_SIZE - (slot_idx + 1) * 2;
            raw[slot_pos..slot_pos + 2]
                .copy_from_slice(&u16::try_from(start).expect("offset").to_le_bytes());
            cursor = end;
        };

        write_slot(0, ci_bytes);
        for (i, rec) in row_records.iter().enumerate() {
            write_slot(i + 1, rec);
        }
        raw
    }

    #[test]
    #[expect(clippy::too_many_lines)]
    fn decodes_crafted_page_compressed_page_with_anchor_prefix_and_dictionary_symbols() {
        // Table schema: (id INT, mrn VARCHAR(32), dept VARCHAR(32), note VARCHAR(64))
        //
        // Anchor Record (stored in CI):
        //   col 0 (id):   1000
        //   col 1 (mrn):  "SYNTH-MRN-2026-0000"
        //   col 2 (dept): "CARDIOLOGY"
        //   col 3 (note): "SYNTHETIC_CLINICAL_NOTE_DEFAULT"
        let id_1000 = encode_cd_i32(1000);
        let anchor_cd = craft_cd_record(
            &[
                u8::try_from(id_1000.len() + 1).expect("nibble"),
                0xa,
                0xa,
                0xa,
            ],
            &id_1000,
            &[
                b"SYNTH-MRN-2026-0000",
                b"CARDIOLOGY",
                b"SYNTHETIC_CLINICAL_NOTE_DEFAULT",
            ],
        );

        // Page Dictionary entries:
        //   0: literal "CARDIOLOGY"
        //   1: literal "ONCOLOGY"
        //   2: prefix-coded [prefix_len=24 ("SYNTHETIC_CLINICAL_NOTE_"), suffix="ALPHA"]
        let mut dict_entry_2 = Vec::new();
        dict_entry_2.extend_from_slice(&24u16.to_le_bytes());
        dict_entry_2.extend_from_slice(b"ALPHA");

        let ci_bytes = build_ci_bytes(
            Some(&anchor_cd),
            &[b"CARDIOLOGY", b"ONCOLOGY", dict_entry_2.as_slice()],
            7,
        )
        .expect("build CI");

        // Row 1:
        //   col 0: inline short int 1001
        //   col 1: 0xB Anchor Prefix (prefix_len=15 "SYNTH-MRN-2026-" + suffix "0042")
        //   col 2: 0xB Compact 1-byte Dict ref 0 -> "CARDIOLOGY"
        //   col 3: 0xB Dict + Prefix ref 2 -> "SYNTHETIC_CLINICAL_NOTE_ALPHA"
        let id_1001 = encode_cd_i32(1001);
        let mut sym_mrn_1 = vec![PAGE_SYM_ANCHOR_PREFIX];
        sym_mrn_1.extend_from_slice(&15u16.to_le_bytes());
        sym_mrn_1.extend_from_slice(b"0042");
        let sym_dept_1 = [PAGE_SYM_COMPACT_DICT_BIT]; // dict index 0
        let sym_note_1 = [PAGE_SYM_DICT_PREFIX, 2, 0]; // dict index 2 -> prefix expand!
        let row1 = craft_cd_record(
            &[
                u8::try_from(id_1001.len() + 1).expect("nibble"),
                0xb,
                0xb,
                0xb,
            ],
            &id_1001,
            &[&sym_mrn_1, &sym_dept_1, &sym_note_1],
        );

        // Row 2:
        //   col 0: inline short int 1002
        //   col 1: 0xB Anchor Prefix exact prefix (prefix_len=15 + empty suffix -> "SYNTH-MRN-2026-")
        //   col 2: 0xB Extended 2-byte Dict literal ref 1 -> "ONCOLOGY"
        //   col 3: NULL (0x0)
        let id_1002 = encode_cd_i32(1002);
        let mut sym_mrn_2 = vec![PAGE_SYM_ANCHOR_PREFIX];
        sym_mrn_2.extend_from_slice(&15u16.to_le_bytes());
        let sym_dept_2 = [PAGE_SYM_DICT_LITERAL, 1, 0];
        let row2 = craft_cd_record(
            &[
                u8::try_from(id_1002.len() + 1).expect("nibble"),
                0xb,
                0xb,
                0x0,
            ],
            &id_1002,
            &[&sym_mrn_2, &sym_dept_2],
        );

        let raw_page = craft_page_compressed_page(&ci_bytes, &[&row1, &row2]);
        let page = Page::parse(&raw_page).expect("parse page");
        assert!(is_page_compressed(&page));

        let bit_mask = [false; 4];
        let mut anchor_scratch = CdRecordScratch::new();
        let ci = PageCompressionInfoRef::parse_into(&page, &bit_mask, None, &mut anchor_scratch)
            .expect("parse CI");
        assert_eq!(ci.page_mod_count(), 7);
        assert_eq!(ci.dictionary().expect("dict").len(), 3);

        // Direct column-level verification on Row 1.
        let mut row_scratch = CdRecordScratch::new();
        let hdr = page.header();
        let r1_slice = page.record_slice(1).expect("slot 1").expect("present");
        let r1 = parse_cd_record_page_into(
            r1_slice,
            &bit_mask,
            hdr.file_id,
            hdr.page_id,
            1,
            None,
            &mut row_scratch,
        )
        .expect("parse slot 1");
        let mut scratch = Vec::new();
        let ResolvedPageColumn::Bytes(id_b) =
            resolve_page_cd_column_ref(r1, ci, 0, &mut scratch).expect("c0")
        else {
            panic!("expected bytes");
        };
        assert_eq!(decode_cd_int(id_b, "id").expect("int"), 1001);

        let ResolvedPageColumn::Bytes(mrn_b) =
            resolve_page_cd_column_ref(r1, ci, 1, &mut scratch).expect("c1")
        else {
            panic!("expected bytes");
        };
        assert_eq!(mrn_b, b"SYNTH-MRN-2026-0042");

        let ResolvedPageColumn::Bytes(dept_b) =
            resolve_page_cd_column_ref(r1, ci, 2, &mut scratch).expect("c2")
        else {
            panic!("expected bytes");
        };
        assert_eq!(dept_b, b"CARDIOLOGY");

        let ResolvedPageColumn::Bytes(note_b) =
            resolve_page_cd_column_ref(r1, ci, 3, &mut scratch).expect("c3")
        else {
            panic!("expected bytes");
        };
        assert_eq!(note_b, b"SYNTHETIC_CLINICAL_NOTE_ALPHA");

        // End-to-end Arrow RecordBatch decoding via ProjectedBatchBuilder!
        let schema = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int32, false),
            Field::new("mrn", DataType::Utf8, false),
            Field::new("dept", DataType::Utf8, false),
            Field::new("note", DataType::Utf8, true),
        ]));
        let cols = vec![
            PhysicalColumn {
                name: "id".to_owned(),
                column_id: 1,
                system_type_id: 56,
                sql_type: "int".to_owned(),
                logical_type: LogicalType::Int32,
                nullable: false,
                max_length: 4,
                precision: 10,
                scale: 0,
                leaf_offset: 4,
                leaf_null_bit: 1,
                leaf_bit_position: 0,
                cd_ordinal: 0,
                added_default: AddedColumnDefault::default(),
            },
            PhysicalColumn {
                name: "mrn".to_owned(),
                column_id: 2,
                system_type_id: 167,
                sql_type: "varchar".to_owned(),
                logical_type: LogicalType::Utf8,
                nullable: false,
                max_length: 32,
                precision: 0,
                scale: 0,
                leaf_offset: -1,
                leaf_null_bit: 2,
                leaf_bit_position: 0,
                cd_ordinal: 1,
                added_default: AddedColumnDefault::default(),
            },
            PhysicalColumn {
                name: "dept".to_owned(),
                column_id: 3,
                system_type_id: 167,
                sql_type: "varchar".to_owned(),
                logical_type: LogicalType::Utf8,
                nullable: false,
                max_length: 32,
                precision: 0,
                scale: 0,
                leaf_offset: -2,
                leaf_null_bit: 3,
                leaf_bit_position: 0,
                cd_ordinal: 2,
                added_default: AddedColumnDefault::default(),
            },
            PhysicalColumn {
                name: "note".to_owned(),
                column_id: 4,
                system_type_id: 167,
                sql_type: "varchar".to_owned(),
                logical_type: LogicalType::Utf8,
                nullable: true,
                max_length: 64,
                precision: 0,
                scale: 0,
                leaf_offset: -3,
                leaf_null_bit: 4,
                leaf_bit_position: 0,
                cd_ordinal: 3,
                added_default: AddedColumnDefault::default(),
            },
        ];

        let mut builder = ProjectedBatchBuilder::new(schema, &cols).expect("builder");
        for slot in 1..=2u16 {
            let slice = page.record_slice(slot).expect("slot").expect("present");
            let rec = parse_cd_record_page_into(
                slice,
                &bit_mask,
                hdr.file_id,
                hdr.page_id,
                slot,
                None,
                &mut row_scratch,
            )
            .expect("parse slot");
            builder
                .append_page_cd_record_ref_with_lob_reserve(rec, ci, None, 1024, None, 0)
                .expect("append page cd");
        }
        let batch = builder.finish_batch().expect("finish batch");
        assert_eq!(batch.num_rows(), 2);

        let ids = batch
            .column(0)
            .as_any()
            .downcast_ref::<Int32Array>()
            .expect("ids");
        let mrns = batch
            .column(1)
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("mrns");
        let depts = batch
            .column(2)
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("depts");
        let notes = batch
            .column(3)
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("notes");

        assert_eq!(ids.values(), &[1001, 1002]);
        assert_eq!(mrns.value(0), "SYNTH-MRN-2026-0042");
        assert_eq!(mrns.value(1), "SYNTH-MRN-2026-");
        assert_eq!(depts.value(0), "CARDIOLOGY");
        assert_eq!(depts.value(1), "ONCOLOGY");
        assert_eq!(notes.value(0), "SYNTHETIC_CLINICAL_NOTE_ALPHA");
        assert!(notes.is_null(1));
    }

    #[test]
    fn rejects_corrupt_ci_out_of_bounds_dict_and_prefix_overflow() {
        let mut anchor_scratch = CdRecordScratch::new();
        // 1. Bad CI tag rejected.
        assert!(matches!(
            PageCompressionInfoRef::parse_ci_bytes_into(
                &[0x05; 16],
                &[],
                1,
                1,
                None,
                &mut anchor_scratch
            ),
            Err(BakError::InvalidPage { .. })
        ));

        // 2. Non-monotonic dictionary offsets rejected.
        let mut bad_dict = Vec::new();
        bad_dict.extend_from_slice(&2u16.to_le_bytes()); // 2 entries -> data_start = 6
        bad_dict.extend_from_slice(&10u16.to_le_bytes());
        bad_dict.extend_from_slice(&8u16.to_le_bytes()); // backwards!
        bad_dict.extend_from_slice(&[0u8; 8]);
        assert!(matches!(
            PageDictionary::parse(&bad_dict, 1, 1),
            Err(BakError::InvalidPage { .. })
        ));

        // 3. Prefix length exceeding anchor length & out-of-range dict index fail closed.
        let anchor_cd = craft_cd_record(&[0x4], b"ABC", &[]);
        let ci_bytes = build_ci_bytes(Some(&anchor_cd), &[b"DICT0"], 1).expect("ci");
        let ci = PageCompressionInfoRef::parse_ci_bytes_into(
            &ci_bytes,
            &[false],
            1,
            1,
            None,
            &mut anchor_scratch,
        )
        .expect("parse");

        let mut scratch = Vec::new();
        // Prefix length 99 > anchor len 3
        let bad_prefix = [PAGE_SYM_ANCHOR_PREFIX, 99, 0, b'X'];
        assert!(matches!(
            ci.resolve_symbol(0, &bad_prefix, &mut scratch),
            Err(BakError::InvalidPage { .. })
        ));

        // Dict index 5 >= dict len 1
        let bad_dict_sym = [PAGE_SYM_DICT_LITERAL, 5, 0];
        assert!(matches!(
            ci.resolve_symbol(0, &bad_dict_sym, &mut scratch),
            Err(BakError::InvalidPage { .. })
        ));

        // 4. Recursive 0xB inside Anchor Record is rejected!
        let rec_anchor = craft_cd_record(&[0xb], &[], &[&[PAGE_SYM_COMPACT_DICT_BIT]]);
        let bad_ci = build_ci_bytes(Some(&rec_anchor), &[b"X"], 1).expect("ci");
        assert!(matches!(
            PageCompressionInfoRef::parse_ci_bytes_into(
                &bad_ci,
                &[false],
                1,
                1,
                None,
                &mut anchor_scratch
            ),
            Err(BakError::UnsupportedFeature { .. })
        ));

        // 5. Overlapping Anchor and Dictionary regions in CI header are rejected!
        let mut overlap_ci = build_ci_bytes(Some(&anchor_cd), &[b"DICT0"], 1).expect("ci");
        // Point dict_offset right inside the anchor region (`anchor_offset = 13`).
        overlap_ci[9..11].copy_from_slice(&14u16.to_le_bytes());
        assert!(matches!(
            PageCompressionInfoRef::parse_ci_bytes_into(
                &overlap_ci,
                &[false],
                1,
                1,
                None,
                &mut anchor_scratch
            ),
            Err(BakError::InvalidPage {
                detail: "CI anchor and dictionary regions overlap",
                ..
            })
        ));
    }

    #[test]
    fn resolve_symbol_borrows_without_allocating_scratch_when_no_concat_needed() {
        // Anchor: col 0 = Long("ANCHOR_PREFIX_DATA"), col 1 = Bit(true)
        let anchor_cd = craft_cd_record(&[0xa, 0x2], &[], &[b"ANCHOR_PREFIX_DATA"]);
        // Dict entries:
        //   0: literal "COMPACT_DICT"
        //   1: literal "EXTENDED_DICT"
        //   2: prefix-coded [prefix_len=0, suffix="DICT_SUFFIX_ONLY"]
        //   3: prefix-coded [prefix_len=13, suffix=""] -> "ANCHOR_PREFIX"
        //   4: prefix-coded [prefix_len=7, suffix="JOINED"] -> "ANCHOR_JOINED"
        let mut dict_suffix_only = vec![0u8, 0u8];
        dict_suffix_only.extend_from_slice(b"DICT_SUFFIX_ONLY");
        let dict_prefix_only = 13u16.to_le_bytes().to_vec();
        let mut dict_both = 7u16.to_le_bytes().to_vec();
        dict_both.extend_from_slice(b"JOINED");

        let ci_bytes = build_ci_bytes(
            Some(&anchor_cd),
            &[
                b"COMPACT_DICT",
                b"EXTENDED_DICT",
                dict_suffix_only.as_slice(),
                dict_prefix_only.as_slice(),
                dict_both.as_slice(),
            ],
            1,
        )
        .expect("build CI");
        let bit_mask = [false, true];
        let mut anchor_scratch = CdRecordScratch::new();
        let ci = PageCompressionInfoRef::parse_ci_bytes_into(
            &ci_bytes,
            &bit_mask,
            1,
            1,
            None,
            &mut anchor_scratch,
        )
        .expect("parse CI");

        let mut scratch = Vec::new();

        // 1. Compact dictionary literal (0x80..=0xFF) borrows directly from page buffer.
        let compact = ci
            .resolve_symbol(0, &[PAGE_SYM_COMPACT_DICT_BIT], &mut scratch)
            .expect("compact dict");
        assert_eq!(compact, b"COMPACT_DICT");
        assert_eq!(scratch.as_slice(), &[]);
        assert_eq!(scratch.capacity(), 0);

        // 2. Extended dictionary literal (PAGE_SYM_DICT_LITERAL) borrows directly from page buffer.
        let extended = ci
            .resolve_symbol(0, &[PAGE_SYM_DICT_LITERAL, 1, 0], &mut scratch)
            .expect("extended dict");
        assert_eq!(extended, b"EXTENDED_DICT");
        assert_eq!(scratch.as_slice(), &[]);
        assert_eq!(scratch.capacity(), 0);

        // 3. Anchor prefix with prefix_len == 0 borrows suffix directly from symbol token.
        let mut sym_suffix_only = vec![PAGE_SYM_ANCHOR_PREFIX, 0, 0];
        sym_suffix_only.extend_from_slice(b"TOKEN_SUFFIX");
        let suffix_only = ci
            .resolve_symbol(0, &sym_suffix_only, &mut scratch)
            .expect("anchor suffix only");
        assert_eq!(suffix_only, b"TOKEN_SUFFIX");
        assert_eq!(scratch.as_slice(), &[]);
        assert_eq!(scratch.capacity(), 0);

        // 4. Anchor prefix with empty suffix borrows prefix directly from anchor record.
        let sym_prefix_only = [PAGE_SYM_ANCHOR_PREFIX, 13, 0];
        let prefix_only = ci
            .resolve_symbol(0, &sym_prefix_only, &mut scratch)
            .expect("anchor prefix only");
        assert_eq!(prefix_only, b"ANCHOR_PREFIX");
        assert_eq!(scratch.as_slice(), &[]);
        assert_eq!(scratch.capacity(), 0);

        // 5. Dict-prefix with prefix_len == 0 or empty suffix also borrows without scratch.
        let dict_suf = ci
            .resolve_symbol(0, &[PAGE_SYM_DICT_PREFIX, 2, 0], &mut scratch)
            .expect("dict suffix only");
        assert_eq!(dict_suf, b"DICT_SUFFIX_ONLY");
        assert_eq!(scratch.as_slice(), &[]);
        assert_eq!(scratch.capacity(), 0);

        let dict_pre = ci
            .resolve_symbol(0, &[PAGE_SYM_DICT_PREFIX, 3, 0], &mut scratch)
            .expect("dict prefix only");
        assert_eq!(dict_pre, b"ANCHOR_PREFIX");
        assert_eq!(scratch.as_slice(), &[]);
        assert_eq!(scratch.capacity(), 0);

        // 6. Edge cases: prefix_len == 0 on Bit anchor column and oversized suffix still fail
        //    closed without allocating scratch.
        assert!(matches!(
            ci.resolve_symbol(1, &sym_suffix_only, &mut scratch),
            Err(BakError::InvalidPage { .. })
        ));
        let mut oversized_suffix = vec![PAGE_SYM_ANCHOR_PREFIX, 0, 0];
        oversized_suffix.resize(3 + MAX_PAGE_EXPANDED_COLUMN_BYTES + 1, b'Z');
        assert!(matches!(
            ci.resolve_symbol(0, &oversized_suffix, &mut scratch),
            Err(BakError::DecompressionBomb { .. })
        ));
        assert_eq!(scratch.as_slice(), &[]);
        assert_eq!(scratch.capacity(), 0);

        // 7. Concatenation (both prefix and suffix non-empty) populates scratch and returns it.
        let joined = ci
            .resolve_symbol(0, &[PAGE_SYM_DICT_PREFIX, 4, 0], &mut scratch)
            .expect("dict prefix + suffix");
        assert_eq!(joined, b"ANCHOR_JOINED");
        assert_eq!(scratch.as_slice(), b"ANCHOR_JOINED");
    }
}
