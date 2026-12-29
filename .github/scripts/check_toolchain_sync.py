#!/usr/bin/env python3
"""Verify Rust toolchain parity across manifests, containers, and workflows, pinned Zig and taiki-e/install-action setup steps, plus Compose SQL migration mounts."""

from __future__ import annotations

import argparse
import datetime
import re
import shlex
import sys
import tomllib
from pathlib import Path
from typing import Any

import yaml

REPO_ROOT = Path(__file__).resolve().parents[2]

RUST_TOOLCHAIN_REL = Path("rust-toolchain.toml")
CARGO_TOML_REL = Path("Cargo.toml")
DOCKERFILE_REL = Path("Dockerfile")
COMPOSE_REL = Path("deploy/docker-compose.yml")
WORKFLOWS_REL = Path(".github/workflows")
ACTIONS_REL = Path(".github/actions")
MIGRATIONS_REL = Path("migrations")

RUST_IMAGE_REPOS = frozenset({"rust", "library/rust", "docker.io/library/rust"})
SEMVER_TAG_RE = re.compile(r"^(?P<version>\d+\.\d+\.\d+)(?:$|-)")
EXACT_SEMVER_RE = re.compile(r"^\d+\.\d+\.\d+$")
NIGHTLY_DATE_RE = re.compile(r"^nightly-(?P<year>\d{4})-(?P<month>\d{2})-(?P<day>\d{2})$")
CARGO_NIGHTLY_INVOCATION_RE = re.compile(
    r"(?:^|[\s;&|(])cargo\s+\+(?P<toolchain>nightly(?:-[^\s;&|)\"']*)?)(?=[\s;&|)\"']|$)"
)
RUST_TOOLCHAIN_ACTION_RE = re.compile(r"^dtolnay/rust-toolchain(?:@.*)?$")
ZIG_SETUP_ACTION_RE = re.compile(r"^mlugg/setup-zig(?:@.*)?$")
INSTALL_ACTION_RE = re.compile(r"^taiki-e/install-action(?:@.*)?$")
INSTALL_TOOL_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
CI_WORKFLOW_REL = ".github/workflows/ci.yml"
GITHUB_PATH_APPEND_RE = re.compile(r">>\s*[\"']?\$\{?GITHUB_PATH\}?[\"']?")
CARGO_BIN_PATH_RE = re.compile(r"\$\{?CARGO_HOME\b|\.cargo/bin\b")
RUSTC_VERSION_RE = re.compile(r"\brustc\s+--version\b")
RUST_TOOLCHAIN_TOML_RE = re.compile(r"\brust-toolchain\.toml\b")
INITDB_PREFIX = "/docker-entrypoint-initdb.d/"
COMPOSE_MIGRATIONS_PREFIX = "../migrations/"


def is_valid_dated_nightly(toolchain: str) -> bool:
    """Return True if toolchain is an exact calendar-valid 'nightly-YYYY-MM-DD' pin."""
    match = NIGHTLY_DATE_RE.fullmatch(toolchain)
    if not match:
        return False
    try:
        datetime.date(
            int(match.group("year")),
            int(match.group("month")),
            int(match.group("day")),
        )
    except ValueError:
        return False
    return True


def _coerce_scalar_str(value: Any) -> str | None:
    """Convert a YAML/TOML scalar (str, int, float, excluding bool) to a stripped non-empty string."""
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (str, int, float)):
        cleaned = str(value).strip()
        return cleaned if cleaned else None
    return None


def read_expected_toolchain(root: Path) -> tuple[str | None, list[str]]:
    """Read [toolchain].channel from rust-toolchain.toml as the single source of truth."""
    path = root / RUST_TOOLCHAIN_REL
    try:
        doc = tomllib.loads(path.read_text(encoding="utf-8"))
    except (OSError, tomllib.TOMLDecodeError) as exc:
        return None, [f"{RUST_TOOLCHAIN_REL}: failed to read/parse TOML: {exc}"]

    toolchain = doc.get("toolchain")
    if not isinstance(toolchain, dict):
        return None, [f"{RUST_TOOLCHAIN_REL}: missing [toolchain] table"]

    channel = _coerce_scalar_str(toolchain.get("channel"))
    if channel is None:
        return None, [
            f"{RUST_TOOLCHAIN_REL}: missing or empty [toolchain].channel "
            f"(got {toolchain.get('channel')!r})"
        ]
    return channel, []


