//! ClickHouse [`Sink`] implementation with atomic stage-and-swap commits, least-privilege
//! insert/commit credentials, [`unbak_core::ByteBudget`]-bounded Native encoding, and
//! deterministic deduplication tokens.

use std::collections::{BTreeSet, HashMap};
use std::sync::RwLock;
use std::time::Duration;

use async_trait::async_trait;
use futures::StreamExt;
use reqwest::header::{CONTENT_TYPE, HeaderName, HeaderValue};
use reqwest::redirect::Policy;
use reqwest::{Client, StatusCode, Url};
use unbak_core::{
    BudgetPermit, CommitInfo, Ctx, Error, MAX_BUDGET_CAPACITY, Partition, PartitionId,
    PartitionWrite, Result, RunId, SendableBatchStream, Sensitive, Sink, StageHandle, TableId,
    TargetSchema, TypeMapper, WriteMode, Zeroizing,
};

use crate::native::PreparedNativeBlock;
use crate::type_mapper::{
    ClickHouseTypeMapper, build_create_table_ddl, build_stage_table_ddl, quote_ident,
    sanitize_run_id_segment, validate_ident,
};

/// Default per-batch encoded payload budget cap (64 MiB).
pub const DEFAULT_BATCH_BUDGET_BYTES: usize = 64 * 1024 * 1024;

/// Default target coalesced HTTP insert payload size (16 MiB).
///
/// Sized so default [`ClickHouseConfig`] + default `WorkerRunner` (`64 MiB` `ByteBudget`,
/// `channel_capacity = 8`, `4 MiB` batches) satisfies
/// `target_insert_bytes + (channel_capacity + 1) * max_batch_bytes <= worker_byte_budget`
/// (`16 MiB + 9 * 4 MiB = 52 MiB <= 64 MiB`) without deadlocking.
pub const DEFAULT_TARGET_INSERT_BYTES: usize = 16 * 1024 * 1024;

/// Default HTTP request timeout for ClickHouse operations (60 seconds).
pub const DEFAULT_REQUEST_TIMEOUT: Duration = Duration::from_secs(60);

/// Default `non_replicated_deduplication_window` attached to standalone `MergeTree` stage tables
/// so retried batches with the same `insert_deduplication_token` are ignored idempotently.
pub const DEFAULT_DEDUP_WINDOW: u64 = 1000;

/// Maximum bytes drained from a 2xx response body to preserve HTTP/1.1 keep-alive reuse without
/// unbounded allocation.
const MAX_SUCCESS_DRAIN_BYTES: usize = 4096;

static HEADER_CH_USER: HeaderName = HeaderName::from_static("x-clickhouse-user");
static HEADER_CH_KEY: HeaderName = HeaderName::from_static("x-clickhouse-key");
static HEADER_CH_EXCEPTION_CODE: HeaderName =
    HeaderName::from_static("x-clickhouse-exception-code");

/// Username and redacted, zeroizing password pair for ClickHouse HTTP authentication.
///
/// Credentials are sent via `X-ClickHouse-User` and `X-ClickHouse-Key` request headers (never in
/// URL query parameters), and passwords are wrapped in [`Sensitive`]`<`[`Zeroizing`]`<String>>`
/// so they are redacted in logs/debug output and zeroized on drop.
#[derive(Debug)]
pub struct ClickHouseCredentials {
    /// ClickHouse account name.
    pub username: String,
    /// ClickHouse account password (redacted in `Debug` / `Display` and zeroized on drop).
    pub password: Sensitive<Zeroizing<String>>,
}

impl ClickHouseCredentials {
    /// Construct a new [`ClickHouseCredentials`] pair.
    pub fn new(username: impl Into<String>, password: impl Into<String>) -> Self {
        Self {
            username: username.into(),
            password: Sensitive::new(Zeroizing::new(password.into())),
        }
    }
}

/// Configuration for [`ClickHouseSink`].
///
/// Supports separate least-privilege credentials for data insertion (`insert_credentials`, used
/// by [`Sink::write`]) and DDL/swap operations (`commit_credentials`, used by [`Sink::prepare`],
/// [`Sink::commit`], and [`Sink::abort`]).
#[derive(Debug)]
pub struct ClickHouseConfig {
    /// ClickHouse HTTP(S) base URL (for example `"http://127.0.0.1:8123"`). Must not embed
    /// username or password userinfo.
    pub endpoint: String,
    /// Target ClickHouse database name.
    pub database: String,
    /// Optional least-privilege credentials used for `INSERT` calls during [`Sink::write`].
    pub insert_credentials: Option<ClickHouseCredentials>,
    /// Optional coordinator credentials used for `CREATE`/`EXCHANGE`/`DROP` DDL during
    /// [`Sink::prepare`], [`Sink::commit`], and [`Sink::abort`]. Falls back to
    /// `insert_credentials` when `None`.
    pub commit_credentials: Option<ClickHouseCredentials>,
    /// Maximum encoded Native block size in bytes (enforced alongside `ctx.budget()`).
    pub batch_budget_bytes: usize,
    /// Target byte size for coalescing multiple encoded Native blocks into a single HTTP `INSERT`
    /// payload (capped at `batch_budget_bytes`).
    ///
    /// Flush boundaries are a pure function of input blocks and this configured threshold so
    /// retried partitions emit identical `insert_deduplication_token`s across workers. Callers
    /// sharing a worker [`unbak_core::ByteBudget`] with an upstream bounded-channel producer
    /// (such as `WorkerRunner`) should ensure
    /// `target_insert_bytes + (channel_capacity + 1) * max_batch_bytes <= worker_byte_budget`
    /// (or set `target_insert_bytes = 1` for uncoalesced single-block inserts).
    pub target_insert_bytes: usize,
    /// HTTP timeout applied to each ClickHouse request.
    pub request_timeout: Duration,
    /// MergeTree `non_replicated_deduplication_window` configured on staging tables (`0` disables
    /// the setting).
    pub non_replicated_deduplication_window: u64,
}

impl ClickHouseConfig {
    /// Construct a [`ClickHouseConfig`] with default batch budget, target insert size, timeout,
    /// and dedup window.
    pub fn new(endpoint: impl Into<String>, database: impl Into<String>) -> Self {
        Self {
            endpoint: endpoint.into(),
            database: database.into(),
            insert_credentials: None,
            commit_credentials: None,
            batch_budget_bytes: DEFAULT_BATCH_BUDGET_BYTES,
            target_insert_bytes: DEFAULT_TARGET_INSERT_BYTES,
            request_timeout: DEFAULT_REQUEST_TIMEOUT,
            non_replicated_deduplication_window: DEFAULT_DEDUP_WINDOW,
        }
    }

