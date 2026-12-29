#!/usr/bin/env python3
"""Unit tests for .github/scripts/check_toolchain_sync.py."""

from __future__ import annotations

import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
SCRIPT_PATH = SCRIPT_DIR / "check_toolchain_sync.py"
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import check_toolchain_sync  # noqa: E402

SAMPLE_DIGEST = "sha256:" + ("a" * 64)


def _write_repo_fixture(
    root: Path,
    *,
    toolchain_channel: str = "1.100.0",
    cargo_rust_version: str = "1.100.0",
    dockerfile_rust_version: str = "1.100.0",
    compose_build_version: str = "1.100.0",
    compose_server_version: str = "1.100.0",
    compose_rustup_toolchain: str = "1.100.0",
    compose_env_as_list: bool = False,
    ci_toolchain: str | None = "1.100.0",
    include_ci_rust_path_step: bool = True,
    ci_rust_path_before_toolchain: bool = True,
    include_ci_rustc_verify_step: bool = True,
    ci_rustc_verify_after_toolchain: bool = True,
    ci_fuzz_toolchain: str = "nightly-2026-12-24",
    ci_fuzz_cargo_toolchain: str = "nightly-2026-12-24",
    nightly_toolchain: str = "1.100.0",
    nightly_fuzz_toolchain: str = "nightly-2026-12-24",
    nightly_fuzz_cargo_toolchain: str = "nightly-2026-12-24",
    release_toolchain: str = "1.100.0",
    release_zig_version: str | None = "0.17.0",
    include_zig_step: bool = True,
    release_install_tool: str | None = "cargo-zigbuild@0.25.1",
    include_install_action_step: bool = True,
    migrations: tuple[str, ...] = ("0001_initial.up.sql", "0002_extra.up.sql"),
    mounted_migrations: tuple[str, ...] | None = None,
) -> None:
    (root / "rust-toolchain.toml").write_text(
        "[toolchain]\n"
        f'channel = "{toolchain_channel}"\n'
        'components = ["rustfmt", "clippy"]\n'
        'profile = "minimal"\n',
        encoding="utf-8",
    )
    (root / "Cargo.toml").write_text(
        "[workspace]\n"
        'members = []\n\n'
        "[workspace.package]\n"
        'version = "0.1.0"\n'
        f'rust-version = "{cargo_rust_version}"\n',
        encoding="utf-8",
    )
    (root / "Dockerfile").write_text(
        f"ARG RUST_IMAGE=rust:{dockerfile_rust_version}-bookworm@{SAMPLE_DIGEST}\n"
        "FROM ${RUST_IMAGE} AS build\n",
        encoding="utf-8",
    )

    migrations_dir = root / "migrations"
    migrations_dir.mkdir(parents=True, exist_ok=True)
    for name in migrations:
        (migrations_dir / name).write_text("-- up\n", encoding="utf-8")

    mounted = migrations if mounted_migrations is None else mounted_migrations
    volume_lines = ["      - postgres_data:/var/lib/postgresql"]
    for name in mounted:
        volume_lines.append(
            f"      - ../migrations/{name}:/docker-entrypoint-initdb.d/{name}:ro"
        )

    if compose_env_as_list:
        env_block = (
            "    environment:\n"
            f'      - "RUSTUP_TOOLCHAIN={compose_rustup_toolchain}"\n'
        )
    else:
        env_block = (
            "    environment:\n"
            f'      RUSTUP_TOOLCHAIN: "{compose_rustup_toolchain}"\n'
        )

    deploy_dir = root / "deploy"
    deploy_dir.mkdir(parents=True, exist_ok=True)
    (deploy_dir / "docker-compose.yml").write_text(
        "services:\n"
        "  postgres:\n"
        f"    image: postgres:19-alpine@{SAMPLE_DIGEST}\n"
        "    volumes:\n"
        + "\n".join(volume_lines)
        + "\n"
        "  unbak-build:\n"
        f"    image: rust:{compose_build_version}-bookworm@{SAMPLE_DIGEST}\n"
        + env_block
        + "  unbak-server:\n"
        f"    image: rust:{compose_server_version}-bookworm@{SAMPLE_DIGEST}\n",
        encoding="utf-8",
    )

    wf_dir = root / ".github" / "workflows"
    wf_dir.mkdir(parents=True, exist_ok=True)

    ci_with_block = (
        f"        with:\n          toolchain: {ci_toolchain}\n"
        if ci_toolchain is not None
        else ""
    )
    ci_path_step = (
        "      - name: Prepend rustup shims to PATH\n"
        "        run: |\n"
        '          cargo_bin="${CARGO_HOME:-$HOME/.cargo}/bin"\n'
        '          [ -d "$cargo_bin" ]\n'
        '          echo "$cargo_bin" >> "$GITHUB_PATH"\n'
    )
    ci_toolchain_step = (
        "      - uses: dtolnay/rust-toolchain@d915a31d3cb64096b97269d1c7dd6373c82e7d31\n"
        f"{ci_with_block}"
    )
    ci_verify_step = (
        "      - name: Verify active rustc version\n"
        "        run: |\n"
        "          grep -q 'channel' rust-toolchain.toml\n"
        "          rustc --version\n"
    )
    ci_rust_steps: list[str] = []
    if include_ci_rust_path_step and ci_rust_path_before_toolchain:
        ci_rust_steps.append(ci_path_step)
    if include_ci_rustc_verify_step and not ci_rustc_verify_after_toolchain:
        ci_rust_steps.append(ci_verify_step)
    ci_rust_steps.append(ci_toolchain_step)
    if include_ci_rust_path_step and not ci_rust_path_before_toolchain:
        ci_rust_steps.append(ci_path_step)
    if include_ci_rustc_verify_step and ci_rustc_verify_after_toolchain:
        ci_rust_steps.append(ci_verify_step)

    (wf_dir / "ci.yml").write_text(
        "name: CI\n"
        "jobs:\n"
        "  rust:\n"
        "    steps:\n"
        + "".join(ci_rust_steps)
        + "  fuzz:\n"
        "    steps:\n"
        "      - uses: dtolnay/rust-toolchain@d915a31d3cb64096b97269d1c7dd6373c82e7d31\n"
        "        with:\n"
        f"          toolchain: {ci_fuzz_toolchain}\n"
        "      - name: Run fuzz target\n"
        f"        run: cargo +{ci_fuzz_cargo_toolchain} fuzz run mssql_container -- -max_total_time=60\n",
        encoding="utf-8",
    )
    (wf_dir / "nightly.yml").write_text(
        "name: Nightly\n"
        "jobs:\n"
        "  integration-full:\n"
        "    steps:\n"
        "      - uses: dtolnay/rust-toolchain@d915a31d3cb64096b97269d1c7dd6373c82e7d31\n"
        "        with:\n"
        f"          toolchain: {nightly_toolchain}\n"
        "  fuzz-long:\n"
        "    steps:\n"
        "      - uses: dtolnay/rust-toolchain@d915a31d3cb64096b97269d1c7dd6373c82e7d31\n"
        "        with:\n"
        f"          toolchain: {nightly_fuzz_toolchain}\n"
        "      - name: Run fuzz target\n"
        f"        run: cargo +{nightly_fuzz_cargo_toolchain} fuzz run mssql_container -- -max_total_time=600\n",
        encoding="utf-8",
    )
    zig_step_block = ""
    if include_zig_step:
        zig_with_block = (
            f"        with:\n          version: {release_zig_version}\n"
            if release_zig_version is not None
            else ""
        )
        zig_step_block = (
            "      - uses: mlugg/setup-zig@d1434d08867e3ee9daa34448df10607b98908d29\n"
            f"{zig_with_block}"
        )
    install_step_block = ""
    if include_install_action_step:
        install_with_block = (
            f"        with:\n          tool: {release_install_tool}\n"
            if release_install_tool is not None
            else ""
        )
        install_step_block = (
            "      - uses: taiki-e/install-action@f3a5dec8ce3745cc672898b7480dc5425573cb87\n"
            f"{install_with_block}"
        )
    (wf_dir / "release.yml").write_text(
        "name: Release\n"
        "jobs:\n"
        "  build-binaries:\n"
        "    steps:\n"
        "      - uses: dtolnay/rust-toolchain@d915a31d3cb64096b97269d1c7dd6373c82e7d31\n"
        "        with:\n"
        f"          toolchain: {release_toolchain}\n"
        f"{zig_step_block}"
        f"{install_step_block}",
        encoding="utf-8",
    )


