#!/usr/bin/env python3
"""Validate required status checks manifest, detect branch-protection drift, and apply updates.

Modes:
- Static (default): validates `.github/required-checks.yml` against the referenced
  workflow files (`.github/workflows/ci.yml`, `.github/workflows/pr-title.yml`, etc.).
- Live drift check (`--check-live`): runs static validation and compares live GitHub
  `branches/<branch>` and `rulesets` responses against the manifest using a read-only
  token (`RUNNER_CHECK_TOKEN` by default). Exits 0 with a notice when the token is
  unset on forks or unconfigured clones (unless `--require-token` is passed).
- Apply (`--apply`, optional `--dry-run`): explicit human-only operator mode that
  updates classic branch protection required status checks via
  `PATCH /repos/{repo}/branches/{branch}/protection/required_status_checks` and
  re-verifies live settings. Refuses to execute inside GitHub Actions (`GITHUB_ACTIONS=true`).
"""

from __future__ import annotations

import argparse
import fnmatch
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import yaml

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_MANIFEST_PATH = REPO_ROOT / ".github" / "required-checks.yml"
DEFAULT_API_URL = "https://api.github.com"
DEFAULT_READ_TOKEN_ENV = "RUNNER_CHECK_TOKEN"
DEFAULT_APPLY_TOKEN_ENV = "GH_ADMIN_TOKEN"
API_VERSION = "2022-11-28"
PER_PAGE = 100
MAX_PAGES = 5
REQUEST_TIMEOUT_SECONDS = 15

REPO_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")

JsonRequester = Callable[[str, str, str, int, dict[str, Any] | None], Any]


@dataclass(frozen=True)
class RequiredCheck:
    """Authoritative required status check declared in `.github/required-checks.yml`."""

    context: str
    app_id: int
    workflow: str
    job: str


@dataclass(frozen=True)
class RedundantCheck:
    """Legacy or redundant status check that must not remain in branch protection."""

    context: str
    reason: str


@dataclass(frozen=True)
class RequiredChecksManifest:
    """Parsed `.github/required-checks.yml` document."""

    branch: str
    required_checks: tuple[RequiredCheck, ...]
    redundant_checks: tuple[RedundantCheck, ...]


@dataclass(frozen=True)
class EnforcedCheck:
    """Status check observed in live GitHub branch protection or an active ruleset."""

    context: str
    app_id: int | None
    app_id_known: bool
    source: str


def _is_positive_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value > 0


