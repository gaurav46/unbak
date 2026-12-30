"""Synchronous and asynchronous HTTP clients for the unbak REST API."""

from __future__ import annotations

import asyncio
import contextlib
import time
from collections.abc import Awaitable, Callable
from typing import Any
from uuid import UUID

import httpx

from .config import (
    RetryConfig,
    redact_secrets,
    validate_api_token,
    validate_base_url,
    validate_positive_float,
    validate_query_params,
)
from .exceptions import (
    UnbakAPIError,
    UnbakAuthenticationError,
    UnbakAuthorizationError,
    UnbakError,
    UnbakNotFoundError,
    UnbakRunAbortedError,
    UnbakRunFailedError,
    UnbakRunTimeoutError,
    UnbakServerError,
    UnbakTransportError,
)
from .models import (
    AbortRunRequest,
    ComplianceReport,
    LineageEdge,
    Pipeline,
    Run,
    RunStatus,
    StartRunRequest,
)

_FAIL_FAST_STATUS_CODES = frozenset({401, 403, 404})
_SAFE_RETRY_METHODS = frozenset({"GET", "HEAD", "OPTIONS"})


def _extract_error_details(response: httpx.Response, token: str) -> tuple[str, str | None]:
    """Extract a safe, value-free error message and optional error code."""
    error_code: str | None = None
    message = response.reason_phrase or f"HTTP {response.status_code}"
    try:
        payload = response.json()
    except ValueError:
        text = response.text.strip()
        if text:
            message = text[:300]
    else:
        if isinstance(payload, dict):
            raw_msg = payload.get("message") or payload.get("error") or payload.get("detail")
            if isinstance(raw_msg, str) and raw_msg.strip():
                message = raw_msg.strip()[:300]
            raw_code = payload.get("code")
            if isinstance(raw_code, str) and raw_code.strip():
                error_code = raw_code.strip()
    return redact_secrets(message, token=token), error_code


def _build_api_error(
    response: httpx.Response,
    method: str,
    path: str,
    token: str,
) -> UnbakAPIError:
    status = response.status_code
    message, error_code = _extract_error_details(response, token=token)
    kwargs = {"method": method, "path": path, "error_code": error_code}
    if status == 401:
        return UnbakAuthenticationError(status, message, **kwargs)
    if status == 403:
        return UnbakAuthorizationError(status, message, **kwargs)
    if status == 404:
        return UnbakNotFoundError(status, message, **kwargs)
    if 500 <= status < 600:
        return UnbakServerError(status, message, **kwargs)
    return UnbakAPIError(status, message, **kwargs)


def _normalize_uuid(value: UUID | str) -> str:
    return str(UUID(str(value)))


def _build_pipeline_list_params(
    *,
    q: str | None = None,
    schedule_status: str | None = None,
    tag_ids: list[UUID | str] | None = None,
    health_status: str | None = None,
    connection_id: UUID | str | None = None,
    sink_id: UUID | str | None = None,
) -> dict[str, Any]:
    raw: dict[str, Any] = {
        "q": q,
        "schedule_status": schedule_status,
        "health_status": health_status,
        "connection_id": _normalize_uuid(connection_id) if connection_id is not None else None,
        "sink_id": _normalize_uuid(sink_id) if sink_id is not None else None,
    }
    if tag_ids is not None:
        raw["tag_ids"] = ",".join(_normalize_uuid(t) for t in tag_ids)
    return validate_query_params(raw)


def _build_start_run_payload(
    request: StartRunRequest | None = None,
    *,
    snapshot_id: UUID | str | None = None,
    partition_count: int | None = None,
    selected_tables: list[str] | None = None,
    diagnostic_logging: bool = False,
    diagnostic_reason: str | None = None,
) -> dict[str, Any]:
    if request is None:
        request = StartRunRequest(
            snapshot_id=UUID(str(snapshot_id)) if snapshot_id is not None else None,
            partition_count=partition_count,
            selected_tables=selected_tables,
            diagnostic_logging=diagnostic_logging,
            diagnostic_reason=diagnostic_reason,
        )
    return request.model_dump(mode="json", exclude_none=True)


