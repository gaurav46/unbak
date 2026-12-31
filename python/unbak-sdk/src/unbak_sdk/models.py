"""Typed Pydantic v2 wire models aligned with docs/api/openapi.json."""

from __future__ import annotations

from datetime import datetime
from enum import Enum
from typing import Any
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field


class RunStatus(str, Enum):
    """Lifecycle status of an unbak pipeline run."""

    PLANNED = "planned"
    RUNNING = "running"
    COMMITTING = "committing"
    POST_JOB = "post_job"
    COMMITTED = "committed"
    FAILED = "failed"
    ABORTED = "aborted"

    @property
    def is_active(self) -> bool:
        """Return True while the run is still in progress."""
        return self in {
            RunStatus.PLANNED,
            RunStatus.RUNNING,
            RunStatus.COMMITTING,
            RunStatus.POST_JOB,
        }

    @property
    def is_terminal(self) -> bool:
        """Return True when the run has reached a terminal state."""
        return not self.is_active

    @property
    def is_success(self) -> bool:
        """Return True only when the run is atomically committed."""
        return self is RunStatus.COMMITTED

    @property
    def is_failure(self) -> bool:
        """Return True when the run failed or was aborted."""
        return self in {RunStatus.FAILED, RunStatus.ABORTED}


class PartitionStatus(str, Enum):
    PENDING = "pending"
    LEASED = "leased"
    COMPLETED = "completed"
    FAILED = "failed"


class PartitionAttemptOutcome(str, Enum):
    RUNNING = "running"
    COMPLETED = "completed"
    FAILED = "failed"
    LEASE_EXPIRED = "lease_expired"


class PostJobScriptStatus(str, Enum):
    PENDING = "pending"
    RUNNING = "running"
    SUCCEEDED = "succeeded"
    WARNED = "warned"
    FAILED = "failed"
    SKIPPED = "skipped"


class PostJobFailurePolicy(str, Enum):
    FAIL_RUN = "fail_run"
    WARN_CONTINUE = "warn_continue"


class PlannedReadMode(str, Enum):
    STREAMING = "streaming"
    SELECTIVE = "selective"
    COLUMNSTORE = "columnstore"


class DestinationNamespaceMode(str, Enum):
    DESTINATION_DEFINED = "destination_defined"
    SOURCE_DEFINED = "source_defined"
    CUSTOM = "custom"


class DriftPolicy(str, Enum):
    WARN = "warn"
    BLOCK_BREAKING = "block_breaking"
    BLOCK_ALL = "block_all"


class TargetMode(str, Enum):
    RAW = "raw"
    LAKE = "lake"


class _ResponseModel(BaseModel):
    """Base for server response models allowing forward-compatible extra fields."""

    model_config = ConfigDict(extra="allow", populate_by_name=True)


class _RequestModel(BaseModel):
    """Base for strict request payload models."""

    model_config = ConfigDict(extra="forbid")


class StartRunRequest(_RequestModel):
    """Request body for ``POST /api/pipelines/{id}/runs``."""

    snapshot_id: UUID | None = None
    partition_count: int | None = Field(default=None, ge=1, le=1024)
    selected_tables: list[str] | None = Field(default=None, min_length=1)
    diagnostic_logging: bool = False
    diagnostic_reason: str | None = Field(default=None, max_length=500)


class AbortRunRequest(_RequestModel):
    """Request body for ``POST /api/runs/{id}/abort``."""

    reason: str


class PartitionWriteManifest(_ResponseModel):
    partition_id: str
    rows_in: int = Field(ge=0)
    rows_out: int = Field(ge=0)
    bytes_written: int = Field(ge=0)
    artifact_ids: list[str] = Field(default_factory=list)


class PartitionAttemptInterval(_ResponseModel):
    attempt: int = Field(ge=1)
    worker_id: str
    started_at: datetime
    finished_at: datetime | None = None
    outcome: PartitionAttemptOutcome
    error_kind: str | None = None


