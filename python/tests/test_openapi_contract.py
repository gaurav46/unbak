"""Contract tests validating unbak-sdk models against docs/api/openapi.json."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest
from pydantic import BaseModel

from conftest import (
    make_compliance_report_payload,
    make_lineage_payload,
    make_pipeline_payload,
    make_run_payload,
)
from unbak_sdk import (
    AbortRunRequest,
    ComplianceReport,
    LineageEdge,
    Pipeline,
    Run,
    RunStatus,
    StartRunRequest,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
OPENAPI_PATH = REPO_ROOT / "docs" / "api" / "openapi.json"


@pytest.fixture(scope="module")
def openapi_spec() -> dict[str, Any]:
    assert OPENAPI_PATH.is_file(), f"OpenAPI spec not found at {OPENAPI_PATH}"
    return json.loads(OPENAPI_PATH.read_text(encoding="utf-8"))


def test_required_operations_exist_with_expected_methods_and_refs(
    openapi_spec: dict[str, Any],
) -> None:
    paths = openapi_spec["paths"]

    expected_ops = {
        ("/api/pipelines", "get"): ("listPipelines", None, "200"),
        ("/api/pipelines/{id}/runs", "post"): ("startRun", "StartRunRequest", "201"),
        ("/api/runs/{id}", "get"): ("getRun", None, "200"),
        ("/api/runs/{id}/abort", "post"): ("abortRun", "AbortRunRequest", "200"),
        ("/api/runs/{id}/compliance-report", "get"): ("getComplianceReport", None, "200"),
        ("/api/runs/{id}/lineage", "get"): ("getRunLineage", None, "200"),
    }

    for (path, method), (op_id, req_schema, success_code) in expected_ops.items():
        assert path in paths, f"Missing OpenAPI path {path}"
        assert method in paths[path], f"Missing HTTP method {method} on {path}"
        op = paths[path][method]
        assert op.get("operationId") == op_id, (
            f"Expected operationId {op_id} on {method.upper()} {path}, got {op.get('operationId')}"
        )
        assert success_code in op.get("responses", {}), (
            f"Expected HTTP {success_code} response on {op_id}"
        )
        if req_schema is not None:
            body_schema = op["requestBody"]["content"]["application/json"]["schema"]
            assert body_schema.get("$ref") == f"#/components/schemas/{req_schema}"


def test_run_status_enum_matches_openapi(openapi_spec: dict[str, Any]) -> None:
    spec_enum = openapi_spec["components"]["schemas"]["RunStatus"]["enum"]
    sdk_enum = [member.value for member in RunStatus]
    assert set(sdk_enum) == set(spec_enum), (
        f"RunStatus drift: SDK={sdk_enum} vs OpenAPI={spec_enum}"
    )

    assert {s.value for s in RunStatus if s.is_active} == {
        "planned",
        "running",
        "committing",
        "post_job",
    }
    assert {s.value for s in RunStatus if s.is_success} == {"committed"}
    assert {s.value for s in RunStatus if s.is_failure} == {"failed", "aborted"}


@pytest.mark.parametrize(
    ("schema_name", "model_cls", "strict_request"),
    [
        ("StartRunRequest", StartRunRequest, True),
        ("AbortRunRequest", AbortRunRequest, True),
        ("Pipeline", Pipeline, False),
        ("Run", Run, False),
        ("ComplianceReport", ComplianceReport, False),
        ("LineageEdge", LineageEdge, False),
    ],
)
def test_pydantic_models_cover_openapi_properties(
    openapi_spec: dict[str, Any],
    schema_name: str,
    model_cls: type[BaseModel],
    strict_request: bool,
) -> None:
    spec_schema = openapi_spec["components"]["schemas"][schema_name]
    spec_props = set(spec_schema.get("properties", {}).keys())
    spec_required = set(spec_schema.get("required", []))
    sdk_fields = set(model_cls.model_fields.keys())

    missing_props = spec_props - sdk_fields
    assert not missing_props, (
        f"{model_cls.__name__} is missing OpenAPI properties from {schema_name}: {sorted(missing_props)}"
    )

    extra_props = sdk_fields - spec_props
    if strict_request:
        assert not extra_props, (
            f"Request model {model_cls.__name__} defines fields absent from OpenAPI {schema_name}: "
            f"{sorted(extra_props)}"
        )

    for req_field in spec_required:
        assert req_field in model_cls.model_fields, (
            f"{model_cls.__name__} missing required OpenAPI field '{req_field}'"
        )


def test_list_pipelines_query_params_match_openapi(openapi_spec: dict[str, Any]) -> None:
    op = openapi_spec["paths"]["/api/pipelines"]["get"]
    param_names = {p["name"] for p in op.get("parameters", []) if p.get("in") == "query"}
    expected = {
        "q",
        "schedule_status",
        "tag_ids",
        "health_status",
        "connection_id",
        "sink_id",
    }
    assert expected.issubset(param_names)


def test_synthetic_payloads_roundtrip_all_models() -> None:
    pipeline = Pipeline.model_validate(make_pipeline_payload())
    assert pipeline.name == "synthetic_orders_deid"

    run = Run.model_validate(make_run_payload())
    assert run.status is RunStatus.COMMITTED
    assert run.data_committed is True

    report = ComplianceReport.model_validate(make_compliance_report_payload())
    assert report.leak_scan_passed is True

    edges = [LineageEdge.model_validate(item) for item in make_lineage_payload()]
    assert len(edges) == 1
    assert edges[0].dest_column == "customer_email"
