"""Shared test helpers for exercising .githooks/pre-push in a temporary Git repository."""

from __future__ import annotations

import os
import stat
import subprocess
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
PRE_PUSH_HOOK = REPO_ROOT / ".githooks" / "pre-push"

GIT_BASE = (
    "git",
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "core.hooksPath=/dev/null",
)


def init_temp_repo(root: Path) -> tuple[str, Path, dict[str, str]]:
    """Initialize a temporary Git repository with stubbed CLI binaries for pre-push tests."""
    subprocess.run([*GIT_BASE, "init", "-q"], cwd=root, check=True)
    (root / "README.md").write_text("# temp\n", encoding="utf-8")
    subprocess.run([*GIT_BASE, "add", "README.md"], cwd=root, check=True)
    subprocess.run([*GIT_BASE, "commit", "-q", "-m", "initial"], cwd=root, check=True)
    base_oid = subprocess.run(
        [*GIT_BASE, "rev-parse", "HEAD"],
        cwd=root,
        capture_output=True,
        text=True,
        check=True,
    ).stdout.strip()
    subprocess.run(
        [*GIT_BASE, "update-ref", "refs/remotes/origin/main", base_oid],
        cwd=root,
        check=True,
    )

    stub_bin = root / ".stub-bin"
    stub_bin.mkdir(parents=True, exist_ok=True)
    log_path = root / ".stub-invocations.log"
    for tool in ("python3", "docker", "cargo", "cargo-deny", "npm", "helm"):
        stub = stub_bin / tool
        stub.write_text(
            "#!/usr/bin/env sh\n"
            f'printf "%s %s\\n" "{tool}" "$*" >> "{log_path}"\n'
            "exit 0\n",
            encoding="utf-8",
        )
        stub.chmod(stub.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)

    env = os.environ.copy()
    env["PATH"] = f"{stub_bin}{os.pathsep}{env.get('PATH', '')}"
    return base_oid, log_path, env


def run_hook_for_committed_path(
    root: Path,
    base_oid: str,
    log_path: Path,
    env: dict[str, str],
    rel_path: str,
    *,
    content: str,
    new_branch: bool,
) -> tuple[subprocess.CompletedProcess[str], list[str]]:
    """Commit a file at rel_path, invoke .githooks/pre-push, and reset back to base_oid."""
    target = root / rel_path
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(content, encoding="utf-8")
    subprocess.run([*GIT_BASE, "add", "--", rel_path], cwd=root, check=True)
    subprocess.run(
        [*GIT_BASE, "commit", "-q", "-m", f"touch {rel_path}"],
        cwd=root,
        check=True,
    )
    local_oid = subprocess.run(
        [*GIT_BASE, "rev-parse", "HEAD"],
        cwd=root,
        capture_output=True,
        text=True,
        check=True,
    ).stdout.strip()

    try:
        log_path.write_text("", encoding="utf-8")
        if new_branch:
            zero_oid = "0" * len(local_oid)
            stdin_payload = f"refs/heads/feature {local_oid} refs/heads/feature {zero_oid}\n"
        else:
            stdin_payload = f"refs/heads/main {local_oid} refs/heads/main {base_oid}\n"

        proc = subprocess.run(
            ["bash", str(PRE_PUSH_HOOK)],
            input=stdin_payload,
            cwd=root,
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )
        invocations = [
            line for line in log_path.read_text(encoding="utf-8").splitlines() if line
        ]
        return proc, invocations
    finally:
        subprocess.run(
            [*GIT_BASE, "reset", "--hard", "-q", base_oid],
            cwd=root,
            check=True,
        )
