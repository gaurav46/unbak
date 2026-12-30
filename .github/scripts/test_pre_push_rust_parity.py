#!/usr/bin/env python3
"""Unit tests for .githooks/pre-push Rust check parity with .github/workflows/ci.yml."""

from __future__ import annotations

import os
import stat
import subprocess
import tempfile
import unittest
from pathlib import Path
from typing import Any

import yaml

REPO_ROOT = Path(__file__).resolve().parents[2]
CI_WORKFLOW = REPO_ROOT / ".github" / "workflows" / "ci.yml"
PRE_PUSH_HOOK = REPO_ROOT / ".githooks" / "pre-push"


def _load_ci_rust_steps() -> list[dict[str, Any]]:
    data = yaml.safe_load(CI_WORKFLOW.read_text(encoding="utf-8"))
    assert isinstance(data, dict), f"expected YAML mapping in {CI_WORKFLOW}"
    jobs = data.get("jobs")
    assert isinstance(jobs, dict), f"expected jobs mapping in {CI_WORKFLOW}"
    rust_job = jobs.get("rust")
    assert isinstance(rust_job, dict), f"expected jobs.rust in {CI_WORKFLOW}"
    steps = rust_job.get("steps")
    assert isinstance(steps, list), f"expected jobs.rust.steps list in {CI_WORKFLOW}"
    return [step for step in steps if isinstance(step, dict)]


def _extract_ci_rust_commands() -> tuple[str, str]:
    """Return (default_feature_check_cmd, workspace_clippy_cmd) from jobs.rust.steps."""
    check_cmds: list[tuple[int, str]] = []
    clippy_cmds: list[tuple[int, str]] = []

    for idx, step in enumerate(_load_ci_rust_steps()):
        run = step.get("run")
        if not isinstance(run, str):
            continue
        cmd = " ".join(run.strip().split())
        if cmd.startswith("cargo check --locked --bin "):
            check_cmds.append((idx, cmd))
        elif cmd.startswith("cargo clippy --workspace "):
            clippy_cmds.append((idx, cmd))

    if len(check_cmds) != 1:
        raise AssertionError(
            f"expected exactly one 'cargo check --locked --bin ...' step in jobs.rust, found {check_cmds!r}"
        )
    if len(clippy_cmds) != 1:
        raise AssertionError(
            f"expected exactly one 'cargo clippy --workspace ...' step in jobs.rust, found {clippy_cmds!r}"
        )
    check_idx, check_cmd = check_cmds[0]
    clippy_idx, clippy_cmd = clippy_cmds[0]
    if check_idx >= clippy_idx:
        raise AssertionError(
            f"expected default-feature cargo check (step {check_idx}) before cargo clippy (step {clippy_idx})"
        )
    return check_cmd, clippy_cmd


