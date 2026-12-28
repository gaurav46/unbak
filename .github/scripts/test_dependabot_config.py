#!/usr/bin/env python3
"""Unit tests for .github/dependabot.yml GitHub Actions coverage constraints."""

from __future__ import annotations

import copy
import fnmatch
import os
import stat
import subprocess
import tempfile
import unittest
from pathlib import Path
from typing import Any

import yaml

REPO_ROOT = Path(__file__).resolve().parents[2]
DEPENDABOT_CONFIG = REPO_ROOT / ".github" / "dependabot.yml"
PRE_PUSH_HOOK = REPO_ROOT / ".githooks" / "pre-push"
ACTION_MANIFEST_NAMES = frozenset({"action.yml", "action.yaml"})


def _normalize_dir(value: str) -> str:
    stripped = value.strip()
    if not stripped:
        return ""
    if not stripped.startswith("/"):
        stripped = f"/{stripped}"
    normalized = stripped.rstrip("/")
    return normalized or "/"


def _path_segments(normalized_path: str) -> tuple[str, ...]:
    if normalized_path == "/":
        return ()
    return tuple(segment for segment in normalized_path.strip("/").split("/") if segment)


def _match_segments(path_parts: tuple[str, ...], pattern_parts: tuple[str, ...]) -> bool:
    if not pattern_parts:
        return not path_parts
    head = pattern_parts[0]
    tail = pattern_parts[1:]
    if head == "**":
        return _match_segments(path_parts, tail) or (
            bool(path_parts) and _match_segments(path_parts[1:], pattern_parts)
        )
    if not path_parts:
        return False
    if not fnmatch.fnmatchcase(path_parts[0], head):
        return False
    return _match_segments(path_parts[1:], tail)


def matches_dependabot_pattern(target_dir: str, pattern: str) -> bool:
    """Return True if a Dependabot directory glob pattern covers target_dir."""
    norm_target = _normalize_dir(target_dir)
    norm_pattern = _normalize_dir(pattern)
    if not norm_target or not norm_pattern:
        return False
    return _match_segments(_path_segments(norm_target), _path_segments(norm_pattern))


def discover_composite_action_dirs(repo_root: Path = REPO_ROOT) -> list[str]:
    """Return sorted Dependabot-style directory paths for all .github/actions/**/action.{yml,yaml}."""
    actions_root = repo_root / ".github" / "actions"
    if not actions_root.is_dir():
        return []
    dirs: set[str] = set()
    for candidate in actions_root.rglob("*"):
        if candidate.is_file() and candidate.name in ACTION_MANIFEST_NAMES:
            rel_parent = candidate.parent.relative_to(repo_root).as_posix()
            dirs.add(_normalize_dir(f"/{rel_parent}"))
    return sorted(dirs)


def validate_dependabot_config(data: Any, action_dirs: list[str]) -> list[str]:
    """Validate that dependabot.yml covers root workflows and every composite action."""
    errors: list[str] = []
    if not isinstance(data, dict):
        return ["dependabot.yml root must be a YAML mapping"]

    updates = data.get("updates")
    if not isinstance(updates, list) or not updates:
        return ["dependabot.yml must define a non-empty 'updates' list"]

    ga_entries: list[tuple[int, dict[str, Any]]] = [
        (idx, entry)
        for idx, entry in enumerate(updates)
        if isinstance(entry, dict) and entry.get("package-ecosystem") == "github-actions"
    ]
    if not ga_entries:
        return ["dependabot.yml must define a 'github-actions' update entry"]

    patterns: list[str] = []
    for idx, entry in ga_entries:
        has_directory = "directory" in entry
        has_directories = "directories" in entry
        if has_directory and has_directories:
            errors.append(
                f"github-actions update entry {idx} must not define both 'directory' and 'directories'"
            )
            continue
        if not has_directory and not has_directories:
            errors.append(
                f"github-actions update entry {idx} must define either 'directory' or 'directories'"
            )
            continue

        if has_directory:
            raw_dir = entry.get("directory")
            if not isinstance(raw_dir, str) or not raw_dir.strip():
                errors.append(
                    f"github-actions update entry {idx} has invalid 'directory': {raw_dir!r}"
                )
            else:
                patterns.append(_normalize_dir(raw_dir))
        else:
            raw_dirs = entry.get("directories")
            if not isinstance(raw_dirs, list) or not raw_dirs:
                errors.append(
                    f"github-actions update entry {idx} must define a non-empty 'directories' list"
                )
            else:
                for item in raw_dirs:
                    if not isinstance(item, str) or not item.strip():
                        errors.append(
                            f"github-actions update entry {idx} contains invalid directory entry: {item!r}"
                        )
                    else:
                        patterns.append(_normalize_dir(item))

    if not any(matches_dependabot_pattern("/", pattern) for pattern in patterns):
        errors.append("github-actions updates must cover '/' for .github/workflows")

    for action_dir in action_dirs:
        if not any(matches_dependabot_pattern(action_dir, pattern) for pattern in patterns):
            errors.append(
                f"github-actions updates do not cover composite action directory '{action_dir}'"
            )

    return errors


