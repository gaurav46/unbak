//! Value-free partition checkpoint contracts and sink-flush checkpoint coordination.
//!
//! Checkpoints persist strictly structural cursor positions (`key_range_offset` or `pg_ctid`),
//! row/byte counters, and staged artifact identifiers so interrupted or reclaimed partitions can
//! resume mid-partition without duplicating rows or storing any raw row values / PII.

use std::collections::{BTreeMap, VecDeque};
use std::path::{Component, Path};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};

use crate::error::{Error, Result};

/// Maximum number of staged artifact references permitted in a single [`PartitionCheckpoint`].
pub const MAX_CHECKPOINT_ARTIFACTS: usize = 4_096;

/// Maximum length in bytes of a single staged artifact identifier in a [`PartitionCheckpoint`].
pub const MAX_CHECKPOINT_ARTIFACT_ID_LEN: usize = 1024;

/// Maximum cumulative byte length across all `staged_artifacts` entries in a single
/// [`PartitionCheckpoint`] (`512 KiB`), keeping checkpoint metadata strictly bounded outside
/// [`crate::ByteBudget`].
pub const MAX_CHECKPOINT_TOTAL_ARTIFACT_BYTES: usize = 512 * 1024;

/// Value-free cursor position within a single leased partition.
///
/// Never stores raw column payloads or PII; only structural integer key-range offsets or
/// PostgreSQL physical tuple identifiers (`ctid`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[cfg_attr(
    feature = "serde",
    derive(serde::Serialize, serde::Deserialize),
    serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)
)]
pub enum CheckpointCursor {
    /// Last durably flushed integer partition-key offset for a [`crate::PartitionSpec::Range`]
    /// partition. Resumed reads begin strictly above `offset` (`key > offset`).
    KeyRangeOffset {
        /// Last committed integer partition key offset.
        offset: i64,
    },
    /// Last durably flushed PostgreSQL physical tuple identifier `(block, offset)` for a
    /// [`crate::PartitionSpec::Streaming`] partition. Resumed reads filter `ctid > (block, offset)`.
    PgCtid {
        /// Zero-based PostgreSQL heap block number.
        block: u32,
        /// One-based tuple offset number within the heap block.
        offset: u16,
    },
    /// Last durably flushed PostgreSQL WAL logical sequence number (LSN) for a WAL CDC
    /// (`pgoutput`) stream. Strictly structural — never stores raw row payloads or PII
    /// (ADR 0006/0008).
    PgWalLsn {
        /// Monotonic 64-bit PostgreSQL WAL byte offset (`X/Y` when formatted).
        lsn: u64,
    },
}

/// Format a 64-bit PostgreSQL WAL LSN as canonical uppercase `X/Y` hexadecimal (e.g. `0/1A4F8B20`).
#[must_use]
pub fn format_pg_lsn(lsn: u64) -> String {
    let hi = lsn >> 32;
    let lo = lsn & 0xFFFF_FFFF;
    format!("{hi:X}/{lo:X}")
}

/// Parse a PostgreSQL WAL LSN string (`X/Y` hexadecimal) into its 64-bit offset.
#[must_use]
pub fn parse_pg_lsn(raw: &str) -> Option<u64> {
    let trimmed = raw.trim();
    let (hi_str, lo_str) = trimmed.split_once('/')?;
    if hi_str.is_empty()
        || lo_str.is_empty()
        || hi_str.len() > 8
        || lo_str.len() > 8
        || !hi_str.bytes().all(|b| b.is_ascii_hexdigit())
        || !lo_str.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return None;
    }
    let hi = u64::from_str_radix(hi_str, 16).ok()?;
    let lo = u64::from_str_radix(lo_str, 16).ok()?;
    Some((hi << 32) | lo)
}

