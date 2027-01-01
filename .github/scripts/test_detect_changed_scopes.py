#!/usr/bin/env python3
"""Unit tests for .github/scripts/detect_changed_scopes.py and CI/CodeQL workflow wiring."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import tomllib
import unittest
from pathlib import Path
from unittest import mock

import yaml

SCRIPT_DIR = Path(__file__).resolve().parent
SCRIPT_PATH = SCRIPT_DIR / "detect_changed_scopes.py"
REPO_ROOT = SCRIPT_DIR.parents[1]
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import check_doc_sync  # noqa: E402
import detect_changed_scopes  # noqa: E402


ALL_PRESENT: dict[str, bool] = {name: True for name in detect_changed_scopes.SCOPE_NAMES}


class ClassifyPathsTest(unittest.TestCase):
    def test_ui_only_pr_enables_only_ui(self) -> None:
        scopes, is_fallback, fallback_path = detect_changed_scopes.classify_paths(
            ["ui/src/components/Button.tsx", "ui/e2e/smoke.spec.ts"],
            ALL_PRESENT,
        )
        self.assertFalse(is_fallback)
        self.assertIsNone(fallback_path)
        self.assertEqual(
            {k for k, v in scopes.items() if v},
            {"ui"},
        )

    def test_ui_manifest_change_enables_ui_docs_and_workflows(self) -> None:
        scopes, is_fallback, _ = detect_changed_scopes.classify_paths(
            ["ui/package.json", "ui/package-lock.json"],
            ALL_PRESENT,
        )
        self.assertFalse(is_fallback)
        self.assertEqual(
            {k for k, v in scopes.items() if v},
            {"ui", "docs", "workflows"},
        )

    def test_rust_only_pr_skips_ui_fuzz_docs_and_actions(self) -> None:
        scopes, is_fallback, _ = detect_changed_scopes.classify_paths(
            ["crates/unbak-cli/src/main.rs"],
            ALL_PRESENT,
        )
        self.assertFalse(is_fallback)
        self.assertEqual(
            {k for k, v in scopes.items() if v},
            {"rust", "containers"},
        )

    def test_rust_fuzz_dependency_crates_enable_rust_fuzz_and_containers(self) -> None:
        for path in (
            "crates/source-mssql-bak/src/lib.rs",
            "crates/source-postgres/src/lib.rs",
            "crates/unbak-core/src/lib.rs",
            "crates/unbak-policy/src/lib.rs",
            "crates/unbak-types/src/lib.rs",
        ):
            with self.subTest(path=path):
                scopes, is_fallback, _ = detect_changed_scopes.classify_paths(
                    [path],
                    ALL_PRESENT,
                )
                self.assertFalse(is_fallback)
                self.assertEqual(
                    {k for k, v in scopes.items() if v},
                    {"rust", "fuzz", "containers"},
                )

    def test_fuzz_prefixes_cover_full_transitive_local_crate_closure(self) -> None:
        workspace_toml = tomllib.loads((REPO_ROOT / "Cargo.toml").read_text(encoding="utf-8"))
        workspace_deps = workspace_toml.get("workspace", {}).get("dependencies", {})
        local_crate_paths: dict[str, Path] = {}
        for name, spec in workspace_deps.items():
            if isinstance(spec, dict) and isinstance(spec.get("path"), str):
                candidate = (REPO_ROOT / spec["path"]).resolve()
                if candidate.is_dir():
                    local_crate_paths[name] = candidate

        fuzz_toml = tomllib.loads((REPO_ROOT / "fuzz" / "Cargo.toml").read_text(encoding="utf-8"))
        queue: list[Path] = []
        visited: set[Path] = set()
        for spec in fuzz_toml.get("dependencies", {}).values():
            if isinstance(spec, dict) and isinstance(spec.get("path"), str):
                dep_dir = (REPO_ROOT / "fuzz" / spec["path"]).resolve()
                if dep_dir.is_dir():
                    queue.append(dep_dir)

        while queue:
            crate_dir = queue.pop()
            if crate_dir in visited:
                continue
            visited.add(crate_dir)
            manifest = tomllib.loads((crate_dir / "Cargo.toml").read_text(encoding="utf-8"))
            for dep_name, spec in manifest.get("dependencies", {}).items():
                if isinstance(spec, dict) and isinstance(spec.get("path"), str):
                    dep_dir = (crate_dir / spec["path"]).resolve()
                    if dep_dir.is_dir():
                        queue.append(dep_dir)
                elif dep_name in local_crate_paths:
                    queue.append(local_crate_paths[dep_name])

        expected_prefixes = {
            f"{crate_dir.relative_to(REPO_ROOT).as_posix()}/" for crate_dir in visited
        }
        self.assertIn("crates/unbak-policy/", expected_prefixes)
        self.assertTrue(
            expected_prefixes.issubset(set(detect_changed_scopes._RUST_AND_FUZZ_PREFIXES)),
            msg=(
                f"_RUST_AND_FUZZ_PREFIXES is missing transitive fuzz deps: "
                f"{sorted(expected_prefixes - set(detect_changed_scopes._RUST_AND_FUZZ_PREFIXES))}"
            ),
        )

    def test_server_main_enables_rust_containers_helm_and_docs(self) -> None:
        scopes, is_fallback, _ = detect_changed_scopes.classify_paths(
            ["crates/unbak-server/src/main.rs"],
            ALL_PRESENT,
        )
        self.assertFalse(is_fallback)
        self.assertEqual(
            {k for k, v in scopes.items() if v},
            {"rust", "containers", "helm", "docs"},
        )

    def test_doc_sync_non_markdown_watched_inputs_enable_docs(self) -> None:
        watched_inputs = (
            ".github/CODEOWNERS",
            "ui/src/App.tsx",
            "ui/src/AuthenticatedWorkspace.tsx",
            "ui/src/screens/SecurityAuditScreen.tsx",
            "ui/vite.config.ts",
            "ui/package.json",
            "Cargo.toml",
            "crates/unbak-server/Cargo.toml",
            "crates/unbak-core/src/classification.rs",
            "crates/unbak-server/src/api.rs",
            "crates/unbak-server/src/models.rs",
            "crates/unbak-server/src/events.rs",
            "crates/unbak-server/src/store.rs",
            "crates/unbak-server/src/store_memory.rs",
            "crates/unbak-worker/src/main.rs",
            "deploy/docker-compose.yml",
            "deploy/helm/unbak/values.yaml",
            "deploy/helm/unbak/templates/NOTES.txt",
            "rust-toolchain.toml",
            "docs/api/openapi.json",
        )
        for path in watched_inputs:
            with self.subTest(path=path):
                scopes, is_fallback, _ = detect_changed_scopes.classify_paths([path], ALL_PRESENT)
                self.assertFalse(is_fallback)
                self.assertTrue(scopes["docs"], msg=f"expected docs=True for {path}")

    def test_docs_scope_covers_every_input_discovered_by_check_doc_sync(self) -> None:
        read_paths: set[str] = set()
        orig_read_text = Path.read_text

        def traced_read_text(path_obj: Path, *args: object, **kwargs: object) -> str:
            try:
                rel = path_obj.resolve().relative_to(REPO_ROOT).as_posix()
                read_paths.add(rel)
            except ValueError:
                pass
            return orig_read_text(path_obj, *args, **kwargs)

        with mock.patch.object(Path, "read_text", traced_read_text):
            _, errors = check_doc_sync.check_repo(REPO_ROOT)

        self.assertEqual(errors, [])
        self.assertGreater(len(read_paths), 0)
        for rel_path in sorted(read_paths):
            with self.subTest(path=rel_path):
                scopes, _, _ = detect_changed_scopes.classify_paths([rel_path], ALL_PRESENT)
                self.assertTrue(
                    scopes["docs"],
                    msg=f"check_doc_sync.py reads {rel_path}, but classify_paths did not enable docs",
                )

    def test_fuzz_only_pr_enables_only_fuzz(self) -> None:
        scopes, is_fallback, _ = detect_changed_scopes.classify_paths(
            ["fuzz/fuzz_targets/mssql_xpress.rs", "fuzz/Cargo.lock"],
            ALL_PRESENT,
        )
        self.assertFalse(is_fallback)
        self.assertEqual(
            {k for k, v in scopes.items() if v},
            {"fuzz"},
        )

    def test_docs_only_pr_enables_only_docs(self) -> None:
        scopes, is_fallback, _ = detect_changed_scopes.classify_paths(
            ["docs/ci.md", "README.md"],
            ALL_PRESENT,
        )
        self.assertFalse(is_fallback)
        self.assertEqual(
            {k for k, v in scopes.items() if v},
            {"docs"},
        )

    def test_openapi_spec_edits_enable_openapi_without_rust_or_fallback(self) -> None:
        cases = (
            (["docs/api/openapi.json"], {"docs", "openapi", "python_sdk"}),
            (["ui/src/api/openapi.json"], {"ui", "openapi"}),
            (
                ["docs/api/openapi.json", "ui/src/api/openapi.json"],
                {"ui", "docs", "openapi", "python_sdk"},
            ),
        )
        for paths, expected in cases:
            with self.subTest(paths=paths):
                scopes, is_fallback, fallback_path = detect_changed_scopes.classify_paths(
                    paths,
                    ALL_PRESENT,
                )
                self.assertFalse(is_fallback)
                self.assertIsNone(fallback_path)
                self.assertFalse(scopes["rust"])
                self.assertEqual({k for k, v in scopes.items() if v}, expected)

    def test_helm_compose_deploy_scripts_and_workflows_scopes(self) -> None:
        helm_scopes, _, _ = detect_changed_scopes.classify_paths(
            ["deploy/helm/unbak/templates/deployment.yaml"], ALL_PRESENT
        )
        self.assertEqual({k for k, v in helm_scopes.items() if v}, {"helm"})

        helm_values_scopes, _, _ = detect_changed_scopes.classify_paths(
            ["deploy/helm/unbak/values.yaml"], ALL_PRESENT
        )
        self.assertEqual({k for k, v in helm_values_scopes.items() if v}, {"helm", "docs"})

        compose_scopes, _, _ = detect_changed_scopes.classify_paths(
            ["deploy/docker-compose.yml"], ALL_PRESENT
        )
        self.assertEqual(
            {k for k, v in compose_scopes.items() if v}, {"compose", "docs", "workflows"}
        )

        deploy_scopes, _, _ = detect_changed_scopes.classify_paths(
            ["deploy/dev/bootstrap.py"], ALL_PRESENT
        )
        self.assertEqual(
            {k for k, v in deploy_scopes.items() if v}, {"deploy_scripts", "python"}
        )

        wf_scopes, _, _ = detect_changed_scopes.classify_paths(
            [".github/workflows/release.yml"], ALL_PRESENT
        )
        self.assertEqual({k for k, v in wf_scopes.items() if v}, {"workflows", "actions"})

    def test_python_version_files_enable_workflows_scope_without_fallback(self) -> None:
        python_version_paths = (
            "python/unbak-sdk/pyproject.toml",
            "python/unbak-sdk/src/unbak_sdk/__init__.py",
            "python/apache-airflow-providers-unbak/pyproject.toml",
            "python/apache-airflow-providers-unbak/src/airflow/providers/unbak/__init__.py",
            "python/apache-airflow-providers-unbak/src/airflow/providers/unbak/get_provider_info.py",
            "python/dagster-unbak/pyproject.toml",
            "python/dagster-unbak/src/dagster_unbak/__init__.py",
        )
        for path in python_version_paths:
            with self.subTest(path=path):
                scopes, is_fallback, fallback_path = detect_changed_scopes.classify_paths(
                    [path],
                    ALL_PRESENT,
                )
                self.assertFalse(is_fallback)
                self.assertIsNone(fallback_path)
                self.assertEqual(
                    {k for k, v in scopes.items() if v},
                    {"workflows", "python", "python_sdk"},
                )

    def test_python_and_go_scopes_classify_known_paths_only(self) -> None:
        python_sdk_scopes, is_fallback, _ = detect_changed_scopes.classify_paths(
            ["python/unbak-sdk/src/unbak_sdk/client.py"], ALL_PRESENT
        )
        self.assertFalse(is_fallback)
        self.assertEqual({k for k, v in python_sdk_scopes.items() if v}, {"python", "python_sdk"})

        python_manifest_scopes, is_fallback, _ = detect_changed_scopes.classify_paths(
            ["python/requirements-ci.txt"], ALL_PRESENT
        )
        self.assertFalse(is_fallback)
        self.assertEqual(
            {k for k, v in python_manifest_scopes.items() if v}, {"python", "python_sdk"}
        )

        openapi_scopes, is_fallback, fallback_path = detect_changed_scopes.classify_paths(
            ["docs/api/openapi.json"],
            ALL_PRESENT,
        )
        self.assertFalse(is_fallback)
        self.assertIsNone(fallback_path)
        self.assertEqual(
            {k for k, v in openapi_scopes.items() if v}, {"docs", "openapi", "python_sdk"}
        )

        known_py_cases = (
            (".github/scripts/check_workflow_pins.py", {"workflows", "python"}),
            ("deploy/helm/verify_render.py", {"helm", "python"}),
            ("deploy/dev/stage_worker_secrets.py", {"deploy_scripts", "python"}),
            ("docs/deck/build.py", {"docs", "python"}),
            ("testdata/factory/generate.py", {"rust", "containers", "python"}),
        )
        for path, expected in known_py_cases:
            with self.subTest(path=path):
                scopes, is_fallback, _ = detect_changed_scopes.classify_paths([path], ALL_PRESENT)
                self.assertFalse(is_fallback)
                self.assertEqual({k for k, v in scopes.items() if v}, expected)

        go_scopes, is_fallback, _ = detect_changed_scopes.classify_paths(
            ["terraform-provider-unbak/internal/provider/provider.go"], ALL_PRESENT
        )
        self.assertFalse(is_fallback)
        self.assertEqual({k for k, v in go_scopes.items() if v}, {"go"})

        go_mod_scopes, is_fallback, _ = detect_changed_scopes.classify_paths(
            ["terraform-provider-unbak/go.mod"], ALL_PRESENT
        )
        self.assertFalse(is_fallback)
        self.assertEqual({k for k, v in go_mod_scopes.items() if v}, {"go"})

    def test_shared_workflow_or_classifier_edits_fall_back_to_all_present(self) -> None:
        for trigger_path in (
            ".github/workflows/ci.yml",
            ".github/workflows/codeql.yml",
            ".github/scripts/detect_changed_scopes.py",
            ".github/scripts/detect_fuzz_targets.py",
        ):
            with self.subTest(path=trigger_path):
                scopes, is_fallback, fallback_path = detect_changed_scopes.classify_paths(
                    ["ui/src/components/Button.tsx", trigger_path],
                    ALL_PRESENT,
                )
                self.assertTrue(is_fallback)
                self.assertEqual(fallback_path, trigger_path)
                self.assertEqual(scopes, ALL_PRESENT)

    def test_unmatched_or_empty_paths_fail_closed_to_all_present(self) -> None:
        for paths, expected_trigger in (
            ([".editorconfig"], ".editorconfig"),
            (["ui/src/components/Button.tsx", "tools/new_tool.py"], "tools/new_tool.py"),
            (["LICENSE"], "LICENSE"),
            ([], None),
        ):
            with self.subTest(paths=paths):
                scopes, is_fallback, fallback_path = detect_changed_scopes.classify_paths(
                    paths, ALL_PRESENT
                )
                self.assertTrue(is_fallback)
                self.assertEqual(fallback_path, expected_trigger)
                self.assertEqual(scopes, ALL_PRESENT)

    def test_scopes_are_bounded_by_present_manifests(self) -> None:
        partial_present = dict(ALL_PRESENT)
        partial_present["fuzz"] = False
        partial_present["containers"] = False
        scopes, is_fallback, _ = detect_changed_scopes.classify_paths(
            ["Cargo.toml", "fuzz/Cargo.toml"],
            partial_present,
        )
        self.assertFalse(is_fallback)
        self.assertTrue(scopes["rust"])
        self.assertTrue(scopes["workflows"])
        self.assertFalse(scopes["fuzz"])
        self.assertFalse(scopes["containers"])


class DetectScopesEventsAndFallbackTest(unittest.TestCase):
    def test_non_pr_events_enable_all_present_scopes(self) -> None:
        for event_name in ("push", "merge_group", "schedule", "workflow_dispatch"):
            with self.subTest(event_name=event_name):
                result = detect_changed_scopes.detect_scopes(
                    REPO_ROOT,
                    event_name=event_name,
                )
                self.assertEqual(result.mode, "full")
                self.assertEqual(result.scopes, ALL_PRESENT)
                self.assertGreater(len(result.fuzz_targets), 0)

    def test_non_pr_event_respects_missing_manifests_in_docs_only_tree(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "README.md").write_text("# demo\n", encoding="utf-8")
            result = detect_changed_scopes.detect_scopes(root, event_name="push")
            self.assertEqual(result.mode, "full")
            self.assertEqual({k for k, v in result.scopes.items() if v}, {"docs"})
            self.assertEqual(result.fuzz_targets, [])

    def test_openapi_manifest_presence_requires_rust_and_spec_file(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "docs" / "api").mkdir(parents=True)
            (root / "docs" / "api" / "openapi.json").write_text("{}\n", encoding="utf-8")
            present_without_rust, _ = detect_changed_scopes.detect_present_scopes(root)
            self.assertFalse(present_without_rust["rust"])
            self.assertFalse(present_without_rust["openapi"])

            (root / "Cargo.toml").write_text("[workspace]\nmembers = []\n", encoding="utf-8")
            present_with_rust, _ = detect_changed_scopes.detect_present_scopes(root)
            self.assertTrue(present_with_rust["rust"])
            self.assertTrue(present_with_rust["openapi"])

    def test_detect_present_scopes_python_and_go_manifests(self) -> None:
        for rel_dir in ("python", ".github/scripts", "deploy/dev"):
            with self.subTest(python_root=rel_dir):
                with tempfile.TemporaryDirectory() as tmp:
                    root = Path(tmp)
                    (root / rel_dir).mkdir(parents=True)
                    present, _ = detect_changed_scopes.detect_present_scopes(root)
                    self.assertTrue(present["python"])
                    self.assertFalse(present["go"])

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            tf_dir = root / "terraform-provider-unbak"
            tf_dir.mkdir(parents=True)
            present_without_mod, _ = detect_changed_scopes.detect_present_scopes(root)
            self.assertFalse(present_without_mod["go"])
            self.assertFalse(present_without_mod["python"])

            (tf_dir / "go.mod").write_text("module example.com/tf\n\ngo 1.26.12\n", encoding="utf-8")
            present_with_mod, _ = detect_changed_scopes.detect_present_scopes(root)
            self.assertTrue(present_with_mod["go"])
            self.assertFalse(present_with_mod["python"])

    def test_pr_missing_base_or_head_sha_falls_back_to_all_present(self) -> None:
        for base_sha, head_sha in (("", "abc"), ("abc", ""), ("", "")):
            with self.subTest(base_sha=base_sha, head_sha=head_sha):
                result = detect_changed_scopes.detect_scopes(
                    REPO_ROOT,
                    event_name="pull_request",
                    base_sha=base_sha,
                    head_sha=head_sha,
                )
                self.assertEqual(result.mode, "fallback")
                self.assertEqual(result.scopes, ALL_PRESENT)
                self.assertGreater(len(result.fuzz_targets), 0)

    def test_pr_leading_dash_sha_is_rejected_and_falls_back(self) -> None:
        for base_sha, head_sha in (
            ("--output=/tmp/x", "a" * 64),
            ("a" * 64, "-M"),
            ("-flag", "-other"),
        ):
            with self.subTest(base_sha=base_sha, head_sha=head_sha):
                with mock.patch.object(subprocess, "run") as run_mock:
                    with self.assertRaises(ValueError):
                        detect_changed_scopes.get_changed_paths_from_git(
                            REPO_ROOT, base_sha, head_sha
                        )
                    run_mock.assert_not_called()

                    result = detect_changed_scopes.detect_scopes(
                        REPO_ROOT,
                        event_name="pull_request",
                        base_sha=base_sha,
                        head_sha=head_sha,
                    )
                    run_mock.assert_not_called()
                self.assertEqual(result.mode, "fallback")
                self.assertEqual(result.scopes, ALL_PRESENT)
                self.assertGreater(len(result.fuzz_targets), 0)

    def test_pr_git_error_falls_back_to_all_present(self) -> None:
        with mock.patch.object(
            detect_changed_scopes,
            "get_changed_paths_from_git",
            side_effect=RuntimeError("git diff failed (bad revision)"),
        ):
            result = detect_changed_scopes.detect_scopes(
                REPO_ROOT,
                event_name="pull_request",
                base_sha="0" * 64,
                head_sha="1" * 64,
            )
        self.assertEqual(result.mode, "fallback")
        self.assertEqual(result.scopes, ALL_PRESENT)
        self.assertGreater(len(result.fuzz_targets), 0)

    def test_pr_sha256_git_repo_end_to_end_and_github_output(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            git_env = os.environ.copy()
            git_env["GIT_DEFAULT_HASH"] = "sha256"
            git_env["GIT_AUTHOR_NAME"] = "Test"
            git_env["GIT_AUTHOR_EMAIL"] = "test@example.com"
            git_env["GIT_COMMITTER_NAME"] = "Test"
            git_env["GIT_COMMITTER_EMAIL"] = "test@example.com"

            def run_git(*args: str) -> str:
                proc = subprocess.run(
                    ["git", *args],
                    cwd=root,
                    env=git_env,
                    capture_output=True,
                    text=True,
                    check=True,
                )
                return proc.stdout.strip()

            run_git("init", "--object-format=sha256")
            (root / "Cargo.toml").write_text("[workspace]\nmembers = []\n", encoding="utf-8")
            (root / "Dockerfile").write_text("FROM scratch\n", encoding="utf-8")
            (root / "ui").mkdir()
            (root / "ui" / "package.json").write_text('{"name":"ui"}\n', encoding="utf-8")
            (root / "ui" / "src" / "components").mkdir(parents=True)
            (root / "ui" / "src" / "components" / "Button.tsx").write_text(
                "export const x = 1;\n", encoding="utf-8"
            )
            run_git("add", ".")
            run_git("commit", "-m", "initial")
            base_sha = run_git("rev-parse", "HEAD")
            self.assertEqual(len(base_sha), 64)

            (root / "ui" / "src" / "components" / "Button.tsx").write_text(
                "export const x = 2;\n", encoding="utf-8"
            )
            run_git("add", ".")
            run_git("commit", "-m", "ui change")
            head_sha = run_git("rev-parse", "HEAD")

            out_file = root / "github_output"
            code = detect_changed_scopes.main(
                argv=["--root", str(root)],
                env={
                    **git_env,
                    "GITHUB_EVENT_NAME": "pull_request",
                    "BASE_SHA": base_sha,
                    "HEAD_SHA": head_sha,
                    "GITHUB_OUTPUT": str(out_file),
                },
            )
            self.assertEqual(code, 0)
            outputs = dict(
                line.split("=", 1)
                for line in out_file.read_text(encoding="utf-8").splitlines()
                if "=" in line
            )
            self.assertEqual(outputs["ui"], "true")
            self.assertEqual(outputs["rust"], "false")
            self.assertEqual(outputs["fuzz"], "false")
            self.assertEqual(json.loads(outputs["fuzz_targets"]), [])
            self.assertEqual(outputs["containers"], "false")
            self.assertEqual(outputs["docs"], "false")
            self.assertEqual(outputs["openapi"], "false")
            self.assertEqual(outputs["python_sdk"], "false")
            self.assertEqual(outputs["actions"], "false")
            self.assertEqual(outputs["python"], "false")
            self.assertEqual(outputs["go"], "false")


class WorkflowWiringContractTest(unittest.TestCase):
    def test_ci_workflow_wires_scope_classifier_runner_skip_and_required_aggregators(self) -> None:
        ci_doc = yaml.safe_load(
            (REPO_ROOT / ".github" / "workflows" / "ci.yml").read_text(encoding="utf-8")
        )
        self.assertEqual(ci_doc["permissions"], {"contents": "read"})
        self.assertEqual(ci_doc["env"]["GIT_DEFAULT_HASH"], "sha256")

        jobs = ci_doc["jobs"]
        detect = jobs["detect"]
        checkout_step = detect["steps"][0]
        self.assertEqual(checkout_step["with"]["fetch-depth"], 0)
        self.assertEqual(checkout_step["with"]["persist-credentials"], False)

        detect_step = next(s for s in detect["steps"] if s.get("id") == "d")
        self.assertIn("python3 .github/scripts/detect_changed_scopes.py", detect_step["run"])
        self.assertEqual(detect_step["env"]["GITHUB_EVENT_NAME"], "${{ github.event_name }}")
        self.assertEqual(detect_step["env"]["BASE_SHA"], "${{ github.event.pull_request.base.sha }}")
        self.assertEqual(detect_step["env"]["HEAD_SHA"], "${{ github.event.pull_request.head.sha }}")
        self.assertEqual(detect["outputs"]["openapi"], "${{ steps.d.outputs.openapi }}")
        self.assertEqual(detect["outputs"]["python_sdk"], "${{ steps.d.outputs.python_sdk }}")
        self.assertEqual(detect["outputs"]["python"], "${{ steps.d.outputs.python }}")

        runner_step = next(s for s in detect["steps"] if s.get("id") == "runner")
        self.assertEqual(runner_step["env"]["RUST_ENABLED"], "${{ steps.d.outputs.rust }}")
        self.assertIn('if [ "$RUST_ENABLED" != "true" ]', runner_step["run"])
        self.assertIn("python3 .github/scripts/select_runner.py", runner_step["run"])

        # Worker job ID 'rust' stays intact for check_toolchain_sync.py and test_select_runner.py,
        # and runs check_ignored_tests.py so Rust-only PRs cannot bypass test/benchmark hygiene.
        rust_or_fuzz_if = (
            "needs.detect.outputs.rust == 'true' || needs.detect.outputs.fuzz == 'true'"
        )
        self.assertEqual(jobs["rust"]["name"], "Rust · build and test")
        self.assertEqual(jobs["rust"]["if"], rust_or_fuzz_if)
        rust_steps = [step for step in jobs["rust"]["steps"] if isinstance(step, dict)]
        expected_root_rust_runs = (
            "cargo fmt --all --check",
            "cargo check --locked --bin unbak --bin unbak-server --bin unbak-worker",
            "cargo clippy --workspace --all-targets --all-features --locked -- -D warnings",
            "python3 .github/scripts/check_ignored_tests.py",
            "cargo test --workspace --all-features --locked",
            "cargo doc --workspace --all-features --no-deps --locked",
        )
        for cmd in expected_root_rust_runs:
            matching = [step for step in rust_steps if cmd in step.get("run", "")]
            self.assertEqual(len(matching), 1, msg=f"expected one jobs.rust step for {cmd!r}")
            self.assertEqual(
                matching[0].get("if"),
                "needs.detect.outputs.rust == 'true'",
                msg=f"jobs.rust step {cmd!r} must be gated on rust == 'true'",
            )
        expected_fuzz_rust_runs = (
            "cargo fmt --manifest-path fuzz/Cargo.toml --all --check",
            "cargo clippy --manifest-path fuzz/Cargo.toml --all-targets --locked -- -D warnings",
        )
        for cmd in expected_fuzz_rust_runs:
            matching = [step for step in rust_steps if cmd in step.get("run", "")]
            self.assertEqual(len(matching), 1, msg=f"expected one jobs.rust step for {cmd!r}")
            self.assertEqual(
                matching[0].get("if"),
                "needs.detect.outputs.fuzz == 'true'",
                msg=f"jobs.rust step {cmd!r} must be gated on fuzz == 'true'",
            )

        self.assertEqual(jobs["deny"]["needs"], "detect")
        self.assertEqual(jobs["deny"]["if"], rust_or_fuzz_if)
        deny_action_steps = [
            step
            for step in jobs["deny"]["steps"]
            if isinstance(step, dict)
            and str(step.get("uses", "")).startswith("EmbarkStudios/cargo-deny-action@")
        ]
        self.assertEqual(len(deny_action_steps), 2)
        root_deny_steps = [
            step for step in deny_action_steps if "manifest-path" not in step.get("with", {})
        ]
        fuzz_deny_steps = [
            step
            for step in deny_action_steps
            if step.get("with", {}).get("manifest-path") == "fuzz/Cargo.toml"
        ]
        self.assertEqual(len(root_deny_steps), 1)
        self.assertEqual(root_deny_steps[0].get("if"), "needs.detect.outputs.rust == 'true'")
        self.assertEqual(len(fuzz_deny_steps), 1)
        self.assertEqual(fuzz_deny_steps[0].get("if"), "needs.detect.outputs.fuzz == 'true'")

        # Required check pass-through aggregators.
        expected_gates = {
            "rust-gate": ("Rust · fmt, clippy, test, doc", ["detect", "rust"]),
            "deny-gate": ("cargo-deny · licences, advisories, bans, sources", ["detect", "deny"]),
            "docs-gate": ("Docs · deck up to date, links", ["detect", "docs"]),
        }
        for gate_id, (expected_name, expected_needs) in expected_gates.items():
            gate = jobs[gate_id]
            self.assertEqual(gate["name"], expected_name)
            self.assertEqual(gate["needs"], expected_needs)
            self.assertEqual(gate["if"], "always() && !cancelled()")
            self.assertEqual(gate["runs-on"], "ubuntu-latest")
            self.assertIsInstance(gate["timeout-minutes"], int)
            self.assertGreater(gate["timeout-minutes"], 0)

        for gate_id in ("rust-gate", "deny-gate"):
            gate_step = jobs[gate_id]["steps"][0]
            self.assertEqual(
                gate_step["env"]["RUST_ENABLED"],
                "${{ needs.detect.outputs.rust }}",
                msg=gate_id,
            )
            self.assertEqual(
                gate_step["env"]["FUZZ_ENABLED"],
                "${{ needs.detect.outputs.fuzz }}",
                msg=gate_id,
            )
            self.assertIn(
                'if [ "$RUST_ENABLED" != "true" ] && [ "$FUZZ_ENABLED" != "true" ]',
                gate_step["run"],
                msg=gate_id,
            )

        # Gated optional jobs.
        expected_gated = {
            "docs": "needs.detect.outputs.docs == 'true'",
            "helm": "needs.detect.outputs.helm == 'true'",
            "workflows": "needs.detect.outputs.workflows == 'true'",
            "compose": "needs.detect.outputs.compose == 'true'",
            "deploy-scripts": "needs.detect.outputs.deploy_scripts == 'true'",
            "python-sdk": "needs.detect.outputs.python_sdk == 'true'",
            "containers": "needs.detect.outputs.containers == 'true'",
            "terraform-and-openapi": (
                "needs.detect.outputs.rust == 'true' "
                "|| needs.detect.outputs.openapi == 'true' "
                "|| needs.detect.outputs.go == 'true'"
            ),
        }
        self.assertEqual(detect["outputs"]["go"], "${{ steps.d.outputs.go }}")
        for job_id, expected_if in expected_gated.items():
            self.assertEqual(jobs[job_id]["needs"], "detect", msg=job_id)
            self.assertEqual(jobs[job_id]["if"], expected_if, msg=job_id)

        # python-sdk caches pip dependencies keyed on python/requirements-ci.txt.
        setup_python_step = next(
            s
            for s in jobs["python-sdk"]["steps"]
            if str(s.get("uses", "")).startswith("actions/setup-python@")
        )
        self.assertEqual(setup_python_step["with"]["cache"], "pip")
        self.assertEqual(
            setup_python_step["with"]["cache-dependency-path"],
            "python/requirements-ci.txt",
        )

        # Unfiltered compliance jobs.
        self.assertNotIn("needs", jobs["dco"])
        self.assertNotIn("needs", jobs["internal-terms"])

    def test_ci_required_gate_exists_and_covers_every_path_filtered_job(self) -> None:
        ci_doc = yaml.safe_load(
            (REPO_ROOT / ".github" / "workflows" / "ci.yml").read_text(encoding="utf-8")
        )
        jobs = ci_doc["jobs"]

        self.assertIn("ci-required", jobs)
        gate = jobs["ci-required"]
        self.assertEqual(gate["name"], "CI · required")
        self.assertEqual(gate["if"], "always() && !cancelled()")
        self.assertEqual(gate["runs-on"], "ubuntu-latest")
        self.assertEqual(gate["timeout-minutes"], 5)

        expected_needs = [
            "detect",
            "rust-gate",
            "deny-gate",
            "fuzz-smoke",
            "ui",
            "docs-gate",
            "integration-smoke",
            "helm",
            "workflows",
            "compose",
            "deploy-scripts",
            "python-sdk",
            "terraform-and-openapi",
            "containers",
        ]
        self.assertEqual(gate["needs"], expected_needs)
        self.assertNotIn("dco", gate["needs"])
        self.assertNotIn("internal-terms", gate["needs"])

        # Keep ci-required lightweight (no checkout or external actions) and avoid expression
        # interpolation directly inside shell scripts.
        steps = gate["steps"]
        self.assertGreater(len(steps), 0)
        for step in steps:
            self.assertNotIn("uses", step)
            self.assertNotIn("${{", step.get("run", ""))

        # Every path-filtered job (referencing needs.detect.outputs.*) must be covered either
        # directly or transitively by ci-required.needs.
        def normalize_needs(job_def: dict[str, object]) -> list[str]:
            raw = job_def.get("needs", [])
            if isinstance(raw, str):
                return [raw]
            if isinstance(raw, list):
                return [str(item) for item in raw]
            return []

        reachable: set[str] = set()
        stack = list(normalize_needs(gate))
        while stack:
            current = stack.pop()
            if current in reachable:
                continue
            reachable.add(current)
            if current in jobs:
                stack.extend(normalize_needs(jobs[current]))

        path_filtered_jobs = {
            job_id
            for job_id, job_def in jobs.items()
            if isinstance(job_def, dict)
            and "needs.detect.outputs." in str(job_def.get("if", ""))
        }
        self.assertGreater(len(path_filtered_jobs), 0)
        missing = sorted(path_filtered_jobs - reachable)
        self.assertEqual(
            missing,
            [],
            msg=f"ci-required is missing path-filtered job(s): {missing}",
        )

        # Every dependency result and scope flag must be passed via env.
        step_env = steps[0]["env"]
        for dep in expected_needs:
            expected_expr = f"${{{{ needs.{dep}.result }}}}"
            self.assertIn(
                expected_expr,
                step_env.values(),
                msg=f"ci-required env must pass {expected_expr}",
            )
        for scope_output in (
            "rust",
            "helm",
            "workflows",
            "compose",
            "deploy_scripts",
            "containers",
        ):
            expected_expr = f"${{{{ needs.detect.outputs.{scope_output} }}}}"
            self.assertIn(
                expected_expr,
                step_env.values(),
                msg=f"ci-required env must pass {expected_expr}",
            )

    def test_ci_required_script_passes_on_valid_runs_and_fails_on_errors(self) -> None:
        ci_doc = yaml.safe_load(
            (REPO_ROOT / ".github" / "workflows" / "ci.yml").read_text(encoding="utf-8")
        )
        step_run = ci_doc["jobs"]["ci-required"]["steps"][0]["run"]

        base_passing_env = {
            "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
            "DETECT_RESULT": "success",
            "RUST_GATE_RESULT": "success",
            "DENY_GATE_RESULT": "success",
            "FUZZ_SMOKE_RESULT": "success",
            "UI_RESULT": "success",
            "DOCS_GATE_RESULT": "success",
            "PYTHON_SDK_RESULT": "success",
            "INTEGRATION_SMOKE_RESULT": "skipped",
            "HELM_RESULT": "skipped",
            "WORKFLOWS_RESULT": "skipped",
            "COMPOSE_RESULT": "skipped",
            "DEPLOY_SCRIPTS_RESULT": "skipped",
            "TERRAFORM_AND_OPENAPI_RESULT": "skipped",
            "CONTAINERS_RESULT": "skipped",
            "RUST_ENABLED": "false",
            "HELM_ENABLED": "false",
            "WORKFLOWS_ENABLED": "false",
            "COMPOSE_ENABLED": "false",
            "DEPLOY_SCRIPTS_ENABLED": "false",
            "CONTAINERS_ENABLED": "false",
        }

        def run_gate(overrides: dict[str, str]) -> subprocess.CompletedProcess[str]:
            env = {**base_passing_env, **overrides}
            return subprocess.run(
                ["bash", "-c", step_run],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )

        # Unrelated PR (all optional scopes disabled and skipped) passes.
        proc = run_gate({})
        self.assertEqual(proc.returncode, 0, msg=proc.stdout + proc.stderr)

        # Full run (all scopes enabled and succeeding) passes.
        proc_full = run_gate(
            {
                "RUST_ENABLED": "true",
                "HELM_ENABLED": "true",
                "WORKFLOWS_ENABLED": "true",
                "COMPOSE_ENABLED": "true",
                "DEPLOY_SCRIPTS_ENABLED": "true",
                "CONTAINERS_ENABLED": "true",
                "INTEGRATION_SMOKE_RESULT": "success",
                "HELM_RESULT": "success",
                "WORKFLOWS_RESULT": "success",
                "COMPOSE_RESULT": "success",
                "DEPLOY_SCRIPTS_RESULT": "success",
                "TERRAFORM_AND_OPENAPI_RESULT": "success",
                "CONTAINERS_RESULT": "success",
            }
        )
        self.assertEqual(proc_full.returncode, 0, msg=proc_full.stdout + proc_full.stderr)

        # Failure / cancellation / unexpected skip cases all fail and name the offending job.
        failure_cases = (
            ("detect failed", {"DETECT_RESULT": "failure"}, "detect: failure"),
            ("gate failed", {"RUST_GATE_RESULT": "failure"}, "rust-gate: failure"),
            ("python-sdk cancelled", {"PYTHON_SDK_RESULT": "cancelled"}, "python-sdk: cancelled"),
            (
                "enabled helm failed",
                {"HELM_ENABLED": "true", "HELM_RESULT": "failure"},
                "helm: failure",
            ),
            (
                "enabled integration-smoke cancelled",
                {"RUST_ENABLED": "true", "INTEGRATION_SMOKE_RESULT": "cancelled", "TERRAFORM_AND_OPENAPI_RESULT": "success"},
                "integration-smoke: cancelled",
            ),
            (
                "enabled terraform-and-openapi unexpectedly skipped",
                {"RUST_ENABLED": "true", "INTEGRATION_SMOKE_RESULT": "success", "TERRAFORM_AND_OPENAPI_RESULT": "skipped"},
                "terraform-and-openapi: skipped",
            ),
            (
                "disabled containers failed",
                {"CONTAINERS_ENABLED": "false", "CONTAINERS_RESULT": "failure"},
                "containers: failure",
            ),
        )
        for label, overrides, expected_text in failure_cases:
            with self.subTest(case=label):
                res = run_gate(overrides)
                self.assertNotEqual(res.returncode, 0, msg=res.stdout + res.stderr)
                self.assertIn(expected_text, res.stdout)

    def test_codeql_workflow_wires_scope_classifier_and_gates_languages(self) -> None:
        codeql_doc = yaml.safe_load(
            (REPO_ROOT / ".github" / "workflows" / "codeql.yml").read_text(encoding="utf-8")
        )
        triggers = codeql_doc.get(True, codeql_doc.get("on"))
        self.assertIsInstance(triggers, dict)
        self.assertIn("merge_group", triggers)
        self.assertIn("pull_request", triggers)
        self.assertIn("push", triggers)
        self.assertIn("schedule", triggers)
        self.assertIn("workflow_dispatch", triggers)

        self.assertEqual(
            codeql_doc["concurrency"],
            {
                "group": "codeql-${{ github.event_name }}-${{ github.event.pull_request.number || github.event.merge_group.head_sha || github.ref }}",
                "cancel-in-progress": "${{ github.event_name == 'pull_request' }}",
            },
        )
        self.assertEqual(codeql_doc["permissions"], {"contents": "read"})
        self.assertEqual(codeql_doc["env"]["GIT_DEFAULT_HASH"], "sha256")

        jobs = codeql_doc["jobs"]
        detect = jobs["detect"]
        self.assertEqual(detect["steps"][0]["with"]["fetch-depth"], 0)
        self.assertEqual(detect["steps"][0]["with"]["persist-credentials"], False)

        detect_step = next(s for s in detect["steps"] if s.get("id") == "d")
        self.assertIn("python3 .github/scripts/detect_changed_scopes.py", detect_step["run"])
        self.assertEqual(detect["outputs"]["actions"], "${{ steps.d.outputs.actions }}")
        self.assertEqual(detect["outputs"]["rust"], "${{ steps.d.outputs.rust }}")
        self.assertEqual(detect["outputs"]["fuzz"], "${{ steps.d.outputs.fuzz }}")
        self.assertEqual(detect["outputs"]["ui"], "${{ steps.d.outputs.ui }}")
        self.assertEqual(detect["outputs"]["python"], "${{ steps.d.outputs.python }}")
        self.assertEqual(detect["outputs"]["go"], "${{ steps.d.outputs.go }}")

        self.assertEqual(jobs["actions"]["if"], "needs.detect.outputs.actions == 'true'")
        self.assertEqual(
            jobs["rust"]["if"],
            "needs.detect.outputs.rust == 'true' || needs.detect.outputs.fuzz == 'true'",
        )
        self.assertEqual(jobs["typescript"]["if"], "needs.detect.outputs.ui == 'true'")

        python_job = jobs["python"]
        self.assertEqual(python_job["needs"], "detect")
        self.assertEqual(python_job["if"], "needs.detect.outputs.python == 'true'")
        self.assertEqual(python_job["timeout-minutes"], 20)
        self.assertEqual(
            python_job["permissions"],
            {"contents": "read", "security-events": "write"},
        )
        python_init = next(
            s for s in python_job["steps"] if str(s.get("uses", "")).startswith("github/codeql-action/init@")
        )
        self.assertEqual(python_init["with"]["languages"], "python")
        self.assertEqual(python_init["with"]["build-mode"], "none")
        python_analyze = next(
            s for s in python_job["steps"] if str(s.get("uses", "")).startswith("github/codeql-action/analyze@")
        )
        self.assertEqual(python_analyze["with"]["category"], "/language:python")

        go_job = jobs["go"]
        self.assertEqual(go_job["needs"], "detect")
        self.assertEqual(go_job["if"], "needs.detect.outputs.go == 'true'")
        self.assertEqual(go_job["timeout-minutes"], 20)
        self.assertEqual(
            go_job["permissions"],
            {"contents": "read", "security-events": "write"},
        )
        setup_go = next(
            s for s in go_job["steps"] if str(s.get("uses", "")).startswith("actions/setup-go@")
        )
        self.assertEqual(setup_go["with"]["go-version-file"], "terraform-provider-unbak/go.mod")
        go_init = next(
            s for s in go_job["steps"] if str(s.get("uses", "")).startswith("github/codeql-action/init@")
        )
        self.assertEqual(go_init["with"]["languages"], "go")
        self.assertEqual(go_init["with"]["build-mode"], "manual")
        go_build = next(
            s for s in go_job["steps"] if s.get("working-directory") == "terraform-provider-unbak"
        )
        self.assertEqual(go_build["run"], "go build ./...")
        go_analyze = next(
            s for s in go_job["steps"] if str(s.get("uses", "")).startswith("github/codeql-action/analyze@")
        )
        self.assertEqual(go_analyze["with"]["category"], "/language:go")

        self.assertIn("codeql-required", jobs)
        gate = jobs["codeql-required"]
        self.assertEqual(gate["name"], "CodeQL · required")
        self.assertEqual(
            gate["if"],
            "always() && !cancelled() && vars.ENABLE_CODE_SCANNING == 'true'",
        )
        self.assertEqual(gate["runs-on"], "ubuntu-latest")
        self.assertEqual(gate["timeout-minutes"], 5)
        self.assertNotIn("permissions", gate)

        expected_needs = [
            "detect",
            "actions",
            "rust",
            "typescript",
            "python",
            "go",
        ]
        self.assertEqual(gate["needs"], expected_needs)

        steps = gate["steps"]
        self.assertGreater(len(steps), 0)
        for step in steps:
            self.assertNotIn("uses", step)
            self.assertNotIn("${{", step.get("run", ""))

        path_filtered_jobs = {
            job_id
            for job_id, job_def in jobs.items()
            if isinstance(job_def, dict)
            and "needs.detect.outputs." in str(job_def.get("if", ""))
        }
        self.assertEqual(
            sorted(path_filtered_jobs - set(gate["needs"])),
            [],
            msg="codeql-required must depend on every path-filtered CodeQL job",
        )

        step_env = steps[0]["env"]
        for dep in expected_needs:
            expected_expr = f"${{{{ needs.{dep}.result }}}}"
            self.assertIn(
                expected_expr,
                step_env.values(),
                msg=f"codeql-required env must pass {expected_expr}",
            )
        for scope_output in ("actions", "rust", "fuzz", "ui", "python", "go"):
            expected_expr = f"${{{{ needs.detect.outputs.{scope_output} }}}}"
            self.assertIn(
                expected_expr,
                step_env.values(),
                msg=f"codeql-required env must pass {expected_expr}",
            )

    def test_codeql_required_script_passes_on_valid_runs_and_fails_on_errors(self) -> None:
        codeql_doc = yaml.safe_load(
            (REPO_ROOT / ".github" / "workflows" / "codeql.yml").read_text(encoding="utf-8")
        )
        step_run = codeql_doc["jobs"]["codeql-required"]["steps"][0]["run"]

        base_passing_env = {
            "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
            "DETECT_RESULT": "success",
            "ACTIONS_RESULT": "skipped",
            "RUST_RESULT": "skipped",
            "TYPESCRIPT_RESULT": "skipped",
            "PYTHON_RESULT": "skipped",
            "GO_RESULT": "skipped",
            "ACTIONS_ENABLED": "false",
            "RUST_ENABLED": "false",
            "FUZZ_ENABLED": "false",
            "UI_ENABLED": "false",
            "PYTHON_ENABLED": "false",
            "GO_ENABLED": "false",
        }

        def run_gate(overrides: dict[str, str]) -> subprocess.CompletedProcess[str]:
            env = {**base_passing_env, **overrides}
            return subprocess.run(
                ["bash", "-c", step_run],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )

        # Unrelated PR (all scopes disabled and skipped) passes.
        proc = run_gate({})
        self.assertEqual(proc.returncode, 0, msg=proc.stdout + proc.stderr)

        # Full run (all scopes enabled and succeeding) passes.
        proc_full = run_gate(
            {
                "ACTIONS_ENABLED": "true",
                "RUST_ENABLED": "true",
                "FUZZ_ENABLED": "true",
                "UI_ENABLED": "true",
                "PYTHON_ENABLED": "true",
                "GO_ENABLED": "true",
                "ACTIONS_RESULT": "success",
                "RUST_RESULT": "success",
                "TYPESCRIPT_RESULT": "success",
                "PYTHON_RESULT": "success",
                "GO_RESULT": "success",
            }
        )
        self.assertEqual(proc_full.returncode, 0, msg=proc_full.stdout + proc_full.stderr)

        # Fuzz-only PR enables rust analysis and passes when rust succeeds.
        proc_fuzz = run_gate(
            {
                "FUZZ_ENABLED": "true",
                "RUST_RESULT": "success",
            }
        )
        self.assertEqual(proc_fuzz.returncode, 0, msg=proc_fuzz.stdout + proc_fuzz.stderr)

        # Failure / cancellation / unexpected skip cases all fail and name the offending job.
        failure_cases = (
            ("detect failed", {"DETECT_RESULT": "failure"}, "detect: failure"),
            ("detect cancelled", {"DETECT_RESULT": "cancelled"}, "detect: cancelled"),
            (
                "enabled actions failed",
                {"ACTIONS_ENABLED": "true", "ACTIONS_RESULT": "failure"},
                "actions: failure",
            ),
            (
                "enabled rust (via rust) cancelled",
                {"RUST_ENABLED": "true", "RUST_RESULT": "cancelled"},
                "rust: cancelled",
            ),
            (
                "enabled rust (via fuzz) unexpectedly skipped",
                {"FUZZ_ENABLED": "true", "RUST_RESULT": "skipped"},
                "rust: skipped",
            ),
            (
                "enabled typescript failed",
                {"UI_ENABLED": "true", "TYPESCRIPT_RESULT": "failure"},
                "typescript: failure",
            ),
            (
                "enabled python unexpectedly skipped",
                {"PYTHON_ENABLED": "true", "PYTHON_RESULT": "skipped"},
                "python: skipped",
            ),
            (
                "enabled go failed",
                {"GO_ENABLED": "true", "GO_RESULT": "failure"},
                "go: failure",
            ),
            (
                "disabled go failed",
                {"GO_ENABLED": "false", "GO_RESULT": "failure"},
                "go: failure",
            ),
            (
                "disabled python cancelled",
                {"PYTHON_ENABLED": "false", "PYTHON_RESULT": "cancelled"},
                "python: cancelled",
            ),
        )
        for label, overrides, expected_text in failure_cases:
            with self.subTest(case=label):
                res = run_gate(overrides)
                self.assertNotEqual(res.returncode, 0, msg=res.stdout + res.stderr)
                self.assertIn(expected_text, res.stdout)


if __name__ == "__main__":
    unittest.main()
