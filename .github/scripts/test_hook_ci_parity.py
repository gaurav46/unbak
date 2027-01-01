#!/usr/bin/env python3
"""Unit tests for .githooks/pre-commit and .githooks/pre-push CI parity.

Verifies that:
- ``crates/unbak-policy/*`` triggers fuzz ``clippy`` and ``cargo deny`` in ``pre-push``.
- ``python/*`` triggers ``ruff format --check .`` + ``ruff check .`` in ``pre-commit`` and
  ``ruff format --check .`` + ``ruff check .`` + ``pytest -v`` in ``pre-push``, preferring
  ``.venv-python-sdk/bin/`` when executable.
- ``terraform-provider-unbak/*`` triggers ``gofmt -l`` on staged ``.go`` files in ``pre-commit``
  and ``gofmt -l .`` + ``go vet ./...`` + ``go test -count=1 ./...`` in ``pre-push``.
- ``docs/api/openapi.json`` triggers ``ruff format --check .`` + ``ruff check .`` + ``pytest -v``
  and ``gofmt -l .`` + ``go vet ./...`` + ``go test -count=1 ./...`` in ``pre-push``.
- Unrelated paths skip these checks, and missing tools fail loudly with setup hints.
"""

from __future__ import annotations

import os
import stat
import subprocess
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
PRE_COMMIT_HOOK = REPO_ROOT / ".githooks" / "pre-commit"
PRE_PUSH_HOOK = REPO_ROOT / ".githooks" / "pre-push"

FUZZ_CLIPPY_CMD = (
    "cargo clippy --manifest-path fuzz/Cargo.toml --all-targets --locked -- -D warnings"
)
CARGO_FUZZ_DENY_CMD = (
    "cargo deny --manifest-path fuzz/Cargo.toml --all-features --locked --config deny.toml check"
)


