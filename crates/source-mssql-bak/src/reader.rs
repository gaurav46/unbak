//! Safe, random-access byte-range reader ([`BakReader`]) for SQL Server `.bak` inputs.
//!
//! Serves exact byte ranges from:
//! - local files via positioned `std::fs::File` I/O (`FileExt::read_exact_at` on Unix, synchronized
//!   `Seek` + `Read::read_exact` fallback on non-Unix) with zero `unsafe` code and no `mmap`;
//! - in-memory `Arc<[u8]>` buffers via bounds-checked slice indexing;
//! - custom [`BakReadAt`] implementations (e.g. counting readers in tests).

use std::fmt;
use std::fs::File;
use std::io;
use std::path::Path;
use std::sync::Arc;

use unbak_core::Error as CoreError;

use crate::error::{BakError, BakResult};

/// Safe random-access byte-range reader abstraction for `.bak` storage backends.
pub trait BakReadAt: Send + Sync + fmt::Debug {
    /// Total byte length of the underlying backup input.
    fn len(&self) -> u64;

    /// Returns `true` if the underlying backup input has zero length.
    fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Fill `buf` with exact bytes starting at byte `offset`.
    ///
    /// # Errors
    /// Returns [`std::io::Error`] (with [`std::io::ErrorKind::UnexpectedEof`] if the requested
    /// range extends past the end of the input).
    fn read_exact_at(&self, offset: u64, buf: &mut [u8]) -> io::Result<()>;
}

/// Zero-copy [`BakReadAt`] adapter over a borrowed byte slice `&[u8]`.
#[derive(Debug, Clone, Copy)]
pub struct SliceReader<'a>(pub &'a [u8]);

impl BakReadAt for SliceReader<'_> {
    fn len(&self) -> u64 {
        u64::try_from(self.0.len()).unwrap_or(u64::MAX)
    }

    fn read_exact_at(&self, offset: u64, buf: &mut [u8]) -> io::Result<()> {
        if buf.is_empty() {
            return Ok(());
        }
        let start = usize::try_from(offset)
            .map_err(|_| io::Error::new(io::ErrorKind::UnexpectedEof, "offset exceeds usize"))?;
        let end = start
            .checked_add(buf.len())
            .ok_or_else(|| io::Error::new(io::ErrorKind::UnexpectedEof, "range overflow"))?;
        let slice = self.0.get(start..end).ok_or_else(|| {
            io::Error::new(io::ErrorKind::UnexpectedEof, "range out of slice bounds")
        })?;
        buf.copy_from_slice(slice);
        Ok(())
    }
}

#[cfg(unix)]
#[derive(Debug)]
struct PositionedFile(File);

#[cfg(unix)]
impl PositionedFile {
    fn new(file: File) -> Self {
        Self(file)
    }

    fn read_exact_at(&self, offset: u64, buf: &mut [u8]) -> io::Result<()> {
        use std::os::unix::fs::FileExt as _;
        self.0.read_exact_at(buf, offset)
    }
}

#[cfg(not(unix))]
#[derive(Debug)]
struct PositionedFile(std::sync::Mutex<File>);

#[cfg(not(unix))]
impl PositionedFile {
    fn new(file: File) -> Self {
        Self(std::sync::Mutex::new(file))
    }

    fn read_exact_at(&self, offset: u64, buf: &mut [u8]) -> io::Result<()> {
        use std::io::{Read as _, Seek as _, SeekFrom};
        let mut guard = self
            .0
            .lock()
            .map_err(|_| io::Error::other("bak file mutex poisoned"))?;
        guard.seek(SeekFrom::Start(offset))?;
        guard.read_exact(buf)
    }
}

/// Safe, random-access `.bak` byte-range reader backing [`crate::MssqlBakSource`].
#[derive(Debug)]
pub struct BakReader(BakReaderInner);

#[derive(Debug)]
enum BakReaderInner {
    /// Local file backed by positioned `std::fs::File` I/O.
    File {
        /// Open file handle supporting positioned range reads.
        file: PositionedFile,
        /// File length observed when opened.
        len: u64,
    },
    /// In-memory immutable byte buffer.
    Bytes(Arc<[u8]>),
    /// Caller-supplied [`BakReadAt`] implementation (e.g. instrumented test reader).
    Custom(Arc<dyn BakReadAt>),
}