/// Value-free partition progress checkpoint persisted on worker lease heartbeats.
///
/// Advances strictly after the sink durably flushes the corresponding batch or Parquet file to
/// staging so a restarted or reclaimed partition can resume without duplicating rows.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(
    feature = "serde",
    derive(serde::Serialize, serde::Deserialize),
    serde(deny_unknown_fields)
)]
pub struct PartitionCheckpoint {
    /// Structural cursor position of the last durably flushed batch.
    pub cursor: CheckpointCursor,
    /// Cumulative number of rows durably flushed to staging for this partition.
    pub rows_processed: u64,
    /// Cumulative number of bytes durably flushed to staging for this partition.
    pub bytes_processed: u64,
    /// Ordered references to staged artifacts (Parquet file paths or ClickHouse flush tokens)
    /// written prior to and including this checkpoint.
    #[cfg_attr(feature = "serde", serde(default))]
    pub staged_artifacts: Vec<String>,
}

impl PartitionCheckpoint {
    /// Validate structural invariants on a [`PartitionCheckpoint`].
    ///
    /// # Errors
    /// Returns [`Error::InvalidInput`] if artifact counts or lengths exceed bounds, if an
    /// artifact identifier is empty or contains ASCII control characters, or if a `PgCtid`
    /// cursor has `offset == 0`.
    pub fn validate(&self) -> Result<()> {
        if let CheckpointCursor::PgCtid { offset: 0, .. } = self.cursor {
            return Err(Error::data(
                "PartitionCheckpoint::validate",
                "pg_ctid tuple offset must be >= 1",
            ));
        }
        if let CheckpointCursor::PgWalLsn { lsn: 0 } = self.cursor {
            return Err(Error::data(
                "PartitionCheckpoint::validate",
                "pg_wal_lsn must be > 0",
            ));
        }
        if self.staged_artifacts.len() > MAX_CHECKPOINT_ARTIFACTS {
            return Err(Error::data(
                "PartitionCheckpoint::validate",
                format!(
                    "staged_artifacts count ({}) exceeds maximum ({MAX_CHECKPOINT_ARTIFACTS})",
                    self.staged_artifacts.len()
                ),
            ));
        }
        let mut total_artifact_bytes: usize = 0;
        for artifact in &self.staged_artifacts {
            if artifact.is_empty()
                || artifact.len() > MAX_CHECKPOINT_ARTIFACT_ID_LEN
                || artifact.bytes().any(|b| b < 0x20 || b == 0x7F)
            {
                return Err(Error::data(
                    "PartitionCheckpoint::validate",
                    "staged_artifacts entries must be non-empty, bounded, and free of control characters",
                ));
            }
            if Path::new(artifact)
                .components()
                .any(|component| matches!(component, Component::ParentDir))
            {
                return Err(Error::data(
                    "PartitionCheckpoint::validate",
                    "staged_artifacts entries must not contain parent-directory traversal (`..`)",
                ));
            }
            total_artifact_bytes = total_artifact_bytes.saturating_add(artifact.len());
            if total_artifact_bytes > MAX_CHECKPOINT_TOTAL_ARTIFACT_BYTES {
                return Err(Error::data(
                    "PartitionCheckpoint::validate",
                    format!(
                        "total staged_artifacts bytes ({total_artifact_bytes}) exceeds maximum ({MAX_CHECKPOINT_TOTAL_ARTIFACT_BYTES})"
                    ),
                ));
            }
        }
        Ok(())
    }
}

/// Monotonic snapshot of data-plane progress and buffered sink state for stall detection.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ProgressSnapshot {
    /// Cumulative rows read from the source during this partition attempt.
    pub rows_read: u64,
    /// Cumulative Arrow array bytes read from the source during this partition attempt.
    pub bytes_read: u64,
    /// Cumulative rows durably flushed by the sink during this partition attempt.
    pub rows_flushed: u64,
    /// Cumulative bytes durably flushed by the sink during this partition attempt.
    pub bytes_flushed: u64,
    /// Number of batches handed to the sink that have not yet been durably flushed.
    pub pending_sink_batches: usize,
}

impl ProgressSnapshot {
    /// Returns `true` if any monotonic read or flush counter advanced since `previous`.
    #[must_use]
    pub const fn has_advanced_since(self, previous: Self) -> bool {
        self.rows_read > previous.rows_read
            || self.bytes_read > previous.bytes_read
            || self.rows_flushed > previous.rows_flushed
            || self.bytes_flushed > previous.bytes_flushed
    }
}

#[derive(Debug, Clone)]
struct SequencedFlush {
    rows: u64,
    bytes: u64,
    artifact_id: String,
}

