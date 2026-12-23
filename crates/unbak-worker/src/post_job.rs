//! Post-commit SQL script execution stage for full-table and multi-table subset worker runs.
//!
//! Scripts run sequentially immediately after [`unbak_core::Sink::commit`] succeeds. A failing
//! script never rolls back an already committed sink snapshot; instead:
//! - [`PostJobFailurePolicy::FailRun`] marks the script [`PostJobScriptStatus::Failed`], skips any
//!   subsequent scripts, and flags [`PostJobExecutionSummary::failed`] so the run ends in `failed`
//!   while preserving `commit_id` / `data_committed = true`.
//! - [`PostJobFailurePolicy::WarnContinue`] logs a sanitized warning, marks the script
//!   [`PostJobScriptStatus::Warned`], and proceeds to the next script.

use std::time::{Duration, Instant};

use unbak_core::{Ctx, Error, PostCommitSqlRequest, Sink, sanitize_sql_error};
use uuid::Uuid;

use crate::error::{Result, WorkerError};

/// Failure policy for an individual post-job SQL script.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PostJobFailurePolicy {
    /// Fail the run (without rolling back committed data) and skip remaining scripts.
    FailRun,
    /// Record a sanitized warning and continue executing remaining scripts.
    WarnContinue,
}

/// Ordered post-job SQL script definition supplied to the worker after commit.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PostJobScriptSpec {
    /// Stable script identifier.
    pub id: Uuid,
    /// Human-readable script name.
    pub name: String,
    /// SQL text to execute against the destination sink.
    pub sql: String,
    /// Whether this script is enabled for execution.
    pub enabled: bool,
    /// Per-script execution timeout.
    pub timeout: Duration,
    /// Action taken if the script errors or times out.
    pub on_failure: PostJobFailurePolicy,
}

/// Execution status of a single post-job SQL script.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PostJobScriptStatus {
    /// Script completed without error.
    Succeeded,
    /// Script failed with [`PostJobFailurePolicy::WarnContinue`].
    Warned,
    /// Script failed with [`PostJobFailurePolicy::FailRun`].
    Failed,
    /// Script was disabled or skipped after an earlier `FailRun` failure.
    Skipped,
}

/// Per-script execution report produced by [`execute_post_job_scripts`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PostJobScriptOutcome {
    /// Script identifier.
    pub script_id: Uuid,
    /// Script name.
    pub script_name: String,
    /// Destination sink kind (for example `"clickhouse"` or `"iceberg"`).
    pub destination_kind: String,
    /// Final status of this script.
    pub status: PostJobScriptStatus,
    /// Configured failure policy.
    pub on_failure: PostJobFailurePolicy,
    /// Wall-clock execution duration in milliseconds.
    pub duration_ms: u64,
    /// Value-free output summary when the script succeeded.
    pub output_summary: Option<String>,
    /// Sanitized error summary when the script failed or warned.
    pub error_summary: Option<String>,
}

/// Aggregated result of executing all post-job scripts for a committed run.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PostJobExecutionSummary {
    /// Sink commit identifier against which scripts ran.
    pub commit_id: String,
    /// Ordered per-script outcomes.
    pub outcomes: Vec<PostJobScriptOutcome>,
    /// `true` if any script failed with [`PostJobFailurePolicy::FailRun`].
    pub failed: bool,
    /// Sanitized warning messages emitted by [`PostJobFailurePolicy::WarnContinue`] scripts.
    pub warnings: Vec<String>,
}

