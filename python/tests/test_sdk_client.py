"""Unit and mocked-HTTP integration tests for unbak-sdk."""

from __future__ import annotations

import json
from typing import Any

import httpx
import pytest

from conftest import (
    PIPELINE_ID,
    RUN_ID,
    SNAPSHOT_ID,
    TEST_TOKEN,
    make_compliance_report_payload,
    make_lineage_payload,
    make_pipeline_payload,
    make_run_payload,
)
from unbak_sdk import (
    AsyncUnbakClient,
    RetryConfig,
    RunStatus,
    StartRunRequest,
    UnbakAPIError,
    UnbakAuthenticationError,
    UnbakAuthorizationError,
    UnbakClient,
    UnbakConfigError,
    UnbakNotFoundError,
    UnbakRunAbortedError,
    UnbakRunFailedError,
    UnbakRunTimeoutError,
    UnbakServerError,
    UnbakTransportError,
)


def test_url_and_token_security_validation() -> None:
    with pytest.raises(UnbakConfigError, match="query parameters"):
        UnbakClient("https://unbak.example.com?token=secret", TEST_TOKEN)

    with pytest.raises(UnbakConfigError, match="userinfo"):
        UnbakClient("https://user:pass@unbak.example.com", TEST_TOKEN)

    with pytest.raises(UnbakConfigError, match="http or https"):
        UnbakClient("ftp://unbak.example.com", TEST_TOKEN)

    with pytest.raises(UnbakConfigError, match="https for non-loopback"):
        UnbakClient("http://unbak.example.com", TEST_TOKEN)

    with pytest.raises(UnbakConfigError, match="api_token"):
        UnbakClient("https://unbak.example.com", "   ")

    for bad_timeout in (0, -1.0, float("nan"), float("inf")):
        with pytest.raises(UnbakConfigError, match="timeout"):
            UnbakClient("https://unbak.example.com", TEST_TOKEN, timeout=bad_timeout)

    # Loopback http:// hosts are permitted by default
    for loopback_url in ("http://localhost:8080", "http://127.0.0.1:8080", "http://[::1]:8080"):
        with UnbakClient(loopback_url, TEST_TOKEN) as loopback_client:
            assert loopback_client.base_url == loopback_url
            assert loopback_client._client.follow_redirects is False

    # Non-loopback http:// requires explicit allow_http=True
    with UnbakClient("http://unbak.example.com", TEST_TOKEN, allow_http=True) as http_client:
        assert http_client.base_url == "http://unbak.example.com"
        assert http_client._client.follow_redirects is False

    client = UnbakClient("https://unbak.example.com/", TEST_TOKEN)
    assert client.verify is True
    assert client._client.follow_redirects is False
    assert TEST_TOKEN not in repr(client)
    client.close()

    async_client = AsyncUnbakClient("https://unbak.example.com/", TEST_TOKEN)
    assert async_client._client.follow_redirects is False


def test_sync_client_all_endpoints_and_auth_header() -> None:
    seen_requests: list[tuple[str, str, str | None, dict[str, Any] | None]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode()) if request.content else None
        seen_requests.append(
            (request.method, request.url.path, request.headers.get("authorization"), body)
        )
        if request.method == "GET" and request.url.path == "/api/pipelines":
            assert request.url.params.get("q") == "orders"
            return httpx.Response(200, json=[make_pipeline_payload()])
        if request.method == "POST" and request.url.path == f"/api/pipelines/{PIPELINE_ID}/runs":
            return httpx.Response(201, json=make_run_payload(status="planned", data_committed=False))
        if request.method == "GET" and request.url.path == f"/api/runs/{RUN_ID}":
            return httpx.Response(200, json=make_run_payload(status="committed"))
        if request.method == "POST" and request.url.path == f"/api/runs/{RUN_ID}/abort":
            return httpx.Response(200, json=make_run_payload(status="aborted", data_committed=False))
        if request.method == "GET" and request.url.path == f"/api/runs/{RUN_ID}/compliance-report":
            return httpx.Response(200, json=make_compliance_report_payload())
        if request.method == "GET" and request.url.path == f"/api/runs/{RUN_ID}/lineage":
            return httpx.Response(200, json=make_lineage_payload())
        return httpx.Response(404, json={"message": "not found"})

    with UnbakClient(
        "https://unbak.example.com",
        TEST_TOKEN,
        transport=httpx.MockTransport(handler),
    ) as client:
        pipelines = client.list_pipelines(q="orders")
        assert len(pipelines) == 1
        assert str(pipelines[0].id) == PIPELINE_ID

        started = client.start_run(
            PIPELINE_ID,
            StartRunRequest(
                snapshot_id=SNAPSHOT_ID,
                partition_count=4,
                selected_tables=["dbo.orders"],
                diagnostic_logging=True,
                diagnostic_reason="synthetic verification",
            ),
        )
        assert started.status is RunStatus.PLANNED

        fetched = client.get_run(RUN_ID)
        assert fetched.status is RunStatus.COMMITTED

        aborted = client.abort_run(RUN_ID, reason="operator requested cancel")
        assert aborted.status is RunStatus.ABORTED

        report = client.get_compliance_report(RUN_ID)
        assert report.leak_scan_passed is True

        lineage = client.get_run_lineage(RUN_ID)
        assert len(lineage) == 1

    assert all(auth == f"Bearer {TEST_TOKEN}" for _, _, auth, _ in seen_requests)
    start_body = seen_requests[1][3]
    assert start_body == {
        "snapshot_id": SNAPSHOT_ID,
        "partition_count": 4,
        "selected_tables": ["dbo.orders"],
        "diagnostic_logging": True,
        "diagnostic_reason": "synthetic verification",
    }
    abort_body = seen_requests[3][3]
    assert abort_body == {"reason": "operator requested cancel"}