#[derive(Debug, Default)]
struct TrackerState {
    /// Initial checkpoint supplied when starting this partition attempt, if any.
    /// Cleared if [`CheckpointTracker::mark_fallback_reset`] is triggered.
    initial_checkpoint: Option<PartitionCheckpoint>,
    /// Prior staged artifact references captured when a fallback reset clears `initial_checkpoint`
    /// so the sink can clean up orphaned partial files before restarting from row 0.
    fallback_artifacts: Vec<String>,
    /// Pending cursors emitted by the source, in batch emission order. `None` marks a source batch
    /// without an extractable cursor so FIFO alignment with `commit_source_batch_to_sink` never
    /// desynchronizes for subsequent batches.
    source_cursors: VecDeque<Option<CheckpointCursor>>,
    /// Cumulative output row watermark and optional cursor for each batch handed to the sink in
    /// this attempt.
    sink_batches: VecDeque<(u64, Option<CheckpointCursor>)>,
    /// Cumulative output rows handed to the sink so far in this attempt.
    sink_rows_enqueued: u64,
    /// Cumulative output rows forwarded to the sink in the current epoch (including
    /// non-checkpointing sources), reset on fallback.
    sink_rows_forwarded: u64,
    /// Cumulative rows durably flushed by the sink in the current epoch (including out-of-order
    /// sequenced flushes), reset on fallback.
    epoch_rows_flushed: u64,
    /// Monotonic rows read from the source during this attempt (preserved across fallback resets).
    attempt_rows_read: u64,
    /// Monotonic Arrow array bytes read from the source during this attempt (preserved across
    /// fallback resets).
    attempt_bytes_read: u64,
    /// Monotonic rows durably flushed by the sink during this attempt (including out-of-order
    /// sequenced flushes; preserved across fallback resets).
    progress_rows_flushed: u64,
    /// Monotonic bytes durably flushed by the sink during this attempt (including out-of-order
    /// sequenced flushes; preserved across fallback resets).
    progress_bytes_flushed: u64,
    /// Cumulative rows durably flushed by the sink in this attempt.
    attempt_rows_flushed: u64,
    /// Cumulative rows durably flushed across prior + current attempts.
    total_rows_flushed: u64,
    /// Cumulative bytes durably flushed across prior + current attempts.
    total_bytes_flushed: u64,
    /// Ordered staged artifact references across prior + current attempts.
    staged_artifacts: Vec<String>,
    /// Cumulative byte length of `staged_artifacts` for O(1) bound enforcement.
    staged_artifact_bytes: usize,
    /// Next contiguous sequence number expected for out-of-order concurrent sink flushes.
    next_flush_seq: u64,
    /// Completed out-of-order flushes awaiting earlier sequences.
    pending_flushes: BTreeMap<u64, SequencedFlush>,
    /// Latest durably flushed cursor ready to be sent on the next worker heartbeat.
    latest_cursor: Option<CheckpointCursor>,
}

/// Thread-safe per-partition coordinator bridging source batch cursors, sink durable flush
/// boundaries, and worker heartbeat checkpoint publication.
#[derive(Debug)]
pub struct CheckpointTracker {
    state: Mutex<TrackerState>,
    fallback_reset: AtomicBool,
}

impl CheckpointTracker {
    /// Create a new [`CheckpointTracker`] seeded from an optional prior [`PartitionCheckpoint`].
    #[must_use]
    pub fn new(initial: Option<PartitionCheckpoint>) -> Self {
        let state = match initial {
            Some(cp) => {
                let staged_artifact_bytes = cp.staged_artifacts.iter().map(String::len).sum();
                TrackerState {
                    total_rows_flushed: cp.rows_processed,
                    total_bytes_flushed: cp.bytes_processed,
                    staged_artifacts: cp.staged_artifacts.clone(),
                    staged_artifact_bytes,
                    next_flush_seq: u64::try_from(cp.staged_artifacts.len()).unwrap_or(u64::MAX),
                    latest_cursor: Some(cp.cursor),
                    initial_checkpoint: Some(cp),
                    ..TrackerState::default()
                }
            }
            None => TrackerState::default(),
        };
        Self {
            state: Mutex::new(state),
            fallback_reset: AtomicBool::new(false),
        }
    }

