//! Clean-room SQL Server Row-Overflow (`ROW_OVERFLOW_DATA`) and In-Row LOB (`LOB_DATA`)
//! pointer parser and multi-chunk fragment reassembler.
//!
//! Reference: Microsoft SQL Server Documentation (*Pages and Extents Architecture Guide* —
//! Row-Overflow Data Exceeding 8 KB & Large Object Data) and clean-room notes in
//! `docs/formats/mssql-page-record.md`.
//!
//! # Security & Resource Invariants
//! - Mandatory projection pushdown (ADR 0006): callers only invoke `LobPageStore::resolve_complex_column`
//!   (or `LobStoreRef::resolve_complex_column_into`) for columns present in `Selection::projection`;
//!   unselected columns trigger zero LOB lookups (verifiable via `LobPageStore::fetch_count`).
//! - Cycle detection: every visited `(file_id, page_id, slot)` address is tracked in a set; any
//!   revisit immediately fails with [`BakError::LobCycle`].
//! - Decompression-bomb caps: chain node count, tree depth, and total assembled bytes are strictly
//!   bounded.
//! - Every byte assembled into a reassembled LOB buffer (`ReassembledLob` / `ReassembledLobRef`) is
//!   reserved through [`unbak_core::ByteBudget`] before growing the output buffer.

#[cfg(test)]
use std::collections::{BTreeMap, BTreeSet};
use std::collections::{HashMap, HashSet};
#[cfg(any(test, feature = "test-support"))]
use std::sync::atomic::{AtomicU64, Ordering};

use unbak_core::{BudgetPermit, ByteBudget, Error as CoreError};

use crate::error::{BakError, BakResult};
use crate::le::{read_i16_le, read_i32_le, read_u16_le, read_u32_le};
use crate::page::Page;
#[cfg(any(test, feature = "test-support"))]
use crate::page::{PAGE_SIZE, PageType, is_zeroed_page};
#[cfg(test)]
use crate::selective::PageId;

/// Fixed byte length of a SQL Server 24-byte `RowOverflowPointer` (`type == 0x02`).
pub const ROW_OVERFLOW_POINTER_SIZE: usize = 24;

/// Fixed byte length of a direct `TextPointer` to an off-row LOB root.
pub const TEXT_POINTER_SIZE: usize = 16;

/// Fixed byte length of a single child link `(size: u32, page_id: i32, file_id: i16, slot: u16)`
/// inside `InRowLobRoot` and `LargeRoot` LOB tree nodes.
pub const LOB_CHILD_LINK_SIZE: usize = 12;

/// Fixed byte length of a single child link `(size: u64, page_id: i32, file_id: i16, slot: u16)`
/// inside `Internal` LOB tree nodes.
pub const LOB_INTERNAL_LINK_SIZE: usize = 16;

/// `SmallRoot` body header before the payload: `length(2) + unused(4)`.
pub const SMALL_ROOT_HEADER_SIZE: usize = 6;

/// Minimum byte length of an `InRowLobRoot` (`type == 0x04`) header before child links.
const IN_ROW_LOB_ROOT_HEADER_SIZE: usize = 12;

/// Fixed header length of a `BlobFragment` record on `TextMix` (`3`) / `TextTree` (`4`) pages:
/// `status_a(1) + status_b(1) + record_len(2) + blob_id(8) + blob_type(2) = 14` bytes.
pub const BLOB_FRAGMENT_HEADER_SIZE: usize = 14;

/// Complex variable-column pointer tag: 16-byte direct `TextPointer`.
pub const COMPLEX_PTR_TEXT: u8 = 0x01;

/// First byte of a 16-byte `TextPointer` that carries no tag. It starts with the 8-byte blob id,
/// whose low 16 bits are zero.
pub const COMPLEX_PTR_TEXT_UNTAGGED: u8 = 0x00;

/// Complex variable-column pointer tag: 24-byte `RowOverflowPointer` (`ROW_OVERFLOW_DATA`).
pub const COMPLEX_PTR_ROW_OVERFLOW: u8 = 0x02;

/// Complex variable-column pointer tag: variable-length `InRowLobRoot` (`LOB_DATA`).
pub const COMPLEX_PTR_IN_ROW_ROOT: u8 = 0x04;

/// Offset of `cur_links` in `LargeRoot` and `Internal` node bodies.
const LOB_NODE_CUR_LINKS_OFFSET: usize = 2;

/// Hard upper bound on LOB/row-overflow nodes visited while reassembling a single column value.
pub const MAX_LOB_CHAIN_NODES: usize = 4096;

/// Hard upper bound on LOB B-tree traversal depth (prevents hostile deep chains).
pub const MAX_LOB_TREE_DEPTH: usize = 16;

/// Default maximum assembled byte length for a single LOB / row-overflow column value (16 MiB).
pub const DEFAULT_MAX_LOB_BYTES: usize = 16 * 1024 * 1024;

/// Shared `BakError::InvalidLob` detail string when a referenced LOB page is absent from a store.
#[cfg(any(test, feature = "test-support"))]
const LOB_PAGE_NOT_FOUND_DETAIL: &str = "referenced LOB/TextMix/TextTree page not found in store";

/// Physical address `(file_id, page_id, slot)` of a LOB / row-overflow fragment on a
/// `PageType::TextMix` (`m_type == 3`) or `PageType::TextTree` (`m_type == 4`) page.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct LobAddress {
    /// Target database file id.
    pub file_id: i16,
    /// Target page number within `file_id`.
    pub page_id: i32,
    /// Target zero-based slot index on `(file_id, page_id)`.
    pub slot: u16,
}

/// Parsed 24-byte SQL Server `RowOverflowPointer` (`pointer_type == 0x02`).
///
/// Layout (all multi-byte integers little-endian):
/// - `+0`: `pointer_type` (`0x02`)
/// - `+1`: `level` (`u8`)
/// - `+2`: `unused` (`u8`)
/// - `+3`: `update_seq` (`u8`)
/// - `+4..8`: `timestamp` (`u32`)
/// - `+8..12`: `unused_2` (`u32`)
/// - `+12..16`: `length` (`u32`, total off-row byte length)
/// - `+16..20`: `page_id` (`i32`)
/// - `+20..22`: `file_id` (`i16`)
/// - `+22..24`: `slot` (`u16`)
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RowOverflowPointer {
    /// Pointer type tag (`0x02` for `ROW_OVERFLOW_DATA`).
    pub pointer_type: u8,
    /// LOB tree level (`0` for direct leaf fragment).
    pub level: u8,
    /// Update sequence number.
    pub update_seq: u8,
    /// Internal LOB timestamp.
    pub timestamp: u32,
    /// Declared total byte length of the off-row column value.
    pub length: u32,
    /// Target fragment address `(file_id, page_id, slot)`.
    pub target: LobAddress,
}

/// A 12-byte child link inside an `InRowLobRoot` or `LargeRoot` LOB node.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LobChildLink {
    /// Cumulative or chunk byte size recorded on the link entry.
    pub size: u32,
    /// Child node address `(file_id, page_id, slot)`.
    pub target: LobAddress,
}

/// Parsed `InRowLobRoot` (`pointer_type == 0x04`) complex pointer carrying inline child links.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InRowLobRoot {
    /// Tree level of the root node.
    pub level: u8,
    /// Internal LOB timestamp.
    pub timestamp: u32,
    /// Ordered list of child fragment links.
    pub links: Vec<LobChildLink>,
}

/// Decoded complex variable-column pointer (stored in a record when offset bit 15 `0x8000` is set).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ParsedComplexPointer {
    /// 24-byte `RowOverflowPointer` (`0x02`).
    RowOverflow(RowOverflowPointer),
    /// In-row LOB root (`0x04`) with inline child links.
    InRowRoot(InRowLobRoot),
    /// 16-byte direct `TextPointer` (`0x01`, or untagged `0x00`).
    DirectText {
        /// Internal LOB timestamp.
        timestamp: u32,
        /// Target fragment address.
        target: LobAddress,
    },
}

/// Fragment kind (`blob_type` at `+12..14`) inside a LOB record on `TextMix`/`TextTree` pages.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BlobFragmentType {
    /// `0`: Small root carrying inline payload bytes.
    SmallRoot,
    /// `2`: Internal B-tree node carrying 16-byte child links.
    Internal,
    /// `3`: Leaf data fragment carrying raw column payload bytes.
    Data,
    /// `5`: Large B-tree root node carrying `max_links`, `cur_links`, `level`, and child links.
    LargeRoot,
    /// `8`: Root of a value that was set to `NULL`.
    Null,
}

impl BlobFragmentType {
    fn from_raw(raw: u16, addr: LobAddress) -> BakResult<Self> {
        match raw {
            0 => Ok(Self::SmallRoot),
            2 => Ok(Self::Internal),
            3 => Ok(Self::Data),
            5 => Ok(Self::LargeRoot),
            8 => Ok(Self::Null),
            _ => Err(BakError::InvalidLob {
                file_id: addr.file_id,
                page_id: addr.page_id,
                slot: addr.slot,
                detail: "unrecognized LOB fragment blob_type",
            }),
        }
    }
}

/// Parse a 24-byte SQL Server [`RowOverflowPointer`] from a complex variable-column slice.
///
/// # Errors
/// Returns [`BakError::InvalidLob`] if `raw.len() != 24` or `raw[0] != COMPLEX_PTR_ROW_OVERFLOW`.
pub fn parse_row_overflow_pointer(raw: &[u8]) -> BakResult<RowOverflowPointer> {
    if raw.len() != ROW_OVERFLOW_POINTER_SIZE {
        return Err(BakError::InvalidLob {
            file_id: 0,
            page_id: 0,
            slot: 0,
            detail: "RowOverflowPointer must be exactly 24 bytes",
        });
    }
    let pointer_type = raw[0];
    if pointer_type != COMPLEX_PTR_ROW_OVERFLOW {
        return Err(BakError::InvalidLob {
            file_id: 0,
            page_id: 0,
            slot: 0,
            detail: "RowOverflowPointer must start with pointer_type 0x02",
        });
    }

    let ptr_err = || BakError::InvalidLob {
        file_id: 0,
        page_id: 0,
        slot: 0,
        detail: "RowOverflowPointer must be exactly 24 bytes",
    };
    let level = raw[1];
    let update_seq = raw[3];
    let timestamp = read_u32_le(raw, 4).ok_or_else(ptr_err)?;
    let length = read_u32_le(raw, 12).ok_or_else(ptr_err)?;
    let page_id = read_i32_le(raw, 16).ok_or_else(ptr_err)?;
    let file_id = read_i16_le(raw, 20).ok_or_else(ptr_err)?;
    let slot = read_u16_le(raw, 22).ok_or_else(ptr_err)?;

    Ok(RowOverflowPointer {
        pointer_type,
        level,
        update_seq,
        timestamp,
        length,
        target: LobAddress {
            file_id,
            page_id,
            slot,
        },
    })
}

