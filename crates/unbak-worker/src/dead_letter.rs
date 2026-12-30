//! Governed object-store dead-letter capture with AES-256-GCM envelope encryption.
//!
//! When a pipeline opts into [`DeadLetterMode::QuarantineContinue`], malformed rows that trigger
//! non-retryable data errors are isolated at row granularity, encoded to Parquet alongside
//! sanitized error metadata columns, envelope-encrypted via [`unbak_keys::EnvelopeCipher`]
//! when a workspace KEK provider is configured, and written to the configured object-store prefix.

use std::collections::BTreeMap;
use std::path::{Component, PathBuf};
use std::sync::{Arc, Mutex};

use arrow_array::{ArrayRef, RecordBatch, StringArray};
use arrow_schema::{DataType, Field, Schema};
use arrow_select::concat::concat_batches;
use parquet::arrow::ArrowWriter;
use parquet::basic::Compression;
use parquet::file::properties::WriterProperties;
use unbak_core::{DeadLetterArtifact, Error, SecretBytes, sanitize_sql_error};
use unbak_keys::{EnvelopeCipher, KekProvider, WrappedSecret};
use unbak_server::models::{
    DEFAULT_MAX_REJECTED_ROWS_PER_PARTITION, DeadLetterMode, DeadLetterPolicy,
};
use unbak_server::store::sanitize_rejection_reasons;

use crate::error::{DeadLetterThresholdExceeded, FailureOrigin, Result, WorkerError};

/// Purpose tag bound into AES-256-GCM AAD for dead-letter envelopes.
pub const DEAD_LETTER_ENVELOPE_PURPOSE: &str = "dead-letter";

/// Storage backend abstraction for writing dead-letter artifact payloads to object storage.
pub trait DeadLetterStore: Send + Sync {
    /// Persist `payload` at `uri`.
    ///
    /// # Errors
    /// Returns [`WorkerError`] if the URI is invalid or the underlying storage write fails.
    fn write_object(&self, uri: &str, payload: &[u8]) -> Result<()>;
}

/// Local filesystem [`DeadLetterStore`] supporting `file:///...` URIs with path-traversal checks.
#[derive(Debug, Default, Clone)]
pub struct LocalFileDeadLetterStore;

impl DeadLetterStore for LocalFileDeadLetterStore {
    fn write_object(&self, uri: &str, payload: &[u8]) -> Result<()> {
        let Some(path_str) = uri.strip_prefix("file://") else {
            return Err(WorkerError::InvalidConfig(
                "LocalFileDeadLetterStore only supports file:/// URIs".to_owned(),
            ));
        };
        if !path_str.starts_with('/') {
            return Err(WorkerError::InvalidConfig(
                "file:// dead-letter URI must be an absolute path".to_owned(),
            ));
        }
        let path = PathBuf::from(path_str);
        if path.components().any(|c| matches!(c, Component::ParentDir)) {
            return Err(WorkerError::InvalidConfig(
                "dead-letter artifact path must not contain '..' segments".to_owned(),
            ));
        }
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|err| {
                WorkerError::stage(
                    FailureOrigin::Worker,
                    Error::transient("dead_letter_io", format!("failed to create dir: {err}")),
                )
            })?;
        }
        std::fs::write(&path, payload).map_err(|err| {
            WorkerError::stage(
                FailureOrigin::Worker,
                Error::transient("dead_letter_io", format!("failed to write artifact: {err}")),
            )
        })
    }
}

/// In-memory [`DeadLetterStore`] useful for tests and simulated object-store (`s3://`, `gs://`,
/// `az://`) targets.
#[derive(Debug, Default, Clone)]
pub struct InMemoryDeadLetterStore {
    objects: Arc<Mutex<BTreeMap<String, Vec<u8>>>>,
}

impl InMemoryDeadLetterStore {
    /// Construct an empty in-memory dead-letter store.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Retrieve a written artifact payload by exact URI.
    #[must_use]
    pub fn get(&self, uri: &str) -> Option<Vec<u8>> {
        self.objects
            .lock()
            .ok()
            .and_then(|guard| guard.get(uri).cloned())
    }

    /// Return all written object URIs in sorted order.
    #[must_use]
    pub fn uris(&self) -> Vec<String> {
        self.objects
            .lock()
            .ok()
            .map(|guard| guard.keys().cloned().collect())
            .unwrap_or_default()
    }
}