    /// Return the initial [`PartitionCheckpoint`] configured for this attempt, or `None` if no
    /// checkpoint was provided or if [`Self::mark_fallback_reset`] cleared it.
    #[must_use]
    pub fn initial_checkpoint(&self) -> Option<PartitionCheckpoint> {
        self.state
            .lock()
            .ok()
            .and_then(|guard| guard.initial_checkpoint.clone())
    }

    /// Return prior staged artifact references captured when [`Self::mark_fallback_reset`] ran.
    #[must_use]
    pub fn fallback_artifacts(&self) -> Vec<String> {
        self.state
            .lock()
            .ok()
            .map(|guard| guard.fallback_artifacts.clone())
            .unwrap_or_default()
    }

    /// Record the structural cursor at the end of a source-emitted batch.
    pub fn record_source_batch_cursor(&self, cursor: CheckpointCursor) {
        self.record_source_batch_cursor_opt(Some(cursor));
    }

    /// Record an optional structural cursor at the end of a source-emitted batch.
    ///
    /// Passing `None` reserves the batch's FIFO position in the source queue so
    /// [`Self::commit_source_batch_to_sink`] remains aligned for subsequent batches even when a
    /// batch has no extractable cursor (for example, all-null key values).
    pub fn record_source_batch_cursor_opt(&self, cursor: Option<CheckpointCursor>) {
        if let Ok(mut guard) = self.state.lock() {
            guard.source_cursors.push_back(cursor);
        }
    }

    /// Record data-plane read progress when a batch arrives from the source.
    pub fn record_source_batch_read(&self, rows: u64, bytes: u64) {
        if let Ok(mut guard) = self.state.lock() {
            guard.attempt_rows_read = guard.attempt_rows_read.saturating_add(rows);
            guard.attempt_bytes_read = guard.attempt_bytes_read.saturating_add(bytes);
        }
    }

    /// Bind the next source batch cursor to a batch of `rows_out` rows forwarded to the sink.
    ///
    /// Always updates forwarded row progress for stall-origin classification even for
    /// non-checkpointing sources that do not emit cursor entries.
    pub fn commit_source_batch_to_sink(&self, rows_out: u64) {
        if let Ok(mut guard) = self.state.lock() {
            guard.sink_rows_forwarded = guard.sink_rows_forwarded.saturating_add(rows_out);
            if let Some(cursor_opt) = guard.source_cursors.pop_front() {
                guard.sink_rows_enqueued = guard.sink_rows_enqueued.saturating_add(rows_out);
                let watermark = guard.sink_rows_enqueued;
                guard.sink_batches.push_back((watermark, cursor_opt));
            }
        }
    }

    /// Record a sequential durable sink flush (for example, a finalized Iceberg Parquet file).
    ///
    /// Advances [`Self::latest_checkpoint`] only up to source batches whose rows are completely
    /// covered by the cumulative flushed row count.
    pub fn record_sink_flush(&self, flushed_rows: u64, flushed_bytes: u64, artifact_id: String) {
        if let Ok(mut guard) = self.state.lock() {
            guard.epoch_rows_flushed = guard.epoch_rows_flushed.saturating_add(flushed_rows);
            guard.progress_rows_flushed = guard.progress_rows_flushed.saturating_add(flushed_rows);
            guard.progress_bytes_flushed =
                guard.progress_bytes_flushed.saturating_add(flushed_bytes);
            apply_contiguous_flush(&mut guard, flushed_rows, flushed_bytes, artifact_id);
        }
    }