def load_manifest(path: Path) -> tuple[RequiredChecksManifest | None, list[str]]:
    """Parse and validate the schema of the required-checks manifest."""
    try:
        raw = path.read_text(encoding="utf-8")
        doc = yaml.safe_load(raw)
    except (OSError, yaml.YAMLError) as exc:
        return None, [f"{path}: failed to load manifest YAML: {exc}"]

    if not isinstance(doc, dict):
        return None, [f"{path}: manifest root must be a YAML mapping"]

    errors: list[str] = []

    branch = doc.get("branch")
    if not isinstance(branch, str) or not branch.strip():
        errors.append(f"{path}: 'branch' must be a non-empty string")
        branch_clean = ""
    else:
        branch_clean = branch.strip()

    raw_required = doc.get("required_checks")
    required_checks: list[RequiredCheck] = []
    seen_required: set[str] = set()
    if not isinstance(raw_required, list) or not raw_required:
        errors.append(f"{path}: 'required_checks' must be a non-empty list")
    else:
        for idx, item in enumerate(raw_required):
            prefix = f"{path}: required_checks[{idx}]"
            if not isinstance(item, dict):
                errors.append(f"{prefix} must be a YAML mapping")
                continue
            context = item.get("context")
            app_id = item.get("app_id")
            workflow = item.get("workflow")
            job = item.get("job")

            item_ok = True
            if not isinstance(context, str) or not context.strip():
                errors.append(f"{prefix}: 'context' must be a non-empty string")
                item_ok = False
            if not _is_positive_int(app_id):
                errors.append(f"{prefix}: 'app_id' must be a positive integer")
                item_ok = False
            if not isinstance(workflow, str) or not workflow.strip():
                errors.append(f"{prefix}: 'workflow' must be a non-empty string")
                item_ok = False
            elif Path(workflow).is_absolute() or ".." in Path(workflow).parts:
                errors.append(f"{prefix}: 'workflow' must be a relative path inside the repository")
                item_ok = False
            if not isinstance(job, str) or not job.strip():
                errors.append(f"{prefix}: 'job' must be a non-empty string")
                item_ok = False

            if not item_ok:
                continue

            context_clean = context.strip()
            if context_clean in seen_required:
                errors.append(f"{prefix}: duplicate required check context {context_clean!r}")
                continue
            seen_required.add(context_clean)
            required_checks.append(
                RequiredCheck(
                    context=context_clean,
                    app_id=app_id,
                    workflow=workflow.strip(),
                    job=job.strip(),
                )
            )

    raw_redundant = doc.get("redundant_checks", [])
    redundant_checks: list[RedundantCheck] = []
    seen_redundant: set[str] = set()
    if raw_redundant is None:
        raw_redundant = []
    if not isinstance(raw_redundant, list):
        errors.append(f"{path}: 'redundant_checks' must be a list when provided")
    else:
        for idx, item in enumerate(raw_redundant):
            prefix = f"{path}: redundant_checks[{idx}]"
            if isinstance(item, str):
                context_clean = item.strip()
                reason_clean = ""
            elif isinstance(item, dict):
                context = item.get("context")
                reason = item.get("reason", "")
                if not isinstance(context, str) or not context.strip():
                    errors.append(f"{prefix}: 'context' must be a non-empty string")
                    continue
                if not isinstance(reason, str):
                    errors.append(f"{prefix}: 'reason' must be a string")
                    continue
                context_clean = context.strip()
                reason_clean = reason.strip()
            else:
                errors.append(f"{prefix} must be a mapping or string")
                continue

            if not context_clean:
                errors.append(f"{prefix}: 'context' must be a non-empty string")
                continue
            if context_clean in seen_required:
                errors.append(
                    f"{prefix}: context {context_clean!r} cannot be both required and redundant"
                )
                continue
            if context_clean in seen_redundant:
                errors.append(f"{prefix}: duplicate redundant check context {context_clean!r}")
                continue
            seen_redundant.add(context_clean)
            redundant_checks.append(RedundantCheck(context=context_clean, reason=reason_clean))

    if errors:
        return None, errors

    return (
        RequiredChecksManifest(
            branch=branch_clean,
            required_checks=tuple(required_checks),
            redundant_checks=tuple(redundant_checks),
        ),
        [],
    )


def validate_manifest_against_workflows(
    manifest: RequiredChecksManifest,
    repo_root: Path = REPO_ROOT,
) -> list[str]:
    """Verify every required check in the manifest matches its workflow job definition."""
    errors: list[str] = []
    workflow_cache: dict[str, dict[str, Any] | None] = {}

    for check in manifest.required_checks:
        if check.workflow not in workflow_cache:
            wf_path = repo_root / check.workflow
            if not wf_path.is_file():
                errors.append(
                    f"manifest check {check.context!r}: workflow file '{check.workflow}' does not exist"
                )
                workflow_cache[check.workflow] = None
                continue
            try:
                wf_doc = yaml.safe_load(wf_path.read_text(encoding="utf-8"))
            except (OSError, yaml.YAMLError) as exc:
                errors.append(
                    f"manifest check {check.context!r}: failed to parse '{check.workflow}': {exc}"
                )
                workflow_cache[check.workflow] = None
                continue
            if not isinstance(wf_doc, dict):
                errors.append(
                    f"manifest check {check.context!r}: '{check.workflow}' root must be a YAML mapping"
                )
                workflow_cache[check.workflow] = None
                continue
            workflow_cache[check.workflow] = wf_doc

        wf_doc = workflow_cache[check.workflow]
        if wf_doc is None:
            continue

        jobs = wf_doc.get("jobs")
        if not isinstance(jobs, dict) or check.job not in jobs:
            errors.append(
                f"manifest check {check.context!r}: job '{check.job}' not found in '{check.workflow}'"
            )
            continue

        job_cfg = jobs[check.job]
        if not isinstance(job_cfg, dict):
            errors.append(
                f"manifest check {check.context!r}: job '{check.job}' in '{check.workflow}' must be a mapping"
            )
            continue

        raw_name = job_cfg.get("name")
        if raw_name is None:
            effective_name = check.job
        elif isinstance(raw_name, str) and raw_name.strip():
            effective_name = raw_name.strip()
        else:
            errors.append(
                f"manifest check {check.context!r}: job '{check.job}' in '{check.workflow}' has invalid 'name': {raw_name!r}"
            )
            continue

        if effective_name != check.context:
            errors.append(
                f"manifest check {check.context!r}: job '{check.job}' in '{check.workflow}' "
                f"defines check name {effective_name!r}, expected {check.context!r}"
            )

    return errors