class CheckToolchainSyncTest(unittest.TestCase):
    def test_repo_passes(self) -> None:
        proc = subprocess.run(
            [sys.executable, str(SCRIPT_PATH)],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, msg=f"stderr: {proc.stderr}")
        self.assertIn("Toolchain sync check passed", proc.stdout)

    def test_valid_fixture_passes_with_dict_and_list_env(self) -> None:
        for env_as_list in (False, True):
            with self.subTest(env_as_list=env_as_list):
                with tempfile.TemporaryDirectory() as tmp:
                    root = Path(tmp)
                    _write_repo_fixture(root, compose_env_as_list=env_as_list)
                    expected, pins, migrations, errors = (
                        check_toolchain_sync.check_toolchain_sync(root)
                    )
                    self.assertEqual(expected, "1.100.0")
                    self.assertEqual(errors, [])
                    self.assertGreaterEqual(pins, 8)
                    self.assertEqual(migrations, 2)

    def test_cargo_rust_version_drift_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_repo_fixture(root, cargo_rust_version="1.99.0")
            _, _, _, errors = check_toolchain_sync.check_toolchain_sync(root)
            self.assertTrue(
                any("Cargo.toml" in e and "1.99.0" in e for e in errors),
                msg=f"unexpected errors: {errors}",
            )

    def test_dockerfile_rust_image_drift_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_repo_fixture(root, dockerfile_rust_version="1.100.1")
            _, _, _, errors = check_toolchain_sync.check_toolchain_sync(root)
            self.assertTrue(
                any("Dockerfile" in e and "1.100.1" in e for e in errors),
                msg=f"unexpected errors: {errors}",
            )

    def test_compose_service_image_drift_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_repo_fixture(root, compose_server_version="1.100.1")
            _, _, _, errors = check_toolchain_sync.check_toolchain_sync(root)
            self.assertTrue(
                any(
                    "deploy/docker-compose.yml" in e
                    and "unbak-server" in e
                    and "1.100.1" in e
                    for e in errors
                ),
                msg=f"unexpected errors: {errors}",
            )

    def test_compose_rustup_toolchain_drift_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_repo_fixture(root, compose_rustup_toolchain="1.99.0")
            _, _, _, errors = check_toolchain_sync.check_toolchain_sync(root)
            self.assertTrue(
                any(
                    "deploy/docker-compose.yml" in e
                    and "RUSTUP_TOOLCHAIN" in e
                    and "1.99.0" in e
                    for e in errors
                ),
                msg=f"unexpected errors: {errors}",
            )

    def test_workflow_drift_fails_for_each_workflow(self) -> None:
        cases = (
            ("ci.yml", {"ci_toolchain": "1.100.1"}),
            ("nightly.yml", {"nightly_toolchain": "1.100.1"}),
            ("release.yml", {"release_toolchain": "1.100.1"}),
        )
        for wf_name, kwargs in cases:
            with self.subTest(workflow=wf_name):
                with tempfile.TemporaryDirectory() as tmp:
                    root = Path(tmp)
                    _write_repo_fixture(root, **kwargs)
                    _, _, _, errors = check_toolchain_sync.check_toolchain_sync(root)
                    self.assertTrue(
                        any(wf_name in e and "1.100.1" in e for e in errors),
                        msg=f"unexpected errors: {errors}",
                    )

    def test_workflow_missing_toolchain_pin_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_repo_fixture(root, ci_toolchain=None)
            _, _, _, errors = check_toolchain_sync.check_toolchain_sync(root)
            self.assertTrue(
                any("ci.yml" in e and "missing pinned" in e for e in errors),
                msg=f"unexpected errors: {errors}",
            )

    def test_ci_rust_job_guardrails_valid_passes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_repo_fixture(
                root,
                include_ci_rust_path_step=True,
                ci_rust_path_before_toolchain=True,
                include_ci_rustc_verify_step=True,
                ci_rustc_verify_after_toolchain=True,
            )
            _, _, _, errors = check_toolchain_sync.check_toolchain_sync(root)
            self.assertEqual(errors, [])

    def test_ci_rust_job_missing_github_path_prepend_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_repo_fixture(root, include_ci_rust_path_step=False)
            _, _, _, errors = check_toolchain_sync.check_toolchain_sync(root)
            self.assertTrue(
                any("ci.yml" in e and "$GITHUB_PATH" in e for e in errors),
                msg=f"unexpected errors: {errors}",
            )

    def test_ci_rust_job_github_path_prepend_after_toolchain_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_repo_fixture(root, ci_rust_path_before_toolchain=False)
            _, _, _, errors = check_toolchain_sync.check_toolchain_sync(root)
            self.assertTrue(
                any(
                    "ci.yml" in e
                    and "$GITHUB_PATH" in e
                    and "before dtolnay/rust-toolchain" in e
                    for e in errors
                ),
                msg=f"unexpected errors: {errors}",
            )

    def test_ci_rust_job_missing_rustc_version_check_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_repo_fixture(root, include_ci_rustc_verify_step=False)
            _, _, _, errors = check_toolchain_sync.check_toolchain_sync(root)
            self.assertTrue(
                any("ci.yml" in e and "rustc --version" in e for e in errors),
                msg=f"unexpected errors: {errors}",
            )

    def test_ci_rust_job_rustc_version_check_before_toolchain_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_repo_fixture(root, ci_rustc_verify_after_toolchain=False)
            _, _, _, errors = check_toolchain_sync.check_toolchain_sync(root)
            self.assertTrue(
                any(
                    "ci.yml" in e
                    and "rustc --version" in e
                    and "after dtolnay/rust-toolchain" in e
                    for e in errors
                ),
                msg=f"unexpected errors: {errors}",
            )

    def test_workflow_bare_nightly_pin_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_repo_fixture(root, ci_fuzz_toolchain="nightly")
            _, _, _, errors = check_toolchain_sync.check_toolchain_sync(root)
            self.assertTrue(
                any("ci.yml" in e and "nightly-YYYY-MM-DD" in e and "'nightly'" in e for e in errors),
                msg=f"unexpected errors: {errors}",
            )

    def test_workflow_malformed_nightly_date_fails(self) -> None:
        for bad_nightly in (
            "nightly-2026-1-1",
            "nightly-latest",
            "nightly-2026-02-30",
            "nightly-2026-13-01",
            "nightly-2026-12-24-x86_64",
        ):
            with self.subTest(bad_nightly=bad_nightly):
                with tempfile.TemporaryDirectory() as tmp:
                    root = Path(tmp)
                    _write_repo_fixture(root, ci_fuzz_toolchain=bad_nightly)
                    _, _, _, errors = check_toolchain_sync.check_toolchain_sync(root)
                    self.assertTrue(
                        any("ci.yml" in e and bad_nightly in e for e in errors),
                        msg=f"unexpected errors: {errors}",
                    )

    def test_workflow_cross_workflow_nightly_drift_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_repo_fixture(
                root,
                ci_fuzz_toolchain="nightly-2026-12-24",
                ci_fuzz_cargo_toolchain="nightly-2026-12-24",
                nightly_fuzz_toolchain="nightly-2026-12-25",
                nightly_fuzz_cargo_toolchain="nightly-2026-12-25",
            )
            _, _, _, errors = check_toolchain_sync.check_toolchain_sync(root)
            self.assertTrue(
                any(
                    "drifted across workflows" in e
                    and "nightly-2026-12-24" in e
                    and "nightly-2026-12-25" in e
                    for e in errors
                ),
                msg=f"unexpected errors: {errors}",
            )

    def test_workflow_bare_or_mismatched_cargo_nightly_invocation_fails(self) -> None:
        with self.subTest(case="bare_cargo_nightly"):
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                _write_repo_fixture(root, ci_fuzz_cargo_toolchain="nightly")
                _, _, _, errors = check_toolchain_sync.check_toolchain_sync(root)
                self.assertTrue(
                    any("ci.yml" in e and "cargo +nightly" in e for e in errors),
                    msg=f"unexpected errors: {errors}",
                )

        with self.subTest(case="mismatched_cargo_nightly_date"):
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                _write_repo_fixture(root, nightly_fuzz_cargo_toolchain="nightly-2026-12-23")
                _, _, _, errors = check_toolchain_sync.check_toolchain_sync(root)
                self.assertTrue(
                    any(
                        "nightly.yml" in e
                        and "cargo +nightly-2026-12-23" in e
                        and "nightly-2026-12-24" in e
                        for e in errors
                    ),
                    msg=f"unexpected errors: {errors}",
                )

    def test_workflow_without_zig_step_passes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_repo_fixture(root, include_zig_step=False)
            _, _, _, errors = check_toolchain_sync.check_toolchain_sync(root)
            self.assertEqual(errors, [])

    def test_workflow_missing_or_empty_zig_version_fails(self) -> None:
        for raw_version in (None, '""', "null", "true"):
            with self.subTest(release_zig_version=raw_version):
                with tempfile.TemporaryDirectory() as tmp:
                    root = Path(tmp)
                    _write_repo_fixture(root, release_zig_version=raw_version)
                    _, _, _, errors = check_toolchain_sync.check_toolchain_sync(root)
                    self.assertTrue(
                        any(
                            "release.yml" in e
                            and "mlugg/setup-zig" in e
                            and "missing pinned" in e
                            for e in errors
                        ),
                        msg=f"unexpected errors: {errors}",
                    )

    def test_workflow_non_semver_zig_version_fails(self) -> None:
        for bad_version in ("latest", "master", "nightly", "0.17.0-dev.1", "0.17"):
            with self.subTest(release_zig_version=bad_version):
                with tempfile.TemporaryDirectory() as tmp:
                    root = Path(tmp)
                    _write_repo_fixture(root, release_zig_version=bad_version)
                    _, _, _, errors = check_toolchain_sync.check_toolchain_sync(root)
                    self.assertTrue(
                        any(
                            "release.yml" in e
                            and "mlugg/setup-zig" in e
                            and bad_version in e
                            for e in errors
                        ),
                        msg=f"unexpected errors: {errors}",
                    )

    def test_missing_migration_mount_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_repo_fixture(
                root,
                migrations=("0001_initial.up.sql", "0002_extra.up.sql"),
                mounted_migrations=("0001_initial.up.sql",),
            )
            _, _, _, errors = check_toolchain_sync.check_toolchain_sync(root)
            self.assertTrue(
                any("missing mount" in e and "0002_extra.up.sql" in e for e in errors),
                msg=f"unexpected errors: {errors}",
            )

    def test_stale_migration_mount_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_repo_fixture(
                root,
                migrations=("0001_initial.up.sql",),
                mounted_migrations=("0001_initial.up.sql", "0099_removed.up.sql"),
            )
            _, _, _, errors = check_toolchain_sync.check_toolchain_sync(root)
            self.assertTrue(
                any("stale mount" in e and "0099_removed.up.sql" in e for e in errors),
                msg=f"unexpected errors: {errors}",
            )

    def test_cli_exits_nonzero_on_drift(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_repo_fixture(root, dockerfile_rust_version="1.99.0")
            proc = subprocess.run(
                [sys.executable, str(SCRIPT_PATH), "--root", str(root)],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 1)
            self.assertIn("ERROR:", proc.stderr)
            self.assertIn("Dockerfile", proc.stderr)

    def test_composite_action_matching_nightly_passes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_repo_fixture(root)
            action_dir = root / ".github" / "actions" / "run-fuzz-target"
            action_dir.mkdir(parents=True)
            (action_dir / "action.yml").write_text(
                "name: Run fuzz\n"
                "runs:\n"
                "  using: composite\n"
                "  steps:\n"
                "    - uses: dtolnay/rust-toolchain@d915a31d3cb64096b97269d1c7dd6373c82e7d31\n"
                "      with:\n"
                "        toolchain: nightly-2026-12-24\n"
                "    - name: Run fuzz target\n"
                "      shell: bash\n"
                "      run: cargo +nightly-2026-12-24 fuzz run mssql_container\n",
                encoding="utf-8",
            )
            _, _, _, errors = check_toolchain_sync.check_toolchain_sync(root)
            self.assertEqual(errors, [])

    def test_composite_action_mismatched_cargo_nightly_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_repo_fixture(root)
            action_dir = root / ".github" / "actions" / "run-fuzz-target"
            action_dir.mkdir(parents=True)
            (action_dir / "action.yml").write_text(
                "name: Run fuzz\n"
                "runs:\n"
                "  using: composite\n"
                "  steps:\n"
                "    - uses: dtolnay/rust-toolchain@d915a31d3cb64096b97269d1c7dd6373c82e7d31\n"
                "      with:\n"
                "        toolchain: nightly-2026-12-24\n"
                "    - name: Run fuzz target\n"
                "      shell: bash\n"
                "      run: cargo +nightly-2026-12-23 fuzz run mssql_container\n",
                encoding="utf-8",
            )
            _, _, _, errors = check_toolchain_sync.check_toolchain_sync(root)
            self.assertTrue(
                any(
                    "run-fuzz-target/action.yml" in e
                    and "cargo +nightly-2026-12-23" in e
                    and "nightly-2026-12-24" in e
                    for e in errors
                ),
                msg=f"unexpected errors: {errors}",
            )

    def test_composite_action_nightly_drift_vs_workflow_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_repo_fixture(root)
            action_dir = root / ".github" / "actions" / "run-fuzz-target"
            action_dir.mkdir(parents=True)
            (action_dir / "action.yml").write_text(
                "name: Run fuzz\n"
                "runs:\n"
                "  using: composite\n"
                "  steps:\n"
                "    - uses: dtolnay/rust-toolchain@d915a31d3cb64096b97269d1c7dd6373c82e7d31\n"
                "      with:\n"
                "        toolchain: nightly-2026-12-25\n"
                "    - name: Run fuzz target\n"
                "      shell: bash\n"
                "      run: cargo +nightly-2026-12-25 fuzz run mssql_container\n",
                encoding="utf-8",
            )
            _, _, _, errors = check_toolchain_sync.check_toolchain_sync(root)
            self.assertTrue(
                any(
                    "drifted across workflows" in e
                    and "run-fuzz-target/action.yml" in e
                    and "nightly-2026-12-25" in e
                    for e in errors
                ),
                msg=f"unexpected errors: {errors}",
            )

    def test_composite_action_bad_zig_version_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_repo_fixture(root)
            action_dir = root / ".github" / "actions" / "zig-helper"
            action_dir.mkdir(parents=True)
            (action_dir / "action.yaml").write_text(
                "name: Zig helper\n"
                "runs:\n"
                "  using: composite\n"
                "  steps:\n"
                "    - uses: mlugg/setup-zig@d1434d08867e3ee9daa34448df10607b98908d29\n"
                "      with:\n"
                "        version: latest\n",
                encoding="utf-8",
            )
            _, _, _, errors = check_toolchain_sync.check_toolchain_sync(root)
            self.assertTrue(
                any(
                    "zig-helper/action.yaml" in e
                    and "mlugg/setup-zig" in e
                    and "latest" in e
                    for e in errors
                ),
                msg=f"unexpected errors: {errors}",
            )

    def test_workflow_without_install_action_step_passes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_repo_fixture(root, include_install_action_step=False)
            _, _, _, errors = check_toolchain_sync.check_toolchain_sync(root)
            self.assertEqual(errors, [])

    def test_workflow_valid_install_action_pins_pass(self) -> None:
        for tool_spec in (
            "cargo-zigbuild@0.25.1",
            '"cargo-zigbuild@0.25.1, cargo-cyclonedx@0.5.10"',
            '" cargo-zigbuild@0.25.1 , cargo-fuzz@0.13.2 "',
        ):
            with self.subTest(release_install_tool=tool_spec):
                with tempfile.TemporaryDirectory() as tmp:
                    root = Path(tmp)
                    _write_repo_fixture(root, release_install_tool=tool_spec)
                    _, _, _, errors = check_toolchain_sync.check_toolchain_sync(root)
                    self.assertEqual(errors, [])

    def test_workflow_missing_or_empty_install_action_tool_fails(self) -> None:
        for raw_tool in (None, '""', '"   "', "null", "true", "false"):
            with self.subTest(release_install_tool=raw_tool):
                with tempfile.TemporaryDirectory() as tmp:
                    root = Path(tmp)
                    _write_repo_fixture(root, release_install_tool=raw_tool)
                    _, _, _, errors = check_toolchain_sync.check_toolchain_sync(root)
                    self.assertTrue(
                        any(
                            "release.yml" in e
                            and "taiki-e/install-action" in e
                            and "missing pinned" in e
                            for e in errors
                        ),
                        msg=f"unexpected errors: {errors}",
                    )

    def test_workflow_unpinned_or_non_semver_install_action_tool_fails(self) -> None:
        for bad_tool, expected_fragment in (
            ("cargo-zigbuild", "cargo-zigbuild"),
            ('"cargo-zigbuild@0.25.1, cargo-cyclonedx"', "cargo-cyclonedx"),
            ("cargo-zigbuild@latest", "cargo-zigbuild@latest"),
            ("cargo-zigbuild@v0.25.1", "cargo-zigbuild@v0.25.1"),
            ("cargo-zigbuild@0.25", "cargo-zigbuild@0.25"),
            ("cargo-zigbuild@0.25.1-rc.1", "cargo-zigbuild@0.25.1-rc.1"),
            ('"@0.25.1"', "@0.25.1"),
            ('"cargo-zigbuild@"', "cargo-zigbuild@"),
            ('"cargo-zigbuild @ 0.25.1"', "cargo-zigbuild @ 0.25.1"),
        ):
            with self.subTest(release_install_tool=bad_tool):
                with tempfile.TemporaryDirectory() as tmp:
                    root = Path(tmp)
                    _write_repo_fixture(root, release_install_tool=bad_tool)
                    _, _, _, errors = check_toolchain_sync.check_toolchain_sync(root)
                    self.assertTrue(
                        any(
                            "release.yml" in e
                            and "taiki-e/install-action" in e
                            and expected_fragment in e
                            for e in errors
                        ),
                        msg=f"unexpected errors: {errors}",
                    )

    def test_workflow_empty_comma_segment_install_action_tool_fails(self) -> None:
        for bad_tool in (
            '"cargo-zigbuild@0.25.1,"',
            '",cargo-zigbuild@0.25.1"',
            '"cargo-zigbuild@0.25.1,,cargo-cyclonedx@0.5.10"',
            '"cargo-zigbuild@0.25.1,   "',
        ):
            with self.subTest(release_install_tool=bad_tool):
                with tempfile.TemporaryDirectory() as tmp:
                    root = Path(tmp)
                    _write_repo_fixture(root, release_install_tool=bad_tool)
                    _, _, _, errors = check_toolchain_sync.check_toolchain_sync(root)
                    self.assertTrue(
                        any(
                            "release.yml" in e
                            and "taiki-e/install-action" in e
                            and "empty comma-separated entry" in e
                            for e in errors
                        ),
                        msg=f"unexpected errors: {errors}",
                    )

    def test_composite_action_unpinned_install_action_tool_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _write_repo_fixture(root)
            action_dir = root / ".github" / "actions" / "run-fuzz-target"
            action_dir.mkdir(parents=True)
            (action_dir / "action.yml").write_text(
                "name: Run fuzz\n"
                "runs:\n"
                "  using: composite\n"
                "  steps:\n"
                "    - uses: taiki-e/install-action@f3a5dec8ce3745cc672898b7480dc5425573cb87\n"
                "      with:\n"
                "        tool: cargo-fuzz\n",
                encoding="utf-8",
            )
            _, _, _, errors = check_toolchain_sync.check_toolchain_sync(root)
            self.assertTrue(
                any(
                    "run-fuzz-target/action.yml" in e
                    and "taiki-e/install-action" in e
                    and "cargo-fuzz" in e
                    for e in errors
                ),
                msg=f"unexpected errors: {errors}",
            )


if __name__ == "__main__":
    unittest.main()
