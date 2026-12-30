//! Governed object-store dead-letter capture with mandatory AES-256-GCM envelope encryption.
//!
//! When a pipeline opts into [`DeadLetterMode::QuarantineContinue`], malformed rows that trigger
//! non-retryable data errors are isolated at row granularity, projected strictly to the policy's
//! explicit `allowed_columns` allowlist (ADR 0006 deny-by-default), annotated with closed-set
//! value-free error reason codes, encoded to Parquet under [`ByteBudget`] accounting,
//! envelope-encrypted via [`unbak_keys::EnvelopeCipher`] (ADR 0008, failing closed with no
//! plaintext fallback), and written to the configured object-store prefix.

use std::collections::{BTreeMap, BTreeSet};
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};

use arrow_array::{ArrayRef, RecordBatch, StringArray};
use arrow_schema::{DataType, Field, Schema};
use arrow_select::concat::concat_batches;
use parquet::arrow::ArrowWriter;
use parquet::basic::Compression;
use parquet::file::properties::WriterProperties;
use tokio_util::sync::CancellationToken;
use unbak_core::{BudgetPermit, ByteBudget, Error, SecretBytes};
use unbak_keys::{EnvelopeCipher, KekProvider, WrappedSecret};
use unbak_policy::{ClassificationLabel, ColumnRule, CompiledTablePlan};
use unbak_server::models::{
    DEFAULT_MAX_REJECTED_ROWS_PER_PARTITION, DeadLetterArtifact, DeadLetterMode, DeadLetterPolicy,
};
use unbak_server::store::sanitize_rejection_reasons;
use unbak_types::TypeError;
use zeroize::Zeroizing;

use crate::error::{DeadLetterThresholdExceeded, FailureOrigin, Result, WorkerError};
use crate::local_path::parse_normalized_local_path;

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

/// Confined local filesystem [`DeadLetterStore`] supporting `file:///...` URIs strictly inside an
/// explicit operator-configured `allowed_root` directory.
///
/// Enforces canonical root confinement, rejects symlinks on every path component, creates
/// intermediate directories with `0o700` permissions (Unix), and writes files atomically with
/// `O_CREAT | O_EXCL` (`create_new(true)`) and `0o600` permissions (Unix).
#[derive(Debug, Clone)]
pub struct LocalFileDeadLetterStore {
    allowed_root: PathBuf,
}

impl LocalFileDeadLetterStore {
    /// Construct a [`LocalFileDeadLetterStore`] confined to `allowed_root`.
    #[must_use]
    pub fn new(allowed_root: PathBuf) -> Self {
        Self { allowed_root }
    }

    /// Return the configured confinement root directory.
    #[must_use]
    pub fn allowed_root(&self) -> &Path {
        &self.allowed_root
    }
}

impl DeadLetterStore for LocalFileDeadLetterStore {
    fn write_object(&self, uri: &str, payload: &[u8]) -> Result<()> {
        if !uri
            .as_bytes()
            .get(..7)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case(b"file://"))
        {
            return Err(WorkerError::InvalidConfig(
                "LocalFileDeadLetterStore only supports file:/// URIs".to_owned(),
            ));
        }

        let normalized = parse_normalized_local_path(uri).map_err(|_| {
            WorkerError::InvalidConfig(
                "invalid or unsafe file:// dead-letter artifact URI".to_owned(),
            )
        })?;
        if !normalized.is_absolute() {
            return Err(WorkerError::InvalidConfig(
                "file:// dead-letter URI must be an absolute path".to_owned(),
            ));
        }

        let canonical_root = std::fs::canonicalize(&self.allowed_root).map_err(|_| {
            WorkerError::InvalidConfig(
                "configured dead-letter root directory is unavailable".to_owned(),
            )
        })?;
        let root_meta = std::fs::symlink_metadata(&canonical_root).map_err(|_| {
            WorkerError::InvalidConfig(
                "configured dead-letter root directory is unavailable".to_owned(),
            )
        })?;
        if !root_meta.is_dir() || root_meta.file_type().is_symlink() {
            return Err(WorkerError::InvalidConfig(
                "configured dead-letter root must be a real directory".to_owned(),
            ));
        }

