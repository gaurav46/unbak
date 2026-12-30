"""Unit and mocked-HTTP integration tests for dagster-unbak."""

from __future__ import annotations

import json
import threading
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from unittest.mock import patch

import dagster as dg
import pytest

from conftest import (
    PIPELINE_ID,
    PIPELINE_ID_2,
    REPORT_ID,
    RUN_ID,
    TEST_TOKEN,
    make_compliance_report_payload,
    make_pipeline_payload,
    make_run_payload,
)
from dagster_unbak import (
    UnbakResource,
    UnbakWorkspace,
    build_unbak_assets_definitions,
)

HandlerFn = Callable[[str, str, dict[str, str], dict[str, Any] | None], tuple[int, Any]]


@contextmanager
def _mock_unbak_server(handler_fn: HandlerFn) -> Iterator[str]:
    class _Handler(BaseHTTPRequestHandler):
        def _dispatch(self) -> None:
            length = int(self.headers.get("Content-Length", "0"))
            raw_body = self.rfile.read(length) if length > 0 else b""
            body = json.loads(raw_body.decode("utf-8")) if raw_body else None
            headers = {k.lower(): v for k, v in self.headers.items()}
            status, payload = handler_fn(self.command, self.path, headers, body)
            encoded = json.dumps(payload).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(encoded)))
            self.end_headers()
            self.wfile.write(encoded)

        def do_GET(self) -> None:  # noqa: N802
            self._dispatch()

        def do_POST(self) -> None:  # noqa: N802
            self._dispatch()

        def log_message(self, format: str, *args: object) -> None:
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{port}"
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2.0)


def test_resource_redacts_token_and_workspace_caches_pipelines() -> None:
    list_calls = 0

    def handler(
        method: str, path: str, headers: dict[str, str], body: dict[str, Any] | None
    ) -> tuple[int, Any]:
        nonlocal list_calls
        assert headers.get("authorization") == f"Bearer {TEST_TOKEN}"
        if method == "GET" and path == "/api/pipelines":
            list_calls += 1
            return 200, [
                make_pipeline_payload(pipeline_id=PIPELINE_ID, name="Orders De-ID"),
                make_pipeline_payload(pipeline_id=PIPELINE_ID_2, name="Invoices De-ID"),
            ]
        return 404, {"message": "not found"}

    with _mock_unbak_server(handler) as base_url:
        resource = UnbakResource(
            base_url=base_url,
            api_token=TEST_TOKEN,
            poll_interval=0.01,
        )
        assert TEST_TOKEN not in repr(resource)

        workspace = UnbakWorkspace(resource=resource)
        first = workspace.load_workspace_data()
        second = workspace.load_workspace_data()
        assert first is second
        assert list_calls == 1
        assert [p.name for p in first.pipelines] == ["Invoices De-ID", "Orders De-ID"]

        selected = workspace.select_pipelines(pipeline_ids=[PIPELINE_ID])
        assert len(selected) == 1
        assert str(selected[0].id) == PIPELINE_ID


def test_build_and_materialize_assets_with_metadata_and_upstream_deps() -> None:
    statuses = iter(["planned", "running", "committed"])

    def handler(
        method: str, path: str, headers: dict[str, str], body: dict[str, Any] | None
    ) -> tuple[int, Any]:
        assert headers.get("authorization") == f"Bearer {TEST_TOKEN}"
        if method == "GET" and path == "/api/pipelines":
            return 200, [make_pipeline_payload(pipeline_id=PIPELINE_ID, name="Orders De-ID")]
        if method == "POST" and path == f"/api/pipelines/{PIPELINE_ID}/runs":
            return 201, make_run_payload(
                status="planned",
                partitions_completed=0,
                data_committed=False,
                commit_id=None,
            )
        if method == "GET" and path == f"/api/runs/{RUN_ID}":
            st = next(statuses)
            return 200, make_run_payload(
                status=st,
                partitions_completed=4 if st == "committed" else 2,
                data_committed=st == "committed",
                commit_id="snap-20260101-001" if st == "committed" else None,
            )
        if method == "GET" and path == f"/api/runs/{RUN_ID}/compliance-report":
            return 200, make_compliance_report_payload()
        return 404, {"message": "not found"}

    with _mock_unbak_server(handler) as base_url:
        resource = UnbakResource(
            base_url=base_url,
            api_token=TEST_TOKEN,
            poll_interval=0.001,
        )
        workspace = UnbakWorkspace(resource=resource)
        unbak_assets = build_unbak_assets_definitions(
            workspace=workspace,
            key_prefix=["warehouse", "deid"],
            group_name="unbak_pipelines",
            deps=[dg.AssetKey(["raw", "orders_backup"])],
        )
        assert len(unbak_assets) == 1
        asset_def = unbak_assets[0]
        expected_key = dg.AssetKey(["warehouse", "deid", "orders_de_id"])
        assert expected_key in asset_def.keys
        assert dg.AssetKey(["raw", "orders_backup"]) in asset_def.asset_deps[expected_key]

        result = dg.materialize(
            assets=unbak_assets,
            resources={"unbak": resource},
        )
        assert result.success is True

        materializations = result.get_asset_materialization_events()
        assert len(materializations) == 1
        meta = materializations[0].materialization.metadata
        assert meta["run_id"].value == RUN_ID
        assert meta["status"].value == "committed"
        assert meta["rows_in"].value == 1000
        assert meta["rows_out"].value == 995
        assert meta["bytes_written"].value == 65536
        assert meta["partitions_completed"].value == 4
        assert meta["partitions_total"].value == 4
        assert meta["commit_id"].value == "snap-20260101-001"
        assert meta["data_committed"].value is True
        assert meta["compliance_report_id"].value == REPORT_ID
        assert meta["compliance_report_hash"].value == "sha256:synthetic-report-hash"
        assert all(TEST_TOKEN not in str(v.value) for v in meta.values())