def is_rust_image(image_ref: str) -> bool:
    """Return True if an image reference targets the official Rust image."""
    without_digest = image_ref.strip().split("@", 1)[0]
    if "/" in without_digest:
        prefix, last = without_digest.rsplit("/", 1)
        repo_name = f"{prefix}/{last.split(':', 1)[0]}"
    else:
        repo_name = without_digest.split(":", 1)[0]
    return repo_name.lower() in RUST_IMAGE_REPOS


def extract_rust_image_version(image_ref: str) -> tuple[str | None, str | None]:
    """Extract the X.Y.Z Rust version from a rust:<version>... image reference."""
    cleaned = image_ref.strip()
    without_digest = cleaned.split("@", 1)[0]
    last_segment = without_digest.rsplit("/", 1)[-1]
    if ":" not in last_segment:
        return None, f"Rust image {cleaned!r} is missing a version tag"
    _, tag = last_segment.split(":", 1)
    match = SEMVER_TAG_RE.match(tag)
    if not match:
        return None, f"Rust image {cleaned!r} tag {tag!r} does not start with an X.Y.Z version"
    return match.group("version"), None


def check_cargo_msrv(root: Path, expected: str) -> tuple[int, list[str]]:
    """Verify Cargo.toml [workspace.package].rust-version matches expected."""
    path = root / CARGO_TOML_REL
    try:
        doc = tomllib.loads(path.read_text(encoding="utf-8"))
    except (OSError, tomllib.TOMLDecodeError) as exc:
        return 0, [f"{CARGO_TOML_REL}: failed to read/parse TOML: {exc}"]

    workspace = doc.get("workspace")
    if not isinstance(workspace, dict):
        return 0, [f"{CARGO_TOML_REL}: missing [workspace] table"]
    ws_pkg = workspace.get("package")
    if not isinstance(ws_pkg, dict):
        return 0, [f"{CARGO_TOML_REL}: missing [workspace.package] table"]

    found = _coerce_scalar_str(ws_pkg.get("rust-version"))
    if found is None:
        return 0, [f"{CARGO_TOML_REL}: missing [workspace.package].rust-version"]
    if found != expected:
        return 1, [
            f"{CARGO_TOML_REL} ([workspace.package].rust-version): "
            f"expected {expected!r} (from {RUST_TOOLCHAIN_REL}), found {found!r}"
        ]
    return 1, []


def check_dockerfile_rust_image(root: Path, expected: str) -> tuple[int, list[str]]:
    """Verify Dockerfile ARG RUST_IMAGE pins the expected Rust version."""
    path = root / DOCKERFILE_REL
    try:
        raw = path.read_text(encoding="utf-8")
    except OSError as exc:
        return 0, [f"{DOCKERFILE_REL}: failed to read file: {exc}"]

    rust_image_val: str | None = None
    rust_image_lineno: int | None = None

    for lineno, line in enumerate(raw.splitlines(), start=1):
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        parts = stripped.split(None, 1)
        if len(parts) < 2 or parts[0].upper() != "ARG":
            continue
        try:
            tokens = shlex.split(parts[1])
        except ValueError:
            tokens = parts[1].split()
        for token in tokens:
            if "=" not in token:
                continue
            name, value = token.split("=", 1)
            if name == "RUST_IMAGE":
                rust_image_val = value.strip()
                rust_image_lineno = lineno
                break
        if rust_image_val is not None:
            break

    if rust_image_val is None or rust_image_lineno is None:
        return 0, [f"{DOCKERFILE_REL}: missing 'ARG RUST_IMAGE=...' definition"]

    if not is_rust_image(rust_image_val):
        return 1, [
            f"{DOCKERFILE_REL}:{rust_image_lineno}: ARG RUST_IMAGE={rust_image_val!r} "
            "is not an official rust image"
        ]

    version, err = extract_rust_image_version(rust_image_val)
    if err:
        return 1, [f"{DOCKERFILE_REL}:{rust_image_lineno}: ARG RUST_IMAGE: {err}"]
    if version != expected:
        return 1, [
            f"{DOCKERFILE_REL}:{rust_image_lineno} (ARG RUST_IMAGE): "
            f"expected Rust {expected!r} (from {RUST_TOOLCHAIN_REL}), found {version!r} in {rust_image_val!r}"
        ]
    return 1, []