    /// Record a sequenced durable sink flush that may complete out of order (for example,
    /// concurrent ClickHouse HTTP `INSERT` flushes).
    ///
    /// Buffers out-of-order completions until all preceding sequence numbers have flushed so
    /// [`Self::latest_checkpoint`] never advances past an un-flushed earlier batch.
    pub fn record_sequenced_sink_flush(
        &self,
        flush_seq: u64,
        flushed_rows: u64,
        flushed_bytes: u64,
        artifact_id: String,
    ) {
        if let Ok(mut guard) = self.state.lock() {
            guard.epoch_rows_flushed = guard.epoch_rows_flushed.saturating_add(flushed_rows);
            guard.progress_rows_flushed = guard.progress_rows_flushed.saturating_add(flushed_rows);
            guard.progress_bytes_flushed =
                guard.progress_bytes_flushed.saturating_add(flushed_bytes);
            guard.pending_flushes.insert(
                flush_seq,
                SequencedFlush {
                    rows: flushed_rows,
                    bytes: flushed_bytes,
                    artifact_id,
                },
            );
            while let Some(next) = {
                let expected = guard.next_flush_seq;
                guard.pending_flushes.remove(&expected)
            } {
                guard.next_flush_seq = guard.next_flush_seq.saturating_add(1);
                apply_contiguous_flush(&mut guard, next.rows, next.bytes, next.artifact_id);
            }
        }
    }

    /// Mark that the source fell back to row 0 (for example after an invalidated PostgreSQL
    /// `ctid` cursor), clearing any prior checkpoint totals and staged artifact references while
    /// retaining prior artifact IDs in [`Self::fallback_artifacts`] for sink cleanup.
    pub fn mark_fallback_reset(&self) {
        self.fallback_reset.store(true, Ordering::SeqCst);
        if let Ok(mut guard) = self.state.lock() {
            let mut prior_artifacts = std::mem::take(&mut guard.fallback_artifacts);
            if let Some(initial) = guard.initial_checkpoint.take() {
                for artifact in initial.staged_artifacts {
                    if !prior_artifacts.contains(&artifact) {
                        prior_artifacts.push(artifact);
                    }
                }
            }
            let attempt_rows_read = guard.attempt_rows_read;
            let attempt_bytes_read = guard.attempt_bytes_read;
            let progress_rows_flushed = guard.progress_rows_flushed;
            let progress_bytes_flushed = guard.progress_bytes_flushed;
            *guard = TrackerState {
                fallback_artifacts: prior_artifacts,
                attempt_rows_read,
                attempt_bytes_read,
                progress_rows_flushed,
                progress_bytes_flushed,
                ..TrackerState::default()
            };
        }
    }

    /// Returns `true` if [`Self::mark_fallback_reset`] was triggered during this attempt.
    #[must_use]
    pub fn was_fallback_reset(&self) -> bool {
        self.fallback_reset.load(Ordering::SeqCst)
    }

    /// Return a lightweight monotonic snapshot of data-plane read/flush progress and buffered sink
    /// batch count for heartbeat stall detection.
    #[must_use]
    pub fn progress_snapshot(&self) -> ProgressSnapshot {
        self.state
            .lock()
            .ok()
            .map(|guard| {
                let pending_sink_batches = if !guard.sink_batches.is_empty() {
                    guard.sink_batches.len()
                } else if guard.sink_rows_forwarded > guard.epoch_rows_flushed {
                    1
                } else {
                    0
                };
                ProgressSnapshot {
                    rows_read: guard.attempt_rows_read,
                    bytes_read: guard.attempt_bytes_read,
                    rows_flushed: guard.progress_rows_flushed,
                    bytes_flushed: guard.progress_bytes_flushed,
                    pending_sink_batches,
                }
            })
            .unwrap_or_default()
    }

    /// Return a snapshot of the latest durably flushed [`PartitionCheckpoint`], if any.
    #[must_use]
    pub fn latest_checkpoint(&self) -> Option<PartitionCheckpoint> {
        self.state.lock().ok().and_then(|guard| {
            guard.latest_cursor.map(|cursor| PartitionCheckpoint {
                cursor,
                rows_processed: guard.total_rows_flushed,
                bytes_processed: guard.total_bytes_flushed,
                staged_artifacts: guard.staged_artifacts.clone(),
            })
        })
    }
}

