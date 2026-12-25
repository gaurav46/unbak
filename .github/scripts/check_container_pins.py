#!/usr/bin/env python3
"""Verify that every external container image reference is pinned to a tag and @sha256 digest,
and that Rust container image tags and RUSTUP_TOOLCHAIN match rust-toolchain.toml when in scope."""

from __future__ import annotations

import argparse
import re
import shlex
import sys
import tomllib
from pathlib import Path
from typing import Any

import yaml

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_TARGETS = [
    REPO_ROOT / "Dockerfile",
    REPO_ROOT / "Dockerfile.release",
    REPO_ROOT / "deploy" / "docker-compose.yml",
]
DEFAULT_TOOLCHAIN_FILE = REPO_ROOT / "rust-toolchain.toml"

DIGEST_RE = re.compile(r"^sha256:[0-9a-f]{64}$")
PARSER_DIRECTIVE_RE = re.compile(r"^\s*#\s*[a-zA-Z0-9_-]+\s*=")
SYNTAX_DIRECTIVE_RE = re.compile(r"^\s*#\s*syntax\s*=\s*(?P<ref>\S+)\s*$", re.IGNORECASE)
ARG_VAR_RE = re.compile(
    r"\$\{(?P<braced>[A-Za-z_][A-Za-z0-9_]*)(?:(?P<op>:-|-)(?P<default>[^}]*))?\}|\$(?P<bare>[A-Za-z_][A-Za-z0-9_]*)"
)


def is_compose_file(path: Path) -> bool:
    """Return True if the file path is a YAML Compose file."""
    return path.suffix.lower() in {".yml", ".yaml"}


def is_dockerfile(path: Path) -> bool:
    """Return True if the file path looks like a Dockerfile."""
    name = path.name
    return name == "Dockerfile" or name.startswith("Dockerfile.") or name.endswith(".Dockerfile")


def collect_container_files(paths: list[Path]) -> tuple[list[Path], list[str]]:
    """Expand directories into sorted Dockerfile/Compose files and validate paths."""
    files: list[Path] = []
    errors: list[str] = []
    for path in paths:
        if path.is_dir():
            matched = sorted(
                p
                for p in path.iterdir()
                if p.is_file()
                and (is_dockerfile(p) or (is_compose_file(p) and "compose" in p.name.lower()))
            )
            if not matched:
                errors.append(f"{path}: no Dockerfile or Compose files found")
            files.extend(matched)
        elif path.is_file():
            files.append(path)
        else:
            errors.append(f"{path}: path does not exist")
    return files, errors


def validate_image_ref(ref: str) -> str | None:
    """Return an error message if an external image ref is not pinned as '<image>:<tag>@sha256:<64-hex>'."""
    cleaned = ref.strip()
    if not cleaned:
        return "image reference is empty"
    if any(ch.isspace() for ch in cleaned):
        return f"image '{cleaned}' contains whitespace"
    if "$" in cleaned:
        return f"image '{cleaned}' contains an unresolved variable reference"
    if "@" not in cleaned:
        return (
            f"image '{cleaned}' is missing an '@sha256:<64-hex>' digest pin "
            "(pin as '<image>:<tag>@sha256:<64-hex>')"
        )
    name_and_tag, digest = cleaned.split("@", 1)
    if not DIGEST_RE.match(digest):
        return (
            f"image '{cleaned}' is not pinned to a 64-character lowercase hex sha256 digest "
            f"(got {digest!r})"
        )
    last_segment = name_and_tag.rsplit("/", 1)[-1]
    if ":" not in last_segment:
        return (
            f"image '{cleaned}' is missing a version tag before '@sha256:...' "
            "(pin as '<image>:<tag>@sha256:<64-hex>')"
        )
    repo_name, tag = last_segment.split(":", 1)
    if not repo_name or not tag:
        return f"image '{cleaned}' has an empty repository name or tag before '@sha256:...'"
    return None