def _raise_for_terminal_run(run: Run) -> Run:
    if run.status is RunStatus.COMMITTED:
        return run
    if run.status is RunStatus.FAILED:
        raise UnbakRunFailedError(run)
    if run.status is RunStatus.ABORTED:
        raise UnbakRunAbortedError(run)
    return run


class UnbakClient:
    """Synchronous typed HTTP client for the unbak REST API."""

    def __init__(
        self,
        base_url: str,
        api_token: str,
        *,
        verify: bool | str = True,
        allow_http: bool = False,
        timeout: float = 30.0,
        retry_config: RetryConfig | None = None,
        transport: httpx.BaseTransport | None = None,
        sleep_fn: Callable[[float], None] = time.sleep,
    ) -> None:
        self.base_url = validate_base_url(base_url, allow_http=allow_http)
        self._api_token = validate_api_token(api_token)
        self.verify = verify
        self.allow_http = allow_http
        self.timeout = validate_positive_float("timeout", timeout)
        self.retry_config = retry_config or RetryConfig()
        self._sleep = sleep_fn
        self._client = httpx.Client(
            base_url=self.base_url,
            verify=verify,
            timeout=self.timeout,
            follow_redirects=False,
            headers={
                "Authorization": f"Bearer {self._api_token}",
                "Accept": "application/json",
                "User-Agent": "unbak-sdk/0.1.0",
            },
            transport=transport,
        )

    def __repr__(self) -> str:
        return f"UnbakClient(base_url={self.base_url!r}, verify={self.verify!r}, timeout={self.timeout!r})"

    def __enter__(self) -> UnbakClient:
        return self

    def __exit__(self, *args: object) -> None:
        self.close()

    def close(self) -> None:
        """Close the underlying HTTP connection pool."""
        self._client.close()

    def _request(
        self,
        method: str,
        path: str,
        *,
        params: dict[str, Any] | None = None,
        json_body: dict[str, Any] | None = None,
        retryable: bool | None = None,
    ) -> Any:
        safe_params = validate_query_params(params)
        is_retryable = method.upper() in _SAFE_RETRY_METHODS if retryable is None else retryable
        max_retries = self.retry_config.max_retries if is_retryable else 0
        max_attempts = max_retries + 1

        for attempt in range(max_attempts):
            try:
                response = self._client.request(
                    method,
                    path,
                    params=safe_params or None,
                    json=json_body,
                )
            except httpx.HTTPError as exc:
                if attempt < max_retries:
                    self._sleep(self.retry_config.delay_for_attempt(attempt))
                    continue
                safe_msg = redact_secrets(str(exc), token=self._api_token)
                raise UnbakTransportError(
                    f"Request failed ({method} {path}): {safe_msg}"
                ) from None

            if 200 <= response.status_code < 300:
                try:
                    return response.json()
                except ValueError:
                    raise UnbakAPIError(
                        response.status_code,
                        "Invalid JSON in successful response body",
                        method=method,
                        path=path,
                    ) from None

            if response.status_code in _FAIL_FAST_STATUS_CODES:
                raise _build_api_error(response, method, path, self._api_token)

            if 500 <= response.status_code < 600:
                if attempt < max_retries:
                    self._sleep(self.retry_config.delay_for_attempt(attempt))
                    continue
                raise _build_api_error(response, method, path, self._api_token)

            raise _build_api_error(response, method, path, self._api_token)

        raise UnbakTransportError(f"Request exhausted retries ({method} {path})")

    def list_pipelines(
        self,
        *,
        q: str | None = None,
        schedule_status: str | None = None,
        tag_ids: list[UUID | str] | None = None,
        health_status: str | None = None,
        connection_id: UUID | str | None = None,
        sink_id: UUID | str | None = None,
    ) -> list[Pipeline]:
        """List pipelines via ``GET /api/pipelines``."""
        params = _build_pipeline_list_params(
            q=q,
            schedule_status=schedule_status,
            tag_ids=tag_ids,
            health_status=health_status,
            connection_id=connection_id,
            sink_id=sink_id,
        )
        data = self._request("GET", "/api/pipelines", params=params)
        return [Pipeline.model_validate(item) for item in data]

    def start_run(
        self,
        pipeline_id: UUID | str,
        request: StartRunRequest | None = None,
        *,
        snapshot_id: UUID | str | None = None,
        partition_count: int | None = None,
        selected_tables: list[str] | None = None,
        diagnostic_logging: bool = False,
        diagnostic_reason: str | None = None,
    ) -> Run:
        """Start a pipeline run via ``POST /api/pipelines/{id}/runs``."""
        pid = _normalize_uuid(pipeline_id)
        payload = _build_start_run_payload(
            request,
            snapshot_id=snapshot_id,
            partition_count=partition_count,
            selected_tables=selected_tables,
            diagnostic_logging=diagnostic_logging,
            diagnostic_reason=diagnostic_reason,
        )
        data = self._request(
            "POST",
            f"/api/pipelines/{pid}/runs",
            json_body=payload,
            retryable=False,
        )
        return Run.model_validate(data)

    def get_run(self, run_id: UUID | str) -> Run:
        """Fetch run state and partition progress via ``GET /api/runs/{id}``."""
        rid = _normalize_uuid(run_id)
        data = self._request("GET", f"/api/runs/{rid}")
        return Run.model_validate(data)

    def abort_run(self, run_id: UUID | str, *, reason: str) -> Run:
        """Abort an active run via ``POST /api/runs/{id}/abort``."""
        rid = _normalize_uuid(run_id)
        req = AbortRunRequest(reason=reason)
        data = self._request(
            "POST",
            f"/api/runs/{rid}/abort",
            json_body=req.model_dump(mode="json"),
            retryable=True,
        )
        return Run.model_validate(data)

    def get_compliance_report(self, run_id: UUID | str) -> ComplianceReport:
        """Fetch a committed run's compliance report via ``GET /api/runs/{id}/compliance-report``."""
        rid = _normalize_uuid(run_id)
        data = self._request("GET", f"/api/runs/{rid}/compliance-report")
        return ComplianceReport.model_validate(data)

    def get_run_lineage(self, run_id: UUID | str) -> list[LineageEdge]:
        """Fetch column lineage edges for a run via ``GET /api/runs/{id}/lineage``."""
        rid = _normalize_uuid(run_id)
        data = self._request("GET", f"/api/runs/{rid}/lineage")
        return [LineageEdge.model_validate(item) for item in data]

    def wait_for_run(
        self,
        run_id: UUID | str,
        *,
        poll_interval: float = 5.0,
        timeout: float | None = None,
        on_progress: Callable[[Run], None] | None = None,
        abort_on_timeout: bool = False,
        timeout_abort_reason: str = "Timed out waiting for run completion",
    ) -> Run:
        """Poll ``GET /api/runs/{id}`` until the run reaches a terminal state."""
        rid = _normalize_uuid(run_id)
        poll_interval = validate_positive_float("poll_interval", poll_interval)
        if timeout is not None:
            timeout = validate_positive_float("timeout", timeout)
        deadline = time.monotonic() + timeout if timeout is not None else None
        last_status: str | None = None

        while True:
            run = self.get_run(rid)
            last_status = run.status.value
            if on_progress is not None:
                on_progress(run)

            if run.status.is_terminal:
                return _raise_for_terminal_run(run)

            if deadline is not None and time.monotonic() >= deadline:
                if abort_on_timeout:
                    with contextlib.suppress(UnbakError):
                        self.abort_run(rid, reason=timeout_abort_reason)
                raise UnbakRunTimeoutError(rid, timeout or 0.0, last_status=last_status)

            sleep_for = poll_interval
            if deadline is not None:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    if abort_on_timeout:
                        with contextlib.suppress(UnbakError):
                            self.abort_run(rid, reason=timeout_abort_reason)
                    raise UnbakRunTimeoutError(rid, timeout or 0.0, last_status=last_status)
                sleep_for = min(poll_interval, remaining)
            self._sleep(sleep_for)