    /// Attach least-privilege credentials for [`Sink::write`] inserts.
    #[must_use]
    pub fn with_insert_credentials(mut self, credentials: ClickHouseCredentials) -> Self {
        self.insert_credentials = Some(credentials);
        self
    }

    /// Attach separate coordinator credentials for [`Sink::prepare`], [`Sink::commit`], and
    /// [`Sink::abort`].
    #[must_use]
    pub fn with_commit_credentials(mut self, credentials: ClickHouseCredentials) -> Self {
        self.commit_credentials = Some(credentials);
        self
    }

    /// Override the maximum encoded Native block size cap in bytes.
    #[must_use]
    pub fn with_batch_budget_bytes(mut self, bytes: usize) -> Self {
        self.batch_budget_bytes = bytes;
        self
    }

    /// Override the target byte size for coalescing multiple encoded Native blocks per HTTP
    /// `INSERT` request.
    #[must_use]
    pub fn with_target_insert_bytes(mut self, bytes: usize) -> Self {
        self.target_insert_bytes = bytes;
        self
    }

    /// Override the per-request HTTP timeout.
    #[must_use]
    pub fn with_request_timeout(mut self, timeout: Duration) -> Self {
        self.request_timeout = timeout;
        self
    }

    /// Override the staging table `non_replicated_deduplication_window` setting.
    #[must_use]
    pub fn with_deduplication_window(mut self, window: u64) -> Self {
        self.non_replicated_deduplication_window = window;
        self
    }
}

#[derive(Debug, Clone, Copy)]
enum CredentialRole {
    Insert,
    Commit,
}

fn validate_credentials_headers(creds: &ClickHouseCredentials) -> Result<()> {
    let _ = HeaderValue::from_str(&creds.username).map_err(|_| {
        Error::data(
            "ClickHouseSink::new",
            "ClickHouse username contains invalid header bytes",
        )
    })?;
    let _ = HeaderValue::from_str(creds.password.expose_secret().as_str()).map_err(|_| {
        Error::data(
            "ClickHouseSink::new",
            "ClickHouse password contains invalid header bytes",
        )
    })?;
    Ok(())
}

#[derive(Default)]
struct PendingPayload {
    payload: Vec<u8>,
    permit: Option<BudgetPermit>,
    rows: u64,
    bytes: u64,
}

impl PendingPayload {
    fn is_empty(&self) -> bool {
        self.payload.is_empty()
    }

    fn permit_bytes(&self) -> usize {
        self.permit.as_ref().map_or(0, BudgetPermit::bytes)
    }

    fn push_permit(&mut self, permit: BudgetPermit) -> Result<()> {
        match &mut self.permit {
            Some(existing) => existing.merge(permit),
            None => {
                self.permit = Some(permit);
                Ok(())
            }
        }
    }

    async fn reserve_for_block(
        &mut self,
        ctx: &Ctx,
        block_bytes: usize,
        flush_threshold: usize,
    ) -> Result<()> {
        let budget_capacity = ctx.budget().capacity();
        let required_len = self.payload.len().checked_add(block_bytes).ok_or_else(|| {
            Error::data(
                "sink-clickhouse::write",
                "coalesced payload length overflow",
            )
        })?;
        let single_block_flush = self.is_empty() && block_bytes >= flush_threshold;
        let max_budgeted_cap = if single_block_flush {
            block_bytes
        } else {
            flush_threshold.min(budget_capacity).max(required_len)
        };

        if self.is_empty() && flush_threshold <= budget_capacity {
            // Acquire the full flush reservation atomically while holding 0 permits. Subsequent
            // blocks in this flush never block on `ctx.budget()`, eliminating hold-and-wait
            // deadlocks across concurrent partitions and bounded worker channels.
            let upfront = if single_block_flush {
                block_bytes
            } else {
                flush_threshold
            };
            let permit = ctx
                .budget()
                .acquire_cancellable(upfront, ctx.cancel())
                .await?;
            self.push_permit(permit)?;
        } else {
            // When `flush_threshold > budget_capacity` (tight worker budget), acquire only the
            // mandatory bytes needed for `required_len`, plus any speculative doubling headroom
            // available without blocking (clamped to `budget_capacity`).
            let desired_cap = if self.payload.capacity() < required_len {
                if single_block_flush {
                    block_bytes
                } else {
                    self.payload
                        .capacity()
                        .saturating_mul(2)
                        .max(required_len)
                        .min(max_budgeted_cap)
                }
            } else {
                self.payload.capacity()
            };

            let required_extra = required_len.saturating_sub(self.permit_bytes());
            if required_extra > 0 {
                let permit = ctx
                    .budget()
                    .acquire_cancellable(required_extra, ctx.cancel())
                    .await?;
                self.push_permit(permit)?;
            }

            let speculative_extra = desired_cap.saturating_sub(self.permit_bytes());
            if speculative_extra > 0
                && let Some(extra_permit) = ctx.budget().try_acquire(speculative_extra)?
            {
                self.push_permit(extra_permit)?;
            }
        }

        if self.payload.capacity() < required_len {
            // Bounded geometric growth capped at both `max_budgeted_cap` and `self.permit_bytes()`
            // guarantees `payload.capacity() <= permit.bytes() <= budget_capacity` with O(N)
            // amortized copies and zero unbudgeted capacity overshoot.
            let target_cap = if single_block_flush {
                block_bytes
            } else {
                self.payload
                    .capacity()
                    .saturating_mul(2)
                    .max(required_len)
                    .min(max_budgeted_cap)
                    .min(self.permit_bytes())
            };
            self.payload
                .reserve_exact(target_cap.saturating_sub(self.payload.len()));
        }

        Ok(())
    }
}

#[derive(Default)]
struct WriteTotals {
    flush_idx: u64,
    rows_written: u64,
    bytes_written: u64,
    artifact_ids: Vec<String>,
}

#[derive(Debug, Clone)]
struct StageMeta {
    primary_key: Vec<String>,
}

/// Partition-aware ClickHouse [`Sink`] writing `FORMAT Native` blocks into a per-run staging
/// table and publishing atomically via `EXCHANGE TABLES`.
#[derive(Debug)]
pub struct ClickHouseSink {
    config: ClickHouseConfig,
    base_url: Url,
    quoted_database: String,
    client: Client,
    type_mapper: ClickHouseTypeMapper,
    stages: RwLock<HashMap<String, StageMeta>>,
}