impl DeadLetterStore for InMemoryDeadLetterStore {
    fn write_object(&self, uri: &str, payload: &[u8]) -> Result<()> {
        let mut guard = self.objects.lock().map_err(|_| {
            WorkerError::stage(
                FailureOrigin::Worker,
                Error::bug("in-memory dead-letter store lock poisoned"),
            )
        })?;
        guard.insert(uri.to_owned(), payload.to_vec());
        Ok(())
    }
}

/// Runtime context controlling dead-letter capture for a single partition execution.
#[derive(Clone)]
pub struct DeadLetterContext {
    /// Snapshotted dead-letter policy for this partition.
    pub policy: DeadLetterPolicy,
    /// Target object-store backend used to persist dead-letter artifacts.
    pub store: Arc<dyn DeadLetterStore>,
    /// Optional workspace KEK provider used for AES-256-GCM envelope encryption.
    pub kek_provider: Option<Arc<dyn KekProvider>>,
    /// Deterministic partition identifier included in artifact filenames and metadata columns.
    pub partition_id: String,
}

impl std::fmt::Debug for DeadLetterContext {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DeadLetterContext")
            .field("mode", &self.policy.mode)
            .field(
                "max_rejected_rows_per_partition",
                &self.policy.max_rejected_rows_per_partition,
            )
            .field("uri_prefix", &self.policy.uri_prefix)
            .field("encryption_key_id", &self.policy.encryption_key_id)
            .field(
                "encryption_key_version",
                &self.policy.encryption_key_version,
            )
            .field("has_kek_provider", &self.kek_provider.is_some())
            .field("partition_id", &self.partition_id)
            .finish_non_exhaustive()
    }
}

impl DeadLetterContext {
    /// Returns `true` when `quarantine_continue` mode is active.
    #[must_use]
    pub fn is_quarantine_continue(&self) -> bool {
        self.policy.mode == DeadLetterMode::QuarantineContinue
    }

    /// Effective per-partition rejected-row limit.
    #[must_use]
    pub fn max_rejected_rows(&self) -> u64 {
        self.policy
            .max_rejected_rows_per_partition
            .unwrap_or(DEFAULT_MAX_REJECTED_ROWS_PER_PARTITION)
    }
}

/// Value-free summary returned after flushing a partition's dead-letter accumulator.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DeadLetterSummary {
    /// Total rejected rows quarantined in this partition.
    pub rows_rejected: u64,
    /// Sanitized value-free rejection reason counts.
    pub rejection_reasons: BTreeMap<String, u64>,
    /// Value-free dead-letter artifact references written to object storage.
    pub artifacts: Vec<DeadLetterArtifact>,
}

/// Sanitize a raw transform or sink error into a short, value-free reason category suitable for
/// control-plane manifests, compliance reports, and UI breakdowns.
#[must_use]
pub fn sanitize_rejection_reason(stage: &str, raw_error: &str) -> String {
    let scrubbed = sanitize_sql_error(raw_error);
    let trimmed = scrubbed.trim();
    let label = if trimmed.is_empty() {
        "malformed record"
    } else {
        trimmed
    };
    let max_body = 96;
    let body: String = label.chars().take(max_body).collect();
    format!("{stage}: {body}")
}

/// Per-partition accumulator that buffers rejected single-row Arrow batches, enforces the
/// per-partition rejection limit, encodes to Parquet, applies optional AES-256-GCM envelope
/// encryption, and writes to object storage.
pub struct DeadLetterAccumulator {
    ctx: DeadLetterContext,
    rows_rejected: u64,
    rejection_reasons: BTreeMap<String, u64>,
    buffered_batches: Vec<RecordBatch>,
}

impl DeadLetterAccumulator {
    /// Create a new accumulator for a partition execution.
    #[must_use]
    pub fn new(ctx: DeadLetterContext) -> Self {
        Self {
            ctx,
            rows_rejected: 0,
            rejection_reasons: BTreeMap::new(),
            buffered_batches: Vec::new(),
        }
    }