def _extract_env_var(environment: Any, var_name: str) -> tuple[bool, Any]:
    """Extract an environment variable from a Compose service's mapping or list syntax."""
    if isinstance(environment, dict):
        if var_name in environment:
            return True, environment[var_name]
        return False, None
    if isinstance(environment, list):
        for entry in environment:
            if not isinstance(entry, str):
                continue
            if entry == var_name:
                return True, None
            if entry.startswith(f"{var_name}="):
                return True, entry.split("=", 1)[1]
    return False, None


def check_compose_rust_sync(root: Path, expected: str) -> tuple[int, list[str]]:
    """Verify Rust service images and RUSTUP_TOOLCHAIN env vars in deploy/docker-compose.yml."""
    path = root / COMPOSE_REL
    try:
        doc = yaml.safe_load(path.read_text(encoding="utf-8"))
    except (OSError, yaml.YAMLError) as exc:
        return 0, [f"{COMPOSE_REL}: failed to read/parse YAML: {exc}"]

    if not isinstance(doc, dict):
        return 0, [f"{COMPOSE_REL}: compose root must be a YAML mapping"]

    services = doc.get("services")
    if not isinstance(services, dict) or not services:
        return 0, [f"{COMPOSE_REL}: compose file must define a non-empty 'services' mapping"]

    errors: list[str] = []
    rust_image_count = 0
    rustup_env_count = 0

    for service_name, service_cfg in services.items():
        if not isinstance(service_cfg, dict):
            continue

        image = service_cfg.get("image")
        if isinstance(image, str) and is_rust_image(image):
            rust_image_count += 1
            version, err = extract_rust_image_version(image)
            if err:
                errors.append(f"{COMPOSE_REL} (service '{service_name}'): {err}")
            elif version != expected:
                errors.append(
                    f"{COMPOSE_REL} (service '{service_name}' image): "
                    f"expected Rust {expected!r} (from {RUST_TOOLCHAIN_REL}), "
                    f"found {version!r} in {image!r}"
                )

        has_env, raw_val = _extract_env_var(service_cfg.get("environment"), "RUSTUP_TOOLCHAIN")
        if has_env:
            rustup_env_count += 1
            val = _coerce_scalar_str(raw_val)
            if val is None:
                errors.append(
                    f"{COMPOSE_REL} (service '{service_name}' RUSTUP_TOOLCHAIN): "
                    f"missing or empty value (got {raw_val!r})"
                )
            elif val != expected:
                errors.append(
                    f"{COMPOSE_REL} (service '{service_name}' RUSTUP_TOOLCHAIN): "
                    f"expected {expected!r} (from {RUST_TOOLCHAIN_REL}), found {val!r}"
                )

    if rust_image_count == 0:
        errors.append(f"{COMPOSE_REL}: no services using a rust image were found")
    if rustup_env_count == 0:
        errors.append(f"{COMPOSE_REL}: no RUSTUP_TOOLCHAIN environment pin was found")

    return rust_image_count + rustup_env_count, errors


def _strip_shell_comments(script: str) -> str:
    """Return non-comment lines from a shell run script."""
    return "\n".join(
        line for line in script.splitlines() if not line.lstrip().startswith("#")
    )