impl ClickHouseSink {
    /// Construct and validate a new [`ClickHouseSink`].
    ///
    /// # Errors
    /// Returns [`Error::InvalidInput`] if `endpoint` is not a valid `http://` or `https://` URL
    /// without embedded userinfo, `database` fails identifier validation, `batch_budget_bytes` or
    /// `target_insert_bytes` is zero or exceeds [`MAX_BUDGET_CAPACITY`], or any configured
    /// credential contains invalid HTTP header bytes.
    pub fn new(mut config: ClickHouseConfig) -> Result<Self> {
        let base_url = Url::parse(&config.endpoint).map_err(|_| {
            Error::data(
                "ClickHouseSink::new",
                "endpoint must be a valid http or https URL",
            )
        })?;
        match base_url.scheme() {
            "http" | "https" => {}
            _ => {
                return Err(Error::data(
                    "ClickHouseSink::new",
                    "endpoint URL scheme must be http or https",
                ));
            }
        }
        if base_url.host_str().is_none() {
            return Err(Error::data(
                "ClickHouseSink::new",
                "endpoint URL must include a host",
            ));
        }
        if !base_url.username().is_empty() || base_url.password().is_some() {
            return Err(Error::data(
                "ClickHouseSink::new",
                "endpoint URL must not embed credentials; use ClickHouseCredentials instead",
            ));
        }
        if base_url.query().is_some() || base_url.fragment().is_some() {
            return Err(Error::data(
                "ClickHouseSink::new",
                "endpoint URL must not contain query parameters or fragments",
            ));
        }

        validate_ident(&config.database, "database")?;
        let quoted_database = quote_ident(&config.database)?;

        if config.batch_budget_bytes == 0 || config.batch_budget_bytes > MAX_BUDGET_CAPACITY {
            return Err(Error::data(
                "ClickHouseSink::new",
                format!(
                    "batch_budget_bytes ({}) must be in 1..={MAX_BUDGET_CAPACITY}",
                    config.batch_budget_bytes
                ),
            ));
        }

        if config.target_insert_bytes == 0 || config.target_insert_bytes > MAX_BUDGET_CAPACITY {
            return Err(Error::data(
                "ClickHouseSink::new",
                format!(
                    "target_insert_bytes ({}) must be in 1..={MAX_BUDGET_CAPACITY}",
                    config.target_insert_bytes
                ),
            ));
        }
        config.target_insert_bytes = config.target_insert_bytes.min(config.batch_budget_bytes);

        if let Some(creds) = &config.insert_credentials {
            validate_credentials_headers(creds)?;
        }
        if let Some(creds) = &config.commit_credentials {
            validate_credentials_headers(creds)?;
        }

        let client = Client::builder()
            .timeout(config.request_timeout)
            .redirect(Policy::none())
            .build()
            .map_err(|_| Error::transient("ClickHouseSink::new", "failed to build HTTP client"))?;

        Ok(Self {
            config,
            base_url,
            quoted_database,
            client,
            type_mapper: ClickHouseTypeMapper,
            stages: RwLock::new(HashMap::new()),
        })
    }

    /// Borrow the sink's configuration.
    pub fn config(&self) -> &ClickHouseConfig {
        &self.config
    }

    /// Resolve a [`TableId`] into its deterministic ClickHouse table name inside
    /// `config.database`.
    ///
    /// When `table.schema` is empty or matches `config.database`, `table.name` is used directly.
    /// Otherwise `"{schema}_{name}"` is used so tables from distinct source schemas never collide.
    ///
    /// # Errors
    /// Returns [`Error::InvalidInput`] if either schema or table name fails strict SQL identifier
    /// validation.
    pub fn resolve_table_name(&self, table: &TableId) -> Result<String> {
        validate_ident(&table.name, "table")?;
        if table.schema.is_empty() || table.schema == self.config.database {
            Ok(table.name.clone())
        } else {
            validate_ident(&table.schema, "schema")?;
            let combined = format!("{}_{}", table.schema, table.name);
            validate_ident(&combined, "table")?;
            Ok(combined)
        }
    }

    /// Derive the deterministic staging table name `<__unbak_stage_<run_id>_<table>>` for a run.
    ///
    /// # Errors
    /// Returns [`Error::InvalidInput`] if `run_id` or `target_table` produces an invalid
    /// ClickHouse identifier.
    pub fn stage_table_name(&self, run_id: &RunId, target_table: &str) -> Result<String> {
        validate_ident(target_table, "table")?;
        let sanitized_run = sanitize_run_id_segment(run_id.as_str())?;
        let stage = format!("__unbak_stage_{sanitized_run}_{target_table}");
        validate_ident(&stage, "stage_table")?;
        Ok(stage)
    }

    fn credentials_for(&self, role: CredentialRole) -> Option<&ClickHouseCredentials> {
        match role {
            CredentialRole::Insert => self.config.insert_credentials.as_ref(),
            CredentialRole::Commit => self
                .config
                .commit_credentials
                .as_ref()
                .or(self.config.insert_credentials.as_ref()),
        }
    }

    fn apply_auth_headers(
        &self,
        mut req: reqwest::RequestBuilder,
        role: CredentialRole,
        context: &'static str,
    ) -> Result<reqwest::RequestBuilder> {
        if let Some(creds) = self.credentials_for(role) {
            let user_val = HeaderValue::from_str(&creds.username).map_err(|_| {
                Error::data(context, "ClickHouse username contains invalid header bytes")
            })?;
            let mut key_val = HeaderValue::from_str(creds.password.expose_secret().as_str())
                .map_err(|_| {
                    Error::data(context, "ClickHouse password contains invalid header bytes")
                })?;
            key_val.set_sensitive(true);
            req = req
                .header(HEADER_CH_USER.clone(), user_val)
                .header(HEADER_CH_KEY.clone(), key_val);
        }
        Ok(req)
    }

    fn build_insert_base_url(&self, stage_table: &str) -> Result<Url> {
        let quoted_stage = quote_ident(stage_table)?;
        let insert_query = format!(
            "INSERT INTO {}.{quoted_stage} FORMAT Native",
            self.quoted_database
        );
        let mut url = self.base_url.clone();
        url.query_pairs_mut()
            .append_pair("database", &self.config.database)
            .append_pair("query", &insert_query);
        Ok(url)
    }