def _default_request_json(
    method: str,
    url: str,
    token: str,
    timeout: int,
    payload: dict[str, Any] | None = None,
) -> Any:
    """Send a GitHub REST API JSON request without logging credentials."""
    headers = {
        "Authorization": f"Bearer {token}",
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": API_VERSION,
        "User-Agent": "unbak-branch-protection-check",
    }
    body: bytes | None = None
    if payload is not None:
        headers["Content-Type"] = "application/json"
        body = json.dumps(payload).encode("utf-8")

    req = urllib.request.Request(url, data=body, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=timeout) as resp:  # noqa: S310
        raw = resp.read().decode("utf-8")
    if not raw.strip():
        return {}
    return json.loads(raw)


def _ref_pattern_matches(pattern: str, branch: str, default_branch: str) -> bool:
    """Return True if a GitHub ruleset ref_name pattern matches ``refs/heads/<branch>``."""
    full_ref = f"refs/heads/{branch}"
    if pattern == "~ALL":
        return True
    if pattern == "~DEFAULT_BRANCH":
        return branch == default_branch
    return fnmatch.fnmatchcase(full_ref, pattern) or fnmatch.fnmatchcase(branch, pattern)


def _ruleset_targets_branch(
    ruleset: Mapping[str, Any],
    branch: str,
    default_branch: str = "main",
) -> bool:
    """Return True if a branch ruleset is active and applies to ``branch``."""
    if ruleset.get("enforcement") != "active":
        return False
    target = ruleset.get("target")
    if target is not None and target != "branch":
        return False

    conditions = ruleset.get("conditions")
    if not isinstance(conditions, Mapping):
        return False
    ref_name = conditions.get("ref_name")
    if not isinstance(ref_name, Mapping):
        return False

    includes = ref_name.get("include")
    if not isinstance(includes, list) or not includes:
        return False
    if not any(
        isinstance(pat, str) and _ref_pattern_matches(pat, branch, default_branch)
        for pat in includes
    ):
        return False

    excludes = ref_name.get("exclude")
    if isinstance(excludes, list):
        if any(
            isinstance(pat, str) and _ref_pattern_matches(pat, branch, default_branch)
            for pat in excludes
        ):
            return False

    return True


def extract_branch_protection_checks(branch_payload: Mapping[str, Any]) -> tuple[bool, list[EnforcedCheck]]:
    """Extract classic branch-protection status checks from ``GET /repos/{repo}/branches/{branch}``."""
    protected = bool(branch_payload.get("protected"))
    protection = branch_payload.get("protection")
    if not isinstance(protection, Mapping):
        return protected, []

    if protection.get("enabled") is True:
        protected = True

    rsc = protection.get("required_status_checks")
    if not isinstance(rsc, Mapping):
        return protected, []

    enforced: list[EnforcedCheck] = []
    if "checks" in rsc and isinstance(rsc.get("checks"), list):
        for item in rsc["checks"]:
            if not isinstance(item, Mapping):
                continue
            context = item.get("context")
            if not isinstance(context, str) or not context.strip():
                continue
            raw_app_id = item.get("app_id")
            app_id = raw_app_id if _is_positive_int(raw_app_id) else None
            enforced.append(
                EnforcedCheck(
                    context=context.strip(),
                    app_id=app_id,
                    app_id_known=True,
                    source="branch_protection",
                )
            )
    elif isinstance(rsc.get("contexts"), list):
        for item in rsc["contexts"]:
            if isinstance(item, str) and item.strip():
                enforced.append(
                    EnforcedCheck(
                        context=item.strip(),
                        app_id=None,
                        app_id_known=False,
                        source="branch_protection",
                    )
                )

    return protected, enforced