/// Execute enabled post-job SQL scripts in order immediately after [`Sink::commit`] succeeds.
///
/// Respects `ctx.cancel()` and each script's `timeout`. Errors are sanitized with
/// [`sanitize_sql_error`] before being stored or logged.
///
/// # Errors
/// Returns [`WorkerError::Core`] wrapping [`unbak_core::Error::Cancelled`] if `ctx` is cancelled before or during
/// execution. SQL execution errors are captured inside [`PostJobExecutionSummary`] so committed
/// sink data is preserved and operators can inspect per-script outcomes.
pub async fn execute_post_job_scripts(
    ctx: &Ctx,
    sink: &dyn Sink,
    commit_id: &str,
    scripts: &[PostJobScriptSpec],
) -> Result<PostJobExecutionSummary> {
    let mut summary = PostJobExecutionSummary {
        commit_id: commit_id.to_owned(),
        outcomes: Vec::with_capacity(scripts.len()),
        failed: false,
        warnings: Vec::new(),
    };

    if scripts.is_empty() {
        return Ok(summary);
    }

    let destination_kind = sink.kind().to_owned();
    let mut halted = false;

    for script in scripts {
        if ctx.is_cancelled() {
            return Err(WorkerError::Core(Error::Cancelled));
        }

        if !script.enabled || halted {
            summary.outcomes.push(PostJobScriptOutcome {
                script_id: script.id,
                script_name: script.name.clone(),
                destination_kind: destination_kind.clone(),
                status: PostJobScriptStatus::Skipped,
                on_failure: script.on_failure,
                duration_ms: 0,
                output_summary: Some(if halted {
                    "Skipped after previous script failure".to_owned()
                } else {
                    "Disabled".to_owned()
                }),
                error_summary: None,
            });
            continue;
        }

        let request = PostCommitSqlRequest {
            script_name: script.name.clone(),
            sql: script.sql.clone(),
            timeout: script.timeout,
            commit_id: commit_id.to_owned(),
        };

        let started = Instant::now();
        let exec_res =
            match tokio::time::timeout(script.timeout, sink.execute_post_commit_sql(ctx, &request))
                .await
            {
                Ok(res) => res,
                Err(_) => Err(Error::transient(
                    "worker::post_job",
                    "post-job SQL script timed out",
                )),
            };
        let duration_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);

        match exec_res {
            Ok(outcome) => {
                tracing::info!(
                    run_id = %ctx.run_id(),
                    commit_id = %commit_id,
                    script_name = %script.name,
                    destination = %destination_kind,
                    duration_ms,
                    "post-job SQL script succeeded"
                );
                summary.outcomes.push(PostJobScriptOutcome {
                    script_id: script.id,
                    script_name: script.name.clone(),
                    destination_kind: destination_kind.clone(),
                    status: PostJobScriptStatus::Succeeded,
                    on_failure: script.on_failure,
                    duration_ms,
                    output_summary: Some(outcome.summary),
                    error_summary: None,
                });
            }
            Err(Error::Cancelled) => {
                return Err(WorkerError::Core(Error::Cancelled));
            }
            Err(err) => {
                let sanitized = sanitize_sql_error(&err.to_string());
                match script.on_failure {
                    PostJobFailurePolicy::WarnContinue => {
                        tracing::warn!(
                            run_id = %ctx.run_id(),
                            commit_id = %commit_id,
                            script_name = %script.name,
                            destination = %destination_kind,
                            duration_ms,
                            error = %sanitized,
                            "post-job SQL script failed with warn_continue; continuing"
                        );
                        summary
                            .warnings
                            .push(format!("{}: {sanitized}", script.name));
                        summary.outcomes.push(PostJobScriptOutcome {
                            script_id: script.id,
                            script_name: script.name.clone(),
                            destination_kind: destination_kind.clone(),
                            status: PostJobScriptStatus::Warned,
                            on_failure: script.on_failure,
                            duration_ms,
                            output_summary: None,
                            error_summary: Some(sanitized),
                        });
                    }
                    PostJobFailurePolicy::FailRun => {
                        tracing::error!(
                            run_id = %ctx.run_id(),
                            commit_id = %commit_id,
                            script_name = %script.name,
                            destination = %destination_kind,
                            duration_ms,
                            error = %sanitized,
                            "post-job SQL script failed with fail_run; data commit preserved"
                        );
                        summary.failed = true;
                        halted = true;
                        summary.outcomes.push(PostJobScriptOutcome {
                            script_id: script.id,
                            script_name: script.name.clone(),
                            destination_kind: destination_kind.clone(),
                            status: PostJobScriptStatus::Failed,
                            on_failure: script.on_failure,
                            duration_ms,
                            output_summary: None,
                            error_summary: Some(sanitized),
                        });
                    }
                }
            }
        }
    }

    Ok(summary)
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use async_trait::async_trait;
    use tokio_util::sync::CancellationToken;
    use unbak_core::{
        ByteBudget, CommitInfo, Partition, PartitionWrite, PostCommitSqlOutcome, RunId,
        SendableBatchStream, StageHandle, TargetSchema, TypeMapper, WriteMode,
    };
    use unbak_types::MssqlTypeMapper;

    use super::*;

    struct MockSqlSink {
        kind: &'static str,
        executed: Mutex<Vec<String>>,
        fail_on: Option<String>,
        delay_ms: u64,
        mapper: MssqlTypeMapper,
    }

    #[async_trait]
    impl Sink for MockSqlSink {
        fn kind(&self) -> &'static str {
            self.kind
        }

        async fn prepare(
            &self,
            _ctx: &Ctx,
            schema: &TargetSchema,
            mode: WriteMode,
        ) -> unbak_core::Result<StageHandle> {
            Ok(StageHandle {
                stage_id: "stage-1".to_owned(),
                target_table: schema.table.clone(),
                mode,
            })
        }

        async fn write(
            &self,
            _ctx: &Ctx,
            _handle: &StageHandle,
            part: &Partition,
            _batches: SendableBatchStream,
        ) -> unbak_core::Result<PartitionWrite> {
            Ok(PartitionWrite {
                partition_id: part.id,
                rows_written: 0,
                bytes_written: 0,
                artifact_ids: vec![],
            })
        }

        async fn commit(
            &self,
            _ctx: &Ctx,
            _handle: StageHandle,
            writes: Vec<PartitionWrite>,
        ) -> unbak_core::Result<CommitInfo> {
            Ok(CommitInfo {
                commit_id: "commit-1".to_owned(),
                partitions_committed: writes.len(),
                total_rows: 0,
                total_bytes: 0,
            })
        }

        async fn abort(&self, _ctx: &Ctx, _handle: StageHandle) -> unbak_core::Result<()> {
            Ok(())
        }

        fn type_mapper(&self) -> &dyn TypeMapper {
            &self.mapper
        }

        async fn execute_post_commit_sql(
            &self,
            ctx: &Ctx,
            request: &PostCommitSqlRequest,
        ) -> unbak_core::Result<PostCommitSqlOutcome> {
            if self.delay_ms > 0 {
                tokio::time::sleep(Duration::from_millis(self.delay_ms)).await;
            }
            if ctx.is_cancelled() {
                return Err(Error::Cancelled);
            }
            self.executed
                .lock()
                .expect("lock")
                .push(request.script_name.clone());
            if self.fail_on.as_deref() == Some(request.script_name.as_str()) {
                return Err(Error::data(
                    "mock_sink",
                    "Constraint failed for 'sensitive-row@example.com'",
                ));
            }
            Ok(PostCommitSqlOutcome {
                summary: format!("Executed {}", request.script_name),
                rows_affected: Some(12),
            })
        }
    }

    fn test_ctx() -> Ctx {
        let budget = Arc::new(ByteBudget::new(1024 * 1024).expect("budget"));
        Ctx::new(RunId::new("run-post-job"), budget, CancellationToken::new())
    }

    #[tokio::test]
    async fn executes_enabled_scripts_in_order_and_handles_warn_continue() {
        let sink = MockSqlSink {
            kind: "clickhouse",
            executed: Mutex::new(Vec::new()),
            fail_on: Some("Warn Step".to_owned()),
            delay_ms: 0,
            mapper: MssqlTypeMapper,
        };
        let scripts = vec![
            PostJobScriptSpec {
                id: Uuid::new_v4(),
                name: "Disabled Step".to_owned(),
                sql: "SELECT 0".to_owned(),
                enabled: false,
                timeout: Duration::from_secs(10),
                on_failure: PostJobFailurePolicy::FailRun,
            },
            PostJobScriptSpec {
                id: Uuid::new_v4(),
                name: "Warn Step".to_owned(),
                sql: "SELECT 1".to_owned(),
                enabled: true,
                timeout: Duration::from_secs(10),
                on_failure: PostJobFailurePolicy::WarnContinue,
            },
            PostJobScriptSpec {
                id: Uuid::new_v4(),
                name: "Final Step".to_owned(),
                sql: "SELECT 2".to_owned(),
                enabled: true,
                timeout: Duration::from_secs(10),
                on_failure: PostJobFailurePolicy::FailRun,
            },
        ];

        let summary = execute_post_job_scripts(&test_ctx(), &sink, "commit-1", &scripts)
            .await
            .expect("summary");
        assert!(!summary.failed);
        assert_eq!(summary.outcomes.len(), 3);
        assert_eq!(summary.outcomes[0].status, PostJobScriptStatus::Skipped);
        assert_eq!(summary.outcomes[1].status, PostJobScriptStatus::Warned);
        assert!(
            !summary.outcomes[1]
                .error_summary
                .as_deref()
                .unwrap_or("")
                .contains("sensitive-row@example.com")
        );
        assert_eq!(summary.outcomes[2].status, PostJobScriptStatus::Succeeded);
        assert_eq!(
            *sink.executed.lock().expect("lock"),
            vec!["Warn Step".to_owned(), "Final Step".to_owned()]
        );
    }

    #[tokio::test]
    async fn fail_run_halts_subsequent_scripts_without_aborting_commit() {
        let sink = MockSqlSink {
            kind: "iceberg",
            executed: Mutex::new(Vec::new()),
            fail_on: Some("Assert Counts".to_owned()),
            delay_ms: 0,
            mapper: MssqlTypeMapper,
        };
        let scripts = vec![
            PostJobScriptSpec {
                id: Uuid::new_v4(),
                name: "Assert Counts".to_owned(),
                sql: "SELECT 1".to_owned(),
                enabled: true,
                timeout: Duration::from_secs(10),
                on_failure: PostJobFailurePolicy::FailRun,
            },
            PostJobScriptSpec {
                id: Uuid::new_v4(),
                name: "Should Be Skipped".to_owned(),
                sql: "SELECT 2".to_owned(),
                enabled: true,
                timeout: Duration::from_secs(10),
                on_failure: PostJobFailurePolicy::FailRun,
            },
        ];

        let summary = execute_post_job_scripts(&test_ctx(), &sink, "iceberg-snap-1", &scripts)
            .await
            .expect("summary");
        assert!(summary.failed);
        assert_eq!(summary.commit_id, "iceberg-snap-1");
        assert_eq!(summary.outcomes[0].status, PostJobScriptStatus::Failed);
        assert_eq!(summary.outcomes[1].status, PostJobScriptStatus::Skipped);
        assert_eq!(
            *sink.executed.lock().expect("lock"),
            vec!["Assert Counts".to_owned()]
        );
    }
}
