#!/usr/bin/env python3
"""Unit tests for .github/scripts/check_release_version.py."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import yaml

SCRIPT_DIR = Path(__file__).resolve().parent
SCRIPT_PATH = SCRIPT_DIR / "check_release_version.py"
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import check_release_version  # noqa: E402


def _write_repo_fixture(
    root: Path,
    *,
    cargo_version: str = "0.1.0",
    workspace_dep_version: str = "0.1.0",
    extra_workspace_deps: str = "",
    chart_version: str = "0.1.0",
    chart_app_version: str = "0.1.0",
    ui_version: str = "0.1.0",
    ui_lock_version: str = "0.1.0",
    ui_lock_root_version: str = "0.1.0",
    python_sdk_pyproject_version: str = "0.1.0",
    python_sdk_init_version: str = "0.1.0",
    airflow_pyproject_version: str = "0.1.0",
    airflow_init_version: str = "0.1.0",
    airflow_provider_info_versions: tuple[str, ...] = ("0.1.0",),
    dagster_pyproject_version: str = "0.1.0",
    dagster_init_version: str = "0.1.0",
) -> None:
    (root / "Cargo.toml").write_text(
        "[workspace]\n"
        'members = []\n\n'
        "[workspace.package]\n"
        f'version = "{cargo_version}"\n\n'
        "[workspace.dependencies]\n"
        'async-trait = "0.1.92"\n'
        'serde = { version = "1.0.230", default-features = false }\n'
        f'unbak-types = {{ path = "crates/unbak-types", version = "{workspace_dep_version}" }}\n'
        f"{extra_workspace_deps}",
        encoding="utf-8",
    )
    chart_dir = root / "deploy" / "helm" / "unbak"
    chart_dir.mkdir(parents=True, exist_ok=True)
    (chart_dir / "Chart.yaml").write_text(
        "apiVersion: v2\n"
        "name: unbak\n"
        f"version: {chart_version}\n"
        f'appVersion: "{chart_app_version}"\n',
        encoding="utf-8",
    )
    ui_dir = root / "ui"
    ui_dir.mkdir(parents=True, exist_ok=True)
    (ui_dir / "package.json").write_text(
        json.dumps({"name": "unbak-ui", "version": ui_version}, indent=2) + "\n",
        encoding="utf-8",
    )
    (ui_dir / "package-lock.json").write_text(
        json.dumps(
            {
                "name": "unbak-ui",
                "version": ui_lock_version,
                "lockfileVersion": 3,
                "packages": {
                    "": {
                        "name": "unbak-ui",
                        "version": ui_lock_root_version,
                    }
                },
            },
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )

    sdk_dir = root / "python" / "unbak-sdk"
    sdk_pkg_dir = sdk_dir / "src" / "unbak_sdk"
    sdk_pkg_dir.mkdir(parents=True, exist_ok=True)
    (sdk_dir / "pyproject.toml").write_text(
        '[project]\nname = "unbak-sdk"\n'
        f'version = "{python_sdk_pyproject_version}"\n',
        encoding="utf-8",
    )
    (sdk_pkg_dir / "__init__.py").write_text(
        f'__version__ = "{python_sdk_init_version}"\n',
        encoding="utf-8",
    )

    airflow_dir = root / "python" / "apache-airflow-providers-unbak"
    airflow_pkg_dir = airflow_dir / "src" / "airflow" / "providers" / "unbak"
    airflow_pkg_dir.mkdir(parents=True, exist_ok=True)
    (airflow_dir / "pyproject.toml").write_text(
        '[project]\nname = "apache-airflow-providers-unbak"\n'
        f'version = "{airflow_pyproject_version}"\n',
        encoding="utf-8",
    )
    (airflow_pkg_dir / "__init__.py").write_text(
        f'__version__ = "{airflow_init_version}"\n',
        encoding="utf-8",
    )
    versions_literal = repr(list(airflow_provider_info_versions))
    (airflow_pkg_dir / "get_provider_info.py").write_text(
        "def get_provider_info():\n"
        '    """Return provider metadata."""\n'
        "    return {\n"
        '        "package-name": "apache-airflow-providers-unbak",\n'
        f'        "versions": {versions_literal},\n'
        "    }\n",
        encoding="utf-8",
    )

    dagster_dir = root / "python" / "dagster-unbak"
    dagster_pkg_dir = dagster_dir / "src" / "dagster_unbak"
    dagster_pkg_dir.mkdir(parents=True, exist_ok=True)
    (dagster_dir / "pyproject.toml").write_text(
        '[project]\nname = "dagster-unbak"\n'
        f'version = "{dagster_pyproject_version}"\n',
        encoding="utf-8",
    )
    (dagster_pkg_dir / "__init__.py").write_text(
        f'__version__ = "{dagster_init_version}"\n',
        encoding="utf-8",
    )


class CheckReleaseVersionTest(unittest.TestCase):
    def test_repo_manifests_pass_consistency_mode(self) -> None:
        proc = subprocess.run(
            [sys.executable, str(SCRIPT_PATH)],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, msg=f"stderr: {proc.stderr}")
        self.assertIn("Release version check passed", proc.stdout)

    def test_repo_manifests_include_workspace_deps_and_ui_lockfile(self) -> None:
        versions, errors = check_release_version.read_manifest_versions(
            check_release_version.REPO_ROOT
        )
        self.assertEqual(errors, [])
        self.assertIn("Cargo.toml ([workspace.dependencies].unbak-types.version)", versions)
        self.assertIn("ui/package-lock.json (version)", versions)
        self.assertIn('ui/package-lock.json (packages[""].version)', versions)
        self.assertIn("python/unbak-sdk/pyproject.toml ([project].version)", versions)
        self.assertIn("python/unbak-sdk/src/unbak_sdk/__init__.py (__version__)", versions)
        self.assertIn(
            "python/apache-airflow-providers-unbak/pyproject.toml ([project].version)",
            versions,
        )
        self.assertIn(
            "python/apache-airflow-providers-unbak/src/airflow/providers/unbak/__init__.py (__version__)",
            versions,
        )
        self.assertIn(
            'python/apache-airflow-providers-unbak/src/airflow/providers/unbak/get_provider_info.py (get_provider_info()["versions"][0])',
            versions,
        )
        self.assertIn("python/dagster-unbak/pyproject.toml ([project].version)", versions)
        self.assertIn("python/dagster-unbak/src/dagster_unbak/__init__.py (__version__)", versions)
        # Third-party workspace dependencies must not be included.
        self.assertFalse(
            any("serde" in label or "async-trait" in label for label in versions)
        )

    def test_repo_manifests_pass_expected_version(self) -> None:
        versions, errors = check_release_version.read_manifest_versions(
            check_release_version.REPO_ROOT
        )
        self.assertEqual(errors, [])
        current_version = next(iter(versions.values()))

        for arg in (current_version, f"v{current_version}"):
            with self.subTest(arg=arg):
                proc = subprocess.run(
                    [sys.executable, str(SCRIPT_PATH), arg],
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(proc.returncode, 0, msg=f"stderr: {proc.stderr}")
                self.assertIn(f"matches expected version {current_version}", proc.stdout)

    def test_expected_version_mismatch_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _write_repo_fixture(root)
            proc = subprocess.run(
                [sys.executable, str(SCRIPT_PATH), "--root", str(root), "9.9.9"],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("expected version '9.9.9'", proc.stderr)

    def test_single_file_mismatch_fails_both_modes(self) -> None:
        cases = [
            ("cargo", {"cargo_version": "0.2.0"}, "Cargo.toml ([workspace.package].version)"),
            (
                "workspace_dep",
                {"workspace_dep_version": "0.2.0"},
                "Cargo.toml ([workspace.dependencies].unbak-types.version)",
            ),
            ("chart_version", {"chart_version": "0.2.0"}, "Chart.yaml (version)"),
            ("chart_app_version", {"chart_app_version": "0.2.0"}, "Chart.yaml (appVersion)"),
            ("ui_package", {"ui_version": "0.2.0"}, "ui/package.json (version)"),
            ("ui_lock_version", {"ui_lock_version": "0.2.0"}, "ui/package-lock.json (version)"),
            (
                "ui_lock_root_version",
                {"ui_lock_root_version": "0.2.0"},
                'ui/package-lock.json (packages[""].version)',
            ),
            (
                "python_sdk_pyproject",
                {"python_sdk_pyproject_version": "0.2.0"},
                "python/unbak-sdk/pyproject.toml ([project].version)",
            ),
            (
                "python_sdk_init",
                {"python_sdk_init_version": "0.2.0"},
                "python/unbak-sdk/src/unbak_sdk/__init__.py (__version__)",
            ),
            (
                "airflow_pyproject",
                {"airflow_pyproject_version": "0.2.0"},
                "python/apache-airflow-providers-unbak/pyproject.toml ([project].version)",
            ),
            (
                "airflow_init",
                {"airflow_init_version": "0.2.0"},
                "python/apache-airflow-providers-unbak/src/airflow/providers/unbak/__init__.py (__version__)",
            ),
            (
                "airflow_provider_info",
                {"airflow_provider_info_versions": ("0.2.0",)},
                'python/apache-airflow-providers-unbak/src/airflow/providers/unbak/get_provider_info.py (get_provider_info()["versions"][0])',
            ),
            (
                "dagster_pyproject",
                {"dagster_pyproject_version": "0.2.0"},
                "python/dagster-unbak/pyproject.toml ([project].version)",
            ),
            (
                "dagster_init",
                {"dagster_init_version": "0.2.0"},
                "python/dagster-unbak/src/dagster_unbak/__init__.py (__version__)",
            ),
        ]
        for name, overrides, expected_needle in cases:
            with self.subTest(case=name), tempfile.TemporaryDirectory() as tmpdir:
                root = Path(tmpdir)
                _write_repo_fixture(root, **overrides)

                # Expected-version mode
                _, errors = check_release_version.check_release_versions(root, "0.1.0")
                self.assertTrue(
                    any(expected_needle in e and "0.2.0" in e for e in errors),
                    msg=f"expected mismatch for {name}, got {errors}",
                )

                # Consistency mode
                _, consistency_errors = check_release_version.check_release_versions(root)
                self.assertTrue(
                    any("manifest version mismatch" in e for e in consistency_errors),
                    msg=f"expected consistency error for {name}, got {consistency_errors}",
                )

    def test_empty_expected_version_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _write_repo_fixture(root)
            for bad in ("", "v", "   "):
                with self.subTest(expected=bad):
                    _, errors = check_release_version.check_release_versions(root, bad)
                    self.assertTrue(any("must be non-empty" in e for e in errors))

    def test_missing_manifest_fails(self) -> None:
        for rel_path in (
            Path("ui/package.json"),
            Path("ui/package-lock.json"),
            check_release_version.PYTHON_SDK_PYPROJECT_REL,
            check_release_version.PYTHON_SDK_INIT_REL,
            check_release_version.AIRFLOW_PROVIDER_PYPROJECT_REL,
            check_release_version.AIRFLOW_PROVIDER_INIT_REL,
            check_release_version.AIRFLOW_PROVIDER_INFO_REL,
            check_release_version.DAGSTER_PYPROJECT_REL,
            check_release_version.DAGSTER_INIT_REL,
        ):
            with self.subTest(missing=str(rel_path)), tempfile.TemporaryDirectory() as tmpdir:
                root = Path(tmpdir)
                _write_repo_fixture(root)
                (root / rel_path).unlink()
                _, errors = check_release_version.check_release_versions(root, "0.1.0")
                self.assertTrue(
                    any(str(rel_path) in e for e in errors),
                    msg=f"expected missing file error for {rel_path}, got {errors}",
                )

    def test_missing_version_field_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _write_repo_fixture(root)
            (root / "ui" / "package.json").write_text('{"name": "unbak-ui"}\n', encoding="utf-8")
            _, errors = check_release_version.check_release_versions(root)
            self.assertTrue(any("missing or non-string version" in e for e in errors))

    def test_lockfile_missing_or_malformed_fields_fail(self) -> None:
        cases = [
            (
                "missing_top_level_version",
                {"name": "unbak-ui", "packages": {"": {"version": "0.1.0"}}},
                "ui/package-lock.json version",
            ),
            (
                "missing_packages",
                {"name": "unbak-ui", "version": "0.1.0"},
                'missing or non-object "packages"',
            ),
            (
                "malformed_packages",
                {"name": "unbak-ui", "version": "0.1.0", "packages": []},
                'missing or non-object "packages"',
            ),
            (
                "missing_root_package_entry",
                {"name": "unbak-ui", "version": "0.1.0", "packages": {}},
                'missing or non-object packages[""]',
            ),
            (
                "malformed_root_package_entry",
                {"name": "unbak-ui", "version": "0.1.0", "packages": {"": "bad"}},
                'missing or non-object packages[""]',
            ),
            (
                "missing_root_package_version",
                {"name": "unbak-ui", "version": "0.1.0", "packages": {"": {"name": "unbak-ui"}}},
                'ui/package-lock.json packages[""].version',
            ),
        ]
        for name, lock_payload, expected_needle in cases:
            with self.subTest(case=name), tempfile.TemporaryDirectory() as tmpdir:
                root = Path(tmpdir)
                _write_repo_fixture(root)
                (root / "ui" / "package-lock.json").write_text(
                    json.dumps(lock_payload) + "\n", encoding="utf-8"
                )
                _, errors = check_release_version.check_release_versions(root)
                self.assertTrue(
                    any(expected_needle in e for e in errors),
                    msg=f"expected error containing {expected_needle!r} for {name}, got {errors}",
                )

    def test_workspace_dep_edge_cases(self) -> None:
        # Third-party deps, non-crates/ path deps, and unpinned crates/ path deps are skipped.
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _write_repo_fixture(
                root,
                extra_workspace_deps=(
                    'external-path = { path = "vendor/ext", version = "9.9.9" }\n'
                    'unpinned-internal = { path = "crates/unpinned" }\n'
                ),
            )
            versions, errors = check_release_version.check_release_versions(root, "0.1.0")
            self.assertEqual(errors, [])
            self.assertIn("Cargo.toml ([workspace.dependencies].unbak-types.version)", versions)
            self.assertNotIn(
                "Cargo.toml ([workspace.dependencies].external-path.version)", versions
            )
            self.assertNotIn(
                "Cargo.toml ([workspace.dependencies].unpinned-internal.version)", versions
            )
            self.assertNotIn("Cargo.toml ([workspace.dependencies].serde.version)", versions)
            self.assertNotIn("Cargo.toml ([workspace.dependencies].async-trait.version)", versions)

        # Invalid version on a pinned internal crates/ dependency reports an error.
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _write_repo_fixture(
                root,
                extra_workspace_deps='bad-internal = { path = "crates/bad", version = "" }\n',
            )
            _, errors = check_release_version.check_release_versions(root)
            self.assertTrue(
                any(
                    "Cargo.toml [workspace.dependencies].bad-internal.version" in e
                    and "missing or non-string version" in e
                    for e in errors
                ),
                msg=f"expected invalid workspace dep version error, got {errors}",
            )

    def test_chart_yaml_fallback_parser(self) -> None:
        raw = (
            "apiVersion: v2\n"
            "name: unbak\n"
            "version: 1.2.3 # chart version\n"
            'appVersion: "1.2.3"\n'
            "nested:\n"
            "  version: 9.9.9\n"
        )
        parsed = check_release_version._parse_chart_yaml_fallback(raw)
        self.assertEqual(parsed.get("version"), "1.2.3")
        self.assertEqual(parsed.get("appVersion"), "1.2.3")

    def test_prerelease_version_matching_and_mismatch(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            prerelease = "0.2.0-rc.1"
            _write_repo_fixture(
                root,
                cargo_version=prerelease,
                workspace_dep_version=prerelease,
                chart_version=prerelease,
                chart_app_version=prerelease,
                ui_version=prerelease,
                ui_lock_version=prerelease,
                ui_lock_root_version=prerelease,
                python_sdk_pyproject_version=prerelease,
                python_sdk_init_version=prerelease,
                airflow_pyproject_version=prerelease,
                airflow_init_version=prerelease,
                airflow_provider_info_versions=(prerelease,),
                dagster_pyproject_version=prerelease,
                dagster_init_version=prerelease,
            )

            for expected in (None, prerelease, f"v{prerelease}"):
                with self.subTest(expected=expected):
                    versions, errors = check_release_version.check_release_versions(
                        root, expected
                    )
                    self.assertEqual(errors, [])
                    self.assertTrue(all(v == prerelease for v in versions.values()))

            # Pre-release manifests must reject a stable expected version.
            _, errors = check_release_version.check_release_versions(root, "v0.2.0")
            self.assertTrue(
                any("expected version '0.2.0', found '0.2.0-rc.1'" in e for e in errors),
                msg=f"expected stable-vs-prerelease mismatch error, got {errors}",
            )

        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _write_repo_fixture(
                root,
                cargo_version="0.2.0",
                workspace_dep_version="0.2.0",
                chart_version="0.2.0",
                chart_app_version="0.2.0",
                ui_version="0.2.0",
                ui_lock_version="0.2.0",
                ui_lock_root_version="0.2.0",
                python_sdk_pyproject_version="0.2.0",
                python_sdk_init_version="0.2.0",
                airflow_pyproject_version="0.2.0",
                airflow_init_version="0.2.0",
                airflow_provider_info_versions=("0.2.0",),
                dagster_pyproject_version="0.2.0",
                dagster_init_version="0.2.0",
            )
            # Stable manifests must reject a pre-release expected version.
            _, errors = check_release_version.check_release_versions(root, "v0.2.0-rc.1")
            self.assertTrue(
                any("expected version '0.2.0-rc.1', found '0.2.0'" in e for e in errors),
                msg=f"expected prerelease-vs-stable mismatch error, got {errors}",
            )

    def test_python_pyproject_malformed_or_missing_version_fails(self) -> None:
        cases = [
            ("invalid_toml", "[project\nversion = '0.1.0'\n", "failed to read/parse TOML"),
            ("missing_project_table", "[build-system]\nrequires = []\n", "missing [project] table"),
            ("missing_version", '[project]\nname = "unbak-sdk"\n', "missing or non-string version"),
            ("empty_version", '[project]\nversion = "  "\n', "missing or non-string version"),
            ("non_string_version", "[project]\nversion = 1\n", "missing or non-string version"),
        ]
        for name, content, expected_needle in cases:
            with self.subTest(case=name), tempfile.TemporaryDirectory() as tmpdir:
                root = Path(tmpdir)
                _write_repo_fixture(root)
                (root / check_release_version.PYTHON_SDK_PYPROJECT_REL).write_text(
                    content, encoding="utf-8"
                )
                _, errors = check_release_version.check_release_versions(root)
                self.assertTrue(
                    any(expected_needle in e for e in errors),
                    msg=f"expected error containing {expected_needle!r} for {name}, got {errors}",
                )

    def test_python_init_ast_edge_cases(self) -> None:
        # Annotated __version__: str = "0.1.0" is accepted.
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _write_repo_fixture(root)
            (root / check_release_version.DAGSTER_INIT_REL).write_text(
                '__version__: str = "0.1.0"\n', encoding="utf-8"
            )
            _, errors = check_release_version.check_release_versions(root, "0.1.0")
            self.assertEqual(errors, [])

        bad_cases = [
            ("syntax_error", '__version__ = "0.1.0\n', "failed to read/parse Python AST"),
            ("missing_dunder", 'OTHER = "0.1.0"\n', "missing top-level __version__ assignment"),
            (
                "multiple_dunder",
                '__version__ = "0.1.0"\n__version__ = "0.1.0"\n',
                "multiple top-level __version__ assignments",
            ),
            (
                "dynamic_call",
                'from importlib.metadata import version\n__version__ = version("dagster-unbak")\n',
                "expected string literal assignment",
            ),
            ("non_string_constant", "__version__ = 123\n", "expected string literal assignment"),
            ("empty_string", '__version__ = ""\n', "missing or non-string version"),
        ]
        for name, content, expected_needle in bad_cases:
            with self.subTest(case=name), tempfile.TemporaryDirectory() as tmpdir:
                root = Path(tmpdir)
                _write_repo_fixture(root)
                (root / check_release_version.DAGSTER_INIT_REL).write_text(
                    content, encoding="utf-8"
                )
                _, errors = check_release_version.check_release_versions(root)
                self.assertTrue(
                    any(expected_needle in e for e in errors),
                    msg=f"expected error containing {expected_needle!r} for {name}, got {errors}",
                )

    def test_airflow_provider_info_multi_version_and_malformed_ast(self) -> None:
        # Multi-version history passes when index 0 matches the current release version.
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _write_repo_fixture(
                root,
                cargo_version="0.2.0",
                workspace_dep_version="0.2.0",
                chart_version="0.2.0",
                chart_app_version="0.2.0",
                ui_version="0.2.0",
                ui_lock_version="0.2.0",
                ui_lock_root_version="0.2.0",
                python_sdk_pyproject_version="0.2.0",
                python_sdk_init_version="0.2.0",
                airflow_pyproject_version="0.2.0",
                airflow_init_version="0.2.0",
                airflow_provider_info_versions=("0.2.0", "0.1.0"),
                dagster_pyproject_version="0.2.0",
                dagster_init_version="0.2.0",
            )
            versions, errors = check_release_version.check_release_versions(root, "0.2.0")
            self.assertEqual(errors, [])
            self.assertEqual(
                versions[
                    f'{check_release_version.AIRFLOW_PROVIDER_INFO_REL} (get_provider_info()["versions"][0])'
                ],
                "0.2.0",
            )

        bad_cases = [
            ("syntax_error", "def get_provider_info(:\n", "failed to read/parse Python AST"),
            (
                "missing_function",
                'def other():\n    return {"versions": ["0.1.0"]}\n',
                "expected single top-level get_provider_info() function",
            ),
            (
                "no_return",
                "def get_provider_info():\n    pass\n",
                "must contain a single return dict literal",
            ),
            (
                "dynamic_return",
                'VER = "0.1.0"\ndef get_provider_info():\n    return {"versions": [VER]}\n',
                "must be a static literal dict",
            ),
            (
                "non_dict_return",
                'def get_provider_info():\n    return ["0.1.0"]\n',
                "must return a dict",
            ),
            (
                "missing_versions_key",
                'def get_provider_info():\n    return {"name": "unbak"}\n',
                "must be a non-empty list of strings",
            ),
            (
                "empty_versions_list",
                'def get_provider_info():\n    return {"versions": []}\n',
                "must be a non-empty list of strings",
            ),
            (
                "versions_not_a_list",
                'def get_provider_info():\n    return {"versions": "0.1.0"}\n',
                "must be a non-empty list of strings",
            ),
            (
                "non_string_history_entry",
                'def get_provider_info():\n    return {"versions": ["0.1.0", 123]}\n',
                'get_provider_info()["versions"][1]: missing or non-string version',
            ),
        ]
        for name, content, expected_needle in bad_cases:
            with self.subTest(case=name), tempfile.TemporaryDirectory() as tmpdir:
                root = Path(tmpdir)
                _write_repo_fixture(root)
                (root / check_release_version.AIRFLOW_PROVIDER_INFO_REL).write_text(
                    content, encoding="utf-8"
                )
                _, errors = check_release_version.check_release_versions(root)
                self.assertTrue(
                    any(expected_needle in e for e in errors),
                    msg=f"expected error containing {expected_needle!r} for {name}, got {errors}",
                )

    def test_release_workflow_prerelease_contract(self) -> None:
        release_wf_path = check_release_version.REPO_ROOT / ".github" / "workflows" / "release.yml"
        workflow = yaml.safe_load(release_wf_path.read_text(encoding="utf-8"))
        jobs = workflow["jobs"]

        prepare_outputs = jobs["prepare"]["outputs"]
        self.assertEqual(
            prepare_outputs.get("is_prerelease"),
            "${{ steps.meta.outputs.is_prerelease }}",
        )

        publish_steps = jobs["publish-release"]["steps"]
        publish_step = next(
            (s for s in publish_steps if s.get("name") == "Publish GitHub Release"),
            None,
        )
        self.assertIsNotNone(publish_step, msg="Publish GitHub Release step not found")
        with_cfg = publish_step["with"]
        self.assertEqual(
            with_cfg.get("prerelease"),
            "${{ needs.prepare.outputs.is_prerelease == 'true' }}",
        )
        self.assertNotIn("make_latest", with_cfg)

        meta_step = next(
            (s for s in jobs["prepare"]["steps"] if s.get("id") == "meta"),
            None,
        )
        self.assertIsNotNone(meta_step, msg="prepare.steps[id=meta] not found")
        meta_script = meta_step["run"]

        cases = [
            ("push", "refs/tags/v0.2.0", "v0.2.0", "true", "false", "0.2.0"),
            ("push", "refs/tags/v0.2.0-rc.1", "v0.2.0-rc.1", "true", "true", "0.2.0-rc.1"),
            (
                "push",
                "refs/tags/v0.2.0-alpha.1+2026-12-16",
                "v0.2.0-alpha.1+2026-12-16",
                "true",
                "true",
                "0.2.0-alpha.1+2026-12-16",
            ),
            (
                "push",
                "refs/tags/v0.2.0+2026-12-16",
                "v0.2.0+2026-12-16",
                "true",
                "false",
                "0.2.0+2026-12-16",
            ),
            ("workflow_dispatch", "refs/heads/main", "main", "false", "true", "0.0.0-dryrun.abcdef012345"),
        ]
        for event_name, ref, ref_name, exp_release, exp_prerelease, exp_version in cases:
            with self.subTest(event=event_name, ref=ref), tempfile.TemporaryDirectory() as tmpdir:
                gh_output = Path(tmpdir) / "github_output"
                env = os.environ.copy()
                env.update(
                    {
                        "EVENT_NAME": event_name,
                        "REF": ref,
                        "REF_NAME": ref_name,
                        "SHA": "abcdef0123456789abcdef0123456789abcdef01",
                        "REPO_OWNER": "ExampleOwner",
                        "GITHUB_OUTPUT": str(gh_output),
                    }
                )
                proc = subprocess.run(
                    ["bash", "-c", meta_script],
                    env=env,
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(proc.returncode, 0, msg=f"stderr: {proc.stderr}")
                parsed_outputs = dict(
                    line.split("=", 1)
                    for line in gh_output.read_text(encoding="utf-8").splitlines()
                    if "=" in line
                )
                self.assertEqual(parsed_outputs.get("is_release"), exp_release)
                self.assertEqual(parsed_outputs.get("is_prerelease"), exp_prerelease)
                self.assertEqual(parsed_outputs.get("version"), exp_version)
                self.assertEqual(parsed_outputs.get("owner"), "exampleowner")


if __name__ == "__main__":
    unittest.main()
