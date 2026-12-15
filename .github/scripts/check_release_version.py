#!/usr/bin/env python3
"""Verify release version consistency across Cargo.toml ([workspace.package] and [workspace.dependencies]), Helm Chart.yaml, ui/package.json, and ui/package-lock.json."""

from __future__ import annotations

import argparse
import json
import re
import sys
import tomllib
from pathlib import Path
from typing import Any

try:
    import yaml
except ImportError:  # pragma: no cover - exercised explicitly via fallback helper tests
    yaml = None  # type: ignore[assignment]

REPO_ROOT = Path(__file__).resolve().parents[2]

CARGO_TOML_REL = Path("Cargo.toml")
CHART_YAML_REL = Path("deploy/helm/unbak/Chart.yaml")
UI_PACKAGE_JSON_REL = Path("ui/package.json")
UI_PACKAGE_LOCK_JSON_REL = Path("ui/package-lock.json")

_YAML_KV_RE = re.compile(r"^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$")


def _parse_yaml_scalar(raw_value: str) -> str | None:
    """Parse a single-line top-level YAML scalar string (fallback when PyYAML is absent)."""
    val = raw_value.strip()
    if not val or val.startswith("#"):
        return None
    if val[0] in {"'", '"'}:
        quote = val[0]
        end = val.find(quote, 1)
        if end == -1:
            return None
        trailing = val[end + 1 :].strip()
        if trailing and not trailing.startswith("#"):
            return None
        return val[1:end]
    # Unquoted scalar: strip inline comment if preceded by whitespace.
    comment_idx = val.find(" #")
    if comment_idx != -1:
        val = val[:comment_idx].strip()
    if val.lower() in {"null", "~", "true", "false"}:
        return None
    return val


def _parse_chart_yaml_fallback(raw: str) -> dict[str, Any]:
    """Minimal top-level scalar parser for Chart.yaml when PyYAML is unavailable."""
    result: dict[str, Any] = {}
    for line in raw.splitlines():
        if not line or line[0].isspace() or line.lstrip().startswith("#"):
            continue
        match = _YAML_KV_RE.match(line)
        if not match:
            continue
        key, raw_val = match.group(1), match.group(2)
        if key in {"version", "appVersion"}:
            result[key] = _parse_yaml_scalar(raw_val)
    return result


def _load_chart_yaml(path: Path) -> tuple[dict[str, Any] | None, str | None]:
    try:
        raw = path.read_text(encoding="utf-8")
    except OSError as exc:
        return None, f"{path}: failed to read file: {exc}"

    if yaml is not None:
        try:
            doc = yaml.safe_load(raw)
        except yaml.YAMLError as exc:
            return None, f"{path}: failed to parse YAML: {exc}"
    else:
        doc = _parse_chart_yaml_fallback(raw)

    if not isinstance(doc, dict):
        return None, f"{path}: YAML root must be a mapping"
    return doc, None


def _validate_version_str(value: Any, label: str) -> tuple[str | None, str | None]:
    if not isinstance(value, str) or not value.strip():
        return None, f"{label}: missing or non-string version (got {value!r})"
    return value.strip(), None


