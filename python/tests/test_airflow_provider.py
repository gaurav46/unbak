"""Unit and mocked-HTTP integration tests for apache-airflow-providers-unbak."""

from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace
from typing import Any
from unittest.mock import patch

import httpx
import pytest

from airflow.providers.unbak import (
    UnbakHook,
    UnbakRunSensor,
    UnbakRunTrigger,
    UnbakTriggerRunOperator,
)
from airflow.providers.unbak._compat import AirflowException, TaskDeferred
from airflow.providers.unbak.get_provider_info import get_provider_info
from conftest import (
    PIPELINE_ID,
    RUN_ID,
    TEST_TOKEN,
    make_pipeline_payload,
    make_run_payload,
)


def _fake_connection(
    *,
    host: str = "https://unbak.example.com",
    schema: str | None = None,
    port: int | None = None,
    password: str = TEST_TOKEN,
    extra: dict[str, Any] | None = None,
) -> SimpleNamespace:
    return SimpleNamespace(
        conn_id="unbak_default",
        host=host,
        schema=schema,
        port=port,
        password=password,
        extra_dejson=extra or {},
    )


def test_provider_info_metadata() -> None:
    info = get_provider_info()
    assert info["package-name"] == "apache-airflow-providers-unbak"
    assert info["connection-types"][0]["connection-type"] == "unbak"
    assert "airflow.providers.unbak.hooks.unbak.UnbakHook" in info["hook-class-names"]


def test_hook_connection_parsing_tls_defaults_and_test_connection() -> None:
    transport = httpx.MockTransport(
        lambda req: httpx.Response(200, json=[make_pipeline_payload()])
    )
    hook = UnbakHook(unbak_conn_id="unbak_default", transport=transport)

    with patch.object(
        hook,
        "get_connection",
        return_value=_fake_connection(
            host="unbak.example.com",
            schema="https",
            port=8443,
            extra={"timeout": 15.0, "max_retries": 2},
        ),
    ):
        client = hook.get_conn()
        assert client.base_url == "https://unbak.example.com:8443"
        assert client.verify is True
        assert client.timeout == 15.0
        assert TEST_TOKEN not in repr(client)
        client.close()

        ok, msg = hook.test_connection()
        assert ok is True
        assert "1 pipeline(s)" in msg
        assert TEST_TOKEN not in msg


def test_hook_rejects_query_credentials_and_missing_password() -> None:
    hook = UnbakHook(unbak_conn_id="unbak_default")
    with (
        patch.object(
            hook,
            "get_connection",
            return_value=_fake_connection(host="https://unbak.example.com?token=leak"),
        ),
        pytest.raises(AirflowException, match="Invalid unbak connection URL"),
    ):
        hook.get_conn()

    with (
        patch.object(
            hook,
            "get_connection",
            return_value=_fake_connection(password=""),
        ),
        pytest.raises(AirflowException, match="Bearer token"),
    ):
        hook.get_conn()


def test_hook_url_builder_validates_userinfo_ipv6_ports_and_https() -> None:
    hook = UnbakHook(unbak_conn_id="unbak_default")

    # Embedded userinfo must NOT be silently stripped when port is also set
    with (
        patch.object(
            hook,
            "get_connection",
            return_value=_fake_connection(
                host="https://user:pass@unbak.example.com",
                port=8443,
            ),
        ),
        pytest.raises(AirflowException, match="userinfo"),
    ):
        hook.get_conn()

    # Non-loopback http:// rejected unless allow_http=True
    with (
        patch.object(
            hook,
            "get_connection",
            return_value=_fake_connection(host="http://unbak.example.com"),
        ),
        pytest.raises(AirflowException, match="https"),
    ):
        hook.get_conn()

    # IPv6 literal with explicit scheme and separate port
    with patch.object(
        hook,
        "get_connection",
        return_value=_fake_connection(host="https://[::1]", port=8443),
    ), hook.get_conn() as client:
        assert client.base_url == "https://[::1]:8443"

    # Bare IPv6 loopback host with http scheme and port
    with patch.object(
        hook,
        "get_connection",
        return_value=_fake_connection(host="::1", schema="http", port=8080),
    ), hook.get_conn() as client:
        assert client.base_url == "http://[::1]:8080"

    # Existing port in URL is preserved; path containing :port does not prevent appending port
    with patch.object(
        hook,
        "get_connection",
        return_value=_fake_connection(host="https://unbak.example.com:9000", port=8443),
    ), hook.get_conn() as client:
        assert client.base_url == "https://unbak.example.com:9000"

    with patch.object(
        hook,
        "get_connection",
        return_value=_fake_connection(host="https://unbak.example.com/v1:8443", port=8443),
    ), hook.get_conn() as client:
        assert client.base_url == "https://unbak.example.com:8443/v1:8443"

    # Non-positive timeout in extra is rejected
    with (
        patch.object(
            hook,
            "get_connection",
            return_value=_fake_connection(extra={"timeout": 0}),
        ),
        pytest.raises(AirflowException, match="timeout"),
    ):
        hook.get_conn()