class PrePushRustParityTest(unittest.TestCase):
    """Verify .githooks/pre-push enforces the CI default-feature binary cargo check."""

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

    def _init_temp_repo(self, root: Path) -> tuple[str, Path, dict[str, str]]:
        subprocess.run([*self.GIT_BASE, "init", "-q"], cwd=root, check=True)
        (root / "README.md").write_text("# temp\n", encoding="utf-8")
        subprocess.run([*self.GIT_BASE, "add", "README.md"], cwd=root, check=True)
        subprocess.run([*self.GIT_BASE, "commit", "-q", "-m", "initial"], cwd=root, check=True)
        base_oid = subprocess.run(
            [*self.GIT_BASE, "rev-parse", "HEAD"],
            cwd=root,
            capture_output=True,
            text=True,
            check=True,
        ).stdout.strip()
        subprocess.run(
            [*self.GIT_BASE, "update-ref", "refs/remotes/origin/main", base_oid],
            cwd=root,
            check=True,
        )

        stub_bin = root / ".stub-bin"
        stub_bin.mkdir(parents=True, exist_ok=True)
        log_path = root / ".stub-invocations.log"
        for tool in ("python3", "docker", "cargo", "cargo-deny", "npm", "helm"):
            stub = stub_bin / tool
            if tool == "cargo":
                stub.write_text(
                    "#!/usr/bin/env sh\n"
                    f'printf "%s %s\\n" "{tool}" "$*" >> "{log_path}"\n'
                    'if [ -n "${STUB_FAIL_CARGO_SUBCOMMAND:-}" ] && [ "${1:-}" = "$STUB_FAIL_CARGO_SUBCOMMAND" ]; then\n'
                    "    exit 1\n"
                    "fi\n"
                    "exit 0\n",
                    encoding="utf-8",
                )
            else:
                stub.write_text(
                    "#!/usr/bin/env sh\n"
                    f'printf "%s %s\\n" "{tool}" "$*" >> "{log_path}"\n'
                    "exit 0\n",
                    encoding="utf-8",
                )
            stub.chmod(stub.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)

        env = os.environ.copy()
        env["PATH"] = f"{stub_bin}{os.pathsep}{env.get('PATH', '')}"
        env.pop("STUB_FAIL_CARGO_SUBCOMMAND", None)
        return base_oid, log_path, env

    def _run_hook_for_committed_path(
        self,
        root: Path,
        base_oid: str,
        log_path: Path,
        env: dict[str, str],
        rel_path: str,
        *,
        content: str,
        new_branch: bool,
    ) -> tuple[subprocess.CompletedProcess[str], list[str]]:
        target = root / rel_path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8")
        subprocess.run([*self.GIT_BASE, "add", "--", rel_path], cwd=root, check=True)
        subprocess.run(
            [*self.GIT_BASE, "commit", "-q", "-m", f"touch {rel_path}"],
            cwd=root,
            check=True,
        )
        local_oid = subprocess.run(
            [*self.GIT_BASE, "rev-parse", "HEAD"],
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
                [*self.GIT_BASE, "reset", "--hard", "-q", base_oid],
                cwd=root,
                check=True,
            )

    def test_ci_workflow_defines_default_feature_cargo_check_before_clippy(self) -> None:
        check_cmd, clippy_cmd = _extract_ci_rust_commands()
        self.assertNotIn("--all-features", check_cmd)
        self.assertIn("--bin unbak", check_cmd)
        self.assertIn("--bin unbak-server", check_cmd)
        self.assertIn("--bin unbak-worker", check_cmd)
        self.assertIn("--all-features", clippy_cmd)

    def test_pre_push_runs_default_feature_cargo_check_before_clippy_on_rust_and_manifest_pushes(
        self,
    ) -> None:
        expected_check, expected_clippy = _extract_ci_rust_commands()
        rust_and_manifest_paths = (
            ("crates/unbak-core/src/lib.rs", "pub fn ok() {}\n"),
            ("Cargo.toml", "[workspace]\nmembers = []\n"),
            ("crates/unbak-core/Cargo.toml", '[package]\nname = "unbak-core"\n'),
        )

        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            base_oid, log_path, env = self._init_temp_repo(root)

            for rel_path, content in rust_and_manifest_paths:
                for new_branch in (False, True):
                    push_kind = "new-branch" if new_branch else "update"
                    with self.subTest(path=rel_path, push=push_kind):
                        proc, invocations = self._run_hook_for_committed_path(
                            root,
                            base_oid,
                            log_path,
                            env,
                            rel_path,
                            content=content,
                            new_branch=new_branch,
                        )
                        self.assertEqual(
                            proc.returncode,
                            0,
                            msg=f"hook failed for {rel_path} ({push_kind}): "
                            f"stdout={proc.stdout!r} stderr={proc.stderr!r}",
                        )
                        self.assertIn(
                            expected_check,
                            invocations,
                            msg=f"expected {expected_check!r} for {rel_path} ({push_kind}), "
                            f"got {invocations}",
                        )
                        self.assertIn(
                            expected_clippy,
                            invocations,
                            msg=f"expected {expected_clippy!r} for {rel_path} ({push_kind}), "
                            f"got {invocations}",
                        )
                        self.assertLess(
                            invocations.index(expected_check),
                            invocations.index(expected_clippy),
                            msg=f"expected {expected_check!r} before {expected_clippy!r} "
                            f"for {rel_path} ({push_kind}), got {invocations}",
                        )

    def test_pre_push_aborts_when_default_feature_cargo_check_fails(self) -> None:
        expected_check, expected_clippy = _extract_ci_rust_commands()

        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            base_oid, log_path, env = self._init_temp_repo(root)
            failing_env = env.copy()
            failing_env["STUB_FAIL_CARGO_SUBCOMMAND"] = "check"

            proc, invocations = self._run_hook_for_committed_path(
                root,
                base_oid,
                log_path,
                failing_env,
                "crates/unbak-core/src/lib.rs",
                content="pub fn broken() {}\n",
                new_branch=False,
            )

            self.assertNotEqual(proc.returncode, 0)
            self.assertIn(expected_check, invocations)
            self.assertNotIn(expected_clippy, invocations)
            self.assertFalse(
                any(inv.startswith("cargo deny ") or inv.startswith("cargo doc ") for inv in invocations),
                msg=f"expected hook to abort before cargo deny/doc, got {invocations}",
            )
            self.assertIn(expected_check, proc.stderr)

    def test_pre_push_skips_default_feature_cargo_check_on_non_rust_pushes(self) -> None:
        expected_check, _ = _extract_ci_rust_commands()
        non_rust_paths = (
            ("docs/unrelated.md", "# unrelated\n"),
            ("fuzz/fuzz_targets/example.rs", "fn main() {}\n"),
        )

        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            base_oid, log_path, env = self._init_temp_repo(root)

            for rel_path, content in non_rust_paths:
                for new_branch in (False, True):
                    push_kind = "new-branch" if new_branch else "update"
                    with self.subTest(path=rel_path, push=push_kind):
                        proc, invocations = self._run_hook_for_committed_path(
                            root,
                            base_oid,
                            log_path,
                            env,
                            rel_path,
                            content=content,
                            new_branch=new_branch,
                        )
                        self.assertEqual(
                            proc.returncode,
                            0,
                            msg=f"hook failed for {rel_path} ({push_kind}): "
                            f"stdout={proc.stdout!r} stderr={proc.stderr!r}",
                        )
                        self.assertNotIn(
                            expected_check,
                            invocations,
                            msg=f"did not expect {expected_check!r} for {rel_path} ({push_kind}), "
                            f"got {invocations}",
                        )


if __name__ == "__main__":
    unittest.main()