/// Byte length of an off-row value as declared by its pointer, or `None` if only the LOB root page
/// records it.
pub(crate) fn declared_lob_len(raw_pointer: &[u8]) -> BakResult<Option<u32>> {
    Ok(match parse_complex_pointer_ref(raw_pointer)? {
        ComplexPointerRef::RowOverflow(ptr) => Some(ptr.length),
        // Link sizes are cumulative, so the last one is the length of the whole value.
        ComplexPointerRef::InRowRoot(root) => root
            .links_slice
            .as_chunks::<LOB_CHILD_LINK_SIZE>()
            .0
            .last()
            .map(|entry| decode_child_link(entry).size),
        ComplexPointerRef::DirectText { .. } => None,
    })
}

struct InRowLobRootRaw<'a> {
    level: u8,
    timestamp: u32,
    links_slice: &'a [u8],
}

enum ComplexPointerRef<'a> {
    RowOverflow(RowOverflowPointer),
    InRowRoot(InRowLobRootRaw<'a>),
    DirectText { timestamp: u32, target: LobAddress },
}

fn parse_complex_pointer_ref(raw: &[u8]) -> BakResult<ComplexPointerRef<'_>> {
    let ptr_type = *raw.first().ok_or(BakError::InvalidLob {
        file_id: 0,
        page_id: 0,
        slot: 0,
        detail: "empty complex variable-column pointer",
    })?;

    match ptr_type {
        COMPLEX_PTR_ROW_OVERFLOW => Ok(ComplexPointerRef::RowOverflow(parse_row_overflow_pointer(
            raw,
        )?)),
        COMPLEX_PTR_TEXT | COMPLEX_PTR_TEXT_UNTAGGED => {
            let text_err = || BakError::InvalidLob {
                file_id: 0,
                page_id: 0,
                slot: 0,
                detail: "direct TextPointer must be exactly 16 bytes",
            };
            if raw.len() != TEXT_POINTER_SIZE {
                return Err(text_err());
            }
            let timestamp = read_u32_le(raw, 4).ok_or_else(text_err)?;
            let page_id = read_i32_le(raw, 8).ok_or_else(text_err)?;
            let file_id = read_i16_le(raw, 12).ok_or_else(text_err)?;
            let slot = read_u16_le(raw, 14).ok_or_else(text_err)?;
            Ok(ComplexPointerRef::DirectText {
                timestamp,
                target: LobAddress {
                    file_id,
                    page_id,
                    slot,
                },
            })
        }
        COMPLEX_PTR_IN_ROW_ROOT => {
            let hdr_err = || BakError::InvalidLob {
                file_id: 0,
                page_id: 0,
                slot: 0,
                detail: "InRowLobRoot shorter than 12-byte header",
            };
            let hdr = raw
                .get(0..IN_ROW_LOB_ROOT_HEADER_SIZE)
                .ok_or_else(hdr_err)?;
            let level = hdr[1];
            let timestamp = read_u32_le(hdr, 4).ok_or_else(hdr_err)?;
            // The header holds no link count: the pointer length is the only source for it.
            let links_slice = &raw[IN_ROW_LOB_ROOT_HEADER_SIZE..];
            let link_count = links_slice.len() / LOB_CHILD_LINK_SIZE;
            if link_count == 0 || !links_slice.len().is_multiple_of(LOB_CHILD_LINK_SIZE) {
                return Err(BakError::InvalidLob {
                    file_id: 0,
                    page_id: 0,
                    slot: 0,
                    detail: "InRowLobRoot child links truncated",
                });
            }
            if link_count > MAX_LOB_CHAIN_NODES {
                return Err(BakError::DecompressionBomb {
                    context: "in_row_lob_root_links",
                    actual: link_count,
                    limit: MAX_LOB_CHAIN_NODES,
                });
            }
            Ok(ComplexPointerRef::InRowRoot(InRowLobRootRaw {
                level,
                timestamp,
                links_slice,
            }))
        }
        0x05 => Err(BakError::UnsupportedFeature {
            detail: "sparse column vector (complex pointer 0x05) is deferred to P3",
        }),
        _ => Err(BakError::InvalidLob {
            file_id: 0,
            page_id: 0,
            slot: 0,
            detail: "unrecognized complex variable-column pointer tag",
        }),
    }
}

/// Parse any supported SQL Server complex variable-column pointer (`0x02` `RowOverflowPointer`,
/// `0x04` `InRowLobRoot`, or `0x01`/`0x00` 16-byte `TextPointer`).
///
/// # Errors
/// Returns [`BakError::InvalidLob`] or [`BakError::UnsupportedFeature`] if malformed or
/// unsupported.
pub fn parse_complex_pointer(raw: &[u8]) -> BakResult<ParsedComplexPointer> {
    match parse_complex_pointer_ref(raw)? {
        ComplexPointerRef::RowOverflow(ptr) => Ok(ParsedComplexPointer::RowOverflow(ptr)),
        ComplexPointerRef::DirectText { timestamp, target } => {
            Ok(ParsedComplexPointer::DirectText { timestamp, target })
        }
        ComplexPointerRef::InRowRoot(root) => Ok(ParsedComplexPointer::InRowRoot(InRowLobRoot {
            level: root.level,
            timestamp: root.timestamp,
            links: parse_child_links(root.links_slice),
        })),
    }
}

fn decode_child_link(entry: &[u8; LOB_CHILD_LINK_SIZE]) -> LobChildLink {
    let (chunks4, _) = entry.as_chunks::<4>();
    let (chunks2, _) = chunks4[2].as_chunks::<2>();
    let size = u32::from_le_bytes(chunks4[0]);
    let page_id = i32::from_le_bytes(chunks4[1]);
    let file_id = i16::from_le_bytes(chunks2[0]);
    let slot = u16::from_le_bytes(chunks2[1]);
    LobChildLink {
        size,
        target: LobAddress {
            file_id,
            page_id,
            slot,
        },
    }
}

fn parse_child_links(raw: &[u8]) -> Vec<LobChildLink> {
    let chunks = raw.as_chunks::<LOB_CHILD_LINK_SIZE>().0;
    let mut links = Vec::with_capacity(chunks.len());
    for entry in chunks {
        links.push(decode_child_link(entry));
    }
    links
}

fn push_child_links_rev(links_slice: &[u8], depth: usize, stack: &mut Vec<(LobAddress, usize)>) {
    let chunks = links_slice.as_chunks::<LOB_CHILD_LINK_SIZE>().0;
    stack.reserve(chunks.len());
    for entry in chunks.iter().rev() {
        stack.push((decode_child_link(entry).target, depth));
    }
}

fn push_internal_links_rev(links_slice: &[u8], depth: usize, stack: &mut Vec<(LobAddress, usize)>) {
    let chunks = links_slice.as_chunks::<LOB_INTERNAL_LINK_SIZE>().0;
    stack.reserve(chunks.len());
    for &[_, _, _, _, _, _, _, _, p0, p1, p2, p3, f0, f1, s0, s1] in chunks.iter().rev() {
        let target = LobAddress {
            page_id: i32::from_le_bytes([p0, p1, p2, p3]),
            file_id: i16::from_le_bytes([f0, f1]),
            slot: u16::from_le_bytes([s0, s1]),
        };
        stack.push((target, depth));
    }
}

/// Budget-accounted assembled payload for a resolved row-overflow or LOB column value.
///
/// Dropping this value releases all associated [`BudgetPermit`] reservations back to the worker's
/// [`ByteBudget`].
#[cfg(any(test, feature = "test-support"))]
#[derive(Debug)]
pub struct ReassembledLob {
    bytes: Vec<u8>,
    _permits: Vec<BudgetPermit>,
}

#[cfg(any(test, feature = "test-support"))]
impl ReassembledLob {
    /// Borrow the reassembled raw bytes (`varchar` CP1252, `nvarchar` UTF-16LE, or `varbinary`).
    #[must_use]
    pub fn as_bytes(&self) -> &[u8] {
        &self.bytes
    }

    /// Length of the reassembled payload in bytes.
    #[must_use]
    pub fn len(&self) -> usize {
        self.bytes.len()
    }

    /// Returns `true` if the reassembled payload is empty.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.bytes.is_empty()
    }
}

/// Zero-copy index of SQL Server `TextMix` (`m_type == 3`) and `TextTree` (`m_type == 4`) pages
/// used to resolve projected row-overflow and in-row LOB pointers.
#[cfg(any(test, feature = "test-support"))]
#[derive(Debug, Default)]
pub struct LobPageStore<'a> {
    pages: HashMap<(i16, i32), &'a [u8]>,
    fetches: AtomicU64,
}

#[cfg(any(test, feature = "test-support"))]
impl<'a> LobPageStore<'a> {
    /// Construct an empty [`LobPageStore`].
    #[must_use]
    pub fn new() -> Self {
        Self {
            pages: HashMap::new(),
            fetches: AtomicU64::new(0),
        }
    }

    /// Build a [`LobPageStore`] by indexing all `PageType::TextMix` (`3`) and `PageType::TextTree`
    /// (`4`) pages from `pages`. Non-LOB pages are ignored.
    ///
    /// # Errors
    /// Returns [`BakError::InvalidPage`] if any non-zero 8 KiB page header is corrupt.
    pub fn from_pages(pages: &[&'a [u8]]) -> BakResult<Self> {
        let mut store = Self::new();
        for &raw in pages {
            let _ = store.insert_page(raw)?;
        }
        Ok(store)
    }

    /// Index a single 8 KiB page if its `m_type` is `PageType::TextMix` (`3`) or
    /// `PageType::TextTree` (`4`). Returns `Ok(true)` if indexed.
    ///
    /// # Errors
    /// Returns [`BakError::InvalidPage`] if the page header is malformed.
    pub fn insert_page(&mut self, raw: &'a [u8]) -> BakResult<bool> {
        if raw.len() != PAGE_SIZE || is_zeroed_page(raw) {
            return Ok(false);
        }
        let page = Page::parse(raw)?;
        let hdr = page.header();
        if matches!(hdr.page_type, PageType::TextMix | PageType::TextTree) {
            self.pages.insert((hdr.file_id, hdr.page_id), raw);
            return Ok(true);
        }
        Ok(false)
    }

    /// Number of indexed LOB (`TextMix` / `TextTree`) pages in this store.
    #[must_use]
    pub fn page_count(&self) -> usize {
        self.pages.len()
    }

    /// Total number of LOB fragment page lookups performed against this store.
    ///
    /// Used in tests and telemetry to prove that unselected columns perform **zero** LOB fetches
    /// (ADR 0006).
    #[must_use]
    pub fn fetch_count(&self) -> u64 {
        self.fetches.load(Ordering::Relaxed)
    }

    /// Resolve a complex variable-column pointer (`0x02` `RowOverflowPointer`, `0x04`
    /// `InRowLobRoot`, or `0x01` `TextPointer`) by traversing its fragment tree on `TextMix` /
    /// `TextTree` pages and reassembling all chunks in order.
    ///
    /// Enforces:
    /// - Cycle detection (`BakError::LobCycle`)
    /// - Node count cap (`MAX_LOB_CHAIN_NODES`) and tree depth cap (`MAX_LOB_TREE_DEPTH`)
    /// - Byte length cap (`max_lob_bytes`)
    /// - Optional [`ByteBudget`] reservation for every assembled byte before allocation
    ///
    /// # Errors
    /// Returns [`BakError`] on malformed pointers/fragments, missing LOB pages, cycles, bomb cap
    /// violations, or budget exhaustion.
    pub fn resolve_complex_column(
        &self,
        raw_pointer: &[u8],
        max_lob_bytes: usize,
        budget: Option<&ByteBudget>,
    ) -> BakResult<ReassembledLob> {
        self.resolve_complex_column_with_reserve(raw_pointer, max_lob_bytes, budget, 0)
    }

    /// Resolve a complex variable-column pointer where the caller already holds a dedicated
    /// `BudgetPermit` of `reserved_bytes` from `budget` for single-row LOB reassembly.
    ///
    /// The first `reserved_bytes` of the reassembled payload are covered by the caller's held
    /// permit (avoiding non-blocking `try_acquire` contention on a shared FIFO `ByteBudget`),
    /// while any bytes beyond `reserved_bytes` are reserved from `budget` before allocation.
    pub(crate) fn resolve_complex_column_with_reserve(
        &self,
        raw_pointer: &[u8],
        max_lob_bytes: usize,
        budget: Option<&ByteBudget>,
        reserved_bytes: usize,
    ) -> BakResult<ReassembledLob> {
        LobStoreRef::Borrowed(self).resolve_complex_column_with_reserve(
            raw_pointer,
            max_lob_bytes,
            budget,
            reserved_bytes,
        )
    }

    fn fetch_page(&self, addr: LobAddress) -> BakResult<&'a [u8]> {
        self.fetches.fetch_add(1, Ordering::Relaxed);
        self.pages
            .get(&(addr.file_id, addr.page_id))
            .copied()
            .ok_or(BakError::InvalidLob {
                file_id: addr.file_id,
                page_id: addr.page_id,
                slot: addr.slot,
                detail: LOB_PAGE_NOT_FOUND_DETAIL,
            })
    }