@pytest.mark.parametrize(
    ("status_code", "exc_type"),
    [
        (401, UnbakAuthenticationError),
        (403, UnbakAuthorizationError),
        (404, UnbakNotFoundError),
    ],
)
def test_fail_fast_on_401_403_404_and_redacts_token(
    status_code: int, exc_type: type[Exception]
) -> None:
    attempts = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal attempts
        attempts += 1
        return httpx.Response(
            status_code,
            json={"message": f"Denied with Bearer {TEST_TOKEN}"},
        )

    sleeps: list[float] = []
    with UnbakClient(
        "https://unbak.example.com",
        TEST_TOKEN,
        retry_config=RetryConfig(max_retries=3, initial_delay=0.01, max_delay=0.05),
        transport=httpx.MockTransport(handler),
        sleep_fn=sleeps.append,
    ) as client, pytest.raises(exc_type) as exc_info:
        client.get_run(RUN_ID)

    assert attempts == 1, "401/403/404 must fail fast without retrying"
    assert sleeps == []
    assert TEST_TOKEN not in str(exc_info.value)


def test_retries_5xx_and_transport_errors_with_bounded_backoff() -> None:
    calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        if calls == 1:
            raise httpx.ConnectError("transient network drop")
        if calls == 2:
            return httpx.Response(503, json={"message": "temporarily unavailable"})
        return httpx.Response(200, json=make_run_payload(status="committed"))

    sleeps: list[float] = []
    with UnbakClient(
        "https://unbak.example.com",
        TEST_TOKEN,
        retry_config=RetryConfig(max_retries=3, initial_delay=0.5, max_delay=0.75),
        transport=httpx.MockTransport(handler),
        sleep_fn=sleeps.append,
    ) as client:
        run = client.get_run(RUN_ID)

    assert run.status is RunStatus.COMMITTED
    assert calls == 3
    assert sleeps == [0.5, 0.75]


@pytest.mark.parametrize("failure_mode", ["timeout", "5xx"])
def test_start_run_is_not_retried_on_timeout_or_5xx(failure_mode: str) -> None:
    calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        if failure_mode == "timeout":
            raise httpx.ReadTimeout("read timed out after server accepted request")
        return httpx.Response(503, json={"message": "service unavailable"})

    sleeps: list[float] = []
    expected_exc = UnbakTransportError if failure_mode == "timeout" else UnbakServerError
    with (
        UnbakClient(
            "https://unbak.example.com",
            TEST_TOKEN,
            retry_config=RetryConfig(max_retries=3, initial_delay=0.1, max_delay=1.0),
            transport=httpx.MockTransport(handler),
            sleep_fn=sleeps.append,
        ) as client,
        pytest.raises(expected_exc),
    ):
        client.start_run(PIPELINE_ID)

    assert calls == 1, "Non-idempotent POST start_run must never be retried"
    assert sleeps == []


async def test_async_start_run_is_not_retried_on_timeout_or_5xx() -> None:
    calls = 0

    async def handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        raise httpx.ReadTimeout("read timed out")

    sleeps: list[float] = []

    async def _record_sleep(delay: float) -> None:
        sleeps.append(delay)

    async with AsyncUnbakClient(
        "https://unbak.example.com",
        TEST_TOKEN,
        retry_config=RetryConfig(max_retries=3, initial_delay=0.1, max_delay=1.0),
        transport=httpx.MockTransport(handler),
        sleep_fn=_record_sleep,
    ) as client:
        with pytest.raises(UnbakTransportError):
            await client.start_run(PIPELINE_ID)

    assert calls == 1, "Non-idempotent async POST start_run must never be retried"
    assert sleeps == []


def test_2xx_invalid_json_raises_api_error() -> None:
    with (
        UnbakClient(
            "https://unbak.example.com",
            TEST_TOKEN,
            transport=httpx.MockTransport(
                lambda req: httpx.Response(200, text="<html>upstream proxy</html>")
            ),
        ) as client,
        pytest.raises(UnbakAPIError, match="Invalid JSON"),
    ):
        client.get_run(RUN_ID)