    /// Record a rejected single-row (or multi-row) batch with a sanitized reason category.
    ///
    /// If recording this row causes `rows_rejected` to exceed `max_rejected_rows_per_partition`,
    /// the accumulator flushes a partial dead-letter artifact for operator triage and returns
    /// [`WorkerError::DeadLetterThresholdExceeded`].
    ///
    /// # Errors
    /// Returns [`WorkerError::DeadLetterThresholdExceeded`] when the configured per-partition limit
    /// is exceeded, or a [`WorkerError`] if encoding or encryption fails.
    pub fn record_rejected_batch(
        &mut self,
        handle: &tokio::runtime::Handle,
        row_batch: &RecordBatch,
        stage: &str,
        raw_error: &str,
    ) -> Result<()> {
        let count = u64::try_from(row_batch.num_rows()).unwrap_or(0);
        if count == 0 {
            return Ok(());
        }
        let reason = sanitize_rejection_reason(stage, raw_error);
        let annotated = annotate_rejected_batch(row_batch, stage, &reason, &self.ctx.partition_id)?;
        self.buffered_batches.push(annotated);
        self.rows_rejected = self.rows_rejected.saturating_add(count);
        let entry = self.rejection_reasons.entry(reason).or_insert(0);
        *entry = entry.saturating_add(count);

        let limit = self.ctx.max_rejected_rows();
        if self.rows_rejected > limit {
            let partial_artifacts = self.flush_artifacts(handle).unwrap_or_default();
            return Err(WorkerError::DeadLetterThresholdExceeded(Box::new(
                DeadLetterThresholdExceeded {
                    partition_id: self.ctx.partition_id.clone(),
                    rows_rejected: self.rows_rejected,
                    max_rejected_rows: limit,
                    rejection_reasons: sanitize_rejection_reasons(&self.rejection_reasons),
                    dead_letter_artifacts: partial_artifacts,
                },
            )));
        }

        Ok(())
    }

    /// Flush all buffered rejected rows (if any) to object storage and return value-free metadata.
    ///
    /// # Errors
    /// Returns [`WorkerError`] if Parquet encoding, envelope encryption, or object-store upload
    /// fails.
    pub fn finish(mut self, handle: &tokio::runtime::Handle) -> Result<DeadLetterSummary> {
        let artifacts = self.flush_artifacts(handle)?;
        Ok(DeadLetterSummary {
            rows_rejected: self.rows_rejected,
            rejection_reasons: sanitize_rejection_reasons(&self.rejection_reasons),
            artifacts,
        })
    }

    fn flush_artifacts(
        &mut self,
        handle: &tokio::runtime::Handle,
    ) -> Result<Vec<DeadLetterArtifact>> {
        if self.buffered_batches.is_empty() {
            return Ok(Vec::new());
        }

        let Some(prefix) = self.ctx.policy.uri_prefix.as_deref() else {
            return Err(WorkerError::InvalidConfig(
                "dead_letter_policy.uri_prefix is required in quarantine_continue mode".to_owned(),
            ));
        };

        let schema = self.buffered_batches[0].schema();
        let combined = concat_batches(&schema, &self.buffered_batches).map_err(|err| {
            WorkerError::stage(
                FailureOrigin::Worker,
                Error::bug(format!("failed to concatenate dead-letter batches: {err}")),
            )
        })?;
        self.buffered_batches.clear();

        let row_count = u64::try_from(combined.num_rows()).unwrap_or(0);
        let parquet_bytes = encode_batch_to_parquet(&combined)?;

        let should_encrypt =
            self.ctx.policy.encryption_key_id.is_some() || self.ctx.kek_provider.is_some();
        let (payload, filename_suffix, key_id, key_version) = if should_encrypt {
            let Some(kek_provider) = self.ctx.kek_provider.clone() else {
                return Err(WorkerError::InvalidConfig(
                    "dead-letter encryption_key_id configured but worker has no KEK provider"
                        .to_owned(),
                ));
            };
            let encryptor = EnvelopeCipher::new(kek_provider);
            let secret_id = self
                .ctx
                .policy
                .encryption_key_id
                .clone()
                .unwrap_or_else(|| format!("dlq-{}", self.ctx.partition_id));
            let wrapped = handle
                .block_on(encryptor.wrap_secret(
                    &secret_id,
                    DEAD_LETTER_ENVELOPE_PURPOSE,
                    &parquet_bytes,
                ))
                .map_err(|err| {
                    WorkerError::stage(
                        FailureOrigin::Policy,
                        Error::data(
                            "dead_letter_encrypt",
                            format!("envelope encrypt failed: {err}"),
                        ),
                    )
                })?;
            let encoded_envelope = serde_json::to_vec(&wrapped).map_err(|err| {
                WorkerError::stage(
                    FailureOrigin::Worker,
                    Error::bug(format!("failed to serialize dead-letter envelope: {err}")),
                )
            })?;
            let reported_key_id = self
                .ctx
                .policy
                .encryption_key_id
                .clone()
                .or(Some(wrapped.kek_id));
            let reported_key_version = self
                .ctx
                .policy
                .encryption_key_version
                .or(Some(wrapped.version));
            (
                encoded_envelope,
                "dlq.parquet.enc",
                reported_key_id,
                reported_key_version,
            )
        } else {
            (parquet_bytes, "dlq.parquet", None, None)
        };

        let normalized_prefix = if prefix.ends_with('/') {
            prefix.to_owned()
        } else {
            format!("{prefix}/")
        };
        let safe_part_id: String = self
            .ctx
            .partition_id
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
            .take(64)
            .collect();
        let part_slug = if safe_part_id.is_empty() {
            "partition".to_owned()
        } else {
            safe_part_id
        };
        let artifact_uri = format!("{normalized_prefix}{part_slug}-{filename_suffix}");
        let byte_size = u64::try_from(payload.len()).unwrap_or(u64::MAX);

        self.ctx.store.write_object(&artifact_uri, &payload)?;

        Ok(vec![DeadLetterArtifact {
            uri: artifact_uri,
            row_count,
            byte_size,
            key_id,
            key_version,
        }])
    }
}