    /// Walk `pointers` through any LOB pages currently loaded in this store and record the MTF
    /// offsets of referenced `(file_id, page_id)` pages that are not yet loaded.
    ///
    /// Enforces `MAX_LOB_TREE_DEPTH`, `MAX_LOB_CHAIN_NODES`, and cycle detection
    /// ([`BakError::LobCycle`]) on already-loaded nodes while descending multi-level
    /// `InRowLobRoot` / `LargeRoot` / `Internal` trees.
    #[cfg(test)]
    pub(crate) fn collect_missing_lob_pages(
        &self,
        pointers: &[ParsedComplexPointer],
        page_mtf_offsets: &BTreeMap<PageId, u64>,
        missing_offsets: &mut BTreeSet<u64>,
    ) -> BakResult<()> {
        for parsed in pointers {
            let mut stack: Vec<(LobAddress, usize)> = Vec::new();
            match parsed {
                ParsedComplexPointer::RowOverflow(ptr) => stack.push((ptr.target, 0)),
                ParsedComplexPointer::DirectText { target, .. } => stack.push((*target, 0)),
                ParsedComplexPointer::InRowRoot(root) => {
                    for link in root.links.iter().rev() {
                        stack.push((link.target, 1));
                    }
                }
            }

            let mut visited: HashSet<LobAddress> = HashSet::new();
            let mut nodes_visited = 0usize;

            while let Some((addr, depth)) = stack.pop() {
                check_lob_visit(addr, depth, &mut visited, &mut nodes_visited)?;

                let Some(&raw_page) = self.pages.get(&(addr.file_id, addr.page_id)) else {
                    if let Some(&mtf_off) =
                        page_mtf_offsets.get(&PageId::new(addr.file_id, addr.page_id))
                    {
                        missing_offsets.insert(mtf_off);
                    }
                    continue;
                };

                let (blob_type, body) = parse_lob_fragment(raw_page, addr)?;
                if matches!(
                    blob_type,
                    BlobFragmentType::LargeRoot | BlobFragmentType::Internal
                ) {
                    push_lob_node_children(
                        blob_type,
                        body,
                        addr,
                        depth,
                        nodes_visited,
                        &mut stack,
                    )?;
                }
            }
        }
        Ok(())
    }
}

fn check_lob_visit(
    addr: LobAddress,
    depth: usize,
    visited: &mut HashSet<LobAddress>,
    nodes_visited: &mut usize,
) -> BakResult<()> {
    if depth > MAX_LOB_TREE_DEPTH {
        return Err(BakError::DecompressionBomb {
            context: "lob_tree_depth",
            actual: depth,
            limit: MAX_LOB_TREE_DEPTH,
        });
    }
    if !visited.insert(addr) {
        return Err(BakError::LobCycle {
            file_id: addr.file_id,
            page_id: addr.page_id,
            slot: addr.slot,
        });
    }
    *nodes_visited = nodes_visited.saturating_add(1);
    if *nodes_visited > MAX_LOB_CHAIN_NODES {
        return Err(BakError::DecompressionBomb {
            context: "lob_chain_nodes",
            actual: *nodes_visited,
            limit: MAX_LOB_CHAIN_NODES,
        });
    }
    Ok(())
}

fn parse_lob_fragment(raw_page: &[u8], addr: LobAddress) -> BakResult<(BlobFragmentType, &[u8])> {
    let page = Page::parse(raw_page)?;
    let rec_slice = page.record_slice(addr.slot)?.ok_or(BakError::InvalidLob {
        file_id: addr.file_id,
        page_id: addr.page_id,
        slot: addr.slot,
        detail: "target LOB slot is unused or deleted",
    })?;

    let hdr_err = || BakError::InvalidLob {
        file_id: addr.file_id,
        page_id: addr.page_id,
        slot: addr.slot,
        detail: "LOB fragment shorter than 14-byte header",
    };
    let hdr = rec_slice
        .get(0..BLOB_FRAGMENT_HEADER_SIZE)
        .ok_or_else(hdr_err)?;

    let frag_len = usize::from(read_u16_le(hdr, 2).ok_or_else(hdr_err)?);
    if frag_len < BLOB_FRAGMENT_HEADER_SIZE || frag_len > rec_slice.len() {
        return Err(BakError::InvalidLob {
            file_id: addr.file_id,
            page_id: addr.page_id,
            slot: addr.slot,
            detail: "LOB fragment length out of slot bounds",
        });
    }

    let blob_type_raw = read_u16_le(hdr, 12).ok_or_else(hdr_err)?;
    let blob_type = BlobFragmentType::from_raw(blob_type_raw, addr)?;
    let body = rec_slice
        .get(BLOB_FRAGMENT_HEADER_SIZE..frag_len)
        .ok_or(BakError::InvalidLob {
            file_id: addr.file_id,
            page_id: addr.page_id,
            slot: addr.slot,
            detail: "LOB fragment body out of bounds",
        })?;
    Ok((blob_type, body))
}

/// Bytes of `max_links(2) + cur_links(2) + level(2)`, plus 4 unused bytes for `LargeRoot`.
struct LobNodeLayout {
    hdr_len: usize,
    link_len: usize,
    short_detail: &'static str,
    trunc_detail: &'static str,
    depth_overflow_ctx: &'static str,
    links_bytes_overflow_ctx: &'static str,
    links_end_overflow_ctx: &'static str,
}

fn push_lob_node_children(
    blob_type: BlobFragmentType,
    body: &[u8],
    addr: LobAddress,
    depth: usize,
    nodes_visited: usize,
    stack: &mut Vec<(LobAddress, usize)>,
) -> BakResult<()> {
    let layout = match blob_type {
        BlobFragmentType::LargeRoot => LobNodeLayout {
            hdr_len: 10,
            link_len: LOB_CHILD_LINK_SIZE,
            short_detail: "LargeRoot fragment shorter than 10-byte root header",
            trunc_detail: "LargeRoot child link array truncated",
            depth_overflow_ctx: "lob_depth_inc",
            links_bytes_overflow_ctx: "lob_large_root_links_bytes",
            links_end_overflow_ctx: "lob_large_root_links_end",
        },
        BlobFragmentType::Internal => LobNodeLayout {
            hdr_len: 6,
            link_len: LOB_INTERNAL_LINK_SIZE,
            short_detail: "Internal LOB fragment shorter than 6-byte header",
            trunc_detail: "Internal LOB child link array truncated",
            depth_overflow_ctx: "lob_internal_depth_inc",
            links_bytes_overflow_ctx: "lob_internal_links_bytes",
            links_end_overflow_ctx: "lob_internal_links_end",
        },
        BlobFragmentType::Data | BlobFragmentType::SmallRoot | BlobFragmentType::Null => {
            return Ok(());
        }
    };

    let node_err = || BakError::InvalidLob {
        file_id: addr.file_id,
        page_id: addr.page_id,
        slot: addr.slot,
        detail: layout.short_detail,
    };
    let node_hdr = body.get(0..layout.hdr_len).ok_or_else(node_err)?;
    let cur_links =
        usize::from(read_u16_le(node_hdr, LOB_NODE_CUR_LINKS_OFFSET).ok_or_else(node_err)?);
    let next_depth = depth.checked_add(1).ok_or(BakError::Overflow {
        context: layout.depth_overflow_ctx,
    })?;
    if next_depth > MAX_LOB_TREE_DEPTH {
        return Err(BakError::DecompressionBomb {
            context: "lob_tree_depth",
            actual: next_depth,
            limit: MAX_LOB_TREE_DEPTH,
        });
    }
    let projected_nodes = nodes_visited
        .saturating_add(stack.len())
        .saturating_add(cur_links);
    if projected_nodes > MAX_LOB_CHAIN_NODES {
        return Err(BakError::DecompressionBomb {
            context: "lob_chain_nodes",
            actual: projected_nodes,
            limit: MAX_LOB_CHAIN_NODES,
        });
    }
    let links_bytes = cur_links
        .checked_mul(layout.link_len)
        .ok_or(BakError::Overflow {
            context: layout.links_bytes_overflow_ctx,
        })?;
    let links_end = layout
        .hdr_len
        .checked_add(links_bytes)
        .ok_or(BakError::Overflow {
            context: layout.links_end_overflow_ctx,
        })?;
    let links_slice = body
        .get(layout.hdr_len..links_end)
        .ok_or(BakError::InvalidLob {
            file_id: addr.file_id,
            page_id: addr.page_id,
            slot: addr.slot,
            detail: layout.trunc_detail,
        })?;
    if blob_type == BlobFragmentType::Internal {
        push_internal_links_rev(links_slice, next_depth, stack);
    } else {
        push_child_links_rev(links_slice, next_depth, stack);
    }
    Ok(())
}

/// Payload of a `SmallRoot` body, without its header or the padding after the value.
fn small_root_payload(body: &[u8], addr: LobAddress) -> BakResult<&[u8]> {
    read_u16_le(body, 0)
        .and_then(|len| {
            let end = SMALL_ROOT_HEADER_SIZE.checked_add(usize::from(len))?;
            body.get(SMALL_ROOT_HEADER_SIZE..end)
        })
        .ok_or(BakError::InvalidLob {
            file_id: addr.file_id,
            page_id: addr.page_id,
            slot: addr.slot,
            detail: "SmallRoot payload length out of fragment bounds",
        })
}