def _check_ci_rust_job_guardrails(
    rel_file: str, scope_label: str, steps: list[Any]
) -> list[str]:
    """Verify ci.yml jobs.rust prepends Cargo bin to GITHUB_PATH before dtolnay/rust-toolchain and checks rustc --version after it."""
    rust_toolchain_idx: int | None = None
    path_prepend_indices: list[int] = []
    rustc_verify_indices: list[int] = []

    for idx, step in enumerate(steps):
        if not isinstance(step, dict):
            continue
        uses = step.get("uses")
        if isinstance(uses, str) and RUST_TOOLCHAIN_ACTION_RE.match(uses.strip()):
            if rust_toolchain_idx is None:
                rust_toolchain_idx = idx
        run_script = step.get("run")
        if isinstance(run_script, str):
            active_script = _strip_shell_comments(run_script)
            if GITHUB_PATH_APPEND_RE.search(active_script) and CARGO_BIN_PATH_RE.search(
                active_script
            ):
                path_prepend_indices.append(idx)
            if RUSTC_VERSION_RE.search(active_script) and RUST_TOOLCHAIN_TOML_RE.search(
                active_script
            ):
                rustc_verify_indices.append(idx)

    errors: list[str] = []
    if not path_prepend_indices:
        errors.append(
            f"{rel_file} ({scope_label}): missing a step before dtolnay/rust-toolchain "
            "that prepends ${CARGO_HOME:-$HOME/.cargo}/bin to $GITHUB_PATH"
        )
    elif rust_toolchain_idx is not None and not any(
        idx < rust_toolchain_idx for idx in path_prepend_indices
    ):
        errors.append(
            f"{rel_file} ({scope_label}): the $GITHUB_PATH Cargo bin prepend step "
            "must appear before dtolnay/rust-toolchain"
        )

    if not rustc_verify_indices:
        errors.append(
            f"{rel_file} ({scope_label}): missing a step after dtolnay/rust-toolchain "
            "that verifies active 'rustc --version' against rust-toolchain.toml"
        )
    elif rust_toolchain_idx is not None and not any(
        idx > rust_toolchain_idx for idx in rustc_verify_indices
    ):
        errors.append(
            f"{rel_file} ({scope_label}): the 'rustc --version' verification step "
            "must appear after dtolnay/rust-toolchain"
        )

    return errors


