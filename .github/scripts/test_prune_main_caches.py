#!/usr/bin/env python3
"""Unit tests for .github/scripts/prune_main_caches.py and .github/workflows/cache-prune.yml."""

from __future__ import annotations

import email.message
import sys
import unittest
import urllib.error
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import yaml

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import prune_main_caches  # noqa: E402

REPO_ROOT = SCRIPT_DIR.parents[1]


def _make_cache(
    cache_id: int,
    key: str,
    created_at: str,
    *,
    last_accessed_at: str | None = None,
    size_in_bytes: int = 100 * 1024 * 1024,
    ref: str = "refs/heads/main",
) -> dict[str, Any]:
    return {
        "id": cache_id,
        "ref": ref,
        "key": key,
        "version": f"v{cache_id}",
        "created_at": created_at,
        "last_accessed_at": last_accessed_at or created_at,
        "size_in_bytes": size_in_bytes,
    }


class PruneMainCachesTest(unittest.TestCase):
    def test_parse_iso_timestamp_handles_nanoseconds(self) -> None:
        dt = prune_main_caches.parse_iso_timestamp("2026-12-23T22:41:05.123456789Z")
        self.assertEqual(
            dt,
            datetime(2026, 12, 23, 22, 41, 5, 123456, tzinfo=timezone.utc),
        )

    def test_retains_newest_two_rust_workspace_and_codeql_entries(self) -> None:
        raw = [
            _make_cache(1, "v0-rust-rust-workspace-Linux-1", "2026-12-23T10:00:00Z"),
            _make_cache(2, "v0-rust-rust-workspace-Linux-2", "2026-12-23T12:00:00Z"),
            _make_cache(3, "v0-rust-rust-workspace-Linux-3", "2026-12-23T14:00:00Z"),
            _make_cache(4, "v0-rust-rust-workspace-Linux-4", "2026-12-23T16:00:00Z"),
            _make_cache(10, "codeql-overlay-base-database-js-1", "2026-12-23T11:00:00Z"),
            _make_cache(11, "codeql-overlay-base-database-js-2", "2026-12-23T13:00:00Z"),
            _make_cache(12, "codeql-overlay-base-database-js-3", "2026-12-23T15:00:00Z"),
        ]
        entries = prune_main_caches.parse_cache_entries(raw)
        plan = prune_main_caches.plan_prune(entries)

        kept_ids = {e.id for e in plan.keep}
        deleted_ids = {e.id for e in plan.delete}
        self.assertEqual(kept_ids, {3, 4, 11, 12})
        self.assertEqual(deleted_ids, {1, 2, 10})

    def test_buildkit_index_and_recent_blobs_preserved_while_stale_deleted(self) -> None:
        cutoff = prune_main_caches.parse_iso_timestamp("2026-12-23T20:00:00Z")
        raw = [
            # Shared index revisions: keep newest (21), delete older (20)
            _make_cache(20, "index-ci-containers", "2026-12-23T18:00:00Z"),
            _make_cache(21, "index-ci-containers", "2026-12-23T20:10:00Z"),
            # Legacy per-target indexes: deleted once index-ci-containers exists
            _make_cache(22, "index-ci-unbak-server", "2026-12-23T17:00:00Z"),
            _make_cache(23, "index-ci-unbak-worker", "2026-12-23T17:05:00Z"),
            # Blobs:
            # 30: created earlier, accessed during latest container build -> KEEP
            _make_cache(
                30,
                "buildkit-blob-1-sha256:aaaa",
                "2026-12-23T12:00:00Z",
                last_accessed_at="2026-12-23T20:02:00Z",
            ),
            # 31: created and accessed after cutoff -> KEEP
            _make_cache(
                31,
                "buildkit-blob-1-sha256:bbbb",
                "2026-12-23T20:08:00Z",
                last_accessed_at="2026-12-23T20:08:00Z",
            ),
            # 32: last accessed before cutoff -> DELETE
            _make_cache(
                32,
                "buildkit-blob-1-sha256:cccc",
                "2026-12-23T15:00:00Z",
                last_accessed_at="2026-12-23T18:05:00Z",
            ),
        ]
        entries = prune_main_caches.parse_cache_entries(raw)
        plan = prune_main_caches.plan_prune(entries, buildkit_cutoff=cutoff)

        kept_ids = {e.id for e in plan.keep}
        deleted_ids = {e.id for e in plan.delete}
        self.assertEqual(kept_ids, {21, 30, 31})
        self.assertEqual(deleted_ids, {20, 22, 23, 32})

    def test_skips_buildkit_blob_pruning_without_index_or_cutoff(self) -> None:
        cutoff = prune_main_caches.parse_iso_timestamp("2026-12-23T20:00:00Z")
        raw_no_index = [
            _make_cache(1, "index-ci-unbak-server", "2026-12-23T17:00:00Z"),
            _make_cache(2, "buildkit-blob-1-sha256:old", "2026-12-23T10:00:00Z"),
        ]
        plan_no_index = prune_main_caches.plan_prune(
            prune_main_caches.parse_cache_entries(raw_no_index),
            buildkit_cutoff=cutoff,
        )
        self.assertEqual({e.id for e in plan_no_index.keep}, {1, 2})
        self.assertEqual(plan_no_index.delete, [])
        self.assertTrue(plan_no_index.skipped_reasons)

        raw_no_cutoff = [
            _make_cache(10, "index-ci-containers", "2026-12-23T20:00:00Z"),
            _make_cache(11, "buildkit-blob-1-sha256:old", "2026-12-23T10:00:00Z"),
        ]
        plan_no_cutoff = prune_main_caches.plan_prune(
            prune_main_caches.parse_cache_entries(raw_no_cutoff),
            buildkit_cutoff=None,
        )
        self.assertEqual({e.id for e in plan_no_cutoff.keep}, {10, 11})
        self.assertEqual(plan_no_cutoff.delete, [])
        self.assertTrue(plan_no_cutoff.skipped_reasons)

    def test_protects_nightly_playwright_node_fuzz_testdata_and_other_refs(self) -> None:
        cutoff = prune_main_caches.parse_iso_timestamp("2026-12-23T20:00:00Z")
        raw = [
            _make_cache(1, "v0-rust-integration-full-Linux-x86_64-aaa", "2026-12-22T03:30:00Z"),
            _make_cache(2, "v0-rust-nightly-Linux-bbb", "2026-12-22T04:00:00Z"),
            _make_cache(3, "Linux-playwright-chromium-1.52.0", "2026-12-20T01:00:00Z"),
            _make_cache(4, "node-cache-Linux-npm-abc123", "2026-12-20T01:00:00Z"),
            _make_cache(5, "v0-rust-fuzz-decode_bak-Linux-xyz", "2026-12-20T01:00:00Z"),
            _make_cache(6, "rust-fuzz-target-xyz", "2026-12-20T01:00:00Z"),
            _make_cache(7, "Linux-unbak-testdata-p0-deadbeef", "2026-12-20T01:00:00Z"),
            # Even if a key looks like rust-workspace, a non-main ref is never deleted.
            _make_cache(
                8,
                "v0-rust-rust-workspace-Linux-pr",
                "2026-12-20T01:00:00Z",
                ref="refs/pull/42/merge",
            ),
            # Protected token overrides managed prefix if ever combined.
            _make_cache(
                9,
                "v0-rust-rust-workspace-nightly-Linux",
                "2026-12-20T01:00:00Z",
            ),
        ]
        entries = prune_main_caches.parse_cache_entries(raw)
        plan = prune_main_caches.plan_prune(entries, buildkit_cutoff=cutoff)

        self.assertEqual({e.id for e in plan.keep}, {1, 2, 3, 4, 5, 6, 7, 8, 9})
        self.assertEqual(plan.delete, [])

    def test_dry_run_issues_zero_delete_requests(self) -> None:
        delete_calls: list[str] = []

        def fake_fetch(url: str, token: str, timeout: int) -> dict[str, Any]:
            self.assertEqual(token, "tok")
            self.assertEqual(timeout, prune_main_caches.REQUEST_TIMEOUT_SECONDS)
            if "/actions/caches?" in url:
                return {
                    "total_count": 3,
                    "actions_caches": [
                        _make_cache(1, "v0-rust-rust-workspace-1", "2026-12-23T10:00:00Z"),
                        _make_cache(2, "v0-rust-rust-workspace-2", "2026-12-23T11:00:00Z"),
                        _make_cache(3, "v0-rust-rust-workspace-3", "2026-12-23T12:00:00Z"),
                    ],
                }
            raise AssertionError(f"unexpected GET {url}")

        def fake_delete(url: str, _token: str, _timeout: int) -> int:
            delete_calls.append(url)
            return 204

        rc = prune_main_caches.main(
            ["--dry-run"],
            env={
                "GITHUB_REPOSITORY": "gaurav46/unbak",
                "GITHUB_TOKEN": "tok",
            },
            fetcher=fake_fetch,
            deleter=fake_delete,
        )
        self.assertEqual(rc, 0)
        self.assertEqual(delete_calls, [])

    def test_end_to_end_resolves_buildkit_cutoff_and_deletes_superseded(self) -> None:
        delete_calls: list[str] = []

        def fake_fetch(url: str, _token: str, _timeout: int) -> dict[str, Any]:
            if "/actions/caches?" in url:
                return {
                    "total_count": 7,
                    "actions_caches": [
                        _make_cache(1, "v0-rust-rust-workspace-1", "2026-12-23T10:00:00Z"),
                        _make_cache(2, "v0-rust-rust-workspace-2", "2026-12-23T11:00:00Z"),
                        _make_cache(3, "v0-rust-rust-workspace-3", "2026-12-23T12:00:00Z"),
                        _make_cache(10, "index-ci-containers", "2026-12-23T19:00:00Z"),
                        _make_cache(11, "index-ci-containers", "2026-12-23T21:10:00Z"),
                        _make_cache(
                            20,
                            "buildkit-blob-1-sha256:stale",
                            "2026-12-23T18:00:00Z",
                            last_accessed_at="2026-12-23T19:05:00Z",
                        ),
                        _make_cache(
                            21,
                            "buildkit-blob-1-sha256:active",
                            "2026-12-23T18:00:00Z",
                            last_accessed_at="2026-12-23T21:01:00Z",
                        ),
                    ],
                }
            if "/actions/workflows/ci.yml/runs?" in url:
                return {
                    "workflow_runs": [
                        {"id": 999, "status": "completed", "conclusion": "success"},
                    ]
                }
            if "/actions/runs/999/jobs?" in url:
                return {
                    "jobs": [
                        {
                            "name": "Containers · build (unbak-server)",
                            "conclusion": "success",
                            "started_at": "2026-12-23T21:00:00Z",
                        },
                        {
                            "name": "Containers · build (unbak-worker)",
                            "conclusion": "success",
                            "started_at": "2026-12-23T21:00:15Z",
                        },
                    ]
                }
            raise AssertionError(f"unexpected GET {url}")

        def fake_delete(url: str, _token: str, _timeout: int) -> int:
            delete_calls.append(url)
            if url.endswith("/10"):
                raise urllib.error.HTTPError(
                    url, 404, "Not Found", email.message.Message(), None
                )
            return 204

        plan, deleted_ids, warnings = prune_main_caches.prune_main_caches(
            repo="gaurav46/unbak",
            token="tok",
            fetcher=fake_fetch,
            deleter=fake_delete,
        )
        self.assertEqual({e.id for e in plan.delete}, {1, 10, 20})
        self.assertEqual(set(deleted_ids), {1, 20})
        self.assertEqual(len(delete_calls), 3)
        self.assertTrue(any("404" in w for w in warnings))

    def test_validate_api_url_requires_https_or_loopback(self) -> None:
        for valid in (
            "https://api.github.com",
            "https://github.example.com/api/v3",
            "http://localhost:8080",
            "http://127.0.0.1:8080",
            "http://[::1]:8080",
        ):
            self.assertEqual(prune_main_caches.validate_api_url(valid), valid)

        for invalid in (
            "http://api.github.com",
            "http://example.com/api/v3",
            "ftp://api.github.com",
            "https://",
            "",
        ):
            with self.assertRaises(ValueError):
                prune_main_caches.validate_api_url(invalid)

        called = False

        def unexpected_fetch(_url: str, _token: str, _timeout: int) -> dict[str, Any]:
            nonlocal called
            called = True
            return {}

        with self.assertRaises(ValueError):
            prune_main_caches.prune_main_caches(
                repo="gaurav46/unbak",
                token="tok",
                api_url="http://example.com",
                fetcher=unexpected_fetch,
            )
        self.assertFalse(called)


