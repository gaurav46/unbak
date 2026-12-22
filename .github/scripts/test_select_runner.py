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


if __name__ == "__main__":
    unittest.main()
