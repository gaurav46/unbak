#!/usr/bin/env python3
"""Unit tests for .github/scripts/check_workflow_pins.py."""

from __future__ import annotations

import os
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[1]
SCRIPT_PATH = SCRIPT_DIR / "check_workflow_pins.py"
PRE_PUSH_HOOK = REPO_ROOT / ".githooks" / "pre-push"
STAGE_RELEASE_ACTION = REPO_ROOT / ".github" / "actions" / "stage-release-dist" / "action.yml"
RUN_FUZZ_ACTION = REPO_ROOT / ".github" / "actions" / "run-fuzz-target" / "action.yml"
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import check_workflow_pins  # noqa: E402

VALID_SHA = "3d3c42e5aac5ba805825da76410c181273ba90b1"
VALID_DIGEST = "0" * 64


class CheckWorkflowPinsTest(unittest.TestCase):
    def test_repo_workflows_pass(self) -> None:
        proc = subprocess.run(
            [sys.executable, str(SCRIPT_PATH)],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, msg=f"stderr: {proc.stderr}")
        self.assertIn("Workflow pin check passed", proc.stdout)

    def test_unpinned_tag_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            wf = Path(tmpdir) / "unpinned.yml"
            wf.write_text(
                "name: Unpinned\n"
                "on: pull_request\n"
                "jobs:\n"
                "  build:\n"
                "    runs-on: ubuntu-latest\n"
                "    timeout-minutes: 5\n"
                "    steps:\n"
                "      - uses: actions/checkout@v7\n",
                encoding="utf-8",
            )
            proc = subprocess.run(
                [sys.executable, str(SCRIPT_PATH), str(tmpdir)],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("not pinned to a 40-character lowercase hex commit SHA", proc.stderr)

    def test_short_or_uppercase_sha_fails(self) -> None:
        bad_refs = [
            ("short_sha", "actions/checkout@3d3c42e5aac5"),
            ("uppercase_sha", f"actions/checkout@{VALID_SHA.upper()}"),
            ("missing_at", "actions/checkout"),
            ("branch", "actions/checkout@main"),
        ]
        for name, ref in bad_refs:
            with self.subTest(case=name), tempfile.TemporaryDirectory() as tmpdir:
                wf = Path(tmpdir) / f"{name}.yml"
                wf.write_text(
                    f"name: Bad {name}\n"
                    "on: pull_request\n"
                    "jobs:\n"
                    "  build:\n"
                    "    runs-on: ubuntu-latest\n"
                    "    timeout-minutes: 5\n"
                    "    steps:\n"
                    f"      - uses: {ref} # v7\n",
                    encoding="utf-8",
                )
                _, errors = check_workflow_pins.check_workflow_file(wf)
                self.assertTrue(errors, msg=f"expected error for {name}={ref}")

    def test_missing_version_comment_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            wf = Path(tmpdir) / "no-comment.yml"
            wf.write_text(
                "name: NoComment\n"
                "on: pull_request\n"
                "jobs:\n"
                "  build:\n"
                "    runs-on: ubuntu-latest\n"
                "    timeout-minutes: 5\n"
                "    steps:\n"
                f"      - uses: actions/checkout@{VALID_SHA}\n",
                encoding="utf-8",
            )
            _, errors = check_workflow_pins.check_workflow_file(wf)
            self.assertTrue(any("missing a trailing version comment" in e for e in errors))

    def test_valid_pinned_subpath_and_local_actions_pass(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            wf = Path(tmpdir) / "valid.yml"
            wf.write_text(
                "name: Valid\n"
                "on: pull_request\n"
                "jobs:\n"
                "  build:\n"
                "    runs-on: ubuntu-latest\n"
                "    timeout-minutes: 5\n"
                "    steps:\n"
                f"      - uses: actions/checkout@{VALID_SHA} # v7.0.1\n"
                f"      - uses: github/codeql-action/init@{VALID_SHA} # v4.39.6\n"
                "      - uses: ./local/action\n",
                encoding="utf-8",
            )
            file_count, uses_count, errors = check_workflow_pins.check_paths([Path(tmpdir)])
            self.assertEqual(file_count, 1)
            self.assertEqual(uses_count, 3)
            self.assertEqual(errors, [])

    def test_reusable_workflow_unpinned_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            wf = Path(tmpdir) / "reusable.yml"
            wf.write_text(
                "name: Reusable\n"
                "on: pull_request\n"
                "jobs:\n"
                "  call:\n"
                "    uses: org/repo/.github/workflows/ci.yml@v1\n",
                encoding="utf-8",
            )
            _, errors = check_workflow_pins.check_workflow_file(wf)
            self.assertTrue(
                any("not pinned to a 40-character lowercase hex commit SHA" in e for e in errors)
            )

    def test_invalid_yaml_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            wf = Path(tmpdir) / "broken.yml"
            wf.write_text("name: Broken\njobs:\n  build: [unclosed\n", encoding="utf-8")
            _, errors = check_workflow_pins.check_workflow_file(wf)
            self.assertTrue(any("failed to parse YAML" in e for e in errors))

    def test_composite_action_valid_pins_pass(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            action_dir = Path(tmpdir) / "my-action"
            action_dir.mkdir()
            action_file = action_dir / "action.yml"
            action_file.write_text(
                "name: Demo\n"
                "description: Demo composite action\n"
                "runs:\n"
                "  using: composite\n"
                "  steps:\n"
                f"    - uses: actions/checkout@{VALID_SHA} # v7.0.1\n"
                "    - uses: ./nested/local\n"
                "    - shell: bash\n"
                "      run: echo ok\n",
                encoding="utf-8",
            )
            file_count, uses_count, errors = check_workflow_pins.check_paths([Path(tmpdir)])
            self.assertEqual(file_count, 1)
            self.assertEqual(uses_count, 2)
            self.assertEqual(errors, [])

    def test_composite_action_unpinned_tag_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            action_dir = Path(tmpdir) / "bad-action"
            action_dir.mkdir()
            action_file = action_dir / "action.yml"
            action_file.write_text(
                "name: BadAction\n"
                "runs:\n"
                "  using: composite\n"
                "  steps:\n"
                "    - uses: actions/checkout@v7\n",
                encoding="utf-8",
            )
            file_count, _, errors = check_workflow_pins.check_paths([Path(tmpdir)])
            self.assertEqual(file_count, 1)
            self.assertTrue(
                any("not pinned to a 40-character lowercase hex commit SHA" in e for e in errors),
                msg=f"unexpected errors: {errors}",
            )

    def test_composite_action_missing_version_comment_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            action_dir = Path(tmpdir) / "no-comment"
            action_dir.mkdir()
            action_file = action_dir / "action.yaml"
            action_file.write_text(
                "name: NoCommentAction\n"
                "runs:\n"
                "  using: composite\n"
                "  steps:\n"
                f"    - uses: actions/checkout@{VALID_SHA}\n",
                encoding="utf-8",
            )
            file_count, _, errors = check_workflow_pins.check_paths([Path(tmpdir)])
            self.assertEqual(file_count, 1)
            self.assertTrue(
                any("missing a trailing version comment" in e for e in errors),
                msg=f"unexpected errors: {errors}",
            )

    def test_default_discovery_includes_repo_composite_actions(self) -> None:
        targets = check_workflow_pins.default_targets()
        self.assertIn(check_workflow_pins.DEFAULT_WORKFLOWS_DIR, targets)
        self.assertIn(check_workflow_pins.DEFAULT_ACTIONS_DIR, targets)

        files, errors = check_workflow_pins.collect_workflow_files(targets)
        self.assertEqual(errors, [])
        self.assertIn(STAGE_RELEASE_ACTION, files)
        self.assertIn(RUN_FUZZ_ACTION, files)

        wf_count, wf_uses, wf_errors = check_workflow_pins.check_paths(
            [check_workflow_pins.DEFAULT_WORKFLOWS_DIR]
        )
        self.assertEqual(wf_errors, [])
        stage_uses, stage_errors = check_workflow_pins.check_workflow_file(STAGE_RELEASE_ACTION)
        self.assertEqual(stage_errors, [])
        self.assertEqual(stage_uses, 3)

        fuzz_uses, fuzz_errors = check_workflow_pins.check_workflow_file(RUN_FUZZ_ACTION)
        self.assertEqual(fuzz_errors, [])
        self.assertEqual(fuzz_uses, 4)

        total_files, total_uses, total_errors = check_workflow_pins.check_paths(targets)
        self.assertEqual(total_errors, [])
        self.assertGreaterEqual(total_files, wf_count + 2)
        self.assertGreaterEqual(total_uses, wf_uses + 7)

    def test_direct_cli_invocation_on_repo_composite_action(self) -> None:
        for action_path, expected_uses in (
            (STAGE_RELEASE_ACTION, 3),
            (RUN_FUZZ_ACTION, 4),
        ):
            with self.subTest(action=action_path.parent.name):
                proc = subprocess.run(
                    [sys.executable, str(SCRIPT_PATH), str(action_path)],
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(proc.returncode, 0, msg=f"stderr: {proc.stderr}")
                self.assertIn("Workflow pin check passed", proc.stdout)
                self.assertIn(f"{expected_uses} action reference(s) verified", proc.stdout)

    def test_collect_actions_dir_recursively_discovers_yml_and_yaml(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            actions_dir = Path(tmpdir) / ".github" / "actions"
            a1 = actions_dir / "one" / "action.yml"
            a2 = actions_dir / "nested" / "two" / "action.yaml"
            ignored = actions_dir / "one" / "fixture.yml"
            for path in (a1, a2, ignored):
                path.parent.mkdir(parents=True, exist_ok=True)
            action_body = (
                "name: Composite\n"
                "runs:\n"
                "  using: composite\n"
                "  steps:\n"
                f"    - uses: actions/checkout@{VALID_SHA} # v7.0.1\n"
            )
            a1.write_text(action_body, encoding="utf-8")
            a2.write_text(action_body, encoding="utf-8")
            ignored.write_text("not_an_action: true\n", encoding="utf-8")

            files, errors = check_workflow_pins.collect_workflow_files([actions_dir])
            self.assertEqual(errors, [])
            self.assertEqual(files, sorted([a1, a2]))

            file_count, uses_count, check_errors = check_workflow_pins.check_paths([actions_dir])
            self.assertEqual(file_count, 2)
            self.assertEqual(uses_count, 2)
            self.assertEqual(check_errors, [])

    def test_empty_actions_dir_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            actions_dir = Path(tmpdir) / ".github" / "actions"
            actions_dir.mkdir(parents=True, exist_ok=True)
            _, errors = check_workflow_pins.collect_workflow_files([actions_dir])
            self.assertTrue(any("no action.yml or action.yaml files found" in e for e in errors))

    def test_composite_action_valid_pinned_local_and_docker_steps_pass(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            action = Path(tmpdir) / "action.yml"
            action.write_text(
                "name: Valid Composite\n"
                "runs:\n"
                "  using: composite\n"
                "  steps:\n"
                "    - name: Checkout\n"
                f"      uses: actions/checkout@{VALID_SHA} # v7.0.1\n"
                f"    - uses: github/codeql-action/init@{VALID_SHA} # v4.39.6\n"
                "    - uses: ./local-helper\n"
                f"    - uses: docker://alpine@sha256:{VALID_DIGEST}\n"
                "    - name: Run shell\n"
                "      shell: bash\n"
                "      run: echo ok\n",
                encoding="utf-8",
            )
            uses_count, errors = check_workflow_pins.check_workflow_file(action)
            self.assertEqual(uses_count, 4)
            self.assertEqual(errors, [])

    def test_composite_action_unpinned_tag_branch_or_bad_sha_fails(self) -> None:
        bad_refs = [
            ("tag", "actions/download-artifact@v8"),
            ("branch", "actions/download-artifact@main"),
            ("short_sha", "actions/download-artifact@9000827ccba6"),
            ("uppercase_sha", f"actions/download-artifact@{VALID_SHA.upper()}"),
            ("missing_at", "actions/download-artifact"),
            ("unpinned_docker", "docker://alpine:3.21"),
        ]
        for name, ref in bad_refs:
            with self.subTest(case=name), tempfile.TemporaryDirectory() as tmpdir:
                action = Path(tmpdir) / "action.yml"
                action.write_text(
                    "name: Bad Composite\n"
                    "runs:\n"
                    "  using: composite\n"
                    "  steps:\n"
                    "    - name: Step\n"
                    f"      uses: {ref} # v8\n",
                    encoding="utf-8",
                )
                proc = subprocess.run(
                    [sys.executable, str(SCRIPT_PATH), str(action)],
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(proc.returncode, 1)
                self.assertIn(str(action), proc.stderr)

    def test_composite_action_missing_version_comment_cli_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            action = Path(tmpdir) / "action.yml"
            action.write_text(
                "name: No Comment Composite\n"
                "runs:\n"
                "  using: composite\n"
                "  steps:\n"
                "    - name: Download\n"
                f"      uses: actions/download-artifact@{VALID_SHA}\n",
                encoding="utf-8",
            )
            proc = subprocess.run(
                [sys.executable, str(SCRIPT_PATH), str(action)],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 1)
            self.assertIn(str(action), proc.stderr)
            self.assertIn("missing a trailing version comment", proc.stderr)

    def test_non_composite_local_actions_pass_and_unpinned_docker_image_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            node_action = Path(tmpdir) / "node-action.yml"
            node_action.write_text(
                "name: Node Action\n"
                "runs:\n"
                "  using: node20\n"
                "  main: dist/index.js\n",
                encoding="utf-8",
            )
            uses_count, errors = check_workflow_pins.check_workflow_file(node_action)
            self.assertEqual(uses_count, 0)
            self.assertEqual(errors, [])

            dockerfile_action = Path(tmpdir) / "dockerfile-action.yml"
            dockerfile_action.write_text(
                "name: Local Docker Action\n"
                "runs:\n"
                "  using: docker\n"
                "  image: Dockerfile\n",
                encoding="utf-8",
            )
            uses_count, errors = check_workflow_pins.check_workflow_file(dockerfile_action)
            self.assertEqual(uses_count, 0)
            self.assertEqual(errors, [])

            pinned_docker_action = Path(tmpdir) / "pinned-docker-action.yml"
            pinned_docker_action.write_text(
                "name: Pinned Docker Action\n"
                "runs:\n"
                "  using: docker\n"
                f"  image: docker://alpine@sha256:{VALID_DIGEST}\n",
                encoding="utf-8",
            )
            uses_count, errors = check_workflow_pins.check_workflow_file(pinned_docker_action)
            self.assertEqual(uses_count, 1)
            self.assertEqual(errors, [])

            unpinned_docker_action = Path(tmpdir) / "unpinned-docker-action.yml"
            unpinned_docker_action.write_text(
                "name: Unpinned Docker Action\n"
                "runs:\n"
                "  using: docker\n"
                "  image: docker://alpine:3.21\n",
                encoding="utf-8",
            )
            uses_count, errors = check_workflow_pins.check_workflow_file(unpinned_docker_action)
            self.assertEqual(uses_count, 1)
            self.assertTrue(
                any("must be pinned to a @sha256:<64-hex> digest" in e for e in errors)
            )

    def test_malformed_action_and_root_definitions_fail(self) -> None:
        cases = [
            (
                "neither_jobs_nor_runs",
                "name: Empty\ndescription: Missing both\n",
                "must define a non-empty 'jobs' mapping or an action 'runs' mapping",
            ),
            (
                "both_jobs_and_runs",
                "name: Both\njobs:\n  a:\n    runs-on: ubuntu-latest\nruns:\n  using: node20\n",
                "cannot define both 'jobs' and 'runs'",
            ),
            (
                "non_mapping_runs",
                "name: Bad Runs\nruns: composite\n",
                "action 'runs' must be a YAML mapping",
            ),
            (
                "missing_runs_using",
                "name: Missing Using\nruns:\n  steps: []\n",
                "action 'runs.using' must be a non-empty string",
            ),
            (
                "non_list_runs_steps",
                "name: Bad Steps\nruns:\n  using: composite\n  steps: not-a-list\n",
                "composite action 'runs.steps' must be a YAML list",
            ),
            (
                "non_mapping_step",
                "name: Bad Step Item\nruns:\n  using: composite\n  steps:\n    - just-a-string\n",
                "composite action step 1 must be a YAML mapping",
            ),
            (
                "non_string_step_uses",
                "name: Non-String Uses\nruns:\n  using: composite\n  steps:\n    - uses: 123\n",
                "composite action step 1 has non-string 'uses'",
            ),
            (
                "docker_missing_image",
                "name: Docker Missing Image\nruns:\n  using: docker\n",
                "docker action 'runs.image' must be a non-empty string",
            ),
        ]
        for name, content, expected_msg in cases:
            with self.subTest(case=name), tempfile.TemporaryDirectory() as tmpdir:
                action = Path(tmpdir) / f"{name}.yml"
                action.write_text(content, encoding="utf-8")
                _, errors = check_workflow_pins.check_workflow_file(action)
                self.assertTrue(
                    any(expected_msg in e for e in errors),
                    msg=f"case {name}: expected {expected_msg!r} in {errors!r}",
                )


class PrePushHookActionsTriggerTest(unittest.TestCase):
    """Verify .githooks/pre-push runs workflow policy checks and tests for actions and git hooks."""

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

    EXPECTED_WORKFLOW_INVOCATIONS = (
        "python3 .github/scripts/check_workflow_timeouts.py",
        "python3 .github/scripts/check_workflow_pins.py",
        "python3 .github/scripts/check_container_pins.py",
        "python3 -m unittest discover -s .github/scripts -p test_*.py -v",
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

    def test_pre_push_triggers_workflow_checks_for_composite_action_edits(self) -> None:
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
                        ".github/actions/stage-release-dist/action.yml",
                        content="name: Stage\n",
                        new_branch=new_branch,
                    )
                    self.assertEqual(
                        proc.returncode,
                        0,
                        msg=f"hook failed ({push_kind}): stdout={proc.stdout!r} stderr={proc.stderr!r}",
                    )
                    for expected in self.EXPECTED_WORKFLOW_INVOCATIONS:
                        self.assertIn(expected, invocations)

    def test_pre_push_triggers_workflow_checks_for_githooks_edits(self) -> None:
        hook_paths = (
            (".githooks/pre-push", "#!/usr/bin/env bash\nexit 0\n"),
            (".githooks/pre-commit", "#!/usr/bin/env bash\nexit 0\n"),
        )
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            base_oid, log_path, env = self._init_temp_repo(root)

            for rel_path, content in hook_paths:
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
                        for expected in self.EXPECTED_WORKFLOW_INVOCATIONS:
                            self.assertIn(
                                expected,
                                invocations,
                                msg=f"expected {expected!r} for {rel_path} ({push_kind}), "
                                f"got {invocations}",
                            )

    def test_pre_push_skips_workflow_checks_for_unrelated_paths(self) -> None:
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
                    for unexpected in self.EXPECTED_WORKFLOW_INVOCATIONS:
                        self.assertNotIn(
                            unexpected,
                            invocations,
                            msg=f"did not expect {unexpected!r} for docs/unrelated.md ({push_kind}), "
                            f"got {invocations}",
                        )


if __name__ == "__main__":
    unittest.main()