def test_exhausted_5xx_raises_server_error_and_transport_raises_transport_error() -> None:
    with UnbakClient(
        "https://unbak.example.com",
        TEST_TOKEN,
        retry_config=RetryConfig(max_retries=1, initial_delay=0.0, max_delay=0.0),
        transport=httpx.MockTransport(lambda req: httpx.Response(502, text="bad gateway")),
        sleep_fn=lambda _: None,
    ) as client, pytest.raises(UnbakServerError):
        client.get_run(RUN_ID)

    def broken(request: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout(f"timeout with Bearer {TEST_TOKEN}")

    with UnbakClient(
        "https://unbak.example.com",
        TEST_TOKEN,
        retry_config=RetryConfig(max_retries=1, initial_delay=0.0, max_delay=0.0),
        transport=httpx.MockTransport(broken),
        sleep_fn=lambda _: None,
    ) as client:
        with pytest.raises(UnbakTransportError) as exc_info:
            client.get_run(RUN_ID)
        assert TEST_TOKEN not in str(exc_info.value)


def test_wait_for_run_transitions_and_terminal_errors() -> None:
    statuses = iter(["planned", "running", "committing", "post_job", "committed"])

    def handler(request: httpx.Request) -> httpx.Response:
        st = next(statuses)
        return httpx.Response(
            200,
            json=make_run_payload(
                status=st,
                partitions_completed=4 if st in {"committing", "post_job", "committed"} else 2,
                data_committed=st in {"post_job", "committed"},
            ),
        )

    observed: list[str] = []
    with UnbakClient(
        "https://unbak.example.com",
        TEST_TOKEN,
        transport=httpx.MockTransport(handler),
        sleep_fn=lambda _: None,
    ) as client:
        final = client.wait_for_run(
            RUN_ID,
            poll_interval=0.01,
            on_progress=lambda r: observed.append(r.status.value),
        )
        assert final.status is RunStatus.COMMITTED
        assert observed == ["planned", "running", "committing", "post_job", "committed"]

    with (
        UnbakClient(
            "https://unbak.example.com",
            TEST_TOKEN,
            transport=httpx.MockTransport(
                lambda req: httpx.Response(
                    200,
                    json=make_run_payload(
                        status="failed", failure_reason="partition checksum mismatch"
                    ),
                )
            ),
            sleep_fn=lambda _: None,
        ) as client,
        pytest.raises(UnbakRunFailedError, match="partition checksum mismatch"),
    ):
        client.wait_for_run(RUN_ID, poll_interval=0.01)

    with UnbakClient(
        "https://unbak.example.com",
        TEST_TOKEN,
        transport=httpx.MockTransport(
            lambda req: httpx.Response(200, json=make_run_payload(status="aborted"))
        ),
        sleep_fn=lambda _: None,
    ) as client, pytest.raises(UnbakRunAbortedError):
        client.wait_for_run(RUN_ID, poll_interval=0.01)


def test_wait_for_run_timeout_aborts_when_configured() -> None:
    aborted_reasons: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/abort"):
            aborted_reasons.append(json.loads(request.content.decode())["reason"])
            return httpx.Response(200, json=make_run_payload(status="aborted"))
        return httpx.Response(200, json=make_run_payload(status="running", data_committed=False))

    with UnbakClient(
        "https://unbak.example.com",
        TEST_TOKEN,
        transport=httpx.MockTransport(handler),
        sleep_fn=lambda _: None,
    ) as client:
        with pytest.raises(UnbakConfigError, match="poll_interval"):
            client.wait_for_run(RUN_ID, poll_interval=0.0)
        with pytest.raises(UnbakConfigError, match="timeout"):
            client.wait_for_run(RUN_ID, poll_interval=0.01, timeout=0.0)

        with pytest.raises(UnbakRunTimeoutError):
            client.wait_for_run(
                RUN_ID,
                poll_interval=0.001,
                timeout=0.001,
                abort_on_timeout=True,
                timeout_abort_reason="unit test timeout",
            )

    assert aborted_reasons == ["unit test timeout"]


async def test_async_client_retries_and_wait_for_run() -> None:
    calls = 0

    async def handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        if calls == 1:
            return httpx.Response(500, json={"message": "transient"})
        if calls == 2:
            return httpx.Response(200, json=make_run_payload(status="running", data_committed=False))
        return httpx.Response(200, json=make_run_payload(status="committed"))

    async def _no_sleep(_: float) -> None:
        return None

    async with AsyncUnbakClient(
        "https://unbak.example.com",
        TEST_TOKEN,
        retry_config=RetryConfig(max_retries=2, initial_delay=0.0, max_delay=0.0),
        transport=httpx.MockTransport(handler),
        sleep_fn=_no_sleep,
    ) as client:
        assert TEST_TOKEN not in repr(client)
        run = await client.wait_for_run(RUN_ID, poll_interval=0.001)
        assert run.status is RunStatus.COMMITTED
        assert calls == 3
