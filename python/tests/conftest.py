"""Shared synthetic fixtures for unbak-sdk, Airflow, and Dagster tests."""

from __future__ import annotations

from typing import Any

PIPELINE_ID = "11111111-1111-4111-8111-111111111111"
PIPELINE_ID_2 = "22222222-2222-4222-8222-222222222222"
CONNECTION_ID = "33333333-3333-4333-8333-333333333333"
SINK_ID = "44444444-4444-4444-8444-444444444444"
POLICY_ID = "55555555-5555-4555-8555-555555555555"
POLICY_VERSION_ID = "66666666-6666-4666-8666-666666666666"
USER_ID = "77777777-7777-4777-8777-777777777777"
RUN_ID = "88888888-8888-4888-8888-888888888888"
REPORT_ID = "99999999-9999-4999-8999-999999999999"
LINEAGE_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
TAG_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
SNAPSHOT_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
PARTITION_ROW_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd"

TEST_TOKEN = "unbak_pat_synthetic_test_token_do_not_log"


def make_pipeline_payload(
    *,
    pipeline_id: str = PIPELINE_ID,
    name: str = "synthetic_orders_deid",
) -> dict[str, Any]:
    return {
        "id": pipeline_id,
        "name": name,
        "connection_id": CONNECTION_ID,
        "sink_id": SINK_ID,
        "policy_id": POLICY_ID,
        "policy_version": 2,
        "target_mode": "lake",
        "drift_policy": "block_breaking",
        "pre_run_freshness_check_enabled": False,
        "pre_run_freshness_limit_secs": 3600,
        "schedule_cron": "0 2 * * *",
        "schedule_timezone": "UTC",
        "schedule_enabled": True,
        "schedules": [],
        "last_scheduled_at": None,
        "next_run_at": None,
        "consecutive_failures": 0,
        "first_failure_at": None,
        "failure_warning_count": None,
        "failure_warning_window_hours": 24,
        "failure_warning_sent_at": None,
        "failure_auto_disable_count": None,
        "failure_auto_disable_window_hours": 24,
        "auto_disabled_at": None,
        "auto_disable_reason": None,
        "post_job_scripts": [],
        "retry_max_attempts": 3,
        "retry_initial_delay_secs": 5,
        "retry_max_delay_secs": 60,
        "retry_backoff_multiplier": 2.0,
        "partition_timeout_secs": 600,
        "run_timeout_secs": 3600,
        "max_concurrent_partitions": 4,
        "memory_limit_bytes": None,
        "destination_namespace_mode": "destination_defined",
        "destination_namespace_format": None,
        "destination_table_prefix": "deid_",
        "include_destination_metadata_columns": True,
        "pending_freshness_discovery_job_id": None,
        "pending_freshness_scheduled_for": None,
        "pending_freshness_snapshot_at": None,
        "tags": [
            {
                "id": TAG_ID,
                "name": "analytics",
                "color": "blue",
                "created_by": USER_ID,
                "created_at": "2026-01-01T00:00:00Z",
            }
        ],
        "created_by": USER_ID,
        "created_at": "2026-01-01T00:00:00Z",
    }