        let relative = normalized.strip_prefix(&canonical_root).map_err(|_| {
            WorkerError::InvalidConfig(
                "dead-letter artifact path escapes configured allowed directory".to_owned(),
            )
        })?;
        let Some(file_name) = relative.file_name() else {
            return Err(WorkerError::InvalidConfig(
                "dead-letter artifact URI must include a filename".to_owned(),
            ));
        };
        let parent_rel = relative.parent().unwrap_or_else(|| Path::new(""));

        let mut current = canonical_root.clone();
        for comp in parent_rel.components() {
            match comp {
                Component::Normal(seg) => {
                    current.push(seg);
                    match std::fs::symlink_metadata(&current) {
                        Ok(meta) => {
                            if meta.file_type().is_symlink() {
                                return Err(WorkerError::InvalidConfig(
                                    "dead-letter artifact path must not traverse symlinks"
                                        .to_owned(),
                                ));
                            }
                            if !meta.is_dir() {
                                return Err(WorkerError::InvalidConfig(
                                    "dead-letter parent path component is not a directory"
                                        .to_owned(),
                                ));
                            }
                        }
                        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                            create_restricted_dir(&current)?;
                        }
                        Err(err) => {
                            return Err(WorkerError::stage(
                                FailureOrigin::Worker,
                                Error::transient(
                                    "dead_letter_io",
                                    format!("failed to inspect dead-letter dir: {err}"),
                                ),
                            ));
                        }
                    }
                }
                Component::CurDir => {}
                Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                    return Err(WorkerError::InvalidConfig(
                        "dead-letter artifact path contains forbidden component".to_owned(),
                    ));
                }
            }
        }

        let canonical_parent = std::fs::canonicalize(&current).map_err(|err| {
            WorkerError::stage(
                FailureOrigin::Worker,
                Error::transient(
                    "dead_letter_io",
                    format!("failed to canonicalize dead-letter dir: {err}"),
                ),
            )
        })?;
        if !canonical_parent.starts_with(&canonical_root) {
            return Err(WorkerError::InvalidConfig(
                "dead-letter artifact parent escaped configured allowed directory".to_owned(),
            ));
        }

        let target = canonical_parent.join(file_name);
        if let Ok(meta) = std::fs::symlink_metadata(&target) {
            if meta.file_type().is_symlink() {
                return Err(WorkerError::InvalidConfig(
                    "dead-letter artifact target must not be a symlink".to_owned(),
                ));
            }
            return Err(WorkerError::stage(
                FailureOrigin::Worker,
                Error::data(
                    "dead_letter_io",
                    "dead-letter artifact already exists (refusing overwrite)",
                ),
            ));
        }

        write_restricted_new_file(&target, payload)
    }
}

fn create_restricted_dir(path: &Path) -> Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(path).map_err(|err| {
        WorkerError::stage(
            FailureOrigin::Worker,
            Error::transient("dead_letter_io", format!("failed to create dir: {err}")),
        )
    })
}