async def test_hook_and_trigger_redact_secrets_from_unexpected_exceptions() -> None:
    def exploding_handler(request: httpx.Request) -> httpx.Response:
        raise RuntimeError(f"unexpected failure with Bearer {TEST_TOKEN} and raw={TEST_TOKEN}")

    hook = UnbakHook(transport=httpx.MockTransport(exploding_handler))
    with patch.object(hook, "get_connection", return_value=_fake_connection()):
        ok, msg = hook.test_connection()
        assert ok is False
        assert TEST_TOKEN not in msg
        assert "[REDACTED]" in msg

    async def async_exploding_handler(request: httpx.Request) -> httpx.Response:
        raise RuntimeError(f"trigger crash Bearer {TEST_TOKEN} raw={TEST_TOKEN}")

    async_hook = UnbakHook(async_transport=httpx.MockTransport(async_exploding_handler))
    trigger = UnbakRunTrigger(run_id=RUN_ID, poll_interval=0.01)
    with (
        patch.object(async_hook, "get_connection", return_value=_fake_connection()),
        patch.object(trigger, "_get_hook", return_value=async_hook),
    ):
        events = [ev async for ev in trigger.run()]

    assert len(events) == 1
    assert events[0].payload["status"] == "error"
    assert TEST_TOKEN not in events[0].payload["message"]
    assert "[REDACTED]" in events[0].payload["message"]


def test_operator_sync_mode_committed_failed_aborted_timeout_and_on_kill() -> None:
    statuses = iter(["planned", "running", "committed"])
    aborted: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "POST" and request.url.path == f"/api/pipelines/{PIPELINE_ID}/runs":
            body = json.loads(request.content.decode())
            assert body["partition_count"] == 8
            assert body["selected_tables"] == ["dbo.orders"]
            return httpx.Response(201, json=make_run_payload(status="planned", data_committed=False))
        if request.method == "GET" and request.url.path == f"/api/runs/{RUN_ID}":
            st = next(statuses)
            return httpx.Response(200, json=make_run_payload(status=st))
        if request.method == "POST" and request.url.path == f"/api/runs/{RUN_ID}/abort":
            aborted.append(json.loads(request.content.decode())["reason"])
            return httpx.Response(200, json=make_run_payload(status="aborted"))
        return httpx.Response(404)

    hook = UnbakHook(transport=httpx.MockTransport(handler))
    op = UnbakTriggerRunOperator(
        task_id="trigger_sync",
        pipeline_id=PIPELINE_ID,
        partition_count=8,
        selected_tables=["dbo.orders"],
        poll_interval=0.001,
    )
    with (
        patch.object(hook, "get_connection", return_value=_fake_connection()),
        patch.object(op, "_get_hook", return_value=hook),
    ):
        returned_id = op.execute(context={})
        assert returned_id == RUN_ID

    # Failed run raises AirflowException
    fail_hook = UnbakHook(
        transport=httpx.MockTransport(
            lambda req: httpx.Response(
                201 if req.method == "POST" else 200,
                json=make_run_payload(
                    status="running" if req.method == "POST" else "failed",
                    failure_reason="sink write failed",
                ),
            )
        )
    )
    fail_op = UnbakTriggerRunOperator(
        task_id="trigger_fail", pipeline_id=PIPELINE_ID, poll_interval=0.001
    )
    with (
        patch.object(fail_hook, "get_connection", return_value=_fake_connection()),
        patch.object(fail_op, "_get_hook", return_value=fail_hook),
        pytest.raises(AirflowException, match="sink write failed"),
    ):
        fail_op.execute(context={})

    # Timeout aborts run and raises AirflowException
    timeout_op = UnbakTriggerRunOperator(
        task_id="trigger_timeout",
        pipeline_id=PIPELINE_ID,
        poll_interval=0.001,
        timeout=0.001,
        abort_on_timeout=True,
    )
    timeout_aborts: list[str] = []

    def timeout_handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/abort"):
            timeout_aborts.append(json.loads(request.content.decode())["reason"])
            return httpx.Response(200, json=make_run_payload(status="aborted"))
        return httpx.Response(
            201 if request.method == "POST" else 200,
            json=make_run_payload(status="running", data_committed=False),
        )

    timeout_hook = UnbakHook(transport=httpx.MockTransport(timeout_handler))
    with (
        patch.object(timeout_hook, "get_connection", return_value=_fake_connection()),
        patch.object(timeout_op, "_get_hook", return_value=timeout_hook),
        pytest.raises(AirflowException, match="Timed out"),
    ):
        timeout_op.execute(context={})
    assert len(timeout_aborts) == 1

    # on_kill aborts active run
    kill_op = UnbakTriggerRunOperator(task_id="trigger_kill", pipeline_id=PIPELINE_ID)
    kill_op._active_run_id = RUN_ID
    with (
        patch.object(hook, "get_connection", return_value=_fake_connection()),
        patch.object(kill_op, "_get_hook", return_value=hook),
    ):
        kill_op.on_kill()
    assert len(aborted) == 1