class DependabotConfigTest(unittest.TestCase):
    def _load_dependabot_config(self) -> dict[str, Any]:
        with DEPENDABOT_CONFIG.open("r", encoding="utf-8") as handle:
            data = yaml.safe_load(handle)
        self.assertIsInstance(data, dict)
        return data

    def _find_github_actions_entry(self, data: dict[str, Any]) -> dict[str, Any]:
        for entry in data["updates"]:
            if isinstance(entry, dict) and entry.get("package-ecosystem") == "github-actions":
                return entry
        self.fail("expected a github-actions entry in dependabot.yml")

    def test_repo_dependabot_config_passes(self) -> None:
        data = self._load_dependabot_config()
        action_dirs = discover_composite_action_dirs(REPO_ROOT)
        self.assertIn("/.github/actions/stage-release-dist", action_dirs)
        self.assertIn("/.github/actions/run-fuzz-target", action_dirs)
        self.assertEqual(validate_dependabot_config(data, action_dirs), [])

    def test_missing_composite_action_coverage_rejected(self) -> None:
        mutated = copy.deepcopy(self._load_dependabot_config())
        ga_entry = self._find_github_actions_entry(mutated)
        ga_entry.pop("directories", None)
        ga_entry["directory"] = "/"
        errors = validate_dependabot_config(mutated, ["/.github/actions/stage-release-dist"])
        self.assertTrue(
            any("/.github/actions/stage-release-dist" in err for err in errors),
            msg=f"expected uncovered composite action error, got {errors}",
        )

    def test_nested_composite_action_not_covered_by_single_wildcard_rejected(self) -> None:
        data = self._load_dependabot_config()
        errors = validate_dependabot_config(
            data,
            ["/.github/actions/stage-release-dist", "/.github/actions/nested/deep"],
        )
        self.assertTrue(
            any("/.github/actions/nested/deep" in err for err in errors),
            msg=f"expected uncovered nested composite action error, got {errors}",
        )

    def test_both_directory_and_directories_rejected(self) -> None:
        mutated = copy.deepcopy(self._load_dependabot_config())
        ga_entry = self._find_github_actions_entry(mutated)
        ga_entry["directory"] = "/"
        ga_entry["directories"] = ["/", "/.github/actions/*"]
        errors = validate_dependabot_config(mutated, ["/.github/actions/stage-release-dist"])
        self.assertTrue(
            any("must not define both 'directory' and 'directories'" in err for err in errors),
            msg=f"expected dual directory/directories error, got {errors}",
        )

    def test_missing_root_directory_coverage_rejected(self) -> None:
        mutated = copy.deepcopy(self._load_dependabot_config())
        ga_entry = self._find_github_actions_entry(mutated)
        ga_entry.pop("directory", None)
        ga_entry["directories"] = ["/.github/actions/*"]
        errors = validate_dependabot_config(mutated, ["/.github/actions/stage-release-dist"])
        self.assertTrue(
            any("must cover '/'" in err for err in errors),
            msg=f"expected missing root coverage error, got {errors}",
        )

    def test_missing_github_actions_entry_rejected(self) -> None:
        mutated = copy.deepcopy(self._load_dependabot_config())
        mutated["updates"] = [
            entry
            for entry in mutated["updates"]
            if entry.get("package-ecosystem") != "github-actions"
        ]
        errors = validate_dependabot_config(mutated, ["/.github/actions/stage-release-dist"])
        self.assertTrue(
            any("must define a 'github-actions' update entry" in err for err in errors),
            msg=f"expected missing github-actions entry error, got {errors}",
        )

    def test_discover_composite_action_dirs(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / ".github" / "actions" / "alpha").mkdir(parents=True)
            (root / ".github" / "actions" / "alpha" / "action.yml").write_text(
                "name: alpha\n", encoding="utf-8"
            )
            (root / ".github" / "actions" / "beta" / "nested").mkdir(parents=True)
            (root / ".github" / "actions" / "beta" / "nested" / "action.yaml").write_text(
                "name: beta\n", encoding="utf-8"
            )
            (root / ".github" / "actions" / "ignored").mkdir(parents=True)
            (root / ".github" / "actions" / "ignored" / "README.md").write_text(
                "# ignored\n", encoding="utf-8"
            )
            self.assertEqual(
                discover_composite_action_dirs(root),
                ["/.github/actions/alpha", "/.github/actions/beta/nested"],
            )


class PrePushHookDependabotTriggerTest(unittest.TestCase):
    """Verify .githooks/pre-push runs workflow script unit tests for .github/dependabot.yml."""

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

    def test_pre_push_triggers_workflow_tests_for_dependabot_config_edits(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            base_oid, log_path, env = self._init_temp_repo(root)

            for new_branch in (False, True):
                push_kind = "new-branch" if new_branch else "update"
                with self.subTest(push=push_kind):
                    proc, invocations = self._run_hook_for_committed_path(
                        root,
                        base_oid,
                        log_path,
                        env,
                        ".github/dependabot.yml",
                        content="version: 2\nupdates: []\n",
                        new_branch=new_branch,
                    )
                    self.assertEqual(
                        proc.returncode,
                        0,
                        msg=f"hook failed ({push_kind}): stdout={proc.stdout!r} stderr={proc.stderr!r}",
                    )
                    self.assertIn(
                        "python3 -m unittest discover -s .github/scripts -p test_*.py -v",
                        invocations,
                    )

    def test_pre_push_skips_workflow_tests_for_unrelated_path(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            base_oid, log_path, env = self._init_temp_repo(root)

            for new_branch in (False, True):
                push_kind = "new-branch" if new_branch else "update"
                with self.subTest(push=push_kind):
                    proc, invocations = self._run_hook_for_committed_path(
                        root,
                        base_oid,
                        log_path,
                        env,
                        "docs/unrelated.md",
                        content="# unrelated\n",
                        new_branch=new_branch,
                    )
                    self.assertEqual(
                        proc.returncode,
                        0,
                        msg=f"hook failed ({push_kind}): stdout={proc.stdout!r} stderr={proc.stderr!r}",
                    )
                    self.assertNotIn(
                        "python3 -m unittest discover -s .github/scripts -p test_*.py -v",
                        invocations,
                    )


if __name__ == "__main__":
    unittest.main()
