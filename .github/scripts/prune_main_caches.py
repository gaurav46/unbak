#!/usr/bin/env python3
"""Prune superseded GitHub Actions caches on refs/heads/main and closed PR refs.

Retention policy (applied to caches scoped to ``refs/heads/main``):
- Keep the newest 2 ``v0-rust-rust-workspace-*`` entries.
- Keep the newest 2 ``v0-rust-integration-full-*`` entries.
- Keep the newest 2 ``v0-rust-nightly-benchmarks-*`` entries.
- Keep the newest 2 ``v0-rust-fuzz-*`` entries.
- Keep the newest 1 ``v0-rust-build-binaries-release-*`` entry per release
  target triple (falling back to a shared ``v0-rust-build-binaries-release-``
  group if no known target triple prefix matches).
- Delete legacy ``v0-rust-sbom-*`` entries on ``refs/heads/main``.
- Keep the newest 2 ``codeql-overlay-base-database-*`` entries.
- Keep the newest 2 ``node-cache-Linux-x64-npm-*`` entries.
- Keep the newest 2 ``setup-go-*`` entries per ``setup-go-<os>-<arch>-`` prefix
  (falling back to a shared ``setup-go-`` group if OS/architecture segments are
  absent).
- Keep the newest 2 ``setup-python-*`` entries.
- Keep the latest ``index-ci-containers-builder`` revision (deleting older
  revisions and retired ``index-ci-containers``, ``index-ci-unbak-server``, and
  ``index-ci-unbak-worker`` indexes once the active index exists).
- Keep any ``buildkit-blob-1-*`` entry accessed or created during or after the
  latest successful ``main`` container build; delete older blobs only when the
  active index and a valid build start cutoff exist.
- Never delete other protected caches (``nightly``, ``playwright``,
  ``unbak-testdata-p0``) or any unmanaged key (including other ``node-cache-*``
  keys) on ``refs/heads/main``.

Closed pull request policy (enabled by default; disable with
``--no-prune-closed-pr-caches``):
- Delete every cache entry scoped to ``refs/pull/<number>/merge`` when the
  GitHub Pull Requests API confirms ``state == "closed"``.
- Keep caches for open pull requests, pull requests whose state lookup fails,
  and all other non-target refs.

Release tag policy (enabled by default; disable with
``--no-prune-release-tag-caches``):
- Delete release cache entries (``v0-rust-build-binaries-release-*`` and
  ``v0-rust-sbom-*``) scoped to ``refs/tags/v*``.
- Keep caches on non-release tags/branches and any protected or unmanaged keys.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable, Collection, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any

DEFAULT_API_URL = "https://api.github.com"
DEFAULT_REF = "refs/heads/main"
DEFAULT_CI_WORKFLOW = "ci.yml"
DEFAULT_RUST_KEEP = 2
DEFAULT_INTEGRATION_FULL_KEEP = 2
DEFAULT_NIGHTLY_BENCHMARKS_KEEP = 2
DEFAULT_FUZZ_KEEP = 2
DEFAULT_RELEASE_BINARIES_KEEP = 1
DEFAULT_CODEQL_KEEP = 2
DEFAULT_NPM_KEEP = 2
DEFAULT_GO_KEEP = 2
DEFAULT_PIP_KEEP = 2
API_VERSION = "2022-11-28"
PER_PAGE = 100
MAX_CACHE_PAGES = 20
RUNS_PER_PAGE = 10
REQUEST_TIMEOUT_SECONDS = 15

REPO_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
ISO_FRAC_RE = re.compile(r"(\.\d+)")
PR_MERGE_REF_RE = re.compile(r"^refs/pull/([1-9]\d*)/merge$")
RELEASE_TAG_REF_PREFIX = "refs/tags/v"

RUST_WORKSPACE_PREFIX = "v0-rust-rust-workspace-"
RUST_INTEGRATION_FULL_PREFIX = "v0-rust-integration-full-"
RUST_NIGHTLY_BENCHMARKS_PREFIX = "v0-rust-nightly-benchmarks-"
RUST_FUZZ_PREFIX = "v0-rust-fuzz-"
RUST_RELEASE_BINARIES_PREFIX = "v0-rust-build-binaries-release-"
RUST_SBOM_PREFIX = "v0-rust-sbom-"
RELEASE_BINARY_TARGETS = (
    "x86_64-unknown-linux-gnu",
    "aarch64-unknown-linux-gnu",
    "aarch64-apple-darwin",
    "x86_64-pc-windows-gnu",
)
CODEQL_OVERLAY_PREFIX = "codeql-overlay-base-database-"
NPM_CACHE_PREFIX = "node-cache-Linux-x64-npm-"
SETUP_GO_CACHE_PREFIX = "setup-go-"
PIP_CACHE_PREFIX = "setup-python-"
BUILDKIT_INDEX_KEYS = ("index-ci-containers-builder",)
BUILDKIT_LEGACY_INDEX_KEYS = (
    "index-ci-containers",
    "index-ci-unbak-server",
    "index-ci-unbak-worker",
)
BUILDKIT_BLOB_PREFIX = "buildkit-blob-1-"
CONTAINER_JOB_PREFIX = "Containers · build"

PROTECTED_KEY_TOKENS = (
    "nightly",
    "playwright",
    "unbak-testdata-p0",
)

JsonFetcher = Callable[[str, str, int], dict[str, Any]]
CacheDeleter = Callable[[str, str, int], int]


@dataclass(frozen=True)
class CacheEntry:
    """Normalized GitHub Actions cache record."""

    id: int
    ref: str
    key: str
    created_at: datetime
    last_accessed_at: datetime
    size_in_bytes: int
    version: str = ""


@dataclass
class PrunePlan:
    """Planned cache retention and deletion decisions."""

    keep: list[CacheEntry] = field(default_factory=list)
    delete: list[CacheEntry] = field(default_factory=list)
    skipped_reasons: list[str] = field(default_factory=list)

    @property
    def delete_bytes(self) -> int:
        return sum(entry.size_in_bytes for entry in self.delete)

    @property
    def keep_bytes(self) -> int:
        return sum(entry.size_in_bytes for entry in self.keep)


def parse_iso_timestamp(value: str) -> datetime:
    """Parse an ISO-8601 UTC timestamp, supporting up to nanosecond fractional digits."""
    cleaned = value.strip()
    if not cleaned:
        raise ValueError("empty timestamp")
    if cleaned.endswith(("Z", "z")):
        cleaned = cleaned[:-1] + "+00:00"

    def _normalize_fraction(match: re.Match[str]) -> str:
        digits = match.group(1)[1:]
        return "." + digits[:6].ljust(6, "0")

    cleaned = ISO_FRAC_RE.sub(_normalize_fraction, cleaned, count=1)
    dt = datetime.fromisoformat(cleaned)
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def extract_pr_number(ref: str) -> int | None:
    """Return the pull request number for ``refs/pull/<number>/merge``, or None."""
    match = PR_MERGE_REF_RE.match(ref)
    if match is None:
        return None
    return int(match.group(1))


def is_release_tag_ref(ref: str) -> bool:
    """Return True if ref is a release tag ref matching ``refs/tags/v*``."""
    return ref.startswith(RELEASE_TAG_REF_PREFIX)


def is_release_cache_key(key: str) -> bool:
    """Return True if key is a release workflow Rust cache key."""
    return key.startswith(RUST_RELEASE_BINARIES_PREFIX) or key.startswith(RUST_SBOM_PREFIX)


def release_binaries_cache_group(key: str) -> str:
    """Return the ``v0-rust-build-binaries-release-<target>-`` group prefix.

    Matches known release target triples (which contain two or three hyphens)
    and falls back to ``RUST_RELEASE_BINARIES_PREFIX`` when no known target
    prefix matches.
    """
    remainder = key.removeprefix(RUST_RELEASE_BINARIES_PREFIX)
    for target in RELEASE_BINARY_TARGETS:
        if remainder == target or remainder.startswith(f"{target}-"):
            return f"{RUST_RELEASE_BINARIES_PREFIX}{target}-"
    return RUST_RELEASE_BINARIES_PREFIX


def is_protected_cache_key(key: str) -> bool:
    """Return True if a cache key belongs to a protected long-lived cache class."""
    lowered = key.lower()
    if key.startswith(RUST_NIGHTLY_BENCHMARKS_PREFIX):
        suffix = lowered[len(RUST_NIGHTLY_BENCHMARKS_PREFIX) :]
        return any(token in suffix for token in PROTECTED_KEY_TOKENS)
    return any(token in lowered for token in PROTECTED_KEY_TOKENS)


def buildkit_index_scope(key: str) -> str | None:
    """Return the active BuildKit index prefix matching key, or None."""
    for prefix in BUILDKIT_INDEX_KEYS:
        if key == prefix or key.startswith(f"{prefix}-"):
            return prefix
    return None


def is_buildkit_index_key(key: str) -> bool:
    """Return True if key is an active CI BuildKit cache index."""
    return buildkit_index_scope(key) is not None


def is_legacy_buildkit_index_key(key: str) -> bool:
    """Return True if key is a retired CI BuildKit cache index."""
    if is_buildkit_index_key(key):
        return False
    return any(
        key == prefix or key.startswith(f"{prefix}-")
        for prefix in BUILDKIT_LEGACY_INDEX_KEYS
    )


def setup_go_cache_group(key: str) -> str:
    """Return the ``setup-go-<os>-<arch>-`` group prefix for a setup-go cache key.

    Falls back to ``SETUP_GO_CACHE_PREFIX`` when the key does not include
    OS and architecture segments.
    """
    remainder = key.removeprefix(SETUP_GO_CACHE_PREFIX)
    parts = remainder.split("-", 2)
    if (
        len(parts) == 3
        and parts[0]
        and parts[0].lower() != "go"
        and parts[1]
        and parts[2]
    ):
        return f"{SETUP_GO_CACHE_PREFIX}{parts[0]}-{parts[1]}-"
    return SETUP_GO_CACHE_PREFIX


def _sort_newest_first(entries: Sequence[CacheEntry]) -> list[CacheEntry]:
    """Order cache entries newest-first by created_at, last_accessed_at, and id."""
    return sorted(
        entries,
        key=lambda e: (e.created_at, e.last_accessed_at, e.id),
        reverse=True,
    )


def parse_cache_entries(raw_caches: Sequence[Mapping[str, Any]]) -> list[CacheEntry]:
    """Parse raw GitHub Actions cache dicts into normalized CacheEntry objects."""
    entries: list[CacheEntry] = []
    for item in raw_caches:
        cache_id = item.get("id")
        ref = item.get("ref")
        key = item.get("key")
        created_raw = item.get("created_at")
        accessed_raw = item.get("last_accessed_at") or created_raw
        size_raw = item.get("size_in_bytes", 0)
        version = item.get("version", "")

        if (
            not isinstance(cache_id, int)
            or isinstance(cache_id, bool)
            or not isinstance(ref, str)
            or not isinstance(key, str)
            or not isinstance(created_raw, str)
            or not isinstance(accessed_raw, str)
        ):
            continue

        try:
            created_at = parse_iso_timestamp(created_raw)
            last_accessed_at = parse_iso_timestamp(accessed_raw)
        except ValueError:
            continue

        size_in_bytes = size_raw if isinstance(size_raw, int) and not isinstance(size_raw, bool) and size_raw >= 0 else 0
        entries.append(
            CacheEntry(
                id=cache_id,
                ref=ref,
                key=key,
                created_at=created_at,
                last_accessed_at=last_accessed_at,
                size_in_bytes=size_in_bytes,
                version=version if isinstance(version, str) else "",
            )
        )
    return entries


def plan_prune(
    entries: Sequence[CacheEntry],
    *,
    target_ref: str = DEFAULT_REF,
    rust_keep: int = DEFAULT_RUST_KEEP,
    integration_full_keep: int = DEFAULT_INTEGRATION_FULL_KEEP,
    nightly_benchmarks_keep: int = DEFAULT_NIGHTLY_BENCHMARKS_KEEP,
    fuzz_keep: int = DEFAULT_FUZZ_KEEP,
    release_binaries_keep: int = DEFAULT_RELEASE_BINARIES_KEEP,
    codeql_keep: int = DEFAULT_CODEQL_KEEP,
    npm_keep: int = DEFAULT_NPM_KEEP,
    go_keep: int = DEFAULT_GO_KEEP,
    pip_keep: int = DEFAULT_PIP_KEEP,
    closed_pr_numbers: Collection[int] = (),
    prune_release_tag_caches: bool = True,
    buildkit_cutoff: datetime | None = None,
) -> PrunePlan:
    """Compute which cache entries to keep and which superseded entries to delete."""
    if rust_keep < 1:
        raise ValueError("rust_keep must be >= 1")
    if integration_full_keep < 1:
        raise ValueError("integration_full_keep must be >= 1")
    if nightly_benchmarks_keep < 1:
        raise ValueError("nightly_benchmarks_keep must be >= 1")
    if fuzz_keep < 1:
        raise ValueError("fuzz_keep must be >= 1")
    if release_binaries_keep < 1:
        raise ValueError("release_binaries_keep must be >= 1")
    if codeql_keep < 1:
        raise ValueError("codeql_keep must be >= 1")
    if npm_keep < 1:
        raise ValueError("npm_keep must be >= 1")
    if go_keep < 1:
        raise ValueError("go_keep must be >= 1")
    if pip_keep < 1:
        raise ValueError("pip_keep must be >= 1")

    closed_prs = frozenset(closed_pr_numbers)
    plan = PrunePlan()

    closed_pr_entries: list[CacheEntry] = []
    release_tag_entries: list[CacheEntry] = []
    rust_entries: list[CacheEntry] = []
    integration_full_entries: list[CacheEntry] = []
    nightly_benchmarks_entries: list[CacheEntry] = []
    fuzz_entries: list[CacheEntry] = []
    release_binaries_entries_by_group: dict[str, list[CacheEntry]] = {}
    sbom_entries: list[CacheEntry] = []
    codeql_entries: list[CacheEntry] = []
    npm_entries: list[CacheEntry] = []
    go_entries_by_group: dict[str, list[CacheEntry]] = {}
    pip_entries: list[CacheEntry] = []
    buildkit_indexes_by_scope: dict[str, list[CacheEntry]] = {
        prefix: [] for prefix in BUILDKIT_INDEX_KEYS
    }
    legacy_buildkit_indexes: list[CacheEntry] = []
    buildkit_blobs: list[CacheEntry] = []

    for entry in entries:
        if entry.ref != target_ref:
            pr_number = extract_pr_number(entry.ref)
            if pr_number is not None and pr_number in closed_prs:
                closed_pr_entries.append(entry)
            elif (
                prune_release_tag_caches
                and is_release_tag_ref(entry.ref)
                and is_release_cache_key(entry.key)
                and not is_protected_cache_key(entry.key)
            ):
                release_tag_entries.append(entry)
            else:
                plan.keep.append(entry)
            continue
        if is_protected_cache_key(entry.key):
            plan.keep.append(entry)
            continue

        if entry.key.startswith(RUST_WORKSPACE_PREFIX):
            rust_entries.append(entry)
        elif entry.key.startswith(RUST_INTEGRATION_FULL_PREFIX):
            integration_full_entries.append(entry)
        elif entry.key.startswith(RUST_NIGHTLY_BENCHMARKS_PREFIX):
            nightly_benchmarks_entries.append(entry)
        elif entry.key.startswith(RUST_FUZZ_PREFIX):
            fuzz_entries.append(entry)
        elif entry.key.startswith(RUST_RELEASE_BINARIES_PREFIX):
            group = release_binaries_cache_group(entry.key)
            release_binaries_entries_by_group.setdefault(group, []).append(entry)
        elif entry.key.startswith(RUST_SBOM_PREFIX):
            sbom_entries.append(entry)
        elif entry.key.startswith(CODEQL_OVERLAY_PREFIX):
            codeql_entries.append(entry)
        elif entry.key.startswith(NPM_CACHE_PREFIX):
            npm_entries.append(entry)
        elif entry.key.startswith(SETUP_GO_CACHE_PREFIX):
            group = setup_go_cache_group(entry.key)
            go_entries_by_group.setdefault(group, []).append(entry)
        elif entry.key.startswith(PIP_CACHE_PREFIX):
            pip_entries.append(entry)
        elif (scope := buildkit_index_scope(entry.key)) is not None:
            buildkit_indexes_by_scope[scope].append(entry)
        elif is_legacy_buildkit_index_key(entry.key):
            legacy_buildkit_indexes.append(entry)
        elif entry.key.startswith(BUILDKIT_BLOB_PREFIX):
            buildkit_blobs.append(entry)
        else:
            plan.keep.append(entry)

    # 0. Delete all caches belonging to verified closed pull requests and
    #    release caches scoped to refs/tags/v* when enabled.
    plan.delete.extend(_sort_newest_first(closed_pr_entries))
    plan.delete.extend(_sort_newest_first(release_tag_entries))

    # 1. Keep newest N v0-rust-rust-workspace-* entries.
    sorted_rust = _sort_newest_first(rust_entries)
    plan.keep.extend(sorted_rust[:rust_keep])
    plan.delete.extend(sorted_rust[rust_keep:])

    # 2. Keep newest N v0-rust-integration-full-* entries.
    sorted_integration_full = _sort_newest_first(integration_full_entries)
    plan.keep.extend(sorted_integration_full[:integration_full_keep])
    plan.delete.extend(sorted_integration_full[integration_full_keep:])

    # 3. Keep newest N v0-rust-nightly-benchmarks-* entries.
    sorted_nightly_benchmarks = _sort_newest_first(nightly_benchmarks_entries)
    plan.keep.extend(sorted_nightly_benchmarks[:nightly_benchmarks_keep])
    plan.delete.extend(sorted_nightly_benchmarks[nightly_benchmarks_keep:])

    # 4. Keep newest N v0-rust-fuzz-* entries.
    sorted_fuzz = _sort_newest_first(fuzz_entries)
    plan.keep.extend(sorted_fuzz[:fuzz_keep])
    plan.delete.extend(sorted_fuzz[fuzz_keep:])

    # 4b. Keep newest N v0-rust-build-binaries-release-* entries per target triple.
    for group in sorted(release_binaries_entries_by_group):
        sorted_release = _sort_newest_first(release_binaries_entries_by_group[group])
        plan.keep.extend(sorted_release[:release_binaries_keep])
        plan.delete.extend(sorted_release[release_binaries_keep:])

    # 4c. Delete legacy v0-rust-sbom-* entries on target_ref.
    plan.delete.extend(_sort_newest_first(sbom_entries))

    # 5. Keep newest N codeql-overlay-base-database-* entries.
    sorted_codeql = _sort_newest_first(codeql_entries)
    plan.keep.extend(sorted_codeql[:codeql_keep])
    plan.delete.extend(sorted_codeql[codeql_keep:])

    # 6. Keep newest N node-cache-Linux-x64-npm-* entries.
    sorted_npm = _sort_newest_first(npm_entries)
    plan.keep.extend(sorted_npm[:npm_keep])
    plan.delete.extend(sorted_npm[npm_keep:])

    # 7. Keep newest N setup-go-* entries per setup-go-<os>-<arch>- group.
    for group in sorted(go_entries_by_group):
        sorted_go = _sort_newest_first(go_entries_by_group[group])
        plan.keep.extend(sorted_go[:go_keep])
        plan.delete.extend(sorted_go[go_keep:])

    # 8. Keep newest N setup-python-* entries.
    sorted_pip = _sort_newest_first(pip_entries)
    plan.keep.extend(sorted_pip[:pip_keep])
    plan.delete.extend(sorted_pip[pip_keep:])

    # 8. Keep latest revision for the active CI BuildKit index; delete older
    #    revisions and retired legacy indexes only after the active index
    #    exists on target_ref.
    missing_scopes: list[str] = []
    for scope in BUILDKIT_INDEX_KEYS:
        sorted_scope = _sort_newest_first(buildkit_indexes_by_scope[scope])
        if sorted_scope:
            plan.keep.append(sorted_scope[0])
            plan.delete.extend(sorted_scope[1:])
        else:
            missing_scopes.append(scope)

    all_active_indexes_present = not missing_scopes
    if all_active_indexes_present:
        plan.delete.extend(_sort_newest_first(legacy_buildkit_indexes))
    else:
        plan.keep.extend(legacy_buildkit_indexes)
        if buildkit_blobs or legacy_buildkit_indexes:
            missing_list = ", ".join(missing_scopes)
            plan.skipped_reasons.append(
                f"Missing active BuildKit index(es) ({missing_list}) on target ref; skipping legacy index and BuildKit blob pruning."
            )

    # 9. Keep buildkit-blob-1-* entries accessed or created at/after the latest
    #    successful main container build start.
    if buildkit_blobs:
        if not all_active_indexes_present:
            plan.keep.extend(buildkit_blobs)
        elif buildkit_cutoff is None:
            plan.keep.extend(buildkit_blobs)
            plan.skipped_reasons.append(
                "No successful main container build cutoff timestamp available; skipping BuildKit blob pruning."
            )
        else:
            cutoff_utc = (
                buildkit_cutoff.replace(tzinfo=timezone.utc)
                if buildkit_cutoff.tzinfo is None
                else buildkit_cutoff.astimezone(timezone.utc)
            )
            for blob in _sort_newest_first(buildkit_blobs):
                if blob.last_accessed_at >= cutoff_utc or blob.created_at >= cutoff_utc:
                    plan.keep.append(blob)
                else:
                    plan.delete.append(blob)

    return plan


def _default_fetch_json(url: str, token: str, timeout: int) -> dict[str, Any]:
    """Fetch a JSON object from the GitHub REST API without logging credentials."""
    req = urllib.request.Request(
        url,
        headers={
            "Authorization": f"Bearer {token}",
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": API_VERSION,
            "User-Agent": "unbak-ci-cache-pruner",
        },
        method="GET",
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:  # noqa: S310
        raw = resp.read().decode("utf-8")
    data = json.loads(raw)
    if not isinstance(data, dict):
        raise ValueError("expected JSON object from GitHub API")
    return data


def _default_delete_request(url: str, token: str, timeout: int) -> int:
    """Issue a DELETE request to the GitHub REST API and return the HTTP status code."""
    req = urllib.request.Request(
        url,
        headers={
            "Authorization": f"Bearer {token}",
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": API_VERSION,
            "User-Agent": "unbak-ci-cache-pruner",
        },
        method="DELETE",
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:  # noqa: S310
        return int(resp.status)


def list_caches(
    api_url: str,
    repo: str,
    token: str,
    *,
    ref: str | None = DEFAULT_REF,
    fetcher: JsonFetcher = _default_fetch_json,
    timeout: int = REQUEST_TIMEOUT_SECONDS,
) -> list[CacheEntry]:
    """List GitHub Actions caches across paginated responses, optionally filtered by ref."""
    base = api_url.rstrip("/")
    raw_caches: list[Mapping[str, Any]] = []
    for page in range(1, MAX_CACHE_PAGES + 1):
        params: dict[str, Any] = {
            "per_page": PER_PAGE,
            "page": page,
            "sort": "last_accessed_at",
            "direction": "desc",
        }
        if ref is not None:
            params["ref"] = ref
        query = urllib.parse.urlencode(params)
        url = f"{base}/repos/{repo}/actions/caches?{query}"
        payload = fetcher(url, token, timeout)
        page_items = payload.get("actions_caches")
        if not isinstance(page_items, list):
            raise ValueError("expected 'actions_caches' list in caches API response")
        for item in page_items:
            if isinstance(item, Mapping):
                raw_caches.append(item)
        total_count = payload.get("total_count")
        if len(page_items) < PER_PAGE:
            break
        if isinstance(total_count, int) and len(raw_caches) >= total_count:
            break
    return parse_cache_entries(raw_caches)


def find_closed_pr_numbers(
    api_url: str,
    repo: str,
    token: str,
    entries: Sequence[CacheEntry],
    *,
    target_ref: str = DEFAULT_REF,
    fetcher: JsonFetcher = _default_fetch_json,
    timeout: int = REQUEST_TIMEOUT_SECONDS,
) -> tuple[set[int], list[str]]:
    """Query pull request state for unique ``refs/pull/<N>/merge`` refs and return closed PR numbers."""
    pr_numbers = sorted(
        {
            pr_number
            for entry in entries
            if entry.ref != target_ref and (pr_number := extract_pr_number(entry.ref)) is not None
        }
    )
    base = api_url.rstrip("/")
    closed_pr_numbers: set[int] = set()
    warnings: list[str] = []
    for pr_number in pr_numbers:
        pr_url = f"{base}/repos/{repo}/pulls/{pr_number}"
        try:
            payload = fetcher(pr_url, token, timeout)
        except urllib.error.HTTPError as exc:
            warnings.append(
                f"Failed to resolve state for PR #{pr_number} (HTTP {exc.code}); keeping its caches."
            )
            continue
        except (urllib.error.URLError, TimeoutError, json.JSONDecodeError, ValueError) as exc:
            warnings.append(
                f"Failed to resolve state for PR #{pr_number} ({exc}); keeping its caches."
            )
            continue
        if payload.get("state") == "closed":
            closed_pr_numbers.add(pr_number)
    return closed_pr_numbers, warnings


def find_latest_main_container_build_start(
    api_url: str,
    repo: str,
    token: str,
    *,
    workflow: str = DEFAULT_CI_WORKFLOW,
    branch: str = "main",
    fetcher: JsonFetcher = _default_fetch_json,
    timeout: int = REQUEST_TIMEOUT_SECONDS,
) -> datetime | None:
    """Return the earliest started_at among successful container jobs in the latest completed main push CI run."""
    base = api_url.rstrip("/")
    runs_query = urllib.parse.urlencode(
        {
            "branch": branch,
            "event": "push",
            "status": "completed",
            "per_page": RUNS_PER_PAGE,
        }
    )
    runs_url = f"{base}/repos/{repo}/actions/workflows/{workflow}/runs?{runs_query}"
    payload = fetcher(runs_url, token, timeout)
    runs = payload.get("workflow_runs")
    if not isinstance(runs, list):
        raise ValueError("expected 'workflow_runs' list in workflow runs API response")

    for run in runs:
        if not isinstance(run, Mapping):
            continue
        run_id = run.get("id")
        if not isinstance(run_id, int) or isinstance(run_id, bool):
            continue
        jobs_url = f"{base}/repos/{repo}/actions/runs/{run_id}/jobs?per_page={PER_PAGE}"
        jobs_payload = fetcher(jobs_url, token, timeout)
        jobs = jobs_payload.get("jobs")
        if not isinstance(jobs, list):
            continue

        started_times: list[datetime] = []
        for job in jobs:
            if not isinstance(job, Mapping):
                continue
            name = job.get("name")
            conclusion = job.get("conclusion")
            started_raw = job.get("started_at")
            if (
                isinstance(name, str)
                and name.startswith(CONTAINER_JOB_PREFIX)
                and conclusion == "success"
                and isinstance(started_raw, str)
            ):
                try:
                    started_times.append(parse_iso_timestamp(started_raw))
                except ValueError:
                    continue

        if started_times:
            return min(started_times)

    return None


def _format_mib(num_bytes: int) -> str:
    return f"{num_bytes / (1024 * 1024):.1f} MiB"


def prune_main_caches(
    *,
    repo: str,
    token: str,
    api_url: str = DEFAULT_API_URL,
    ref: str = DEFAULT_REF,
    rust_keep: int = DEFAULT_RUST_KEEP,
    integration_full_keep: int = DEFAULT_INTEGRATION_FULL_KEEP,
    nightly_benchmarks_keep: int = DEFAULT_NIGHTLY_BENCHMARKS_KEEP,
    fuzz_keep: int = DEFAULT_FUZZ_KEEP,
    release_binaries_keep: int = DEFAULT_RELEASE_BINARIES_KEEP,
    codeql_keep: int = DEFAULT_CODEQL_KEEP,
    npm_keep: int = DEFAULT_NPM_KEEP,
    go_keep: int = DEFAULT_GO_KEEP,
    pip_keep: int = DEFAULT_PIP_KEEP,
    prune_closed_pr_caches: bool = True,
    prune_release_tag_caches: bool = True,
    buildkit_cutoff: datetime | None = None,
    dry_run: bool = False,
    fetcher: JsonFetcher = _default_fetch_json,
    deleter: CacheDeleter = _default_delete_request,
    timeout: int = REQUEST_TIMEOUT_SECONDS,
) -> tuple[PrunePlan, list[int], list[str], list[str]]:
    """Query caches, plan pruning, and execute deletions unless dry_run is True.

    Returns ``(plan, deleted_ids, warnings, errors)``.
    """
    if not REPO_RE.match(repo):
        raise ValueError(f"invalid repository {repo!r}")
    if not token.strip():
        raise ValueError("GITHUB_TOKEN must be non-empty")
    if not api_url.startswith(("https://", "http://")):
        raise ValueError(f"unsupported API URL scheme: {api_url!r}")

    clean_token = token.strip()
    list_ref = None if (prune_closed_pr_caches or prune_release_tag_caches) else ref
    entries = list_caches(
        api_url,
        repo,
        clean_token,
        ref=list_ref,
        fetcher=fetcher,
        timeout=timeout,
    )

    warnings: list[str] = []
    errors: list[str] = []

    closed_pr_numbers: set[int] = set()
    if prune_closed_pr_caches:
        closed_pr_numbers, pr_warnings = find_closed_pr_numbers(
            api_url,
            repo,
            clean_token,
            entries,
            target_ref=ref,
            fetcher=fetcher,
            timeout=timeout,
        )
        warnings.extend(pr_warnings)

    resolved_cutoff = buildkit_cutoff
    present_scopes = {
        scope
        for e in entries
        if e.ref == ref and (scope := buildkit_index_scope(e.key)) is not None
    }
    if resolved_cutoff is None and len(present_scopes) == len(BUILDKIT_INDEX_KEYS):
        try:
            branch = ref.removeprefix("refs/heads/")
            resolved_cutoff = find_latest_main_container_build_start(
                api_url,
                repo,
                clean_token,
                branch=branch,
                fetcher=fetcher,
                timeout=timeout,
            )
        except (urllib.error.URLError, TimeoutError, json.JSONDecodeError, ValueError) as exc:
            warnings.append(
                f"Failed to resolve latest successful main container build start ({exc}); skipping BuildKit blob pruning."
            )

    plan = plan_prune(
        entries,
        target_ref=ref,
        rust_keep=rust_keep,
        integration_full_keep=integration_full_keep,
        nightly_benchmarks_keep=nightly_benchmarks_keep,
        fuzz_keep=fuzz_keep,
        release_binaries_keep=release_binaries_keep,
        codeql_keep=codeql_keep,
        npm_keep=npm_keep,
        go_keep=go_keep,
        pip_keep=pip_keep,
        closed_pr_numbers=closed_pr_numbers,
        prune_release_tag_caches=prune_release_tag_caches,
        buildkit_cutoff=resolved_cutoff,
    )
    warnings.extend(plan.skipped_reasons)

    deleted_ids: list[int] = []
    if dry_run:
        return plan, deleted_ids, warnings, errors

    base = api_url.rstrip("/")
    for entry in plan.delete:
        delete_url = f"{base}/repos/{repo}/actions/caches/{entry.id}"
        try:
            deleter(delete_url, clean_token, timeout)
            deleted_ids.append(entry.id)
        except urllib.error.HTTPError as exc:
            if exc.code == 404:
                warnings.append(f"Cache id={entry.id} ({entry.key}) already deleted (HTTP 404).")
            else:
                errors.append(
                    f"Failed to delete cache id={entry.id} ({entry.key}): HTTP {exc.code}."
                )
        except (urllib.error.URLError, TimeoutError) as exc:
            errors.append(f"Failed to delete cache id={entry.id} ({entry.key}): {exc}.")

    return plan, deleted_ids, warnings, errors


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Prune superseded GitHub Actions caches on refs/heads/main."
    )
    parser.add_argument(
        "--repo",
        default=None,
        help="GitHub repository in 'owner/name' format (defaults to GITHUB_REPOSITORY).",
    )
    parser.add_argument(
        "--ref",
        default=DEFAULT_REF,
        help=f"Git ref to prune (default: {DEFAULT_REF}).",
    )
    parser.add_argument(
        "--api-url",
        default=None,
        help=f"GitHub REST API base URL (defaults to GITHUB_API_URL or {DEFAULT_API_URL}).",
    )
    parser.add_argument(
        "--rust-keep",
        type=int,
        default=DEFAULT_RUST_KEEP,
        help=f"Number of newest v0-rust-rust-workspace-* caches to retain (default: {DEFAULT_RUST_KEEP}).",
    )
    parser.add_argument(
        "--integration-full-keep",
        type=int,
        default=DEFAULT_INTEGRATION_FULL_KEEP,
        help=f"Number of newest v0-rust-integration-full-* caches to retain (default: {DEFAULT_INTEGRATION_FULL_KEEP}).",
    )
    parser.add_argument(
        "--nightly-benchmarks-keep",
        type=int,
        default=DEFAULT_NIGHTLY_BENCHMARKS_KEEP,
        help=f"Number of newest v0-rust-nightly-benchmarks-* caches to retain (default: {DEFAULT_NIGHTLY_BENCHMARKS_KEEP}).",
    )
    parser.add_argument(
        "--fuzz-keep",
        type=int,
        default=DEFAULT_FUZZ_KEEP,
        help=f"Number of newest v0-rust-fuzz-* caches to retain (default: {DEFAULT_FUZZ_KEEP}).",
    )
    parser.add_argument(
        "--release-binaries-keep",
        type=int,
        default=DEFAULT_RELEASE_BINARIES_KEEP,
        help=(
            f"Number of newest {RUST_RELEASE_BINARIES_PREFIX}* caches to retain per target "
            f"triple (default: {DEFAULT_RELEASE_BINARIES_KEEP})."
        ),
    )
    parser.add_argument(
        "--codeql-keep",
        type=int,
        default=DEFAULT_CODEQL_KEEP,
        help=f"Number of newest codeql-overlay-base-database-* caches to retain (default: {DEFAULT_CODEQL_KEEP}).",
    )
    parser.add_argument(
        "--npm-keep",
        type=int,
        default=DEFAULT_NPM_KEEP,
        help=f"Number of newest {NPM_CACHE_PREFIX}* caches to retain (default: {DEFAULT_NPM_KEEP}).",
    )
    parser.add_argument(
        "--go-keep",
        type=int,
        default=DEFAULT_GO_KEEP,
        help=f"Number of newest {SETUP_GO_CACHE_PREFIX}* caches to retain per OS/arch prefix (default: {DEFAULT_GO_KEEP}).",
    )
    parser.add_argument(
        "--pip-keep",
        type=int,
        default=DEFAULT_PIP_KEEP,
        help=f"Number of newest {PIP_CACHE_PREFIX}* caches to retain (default: {DEFAULT_PIP_KEEP}).",
    )
    parser.add_argument(
        "--prune-closed-pr-caches",
        action=argparse.BooleanOptionalAction,
        default=True,
        help="Delete all caches scoped to verified closed pull request refs (default: enabled).",
    )
    parser.add_argument(
        "--prune-release-tag-caches",
        action=argparse.BooleanOptionalAction,
        default=True,
        help="Delete release caches scoped to refs/tags/v* refs (default: enabled).",
    )
    parser.add_argument(
        "--buildkit-cutoff",
        default=None,
        help="Optional ISO-8601 UTC timestamp override for retaining buildkit-blob-1-* entries.",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Print planned deletions without deleting any caches.",
    )
    return parser.parse_args(argv)


def main(
    argv: list[str] | None = None,
    *,
    env: Mapping[str, str] | None = None,
    fetcher: JsonFetcher = _default_fetch_json,
    deleter: CacheDeleter = _default_delete_request,
) -> int:
    environ = os.environ if env is None else env
    args = parse_args(argv)

    repo = args.repo or environ.get("GITHUB_REPOSITORY", "")
    token = environ.get("GITHUB_TOKEN", "")
    api_url = args.api_url or environ.get("GITHUB_API_URL") or DEFAULT_API_URL
    env_dry_run = environ.get("DRY_RUN", "").strip().lower() in {"1", "true", "yes"}
    dry_run = bool(args.dry_run or env_dry_run)

    cutoff: datetime | None = None
    if args.buildkit_cutoff:
        try:
            cutoff = parse_iso_timestamp(args.buildkit_cutoff)
        except ValueError as exc:
            print(f"ERROR: invalid --buildkit-cutoff {args.buildkit_cutoff!r}: {exc}", file=sys.stderr)
            return 1

    try:
        plan, deleted_ids, warnings, errors = prune_main_caches(
            repo=repo,
            token=token,
            api_url=api_url,
            ref=args.ref,
            rust_keep=args.rust_keep,
            integration_full_keep=args.integration_full_keep,
            nightly_benchmarks_keep=args.nightly_benchmarks_keep,
            fuzz_keep=args.fuzz_keep,
            release_binaries_keep=args.release_binaries_keep,
            codeql_keep=args.codeql_keep,
            npm_keep=args.npm_keep,
            go_keep=args.go_keep,
            pip_keep=args.pip_keep,
            prune_closed_pr_caches=args.prune_closed_pr_caches,
            prune_release_tag_caches=args.prune_release_tag_caches,
            buildkit_cutoff=cutoff,
            dry_run=dry_run,
            fetcher=fetcher,
            deleter=deleter,
        )
    except (ValueError, urllib.error.URLError, TimeoutError, json.JSONDecodeError) as exc:
        print(f"ERROR: cache prune failed: {exc}", file=sys.stderr)
        return 1

    for warning in warnings:
        print(f"::warning::{warning}")
    for error in errors:
        print(f"::error::{error}")

    mode = "DRY RUN" if dry_run else "PRUNE"
    print(
        f"[{mode}] ref={args.ref} keep={len(plan.keep)} ({_format_mib(plan.keep_bytes)}) "
        f"planned_delete={len(plan.delete)} ({_format_mib(plan.delete_bytes)}) "
        f"deleted={len(deleted_ids)} failed={len(errors)}"
    )
    for entry in plan.delete:
        verb = "would delete" if dry_run else "delete"
        print(
            f"  - {verb}: id={entry.id} key={entry.key} ref={entry.ref} "
            f"size={_format_mib(entry.size_in_bytes)} "
            f"created={entry.created_at.isoformat()} accessed={entry.last_accessed_at.isoformat()}"
        )
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