def extract_ruleset_checks(
    rulesets: list[Mapping[str, Any]],
    branch: str,
    default_branch: str = "main",
) -> tuple[bool, list[EnforcedCheck]]:
    """Extract required status checks from active branch rulesets targeting ``branch``."""
    has_active_ruleset = False
    enforced: list[EnforcedCheck] = []

    for ruleset in rulesets:
        if not isinstance(ruleset, Mapping):
            continue
        if not _ruleset_targets_branch(ruleset, branch, default_branch=default_branch):
            continue
        has_active_ruleset = True
        ruleset_name = ruleset.get("name") or f"id:{ruleset.get('id', 'unknown')}"
        rules = ruleset.get("rules")
        if not isinstance(rules, list):
            continue
        for rule in rules:
            if not isinstance(rule, Mapping) or rule.get("type") != "required_status_checks":
                continue
            params = rule.get("parameters")
            if not isinstance(params, Mapping):
                continue
            checks = params.get("required_status_checks")
            if not isinstance(checks, list):
                continue
            for item in checks:
                if not isinstance(item, Mapping):
                    continue
                context = item.get("context")
                if not isinstance(context, str) or not context.strip():
                    continue
                raw_integration_id = item.get("integration_id")
                app_id = raw_integration_id if _is_positive_int(raw_integration_id) else None
                enforced.append(
                    EnforcedCheck(
                        context=context.strip(),
                        app_id=app_id,
                        app_id_known=True,
                        source=f"ruleset:{ruleset_name}",
                    )
                )

    return has_active_ruleset, enforced


def compare_live_protection(
    manifest: RequiredChecksManifest,
    branch_payload: Mapping[str, Any],
    rulesets: list[Mapping[str, Any]],
    *,
    default_branch: str = "main",
    strict_extra: bool = False,
) -> tuple[list[str], list[str]]:
    """Compare live branch protection and rulesets against the manifest.

    Returns ``(errors, warnings)``.
    """
    errors: list[str] = []
    warnings: list[str] = []

    branch_protected, bp_checks = extract_branch_protection_checks(branch_payload)
    ruleset_active, rs_checks = extract_ruleset_checks(
        rulesets,
        manifest.branch,
        default_branch=default_branch,
    )

    if not branch_protected and not ruleset_active:
        errors.append(
            f"branch '{manifest.branch}' is not protected (neither classic branch protection "
            f"nor an active branch ruleset applies)"
        )

    all_enforced = bp_checks + rs_checks
    by_context: dict[str, list[EnforcedCheck]] = {}
    for entry in all_enforced:
        by_context.setdefault(entry.context, []).append(entry)

    required_contexts = {check.context for check in manifest.required_checks}
    redundant_map = {check.context: check.reason for check in manifest.redundant_checks}

    for check in manifest.required_checks:
        matches = by_context.get(check.context, [])
        if not matches:
            errors.append(
                f"missing required status check {check.context!r} "
                f"(expected app_id={check.app_id}, source={check.workflow}:{check.job})"
            )
            continue

        # Fail closed: every enforcement source for this context must explicitly
        # verify the expected app_id (no fail-open acceptance of legacy context-only
        # entries or mismatched rulesets).
        mismatched = [
            m for m in matches if (not m.app_id_known) or (m.app_id != check.app_id)
        ]
        if mismatched:
            observed = ", ".join(
                f"{m.source}(app_id={'unknown' if not m.app_id_known else repr(m.app_id)})"
                for m in matches
            )
            errors.append(
                f"required status check {check.context!r} has wrong app_id: "
                f"expected {check.app_id}, observed {observed}"
            )

    for context, reason in redundant_map.items():
        if context in by_context:
            sources = ", ".join(sorted({m.source for m in by_context[context]}))
            detail = f" ({reason})" if reason else ""
            errors.append(
                f"redundant status check {context!r} is still enforced via {sources}{detail}"
            )

    for context in sorted(by_context):
        if context not in required_contexts and context not in redundant_map:
            sources = ", ".join(sorted({m.source for m in by_context[context]}))
            msg = (
                f"unlisted status check {context!r} is enforced via {sources} "
                f"(add it to .github/required-checks.yml if intentional)"
            )
            if strict_extra:
                errors.append(msg)
            else:
                warnings.append(msg)

    return errors, warnings


