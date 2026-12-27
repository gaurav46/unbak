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

/// Maximum number of out-of-order sequenced sink flushes buffered in [`CheckpointTracker`]
/// awaiting an earlier contiguous sequence number.
pub const MAX_PENDING_SEQUENCED_FLUSHES: usize = 1_024;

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
    /// Set once a checkpoint metadata cap (artifact count, total artifact bytes, invalid artifact
    /// identifier, or out-of-order flush buffer limit) is hit. Once frozen, `latest_cursor`,
    /// totals, and `staged_artifacts` stop advancing so resume never skips an unrecorded artifact.
    checkpoint_frozen: bool,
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
        if let Ok(mut guard) = self.state.lock()
            && !guard.checkpoint_frozen
        {
            guard.source_cursors.push_back(cursor);
        }
    }

    /// Bind the next source batch cursor to a batch of `rows_out` rows forwarded to the sink.
    ///
    /// If the source did not emit a cursor entry for this batch (for example, a non-checkpointing
    /// source), this is a no-op.
    pub fn commit_source_batch_to_sink(&self, rows_out: u64) {
        if let Ok(mut guard) = self.state.lock()
            && !guard.checkpoint_frozen
            && let Some(cursor_opt) = guard.source_cursors.pop_front()
        {
            guard.sink_rows_enqueued = guard.sink_rows_enqueued.saturating_add(rows_out);
            let watermark = guard.sink_rows_enqueued;
            guard.sink_batches.push_back((watermark, cursor_opt));
        }
    }

    /// Record a sequential durable sink flush (for example, a finalized Iceberg Parquet file).
    ///
    /// Advances [`Self::latest_checkpoint`] only up to source batches whose rows are completely
    /// covered by the cumulative flushed row count. If recording `artifact_id` would exceed
    /// [`MAX_CHECKPOINT_ARTIFACTS`] or [`MAX_CHECKPOINT_TOTAL_ARTIFACT_BYTES`], checkpoint
    /// advancement freezes at the last consistent flush boundary so a future resume never skips
    /// an unrecorded artifact.
    pub fn record_sink_flush(&self, flushed_rows: u64, flushed_bytes: u64, artifact_id: String) {
        if let Ok(mut guard) = self.state.lock() {
            apply_contiguous_flush(&mut guard, flushed_rows, flushed_bytes, artifact_id);
        }
    }

    /// Record a sequenced durable sink flush that may complete out of order (for example,
    /// concurrent ClickHouse HTTP `INSERT` flushes).
    ///
    /// Buffers out-of-order completions up to [`MAX_PENDING_SEQUENCED_FLUSHES`] until all
    /// preceding sequence numbers have flushed so [`Self::latest_checkpoint`] never advances past
    /// an un-flushed earlier batch. Stale sequences below `next_flush_seq` are ignored. If the
    /// out-of-order buffer limit is exceeded, checkpoint advancement freezes at the last
    /// contiguous flush boundary and pending buffers are cleared to keep memory bounded.
    pub fn record_sequenced_sink_flush(
        &self,
        flush_seq: u64,
        flushed_rows: u64,
        flushed_bytes: u64,
        artifact_id: String,
    ) {
        if let Ok(mut guard) = self.state.lock() {
            if guard.checkpoint_frozen || flush_seq < guard.next_flush_seq {
                return;
            }
            if flush_seq == guard.next_flush_seq {
                guard.next_flush_seq = guard.next_flush_seq.saturating_add(1);
                apply_contiguous_flush(&mut guard, flushed_rows, flushed_bytes, artifact_id);
                while !guard.checkpoint_frozen {
                    let expected = guard.next_flush_seq;
                    let Some(next) = guard.pending_flushes.remove(&expected) else {
                        break;
                    };
                    guard.next_flush_seq = guard.next_flush_seq.saturating_add(1);
                    apply_contiguous_flush(&mut guard, next.rows, next.bytes, next.artifact_id);
                }
            } else {
                if !guard.pending_flushes.contains_key(&flush_seq)
                    && guard.pending_flushes.len() >= MAX_PENDING_SEQUENCED_FLUSHES
                {
                    freeze_checkpoint(&mut guard, "pending_sequenced_flushes_cap_exceeded");
                    return;
                }
                guard.pending_flushes.insert(
                    flush_seq,
                    SequencedFlush {
                        rows: flushed_rows,
                        bytes: flushed_bytes,
                        artifact_id,
                    },
                );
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
            *guard = TrackerState {
                fallback_artifacts: prior_artifacts,
                ..TrackerState::default()
            };
        }
    }

    /// Returns `true` if [`Self::mark_fallback_reset`] was triggered during this attempt.
    #[must_use]
    pub fn was_fallback_reset(&self) -> bool {
        self.fallback_reset.load(Ordering::SeqCst)
    }

    /// Returns `true` if checkpoint advancement was frozen because a metadata or out-of-order
    /// flush cap was reached.
    #[must_use]
    pub fn is_checkpoint_frozen(&self) -> bool {
        self.state
            .lock()
            .ok()
            .is_some_and(|guard| guard.checkpoint_frozen)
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

fn freeze_checkpoint(state: &mut TrackerState, reason: &'static str) {
    if !state.checkpoint_frozen {
        state.checkpoint_frozen = true;
        state.source_cursors.clear();
        state.sink_batches.clear();
        state.pending_flushes.clear();
        tracing::warn!(
            reason,
            staged_artifacts = state.staged_artifacts.len(),
            staged_artifact_bytes = state.staged_artifact_bytes,
            "checkpoint advancement frozen at last consistent flush boundary"
        );
    }
}

fn is_valid_artifact_id(artifact: &str) -> bool {
    artifact.len() <= MAX_CHECKPOINT_ARTIFACT_ID_LEN
        && !artifact.bytes().any(|b| b < 0x20 || b == 0x7F)
        && !Path::new(artifact)
            .components()
            .any(|component| matches!(component, Component::ParentDir))
}

fn apply_contiguous_flush(
    state: &mut TrackerState,
    flushed_rows: u64,
    flushed_bytes: u64,
    artifact_id: String,
) {
    if state.checkpoint_frozen {
        return;
    }

    if !artifact_id.is_empty() {
        if !is_valid_artifact_id(&artifact_id) {
            freeze_checkpoint(state, "invalid_artifact_id");
            return;
        }
        if state.staged_artifacts.len() >= MAX_CHECKPOINT_ARTIFACTS {
            freeze_checkpoint(state, "staged_artifacts_count_cap_exceeded");
            return;
        }
        let next_total_bytes = state
            .staged_artifact_bytes
            .saturating_add(artifact_id.len());
        if next_total_bytes > MAX_CHECKPOINT_TOTAL_ARTIFACT_BYTES {
            freeze_checkpoint(state, "staged_artifacts_bytes_cap_exceeded");
            return;
        }
        state.staged_artifact_bytes = next_total_bytes;
        state.staged_artifacts.push(artifact_id);
    }

    state.attempt_rows_flushed = state.attempt_rows_flushed.saturating_add(flushed_rows);
    state.total_rows_flushed = state.total_rows_flushed.saturating_add(flushed_rows);
    state.total_bytes_flushed = state.total_bytes_flushed.saturating_add(flushed_bytes);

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
    fn tracker_freezes_cursor_when_artifact_count_cap_exceeded() {
        let initial = PartitionCheckpoint {
            cursor: CheckpointCursor::KeyRangeOffset { offset: 100 },
            rows_processed: 100,
            bytes_processed: 1000,
            staged_artifacts: (0..MAX_CHECKPOINT_ARTIFACTS - 1)
                .map(|i| format!("a{i}"))
                .collect(),
        };
        let tracker = CheckpointTracker::new(Some(initial));

        // 4_096th artifact fits within the cap and advances the cursor.
        tracker.record_source_batch_cursor(CheckpointCursor::KeyRangeOffset { offset: 200 });
        tracker.commit_source_batch_to_sink(50);
        tracker.record_sink_flush(50, 500, "last-fit".to_owned());
        assert!(!tracker.is_checkpoint_frozen());
        let cp = tracker.latest_checkpoint().expect("checkpoint at cap");
        assert_eq!(cp.cursor, CheckpointCursor::KeyRangeOffset { offset: 200 });
        assert_eq!(cp.rows_processed, 150);
        assert_eq!(cp.bytes_processed, 1500);
        assert_eq!(cp.staged_artifacts.len(), MAX_CHECKPOINT_ARTIFACTS);

        // 4_097th artifact exceeds the cap: freeze instead of advancing cursor without artifact.
        tracker.record_source_batch_cursor(CheckpointCursor::KeyRangeOffset { offset: 300 });
        tracker.commit_source_batch_to_sink(50);
        tracker.record_sink_flush(50, 500, "overflow-artifact".to_owned());
        assert!(tracker.is_checkpoint_frozen());
        let frozen_cp = tracker.latest_checkpoint().expect("frozen checkpoint");
        assert_eq!(frozen_cp, cp);
        assert!(frozen_cp.validate().is_ok());

        // Subsequent flushes remain frozen.
        tracker.record_source_batch_cursor(CheckpointCursor::KeyRangeOffset { offset: 400 });
        tracker.commit_source_batch_to_sink(50);
        tracker.record_sink_flush(50, 500, "after-freeze".to_owned());
        assert_eq!(tracker.latest_checkpoint(), Some(cp));
    }

    #[test]
    fn tracker_freezes_cursor_when_artifact_bytes_cap_exceeded() {
        // 512 artifacts * 1024 bytes = 512 KiB (exact cap).
        let initial = PartitionCheckpoint {
            cursor: CheckpointCursor::KeyRangeOffset { offset: 500 },
            rows_processed: 500,
            bytes_processed: 5000,
            staged_artifacts: vec!["x".repeat(MAX_CHECKPOINT_ARTIFACT_ID_LEN); 512],
        };
        let tracker = CheckpointTracker::new(Some(initial.clone()));
        assert!(!tracker.is_checkpoint_frozen());

        tracker.record_source_batch_cursor(CheckpointCursor::KeyRangeOffset { offset: 600 });
        tracker.commit_source_batch_to_sink(100);
        tracker.record_sink_flush(100, 1000, "y".to_owned());

        assert!(tracker.is_checkpoint_frozen());
        assert_eq!(tracker.latest_checkpoint(), Some(initial));
    }

    #[test]
    fn tracker_bounds_pending_sequenced_flushes_and_ignores_stale_sequences() {
        let initial = PartitionCheckpoint {
            cursor: CheckpointCursor::KeyRangeOffset { offset: 50 },
            rows_processed: 25,
            bytes_processed: 500,
            staged_artifacts: vec!["tok-0".to_owned()],
        };
        let tracker = CheckpointTracker::new(Some(initial.clone()));

        // Stale sequence (< next_flush_seq == 1) is ignored without buffering.
        tracker.record_sequenced_sink_flush(0, 10, 100, "stale".to_owned());
        assert!(!tracker.is_checkpoint_frozen());
        assert_eq!(tracker.latest_checkpoint(), Some(initial.clone()));

        // Buffer up to MAX_PENDING_SEQUENCED_FLUSHES out-of-order entries (skipping seq 1).
        for offset in 0..MAX_PENDING_SEQUENCED_FLUSHES {
            let seq = 2 + u64::try_from(offset).expect("fits u64");
            tracker.record_sequenced_sink_flush(seq, 1, 10, format!("tok-{seq}"));
        }
        assert!(!tracker.is_checkpoint_frozen());
        assert_eq!(tracker.latest_checkpoint(), Some(initial.clone()));

        // One more out-of-order entry exceeds MAX_PENDING_SEQUENCED_FLUSHES and freezes tracker.
        let overflow_seq = 2 + u64::try_from(MAX_PENDING_SEQUENCED_FLUSHES).expect("fits u64");
        tracker.record_sequenced_sink_flush(overflow_seq, 1, 10, "tok-overflow".to_owned());
        assert!(tracker.is_checkpoint_frozen());
        assert_eq!(
            tracker.state.lock().expect("lock").pending_flushes.len(),
            0,
            "pending_flushes must be cleared once frozen"
        );

        // Even if seq 1 arrives later, checkpoint stays frozen at the last consistent state.
        tracker.record_sequenced_sink_flush(1, 25, 500, "tok-1".to_owned());
        assert_eq!(tracker.latest_checkpoint(), Some(initial));
    }
}