def make_run_payload(
    *,
    run_id: str = RUN_ID,
    pipeline_id: str = PIPELINE_ID,
    pipeline_name: str = "synthetic_orders_deid",
    status: str = "committed",
    rows_in: int = 1000,
    rows_out: int = 995,
    bytes_written: int = 65536,
    partitions_total: int = 4,
    partitions_completed: int = 4,
    commit_id: str | None = "snap-20260101-001",
    data_committed: bool = True,
    failure_reason: str | None = None,
) -> dict[str, Any]:
    return {
        "id": run_id,
        "pipeline_id": pipeline_id,
        "pipeline_name": pipeline_name,
        "connection_id": CONNECTION_ID,
        "sink_id": SINK_ID,
        "policy_id": POLICY_ID,
        "snapshot_id": SNAPSHOT_ID,
        "policy_version_id": POLICY_VERSION_ID,
        "status": status,
        "read_mode": "streaming",
        "stage_id": "stage-001",
        "commit_id": commit_id,
        "key_versions": {"kek-synthetic": 1},
        "rows_in": rows_in,
        "rows_out": rows_out,
        "bytes_written": bytes_written,
        "triggered_by": USER_ID,
        "started_at": "2026-01-01T02:00:00Z",
        "finished_at": "2026-01-01T02:01:30Z"
        if status in {"committed", "failed", "aborted"}
        else None,
        "commit_started_at": "2026-01-01T02:01:20Z" if data_committed else None,
        "commit_finished_at": "2026-01-01T02:01:25Z" if data_committed else None,
        "post_job_started_at": None,
        "wave_order": [["dbo.orders"]],
        "partitions_total": partitions_total,
        "partitions_completed": partitions_completed,
        "data_committed": data_committed,
        "post_job_results": [],
        "destination_namespace_mode": "destination_defined",
        "destination_namespace_format": None,
        "destination_table_prefix": "deid_",
        "include_destination_metadata_columns": True,
        "destination_targets": [
            {
                "source_schema": "dbo",
                "source_table": "orders",
                "destination_namespace": "analytics",
                "destination_table": "deid_orders",
            }
        ],
        "selected_tables": ["dbo.orders"],
        "policy_tables_total": 1,
        "clear_only": False,
        "diagnostic_logging": False,
        "diagnostic_reason": None,
        "diagnostic_expires_at": None,
        "failure_reason": failure_reason,
        "partitions": [
            {
                "id": PARTITION_ROW_ID,
                "run_id": run_id,
                "partition_id": "p0001",
                "table_schema": "dbo",
                "table_name": "orders",
                "spec": {"range": [0, 1000]},
                "status": "completed" if partitions_completed > 0 else "pending",
                "lease_owner": None,
                "lease_expires_at": None,
                "next_attempt_at": None,
                "attempts": 1,
                "max_attempts": 3,
                "checkpoint": None,
                "write_manifest": {
                    "partition_id": "p0001",
                    "rows_in": rows_in,
                    "rows_out": rows_out,
                    "bytes_written": bytes_written,
                    "artifact_ids": ["part-0001.parquet"],
                }
                if partitions_completed > 0
                else None,
                "error_kind": None,
                "error_detail": None,
                "failure_origin": None,
                "error_category": None,
                "started_at": "2026-01-01T02:00:05Z",
                "finished_at": "2026-01-01T02:01:00Z" if partitions_completed > 0 else None,
                "wave_index": 0,
                "attempt_history": [],
                "memory_limit_bytes": None,
            }
        ],
    }


def make_compliance_report_payload(*, run_id: str = RUN_ID) -> dict[str, Any]:
    return {
        "id": REPORT_ID,
        "run_id": run_id,
        "snapshot_hash": "sha256:synthetic-snapshot-hash",
        "policy_version_id": POLICY_VERSION_ID,
        "approver_ids": [USER_ID],
        "key_versions": {"kek-synthetic": 1},
        "column_summary": [
            {
                "table": "dbo.orders",
                "column": "customer_email",
                "classification": "email",
                "rule": {"action": "tokenize"},
            }
        ],
        "row_rule_hits": {"drop_synthetic_test_rows": 5},
        "leak_scan_passed": True,
        "fuzzy_pages_measured": 0,
        "rows_in": 1000,
        "rows_out": 995,
        "report_hash": "sha256:synthetic-report-hash",
        "created_at": "2026-01-01T02:01:31Z",
    }


def make_lineage_payload(*, run_id: str = RUN_ID) -> list[dict[str, Any]]:
    return [
        {
            "id": LINEAGE_ID,
            "run_id": run_id,
            "policy_version_id": POLICY_VERSION_ID,
            "source_table": "dbo.orders",
            "source_column": "customer_email",
            "rule": "tokenize",
            "dest_table": "analytics.deid_orders",
            "dest_column": "customer_email",
            "created_at": "2026-01-01T02:01:31Z",
        }
    ]