def test_operator_asynchronous_and_deferrable_modes() -> None:
    hook = UnbakHook(
        transport=httpx.MockTransport(
            lambda req: httpx.Response(
                201, json=make_run_payload(status="planned", data_committed=False)
            )
        )
    )

    # Asynchronous fire-and-forget returns run UUID immediately
    async_op = UnbakTriggerRunOperator(
        task_id="trigger_async", pipeline_id=PIPELINE_ID, asynchronous=True
    )
    with (
        patch.object(hook, "get_connection", return_value=_fake_connection()),
        patch.object(async_op, "_get_hook", return_value=hook),
    ):
        assert async_op.execute(context={}) == RUN_ID

    # Deferrable mode raises TaskDeferred with UnbakRunTrigger
    defer_op = UnbakTriggerRunOperator(
        task_id="trigger_defer",
        pipeline_id=PIPELINE_ID,
        deferrable=True,
        poll_interval=2.0,
        timeout=120.0,
    )
    with (
        patch.object(hook, "get_connection", return_value=_fake_connection()),
        patch.object(defer_op, "_get_hook", return_value=hook),
        pytest.raises(TaskDeferred) as deferred_exc,
    ):
        defer_op.execute(context={})

    trigger = deferred_exc.value.trigger
    assert isinstance(trigger, UnbakRunTrigger)
    classpath, kwargs = trigger.serialize()
    assert classpath == "airflow.providers.unbak.triggers.unbak.UnbakRunTrigger"
    assert kwargs["run_id"] == RUN_ID
    assert kwargs["poll_interval"] == 2.0

    # execute_complete handles committed, failed, aborted, timeout
    assert (
        defer_op.execute_complete(
            context={},
            event={"status": "committed", "run_id": RUN_ID, "summary": {"run_id": RUN_ID}},
        )
        == RUN_ID
    )
    with pytest.raises(AirflowException, match="failed"):
        defer_op.execute_complete(
            context={},
            event={"status": "failed", "run_id": RUN_ID, "failure_reason": "policy error"},
        )
    with pytest.raises(AirflowException, match="aborted"):
        defer_op.execute_complete(
            context={},
            event={"status": "aborted", "run_id": RUN_ID},
        )


