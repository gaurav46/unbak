#!/usr/bin/env python3
"""Unit tests for .github/scripts/prune_main_caches.py and .github/workflows/cache-prune.yml."""

from __future__ import annotations

import contextlib
import email.message
import io
import sys
import unittest
import urllib.error
import urllib.parse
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

    def test_retains_newest_two_rust_workspace_integration_full_fuzz_and_codeql_entries(self) -> None:
        raw = [
            _make_cache(1, "v0-rust-rust-workspace-Linux-1", "2026-12-23T10:00:00Z"),
            _make_cache(2, "v0-rust-rust-workspace-Linux-2", "2026-12-23T12:00:00Z"),
            _make_cache(3, "v0-rust-rust-workspace-Linux-3", "2026-12-23T14:00:00Z"),
            _make_cache(4, "v0-rust-rust-workspace-Linux-4", "2026-12-23T16:00:00Z"),
            _make_cache(5, "v0-rust-fuzz-Linux-x64-1111-95f5ad01", "2026-12-22T10:00:00Z"),
            _make_cache(6, "v0-rust-fuzz-Linux-x64-2222-95f5ad01", "2026-12-23T10:00:00Z"),
            _make_cache(7, "v0-rust-fuzz-Linux-x64-bcb5d9ff-95f5ad01", "2026-12-24T10:00:00Z"),
            _make_cache(8, "v0-rust-fuzz-Linux-x64-82f2988b-95f5ad01", "2026-12-25T10:00:00Z"),
            _make_cache(
                9,
                "v0-rust-fuzz-Linux-x64-pr-entry",
                "2026-12-20T01:00:00Z",
                ref="refs/pull/42/merge",
            ),
            _make_cache(10, "codeql-overlay-base-database-js-1", "2026-12-23T11:00:00Z"),
            _make_cache(11, "codeql-overlay-base-database-js-2", "2026-12-23T13:00:00Z"),
            _make_cache(12, "codeql-overlay-base-database-js-3", "2026-12-23T15:00:00Z"),
            _make_cache(13, "v0-rust-integration-full-Linux-x64-1111", "2026-12-22T03:30:00Z"),
            _make_cache(14, "v0-rust-integration-full-Linux-x64-2222", "2026-12-23T03:30:00Z"),
            _make_cache(15, "v0-rust-integration-full-Linux-x64-3333", "2026-12-24T03:30:00Z"),
            _make_cache(16, "v0-rust-integration-full-Linux-x64-4444", "2026-12-25T03:30:00Z"),
            _make_cache(
                17,
                "v0-rust-integration-full-Linux-x64-pr-entry",
                "2026-12-20T03:30:00Z",
                ref="refs/pull/42/merge",
            ),
        ]
        entries = prune_main_caches.parse_cache_entries(raw)
        plan = prune_main_caches.plan_prune(entries)

        kept_ids = {e.id for e in plan.keep}
        deleted_ids = {e.id for e in plan.delete}
        self.assertEqual(kept_ids, {3, 4, 7, 8, 9, 11, 12, 15, 16, 17})
        self.assertEqual(deleted_ids, {1, 2, 5, 6, 10, 13, 14})

    def test_buildkit_index_and_recent_blobs_preserved_while_stale_deleted(self) -> None:
        cutoff = prune_main_caches.parse_iso_timestamp("2026-12-23T20:00:00Z")
        self.assertTrue(
            prune_main_caches.is_buildkit_index_key("index-ci-containers-builder-1-bbbb#2")
        )
        self.assertFalse(
            prune_main_caches.is_legacy_buildkit_index_key("index-ci-containers-builder-1-bbbb#2")
        )
        raw = [
            # Active builder index revisions: keep newest (21), delete older (20)
            _make_cache(20, "index-ci-containers-builder-1-aaaa#1", "2026-12-23T18:00:00Z"),
            _make_cache(21, "index-ci-containers-builder-1-bbbb#2", "2026-12-23T20:10:00Z"),
            # Retired indexes: deleted once the active builder index exists
            _make_cache(22, "index-ci-unbak-server-1-cccc#1", "2026-12-23T18:05:00Z"),
            _make_cache(23, "index-ci-unbak-worker-1-dddd#2", "2026-12-23T18:10:00Z"),
            _make_cache(24, "index-ci-containers-1-f921bd05#16", "2026-12-23T17:00:00Z"),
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
        self.assertEqual(deleted_ids, {20, 22, 23, 24, 32})

    def test_skips_buildkit_blob_pruning_without_index_or_cutoff(self) -> None:
        cutoff = prune_main_caches.parse_iso_timestamp("2026-12-23T20:00:00Z")
        # Active builder index missing: keep all retired indexes and blobs
        raw_no_active_index = [
            _make_cache(1, "index-ci-containers-1-f921bd05#16", "2026-12-23T17:00:00Z"),
            _make_cache(2, "index-ci-unbak-server", "2026-12-23T18:00:00Z"),
            _make_cache(3, "index-ci-unbak-worker", "2026-12-23T18:05:00Z"),
            _make_cache(4, "buildkit-blob-1-sha256:old", "2026-12-23T10:00:00Z"),
        ]
        plan_no_index = prune_main_caches.plan_prune(
            prune_main_caches.parse_cache_entries(raw_no_active_index),
            buildkit_cutoff=cutoff,
        )
        self.assertEqual({e.id for e in plan_no_index.keep}, {1, 2, 3, 4})
        self.assertEqual(plan_no_index.delete, [])
        self.assertTrue(
            any("index-ci-containers-builder" in reason for reason in plan_no_index.skipped_reasons)
        )

        # Active builder index present, but no cutoff timestamp: skip blob pruning.
        raw_no_cutoff = [
            _make_cache(10, "index-ci-containers-builder", "2026-12-23T20:00:00Z"),
            _make_cache(12, "buildkit-blob-1-sha256:old", "2026-12-23T10:00:00Z"),
        ]
        plan_no_cutoff = prune_main_caches.plan_prune(
            prune_main_caches.parse_cache_entries(raw_no_cutoff),
            buildkit_cutoff=None,
        )
        self.assertEqual({e.id for e in plan_no_cutoff.keep}, {10, 12})
        self.assertEqual(plan_no_cutoff.delete, [])
        self.assertTrue(plan_no_cutoff.skipped_reasons)

    def test_protects_nightly_playwright_node_testdata_unmanaged_and_other_refs(self) -> None:
        cutoff = prune_main_caches.parse_iso_timestamp("2026-12-23T20:00:00Z")
        raw = [
            _make_cache(
                1,
                "v0-rust-integration-full-Linux-x86_64-pr",
                "2026-12-22T03:30:00Z",
                ref="refs/pull/42/merge",
            ),
            _make_cache(2, "v0-rust-nightly-Linux-bbb", "2026-12-22T04:00:00Z"),
            _make_cache(3, "Linux-playwright-chromium-1.52.0", "2026-12-20T01:00:00Z"),
            _make_cache(4, "node-cache-Linux-npm-abc123", "2026-12-20T01:00:00Z"),
            # Unmanaged keys remain untouched even if they mention fuzz or integration-full.
            _make_cache(5, "rust-integration-full-target-xyz", "2026-12-20T01:00:00Z"),
            _make_cache(6, "rust-fuzz-target-xyz", "2026-12-20T01:00:00Z"),
            _make_cache(7, "Linux-unbak-testdata-p0-deadbeef", "2026-12-20T01:00:00Z"),
            # Even if a key looks like rust-workspace or rust-fuzz, a non-main ref is never deleted.
            _make_cache(
                8,
                "v0-rust-rust-workspace-Linux-pr",
                "2026-12-20T01:00:00Z",
                ref="refs/pull/42/merge",
            ),
            _make_cache(
                10,
                "v0-rust-fuzz-Linux-x64-pr",
                "2026-12-20T01:00:00Z",
                ref="refs/pull/42/merge",
            ),
            # Protected token overrides managed prefixes if ever combined.
            _make_cache(
                9,
                "v0-rust-rust-workspace-nightly-Linux",
                "2026-12-20T01:00:00Z",
            ),
            _make_cache(
                11,
                "v0-rust-integration-full-nightly-Linux-x64-1",
                "2026-12-19T03:30:00Z",
            ),
            _make_cache(
                12,
                "v0-rust-integration-full-nightly-Linux-x64-2",
                "2026-12-20T03:30:00Z",
            ),
            _make_cache(
                13,
                "v0-rust-integration-full-nightly-Linux-x64-3",
                "2026-12-21T03:30:00Z",
            ),
        ]
        entries = prune_main_caches.parse_cache_entries(raw)
        plan = prune_main_caches.plan_prune(entries, buildkit_cutoff=cutoff)

        self.assertEqual({e.id for e in plan.keep}, {1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13})
        self.assertEqual(plan.delete, [])

    def test_integration_full_keep_validation_and_cli_override(self) -> None:
        raw = [
            _make_cache(1, "v0-rust-integration-full-Linux-x64-1", "2026-12-23T03:30:00Z"),
            _make_cache(2, "v0-rust-integration-full-Linux-x64-2", "2026-12-24T03:30:00Z"),
            _make_cache(3, "v0-rust-integration-full-Linux-x64-3", "2026-12-25T03:30:00Z"),
        ]
        entries = prune_main_caches.parse_cache_entries(raw)
        with self.assertRaisesRegex(ValueError, "integration_full_keep must be >= 1"):
            prune_main_caches.plan_prune(entries, integration_full_keep=0)

        def fake_fetch(url: str, _token: str, _timeout: int) -> dict[str, Any]:
            if "/actions/caches?" in url:
                return {"total_count": len(raw), "actions_caches": raw}
            raise AssertionError(f"unexpected GET {url}")

        def fake_delete(_url: str, _token: str, _timeout: int) -> int:
            return 204

        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            rc_invalid = prune_main_caches.main(
                ["--dry-run", "--integration-full-keep", "0"],
                env={"GITHUB_REPOSITORY": "gaurav46/unbak", "GITHUB_TOKEN": "tok"},
                fetcher=fake_fetch,
                deleter=fake_delete,
            )
        self.assertEqual(rc_invalid, 1)
        self.assertIn("integration_full_keep must be >= 1", stderr.getvalue())

        stdout = io.StringIO()
        with contextlib.redirect_stdout(stdout):
            rc_override = prune_main_caches.main(
                ["--dry-run", "--integration-full-keep", "1"],
                env={"GITHUB_REPOSITORY": "gaurav46/unbak", "GITHUB_TOKEN": "tok"},
                fetcher=fake_fetch,
                deleter=fake_delete,
            )
        output = stdout.getvalue()
        self.assertEqual(rc_override, 0)
        self.assertIn("would delete: id=1 key=v0-rust-integration-full-Linux-x64-1", output)
        self.assertIn("would delete: id=2 key=v0-rust-integration-full-Linux-x64-2", output)
        self.assertNotIn("would delete: id=3", output)

    def test_retains_newest_two_nightly_benchmarks_entries_and_keeps_other_refs(self) -> None:
        raw = [
            _make_cache(1, "v0-rust-nightly-benchmarks-Linux-x64-1111", "2026-12-22T04:00:00Z"),
            _make_cache(2, "v0-rust-nightly-benchmarks-Linux-x64-2222", "2026-12-23T04:00:00Z"),
            _make_cache(3, "v0-rust-nightly-benchmarks-Linux-x64-3333", "2026-12-24T04:00:00Z"),
            _make_cache(4, "v0-rust-nightly-benchmarks-Linux-x64-4444", "2026-12-25T04:00:00Z"),
            _make_cache(
                5,
                "v0-rust-nightly-benchmarks-Linux-x64-pr-entry",
                "2026-12-20T04:00:00Z",
                ref="refs/pull/42/merge",
            ),
        ]
        entries = prune_main_caches.parse_cache_entries(raw)
        plan = prune_main_caches.plan_prune(entries)

        self.assertEqual({e.id for e in plan.keep}, {3, 4, 5})
        self.assertEqual({e.id for e in plan.delete}, {1, 2})

    def test_is_protected_cache_key_exempts_only_nightly_for_nightly_benchmarks(self) -> None:
        self.assertFalse(
            prune_main_caches.is_protected_cache_key(
                "v0-rust-nightly-benchmarks-Linux-x64-0c0b627b-6fabc7a0"
            )
        )
        self.assertTrue(prune_main_caches.is_protected_cache_key("v0-rust-nightly-Linux-bbb"))
        self.assertTrue(
            prune_main_caches.is_protected_cache_key(
                "v0-rust-integration-full-nightly-Linux-x64-1"
            )
        )
        self.assertTrue(
            prune_main_caches.is_protected_cache_key(
                "v0-rust-nightly-benchmarks-playwright-Linux-x64-1"
            )
        )
        self.assertFalse(
            prune_main_caches.is_protected_cache_key(
                "v0-rust-nightly-benchmarks-node-cache-1"
            )
        )
        self.assertFalse(
            prune_main_caches.is_protected_cache_key(
                "node-cache-Linux-x64-npm-abc123"
            )
        )
        self.assertTrue(
            prune_main_caches.is_protected_cache_key(
                "v0-rust-nightly-benchmarks-unbak-testdata-p0-1"
            )
        )

        # Combined protected tokens still prevent deletion in plan_prune().
        raw = [
            _make_cache(1, "v0-rust-nightly-benchmarks-playwright-1", "2026-12-22T04:00:00Z"),
            _make_cache(2, "v0-rust-nightly-benchmarks-playwright-2", "2026-12-23T04:00:00Z"),
            _make_cache(3, "v0-rust-nightly-benchmarks-playwright-3", "2026-12-24T04:00:00Z"),
        ]
        plan = prune_main_caches.plan_prune(prune_main_caches.parse_cache_entries(raw))
        self.assertEqual({e.id for e in plan.keep}, {1, 2, 3})
        self.assertEqual(plan.delete, [])

    def test_nightly_benchmarks_keep_validation_and_cli_override(self) -> None:
        raw = [
            _make_cache(1, "v0-rust-nightly-benchmarks-Linux-x64-1", "2026-12-23T04:00:00Z"),
            _make_cache(2, "v0-rust-nightly-benchmarks-Linux-x64-2", "2026-12-24T04:00:00Z"),
            _make_cache(3, "v0-rust-nightly-benchmarks-Linux-x64-3", "2026-12-25T04:00:00Z"),
        ]
        entries = prune_main_caches.parse_cache_entries(raw)
        with self.assertRaisesRegex(ValueError, "nightly_benchmarks_keep must be >= 1"):
            prune_main_caches.plan_prune(entries, nightly_benchmarks_keep=0)

        def fake_fetch(url: str, _token: str, _timeout: int) -> dict[str, Any]:
            if "/actions/caches?" in url:
                return {"total_count": len(raw), "actions_caches": raw}
            raise AssertionError(f"unexpected GET {url}")

        def fake_delete(_url: str, _token: str, _timeout: int) -> int:
            return 204

        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            rc_invalid = prune_main_caches.main(
                ["--dry-run", "--nightly-benchmarks-keep", "0"],
                env={"GITHUB_REPOSITORY": "gaurav46/unbak", "GITHUB_TOKEN": "tok"},
                fetcher=fake_fetch,
                deleter=fake_delete,
            )
        self.assertEqual(rc_invalid, 1)
        self.assertIn("nightly_benchmarks_keep must be >= 1", stderr.getvalue())

        stdout = io.StringIO()
        with contextlib.redirect_stdout(stdout):
            rc_override = prune_main_caches.main(
                ["--dry-run", "--nightly-benchmarks-keep", "1"],
                env={"GITHUB_REPOSITORY": "gaurav46/unbak", "GITHUB_TOKEN": "tok"},
                fetcher=fake_fetch,
                deleter=fake_delete,
            )
        output = stdout.getvalue()
        self.assertEqual(rc_override, 0)
        self.assertIn("would delete: id=1 key=v0-rust-nightly-benchmarks-Linux-x64-1", output)
        self.assertIn("would delete: id=2 key=v0-rust-nightly-benchmarks-Linux-x64-2", output)
        self.assertNotIn("would delete: id=3", output)

    def test_retains_newest_two_npm_caches_and_keeps_other_node_cache_keys(self) -> None:
        raw = [
            _make_cache(1, "node-cache-Linux-x64-npm-1111", "2026-12-22T10:00:00Z"),
            _make_cache(2, "node-cache-Linux-x64-npm-2222", "2026-12-23T10:00:00Z"),
            _make_cache(3, "node-cache-Linux-x64-npm-3333", "2026-12-24T10:00:00Z"),
            _make_cache(4, "node-cache-Linux-x64-npm-4444", "2026-12-25T10:00:00Z"),
            # Other unmanaged node-cache-* keys remain untouched.
            _make_cache(5, "node-cache-Linux-npm-abc123", "2026-12-20T10:00:00Z"),
            _make_cache(6, "node-cache-Linux-x64-yarn-9999", "2026-12-20T10:00:00Z"),
            # Open PR npm cache stays untouched when PR is not in closed_pr_numbers.
            _make_cache(
                7,
                "node-cache-Linux-x64-npm-pr-open",
                "2026-12-20T10:00:00Z",
                ref="refs/pull/42/merge",
            ),
        ]
        entries = prune_main_caches.parse_cache_entries(raw)
        plan = prune_main_caches.plan_prune(entries)

        self.assertEqual({e.id for e in plan.keep}, {3, 4, 5, 6, 7})
        self.assertEqual({e.id for e in plan.delete}, {1, 2})

    def test_npm_keep_validation_and_cli_override(self) -> None:
        raw = [
            _make_cache(1, "node-cache-Linux-x64-npm-1", "2026-12-23T10:00:00Z"),
            _make_cache(2, "node-cache-Linux-x64-npm-2", "2026-12-24T10:00:00Z"),
            _make_cache(3, "node-cache-Linux-x64-npm-3", "2026-12-25T10:00:00Z"),
        ]
        entries = prune_main_caches.parse_cache_entries(raw)
        with self.assertRaisesRegex(ValueError, "npm_keep must be >= 1"):
            prune_main_caches.plan_prune(entries, npm_keep=0)

        def fake_fetch(url: str, _token: str, _timeout: int) -> dict[str, Any]:
            if "/actions/caches?" in url:
                return {"total_count": len(raw), "actions_caches": raw}
            raise AssertionError(f"unexpected GET {url}")

        def fake_delete(_url: str, _token: str, _timeout: int) -> int:
            return 204

        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            rc_invalid = prune_main_caches.main(
                ["--dry-run", "--npm-keep", "0"],
                env={"GITHUB_REPOSITORY": "gaurav46/unbak", "GITHUB_TOKEN": "tok"},
                fetcher=fake_fetch,
                deleter=fake_delete,
            )
        self.assertEqual(rc_invalid, 1)
        self.assertIn("npm_keep must be >= 1", stderr.getvalue())

        stdout = io.StringIO()
        with contextlib.redirect_stdout(stdout):
            rc_override = prune_main_caches.main(
                ["--dry-run", "--npm-keep", "1"],
                env={"GITHUB_REPOSITORY": "gaurav46/unbak", "GITHUB_TOKEN": "tok"},
                fetcher=fake_fetch,
                deleter=fake_delete,
            )
        output = stdout.getvalue()
        self.assertEqual(rc_override, 0)
        self.assertIn("would delete: id=1 key=node-cache-Linux-x64-npm-1", output)
        self.assertIn("would delete: id=2 key=node-cache-Linux-x64-npm-2", output)
        self.assertNotIn("would delete: id=3", output)

    def test_retains_newest_two_setup_go_caches_per_os_arch_and_respects_guards(self) -> None:
        raw = [
            _make_cache(1, "setup-go-Linux-x64-go-1.25.0-aaaa1111", "2026-12-22T10:00:00Z"),
            _make_cache(2, "setup-go-Linux-x64-go-1.26.12-bbbb2222", "2026-12-23T10:00:00Z"),
            _make_cache(3, "setup-go-Linux-x64-go-1.26.12-cccc3333", "2026-12-24T10:00:00Z"),
            _make_cache(4, "setup-go-Linux-x64-go-1.26.12-dddd4444", "2026-12-25T10:00:00Z"),
            _make_cache(5, "setup-go-macOS-arm64-go-1.25.0-1111aaaa", "2026-12-22T10:00:00Z"),
            _make_cache(6, "setup-go-macOS-arm64-go-1.26.12-2222bbbb", "2026-12-23T10:00:00Z"),
            _make_cache(7, "setup-go-macOS-arm64-go-1.26.12-3333cccc", "2026-12-24T10:00:00Z"),
            _make_cache(8, "setup-go-Linux-arm64-go-1.26.12-4444dddd", "2026-12-21T10:00:00Z"),
            _make_cache(9, "setup-go-1.25.0", "2026-12-20T10:00:00Z"),
            _make_cache(10, "setup-go-go-1.26.11-eeee", "2026-12-21T10:00:00Z"),
            _make_cache(11, "setup-go-go-1.26.12-ffff", "2026-12-22T10:00:00Z"),
            _make_cache(12, "setup-go-Linux-x64-nightly-go-1.25.0-old", "2026-12-19T10:00:00Z"),
            _make_cache(13, "setup-go-Linux-x64-playwright-go-1.25.0-old", "2026-12-19T10:00:00Z"),
            _make_cache(14, "setup-go-Linux-x64-unbak-testdata-p0-old", "2026-12-19T10:00:00Z"),
            _make_cache(
                15,
                "setup-go-Linux-x64-go-1.25.0-pr-open",
                "2026-12-19T10:00:00Z",
                ref="refs/pull/42/merge",
            ),
            _make_cache(
                16,
                "setup-go-Linux-x64-go-1.25.0-feature",
                "2026-12-19T10:00:00Z",
                ref="refs/heads/feature-go",
            ),
        ]
        entries = prune_main_caches.parse_cache_entries(raw)
        plan = prune_main_caches.plan_prune(entries)

        self.assertEqual(
            {e.id for e in plan.keep},
            {3, 4, 6, 7, 8, 10, 11, 12, 13, 14, 15, 16},
        )
        self.assertEqual({e.id for e in plan.delete}, {1, 2, 5, 9})

    def test_go_keep_validation_and_cli_override(self) -> None:
        raw = [
            _make_cache(1, "setup-go-Linux-x64-go-1.25.0-1111", "2026-12-23T10:00:00Z"),
            _make_cache(2, "setup-go-Linux-x64-go-1.26.12-2222", "2026-12-24T10:00:00Z"),
            _make_cache(3, "setup-go-Linux-x64-go-1.26.12-3333", "2026-12-25T10:00:00Z"),
        ]
        entries = prune_main_caches.parse_cache_entries(raw)
        with self.assertRaisesRegex(ValueError, "go_keep must be >= 1"):
            prune_main_caches.plan_prune(entries, go_keep=0)

        def fake_fetch(url: str, _token: str, _timeout: int) -> dict[str, Any]:
            if "/actions/caches?" in url:
                return {"total_count": len(raw), "actions_caches": raw}
            raise AssertionError(f"unexpected URL: {url}")

        def fake_delete(_url: str, _token: str, _timeout: int) -> None:
            raise AssertionError("dry-run must not call deleter")

        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            rc_invalid = prune_main_caches.main(
                ["--dry-run", "--go-keep", "0"],
                env={"GITHUB_REPOSITORY": "gaurav46/unbak", "GITHUB_TOKEN": "tok"},
                fetcher=fake_fetch,
                deleter=fake_delete,
            )
        self.assertEqual(rc_invalid, 1)
        self.assertIn("go_keep must be >= 1", stderr.getvalue())

        stdout = io.StringIO()
        with contextlib.redirect_stdout(stdout):
            rc_override = prune_main_caches.main(
                ["--dry-run", "--go-keep", "1"],
                env={"GITHUB_REPOSITORY": "gaurav46/unbak", "GITHUB_TOKEN": "tok"},
                fetcher=fake_fetch,
                deleter=fake_delete,
            )
        output = stdout.getvalue()
        self.assertEqual(rc_override, 0)
        self.assertIn("would delete: id=1 key=setup-go-Linux-x64-go-1.25.0-1111", output)
        self.assertIn("would delete: id=2 key=setup-go-Linux-x64-go-1.26.12-2222", output)
        self.assertNotIn("would delete: id=3", output)

    def test_retains_newest_two_pip_caches_and_keeps_other_refs_and_protected(self) -> None:
        raw = [
            _make_cache(1, "setup-python-Linux-x64-Ubuntu-24.04-python-3.14.0-pip-1111", "2026-12-22T10:00:00Z"),
            _make_cache(2, "setup-python-Linux-x64-Ubuntu-24.04-python-3.14.0-pip-2222", "2026-12-23T10:00:00Z"),
            _make_cache(3, "setup-python-Linux-x64-Ubuntu-24.04-python-3.14.0-pip-3333", "2026-12-24T10:00:00Z"),
            _make_cache(4, "setup-python-Linux-x64-Ubuntu-24.04-python-3.14.0-pip-4444", "2026-12-25T10:00:00Z"),
            _make_cache(
                5,
                "setup-python-Linux-x64-Ubuntu-24.04-python-3.14.0-pip-pr-open",
                "2026-12-20T10:00:00Z",
                ref="refs/pull/42/merge",
            ),
            _make_cache(
                6,
                "setup-python-Linux-x64-playwright-9999",
                "2026-12-20T10:00:00Z",
            ),
        ]
        entries = prune_main_caches.parse_cache_entries(raw)
        plan = prune_main_caches.plan_prune(entries)

        self.assertEqual({e.id for e in plan.keep}, {3, 4, 5, 6})
        self.assertEqual({e.id for e in plan.delete}, {1, 2})

    def test_pip_keep_validation_and_cli_override(self) -> None:
        raw = [
            _make_cache(1, "setup-python-Linux-x64-pip-1", "2026-12-23T10:00:00Z"),
            _make_cache(2, "setup-python-Linux-x64-pip-2", "2026-12-24T10:00:00Z"),
            _make_cache(3, "setup-python-Linux-x64-pip-3", "2026-12-25T10:00:00Z"),
        ]
        entries = prune_main_caches.parse_cache_entries(raw)
        with self.assertRaisesRegex(ValueError, "pip_keep must be >= 1"):
            prune_main_caches.plan_prune(entries, pip_keep=0)

        def fake_fetch(url: str, _token: str, _timeout: int) -> dict[str, Any]:
            if "/actions/caches?" in url:
                return {"total_count": len(raw), "actions_caches": raw}
            raise AssertionError(f"unexpected URL: {url}")

        def fake_delete(_url: str, _token: str, _timeout: int) -> None:
            raise AssertionError("dry-run must not call deleter")

        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            rc_invalid = prune_main_caches.main(
                ["--dry-run", "--pip-keep", "0"],
                env={"GITHUB_REPOSITORY": "gaurav46/unbak", "GITHUB_TOKEN": "tok"},
                fetcher=fake_fetch,
                deleter=fake_delete,
            )
        self.assertEqual(rc_invalid, 1)
        self.assertIn("pip_keep must be >= 1", stderr.getvalue())

        stdout = io.StringIO()
        with contextlib.redirect_stdout(stdout):
            rc_override = prune_main_caches.main(
                ["--dry-run", "--pip-keep", "1"],
                env={"GITHUB_REPOSITORY": "gaurav46/unbak", "GITHUB_TOKEN": "tok"},
                fetcher=fake_fetch,
                deleter=fake_delete,
            )
        output = stdout.getvalue()
        self.assertEqual(rc_override, 0)
        self.assertIn("would delete: id=1 key=setup-python-Linux-x64-pip-1", output)
        self.assertIn("would delete: id=2 key=setup-python-Linux-x64-pip-2", output)
        self.assertNotIn("would delete: id=3", output)

    def test_prunes_closed_pr_caches_regardless_of_key_while_keeping_open_prs_and_other_refs(self) -> None:
        raw = [
            # Closed PR #1204: all entries deleted regardless of key or protected tokens
            _make_cache(
                101,
                "node-cache-Linux-x64-npm-closed",
                "2026-12-29T10:00:00Z",
                ref="refs/pull/1204/merge",
            ),
            _make_cache(
                102,
                "Linux-playwright-chromium-1.52.0",
                "2026-12-29T10:01:00Z",
                ref="refs/pull/1204/merge",
            ),
            _make_cache(
                103,
                "unmanaged-custom-key",
                "2026-12-29T10:02:00Z",
                ref="refs/pull/1204/merge",
            ),
            # Open PR #1205: kept
            _make_cache(
                201,
                "node-cache-Linux-x64-npm-open",
                "2026-12-29T11:00:00Z",
                ref="refs/pull/1205/merge",
            ),
            # Other non-target branch ref: kept
            _make_cache(
                301,
                "node-cache-Linux-x64-npm-feature",
                "2026-12-29T11:00:00Z",
                ref="refs/heads/feature-branch",
            ),
            # Main ref: kept (only 1 npm entry)
            _make_cache(
                401,
                "node-cache-Linux-x64-npm-main",
                "2026-12-29T12:00:00Z",
                ref="refs/heads/main",
            ),
        ]
        entries = prune_main_caches.parse_cache_entries(raw)
        plan = prune_main_caches.plan_prune(entries, closed_pr_numbers={1204})

        self.assertEqual({e.id for e in plan.delete}, {101, 102, 103})
        self.assertEqual({e.id for e in plan.keep}, {201, 301, 401})

    def test_end_to_end_prunes_closed_pr_caches_and_supports_disable_flag(self) -> None:
        requested_urls: list[str] = []
        delete_calls: list[str] = []
        raw = [
            _make_cache(1, "node-cache-Linux-x64-npm-closed-1", "2026-12-29T10:00:00Z", ref="refs/pull/1204/merge"),
            _make_cache(2, "Linux-playwright-chromium-1.52.0", "2026-12-29T10:01:00Z", ref="refs/pull/1204/merge"),
            _make_cache(3, "node-cache-Linux-x64-npm-open", "2026-12-29T11:00:00Z", ref="refs/pull/1205/merge"),
            _make_cache(4, "node-cache-Linux-x64-npm-main-1", "2026-12-27T10:00:00Z", ref="refs/heads/main"),
            _make_cache(5, "node-cache-Linux-x64-npm-main-2", "2026-12-28T10:00:00Z", ref="refs/heads/main"),
            _make_cache(6, "node-cache-Linux-x64-npm-main-3", "2026-12-29T10:00:00Z", ref="refs/heads/main"),
        ]

        def fake_fetch(url: str, _token: str, _timeout: int) -> dict[str, Any]:
            requested_urls.append(url)
            if "/actions/caches?" in url:
                return {"total_count": len(raw), "actions_caches": raw}
            if url.endswith("/pulls/1204"):
                return {"number": 1204, "state": "closed"}
            if url.endswith("/pulls/1205"):
                return {"number": 1205, "state": "open"}
            raise AssertionError(f"unexpected GET {url}")

        def fake_delete(url: str, _token: str, _timeout: int) -> int:
            delete_calls.append(url)
            return 204

        plan, deleted_ids, warnings, errors = prune_main_caches.prune_main_caches(
            repo="gaurav46/unbak",
            token="tok",
            fetcher=fake_fetch,
            deleter=fake_delete,
        )
        self.assertEqual({e.id for e in plan.delete}, {1, 2, 4})
        self.assertEqual(set(deleted_ids), {1, 2, 4})
        self.assertEqual(warnings, [])
        self.assertEqual(errors, [])

        # list_caches omits the `ref` query parameter when pruning closed PR caches.
        cache_query = urllib.parse.parse_qs(urllib.parse.urlparse(requested_urls[0]).query)
        self.assertNotIn("ref", cache_query)
        # Each unique PR number is queried exactly once.
        pr_urls = [u for u in requested_urls if "/pulls/" in u]
        self.assertEqual(len(pr_urls), 2)

        # Disabling closed PR pruning skips PR API lookups; ref filtering is
        # restored once release-tag pruning is also disabled.
        disabled_urls: list[str] = []
        disabled_deletes: list[str] = []

        def fake_fetch_disabled(url: str, _token: str, _timeout: int) -> dict[str, Any]:
            disabled_urls.append(url)
            if "/actions/caches?" in url:
                return {"total_count": len(raw), "actions_caches": raw}
            raise AssertionError(f"unexpected GET {url}")

        def fake_delete_disabled(url: str, _token: str, _timeout: int) -> int:
            disabled_deletes.append(url)
            return 204

        stdout = io.StringIO()
        with contextlib.redirect_stdout(stdout):
            rc = prune_main_caches.main(
                ["--no-prune-closed-pr-caches"],
                env={"GITHUB_REPOSITORY": "gaurav46/unbak", "GITHUB_TOKEN": "tok"},
                fetcher=fake_fetch_disabled,
                deleter=fake_delete_disabled,
            )
        self.assertEqual(rc, 0)
        disabled_query = urllib.parse.parse_qs(urllib.parse.urlparse(disabled_urls[0]).query)
        self.assertNotIn("ref", disabled_query)
        self.assertEqual(len(disabled_urls), 1)
        self.assertEqual(len(disabled_deletes), 1)
        self.assertTrue(disabled_deletes[0].endswith("/4"))

        both_disabled_urls: list[str] = []
        both_disabled_deletes: list[str] = []

        def fake_fetch_both_disabled(url: str, _token: str, _timeout: int) -> dict[str, Any]:
            both_disabled_urls.append(url)
            if "/actions/caches?" in url:
                return {"total_count": len(raw), "actions_caches": raw}
            raise AssertionError(f"unexpected GET {url}")

        def fake_delete_both_disabled(url: str, _token: str, _timeout: int) -> int:
            both_disabled_deletes.append(url)
            return 204

        stdout_both = io.StringIO()
        with contextlib.redirect_stdout(stdout_both):
            rc_both = prune_main_caches.main(
                ["--no-prune-closed-pr-caches", "--no-prune-release-tag-caches"],
                env={"GITHUB_REPOSITORY": "gaurav46/unbak", "GITHUB_TOKEN": "tok"},
                fetcher=fake_fetch_both_disabled,
                deleter=fake_delete_both_disabled,
            )
        self.assertEqual(rc_both, 0)
        both_disabled_query = urllib.parse.parse_qs(
            urllib.parse.urlparse(both_disabled_urls[0]).query
        )
        self.assertEqual(both_disabled_query.get("ref"), ["refs/heads/main"])
        self.assertEqual(len(both_disabled_urls), 1)
        self.assertEqual(len(both_disabled_deletes), 1)
        self.assertTrue(both_disabled_deletes[0].endswith("/4"))

    def test_pr_lookup_failure_warns_and_keeps_caches(self) -> None:
        cases: list[tuple[str, Exception, str]] = [
            (
                "HTTP 403",
                urllib.error.HTTPError(
                    "https://api.github.com/repos/gaurav46/unbak/pulls/1205",
                    403,
                    "Forbidden",
                    email.message.Message(),
                    None,
                ),
                "HTTP 403",
            ),
            ("URLError", urllib.error.URLError("dns failure"), "dns failure"),
            ("TimeoutError", TimeoutError("timed out"), "timed out"),
        ]
        for label, exc, expected_snippet in cases:
            with self.subTest(error=label):
                delete_calls: list[str] = []
                raw = [
                    _make_cache(1, "node-cache-Linux-x64-npm-closed", "2026-12-29T10:00:00Z", ref="refs/pull/1204/merge"),
                    _make_cache(2, "node-cache-Linux-x64-npm-lookup-fail", "2026-12-29T10:00:00Z", ref="refs/pull/1205/merge"),
                ]

                def fake_fetch(
                    url: str,
                    _token: str,
                    _timeout: int,
                    err: Exception = exc,
                ) -> dict[str, Any]:
                    if "/actions/caches?" in url:
                        return {"total_count": len(raw), "actions_caches": raw}
                    if url.endswith("/pulls/1204"):
                        return {"number": 1204, "state": "closed"}
                    if url.endswith("/pulls/1205"):
                        raise err
                    raise AssertionError(f"unexpected GET {url}")

                def fake_delete(url: str, _token: str, _timeout: int) -> int:
                    delete_calls.append(url)
                    return 204

                stdout = io.StringIO()
                with contextlib.redirect_stdout(stdout):
                    rc = prune_main_caches.main(
                        [],
                        env={"GITHUB_REPOSITORY": "gaurav46/unbak", "GITHUB_TOKEN": "tok"},
                        fetcher=fake_fetch,
                        deleter=fake_delete,
                    )

                output = stdout.getvalue()
                self.assertEqual(rc, 0)
                self.assertEqual(len(delete_calls), 1)
                self.assertTrue(delete_calls[0].endswith("/1"))
                self.assertIn("::warning::Failed to resolve state for PR #1205", output)
                self.assertIn(expected_snippet, output)
                self.assertIn("keeping its caches", output)
                self.assertNotIn("::error::", output)

    def test_dry_run_issues_zero_delete_requests(self) -> None:
        delete_calls: list[str] = []

        def fake_fetch(url: str, token: str, timeout: int) -> dict[str, Any]:
            self.assertEqual(token, "tok")
            self.assertEqual(timeout, prune_main_caches.REQUEST_TIMEOUT_SECONDS)
            if "/actions/caches?" in url:
                return {
                    "total_count": 10,
                    "actions_caches": [
                        _make_cache(1, "v0-rust-rust-workspace-1", "2026-12-23T10:00:00Z"),
                        _make_cache(2, "v0-rust-rust-workspace-2", "2026-12-23T11:00:00Z"),
                        _make_cache(3, "v0-rust-rust-workspace-3", "2026-12-23T12:00:00Z"),
                        _make_cache(4, "v0-rust-fuzz-Linux-x64-1", "2026-12-22T10:00:00Z"),
                        _make_cache(5, "v0-rust-fuzz-Linux-x64-2", "2026-12-23T10:00:00Z"),
                        _make_cache(6, "v0-rust-fuzz-Linux-x64-3", "2026-12-24T10:00:00Z"),
                        _make_cache(7, "v0-rust-fuzz-Linux-x64-4", "2026-12-25T10:00:00Z"),
                        _make_cache(8, "v0-rust-integration-full-Linux-x64-1", "2026-12-23T03:30:00Z"),
                        _make_cache(9, "v0-rust-integration-full-Linux-x64-2", "2026-12-24T03:30:00Z"),
                        _make_cache(10, "v0-rust-integration-full-Linux-x64-3", "2026-12-25T03:30:00Z"),
                    ],
                }
            raise AssertionError(f"unexpected GET {url}")

        def fake_delete(url: str, _token: str, _timeout: int) -> int:
            delete_calls.append(url)
            return 204

        stdout = io.StringIO()
        with contextlib.redirect_stdout(stdout):
            rc = prune_main_caches.main(
                ["--dry-run"],
                env={
                    "GITHUB_REPOSITORY": "gaurav46/unbak",
                    "GITHUB_TOKEN": "tok",
                },
                fetcher=fake_fetch,
                deleter=fake_delete,
            )
        output = stdout.getvalue()
        self.assertEqual(rc, 0)
        self.assertEqual(delete_calls, [])
        self.assertIn("would delete: id=1 key=v0-rust-rust-workspace-1", output)
        self.assertIn("would delete: id=4 key=v0-rust-fuzz-Linux-x64-1", output)
        self.assertIn("would delete: id=5 key=v0-rust-fuzz-Linux-x64-2", output)
        self.assertIn("would delete: id=8 key=v0-rust-integration-full-Linux-x64-1", output)
        self.assertNotIn("would delete: id=6", output)
        self.assertNotIn("would delete: id=7", output)
        self.assertNotIn("would delete: id=9", output)
        self.assertNotIn("would delete: id=10", output)

    def test_end_to_end_resolves_buildkit_cutoff_and_deletes_superseded(self) -> None:
        delete_calls: list[str] = []

        def fake_fetch(url: str, _token: str, _timeout: int) -> dict[str, Any]:
            if "/actions/caches?" in url:
                return {
                    "total_count": 10,
                    "actions_caches": [
                        _make_cache(1, "v0-rust-rust-workspace-1", "2026-12-23T10:00:00Z"),
                        _make_cache(2, "v0-rust-rust-workspace-2", "2026-12-23T11:00:00Z"),
                        _make_cache(3, "v0-rust-rust-workspace-3", "2026-12-23T12:00:00Z"),
                        _make_cache(10, "index-ci-containers-builder", "2026-12-23T19:00:00Z"),
                        _make_cache(11, "index-ci-containers-builder", "2026-12-23T21:10:00Z"),
                        _make_cache(12, "index-ci-unbak-server", "2026-12-23T18:40:00Z"),
                        _make_cache(13, "index-ci-unbak-worker", "2026-12-23T18:45:00Z"),
                        _make_cache(14, "index-ci-containers", "2026-12-23T18:30:00Z"),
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
                            "name": "Containers · build",
                            "conclusion": "success",
                            "started_at": "2026-12-23T21:00:00Z",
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

        plan, deleted_ids, warnings, errors = prune_main_caches.prune_main_caches(
            repo="gaurav46/unbak",
            token="tok",
            fetcher=fake_fetch,
            deleter=fake_delete,
        )
        self.assertEqual({e.id for e in plan.delete}, {1, 10, 12, 13, 14, 20})
        self.assertEqual(set(deleted_ids), {1, 12, 13, 14, 20})
        self.assertEqual(len(delete_calls), 6)
        self.assertTrue(any("404" in w for w in warnings))
        self.assertEqual(errors, [])

    def test_main_fails_on_non_404_http_errors_and_continues_deleting(self) -> None:
        for status_code, reason in ((403, "Forbidden"), (429, "Too Many Requests"), (500, "Internal Server Error")):
            with self.subTest(status_code=status_code):
                delete_calls: list[str] = []

                def fake_fetch(url: str, _token: str, _timeout: int) -> dict[str, Any]:
                    if "/actions/caches?" in url:
                        return {
                            "total_count": 4,
                            "actions_caches": [
                                _make_cache(1, "v0-rust-rust-workspace-1", "2026-12-23T10:00:00Z"),
                                _make_cache(2, "v0-rust-rust-workspace-2", "2026-12-23T11:00:00Z"),
                                _make_cache(3, "v0-rust-rust-workspace-3", "2026-12-23T12:00:00Z"),
                                _make_cache(4, "v0-rust-rust-workspace-4", "2026-12-23T13:00:00Z"),
                            ],
                        }
                    raise AssertionError(f"unexpected GET {url}")

                def fake_delete(
                    url: str,
                    _token: str,
                    _timeout: int,
                    code: int = status_code,
                    msg: str = reason,
                ) -> int:
                    delete_calls.append(url)
                    if url.endswith("/2"):
                        raise urllib.error.HTTPError(
                            url, code, msg, email.message.Message(), None
                        )
                    return 204

                stdout = io.StringIO()
                with contextlib.redirect_stdout(stdout):
                    rc = prune_main_caches.main(
                        [],
                        env={
                            "GITHUB_REPOSITORY": "gaurav46/unbak",
                            "GITHUB_TOKEN": "tok",
                        },
                        fetcher=fake_fetch,
                        deleter=fake_delete,
                    )

                output = stdout.getvalue()
                self.assertEqual(rc, 1)
                self.assertEqual(len(delete_calls), 2)
                self.assertTrue(any(u.endswith("/1") for u in delete_calls))
                self.assertTrue(any(u.endswith("/2") for u in delete_calls))
                self.assertIn(
                    f"::error::Failed to delete cache id=2 (v0-rust-rust-workspace-2): HTTP {status_code}.",
                    output,
                )
                self.assertIn("deleted=1 failed=1", output)

    def test_main_fails_on_url_error_and_timeout_and_continues_deleting(self) -> None:
        cases: list[tuple[str, Exception, str]] = [
            ("URLError", urllib.error.URLError("connection reset"), "connection reset"),
            ("TimeoutError", TimeoutError("timed out"), "timed out"),
        ]
        for label, exc, expected_snippet in cases:
            with self.subTest(error=label):
                delete_calls: list[str] = []

                def fake_fetch(url: str, _token: str, _timeout: int) -> dict[str, Any]:
                    if "/actions/caches?" in url:
                        return {
                            "total_count": 4,
                            "actions_caches": [
                                _make_cache(1, "v0-rust-rust-workspace-1", "2026-12-23T10:00:00Z"),
                                _make_cache(2, "v0-rust-rust-workspace-2", "2026-12-23T11:00:00Z"),
                                _make_cache(3, "v0-rust-rust-workspace-3", "2026-12-23T12:00:00Z"),
                                _make_cache(4, "v0-rust-rust-workspace-4", "2026-12-23T13:00:00Z"),
                            ],
                        }
                    raise AssertionError(f"unexpected GET {url}")

                def fake_delete(
                    url: str,
                    _token: str,
                    _timeout: int,
                    err: Exception = exc,
                ) -> int:
                    delete_calls.append(url)
                    if url.endswith("/2"):
                        raise err
                    return 204

                stdout = io.StringIO()
                with contextlib.redirect_stdout(stdout):
                    rc = prune_main_caches.main(
                        [],
                        env={
                            "GITHUB_REPOSITORY": "gaurav46/unbak",
                            "GITHUB_TOKEN": "tok",
                        },
                        fetcher=fake_fetch,
                        deleter=fake_delete,
                    )

                output = stdout.getvalue()
                self.assertEqual(rc, 1)
                self.assertEqual(len(delete_calls), 2)
                self.assertTrue(any(u.endswith("/1") for u in delete_calls))
                self.assertTrue(any(u.endswith("/2") for u in delete_calls))
                self.assertIn("::error::Failed to delete cache id=2 (v0-rust-rust-workspace-2):", output)
                self.assertIn(expected_snippet, output)
                self.assertIn("deleted=1 failed=1", output)

    def test_main_returns_zero_on_http_404_during_delete(self) -> None:
        delete_calls: list[str] = []

        def fake_fetch(url: str, _token: str, _timeout: int) -> dict[str, Any]:
            if "/actions/caches?" in url:
                return {
                    "total_count": 4,
                    "actions_caches": [
                        _make_cache(1, "v0-rust-rust-workspace-1", "2026-12-23T10:00:00Z"),
                        _make_cache(2, "v0-rust-rust-workspace-2", "2026-12-23T11:00:00Z"),
                        _make_cache(3, "v0-rust-rust-workspace-3", "2026-12-23T12:00:00Z"),
                        _make_cache(4, "v0-rust-rust-workspace-4", "2026-12-23T13:00:00Z"),
                    ],
                }
            raise AssertionError(f"unexpected GET {url}")

        def fake_delete(url: str, _token: str, _timeout: int) -> int:
            delete_calls.append(url)
            if url.endswith("/2"):
                raise urllib.error.HTTPError(
                    url, 404, "Not Found", email.message.Message(), None
                )
            return 204

        stdout = io.StringIO()
        with contextlib.redirect_stdout(stdout):
            rc = prune_main_caches.main(
                [],
                env={
                    "GITHUB_REPOSITORY": "gaurav46/unbak",
                    "GITHUB_TOKEN": "tok",
                },
                fetcher=fake_fetch,
                deleter=fake_delete,
            )

        output = stdout.getvalue()
        self.assertEqual(rc, 0)
        self.assertEqual(len(delete_calls), 2)
        self.assertIn("::warning::Cache id=2 (v0-rust-rust-workspace-2) already deleted (HTTP 404).", output)
        self.assertNotIn("::error::", output)
        self.assertIn("deleted=1 failed=0", output)

    def test_find_latest_main_container_build_start_queries_completed_runs_and_uses_failed_ci_run(self) -> None:
        requested_urls: list[str] = []

        def fake_fetch(url: str, _token: str, _timeout: int) -> dict[str, Any]:
            requested_urls.append(url)
            if "/actions/workflows/ci.yml/runs?" in url:
                return {
                    "workflow_runs": [
                        {"id": 2414, "status": "completed", "conclusion": "failure"},
                        {"id": 2387, "status": "completed", "conclusion": "success"},
                    ]
                }
            if "/actions/runs/2414/jobs?" in url:
                return {
                    "jobs": [
                        {
                            "name": "UI · unit tests",
                            "conclusion": "failure",
                            "started_at": "2026-12-27T23:52:24Z",
                        },
                        {
                            "name": "Containers · build",
                            "conclusion": "success",
                            "started_at": "2026-12-27T23:52:45Z",
                        },
                    ]
                }
            raise AssertionError(f"unexpected GET {url}")

        cutoff = prune_main_caches.find_latest_main_container_build_start(
            "https://api.github.com",
            "gaurav46/unbak",
            "tok",
            fetcher=fake_fetch,
        )

        self.assertEqual(cutoff, datetime(2026, 12, 27, 23, 52, 45, tzinfo=timezone.utc))
        self.assertEqual(len(requested_urls), 2)
        parsed = urllib.parse.urlparse(requested_urls[0])
        params = urllib.parse.parse_qs(parsed.query)
        self.assertEqual(params.get("branch"), ["main"])
        self.assertEqual(params.get("event"), ["push"])
        self.assertEqual(params.get("status"), ["completed"])

    def test_find_latest_main_container_build_start_falls_back_when_newer_container_job_failed(self) -> None:
        def fake_fetch(url: str, _token: str, _timeout: int) -> dict[str, Any]:
            if "/actions/workflows/ci.yml/runs?" in url:
                return {
                    "workflow_runs": [
                        {"id": 2415, "status": "completed", "conclusion": "failure"},
                        {"id": 2414, "status": "completed", "conclusion": "failure"},
                        {"id": 2387, "status": "completed", "conclusion": "success"},
                    ]
                }
            if "/actions/runs/2415/jobs?" in url:
                return {
                    "jobs": [
                        {
                            "name": "Containers · build",
                            "conclusion": "failure",
                            "started_at": "2026-12-28T00:10:00Z",
                        },
                    ]
                }
            if "/actions/runs/2414/jobs?" in url:
                return {
                    "jobs": [
                        {
                            "name": "Containers · build",
                            "conclusion": "skipped",
                            "started_at": "2026-12-27T23:52:45Z",
                        },
                    ]
                }
            if "/actions/runs/2387/jobs?" in url:
                return {
                    "jobs": [
                        {
                            "name": "Containers · build",
                            "conclusion": "success",
                            "started_at": "2026-12-27T22:26:03Z",
                        },
                    ]
                }
            raise AssertionError(f"unexpected GET {url}")

        cutoff = prune_main_caches.find_latest_main_container_build_start(
            "https://api.github.com",
            "gaurav46/unbak",
            "tok",
            fetcher=fake_fetch,
        )
        self.assertEqual(cutoff, datetime(2026, 12, 27, 22, 26, 3, tzinfo=timezone.utc))

    def test_find_latest_main_container_build_start_returns_none_when_no_container_job_succeeded(self) -> None:
        def fake_fetch(url: str, _token: str, _timeout: int) -> dict[str, Any]:
            if "/actions/workflows/ci.yml/runs?" in url:
                return {
                    "workflow_runs": [
                        {"id": 2415, "status": "completed", "conclusion": "failure"},
                    ]
                }
            if "/actions/runs/2415/jobs?" in url:
                return {
                    "jobs": [
                        {
                            "name": "Containers · build",
                            "conclusion": "failure",
                            "started_at": "2026-12-28T00:10:00Z",
                        },
                    ]
                }
            raise AssertionError(f"unexpected GET {url}")

        cutoff = prune_main_caches.find_latest_main_container_build_start(
            "https://api.github.com",
            "gaurav46/unbak",
            "tok",
            fetcher=fake_fetch,
        )
        self.assertIsNone(cutoff)

    def test_retains_newest_release_binaries_per_target_triple_and_fallback_group(self) -> None:
        raw = [
            # 3-hyphen target: x86_64-unknown-linux-gnu -> keep newest 1 (id=2), delete id=1
            _make_cache(
                1,
                "v0-rust-build-binaries-release-x86_64-unknown-linux-gnu-aaaa1111",
                "2026-12-22T10:00:00Z",
            ),
            _make_cache(
                2,
                "v0-rust-build-binaries-release-x86_64-unknown-linux-gnu-bbbb2222",
                "2026-12-23T10:00:00Z",
            ),
            # 3-hyphen target: aarch64-unknown-linux-gnu -> keep newest 1 (id=4), delete id=3
            _make_cache(
                3,
                "v0-rust-build-binaries-release-aarch64-unknown-linux-gnu-aaaa1111",
                "2026-12-22T10:00:00Z",
            ),
            _make_cache(
                4,
                "v0-rust-build-binaries-release-aarch64-unknown-linux-gnu-bbbb2222",
                "2026-12-23T10:00:00Z",
            ),
            # 2-hyphen target: aarch64-apple-darwin -> keep newest 1 (id=6), delete id=5
            _make_cache(
                5,
                "v0-rust-build-binaries-release-aarch64-apple-darwin-aaaa1111",
                "2026-12-22T10:00:00Z",
            ),
            _make_cache(
                6,
                "v0-rust-build-binaries-release-aarch64-apple-darwin-bbbb2222",
                "2026-12-23T10:00:00Z",
            ),
            # 3-hyphen target: x86_64-pc-windows-gnu -> keep newest 1 (id=8), delete id=7
            _make_cache(
                7,
                "v0-rust-build-binaries-release-x86_64-pc-windows-gnu-aaaa1111",
                "2026-12-22T10:00:00Z",
            ),
            _make_cache(
                8,
                "v0-rust-build-binaries-release-x86_64-pc-windows-gnu-bbbb2222",
                "2026-12-23T10:00:00Z",
            ),
            # Unknown target triple falls back to shared prefix -> keep newest 1 (id=10), delete id=9
            _make_cache(
                9,
                "v0-rust-build-binaries-release-riscv64gc-unknown-linux-gnu-aaaa1111",
                "2026-12-22T10:00:00Z",
            ),
            _make_cache(
                10,
                "v0-rust-build-binaries-release-custom-target-bbbb2222",
                "2026-12-23T10:00:00Z",
            ),
            # Protected token overrides release binary prefix -> kept
            _make_cache(
                11,
                "v0-rust-build-binaries-release-aarch64-apple-darwin-nightly-old",
                "2026-12-20T10:00:00Z",
            ),
            # Non-main feature branch -> kept
            _make_cache(
                12,
                "v0-rust-build-binaries-release-x86_64-unknown-linux-gnu-feature",
                "2026-12-20T10:00:00Z",
                ref="refs/heads/feature-release",
            ),
        ]
        entries = prune_main_caches.parse_cache_entries(raw)
        plan = prune_main_caches.plan_prune(entries)

        self.assertEqual({e.id for e in plan.keep}, {2, 4, 6, 8, 10, 11, 12})
        self.assertEqual({e.id for e in plan.delete}, {1, 3, 5, 7, 9})

    def test_release_binaries_keep_validation_and_cli_override(self) -> None:
        raw = [
            _make_cache(
                1,
                "v0-rust-build-binaries-release-aarch64-apple-darwin-1111",
                "2026-12-23T10:00:00Z",
            ),
            _make_cache(
                2,
                "v0-rust-build-binaries-release-aarch64-apple-darwin-2222",
                "2026-12-24T10:00:00Z",
            ),
            _make_cache(
                3,
                "v0-rust-build-binaries-release-aarch64-apple-darwin-3333",
                "2026-12-25T10:00:00Z",
            ),
        ]
        entries = prune_main_caches.parse_cache_entries(raw)
        with self.assertRaisesRegex(ValueError, "release_binaries_keep must be >= 1"):
            prune_main_caches.plan_prune(entries, release_binaries_keep=0)

        def fake_fetch(url: str, _token: str, _timeout: int) -> dict[str, Any]:
            if "/actions/caches?" in url:
                return {"total_count": len(raw), "actions_caches": raw}
            raise AssertionError(f"unexpected URL: {url}")

        def fake_delete(_url: str, _token: str, _timeout: int) -> int:
            raise AssertionError("dry-run must not call deleter")

        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            rc_invalid = prune_main_caches.main(
                ["--dry-run", "--release-binaries-keep", "0"],
                env={"GITHUB_REPOSITORY": "gaurav46/unbak", "GITHUB_TOKEN": "tok"},
                fetcher=fake_fetch,
                deleter=fake_delete,
            )
        self.assertEqual(rc_invalid, 1)
        self.assertIn("release_binaries_keep must be >= 1", stderr.getvalue())

        stdout = io.StringIO()
        with contextlib.redirect_stdout(stdout):
            rc_override = prune_main_caches.main(
                ["--dry-run", "--release-binaries-keep", "2"],
                env={"GITHUB_REPOSITORY": "gaurav46/unbak", "GITHUB_TOKEN": "tok"},
                fetcher=fake_fetch,
                deleter=fake_delete,
            )
        output = stdout.getvalue()
        self.assertEqual(rc_override, 0)
        self.assertIn(
            "would delete: id=1 key=v0-rust-build-binaries-release-aarch64-apple-darwin-1111",
            output,
        )
        self.assertNotIn("would delete: id=2", output)
        self.assertNotIn("would delete: id=3", output)

    def test_deletes_legacy_sbom_caches_on_main_while_respecting_guards(self) -> None:
        raw = [
            _make_cache(1, "v0-rust-sbom-Linux-x64-1111", "2026-12-23T10:00:00Z"),
            _make_cache(2, "v0-rust-sbom-Linux-x64-2222", "2026-12-24T10:00:00Z"),
            # Protected token -> kept
            _make_cache(3, "v0-rust-sbom-playwright-3333", "2026-12-24T11:00:00Z"),
            # Non-target branch -> kept
            _make_cache(
                4,
                "v0-rust-sbom-Linux-x64-feature",
                "2026-12-24T12:00:00Z",
                ref="refs/heads/feature-sbom",
            ),
        ]
        entries = prune_main_caches.parse_cache_entries(raw)
        plan = prune_main_caches.plan_prune(entries)

        self.assertEqual({e.id for e in plan.delete}, {1, 2})
        self.assertEqual({e.id for e in plan.keep}, {3, 4})

    def test_prunes_release_tag_caches_and_supports_disable_flag(self) -> None:
        raw = [
            # Release tag v0.1.0 release caches -> deleted when enabled
            _make_cache(
                1,
                "v0-rust-build-binaries-release-x86_64-unknown-linux-gnu-1111",
                "2026-12-24T10:00:00Z",
                ref="refs/tags/v0.1.0",
            ),
            _make_cache(
                2,
                "v0-rust-sbom-Linux-x64-2222",
                "2026-12-24T10:05:00Z",
                ref="refs/tags/v0.1.0",
            ),
            # Unrelated / protected keys on refs/tags/v* -> kept
            _make_cache(
                3,
                "node-cache-Linux-x64-npm-tag",
                "2026-12-24T10:10:00Z",
                ref="refs/tags/v0.1.0",
            ),
            _make_cache(
                4,
                "v0-rust-sbom-nightly-tag",
                "2026-12-24T10:15:00Z",
                ref="refs/tags/v0.1.0",
            ),
            # Non-release tags and branches -> kept even with release cache key prefixes
            _make_cache(
                5,
                "v0-rust-build-binaries-release-aarch64-apple-darwin-3333",
                "2026-12-24T10:20:00Z",
                ref="refs/tags/release-0.1.0",
            ),
            _make_cache(
                6,
                "v0-rust-sbom-Linux-x64-4444",
                "2026-12-24T10:25:00Z",
                ref="refs/heads/v0.1.0",
            ),
        ]
        entries = prune_main_caches.parse_cache_entries(raw)

        plan_enabled = prune_main_caches.plan_prune(entries, prune_release_tag_caches=True)
        self.assertEqual({e.id for e in plan_enabled.delete}, {1, 2})
        self.assertEqual({e.id for e in plan_enabled.keep}, {3, 4, 5, 6})

        plan_disabled = prune_main_caches.plan_prune(entries, prune_release_tag_caches=False)
        self.assertEqual(plan_disabled.delete, [])
        self.assertEqual({e.id for e in plan_disabled.keep}, {1, 2, 3, 4, 5, 6})

        # CLI end-to-end: default deletes tag caches and omits `ref` even when
        # closed-PR pruning is disabled; disabling release-tag pruning preserves
        # tag caches.
        requested_urls: list[str] = []
        delete_calls: list[str] = []

        def fake_fetch(url: str, _token: str, _timeout: int) -> dict[str, Any]:
            requested_urls.append(url)
            if "/actions/caches?" in url:
                return {"total_count": len(raw), "actions_caches": raw}
            raise AssertionError(f"unexpected GET {url}")

        def fake_delete(url: str, _token: str, _timeout: int) -> int:
            delete_calls.append(url)
            return 204

        stdout_enabled = io.StringIO()
        with contextlib.redirect_stdout(stdout_enabled):
            rc_enabled = prune_main_caches.main(
                ["--no-prune-closed-pr-caches"],
                env={"GITHUB_REPOSITORY": "gaurav46/unbak", "GITHUB_TOKEN": "tok"},
                fetcher=fake_fetch,
                deleter=fake_delete,
            )
        self.assertEqual(rc_enabled, 0)
        query_enabled = urllib.parse.parse_qs(urllib.parse.urlparse(requested_urls[0]).query)
        self.assertNotIn("ref", query_enabled)
        self.assertEqual(len(delete_calls), 2)
        self.assertTrue(any(u.endswith("/1") for u in delete_calls))
        self.assertTrue(any(u.endswith("/2") for u in delete_calls))

        disabled_urls: list[str] = []
        disabled_deletes: list[str] = []

        def fake_fetch_disabled(url: str, _token: str, _timeout: int) -> dict[str, Any]:
            disabled_urls.append(url)
            if "/actions/caches?" in url:
                return {"total_count": len(raw), "actions_caches": raw}
            raise AssertionError(f"unexpected GET {url}")

        def fake_delete_disabled(url: str, _token: str, _timeout: int) -> int:
            disabled_deletes.append(url)
            return 204

        stdout_disabled = io.StringIO()
        with contextlib.redirect_stdout(stdout_disabled):
            rc_disabled = prune_main_caches.main(
                ["--no-prune-release-tag-caches"],
                env={"GITHUB_REPOSITORY": "gaurav46/unbak", "GITHUB_TOKEN": "tok"},
                fetcher=fake_fetch_disabled,
                deleter=fake_delete_disabled,
            )
        self.assertEqual(rc_disabled, 0)
        # Closed-PR pruning is still active, so `ref` remains omitted.
        query_disabled = urllib.parse.parse_qs(urllib.parse.urlparse(disabled_urls[0]).query)
        self.assertNotIn("ref", query_disabled)
        self.assertEqual(disabled_deletes, [])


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
        self.assertEqual(
            triggers.get("workflow_run"),
            {"workflows": ["CI"], "types": ["completed"], "branches": ["main"]},
        )
        self.assertEqual(
            doc.get("concurrency"),
            {"group": "cache-prune-main", "cancel-in-progress": False},
        )

        job = doc["jobs"]["prune-main-caches"]
        normalized_if = " ".join(str(job["if"]).split())
        self.assertEqual(
            normalized_if,
            "github.event_name == 'schedule' || "
            "github.event_name == 'workflow_dispatch' || "
            "(github.event_name == 'workflow_run' && "
            "github.event.workflow_run.event == 'push' && "
            "github.event.workflow_run.head_branch == 'main' && "
            "(github.event.workflow_run.conclusion == 'success' || "
            "github.event.workflow_run.conclusion == 'failure'))",
        )
        self.assertEqual(
            job["permissions"],
            {"contents": "read", "actions": "write", "pull-requests": "read"},
        )
        self.assertIsInstance(job["timeout-minutes"], int)
        self.assertGreater(job["timeout-minutes"], 0)
        self.assertEqual(job["runs-on"], "ubuntu-latest")

        checkout_steps = [
            s for s in job["steps"] if str(s.get("uses", "")).startswith("actions/checkout@")
        ]
        self.assertEqual(len(checkout_steps), 1)
        self.assertIs(checkout_steps[0]["with"]["persist-credentials"], False)

    def test_release_workflow_guards_rust_cache_writes(self) -> None:
        wf_path = REPO_ROOT / ".github" / "workflows" / "release.yml"
        doc = yaml.safe_load(wf_path.read_text(encoding="utf-8"))

        build_steps = doc["jobs"]["build-binaries"]["steps"]
        build_rust_cache = [
            s for s in build_steps if str(s.get("uses", "")).startswith("Swatinem/rust-cache@")
        ]
        self.assertEqual(len(build_rust_cache), 1)
        self.assertEqual(
            build_rust_cache[0].get("with", {}).get("key"),
            "release-${{ matrix.target }}",
        )
        self.assertEqual(
            build_rust_cache[0].get("with", {}).get("save-if"),
            "${{ github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main' }}",
        )

        sbom_steps = doc["jobs"]["sbom"]["steps"]
        sbom_rust_cache = [
            s for s in sbom_steps if str(s.get("uses", "")).startswith("Swatinem/rust-cache@")
        ]
        self.assertEqual(len(sbom_rust_cache), 1)
        self.assertIs(sbom_rust_cache[0].get("with", {}).get("save-if"), False)


if __name__ == "__main__":
    unittest.main()
