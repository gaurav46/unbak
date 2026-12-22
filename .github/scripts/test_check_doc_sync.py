#!/usr/bin/env python3
"""Unit tests for .github/scripts/check_doc_sync.py."""

from __future__ import annotations

import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
SCRIPT_PATH = SCRIPT_DIR / "check_doc_sync.py"
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import check_doc_sync  # noqa: E402


def _write(root: Path, rel_path: str, content: str) -> None:
    target = root / rel_path
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(content, encoding="utf-8")


def _create_valid_fixture(root: Path) -> None:
    """Build a minimal self-consistent repository fixture that passes all doc-sync checks."""
    _write(
        root,
        ".github/CODEOWNERS",
        "# Default owner\n"
        "* @maintainer\n"
        "/crates/source-*/ @maintainer\n"
        "/crates/unbak-server/src/auth.rs @maintainer\n"
        "/SECURITY.md @maintainer\n",
    )
    _write(root, "SECURITY.md", "# Security\n")
    _write(root, "crates/source-postgres/src/lib.rs", "// postgres\n")
    _write(root, "crates/unbak-server/src/auth.rs", "// auth\n")
    _write(
        root,
        "crates/unbak-server/src/main.rs",
        "struct ServerArgs {\n"
        '    #[arg(long, default_value = "127.0.0.1:8080")]\n'
        "    bind: String,\n"
        "    #[arg(\n"
        '        long = "cors-origin",\n'
        '        value_name = "ORIGIN"\n'
        "    )]\n"
        "    cors_origins: Vec<String>,\n"
        "    #[arg(long)]\n"
        "    allowed_backup_dir: Option<String>,\n"
        "}\n",
    )
    _write(
        root,
        "crates/unbak-worker/src/main.rs",
        "struct WorkerArgs {\n"
        "    #[arg(long)]\n"
        "    server_url: String,\n"
        "    #[arg(long)]\n"
        "    memory_limit_bytes: usize,\n"
        "    #[arg(\n"
        "        long,\n"
        "        default_value_t = 500\n"
        "    )]\n"
        "    poll_interval_ms: u64,\n"
        "}\n",
    )
    _write(root, "ui/src/screens/ConnectionsSnapshotsScreen.tsx", "export {};\n")
    _write(root, "ui/src/screens/SecurityAuditScreen.tsx", "export {};\n")
    _write(root, "ui/src/screens/UserManagementScreen.tsx", "export {};\n")
    _write(root, "ui/src/screens/LoginScreen.tsx", "export {};\n")
    _write(root, "ui/src/screens/SecurityAuditScreen.test.tsx", "export {};\n")
    _write(
        root,
        "ui/README.md",
        "# UI\n\n"
        "## Screens\n\n"
        "1. **Connections & Snapshots**: sources and sinks.\n"
        "2. **Users & Access**: users and roles.\n"
        "3. **Security & Audit**: PQC keys and audit verification.\n\n"
        "## Real-Time Updates\n\n"
        "All three screens stay synchronized across all 3 screens.\n",
    )
    _write(
        root,
        "docs/DEVELOPMENT.md",
        "### 5.2 The control-plane server\n\n"
        "```bash\n"
        "cargo run -p unbak-server -- --bind 127.0.0.1:8080 --cors-origin http://localhost:5173\n"
        "```\n\n"
        "Server flags: `--bind`, `--cors-origin`, `--allowed-backup-dir`.\n\n"
        "### 5.3 A worker\n\n"
        "```bash\n"
        "cargo run -p unbak-worker -- --server-url http://127.0.0.1:8080 --memory-limit-bytes 67108864\n"
        "```\n\n"
        "Use `--poll-interval-ms` to tune idle polling.\n",
    )
    _write(
        root,
        "crates/unbak-server/README.md",
        "# unbak-server\n\n"
        "Supports `--allowed-backup-dir` and `--cors-origin`.\n\n"
        "Allowed credential secret purposes: `connection_credential`, `sink_credential`, "
        "`backup_cert`, `connection_auth`.\n\n"
        "Routes: `POST /api/pipelines/bulk-schedule`, `POST /api/pipelines/{id}/clone`, "
        "`GET /api/runs` (`include_partitions=false`), `POST /api/runs/{id}/retry-failed`, "
        "`/api/notifications/channels`, `/api/notifications/channels/{id}`, "
        "`POST /api/notifications/channels/{id}/test`, `GET /api/notifications/deliveries`, "
        "`POST /api/notifications/deliveries/{id}/retry`.\n",
    )
    _write(
        root,
        "crates/unbak-server/src/store.rs",
        "pub const ALLOWED_CREDENTIAL_SECRET_PURPOSES: &[&str] = &[\n"
        '    "connection_credential",\n'
        '    "sink_credential",\n'
        '    "backup_cert",\n'
        '    "connection_auth",\n'
        "];\n",
    )
    _write(
        root,
        "crates/unbak-server/src/api.rs",
        "struct RunListQuery { include_partitions: Option<bool> }\n"
        "fn router() {\n"
        '    let _ = Router::new()\n'
        '        .route("/api/pipelines/bulk-schedule", post(bulk_update_pipeline_schedule))\n'
        '        .route("/api/pipelines/{id}/clone", post(clone_pipeline))\n'
        '        .route("/api/runs/{id}/retry-failed", post(retry_failed_partitions))\n'
        '        .route("/api/notifications/channels", get(list_notification_channels))\n'
        '        .route("/api/notifications/channels/{id}", patch(update_notification_channel))\n'
        '        .route("/api/notifications/channels/{id}/test", post(test_notification_channel))\n'
        '        .route("/api/notifications/deliveries", get(list_notification_deliveries))\n'
        '        .route("/api/notifications/deliveries/{id}/retry", post(retry_notification_delivery));\n'
        "}\n",
    )
    _write(
        root,
        "crates/unbak-core/src/classification.rs",
        "pub enum ClassificationLabel {\n"
        "    PhiDirect,\n"
        "    Public,\n"
        "    FreeTextPossiblePhi,\n"
        "}\n"
        "impl ClassificationLabel {\n"
        "    pub const ALL: [Self; 3] = [\n"
        "        Self::PhiDirect,\n"
        "        Self::Public,\n"
        "        Self::FreeTextPossiblePhi,\n"
        "    ];\n"
        "    pub const fn as_str(self) -> &'static str {\n"
        "        match self {\n"
        '            Self::PhiDirect => "phi.direct",\n'
        '            Self::Public => "public",\n'
        '            Self::FreeTextPossiblePhi => "free_text_possible_phi",\n'
        "        }\n"
        "    }\n"
        "}\n",
    )
    _write(
        root,
        "docs/plan/03-governance-deid.md",
        "# Governance\n\n"
        "## 3.2 Sensitive-data detection\n\n"
        "Labels: `phi.direct`, `public`, `free_text_possible_phi`.\n\n"
        "## 3.6 UI surfaces (React)\n\n"
        "The authenticated React app wires 3 authenticated screens:\n\n"
        "1. **Connections & Snapshots** (`ConnectionsSnapshotsScreen`): sources and sinks.\n"
        "2. **Users & Access** (`UserManagementScreen`): users and roles.\n"
        "3. **Security & Audit** (`SecurityAuditScreen`): PQC keys and audit verification.\n",
    )
    _write(
        root,
        "docs/deck/source/slides/screens.html",
        '<section id="screens">\n'
        '<div class="head"><h2>Three authenticated screens, all shipped</h2></div>\n'
        "<table>\n"
        '<tr class="hd"><th>Screen</th><th>What it does</th></tr>\n'
        "<tr><td>Connections &amp; Snapshots</td><td>Sources and sinks</td></tr>\n"
        "<tr><td>Users &amp; Access</td><td>Users, custom roles, 3-permission RBAC matrix</td></tr>\n"
        "<tr><td>Security &amp; Audit</td><td>PQC keys, audit verification, Alert Channels &amp; Webhooks</td></tr>\n"
        "</table>\n"
        "</section>\n",
    )
    _write(
        root,
        "crates/unbak-server/src/models.rs",
        "pub enum Permission {\n"
        '    #[serde(rename = "catalog:read")]\n'
        "    CatalogRead,\n"
        '    #[serde(rename = "audit:read")]\n'
        "    AuditRead,\n"
        '    #[serde(rename = "notifications:manage")]\n'
        "    NotificationsManage,\n"
        "}\n"
        "impl Permission {\n"
        "    pub const ALL: [Self; 3] = [\n"
        "        Self::CatalogRead,\n"
        "        Self::AuditRead,\n"
        "        Self::NotificationsManage,\n"
        "    ];\n"
        "    pub const fn as_str(self) -> &'static str {\n"
        "        match self {\n"
        '            Self::CatalogRead => "catalog:read",\n'
        '            Self::AuditRead => "audit:read",\n'
        '            Self::NotificationsManage => "notifications:manage",\n'
        "        }\n"
        "    }\n"
        "}\n"
        "pub enum Role { Viewer, Admin }\n"
        "impl Role {\n"
        "    pub const ALL: [Self; 2] = [Self::Viewer, Self::Admin];\n"
        "}\n",
    )
    _write(
        root,
        "crates/unbak-server/src/events.rs",
        "#[derive(Debug, Clone, Copy)]\n"
        '#[serde(rename_all = "snake_case")]\n'
        "pub enum RealtimeEventKind {\n"
        "    /// Connection created.\n"
        "    ConnectionCreated,\n"
        "    /// Probe job updated.\n"
        "    ProbeJobUpdated,\n"
        "    /// Policy archived.\n"
        "    PolicyArchived,\n"
        "    /// Run failed.\n"
        "    RunFailed,\n"
        "}\n",
    )
    _write(
        root,
        "docs/adr/0012-rbac-permissions-and-pqc.md",
        "# ADR 0012\n\n"
        "## Decision\n\n"
        "- Authorization is governed by **3 colon-namespaced permissions**:\n"
        "  - `catalog:read`, `audit:read`, `notifications:manage`\n\n"
        "## Implementation Updates (2026-12-14)\n\n"
        "- Historical note: `Permission::ALL` expanded to **2** permissions earlier.\n",
    )
    _write(
        root,
        "docs/adr/0013-realtime-websockets-sharedworker.md",
        "# ADR 0013\n\n"
        "## Decision\n\n"
        "- `EventHub` fans out 4 strongly typed `RealtimeEventKind` variants.\n"
        "- `RealtimeProvider` handles all 4 event kinds.\n\n"
        "## Implementation Updates (2026-12-13)\n\n"
        "- Historical note: expanded from 2 to 3 event kinds earlier.\n",
    )
    _write(
        root,
        "docs/plan/07-security.md",
        "# Security\n\n"
        "| Auth | granular 3-permission RBAC ([ADR 0012](../adr/0012-rbac-permissions-and-pqc.md)) |\n",
    )
    _write(
        root,
        "docs/plan/status.md",
        "# Status\n\n"
        "## Post-P4 Milestone (2026-12-08)\n\n"
        "> **Historical snapshot (2026-12-08):** Originally had 2 permissions and 2 event kinds.\n\n"
        "| Scope | Details |\n"
        "|---|---|\n"
        "| Server | 2 original event kinds |\n\n"
        "## Final Verified Workspace Snapshot (`main`, 2026-12-21)\n\n"
        "| Gate | Result | Details |\n"
        "|---|---|---|\n"
        "| RBAC & events | **VERIFIED** | **3** granular RBAC permissions, **4** `RealtimeEventKind` variants |\n",
    )
    _write(
        root,
        "deploy/README.md",
        "# Deploy\n\n"
        "Uses HMAC-SHA256 / 8-round mixed-radix Feistel FPE tokenization.\n",
    )
    _write(
        root,
        "crates/unbak-worker/README.md",
        "# unbak-worker\n\n"
        "Supports `--memory-limit-bytes` and `--poll-interval-ms`.\n\n"
        "Validates `connection_credential`, `sink_credential`, `backup_cert`, `connection_auth`.\n",
    )
    _write(
        root,
        "docs/api/openapi.json",
        '{\n  "paths": {\n    "/api/connections/test": {\n'
        '      "post": { "summary": "Run a worker-dispatched test probe" }\n'
        "    }\n  }\n}\n",
    )