/// Indexed physical location of a `TextMix` (`3`) or `TextTree` (`4`) LOB page inside the
/// uncompressed MTF stream, paired with its owning allocation unit ID for ADR 0006 cross-table
/// isolation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct LobPageLocation {
    pub(crate) au_id: u64,
    pub(crate) mtf_offset: u64,
}

#[derive(Debug)]
struct LruEntry {
    key: (i16, i32),
    page: Vec<u8>,
    prev: Option<usize>,
    next: Option<usize>,
}

/// Partition-local bounded O(1) LRU cache of 8 KiB LOB pages backed by `#![forbid(unsafe_code)]`
/// index links. Reuses evicted `PAGE_SIZE` buffers in place to avoid heap churn.
#[derive(Debug)]
pub(crate) struct LobPageLruCache {
    max_pages: usize,
    map: HashMap<(i16, i32), usize>,
    entries: Vec<LruEntry>,
    head: Option<usize>,
    tail: Option<usize>,
}

impl LobPageLruCache {
    /// Construct an empty LRU cache capped at `max_pages` 8 KiB pages (`>= 1`).
    #[must_use]
    pub(crate) fn new(max_pages: usize) -> Self {
        let cap = max_pages.max(1);
        Self {
            max_pages: cap,
            map: HashMap::new(),
            entries: Vec::new(),
            head: None,
            tail: None,
        }
    }

    /// Returns `true` if `key` is currently cached.
    #[cfg(test)]
    #[must_use]
    pub(crate) fn contains_key(&self, key: (i16, i32)) -> bool {
        self.map.contains_key(&key)
    }

    /// Look up `key` in O(1), promoting it to the MRU head on hit and returning its slot index
    /// for subsequent [`Self::page_by_index`] access without a second map probe.
    pub(crate) fn get_index(&mut self, key: (i16, i32)) -> Option<usize> {
        let idx = *self.map.get(&key)?;
        self.move_to_front(idx);
        Some(idx)
    }

    /// Borrow the cached page bytes at `idx` returned by [`Self::get_index`].
    #[must_use]
    pub(crate) fn page_by_index(&self, idx: usize) -> &[u8] {
        self.entries
            .get(idx)
            .map_or(&[], |entry| entry.page.as_slice())
    }

    /// Look up `key` in O(1), promoting it to the MRU head on hit.
    #[cfg(test)]
    pub(crate) fn get(&mut self, key: (i16, i32)) -> Option<&[u8]> {
        let idx = self.get_index(key)?;
        Some(self.page_by_index(idx))
    }

    /// Insert `page_bytes` (length `PAGE_SIZE`) for `key`, evicting the LRU tail and reusing its
    /// buffer in place when at capacity. Returns the stored page slice.
    pub(crate) fn insert(&mut self, key: (i16, i32), page_bytes: &[u8]) -> &[u8] {
        if let Some(&idx) = self.map.get(&key) {
            if let Some(entry) = self.entries.get_mut(idx) {
                entry.page.clear();
                entry.page.extend_from_slice(page_bytes);
            }
            self.move_to_front(idx);
            return self.entries[idx].page.as_slice();
        }

        let idx = if self.entries.len() < self.max_pages {
            let new_idx = self.entries.len();
            self.entries.push(LruEntry {
                key,
                page: page_bytes.to_vec(),
                prev: None,
                next: None,
            });
            self.push_front(new_idx);
            new_idx
        } else if let Some(evict_idx) = self.tail {
            let old_key = self.entries[evict_idx].key;
            self.map.remove(&old_key);
            self.detach(evict_idx);
            let entry = &mut self.entries[evict_idx];
            entry.key = key;
            entry.page.clear();
            entry.page.extend_from_slice(page_bytes);
            self.push_front(evict_idx);
            evict_idx
        } else {
            return &[];
        };

        self.map.insert(key, idx);
        self.entries[idx].page.as_slice()
    }

    #[cfg(test)]
    #[must_use]
    pub(crate) fn len(&self) -> usize {
        self.map.len()
    }

    fn detach(&mut self, idx: usize) {
        let prev = self.entries[idx].prev;
        let next = self.entries[idx].next;
        if let Some(p) = prev {
            self.entries[p].next = next;
        } else {
            self.head = next;
        }
        if let Some(n) = next {
            self.entries[n].prev = prev;
        } else {
            self.tail = prev;
        }
        self.entries[idx].prev = None;
        self.entries[idx].next = None;
    }

    fn push_front(&mut self, idx: usize) {
        self.entries[idx].prev = None;
        self.entries[idx].next = self.head;
        if let Some(old_head) = self.head {
            self.entries[old_head].prev = Some(idx);
        } else {
            self.tail = Some(idx);
        }
        self.head = Some(idx);
    }

    fn move_to_front(&mut self, idx: usize) {
        if self.head == Some(idx) {
            return;
        }
        self.detach(idx);
        self.push_front(idx);
    }
}

/// Default upper bound on retained capacity of [`LobScratch::out`] after a resolved LOB guard
/// drops (unless the caller's pre-reserved budget `reserved_bytes` is larger).
const DEFAULT_LOB_SCRATCH_RETAIN_BYTES: usize = 64 * 1024;

/// Reusable scratch buffers for SQL Server LOB and row-overflow reassembly across cells.
#[derive(Debug, Default)]
pub(crate) struct LobScratch {
    stack: Vec<(LobAddress, usize)>,
    visited: HashSet<LobAddress>,
    out: Vec<u8>,
    permits: Vec<BudgetPermit>,
    is_null: bool,
}

impl LobScratch {
    #[must_use]
    pub(crate) fn new() -> Self {
        Self::default()
    }

    fn clear(&mut self) {
        self.permits.clear();
        self.out.clear();
        self.stack.clear();
        self.visited.clear();
        self.is_null = false;
    }
}

/// Borrowed view of a reassembled LOB / row-overflow column value backed by [`LobScratch`].
///
/// Dropping this guard immediately releases all acquired [`BudgetPermit`] reservations back to
/// [`ByteBudget`] and shrinks [`LobScratch::out`] back to a bounded retention cap if an oversized
/// cell expanded the buffer.
#[derive(Debug)]
pub(crate) struct ReassembledLobRef<'a> {
    scratch: &'a mut LobScratch,
    retain_cap: usize,
}

impl ReassembledLobRef<'_> {
    #[must_use]
    pub(crate) fn as_bytes(&self) -> &[u8] {
        &self.scratch.out
    }

    /// Whether the pointer leads to a `NULL` value instead of a payload.
    #[must_use]
    pub(crate) fn is_null(&self) -> bool {
        self.scratch.is_null
    }

    #[cfg(any(test, feature = "test-support"))]
    pub(crate) fn into_owned(self) -> ReassembledLob {
        let bytes = std::mem::take(&mut self.scratch.out);
        let permits = std::mem::take(&mut self.scratch.permits);
        ReassembledLob {
            bytes,
            _permits: permits,
        }
    }
}

impl Drop for ReassembledLobRef<'_> {
    fn drop(&mut self) {
        self.scratch.permits.clear();
        self.scratch.out.clear();
        if self.scratch.out.capacity() > self.retain_cap {
            self.scratch.out.shrink_to(self.retain_cap);
        }
        self.scratch.stack.clear();
        self.scratch.visited.clear();
    }
}

/// On-demand LOB page fetcher backed by a bounded LRU cache and pre-reserved `ByteBudget` permits.
pub(crate) trait LazyLobPageFetcher {
    /// Fetch the raw 8 KiB `TextMix`/`TextTree` page for `addr`, checking cancellation and
    /// enforcing table-level LOB AU isolation (ADR 0006).
    fn fetch_page(&mut self, addr: LobAddress) -> BakResult<&[u8]>;
}

/// Zero-allocation handle to either a stack-scoped `LobPageStore` (in test/bench/fuzz builds) or
/// an on-demand [`LazyLobPageFetcher`] backed by a bounded LRU cache.
pub(crate) enum LobStoreRef<'a> {
    #[cfg(any(test, feature = "test-support"))]
    Borrowed(&'a LobPageStore<'a>),
    Lazy(&'a mut dyn LazyLobPageFetcher),
}

impl LobStoreRef<'_> {
    fn with_page<R>(
        &mut self,
        addr: LobAddress,
        f: impl FnOnce(&[u8]) -> BakResult<R>,
    ) -> BakResult<R> {
        match self {
            #[cfg(any(test, feature = "test-support"))]
            Self::Borrowed(store) => {
                let raw_page = store.fetch_page(addr)?;
                f(raw_page)
            }
            Self::Lazy(fetcher) => {
                let raw_page = fetcher.fetch_page(addr)?;
                f(raw_page)
            }
        }
    }

    pub(crate) fn resolve_complex_column_into<'s>(
        &mut self,
        raw_pointer: &[u8],
        max_lob_bytes: usize,
        budget: Option<&ByteBudget>,
        reserved_bytes: usize,
        scratch: &'s mut LobScratch,
    ) -> BakResult<ReassembledLobRef<'s>> {
        scratch.clear();
        let guard = ReassembledLobRef {
            scratch,
            retain_cap: reserved_bytes.max(DEFAULT_LOB_SCRATCH_RETAIN_BYTES),
        };

        let expected_len: Option<usize> = match parse_complex_pointer_ref(raw_pointer)? {
            ComplexPointerRef::RowOverflow(ptr) => {
                let declared = usize::try_from(ptr.length).map_err(|_| BakError::Overflow {
                    context: "row_overflow_declared_len",
                })?;
                if declared > max_lob_bytes {
                    return Err(BakError::DecompressionBomb {
                        context: "row_overflow_declared_len",
                        actual: declared,
                        limit: max_lob_bytes,
                    });
                }
                let pre_reserve = if budget.is_some() {
                    declared.min(reserved_bytes)
                } else {
                    declared
                };
                if guard.scratch.out.capacity() < pre_reserve {
                    guard.scratch.out.reserve(pre_reserve);
                }
                guard.scratch.stack.push((ptr.target, 0));
                Some(declared)
            }
            ComplexPointerRef::DirectText { target, .. } => {
                guard.scratch.stack.push((target, 0));
                None
            }
            ComplexPointerRef::InRowRoot(root) => {
                // Push in reverse so DFS pops child links in exact left-to-right order.
                push_child_links_rev(root.links_slice, 1, &mut guard.scratch.stack);
                None
            }
        };

        let mut nodes_visited = 0usize;

        while let Some((addr, depth)) = guard.scratch.stack.pop() {
            check_lob_visit(addr, depth, &mut guard.scratch.visited, &mut nodes_visited)?;

            self.with_page(addr, |raw_page| {
                let (blob_type, body) = parse_lob_fragment(raw_page, addr)?;
                match blob_type {
                    BlobFragmentType::Data | BlobFragmentType::SmallRoot => {
                        let payload = if blob_type == BlobFragmentType::SmallRoot {
                            small_root_payload(body, addr)?
                        } else {
                            body
                        };
                        append_lob_leaf_body(
                            payload,
                            max_lob_bytes,
                            budget,
                            reserved_bytes,
                            &mut guard.scratch.out,
                            &mut guard.scratch.permits,
                        )
                    }
                    BlobFragmentType::Null if depth == 0 && expected_len.is_none() => {
                        guard.scratch.is_null = true;
                        Ok(())
                    }
                    BlobFragmentType::Null => Err(BakError::InvalidLob {
                        file_id: addr.file_id,
                        page_id: addr.page_id,
                        slot: addr.slot,
                        detail: "NULL LOB fragment inside a value",
                    }),
                    BlobFragmentType::LargeRoot | BlobFragmentType::Internal => {
                        push_lob_node_children(
                            blob_type,
                            body,
                            addr,
                            depth,
                            nodes_visited,
                            &mut guard.scratch.stack,
                        )
                    }
                }
            })?;
        }

        if let Some(declared) = expected_len
            && guard.scratch.out.len() != declared
        {
            return Err(BakError::InvalidLob {
                file_id: 0,
                page_id: 0,
                slot: 0,
                detail: "reassembled RowOverflow byte length does not match pointer length",
            });
        }

        Ok(guard)
    }

    #[cfg(any(test, feature = "test-support"))]
    pub(crate) fn resolve_complex_column_with_reserve(
        &mut self,
        raw_pointer: &[u8],
        max_lob_bytes: usize,
        budget: Option<&ByteBudget>,
        reserved_bytes: usize,
    ) -> BakResult<ReassembledLob> {
        let mut scratch = LobScratch::new();
        let resolved = self.resolve_complex_column_into(
            raw_pointer,
            max_lob_bytes,
            budget,
            reserved_bytes,
            &mut scratch,
        )?;
        Ok(resolved.into_owned())
    }
}