def parse_image_repo_and_tag(ref: str) -> tuple[str, str] | None:
    """Extract (repo_name, tag) from an image reference, stripping any registry prefix and @digest."""
    cleaned = ref.strip()
    if not cleaned:
        return None
    name_and_tag = cleaned.split("@", 1)[0]
    last_segment = name_and_tag.rsplit("/", 1)[-1]
    if ":" not in last_segment:
        return None
    repo_name, tag = last_segment.split(":", 1)
    if not repo_name or not tag:
        return None
    return repo_name, tag


def read_rust_toolchain_channel(path: Path) -> tuple[str | None, list[str]]:
    """Read toolchain.channel from a rust-toolchain.toml file."""
    try:
        raw = path.read_text(encoding="utf-8")
        doc = tomllib.loads(raw)
    except (OSError, tomllib.TOMLDecodeError) as exc:
        return None, [f"{path}: failed to read rust-toolchain.toml: {exc}"]

    toolchain = doc.get("toolchain")
    if not isinstance(toolchain, dict):
        return None, [f"{path}: missing [toolchain] table in rust-toolchain.toml"]

    channel = toolchain.get("channel")
    if not isinstance(channel, str) or not channel.strip():
        return None, [f"{path}: missing non-empty toolchain.channel in rust-toolchain.toml"]

    return channel.strip(), []


def _extract_compose_env_var(env: Any, name: str) -> tuple[bool, Any]:
    """Return (found, value) for an environment variable in a Compose mapping or list."""
    if isinstance(env, dict):
        if name in env:
            return True, env[name]
        return False, None
    if isinstance(env, list):
        prefix = f"{name}="
        for entry in env:
            if not isinstance(entry, str):
                continue
            if entry == name:
                return True, None
            if entry.startswith(prefix):
                return True, entry[len(prefix) :]
    return False, None


def expand_args(expr: str, args: dict[str, str | None]) -> tuple[str, list[str]]:
    """Expand $VAR / ${VAR} / ${VAR:-default} references against global ARG defaults."""
    missing: list[str] = []

    def _replace(match: re.Match[str]) -> str:
        name = match.group("braced") or match.group("bare")
        op = match.group("op")
        default = match.group("default")
        val = args.get(name)
        if val is not None and (val != "" or op != ":-"):
            return val
        if op is not None and default is not None:
            return default
        if name not in missing:
            missing.append(name)
        return match.group(0)

    return ARG_VAR_RE.sub(_replace, expr), missing


def _iter_dockerfile_instructions(lines: list[str]) -> list[tuple[int, str]]:
    """Join backslash-continued Dockerfile instructions, returning (start_lineno, text)."""
    instructions: list[tuple[int, str]] = []
    buf: list[str] = []
    start_line: int | None = None

    for lineno, raw_line in enumerate(lines, start=1):
        stripped = raw_line.strip()
        if not buf:
            if not stripped or stripped.startswith("#"):
                continue
            start_line = lineno
        elif stripped.startswith("#"):
            # Comments inside a line continuation are ignored by BuildKit/Docker.
            continue

        if raw_line.rstrip().endswith("\\"):
            buf.append(raw_line.rstrip()[:-1])
        else:
            buf.append(raw_line)
            assert start_line is not None
            instructions.append((start_line, " ".join(part.strip() for part in buf).strip()))
            buf = []
            start_line = None

    if buf and start_line is not None:
        instructions.append((start_line, " ".join(part.strip() for part in buf).strip()))

    return instructions


