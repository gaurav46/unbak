#!/usr/bin/env python3
"""Verify deploy/helm/unbak renders valid args, sibling secret mounts, and fail-closed guards."""

from __future__ import annotations

import os
import posixpath
import re
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

import yaml

REPO_ROOT = Path(__file__).resolve().parents[2]
CHART_DIR = REPO_ROOT / "deploy" / "helm" / "unbak"
SERVER_MAIN_RS = REPO_ROOT / "crates" / "unbak-server" / "src" / "main.rs"
WORKER_MAIN_RS = REPO_ROOT / "crates" / "unbak-worker" / "src" / "main.rs"

BASE_VALID_SETS = [
    "kek.existingSecretName=unbak-kek",
    "postgres.existingSecretName=unbak-postgres",
    "server.bootstrap.admin.existingSecretName=unbak-bootstrap-admin",
    "worker.auth.existingSecretName=unbak-worker-auth",
    "networkPolicy.enabled=false",
]
MAX_BUDGET_CAPACITY = (1 << 32) - 1  # unbak_core::MAX_BUDGET_CAPACITY (u32::MAX)


def helm_bin() -> str:
    configured = os.environ.get("HELM_BIN")
    if configured:
        return configured
    found = shutil.which("helm")
    if not found:
        raise RuntimeError("helm executable not found on PATH (set HELM_BIN to override)")
    return found