async def test_unbak_run_trigger_committed_failed_timeout_and_cancel() -> None:
    statuses = iter(["running", "committed"])

    async def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json=make_run_payload(status=next(statuses)))

    hook = UnbakHook(async_transport=httpx.MockTransport(handler))
    trigger = UnbakRunTrigger(run_id=RUN_ID, poll_interval=0.001)
    assert trigger.abort_on_cancel is False
    assert trigger.abort_on_timeout is False
    with (
        patch.object(hook, "get_connection", return_value=_fake_connection()),
        patch.object(trigger, "_get_hook", return_value=hook),
    ):
        events = [ev async for ev in trigger.run()]

    assert len(events) == 1
    assert events[0].payload["status"] == "committed"
    assert events[0].payload["summary"]["rows_out"] == 995

    # Cancellation aborts run
    aborted: list[str] = []

    async def slow_handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/abort"):
            aborted.append(json.loads(request.content.decode())["reason"])
            return httpx.Response(200, json=make_run_payload(status="aborted"))
        return httpx.Response(200, json=make_run_payload(status="running", data_committed=False))

    cancel_hook = UnbakHook(async_transport=httpx.MockTransport(slow_handler))
    cancel_trigger = UnbakRunTrigger(run_id=RUN_ID, poll_interval=10.0, abort_on_cancel=True)
    with (
        patch.object(cancel_hook, "get_connection", return_value=_fake_connection()),
        patch.object(cancel_trigger, "_get_hook", return_value=cancel_hook),
    ):
        gen = cancel_trigger.run()
        task = asyncio.create_task(gen.__anext__())
        await asyncio.sleep(0.05)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    assert len(aborted) == 1


def test_sensor_poke_reschedule_deferrable_and_on_kill() -> None:
    statuses = iter(["running", "committed"])
    aborted: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/abort"):
            aborted.append(json.loads(request.content.decode())["reason"])
            return httpx.Response(200, json=make_run_payload(status="aborted"))
        return httpx.Response(200, json=make_run_payload(status=next(statuses)))

    hook = UnbakHook(transport=httpx.MockTransport(handler))
    sensor = UnbakRunSensor(task_id="wait_run", run_id=RUN_ID, mode="reschedule", poke_interval=1.0)
    assert sensor.abort_on_cancel is False
    assert sensor.abort_on_timeout is False
    with (
        patch.object(hook, "get_connection", return_value=_fake_connection()),
        patch.object(sensor, "_get_hook", return_value=hook),
    ):
        first = sensor.poke(context={})
        assert first.is_done is False
        second = sensor.poke(context={})
        assert second.is_done is True
        assert second.xcom_value["commit_id"] == "snap-20260101-001"

    # Deferrable sensor defers with safe abort_on_cancel=False / abort_on_timeout=False defaults
    running_hook = UnbakHook(
        transport=httpx.MockTransport(
            lambda req: httpx.Response(
                200, json=make_run_payload(status="running", data_committed=False)
            )
        )
    )
    defer_sensor = UnbakRunSensor(
        task_id="wait_defer", run_id=RUN_ID, deferrable=True, poke_interval=1.0
    )
    with (
        patch.object(running_hook, "get_connection", return_value=_fake_connection()),
        patch.object(defer_sensor, "_get_hook", return_value=running_hook),
        pytest.raises(TaskDeferred) as deferred_exc,
    ):
        defer_sensor.execute(context={})
    assert deferred_exc.value.trigger.abort_on_cancel is False
    assert deferred_exc.value.trigger.abort_on_timeout is False

    # on_kill does NOT abort external runs by default
    with (
        patch.object(hook, "get_connection", return_value=_fake_connection()),
        patch.object(sensor, "_get_hook", return_value=hook),
    ):
        sensor.on_kill()
    assert aborted == []

    # on_kill DOES abort when abort_on_cancel=True is explicitly requested
    aborting_sensor = UnbakRunSensor(
        task_id="wait_abort",
        run_id=RUN_ID,
        abort_on_cancel=True,
    )
    with (
        patch.object(hook, "get_connection", return_value=_fake_connection()),
        patch.object(aborting_sensor, "_get_hook", return_value=hook),
    ):
        aborting_sensor.on_kill()
    assert len(aborted) == 1