fn apply_contiguous_flush(
    state: &mut TrackerState,
    flushed_rows: u64,
    flushed_bytes: u64,
    artifact_id: String,
) {
    state.attempt_rows_flushed = state.attempt_rows_flushed.saturating_add(flushed_rows);
    state.total_rows_flushed = state.total_rows_flushed.saturating_add(flushed_rows);
    state.total_bytes_flushed = state.total_bytes_flushed.saturating_add(flushed_bytes);
    if !artifact_id.is_empty()
        && artifact_id.len() <= MAX_CHECKPOINT_ARTIFACT_ID_LEN
        && state.staged_artifacts.len() < MAX_CHECKPOINT_ARTIFACTS
        && state
            .staged_artifact_bytes
            .saturating_add(artifact_id.len())
            <= MAX_CHECKPOINT_TOTAL_ARTIFACT_BYTES
    {
        state.staged_artifact_bytes = state
            .staged_artifact_bytes
            .saturating_add(artifact_id.len());
        state.staged_artifacts.push(artifact_id);
    }

    let mut advanced_cursor = None;
    while let Some(&(batch_watermark, cursor_opt)) = state.sink_batches.front() {
        if batch_watermark <= state.attempt_rows_flushed {
            let _ = state.sink_batches.pop_front();
            if let Some(cursor) = cursor_opt {
                advanced_cursor = Some(cursor);
            }
        } else {
            break;
        }
    }

    if let Some(cursor) = advanced_cursor {
        state.latest_cursor = Some(cursor);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tracker_advances_only_after_sink_flush() {
        let tracker = CheckpointTracker::new(None);
        tracker.record_source_batch_cursor(CheckpointCursor::KeyRangeOffset { offset: 100 });
        tracker.commit_source_batch_to_sink(50);
        tracker.record_source_batch_cursor(CheckpointCursor::KeyRangeOffset { offset: 200 });
        tracker.commit_source_batch_to_sink(50);

        // Before sink flushes, no checkpoint is published.
        assert_eq!(tracker.latest_checkpoint(), None);

        // Partial flush of 40 rows does not cover batch 0 (50 rows).
        tracker.record_sink_flush(40, 400, "part-00000.parquet".to_owned());
        assert_eq!(tracker.latest_checkpoint(), None);

        // Flushing 60 more rows (100 total) covers both batches.
        tracker.record_sink_flush(60, 600, "part-00001.parquet".to_owned());
        let cp = tracker.latest_checkpoint().expect("checkpoint published");
        assert_eq!(cp.cursor, CheckpointCursor::KeyRangeOffset { offset: 200 });
        assert_eq!(cp.rows_processed, 100);
        assert_eq!(cp.bytes_processed, 1000);
        assert_eq!(
            cp.staged_artifacts,
            vec!["part-00000.parquet", "part-00001.parquet"]
        );
    }

    #[test]
    fn tracker_sequenced_flushes_wait_for_contiguous_prefix() {
        let initial = PartitionCheckpoint {
            cursor: CheckpointCursor::KeyRangeOffset { offset: 50 },
            rows_processed: 25,
            bytes_processed: 500,
            staged_artifacts: vec!["tok-0".to_owned()],
        };
        let tracker = CheckpointTracker::new(Some(initial));
        tracker.record_source_batch_cursor(CheckpointCursor::KeyRangeOffset { offset: 100 });
        tracker.commit_source_batch_to_sink(25);
        tracker.record_source_batch_cursor(CheckpointCursor::KeyRangeOffset { offset: 150 });
        tracker.commit_source_batch_to_sink(25);

        // Sequence 2 completes before sequence 1: checkpoint must stay at offset 50.
        tracker.record_sequenced_sink_flush(2, 25, 500, "tok-2".to_owned());
        let cp = tracker.latest_checkpoint().expect("initial checkpoint");
        assert_eq!(cp.cursor, CheckpointCursor::KeyRangeOffset { offset: 50 });
        assert_eq!(cp.rows_processed, 25);

        // Sequence 1 completes: both seq 1 and seq 2 advance contiguously.
        tracker.record_sequenced_sink_flush(1, 25, 500, "tok-1".to_owned());
        let cp = tracker.latest_checkpoint().expect("advanced checkpoint");
        assert_eq!(cp.cursor, CheckpointCursor::KeyRangeOffset { offset: 150 });
        assert_eq!(cp.rows_processed, 75);
        assert_eq!(cp.bytes_processed, 1500);
        assert_eq!(cp.staged_artifacts, vec!["tok-0", "tok-1", "tok-2"]);
    }

    #[test]
    fn tracker_fallback_reset_clears_prior_state() {
        let initial = PartitionCheckpoint {
            cursor: CheckpointCursor::PgCtid {
                block: 12,
                offset: 4,
            },
            rows_processed: 1000,
            bytes_processed: 8192,
            staged_artifacts: vec!["part-00000.parquet".to_owned()],
        };
        let tracker = CheckpointTracker::new(Some(initial));
        assert!(!tracker.was_fallback_reset());
        tracker.mark_fallback_reset();
        assert!(tracker.was_fallback_reset());
        assert_eq!(tracker.latest_checkpoint(), None);
    }

    #[test]
    fn checkpoint_validation_rejects_zero_ctid_offset_and_empty_artifact() {
        let bad_ctid = PartitionCheckpoint {
            cursor: CheckpointCursor::PgCtid {
                block: 0,
                offset: 0,
            },
            rows_processed: 10,
            bytes_processed: 100,
            staged_artifacts: Vec::new(),
        };
        assert!(bad_ctid.validate().is_err());

        let bad_artifact = PartitionCheckpoint {
            cursor: CheckpointCursor::KeyRangeOffset { offset: 10 },
            rows_processed: 10,
            bytes_processed: 100,
            staged_artifacts: vec![String::new()],
        };
        assert!(bad_artifact.validate().is_err());

        let traversal_artifact = PartitionCheckpoint {
            cursor: CheckpointCursor::KeyRangeOffset { offset: 10 },
            rows_processed: 10,
            bytes_processed: 100,
            staged_artifacts: vec!["/tmp/table/../../etc/passwd".to_owned()],
        };
        assert!(traversal_artifact.validate().is_err());

        let oversized_artifacts = PartitionCheckpoint {
            cursor: CheckpointCursor::KeyRangeOffset { offset: 10 },
            rows_processed: 10,
            bytes_processed: 100,
            staged_artifacts: vec!["a".repeat(MAX_CHECKPOINT_ARTIFACT_ID_LEN); 513],
        };
        assert!(oversized_artifacts.validate().is_err());
    }

    #[test]
    fn tracker_preserves_fifo_alignment_when_batch_has_no_cursor() {
        let tracker = CheckpointTracker::new(None);
        // Batch 0 has no extractable cursor (e.g. all-null key values), batch 1 has offset 200.
        tracker.record_source_batch_cursor_opt(None);
        tracker
            .record_source_batch_cursor_opt(Some(CheckpointCursor::KeyRangeOffset { offset: 200 }));

        tracker.commit_source_batch_to_sink(50);
        tracker.commit_source_batch_to_sink(50);

        // Flushing only batch 0 (50 rows) must NOT prematurely publish batch 1's cursor (200).
        tracker.record_sink_flush(50, 500, "part-00000.parquet".to_owned());
        assert_eq!(tracker.latest_checkpoint(), None);

        // Flushing batch 1 (50 more rows, 100 total) publishes offset 200.
        tracker.record_sink_flush(50, 500, "part-00001.parquet".to_owned());
        let cp = tracker.latest_checkpoint().expect("checkpoint published");
        assert_eq!(cp.cursor, CheckpointCursor::KeyRangeOffset { offset: 200 });
        assert_eq!(cp.rows_processed, 100);
    }

    #[test]
    fn tracker_fallback_reset_retains_fallback_artifacts_and_clears_initial() {
        let initial = PartitionCheckpoint {
            cursor: CheckpointCursor::PgCtid {
                block: 5,
                offset: 2,
            },
            rows_processed: 500,
            bytes_processed: 4096,
            staged_artifacts: vec!["part-00000.parquet".to_owned()],
        };
        let tracker = CheckpointTracker::new(Some(initial));
        assert!(tracker.initial_checkpoint().is_some());
        tracker.mark_fallback_reset();
        assert!(tracker.initial_checkpoint().is_none());
        assert_eq!(tracker.fallback_artifacts(), vec!["part-00000.parquet"]);
    }

    #[test]
    fn pg_wal_lsn_cursor_validates_formats_and_tracks_flushes() {
        assert_eq!(format_pg_lsn(0x0000_0000_1A4F_8B20), "0/1A4F8B20");
        assert_eq!(parse_pg_lsn("0/1A4F8B20"), Some(0x0000_0000_1A4F_8B20));
        assert_eq!(parse_pg_lsn("1/000000FF"), Some(0x0000_0001_0000_00FF));
        assert_eq!(parse_pg_lsn("invalid"), None);
        assert_eq!(parse_pg_lsn("0/"), None);
        assert_eq!(parse_pg_lsn("+0/1"), None);
        assert_eq!(parse_pg_lsn("0/+1"), None);
        assert_eq!(parse_pg_lsn("-0/1"), None);

        let zero_lsn = PartitionCheckpoint {
            cursor: CheckpointCursor::PgWalLsn { lsn: 0 },
            rows_processed: 0,
            bytes_processed: 0,
            staged_artifacts: Vec::new(),
        };
        assert!(zero_lsn.validate().is_err());

        let valid_lsn = PartitionCheckpoint {
            cursor: CheckpointCursor::PgWalLsn { lsn: 0x1A4F_8B20 },
            rows_processed: 42,
            bytes_processed: 2048,
            staged_artifacts: vec!["wal-000001.parquet".to_owned()],
        };
        assert!(valid_lsn.validate().is_ok());

        let tracker = CheckpointTracker::new(None);
        tracker.record_source_batch_cursor(CheckpointCursor::PgWalLsn { lsn: 0x100 });
        tracker.commit_source_batch_to_sink(10);
        // Before sink flush, LSN must NOT advance.
        assert_eq!(tracker.latest_checkpoint(), None);
        tracker.record_sink_flush(10, 512, "wal-part-0.parquet".to_owned());
        let cp = tracker
            .latest_checkpoint()
            .expect("wal checkpoint published");
        assert_eq!(cp.cursor, CheckpointCursor::PgWalLsn { lsn: 0x100 });
    }

    #[test]
    fn progress_snapshot_tracks_reads_flushes_pending_batches_and_fallback_monotonicity() {
        let tracker = CheckpointTracker::new(None);
        let initial = tracker.progress_snapshot();
        assert_eq!(initial, ProgressSnapshot::default());
        assert!(!initial.has_advanced_since(initial));

        // Non-checkpointing source read and forward to sink.
        tracker.record_source_batch_read(25, 1024);
        let after_read = tracker.progress_snapshot();
        assert!(after_read.has_advanced_since(initial));
        assert_eq!(after_read.rows_read, 25);
        assert_eq!(after_read.bytes_read, 1024);
        assert_eq!(after_read.pending_sink_batches, 0);

        tracker.commit_source_batch_to_sink(25);
        let after_forward = tracker.progress_snapshot();
        assert_eq!(after_forward.pending_sink_batches, 1);

        // Out-of-order sequenced sink flush still advances flush progress immediately.
        tracker.record_sequenced_sink_flush(1, 25, 512, "art-1".to_owned());
        let after_flush = tracker.progress_snapshot();
        assert!(after_flush.has_advanced_since(after_read));
        assert_eq!(after_flush.rows_flushed, 25);
        assert_eq!(after_flush.bytes_flushed, 512);
        assert_eq!(after_flush.pending_sink_batches, 0);

        // Checkpointed source batches track exact pending batch count.
        tracker.record_source_batch_cursor(CheckpointCursor::KeyRangeOffset { offset: 10 });
        tracker.record_source_batch_cursor(CheckpointCursor::KeyRangeOffset { offset: 20 });
        tracker.commit_source_batch_to_sink(10);
        tracker.commit_source_batch_to_sink(10);
        assert_eq!(tracker.progress_snapshot().pending_sink_batches, 2);

        // Fallback reset preserves monotonic read/flush counters while clearing pending batches.
        tracker.mark_fallback_reset();
        let after_reset = tracker.progress_snapshot();
        assert_eq!(after_reset.rows_read, 25);
        assert_eq!(after_reset.bytes_read, 1024);
        assert_eq!(after_reset.rows_flushed, 25);
        assert_eq!(after_reset.bytes_flushed, 512);
        assert_eq!(after_reset.pending_sink_batches, 0);

        // New batch after fallback reset marks pending sink work accurately.
        tracker.commit_source_batch_to_sink(5);
        assert_eq!(tracker.progress_snapshot().pending_sink_batches, 1);
    }
}
