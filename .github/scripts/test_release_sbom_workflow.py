#!/usr/bin/env python3
"""Contract tests for per-architecture container SPDX SBOMs and cross-target Cargo SBOMs in release.yml."""

from __future__ import annotations

import subprocess
import tempfile
import unittest
from pathlib import Path

import yaml

REPO_ROOT = Path(__file__).resolve().parents[2]
RELEASE_WORKFLOW_PATH = REPO_ROOT / ".github" / "workflows" / "release.yml"
STAGE_RELEASE_DIST_ACTION_PATH = (
    REPO_ROOT / ".github" / "actions" / "stage-release-dist" / "action.yml"
)


def _load_release_workflow() -> dict:
    return yaml.safe_load(RELEASE_WORKFLOW_PATH.read_text(encoding="utf-8"))


def _load_stage_release_dist_action() -> dict:
    return yaml.safe_load(STAGE_RELEASE_DIST_ACTION_PATH.read_text(encoding="utf-8"))


def _create_dist_fixtures(
    dist_dir: Path,
    *,
    sbom_names: list[str],
    version: str = "0.1.0",
) -> None:
    dist_dir.mkdir(parents=True, exist_ok=True)
    (dist_dir / f"unbak-{version}-x86_64-unknown-linux-gnu.tar.gz").write_bytes(b"bin-linux")
    (dist_dir / f"unbak-{version}-x86_64-pc-windows-gnu.zip").write_bytes(b"bin-win")
    (dist_dir / f"unbak-{version}.tgz").write_bytes(b"helm-chart")
    for name in sbom_names:
        (dist_dir / name).write_text('{"sbom": true}\n', encoding="utf-8")


VALID_SEVEN_SBOMS = [
    "unbak-cli-0.1.0.cdx.json",
    "unbak-server-0.1.0.cdx.json",
    "unbak-worker-0.1.0.cdx.json",
    "unbak-server-0.1.0-linux-amd64-container.spdx.json",
    "unbak-server-0.1.0-linux-arm64-container.spdx.json",
    "unbak-worker-0.1.0-linux-amd64-container.spdx.json",
    "unbak-worker-0.1.0-linux-arm64-container.spdx.json",
]