/// Open a local path and verify via `fstat` (`File::metadata`) that the opened descriptor refers
/// to a regular file, rejecting directories, FIFOs, and device nodes.
///
/// On Unix, passes `O_NONBLOCK` during `open` so a FIFO without a writer cannot block the worker
/// thread before the `is_file()` check runs. When `nofollow` is `true`, also passes `O_NOFOLLOW`
/// on Unix so a symlink swap after canonicalization fails closed instead of following the link.
fn open_regular_file(path: &Path, nofollow: bool) -> io::Result<(File, u64)> {
    let mut opts = std::fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        let mut flags = libc::O_NONBLOCK;
        if nofollow {
            flags |= libc::O_NOFOLLOW;
        }
        opts.custom_flags(flags);
    }
    #[cfg(not(unix))]
    let _ = nofollow;
    let file = opts.open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "backup path must refer to a regular file",
        ));
    }
    Ok((file, meta.len()))
}

impl BakReader {
    /// Open a local `.bak` regular file for safe positioned range reads.
    ///
    /// Rejects directories, FIFOs, and device nodes (opening with `O_NONBLOCK` on Unix so a FIFO
    /// cannot block the caller). Follows symlinks to regular files for CLI ergonomics.
    ///
    /// # Errors
    /// Returns [`BakError::Core`] wrapping [`CoreError::Io`] if opening or stat-ing `path` fails
    /// or `path` does not refer to a regular file.
    pub fn open_path(path: &Path) -> BakResult<Self> {
        let (file, len) = open_regular_file(path, false).map_err(CoreError::Io)?;
        Ok(Self(BakReaderInner::File {
            file: PositionedFile::new(file),
            len,
        }))
    }

    /// Open a local `.bak` regular file without following a final-component symlink (`O_NOFOLLOW`
    /// on Unix) and with `O_NONBLOCK` + `fstat` regular-file verification.
    ///
    /// Intended for confined data-plane workers opening an already-canonicalized path so a
    /// concurrent symlink swap cannot escape the allowed backup root between canonicalization and
    /// `open`.
    ///
    /// # Errors
    /// Returns [`BakError::Core`] wrapping [`CoreError::Io`] if opening or stat-ing `path` fails,
    /// `path` is a symlink on Unix, or `path` does not refer to a regular file.
    pub fn open_path_nofollow(path: &Path) -> BakResult<Self> {
        let (file, len) = open_regular_file(path, true).map_err(CoreError::Io)?;
        Ok(Self(BakReaderInner::File {
            file: PositionedFile::new(file),
            len,
        }))
    }

    /// Wrap an in-memory `Arc<[u8]>` buffer as a [`BakReader`].
    #[must_use]
    pub fn from_bytes(bytes: Arc<[u8]>) -> Self {
        Self(BakReaderInner::Bytes(bytes))
    }

    /// Wrap a custom [`BakReadAt`] backend as a [`BakReader`].
    #[must_use]
    pub fn from_custom(reader: Arc<dyn BakReadAt>) -> Self {
        Self(BakReaderInner::Custom(reader))
    }

    /// Read exact bytes into `buf` at `offset`, validating bounds with checked arithmetic and
    /// mapping EOF to [`BakError::UnexpectedEof`] and other I/O failures to [`BakError::Core`].
    ///
    /// # Errors
    /// Returns [`BakError::Overflow`], [`BakError::UnexpectedEof`], or [`BakError::Core`].
    pub fn read_range_checked(
        &self,
        offset: u64,
        buf: &mut [u8],
        context: &'static str,
    ) -> BakResult<()> {
        read_range_checked(self, offset, buf, context)
    }
}

impl BakReadAt for BakReader {
    fn len(&self) -> u64 {
        match &self.0 {
            BakReaderInner::File { len, .. } => *len,
            BakReaderInner::Bytes(bytes) => u64::try_from(bytes.len()).unwrap_or(u64::MAX),
            BakReaderInner::Custom(reader) => reader.len(),
        }
    }

    fn read_exact_at(&self, offset: u64, buf: &mut [u8]) -> io::Result<()> {
        if buf.is_empty() {
            return Ok(());
        }
        match &self.0 {
            BakReaderInner::File { file, len } => {
                let needed = u64::try_from(buf.len()).map_err(|_| {
                    io::Error::new(io::ErrorKind::UnexpectedEof, "buffer length exceeds u64")
                })?;
                let end = offset.checked_add(needed).ok_or_else(|| {
                    io::Error::new(io::ErrorKind::UnexpectedEof, "range offset overflow")
                })?;
                if end > *len {
                    return Err(io::Error::new(
                        io::ErrorKind::UnexpectedEof,
                        "range read past end of backup file",
                    ));
                }
                file.read_exact_at(offset, buf)
            }
            BakReaderInner::Bytes(bytes) => SliceReader(bytes).read_exact_at(offset, buf),
            BakReaderInner::Custom(reader) => reader.read_exact_at(offset, buf),
        }
    }
}