fn write_restricted_new_file(path: &Path, payload: &[u8]) -> Result<()> {
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts.open(path).map_err(|err| {
        WorkerError::stage(
            FailureOrigin::Worker,
            Error::transient(
                "dead_letter_io",
                format!("failed to create artifact: {err}"),
            ),
        )
    })?;
    file.write_all(payload).map_err(|err| {
        WorkerError::stage(
            FailureOrigin::Worker,
            Error::transient("dead_letter_io", format!("failed to write artifact: {err}")),
        )
    })?;
    file.flush().map_err(|err| {
        WorkerError::stage(
            FailureOrigin::Worker,
            Error::transient("dead_letter_io", format!("failed to flush artifact: {err}")),
        )
    })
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
    /// Workspace KEK provider required for AES-256-GCM envelope encryption (ADR 0008).
    pub kek_provider: Option<Arc<dyn KekProvider>>,
    /// Parent run identifier included in artifact URIs and AAD secret IDs so reruns starting at
    /// `attempt-1` never collide across runs.
    pub run_id: String,
    /// Deterministic partition identifier included in artifact filenames and metadata columns.
    pub partition_id: String,
    /// 1-based partition execution attempt number included in artifact filenames so retries
    /// never overwrite prior attempts.
    pub attempt: u32,
    /// Optional set of policy-excluded column names (e.g. `drop`, `secret`, `phi.direct`)
    /// subtracted from `policy.allowed_columns` as defense-in-depth (ADR 0006).
    pub excluded_columns: BTreeSet<String>,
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
            .field("allowed_columns_count", &self.policy.allowed_columns.len())
            .field("excluded_columns_count", &self.excluded_columns.len())
            .field("has_kek_provider", &self.kek_provider.is_some())
            .field("run_id", &self.run_id)
            .field("partition_id", &self.partition_id)
            .field("attempt", &self.attempt)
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

    /// Normalized 1-based attempt number.
    #[must_use]
    pub fn normalized_attempt(&self) -> u32 {
        self.attempt.max(1)
    }

    /// Populate [`Self::excluded_columns`] from a compiled table policy when
    /// `self.policy.allowed_columns` is non-empty (ADR 0006 defense-in-depth).
    #[must_use]
    pub fn with_compiled_policy(mut self, plan: &CompiledTablePlan) -> Self {
        if !self.policy.allowed_columns.is_empty() {
            self.excluded_columns
                .extend(excluded_columns_from_compiled_policy(
                    plan,
                    &self.policy.allowed_columns,
                ));
        }
        self
    }
}

/// Derive policy-excluded column names from a [`CompiledTablePlan`] when `allowed_columns` is
/// non-empty (ADR 0006 defense-in-depth).
///
/// Any column that is:
/// - listed in `plan.hidden_columns` (helper columns dropped after transformation),
/// - marked with [`ColumnRule::Drop`] or classified as [`ClassificationLabel::Secret`],
///   [`ClassificationLabel::PhiDirect`], or [`ClassificationLabel::FreeTextPossiblePhi`], or
/// - requested in `allowed_columns` without being an emitted column in `plan.output_columns`
///   (such as dropped or unapproved source columns)
///
/// is returned in the excluded set so it can never be written to a dead-letter artifact.
#[must_use]
pub fn excluded_columns_from_compiled_policy(
    plan: &CompiledTablePlan,
    allowed_columns: &[String],
) -> BTreeSet<String> {
    if allowed_columns.is_empty() {
        return BTreeSet::new();
    }

    let mut excluded = BTreeSet::new();
    for hidden in &plan.hidden_columns {
        let lower = hidden.trim().to_ascii_lowercase();
        if !lower.is_empty() {
            excluded.insert(lower);
        }
    }

    let mut emitted_names = BTreeSet::new();
    for col in &plan.output_columns {
        let src_lower = col.name.trim().to_ascii_lowercase();
        let out_lower = col.output_name.trim().to_ascii_lowercase();
        emitted_names.insert(src_lower.clone());
        emitted_names.insert(out_lower.clone());

        let is_sensitive = matches!(
            col.classification,
            ClassificationLabel::Secret
                | ClassificationLabel::PhiDirect
                | ClassificationLabel::FreeTextPossiblePhi
        );
        if is_sensitive || matches!(col.rule, ColumnRule::Drop) {
            excluded.insert(src_lower);
            excluded.insert(out_lower);
        }
    }

    for allowed in allowed_columns {
        let lower = allowed.trim().to_ascii_lowercase();
        if !lower.is_empty() && !emitted_names.contains(&lower) {
            excluded.insert(lower);
        }
    }

    excluded
}

