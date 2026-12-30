"""Airflow operator for triggering and monitoring unbak pipeline runs."""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any
from uuid import UUID

from airflow.providers.unbak._compat import AirflowException, BaseOperator
from airflow.providers.unbak.hooks.unbak import UnbakHook
from airflow.providers.unbak.triggers.unbak import UnbakRunTrigger
from unbak_sdk import (
    Run,
    RunStatus,
    StartRunRequest,
    UnbakError,
    UnbakRunAbortedError,
    UnbakRunFailedError,
    UnbakRunTimeoutError,
    redact_secrets,
    validate_positive_float,
)


class UnbakTriggerRunOperator(BaseOperator):
    """Trigger an unbak pipeline run and optionally wait for completion.

    Supports three execution modes:
    - Synchronous polling (default): starts the run and polls until ``committed``.
    - Asynchronous (``asynchronous=True``): starts the run and immediately returns the run UUID.
    - Deferrable (``deferrable=True``): starts the run and defers to :class:`UnbakRunTrigger`.
    """

    template_fields: Sequence[str] = (
        "pipeline_id",
        "snapshot_id",
        "selected_tables",
        "diagnostic_reason",
    )

    def __init__(
        self,
        *,
        pipeline_id: str,
        unbak_conn_id: str = UnbakHook.default_conn_name,
        snapshot_id: str | None = None,
        partition_count: int | None = None,
        selected_tables: list[str] | None = None,
        diagnostic_logging: bool = False,
        diagnostic_reason: str | None = None,
        asynchronous: bool = False,
        deferrable: bool = False,
        poll_interval: float = 5.0,
        timeout: float | None = None,
        abort_on_timeout: bool = True,
        abort_on_cancel: bool = True,
        **kwargs: Any,
    ) -> None:
        super().__init__(**kwargs)
        self.pipeline_id = pipeline_id
        self.unbak_conn_id = unbak_conn_id
        self.snapshot_id = snapshot_id
        self.partition_count = partition_count
        self.selected_tables = selected_tables
        self.diagnostic_logging = diagnostic_logging
        self.diagnostic_reason = diagnostic_reason
        self.asynchronous = asynchronous
        self.deferrable = deferrable
        self.poll_interval = validate_positive_float("poll_interval", poll_interval)
        self.timeout = validate_positive_float("timeout", timeout) if timeout is not None else None
        self.abort_on_timeout = abort_on_timeout
        self.abort_on_cancel = abort_on_cancel
        self._active_run_id: str | None = None

    def _get_hook(self) -> UnbakHook:
        return UnbakHook(unbak_conn_id=self.unbak_conn_id)

    def _build_start_request(self) -> StartRunRequest:
        return StartRunRequest(
            snapshot_id=UUID(self.snapshot_id) if self.snapshot_id else None,
            partition_count=self.partition_count,
            selected_tables=self.selected_tables,
            diagnostic_logging=self.diagnostic_logging,
            diagnostic_reason=self.diagnostic_reason,
        )

    def _log_progress(self, run: Run) -> None:
        self.log.info(
            "unbak run %s status=%s partitions=%d/%d rows_out=%d bytes_written=%d",
            run.id,
            run.status.value,
            run.partitions_completed,
            run.partitions_total,
            run.rows_out,
            run.bytes_written,
        )

    def _log_summary(self, summary: dict[str, Any]) -> None:
        self.log.info(
            "unbak run %s finished status=%s rows_in=%s rows_out=%s bytes_written=%s "
            "partitions=%s/%s commit_id=%s data_committed=%s",
            summary.get("run_id"),
            summary.get("status"),
            summary.get("rows_in"),
            summary.get("rows_out"),
            summary.get("bytes_written"),
            summary.get("partitions_completed"),
            summary.get("partitions_total"),
            summary.get("commit_id"),
            summary.get("data_committed"),
        )

    def execute(self, context: Any) -> str:
        hook = self._get_hook()
        request = self._build_start_request()

        try:
            run = hook.start_run(self.pipeline_id, request=request)
        except UnbakError as exc:
            raise AirflowException(f"Failed to start unbak run for pipeline {self.pipeline_id}: {exc}") from None

        run_id = str(run.id)
        self._active_run_id = run_id
        self.log.info(
            "Started unbak run %s for pipeline %s (status=%s, partitions_total=%d)",
            run_id,
            self.pipeline_id,
            run.status.value,
            run.partitions_total,
        )

        if self.asynchronous:
            self._active_run_id = None
            return run_id

        if run.status is RunStatus.COMMITTED:
            self._active_run_id = None
            self._log_summary(run.summary_metadata())
            return run_id
        if run.status in {RunStatus.FAILED, RunStatus.ABORTED}:
            self._active_run_id = None
            raise AirflowException(
                f"unbak run {run_id} terminated immediately with status '{run.status.value}'"
            )

        if self.deferrable:
            self.defer(
                trigger=UnbakRunTrigger(
                    run_id=run_id,
                    unbak_conn_id=self.unbak_conn_id,
                    poll_interval=self.poll_interval,
                    timeout=self.timeout,
                    abort_on_timeout=self.abort_on_timeout,
                    abort_on_cancel=self.abort_on_cancel,
                ),
                method_name="execute_complete",
            )
            return run_id  # pragma: no cover - defer() always raises TaskDeferred

        try:
            with hook.get_conn() as client:
                final_run = client.wait_for_run(
                    run_id,
                    poll_interval=self.poll_interval,
                    timeout=self.timeout,
                    on_progress=self._log_progress,
                    abort_on_timeout=self.abort_on_timeout,
                    timeout_abort_reason="Airflow task timed out waiting for unbak run",
                )
        except (UnbakRunFailedError, UnbakRunAbortedError, UnbakRunTimeoutError, UnbakError) as exc:
            raise AirflowException(str(exc)) from None
        finally:
            self._active_run_id = None

        self._log_summary(final_run.summary_metadata())
        return run_id

    def execute_complete(self, context: Any, event: dict[str, Any]) -> str:
        """Resume after :class:`UnbakRunTrigger` emits a terminal event."""
        self._active_run_id = None
        status = event.get("status")
        run_id = str(event.get("run_id", ""))
        summary = event.get("summary")
        if isinstance(summary, dict):
            self._log_summary(summary)

        if status == "committed":
            return run_id

        if status in {"failed", "aborted"}:
            reason = event.get("failure_reason")
            suffix = f": {reason}" if reason else ""
            raise AirflowException(f"unbak run {run_id} terminated with status '{status}'{suffix}")

        message = event.get("message") or f"unbak run {run_id} ended with unexpected status '{status}'"
        raise AirflowException(str(message))

    def on_kill(self) -> None:
        """Abort the active unbak run if Airflow cancels or kills this task."""
        if not self.abort_on_cancel or not self._active_run_id:
            self._active_run_id = None
            return
        run_id = self._active_run_id
        self.log.warning("Airflow task killed; aborting active unbak run %s", run_id)
        try:
            self._get_hook().abort_run(
                run_id,
                reason="Airflow task killed or cancelled",
            )
        except Exception as exc:
            self.log.error(
                "Failed to abort unbak run %s during on_kill: %s",
                run_id,
                redact_secrets(str(exc)),
            )
        finally:
            self._active_run_id = None