def read_manifest_versions(root: Path) -> tuple[dict[str, str], list[str]]:
    """Read versions from all release manifests under `root`. Returns (versions, errors)."""
    versions: dict[str, str] = {}
    errors: list[str] = []

    # 1. Cargo.toml -> [workspace.package].version & [workspace.dependencies] internal crates/ pins
    cargo_path = root / CARGO_TOML_REL
    try:
        cargo_doc = tomllib.loads(cargo_path.read_text(encoding="utf-8"))
    except (OSError, tomllib.TOMLDecodeError) as exc:
        errors.append(f"{CARGO_TOML_REL}: failed to read/parse TOML: {exc}")
    else:
        workspace = cargo_doc.get("workspace")
        if not isinstance(workspace, dict):
            errors.append(f"{CARGO_TOML_REL}: missing [workspace] table")
        else:
            ws_pkg = workspace.get("package")
            if not isinstance(ws_pkg, dict):
                errors.append(f"{CARGO_TOML_REL}: missing [workspace.package] table")
            else:
                ver, err = _validate_version_str(
                    ws_pkg.get("version"), f"{CARGO_TOML_REL} [workspace.package].version"
                )
                if err:
                    errors.append(err)
                elif ver is not None:
                    versions[f"{CARGO_TOML_REL} ([workspace.package].version)"] = ver

            ws_deps = workspace.get("dependencies")
            if ws_deps is not None:
                if not isinstance(ws_deps, dict):
                    errors.append(
                        f"{CARGO_TOML_REL}: [workspace.dependencies] must be a table"
                    )
                else:
                    for dep_name, dep_spec in ws_deps.items():
                        if not isinstance(dep_spec, dict):
                            continue
                        dep_path = dep_spec.get("path")
                        if not isinstance(dep_path, str) or not dep_path.startswith("crates/"):
                            continue
                        if "version" not in dep_spec:
                            continue
                        ver, err = _validate_version_str(
                            dep_spec.get("version"),
                            f"{CARGO_TOML_REL} [workspace.dependencies].{dep_name}.version",
                        )
                        if err:
                            errors.append(err)
                        elif ver is not None:
                            versions[
                                f"{CARGO_TOML_REL} ([workspace.dependencies].{dep_name}.version)"
                            ] = ver

    # 2. deploy/helm/unbak/Chart.yaml -> version & appVersion
    chart_path = root / CHART_YAML_REL
    chart_doc, chart_err = _load_chart_yaml(chart_path)
    if chart_err:
        errors.append(chart_err)
    elif chart_doc is not None:
        for field in ("version", "appVersion"):
            ver, err = _validate_version_str(
                chart_doc.get(field), f"{CHART_YAML_REL} {field}"
            )
            if err:
                errors.append(err)
            elif ver is not None:
                versions[f"{CHART_YAML_REL} ({field})"] = ver

    # 3. ui/package.json -> version
    ui_pkg_path = root / UI_PACKAGE_JSON_REL
    try:
        ui_doc = json.loads(ui_pkg_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        errors.append(f"{UI_PACKAGE_JSON_REL}: failed to read/parse JSON: {exc}")
    else:
        if not isinstance(ui_doc, dict):
            errors.append(f"{UI_PACKAGE_JSON_REL}: JSON root must be an object")
        else:
            ver, err = _validate_version_str(
                ui_doc.get("version"), f"{UI_PACKAGE_JSON_REL} version"
            )
            if err:
                errors.append(err)
            elif ver is not None:
                versions[f"{UI_PACKAGE_JSON_REL} (version)"] = ver

    # 4. ui/package-lock.json -> version & packages[""].version
    ui_lock_path = root / UI_PACKAGE_LOCK_JSON_REL
    try:
        ui_lock_doc = json.loads(ui_lock_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        errors.append(f"{UI_PACKAGE_LOCK_JSON_REL}: failed to read/parse JSON: {exc}")
    else:
        if not isinstance(ui_lock_doc, dict):
            errors.append(f"{UI_PACKAGE_LOCK_JSON_REL}: JSON root must be an object")
        else:
            ver, err = _validate_version_str(
                ui_lock_doc.get("version"), f"{UI_PACKAGE_LOCK_JSON_REL} version"
            )
            if err:
                errors.append(err)
            elif ver is not None:
                versions[f"{UI_PACKAGE_LOCK_JSON_REL} (version)"] = ver

            packages = ui_lock_doc.get("packages")
            if not isinstance(packages, dict):
                errors.append(
                    f'{UI_PACKAGE_LOCK_JSON_REL}: missing or non-object "packages" field'
                )
            else:
                root_pkg = packages.get("")
                if not isinstance(root_pkg, dict):
                    errors.append(
                        f'{UI_PACKAGE_LOCK_JSON_REL}: missing or non-object packages[""] entry'
                    )
                else:
                    ver, err = _validate_version_str(
                        root_pkg.get("version"),
                        f'{UI_PACKAGE_LOCK_JSON_REL} packages[""].version',
                    )
                    if err:
                        errors.append(err)
                    elif ver is not None:
                        versions[f'{UI_PACKAGE_LOCK_JSON_REL} (packages[""].version)'] = ver

    return versions, errors


def check_release_versions(
    root: Path, expected_version: str | None = None
) -> tuple[dict[str, str], list[str]]:
    """Validate that all release manifests agree with each other and (if given) expected_version."""
    normalized_expected: str | None = None
    if expected_version is not None:
        stripped = expected_version.strip().removeprefix("v")
        if not stripped:
            return {}, [f"expected version must be non-empty (got {expected_version!r})"]
        normalized_expected = stripped

    versions, errors = read_manifest_versions(root)
    if errors:
        return versions, errors

    if normalized_expected is not None:
        for label, found in versions.items():
            if found != normalized_expected:
                errors.append(
                    f"{label}: expected version {normalized_expected!r}, found {found!r}"
                )
    else:
        unique_versions = sorted(set(versions.values()))
        if len(unique_versions) != 1:
            details = ", ".join(f"{label}={ver!r}" for label, ver in versions.items())
            errors.append(f"manifest version mismatch across release files: {details}")

    return versions, errors


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description=(
            "Check that Cargo.toml ([workspace.package].version and internal crates/ "
            "[workspace.dependencies] pins), deploy/helm/unbak/Chart.yaml (version & appVersion), "
            "ui/package.json, and ui/package-lock.json share a consistent version, "
            "optionally matching an expected release version."
        )
    )
    parser.add_argument(
        "expected_version",
        nargs="?",
        default=None,
        help="Optional release version (e.g. 0.1.0 or v0.1.0). Omit to run in consistency mode.",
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
    versions, errors = check_release_versions(args.root, args.expected_version)
    if errors:
        for err in errors:
            print(f"ERROR: {err}", file=sys.stderr)
        return 1

    resolved = next(iter(versions.values()))
    mode = (
        f"matches expected version {resolved}"
        if args.expected_version is not None
        else f"consistent at version {resolved}"
    )
    print(f"Release version check passed: {len(versions)} manifest field(s) {mode}.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
