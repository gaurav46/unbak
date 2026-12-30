"""Airflow Hook for interacting with the unbak REST API."""

from __future__ import annotations

from typing import Any
from urllib.parse import urlsplit, urlunsplit
from uuid import UUID

import httpx

from airflow.providers.unbak._compat import AirflowException, BaseHook
from unbak_sdk import (
    AsyncUnbakClient,
    ComplianceReport,
    LineageEdge,
    Pipeline,
    RetryConfig,
    Run,
    StartRunRequest,
    UnbakClient,
    UnbakError,
    redact_secrets,
    validate_api_token,
    validate_base_url,
    validate_positive_float,
)


def _format_host_for_netloc(hostname: str) -> str:
    """Bracket raw IPv6 literals when formatting a URL netloc."""
    if ":" in hostname and not (hostname.startswith("[") and hostname.endswith("]")):
        return f"[{hostname}]"
    return hostname


def _build_base_url_from_connection(conn: Any, *, allow_http: bool = False) -> str:
    """Resolve and validate the unbak server base URL from an Airflow Connection."""
    host = (getattr(conn, "host", None) or "").strip()
    schema = (getattr(conn, "schema", None) or "").strip()
    port = getattr(conn, "port", None)

    if not host:
        raise AirflowException(
            f"Airflow connection '{getattr(conn, 'conn_id', 'unknown')}' is missing host (unbak base URL)"
        )

    if "://" in host:
        candidate = host
    else:
        scheme = schema.rstrip(":/") if schema else "https"
        # Bracket bare IPv6 literals (e.g. "::1" or "2001:db8::1") without
        # mangling embedded credentials or paths that must fail validation.
        if (
            host.count(":") >= 2
            and not host.startswith("[")
            and "/" not in host
            and "@" not in host
        ):
            formatted_host = f"[{host}]"
        else:
            formatted_host = host
        candidate = f"{scheme}://{formatted_host}"

    try:
        # Validate host/URL first so embedded userinfo credentials, invalid
        # schemes, or query parameters are never silently stripped before check.
        validated = validate_base_url(candidate, allow_http=allow_http)
        if port is not None:
            parts = urlsplit(validated)
            if parts.port is None:
                hostname = parts.hostname
                if not hostname:
                    raise AirflowException("Invalid unbak connection URL: missing hostname")
                netloc = f"{_format_host_for_netloc(hostname)}:{port}"
                rebuilt = urlunsplit((parts.scheme, netloc, parts.path, parts.query, parts.fragment))
                validated = validate_base_url(rebuilt, allow_http=allow_http)
        return validated
    except (UnbakError, ValueError) as exc:
        raise AirflowException(f"Invalid unbak connection URL: {exc}") from None


def _parse_bool_extra(extra: dict[str, Any], key: str, *, default: bool = False) -> bool:
    raw = extra.get(key, default)
    if isinstance(raw, bool):
        return raw
    if isinstance(raw, str):
        lowered = raw.strip().lower()
        if lowered in {"true", "1", "yes"}:
            return True
        if lowered in {"false", "0", "no"}:
            return False
    return default


def _parse_verify_ssl(extra: dict[str, Any]) -> bool | str:
    ca_bundle = extra.get("ca_bundle")
    if isinstance(ca_bundle, str) and ca_bundle.strip():
        return ca_bundle.strip()
    verify = extra.get("verify_ssl", True)
    if isinstance(verify, bool):
        return verify
    if isinstance(verify, str):
        lowered = verify.strip().lower()
        if lowered in {"true", "1", "yes"}:
            return True
        if lowered in {"false", "0", "no"}:
            return False
        if verify.strip():
            return verify.strip()
    return True


def _parse_retry_config(extra: dict[str, Any]) -> RetryConfig:
    return RetryConfig(
        max_retries=int(extra.get("max_retries", 3)),
        initial_delay=float(extra.get("retry_initial_delay", 0.5)),
        max_delay=float(extra.get("retry_max_delay", 10.0)),
        backoff_multiplier=float(extra.get("retry_backoff_multiplier", 2.0)),
    )