    async fn execute_ddl(
        &self,
        ctx: &Ctx,
        sql: String,
        role: CredentialRole,
        context: &'static str,
        observe_cancel: bool,
    ) -> Result<()> {
        if observe_cancel && ctx.is_cancelled() {
            return Err(Error::Cancelled);
        }

        let mut url = self.base_url.clone();
        url.query_pairs_mut()
            .append_pair("database", &self.config.database);

        let req = self.apply_auth_headers(self.client.post(url).body(sql), role, context)?;

        let response = if observe_cancel {
            tokio::select! {
                biased;
                () = ctx.cancel().cancelled() => return Err(Error::Cancelled),
                res = req.send() => res,
            }
        } else {
            req.send().await
        }
        .map_err(|err| classify_transport_error(context, &err))?;

        check_http_response(context, response).await
    }

    async fn post_native_block(
        &self,
        ctx: &Ctx,
        insert_base_url: &Url,
        dedup_token: &str,
        payload: Vec<u8>,
    ) -> Result<()> {
        let context = "sink-clickhouse::write";
        if ctx.is_cancelled() {
            return Err(Error::Cancelled);
        }

        let mut url = insert_base_url.clone();
        url.query_pairs_mut()
            .append_pair("insert_deduplication_token", dedup_token);

        let req = self.apply_auth_headers(
            self.client
                .post(url)
                .header(
                    CONTENT_TYPE,
                    HeaderValue::from_static("application/octet-stream"),
                )
                .body(payload),
            CredentialRole::Insert,
            context,
        )?;

        let response = tokio::select! {
            biased;
            () = ctx.cancel().cancelled() => return Err(Error::Cancelled),
            res = req.send() => res,
        }
        .map_err(|err| classify_transport_error(context, &err))?;

        check_http_response(context, response).await
    }

    async fn flush_pending_payload(
        &self,
        ctx: &Ctx,
        insert_base_url: &Url,
        part_hex: &str,
        pending: &mut PendingPayload,
        totals: &mut WriteTotals,
    ) -> Result<()> {
        let body = std::mem::take(&mut pending.payload);
        let mut permit = pending.permit.take();
        if let Some(p) = permit.as_mut() {
            let excess = p.bytes().saturating_sub(body.capacity());
            if excess > 0 {
                let _ = p.release(excess);
            }
        }
        let flushed_rows = std::mem::take(&mut pending.rows);
        let flushed_bytes = std::mem::take(&mut pending.bytes);
        let dedup_token = format!("{part_hex}-{}", totals.flush_idx);

        let post_res = self
            .post_native_block(ctx, insert_base_url, &dedup_token, body)
            .await;
        drop(permit);
        post_res?;

        totals.rows_written = totals
            .rows_written
            .checked_add(flushed_rows)
            .ok_or_else(|| {
                Error::data("sink-clickhouse::write", "partition rows_written overflow")
            })?;
        totals.bytes_written =
            totals
                .bytes_written
                .checked_add(flushed_bytes)
                .ok_or_else(|| {
                    Error::data("sink-clickhouse::write", "partition bytes_written overflow")
                })?;
        totals.flush_idx = totals.flush_idx.checked_add(1).ok_or_else(|| {
            Error::data("sink-clickhouse::write", "partition flush index overflow")
        })?;
        totals.artifact_ids.push(dedup_token);
        Ok(())
    }

    fn record_stage_meta(&self, stage_id: String, meta: StageMeta) {
        if let Ok(mut guard) = self.stages.write() {
            guard.insert(stage_id, meta);
        }
    }

    fn lookup_stage_pk(&self, stage_id: &str) -> Vec<String> {
        self.stages
            .read()
            .ok()
            .and_then(|guard| guard.get(stage_id).map(|m| m.primary_key.clone()))
            .unwrap_or_default()
    }

    fn remove_stage_meta(&self, stage_id: &str) {
        if let Ok(mut guard) = self.stages.write() {
            guard.remove(stage_id);
        }
    }
}

