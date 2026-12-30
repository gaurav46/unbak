"""Airflow sensor for monitoring an existing unbak pipeline run."""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any

from airflow.providers.unbak._compat import (
    AirflowException,
    BaseSensorOperator,
    PokeReturnValue,
)
from airflow.providers.unbak.hooks.unbak import UnbakHook
from airflow.providers.unbak.triggers.unbak import UnbakRunTrigger
from unbak_sdk import RunStatus, UnbakError, redact_secrets


class UnbakRunSensor(BaseSensorOperator):
    """Wait for an existing unbak run UUID to reach ``committed``.

    Supports ``poke``, ``reschedule``, and ``deferrable=True`` execution modes.
    """

    template_fields: Sequence[str] = ("run_id",)

    def __init__(
        self,
        *,
        run_id: str,
        unbak_conn_id: str = UnbakHook.default_conn_name,
        deferrable: bool = False,
        abort_on_timeout: bool = False,
        abort_on_cancel: bool = False,
        **kwargs: Any,
    ) -> None:
        super().__init__(**kwargs)
        self.run_id = run_id
        self.unbak_conn_id = unbak_conn_id
        self.deferrable = deferrable
        self.abort_on_timeout = abort_on_timeout
        self.abort_on_cancel = abort_on_cancel
        self._active_run_id: str | None = None

    def _get_hook(self) -> UnbakHook:
        return UnbakHook(unbak_conn_id=self.unbak_conn_id)

    def poke(self, context: Any) -> PokeReturnValue:
        self._active_run_id = str(self.run_id)
        try:
            run = self._get_hook().get_run(self.run_id)
        except UnbakError as exc:
            raise AirflowException(f"Failed to poll unbak run {self.run_id}: {exc}") from None

        self.log.info(
            "unbak run %s status=%s partitions=%d/%d rows_out=%d bytes_written=%d",
            run.id,
            run.status.value,
            run.partitions_completed,
            run.partitions_total,
            run.rows_out,
            run.bytes_written,
        )

        if run.status is RunStatus.COMMITTED:
            self._active_run_id = None
            return PokeReturnValue(is_done=True, xcom_value=run.summary_metadata())

        if run.status in {RunStatus.FAILED, RunStatus.ABORTED}:
            self._active_run_id = None
            suffix = f": {run.failure_reason}" if run.failure_reason else ""
            raise AirflowException(
                f"unbak run {run.id} terminated with status '{run.status.value}'{suffix}"
            )

        return PokeReturnValue(is_done=False)

    def execute(self, context: Any) -> Any:
        if not self.deferrable:
            return super().execute(context)

        self._active_run_id = str(self.run_id)
        result = self.poke(context)
        if result.is_done:
            return result.xcom_value

        self.defer(
            trigger=UnbakRunTrigger(
                run_id=str(self.run_id),
                unbak_conn_id=self.unbak_conn_id,
                poll_interval=float(self.poke_interval),
                timeout=float(self.timeout) if self.timeout is not None else None,
                abort_on_timeout=self.abort_on_timeout,
                abort_on_cancel=self.abort_on_cancel,
            ),
            method_name="execute_complete",
        )
        return None  # pragma: no cover

    def execute_complete(self, context: Any, event: dict[str, Any]) -> dict[str, Any]:
        self._active_run_id = None
        status = event.get("status")
        run_id = str(event.get("run_id", self.run_id))
        summary = event.get("summary")
        if status == "committed":
            if isinstance(summary, dict):
                self.log.info(
                    "unbak run %s committed rows_out=%s bytes_written=%s commit_id=%s",
                    run_id,
                    summary.get("rows_out"),
                    summary.get("bytes_written"),
                    summary.get("commit_id"),
                )
                return summary
            return {"run_id": run_id, "status": "committed"}

        if status in {"failed", "aborted"}:
            reason = event.get("failure_reason")
            suffix = f": {reason}" if reason else ""
            raise AirflowException(f"unbak run {run_id} terminated with status '{status}'{suffix}")

        message = event.get("message") or f"unbak run {run_id} ended with unexpected status '{status}'"
        raise AirflowException(str(message))

    def on_kill(self) -> None:
        """Abort the active unbak run if Airflow cancels this sensor and ``abort_on_cancel=True``."""
        if not self.abort_on_cancel:
            self._active_run_id = None
            return
        run_id = self._active_run_id or str(self.run_id)
        if not run_id:
            return
        self.log.warning("Airflow sensor killed; aborting active unbak run %s", run_id)
        try:
            self._get_hook().abort_run(
                run_id,
                reason="Airflow sensor killed or cancelled",
            )
        except Exception as exc:
            self.log.error(
                "Failed to abort unbak run %s during on_kill: %s",
                run_id,
                redact_secrets(str(exc)),
            )
        finally:
            self._active_run_id = None