def check_workflow_toolchains(root: Path, expected: str) -> tuple[int, list[str]]:
    """Verify dtolnay/rust-toolchain (stable and shared dated nightly), cargo +nightly invocations, mlugg/setup-zig pins, and taiki-e/install-action tool@X.Y.Z pins across .github/workflows/*.yml and .github/actions/*/action.yml."""
    workflows_dir = root / WORKFLOWS_REL
    if not workflows_dir.is_dir():
        return 0, [f"{WORKFLOWS_REL}: directory does not exist"]

    workflow_files = sorted(
        p for p in workflows_dir.iterdir() if p.is_file() and p.suffix in {".yml", ".yaml"}
    )
    if not workflow_files:
        return 0, [f"{WORKFLOWS_REL}: no .yml or .yaml workflow files found"]

    errors: list[str] = []
    step_scopes: list[tuple[str, str, list[Any]]] = []

    for wf_path in workflow_files:
        rel_wf = wf_path.relative_to(root).as_posix()
        try:
            doc = yaml.safe_load(wf_path.read_text(encoding="utf-8"))
        except (OSError, yaml.YAMLError) as exc:
            errors.append(f"{rel_wf}: failed to read/parse YAML: {exc}")
            continue

        if not isinstance(doc, dict):
            continue
        jobs = doc.get("jobs")
        if not isinstance(jobs, dict):
            continue

        for job_id, job_cfg in jobs.items():
            if not isinstance(job_cfg, dict):
                continue
            steps = job_cfg.get("steps")
            if isinstance(steps, list):
                step_scopes.append((rel_wf, f"job '{job_id}'", steps))

    actions_dir = root / ACTIONS_REL
    if actions_dir.is_dir():
        action_files = sorted(
            {
                p
                for pattern in ("action.yml", "action.yaml")
                for p in actions_dir.rglob(pattern)
                if p.is_file()
            }
        )
        for action_path in action_files:
            rel_action = action_path.relative_to(root).as_posix()
            try:
                doc = yaml.safe_load(action_path.read_text(encoding="utf-8"))
            except (OSError, yaml.YAMLError) as exc:
                errors.append(f"{rel_action}: failed to read/parse YAML: {exc}")
                continue
            if not isinstance(doc, dict):
                continue
            runs = doc.get("runs")
            if not isinstance(runs, dict):
                continue
            steps = runs.get("steps")
            if isinstance(steps, list):
                step_scopes.append((rel_action, "composite action", steps))

    checked = 0
    stable_checked = 0
    nightly_pins: list[tuple[str, str, str, str]] = []
    nightly_invocations: list[tuple[str, str, str, str, str | None]] = []

    for rel_file, scope_label, steps in step_scopes:
        if rel_file == CI_WORKFLOW_REL and scope_label == "job 'rust'":
            errors.extend(_check_ci_rust_job_guardrails(rel_file, scope_label, steps))
        scope_nightly_pin: str | None = None
        scope_invocations: list[tuple[str, str]] = []
        for idx, step in enumerate(steps, start=1):
            if not isinstance(step, dict):
                continue
            step_label = step.get("name") or f"step #{idx}"
            uses = step.get("uses")
            if isinstance(uses, str):
                uses_str = uses.strip()
                with_cfg = step.get("with")

                if RUST_TOOLCHAIN_ACTION_RE.match(uses_str):
                    raw_toolchain = (
                        with_cfg.get("toolchain") if isinstance(with_cfg, dict) else None
                    )
                    toolchain = _coerce_scalar_str(raw_toolchain)

                    if toolchain is not None and (
                        toolchain == "nightly" or toolchain.startswith("nightly-")
                    ):
                        checked += 1
                        if not is_valid_dated_nightly(toolchain):
                            errors.append(
                                f"{rel_file} ({scope_label}, {step_label}): "
                                "nightly dtolnay/rust-toolchain must pin an exact date "
                                f"'nightly-YYYY-MM-DD' (found {toolchain!r})"
                            )
                        else:
                            scope_nightly_pin = toolchain
                            nightly_pins.append((toolchain, rel_file, scope_label, step_label))
                        continue

                    checked += 1
                    stable_checked += 1
                    if toolchain is None:
                        errors.append(
                            f"{rel_file} ({scope_label}, {step_label}): "
                            f"dtolnay/rust-toolchain is missing pinned 'with.toolchain' "
                            f"(expected {expected!r} from {RUST_TOOLCHAIN_REL})"
                        )
                    elif toolchain != expected:
                        errors.append(
                            f"{rel_file} ({scope_label}, {step_label}): "
                            f"expected toolchain {expected!r} (from {RUST_TOOLCHAIN_REL}), "
                            f"found {toolchain!r}"
                        )
                elif ZIG_SETUP_ACTION_RE.match(uses_str):
                    raw_version = (
                        with_cfg.get("version") if isinstance(with_cfg, dict) else None
                    )
                    version = _coerce_scalar_str(raw_version)
                    if version is None:
                        errors.append(
                            f"{rel_file} ({scope_label}, {step_label}): "
                            "mlugg/setup-zig is missing pinned 'with.version' "
                            "(expected an exact X.Y.Z release such as '0.17.0')"
                        )
                    elif not EXACT_SEMVER_RE.fullmatch(version):
                        errors.append(
                            f"{rel_file} ({scope_label}, {step_label}): "
                            "mlugg/setup-zig 'with.version' must be an exact X.Y.Z release "
                            f"(found {version!r})"
                        )
                elif INSTALL_ACTION_RE.match(uses_str):
                    raw_tool = (
                        with_cfg.get("tool") if isinstance(with_cfg, dict) else None
                    )
                    tool_spec = _coerce_scalar_str(raw_tool)
                    if tool_spec is None:
                        errors.append(
                            f"{rel_file} ({scope_label}, {step_label}): "
                            "taiki-e/install-action is missing pinned 'with.tool' "
                            "(expected one or more comma-separated '<tool>@X.Y.Z' pins)"
                        )
                    else:
                        for raw_entry in tool_spec.split(","):
                            entry = raw_entry.strip()
                            if not entry:
                                errors.append(
                                    f"{rel_file} ({scope_label}, {step_label}): "
                                    "taiki-e/install-action 'with.tool' contains an empty "
                                    f"comma-separated entry (found {tool_spec!r})"
                                )
                                continue
                            if "@" not in entry:
                                errors.append(
                                    f"{rel_file} ({scope_label}, {step_label}): "
                                    "taiki-e/install-action 'with.tool' entry must pin an exact "
                                    f"'<tool>@X.Y.Z' version (found {entry!r})"
                                )
                                continue
                            tool_name, version = entry.split("@", 1)
                            if not INSTALL_TOOL_NAME_RE.fullmatch(
                                tool_name
                            ) or not EXACT_SEMVER_RE.fullmatch(version):
                                errors.append(
                                    f"{rel_file} ({scope_label}, {step_label}): "
                                    "taiki-e/install-action 'with.tool' entry must match "
                                    f"'<tool>@X.Y.Z' with an exact semver release (found {entry!r})"
                                )

            run_script = step.get("run")
            if isinstance(run_script, str):
                for line in run_script.splitlines():
                    if line.lstrip().startswith("#"):
                        continue
                    for match in CARGO_NIGHTLY_INVOCATION_RE.finditer(line):
                        invoked = match.group("toolchain")
                        if not is_valid_dated_nightly(invoked):
                            errors.append(
                                f"{rel_file} ({scope_label}, {step_label}): "
                                f"'cargo +{invoked}' must use an exact dated nightly "
                                "'nightly-YYYY-MM-DD'"
                            )
                        else:
                            scope_invocations.append((invoked, step_label))

        for invoked, step_label in scope_invocations:
            if scope_nightly_pin is not None and invoked != scope_nightly_pin:
                errors.append(
                    f"{rel_file} ({scope_label}, {step_label}): "
                    f"'cargo +{invoked}' does not match pinned nightly "
                    f"toolchain {scope_nightly_pin!r}"
                )
            nightly_invocations.append((invoked, rel_file, scope_label, step_label, scope_nightly_pin))

    unique_nightly_pins = sorted({pin for pin, _, _, _ in nightly_pins})
    if len(unique_nightly_pins) > 1:
        details = ", ".join(
            f"{rel_file} ({scope_label}): {pin!r}"
            for pin, rel_file, scope_label, _ in nightly_pins
        )
        errors.append(
            f"{WORKFLOWS_REL}: nightly dtolnay/rust-toolchain pins drifted across workflows/actions "
            f"(expected one shared nightly-YYYY-MM-DD pin; found {details})"
        )
    elif len(unique_nightly_pins) == 1:
        shared_nightly = unique_nightly_pins[0]
        for invoked, rel_file, scope_label, step_label, scope_nightly_pin in nightly_invocations:
            if invoked != shared_nightly and (
                scope_nightly_pin is None or scope_nightly_pin != shared_nightly
            ):
                errors.append(
                    f"{rel_file} ({scope_label}, {step_label}): "
                    f"'cargo +{invoked}' does not match shared nightly toolchain "
                    f"{shared_nightly!r}"
                )
    elif nightly_invocations:
        for invoked, rel_file, scope_label, step_label, _ in nightly_invocations:
            errors.append(
                f"{rel_file} ({scope_label}, {step_label}): "
                f"'cargo +{invoked}' has no corresponding pinned nightly "
                "dtolnay/rust-toolchain step"
            )

    if stable_checked == 0:
        errors.append(
            f"{WORKFLOWS_REL}: no non-nightly dtolnay/rust-toolchain steps were found"
        )

    return checked, errors