/// Construct a validated [`DeadLetterContext`] for a leased [`unbak_server::models::RunPartition`].
///
/// Returns `Ok(None)` when `part.dead_letter_policy` is absent or set to
/// [`DeadLetterMode::FailPartition`]. Fails closed if `quarantine_continue` is requested without
/// required encryption settings, a worker [`KekProvider`], or an explicit storage backend /
/// confined local directory. When `compiled_policy` is provided and `allowed_columns` is
/// non-empty, [`DeadLetterContext::excluded_columns`] is populated from the compiled policy.
///
/// # Errors
/// Returns [`WorkerError::InvalidConfig`] when required dead-letter encryption or storage
/// configuration is missing.
pub fn build_dead_letter_context_for_partition(
    part: &unbak_server::models::RunPartition,
    kek_provider: Option<Arc<dyn KekProvider>>,
    allowed_dead_letter_dir: Option<&Path>,
    store_override: Option<Arc<dyn DeadLetterStore>>,
    compiled_policy: Option<&CompiledTablePlan>,
) -> Result<Option<DeadLetterContext>> {
    let Some(policy) = part.dead_letter_policy.clone() else {
        return Ok(None);
    };
    if policy.mode != DeadLetterMode::QuarantineContinue {
        return Ok(None);
    }
    let Some(prefix) = policy.uri_prefix.as_deref() else {
        return Err(WorkerError::InvalidConfig(
            "dead_letter_policy.uri_prefix is required in quarantine_continue mode".to_owned(),
        ));
    };
    if policy.encryption_key_id.is_none() {
        return Err(WorkerError::InvalidConfig(
            "dead_letter_policy.encryption_key_id is required in quarantine_continue mode (ADR 0008)"
                .to_owned(),
        ));
    }
    if kek_provider.is_none() {
        return Err(WorkerError::InvalidConfig(
            "worker KEK provider is required in quarantine_continue mode (ADR 0008)".to_owned(),
        ));
    }

    let store: Arc<dyn DeadLetterStore> = if let Some(s) = store_override {
        s
    } else if prefix
        .as_bytes()
        .get(..7)
        .is_some_and(|p| p.eq_ignore_ascii_case(b"file://"))
    {
        let Some(root) = allowed_dead_letter_dir else {
            return Err(WorkerError::InvalidConfig(
                "file:// dead-letter destination requires an explicit allowed_dead_letter_dir"
                    .to_owned(),
            ));
        };
        Arc::new(LocalFileDeadLetterStore::new(root.to_path_buf()))
    } else {
        return Err(WorkerError::InvalidConfig(
            "object-store dead-letter backend is not configured for remote dead_letter_policy.uri_prefix"
                .to_owned(),
        ));
    };

    let excluded_columns = match compiled_policy {
        Some(plan) if !policy.allowed_columns.is_empty() => {
            excluded_columns_from_compiled_policy(plan, &policy.allowed_columns)
        }
        _ => BTreeSet::new(),
    };

    Ok(Some(DeadLetterContext {
        policy,
        store,
        kek_provider,
        run_id: part.run_id.to_string(),
        partition_id: part.partition_id.clone(),
        attempt: part.attempts.max(1),
        excluded_columns,
    }))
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

/// Classify a core transform or sink [`Error`] into a closed, value-free structured reason code
/// (`<stage>:<code_slug>`).
///
/// Never inspects free-form error messages or `Error::detail` strings, mathematically preventing
/// unquoted SSNs, emails, MRNs, dates, or JSON values from leaking into control-plane metadata.
#[must_use]
pub fn classify_rejection_reason(stage: &str, err: &Error) -> String {
    let safe_stage = normalize_stage_slug(stage);
    let code: &str = match err {
        Error::InvalidInput { .. } => "invalid_input",
        Error::EmptyProjection { .. } => "empty_projection",
        Error::UnknownColumn { .. } => "unknown_column",
        Error::DuplicatePartition { .. } => "duplicate_partition",
        Error::BudgetExceeded { .. } => "budget_exceeded",
        Error::KeyNotFound { .. } => "key_not_found",
        Error::Type(type_err) => match type_err {
            TypeError::Unsupported { .. } => "unsupported_type",
            TypeError::InvalidNativeType { .. } => "invalid_native_type",
            TypeError::InvalidDecimal { .. } => "invalid_decimal",
            _ => "invalid_type",
        },
        Error::Arrow { kind, .. } => normalize_arrow_kind(kind),
        _ => "data_error",
    };
    format!("{safe_stage}:{code}")
}

fn normalize_stage_slug(stage: &str) -> String {
    let slug: String = stage
        .trim()
        .to_ascii_lowercase()
        .chars()
        .map(|c| {
            if c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '_' | '-') {
                c
            } else {
                '_'
            }
        })
        .take(32)
        .collect();
    let trimmed = slug.trim_matches('_');
    if trimmed.is_empty() {
        "transform".to_owned()
    } else {
        trimmed.to_owned()
    }
}