class CachePruneWorkflowContractTest(unittest.TestCase):
    def test_cache_prune_workflow_guards_and_permissions(self) -> None:
        wf_path = REPO_ROOT / ".github" / "workflows" / "cache-prune.yml"
        doc = yaml.safe_load(wf_path.read_text(encoding="utf-8"))

        # Top-level permissions stay read-only; write scope is restricted to the job.
        self.assertEqual(doc["permissions"], {"contents": "read"})
        self.assertEqual(doc["env"]["GIT_DEFAULT_HASH"], "sha256")

        triggers = doc[True]  # PyYAML parses unquoted `on:` as boolean True
        self.assertNotIn("pull_request", triggers)
        self.assertNotIn("pull_request_target", triggers)
        self.assertIn("schedule", triggers)
        self.assertIn("workflow_dispatch", triggers)

        job = doc["jobs"]["prune-main-caches"]
        self.assertEqual(job["permissions"], {"contents": "read", "actions": "write"})
        self.assertIsInstance(job["timeout-minutes"], int)
        self.assertGreater(job["timeout-minutes"], 0)
        self.assertEqual(job["runs-on"], "ubuntu-latest")

        checkout_steps = [
            s for s in job["steps"] if str(s.get("uses", "")).startswith("actions/checkout@")
        ]
        self.assertEqual(len(checkout_steps), 1)
        self.assertIs(checkout_steps[0]["with"]["persist-credentials"], False)


if __name__ == "__main__":
    unittest.main()
