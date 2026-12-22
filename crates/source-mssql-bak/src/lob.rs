//! Clean-room SQL Server Row-Overflow (`ROW_OVERFLOW_DATA`) and In-Row LOB (`LOB_DATA`)
//! pointer parser and multi-chunk fragment reassembler.
//!
//! Reference: Microsoft SQL Server Documentation (*Pages and Extents Architecture Guide* —
//! Row-Overflow Data Exceeding 8 KB & Large Object Data) and clean-room notes in
//! `docs/formats/mssql-page-record.md`.
//!
//! # Security & Resource Invariants
//! - Mandatory projection pushdown (ADR 0006): callers only invoke [`LobPageStore::resolve_complex_column`]
//!   for columns present in `Selection::projection`; unselected columns trigger zero LOB lookups
//!   (verifiable via [`LobPageStore::fetch_count`]).
//! - Cycle detection: every visited `(file_id, page_id, slot)` address is tracked in a set; any
//!   revisit immediately fails with [`BakError::LobCycle`].
//! - Decompression-bomb caps: chain node count, tree depth, and total assembled bytes are strictly
//!   bounded.
//! - Every byte assembled into [`ReassembledLob`] is reserved through [`unbak_core::ByteBudget`]
//!   before growing the output buffer.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};

use unbak_core::{BudgetPermit, ByteBudget, Error as CoreError};

use crate::error::{BakError, BakResult};
use crate::page::{PAGE_SIZE, Page, PageType, is_zeroed_page};
use crate::selective::{DecompressedChunkRun, PageId, locate_page_in_runs};

/// Fixed byte length of a SQL Server 24-byte `RowOverflowPointer` (`type == 0x02`).
pub const ROW_OVERFLOW_POINTER_SIZE: usize = 24;

/// Fixed byte length of a legacy 16-byte direct `TextPointer` (`type == 0x01`).
pub const TEXT_POINTER_SIZE: usize = 16;

/// Fixed byte length of a single child link `(size: u32, page_id: i32, file_id: i16, slot: u16)`
/// inside `InRowLobRoot`, `LargeRoot`, or `Internal` LOB tree nodes.
pub const LOB_CHILD_LINK_SIZE: usize = 12;

/// Minimum byte length of an `InRowLobRoot` (`type == 0x04`) header before child links.
const IN_ROW_LOB_ROOT_HEADER_SIZE: usize = 12;

/// Fixed header length of a `BlobFragment` record on `TextMix` (`3`) / `TextTree` (`4`) pages:
/// `status_a(1) + status_b(1) + record_len(2) + blob_id(8) + blob_type(2) = 14` bytes.
pub const BLOB_FRAGMENT_HEADER_SIZE: usize = 14;

/// Complex variable-column pointer tag: 16-byte direct `TextPointer`.
pub const COMPLEX_PTR_TEXT: u8 = 0x01;

/// Complex variable-column pointer tag: 24-byte `RowOverflowPointer` (`ROW_OVERFLOW_DATA`).
pub const COMPLEX_PTR_ROW_OVERFLOW: u8 = 0x02;

/// Complex variable-column pointer tag: variable-length `InRowLobRoot` (`LOB_DATA`).
pub const COMPLEX_PTR_IN_ROW_ROOT: u8 = 0x04;

/// Hard upper bound on LOB/row-overflow nodes visited while reassembling a single column value.
pub const MAX_LOB_CHAIN_NODES: usize = 4096;

/// Hard upper bound on LOB B-tree traversal depth (prevents hostile deep chains).
pub const MAX_LOB_TREE_DEPTH: usize = 16;

/// Default maximum assembled byte length for a single LOB / row-overflow column value (16 MiB).
pub const DEFAULT_MAX_LOB_BYTES: usize = 16 * 1024 * 1024;

/// Shared `BakError::InvalidLob` detail string when a referenced LOB page is absent from a store.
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