/// Decrypt an AES-256-GCM envelope-encrypted dead-letter artifact payload back into raw Parquet bytes.
///
/// # Errors
/// Returns [`WorkerError`] if the payload is not a valid [`WrappedSecret`] or decryption fails.
pub async fn decrypt_dead_letter_artifact(
    kek_provider: Arc<dyn KekProvider>,
    envelope_bytes: &[u8],
) -> Result<SecretBytes> {
    let wrapped: WrappedSecret = serde_json::from_slice(envelope_bytes).map_err(|err| {
        WorkerError::stage(
            FailureOrigin::Policy,
            Error::data(
                "dead_letter_decrypt",
                format!("invalid dead-letter envelope JSON: {err}"),
            ),
        )
    })?;
    let encryptor = EnvelopeCipher::new(kek_provider);
    encryptor.unwrap_secret(&wrapped).await.map_err(|err| {
        WorkerError::stage(
            FailureOrigin::Policy,
            Error::data(
                "dead_letter_decrypt",
                format!("failed to decrypt dead-letter envelope: {err}"),
            ),
        )
    })
}

fn annotate_rejected_batch(
    batch: &RecordBatch,
    stage: &str,
    reason: &str,
    partition_id: &str,
) -> Result<RecordBatch> {
    let num_rows = batch.num_rows();
    let mut fields: Vec<Arc<Field>> = batch.schema().fields().iter().cloned().collect();
    fields.push(Arc::new(Field::new(
        "_unbak_error_stage",
        DataType::Utf8,
        false,
    )));
    fields.push(Arc::new(Field::new(
        "_unbak_error_reason",
        DataType::Utf8,
        false,
    )));
    fields.push(Arc::new(Field::new(
        "_unbak_partition_id",
        DataType::Utf8,
        false,
    )));
    let schema = Arc::new(Schema::new(fields));

    let mut columns: Vec<ArrayRef> = batch.columns().to_vec();
    columns.push(Arc::new(StringArray::from(vec![stage; num_rows])));
    columns.push(Arc::new(StringArray::from(vec![reason; num_rows])));
    columns.push(Arc::new(StringArray::from(vec![partition_id; num_rows])));

    RecordBatch::try_new(schema, columns).map_err(|err| {
        WorkerError::stage(
            FailureOrigin::Worker,
            Error::bug(format!("failed to annotate dead-letter batch: {err}")),
        )
    })
}

fn encode_batch_to_parquet(batch: &RecordBatch) -> Result<Vec<u8>> {
    let props = WriterProperties::builder()
        .set_compression(Compression::ZSTD(Default::default()))
        .build();
    let mut buf = Vec::new();
    let mut writer =
        ArrowWriter::try_new(&mut buf, batch.schema(), Some(props)).map_err(|err| {
            WorkerError::stage(
                FailureOrigin::Worker,
                Error::bug(format!(
                    "failed to initialize dead-letter Parquet writer: {err}"
                )),
            )
        })?;
    writer.write(batch).map_err(|err| {
        WorkerError::stage(
            FailureOrigin::Worker,
            Error::bug(format!("failed to write dead-letter Parquet batch: {err}")),
        )
    })?;
    writer.close().map_err(|err| {
        WorkerError::stage(
            FailureOrigin::Worker,
            Error::bug(format!(
                "failed to finalize dead-letter Parquet file: {err}"
            )),
        )
    })?;
    Ok(buf)
}
