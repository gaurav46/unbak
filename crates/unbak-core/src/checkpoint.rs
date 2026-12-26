//! Value-free partition checkpoint contracts and sink-flush checkpoint coordination.
//!
//! Checkpoints persist strictly structural cursor positions (`key_range_offset` or `pg_ctid`),
//! row/byte counters, and staged artifact identifiers so interrupted or reclaimed partitions can
//! resume mid-partition without duplicating rows or storing any raw row values / PII.

use std::collections::{BTreeMap, VecDeque};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};

use crate::error::{Error, Result};

/// Maximum number of staged artifact references permitted in a single [`PartitionCheckpoint`].
pub const MAX_CHECKPOINT_ARTIFACTS: usize = 100_000;

/// Maximum length in bytes of a single staged artifact identifier in a [`PartitionCheckpoint`].
pub const MAX_CHECKPOINT_ARTIFACT_ID_LEN: usize = 1024;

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
    /// Pending cursors emitted by the source, in batch emission order.
    source_cursors: VecDeque<CheckpointCursor>,
    /// Cumulative output row watermark and cursor for each batch handed to the sink in this
    /// attempt.
    sink_batches: VecDeque<(u64, CheckpointCursor)>,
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
    /// Next contiguous sequence number expected for out-of-order concurrent sink flushes.
    next_flush_seq: u64,
    /// Completed out-of-order flushes awaiting earlier sequences.
    pending_flushes: BTreeMap<u64, SequencedFlush>,
    /// Latest durably flushed checkpoint ready to be sent on the next worker heartbeat.
    latest_flushed: Option<PartitionCheckpoint>,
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
            Some(cp) => TrackerState {
                total_rows_flushed: cp.rows_processed,
                total_bytes_flushed: cp.bytes_processed,
                staged_artifacts: cp.staged_artifacts.clone(),
                next_flush_seq: u64::try_from(cp.staged_artifacts.len()).unwrap_or(u64::MAX),
                latest_flushed: Some(cp),
                ..TrackerState::default()
            },
            None => TrackerState::default(),
        };
        Self {
            state: Mutex::new(state),
            fallback_reset: AtomicBool::new(false),
        }
    }

    /// Record the structural cursor at the end of a source-emitted batch.
    pub fn record_source_batch_cursor(&self, cursor: CheckpointCursor) {
        if let Ok(mut guard) = self.state.lock() {
            guard.source_cursors.push_back(cursor);
        }
    }

    /// Bind the next source batch cursor to a batch of `rows_out` rows forwarded to the sink.
    ///
    /// If the source did not emit a cursor for this batch (for example, a non-checkpointing
    /// source), this is a no-op.
    pub fn commit_source_batch_to_sink(&self, rows_out: u64) {
        if let Ok(mut guard) = self.state.lock()
            && let Some(cursor) = guard.source_cursors.pop_front()
        {
            guard.sink_rows_enqueued = guard.sink_rows_enqueued.saturating_add(rows_out);
            let watermark = guard.sink_rows_enqueued;
            guard.sink_batches.push_back((watermark, cursor));
        }
    }

    /// Record a sequential durable sink flush (for example, a finalized Iceberg Parquet file).
    ///
    /// Advances [`Self::latest_checkpoint`] only up to source batches whose rows are completely
    /// covered by the cumulative flushed row count.
    pub fn record_sink_flush(&self, flushed_rows: u64, flushed_bytes: u64, artifact_id: String) {
        if let Ok(mut guard) = self.state.lock() {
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
    /// `ctid` cursor), clearing any prior checkpoint totals and staged artifact references.
    pub fn mark_fallback_reset(&self) {
        self.fallback_reset.store(true, Ordering::SeqCst);
        if let Ok(mut guard) = self.state.lock() {
            *guard = TrackerState::default();
        }
    }

    /// Returns `true` if [`Self::mark_fallback_reset`] was triggered during this attempt.
    #[must_use]
    pub fn was_fallback_reset(&self) -> bool {
        self.fallback_reset.load(Ordering::SeqCst)
    }

    /// Return a snapshot of the latest durably flushed [`PartitionCheckpoint`], if any.
    #[must_use]
    pub fn latest_checkpoint(&self) -> Option<PartitionCheckpoint> {
        self.state
            .lock()
            .ok()
            .and_then(|guard| guard.latest_flushed.clone())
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
    if !artifact_id.is_empty() {
        state.staged_artifacts.push(artifact_id);
    }

    let mut advanced_cursor = None;
    while let Some(&(batch_watermark, cursor)) = state.sink_batches.front() {
        if batch_watermark <= state.attempt_rows_flushed {
            let _ = state.sink_batches.pop_front();
            advanced_cursor = Some(cursor);
        } else {
            break;
        }
    }

    if let Some(cursor) = advanced_cursor {
        state.latest_flushed = Some(PartitionCheckpoint {
            cursor,
            rows_processed: state.total_rows_flushed,
            bytes_processed: state.total_bytes_flushed,
            staged_artifacts: state.staged_artifacts.clone(),
        });
    } else if let Some(existing) = state.latest_flushed.as_mut() {
        existing.rows_processed = state.total_rows_flushed;
        existing.bytes_processed = state.total_bytes_flushed;
        existing.staged_artifacts = state.staged_artifacts.clone();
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
    }
}