def fetch_live_protection(
    *,
    api_url: str,
    repo: str,
    branch: str,
    token: str,
    requester: JsonRequester = _default_request_json,
    timeout: int = REQUEST_TIMEOUT_SECONDS,
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """Fetch ``branches/{branch}`` and ``rulesets`` (expanding active branch rulesets)."""
    base = api_url.rstrip("/")
    encoded_branch = urllib.parse.quote(branch, safe="")
    branch_url = f"{base}/repos/{repo}/branches/{encoded_branch}"
    branch_data = requester("GET", branch_url, token, timeout, None)
    if not isinstance(branch_data, dict):
        raise ValueError("expected JSON object from branches API")

    rulesets_summary: list[dict[str, Any]] = []
    for page in range(1, MAX_PAGES + 1):
        rulesets_url = f"{base}/repos/{repo}/rulesets?per_page={PER_PAGE}&page={page}"
        page_data = requester("GET", rulesets_url, token, timeout, None)
        if not isinstance(page_data, list):
            raise ValueError("expected JSON list from rulesets API")
        for item in page_data:
            if not isinstance(item, dict):
                raise ValueError("expected JSON object entries from rulesets API")
            rulesets_summary.append(item)
        if len(page_data) < PER_PAGE:
            break
    else:
        raise ValueError(
            f"rulesets API pagination exceeded MAX_PAGES={MAX_PAGES} "
            f"(received full page of {PER_PAGE} items on page {MAX_PAGES})"
        )

    full_rulesets: list[dict[str, Any]] = []
    for item in rulesets_summary:
        if "rules" in item and "conditions" in item:
            full_rulesets.append(item)
            continue
        if item.get("enforcement") != "active" or item.get("target") not in (None, "branch"):
            continue
        ruleset_id = item.get("id")
        if not _is_positive_int(ruleset_id):
            continue
        detail_url = f"{base}/repos/{repo}/rulesets/{ruleset_id}"
        detail = requester("GET", detail_url, token, timeout, None)
        if not isinstance(detail, dict):
            raise ValueError(f"expected JSON object from rulesets/{ruleset_id} API")
        full_rulesets.append(detail)

    return branch_data, full_rulesets


def build_apply_payload(manifest: RequiredChecksManifest) -> dict[str, Any]:
    """Build the GitHub REST API payload for updating required status checks."""
    return {
        "checks": [
            {"context": check.context, "app_id": check.app_id}
            for check in manifest.required_checks
        ]
    }


def apply_required_checks(
    *,
    manifest: RequiredChecksManifest,
    api_url: str,
    repo: str,
    token: str,
    dry_run: bool = False,
    requester: JsonRequester = _default_request_json,
    timeout: int = REQUEST_TIMEOUT_SECONDS,
) -> tuple[str, dict[str, Any], Any]:
    """Apply required status checks to classic branch protection via PATCH."""
    base = api_url.rstrip("/")
    encoded_branch = urllib.parse.quote(manifest.branch, safe="")
    patch_url = f"{base}/repos/{repo}/branches/{encoded_branch}/protection/required_status_checks"
    payload = build_apply_payload(manifest)
    if dry_run:
        return patch_url, payload, None
    response = requester("PATCH", patch_url, token, timeout, payload)
    return patch_url, payload, response


def _validate_api_inputs(repo: str, api_url: str) -> list[str]:
    errors: list[str] = []
    if not REPO_RE.match(repo):
        errors.append(f"invalid repository {repo!r}: expected 'owner/repo'")
    if not api_url.startswith(("https://", "http://")):
        errors.append(f"unsupported API URL scheme: {api_url!r}")
    return errors


def _parse_args(argv: list[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Validate required status checks manifest and check/apply branch protection."
    )
    parser.add_argument(
        "--manifest",
        type=Path,
        default=DEFAULT_MANIFEST_PATH,
        help=f"Path to required-checks manifest (default: {DEFAULT_MANIFEST_PATH})",
    )
    parser.add_argument(
        "--repo-root",
        type=Path,
        default=REPO_ROOT,
        help=argparse.SUPPRESS,
    )
    mode_group = parser.add_mutually_exclusive_group()
    mode_group.add_argument(
        "--check-live",
        action="store_true",
        help="Compare live GitHub branch protection and rulesets against the manifest (read-only).",
    )
    mode_group.add_argument(
        "--apply",
        action="store_true",
        help="Operator-only: update live GitHub branch protection required status checks.",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="With --apply, print the planned PATCH request without modifying GitHub settings.",
    )
    parser.add_argument(
        "--repo",
        default=None,
        help="GitHub repository in 'owner/repo' format (defaults to GITHUB_REPOSITORY).",
    )
    parser.add_argument(
        "--api-url",
        default=None,
        help=f"GitHub REST API base URL (defaults to GITHUB_API_URL or {DEFAULT_API_URL}).",
    )
    parser.add_argument(
        "--token-env",
        default=None,
        help=(
            f"Environment variable holding the GitHub token "
            f"(default: {DEFAULT_READ_TOKEN_ENV} for --check-live, "
            f"{DEFAULT_APPLY_TOKEN_ENV} for --apply)."
        ),
    )
    parser.add_argument(
        "--require-token",
        action="store_true",
        help="With --check-live, exit non-zero instead of skipping when the token is unset.",
    )
    parser.add_argument(
        "--strict-extra",
        action="store_true",
        help="With --check-live, treat unlisted extra status checks as errors instead of warnings.",
    )
    return parser.parse_args(argv)


def main(
    argv: list[str] | None = None,
    *,
    env: Mapping[str, str] | None = None,
    requester: JsonRequester = _default_request_json,
) -> int:
    args = _parse_args(argv)
    environ = os.environ if env is None else env

    if args.dry_run and not args.apply:
        print("ERROR: --dry-run can only be used together with --apply", file=sys.stderr)
        return 2

    manifest, manifest_errors = load_manifest(args.manifest)
    if manifest_errors or manifest is None:
        for err in manifest_errors:
            print(f"ERROR: {err}", file=sys.stderr)
        return 1

    workflow_errors = validate_manifest_against_workflows(manifest, repo_root=args.repo_root)
    if workflow_errors:
        for err in workflow_errors:
            print(f"ERROR: {err}", file=sys.stderr)
        return 1

    print(
        f"Static required-checks validation passed: branch '{manifest.branch}', "
        f"{len(manifest.required_checks)} required check(s) verified against workflows."
    )

    if not args.check_live and not args.apply:
        return 0

    repo = (args.repo if args.repo is not None else environ.get("GITHUB_REPOSITORY", "")).strip()
    api_url = (
        args.api_url
        if args.api_url is not None
        else (environ.get("GITHUB_API_URL", DEFAULT_API_URL) or DEFAULT_API_URL)
    ).strip()

    if args.apply:
        if environ.get("GITHUB_ACTIONS", "").strip().lower() == "true":
            print(
                "ERROR: --apply is restricted to human maintainers running locally and is "
                "disabled inside GitHub Actions workflows.",
                file=sys.stderr,
            )
            return 1

        token_env = args.token_env or DEFAULT_APPLY_TOKEN_ENV
        token = environ.get(token_env, "").strip()
        if not token and not args.dry_run:
            print(
                f"ERROR: {token_env} is not set; provide a token with Administration: Write "
                f"permission to run --apply.",
                file=sys.stderr,
            )
            return 1

        input_errors = _validate_api_inputs(repo, api_url)
        if input_errors:
            for err in input_errors:
                print(f"ERROR: {err}", file=sys.stderr)
            return 1

        if args.dry_run:
            patch_url, payload, _ = apply_required_checks(
                manifest=manifest,
                api_url=api_url,
                repo=repo,
                token=token,
                dry_run=True,
                requester=requester,
            )
            print(f"DRY RUN: PATCH {patch_url}")
            print(json.dumps(payload, indent=2))
            return 0

        try:
            patch_url, payload, _ = apply_required_checks(
                manifest=manifest,
                api_url=api_url,
                repo=repo,
                token=token,
                dry_run=False,
                requester=requester,
            )
            print(
                f"Applied required status checks via PATCH {patch_url}: "
                f"{[c['context'] for c in payload['checks']]}"
            )
            branch_data, rulesets = fetch_live_protection(
                api_url=api_url,
                repo=repo,
                branch=manifest.branch,
                token=token,
                requester=requester,
            )
        except urllib.error.HTTPError as exc:
            print(
                f"ERROR: GitHub API request failed during --apply (HTTP {exc.code}).",
                file=sys.stderr,
            )
            return 1
        except (urllib.error.URLError, TimeoutError) as exc:
            print(f"ERROR: Failed to reach GitHub API during --apply ({exc}).", file=sys.stderr)
            return 1
        except (json.JSONDecodeError, UnicodeDecodeError, ValueError) as exc:
            print(f"ERROR: Invalid GitHub API response during --apply ({exc}).", file=sys.stderr)
            return 1

        drift_errors, drift_warnings = compare_live_protection(
            manifest,
            branch_data,
            rulesets,
            strict_extra=args.strict_extra,
        )
        for warn in drift_warnings:
            print(f"::warning::{warn}")
        if drift_errors:
            for err in drift_errors:
                print(f"ERROR: post-apply verification failed: {err}", file=sys.stderr)
            return 1
        print(
            f"Post-apply verification passed: live '{manifest.branch}' protection on {repo} "
            f"matches .github/required-checks.yml."
        )
        return 0

    # --check-live (read-only)
    token_env = args.token_env or DEFAULT_READ_TOKEN_ENV
    token = environ.get(token_env, "").strip()
    if not token:
        if args.require_token:
            print(
                f"ERROR: {token_env} is not set and --require-token was specified.",
                file=sys.stderr,
            )
            return 1
        print(
            f"::notice::{token_env} is not set; skipping live branch-protection drift check "
            f"for '{manifest.branch}'."
        )
        return 0

    input_errors = _validate_api_inputs(repo, api_url)
    if input_errors:
        for err in input_errors:
            print(f"ERROR: {err}", file=sys.stderr)
        return 1

    try:
        branch_data, rulesets = fetch_live_protection(
            api_url=api_url,
            repo=repo,
            branch=manifest.branch,
            token=token,
            requester=requester,
        )
    except urllib.error.HTTPError as exc:
        print(
            f"ERROR: Failed to query GitHub branch protection / rulesets API (HTTP {exc.code}).",
            file=sys.stderr,
        )
        return 1
    except (urllib.error.URLError, TimeoutError) as exc:
        print(f"ERROR: Failed to reach GitHub API ({exc}).", file=sys.stderr)
        return 1
    except (json.JSONDecodeError, UnicodeDecodeError, ValueError) as exc:
        print(f"ERROR: Invalid GitHub API response ({exc}).", file=sys.stderr)
        return 1

    drift_errors, drift_warnings = compare_live_protection(
        manifest,
        branch_data,
        rulesets,
        strict_extra=args.strict_extra,
    )
    for warn in drift_warnings:
        print(f"::warning::{warn}")
    if drift_errors:
        for err in drift_errors:
            print(f"::error::{err}", file=sys.stderr)
        return 1

    print(
        f"Live branch-protection drift check passed: '{manifest.branch}' on {repo} "
        f"matches .github/required-checks.yml."
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