class AsyncUnbakClient:
    """Asynchronous typed HTTP client for the unbak REST API."""

    def __init__(
        self,
        base_url: str,
        api_token: str,
        *,
        verify: bool | str = True,
        allow_http: bool = False,
        timeout: float = 30.0,
        retry_config: RetryConfig | None = None,
        transport: httpx.AsyncBaseTransport | None = None,
        sleep_fn: Callable[[float], Awaitable[None]] = asyncio.sleep,
    ) -> None:
        self.base_url = validate_base_url(base_url, allow_http=allow_http)
        self._api_token = validate_api_token(api_token)
        self.verify = verify
        self.allow_http = allow_http
        self.timeout = validate_positive_float("timeout", timeout)
        self.retry_config = retry_config or RetryConfig()
        self._sleep = sleep_fn
        self._client = httpx.AsyncClient(
            base_url=self.base_url,
            verify=verify,
            timeout=self.timeout,
            follow_redirects=False,
            headers={
                "Authorization": f"Bearer {self._api_token}",
                "Accept": "application/json",
                "User-Agent": "unbak-sdk/0.1.0",
            },
            transport=transport,
        )

    def __repr__(self) -> str:
        return (
            f"AsyncUnbakClient(base_url={self.base_url!r}, "
            f"verify={self.verify!r}, timeout={self.timeout!r})"
        )

    async def __aenter__(self) -> AsyncUnbakClient:
        return self

    async def __aexit__(self, *args: object) -> None:
        await self.aclose()

    async def aclose(self) -> None:
        """Close the underlying async HTTP connection pool."""
        await self._client.aclose()

    async def _request(
        self,
        method: str,
        path: str,
        *,
        params: dict[str, Any] | None = None,
        json_body: dict[str, Any] | None = None,
        retryable: bool | None = None,
    ) -> Any:
        safe_params = validate_query_params(params)
        is_retryable = method.upper() in _SAFE_RETRY_METHODS if retryable is None else retryable
        max_retries = self.retry_config.max_retries if is_retryable else 0
        max_attempts = max_retries + 1

        for attempt in range(max_attempts):
            try:
                response = await self._client.request(
                    method,
                    path,
                    params=safe_params or None,
                    json=json_body,
                )
            except httpx.HTTPError as exc:
                if attempt < max_retries:
                    await self._sleep(self.retry_config.delay_for_attempt(attempt))
                    continue
                safe_msg = redact_secrets(str(exc), token=self._api_token)
                raise UnbakTransportError(
                    f"Request failed ({method} {path}): {safe_msg}"
                ) from None

            if 200 <= response.status_code < 300:
                try:
                    return response.json()
                except ValueError:
                    raise UnbakAPIError(
                        response.status_code,
                        "Invalid JSON in successful response body",
                        method=method,
                        path=path,
                    ) from None

            if response.status_code in _FAIL_FAST_STATUS_CODES:
                raise _build_api_error(response, method, path, self._api_token)

            if 500 <= response.status_code < 600:
                if attempt < max_retries:
                    await self._sleep(self.retry_config.delay_for_attempt(attempt))
                    continue
                raise _build_api_error(response, method, path, self._api_token)

            raise _build_api_error(response, method, path, self._api_token)

        raise UnbakTransportError(f"Request exhausted retries ({method} {path})")

    async def list_pipelines(
        self,
        *,
        q: str | None = None,
        schedule_status: str | None = None,
        tag_ids: list[UUID | str] | None = None,
        health_status: str | None = None,
        connection_id: UUID | str | None = None,
        sink_id: UUID | str | None = None,
    ) -> list[Pipeline]:
        """List pipelines via ``GET /api/pipelines``."""
        params = _build_pipeline_list_params(
            q=q,
            schedule_status=schedule_status,
            tag_ids=tag_ids,
            health_status=health_status,
            connection_id=connection_id,
            sink_id=sink_id,
        )
        data = await self._request("GET", "/api/pipelines", params=params)
        return [Pipeline.model_validate(item) for item in data]

    async def start_run(
        self,
        pipeline_id: UUID | str,
        request: StartRunRequest | None = None,
        *,
        snapshot_id: UUID | str | None = None,
        partition_count: int | None = None,
        selected_tables: list[str] | None = None,
        diagnostic_logging: bool = False,
        diagnostic_reason: str | None = None,
    ) -> Run:
        """Start a pipeline run via ``POST /api/pipelines/{id}/runs``."""
        pid = _normalize_uuid(pipeline_id)
        payload = _build_start_run_payload(
            request,
            snapshot_id=snapshot_id,
            partition_count=partition_count,
            selected_tables=selected_tables,
            diagnostic_logging=diagnostic_logging,
            diagnostic_reason=diagnostic_reason,
        )
        data = await self._request(
            "POST",
            f"/api/pipelines/{pid}/runs",
            json_body=payload,
            retryable=False,
        )
        return Run.model_validate(data)

    async def get_run(self, run_id: UUID | str) -> Run:
        """Fetch run state and partition progress via ``GET /api/runs/{id}``."""
        rid = _normalize_uuid(run_id)
        data = await self._request("GET", f"/api/runs/{rid}")
        return Run.model_validate(data)

    async def abort_run(self, run_id: UUID | str, *, reason: str) -> Run:
        """Abort an active run via ``POST /api/runs/{id}/abort``."""
        rid = _normalize_uuid(run_id)
        req = AbortRunRequest(reason=reason)
        data = await self._request(
            "POST",
            f"/api/runs/{rid}/abort",
            json_body=req.model_dump(mode="json"),
            retryable=True,
        )
        return Run.model_validate(data)

    async def get_compliance_report(self, run_id: UUID | str) -> ComplianceReport:
        """Fetch a committed run's compliance report via ``GET /api/runs/{id}/compliance-report``."""
        rid = _normalize_uuid(run_id)
        data = await self._request("GET", f"/api/runs/{rid}/compliance-report")
        return ComplianceReport.model_validate(data)

    async def get_run_lineage(self, run_id: UUID | str) -> list[LineageEdge]:
        """Fetch column lineage edges for a run via ``GET /api/runs/{id}/lineage``."""
        rid = _normalize_uuid(run_id)
        data = await self._request("GET", f"/api/runs/{rid}/lineage")
        return [LineageEdge.model_validate(item) for item in data]

    async def wait_for_run(
        self,
        run_id: UUID | str,
        *,
        poll_interval: float = 5.0,
        timeout: float | None = None,
        on_progress: Callable[[Run], Awaitable[None] | None] | None = None,
        abort_on_timeout: bool = False,
        timeout_abort_reason: str = "Timed out waiting for run completion",
    ) -> Run:
        """Poll ``GET /api/runs/{id}`` asynchronously until a terminal state is reached."""
        rid = _normalize_uuid(run_id)
        poll_interval = validate_positive_float("poll_interval", poll_interval)
        if timeout is not None:
            timeout = validate_positive_float("timeout", timeout)
        deadline = time.monotonic() + timeout if timeout is not None else None
        last_status: str | None = None

        while True:
            run = await self.get_run(rid)
            last_status = run.status.value
            if on_progress is not None:
                res = on_progress(run)
                if res is not None:
                    await res

            if run.status.is_terminal:
                return _raise_for_terminal_run(run)

            if deadline is not None and time.monotonic() >= deadline:
                if abort_on_timeout:
                    with contextlib.suppress(UnbakError):
                        await self.abort_run(rid, reason=timeout_abort_reason)
                raise UnbakRunTimeoutError(rid, timeout or 0.0, last_status=last_status)

            sleep_for = poll_interval
            if deadline is not None:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    if abort_on_timeout:
                        with contextlib.suppress(UnbakError):
                            await self.abort_run(rid, reason=timeout_abort_reason)
                    raise UnbakRunTimeoutError(rid, timeout or 0.0, last_status=last_status)
                sleep_for = min(poll_interval, remaining)
            await self._sleep(sleep_for)