def run_helm(args: list[str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [helm_bin(), *args],
        cwd=REPO_ROOT,
        text=True,
        capture_output=True,
        check=False,
    )


def render_chart(extra_sets: list[str] | None = None) -> list[dict[str, Any]]:
    cmd = ["template", "unbak", str(CHART_DIR)]
    for item in BASE_VALID_SETS + (extra_sets or []):
        cmd.extend(["--set", item])
    proc = run_helm(cmd)
    if proc.returncode != 0:
        raise AssertionError(
            f"helm template unexpectedly failed (exit {proc.returncode}):\n{proc.stderr}"
        )
    return [doc for doc in yaml.safe_load_all(proc.stdout) if isinstance(doc, dict)]


def render_chart_expect_failure(extra_sets: list[str], expected_substring: str) -> None:
    cmd = ["template", "unbak", str(CHART_DIR)]
    for item in BASE_VALID_SETS + extra_sets:
        cmd.extend(["--set", item])
    proc = run_helm(cmd)
    if proc.returncode == 0:
        raise AssertionError(
            f"expected helm template to fail for overrides {extra_sets}, but it succeeded"
        )
    combined = f"{proc.stdout}\n{proc.stderr}"
    if expected_substring not in combined:
        raise AssertionError(
            f"expected error containing {expected_substring!r}, got:\n{combined}"
        )


def parse_clap_long_flags_from_source(
    source: str, struct_name: str, source_label: str = "<source>"
) -> set[str]:
    match = re.search(
        rf"struct\s+{re.escape(struct_name)}\s*\{{(?P<body>.*?)\n\}}",
        source,
        re.DOTALL,
    )
    if not match:
        raise AssertionError(f"could not locate struct {struct_name} in {source_label}")
    body = match.group("body")

    flags: set[str] = set()
    pending_args: list[str] = []
    collecting_arg: list[str] | None = None
    for raw_line in body.splitlines():
        line = raw_line.strip()
        if collecting_arg is not None:
            collecting_arg.append(line)
            if ")]" in line:
                pending_args.append(" ".join(collecting_arg))
                collecting_arg = None
            continue
        if line.startswith("#[arg("):
            if ")]" in line:
                pending_args.append(line)
            else:
                collecting_arg = [line]
            continue
        if pending_args and not line.startswith("#[") and not line.startswith("//"):
            field_match = re.match(r"(?:pub\s+)?(?P<name>[a-zA-Z0-9_]+)\s*:", line)
            if field_match:
                combined_arg = " ".join(pending_args)
                explicit = re.search(r'long\s*=\s*"([^"]+)"', combined_arg)
                if explicit:
                    flags.add(f"--{explicit.group(1)}")
                elif re.search(r"\blong\b", combined_arg):
                    flags.add(f"--{field_match.group('name').replace('_', '-')}")
                pending_args.clear()
    if not flags:
        raise AssertionError(f"no clap --long flags parsed from {struct_name} in {source_label}")
    return flags


def extract_clap_long_flags(main_rs: Path, struct_name: str) -> set[str]:
    return parse_clap_long_flags_from_source(
        main_rs.read_text(encoding="utf-8"), struct_name, str(main_rs)
    )


def verify_clap_parser_multiline() -> None:
    sample = """
struct SampleArgs {
    #[arg(
        long,
        default_value = "http://127.0.0.1:8080",
    )]
    server_url: String,

    #[arg(
        long = "cors-origin",
        value_name = "ORIGIN"
    )]
    cors_origins: Vec<String>,
}
"""
    parsed = parse_clap_long_flags_from_source(sample, "SampleArgs", "<multiline-test>")
    assert parsed == {"--server-url", "--cors-origin"}, f"multiline clap parse failed: {parsed}"


def extract_flag_names(args: list[str]) -> set[str]:
    names: set[str] = set()
    for arg in args:
        if arg.startswith("--"):
            names.add(arg.split("=", 1)[0])
    return names


def find_deployment(docs: list[dict[str, Any]], name_suffix: str) -> dict[str, Any]:
    for doc in docs:
        if doc.get("kind") == "Deployment" and doc.get("metadata", {}).get("name", "").endswith(
            name_suffix
        ):
            return doc
    raise AssertionError(f"Deployment ending with {name_suffix!r} not found")


def paths_overlap(dir_a: str, dir_b: str) -> bool:
    a = posixpath.normpath(dir_a)
    b = posixpath.normpath(dir_b)
    if a == b:
        return True
    a_prefix = a.rstrip("/") + "/"
    b_prefix = b.rstrip("/") + "/"
    return b.startswith(a_prefix) or a.startswith(b_prefix)


def verify_default_render(server_flags: set[str], worker_flags: set[str]) -> None:
    docs = render_chart()

    server = find_deployment(docs, "-server")
    assert server["spec"]["replicas"] == 1, (
        f"expected default server replicaCount=1 for InMemoryStore, got {server['spec']['replicas']}"
    )
    server_container = server["spec"]["template"]["spec"]["containers"][0]
    server_args = server_container.get("args", [])
    expected_server_args = [
        "--bind=0.0.0.0:8080",
        "--bootstrap-admin-user=admin",
        "--bootstrap-admin-password-file=/run/secrets/unbak/bootstrap-admin/password",
    ]
    assert server_args == expected_server_args, (
        f"unexpected server args:\n  got:      {server_args}\n  expected: {expected_server_args}"
    )
    unknown_server = extract_flag_names(server_args) - server_flags
    assert not unknown_server, f"unsupported server flags: {unknown_server}"

    server_env = {e["name"]: e.get("value") for e in server_container.get("env", [])}
    assert server_env["UNBAK_LISTEN_ADDR"] == "0.0.0.0:8080", (
        f"unexpected UNBAK_LISTEN_ADDR: {server_env['UNBAK_LISTEN_ADDR']}"
    )

    server_sc = server_container["securityContext"]
    assert server_sc["readOnlyRootFilesystem"] is True
    assert server_sc["runAsUser"] == 65532

    server_mounts = {m["name"]: m for m in server_container["volumeMounts"]}
    assert server_mounts["kek"]["mountPath"] == "/run/secrets/unbak/kek"
    assert server_mounts["kek"]["readOnly"] is True
    assert "subPath" not in server_mounts["kek"]
    assert server_mounts["bootstrap-admin"]["mountPath"] == "/run/secrets/unbak/bootstrap-admin"
    assert server_mounts["bootstrap-admin"]["readOnly"] is True
    assert "subPath" not in server_mounts["bootstrap-admin"]
    assert not paths_overlap(
        server_mounts["kek"]["mountPath"], server_mounts["bootstrap-admin"]["mountPath"]
    )
    assert "bootstrap-approver" not in server_mounts
    # The dedicated worker account is opt-in, so releases upgrading without it render unchanged.
    assert "bootstrap-worker" not in server_mounts

    server_volumes = {v["name"]: v for v in server["spec"]["template"]["spec"]["volumes"]}
    assert server_volumes["kek"]["secret"]["defaultMode"] == 288
    assert server_volumes["kek"]["secret"]["items"] == [{"key": "kek.json", "path": "kek.json"}]
    assert server_volumes["bootstrap-admin"]["secret"]["secretName"] == "unbak-bootstrap-admin"
    assert server_volumes["bootstrap-admin"]["secret"]["defaultMode"] == 288
    assert server_volumes["bootstrap-admin"]["secret"]["items"] == [
        {"key": "password", "path": "password"}
    ]
    assert "bootstrap-worker" not in server_volumes

    worker = find_deployment(docs, "-worker")
    worker_container = worker["spec"]["template"]["spec"]["containers"][0]
    worker_args = worker_container.get("args", [])
    expected_worker_args = [
        "--server-url=http://unbak-server:8080",
        "--worker-id=$(UNBAK_WORKER_ID)",
        "--username=admin",
        "--password-file",
        "/run/secrets/unbak/worker/password",
        f"--memory-limit-bytes={MAX_BUDGET_CAPACITY}",
        "--poll-interval-ms=2000",
    ]
    assert worker_args == expected_worker_args, (
        f"unexpected worker args:\n  got:      {worker_args}\n  expected: {expected_worker_args}"
    )
    budget_arg = next(a for a in worker_args if a.startswith("--memory-limit-bytes="))
    budget_val = int(budget_arg.split("=", 1)[1])
    assert 1 <= budget_val <= MAX_BUDGET_CAPACITY, (
        f"rendered --memory-limit-bytes={budget_val} outside [1, {MAX_BUDGET_CAPACITY}]"
    )
    poll_arg = next(a for a in worker_args if a.startswith("--poll-interval-ms="))
    poll_val = int(poll_arg.split("=", 1)[1])
    assert poll_val >= 1, f"rendered --poll-interval-ms={poll_val} must be >= 1"
    unknown_worker = extract_flag_names(worker_args) - worker_flags
    assert not unknown_worker, f"unsupported worker flags: {unknown_worker}"
    assert "ports" not in worker_container, "worker container must expose zero inbound ports"

    worker_sc = worker_container["securityContext"]
    assert worker_sc["readOnlyRootFilesystem"] is True
    assert worker_sc["runAsUser"] == 65532

    worker_mounts = {m["name"]: m for m in worker_container["volumeMounts"]}
    kek_mount = worker_mounts["kek"]
    auth_mount = worker_mounts["worker-auth"]
    assert kek_mount["mountPath"] == "/run/secrets/unbak/kek"
    assert kek_mount["readOnly"] is True
    assert "subPath" not in kek_mount
    assert auth_mount["mountPath"] == "/run/secrets/unbak/worker"
    assert auth_mount["readOnly"] is True
    assert "subPath" not in auth_mount
    assert not paths_overlap(kek_mount["mountPath"], auth_mount["mountPath"])

    worker_volumes = {v["name"]: v for v in worker["spec"]["template"]["spec"]["volumes"]}
    assert worker_volumes["kek"]["secret"]["defaultMode"] == 288
    assert worker_volumes["kek"]["secret"]["items"] == [{"key": "kek.json", "path": "kek.json"}]
    assert worker_volumes["worker-auth"]["secret"]["defaultMode"] == 288
    assert worker_volumes["worker-auth"]["secret"]["items"] == [
        {"key": "password", "path": "password"}
    ]


def verify_dedicated_worker_render(server_flags: set[str]) -> None:
    docs = render_chart(["server.bootstrap.worker.existingSecretName=unbak-bootstrap-worker"])
    server = find_deployment(docs, "-server")
    server_container = server["spec"]["template"]["spec"]["containers"][0]
    server_args = server_container.get("args", [])
    assert server_args == [
        "--bind=0.0.0.0:8080",
        "--bootstrap-admin-user=admin",
        "--bootstrap-admin-password-file=/run/secrets/unbak/bootstrap-admin/password",
        "--bootstrap-worker-user=worker",
        "--bootstrap-worker-password-file=/run/secrets/unbak/bootstrap-worker/password",
    ], f"unexpected dedicated-worker server args: {server_args}"
    unknown_server = extract_flag_names(server_args) - server_flags
    assert not unknown_server, f"unsupported server flags: {unknown_server}"

    server_mounts = {m["name"]: m for m in server_container["volumeMounts"]}
    assert server_mounts["bootstrap-worker"]["mountPath"] == "/run/secrets/unbak/bootstrap-worker"
    assert server_mounts["bootstrap-worker"]["readOnly"] is True
    assert "subPath" not in server_mounts["bootstrap-worker"]
    for other in ("kek", "bootstrap-admin"):
        assert not paths_overlap(
            server_mounts[other]["mountPath"], server_mounts["bootstrap-worker"]["mountPath"]
        )
    server_volumes = {v["name"]: v for v in server["spec"]["template"]["spec"]["volumes"]}
    assert server_volumes["bootstrap-worker"]["secret"]["secretName"] == "unbak-bootstrap-worker"
    assert server_volumes["bootstrap-worker"]["secret"]["defaultMode"] == 288
    assert server_volumes["bootstrap-worker"]["secret"]["items"] == [
        {"key": "password", "path": "password"}
    ]

    # With worker.auth.username empty, workers sign in as the dedicated account.
    worker = find_deployment(docs, "-worker")
    worker_args = worker["spec"]["template"]["spec"]["containers"][0].get("args", [])
    assert "--username=worker" in worker_args, f"unexpected worker args: {worker_args}"

    # An explicit worker.auth.username always wins.
    explicit_docs = render_chart(["server.bootstrap.worker.existingSecretName=unbak-bootstrap-worker", "worker.auth.username=pool-runner"])
    explicit_worker = find_deployment(explicit_docs, "-worker")
    explicit_args = explicit_worker["spec"]["template"]["spec"]["containers"][0].get("args", [])
    assert "--username=pool-runner" in explicit_args, f"unexpected worker args: {explicit_args}"


def verify_custom_overrides(server_flags: set[str], worker_flags: set[str]) -> None:
    docs = render_chart(
        [
            "server.listenPort=9090",
            "server.replicaCount=2",
            "server.allowMultiReplicaInMemory=true",
            "server.corsOrigins[0]=https://ui.example.com",
            "server.corsOrigins[1]=https://admin.example.com",
            "server.bootstrap.admin.user=ops-admin",
            "server.bootstrap.approver.existingSecretName=unbak-bootstrap-approver",
            "server.bootstrap.approver.user=privacy-approver",
            "server.bootstrap.worker.existingSecretName=unbak-bootstrap-worker",
            "server.bootstrap.worker.user=pool-worker",
            "worker.auth.mode=tokenFile",
            "worker.concurrency.leasePollIntervalSeconds=0.29",
            "kek.mountPath=/run/secrets/unbak/kek/kek.json",
            "worker.auth.mountPath=/run/secrets/unbak/kek-worker/token",
        ]
    )
    server = find_deployment(docs, "-server")
    assert server["spec"]["replicas"] == 2
    server_container = server["spec"]["template"]["spec"]["containers"][0]
    server_args = server_container["args"]
    assert server_args == [
        "--bind=0.0.0.0:9090",
        "--cors-origin=https://ui.example.com",
        "--cors-origin=https://admin.example.com",
        "--bootstrap-admin-user=ops-admin",
        "--bootstrap-admin-password-file=/run/secrets/unbak/bootstrap-admin/password",
        "--bootstrap-approver-user=privacy-approver",
        "--bootstrap-approver-password-file=/run/secrets/unbak/bootstrap-approver/password",
        "--bootstrap-worker-user=pool-worker",
        "--bootstrap-worker-password-file=/run/secrets/unbak/bootstrap-worker/password",
    ], f"unexpected custom server args: {server_args}"
    server_env = {e["name"]: e.get("value") for e in server_container.get("env", [])}
    assert server_env["UNBAK_LISTEN_ADDR"] == "0.0.0.0:9090"
    assert not (extract_flag_names(server_args) - server_flags)

    server_mounts = {m["name"]: m for m in server_container["volumeMounts"]}
    assert server_mounts["bootstrap-approver"]["mountPath"] == "/run/secrets/unbak/bootstrap-approver"
    assert server_mounts["bootstrap-approver"]["readOnly"] is True
    assert "subPath" not in server_mounts["bootstrap-approver"]

    worker = find_deployment(docs, "-worker")
    worker_args = worker["spec"]["template"]["spec"]["containers"][0]["args"]
    assert "--token-file" in worker_args
    assert "/run/secrets/unbak/kek-worker/token" in worker_args
    assert not any(a.startswith("--username") for a in worker_args)
    assert "--poll-interval-ms=290" in worker_args, (
        f"expected rounded 290ms poll interval for 0.29s: {worker_args}"
    )
    assert not (extract_flag_names(worker_args) - worker_flags)
    worker_volumes = {v["name"]: v for v in worker["spec"]["template"]["spec"]["volumes"]}
    assert worker_volumes["worker-auth"]["secret"]["items"] == [{"key": "token", "path": "token"}]

    # tokenFile mode without a dedicated worker account renders no bootstrap-worker flags
    token_only_docs = render_chart(
        [
            "worker.auth.mode=tokenFile",
            "server.bootstrap.worker.existingSecretName=",
        ]
    )
    token_only_server = find_deployment(token_only_docs, "-server")
    token_only_server_container = token_only_server["spec"]["template"]["spec"]["containers"][0]
    assert not any(
        a.startswith("--bootstrap-worker-") for a in token_only_server_container["args"]
    )
    token_only_mounts = {m["name"] for m in token_only_server_container["volumeMounts"]}
    assert "bootstrap-worker" not in token_only_mounts


def verify_fail_closed_guards() -> None:
    # Identical parent directories
    render_chart_expect_failure(
        [
            "kek.mountPath=/run/secrets/unbak/kek.json",
            "worker.auth.mountPath=/run/secrets/unbak/token",
        ],
        "Secret mount path collision",
    )
    # kek parent dir nests worker.auth parent dir (previous buggy default)
    render_chart_expect_failure(
        [
            "kek.mountPath=/run/secrets/unbak/kek",
            "worker.auth.mountPath=/run/secrets/unbak/worker/token",
        ],
        "Secret mount path collision",
    )
    # worker.auth parent dir nests kek parent dir (reverse)
    render_chart_expect_failure(
        [
            "kek.mountPath=/run/secrets/unbak/kek/kek.json",
            "worker.auth.mountPath=/run/secrets/unbak/token",
        ],
        "Secret mount path collision",
    )
    # Root directory nesting
    render_chart_expect_failure(
        [
            "kek.mountPath=/kek.json",
            "worker.auth.mountPath=/run/secrets/unbak/worker/token",
        ],
        "Secret mount path collision",
    )
    # Trailing-slash and relative secret mount paths
    render_chart_expect_failure(
        ["kek.mountPath=/run/secrets/unbak/kek/kek.json/"],
        "Invalid kek.mountPath",
    )
    render_chart_expect_failure(
        ["worker.auth.mountPath=/run/secrets/unbak/worker/token/"],
        "Invalid worker.auth.mountPath",
    )
    render_chart_expect_failure(
        ["kek.mountPath=run/secrets/unbak/kek/kek.json"],
        "Invalid kek.mountPath",
    )
    render_chart_expect_failure(
        ["worker.auth.mountPath=run/secrets/unbak/worker/token"],
        "Invalid worker.auth.mountPath",
    )
    # worker.byteBudgetBytes bounds (1..=unbak_core::MAX_BUDGET_CAPACITY)
    render_chart_expect_failure(
        [f"worker.byteBudgetBytes={MAX_BUDGET_CAPACITY + 1}"],
        "Invalid worker.byteBudgetBytes",
    )
    render_chart_expect_failure(
        ["worker.byteBudgetBytes=0"],
        "Invalid worker.byteBudgetBytes",
    )
    render_chart_expect_failure(
        ["worker.byteBudgetBytes=-1"],
        "Invalid worker.byteBudgetBytes",
    )
    # worker.concurrency.leasePollIntervalSeconds bounds (>= 0.001)
    render_chart_expect_failure(
        ["worker.concurrency.leasePollIntervalSeconds=0"],
        "Invalid worker.concurrency.leasePollIntervalSeconds",
    )
    render_chart_expect_failure(
        ["worker.concurrency.leasePollIntervalSeconds=-1"],
        "Invalid worker.concurrency.leasePollIntervalSeconds",
    )
    render_chart_expect_failure(
        ["worker.concurrency.leasePollIntervalSeconds=0.0004"],
        "Invalid worker.concurrency.leasePollIntervalSeconds",
    )
    # Risk R7 blast-radius separation preserved across KEK, Postgres, worker auth, and bootstrap Secrets
    render_chart_expect_failure(
        ["postgres.existingSecretName=unbak-kek"],
        "Risk R7 violation",
    )
    render_chart_expect_failure(
        ["worker.auth.existingSecretName=unbak-kek"],
        "Risk R7 violation",
    )
    render_chart_expect_failure(
        ["server.bootstrap.admin.existingSecretName=unbak-kek"],
        "Risk R7 violation",
    )
    render_chart_expect_failure(
        ["server.bootstrap.admin.existingSecretName=unbak-postgres"],
        "Risk R7",
    )
    render_chart_expect_failure(
        ["worker.auth.existingSecretName=unbak-bootstrap-admin"],
        "Risk R7",
    )
    render_chart_expect_failure(
        ["server.bootstrap.approver.existingSecretName=unbak-bootstrap-admin"],
        "Risk R7",
    )
    render_chart_expect_failure(
        ["server.bootstrap.worker.existingSecretName=unbak-kek"],
        "Risk R7 violation",
    )
    render_chart_expect_failure(
        ["server.bootstrap.worker.existingSecretName=unbak-postgres"],
        "Risk R7",
    )
    render_chart_expect_failure(
        ["server.bootstrap.worker.existingSecretName=unbak-bootstrap-admin"],
        "Risk R7",
    )
    render_chart_expect_failure(
        ["server.bootstrap.worker.existingSecretName=unbak-worker-auth"],
        "Risk R7",
    )
    render_chart_expect_failure(
        [
            "server.bootstrap.worker.existingSecretName=unbak-bootstrap-worker",
            "server.bootstrap.approver.existingSecretName=unbak-bootstrap-worker",
        ],
        "Risk R7",
    )
    # Missing bootstrap admin/worker Secrets and InMemoryStore multi-replica guard
    render_chart_expect_failure(
        ["server.bootstrap.admin.existingSecretName="],
        "server.bootstrap.admin.existingSecretName is required",
    )
    render_chart_expect_failure(
        ["server.bootstrap.worker.existingSecretName=unbak-bootstrap-worker", "server.bootstrap.worker.user="],
        "server.bootstrap.worker.user must not be empty",
    )
    render_chart_expect_failure(
        ["server.replicaCount=2"],
        "Invalid server.replicaCount (2)",
    )
    # Bootstrap Secret mount path collisions
    render_chart_expect_failure(
        ["server.bootstrap.admin.mountPath=/run/secrets/unbak/kek/password"],
        "Secret mount path collision",
    )
    render_chart_expect_failure(
        [
            "server.bootstrap.worker.existingSecretName=unbak-bootstrap-worker",
            "server.bootstrap.worker.mountPath=/run/secrets/unbak/bootstrap-admin/worker-pw",
        ],
        "Secret mount path collision",
    )
    render_chart_expect_failure(
        [
            "server.bootstrap.worker.existingSecretName=unbak-bootstrap-worker",
            "server.bootstrap.worker.mountPath=/run/secrets/unbak/worker/bootstrap-pw",
        ],
        "Secret mount path collision",
    )
    render_chart_expect_failure(
        [
            "server.bootstrap.approver.existingSecretName=unbak-bootstrap-approver",
            "server.bootstrap.approver.mountPath=/run/secrets/unbak/bootstrap-admin/approver-pw",
        ],
        "Secret mount path collision",
    )
    # Worker auth mode validation
    render_chart_expect_failure(
        ["worker.auth.mode=static"],
        "Invalid worker.auth.mode",
    )


def verify_helm_lint() -> None:
    cmd = ["lint", str(CHART_DIR)]
    for item in BASE_VALID_SETS:
        cmd.extend(["--set", item])
    proc = run_helm(cmd)
    if proc.returncode != 0:
        raise AssertionError(
            f"helm lint failed (exit {proc.returncode}):\n{proc.stdout}\n{proc.stderr}"
        )


def main() -> int:
    verify_clap_parser_multiline()
    server_flags = extract_clap_long_flags(SERVER_MAIN_RS, "ServerArgs")
    worker_flags = extract_clap_long_flags(WORKER_MAIN_RS, "WorkerArgs")
    verify_default_render(server_flags, worker_flags)
    verify_dedicated_worker_render(server_flags)
    verify_custom_overrides(server_flags, worker_flags)
    verify_fail_closed_guards()
    verify_helm_lint()
    print(
        "Helm render verification passed "
        f"(server flags: {sorted(server_flags)}; worker flags: {sorted(worker_flags)})"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