def _write_executable(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")
    path.chmod(path.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)


class HookCiParityTest(unittest.TestCase):
    """Verify .githooks/pre-commit and .githooks/pre-push parity with CI."""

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

    def _init_temp_repo(
        self,
        root: Path,
        *,
        omit_tools: set[str] | None = None,
    ) -> tuple[str, Path, Path, dict[str, str]]:
        omit = omit_tools or set()
        subprocess.run([*self.GIT_BASE, "init", "-q"], cwd=root, check=True)
        (root / "README.md").write_text("# temp\n", encoding="utf-8")
        (root / "fuzz").mkdir(parents=True, exist_ok=True)
        (root / "fuzz" / "Cargo.toml").write_text(
            '[package]\nname = "unbak-fuzz"\nversion = "0.0.0"\n',
            encoding="utf-8",
        )
        subprocess.run([*self.GIT_BASE, "add", "README.md", "fuzz/Cargo.toml"], cwd=root, check=True)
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

        tools = (
            "python3",
            "docker",
            "cargo",
            "cargo-deny",
            "npm",
            "helm",
            "lychee",
            "ruff",
            "pytest",
            "go",
            "gofmt",
        )
        for tool in tools:
            if tool in omit:
                continue
            stub = stub_bin / tool
            if tool == "ruff":
                _write_executable(
                    stub,
                    "#!/usr/bin/env sh\n"
                    f'printf "%s %s\\n" "path-ruff:$(basename "$PWD")" "$*" >> "{log_path}"\n'
                    'if [ "${STUB_FAIL_RUFF:-0}" = "1" ]; then exit 1; fi\n'
                    'if [ -n "${STUB_FAIL_RUFF_SUBCOMMAND:-}" ] && [ "${1:-}" = "$STUB_FAIL_RUFF_SUBCOMMAND" ]; then\n'
                    "    exit 1\n"
                    "fi\n"
                    "exit 0\n",
                )
            elif tool == "pytest":
                _write_executable(
                    stub,
                    "#!/usr/bin/env sh\n"
                    f'printf "%s %s\\n" "path-pytest:$(basename "$PWD")" "$*" >> "{log_path}"\n'
                    'if [ "${STUB_FAIL_PYTEST:-0}" = "1" ]; then exit 1; fi\n'
                    "exit 0\n",
                )
            elif tool == "go":
                _write_executable(
                    stub,
                    "#!/usr/bin/env sh\n"
                    f'printf "%s %s\\n" "go:$(basename "$PWD")" "$*" >> "{log_path}"\n'
                    'if [ -n "${STUB_FAIL_GO_SUBCOMMAND:-}" ] && [ "${1:-}" = "$STUB_FAIL_GO_SUBCOMMAND" ]; then\n'
                    "    exit 1\n"
                    "fi\n"
                    "exit 0\n",
                )
            elif tool == "gofmt":
                _write_executable(
                    stub,
                    "#!/usr/bin/env sh\n"
                    'if [ "$(basename "$PWD")" = "terraform-provider-unbak" ]; then\n'
                    f'    printf "%s %s\\n" "gofmt:terraform-provider-unbak" "$*" >> "{log_path}"\n'
                    "else\n"
                    f'    printf "%s %s\\n" "gofmt" "$*" >> "{log_path}"\n'
                    "fi\n"
                    'if [ -n "${STUB_GOFMT_OUTPUT:-}" ]; then\n'
                    '    printf "%s\\n" "$STUB_GOFMT_OUTPUT"\n'
                    "fi\n"
                    'if [ "${STUB_FAIL_GOFMT:-0}" = "1" ]; then exit 2; fi\n'
                    "exit 0\n",
                )
            else:
                _write_executable(
                    stub,
                    "#!/usr/bin/env sh\n"
                    f'printf "%s %s\\n" "{tool}" "$*" >> "{log_path}"\n'
                    "exit 0\n",
                )

        env = os.environ.copy()
        if omit:
            # Ensure omitted tools cannot be resolved from system PATH either.
            # Keep only essential POSIX utilities + git + bash via symlinks in stub_bin.
            for required in ("git", "bash", "sh", "basename", "printf", "cat", "rm", "mkdir"):
                resolved = subprocess.run(
                    ["which", required],
                    capture_output=True,
                    text=True,
                    check=False,
                ).stdout.strip()
                if resolved and not (stub_bin / required).exists():
                    (stub_bin / required).symlink_to(resolved)
            env["PATH"] = str(stub_bin)
        else:
            env["PATH"] = f"{stub_bin}{os.pathsep}{env.get('PATH', '')}"

        for var in (
            "STUB_FAIL_RUFF",
            "STUB_FAIL_RUFF_SUBCOMMAND",
            "STUB_FAIL_PYTEST",
            "STUB_FAIL_GO_SUBCOMMAND",
            "STUB_GOFMT_OUTPUT",
            "STUB_FAIL_GOFMT",
        ):
            env.pop(var, None)
        return base_oid, log_path, stub_bin, env

    def _install_venv_python_stubs(self, root: Path, log_path: Path) -> None:
        venv_bin = root / ".venv-python-sdk" / "bin"
        _write_executable(
            venv_bin / "ruff",
            "#!/usr/bin/env sh\n"
            f'printf "%s %s\\n" "venv-ruff:$(basename "$PWD")" "$*" >> "{log_path}"\n'
            'if [ "${STUB_FAIL_RUFF:-0}" = "1" ]; then exit 1; fi\n'
            'if [ -n "${STUB_FAIL_RUFF_SUBCOMMAND:-}" ] && [ "${1:-}" = "$STUB_FAIL_RUFF_SUBCOMMAND" ]; then\n'
            "    exit 1\n"
            "fi\n"
            "exit 0\n",
        )
        _write_executable(
            venv_bin / "pytest",
            "#!/usr/bin/env sh\n"
            f'printf "%s %s\\n" "venv-pytest:$(basename "$PWD")" "$*" >> "{log_path}"\n'
            'if [ "${STUB_FAIL_PYTEST:-0}" = "1" ]; then exit 1; fi\n'
            "exit 0\n",
        )

    def _run_pre_push_for_committed_path(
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

    def _run_pre_commit_for_staged_path(
        self,
        root: Path,
        base_oid: str,
        log_path: Path,
        env: dict[str, str],
        rel_path: str,
        *,
        content: str,
    ) -> tuple[subprocess.CompletedProcess[str], list[str]]:
        target = root / rel_path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8")
        subprocess.run([*self.GIT_BASE, "add", "--", rel_path], cwd=root, check=True)
        try:
            log_path.write_text("", encoding="utf-8")
            proc = subprocess.run(
                ["bash", str(PRE_COMMIT_HOOK)],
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
            subprocess.run(
                [*self.GIT_BASE, "clean", "-fdq", "-e", ".stub-bin", "-e", ".stub-invocations.log", "-e", ".venv-python-sdk"],
                cwd=root,
                check=True,
            )

    def test_pre_push_runs_fuzz_clippy_and_deny_for_policy_changes(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            base_oid, log_path, _, env = self._init_temp_repo(root)

            for new_branch in (False, True):
                push_kind = "new-branch" if new_branch else "update"
                with self.subTest(push=push_kind):
                    proc, invocations = self._run_pre_push_for_committed_path(
                        root,
                        base_oid,
                        log_path,
                        env,
                        "crates/unbak-policy/src/lib.rs",
                        content="pub fn policy() {}\n",
                        new_branch=new_branch,
                    )
                    self.assertEqual(
                        proc.returncode,
                        0,
                        msg=f"hook failed ({push_kind}): stderr={proc.stderr!r}",
                    )
                    self.assertIn(FUZZ_CLIPPY_CMD, invocations)
                    self.assertIn(CARGO_FUZZ_DENY_CMD, invocations)

    def test_pre_push_runs_ruff_and_pytest_for_python_changes(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            base_oid, log_path, _, env = self._init_temp_repo(root)

            for new_branch in (False, True):
                push_kind = "new-branch" if new_branch else "update"
                with self.subTest(mode="path-fallback", push=push_kind):
                    proc, invocations = self._run_pre_push_for_committed_path(
                        root,
                        base_oid,
                        log_path,
                        env,
                        "python/unbak-sdk/src/unbak/client.py",
                        content="x = 1\n",
                        new_branch=new_branch,
                    )
                    self.assertEqual(
                        proc.returncode,
                        0,
                        msg=f"hook failed ({push_kind}): stderr={proc.stderr!r}",
                    )
                    self.assertIn("path-ruff:python format --check .", invocations)
                    self.assertIn("path-ruff:python check .", invocations)
                    self.assertIn("path-pytest:python -v", invocations)
                    self.assertLess(
                        invocations.index("path-ruff:python format --check ."),
                        invocations.index("path-ruff:python check ."),
                    )
                    self.assertLess(
                        invocations.index("path-ruff:python check ."),
                        invocations.index("path-pytest:python -v"),
                    )

            # Verify .venv-python-sdk/bin/ takes precedence over PATH.
            self._install_venv_python_stubs(root, log_path)
            proc, invocations = self._run_pre_push_for_committed_path(
                root,
                base_oid,
                log_path,
                env,
                "python/tests/test_client.py",
                content="def test_ok(): pass\n",
                new_branch=False,
            )
            self.assertEqual(proc.returncode, 0, msg=f"stderr={proc.stderr!r}")
            self.assertIn("venv-ruff:python format --check .", invocations)
            self.assertIn("venv-ruff:python check .", invocations)
            self.assertIn("venv-pytest:python -v", invocations)
            self.assertLess(
                invocations.index("venv-ruff:python format --check ."),
                invocations.index("venv-ruff:python check ."),
            )
            self.assertNotIn("path-ruff:python format --check .", invocations)
            self.assertNotIn("path-ruff:python check .", invocations)
            self.assertNotIn("path-pytest:python -v", invocations)

            # Verify ruff format failure aborts before ruff check and pytest.
            failing_format_env = env.copy()
            failing_format_env["STUB_FAIL_RUFF_SUBCOMMAND"] = "format"
            proc, invocations = self._run_pre_push_for_committed_path(
                root,
                base_oid,
                log_path,
                failing_format_env,
                "python/tests/test_client.py",
                content="def test_unformatted(): pass\n",
                new_branch=False,
            )
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("venv-ruff:python format --check .", invocations)
            self.assertNotIn("venv-ruff:python check .", invocations)
            self.assertNotIn("venv-pytest:python -v", invocations)
            self.assertIn("ruff format .", proc.stderr)

            # Verify ruff check failure aborts before pytest.
            failing_check_env = env.copy()
            failing_check_env["STUB_FAIL_RUFF_SUBCOMMAND"] = "check"
            proc, invocations = self._run_pre_push_for_committed_path(
                root,
                base_oid,
                log_path,
                failing_check_env,
                "python/tests/test_client.py",
                content="def test_bad(): pass\n",
                new_branch=False,
            )
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("venv-ruff:python format --check .", invocations)
            self.assertIn("venv-ruff:python check .", invocations)
            self.assertNotIn("venv-pytest:python -v", invocations)

    def test_pre_push_runs_gofmt_go_vet_and_go_test_for_terraform_changes(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            base_oid, log_path, _, env = self._init_temp_repo(root)

            for new_branch in (False, True):
                push_kind = "new-branch" if new_branch else "update"
                with self.subTest(push=push_kind):
                    proc, invocations = self._run_pre_push_for_committed_path(
                        root,
                        base_oid,
                        log_path,
                        env,
                        "terraform-provider-unbak/internal/provider/provider.go",
                        content="package provider\n",
                        new_branch=new_branch,
                    )
                    self.assertEqual(
                        proc.returncode,
                        0,
                        msg=f"hook failed ({push_kind}): stderr={proc.stderr!r}",
                    )
                    self.assertIn("gofmt:terraform-provider-unbak -l .", invocations)
                    self.assertIn("go:terraform-provider-unbak vet ./...", invocations)
                    self.assertIn("go:terraform-provider-unbak test -count=1 ./...", invocations)
                    self.assertLess(
                        invocations.index("gofmt:terraform-provider-unbak -l ."),
                        invocations.index("go:terraform-provider-unbak vet ./..."),
                    )
                    self.assertLess(
                        invocations.index("go:terraform-provider-unbak vet ./..."),
                        invocations.index("go:terraform-provider-unbak test -count=1 ./..."),
                    )

            # Verify unformatted gofmt output (exit 0) aborts before go vet and go test.
            unformatted_env = env.copy()
            unformatted_env["STUB_GOFMT_OUTPUT"] = "internal/provider/provider.go"
            proc, invocations = self._run_pre_push_for_committed_path(
                root,
                base_oid,
                log_path,
                unformatted_env,
                "terraform-provider-unbak/main.go",
                content="package main\n",
                new_branch=False,
            )
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("gofmt:terraform-provider-unbak -l .", invocations)
            self.assertNotIn("go:terraform-provider-unbak vet ./...", invocations)
            self.assertNotIn("go:terraform-provider-unbak test -count=1 ./...", invocations)
            self.assertIn("gofmt -w .", proc.stderr)

            # Verify non-zero gofmt exit aborts before go vet and go test.
            failing_gofmt_env = env.copy()
            failing_gofmt_env["STUB_FAIL_GOFMT"] = "1"
            proc, invocations = self._run_pre_push_for_committed_path(
                root,
                base_oid,
                log_path,
                failing_gofmt_env,
                "terraform-provider-unbak/main.go",
                content="package main\n",
                new_branch=False,
            )
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("gofmt:terraform-provider-unbak -l .", invocations)
            self.assertNotIn("go:terraform-provider-unbak vet ./...", invocations)
            self.assertNotIn("go:terraform-provider-unbak test -count=1 ./...", invocations)

            # Verify go vet failure aborts before go test.
            failing_env = env.copy()
            failing_env["STUB_FAIL_GO_SUBCOMMAND"] = "vet"
            proc, invocations = self._run_pre_push_for_committed_path(
                root,
                base_oid,
                log_path,
                failing_env,
                "terraform-provider-unbak/main.go",
                content="package main\n",
                new_branch=False,
            )
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("gofmt:terraform-provider-unbak -l .", invocations)
            self.assertIn("go:terraform-provider-unbak vet ./...", invocations)
            self.assertNotIn("go:terraform-provider-unbak test -count=1 ./...", invocations)

    def test_pre_push_runs_python_and_terraform_checks_for_openapi_changes(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            base_oid, log_path, _, env = self._init_temp_repo(root)
            (root / "python").mkdir(parents=True, exist_ok=True)
            (root / "terraform-provider-unbak").mkdir(parents=True, exist_ok=True)

            for new_branch in (False, True):
                push_kind = "new-branch" if new_branch else "update"
                with self.subTest(push=push_kind):
                    proc, invocations = self._run_pre_push_for_committed_path(
                        root,
                        base_oid,
                        log_path,
                        env,
                        "docs/api/openapi.json",
                        content='{"openapi": "3.1.0"}\n',
                        new_branch=new_branch,
                    )
                    self.assertEqual(
                        proc.returncode,
                        0,
                        msg=f"hook failed ({push_kind}): stderr={proc.stderr!r}",
                    )
                    self.assertIn("path-ruff:python check .", invocations)
                    self.assertIn("path-pytest:python -v", invocations)
                    self.assertLess(
                        invocations.index("path-ruff:python check ."),
                        invocations.index("path-pytest:python -v"),
                    )
                    self.assertIn("go:terraform-provider-unbak vet ./...", invocations)
                    self.assertIn("go:terraform-provider-unbak test -count=1 ./...", invocations)
                    self.assertLess(
                        invocations.index("go:terraform-provider-unbak vet ./..."),
                        invocations.index("go:terraform-provider-unbak test -count=1 ./..."),
                    )

    def test_pre_push_skips_python_terraform_and_fuzz_on_unrelated_paths(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            base_oid, log_path, _, env = self._init_temp_repo(root)

            unrelated_paths = (
                ("docs/unrelated.md", "# unrelated\n"),
                ("crates/unbak-cli/src/main.rs", "fn main() {}\n"),
            )
            for rel_path, content in unrelated_paths:
                with self.subTest(path=rel_path):
                    proc, invocations = self._run_pre_push_for_committed_path(
                        root,
                        base_oid,
                        log_path,
                        env,
                        rel_path,
                        content=content,
                        new_branch=False,
                    )
                    self.assertEqual(proc.returncode, 0, msg=f"stderr={proc.stderr!r}")
                    self.assertNotIn(FUZZ_CLIPPY_CMD, invocations)
                    self.assertNotIn(CARGO_FUZZ_DENY_CMD, invocations)
                    self.assertFalse(
                        any(
                            "ruff" in inv
                            or "pytest" in inv
                            or inv.startswith("go:")
                            or inv.startswith("gofmt")
                            for inv in invocations
                        ),
                        msg=f"unexpected Python/Go invocation for {rel_path}: {invocations}",
                    )

    def test_pre_push_missing_tools_fail_with_setup_hints(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            base_oid, log_path, _, env = self._init_temp_repo(
                root,
                omit_tools={"ruff", "pytest", "go"},
            )

            proc, _ = self._run_pre_push_for_committed_path(
                root,
                base_oid,
                log_path,
                env,
                "python/unbak-sdk/src/unbak/client.py",
                content="x = 1\n",
                new_branch=False,
            )
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("python/README.md", proc.stderr)
            self.assertIn("docs/ci.md", proc.stderr)

            proc, _ = self._run_pre_push_for_committed_path(
                root,
                base_oid,
                log_path,
                env,
                "terraform-provider-unbak/main.go",
                content="package main\n",
                new_branch=False,
            )
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("docs/ci.md", proc.stderr)

        # Verify missing gofmt fails loudly even when go is available.
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            base_oid, log_path, _, env = self._init_temp_repo(
                root,
                omit_tools={"gofmt"},
            )

            proc, invocations = self._run_pre_push_for_committed_path(
                root,
                base_oid,
                log_path,
                env,
                "terraform-provider-unbak/main.go",
                content="package main\n",
                new_branch=False,
            )
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("gofmt", proc.stderr)
            self.assertIn("docs/ci.md", proc.stderr)
            self.assertNotIn("go:terraform-provider-unbak vet ./...", invocations)

    def test_pre_commit_runs_ruff_for_python_and_gofmt_for_terraform_go(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            base_oid, log_path, _, env = self._init_temp_repo(root)

            # Python staged file runs ruff format --check . then ruff check . via PATH fallback.
            proc, invocations = self._run_pre_commit_for_staged_path(
                root,
                base_oid,
                log_path,
                env,
                "python/unbak-sdk/src/unbak/client.py",
                content="x = 1\n",
            )
            self.assertEqual(proc.returncode, 0, msg=f"stderr={proc.stderr!r}")
            self.assertIn("path-ruff:python format --check .", invocations)
            self.assertIn("path-ruff:python check .", invocations)
            self.assertLess(
                invocations.index("path-ruff:python format --check ."),
                invocations.index("path-ruff:python check ."),
            )
            self.assertFalse(any(inv.startswith("gofmt") for inv in invocations))

            # Python staged file prefers .venv-python-sdk/bin/ruff.
            self._install_venv_python_stubs(root, log_path)
            proc, invocations = self._run_pre_commit_for_staged_path(
                root,
                base_oid,
                log_path,
                env,
                "python/unbak-sdk/src/unbak/client.py",
                content="x = 2\n",
            )
            self.assertEqual(proc.returncode, 0, msg=f"stderr={proc.stderr!r}")
            self.assertIn("venv-ruff:python format --check .", invocations)
            self.assertIn("venv-ruff:python check .", invocations)
            self.assertLess(
                invocations.index("venv-ruff:python format --check ."),
                invocations.index("venv-ruff:python check ."),
            )

            # Python ruff format failure aborts before ruff check with fix hint.
            failing_format_env = env.copy()
            failing_format_env["STUB_FAIL_RUFF_SUBCOMMAND"] = "format"
            proc, invocations = self._run_pre_commit_for_staged_path(
                root,
                base_oid,
                log_path,
                failing_format_env,
                "python/unbak-sdk/src/unbak/client.py",
                content="x=3\n",
            )
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("venv-ruff:python format --check .", invocations)
            self.assertNotIn("venv-ruff:python check .", invocations)
            self.assertIn("ruff format .", proc.stderr)

            # Python ruff check failure exits non-zero after ruff format succeeds.
            failing_check_env = env.copy()
            failing_check_env["STUB_FAIL_RUFF_SUBCOMMAND"] = "check"
            proc, invocations = self._run_pre_commit_for_staged_path(
                root,
                base_oid,
                log_path,
                failing_check_env,
                "python/unbak-sdk/src/unbak/client.py",
                content="x = 4\n",
            )
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("venv-ruff:python format --check .", invocations)
            self.assertIn("venv-ruff:python check .", invocations)

            # Terraform Go staged file runs gofmt -l and succeeds when formatted.
            go_rel = "terraform-provider-unbak/internal/provider/provider.go"
            proc, invocations = self._run_pre_commit_for_staged_path(
                root,
                base_oid,
                log_path,
                env,
                go_rel,
                content="package provider\n",
            )
            self.assertEqual(proc.returncode, 0, msg=f"stderr={proc.stderr!r}")
            self.assertIn(f"gofmt -l {go_rel}", invocations)
            self.assertFalse(any("ruff" in inv for inv in invocations))

            # Terraform Go staged file fails when gofmt -l reports unformatted file.
            unformatted_env = env.copy()
            unformatted_env["STUB_GOFMT_OUTPUT"] = go_rel
            proc, invocations = self._run_pre_commit_for_staged_path(
                root,
                base_oid,
                log_path,
                unformatted_env,
                go_rel,
                content="package provider\n",
            )
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn(f"gofmt -l {go_rel}", invocations)
            self.assertIn("gofmt -w", proc.stderr)

            # Non-Go file under terraform-provider-unbak skips gofmt.
            proc, invocations = self._run_pre_commit_for_staged_path(
                root,
                base_oid,
                log_path,
                env,
                "terraform-provider-unbak/README.md",
                content="# provider\n",
            )
            self.assertEqual(proc.returncode, 0, msg=f"stderr={proc.stderr!r}")
            self.assertFalse(any(inv.startswith("gofmt") for inv in invocations))

            # Unrelated staged path skips both ruff and gofmt.
            proc, invocations = self._run_pre_commit_for_staged_path(
                root,
                base_oid,
                log_path,
                env,
                "crates/unbak-cli/src/main.rs",
                content="fn main() {}\n",
            )
            self.assertEqual(proc.returncode, 0, msg=f"stderr={proc.stderr!r}")
            self.assertFalse(any("ruff" in inv or inv.startswith("gofmt") for inv in invocations))

    def test_pre_commit_missing_tools_fail_with_setup_hints(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            base_oid, log_path, _, env = self._init_temp_repo(
                root,
                omit_tools={"ruff", "gofmt"},
            )

            proc, _ = self._run_pre_commit_for_staged_path(
                root,
                base_oid,
                log_path,
                env,
                "python/unbak-sdk/src/unbak/client.py",
                content="x = 1\n",
            )
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("ruff", proc.stderr)
            self.assertIn("python/README.md", proc.stderr)

            proc, _ = self._run_pre_commit_for_staged_path(
                root,
                base_oid,
                log_path,
                env,
                "terraform-provider-unbak/main.go",
                content="package main\n",
            )
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("gofmt", proc.stderr)
            self.assertIn("docs/ci.md", proc.stderr)


if __name__ == "__main__":
    unittest.main()