def check_dockerfile(
    path: Path, expected_rust_channel: str | None = None
) -> tuple[int, list[str]]:
    """Validate # syntax directives, global ARG-backed FROM defaults, external FROM stages, and Rust parity."""
    try:
        raw = path.read_text(encoding="utf-8")
    except OSError as exc:
        return 0, [f"{path}: failed to read Dockerfile: {exc}"]

    lines = raw.splitlines()
    errors: list[str] = []
    ref_count = 0

    # Check leading parser directives (e.g. '# syntax=docker/dockerfile:1.7@sha256:...').
    for lineno, line in enumerate(lines, start=1):
        if not PARSER_DIRECTIVE_RE.match(line):
            break
        syntax_match = SYNTAX_DIRECTIVE_RE.match(line)
        if syntax_match:
            ref_count += 1
            syntax_ref = syntax_match.group("ref")
            err = validate_image_ref(syntax_ref)
            if err:
                errors.append(f"{path}:{lineno}: # syntax directive: {err}")

    global_args: dict[str, str | None] = {}
    stages: set[str] = set()
    seen_first_from = False

    for lineno, instruction in _iter_dockerfile_instructions(lines):
        parts = instruction.split(None, 1)
        if len(parts) < 2:
            continue
        keyword, rest = parts[0].upper(), parts[1].strip()

        if keyword == "ARG" and not seen_first_from:
            try:
                tokens = shlex.split(rest)
            except ValueError:
                tokens = rest.split()
            for token in tokens:
                if "=" in token:
                    name, default_expr = token.split("=", 1)
                    expanded, missing = expand_args(default_expr, global_args)
                    global_args[name] = None if missing else expanded
                else:
                    global_args.setdefault(token, None)
            continue

        if keyword != "FROM":
            continue

        seen_first_from = True
        try:
            tokens = shlex.split(rest)
        except ValueError:
            tokens = rest.split()

        idx = 0
        while idx < len(tokens) and tokens[idx].startswith("--"):
            idx += 1
        if idx >= len(tokens):
            errors.append(f"{path}:{lineno}: malformed FROM instruction: {instruction!r}")
            continue

        image_expr = tokens[idx]
        stage_alias: str | None = None
        if idx + 2 < len(tokens) and tokens[idx + 1].upper() == "AS":
            stage_alias = tokens[idx + 2]

        resolved, missing = expand_args(image_expr, global_args)
        if missing:
            ref_count += 1
            errors.append(
                f"{path}:{lineno}: FROM '{image_expr}' references ARG(s) without a default value "
                f"({', '.join(missing)}); set a pinned default '<image>:<tag>@sha256:<64-hex>'"
            )
        else:
            lowered = resolved.lower()
            if lowered != "scratch" and lowered not in stages:
                ref_count += 1
                err = validate_image_ref(resolved)
                if err:
                    if resolved != image_expr:
                        errors.append(
                            f"{path}:{lineno}: FROM '{image_expr}' (default '{resolved}'): {err}"
                        )
                    else:
                        errors.append(f"{path}:{lineno}: FROM: {err}")

        if stage_alias:
            stages.add(stage_alias.lower())

    if expected_rust_channel is not None:
        require_rust_image = path.name == "Dockerfile"
        if "RUST_IMAGE" not in global_args:
            if require_rust_image:
                errors.append(
                    f"{path}: missing global ARG RUST_IMAGE "
                    f"(required to verify parity with rust-toolchain.toml channel '{expected_rust_channel}')"
                )
        else:
            rust_image = global_args["RUST_IMAGE"]
            if rust_image is None:
                errors.append(
                    f"{path}: global ARG RUST_IMAGE has no resolved default value "
                    f"(required to verify parity with rust-toolchain.toml channel '{expected_rust_channel}')"
                )
            else:
                parsed = parse_image_repo_and_tag(rust_image)
                if parsed is not None:
                    repo_name, tag = parsed
                    if repo_name != "rust" or not tag.startswith(f"{expected_rust_channel}-"):
                        errors.append(
                            f"{path}: ARG RUST_IMAGE '{rust_image}' tag '{tag}' does not match "
                            f"rust-toolchain.toml channel '{expected_rust_channel}' "
                            f"(expected 'rust:{expected_rust_channel}-...')"
                        )

    return ref_count, errors


