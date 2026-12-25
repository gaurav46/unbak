#!/usr/bin/env python3
"""Unit tests for .github/scripts/check_container_pins.py."""

from __future__ import annotations

import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
SCRIPT_PATH = SCRIPT_DIR / "check_container_pins.py"
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import check_container_pins  # noqa: E402

VALID_DIGEST = "a" * 64
VALID_DIGEST_B = "0123456789abcdef" * 4


class CheckContainerPinsTest(unittest.TestCase):
    def test_repo_container_files_pass(self) -> None:
        proc = subprocess.run(
            [sys.executable, str(SCRIPT_PATH)],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, msg=f"stderr: {proc.stderr}")
        self.assertIn("Container pin check passed", proc.stdout)

    def test_valid_dockerfile_with_args_stages_and_scratch_passes(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            df = Path(tmpdir) / "Dockerfile"
            df.write_text(
                f"# syntax=docker/dockerfile:1.7@sha256:{VALID_DIGEST}\n"
                f"ARG RUST_IMAGE=rust:1.100.0-bookworm@sha256:{VALID_DIGEST_B}\n"
                "FROM --platform=$BUILDPLATFORM ${RUST_IMAGE} AS builder\n"
                "FROM builder AS build-server\n"
                f"FROM gcr.io/distroless/cc-debian12:nonroot@sha256:{VALID_DIGEST} AS runtime\n"
                "FROM scratch AS empty\n",
                encoding="utf-8",
            )
            ref_count, errors = check_container_pins.check_dockerfile(df)
            self.assertEqual(errors, [])
            self.assertEqual(ref_count, 3)

    def test_unpinned_syntax_directive_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            df = Path(tmpdir) / "Dockerfile"
            df.write_text(
                "# syntax=docker/dockerfile:1.7\n"
                f"FROM rust:1.100.0-bookworm@sha256:{VALID_DIGEST} AS builder\n",
                encoding="utf-8",
            )
            _, errors = check_container_pins.check_dockerfile(df)
            self.assertTrue(any("# syntax directive" in e and "missing an '@sha256" in e for e in errors))

    def test_unpinned_from_tag_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            df = Path(tmpdir) / "Dockerfile"
            df.write_text(
                "FROM gcr.io/distroless/cc-debian12:nonroot AS runtime\n",
                encoding="utf-8",
            )
            proc = subprocess.run(
                [sys.executable, str(SCRIPT_PATH), str(df)],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("missing an '@sha256:<64-hex>' digest pin", proc.stderr)

    def test_unpinned_arg_default_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            df = Path(tmpdir) / "Dockerfile"
            df.write_text(
                "ARG RUST_VERSION=1.100.0\n"
                "ARG RUST_IMAGE=rust:${RUST_VERSION}-bookworm\n"
                "FROM ${RUST_IMAGE} AS builder\n",
                encoding="utf-8",
            )
            _, errors = check_container_pins.check_dockerfile(df)
            self.assertTrue(
                any("default 'rust:1.100.0-bookworm'" in e and "missing an '@sha256" in e for e in errors)
            )

    def test_arg_without_default_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            df = Path(tmpdir) / "Dockerfile"
            df.write_text(
                "ARG BASE_IMAGE\n"
                "FROM ${BASE_IMAGE} AS builder\n",
                encoding="utf-8",
            )
            _, errors = check_container_pins.check_dockerfile(df)
            self.assertTrue(any("without a default value" in e for e in errors))

    def test_malformed_digests_and_missing_tags_fail(self) -> None:
        bad_refs = [
            ("short_digest", "rust:1.100.0-bookworm@sha256:deadbeef"),
            ("uppercase_digest", f"rust:1.100.0-bookworm@sha256:{VALID_DIGEST.upper()}"),
            ("wrong_algo", f"rust:1.100.0-bookworm@sha512:{VALID_DIGEST}"),
            ("missing_tag", f"rust@sha256:{VALID_DIGEST}"),
            ("registry_port_missing_tag", f"localhost:5000/rust@sha256:{VALID_DIGEST}"),
        ]
        for name, ref in bad_refs:
            with self.subTest(case=name):
                err = check_container_pins.validate_image_ref(ref)
                self.assertIsNotNone(err, msg=f"expected error for {name}={ref}")

    def test_registry_port_with_tag_and_digest_passes(self) -> None:
        err = check_container_pins.validate_image_ref(
            f"localhost:5000/org/app:1.2.3@sha256:{VALID_DIGEST}"
        )
        self.assertIsNone(err)

    def test_valid_compose_file_passes(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            compose = Path(tmpdir) / "docker-compose.yml"
            compose.write_text(
                "services:\n"
                "  postgres:\n"
                f"    image: postgres:16-alpine@sha256:{VALID_DIGEST}\n"
                "  local-build:\n"
                "    build: .\n",
                encoding="utf-8",
            )
            file_count, ref_count, errors = check_container_pins.check_paths([Path(tmpdir)])
            self.assertEqual(file_count, 1)
            self.assertEqual(ref_count, 1)
            self.assertEqual(errors, [])

    def test_unpinned_compose_service_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            compose = Path(tmpdir) / "docker-compose.yml"
            compose.write_text(
                "services:\n"
                "  postgres:\n"
                "    image: postgres:16-alpine\n",
                encoding="utf-8",
            )
            _, errors = check_container_pins.check_compose_file(compose)
            self.assertTrue(
                any("service 'postgres'" in e and "missing an '@sha256" in e for e in errors)
            )

    def test_invalid_compose_yaml_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            compose = Path(tmpdir) / "docker-compose.yml"
            compose.write_text("services:\n  db: [unclosed\n", encoding="utf-8")
            _, errors = check_container_pins.check_compose_file(compose)
            self.assertTrue(any("failed to parse YAML" in e for e in errors))

    def test_nonexistent_path_fails(self) -> None:
        _, _, errors = check_container_pins.check_paths([Path("/nonexistent/Dockerfile")])
        self.assertTrue(any("path does not exist" in e for e in errors))

    def test_rust_toolchain_parity_matching_pins_passes(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            toolchain = root / "rust-toolchain.toml"
            toolchain.write_text(
                '[toolchain]\nchannel = "1.100.1"\ncomponents = ["rustfmt", "clippy"]\n',
                encoding="utf-8",
            )
            df = root / "Dockerfile"
            df.write_text(
                f"# syntax=docker/dockerfile:1.7@sha256:{VALID_DIGEST}\n"
                f"ARG RUST_IMAGE=rust:1.100.1-bookworm@sha256:{VALID_DIGEST_B}\n"
                "FROM ${RUST_IMAGE} AS builder\n"
                f"FROM gcr.io/distroless/cc-debian12:nonroot@sha256:{VALID_DIGEST} AS runtime\n",
                encoding="utf-8",
            )
            compose = root / "docker-compose.yml"
            compose.write_text(
                "services:\n"
                "  unbak-build:\n"
                f"    image: rust:1.100.1-bookworm@sha256:{VALID_DIGEST_B}\n"
                "    environment:\n"
                '      RUSTUP_TOOLCHAIN: "1.100.1"\n'
                "  unbak-server:\n"
                f"    image: rust:1.100.1-bookworm@sha256:{VALID_DIGEST_B}\n"
                "  postgres:\n"
                f"    image: postgres:16-alpine@sha256:{VALID_DIGEST}\n",
                encoding="utf-8",
            )
            file_count, ref_count, errors = check_container_pins.check_paths(
                [df, compose], toolchain_file=toolchain
            )
            self.assertEqual(errors, [])
            self.assertEqual(file_count, 2)
            self.assertEqual(ref_count, 6)

            proc = subprocess.run(
                [
                    sys.executable,
                    str(SCRIPT_PATH),
                    "--toolchain-file",
                    str(toolchain),
                    str(df),
                    str(compose),
                ],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, msg=f"stderr: {proc.stderr}")

    def test_rust_toolchain_parity_mismatched_unbak_build_image_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            toolchain = root / "rust-toolchain.toml"
            toolchain.write_text('[toolchain]\nchannel = "1.100.1"\n', encoding="utf-8")
            compose = root / "docker-compose.yml"
            compose.write_text(
                "services:\n"
                "  unbak-build:\n"
                f"    image: rust:1.100.0-bookworm@sha256:{VALID_DIGEST_B}\n"
                "    environment:\n"
                '      RUSTUP_TOOLCHAIN: "1.100.1"\n',
                encoding="utf-8",
            )
            _, _, errors = check_container_pins.check_paths([compose], toolchain_file=toolchain)
            self.assertTrue(
                any(
                    "service 'unbak-build'" in e
                    and "1.100.0-bookworm" in e
                    and "1.100.1" in e
                    for e in errors
                ),
                msg=f"unexpected errors: {errors}",
            )

    def test_rust_toolchain_parity_mismatched_rustup_toolchain_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            toolchain = root / "rust-toolchain.toml"
            toolchain.write_text('[toolchain]\nchannel = "1.100.1"\n', encoding="utf-8")
            compose = root / "docker-compose.yml"
            compose.write_text(
                "services:\n"
                "  unbak-build:\n"
                f"    image: rust:1.100.1-bookworm@sha256:{VALID_DIGEST_B}\n"
                "    environment:\n"
                '      RUSTUP_TOOLCHAIN: "1.100.0"\n',
                encoding="utf-8",
            )
            _, _, errors = check_container_pins.check_paths([compose], toolchain_file=toolchain)
            self.assertTrue(
                any(
                    "service 'unbak-build'" in e
                    and "RUSTUP_TOOLCHAIN='1.100.0'" in e
                    and "1.100.1" in e
                    for e in errors
                ),
                msg=f"unexpected errors: {errors}",
            )

    def test_rust_toolchain_parity_mismatched_dockerfile_rust_image_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            toolchain = root / "rust-toolchain.toml"
            toolchain.write_text('[toolchain]\nchannel = "1.100.1"\n', encoding="utf-8")
            df = root / "Dockerfile"
            df.write_text(
                f"ARG RUST_IMAGE=rust:1.100.0-bookworm@sha256:{VALID_DIGEST_B}\n"
                "FROM ${RUST_IMAGE} AS builder\n",
                encoding="utf-8",
            )
            _, _, errors = check_container_pins.check_paths([df], toolchain_file=toolchain)
            self.assertTrue(
                any(
                    "ARG RUST_IMAGE" in e
                    and "1.100.0-bookworm" in e
                    and "1.100.1" in e
                    for e in errors
                ),
                msg=f"unexpected errors: {errors}",
            )

    def test_adhoc_single_file_cli_skips_toolchain_parity(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            df = Path(tmpdir) / "Dockerfile"
            df.write_text(
                f"ARG RUST_IMAGE=rust:1.99.0-bookworm@sha256:{VALID_DIGEST_B}\n"
                "FROM ${RUST_IMAGE} AS builder\n",
                encoding="utf-8",
            )
            proc = subprocess.run(
                [sys.executable, str(SCRIPT_PATH), str(df)],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, msg=f"stderr: {proc.stderr}")

    def test_dockerfile_release_enforces_pins_without_requiring_rust_image(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            toolchain = root / "rust-toolchain.toml"
            toolchain.write_text('[toolchain]\nchannel = "1.100.1"\n', encoding="utf-8")
            df_release = root / "Dockerfile.release"
            df_release.write_text(
                f"# syntax=docker/dockerfile:1.7@sha256:{VALID_DIGEST}\n"
                f"FROM gcr.io/distroless/cc-debian12:nonroot@sha256:{VALID_DIGEST_B} AS unbak-server\n"
                "ARG TARGETOS\n"
                "ARG TARGETARCH\n"
                "COPY ${TARGETOS}/${TARGETARCH}/unbak-server /usr/local/bin/unbak-server\n",
                encoding="utf-8",
            )
            file_count, ref_count, errors = check_container_pins.check_paths(
                [df_release], toolchain_file=toolchain
            )
            self.assertEqual(errors, [])
            self.assertEqual(file_count, 1)
            self.assertEqual(ref_count, 2)

    def test_dockerfile_release_unpinned_from_or_syntax_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            toolchain = root / "rust-toolchain.toml"
            toolchain.write_text('[toolchain]\nchannel = "1.100.1"\n', encoding="utf-8")
            df_release = root / "Dockerfile.release"
            df_release.write_text(
                "# syntax=docker/dockerfile:1.7\n"
                "FROM gcr.io/distroless/cc-debian12:nonroot AS unbak-server\n",
                encoding="utf-8",
            )
            _, _, errors = check_container_pins.check_paths(
                [df_release], toolchain_file=toolchain
            )
            self.assertTrue(
                any("# syntax directive" in e and "missing an '@sha256" in e for e in errors),
                msg=f"unexpected errors: {errors}",
            )
            self.assertTrue(
                any("FROM:" in e and "missing an '@sha256" in e for e in errors),
                msg=f"unexpected errors: {errors}",
            )

    def test_dockerfile_missing_rust_image_still_fails_with_toolchain_file(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            toolchain = root / "rust-toolchain.toml"
            toolchain.write_text('[toolchain]\nchannel = "1.100.1"\n', encoding="utf-8")
            df = root / "Dockerfile"
            df.write_text(
                f"# syntax=docker/dockerfile:1.7@sha256:{VALID_DIGEST}\n"
                f"FROM gcr.io/distroless/cc-debian12:nonroot@sha256:{VALID_DIGEST_B} AS runtime\n",
                encoding="utf-8",
            )
            _, _, errors = check_container_pins.check_paths([df], toolchain_file=toolchain)
            self.assertTrue(
                any("missing global ARG RUST_IMAGE" in e for e in errors),
                msg=f"unexpected errors: {errors}",
            )


if __name__ == "__main__":
    unittest.main()