def _parse_volume_mount(entry: Any) -> tuple[str | None, str | None]:
    """Return (source, target) for a Compose volume entry (short string or long dict)."""
    if isinstance(entry, str):
        parts = entry.split(":")
        if len(parts) >= 2:
            return parts[0].strip(), parts[1].strip()
        return None, None
    if isinstance(entry, dict):
        source = entry.get("source")
        target = entry.get("target")
        return (
            source.strip() if isinstance(source, str) else None,
            target.strip() if isinstance(target, str) else None,
        )
    return None, None


def check_compose_migrations(root: Path) -> tuple[int, list[str]]:
    """Verify every migrations/*.up.sql file is mounted in deploy/docker-compose.yml postgres.volumes."""
    migrations_dir = root / MIGRATIONS_REL
    if not migrations_dir.is_dir():
        return 0, [f"{MIGRATIONS_REL}: directory does not exist"]

    up_files = sorted(p.name for p in migrations_dir.glob("*.up.sql") if p.is_file())
    if not up_files:
        return 0, [f"{MIGRATIONS_REL}: no *.up.sql migration files found"]

    compose_path = root / COMPOSE_REL
    try:
        doc = yaml.safe_load(compose_path.read_text(encoding="utf-8"))
    except (OSError, yaml.YAMLError) as exc:
        return 0, [f"{COMPOSE_REL}: failed to read/parse YAML: {exc}"]

    if not isinstance(doc, dict):
        return 0, [f"{COMPOSE_REL}: compose root must be a YAML mapping"]

    services = doc.get("services")
    postgres = services.get("postgres") if isinstance(services, dict) else None
    if not isinstance(postgres, dict):
        return 0, [f"{COMPOSE_REL}: missing 'services.postgres' definition"]

    volumes = postgres.get("volumes")
    if not isinstance(volumes, list):
        return 0, [f"{COMPOSE_REL}: 'services.postgres.volumes' must be a list"]

    mounted_by_source: dict[str, str] = {}
    errors: list[str] = []

    for entry in volumes:
        source, target = _parse_volume_mount(entry)
        if source is None or target is None:
            continue
        if source.startswith(COMPOSE_MIGRATIONS_PREFIX) and source.endswith(".up.sql"):
            filename = source[len(COMPOSE_MIGRATIONS_PREFIX) :]
            mounted_by_source[filename] = target
            expected_target = f"{INITDB_PREFIX}{filename}"
            if target != expected_target:
                errors.append(
                    f"{COMPOSE_REL} (service 'postgres' volumes): migration '{filename}' "
                    f"mounted at {target!r}, expected {expected_target!r}"
                )

    expected_set = set(up_files)
    mounted_set = set(mounted_by_source.keys())

    for missing in sorted(expected_set - mounted_set):
        errors.append(
            f"{COMPOSE_REL} (service 'postgres' volumes): missing mount for "
            f"{MIGRATIONS_REL}/{missing} (expected "
            f"'{COMPOSE_MIGRATIONS_PREFIX}{missing}:{INITDB_PREFIX}{missing}:ro')"
        )

    for stale in sorted(mounted_set - expected_set):
        errors.append(
            f"{COMPOSE_REL} (service 'postgres' volumes): stale mount for "
            f"'{COMPOSE_MIGRATIONS_PREFIX}{stale}' (file does not exist in {MIGRATIONS_REL}/)"
        )

    return len(up_files), errors