class RunPartition(_ResponseModel):
    id: UUID
    run_id: UUID
    partition_id: str
    table_schema: str
    table_name: str
    spec: Any
    status: PartitionStatus
    lease_owner: str | None = None
    lease_expires_at: datetime | None = None
    next_attempt_at: datetime | None = None
    attempts: int = Field(ge=0)
    max_attempts: int = Field(ge=1)
    checkpoint: Any = None
    write_manifest: PartitionWriteManifest | None = None
    error_kind: str | None = None
    error_detail: str | None = None
    failure_origin: str | None = None
    error_category: str | None = None
    started_at: datetime | None = None
    finished_at: datetime | None = None
    wave_index: int | None = Field(default=None, ge=0)
    attempt_history: list[PartitionAttemptInterval] = Field(default_factory=list)
    memory_limit_bytes: int | None = Field(default=None, ge=1048576, le=4294967295)


class RunDestinationTarget(_ResponseModel):
    source_schema: str
    source_table: str
    destination_namespace: str
    destination_table: str


class PostJobScriptExecution(_ResponseModel):
    script_id: UUID
    script_name: str
    destination_kind: str
    status: PostJobScriptStatus
    on_failure: PostJobFailurePolicy
    duration_ms: int = Field(ge=0)
    started_at: datetime | None = None
    finished_at: datetime | None = None
    output_summary: str | None = None
    error_summary: str | None = None


class Run(_ResponseModel):
    """Pipeline run record returned by ``POST /api/pipelines/{id}/runs``, ``GET /api/runs/{id}``, and ``POST /api/runs/{id}/abort``."""

    id: UUID
    pipeline_id: UUID | None = None
    pipeline_name: str | None = None
    connection_id: UUID | None = None
    sink_id: UUID | None = None
    policy_id: UUID | None = None
    snapshot_id: UUID | None = None
    policy_version_id: UUID
    status: RunStatus
    read_mode: PlannedReadMode
    stage_id: str | None = None
    commit_id: str | None = None
    key_versions: dict[str, int] = Field(default_factory=dict)
    rows_in: int = Field(ge=0)
    rows_out: int = Field(ge=0)
    bytes_written: int = Field(ge=0)
    triggered_by: UUID
    started_at: datetime
    finished_at: datetime | None = None
    commit_started_at: datetime | None = None
    commit_finished_at: datetime | None = None
    post_job_started_at: datetime | None = None
    wave_order: list[list[str]] = Field(default_factory=list)
    partitions_total: int = Field(default=0, ge=0)
    partitions_completed: int = Field(default=0, ge=0)
    data_committed: bool = False
    post_job_results: list[PostJobScriptExecution] = Field(default_factory=list)
    destination_namespace_mode: DestinationNamespaceMode | None = None
    destination_namespace_format: str | None = None
    destination_table_prefix: str | None = None
    include_destination_metadata_columns: bool = False
    destination_targets: list[RunDestinationTarget] = Field(default_factory=list)
    selected_tables: list[str] | None = None
    policy_tables_total: int | None = Field(default=None, ge=0)
    clear_only: bool = False
    diagnostic_logging: bool = False
    diagnostic_reason: str | None = None
    diagnostic_expires_at: datetime | None = None
    failure_reason: str | None = None
    worker_zone: str | None = None
    dead_letter_policy: Any | None = None
    rows_rejected: int = Field(default=0, ge=0)
    rejection_reasons: dict[str, int] = Field(default_factory=dict)
    partitions: list[RunPartition] = Field(default_factory=list)

    def summary_metadata(self) -> dict[str, Any]:
        """Return value-free operational metrics suitable for logs and orchestrator metadata."""
        return {
            "run_id": str(self.id),
            "status": self.status.value,
            "rows_in": self.rows_in,
            "rows_out": self.rows_out,
            "bytes_written": self.bytes_written,
            "partitions_completed": self.partitions_completed,
            "partitions_total": self.partitions_total,
            "commit_id": self.commit_id,
            "data_committed": self.data_committed,
        }


class PostJobScript(_ResponseModel):
    id: UUID
    name: str
    sql: str
    enabled: bool
    timeout_secs: int = Field(ge=1, le=3600)
    on_failure: PostJobFailurePolicy


class PipelineScheduleEntry(_ResponseModel):
    id: UUID
    label: str | None = Field(default=None, max_length=120)
    cron: str
    timezone: str | None = None
    enabled: bool
    last_scheduled_at: datetime | None = None
    next_run_at: datetime | None = None


