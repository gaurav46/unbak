#!/usr/bin/env python3
"""Unit tests for .github/scripts/check_release_version.py."""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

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
        for rel_path in (Path("ui/package.json"), Path("ui/package-lock.json")):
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


if __name__ == "__main__":
    unittest.main()