/// Checked helper reading exact bytes from any [`BakReadAt`] into `buf` at `offset`.
///
/// # Errors
/// Returns [`BakError::Overflow`], [`BakError::UnexpectedEof`], or [`BakError::Core`].
pub fn read_range_checked<R: BakReadAt + ?Sized>(
    reader: &R,
    offset: u64,
    buf: &mut [u8],
    context: &'static str,
) -> BakResult<()> {
    if buf.is_empty() {
        return Ok(());
    }
    let needed_u64 = u64::try_from(buf.len()).map_err(|_| BakError::Overflow { context })?;
    let end = offset
        .checked_add(needed_u64)
        .ok_or(BakError::Overflow { context })?;
    let offset_usize = usize::try_from(offset).unwrap_or(usize::MAX);
    if end > reader.len() {
        return Err(BakError::UnexpectedEof {
            context,
            offset: offset_usize,
            needed: buf.len(),
        });
    }
    reader.read_exact_at(offset, buf).map_err(|err| {
        if err.kind() == io::ErrorKind::UnexpectedEof {
            BakError::UnexpectedEof {
                context,
                offset: offset_usize,
                needed: buf.len(),
            }
        } else {
            BakError::Core(CoreError::Io(err))
        }
    })
}

/// A single byte range `(offset, len)` to be coalesced into bounded physical disk reads.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReadRange {
    /// Byte offset from the start of the backup input.
    pub offset: u64,
    /// Byte length of the range.
    pub len: usize,
}

/// A coalesced physical byte span covering a contiguous subslice `[first_item..end_item)` of
/// sorted input [`ReadRange`] entries.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CoalescedSpan {
    /// Byte offset of the first byte in the coalesced span.
    pub offset: u64,
    /// Total byte length of the coalesced span (including any bridged gaps up to `max_gap_bytes`).
    pub len: usize,
    /// Zero-based index of the first input item covered by this span.
    pub first_item: usize,
    /// Exclusive zero-based index after the last input item covered by this span.
    pub end_item: usize,
}

/// Compute the next bounded [`CoalescedSpan`] starting at `start_idx` over `count` items produced by
/// `range_at` without allocating intermediate vectors.
///
/// Adjacent items `prev` and `next` are merged into the same span when:
/// 1. `next.offset >= prev_end` (sorted non-overlapping; unsorted or overlapping ranges start a new
///    span defensively),
/// 2. the inter-range gap `next.offset - prev_end <= max_gap_bytes`, and
/// 3. the combined span length `next_end - span_start <= max_span_bytes`.
///
/// A single item whose own `len > max_span_bytes` is still returned as a 1-item span so callers
/// never split or drop an atomic chunk or page request.
///
/// # Errors
/// Returns [`BakError::Overflow`] if any range `offset + len` overflows `u64` or a combined span
/// length overflows `usize`.
pub(crate) fn next_coalesced_span_by<F>(
    count: usize,
    start_idx: usize,
    max_gap_bytes: u64,
    max_span_bytes: usize,
    range_at: F,
) -> BakResult<Option<CoalescedSpan>>
where
    F: Fn(usize) -> BakResult<ReadRange>,
{
    if start_idx >= count {
        return Ok(None);
    }

    let first = range_at(start_idx)?;
    let first_len_u64 = u64::try_from(first.len).map_err(|_| BakError::Overflow {
        context: "coalesce_first_len",
    })?;
    let span_start = first.offset;
    let mut span_end = span_start
        .checked_add(first_len_u64)
        .ok_or(BakError::Overflow {
            context: "coalesce_first_end",
        })?;
    let mut span_len = first.len;
    let mut end_item = start_idx + 1;

    while end_item < count {
        let next = range_at(end_item)?;
        let Some(gap) = next.offset.checked_sub(span_end) else {
            break;
        };
        if gap > max_gap_bytes {
            break;
        }
        let next_len_u64 = u64::try_from(next.len).map_err(|_| BakError::Overflow {
            context: "coalesce_next_len",
        })?;
        let next_end = next
            .offset
            .checked_add(next_len_u64)
            .ok_or(BakError::Overflow {
                context: "coalesce_next_end",
            })?;
        let combined_len_u64 = next_end.checked_sub(span_start).ok_or(BakError::Overflow {
            context: "coalesce_combined_len",
        })?;
        let Ok(combined_len) = usize::try_from(combined_len_u64) else {
            break;
        };
        if combined_len > max_span_bytes {
            break;
        }
        span_end = next_end;
        span_len = combined_len;
        end_item += 1;
    }

    Ok(Some(CoalescedSpan {
        offset: span_start,
        len: span_len,
        first_item: start_idx,
        end_item,
    }))
}