def check_toolchain_sync(root: Path) -> tuple[str | None, int, int, list[str]]:
    """Run all toolchain parity and Compose migration mount checks under `root`."""
    expected, errors = read_expected_toolchain(root)
    if expected is None:
        return None, 0, 0, errors

    total_pins = 0
    for count, sub_errors in (
        check_cargo_msrv(root, expected),
        check_dockerfile_rust_image(root, expected),
        check_compose_rust_sync(root, expected),
        check_workflow_toolchains(root, expected),
    ):
        total_pins += count
        errors.extend(sub_errors)

    migration_count, migration_errors = check_compose_migrations(root)
    errors.extend(migration_errors)

    return expected, total_pins, migration_count, errors


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description=(
            "Verify that Cargo.toml, Dockerfile, deploy/docker-compose.yml, and non-nightly "
            "dtolnay/rust-toolchain workflow steps match rust-toolchain.toml, that nightly "
            "workflow steps and cargo +nightly invocations share one exact dated "
            "nightly-YYYY-MM-DD pin, that every mlugg/setup-zig workflow step pins an exact "
            "X.Y.Z release, that every taiki-e/install-action step pins exact '<tool>@X.Y.Z' "
            "versions, and that every migrations/*.up.sql file is mounted in "
            "deploy/docker-compose.yml."
        )
    )
    parser.add_argument(
        "--root",
        type=Path,
        default=REPO_ROOT,
        help="Repository root directory (defaults to the repo containing this script).",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    expected, pin_count, migration_count, errors = check_toolchain_sync(args.root)
    if errors:
        for err in errors:
            print(f"ERROR: {err}", file=sys.stderr)
        return 1
    print(
        f"Toolchain sync check passed: Rust {expected} verified across {pin_count} pin(s) "
        f"and {migration_count} Compose migration mount(s)."
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