@pytest.mark.parametrize("terminal_status", ["failed", "aborted"])
def test_materialize_fails_cleanly_on_failed_or_aborted_run(terminal_status: str) -> None:
    def handler(
        method: str, path: str, headers: dict[str, str], body: dict[str, Any] | None
    ) -> tuple[int, Any]:
        if method == "GET" and path == "/api/pipelines":
            return 200, [make_pipeline_payload()]
        if method == "POST" and path == f"/api/pipelines/{PIPELINE_ID}/runs":
            return 201, make_run_payload(status="running", data_committed=False, commit_id=None)
        if method == "GET" and path == f"/api/runs/{RUN_ID}":
            return 200, make_run_payload(
                status=terminal_status,
                data_committed=False,
                commit_id=None,
                failure_reason="synthetic terminal failure",
            )
        return 404, {"message": "not found"}

    with _mock_unbak_server(handler) as base_url:
        resource = UnbakResource(
            base_url=base_url,
            api_token=TEST_TOKEN,
            poll_interval=0.001,
        )
        workspace = UnbakWorkspace(resource=resource)
        assets = build_unbak_assets_definitions(workspace=workspace)

        result = dg.materialize(
            assets=assets,
            resources={"unbak": resource},
            raise_on_error=False,
        )
        assert result.success is False
        failure_events = [e for e in result.all_events if e.is_step_failure]
        assert len(failure_events) == 1
        assert "synthetic terminal failure" in str(failure_events[0].step_failure_data)


def test_materialize_aborts_active_run_on_cancellation() -> None:
    aborted_reasons: list[str] = []

    def handler(
        method: str, path: str, headers: dict[str, str], body: dict[str, Any] | None
    ) -> tuple[int, Any]:
        if method == "GET" and path == "/api/pipelines":
            return 200, [make_pipeline_payload()]
        if method == "POST" and path == f"/api/pipelines/{PIPELINE_ID}/runs":
            return 201, make_run_payload(status="running", data_committed=False, commit_id=None)
        if method == "POST" and path == f"/api/runs/{RUN_ID}/abort":
            assert body is not None
            aborted_reasons.append(body["reason"])
            return 200, make_run_payload(status="aborted", data_committed=False)
        return 404, {"message": "not found"}

    with _mock_unbak_server(handler) as base_url:
        resource = UnbakResource(
            base_url=base_url,
            api_token=TEST_TOKEN,
            poll_interval=0.001,
        )
        workspace = UnbakWorkspace(resource=resource)
        assets = build_unbak_assets_definitions(workspace=workspace, abort_on_cancel=True)

        with (
            patch(
                "unbak_sdk.client.UnbakClient.wait_for_run",
                side_effect=KeyboardInterrupt("simulated Dagster cancellation"),
            ),
            pytest.raises(KeyboardInterrupt),
        ):
            dg.materialize(assets=assets, resources={"unbak": resource})

    assert aborted_reasons == ["Dagster asset materialization cancelled"]


def test_resource_validates_run_timeout_and_https_default() -> None:
    from pydantic import ValidationError

    from unbak_sdk import UnbakConfigError

    with pytest.raises(ValidationError):
        UnbakResource(
            base_url="https://unbak.example.com",
            api_token=TEST_TOKEN,
            run_timeout=0.0,
        )

    insecure = UnbakResource(base_url="http://unbak.example.com", api_token=TEST_TOKEN)
    with pytest.raises(UnbakConfigError, match="https"):
        insecure.get_client()

    opt_in = UnbakResource(
        base_url="http://unbak.example.com",
        api_token=TEST_TOKEN,
        allow_http=True,
    )
    with opt_in.get_client() as client:
        assert client.base_url == "http://unbak.example.com"


@pytest.mark.parametrize("report_status", [401, 403])
def test_materialize_does_not_swallow_auth_errors_on_compliance_report(report_status: int) -> None:
    def handler(
        method: str, path: str, headers: dict[str, str], body: dict[str, Any] | None
    ) -> tuple[int, Any]:
        if method == "GET" and path == "/api/pipelines":
            return 200, [make_pipeline_payload()]
        if method == "POST" and path == f"/api/pipelines/{PIPELINE_ID}/runs":
            return 201, make_run_payload(status="committed", data_committed=True)
        if method == "GET" and path == f"/api/runs/{RUN_ID}/compliance-report":
            return report_status, {"message": "permission denied"}
        return 404, {"message": "not found"}

    with _mock_unbak_server(handler) as base_url:
        resource = UnbakResource(base_url=base_url, api_token=TEST_TOKEN, poll_interval=0.01)
        workspace = UnbakWorkspace(resource=resource)
        assets = build_unbak_assets_definitions(workspace=workspace, include_compliance_report=True)

        result = dg.materialize(assets=assets, resources={"unbak": resource}, raise_on_error=False)
        assert result.success is False
        failure_events = [e for e in result.all_events if e.is_step_failure]
        assert len(failure_events) == 1
        assert str(report_status) in str(failure_events[0].step_failure_data)