fn append_lob_leaf_body(
    body: &[u8],
    max_lob_bytes: usize,
    budget: Option<&ByteBudget>,
    reserved_bytes: usize,
    out: &mut Vec<u8>,
    permits: &mut Vec<BudgetPermit>,
) -> BakResult<()> {
    let new_len = out
        .len()
        .checked_add(body.len())
        .ok_or(BakError::Overflow {
            context: "lob_reassembled_len",
        })?;
    if new_len > max_lob_bytes {
        return Err(BakError::DecompressionBomb {
            context: "lob_reassembled_bytes",
            actual: new_len,
            limit: max_lob_bytes,
        });
    }
    if let Some(b) = budget
        && !body.is_empty()
    {
        let prev_uncovered = out.len().saturating_sub(reserved_bytes);
        let new_uncovered = new_len.saturating_sub(reserved_bytes);
        let need_acquire = new_uncovered.saturating_sub(prev_uncovered);
        if need_acquire > 0 {
            let permit = b
                .try_acquire(need_acquire)?
                .ok_or(CoreError::BudgetExceeded {
                    requested: need_acquire,
                    capacity: b.capacity(),
                })?;
            permits.push(permit);
        }
    }
    out.extend_from_slice(body);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn build_lob_page(
        page_type: u8,
        file_id: i16,
        page_id: i32,
        slots: &[Vec<u8>],
    ) -> [u8; PAGE_SIZE] {
        let mut page = [0u8; PAGE_SIZE];
        page[0] = 1; // header_version
        page[1] = page_type;
        page[22..24].copy_from_slice(&(u16::try_from(slots.len()).expect("slots")).to_le_bytes());
        page[32..36].copy_from_slice(&page_id.to_le_bytes());
        page[36..38].copy_from_slice(&file_id.to_le_bytes());

        let mut cursor = 96usize;
        for (idx, rec) in slots.iter().enumerate() {
            page[cursor..cursor + rec.len()].copy_from_slice(rec);
            let slot_pos = PAGE_SIZE - 2 * (idx + 1);
            page[slot_pos..slot_pos + 2]
                .copy_from_slice(&(u16::try_from(cursor).expect("off")).to_le_bytes());
            cursor += rec.len();
        }
        page
    }

    fn craft_data_fragment(blob_id: u64, payload: &[u8]) -> Vec<u8> {
        let total_len = u16::try_from(BLOB_FRAGMENT_HEADER_SIZE + payload.len()).expect("len");
        let mut buf = Vec::with_capacity(usize::from(total_len));
        buf.push(0x08); // status_a: BlobFragment (4 << 1)
        buf.push(0x00); // status_b
        buf.extend_from_slice(&total_len.to_le_bytes());
        buf.extend_from_slice(&blob_id.to_le_bytes());
        buf.extend_from_slice(&3u16.to_le_bytes()); // BlobFragmentType::Data
        buf.extend_from_slice(payload);
        buf
    }

    fn craft_large_root_fragment(blob_id: u64, links: &[(u32, LobAddress)]) -> Vec<u8> {
        let body_len = 10 + links.len() * LOB_CHILD_LINK_SIZE;
        let total_len = u16::try_from(BLOB_FRAGMENT_HEADER_SIZE + body_len).expect("len");
        let mut buf = Vec::with_capacity(usize::from(total_len));
        buf.push(0x08);
        buf.push(0x00);
        buf.extend_from_slice(&total_len.to_le_bytes());
        buf.extend_from_slice(&blob_id.to_le_bytes());
        buf.extend_from_slice(&5u16.to_le_bytes()); // BlobFragmentType::LargeRoot
        let cnt = u16::try_from(links.len()).expect("links");
        buf.extend_from_slice(&cnt.to_le_bytes()); // max_links
        buf.extend_from_slice(&cnt.to_le_bytes()); // cur_links
        buf.extend_from_slice(&1u16.to_le_bytes()); // level
        buf.extend_from_slice(&[0; 4]); // unused
        for &(size, addr) in links {
            buf.extend_from_slice(&size.to_le_bytes());
            buf.extend_from_slice(&addr.page_id.to_le_bytes());
            buf.extend_from_slice(&addr.file_id.to_le_bytes());
            buf.extend_from_slice(&addr.slot.to_le_bytes());
        }
        buf
    }

    fn craft_internal_fragment(blob_id: u64, links: &[(u32, LobAddress)]) -> Vec<u8> {
        let body_len = 6 + links.len() * LOB_INTERNAL_LINK_SIZE;
        let total_len = u16::try_from(BLOB_FRAGMENT_HEADER_SIZE + body_len).expect("len");
        let mut buf = Vec::with_capacity(usize::from(total_len));
        buf.push(0x08);
        buf.push(0x00);
        buf.extend_from_slice(&total_len.to_le_bytes());
        buf.extend_from_slice(&blob_id.to_le_bytes());
        buf.extend_from_slice(&2u16.to_le_bytes()); // BlobFragmentType::Internal
        buf.extend_from_slice(&501u16.to_le_bytes()); // max_links
        let cnt = u16::try_from(links.len()).expect("links");
        buf.extend_from_slice(&cnt.to_le_bytes()); // cur_links
        buf.extend_from_slice(&1u16.to_le_bytes()); // level
        for &(size, addr) in links {
            buf.extend_from_slice(&u64::from(size).to_le_bytes());
            buf.extend_from_slice(&addr.page_id.to_le_bytes());
            buf.extend_from_slice(&addr.file_id.to_le_bytes());
            buf.extend_from_slice(&addr.slot.to_le_bytes());
        }
        buf
    }

    fn craft_raw_fragment(blob_id: u64, blob_type: u16, body: &[u8]) -> Vec<u8> {
        let total_len = u16::try_from(BLOB_FRAGMENT_HEADER_SIZE + body.len()).expect("len");
        let mut buf = Vec::with_capacity(usize::from(total_len));
        buf.push(0x08);
        buf.push(0x00);
        buf.extend_from_slice(&total_len.to_le_bytes());
        buf.extend_from_slice(&blob_id.to_le_bytes());
        buf.extend_from_slice(&blob_type.to_le_bytes());
        buf.extend_from_slice(body);
        buf
    }

    fn craft_row_overflow_pointer(total_len: u32, target: LobAddress) -> [u8; 24] {
        let mut ptr = [0u8; ROW_OVERFLOW_POINTER_SIZE];
        ptr[0] = COMPLEX_PTR_ROW_OVERFLOW;
        ptr[1] = 0; // level
        ptr[4..8].copy_from_slice(&12345u32.to_le_bytes());
        ptr[12..16].copy_from_slice(&total_len.to_le_bytes());
        ptr[16..20].copy_from_slice(&target.page_id.to_le_bytes());
        ptr[20..22].copy_from_slice(&target.file_id.to_le_bytes());
        ptr[22..24].copy_from_slice(&target.slot.to_le_bytes());
        ptr
    }

    #[test]
    fn reassembles_multi_chunk_row_overflow_varchar_nvarchar_and_varbinary_with_budget() {
        // Chunk 0 on TextMix (1:500) slot 0, Chunk 1 on TextMix (1:501) slot 0,
        // LargeRoot on TextTree (1:502) slot 0.
        let chunk0 = b"Alpha-row-overflow-chunk-0|";
        let chunk1 = b"Beta-row-overflow-chunk-1!";
        let expected: Vec<u8> = [chunk0.as_slice(), chunk1.as_slice()].concat();

        let p500 = build_lob_page(3, 1, 500, &[craft_data_fragment(99, chunk0)]);
        let p501 = build_lob_page(3, 1, 501, &[craft_data_fragment(99, chunk1)]);
        let root_frag = craft_large_root_fragment(
            99,
            &[
                (
                    u32::try_from(chunk0.len()).expect("u32"),
                    LobAddress {
                        file_id: 1,
                        page_id: 500,
                        slot: 0,
                    },
                ),
                (
                    u32::try_from(expected.len()).expect("u32"),
                    LobAddress {
                        file_id: 1,
                        page_id: 501,
                        slot: 0,
                    },
                ),
            ],
        );
        let p502 = build_lob_page(4, 1, 502, &[root_frag]);

        let store = LobPageStore::from_pages(&[&p500, &p501, &p502]).expect("store");
        assert_eq!(store.page_count(), 3);
        assert_eq!(store.fetch_count(), 0);

        let ptr = craft_row_overflow_pointer(
            u32::try_from(expected.len()).expect("u32"),
            LobAddress {
                file_id: 1,
                page_id: 502,
                slot: 0,
            },
        );
        let parsed = parse_row_overflow_pointer(&ptr).expect("parse ptr");
        assert_eq!(parsed.target.page_id, 502);

        let budget = ByteBudget::new(4096).expect("budget");
        {
            let lob = store
                .resolve_complex_column(&ptr, DEFAULT_MAX_LOB_BYTES, Some(&budget))
                .expect("reassemble");
            assert_eq!(lob.as_bytes(), expected.as_slice());
            assert_eq!(budget.stats().in_use, expected.len());
            assert_eq!(store.fetch_count(), 3);
        }
        // Dropping ReassembledLob immediately releases its ByteBudget permits.
        assert_eq!(budget.stats().in_use, 0);
    }

    #[test]
    fn rejects_lob_pointer_cycles_and_bomb_caps() {
        // Construct a 2-node cycle: (1:600 slot 0) -> (1:601 slot 0) -> (1:600 slot 0).
        let addr_a = LobAddress {
            file_id: 1,
            page_id: 600,
            slot: 0,
        };
        let addr_b = LobAddress {
            file_id: 1,
            page_id: 601,
            slot: 0,
        };
        let p600 = build_lob_page(4, 1, 600, &[craft_large_root_fragment(1, &[(10, addr_b)])]);
        let p601 = build_lob_page(4, 1, 601, &[craft_large_root_fragment(1, &[(10, addr_a)])]);

        let store = LobPageStore::from_pages(&[&p600, &p601]).expect("store");
        let ptr = craft_row_overflow_pointer(10, addr_a);
        assert!(matches!(
            store.resolve_complex_column(&ptr, DEFAULT_MAX_LOB_BYTES, None),
            Err(BakError::LobCycle {
                file_id: 1,
                page_id: 600,
                slot: 0
            })
        ));

        // Bomb cap: declared length exceeding max_lob_bytes fails immediately with zero fetches.
        let fresh_store = LobPageStore::from_pages(&[&p600]).expect("store");
        let big_ptr = craft_row_overflow_pointer(999_999, addr_a);
        assert!(matches!(
            fresh_store.resolve_complex_column(&big_ptr, 1024, None),
            Err(BakError::DecompressionBomb { .. })
        ));
        assert_eq!(fresh_store.fetch_count(), 0);
    }

    #[test]
    fn resolve_complex_column_with_reserve_enforces_byte_budget_for_excess_bytes() {
        let payload = vec![b'Z'; 1000];
        let frag = craft_data_fragment(1, &payload);
        let page = build_lob_page(3, 1, 700, &[frag]);
        let store = LobPageStore::from_pages(&[&page]).expect("store");
        let ptr = craft_row_overflow_pointer(
            u32::try_from(payload.len()).expect("u32"),
            LobAddress {
                file_id: 1,
                page_id: 700,
                slot: 0,
            },
        );

        // 1. Reserve covers 600 bytes; the remaining 400 bytes are acquired from `budget`.
        let budget = ByteBudget::new(1000).expect("budget");
        let _reserve = budget.try_acquire(600).expect("try").expect("permit");
        {
            let lob = store
                .resolve_complex_column_with_reserve(
                    &ptr,
                    DEFAULT_MAX_LOB_BYTES,
                    Some(&budget),
                    600,
                )
                .expect("reassemble with reserve + budget excess");
            assert_eq!(lob.as_bytes(), payload.as_slice());
            assert_eq!(budget.stats().in_use, 1000);
        }
        assert_eq!(budget.stats().in_use, 600);

        // 2. When excess bytes exceed remaining budget capacity, fails with `CoreError::BudgetExceeded`
        //    (NOT `BakError::DecompressionBomb`).
        let tight = ByteBudget::new(800).expect("tight budget");
        let _tight_reserve = tight.try_acquire(600).expect("try").expect("permit");
        let err = store
            .resolve_complex_column_with_reserve(&ptr, DEFAULT_MAX_LOB_BYTES, Some(&tight), 600)
            .expect_err("excess 400 bytes must fail on 200 bytes free");
        assert!(
            matches!(err, BakError::Core(CoreError::BudgetExceeded { .. })),
            "expected BudgetExceeded, got {err:?}"
        );
    }

    #[test]
    fn lob_page_lru_cache_evicts_least_recently_used_and_reuses_slots() {
        let mut cache = LobPageLruCache::new(2);
        let p1 = vec![0x11u8; PAGE_SIZE];
        let p2 = vec![0x22u8; PAGE_SIZE];
        let p3 = vec![0x33u8; PAGE_SIZE];

        assert_eq!(cache.insert((1, 10), &p1)[0], 0x11);
        assert_eq!(cache.insert((1, 20), &p2)[0], 0x22);
        assert_eq!(cache.len(), 2);

        // Touch (1, 10) so (1, 20) becomes the LRU tail.
        assert_eq!(cache.get((1, 10)).expect("hit p1")[0], 0x11);

        // Inserting (1, 30) must evict (1, 20), keeping (1, 10) and (1, 30).
        assert_eq!(cache.insert((1, 30), &p3)[0], 0x33);
        assert_eq!(cache.len(), 2);
        assert!(cache.get((1, 20)).is_none());
        assert_eq!(cache.get((1, 10)).expect("p1 retained")[0], 0x11);
        assert_eq!(cache.get((1, 30)).expect("p3 retained")[0], 0x33);
    }

    #[test]
    fn lob_page_lru_cache_get_index_and_page_by_index_promote_and_borrow() {
        let mut cache = LobPageLruCache::new(2);
        let p1 = vec![0x11u8; PAGE_SIZE];
        let p2 = vec![0x22u8; PAGE_SIZE];
        let p3 = vec![0x33u8; PAGE_SIZE];

        let _ = cache.insert((1, 10), &p1);
        let _ = cache.insert((1, 20), &p2);

        assert!(cache.get_index((1, 99)).is_none());
        assert_eq!(cache.page_by_index(usize::MAX), []);

        // Single-probe lookup promotes (1, 10) to MRU head so (1, 20) becomes the LRU tail.
        let idx1 = cache.get_index((1, 10)).expect("hit p1");
        assert_eq!(cache.page_by_index(idx1), p1.as_slice());

        // Inserting (1, 30) evicts (1, 20), proving get_index promoted (1, 10).
        let _ = cache.insert((1, 30), &p3);
        assert!(!cache.contains_key((1, 20)));
        assert!(cache.get_index((1, 20)).is_none());

        let idx1_after = cache.get_index((1, 10)).expect("p1 retained");
        assert_eq!(cache.page_by_index(idx1_after), p1.as_slice());
        let idx3 = cache.get_index((1, 30)).expect("p3 retained");
        assert_eq!(cache.page_by_index(idx3), p3.as_slice());
    }

    #[test]
    fn lazy_lob_store_ref_resolves_multi_page_chain_with_one_page_cache() {
        struct MockLazyFetcher {
            backing: HashMap<(i16, i32), Vec<u8>>,
            cache: LobPageLruCache,
            misses: usize,
        }

        impl LazyLobPageFetcher for MockLazyFetcher {
            fn fetch_page(&mut self, addr: LobAddress) -> BakResult<&[u8]> {
                let key = (addr.file_id, addr.page_id);
                if self.cache.get(key).is_some() {
                    return Ok(self.cache.get(key).expect("just hit"));
                }
                self.misses += 1;
                let raw = self.backing.get(&key).ok_or(BakError::InvalidLob {
                    file_id: addr.file_id,
                    page_id: addr.page_id,
                    slot: addr.slot,
                    detail: LOB_PAGE_NOT_FOUND_DETAIL,
                })?;
                Ok(self.cache.insert(key, raw))
            }
        }

        let part_a = b"chunk-alpha-";
        let part_b = b"chunk-beta-";
        let part_c = b"chunk-gamma";
        let total_len =
            u32::try_from(part_a.len() + part_b.len() + part_c.len()).expect("total_len");
        let page_a = build_lob_page(3, 1, 900, &[craft_data_fragment(1, part_a)]);
        let page_b = build_lob_page(3, 1, 901, &[craft_data_fragment(2, part_b)]);
        let page_c = build_lob_page(3, 1, 902, &[craft_data_fragment(3, part_c)]);
        let root_page = build_lob_page(
            4,
            1,
            903,
            &[craft_large_root_fragment(
                4,
                &[
                    (u32::try_from(part_a.len()).expect("u32"), lob_addr(900, 0)),
                    (u32::try_from(part_b.len()).expect("u32"), lob_addr(901, 0)),
                    (u32::try_from(part_c.len()).expect("u32"), lob_addr(902, 0)),
                ],
            )],
        );

        let mut backing = HashMap::new();
        backing.insert((1, 900), page_a.to_vec());
        backing.insert((1, 901), page_b.to_vec());
        backing.insert((1, 902), page_c.to_vec());
        backing.insert((1, 903), root_page.to_vec());

        let mut fetcher = MockLazyFetcher {
            backing,
            cache: LobPageLruCache::new(1),
            misses: 0,
        };
        let ptr = craft_row_overflow_pointer(total_len, lob_addr(903, 0));

        let mut store_ref = LobStoreRef::Lazy(&mut fetcher);
        let assembled = store_ref
            .resolve_complex_column_with_reserve(&ptr, DEFAULT_MAX_LOB_BYTES, None, 0)
            .expect("resolve with 1-page cache");
        assert_eq!(assembled.as_bytes(), b"chunk-alpha-chunk-beta-chunk-gamma");

        // Missing page returns shared LOB_PAGE_NOT_FOUND_DETAIL after counting miss.
        let missing_ptr = craft_row_overflow_pointer(4, lob_addr(9999, 0));
        let missing_err = store_ref
            .resolve_complex_column_with_reserve(&missing_ptr, DEFAULT_MAX_LOB_BYTES, None, 0)
            .expect_err("missing page must fail");
        assert!(matches!(
            missing_err,
            BakError::InvalidLob {
                file_id: 1,
                page_id: 9999,
                slot: 0,
                detail: LOB_PAGE_NOT_FOUND_DETAIL,
            }
        ));
        assert_eq!(fetcher.misses, 5);
        assert_eq!(fetcher.cache.len(), 1);
    }

    fn lob_addr(page_id: i32, slot: u16) -> LobAddress {
        LobAddress {
            file_id: 1,
            page_id,
            slot,
        }
    }

    #[test]
    fn reassembles_large_root_through_internal_to_data_in_order() {
        let chunks: [&[u8]; 4] = [b"chunk-0:", b"chunk-1:", b"chunk-2:", b"chunk-3"];
        let expected: Vec<u8> = chunks.concat();

        let p900 = build_lob_page(3, 1, 900, &[craft_data_fragment(7, chunks[0])]);
        let p901 = build_lob_page(3, 1, 901, &[craft_data_fragment(7, chunks[1])]);
        let p902 = build_lob_page(3, 1, 902, &[craft_data_fragment(7, chunks[2])]);
        let p903 = build_lob_page(3, 1, 903, &[craft_data_fragment(7, chunks[3])]);

        let int_left = craft_internal_fragment(7, &[(8, lob_addr(900, 0)), (16, lob_addr(901, 0))]);
        let int_right =
            craft_internal_fragment(7, &[(24, lob_addr(902, 0)), (31, lob_addr(903, 0))]);
        let p904 = build_lob_page(4, 1, 904, &[int_left, int_right]);

        let root = craft_large_root_fragment(7, &[(16, lob_addr(904, 0)), (31, lob_addr(904, 1))]);
        let p905 = build_lob_page(4, 1, 905, &[root]);

        let store =
            LobPageStore::from_pages(&[&p900, &p901, &p902, &p903, &p904, &p905]).expect("store");
        let ptr = craft_row_overflow_pointer(
            u32::try_from(expected.len()).expect("u32"),
            lob_addr(905, 0),
        );
        let lob = store
            .resolve_complex_column(&ptr, DEFAULT_MAX_LOB_BYTES, None)
            .expect("reassemble 3-level tree");
        assert_eq!(lob.as_bytes(), expected.as_slice());
        assert_eq!(store.fetch_count(), 7);

        // Also verify collect_missing_lob_pages descends LargeRoot -> Internal to find missing leaves.
        let partial_store = LobPageStore::from_pages(&[&p904, &p905]).expect("partial store");
        let parsed = parse_complex_pointer(&ptr).expect("parse ptr");
        let page_mtf_offsets = BTreeMap::from([
            (PageId::new(1, 900), 0x1000),
            (PageId::new(1, 901), 0x3000),
            (PageId::new(1, 902), 0x5000),
            (PageId::new(1, 903), 0x7000),
        ]);
        let mut missing = BTreeSet::new();
        partial_store
            .collect_missing_lob_pages(&[parsed], &page_mtf_offsets, &mut missing)
            .expect("collect missing");
        assert_eq!(missing, BTreeSet::from([0x1000, 0x3000, 0x5000, 0x7000]));
    }

    #[test]
    fn rejects_short_headers_and_truncated_links_for_large_root_and_internal() {
        let cases: &[(&str, u16, &[u8], &str)] = &[
            (
                "short large root header",
                5,
                &[0u8; 5],
                "LargeRoot fragment shorter than 10-byte root header",
            ),
            (
                "truncated large root links",
                5,
                &[
                    1, 0, // max_links = 1
                    1, 0, // cur_links = 1
                    1, 0, // level = 1
                    0, 0, 0, 0, // unused
                    0, 0, 0, 0, // only 4 of 12 link bytes
                ],
                "LargeRoot child link array truncated",
            ),
            (
                "short internal header",
                2,
                &[0u8; 3],
                "Internal LOB fragment shorter than 6-byte header",
            ),
            (
                "truncated internal links",
                2,
                &[
                    1, 0, // max_links = 1
                    1, 0, // cur_links = 1
                    1, 0, // level = 1
                    0, 0, 0, 0, // only 4 of 16 link bytes
                ],
                "Internal LOB child link array truncated",
            ),
        ];

        for &(label, blob_type, body, expected_detail) in cases {
            let frag = craft_raw_fragment(1, blob_type, body);
            let page = build_lob_page(4, 1, 950, &[frag]);
            let store = LobPageStore::from_pages(&[&page]).expect("store");
            let ptr = craft_row_overflow_pointer(
                4,
                LobAddress {
                    file_id: 1,
                    page_id: 950,
                    slot: 0,
                },
            );
            let err = store
                .resolve_complex_column(&ptr, DEFAULT_MAX_LOB_BYTES, None)
                .expect_err(label);
            assert!(
                matches!(
                    err,
                    BakError::InvalidLob {
                        file_id: 1,
                        page_id: 950,
                        slot: 0,
                        detail,
                    } if detail == expected_detail
                ),
                "{label}: expected detail {expected_detail:?}, got {err:?}"
            );
        }
    }

    #[test]
    fn enforces_lob_tree_depth_and_node_count_caps() {
        // Depth cap: chain of MAX_LOB_TREE_DEPTH + 1 Internal nodes reaches depth MAX_LOB_TREE_DEPTH + 1.
        let mut depth_pages = Vec::new();
        for level in 0..=MAX_LOB_TREE_DEPTH {
            let page_id = 1000 + i32::try_from(level).expect("i32");
            let next_addr = LobAddress {
                file_id: 1,
                page_id: page_id + 1,
                slot: 0,
            };
            let frag = craft_internal_fragment(1, &[(4, next_addr)]);
            depth_pages.push(build_lob_page(4, 1, page_id, &[frag]));
        }
        let depth_refs: Vec<&[u8]> = depth_pages
            .iter()
            .map(<[u8; PAGE_SIZE]>::as_slice)
            .collect();
        let depth_store = LobPageStore::from_pages(&depth_refs).expect("depth store");
        let depth_ptr = craft_row_overflow_pointer(
            4,
            LobAddress {
                file_id: 1,
                page_id: 1000,
                slot: 0,
            },
        );
        let depth_err = depth_store
            .resolve_complex_column(&depth_ptr, DEFAULT_MAX_LOB_BYTES, None)
            .expect_err("depth cap must trigger");
        assert!(
            matches!(
                depth_err,
                BakError::DecompressionBomb {
                    context: "lob_tree_depth",
                    limit: MAX_LOB_TREE_DEPTH,
                    ..
                }
            ),
            "expected lob_tree_depth bomb, got {depth_err:?}"
        );

        // Node cap: an Internal node declaring MAX_LOB_CHAIN_NODES children exceeds MAX_LOB_CHAIN_NODES
        // once the root node itself is counted (projected_nodes = 1 + MAX_LOB_CHAIN_NODES).
        let mut excess_body = 501u16.to_le_bytes().to_vec(); // max_links
        excess_body.extend_from_slice(
            &u16::try_from(MAX_LOB_CHAIN_NODES)
                .expect("u16")
                .to_le_bytes(),
        );
        excess_body.extend_from_slice(&1u16.to_le_bytes()); // level
        let excess_frag = craft_raw_fragment(1, 2, &excess_body);
        let excess_page = build_lob_page(4, 1, 1200, &[excess_frag]);
        let node_store = LobPageStore::from_pages(&[&excess_page]).expect("node store");
        let node_ptr = craft_row_overflow_pointer(
            4,
            LobAddress {
                file_id: 1,
                page_id: 1200,
                slot: 0,
            },
        );
        let node_err = node_store
            .resolve_complex_column(&node_ptr, DEFAULT_MAX_LOB_BYTES, None)
            .expect_err("node cap must trigger");
        assert!(
            matches!(
                node_err,
                BakError::DecompressionBomb {
                    context: "lob_chain_nodes",
                    limit: MAX_LOB_CHAIN_NODES,
                    ..
                }
            ),
            "expected lob_chain_nodes bomb, got {node_err:?}"
        );

        // Also verify check_lob_visit node cap via direct DFS guard check.
        let mut visited = HashSet::new();
        let mut nodes_visited = MAX_LOB_CHAIN_NODES;
        let visit_err = check_lob_visit(
            LobAddress {
                file_id: 1,
                page_id: 1201,
                slot: 0,
            },
            0,
            &mut visited,
            &mut nodes_visited,
        )
        .expect_err("check_lob_visit must enforce MAX_LOB_CHAIN_NODES");
        assert!(matches!(
            visit_err,
            BakError::DecompressionBomb {
                context: "lob_chain_nodes",
                actual,
                limit: MAX_LOB_CHAIN_NODES,
            } if actual == MAX_LOB_CHAIN_NODES + 1
        ));
    }

    fn craft_in_row_lob_root_pointer(links: &[(u32, LobAddress)]) -> Vec<u8> {
        let mut ptr =
            Vec::with_capacity(IN_ROW_LOB_ROOT_HEADER_SIZE + links.len() * LOB_CHILD_LINK_SIZE);
        ptr.push(COMPLEX_PTR_IN_ROW_ROOT);
        ptr.push(1); // level
        ptr.extend_from_slice(&[0, 0]);
        ptr.extend_from_slice(&77u32.to_le_bytes()); // timestamp
        let cnt = u16::try_from(links.len()).expect("links");
        ptr.extend_from_slice(&cnt.to_le_bytes()); // cur_links
        ptr.extend_from_slice(&cnt.to_le_bytes()); // max_links
        for &(size, addr) in links {
            ptr.extend_from_slice(&size.to_le_bytes());
            ptr.extend_from_slice(&addr.page_id.to_le_bytes());
            ptr.extend_from_slice(&addr.file_id.to_le_bytes());
            ptr.extend_from_slice(&addr.slot.to_le_bytes());
        }
        ptr
    }

    fn craft_direct_text_pointer(target: LobAddress) -> [u8; TEXT_POINTER_SIZE] {
        let mut ptr = [0u8; TEXT_POINTER_SIZE];
        ptr[0] = COMPLEX_PTR_TEXT;
        ptr[4..8].copy_from_slice(&55u32.to_le_bytes());
        ptr[8..12].copy_from_slice(&target.page_id.to_le_bytes());
        ptr[12..14].copy_from_slice(&target.file_id.to_le_bytes());
        ptr[14..16].copy_from_slice(&target.slot.to_le_bytes());
        ptr
    }

    #[test]
    fn lob_scratch_reuses_buffers_across_cells_and_releases_budget_permits() {
        let chunk_a = vec![b'A'; 512];
        let chunk_b = vec![b'B'; 512];
        let chunk_c = vec![b'C'; 256];
        let p1 = build_lob_page(3, 1, 1300, &[craft_data_fragment(1, &chunk_a)]);
        let p2 = build_lob_page(3, 1, 1301, &[craft_data_fragment(1, &chunk_b)]);
        let p3 = build_lob_page(3, 1, 1302, &[craft_data_fragment(2, &chunk_c)]);
        let store = LobPageStore::from_pages(&[&p1, &p2, &p3]).expect("store");
        let mut store_ref = LobStoreRef::Borrowed(&store);

        let inrow_ptr =
            craft_in_row_lob_root_pointer(&[(512, lob_addr(1300, 0)), (1024, lob_addr(1301, 0))]);
        let ro_ptr = craft_row_overflow_pointer(512, lob_addr(1300, 0));
        let text_ptr = craft_direct_text_pointer(lob_addr(1302, 0));

        let budget = ByteBudget::new(4096).expect("budget");
        let mut scratch = LobScratch::new();

        // Warm up scratch with the largest steady-state cell (2-link InRowLobRoot, 1024 B).
        {
            let resolved = store_ref
                .resolve_complex_column_into(
                    &inrow_ptr,
                    DEFAULT_MAX_LOB_BYTES,
                    Some(&budget),
                    0,
                    &mut scratch,
                )
                .expect("warmup inrow");
            assert_eq!(resolved.as_bytes().len(), 1024);
            assert_eq!(&resolved.as_bytes()[..512], chunk_a.as_slice());
            assert_eq!(&resolved.as_bytes()[512..], chunk_b.as_slice());
            assert_eq!(budget.stats().in_use, 1024);
        }
        assert_eq!(budget.stats().in_use, 0);

        let out_ptr = scratch.out.as_ptr();
        let out_cap = scratch.out.capacity();
        let stack_ptr = scratch.stack.as_ptr();
        let stack_cap = scratch.stack.capacity();
        assert!(out_cap >= 1024);
        assert!(stack_cap >= 2);

        // Subsequent steady-state cells must reuse both `out` and `stack` without reallocating.
        for _ in 0..8 {
            {
                let resolved = store_ref
                    .resolve_complex_column_into(
                        &ro_ptr,
                        DEFAULT_MAX_LOB_BYTES,
                        Some(&budget),
                        0,
                        &mut scratch,
                    )
                    .expect("row overflow");
                assert_eq!(resolved.as_bytes(), chunk_a.as_slice());
                assert_eq!(budget.stats().in_use, 512);
            }
            assert_eq!(budget.stats().in_use, 0);
            assert_eq!(scratch.out.as_ptr(), out_ptr);
            assert_eq!(scratch.out.capacity(), out_cap);
            assert_eq!(scratch.stack.as_ptr(), stack_ptr);
            assert_eq!(scratch.stack.capacity(), stack_cap);

            {
                let resolved = store_ref
                    .resolve_complex_column_into(
                        &inrow_ptr,
                        DEFAULT_MAX_LOB_BYTES,
                        Some(&budget),
                        0,
                        &mut scratch,
                    )
                    .expect("inrow");
                assert_eq!(resolved.as_bytes().len(), 1024);
                assert_eq!(budget.stats().in_use, 1024);
            }
            assert_eq!(budget.stats().in_use, 0);
            assert_eq!(scratch.out.as_ptr(), out_ptr);
            assert_eq!(scratch.out.capacity(), out_cap);
            assert_eq!(scratch.stack.as_ptr(), stack_ptr);
            assert_eq!(scratch.stack.capacity(), stack_cap);

            {
                let resolved = store_ref
                    .resolve_complex_column_into(
                        &text_ptr,
                        DEFAULT_MAX_LOB_BYTES,
                        Some(&budget),
                        0,
                        &mut scratch,
                    )
                    .expect("direct text");
                assert_eq!(resolved.as_bytes(), chunk_c.as_slice());
                assert_eq!(budget.stats().in_use, 256);
            }
            assert_eq!(budget.stats().in_use, 0);
            assert_eq!(scratch.out.as_ptr(), out_ptr);
            assert_eq!(scratch.out.capacity(), out_cap);
            assert_eq!(scratch.stack.as_ptr(), stack_ptr);
            assert_eq!(scratch.stack.capacity(), stack_cap);
        }
    }

    #[test]
    fn lob_scratch_releases_budget_permits_on_early_error() {
        let chunk = vec![b'X'; 600];
        let p1 = build_lob_page(3, 1, 1400, &[craft_data_fragment(1, &chunk)]);
        let p2 = build_lob_page(3, 1, 1401, &[craft_data_fragment(1, &chunk)]);
        let store = LobPageStore::from_pages(&[&p1, &p2]).expect("store");
        let mut store_ref = LobStoreRef::Borrowed(&store);
        let mut scratch = LobScratch::new();

        // 1) Missing second leaf after first leaf acquired 600 bytes from budget.
        let budget = ByteBudget::new(2048).expect("budget");
        let missing_second =
            craft_in_row_lob_root_pointer(&[(600, lob_addr(1400, 0)), (1200, lob_addr(9999, 0))]);
        let err = store_ref
            .resolve_complex_column_into(
                &missing_second,
                DEFAULT_MAX_LOB_BYTES,
                Some(&budget),
                0,
                &mut scratch,
            )
            .expect_err("missing second leaf must fail");
        assert!(matches!(err, BakError::InvalidLob { .. }));
        assert_eq!(budget.stats().in_use, 0);
        assert!(scratch.permits.is_empty());

        // 2) BudgetExceeded on second leaf after first leaf acquired 600 bytes.
        let tight = ByteBudget::new(1000).expect("tight budget");
        let two_leaves =
            craft_in_row_lob_root_pointer(&[(600, lob_addr(1400, 0)), (1200, lob_addr(1401, 0))]);
        let err = store_ref
            .resolve_complex_column_into(
                &two_leaves,
                DEFAULT_MAX_LOB_BYTES,
                Some(&tight),
                0,
                &mut scratch,
            )
            .expect_err("second leaf must exceed tight budget");
        assert!(matches!(
            err,
            BakError::Core(CoreError::BudgetExceeded { .. })
        ));
        assert_eq!(tight.stats().in_use, 0);
        assert!(scratch.permits.is_empty());

        // 3) RowOverflow declared length mismatch after leaf acquired 600 bytes.
        let mismatch_ptr = craft_row_overflow_pointer(599, lob_addr(1400, 0));
        let err = store_ref
            .resolve_complex_column_into(
                &mismatch_ptr,
                DEFAULT_MAX_LOB_BYTES,
                Some(&budget),
                0,
                &mut scratch,
            )
            .expect_err("length mismatch must fail");
        assert!(matches!(err, BakError::InvalidLob { .. }));
        assert_eq!(budget.stats().in_use, 0);
        assert!(scratch.permits.is_empty());
    }

    #[test]
    fn lob_scratch_shrinks_out_capacity_after_oversized_cell() {
        // Build a 128 KiB LOB (32 leaves x 4 KiB) exceeding DEFAULT_LOB_SCRATCH_RETAIN_BYTES (64 KiB).
        let leaf_payload = vec![b'L'; 4096];
        let mut pages = Vec::with_capacity(32);
        let mut links = Vec::with_capacity(32);
        for i in 0..32i32 {
            let page_id = 1500 + i;
            pages.push(build_lob_page(
                3,
                1,
                page_id,
                &[craft_data_fragment(5, &leaf_payload)],
            ));
            let cum = u32::try_from((usize::try_from(i).expect("i") + 1) * 4096).expect("u32");
            links.push((cum, lob_addr(page_id, 0)));
        }
        let page_refs: Vec<&[u8]> = pages.iter().map(<[u8; PAGE_SIZE]>::as_slice).collect();
        let store = LobPageStore::from_pages(&page_refs).expect("store");
        let mut store_ref = LobStoreRef::Borrowed(&store);
        let ptr = craft_in_row_lob_root_pointer(&links);

        let budget = ByteBudget::new(256 * 1024).expect("budget");
        let mut scratch = LobScratch::new();

        // With reserved_bytes = 0, out shrinks back to <= DEFAULT_LOB_SCRATCH_RETAIN_BYTES (64 KiB).
        {
            let resolved = store_ref
                .resolve_complex_column_into(
                    &ptr,
                    DEFAULT_MAX_LOB_BYTES,
                    Some(&budget),
                    0,
                    &mut scratch,
                )
                .expect("oversized lob");
            assert_eq!(resolved.as_bytes().len(), 128 * 1024);
            assert!(resolved.scratch.out.capacity() >= 128 * 1024);
            assert_eq!(budget.stats().in_use, 128 * 1024);
        }
        assert_eq!(budget.stats().in_use, 0);
        assert_eq!(scratch.out.len(), 0);
        assert!(
            scratch.out.capacity() <= DEFAULT_LOB_SCRATCH_RETAIN_BYTES,
            "expected capacity <= {}, got {}",
            DEFAULT_LOB_SCRATCH_RETAIN_BYTES,
            scratch.out.capacity()
        );

        // With reserved_bytes = 96 KiB (> 64 KiB), out shrinks to <= 96 KiB.
        let custom_reserve = 96 * 1024;
        let _reserve = budget
            .try_acquire(custom_reserve)
            .expect("try")
            .expect("permit");
        {
            let resolved = store_ref
                .resolve_complex_column_into(
                    &ptr,
                    DEFAULT_MAX_LOB_BYTES,
                    Some(&budget),
                    custom_reserve,
                    &mut scratch,
                )
                .expect("oversized lob with reserve");
            assert_eq!(resolved.as_bytes().len(), 128 * 1024);
            assert_eq!(budget.stats().in_use, 128 * 1024);
        }
        assert_eq!(budget.stats().in_use, custom_reserve);
        assert!(
            scratch.out.capacity() <= custom_reserve,
            "expected capacity <= {custom_reserve}, got {}",
            scratch.out.capacity()
        );
    }

    #[test]
    fn lob_scratch_never_prereserves_unbudgeted_capacity_beyond_reserved_bytes() {
        let store = LobPageStore::new();
        let mut store_ref = LobStoreRef::Borrowed(&store);
        let budget = ByteBudget::new(4096).expect("budget");
        let missing_big_ptr = craft_row_overflow_pointer(100_000, lob_addr(9999, 0));

        // reserved_bytes = 0 with budget = Some => zero pre-reservation.
        let mut scratch_zero = LobScratch::new();
        let err = store_ref
            .resolve_complex_column_into(
                &missing_big_ptr,
                DEFAULT_MAX_LOB_BYTES,
                Some(&budget),
                0,
                &mut scratch_zero,
            )
            .expect_err("missing page must fail");
        assert!(matches!(err, BakError::InvalidLob { .. }));
        assert_eq!(scratch_zero.out.capacity(), 0);

        // reserved_bytes = 512 with budget = Some => pre-reserves at most reserved_bytes, never 100_000.
        let mut scratch_bounded = LobScratch::new();
        let err = store_ref
            .resolve_complex_column_into(
                &missing_big_ptr,
                DEFAULT_MAX_LOB_BYTES,
                Some(&budget),
                512,
                &mut scratch_bounded,
            )
            .expect_err("missing page must fail");
        assert!(matches!(err, BakError::InvalidLob { .. }));
        assert!(scratch_bounded.out.capacity() >= 512);
        assert!(scratch_bounded.out.capacity() < 100_000);
    }

    #[test]
    fn lob_scratch_preserves_multilevel_large_root_and_internal_tree_order() {
        let chunks: [&[u8]; 4] = [b"00-first|", b"01-second|", b"02-third|", b"03-fourth"];
        let expected: Vec<u8> = chunks.concat();

        let p0 = build_lob_page(3, 1, 1600, &[craft_data_fragment(9, chunks[0])]);
        let p1 = build_lob_page(3, 1, 1601, &[craft_data_fragment(9, chunks[1])]);
        let p2 = build_lob_page(3, 1, 1602, &[craft_data_fragment(9, chunks[2])]);
        let p3 = build_lob_page(3, 1, 1603, &[craft_data_fragment(9, chunks[3])]);

        let int_left =
            craft_internal_fragment(9, &[(9, lob_addr(1600, 0)), (19, lob_addr(1601, 0))]);
        let int_right =
            craft_internal_fragment(9, &[(28, lob_addr(1602, 0)), (37, lob_addr(1603, 0))]);
        let p4 = build_lob_page(4, 1, 1604, &[int_left, int_right]);

        let large_root =
            craft_large_root_fragment(9, &[(19, lob_addr(1604, 0)), (37, lob_addr(1604, 1))]);
        let p5 = build_lob_page(4, 1, 1605, &[large_root]);

        let store = LobPageStore::from_pages(&[&p0, &p1, &p2, &p3, &p4, &p5]).expect("store");
        let mut store_ref = LobStoreRef::Borrowed(&store);
        let mut scratch = LobScratch::new();

        let ro_large_root = craft_row_overflow_pointer(
            u32::try_from(expected.len()).expect("u32"),
            lob_addr(1605, 0),
        );
        {
            let resolved = store_ref
                .resolve_complex_column_into(
                    &ro_large_root,
                    DEFAULT_MAX_LOB_BYTES,
                    None,
                    0,
                    &mut scratch,
                )
                .expect("large root -> internal -> data");
            assert_eq!(resolved.as_bytes(), expected.as_slice());
        }

        let inrow_internal =
            craft_in_row_lob_root_pointer(&[(19, lob_addr(1604, 0)), (37, lob_addr(1604, 1))]);
        {
            let resolved = store_ref
                .resolve_complex_column_into(
                    &inrow_internal,
                    DEFAULT_MAX_LOB_BYTES,
                    None,
                    0,
                    &mut scratch,
                )
                .expect("inrow -> internal -> data");
            assert_eq!(resolved.as_bytes(), expected.as_slice());
        }
    }
}