#[async_trait]
impl Sink for ClickHouseSink {
    fn kind(&self) -> &'static str {
        "clickhouse"
    }

    async fn prepare(
        &self,
        ctx: &Ctx,
        schema: &TargetSchema,
        mode: WriteMode,
    ) -> Result<StageHandle> {
        if ctx.is_cancelled() {
            return Err(Error::Cancelled);
        }

        let target_table = self.resolve_table_name(&schema.table)?;
        let stage_table = self.stage_table_name(ctx.run_id(), &target_table)?;

        let target_ddl =
            build_create_table_ddl(&self.config.database, &target_table, schema, mode)?;
        let dedup_window = (self.config.non_replicated_deduplication_window > 0)
            .then_some(self.config.non_replicated_deduplication_window);
        let stage_ddl = build_stage_table_ddl(
            &self.config.database,
            &stage_table,
            schema,
            mode,
            dedup_window,
        )?;

        let quoted_db = quote_ident(&self.config.database)?;
        let quoted_stage = quote_ident(&stage_table)?;
        let drop_stage_sql = format!("DROP TABLE IF EXISTS {quoted_db}.{quoted_stage}");

        tracing::info!(
            run_id = %ctx.run_id(),
            database = %self.config.database,
            target_table = %target_table,
            stage_table = %stage_table,
            mode = ?mode,
            "preparing ClickHouse target and staging tables"
        );

        self.execute_ddl(
            ctx,
            target_ddl,
            CredentialRole::Commit,
            "sink-clickhouse::prepare",
            true,
        )
        .await?;
        self.execute_ddl(
            ctx,
            drop_stage_sql,
            CredentialRole::Commit,
            "sink-clickhouse::prepare",
            true,
        )
        .await?;
        self.execute_ddl(
            ctx,
            stage_ddl,
            CredentialRole::Commit,
            "sink-clickhouse::prepare",
            true,
        )
        .await?;

        self.record_stage_meta(
            stage_table.clone(),
            StageMeta {
                primary_key: schema.primary_key.clone(),
            },
        );

        Ok(StageHandle {
            stage_id: stage_table,
            target_table: schema.table.clone(),
            mode,
        })
    }

    async fn write(
        &self,
        ctx: &Ctx,
        handle: &StageHandle,
        part: &Partition,
        mut batches: SendableBatchStream,
    ) -> Result<PartitionWrite> {
        if ctx.is_cancelled() {
            return Err(Error::Cancelled);
        }
        validate_ident(&handle.stage_id, "stage_table")?;

        let insert_base_url = self.build_insert_base_url(&handle.stage_id)?;
        let primary_key = self.lookup_stage_pk(&handle.stage_id);
        let part_hex = part.id.to_hex();
        let budget_capacity = ctx.budget().capacity();
        // Flush boundaries depend solely on fixed sink configuration and input blocks (never on
        // worker budget capacity or runtime contention) so retries emit identical payloads and
        // `insert_deduplication_token`s (ADR 0010).
        let flush_threshold = self
            .config
            .target_insert_bytes
            .min(self.config.batch_budget_bytes);

        let mut totals = WriteTotals::default();
        let mut pending = PendingPayload::default();

        loop {
            let next_item = tokio::select! {
                biased;
                () = ctx.cancel().cancelled() => return Err(Error::Cancelled),
                item = batches.next() => item,
            };

            let Some(batch_result) = next_item else {
                break;
            };
            let batch = batch_result?;
            if batch.num_rows() == 0 {
                continue;
            }

            if ctx.is_cancelled() {
                return Err(Error::Cancelled);
            }

            let prepared = PreparedNativeBlock::prepare(&batch, handle.mode, &primary_key)?;
            let block_bytes = prepared.encoded_bytes();
            if block_bytes > self.config.batch_budget_bytes {
                return Err(Error::BudgetExceeded {
                    requested: block_bytes,
                    capacity: self.config.batch_budget_bytes,
                });
            }
            if block_bytes > budget_capacity {
                return Err(Error::BudgetExceeded {
                    requested: block_bytes,
                    capacity: budget_capacity,
                });
            }

            let block_bytes_u64 = u64::try_from(block_bytes).map_err(|_| {
                Error::data("sink-clickhouse::write", "encoded block length exceeds u64")
            })?;

            let combined = pending.payload.len().checked_add(block_bytes);
            let would_exceed = combined.is_none_or(|total| total > flush_threshold);
            if !pending.is_empty() && would_exceed {
                self.flush_pending_payload(
                    ctx,
                    &insert_base_url,
                    &part_hex,
                    &mut pending,
                    &mut totals,
                )
                .await?;
            } else if let Some(total) = combined
                && total > budget_capacity
            {
                // Fail fast rather than self-deadlocking when a deterministic coalesced flush
                // exceeds the worker's ByteBudget capacity.
                return Err(Error::BudgetExceeded {
                    requested: total,
                    capacity: budget_capacity,
                });
            }

            pending
                .reserve_for_block(ctx, block_bytes, flush_threshold)
                .await?;

            prepared.append_to(&mut pending.payload)?;

            pending.rows = pending.rows.checked_add(prepared.rows()).ok_or_else(|| {
                Error::data("sink-clickhouse::write", "partition rows_written overflow")
            })?;
            pending.bytes = pending.bytes.checked_add(block_bytes_u64).ok_or_else(|| {
                Error::data("sink-clickhouse::write", "partition bytes_written overflow")
            })?;

            if pending.payload.len() >= flush_threshold {
                self.flush_pending_payload(
                    ctx,
                    &insert_base_url,
                    &part_hex,
                    &mut pending,
                    &mut totals,
                )
                .await?;
            }
        }

        if !pending.is_empty() {
            self.flush_pending_payload(ctx, &insert_base_url, &part_hex, &mut pending, &mut totals)
                .await?;
        }

        tracing::debug!(
            run_id = %ctx.run_id(),
            stage_table = %handle.stage_id,
            partition_id = %part_hex,
            rows_written = totals.rows_written,
            bytes_written = totals.bytes_written,
            flushes = totals.artifact_ids.len(),
            "completed ClickHouse partition write"
        );

        Ok(PartitionWrite {
            partition_id: part.id,
            rows_written: totals.rows_written,
            bytes_written: totals.bytes_written,
            artifact_ids: totals.artifact_ids,
        })
    }

    async fn commit(
        &self,
        ctx: &Ctx,
        handle: StageHandle,
        writes: Vec<PartitionWrite>,
    ) -> Result<CommitInfo> {
        if ctx.is_cancelled() {
            return Err(Error::Cancelled);
        }

        let mut seen: BTreeSet<PartitionId> = BTreeSet::new();
        let mut total_rows: u64 = 0;
        let mut total_bytes: u64 = 0;

        for write in &writes {
            if !seen.insert(write.partition_id) {
                return Err(Error::DuplicatePartition {
                    partition_id: write.partition_id.to_hex(),
                });
            }
            total_rows = total_rows.checked_add(write.rows_written).ok_or_else(|| {
                Error::data("sink-clickhouse::commit", "total_rows counter overflow")
            })?;
            total_bytes = total_bytes
                .checked_add(write.bytes_written)
                .ok_or_else(|| {
                    Error::data("sink-clickhouse::commit", "total_bytes counter overflow")
                })?;
        }

        let target_table = self.resolve_table_name(&handle.target_table)?;
        validate_ident(&handle.stage_id, "stage_table")?;

        let quoted_db = quote_ident(&self.config.database)?;
        let quoted_target = quote_ident(&target_table)?;
        let quoted_stage = quote_ident(&handle.stage_id)?;

        let exchange_sql =
            format!("EXCHANGE TABLES {quoted_db}.{quoted_target} AND {quoted_db}.{quoted_stage}");
        let drop_old_sql = format!("DROP TABLE IF EXISTS {quoted_db}.{quoted_stage}");

        tracing::info!(
            run_id = %ctx.run_id(),
            database = %self.config.database,
            target_table = %target_table,
            stage_table = %handle.stage_id,
            partitions = writes.len(),
            total_rows,
            total_bytes,
            "atomically exchanging ClickHouse target and staging tables"
        );

        self.execute_ddl(
            ctx,
            exchange_sql,
            CredentialRole::Commit,
            "sink-clickhouse::commit",
            true,
        )
        .await?;
        self.execute_ddl(
            ctx,
            drop_old_sql,
            CredentialRole::Commit,
            "sink-clickhouse::commit",
            false,
        )
        .await?;

        self.remove_stage_meta(&handle.stage_id);

        Ok(CommitInfo {
            commit_id: format!("ch-exchange-{}-{}", ctx.run_id(), handle.stage_id),
            partitions_committed: writes.len(),
            total_rows,
            total_bytes,
        })
    }

    async fn abort(&self, ctx: &Ctx, handle: StageHandle) -> Result<()> {
        validate_ident(&handle.stage_id, "stage_table")?;
        let quoted_db = quote_ident(&self.config.database)?;
        let quoted_stage = quote_ident(&handle.stage_id)?;
        let drop_sql = format!("DROP TABLE IF EXISTS {quoted_db}.{quoted_stage}");

        tracing::info!(
            run_id = %ctx.run_id(),
            database = %self.config.database,
            stage_table = %handle.stage_id,
            "aborting ClickHouse staging table"
        );

        // Cleanup must run even when ctx.cancel() has already been triggered.
        let result = self
            .execute_ddl(
                ctx,
                drop_sql,
                CredentialRole::Commit,
                "sink-clickhouse::abort",
                false,
            )
            .await;

        self.remove_stage_meta(&handle.stage_id);
        result
    }

    fn type_mapper(&self) -> &dyn TypeMapper {
        &self.type_mapper
    }
}