/// Compute the maximum [`CoalescedSpan::len`] across `count` items without allocating.
///
/// # Errors
/// Returns [`BakError::Overflow`] if any range overflows `u64`.
pub(crate) fn max_coalesced_span_len_by<F>(
    count: usize,
    max_gap_bytes: u64,
    max_span_bytes: usize,
    range_at: F,
) -> BakResult<usize>
where
    F: Fn(usize) -> BakResult<ReadRange>,
{
    let mut idx = 0usize;
    let mut max_len = 0usize;
    while let Some(span) =
        next_coalesced_span_by(count, idx, max_gap_bytes, max_span_bytes, &range_at)?
    {
        max_len = max_len.max(span.len);
        idx = span.end_item;
    }
    Ok(max_len)
}

/// Group sorted `(offset, len)` ranges into bounded [`CoalescedSpan`]s when adjacent ranges are
/// separated by at most `max_gap_bytes` and the combined span length stays within
/// `max_span_bytes`.
///
/// # Errors
/// Returns [`BakError::Overflow`] if any range `offset + len` overflows `u64`.
#[cfg(any(test, feature = "test-support"))]
pub fn coalesce_read_ranges(
    ranges: &[ReadRange],
    max_gap_bytes: u64,
    max_span_bytes: usize,
) -> BakResult<Vec<CoalescedSpan>> {
    let mut spans = Vec::new();
    let mut idx = 0usize;
    while let Some(span) =
        next_coalesced_span_by(ranges.len(), idx, max_gap_bytes, max_span_bytes, |i| {
            ranges.get(i).copied().ok_or(BakError::Overflow {
                context: "coalesce_range_index",
            })
        })?
    {
        spans.push(span);
        idx = span.end_item;
    }
    Ok(spans)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slice_and_bytes_reader_serve_exact_ranges_and_reject_oob() {
        let data: Arc<[u8]> = Arc::from(b"0123456789abcdef".as_slice());
        let reader = BakReader::from_bytes(Arc::clone(&data));
        assert_eq!(reader.len(), 16);
        assert!(!reader.is_empty());

        let mut buf = [0u8; 4];
        reader
            .read_range_checked(4, &mut buf, "test_slice")
            .expect("valid range");
        assert_eq!(&buf, b"4567");

        let err = reader
            .read_range_checked(14, &mut buf, "test_oob")
            .expect_err("oob must fail");
        assert!(matches!(err, BakError::UnexpectedEof { .. }));
    }

    #[test]
    fn file_reader_serves_exact_positioned_ranges() {
        let dir = std::env::temp_dir();
        let path = dir.join(format!("unbak_reader_test_{}.bin", std::process::id()));
        let payload: Vec<u8> = (0u8..=255u8).collect();
        std::fs::write(&path, &payload).expect("write temp file");

        let reader = BakReader::open_path(&path).expect("open file reader");
        assert_eq!(reader.len(), 256);

        let mut out1 = [0u8; 8];
        reader
            .read_range_checked(100, &mut out1, "file_mid")
            .expect("mid read");
        assert_eq!(out1, [100, 101, 102, 103, 104, 105, 106, 107]);

        let mut out2 = [0u8; 4];
        reader
            .read_range_checked(0, &mut out2, "file_start")
            .expect("start read");
        assert_eq!(out2, [0, 1, 2, 3]);

        let oob = reader
            .read_range_checked(254, &mut out2, "file_oob")
            .expect_err("oob");
        assert!(matches!(oob, BakError::UnexpectedEof { .. }));

        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn open_path_rejects_directories() {
        let dir = std::env::temp_dir().join(format!("unbak_reader_dir_{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("mkdir");

        let err = BakReader::open_path(&dir).expect_err("directory must be rejected");
        assert!(matches!(err, BakError::Core(CoreError::Io(_))));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn open_path_rejects_device_nodes_and_fifos_without_blocking() {
        // Character device (/dev/null) must be rejected.
        let dev_err =
            BakReader::open_path(Path::new("/dev/null")).expect_err("/dev/null must be rejected");
        assert!(matches!(dev_err, BakError::Core(CoreError::Io(_))));

        // Named pipe (FIFO) must be rejected immediately without blocking on a writer.
        let dir = std::env::temp_dir().join(format!("unbak_reader_fifo_{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("mkdir");
        let fifo = dir.join("test.fifo");
        let _ = std::fs::remove_file(&fifo);
        let status = std::process::Command::new("mkfifo")
            .arg(&fifo)
            .status()
            .expect("invoke mkfifo");
        assert!(status.success(), "mkfifo failed");

        let fifo_err = BakReader::open_path(&fifo).expect_err("FIFO must be rejected");
        assert!(matches!(fifo_err, BakError::Core(CoreError::Io(_))));

        let fifo_nofollow_err =
            BakReader::open_path_nofollow(&fifo).expect_err("FIFO must be rejected with nofollow");
        assert!(matches!(
            fifo_nofollow_err,
            BakError::Core(CoreError::Io(_))
        ));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn open_path_nofollow_rejects_symlinks_while_open_path_follows_them() {
        let dir = std::env::temp_dir().join(format!("unbak_reader_symlink_{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("mkdir");
        let target = dir.join("target.bak");
        let link = dir.join("link.bak");
        std::fs::write(&target, b"synthetic-bak-bytes").expect("write target");
        let _ = std::fs::remove_file(&link);
        std::os::unix::fs::symlink(&target, &link).expect("create symlink");

        // Regular file opens cleanly with both helpers.
        let direct = BakReader::open_path_nofollow(&target).expect("regular file should open");
        assert_eq!(direct.len(), 19);

        // CLI-oriented `open_path` still follows symlinks to regular files.
        let followed = BakReader::open_path(&link).expect("open_path should follow symlink");
        assert_eq!(followed.len(), 19);

        // Confined `open_path_nofollow` rejects symlinks with O_NOFOLLOW.
        let err = BakReader::open_path_nofollow(&link)
            .expect_err("open_path_nofollow must reject symlinks");
        assert!(matches!(err, BakError::Core(CoreError::Io(_))));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn coalesce_read_ranges_merges_within_gap_and_span_cap() {
        assert_eq!(
            coalesce_read_ranges(&[], 28, 1024).expect("empty"),
            Vec::new()
        );

        let ranges = [
            ReadRange {
                offset: 100,
                len: 50,
            },
            // Gap of 28 bytes (exact threshold): 100..228 = 128 bytes <= 200.
            ReadRange {
                offset: 178,
                len: 50,
            },
            // Gap of 29 bytes (> 28): must start a new span.
            ReadRange {
                offset: 257,
                len: 60,
            },
            // Gap of 0 bytes, combined 60 + 60 = 120 <= 200: merges.
            ReadRange {
                offset: 317,
                len: 60,
            },
            // Gap of 0 bytes, combined 120 + 90 = 210 > 200: must start a new span.
            ReadRange {
                offset: 377,
                len: 90,
            },
        ];

        let spans = coalesce_read_ranges(&ranges, 28, 200).expect("coalesce");
        assert_eq!(
            spans,
            vec![
                CoalescedSpan {
                    offset: 100,
                    len: 128,
                    first_item: 0,
                    end_item: 2,
                },
                CoalescedSpan {
                    offset: 257,
                    len: 120,
                    first_item: 2,
                    end_item: 4,
                },
                CoalescedSpan {
                    offset: 377,
                    len: 90,
                    first_item: 4,
                    end_item: 5,
                },
            ]
        );

        let max_len =
            max_coalesced_span_len_by(ranges.len(), 28, 200, |i| Ok(ranges[i])).expect("max_len");
        assert_eq!(max_len, 128);
    }

    #[test]
    fn coalesce_read_ranges_handles_oversized_unsorted_and_overflow() {
        // Single item larger than cap is preserved as a 1-item span; unsorted item starts a new span.
        let ranges = [
            ReadRange {
                offset: 500,
                len: 300,
            },
            ReadRange {
                offset: 100,
                len: 40,
            },
        ];
        let spans = coalesce_read_ranges(&ranges, 0, 128).expect("oversized+unsorted");
        assert_eq!(
            spans,
            vec![
                CoalescedSpan {
                    offset: 500,
                    len: 300,
                    first_item: 0,
                    end_item: 1,
                },
                CoalescedSpan {
                    offset: 100,
                    len: 40,
                    first_item: 1,
                    end_item: 2,
                },
            ]
        );

        // Overflowing offset + len returns BakError::Overflow.
        let oob = [ReadRange {
            offset: u64::MAX - 4,
            len: 16,
        }];
        let err = coalesce_read_ranges(&oob, 0, 1024).expect_err("must overflow");
        assert!(matches!(err, BakError::Overflow { .. }));
    }
}