fn normalize_arrow_kind(kind: &'static str) -> &'static str {
    match kind {
        "cast" | "cast_error" => "arrow_cast",
        "compute" | "compute_error" => "arrow_compute",
        "schema" | "schema_error" => "arrow_schema",
        "invalid_argument" | "invalid_argument_error" => "arrow_invalid_argument",
        "arithmetic_overflow" => "arrow_overflow",
        "divide_by_zero" => "arrow_divide_by_zero",
        "parse" | "parse_error" => "arrow_parse",
        _ => "arrow_data_error",
    }
}

/// Per-partition accumulator that projects rejected rows to the policy-governed column allowlist,
/// accounts for all buffered/encoded memory via [`ByteBudget`], enforces the per-partition
/// rejection limit, encodes to Parquet, applies mandatory AES-256-GCM envelope encryption, and
/// writes chunked retry-safe artifacts to object storage.
pub struct DeadLetterAccumulator {
    ctx: DeadLetterContext,
    budget: ByteBudget,
    cancel: CancellationToken,
    flush_threshold_bytes: usize,
    rows_rejected: u64,
    rejection_reasons: BTreeMap<String, u64>,
    buffered_batches: Vec<RecordBatch>,
    buffered_permits: Vec<BudgetPermit>,
    buffered_bytes: usize,
    flushed_artifacts: Vec<DeadLetterArtifact>,
    next_chunk_index: u32,
}

impl DeadLetterAccumulator {
    /// Create a new accumulator for a partition execution.
    ///
    /// Fails closed immediately if `uri_prefix`, `encryption_key_id`, or `kek_provider` is
    /// missing (ADR 0008 — plaintext dead-letter writes are forbidden).
    ///
    /// # Errors
    /// Returns [`WorkerError::InvalidConfig`] when required destination or encryption settings
    /// are missing.
    pub fn new(
        ctx: DeadLetterContext,
        budget: ByteBudget,
        cancel: CancellationToken,
    ) -> Result<Self> {
        if ctx.policy.uri_prefix.is_none() {
            return Err(WorkerError::InvalidConfig(
                "dead_letter_policy.uri_prefix is required in quarantine_continue mode".to_owned(),
            ));
        }
        if ctx.policy.encryption_key_id.is_none() {
            return Err(WorkerError::InvalidConfig(
                "dead_letter_policy.encryption_key_id is required in quarantine_continue mode (ADR 0008)"
                    .to_owned(),
            ));
        }
        if ctx.kek_provider.is_none() {
            return Err(WorkerError::InvalidConfig(
                "worker KEK provider is required in quarantine_continue mode (ADR 0008)".to_owned(),
            ));
        }

        let flush_threshold_bytes = (budget.capacity() / 4).clamp(16 * 1024, 4 * 1024 * 1024);
        Ok(Self {
            ctx,
            budget,
            cancel,
            flush_threshold_bytes,
            rows_rejected: 0,
            rejection_reasons: BTreeMap::new(),
            buffered_batches: Vec::new(),
            buffered_permits: Vec::new(),
            buffered_bytes: 0,
            flushed_artifacts: Vec::new(),
            next_chunk_index: 0,
        })
    }

    /// Record a rejected single-row (or multi-row) batch with a closed-set value-free reason code.
    ///
    /// Projects `row_batch` strictly to `policy.allowed_columns` minus `ctx.excluded_columns`
    /// before buffering (ADR 0006 deny-by-default), reserves buffer memory from [`ByteBudget`],
    /// and flushes in bounded chunks so peak memory stays within budget.
    ///
    /// If recording this row causes `rows_rejected` to exceed `max_rejected_rows_per_partition`,
    /// the accumulator flushes buffered rows and returns
    /// [`WorkerError::DeadLetterThresholdExceeded`] (or propagates any flush/encryption error).
    ///
    /// # Errors
    /// Returns [`WorkerError::DeadLetterThresholdExceeded`] when the configured per-partition limit
    /// is exceeded, or a [`WorkerError`] if budgeting, encoding, encryption, or upload fails.
    pub fn record_rejected_batch(
        &mut self,
        handle: &tokio::runtime::Handle,
        row_batch: &RecordBatch,
        stage: &str,
        err: &Error,
    ) -> Result<()> {
        if self.cancel.is_cancelled() {
            return Err(WorkerError::Core(Error::Cancelled));
        }
        let count = u64::try_from(row_batch.num_rows()).unwrap_or(0);
        if count == 0 {
            return Ok(());
        }

        let reason = classify_rejection_reason(stage, err);
        let projected = project_allowed_columns(
            row_batch,
            &self.ctx.policy.allowed_columns,
            &self.ctx.excluded_columns,
        )?;
        let annotated =
            annotate_rejected_batch(&projected, stage, &reason, &self.ctx.partition_id)?;
        let batch_bytes = annotated.get_array_memory_size().max(1);

        let permit = match self.budget.try_acquire(batch_bytes) {
            Ok(Some(p)) => p,
            Ok(None) => {
                if !self.buffered_batches.is_empty() {
                    self.flush_chunk(handle)?;
                }
                match self.budget.try_acquire(batch_bytes) {
                    Ok(Some(p)) => p,
                    Ok(None) => {
                        return Err(WorkerError::Core(Error::BudgetExceeded {
                            requested: batch_bytes,
                            capacity: self.budget.capacity(),
                        }));
                    }
                    Err(budget_err) => return Err(WorkerError::Core(budget_err)),
                }
            }
            Err(budget_err) => return Err(WorkerError::Core(budget_err)),
        };

        self.buffered_batches.push(annotated);
        self.buffered_permits.push(permit);
        self.buffered_bytes = self.buffered_bytes.saturating_add(batch_bytes);
        self.rows_rejected = self.rows_rejected.saturating_add(count);
        let entry = self.rejection_reasons.entry(reason).or_insert(0);
        *entry = entry.saturating_add(count);

        let limit = self.ctx.max_rejected_rows();
        if self.rows_rejected > limit {
            self.flush_chunk(handle)?;
            return Err(WorkerError::DeadLetterThresholdExceeded(Box::new(
                DeadLetterThresholdExceeded {
                    partition_id: self.ctx.partition_id.clone(),
                    rows_rejected: self.rows_rejected,
                    max_rejected_rows: limit,
                    rejection_reasons: sanitize_rejection_reasons(&self.rejection_reasons),
                    dead_letter_artifacts: std::mem::take(&mut self.flushed_artifacts),
                },
            )));
        }

        if self.buffered_bytes >= self.flush_threshold_bytes {
            self.flush_chunk(handle)?;
        }

        Ok(())
    }

    /// Flush all remaining buffered rejected rows (if any) to object storage and return value-free
    /// metadata.
    ///
    /// # Errors
    /// Returns [`WorkerError`] if Parquet encoding, envelope encryption, or object-store upload
    /// fails.
    pub fn finish(mut self, handle: &tokio::runtime::Handle) -> Result<DeadLetterSummary> {
        self.flush_chunk(handle)?;
        Ok(DeadLetterSummary {
            rows_rejected: self.rows_rejected,
            rejection_reasons: sanitize_rejection_reasons(&self.rejection_reasons),
            artifacts: self.flushed_artifacts,
        })
    }

    fn acquire_transient_permit(&self, bytes: usize) -> Result<BudgetPermit> {
        let req = bytes.max(1);
        match self.budget.try_acquire(req) {
            Ok(Some(p)) => Ok(p),
            Ok(None) => Err(WorkerError::Core(Error::BudgetExceeded {
                requested: req,
                capacity: self.budget.capacity(),
            })),
            Err(err) => Err(WorkerError::Core(err)),
        }
    }

    fn flush_chunk(&mut self, handle: &tokio::runtime::Handle) -> Result<()> {
        if self.buffered_batches.is_empty() {
            return Ok(());
        }

        let Some(prefix) = self.ctx.policy.uri_prefix.as_deref() else {
            return Err(WorkerError::InvalidConfig(
                "dead_letter_policy.uri_prefix is required in quarantine_continue mode".to_owned(),
            ));
        };
        let Some(expected_kek_id) = self.ctx.policy.encryption_key_id.as_deref() else {
            return Err(WorkerError::InvalidConfig(
                "dead_letter_policy.encryption_key_id is required in quarantine_continue mode (ADR 0008)"
                    .to_owned(),
            ));
        };
        let Some(kek_provider) = self.ctx.kek_provider.clone() else {
            return Err(WorkerError::InvalidConfig(
                "worker KEK provider is required in quarantine_continue mode (ADR 0008)".to_owned(),
            ));
        };

        let schema = self.buffered_batches[0].schema();
        let combined = concat_batches(&schema, &self.buffered_batches).map_err(|err| {
            WorkerError::stage(
                FailureOrigin::Worker,
                Error::bug(format!("failed to concatenate dead-letter batches: {err}")),
            )
        })?;
        // Release per-row buffered batches and permits before encoding to Parquet.
        self.buffered_batches.clear();
        self.buffered_permits.clear();
        self.buffered_bytes = 0;

        let combined_permit =
            self.acquire_transient_permit(combined.get_array_memory_size().max(1))?;
        let row_count = u64::try_from(combined.num_rows()).unwrap_or(0);
        let parquet_bytes = Zeroizing::new(encode_batch_to_parquet(&combined)?);
        drop(combined);
        drop(combined_permit);

        let parquet_permit = self.acquire_transient_permit(parquet_bytes.len().max(1))?;

        let safe_run_id = sanitize_uri_slug(&self.ctx.run_id, "run");
        let safe_part_id = sanitize_uri_slug(&self.ctx.partition_id, "partition");
        let attempt = self.ctx.normalized_attempt();
        let chunk_idx = self.next_chunk_index;
        self.next_chunk_index = self.next_chunk_index.saturating_add(1);

        let secret_id =
            format!("dlq:{safe_run_id}:{safe_part_id}:attempt-{attempt}:chunk-{chunk_idx:04}");
        let encryptor = EnvelopeCipher::new(kek_provider);
        let wrap_result = handle.block_on(encryptor.wrap_secret(
            &secret_id,
            DEAD_LETTER_ENVELOPE_PURPOSE,
            &parquet_bytes,
        ));
        drop(parquet_bytes);
        drop(parquet_permit);
        let wrapped = wrap_result.map_err(|err| {
            WorkerError::stage(
                FailureOrigin::Policy,
                Error::data(
                    "dead_letter_encrypt",
                    format!("envelope encrypt failed: {err}"),
                ),
            )
        })?;

        if wrapped.kek_id != expected_kek_id {
            return Err(WorkerError::InvalidConfig(
                "worker active KEK id does not match dead_letter_policy.encryption_key_id (ADR 0008)"
                    .to_owned(),
            ));
        }

        let encoded_envelope = serde_json::to_vec(&wrapped).map_err(|err| {
            WorkerError::stage(
                FailureOrigin::Worker,
                Error::bug(format!("failed to serialize dead-letter envelope: {err}")),
            )
        })?;
        let envelope_permit = self.acquire_transient_permit(encoded_envelope.len().max(1))?;

        let reported_key_id = Some(wrapped.kek_id);
        let reported_key_version = self.ctx.policy.encryption_key_version;

        let normalized_prefix = if prefix.ends_with('/') {
            prefix.to_owned()
        } else {
            format!("{prefix}/")
        };
        let artifact_uri = format!(
            "{normalized_prefix}{safe_run_id}/{safe_part_id}-attempt-{attempt}-chunk-{chunk_idx:04}.dlq.parquet.enc"
        );
        let byte_size = u64::try_from(encoded_envelope.len()).unwrap_or(u64::MAX);

        self.ctx
            .store
            .write_object(&artifact_uri, &encoded_envelope)?;
        drop(encoded_envelope);
        drop(envelope_permit);

        self.flushed_artifacts.push(DeadLetterArtifact {
            uri: artifact_uri,
            row_count,
            byte_size,
            key_id: reported_key_id,
            key_version: reported_key_version,
        });
        Ok(())
    }
}

fn sanitize_uri_slug(value: &str, fallback: &str) -> String {
    let safe: String = value
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
        .take(64)
        .collect();
    if safe.is_empty() {
        fallback.to_owned()
    } else {
        safe
    }
}

/// Project `batch` strictly to `allowed_columns` minus `excluded_columns` (ADR 0006 deny-by-default).
///
/// When `allowed_columns` is empty (or no columns survive exclusion), returns an empty-schema
/// [`RecordBatch`] preserving `batch.num_rows()` so dead-letter artifacts contain only value-free
/// error metadata columns and zero source columns.
fn project_allowed_columns(
    batch: &RecordBatch,
    allowed_columns: &[String],
    excluded_columns: &BTreeSet<String>,
) -> Result<RecordBatch> {
    let excluded_lower: BTreeSet<String> = excluded_columns
        .iter()
        .map(|c| c.trim().to_ascii_lowercase())
        .collect();
    let allowed_lower: BTreeSet<String> = allowed_columns
        .iter()
        .map(|c| c.trim().to_ascii_lowercase())
        .filter(|c| !c.is_empty() && !c.starts_with("_unbak_") && !excluded_lower.contains(c))
        .collect();

    if allowed_lower.is_empty() {
        return RecordBatch::try_new_with_options(
            Arc::new(Schema::empty()),
            Vec::new(),
            &arrow_array::RecordBatchOptions::new().with_row_count(Some(batch.num_rows())),
        )
        .map_err(|err| {
            WorkerError::stage(
                FailureOrigin::Worker,
                Error::bug(format!("failed to create metadata-only DLQ batch: {err}")),
            )
        });
    }

    let mut indices: Vec<usize> = Vec::new();
    for (idx, field) in batch.schema().fields().iter().enumerate() {
        let name_lower = field.name().to_ascii_lowercase();
        if allowed_lower.contains(&name_lower) {
            indices.push(idx);
        }
    }

    if indices.is_empty() {
        return RecordBatch::try_new_with_options(
            Arc::new(Schema::empty()),
            Vec::new(),
            &arrow_array::RecordBatchOptions::new().with_row_count(Some(batch.num_rows())),
        )
        .map_err(|err| {
            WorkerError::stage(
                FailureOrigin::Worker,
                Error::bug(format!("failed to create metadata-only DLQ batch: {err}")),
            )
        });
    }

    batch.project(&indices).map_err(|err| {
        WorkerError::stage(
            FailureOrigin::Worker,
            Error::bug(format!("failed to project DLQ allowlisted columns: {err}")),
        )
    })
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

    let safe_stage = normalize_stage_slug(stage);
    let mut columns: Vec<ArrayRef> = batch.columns().to_vec();
    columns.push(Arc::new(StringArray::from(vec![
        safe_stage.as_str();
        num_rows
    ])));
    columns.push(Arc::new(StringArray::from(vec![reason; num_rows])));
    columns.push(Arc::new(StringArray::from(vec![partition_id; num_rows])));

    RecordBatch::try_new(schema, columns).map_err(|err| {
        WorkerError::stage(
            FailureOrigin::Worker,
            Error::bug(format!("failed to annotate rejected batch: {err}")),
        )
    })
}

fn encode_batch_to_parquet(batch: &RecordBatch) -> Result<Vec<u8>> {
    let mut buf = Vec::new();
    let props = WriterProperties::builder()
        .set_compression(Compression::ZSTD(Default::default()))
        .build();
    let mut writer =
        ArrowWriter::try_new(&mut buf, batch.schema(), Some(props)).map_err(|err| {
            WorkerError::stage(
                FailureOrigin::Worker,
                Error::bug(format!("failed to initialize Parquet writer: {err}")),
            )
        })?;
    writer.write(batch).map_err(|err| {
        WorkerError::stage(
            FailureOrigin::Worker,
            Error::bug(format!("failed to write Parquet batch: {err}")),
        )
    })?;
    writer.close().map_err(|err| {
        WorkerError::stage(
            FailureOrigin::Worker,
            Error::bug(format!("failed to close Parquet writer: {err}")),
        )
    })?;
    Ok(buf)
}