class UnbakHook(BaseHook):
    """Apache Airflow hook backed by the ``unbak`` connection type.

    Connection fields:
    - ``host``: Base URL (e.g. ``https://unbak.example.com``) or hostname.
    - ``schema``: Optional URL scheme (defaults to ``https`` when ``host`` has no scheme).
    - ``port``: Optional server port.
    - ``password``: Personal API Bearer token (never logged).
    - ``extra`` (JSON): Optional ``verify_ssl`` (bool, default ``True``), ``ca_bundle`` (path),
      ``timeout`` (float seconds, default ``30.0``), ``max_retries`` (int, default ``3``).
    """

    conn_name_attr = "unbak_conn_id"
    default_conn_name = "unbak_default"
    conn_type = "unbak"
    hook_name = "unbak"

    def __init__(
        self,
        unbak_conn_id: str = default_conn_name,
        *,
        timeout: float | None = None,
        verify: bool | str | None = None,
        transport: httpx.BaseTransport | None = None,
        async_transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        super().__init__()
        self.unbak_conn_id = unbak_conn_id
        self._timeout_override = timeout
        self._verify_override = verify
        self._transport = transport
        self._async_transport = async_transport

    def _resolve_client_kwargs(self) -> dict[str, Any]:
        conn = self.get_connection(self.unbak_conn_id)
        extra = getattr(conn, "extra_dejson", None) or {}
        if not isinstance(extra, dict):
            extra = {}

        allow_http = _parse_bool_extra(extra, "allow_http", default=False)
        base_url = _build_base_url_from_connection(conn, allow_http=allow_http)
        raw_token = getattr(conn, "password", None) or ""
        try:
            api_token = validate_api_token(raw_token)
        except UnbakError as exc:
            raise AirflowException(
                f"Airflow connection '{self.unbak_conn_id}' is missing a valid Bearer token "
                f"in the password field: {exc}"
            ) from None

        verify = (
            self._verify_override
            if self._verify_override is not None
            else _parse_verify_ssl(extra)
        )
        raw_timeout = (
            self._timeout_override
            if self._timeout_override is not None
            else float(extra.get("timeout", 30.0))
        )
        try:
            timeout = validate_positive_float("timeout", raw_timeout)
            retry_config = _parse_retry_config(extra)
        except UnbakError as exc:
            raise AirflowException(f"Invalid unbak connection settings: {exc}") from None
        return {
            "base_url": base_url,
            "api_token": api_token,
            "verify": verify,
            "allow_http": allow_http,
            "timeout": timeout,
            "retry_config": retry_config,
        }

    def get_conn(self) -> UnbakClient:
        """Create and return a configured synchronous :class:`UnbakClient`."""
        kwargs = self._resolve_client_kwargs()
        return UnbakClient(**kwargs, transport=self._transport)

    def get_async_client(self) -> AsyncUnbakClient:
        """Create and return a configured asynchronous :class:`AsyncUnbakClient`."""
        kwargs = self._resolve_client_kwargs()
        return AsyncUnbakClient(**kwargs, transport=self._async_transport)

    def test_connection(self) -> tuple[bool, str]:
        """Verify connectivity and ``catalog:read`` access via ``GET /api/pipelines``."""
        token: str | None = None
        try:
            kwargs = self._resolve_client_kwargs()
            token = kwargs["api_token"]
            with UnbakClient(**kwargs, transport=self._transport) as client:
                pipelines = client.list_pipelines()
            return True, f"Connection succeeded ({len(pipelines)} pipeline(s) visible)."
        except Exception as exc:
            safe_exc = redact_secrets(str(exc), token=token)
            return False, f"Connection failed: {safe_exc}"

    def list_pipelines(self, **kwargs: Any) -> list[Pipeline]:
        with self.get_conn() as client:
            return client.list_pipelines(**kwargs)

    def start_run(
        self,
        pipeline_id: UUID | str,
        request: StartRunRequest | None = None,
        **kwargs: Any,
    ) -> Run:
        with self.get_conn() as client:
            return client.start_run(pipeline_id, request=request, **kwargs)

    def get_run(self, run_id: UUID | str) -> Run:
        with self.get_conn() as client:
            return client.get_run(run_id)

    def abort_run(self, run_id: UUID | str, *, reason: str) -> Run:
        with self.get_conn() as client:
            return client.abort_run(run_id, reason=reason)

    def get_compliance_report(self, run_id: UUID | str) -> ComplianceReport:
        with self.get_conn() as client:
            return client.get_compliance_report(run_id)

    def get_run_lineage(self, run_id: UUID | str) -> list[LineageEdge]:
        with self.get_conn() as client:
            return client.get_run_lineage(run_id)

    @classmethod
    def get_ui_field_behaviour(cls) -> dict[str, Any]:
        """Customize Airflow UI connection form labels."""
        return {
            "hidden_fields": ["login"],
            "relabeling": {
                "host": "unbak Base URL",
                "password": "API Bearer Token",
                "schema": "URL Scheme (default: https)",
            },
            "placeholders": {
                "host": "https://unbak.example.com",
                "password": "Personal API token with catalog:read and runs:execute",
                "extra": '{"verify_ssl": true, "timeout": 30.0, "max_retries": 3}',
            },
        }