/// A 12-byte child link inside an `InRowLobRoot`, `LargeRoot`, or `Internal` LOB node.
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
    /// Number of active child links.
    pub cur_links: u16,
    /// Maximum child links configured for this root.
    pub max_links: u16,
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
    /// 16-byte direct `TextPointer` (`0x01`).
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
    /// `2`: Internal B-tree node carrying 12-byte child links.
    Internal,
    /// `3`: Leaf data fragment carrying raw column payload bytes.
    Data,
    /// `5`: Large B-tree root node carrying `max_links`, `cur_links`, `level`, and child links.
    LargeRoot,
}

impl BlobFragmentType {
    fn from_raw(raw: u16, addr: LobAddress) -> BakResult<Self> {
        match raw {
            0 => Ok(Self::SmallRoot),
            2 => Ok(Self::Internal),
            3 => Ok(Self::Data),
            5 => Ok(Self::LargeRoot),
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

    let level = raw[1];
    let update_seq = raw[3];
    let timestamp = u32::from_le_bytes([raw[4], raw[5], raw[6], raw[7]]);
    let length = u32::from_le_bytes([raw[12], raw[13], raw[14], raw[15]]);
    let page_id = i32::from_le_bytes([raw[16], raw[17], raw[18], raw[19]]);
    let file_id = i16::from_le_bytes([raw[20], raw[21]]);
    let slot = u16::from_le_bytes([raw[22], raw[23]]);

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

/// Parse any supported SQL Server complex variable-column pointer (`0x02` `RowOverflowPointer`,
/// `0x04` `InRowLobRoot`, or `0x01` 16-byte `TextPointer`).
///
/// # Errors
/// Returns [`BakError::InvalidLob`] or [`BakError::UnsupportedFeature`] if malformed or
/// unsupported.
pub fn parse_complex_pointer(raw: &[u8]) -> BakResult<ParsedComplexPointer> {
    let ptr_type = *raw.first().ok_or(BakError::InvalidLob {
        file_id: 0,
        page_id: 0,
        slot: 0,
        detail: "empty complex variable-column pointer",
    })?;

    match ptr_type {
        COMPLEX_PTR_ROW_OVERFLOW => Ok(ParsedComplexPointer::RowOverflow(
            parse_row_overflow_pointer(raw)?,
        )),
        COMPLEX_PTR_TEXT => {
            if raw.len() != TEXT_POINTER_SIZE {
                return Err(BakError::InvalidLob {
                    file_id: 0,
                    page_id: 0,
                    slot: 0,
                    detail: "direct TextPointer must be exactly 16 bytes",
                });
            }
            let timestamp = u32::from_le_bytes([raw[4], raw[5], raw[6], raw[7]]);
            let page_id = i32::from_le_bytes([raw[8], raw[9], raw[10], raw[11]]);
            let file_id = i16::from_le_bytes([raw[12], raw[13]]);
            let slot = u16::from_le_bytes([raw[14], raw[15]]);
            Ok(ParsedComplexPointer::DirectText {
                timestamp,
                target: LobAddress {
                    file_id,
                    page_id,
                    slot,
                },
            })
        }
        COMPLEX_PTR_IN_ROW_ROOT => {
            let hdr = raw
                .get(0..IN_ROW_LOB_ROOT_HEADER_SIZE)
                .ok_or(BakError::InvalidLob {
                    file_id: 0,
                    page_id: 0,
                    slot: 0,
                    detail: "InRowLobRoot shorter than 12-byte header",
                })?;
            let level = hdr[1];
            let timestamp = u32::from_le_bytes([hdr[4], hdr[5], hdr[6], hdr[7]]);
            let cur_links = u16::from_le_bytes([hdr[8], hdr[9]]);
            let max_links = u16::from_le_bytes([hdr[10], hdr[11]]);
            let link_count = usize::from(cur_links);
            if link_count > MAX_LOB_CHAIN_NODES {
                return Err(BakError::DecompressionBomb {
                    context: "in_row_lob_root_links",
                    actual: link_count,
                    limit: MAX_LOB_CHAIN_NODES,
                });
            }
            let links_bytes =
                link_count
                    .checked_mul(LOB_CHILD_LINK_SIZE)
                    .ok_or(BakError::Overflow {
                        context: "in_row_lob_links_bytes",
                    })?;
            let links_end =
                IN_ROW_LOB_ROOT_HEADER_SIZE
                    .checked_add(links_bytes)
                    .ok_or(BakError::Overflow {
                        context: "in_row_lob_links_end",
                    })?;
            let links_slice =
                raw.get(IN_ROW_LOB_ROOT_HEADER_SIZE..links_end)
                    .ok_or(BakError::InvalidLob {
                        file_id: 0,
                        page_id: 0,
                        slot: 0,
                        detail: "InRowLobRoot child links truncated",
                    })?;
            let links = parse_child_links(links_slice);
            Ok(ParsedComplexPointer::InRowRoot(InRowLobRoot {
                level,
                timestamp,
                cur_links,
                max_links,
                links,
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

fn parse_child_links(raw: &[u8]) -> Vec<LobChildLink> {
    let mut links = Vec::with_capacity(raw.len() / LOB_CHILD_LINK_SIZE);
    for entry in raw.as_chunks::<LOB_CHILD_LINK_SIZE>().0 {
        let size = u32::from_le_bytes([entry[0], entry[1], entry[2], entry[3]]);
        let page_id = i32::from_le_bytes([entry[4], entry[5], entry[6], entry[7]]);
        let file_id = i16::from_le_bytes([entry[8], entry[9]]);
        let slot = u16::from_le_bytes([entry[10], entry[11]]);
        links.push(LobChildLink {
            size,
            target: LobAddress {
                file_id,
                page_id,
                slot,
            },
        });
    }
    links
}

/// Budget-accounted assembled payload for a resolved row-overflow or LOB column value.
///
/// Dropping this value releases all associated [`BudgetPermit`] reservations back to the worker's
/// [`ByteBudget`].
#[derive(Debug)]
pub struct ReassembledLob {
    bytes: Vec<u8>,
    _permits: Vec<BudgetPermit>,
}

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
#[derive(Debug, Default)]
pub struct LobPageStore<'a> {
    pages: HashMap<(i16, i32), &'a [u8]>,
    fetches: AtomicU64,
}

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

    let hdr = rec_slice
        .get(0..BLOB_FRAGMENT_HEADER_SIZE)
        .ok_or(BakError::InvalidLob {
            file_id: addr.file_id,
            page_id: addr.page_id,
            slot: addr.slot,
            detail: "LOB fragment shorter than 14-byte header",
        })?;

    let frag_len = usize::from(u16::from_le_bytes([hdr[2], hdr[3]]));
    if frag_len < BLOB_FRAGMENT_HEADER_SIZE || frag_len > rec_slice.len() {
        return Err(BakError::InvalidLob {
            file_id: addr.file_id,
            page_id: addr.page_id,
            slot: addr.slot,
            detail: "LOB fragment length out of slot bounds",
        });
    }

    let blob_type_raw = u16::from_le_bytes([hdr[12], hdr[13]]);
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

struct LobNodeLayout {
    hdr_len: usize,
    cur_links_off: usize,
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
            hdr_len: 6,
            cur_links_off: 2,
            short_detail: "LargeRoot fragment shorter than 6-byte root header",
            trunc_detail: "LargeRoot child link array truncated",
            depth_overflow_ctx: "lob_depth_inc",
            links_bytes_overflow_ctx: "lob_large_root_links_bytes",
            links_end_overflow_ctx: "lob_large_root_links_end",
        },
        BlobFragmentType::Internal => LobNodeLayout {
            hdr_len: 4,
            cur_links_off: 0,
            short_detail: "Internal LOB fragment shorter than 4-byte header",
            trunc_detail: "Internal LOB child link array truncated",
            depth_overflow_ctx: "lob_internal_depth_inc",
            links_bytes_overflow_ctx: "lob_internal_links_bytes",
            links_end_overflow_ctx: "lob_internal_links_end",
        },
        BlobFragmentType::Data | BlobFragmentType::SmallRoot => return Ok(()),
    };

    let node_hdr = body.get(0..layout.hdr_len).ok_or(BakError::InvalidLob {
        file_id: addr.file_id,
        page_id: addr.page_id,
        slot: addr.slot,
        detail: layout.short_detail,
    })?;
    let cur_links = usize::from(u16::from_le_bytes([
        node_hdr[layout.cur_links_off],
        node_hdr[layout.cur_links_off + 1],
    ]));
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
        .checked_mul(LOB_CHILD_LINK_SIZE)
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
    let links = parse_child_links(links_slice);
    for link in links.iter().rev() {
        stack.push((link.target, next_depth));
    }
    Ok(())
}

/// Persistent, lifetime-free offset index of `TextMix` (`3`) and `TextTree` (`4`) pages backed by
/// either `Vec<DecompressedChunkRun>` or a contiguous flat `Vec<u8>`.
///
/// Built once when LOB runs or buffers are loaded so streaming decoders never re-parse LOB page
/// headers on every window while preserving `#![forbid(unsafe_code)]`.
#[derive(Debug, Default)]
pub(crate) struct LobPageIndex {
    pages: HashMap<(i16, i32), (usize, usize)>,
    headers_parsed: usize,
    fetches: AtomicU64,
}

impl LobPageIndex {
    /// Index projected LOB pages located inside `runs` at `lob_page_offsets`, parsing each
    /// non-zero page header once.
    pub(crate) fn from_runs(
        runs: &[DecompressedChunkRun],
        lob_page_offsets: &[u64],
    ) -> BakResult<Self> {
        let mut index = Self::default();
        for &mtf_off in lob_page_offsets {
            let Some((run_idx, byte_offset)) = locate_page_in_runs(runs, mtf_off) else {
                continue;
            };
            let end = byte_offset
                .checked_add(PAGE_SIZE)
                .ok_or(BakError::Overflow {
                    context: "lob_index_run_page_end",
                })?;
            let Some(raw) = runs
                .get(run_idx)
                .and_then(|r| r.bytes.get(byte_offset..end))
            else {
                continue;
            };
            index.insert_indexed_page(raw, run_idx, byte_offset)?;
        }
        Ok(index)
    }

    /// Index projected LOB pages stored contiguously in `buf`, parsing each non-zero page header
    /// once.
    pub(crate) fn from_flat_buf(buf: &[u8]) -> BakResult<Self> {
        let mut index = Self::default();
        for (page_i, raw) in buf.as_chunks::<PAGE_SIZE>().0.iter().enumerate() {
            let byte_offset = page_i.checked_mul(PAGE_SIZE).ok_or(BakError::Overflow {
                context: "lob_index_flat_page_offset",
            })?;
            index.insert_indexed_page(raw.as_slice(), 0, byte_offset)?;
        }
        Ok(index)
    }

    fn insert_indexed_page(
        &mut self,
        raw: &[u8],
        run_idx: usize,
        byte_offset: usize,
    ) -> BakResult<()> {
        if raw.len() != PAGE_SIZE || is_zeroed_page(raw) {
            return Ok(());
        }
        self.headers_parsed = self.headers_parsed.saturating_add(1);
        let page = Page::parse(raw)?;
        let hdr = page.header();
        if matches!(hdr.page_type, PageType::TextMix | PageType::TextTree) {
            self.pages
                .insert((hdr.file_id, hdr.page_id), (run_idx, byte_offset));
        }
        Ok(())
    }

    fn lookup_page_range(
        &self,
        addr: LobAddress,
        overflow_context: &'static str,
    ) -> BakResult<(usize, std::ops::Range<usize>)> {
        self.fetches.fetch_add(1, Ordering::Relaxed);
        let &(run_idx, byte_offset) =
            self.pages
                .get(&(addr.file_id, addr.page_id))
                .ok_or(BakError::InvalidLob {
                    file_id: addr.file_id,
                    page_id: addr.page_id,
                    slot: addr.slot,
                    detail: LOB_PAGE_NOT_FOUND_DETAIL,
                })?;
        let end = byte_offset
            .checked_add(PAGE_SIZE)
            .ok_or(BakError::Overflow {
                context: overflow_context,
            })?;
        Ok((run_idx, byte_offset..end))
    }

    #[must_use]
    pub(crate) fn page_count(&self) -> usize {
        self.pages.len()
    }

    #[must_use]
    pub(crate) fn headers_parsed(&self) -> usize {
        self.headers_parsed
    }

    #[must_use]
    #[cfg(test)]
    pub(crate) fn fetch_count(&self) -> u64 {
        self.fetches.load(Ordering::Relaxed)
    }
}

/// Zero-allocation handle to either a stack-scoped [`LobPageStore`] or a persistent
/// [`LobPageIndex`] paired with its backing slice(s).
#[derive(Clone, Copy)]
pub(crate) enum LobStoreRef<'a> {
    Borrowed(&'a LobPageStore<'a>),
    Runs {
        runs: &'a [DecompressedChunkRun],
        index: &'a LobPageIndex,
    },
    Flat {
        buf: &'a [u8],
        index: &'a LobPageIndex,
    },
}

impl<'a> LobStoreRef<'a> {
    fn fetch_page(&self, addr: LobAddress) -> BakResult<&'a [u8]> {
        match self {
            Self::Borrowed(store) => store.fetch_page(addr),
            Self::Runs { runs, index } => {
                let (run_idx, range) = index.lookup_page_range(addr, "lob_run_page_end")?;
                runs.get(run_idx)
                    .and_then(|r| r.bytes.get(range))
                    .ok_or(BakError::InvalidLob {
                        file_id: addr.file_id,
                        page_id: addr.page_id,
                        slot: addr.slot,
                        detail: "indexed LOB run page slice out of bounds",
                    })
            }
            Self::Flat { buf, index } => {
                let (_, range) = index.lookup_page_range(addr, "lob_flat_page_end")?;
                buf.get(range).ok_or(BakError::InvalidLob {
                    file_id: addr.file_id,
                    page_id: addr.page_id,
                    slot: addr.slot,
                    detail: "indexed LOB flat page slice out of bounds",
                })
            }
        }
    }

    pub(crate) fn resolve_complex_column_with_reserve(
        &self,
        raw_pointer: &[u8],
        max_lob_bytes: usize,
        budget: Option<&ByteBudget>,
        reserved_bytes: usize,
    ) -> BakResult<ReassembledLob> {
        let parsed = parse_complex_pointer(raw_pointer)?;

        let mut stack: Vec<(LobAddress, usize)> = Vec::new();
        let expected_len: Option<usize> = match parsed {
            ParsedComplexPointer::RowOverflow(ptr) => {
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
                stack.push((ptr.target, 0));
                Some(declared)
            }
            ParsedComplexPointer::DirectText { target, .. } => {
                stack.push((target, 0));
                None
            }
            ParsedComplexPointer::InRowRoot(root) => {
                // Push in reverse so DFS pops child links in exact left-to-right order.
                for link in root.links.iter().rev() {
                    stack.push((link.target, 1));
                }
                None
            }
        };

        let mut visited: HashSet<LobAddress> = HashSet::new();
        let mut nodes_visited = 0usize;
        let mut out: Vec<u8> = Vec::new();
        let mut permits: Vec<BudgetPermit> = Vec::new();

        while let Some((addr, depth)) = stack.pop() {
            check_lob_visit(addr, depth, &mut visited, &mut nodes_visited)?;

            let raw_page = self.fetch_page(addr)?;
            let (blob_type, body) = parse_lob_fragment(raw_page, addr)?;

            match blob_type {
                BlobFragmentType::Data | BlobFragmentType::SmallRoot => {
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
                            let permit =
                                b.try_acquire(need_acquire)?
                                    .ok_or(CoreError::BudgetExceeded {
                                        requested: need_acquire,
                                        capacity: b.capacity(),
                                    })?;
                            permits.push(permit);
                        }
                    }
                    out.extend_from_slice(body);
                }
                BlobFragmentType::LargeRoot | BlobFragmentType::Internal => {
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

        if let Some(declared) = expected_len
            && out.len() != declared
        {
            return Err(BakError::InvalidLob {
                file_id: 0,
                page_id: 0,
                slot: 0,
                detail: "reassembled RowOverflow byte length does not match pointer length",
            });
        }

        Ok(ReassembledLob {
            bytes: out,
            _permits: permits,
        })
    }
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
        let body_len = 6 + links.len() * LOB_CHILD_LINK_SIZE;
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
        for &(size, addr) in links {
            buf.extend_from_slice(&size.to_le_bytes());
            buf.extend_from_slice(&addr.page_id.to_le_bytes());
            buf.extend_from_slice(&addr.file_id.to_le_bytes());
            buf.extend_from_slice(&addr.slot.to_le_bytes());
        }
        buf
    }

    fn craft_internal_fragment(blob_id: u64, links: &[(u32, LobAddress)]) -> Vec<u8> {
        let body_len = 4 + links.len() * LOB_CHILD_LINK_SIZE;
        let total_len = u16::try_from(BLOB_FRAGMENT_HEADER_SIZE + body_len).expect("len");
        let mut buf = Vec::with_capacity(usize::from(total_len));
        buf.push(0x08);
        buf.push(0x00);
        buf.extend_from_slice(&total_len.to_le_bytes());
        buf.extend_from_slice(&blob_id.to_le_bytes());
        buf.extend_from_slice(&2u16.to_le_bytes()); // BlobFragmentType::Internal
        let cnt = u16::try_from(links.len()).expect("links");
        buf.extend_from_slice(&cnt.to_le_bytes()); // cur_links
        buf.extend_from_slice(&1u16.to_le_bytes()); // level
        for &(size, addr) in links {
            buf.extend_from_slice(&size.to_le_bytes());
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
    fn lob_page_index_parses_headers_once_and_tracks_fetches() {
        let payload = b"indexed-lob-payload";
        let frag = craft_data_fragment(42, payload);
        let lob_page = build_lob_page(3, 1, 800, &[frag]);
        let mut flat = Vec::with_capacity(PAGE_SIZE * 2);
        flat.extend_from_slice(&[0u8; PAGE_SIZE]);
        flat.extend_from_slice(&lob_page);

        let index = LobPageIndex::from_flat_buf(&flat).expect("build flat index");
        assert_eq!(index.page_count(), 1);
        assert_eq!(index.headers_parsed(), 1);
        assert_eq!(index.fetch_count(), 0);

        let store_ref = LobStoreRef::Flat {
            buf: &flat,
            index: &index,
        };
        let ptr = craft_row_overflow_pointer(
            u32::try_from(payload.len()).expect("u32"),
            LobAddress {
                file_id: 1,
                page_id: 800,
                slot: 0,
            },
        );
        let first = store_ref
            .resolve_complex_column_with_reserve(&ptr, DEFAULT_MAX_LOB_BYTES, None, 0)
            .expect("first resolve");
        let second = store_ref
            .resolve_complex_column_with_reserve(&ptr, DEFAULT_MAX_LOB_BYTES, None, 0)
            .expect("second resolve");
        assert_eq!(first.as_bytes(), payload);
        assert_eq!(second.as_bytes(), payload);
        assert_eq!(index.headers_parsed(), 1);
        assert_eq!(index.fetch_count(), 2);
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
                "LargeRoot fragment shorter than 6-byte root header",
            ),
            (
                "truncated large root links",
                5,
                &[
                    1, 0, // max_links = 1
                    1, 0, // cur_links = 1
                    1, 0, // level = 1
                    0, 0, 0, 0, // only 4 of 12 link bytes
                ],
                "LargeRoot child link array truncated",
            ),
            (
                "short internal header",
                2,
                &[0u8; 3],
                "Internal LOB fragment shorter than 4-byte header",
            ),
            (
                "truncated internal links",
                2,
                &[
                    1, 0, // cur_links = 1
                    1, 0, // level = 1
                    0, 0, 0, 0, // only 4 of 12 link bytes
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
        let mut excess_body = Vec::from(
            u16::try_from(MAX_LOB_CHAIN_NODES)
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

        // Also verify check_lob_visit node cap via collect_missing_lob_pages with an InRowLobRoot
        // exceeding MAX_LOB_CHAIN_NODES directly through the DFS guard.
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

    #[test]
    fn check_lob_visit_saturates_nodes_visited_at_usize_max() {
        let mut visited = HashSet::new();
        let mut max_nodes_visited = usize::MAX;
        let max_err = check_lob_visit(
            LobAddress {
                file_id: 1,
                page_id: 1202,
                slot: 0,
            },
            0,
            &mut visited,
            &mut max_nodes_visited,
        )
        .expect_err("check_lob_visit must not overflow at usize::MAX");
        assert!(matches!(
            max_err,
            BakError::DecompressionBomb {
                context: "lob_chain_nodes",
                actual: usize::MAX,
                limit: MAX_LOB_CHAIN_NODES,
            }
        ));
    }

    fn build_two_run_lob_fixture(
        chunk0: &[u8],
        chunk1: &[u8],
    ) -> (Vec<DecompressedChunkRun>, LobPageIndex, [u8; 24]) {
        use crate::container::{
            BakContainer, ChunkKind, CompressedChunkDesc, CompressionAlgorithm, ContainerFormat,
        };
        use crate::selective::decompress_selected_chunks;

        let total_len = chunk0.len() + chunk1.len();
        let p1300 = build_lob_page(3, 1, 1300, &[craft_data_fragment(55, chunk0)]);
        let p1301 = build_lob_page(3, 1, 1301, &[craft_data_fragment(55, chunk1)]);
        let root_frag = craft_large_root_fragment(
            55,
            &[
                (u32::try_from(chunk0.len()).expect("u32"), lob_addr(1300, 0)),
                (u32::try_from(total_len).expect("u32"), lob_addr(1301, 0)),
            ],
        );
        let p1302 = build_lob_page(4, 1, 1302, &[root_frag]);

        // Place p1300 + p1302 in chunk 0 (offset 0) and p1301 in chunk 2 (offset PAGE_SIZE * 3),
        // leaving a gap at chunk 1 so decompress_selected_chunks([0, 2]) yields two distinct runs.
        let mut raw_bak = Vec::with_capacity(PAGE_SIZE * 4);
        raw_bak.extend_from_slice(&p1300);
        raw_bak.extend_from_slice(&p1302);
        raw_bak.extend_from_slice(&[0u8; PAGE_SIZE]);
        raw_bak.extend_from_slice(&p1301);

        let container = BakContainer {
            format: ContainerFormat::MssqlBakV2 {
                version: 2,
                algorithm: CompressionAlgorithm::Xpress,
            },
            chunks: vec![
                CompressedChunkDesc {
                    index: 0,
                    kind: ChunkKind::Uncompressed,
                    payload_offset: 0,
                    payload_len: PAGE_SIZE * 2,
                    uncompressed_offset: 0,
                    uncompressed_len: PAGE_SIZE * 2,
                },
                CompressedChunkDesc {
                    index: 1,
                    kind: ChunkKind::Uncompressed,
                    payload_offset: PAGE_SIZE * 2,
                    payload_len: PAGE_SIZE,
                    uncompressed_offset: u64::try_from(PAGE_SIZE * 2).expect("u64"),
                    uncompressed_len: PAGE_SIZE,
                },
                CompressedChunkDesc {
                    index: 2,
                    kind: ChunkKind::Uncompressed,
                    payload_offset: PAGE_SIZE * 3,
                    payload_len: PAGE_SIZE,
                    uncompressed_offset: u64::try_from(PAGE_SIZE * 3).expect("u64"),
                    uncompressed_len: PAGE_SIZE,
                },
            ],
            seek_index: Vec::new(),
            total_uncompressed_bytes: u64::try_from(raw_bak.len()).expect("u64"),
        };

        let (runs, _stats) =
            decompress_selected_chunks(&raw_bak, &container, &[0, 2], raw_bak.len(), None)
                .expect("decompress runs");
        assert_eq!(runs.len(), 2);

        let lob_offsets = [
            0u64,
            u64::try_from(PAGE_SIZE).expect("u64"),
            u64::try_from(PAGE_SIZE * 3).expect("u64"),
        ];
        let index = LobPageIndex::from_runs(&runs, &lob_offsets).expect("build runs index");
        let ptr =
            craft_row_overflow_pointer(u32::try_from(total_len).expect("u32"), lob_addr(1302, 0));
        (runs, index, ptr)
    }

    #[test]
    fn lob_store_ref_runs_resolves_pages_tracks_fetches_and_reports_errors() {
        let chunk0 = b"run0-payload|";
        let chunk1 = b"run1-payload!";
        let expected: Vec<u8> = [chunk0.as_slice(), chunk1.as_slice()].concat();

        let (runs, index, ptr) = build_two_run_lob_fixture(chunk0, chunk1);
        assert_eq!(index.page_count(), 3);
        assert_eq!(index.headers_parsed(), 3);
        assert_eq!(index.fetch_count(), 0);

        let store_ref = LobStoreRef::Runs {
            runs: &runs,
            index: &index,
        };
        let lob = store_ref
            .resolve_complex_column_with_reserve(&ptr, DEFAULT_MAX_LOB_BYTES, None, 0)
            .expect("resolve from runs");
        assert_eq!(lob.as_bytes(), expected.as_slice());
        assert_eq!(index.fetch_count(), 3);

        // Missing page increments fetch_count before returning InvalidLob with shared detail.
        let missing_ptr = craft_row_overflow_pointer(4, lob_addr(9999, 0));
        let missing_err = store_ref
            .resolve_complex_column_with_reserve(&missing_ptr, DEFAULT_MAX_LOB_BYTES, None, 0)
            .expect_err("missing page must fail");
        assert_eq!(index.fetch_count(), 4);
        assert!(matches!(
            missing_err,
            BakError::InvalidLob {
                file_id: 1,
                page_id: 9999,
                slot: 0,
                detail: LOB_PAGE_NOT_FOUND_DETAIL,
            }
        ));

        // Out-of-bounds backing slice preserves variant-specific error detail strings.
        let oob_runs = LobStoreRef::Runs {
            runs: &[],
            index: &index,
        };
        let oob_runs_err = oob_runs
            .resolve_complex_column_with_reserve(&ptr, DEFAULT_MAX_LOB_BYTES, None, 0)
            .expect_err("empty runs slice must fail");
        assert!(matches!(
            oob_runs_err,
            BakError::InvalidLob {
                detail: "indexed LOB run page slice out of bounds",
                ..
            }
        ));

        let oob_flat = LobStoreRef::Flat {
            buf: &[],
            index: &index,
        };
        let oob_flat_err = oob_flat
            .resolve_complex_column_with_reserve(&ptr, DEFAULT_MAX_LOB_BYTES, None, 0)
            .expect_err("empty flat slice must fail");
        assert!(matches!(
            oob_flat_err,
            BakError::InvalidLob {
                detail: "indexed LOB flat page slice out of bounds",
                ..
            }
        ));
    }
}
