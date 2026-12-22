#!/usr/bin/env python3
"""Select a self-hosted GitHub Actions runner when available, else fall back to GitHub-hosted.

Always exits 0 and emits valid JSON to ``GITHUB_OUTPUT`` (key ``runner``) so CI never blocks on
runner-status API errors, missing tokens, or untrusted fork pull requests.
"""

from __future__ import annotations

import json
import os
import re
import sys
import urllib.error
import urllib.request
from collections.abc import Callable, Mapping
from pathlib import Path
from typing import Any

DEFAULT_API_URL = "https://api.github.com"
DEFAULT_RUNNER_NAME = "GPXMacbookProMax"
DEFAULT_FALLBACK_RUNNER = "ubuntu-latest"
API_VERSION = "2022-11-28"
PER_PAGE = 100
MAX_PAGES = 5
REQUEST_TIMEOUT_SECONDS = 10

REPO_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")

JsonFetcher = Callable[[str, str, int], dict[str, Any]]


def _default_fetch_json(url: str, token: str, timeout: int) -> dict[str, Any]:
    """Fetch a JSON object from the GitHub REST API without logging credentials."""
    req = urllib.request.Request(
        url,
        headers={
            "Authorization": f"Bearer {token}",
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": API_VERSION,
            "User-Agent": "unbak-ci-runner-selector",
        },
        method="GET",
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:  # noqa: S310
        raw = resp.read().decode("utf-8")
    data = json.loads(raw)
    if not isinstance(data, dict):
        raise ValueError("expected JSON object from runners API")
    return data


def _extract_labels(runner: Mapping[str, Any]) -> list[str]:
    """Return non-empty label names from a runner API object."""
    raw_labels = runner.get("labels")
    if not isinstance(raw_labels, list):
        return []
    labels: list[str] = []
    for item in raw_labels:
        if isinstance(item, dict):
            name = item.get("name")
            if isinstance(name, str) and name.strip():
                labels.append(name.strip())
    return labels


def _list_runners(
    api_url: str,
    repo: str,
    token: str,
    fetcher: JsonFetcher,
    timeout: int = REQUEST_TIMEOUT_SECONDS,
) -> list[dict[str, Any]]:
    """List repository self-hosted runners across up to MAX_PAGES pages."""
    base = api_url.rstrip("/")
    runners: list[dict[str, Any]] = []
    for page in range(1, MAX_PAGES + 1):
        url = f"{base}/repos/{repo}/actions/runners?per_page={PER_PAGE}&page={page}"
        payload = fetcher(url, token, timeout)
        page_runners = payload.get("runners")
        if not isinstance(page_runners, list):
            raise ValueError("expected 'runners' list in API response")
        for entry in page_runners:
            if isinstance(entry, dict):
                runners.append(entry)
        total_count = payload.get("total_count")
        if len(page_runners) < PER_PAGE:
            break
        if isinstance(total_count, int) and len(runners) >= total_count:
            break
    return runners


def select_runner(
    *,
    repo: str,
    token: str,
    runner_name: str = DEFAULT_RUNNER_NAME,
    fallback_runner: str = DEFAULT_FALLBACK_RUNNER,
    is_trusted_event: bool = False,
    api_url: str = DEFAULT_API_URL,
    fetcher: JsonFetcher = _default_fetch_json,
    timeout: int = REQUEST_TIMEOUT_SECONDS,
) -> tuple[str | list[str], bool, str]:
    """Decide which runner target to use.

    Returns ``(runner_target, use_self_hosted, notice_message)``.
    """
    if not is_trusted_event:
        return (
            fallback_runner,
            False,
            f"::notice::Untrusted or fork event; using '{fallback_runner}'.",
        )
    if not token.strip():
        return (
            fallback_runner,
            False,
            f"::notice::RUNNER_CHECK_TOKEN is not set; using '{fallback_runner}'.",
        )
    if not REPO_RE.match(repo):
        return (
            fallback_runner,
            False,
            f"::warning::Invalid GITHUB_REPOSITORY {repo!r}; using '{fallback_runner}'.",
        )
    if not runner_name.strip():
        return (
            fallback_runner,
            False,
            f"::warning::TARGET_RUNNER_NAME is empty; using '{fallback_runner}'.",
        )
    if not api_url.startswith(("https://", "http://")):
        return (
            fallback_runner,
            False,
            f"::warning::Unsupported GITHUB_API_URL scheme; using '{fallback_runner}'.",
        )

    try:
        runners = _list_runners(api_url, repo, token.strip(), fetcher, timeout=timeout)
    except urllib.error.HTTPError as exc:
        return (
            fallback_runner,
            False,
            f"::warning::Failed to query runners API (HTTP {exc.code}); using '{fallback_runner}'.",
        )
    except (urllib.error.URLError, TimeoutError) as exc:
        return (
            fallback_runner,
            False,
            f"::warning::Failed to reach runners API ({exc}); using '{fallback_runner}'.",
        )
    except (json.JSONDecodeError, UnicodeDecodeError, ValueError) as exc:
        return (
            fallback_runner,
            False,
            f"::warning::Invalid runners API response ({exc}); using '{fallback_runner}'.",
        )

    match = next((r for r in runners if r.get("name") == runner_name), None)
    if match is None:
        return (
            fallback_runner,
            False,
            f"::notice::Self-hosted runner '{runner_name}' not found; using '{fallback_runner}'.",
        )

    status = match.get("status")
    busy = match.get("busy")
    if status != "online":
        return (
            fallback_runner,
            False,
            f"::notice::Self-hosted runner '{runner_name}' is {status!r}; using '{fallback_runner}'.",
        )
    if busy is not False:
        return (
            fallback_runner,
            False,
            f"::notice::Self-hosted runner '{runner_name}' is busy or has unknown state; "
            f"using '{fallback_runner}'.",
        )

    labels = _extract_labels(match)
    if "self-hosted" not in labels:
        return (
            fallback_runner,
            False,
            f"::warning::Self-hosted runner '{runner_name}' is missing the 'self-hosted' label; "
            f"using '{fallback_runner}'.",
        )

    return (
        labels,
        True,
        f"::notice::Using self-hosted runner '{runner_name}' with labels {labels}.",
    )


def _write_github_output(path: str, runner_json: str, use_self_hosted: bool) -> None:
    """Append runner selection outputs to ``GITHUB_OUTPUT``."""
    output_path = Path(path)
    with output_path.open("a", encoding="utf-8") as fh:
        fh.write(f"runner={runner_json}\n")
        fh.write(f"use_self_hosted={'true' if use_self_hosted else 'false'}\n")


def main(
    env: Mapping[str, str] | None = None,
    fetcher: JsonFetcher = _default_fetch_json,
) -> int:
    environ = os.environ if env is None else env
    repo = environ.get("GITHUB_REPOSITORY", "")
    token = environ.get("RUNNER_CHECK_TOKEN", "")
    runner_name = environ.get("TARGET_RUNNER_NAME", DEFAULT_RUNNER_NAME)
    fallback_runner = environ.get("FALLBACK_RUNNER", DEFAULT_FALLBACK_RUNNER) or DEFAULT_FALLBACK_RUNNER
    is_trusted_event = environ.get("IS_TRUSTED_EVENT", "").strip().lower() == "true"
    api_url = environ.get("GITHUB_API_URL", DEFAULT_API_URL) or DEFAULT_API_URL

    target, use_self_hosted, message = select_runner(
        repo=repo,
        token=token,
        runner_name=runner_name,
        fallback_runner=fallback_runner,
        is_trusted_event=is_trusted_event,
        api_url=api_url,
        fetcher=fetcher,
    )
    runner_json = json.dumps(target, separators=(",", ":"))
    print(message)
    github_output = environ.get("GITHUB_OUTPUT", "")
    if github_output:
        _write_github_output(github_output, runner_json, use_self_hosted)
    else:
        print(f"runner={runner_json}")
        print(f"use_self_hosted={'true' if use_self_hosted else 'false'}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