class PipelineTag(_ResponseModel):
    id: UUID
    name: str = Field(min_length=1, max_length=40)
    color: str
    created_by: UUID
    created_at: datetime


class Pipeline(_ResponseModel):
    """Pipeline record returned by ``GET /api/pipelines``."""

    id: UUID
    name: str
    connection_id: UUID
    sink_id: UUID
    policy_id: UUID
    policy_version: int = Field(ge=1)
    target_mode: TargetMode
    drift_policy: DriftPolicy
    pre_run_freshness_check_enabled: bool
    pre_run_freshness_limit_secs: int = Field(ge=60, le=86400)
    schedule_cron: str | None = None
    schedule_timezone: str | None = None
    schedule_enabled: bool
    schedules: list[PipelineScheduleEntry] = Field(default_factory=list)
    last_scheduled_at: datetime | None = None
    next_run_at: datetime | None = None
    consecutive_failures: int = Field(ge=0)
    first_failure_at: datetime | None = None
    failure_warning_count: int | None = Field(default=None, ge=1)
    failure_warning_window_hours: int = Field(ge=1)
    failure_warning_sent_at: datetime | None = None
    failure_auto_disable_count: int | None = Field(default=None, ge=1)
    failure_auto_disable_window_hours: int = Field(ge=1)
    auto_disabled_at: datetime | None = None
    auto_disable_reason: str | None = None
    post_job_scripts: list[PostJobScript] = Field(default_factory=list)
    retry_max_attempts: int = Field(ge=1, le=20)
    retry_initial_delay_secs: int = Field(ge=1, le=3600)
    retry_max_delay_secs: int = Field(ge=1, le=86400)
    retry_backoff_multiplier: float = Field(ge=1.0, le=10.0)
    partition_timeout_secs: int | None = Field(default=None, ge=30, le=86400)
    stall_timeout_secs: int | None = Field(default=None, ge=30, le=86400)
    run_timeout_secs: int | None = Field(default=None, ge=60, le=604800)
    max_concurrent_partitions: int | None = Field(default=None, ge=1, le=1000)
    memory_limit_bytes: int | None = Field(default=None, ge=1048576, le=4294967295)
    destination_namespace_mode: DestinationNamespaceMode
    destination_namespace_format: str | None = None
    destination_table_prefix: str | None = None
    include_destination_metadata_columns: bool = False
    backfill_new_columns: bool = False
    pending_freshness_discovery_job_id: UUID | None = None
    pending_freshness_scheduled_for: datetime | None = None
    pending_freshness_snapshot_at: datetime | None = None
    worker_zone: str | None = None
    dead_letter_policy: Any | None = None
    parent_pipeline_id: UUID | None = None
    parent_policy_update_available: bool = False
    tags: list[PipelineTag] = Field(default_factory=list)
    created_by: UUID
    created_at: datetime


class ComplianceColumnSummary(_ResponseModel):
    table: str
    column: str
    classification: str
    rule: Any


class ComplianceReport(_ResponseModel):
    """Compliance report returned by ``GET /api/runs/{id}/compliance-report``."""

    id: UUID
    run_id: UUID
    snapshot_hash: str
    policy_version_id: UUID
    approver_ids: list[UUID] = Field(default_factory=list)
    key_versions: dict[str, int] = Field(default_factory=dict)
    column_summary: list[ComplianceColumnSummary] = Field(default_factory=list)
    row_rule_hits: dict[str, int] = Field(default_factory=dict)
    leak_scan_passed: bool
    fuzzy_pages_measured: int = Field(ge=0)
    rows_in: int = Field(ge=0)
    rows_out: int = Field(ge=0)
    rows_rejected: int = Field(default=0, ge=0)
    rejection_reasons: dict[str, int] = Field(default_factory=dict)
    dead_letter_artifacts: list[dict[str, Any]] = Field(default_factory=list)
    report_hash: str
    created_at: datetime


class LineageEdge(_ResponseModel):
    """Column lineage edge returned by ``GET /api/runs/{id}/lineage``."""

    id: UUID
    run_id: UUID
    policy_version_id: UUID
    source_table: str
    source_column: str
    rule: str
    dest_table: str
    dest_column: str
    created_at: datetime
