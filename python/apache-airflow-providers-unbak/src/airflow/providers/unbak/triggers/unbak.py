"""Asynchronous Airflow trigger for deferrable unbak run monitoring."""

from __future__ import annotations

import asyncio
import contextlib
import time
from collections.abc import AsyncIterator
from typing import Any

from airflow.providers.unbak._compat import BaseTrigger, TriggerEvent
from airflow.providers.unbak.hooks.unbak import UnbakHook
from unbak_sdk import RunStatus, UnbakError, redact_secrets, validate_positive_float


class UnbakRunTrigger(BaseTrigger):
    """Deferrable trigger that polls ``GET /api/runs/{id}`` until a terminal state.

    Both ``abort_on_timeout`` and ``abort_on_cancel`` default to ``False`` so
    monitoring triggers do not unexpectedly abort externally managed runs.
    Operators that own the run lifecycle (such as ``UnbakTriggerRunOperator``)
    explicitly opt in by passing ``abort_on_timeout=True`` and
    ``abort_on_cancel=True``.
    """

    def __init__(
        self,
        *,
        run_id: str,
        unbak_conn_id: str = UnbakHook.default_conn_name,
        poll_interval: float = 5.0,
        timeout: float | None = None,
        abort_on_timeout: bool = False,
        abort_on_cancel: bool = False,
    ) -> None:
        super().__init__()
        self.run_id = str(run_id)
        self.unbak_conn_id = unbak_conn_id
        self.poll_interval = validate_positive_float("poll_interval", poll_interval)
        self.timeout = validate_positive_float("timeout", timeout) if timeout is not None else None
        self.abort_on_timeout = abort_on_timeout
        self.abort_on_cancel = abort_on_cancel

    def serialize(self) -> tuple[str, dict[str, Any]]:
        """Serialize trigger classpath and JSON-safe arguments for Airflow triggerer."""
        return (
            "airflow.providers.unbak.triggers.unbak.UnbakRunTrigger",
            {
                "run_id": self.run_id,
                "unbak_conn_id": self.unbak_conn_id,
                "poll_interval": self.poll_interval,
                "timeout": self.timeout,
                "abort_on_timeout": self.abort_on_timeout,
                "abort_on_cancel": self.abort_on_cancel,
            },
        )

    def _get_hook(self) -> UnbakHook:
        return UnbakHook(unbak_conn_id=self.unbak_conn_id)

    async def run(self) -> AsyncIterator[TriggerEvent]:
        """Poll the unbak run until committed, failed, aborted, or timed out."""
        hook = self._get_hook()
        deadline = time.monotonic() + self.timeout if self.timeout is not None else None

        async with hook.get_async_client() as client:
            try:
                while True:
                    run = await client.get_run(self.run_id)
                    summary = run.summary_metadata()
                    if run.status is RunStatus.COMMITTED:
                        yield TriggerEvent(
                            {
                                "status": "committed",
                                "run_id": self.run_id,
                                "summary": summary,
                            }
                        )
                        return
                    if run.status in {RunStatus.FAILED, RunStatus.ABORTED}:
                        yield TriggerEvent(
                            {
                                "status": run.status.value,
                                "run_id": self.run_id,
                                "failure_reason": run.failure_reason,
                                "summary": summary,
                            }
                        )
                        return

                    if deadline is not None and time.monotonic() >= deadline:
                        if self.abort_on_timeout:
                            with contextlib.suppress(UnbakError):
                                await client.abort_run(
                                    self.run_id,
                                    reason="Airflow deferrable trigger timed out waiting for run",
                                )
                        yield TriggerEvent(
                            {
                                "status": "timeout",
                                "run_id": self.run_id,
                                "message": (
                                    f"Timed out waiting for unbak run {self.run_id} "
                                    f"after {self.timeout}s (last status: {run.status.value})"
                                ),
                                "summary": summary,
                            }
                        )
                        return

                    sleep_for = self.poll_interval
                    if deadline is not None:
                        remaining = deadline - time.monotonic()
                        sleep_for = 0.0 if remaining <= 0 else min(self.poll_interval, remaining)
                    await asyncio.sleep(sleep_for)
            except asyncio.CancelledError:
                if self.abort_on_cancel:
                    # Shield best-effort abort from repeated cancellation signals
                    # and bound it to 5s so triggerer shutdown cannot stall.
                    with contextlib.suppress(UnbakError, asyncio.TimeoutError, asyncio.CancelledError):
                        await asyncio.wait_for(
                            asyncio.shield(
                                client.abort_run(
                                    self.run_id,
                                    reason="Airflow deferrable trigger cancelled",
                                )
                            ),
                            timeout=5.0,
                        )
                raise
            except Exception as exc:
                safe_msg = redact_secrets(
                    str(exc),
                    token=getattr(client, "_api_token", None),
                )
                yield TriggerEvent(
                    {
                        "status": "error",
                        "run_id": self.run_id,
                        "message": safe_msg,
                    }
                )
                return
