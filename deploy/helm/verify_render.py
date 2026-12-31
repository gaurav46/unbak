#!/usr/bin/env python3
"""Verify deploy/helm/unbak renders valid args, sibling secret mounts, and fail-closed guards."""

from __future__ import annotations

import os
import posixpath
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

import yaml

REPO_ROOT = Path(__file__).resolve().parents[2]
SCRIPTS_DIR = REPO_ROOT / ".github" / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

from clap_flags import extract_clap_long_flags  # noqa: E402
CHART_DIR = REPO_ROOT / "deploy" / "helm" / "unbak"
SERVER_MAIN_RS = REPO_ROOT / "crates" / "unbak-server" / "src" / "main.rs"
WORKER_MAIN_RS = REPO_ROOT / "crates" / "unbak-worker" / "src" / "main.rs"

BASE_SECRET_SETS = [
    "kek.existingSecretName=unbak-kek",
    "postgres.existingSecretName=unbak-postgres",
    "server.bootstrap.admin.existingSecretName=unbak-bootstrap-admin",
    "worker.auth.existingSecretName=unbak-worker-auth",
]
BASE_VALID_SETS = [
    *BASE_SECRET_SETS,
    "networkPolicy.enabled=false",
]
DEFAULT_NETWORK_POLICY_PEER_SETS = [
    "networkPolicy.postgres.cidrs[0].cidr=198.51.100.0/24",
    "networkPolicy.postgres.cidrs[0].except[0]=198.51.100.128/25",
    "networkPolicy.worker.clickhouse.namespaceSelector.matchLabels.tier=analytics",
    "networkPolicy.worker.clickhouse.podSelector.matchLabels.app=clickhouse",
]
OIDC_VALID_SETS = [
    "oidc.enabled=true",
    "oidc.issuerUrl=https://idp.example.com",
    "oidc.clientId=unbak-client",
    "oidc.existingSecretName=unbak-oidc-client",
    "oidc.redirectUrl=https://unbak.example.com/api/auth/oidc/callback",
]
VAULT_TOKEN_VALID_SETS = [
    "externalSecretStores.hashicorpVault.enabled=true",
    "externalSecretStores.hashicorpVault.addr=https://vault.security.svc:8200",
    "externalSecretStores.hashicorpVault.existingTokenSecretName=unbak-vault-token",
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


def render_chart(
    extra_sets: list[str] | None = None,
    *,
    base_sets: list[str] | None = None,
) -> list[dict[str, Any]]:
    effective_base = BASE_VALID_SETS if base_sets is None else base_sets
    cmd = ["template", "unbak", str(CHART_DIR)]
    for item in effective_base + (extra_sets or []):
        cmd.extend(["--set", item])
    proc = run_helm(cmd)
    if proc.returncode != 0:
        raise AssertionError(
            f"helm template unexpectedly failed (exit {proc.returncode}):\n{proc.stderr}"
        )
    return [doc for doc in yaml.safe_load_all(proc.stdout) if isinstance(doc, dict)]


def render_chart_expect_failure(
    extra_sets: list[str],
    expected_substring: str,
    *,
    base_sets: list[str] | None = None,
) -> None:
    effective_base = BASE_VALID_SETS if base_sets is None else base_sets
    cmd = ["template", "unbak", str(CHART_DIR)]
    for item in effective_base + extra_sets:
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


def render_chart_with_default_network_policy(
    extra_sets: list[str] | None = None,
) -> list[dict[str, Any]]:
    """Render the chart without overriding networkPolicy.enabled (relying on values.yaml default)."""
    return render_chart(extra_sets, base_sets=BASE_SECRET_SETS)


def render_chart_with_default_network_policy_expect_failure(
    extra_sets: list[str],
    expected_substring: str,
) -> None:
    """Expect helm template to fail with values.yaml default networkPolicy.enabled."""
    render_chart_expect_failure(extra_sets, expected_substring, base_sets=BASE_SECRET_SETS)


def run_helm_lint(sets: list[str]) -> None:
    cmd = ["lint", str(CHART_DIR)]
    for item in sets:
        cmd.extend(["--set", item])
    proc = run_helm(cmd)
    if proc.returncode != 0:
        raise AssertionError(
            f"helm lint failed for overrides {sets} (exit {proc.returncode}):\n"
            f"{proc.stdout}\n{proc.stderr}"
        )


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


def find_network_policy(docs: list[dict[str, Any]], name_suffix: str) -> dict[str, Any]:
    for doc in docs:
        if doc.get("kind") == "NetworkPolicy" and doc.get("metadata", {}).get("name", "").endswith(
            name_suffix
        ):
            return doc
    raise AssertionError(f"NetworkPolicy ending with {name_suffix!r} not found")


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

    network_policies = [doc for doc in docs if doc.get("kind") == "NetworkPolicy"]
    assert not network_policies, (
        "expected zero NetworkPolicy documents when networkPolicy.enabled=false, "
        f"got {[doc.get('metadata', {}).get('name') for doc in network_policies]}"
    )

    server = find_deployment(docs, "-server")
    assert server["spec"]["replicas"] == 1, (
        f"expected default server replicaCount=1 for InMemoryStore, got {server['spec']['replicas']}"
    )
    server_container = server["spec"]["template"]["spec"]["containers"][0]
    assert server_container["image"] == "ghcr.io/gaurav46/unbak-server:0.1.0", (
        f"unexpected default server image: {server_container['image']}"
    )
    server_args = server_container.get("args", [])
    expected_server_args = [
        "--bind=0.0.0.0:8080",
        "--bootstrap-admin-user=admin",
        "--bootstrap-admin-password-file=/run/secrets/unbak/bootstrap-admin/password",
    ]
    assert server_args == expected_server_args, (
        f"unexpected server args:\n  got:      {server_args}\n  expected: {expected_server_args}"
    )
    assert "--probe-allow-private-networks" not in server_args
    assert "--probe-allow-loopback" not in server_args
    unknown_server = extract_flag_names(server_args) - server_flags
    assert not unknown_server, f"unsupported server flags: {unknown_server}"

    server_env = {e["name"]: e.get("value") for e in server_container.get("env", [])}
    assert server_env["UNBAK_LISTEN_ADDR"] == "0.0.0.0:8080", (
        f"unexpected UNBAK_LISTEN_ADDR: {server_env['UNBAK_LISTEN_ADDR']}"
    )
    for aws_env in (
        "UNBAK_AWS_SECRETS_ENABLED",
        "UNBAK_AWS_SECRETS_REGION",
        "UNBAK_AWS_SECRETS_ENDPOINT",
    ):
        assert aws_env not in server_env, (
            f"server must omit {aws_env} when awsSecretsManager.enabled=false: {server_env}"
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
    assert worker_container["image"] == "ghcr.io/gaurav46/unbak-worker:0.1.0", (
        f"unexpected default worker image: {worker_container['image']}"
    )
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
    assert "--allow-private-probe-networks" not in worker_args
    assert "--allow-loopback-probes" not in worker_args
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

    worker_env = {e["name"]: e.get("value") for e in worker_container.get("env", [])}
    for aws_env in (
        "UNBAK_AWS_SECRETS_ENABLED",
        "UNBAK_AWS_SECRETS_REGION",
        "UNBAK_AWS_SECRETS_ENDPOINT",
    ):
        assert aws_env not in worker_env, (
            f"worker must omit {aws_env} when awsSecretsManager.enabled=false: {worker_env}"
        )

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
    explicit_docs = render_chart(
        [
            "server.bootstrap.worker.existingSecretName=unbak-bootstrap-worker",
            "worker.auth.username=pool-runner",
        ]
    )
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
            "server.publicUrl=https://console.example.com",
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
        "--public-url=https://console.example.com",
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

    # Whitespace-only, non-string, or malformed server.publicUrl fails at render time.
    for bad_public_url in [
        "   ",
        "123",
        "///",
        "https://",
        "ftp://console.example.com",
        "https://:8080",
        "https://console.example.com:",
        "https://console.example.com:notaport",
        "https://console.example.com:99999",
        "https://console.example.com:0",
        "https://console.example.com/app",
        "https://console.example.com/app/",
        "https://user:pass@console.example.com",
        "https://console.example.com?a=1",
        "https://console.example.com#frag",
        r"https://console.example.com\\evil",
    ]:
        render_chart_expect_failure(
            [f"server.publicUrl={bad_public_url}"],
            "server.publicUrl",
        )
    # Valid trailing-slash, host:port, IPv6, and multi-slash origins render without trailing slashes.
    for raw_public_url, expected_public_url in [
        ("https://console.example.com:8443/", "https://console.example.com:8443"),
        ("http://[::1]:5173/", "http://[::1]:5173"),
        ("https://console.example.com///", "https://console.example.com"),
    ]:
        valid_docs = render_chart([f"server.publicUrl={raw_public_url}"])
        valid_args = find_deployment(valid_docs, "-server")["spec"]["template"]["spec"][
            "containers"
        ][0]["args"]
        assert f"--public-url={expected_public_url}" in valid_args, (
            f"unexpected server args for {raw_public_url!r}: {valid_args}"
        )
        assert f"--public-url={raw_public_url}" not in valid_args, (
            f"expected trailing slashes stripped for {raw_public_url!r}: {valid_args}"
        )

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
        [
            "server.bootstrap.worker.existingSecretName=unbak-bootstrap-worker",
            "server.bootstrap.worker.user=",
        ],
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
    # OIDC Secret separation and required-secret guards (Risk R7)
    render_chart_expect_failure(
        [*OIDC_VALID_SETS, "oidc.existingSecretName=unbak-kek"],
        "Risk R7 violation",
    )
    render_chart_expect_failure(
        [*OIDC_VALID_SETS, "oidc.existingSecretName=unbak-postgres"],
        "Risk R7",
    )
    render_chart_expect_failure(
        [*OIDC_VALID_SETS, "oidc.existingSecretName=unbak-bootstrap-admin"],
        "Risk R7",
    )
    render_chart_expect_failure(
        [*OIDC_VALID_SETS, "oidc.existingSecretName=unbak-worker-auth"],
        "Risk R7",
    )
    render_chart_expect_failure(
        [*OIDC_VALID_SETS, "oidc.existingSecretName="],
        "oidc.existingSecretName is required when oidc.enabled is true",
    )
    # OIDC requireSsoAuth=true fail-closed worker service account guards
    render_chart_expect_failure(
        [*OIDC_VALID_SETS, "oidc.requireSsoAuth=true"],
        "server.bootstrap.worker.existingSecretName",
    )
    render_chart_expect_failure(
        [*OIDC_VALID_SETS, "oidc.requireSsoAuth=true"],
        "worker.auth.mode=tokenFile",
    )
    render_chart_expect_failure(
        [
            *OIDC_VALID_SETS,
            "oidc.requireSsoAuth=true",
            "server.bootstrap.worker.existingSecretName=unbak-bootstrap-worker",
            "worker.auth.username=admin",
        ],
        "server.bootstrap.worker.user",
    )
    render_chart_expect_failure(
        [
            *OIDC_VALID_SETS,
            "oidc.requireSsoAuth=true",
            "server.bootstrap.worker.existingSecretName=unbak-bootstrap-worker",
            "worker.auth.username=approver",
        ],
        "server.bootstrap.worker.user",
    )
    # HashiCorp Vault token Secret separation guards (Risk R7)
    render_chart_expect_failure(
        [
            *VAULT_TOKEN_VALID_SETS,
            "externalSecretStores.hashicorpVault.existingTokenSecretName=unbak-kek",
        ],
        "Risk R7 violation",
    )
    render_chart_expect_failure(
        [
            *VAULT_TOKEN_VALID_SETS,
            "externalSecretStores.hashicorpVault.existingTokenSecretName=unbak-postgres",
        ],
        "Risk R7",
    )
    render_chart_expect_failure(
        [
            *VAULT_TOKEN_VALID_SETS,
            "externalSecretStores.hashicorpVault.existingTokenSecretName=unbak-bootstrap-admin",
        ],
        "Risk R7",
    )
    render_chart_expect_failure(
        [
            *VAULT_TOKEN_VALID_SETS,
            "externalSecretStores.hashicorpVault.existingTokenSecretName=unbak-worker-auth",
        ],
        "Risk R7",
    )
    render_chart_expect_failure(
        [
            *OIDC_VALID_SETS,
            *VAULT_TOKEN_VALID_SETS,
            "oidc.existingSecretName=unbak-shared-oidc-vault",
            "externalSecretStores.hashicorpVault.existingTokenSecretName=unbak-shared-oidc-vault",
        ],
        "Risk R7",
    )
    # HashiCorp Vault tokenMountPath format and collision guards
    render_chart_expect_failure(
        [
            *VAULT_TOKEN_VALID_SETS,
            "externalSecretStores.hashicorpVault.tokenMountPath=",
        ],
        "externalSecretStores.hashicorpVault.tokenMountPath must not be empty",
    )
    render_chart_expect_failure(
        [
            *VAULT_TOKEN_VALID_SETS,
            "externalSecretStores.hashicorpVault.tokenMountPath=run/secrets/unbak/vault/token",
        ],
        "Invalid externalSecretStores.hashicorpVault.tokenMountPath",
    )
    render_chart_expect_failure(
        [
            *VAULT_TOKEN_VALID_SETS,
            "externalSecretStores.hashicorpVault.tokenMountPath=/run/secrets/unbak/vault/token/",
        ],
        "Invalid externalSecretStores.hashicorpVault.tokenMountPath",
    )
    render_chart_expect_failure(
        [
            *VAULT_TOKEN_VALID_SETS,
            "externalSecretStores.hashicorpVault.tokenMountPath=/run/secrets/unbak/kek/token",
        ],
        "Secret mount path collision",
    )
    render_chart_expect_failure(
        [
            *VAULT_TOKEN_VALID_SETS,
            "externalSecretStores.hashicorpVault.tokenMountPath=/run/secrets/unbak/worker/token",
        ],
        "Secret mount path collision",
    )
    render_chart_expect_failure(
        [
            *VAULT_TOKEN_VALID_SETS,
            "externalSecretStores.hashicorpVault.tokenMountPath=/run/secrets/unbak/bootstrap-admin/token",
        ],
        "Secret mount path collision",
    )
    render_chart_expect_failure(
        [
            *VAULT_TOKEN_VALID_SETS,
            "externalSecretStores.hashicorpVault.tokenMountPath=/run/secrets/unbak/token",
        ],
        "Secret mount path collision",
    )
    render_chart_expect_failure(
        [
            *VAULT_TOKEN_VALID_SETS,
            "externalSecretStores.hashicorpVault.tokenMountPath=/run/secrets/unbak/kek/vault/token",
        ],
        "Secret mount path collision",
    )
    # External secret store fail-closed validation guards (AWS, GCP, Azure, Vault)
    render_chart_expect_failure(
        ["externalSecretStores.awsSecretsManager.enabled=true"],
        "externalSecretStores.awsSecretsManager.region is required",
    )
    render_chart_expect_failure(
        [
            "externalSecretStores.awsSecretsManager.enabled=true",
            "externalSecretStores.awsSecretsManager.region=   ",
        ],
        "externalSecretStores.awsSecretsManager.region is required",
    )
    render_chart_expect_failure(
        [
            "externalSecretStores.awsSecretsManager.enabled=true",
            "externalSecretStores.awsSecretsManager.region=us-east-1",
            "externalSecretStores.awsSecretsManager.endpoint=ftp://secrets.example.com",
        ],
        "Invalid externalSecretStores.awsSecretsManager.endpoint",
    )
    render_chart_expect_failure(
        [
            "externalSecretStores.awsSecretsManager.enabled=true",
            "externalSecretStores.awsSecretsManager.region=us-east-1",
            "externalSecretStores.awsSecretsManager.endpoint=https://secrets.example.com:70000",
        ],
        "port must be between 1 and 65535",
    )
    render_chart_expect_failure(
        [
            "externalSecretStores.gcpSecretManager.enabled=true",
            "externalSecretStores.gcpSecretManager.endpoint=secretmanager.googleapis.com",
        ],
        "Invalid externalSecretStores.gcpSecretManager.endpoint",
    )
    render_chart_expect_failure(
        [
            "externalSecretStores.gcpSecretManager.enabled=true",
            "externalSecretStores.gcpSecretManager.tokenFile=var/run/secrets/gcp/token",
        ],
        "Invalid externalSecretStores.gcpSecretManager.tokenFile",
    )
    render_chart_expect_failure(
        [
            "externalSecretStores.gcpSecretManager.enabled=true",
            "externalSecretStores.gcpSecretManager.tokenFile=/var/run/secrets/gcp/token/",
        ],
        "Invalid externalSecretStores.gcpSecretManager.tokenFile",
    )
    render_chart_expect_failure(
        [
            "externalSecretStores.azureKeyVault.enabled=true",
            "externalSecretStores.azureKeyVault.vaultUrl=my-vault.vault.azure.net",
        ],
        "Invalid externalSecretStores.azureKeyVault.vaultUrl",
    )
    render_chart_expect_failure(
        [
            "externalSecretStores.azureKeyVault.enabled=true",
            "externalSecretStores.azureKeyVault.tokenFile=run/secrets/azure/token",
        ],
        "Invalid externalSecretStores.azureKeyVault.tokenFile",
    )
    render_chart_expect_failure(
        [
            "externalSecretStores.azureKeyVault.enabled=true",
            "externalSecretStores.azureKeyVault.tokenFile=/run/secrets/azure/",
        ],
        "Invalid externalSecretStores.azureKeyVault.tokenFile",
    )
    render_chart_expect_failure(
        [
            "externalSecretStores.hashicorpVault.enabled=true",
            "externalSecretStores.hashicorpVault.existingTokenSecretName=unbak-vault-token",
        ],
        "externalSecretStores.hashicorpVault.addr is required",
    )
    render_chart_expect_failure(
        [
            "externalSecretStores.hashicorpVault.enabled=true",
            "externalSecretStores.hashicorpVault.addr=vault.security.svc:8200",
            "externalSecretStores.hashicorpVault.existingTokenSecretName=unbak-vault-token",
        ],
        "Invalid externalSecretStores.hashicorpVault.addr",
    )
    render_chart_expect_failure(
        [
            *VAULT_TOKEN_VALID_SETS,
            "externalSecretStores.hashicorpVault.kvVersion=3",
        ],
        "Invalid externalSecretStores.hashicorpVault.kvVersion",
    )
    render_chart_expect_failure(
        [
            *VAULT_TOKEN_VALID_SETS,
            "externalSecretStores.hashicorpVault.kvVersion=v2",
        ],
        "Invalid externalSecretStores.hashicorpVault.kvVersion",
    )
    render_chart_expect_failure(
        [
            "externalSecretStores.hashicorpVault.enabled=true",
            "externalSecretStores.hashicorpVault.addr=https://vault.security.svc:8200",
        ],
        "externalSecretStores.hashicorpVault requires either kubernetesRole or existingTokenSecretName",
    )
    render_chart_expect_failure(
        [
            *VAULT_TOKEN_VALID_SETS,
            "externalSecretStores.hashicorpVault.kubernetesRole=unbak-role",
            "server.serviceAccount.automountServiceAccountToken=true",
            "worker.serviceAccount.automountServiceAccountToken=true",
        ],
        "mutually exclusive",
    )
    render_chart_expect_failure(
        [
            "externalSecretStores.hashicorpVault.enabled=true",
            "externalSecretStores.hashicorpVault.addr=https://vault.security.svc:8200",
            "externalSecretStores.hashicorpVault.kubernetesRole=unbak-role",
            "externalSecretStores.hashicorpVault.kubernetesMount=",
            "server.serviceAccount.automountServiceAccountToken=true",
            "worker.serviceAccount.automountServiceAccountToken=true",
        ],
        "externalSecretStores.hashicorpVault.kubernetesMount must not be empty",
    )
    render_chart_expect_failure(
        [
            "externalSecretStores.hashicorpVault.enabled=true",
            "externalSecretStores.hashicorpVault.addr=https://vault.security.svc:8200",
            "externalSecretStores.hashicorpVault.kubernetesRole=unbak-role",
        ],
        "automountServiceAccountToken=true",
    )
    render_chart_expect_failure(
        [
            "externalSecretStores.hashicorpVault.enabled=true",
            "externalSecretStores.hashicorpVault.addr=https://vault.security.svc:8200",
            "externalSecretStores.hashicorpVault.kubernetesRole=unbak-role",
            "server.serviceAccount.automountServiceAccountToken=true",
            "worker.serviceAccount.automountServiceAccountToken=false",
        ],
        "automountServiceAccountToken=true",
    )
    render_chart_expect_failure(
        [
            "externalSecretStores.hashicorpVault.enabled=true",
            "externalSecretStores.hashicorpVault.addr=https://vault.security.svc:8200",
            "externalSecretStores.hashicorpVault.kubernetesRole=unbak-role",
            "server.serviceAccount.automountServiceAccountToken=false",
            "worker.serviceAccount.automountServiceAccountToken=true",
        ],
        "automountServiceAccountToken=true",
    )


def verify_oidc_and_vault_render() -> None:
    docs = render_chart([*OIDC_VALID_SETS, *VAULT_TOKEN_VALID_SETS])

    server = find_deployment(docs, "-server")
    server_container = server["spec"]["template"]["spec"]["containers"][0]
    server_env = {e["name"]: e for e in server_container.get("env", [])}
    assert server_env["UNBAK_OIDC_ENABLED"]["value"] == "true"
    assert (
        server_env["UNBAK_OIDC_CLIENT_SECRET"]["valueFrom"]["secretKeyRef"]["name"]
        == "unbak-oidc-client"
    )
    assert server_env["UNBAK_VAULT_TOKEN_FILE"]["value"] == "/run/secrets/unbak/vault/token"

    server_mounts = {m["name"]: m for m in server_container["volumeMounts"]}
    assert server_mounts["vault-token"]["mountPath"] == "/run/secrets/unbak/vault"
    assert server_mounts["vault-token"]["readOnly"] is True
    assert "subPath" not in server_mounts["vault-token"]
    for other in ("kek", "bootstrap-admin"):
        assert not paths_overlap(
            server_mounts[other]["mountPath"], server_mounts["vault-token"]["mountPath"]
        )
    server_volumes = {v["name"]: v for v in server["spec"]["template"]["spec"]["volumes"]}
    assert server_volumes["vault-token"]["secret"]["secretName"] == "unbak-vault-token"
    assert server_volumes["vault-token"]["secret"]["defaultMode"] == 288
    assert server_volumes["vault-token"]["secret"]["items"] == [{"key": "token", "path": "token"}]

    worker = find_deployment(docs, "-worker")
    worker_container = worker["spec"]["template"]["spec"]["containers"][0]
    worker_env = {e["name"]: e for e in worker_container.get("env", [])}
    assert worker_env["UNBAK_VAULT_TOKEN_FILE"]["value"] == "/run/secrets/unbak/vault/token"
    worker_mounts = {m["name"]: m for m in worker_container["volumeMounts"]}
    assert worker_mounts["vault-token"]["mountPath"] == "/run/secrets/unbak/vault"
    assert worker_mounts["vault-token"]["readOnly"] is True
    assert "subPath" not in worker_mounts["vault-token"]
    for other in ("kek", "worker-auth"):
        assert not paths_overlap(
            worker_mounts[other]["mountPath"], worker_mounts["vault-token"]["mountPath"]
        )
    worker_volumes = {v["name"]: v for v in worker["spec"]["template"]["spec"]["volumes"]}
    assert worker_volumes["vault-token"]["secret"]["secretName"] == "unbak-vault-token"

    # Dormant disabled OIDC / Vault settings must not trigger secret, SSO, or mount guards.
    render_chart(
        [
            "oidc.enabled=false",
            "oidc.requireSsoAuth=true",
            "oidc.existingSecretName=unbak-kek",
            "externalSecretStores.hashicorpVault.enabled=false",
            "externalSecretStores.hashicorpVault.existingTokenSecretName=unbak-kek",
            "externalSecretStores.hashicorpVault.tokenMountPath=/run/secrets/unbak/kek/token",
        ]
    )

    # OIDC requireSsoAuth=true succeeds with a dedicated worker bootstrap service account.
    sso_worker_docs = render_chart(
        [
            *OIDC_VALID_SETS,
            "oidc.requireSsoAuth=true",
            "server.bootstrap.worker.existingSecretName=unbak-bootstrap-worker",
        ]
    )
    sso_server = find_deployment(sso_worker_docs, "-server")
    sso_server_container = sso_server["spec"]["template"]["spec"]["containers"][0]
    sso_server_env = {e["name"]: e.get("value") for e in sso_server_container.get("env", [])}
    assert sso_server_env["UNBAK_OIDC_REQUIRE_SSO_AUTH"] == "true"
    assert "--bootstrap-worker-user=worker" in sso_server_container.get("args", [])
    sso_worker = find_deployment(sso_worker_docs, "-worker")
    sso_worker_args = sso_worker["spec"]["template"]["spec"]["containers"][0].get("args", [])
    assert "--username=worker" in sso_worker_args, f"unexpected SSO worker args: {sso_worker_args}"

    # OIDC requireSsoAuth=true succeeds in tokenFile mode without server.bootstrap.worker.
    sso_token_docs = render_chart(
        [
            *OIDC_VALID_SETS,
            "oidc.requireSsoAuth=true",
            "worker.auth.mode=tokenFile",
        ]
    )
    sso_token_server = find_deployment(sso_token_docs, "-server")
    sso_token_server_env = {
        e["name"]: e.get("value")
        for e in sso_token_server["spec"]["template"]["spec"]["containers"][0].get("env", [])
    }
    assert sso_token_server_env["UNBAK_OIDC_REQUIRE_SSO_AUTH"] == "true"
    sso_token_worker = find_deployment(sso_token_docs, "-worker")
    sso_token_worker_args = sso_token_worker["spec"]["template"]["spec"]["containers"][0].get(
        "args", []
    )
    assert "--token-file" in sso_token_worker_args
    assert not any(a.startswith("--username") for a in sso_token_worker_args)

    # Vault Kubernetes Auth (empty existingTokenSecretName) must skip tokenMountPath validation
    # and require automountServiceAccountToken=true on both server and worker.
    k8s_auth_docs = render_chart(
        [
            "externalSecretStores.hashicorpVault.enabled=true",
            "externalSecretStores.hashicorpVault.addr=https://vault.security.svc:8200",
            "externalSecretStores.hashicorpVault.kubernetesRole=unbak-role",
            "externalSecretStores.hashicorpVault.existingTokenSecretName=",
            "externalSecretStores.hashicorpVault.tokenMountPath=",
            "server.serviceAccount.automountServiceAccountToken=true",
            "worker.serviceAccount.automountServiceAccountToken=true",
        ]
    )
    k8s_server = find_deployment(k8s_auth_docs, "-server")
    assert k8s_server["spec"]["template"]["spec"]["automountServiceAccountToken"] is True
    k8s_server_container = k8s_server["spec"]["template"]["spec"]["containers"][0]
    k8s_server_env = {e["name"]: e.get("value") for e in k8s_server_container.get("env", [])}
    assert k8s_server_env["UNBAK_VAULT_K8S_ROLE"] == "unbak-role"
    assert "UNBAK_VAULT_TOKEN_FILE" not in k8s_server_env
    assert "vault-token" not in {m["name"] for m in k8s_server_container["volumeMounts"]}
    k8s_worker = find_deployment(k8s_auth_docs, "-worker")
    assert k8s_worker["spec"]["template"]["spec"]["automountServiceAccountToken"] is True

    # Valid GCP Secret Manager, Azure Key Vault, and Vault KV v1 configs render cleanly.
    cloud_docs = render_chart(
        [
            "externalSecretStores.gcpSecretManager.enabled=true",
            "externalSecretStores.gcpSecretManager.endpoint=https://secretmanager.googleapis.com",
            "externalSecretStores.gcpSecretManager.tokenFile=/var/run/secrets/gcp/token",
            "externalSecretStores.azureKeyVault.enabled=true",
            "externalSecretStores.azureKeyVault.vaultUrl=https://my-vault.vault.azure.net",
            "externalSecretStores.azureKeyVault.tokenFile=/var/run/secrets/azure/token",
            *VAULT_TOKEN_VALID_SETS,
            "externalSecretStores.hashicorpVault.kvVersion=1",
        ]
    )
    cloud_server_env = {
        e["name"]: e.get("value")
        for e in find_deployment(cloud_docs, "-server")["spec"]["template"]["spec"]["containers"][
            0
        ].get("env", [])
    }
    assert cloud_server_env["UNBAK_GCP_SECRETS_ENABLED"] == "true"
    assert cloud_server_env["UNBAK_GCP_SECRETS_ENDPOINT"] == "https://secretmanager.googleapis.com"
    assert cloud_server_env["UNBAK_GCP_SECRETS_TOKEN_FILE"] == "/var/run/secrets/gcp/token"
    assert cloud_server_env["UNBAK_AZURE_KEYVAULT_ENABLED"] == "true"
    assert cloud_server_env["UNBAK_AZURE_KEYVAULT_VAULT_URL"] == "https://my-vault.vault.azure.net"
    assert cloud_server_env["UNBAK_AZURE_KEYVAULT_TOKEN_FILE"] == "/var/run/secrets/azure/token"
    assert cloud_server_env["UNBAK_VAULT_KV_VERSION"] == "1"

    render_chart_expect_failure(
        [
            "externalSecretStores.hashicorpVault.enabled=true",
            "externalSecretStores.hashicorpVault.addr=https://vault.security.svc:8200",
            "externalSecretStores.hashicorpVault.kubernetesRole=unbak-role",
            "externalSecretStores.hashicorpVault.existingTokenSecretName=   ",
        ],
        "externalSecretStores.hashicorpVault.existingTokenSecretName must not be whitespace-only",
    )
    render_chart_expect_failure(
        [
            "externalSecretStores.hashicorpVault.enabled=true",
            "externalSecretStores.hashicorpVault.addr=https://vault.security.svc:8200",
            "externalSecretStores.hashicorpVault.kubernetesRole=   ",
            "externalSecretStores.hashicorpVault.existingTokenSecretName=vault-token",
        ],
        "externalSecretStores.hashicorpVault.kubernetesRole must not be whitespace-only",
    )


def verify_network_policy_render() -> None:
    docs = render_chart_with_default_network_policy(DEFAULT_NETWORK_POLICY_PEER_SETS)
    network_policies = [doc for doc in docs if doc.get("kind") == "NetworkPolicy"]
    assert len(network_policies) == 2, (
        "expected 2 NetworkPolicy documents with default networkPolicy.enabled=true, "
        f"got {[doc.get('metadata', {}).get('name') for doc in network_policies]}"
    )

    expected_dns_rule = {
        "to": [
            {
                "namespaceSelector": {"matchLabels": {"kubernetes.io/metadata.name": "kube-system"}},
                "podSelector": {"matchLabels": {"k8s-app": "kube-dns"}},
            }
        ],
        "ports": [
            {"protocol": "UDP", "port": 53},
            {"protocol": "TCP", "port": 53},
        ],
    }
    expected_pg_rule = {
        "ports": [{"protocol": "TCP", "port": 5432}],
        "to": [
            {
                "ipBlock": {
                    "cidr": "198.51.100.0/24",
                    "except": ["198.51.100.128/25"],
                }
            }
        ],
    }
    expected_ch_rule = {
        "ports": [
            {"protocol": "TCP", "port": 8443},
            {"protocol": "TCP", "port": 9440},
        ],
        "to": [
            {
                "namespaceSelector": {"matchLabels": {"tier": "analytics"}},
                "podSelector": {"matchLabels": {"app": "clickhouse"}},
            }
        ],
    }
    expected_obj_rule = {
        "ports": [{"protocol": "TCP", "port": 443}],
        "to": [
            {
                "ipBlock": {
                    "cidr": "0.0.0.0/0",
                    "except": [
                        "10.0.0.0/8",
                        "172.16.0.0/12",
                        "192.168.0.0/16",
                        "169.254.0.0/16",
                    ],
                }
            }
        ],
    }

    worker_np = find_network_policy(docs, "-worker")
    worker_spec = worker_np["spec"]
    assert worker_spec["podSelector"]["matchLabels"]["app.kubernetes.io/component"] == "worker"
    assert worker_spec["policyTypes"] == ["Ingress", "Egress"], (
        f"unexpected worker NetworkPolicy policyTypes: {worker_spec['policyTypes']}"
    )
    assert worker_spec["ingress"] == [], (
        f"worker NetworkPolicy must enforce default-deny ingress, got: {worker_spec['ingress']}"
    )
    expected_worker_server_rule = {
        "to": [
            {
                "podSelector": {
                    "matchLabels": {
                        "app.kubernetes.io/name": "unbak",
                        "app.kubernetes.io/instance": "unbak",
                        "app.kubernetes.io/component": "server",
                    }
                }
            }
        ],
        "ports": [{"protocol": "TCP", "port": 8080}],
    }
    expected_worker_egress = [
        expected_dns_rule,
        expected_worker_server_rule,
        expected_pg_rule,
        expected_ch_rule,
        expected_obj_rule,
    ]
    assert worker_spec["egress"] == expected_worker_egress, (
        f"unexpected worker NetworkPolicy egress:\n"
        f"  got:      {worker_spec['egress']}\n"
        f"  expected: {expected_worker_egress}"
    )

    server_np = find_network_policy(docs, "-server")
    server_spec = server_np["spec"]
    assert server_spec["podSelector"]["matchLabels"]["app.kubernetes.io/component"] == "server"
    assert server_spec["policyTypes"] == ["Ingress", "Egress"], (
        f"unexpected server NetworkPolicy policyTypes: {server_spec['policyTypes']}"
    )
    expected_server_ingress = [
        {
            "from": [
                {
                    "podSelector": {
                        "matchLabels": {
                            "app.kubernetes.io/name": "unbak",
                            "app.kubernetes.io/instance": "unbak",
                            "app.kubernetes.io/component": "worker",
                        }
                    }
                }
            ],
            "ports": [{"protocol": "TCP", "port": 8080}],
        }
    ]
    assert server_spec["ingress"] == expected_server_ingress, (
        f"unexpected server NetworkPolicy ingress:\n"
        f"  got:      {server_spec['ingress']}\n"
        f"  expected: {expected_server_ingress}"
    )
    expected_server_egress = [expected_dns_rule, expected_pg_rule]
    assert server_spec["egress"] == expected_server_egress, (
        f"unexpected server NetworkPolicy egress:\n"
        f"  got:      {server_spec['egress']}\n"
        f"  expected: {expected_server_egress}"
    )

    # Optional NetworkPolicy branches: OIDC egress, disabled worker Postgres & ClickHouse,
    # custom server listenPort, custom ingressFrom, and extraEgress on worker & server.
    optional_docs = render_chart_with_default_network_policy(
        [
            "networkPolicy.postgres.cidrs[0].cidr=198.51.100.0/24",
            "networkPolicy.postgres.cidrs[0].except[0]=198.51.100.128/25",
            "networkPolicy.worker.allowPostgresEgress=false",
            "networkPolicy.worker.clickhouse.enabled=false",
            "server.listenPort=9090",
            *OIDC_VALID_SETS,
            "networkPolicy.server.oidcEgress.cidrs[0].cidr=203.0.113.10/32",
            "networkPolicy.server.ingressFrom[0].namespaceSelector.matchLabels.tier=ingress",
            "networkPolicy.server.ingressFrom[0].podSelector.matchLabels.app=gateway",
            "networkPolicy.server.extraEgress[0].to[0].ipBlock.cidr=192.0.2.128/25",
            "networkPolicy.server.extraEgress[0].ports[0].protocol=TCP",
            "networkPolicy.server.extraEgress[0].ports[0].port=4317",
            "networkPolicy.worker.extraEgress[0].to[0].ipBlock.cidr=192.0.2.0/25",
            "networkPolicy.worker.extraEgress[0].ports[0].protocol=TCP",
            "networkPolicy.worker.extraEgress[0].ports[0].port=4317",
        ]
    )
    opt_worker_spec = find_network_policy(optional_docs, "-worker")["spec"]
    opt_worker_ports = {
        p["port"] for rule in opt_worker_spec["egress"] for p in rule.get("ports", [])
    }
    assert 5432 not in opt_worker_ports, (
        f"worker Postgres egress should be omitted when allowPostgresEgress=false: {opt_worker_spec['egress']}"
    )
    assert 8443 not in opt_worker_ports and 9440 not in opt_worker_ports, (
        f"worker ClickHouse egress should be omitted when clickhouse.enabled=false: {opt_worker_spec['egress']}"
    )
    assert 9090 in opt_worker_ports, (
        f"worker server egress should track server.listenPort=9090: {opt_worker_spec['egress']}"
    )
    expected_worker_extra = {
        "to": [{"ipBlock": {"cidr": "192.0.2.0/25"}}],
        "ports": [{"protocol": "TCP", "port": 4317}],
    }
    assert expected_worker_extra in opt_worker_spec["egress"], (
        f"missing custom worker extraEgress in {opt_worker_spec['egress']}"
    )

    opt_server_spec = find_network_policy(optional_docs, "-server")["spec"]
    assert opt_server_spec["ingress"] == [
        {
            "from": [
                {
                    "podSelector": {
                        "matchLabels": {
                            "app.kubernetes.io/name": "unbak",
                            "app.kubernetes.io/instance": "unbak",
                            "app.kubernetes.io/component": "worker",
                        }
                    }
                },
                {
                    "namespaceSelector": {"matchLabels": {"tier": "ingress"}},
                    "podSelector": {"matchLabels": {"app": "gateway"}},
                },
            ],
            "ports": [{"protocol": "TCP", "port": 9090}],
        }
    ], f"unexpected optional server ingress: {opt_server_spec['ingress']}"
    expected_oidc_rule = {
        "ports": [{"protocol": "TCP", "port": 443}],
        "to": [{"ipBlock": {"cidr": "203.0.113.10/32"}}],
    }
    expected_server_extra = {
        "to": [{"ipBlock": {"cidr": "192.0.2.128/25"}}],
        "ports": [{"protocol": "TCP", "port": 4317}],
    }
    assert opt_server_spec["egress"] == [
        expected_dns_rule,
        expected_pg_rule,
        expected_oidc_rule,
        expected_server_extra,
    ], f"unexpected optional server egress: {opt_server_spec['egress']}"

    # External secret store egress rules emitted on both server and worker NetworkPolicies.
    ext_store_docs = render_chart_with_default_network_policy(
        [
            *DEFAULT_NETWORK_POLICY_PEER_SETS,
            *VAULT_TOKEN_VALID_SETS,
            "networkPolicy.externalSecretStores.ports[0]=8200",
            "networkPolicy.externalSecretStores.namespaceSelector.matchLabels.tier=security",
            "networkPolicy.externalSecretStores.podSelector.matchLabels.app=vault",
        ]
    )
    expected_ext_store_rule = {
        "ports": [{"protocol": "TCP", "port": 8200}],
        "to": [
            {
                "namespaceSelector": {"matchLabels": {"tier": "security"}},
                "podSelector": {"matchLabels": {"app": "vault"}},
            }
        ],
    }
    ext_worker_egress = find_network_policy(ext_store_docs, "-worker")["spec"]["egress"]
    assert expected_ext_store_rule in ext_worker_egress, (
        f"missing externalSecretStores egress rule in worker NetworkPolicy: {ext_worker_egress}"
    )
    ext_server_egress = find_network_policy(ext_store_docs, "-server")["spec"]["egress"]
    assert expected_ext_store_rule in ext_server_egress, (
        f"missing externalSecretStores egress rule in server NetworkPolicy: {ext_server_egress}"
    )


def verify_network_policy_fail_closed_guards() -> None:
    # 1. Worker Postgres requirePeers (networkpolicy.yaml:L46)
    render_chart_with_default_network_policy_expect_failure(
        [],
        "networkPolicy.postgres must configure at least one peer "
        "(`cidrs`, `namespaceSelector`, or `podSelector`) when networkPolicy.enabled is true "
        "(or set networkPolicy.worker.allowPostgresEgress=false / networkPolicy.enabled=false)",
    )
    # 2. Worker ClickHouse requirePeers (networkpolicy.yaml:L55)
    render_chart_with_default_network_policy_expect_failure(
        ["networkPolicy.postgres.cidrs[0].cidr=198.51.100.0/24"],
        "networkPolicy.worker.clickhouse must configure at least one peer "
        "(`cidrs`, `namespaceSelector`, or `podSelector`) when networkPolicy.enabled is true "
        "(or set networkPolicy.worker.clickhouse.enabled=false if ClickHouse is unused)",
    )
    # 3. Worker objectStore requirePeers (networkpolicy.yaml:L66)
    render_chart_with_default_network_policy_expect_failure(
        [
            *DEFAULT_NETWORK_POLICY_PEER_SETS,
            "networkPolicy.worker.objectStore.cidrs=null",
        ],
        "networkPolicy.worker.objectStore must configure at least one peer "
        "(`cidrs`, `namespaceSelector`, or `podSelector`) when networkPolicy.enabled is true "
        "(or set networkPolicy.worker.objectStore.enabled=false if object storage is unused)",
    )
    # 4. Server Postgres requirePeers (networkpolicy.yaml:L130)
    render_chart_with_default_network_policy_expect_failure(
        [
            "networkPolicy.worker.allowPostgresEgress=false",
            "networkPolicy.worker.clickhouse.enabled=false",
        ],
        "networkPolicy.postgres must configure at least one peer "
        "(`cidrs`, `namespaceSelector`, or `podSelector`) when networkPolicy.enabled is true "
        "(or set networkPolicy.enabled=false for local development)",
    )
    # 5. Server OIDC requirePeers (networkpolicy.yaml:L138)
    render_chart_with_default_network_policy_expect_failure(
        [
            *DEFAULT_NETWORK_POLICY_PEER_SETS,
            *OIDC_VALID_SETS,
        ],
        "networkPolicy.server.oidcEgress must configure at least one peer "
        "(`cidrs`, `namespaceSelector`, or `podSelector`) when networkPolicy.enabled is true "
        "(required when oidc.enabled is true)",
    )
    # 6. Empty ipBlock.cidr entry (_helpers.tpl:L348)
    render_chart_with_default_network_policy_expect_failure(
        [
            "networkPolicy.postgres.cidrs[0].cidr=",
            "networkPolicy.postgres.cidrs[0].except[0]=198.51.100.128/25",
            "networkPolicy.worker.clickhouse.enabled=false",
        ],
        "networkPolicy peer ipBlock.cidr must not be empty",
    )
    # 7. Enabled external secret store without networkPolicy.externalSecretStores peers
    render_chart_with_default_network_policy_expect_failure(
        [
            *DEFAULT_NETWORK_POLICY_PEER_SETS,
            "externalSecretStores.awsSecretsManager.enabled=true",
            "externalSecretStores.awsSecretsManager.region=us-west-2",
        ],
        "networkPolicy.externalSecretStores must configure at least one peer "
        "(`cidrs`, `namespaceSelector`, or `podSelector`) when networkPolicy.enabled is true "
        "(required when any externalSecretStores.* backend is enabled)",
    )
    # 8. Enabled external secret store with empty networkPolicy.externalSecretStores.ports
    render_chart_with_default_network_policy_expect_failure(
        [
            *DEFAULT_NETWORK_POLICY_PEER_SETS,
            *VAULT_TOKEN_VALID_SETS,
            "networkPolicy.externalSecretStores.ports=null",
            "networkPolicy.externalSecretStores.cidrs[0].cidr=10.20.16.0/24",
        ],
        "networkPolicy.externalSecretStores.ports must not be empty",
    )
    # 9. Enabled external secret store with out-of-range port
    render_chart_with_default_network_policy_expect_failure(
        [
            *DEFAULT_NETWORK_POLICY_PEER_SETS,
            *VAULT_TOKEN_VALID_SETS,
            "networkPolicy.externalSecretStores.ports[0]=70000",
            "networkPolicy.externalSecretStores.cidrs[0].cidr=10.20.16.0/24",
        ],
        "Invalid networkPolicy.externalSecretStores.ports entry",
    )


def verify_image_overrides() -> None:
    def render_images(extra_sets: list[str]) -> tuple[str, str]:
        docs = render_chart(extra_sets)
        server_img = find_deployment(docs, "-server")["spec"]["template"]["spec"]["containers"][0][
            "image"
        ]
        worker_img = find_deployment(docs, "-worker")["spec"]["template"]["spec"]["containers"][0][
            "image"
        ]
        assert "//" not in server_img, f"server image must not contain '//': {server_img}"
        assert "//" not in worker_img, f"worker image must not contain '//': {worker_img}"
        return server_img, worker_img

    cases: list[tuple[str, list[str], str, str]] = [
        (
            "global.imageRegistry replaces default ghcr.io host",
            ["global.imageRegistry=registry.example.com"],
            "registry.example.com/gaurav46/unbak-server:0.1.0",
            "registry.example.com/gaurav46/unbak-worker:0.1.0",
        ),
        (
            "global.imageRegistry trailing slash is trimmed",
            ["global.imageRegistry=registry.example.com/"],
            "registry.example.com/gaurav46/unbak-server:0.1.0",
            "registry.example.com/gaurav46/unbak-worker:0.1.0",
        ),
        (
            "global.imageRegistry with path prefix and multiple trailing slashes",
            ["global.imageRegistry=registry.example.com/mirror///"],
            "registry.example.com/mirror/gaurav46/unbak-server:0.1.0",
            "registry.example.com/mirror/gaurav46/unbak-worker:0.1.0",
        ),
        (
            "global.imageRegistry with port and path prefix",
            ["global.imageRegistry=registry.example.com:5000/team"],
            "registry.example.com:5000/team/gaurav46/unbak-server:0.1.0",
            "registry.example.com:5000/team/gaurav46/unbak-worker:0.1.0",
        ),
        (
            "global.imageRegistry replaces localhost:port and bare localhost hosts",
            [
                "global.imageRegistry=registry.example.com",
                "server.image.repository=localhost:5000/org/unbak-server",
                "worker.image.repository=localhost/unbak-worker",
            ],
            "registry.example.com/org/unbak-server:0.1.0",
            "registry.example.com/unbak-worker:0.1.0",
        ),
        (
            "global.imageRegistry preserves hostless multi-segment and single-segment repositories",
            [
                "global.imageRegistry=registry.example.com",
                "server.image.repository=myorg/unbak-server",
                "worker.image.repository=unbak-worker",
            ],
            "registry.example.com/myorg/unbak-server:0.1.0",
            "registry.example.com/unbak-worker:0.1.0",
        ),
        (
            "leading slashes on image.repository and trailing slashes on global.imageRegistry",
            [
                "global.imageRegistry=registry.example.com/",
                "server.image.repository=/ghcr.io/gaurav46/unbak-server",
                "worker.image.repository=/myorg/unbak-worker",
            ],
            "registry.example.com/gaurav46/unbak-server:0.1.0",
            "registry.example.com/myorg/unbak-worker:0.1.0",
        ),
        (
            "explicit per-component repository overrides without global.imageRegistry",
            [
                "server.image.repository=registry.example.com/unbak-server",
                "worker.image.repository=registry.example.com/unbak-worker",
            ],
            "registry.example.com/unbak-server:0.1.0",
            "registry.example.com/unbak-worker:0.1.0",
        ),
        (
            "custom image.tag without global.imageRegistry",
            [
                "server.image.tag=0.2.0",
                "worker.image.tag=0.2.0-rc1",
            ],
            "ghcr.io/gaurav46/unbak-server:0.2.0",
            "ghcr.io/gaurav46/unbak-worker:0.2.0-rc1",
        ),
        (
            "custom image.tag with global.imageRegistry",
            [
                "global.imageRegistry=registry.example.com",
                "server.image.tag=v0.2.0",
                "worker.image.tag=sha-abcdef1",
            ],
            "registry.example.com/gaurav46/unbak-server:v0.2.0",
            "registry.example.com/gaurav46/unbak-worker:sha-abcdef1",
        ),
    ]

    for label, sets, expected_server, expected_worker in cases:
        server_img, worker_img = render_images(sets)
        assert server_img == expected_server, (
            f"{label}: expected server image {expected_server!r}, got {server_img!r}"
        )
        assert worker_img == expected_worker, (
            f"{label}: expected worker image {expected_worker!r}, got {worker_img!r}"
        )


def verify_private_probe_networks_render(server_flags: set[str], worker_flags: set[str]) -> None:
    docs = render_chart(["probes.allowPrivateNetworks=true"])

    server = find_deployment(docs, "-server")
    server_args = server["spec"]["template"]["spec"]["containers"][0].get("args", [])
    assert "--probe-allow-private-networks" in server_args, (
        f"expected --probe-allow-private-networks when probes.allowPrivateNetworks=true: {server_args}"
    )
    assert "--probe-allow-loopback" not in server_args, (
        f"Helm chart must never render --probe-allow-loopback: {server_args}"
    )
    unknown_server = extract_flag_names(server_args) - server_flags
    assert not unknown_server, f"unsupported server flags: {unknown_server}"

    worker = find_deployment(docs, "-worker")
    worker_args = worker["spec"]["template"]["spec"]["containers"][0].get("args", [])
    assert "--allow-private-probe-networks" in worker_args, (
        f"expected --allow-private-probe-networks when probes.allowPrivateNetworks=true: {worker_args}"
    )
    assert "--allow-loopback-probes" not in worker_args, (
        f"Helm chart must never render --allow-loopback-probes: {worker_args}"
    )
    unknown_worker = extract_flag_names(worker_args) - worker_flags
    assert not unknown_worker, f"unsupported worker flags: {unknown_worker}"


def verify_aws_secrets_manager_render() -> None:
    def render_envs(extra_sets: list[str]) -> tuple[dict[str, Any], dict[str, Any]]:
        docs = render_chart(extra_sets)
        server = find_deployment(docs, "-server")
        worker = find_deployment(docs, "-worker")
        server_env = {
            e["name"]: e.get("value")
            for e in server["spec"]["template"]["spec"]["containers"][0].get("env", [])
        }
        worker_env = {
            e["name"]: e.get("value")
            for e in worker["spec"]["template"]["spec"]["containers"][0].get("env", [])
        }
        return server_env, worker_env

    # EKS IRSA mode: enabled=true with awsRoleArn and empty region relies on AWS_REGION
    # fallback gated on UNBAK_AWS_SECRETS_ENABLED="true".
    irsa_server_env, irsa_worker_env = render_envs(
        [
            "externalSecretStores.awsSecretsManager.enabled=true",
            "externalSecretStores.awsSecretsManager.awsRoleArn=arn:aws:iam::123456789012:role/unbak-secrets",
        ]
    )
    for role, env in (("server", irsa_server_env), ("worker", irsa_worker_env)):
        assert env.get("UNBAK_AWS_SECRETS_ENABLED") == "true", (
            f"{role} must emit UNBAK_AWS_SECRETS_ENABLED='true' for IRSA: {env}"
        )
        assert "UNBAK_AWS_SECRETS_REGION" not in env, (
            f"{role} must omit UNBAK_AWS_SECRETS_REGION when region is empty: {env}"
        )
        assert "UNBAK_AWS_SECRETS_ENDPOINT" not in env, (
            f"{role} must omit UNBAK_AWS_SECRETS_ENDPOINT when endpoint is empty: {env}"
        )

    # Explicit region without custom endpoint.
    region_server_env, region_worker_env = render_envs(
        [
            "externalSecretStores.awsSecretsManager.enabled=true",
            "externalSecretStores.awsSecretsManager.region=us-west-2",
        ]
    )
    for role, env in (("server", region_server_env), ("worker", region_worker_env)):
        assert env.get("UNBAK_AWS_SECRETS_ENABLED") == "true", (
            f"{role} must emit UNBAK_AWS_SECRETS_ENABLED='true' with explicit region: {env}"
        )
        assert env.get("UNBAK_AWS_SECRETS_REGION") == "us-west-2", (
            f"{role} must emit UNBAK_AWS_SECRETS_REGION='us-west-2': {env}"
        )
        assert "UNBAK_AWS_SECRETS_ENDPOINT" not in env, (
            f"{role} must omit UNBAK_AWS_SECRETS_ENDPOINT when endpoint is empty: {env}"
        )

    # Explicit region and custom endpoint (e.g. VPC endpoint).
    endpoint_url = "https://secretsmanager.us-east-1.amazonaws.com"
    endpoint_server_env, endpoint_worker_env = render_envs(
        [
            "externalSecretStores.awsSecretsManager.enabled=true",
            "externalSecretStores.awsSecretsManager.region=us-east-1",
            f"externalSecretStores.awsSecretsManager.endpoint={endpoint_url}",
        ]
    )
    for role, env in (("server", endpoint_server_env), ("worker", endpoint_worker_env)):
        assert env.get("UNBAK_AWS_SECRETS_ENABLED") == "true", (
            f"{role} must emit UNBAK_AWS_SECRETS_ENABLED='true' with region and endpoint: {env}"
        )
        assert env.get("UNBAK_AWS_SECRETS_REGION") == "us-east-1", (
            f"{role} must emit UNBAK_AWS_SECRETS_REGION='us-east-1': {env}"
        )
        assert env.get("UNBAK_AWS_SECRETS_ENDPOINT") == endpoint_url, (
            f"{role} must emit UNBAK_AWS_SECRETS_ENDPOINT={endpoint_url!r}: {env}"
        )


def verify_helm_lint() -> None:
    # Opt-out lint check (networkPolicy.enabled=false)
    run_helm_lint(BASE_VALID_SETS)
    # Private-network probes opt-in lint check
    run_helm_lint(BASE_VALID_SETS + ["probes.allowPrivateNetworks=true"])
    # AWS Secrets Manager opt-in lint check (IRSA with awsRoleArn and empty region)
    run_helm_lint(
        BASE_VALID_SETS
        + [
            "externalSecretStores.awsSecretsManager.enabled=true",
            "externalSecretStores.awsSecretsManager.awsRoleArn=arn:aws:iam::123456789012:role/unbak-secrets",
        ]
    )
    # Dedicated operator worker account lint check
    run_helm_lint(
        BASE_VALID_SETS + ["server.bootstrap.worker.existingSecretName=unbak-bootstrap-worker"]
    )
    # OIDC + HashiCorp Vault token lint check
    run_helm_lint(BASE_VALID_SETS + OIDC_VALID_SETS + VAULT_TOKEN_VALID_SETS)
    # OIDC requireSsoAuth=true + dedicated worker service account lint check
    run_helm_lint(
        BASE_VALID_SETS
        + OIDC_VALID_SETS
        + [
            "oidc.requireSsoAuth=true",
            "server.bootstrap.worker.existingSecretName=unbak-bootstrap-worker",
        ]
    )
    # Default-enabled NetworkPolicy lint check (relies on values.yaml default networkPolicy.enabled=true)
    run_helm_lint(BASE_SECRET_SETS + DEFAULT_NETWORK_POLICY_PEER_SETS)
    # Default-enabled NetworkPolicy + external secret store egress lint check
    run_helm_lint(
        BASE_SECRET_SETS
        + DEFAULT_NETWORK_POLICY_PEER_SETS
        + VAULT_TOKEN_VALID_SETS
        + [
            "networkPolicy.externalSecretStores.ports[0]=8200",
            "networkPolicy.externalSecretStores.cidrs[0].cidr=10.20.16.0/24",
        ]
    )


def main() -> int:
    try:
        server_flags = extract_clap_long_flags(SERVER_MAIN_RS, "ServerArgs")
        worker_flags = extract_clap_long_flags(WORKER_MAIN_RS, "WorkerArgs")
    except ValueError as exc:
        raise AssertionError(str(exc)) from exc
    verify_default_render(server_flags, worker_flags)
    verify_image_overrides()
    verify_dedicated_worker_render(server_flags)
    verify_custom_overrides(server_flags, worker_flags)
    verify_private_probe_networks_render(server_flags, worker_flags)
    verify_aws_secrets_manager_render()
    verify_oidc_and_vault_render()
    verify_fail_closed_guards()
    verify_network_policy_render()
    verify_network_policy_fail_closed_guards()
    verify_helm_lint()
    print(
        "Helm render verification passed "
        f"(server flags: {sorted(server_flags)}; worker flags: {sorted(worker_flags)})"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