class CheckDocSyncTest(unittest.TestCase):
    def test_repo_passes(self) -> None:
        proc = subprocess.run(
            [sys.executable, str(SCRIPT_PATH)],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, msg=f"stderr: {proc.stderr}")
        self.assertIn("Doc-sync contract check passed", proc.stdout)

    def test_valid_fixture_passes_cli(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            proc = subprocess.run(
                [sys.executable, str(SCRIPT_PATH), str(root)],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, msg=f"stderr: {proc.stderr}")
            self.assertIn("4 CODEOWNERS rule(s)", proc.stdout)
            self.assertIn("3 UI screen(s)", proc.stdout)
            self.assertIn("3 RBAC permission(s)", proc.stdout)
            self.assertIn("4 realtime event kind(s)", proc.stdout)
            self.assertIn("4 probe secret purpose(s)", proc.stdout)
            self.assertIn("8 tracked server route(s)", proc.stdout)
            self.assertIn("3 server flag(s)", proc.stdout)
            self.assertIn("3 worker flag(s)", proc.stdout)

    def test_codeowners_missing_directory_pattern_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            _write(
                root,
                ".github/CODEOWNERS",
                "* @maintainer\n"
                "/crates/unbak-server/src/auth/ @maintainer\n",
            )
            _, errors = check_doc_sync.check_codeowners(root)
            self.assertEqual(len(errors), 1)
            self.assertIn(".github/CODEOWNERS:2", errors[0])
            self.assertIn("/crates/unbak-server/src/auth/", errors[0])

    def test_codeowners_missing_file_pattern_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            _write(
                root,
                ".github/CODEOWNERS",
                "* @maintainer\n"
                "/does-not-exist.toml @maintainer\n",
            )
            _, errors = check_doc_sync.check_codeowners(root)
            self.assertTrue(any("/does-not-exist.toml" in err for err in errors))

    def test_ui_readme_missing_security_audit_screen_and_stale_count_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            _write(
                root,
                "ui/README.md",
                "# UI\n\n"
                "## Screens\n\n"
                "1. **Connections & Snapshots**: sources and sinks.\n"
                "2. **Users & Access**: users and roles.\n"
                "   - **Post-Quantum Security & Audit**: nested tab.\n\n"
                "## Real-Time Updates\n\n"
                "All two screens stay synchronized across all 2 screens.\n",
            )
            _, errors = check_doc_sync.check_ui_screens(root)
            self.assertTrue(
                any("SecurityAuditScreen.tsx" in err for err in errors),
                msg=f"expected missing SecurityAuditScreen.tsx error, got {errors}",
            )
            self.assertTrue(
                any("All two screens" in err for err in errors),
                msg=f"expected stale prose count error, got {errors}",
            )
            self.assertTrue(
                any("all 2 screens" in err for err in errors),
                msg=f"expected stale numeric count error, got {errors}",
            )

    def test_ui_readme_same_count_but_unmatched_screen_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            _write(
                root,
                "ui/README.md",
                "# UI\n\n"
                "## Screens\n\n"
                "1. **Connections & Snapshots**: sources and sinks.\n"
                "2. **Users & Access**: users and roles.\n"
                "3. **Pipelines & Runs**: pipelines.\n",
            )
            _, errors = check_doc_sync.check_ui_screens(root)
            self.assertTrue(
                any("SecurityAuditScreen.tsx" in err for err in errors),
                msg=f"expected unmatched SecurityAuditScreen.tsx error, got {errors}",
            )

    def test_clap_parser_multiline_and_explicit_long(self) -> None:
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
        parsed = check_doc_sync.parse_clap_long_flags_from_source(sample, "SampleArgs")
        self.assertEqual(parsed, {"--server-url", "--cors-origin"})

    def test_unknown_server_cli_flag_in_command_and_prose_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            _write(
                root,
                "docs/DEVELOPMENT.md",
                "### 5.2 The control-plane server\n\n"
                "```bash\n"
                "cargo run -p unbak-server -- --bind 127.0.0.1:8080 --bogus-server-flag\n"
                "```\n\n"
                "Server flags: `--bind`, `--phantom-flag`.\n",
            )
            _, _, errors = check_doc_sync.check_cli_flags(root)
            self.assertTrue(
                any("--bogus-server-flag" in err and "unbak-server" in err for err in errors),
                msg=f"expected --bogus-server-flag error, got {errors}",
            )
            self.assertTrue(
                any("--phantom-flag" in err and "unbak-server" in err for err in errors),
                msg=f"expected --phantom-flag error, got {errors}",
            )

    def test_unknown_worker_cli_flag_in_command_and_readme_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            _write(
                root,
                "docs/DEVELOPMENT.md",
                "### 5.3 A worker\n\n"
                "```bash\n"
                "cargo run -p unbak-worker -- --server-url http://127.0.0.1:8080 --stale-worker-flag 1\n"
                "```\n",
            )
            _write(
                root,
                "crates/unbak-worker/README.md",
                "# unbak-worker\n\nSupports `--removed-worker-flag`.\n",
            )
            _, _, errors = check_doc_sync.check_cli_flags(root)
            self.assertTrue(
                any("--stale-worker-flag" in err and "unbak-worker" in err for err in errors),
                msg=f"expected --stale-worker-flag error, got {errors}",
            )
            self.assertTrue(
                any("--removed-worker-flag" in err and "unbak-worker" in err for err in errors),
                msg=f"expected --removed-worker-flag error, got {errors}",
            )

    def test_plan_doc_stale_screen_count_and_missing_screen_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            _write(
                root,
                "docs/plan/03-governance-deid.md",
                "# Governance\n\n"
                "## 3.2 Sensitive-data detection\n\n"
                "Labels: `phi.direct`, `public`, `free_text_possible_phi`.\n\n"
                "## 3.6 UI surfaces (React)\n\n"
                "The authenticated React app wires two screens:\n\n"
                "1. **Connections & Snapshots** (`ConnectionsSnapshotsScreen`): sources and sinks.\n"
                "2. **Users & Access** (`UserManagementScreen`): users and roles.\n",
            )
            _, errors = check_doc_sync.check_ui_screens(root)
            self.assertTrue(
                any("docs/plan/03-governance-deid.md:9" in err and "two screens" in err for err in errors),
                msg=f"expected stale plan prose count error, got {errors}",
            )
            self.assertTrue(
                any(
                    "docs/plan/03-governance-deid.md" in err and "SecurityAuditScreen.tsx" in err
                    for err in errors
                ),
                msg=f"expected missing SecurityAuditScreen.tsx plan entry error, got {errors}",
            )

    def test_deck_slide_stale_screen_count_and_row_count_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            _write(
                root,
                "docs/deck/source/slides/screens.html",
                '<section id="screens">\n'
                '<div class="head"><h2>Two screens, both in the MVP</h2></div>\n'
                "<table>\n"
                '<tr class="hd"><th>Screen</th><th>What it does</th></tr>\n'
                "<tr><td>Connections &amp; Snapshots</td><td>Sources and sinks</td></tr>\n"
                "<tr><td>Users &amp; Access</td><td>Users and roles</td></tr>\n"
                "</table>\n"
                "</section>\n",
            )
            _, errors = check_doc_sync.check_ui_screens(root)
            self.assertTrue(
                any("docs/deck/source/slides/screens.html:2" in err and "Two screens" in err for err in errors),
                msg=f"expected stale deck heading count error, got {errors}",
            )
            self.assertTrue(
                any("docs/deck/source/slides/screens.html: lists 2 screen row(s)" in err for err in errors),
                msg=f"expected deck row count mismatch error, got {errors}",
            )

    def test_missing_classification_label_in_plan_labels_list_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            _write(
                root,
                "docs/plan/03-governance-deid.md",
                "# Governance\n\n"
                "## 3.2 Sensitive-data detection\n\n"
                "| Free-text | Flagged `free_text_possible_phi`. |\n\n"
                "Labels: `phi.direct`, `public`.\n",
            )
            _, errors = check_doc_sync.check_classification_labels(root)
            self.assertEqual(len(errors), 1, msg=f"unexpected errors: {errors}")
            self.assertIn("docs/plan/03-governance-deid.md:7", errors[0])
            self.assertIn("free_text_possible_phi", errors[0])

    def test_banned_legacy_engine_terms_fail_and_adr_is_excluded(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            _write(
                root,
                "docs/plan/03-governance-deid.md",
                "# Governance\n\nUses FF3-1 and DataFusion.\n",
            )
            _write(
                root,
                "docs/deck/source/slides/deid.html",
                "<section><p>FF3-1 format-preserving encryption</p></section>\n",
            )
            _write(
                root,
                "docs/deck/source/slides/row-rules.html",
                "<section><aside>Predicates are DataFusion expressions.</aside></section>\n",
            )
            _write(
                root,
                "deploy/README.md",
                "# Deploy\n\nPerforms HMAC/FF3-1 tokenization.\n",
            )
            _write(
                root,
                "docs/adr/0004-historical.md",
                "# Historical ADR\n\nOriginally considered FF3-1 and DataFusion.\n",
            )
            _, errors = check_doc_sync.check_banned_terms(root)
            self.assertTrue(
                any("docs/plan/03-governance-deid.md:3" in err and "FF3-1" in err for err in errors),
                msg=f"expected plan FF3-1 error, got {errors}",
            )
            self.assertTrue(
                any("docs/plan/03-governance-deid.md:3" in err and "DataFusion" in err for err in errors),
                msg=f"expected plan DataFusion error, got {errors}",
            )
            self.assertTrue(
                any("docs/deck/source/slides/deid.html:1" in err and "FF3-1" in err for err in errors),
                msg=f"expected deck FF3-1 error, got {errors}",
            )
            self.assertTrue(
                any("docs/deck/source/slides/row-rules.html:1" in err and "DataFusion" in err for err in errors),
                msg=f"expected deck DataFusion error, got {errors}",
            )
            self.assertTrue(
                any("deploy/README.md:3" in err and "FF3-1" in err for err in errors),
                msg=f"expected deploy README FF3-1 error, got {errors}",
            )
            self.assertFalse(
                any("docs/adr/" in err for err in errors),
                msg=f"expected docs/adr/ to be excluded, got {errors}",
            )

    def test_stale_rbac_permission_counts_fail(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            _write(
                root,
                "docs/adr/0012-rbac-permissions-and-pqc.md",
                "# ADR 0012\n\n"
                "## Decision\n\n"
                "- Authorization is governed by **2 colon-namespaced permissions**:\n"
                "  - `catalog:read`, `audit:read`, `notifications:manage`\n",
            )
            _write(
                root,
                "docs/plan/07-security.md",
                "# Security\n\n| Auth | granular 2-permission RBAC |\n",
            )
            _write(
                root,
                "docs/deck/source/slides/screens.html",
                '<section id="screens">\n'
                '<div class="head"><h2>Three authenticated screens, all shipped</h2></div>\n'
                "<table>\n"
                '<tr class="hd"><th>Screen</th><th>What it does</th></tr>\n'
                "<tr><td>Connections &amp; Snapshots</td><td>Sources and sinks</td></tr>\n"
                "<tr><td>Users &amp; Access</td><td>Users, 2-permission RBAC matrix</td></tr>\n"
                "<tr><td>Security &amp; Audit</td><td>PQC keys</td></tr>\n"
                "</table>\n"
                "</section>\n",
            )
            _write(
                root,
                "docs/plan/status.md",
                "# Status\n\n"
                "## Final Verified Workspace Snapshot (`main`, 2026-12-21)\n\n"
                "| RBAC | **VERIFIED** | **2** granular RBAC permissions, **4** `RealtimeEventKind` variants |\n",
            )
            count, errors = check_doc_sync.check_rbac_permissions(root)
            self.assertEqual(count, 3)
            self.assertTrue(
                any("docs/adr/0012-rbac-permissions-and-pqc.md:5" in err for err in errors),
                msg=f"expected ADR 0012 stale permission count error, got {errors}",
            )
            self.assertTrue(
                any("docs/plan/07-security.md:3" in err for err in errors),
                msg=f"expected 07-security.md stale permission count error, got {errors}",
            )
            self.assertTrue(
                any("docs/deck/source/slides/screens.html:6" in err for err in errors),
                msg=f"expected screens.html stale permission count error, got {errors}",
            )
            self.assertTrue(
                any("docs/plan/status.md:5" in err for err in errors),
                msg=f"expected status.md stale permission count error, got {errors}",
            )

    def test_missing_rbac_permission_name_in_adr_0012_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            _write(
                root,
                "docs/adr/0012-rbac-permissions-and-pqc.md",
                "# ADR 0012\n\n"
                "## Decision\n\n"
                "- Authorization is governed by **3 colon-namespaced permissions**:\n"
                "  - `catalog:read`, `audit:read`\n",
            )
            _, errors = check_doc_sync.check_rbac_permissions(root)
            self.assertEqual(len(errors), 1, msg=f"unexpected errors: {errors}")
            self.assertIn("docs/adr/0012-rbac-permissions-and-pqc.md", errors[0])
            self.assertIn("notifications:manage", errors[0])

    def test_stale_realtime_event_counts_fail(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            _write(
                root,
                "docs/adr/0013-realtime-websockets-sharedworker.md",
                "# ADR 0013\n\n"
                "## Decision\n\n"
                "- `EventHub` fans out 3 strongly typed `RealtimeEventKind` variants.\n"
                "- `RealtimeProvider` handles all 3 event kinds.\n",
            )
            _write(
                root,
                "docs/plan/status.md",
                "# Status\n\n"
                "## Final Verified Workspace Snapshot (`main`, 2026-12-21)\n\n"
                "| RBAC | **VERIFIED** | **3** granular RBAC permissions, **3** `RealtimeEventKind` variants |\n",
            )
            count, errors = check_doc_sync.check_realtime_events(root)
            self.assertEqual(count, 4)
            self.assertTrue(
                any("docs/adr/0013-realtime-websockets-sharedworker.md:5" in err for err in errors),
                msg=f"expected ADR 0013 line 5 stale event count error, got {errors}",
            )
            self.assertTrue(
                any("docs/adr/0013-realtime-websockets-sharedworker.md:6" in err for err in errors),
                msg=f"expected ADR 0013 line 6 stale event count error, got {errors}",
            )
            self.assertTrue(
                any("docs/plan/status.md:5" in err for err in errors),
                msg=f"expected status.md stale event count error, got {errors}",
            )

    def test_historical_callouts_and_adr_addenda_are_exempt(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            _write(
                root,
                "docs/adr/0012-rbac-permissions-and-pqc.md",
                "# ADR 0012\n\n"
                "## Decision\n\n"
                "- Authorization is governed by **3 colon-namespaced permissions**:\n"
                "  - `catalog:read`, `audit:read`, `notifications:manage`\n\n"
                "## Implementation Updates (2026-12-14 · Historical Addendum)\n\n"
                "- `Permission::ALL` expanded to **1** permission, then **2** permissions.\n",
            )
            _write(
                root,
                "docs/adr/0013-realtime-websockets-sharedworker.md",
                "# ADR 0013\n\n"
                "## Decision\n\n"
                "- `EventHub` fans out 4 strongly typed `RealtimeEventKind` variants.\n\n"
                "## Implementation Updates (2026-12-13)\n\n"
                "- Console had 2 event kinds and later expanded from 2 to 3 variants.\n",
            )
            _write(
                root,
                "docs/plan/status.md",
                "# Status\n\n"
                "## Post-P4 Milestone (2026-12-08)\n\n"
                "> **Historical snapshot (2026-12-08):** 1 colon-namespaced permissions and 2 event kinds.\n\n"
                "| Scope | Details |\n"
                "|---|---|\n"
                "| Server | 2 `RealtimeEventKind` variants and 1 permission |\n\n"
                "## Final Verified Workspace Snapshot (`main`, 2026-12-21)\n\n"
                "| Gate | Result | Details |\n"
                "|---|---|---|\n"
                "| RBAC & events | **VERIFIED** | **3** granular RBAC permissions, **4** `RealtimeEventKind` variants |\n",
            )
            _, perm_errors = check_doc_sync.check_rbac_permissions(root)
            _, event_errors = check_doc_sync.check_realtime_events(root)
            self.assertEqual(perm_errors, [], msg=f"unexpected permission errors: {perm_errors}")
            self.assertEqual(event_errors, [], msg=f"unexpected event errors: {event_errors}")

    def test_stale_synchronous_probe_wording_in_docs_compose_and_openapi_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            _write(
                root,
                "crates/unbak-server/README.md",
                "# unbak-server\n\n"
                "- **SSRF-hardened synchronous test probes:** runs directly on the server.\n",
            )
            _write(
                root,
                "deploy/README.md",
                "# Deploy\n\n"
                "Enables synchronous connection and sink test probes in local dev.\n",
            )
            _write(
                root,
                "deploy/docker-compose.yml",
                "# DEV-ONLY: allow synchronous probes to reach bundled services.\n",
            )
            _write(
                root,
                "docs/api/openapi.json",
                '{\n  "summary": "Run a bounded synchronous test probe for a draft source connection",\n'
                '  "description": "Synchronous test probe concurrency limit reached; retry shortly"\n}\n',
            )
            _, errors = check_doc_sync.check_stale_probe_docs(root)
            self.assertTrue(
                any("crates/unbak-server/README.md:3" in err for err in errors),
                msg=f"expected server README stale probe error, got {errors}",
            )
            self.assertTrue(
                any("deploy/README.md:3" in err for err in errors),
                msg=f"expected deploy README stale probe error, got {errors}",
            )
            self.assertTrue(
                any("deploy/docker-compose.yml:1" in err for err in errors),
                msg=f"expected docker-compose stale probe error, got {errors}",
            )
            self.assertTrue(
                any("docs/api/openapi.json:2" in err for err in errors),
                msg=f"expected openapi summary stale probe error, got {errors}",
            )
            self.assertTrue(
                any("docs/api/openapi.json:3" in err for err in errors),
                msg=f"expected openapi 429 stale probe error, got {errors}",
            )

    def test_cargo_package_flag_does_not_trigger_direct_bin_flag_check(self) -> None:
        doc = (
            "```bash\n"
            "cargo bench -p unbak-server --bench list_runs_latency\n"
            "cargo bench --package unbak-worker --bench deid_pipeline_overlap\n"
            "```\n"
        )
        errors = check_doc_sync.check_cli_flags_in_doc(
            "docs/DEVELOPMENT.md",
            doc,
            {"--listen", "--help", "--version"},
            {"--server-url", "--help", "--version"},
        )
        self.assertEqual(errors, [], msg=f"unexpected errors: {errors}")

    def test_missing_probe_secret_purpose_in_crate_readmes_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            _write(
                root,
                "crates/unbak-server/README.md",
                "# unbak-server\n\n"
                "Allowed purposes: `connection_credential`, `sink_credential`, `backup_cert`.\n",
            )
            _write(
                root,
                "crates/unbak-worker/README.md",
                "# unbak-worker\n\n"
                "Validates `connection_credential`, `sink_credential`, `connection_auth`.\n",
            )
            count, errors = check_doc_sync.check_probe_secret_purposes(root)
            self.assertEqual(count, 4)
            self.assertTrue(
                any(
                    "crates/unbak-server/README.md" in err and "connection_auth" in err
                    for err in errors
                ),
                msg=f"expected missing connection_auth in server README, got {errors}",
            )
            self.assertTrue(
                any(
                    "crates/unbak-worker/README.md" in err and "backup_cert" in err
                    for err in errors
                ),
                msg=f"expected missing backup_cert in worker README, got {errors}",
            )

    def test_missing_server_readme_route_and_query_option_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            _write(
                root,
                "crates/unbak-server/README.md",
                "# unbak-server\n\n"
                "Routes: `POST /api/pipelines/bulk-schedule`, "
                "`POST /api/runs/{id}/retry-failed`, "
                "`/api/notifications/channels/{id}`, "
                "`POST /api/notifications/channels/{id}/test`, "
                "`GET /api/notifications/deliveries`, "
                "`POST /api/notifications/deliveries/{id}/retry`.\n",
            )
            count, errors = check_doc_sync.check_server_readme_routes(root)
            self.assertEqual(count, len(check_doc_sync.TRACKED_SERVER_README_ROUTES))
            self.assertTrue(
                any(
                    "crates/unbak-server/README.md" in err
                    and "/api/pipelines/{id}/clone" in err
                    for err in errors
                ),
                msg=f"expected missing /api/pipelines/{{id}}/clone error, got {errors}",
            )
            self.assertTrue(
                any(
                    "crates/unbak-server/README.md" in err
                    and "'/api/notifications/channels'" in err
                    for err in errors
                ),
                msg=f"expected missing /api/notifications/channels error, got {errors}",
            )
            self.assertTrue(
                any(
                    "crates/unbak-server/README.md" in err and "include_partitions" in err
                    for err in errors
                ),
                msg=f"expected missing include_partitions error, got {errors}",
            )


if __name__ == "__main__":
    unittest.main()