def check_compose_file(
    path: Path, expected_rust_channel: str | None = None
) -> tuple[int, list[str]]:
    """Validate services.*.image entries and Rust toolchain parity in a Docker Compose YAML file."""
    try:
        raw = path.read_text(encoding="utf-8")
        doc = yaml.safe_load(raw)
    except (OSError, yaml.YAMLError) as exc:
        return 0, [f"{path}: failed to parse YAML: {exc}"]

    if not isinstance(doc, dict):
        return 0, [f"{path}: compose root must be a YAML mapping"]

    services = doc.get("services")
    if not isinstance(services, dict) or not services:
        return 0, [f"{path}: compose file must define a non-empty 'services' mapping"]

    errors: list[str] = []
    ref_count = 0

    for service_name, service_cfg in services.items():
        if not isinstance(service_cfg, dict):
            errors.append(f"{path}: service '{service_name}' must be a YAML mapping")
            continue
        if "image" not in service_cfg or service_cfg["image"] is None:
            continue
        ref_count += 1
        image: Any = service_cfg["image"]
        if not isinstance(image, str):
            errors.append(
                f"{path}: service '{service_name}' has non-string 'image': {image!r}"
            )
            continue
        err = validate_image_ref(image)
        if err:
            errors.append(f"{path}: service '{service_name}': {err}")
        elif expected_rust_channel is not None:
            parsed = parse_image_repo_and_tag(image)
            if parsed is not None:
                repo_name, tag = parsed
                if repo_name == "rust" and not tag.startswith(f"{expected_rust_channel}-"):
                    errors.append(
                        f"{path}: service '{service_name}' image '{image}' tag '{tag}' does not match "
                        f"rust-toolchain.toml channel '{expected_rust_channel}' "
                        f"(expected tag starting with '{expected_rust_channel}-')"
                    )

    if expected_rust_channel is not None:
        build_svc = services.get("unbak-build")
        if not isinstance(build_svc, dict):
            errors.append(
                f"{path}: missing 'unbak-build' service "
                f"(required to verify RUSTUP_TOOLCHAIN parity with rust-toolchain.toml channel '{expected_rust_channel}')"
            )
        else:
            found, actual_toolchain = _extract_compose_env_var(
                build_svc.get("environment"), "RUSTUP_TOOLCHAIN"
            )
            if not found:
                errors.append(
                    f"{path}: service 'unbak-build' is missing environment variable RUSTUP_TOOLCHAIN "
                    f"(expected '{expected_rust_channel}' to match rust-toolchain.toml)"
                )
            elif actual_toolchain != expected_rust_channel:
                errors.append(
                    f"{path}: service 'unbak-build' environment RUSTUP_TOOLCHAIN={actual_toolchain!r} "
                    f"does not match rust-toolchain.toml channel '{expected_rust_channel}'"
                )

    return ref_count, errors


def check_paths(
    paths: list[Path], toolchain_file: Path | None = None
) -> tuple[int, int, list[str]]:
    """Validate all Dockerfile and Compose files under the given paths."""
    files, errors = collect_container_files(paths)
    expected_rust_channel: str | None = None
    if toolchain_file is not None:
        expected_rust_channel, toolchain_errors = read_rust_toolchain_channel(toolchain_file)
        errors.extend(toolchain_errors)

    total_refs = 0
    for target in files:
        if is_compose_file(target):
            ref_count, file_errors = check_compose_file(
                target, expected_rust_channel=expected_rust_channel
            )
        else:
            ref_count, file_errors = check_dockerfile(
                target, expected_rust_channel=expected_rust_channel
            )
        total_refs += ref_count
        errors.extend(file_errors)
    return len(files), total_refs, errors


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description=(
            "Verify container image @sha256 digest pins and Rust toolchain parity "
            "with rust-toolchain.toml."
        )
    )
    parser.add_argument(
        "--toolchain-file",
        type=Path,
        default=None,
        help="Path to rust-toolchain.toml for Rust image/RUSTUP_TOOLCHAIN parity checks.",
    )
    parser.add_argument(
        "targets",
        nargs="*",
        help="Dockerfile or Compose file/directory paths to validate (defaults to repo files).",
    )
    parsed = parser.parse_args(argv)

    if parsed.targets:
        targets = [Path(arg) for arg in parsed.targets]
        toolchain_file = parsed.toolchain_file
    else:
        targets = DEFAULT_TARGETS
        toolchain_file = (
            parsed.toolchain_file if parsed.toolchain_file is not None else DEFAULT_TOOLCHAIN_FILE
        )

    file_count, ref_count, errors = check_paths(targets, toolchain_file=toolchain_file)
    if errors:
        for err in errors:
            print(f"ERROR: {err}", file=sys.stderr)
        return 1
    print(
        f"Container pin check passed: {file_count} file(s), {ref_count} image reference(s) verified."
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