fn classify_transport_error(context: &'static str, err: &reqwest::Error) -> Error {
    let reason = if err.is_timeout() {
        "http request timed out"
    } else if err.is_connect() {
        "http connection failed"
    } else if err.is_body() {
        "http body transfer failed"
    } else {
        "http transport error"
    };
    Error::transient(context, reason)
}

async fn check_http_response(context: &'static str, mut response: reqwest::Response) -> Result<()> {
    let status = response.status();
    if status.is_success() {
        // Drain at most MAX_SUCCESS_DRAIN_BYTES so normal empty/short ClickHouse responses reuse
        // HTTP/1.1 keep-alive connections without permitting unbounded memory allocation.
        let mut drained = 0usize;
        while drained < MAX_SUCCESS_DRAIN_BYTES {
            match response.chunk().await {
                Ok(Some(chunk)) => {
                    drained = drained.saturating_add(chunk.len());
                }
                Ok(None) | Err(_) => break,
            }
        }
        return Ok(());
    }

    // Read only ClickHouse's numeric exception-code header; discard the body so server error
    // diagnostics can never echo a failing row value into unbak logs or errors.
    let exception_code = response
        .headers()
        .get(&HEADER_CH_EXCEPTION_CODE)
        .and_then(|v| v.to_str().ok())
        .filter(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
        .unwrap_or("unknown")
        .to_owned();

    let detail = format!(
        "clickhouse http {} (exception_code={exception_code})",
        status.as_u16()
    );

    if status == StatusCode::TOO_MANY_REQUESTS || status.is_server_error() {
        Err(Error::transient(context, detail))
    } else {
        Err(Error::data(context, detail))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_redacts_passwords_in_debug_output() {
        let cfg = ClickHouseConfig::new("http://127.0.0.1:8123", "default")
            .with_insert_credentials(ClickHouseCredentials::new(
                "unbak_writer",
                "SYNTHETIC_WRITER_SECRET",
            ))
            .with_commit_credentials(ClickHouseCredentials::new(
                "unbak_committer",
                "SYNTHETIC_COMMIT_SECRET",
            ));

        let dbg = format!("{cfg:?}");
        assert!(!dbg.contains("SYNTHETIC_WRITER_SECRET"));
        assert!(!dbg.contains("SYNTHETIC_COMMIT_SECRET"));
        assert!(dbg.contains("<redacted>"));

        let sink = ClickHouseSink::new(cfg).unwrap();
        let sink_dbg = format!("{sink:?}");
        assert!(!sink_dbg.contains("SYNTHETIC_WRITER_SECRET"));
        assert!(!sink_dbg.contains("SYNTHETIC_COMMIT_SECRET"));
        assert!(sink_dbg.contains("<redacted>"));
    }

    #[test]
    fn sink_rejects_embedded_url_credentials_query_fragment_and_bad_identifiers() {
        let with_creds = ClickHouseConfig::new("http://user:pass@127.0.0.1:8123", "default");
        assert!(ClickHouseSink::new(with_creds).is_err());

        let with_query = ClickHouseConfig::new("http://127.0.0.1:8123/?user=admin", "default");
        assert!(ClickHouseSink::new(with_query).is_err());

        let with_fragment = ClickHouseConfig::new("http://127.0.0.1:8123/#section", "default");
        assert!(ClickHouseSink::new(with_fragment).is_err());

        let bad_scheme = ClickHouseConfig::new("ftp://127.0.0.1:8123", "default");
        assert!(ClickHouseSink::new(bad_scheme).is_err());

        let bad_db = ClickHouseConfig::new("http://127.0.0.1:8123", "default; DROP TABLE x");
        assert!(ClickHouseSink::new(bad_db).is_err());

        let zero_budget =
            ClickHouseConfig::new("http://127.0.0.1:8123", "default").with_batch_budget_bytes(0);
        assert!(ClickHouseSink::new(zero_budget).is_err());
    }

    #[test]
    fn resolves_table_and_stage_names_deterministically() {
        let sink = ClickHouseSink::new(ClickHouseConfig::new("http://127.0.0.1:8123", "analytics"))
            .unwrap();

        assert_eq!(
            sink.resolve_table_name(&TableId::new("dbo", "orders"))
                .unwrap(),
            "dbo_orders"
        );
        assert_eq!(
            sink.resolve_table_name(&TableId::new("analytics", "orders"))
                .unwrap(),
            "orders"
        );
        assert_eq!(
            sink.resolve_table_name(&TableId::new("", "orders"))
                .unwrap(),
            "orders"
        );

        let stage = sink
            .stage_table_name(&RunId::new("run-2026-001"), "dbo_orders")
            .unwrap();
        assert_eq!(stage, "__unbak_stage_run_2026_001_dbo_orders");
    }

    #[test]
    fn sink_config_builders_accessors_and_validation_edges() {
        let cfg = ClickHouseConfig::new("https://ch.example.invalid:8443", "analytics")
            .with_request_timeout(Duration::from_secs(15))
            .with_deduplication_window(0)
            .with_batch_budget_bytes(1024 * 1024);
        let sink = ClickHouseSink::new(cfg).unwrap();
        assert_eq!(sink.kind(), "clickhouse");
        assert_eq!(sink.type_mapper().kind(), "clickhouse");
        assert_eq!(sink.config().database, "analytics");
        assert_eq!(sink.config().request_timeout, Duration::from_secs(15));
        assert_eq!(sink.config().non_replicated_deduplication_window, 0);
        // target_insert_bytes is capped at batch_budget_bytes.
        assert_eq!(sink.config().target_insert_bytes, 1024 * 1024);

        let custom_target = ClickHouseSink::new(
            ClickHouseConfig::new("http://127.0.0.1:8123", "default")
                .with_target_insert_bytes(8 * 1024 * 1024),
        )
        .unwrap();
        assert_eq!(custom_target.config().target_insert_bytes, 8 * 1024 * 1024);
        assert_eq!(DEFAULT_TARGET_INSERT_BYTES, 16 * 1024 * 1024);

        // Invalid URL syntax and oversized/zero budgets rejected.
        assert!(ClickHouseSink::new(ClickHouseConfig::new(":::not-a-url", "default")).is_err());
        assert!(
            ClickHouseSink::new(
                ClickHouseConfig::new("http://127.0.0.1:8123", "default")
                    .with_batch_budget_bytes(MAX_BUDGET_CAPACITY + 1)
            )
            .is_err()
        );
        assert!(
            ClickHouseSink::new(
                ClickHouseConfig::new("http://127.0.0.1:8123", "default")
                    .with_target_insert_bytes(0)
            )
            .is_err()
        );
        assert!(
            ClickHouseSink::new(
                ClickHouseConfig::new("http://127.0.0.1:8123", "default")
                    .with_target_insert_bytes(MAX_BUDGET_CAPACITY + 1)
            )
            .is_err()
        );
    }

    #[tokio::test]
    async fn sink_handles_invalid_auth_headers_cancellation_overflows_and_http_transport_errors() {
        use std::sync::Arc;

        use arrow_array::{Int64Array, RecordBatch};
        use arrow_schema::Schema;
        use futures::stream;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;
        use tokio_util::sync::CancellationToken;
        use unbak_core::{ByteBudget, ErrorKind, PartitionSpec, Projection, Selection};
        use unbak_types::LogicalType;

        let schema = TargetSchema {
            table: TableId::new("default", "events"),
            arrow_schema: Arc::new(Schema::new(vec![
                LogicalType::Int64.to_arrow_field("id", false).unwrap(),
            ])),
            primary_key: vec!["id".to_owned()],
        };
        let budget = Arc::new(ByteBudget::new(64 * 1024).unwrap());
        let ctx = Ctx::new(
            RunId::new("run-edge"),
            Arc::clone(&budget),
            CancellationToken::new(),
        );

        // 1. Invalid header bytes in username and password rejected early in ClickHouseSink::new.
        assert!(matches!(
            ClickHouseSink::new(
                ClickHouseConfig::new("http://127.0.0.1:8123", "default")
                    .with_commit_credentials(ClickHouseCredentials::new("bad\nuser", "ok_pw")),
            ),
            Err(Error::InvalidInput { .. })
        ));
        assert!(matches!(
            ClickHouseSink::new(
                ClickHouseConfig::new("http://127.0.0.1:8123", "default")
                    .with_insert_credentials(ClickHouseCredentials::new("ok_user", "bad\r\npw")),
            ),
            Err(Error::InvalidInput { .. })
        ));

        // 2. Pre-cancelled context short-circuits prepare, write, commit, execute_ddl, post_native_block.
        let cancelled = CancellationToken::new();
        cancelled.cancel();
        let cancel_ctx = Ctx::new(RunId::new("run-cancel"), Arc::clone(&budget), cancelled);
        let dummy_sink =
            ClickHouseSink::new(ClickHouseConfig::new("http://127.0.0.1:9", "default")).unwrap();
        assert!(matches!(
            dummy_sink
                .prepare(&cancel_ctx, &schema, WriteMode::Raw)
                .await,
            Err(Error::Cancelled)
        ));
        let sel = Selection::new(
            schema.table.clone(),
            Projection::new(vec!["id".to_owned()]).unwrap(),
        );
        let p0 = Partition::new(
            "test",
            sel.clone(),
            PartitionSpec::Range {
                ordinal: 0,
                start_offset: 0,
                end_offset: 1,
            },
            None,
        );
        let p1 = Partition::new(
            "test",
            sel,
            PartitionSpec::Range {
                ordinal: 1,
                start_offset: 1,
                end_offset: 2,
            },
            None,
        );
        let handle = StageHandle {
            stage_id: "__unbak_stage_run_edge_events".to_owned(),
            target_table: schema.table.clone(),
            mode: WriteMode::Raw,
        };
        assert!(matches!(
            dummy_sink
                .write(&cancel_ctx, &handle, &p0, Box::pin(stream::empty()))
                .await,
            Err(Error::Cancelled)
        ));
        assert!(matches!(
            dummy_sink.commit(&cancel_ctx, handle.clone(), vec![]).await,
            Err(Error::Cancelled)
        ));
        assert!(matches!(
            dummy_sink
                .execute_ddl(
                    &cancel_ctx,
                    "SELECT 1".to_owned(),
                    CredentialRole::Commit,
                    "test",
                    true,
                )
                .await,
            Err(Error::Cancelled)
        ));
        let dummy_insert_url = dummy_sink
            .build_insert_base_url("__unbak_stage_run_edge_events")
            .unwrap();
        assert!(matches!(
            dummy_sink
                .post_native_block(&cancel_ctx, &dummy_insert_url, "tok-0", vec![])
                .await,
            Err(Error::Cancelled)
        ));

        // 3. Commit counter overflow checks (total_rows and total_bytes).
        let overflow_rows = vec![
            PartitionWrite {
                partition_id: p0.id,
                rows_written: u64::MAX,
                bytes_written: 1,
                artifact_ids: vec![],
            },
            PartitionWrite {
                partition_id: p1.id,
                rows_written: 1,
                bytes_written: 1,
                artifact_ids: vec![],
            },
        ];
        assert!(matches!(
            dummy_sink.commit(&ctx, handle.clone(), overflow_rows).await,
            Err(Error::InvalidInput { .. })
        ));
        let overflow_bytes = vec![
            PartitionWrite {
                partition_id: p0.id,
                rows_written: 1,
                bytes_written: u64::MAX,
                artifact_ids: vec![],
            },
            PartitionWrite {
                partition_id: p1.id,
                rows_written: 1,
                bytes_written: 1,
                artifact_ids: vec![],
            },
        ];
        assert!(matches!(
            dummy_sink
                .commit(&ctx, handle.clone(), overflow_bytes)
                .await,
            Err(Error::InvalidInput { .. })
        ));

        // 4. Connection refused -> classify_transport_error(is_connect) -> Transient.
        let closed_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let closed_addr = closed_listener.local_addr().unwrap();
        drop(closed_listener);
        let refused_sink = ClickHouseSink::new(
            ClickHouseConfig::new(format!("http://{closed_addr}"), "default")
                .with_request_timeout(Duration::from_secs(2)),
        )
        .unwrap();
        let conn_err = refused_sink
            .prepare(&ctx, &schema, WriteMode::Raw)
            .await
            .unwrap_err();
        assert_eq!(conn_err.kind(), ErrorKind::Transient);
        assert!(conn_err.to_string().contains("connection failed"));

        // 5. Slow server -> classify_transport_error(is_timeout) -> Transient.
        let slow_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let slow_addr = slow_listener.local_addr().unwrap();
        let slow_task = tokio::spawn(async move {
            if let Ok((_sock, _)) = slow_listener.accept().await {
                tokio::time::sleep(Duration::from_millis(300)).await;
            }
        });
        let timeout_sink = ClickHouseSink::new(
            ClickHouseConfig::new(format!("http://{slow_addr}"), "default")
                .with_request_timeout(Duration::from_millis(50)),
        )
        .unwrap();
        let timeout_insert_url = timeout_sink
            .build_insert_base_url(&handle.stage_id)
            .unwrap();
        let timeout_err = timeout_sink
            .post_native_block(&ctx, &timeout_insert_url, "tok-0", vec![0, 0])
            .await
            .unwrap_err();
        assert_eq!(timeout_err.kind(), ErrorKind::Transient);
        assert!(timeout_err.to_string().contains("timed out"));
        let _ = slow_task.await;

        // 6. Server returning:
        //    - 200 OK with non-empty body (exercises success body chunk drain loop)
        //    - 429 Too Many Requests with non-numeric exception code header (Transient, code=unknown)
        //    - Abrupt close (non-connect/non-timeout transport error -> "http transport error")
        let scripted_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let scripted_addr = scripted_listener.local_addr().unwrap();
        let scripted_task = tokio::spawn(async move {
            // Request 1: 200 OK with a small body so chunk() yields Ok(Some(_)).
            if let Ok((mut s, _)) = scripted_listener.accept().await {
                let mut buf = [0u8; 2048];
                let _ = s.read(&mut buf).await;
                let _ = s
                    .write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\nOk.\n",
                    )
                    .await;
                let _ = s.shutdown().await;
            }
            // Request 2: 429 Too Many Requests with non-numeric header.
            if let Ok((mut s, _)) = scripted_listener.accept().await {
                let mut buf = [0u8; 2048];
                let _ = s.read(&mut buf).await;
                let _ = s
                    .write_all(
                        b"HTTP/1.1 429 Too Many Requests\r\nX-ClickHouse-Exception-Code: bad\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    )
                    .await;
                let _ = s.shutdown().await;
            }
            // Request 3: abrupt EOF before status line -> generic transport error.
            if let Ok((s, _)) = scripted_listener.accept().await {
                drop(s);
            }
        });

        let scripted_sink = ClickHouseSink::new(
            ClickHouseConfig::new(format!("http://{scripted_addr}"), "default")
                .with_deduplication_window(0),
        )
        .unwrap();

        // Write with an empty batch (skipped) + 1 non-empty batch (hits 200 OK body drain).
        let empty_batch = RecordBatch::new_empty(Arc::clone(&schema.arrow_schema));
        let real_batch = RecordBatch::try_new(
            Arc::clone(&schema.arrow_schema),
            vec![Arc::new(Int64Array::from(vec![7]))],
        )
        .unwrap();
        let pw = scripted_sink
            .write(
                &ctx,
                &handle,
                &p0,
                Box::pin(stream::iter(vec![Ok(empty_batch), Ok(real_batch)])),
            )
            .await
            .unwrap();
        assert_eq!(pw.rows_written, 1);

        // 429 -> Transient with exception_code=unknown.
        let err429 = scripted_sink
            .execute_ddl(
                &ctx,
                "SELECT 1".to_owned(),
                CredentialRole::Commit,
                "test",
                true,
            )
            .await
            .unwrap_err();
        assert_eq!(err429.kind(), ErrorKind::Transient);
        assert!(err429.to_string().contains("429"));
        assert!(err429.to_string().contains("exception_code=unknown"));

        // Abrupt close -> Transient ("http transport error").
        let err_eof = scripted_sink
            .execute_ddl(
                &ctx,
                "SELECT 1".to_owned(),
                CredentialRole::Commit,
                "test",
                false,
            )
            .await
            .unwrap_err();
        assert_eq!(err_eof.kind(), ErrorKind::Transient);

        let _ = scripted_task.await;
    }

    #[tokio::test]
    async fn pending_payload_capacity_never_exceeds_held_permit_or_budget_capacity() {
        use std::sync::Arc;

        use tokio_util::sync::CancellationToken;
        use unbak_core::ByteBudget;

        // Case 1: flush_threshold (32 KiB) > budget_capacity (20 KiB) with 6 KiB blocks.
        // At 3rd block (required_len = 18 KiB), doubling 12 KiB -> 24 KiB must clamp to 20 KiB
        // and reserve every allocated byte in ByteBudget.
        let budget_cap = 20 * 1024;
        let flush_threshold = 32 * 1024;
        let block_bytes = 6 * 1024;
        let budget = Arc::new(ByteBudget::new(budget_cap).unwrap());
        let ctx = Ctx::new(
            RunId::new("run-cap-clamp"),
            Arc::clone(&budget),
            CancellationToken::new(),
        );

        let mut pending = PendingPayload::default();
        for step in 1..=3 {
            pending
                .reserve_for_block(&ctx, block_bytes, flush_threshold)
                .await
                .unwrap();
            pending.payload.resize(step * block_bytes, 0u8);
            assert!(
                pending.payload.capacity() <= pending.permit_bytes(),
                "step {step}: payload capacity ({}) exceeded held permit ({})",
                pending.payload.capacity(),
                pending.permit_bytes()
            );
            assert!(
                pending.payload.capacity() <= budget_cap,
                "step {step}: payload capacity ({}) exceeded budget_capacity ({budget_cap})",
                pending.payload.capacity()
            );
            assert!(budget.stats().in_use <= budget_cap);
        }
        drop(pending);
        assert_eq!(budget.stats().in_use, 0);

        // Case 2: flush_threshold (16 KiB) <= budget_capacity (64 KiB) acquires full flush
        // reservation atomically upfront and never calls acquire again during the flush.
        let large_budget = Arc::new(ByteBudget::new(64 * 1024).unwrap());
        let large_ctx = Ctx::new(
            RunId::new("run-upfront"),
            Arc::clone(&large_budget),
            CancellationToken::new(),
        );
        let mut upfront_pending = PendingPayload::default();
        let upfront_threshold = 16 * 1024;
        for step in 1..=4 {
            upfront_pending
                .reserve_for_block(&large_ctx, 4 * 1024, upfront_threshold)
                .await
                .unwrap();
            upfront_pending.payload.resize(step * 4 * 1024, 0u8);
            assert_eq!(upfront_pending.permit_bytes(), upfront_threshold);
            assert!(upfront_pending.payload.capacity() <= upfront_pending.permit_bytes());
        }
        drop(upfront_pending);
        assert_eq!(large_budget.stats().in_use, 0);
    }
}
