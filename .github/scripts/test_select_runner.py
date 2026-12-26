#!/usr/bin/env python3
"""Unit tests for .github/scripts/select_runner.py."""

from __future__ import annotations

import email.message
import json
import sys
import tempfile
import unittest
import urllib.error
from pathlib import Path
from typing import Any

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import select_runner  # noqa: E402


def _make_runner(
    name: str = "GPXMacbookProMax",
    status: str = "online",
    busy: bool | None = False,
    labels: list[str] | None = None,
) -> dict[str, Any]:
    label_names = ["self-hosted", "macOS", "ARM64"] if labels is None else labels
    return {
        "id": 21,
        "name": name,
        "os": "macOS",
        "status": status,
        "busy": busy,
        "labels": [{"id": 0, "name": lbl, "type": "read-only"} for lbl in label_names],
    }


class SelectRunnerTest(unittest.TestCase):
    def test_selects_online_idle_runner(self) -> None:
        calls: list[str] = []

        def fake_fetch(url: str, token: str, timeout: int) -> dict[str, Any]:
            calls.append(url)
            self.assertEqual(token, "tok")
            self.assertEqual(timeout, select_runner.REQUEST_TIMEOUT_SECONDS)
            return {"total_count": 1, "runners": [_make_runner()]}

        target, use_self_hosted, msg = select_runner.select_runner(
            repo="gaurav46/unbak",
            token="tok",
            is_trusted_event=True,
            fetcher=fake_fetch,
        )
        self.assertTrue(use_self_hosted)
        self.assertEqual(target, ["self-hosted", "macOS", "ARM64"])
        self.assertIn("GPXMacbookProMax", msg)
        self.assertEqual(
            calls,
            ["https://api.github.com/repos/gaurav46/unbak/actions/runners?per_page=100&page=1"],
        )

    def test_falls_back_when_busy(self) -> None:
        target, use_self_hosted, msg = select_runner.select_runner(
            repo="gaurav46/unbak",
            token="tok",
            is_trusted_event=True,
            fetcher=lambda _u, _t, _to: {
                "total_count": 1,
                "runners": [_make_runner(busy=True)],
            },
        )
        self.assertFalse(use_self_hosted)
        self.assertEqual(target, "ubuntu-latest")
        self.assertIn("busy", msg)

    def test_falls_back_when_busy_missing(self) -> None:
        target, use_self_hosted, _ = select_runner.select_runner(
            repo="gaurav46/unbak",
            token="tok",
            is_trusted_event=True,
            fetcher=lambda _u, _t, _to: {
                "total_count": 1,
                "runners": [_make_runner(busy=None)],
            },
        )
        self.assertFalse(use_self_hosted)
        self.assertEqual(target, "ubuntu-latest")

    def test_falls_back_when_offline(self) -> None:
        target, use_self_hosted, msg = select_runner.select_runner(
            repo="gaurav46/unbak",
            token="tok",
            is_trusted_event=True,
            fetcher=lambda _u, _t, _to: {
                "total_count": 1,
                "runners": [_make_runner(status="offline")],
            },
        )
        self.assertFalse(use_self_hosted)
        self.assertEqual(target, "ubuntu-latest")
        self.assertIn("offline", msg)

    def test_falls_back_when_runner_missing(self) -> None:
        target, use_self_hosted, msg = select_runner.select_runner(
            repo="gaurav46/unbak",
            token="tok",
            is_trusted_event=True,
            fetcher=lambda _u, _t, _to: {
                "total_count": 1,
                "runners": [_make_runner(name="other-runner")],
            },
        )
        self.assertFalse(use_self_hosted)
        self.assertEqual(target, "ubuntu-latest")
        self.assertIn("not found", msg)

    def test_falls_back_on_missing_self_hosted_label(self) -> None:
        target, use_self_hosted, msg = select_runner.select_runner(
            repo="gaurav46/unbak",
            token="tok",
            is_trusted_event=True,
            fetcher=lambda _u, _t, _to: {
                "total_count": 1,
                "runners": [_make_runner(labels=["macOS", "ARM64"])],
            },
        )
        self.assertFalse(use_self_hosted)
        self.assertEqual(target, "ubuntu-latest")
        self.assertIn("missing the 'self-hosted' label", msg)

    def test_falls_back_for_untrusted_event_without_calling_api(self) -> None:
        def fail_fetch(_u: str, _t: str, _to: int) -> dict[str, Any]:
            raise AssertionError("API should not be called for untrusted events")

        target, use_self_hosted, msg = select_runner.select_runner(
            repo="gaurav46/unbak",
            token="tok",
            is_trusted_event=False,
            fetcher=fail_fetch,
        )
        self.assertFalse(use_self_hosted)
        self.assertEqual(target, "ubuntu-latest")
        self.assertIn("Untrusted", msg)

    def test_falls_back_when_token_unset_without_calling_api(self) -> None:
        def fail_fetch(_u: str, _t: str, _to: int) -> dict[str, Any]:
            raise AssertionError("API should not be called without token")

        target, use_self_hosted, msg = select_runner.select_runner(
            repo="gaurav46/unbak",
            token="   ",
            is_trusted_event=True,
            fetcher=fail_fetch,
        )
        self.assertFalse(use_self_hosted)
        self.assertEqual(target, "ubuntu-latest")
        self.assertIn("RUNNER_CHECK_TOKEN", msg)

    def test_falls_back_on_invalid_repo_name(self) -> None:
        target, use_self_hosted, msg = select_runner.select_runner(
            repo="invalid/repo/extra",
            token="tok",
            is_trusted_event=True,
            fetcher=lambda _u, _t, _to: {"total_count": 0, "runners": []},
        )
        self.assertFalse(use_self_hosted)
        self.assertEqual(target, "ubuntu-latest")
        self.assertIn("Invalid GITHUB_REPOSITORY", msg)

    def test_falls_back_on_http_error_without_leaking_token(self) -> None:
        secret_token = "ghp_super_secret_token_value"

        def raise_403(_u: str, _t: str, _to: int) -> dict[str, Any]:
            raise urllib.error.HTTPError(
                url="https://api.github.com/repos/o/r/actions/runners",
                code=403,
                msg="Forbidden",
                hdrs=email.message.Message(),
                fp=None,
            )

        target, use_self_hosted, msg = select_runner.select_runner(
            repo="gaurav46/unbak",
            token=secret_token,
            is_trusted_event=True,
            fetcher=raise_403,
        )
        self.assertFalse(use_self_hosted)
        self.assertEqual(target, "ubuntu-latest")
        self.assertIn("HTTP 403", msg)
        self.assertNotIn(secret_token, msg)

    def test_falls_back_on_network_or_json_error(self) -> None:
        for exc in (
            urllib.error.URLError("dns failure"),
            TimeoutError("timed out"),
            ValueError("bad payload"),
        ):
            with self.subTest(exc=type(exc).__name__):
                def raiser(_u: str, _t: str, _to: int, e: Exception = exc) -> dict[str, Any]:
                    raise e

                target, use_self_hosted, _ = select_runner.select_runner(
                    repo="gaurav46/unbak",
                    token="tok",
                    is_trusted_event=True,
                    fetcher=raiser,
                )
                self.assertFalse(use_self_hosted)
                self.assertEqual(target, "ubuntu-latest")

    def test_paginates_to_find_runner(self) -> None:
        page1 = [_make_runner(name=f"r-{i}") for i in range(100)]
        page2 = [_make_runner(name="GPXMacbookProMax")]

        def fake_fetch(url: str, _t: str, _to: int) -> dict[str, Any]:
            if url.endswith("page=1"):
                return {"total_count": 101, "runners": page1}
            if url.endswith("page=2"):
                return {"total_count": 101, "runners": page2}
            raise AssertionError(f"unexpected url: {url}")

        target, use_self_hosted, _ = select_runner.select_runner(
            repo="gaurav46/unbak",
            token="tok",
            is_trusted_event=True,
            fetcher=fake_fetch,
        )
        self.assertTrue(use_self_hosted)
        self.assertEqual(target, ["self-hosted", "macOS", "ARM64"])

    def test_main_writes_github_output_json(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            out_file = Path(tmpdir) / "github_output"
            code = select_runner.main(
                env={
                    "GITHUB_REPOSITORY": "gaurav46/unbak",
                    "RUNNER_CHECK_TOKEN": "tok",
                    "IS_TRUSTED_EVENT": "true",
                    "GITHUB_OUTPUT": str(out_file),
                },
                fetcher=lambda _u, _t, _to: {
                    "total_count": 1,
                    "runners": [_make_runner()],
                },
            )
            self.assertEqual(code, 0)
            lines = out_file.read_text(encoding="utf-8").splitlines()
            self.assertEqual(lines[0], 'runner=["self-hosted","macOS","ARM64"]')
            self.assertEqual(json.loads(lines[0].split("=", 1)[1]), ["self-hosted", "macOS", "ARM64"])
            self.assertEqual(lines[1], "use_self_hosted=true")

    def test_main_writes_fallback_output_json(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            out_file = Path(tmpdir) / "github_output"
            code = select_runner.main(
                env={
                    "GITHUB_REPOSITORY": "gaurav46/unbak",
                    "RUNNER_CHECK_TOKEN": "",
                    "IS_TRUSTED_EVENT": "true",
                    "GITHUB_OUTPUT": str(out_file),
                },
            )
            self.assertEqual(code, 0)
            lines = out_file.read_text(encoding="utf-8").splitlines()
            self.assertEqual(lines[0], 'runner="ubuntu-latest"')
            self.assertEqual(json.loads(lines[0].split("=", 1)[1]), "ubuntu-latest")
            self.assertEqual(lines[1], "use_self_hosted=false")

    def test_ignores_github_builtin_runner_name(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            out_file = Path(tmpdir) / "github_output"
            code = select_runner.main(
                env={
                    "GITHUB_REPOSITORY": "gaurav46/unbak",
                    "RUNNER_CHECK_TOKEN": "tok",
                    "IS_TRUSTED_EVENT": "true",
                    "RUNNER_NAME": "GitHub Actions 1000010477",
                    "TARGET_RUNNER_NAME": "GPXMacbookProMax",
                    "GITHUB_OUTPUT": str(out_file),
                },
                fetcher=lambda _u, _t, _to: {
                    "total_count": 1,
                    "runners": [_make_runner(labels=["self-hosted", "macOS", "ARM64", "GPXMacbookProMax"])],
                },
            )
            self.assertEqual(code, 0)
            lines = out_file.read_text(encoding="utf-8").splitlines()
            self.assertEqual(
                lines[0],
                'runner=["self-hosted","macOS","ARM64","GPXMacbookProMax"]',
            )
            self.assertEqual(lines[1], "use_self_hosted=true")


class CiWorkflowRoutingTest(unittest.TestCase):
    def test_ci_routes_only_rust_dynamically_and_saves_linux_cache_when_self_hosted(self) -> None:
        import yaml

        ci_path = SCRIPT_DIR.parent / "workflows" / "ci.yml"
        workflow = yaml.safe_load(ci_path.read_text(encoding="utf-8"))
        jobs = workflow["jobs"]

        detect_outputs = jobs["detect"]["outputs"]
        self.assertEqual(detect_outputs["runner"], "${{ steps.runner.outputs.runner }}")
        self.assertEqual(
            detect_outputs["use_self_hosted"],
            "${{ steps.runner.outputs.use_self_hosted }}",
        )

        dynamic_jobs = [
            name
            for name, job in jobs.items()
            if "needs.detect.outputs.runner" in str(job.get("runs-on", ""))
        ]
        self.assertEqual(dynamic_jobs, ["rust"])

        for linux_job in (
            "ui-checks",
            "ui-unit",
            "ui-e2e",
            "ui",
            "helm",
            "workflows",
            "deploy-scripts",
            "dco",
            "internal-terms",
        ):
            self.assertEqual(jobs[linux_job]["runs-on"], "ubuntu-latest")

        rust_steps = jobs["rust"]["steps"]
        rust_job_cache_steps = [
            step for step in rust_steps if str(step.get("uses", "")).startswith("Swatinem/rust-cache@")
        ]
        self.assertEqual(len(rust_job_cache_steps), 1)
        self.assertEqual(
            rust_job_cache_steps[0].get("if"),
            "needs.detect.outputs.use_self_hosted != 'true'",
        )
        self.assertEqual(
            rust_job_cache_steps[0]["with"]["save-if"],
            "${{ github.event_name == 'push' && github.ref == 'refs/heads/main' }}",
        )

        smoke_job = jobs["integration-smoke"]
        self.assertEqual(smoke_job["needs"], "detect")
        smoke_steps = smoke_job["steps"]
        rust_cache_steps = [
            step for step in smoke_steps if str(step.get("uses", "")).startswith("Swatinem/rust-cache@")
        ]
        self.assertEqual(len(rust_cache_steps), 1)
        self.assertEqual(
            rust_cache_steps[0]["with"]["save-if"],
            "${{ needs.detect.outputs.use_self_hosted == 'true' && github.event_name == 'push' && github.ref == 'refs/heads/main' }}",
        )

        fuzz_steps = jobs["fuzz-smoke-target"]["steps"]
        fuzz_action_steps = [
            step for step in fuzz_steps if step.get("uses") == "./.github/actions/run-fuzz-target"
        ]
        self.assertEqual(len(fuzz_action_steps), 1)
        self.assertEqual(
            fuzz_action_steps[0]["with"]["cache-save-if"],
            "${{ github.event_name == 'push' && github.ref == 'refs/heads/main' }}",
        )

        fuzz_action_path = SCRIPT_DIR.parent / "actions" / "run-fuzz-target" / "action.yml"
        fuzz_action = yaml.safe_load(fuzz_action_path.read_text(encoding="utf-8"))
        fuzz_cache_steps = [
            step
            for step in fuzz_action["runs"]["steps"]
            if str(step.get("uses", "")).startswith("Swatinem/rust-cache@")
        ]
        self.assertEqual(len(fuzz_cache_steps), 1)
        self.assertEqual(
            fuzz_cache_steps[0]["with"]["save-if"],
            "${{ inputs.cache-save-if }}",
        )

        containers_job = jobs["containers"]
        self.assertEqual(containers_job["name"], "Containers · build")
        self.assertNotIn("strategy", containers_job)
        container_steps = containers_job["steps"]
        build_push_steps = [
            step
            for step in container_steps
            if str(step.get("uses", "")).startswith("docker/build-push-action@")
        ]
        self.assertEqual(len(build_push_steps), 2)
        server_step, worker_step = build_push_steps
        self.assertEqual(server_step["with"]["target"], "unbak-server")
        self.assertEqual(
            server_step["with"]["cache-from"],
            "type=gha,scope=ci-containers-builder",
        )
        self.assertEqual(
            server_step["with"]["cache-to"],
            "${{ (github.event_name == 'push' && github.ref == 'refs/heads/main') && 'type=gha,mode=max,scope=ci-containers-builder' || '' }}",
        )
        self.assertEqual(worker_step["with"]["target"], "unbak-worker")
        self.assertEqual(
            worker_step["with"]["cache-from"],
            "type=gha,scope=ci-containers-builder",
        )
        self.assertNotIn("cache-to", worker_step["with"])

        for job_name in ("helm", "workflows"):
            for step in jobs[job_name]["steps"]:
                self.assertNotIn("pip install", str(step.get("run", "")))


if __name__ == "__main__":
    unittest.main()