class ReleaseSbomWorkflowTest(unittest.TestCase):
    def test_cargo_sbom_job_uses_target_all_and_read_only_permissions(self) -> None:
        workflow = _load_release_workflow()
        self.assertEqual(workflow.get("permissions"), {"contents": "read"})

        sbom_job = workflow["jobs"]["sbom"]
        # Inherits top-level read-only contents permission unless explicitly overridden.
        if "permissions" in sbom_job:
            self.assertEqual(sbom_job["permissions"], {"contents": "read"})

        gen_step = next(
            (
                s
                for s in sbom_job["steps"]
                if s.get("name") == "Generate CycloneDX SBOMs for deployable crates"
            ),
            None,
        )
        self.assertIsNotNone(gen_step, msg="Cargo CycloneDX generation step not found")
        run_script = gen_step["run"]
        self.assertIn(
            "cargo cyclonedx --format json --spec-version 1.5 --all --target all",
            run_script,
        )

    def test_build_containers_generates_per_arch_spdx_sboms_without_qemu(self) -> None:
        workflow = _load_release_workflow()
        job = workflow["jobs"]["build-containers"]
        self.assertEqual(job.get("permissions"), {"contents": "read"})

        steps = job["steps"]
        # Ensure QEMU setup is not introduced.
        for step in steps:
            uses = step.get("uses", "")
            self.assertNotIn("setup-qemu-action", uses)

        sbom_steps = [
            s for s in steps if s.get("uses", "").startswith("anchore/sbom-action@")
        ]
        self.assertEqual(
            len(sbom_steps),
            2,
            msg=f"Expected 2 anchore/sbom-action steps (amd64 + arm64), found {len(sbom_steps)}",
        )

        by_platform: dict[str, dict] = {}
        for step in sbom_steps:
            platform = step.get("env", {}).get("SYFT_PLATFORM")
            self.assertIn(platform, {"linux/amd64", "linux/arm64"})
            by_platform[platform] = step

        self.assertEqual(set(by_platform.keys()), {"linux/amd64", "linux/arm64"})
        for platform, arch in (("linux/amd64", "amd64"), ("linux/arm64", "arm64")):
            with_cfg = by_platform[platform]["with"]
            self.assertEqual(with_cfg.get("image"), "oci-archive:oci-out/${{ matrix.image }}.tar")
            self.assertEqual(with_cfg.get("format"), "spdx-json")
            self.assertEqual(
                with_cfg.get("output-file"),
                f"sbom-out/${{{{ matrix.image }}}}-${{{{ needs.prepare.outputs.version }}}}-linux-{arch}-container.spdx.json",
            )
            self.assertFalse(with_cfg.get("upload-artifact"))
            self.assertFalse(with_cfg.get("upload-release-assets"))

    def test_bundle_dry_run_and_publish_release_enforce_seven_sboms(self) -> None:
        workflow = _load_release_workflow()

        self.assertEqual(
            workflow["jobs"]["bundle-dry-run"].get("permissions"),
            {"contents": "read"},
        )

        for job_name in ("bundle-dry-run", "publish-release"):
            steps = workflow["jobs"][job_name]["steps"]
            checkout_idx = next(
                (
                    i
                    for i, s in enumerate(steps)
                    if s.get("uses", "").startswith("actions/checkout@")
                ),
                None,
            )
            self.assertIsNotNone(
                checkout_idx,
                msg=f"actions/checkout missing in {job_name}",
            )
            self.assertIs(
                steps[checkout_idx].get("with", {}).get("persist-credentials"),
                False,
                msg=f"actions/checkout in {job_name} must set persist-credentials: false",
            )

            stage_idx = next(
                (
                    i
                    for i, s in enumerate(steps)
                    if s.get("uses") == "./.github/actions/stage-release-dist"
                ),
                None,
            )
            self.assertIsNotNone(
                stage_idx,
                msg=f"./.github/actions/stage-release-dist missing in {job_name}",
            )
            self.assertLess(
                checkout_idx,
                stage_idx,
                msg=f"actions/checkout must precede ./.github/actions/stage-release-dist in {job_name}",
            )

        action = _load_stage_release_dist_action()
        self.assertEqual(action.get("runs", {}).get("using"), "composite")
        action_steps = action["runs"]["steps"]

        download_steps = [
            (i, s)
            for i, s in enumerate(action_steps)
            if s.get("uses", "").startswith("actions/download-artifact@")
        ]
        self.assertEqual(
            len(download_steps),
            3,
            msg=f"Expected 3 actions/download-artifact steps in stage-release-dist action, found {len(download_steps)}",
        )
        self.assertEqual(
            [(s.get("name"), s.get("with")) for _, s in download_steps],
            [
                (
                    "Download binary archives",
                    {
                        "pattern": "binary-*",
                        "path": "dist",
                        "merge-multiple": True,
                    },
                ),
                (
                    "Download Helm chart archive",
                    {
                        "name": "helm-chart-unbak",
                        "path": "dist",
                    },
                ),
                (
                    "Download SBOMs",
                    {
                        "pattern": "sbom-*",
                        "path": "dist",
                        "merge-multiple": True,
                    },
                ),
            ],
        )

        checksum_idx = next(
            (
                i
                for i, s in enumerate(action_steps)
                if s.get("name") == "Generate SHA256SUMS"
            ),
            None,
        )
        self.assertIsNotNone(
            checksum_idx,
            msg="Generate SHA256SUMS missing in stage-release-dist action",
        )
        self.assertGreater(
            checksum_idx,
            max(i for i, _ in download_steps),
            msg="All actions/download-artifact steps must precede Generate SHA256SUMS",
        )
        checksum_step = action_steps[checksum_idx]
        self.assertEqual(
            checksum_step.get("shell"),
            "bash",
            msg="Generate SHA256SUMS in stage-release-dist action must set shell: bash",
        )
        script = checksum_step["run"]

        # Valid 7 SBOMs succeed and all 7 appear in SHA256SUMS.
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_dist_fixtures(root / "dist", sbom_names=VALID_SEVEN_SBOMS)
            proc = subprocess.run(
                ["bash", "-c", script],
                cwd=root,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(
                proc.returncode,
                0,
                msg=f"stage-release-dist failed on 7 valid SBOMs: {proc.stdout}\n{proc.stderr}",
            )
            checksums = (root / "dist" / "SHA256SUMS").read_text(encoding="utf-8")
            for sbom_name in VALID_SEVEN_SBOMS:
                self.assertIn(sbom_name, checksums)

        # Fail closed on 5, 6, 8 SBOMs, or unqualified container SBOM names.
        invalid_cases = {
            "five_sboms": VALID_SEVEN_SBOMS[:5],
            "six_sboms": VALID_SEVEN_SBOMS[:6],
            "eight_sboms": VALID_SEVEN_SBOMS
            + ["unbak-extra-0.1.0-linux-amd64-container.spdx.json"],
            "unqualified_container_sbom": VALID_SEVEN_SBOMS[:6]
            + ["unbak-worker-0.1.0-container.spdx.json"],
        }
        for case_name, sboms in invalid_cases.items():
            with self.subTest(case=case_name), tempfile.TemporaryDirectory() as tmpdir:
                root = Path(tmpdir)
                _create_dist_fixtures(root / "dist", sbom_names=sboms)
                proc = subprocess.run(
                    ["bash", "-c", script],
                    cwd=root,
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertNotEqual(
                    proc.returncode,
                    0,
                    msg=f"stage-release-dist unexpectedly passed for {case_name}",
                )
                self.assertIn("Expected 7 SBOM files in dist/", proc.stdout)

    def test_upload_attestation_and_release_globs_cover_per_arch_sboms(self) -> None:
        workflow = _load_release_workflow()

        dry_run_upload = next(
            s
            for s in workflow["jobs"]["bundle-dry-run"]["steps"]
            if s.get("name") == "Upload dry-run release bundle"
        )
        dry_run_paths = set(dry_run_upload["with"]["path"].strip().splitlines())
        self.assertIn("dist/*.cdx.json", dry_run_paths)
        self.assertIn("dist/*-linux-*-container.spdx.json", dry_run_paths)

        publish_steps = workflow["jobs"]["publish-release"]["steps"]
        attest_step = next(
            s
            for s in publish_steps
            if s.get("uses", "").startswith("actions/attest-build-provenance@")
        )
        attest_paths = set(attest_step["with"]["subject-path"].strip().splitlines())
        self.assertIn("dist/*.cdx.json", attest_paths)
        self.assertIn("dist/*-linux-*-container.spdx.json", attest_paths)
        self.assertIn("dist/SHA256SUMS", attest_paths)

        release_step = next(
            s for s in publish_steps if s.get("name") == "Publish GitHub Release"
        )
        release_files = set(release_step["with"]["files"].strip().splitlines())
        self.assertIn("dist/*.cdx.json", release_files)
        self.assertIn("dist/*-linux-*-container.spdx.json", release_files)
        self.assertIn("dist/SHA256SUMS", release_files)
        self.assertIn("dist/SHA256SUMS.sigstore.json", release_files)


if __name__ == "__main__":
    unittest.main()
