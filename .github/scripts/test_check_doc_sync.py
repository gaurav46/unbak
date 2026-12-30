#!/usr/bin/env python3
"""Unit tests for .github/scripts/check_doc_sync.py."""

from __future__ import annotations

import os
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[1]
SCRIPT_PATH = SCRIPT_DIR / "check_doc_sync.py"
PRE_COMMIT_HOOK = REPO_ROOT / ".githooks" / "pre-commit"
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
    _write(
        root,
        "Cargo.toml",
        "[workspace]\n"
        'members = [\n'
        '  "crates/unbak-server",\n'
        '  "crates/unbak-worker",\n'
        "]\n"
        'exclude = ["fuzz"]\n',
    )
    _write(
        root,
        "crates/unbak-server/Cargo.toml",
        "[package]\n"
        'name = "unbak-server"\n'
        'version = "0.1.0"\n\n'
        "[[bench]]\n"
        'name = "list_runs_latency"\n'
        "harness = false\n",
    )
    _write(
        root,
        "crates/unbak-worker/Cargo.toml",
        "[package]\n"
        'name = "unbak-worker"\n'
        'version = "0.1.0"\n\n'
        "[[bench]]\n"
        'name = "deid_pipeline_overlap"\n'
        "harness = false\n",
    )
    _write(
        root,
        "fuzz/Cargo.toml",
        "[package]\n"
        'name = "unbak-fuzz"\n'
        'version = "0.1.0"\n\n'
        "[[bench]]\n"
        'name = "fuzz_only_bench"\n'
        "harness = false\n",
    )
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
    _write(root, "ui/src/screens/InviteActivationScreen.tsx", "export {};\n")
    _write(root, "ui/src/screens/PasswordResetScreen.tsx", "export {};\n")
    _write(root, "ui/src/screens/SecurityAuditScreen.test.tsx", "export {};\n")
    _write(
        root,
        "ui/src/AuthenticatedWorkspace.tsx",
        "const ConnectionsSnapshotsScreen = lazyWithRetry(\n"
        "  () => import('./screens/ConnectionsSnapshotsScreen').then((m) => ({ default: m.ConnectionsSnapshotsScreen })),\n"
        "  { id: 'connections' },\n"
        ");\n"
        "const SecurityAuditScreen = lazyWithRetry(\n"
        "  () => import('./screens/SecurityAuditScreen').then((m) => ({ default: m.SecurityAuditScreen })),\n"
        "  { id: 'security' },\n"
        ");\n"
        "const UserManagementScreen = lazyWithRetry(\n"
        "  () => import('./screens/UserManagementScreen').then((m) => ({ default: m.UserManagementScreen })),\n"
        "  { id: 'users' },\n"
        ");\n"
        "const SCREEN_LOADERS: Record<ScreenId, ResettableLazyHandle> = {\n"
        "  connections: ConnectionsSnapshotsScreen,\n"
        "  security: SecurityAuditScreen,\n"
        "  users: UserManagementScreen,\n"
        "};\n",
    )
    _write(
        root,
        "ui/src/App.tsx",
        "import { InviteActivationScreen } from './screens/InviteActivationScreen';\n"
        "import { LoginScreen } from './screens/LoginScreen';\n"
        "import { PasswordResetScreen } from './screens/PasswordResetScreen';\n"
        "export function App() {\n"
        "  return { InviteActivationScreen, LoginScreen, PasswordResetScreen };\n"
        "}\n",
    )
    _write(
        root,
        "ui/vite.config.ts",
        "export default defineConfig({\n"
        "  server: {\n"
        "    port: 5173,\n"
        "    proxy: {\n"
        "      '/api': {\n"
        "        target: process.env.VITE_API_PROXY_TARGET ?? 'http://localhost:8080',\n"
        "        changeOrigin: true,\n"
        "        ws: true,\n"
        "      },\n"
        "    },\n"
        "  },\n"
        "});\n",
    )
    _write(
        root,
        "ui/README.md",
        "# UI\n\n"
        "## Screens\n\n"
        "1. **Connections & Snapshots**: sources and sinks.\n"
        "2. **Users & Access**: users and roles.\n"
        "3. **Security & Audit**: PQC keys and audit verification.\n\n"
        "## Real-Time Updates\n\n"
        "All three screens stay synchronized across all 3 screens.\n\n"
        "## Sign-in & Post-Quantum Transport\n\n"
        "Uses AADs `auth.login:${username}:${challenge}`, "
        "`auth.change-password.current:${userId}:${challenge}`, "
        "`auth.change-password.new:${userId}:${challenge}`, "
        "`keys.create:${name}:${purpose}:${challenge}`, and "
        "`keys.update:${secretId}:${purpose}:${challenge}`.\n\n"
        "## Scripts\n\n"
        "```bash\n"
        "npm ci\n"
        "npm run gen:api:check\n"
        "npm run lint\n"
        "npm run check:unused\n"
        "npm run typecheck\n"
        "npm test\n"
        "npm run build\n"
        "npm run test:e2e\n"
        "```\n\n"
        "Against a running server, pass `--cors-origin http://localhost:5173`:\n\n"
        "```bash\n"
        "VITE_USE_MOCKS=false VITE_API_PROXY_TARGET=http://localhost:8080 npm run dev\n"
        "```\n\n"
        "The compose `ui` profile (`deploy/docker-compose.yml`) omits `--cors-origin`, "
        "so `/api/events/ws` upgrades return HTTP 403 today.\n",
    )
    _write(
        root,
        "docs/DEVELOPMENT.md",
        "## 3. Repository tour\n\n"
        "| Path | What it is |\n"
        "|---|---|\n"
        "| `migrations/` | Reversible Postgres schema (`0001_initial_schema` core governance, `0002_rbac_permissions_pqc` granular RBAC) |\n\n"
        "### 5.2 The control-plane server\n\n"
        "```bash\n"
        "cargo run -p unbak-server -- --bind 127.0.0.1:8080 --cors-origin http://localhost:5173\n"
        "```\n\n"
        "Server flags: `--bind`, `--cors-origin`, `--allowed-backup-dir`.\n\n"
        "### 5.3 A worker\n\n"
        "```bash\n"
        "cargo run -p unbak-worker -- --server-url http://127.0.0.1:8080 --memory-limit-bytes 67108864\n"
        "```\n\n"
        "Use `--poll-interval-ms` to tune idle polling.\n\n"
        "### 5.4 The UI\n\n"
        "Start `unbak-server` with `--cors-origin http://localhost:5173` when using the Vite proxy.\n\n"
        "### 5.5 Local infrastructure (Docker Compose)\n\n"
        "#### The whole stack in containers\n\n"
        "`deploy/docker-compose.yml` omits `--cors-origin`, so `/api/events/ws` upgrades return HTTP 403.\n\n"
        "### 6.5 Benchmarks (optional)\n\n"
        "```bash\n"
        "cargo bench -p unbak-server --bench list_runs_latency\n"
        "cargo bench -p unbak-worker --bench deid_pipeline_overlap\n"
        "```\n",
    )
    _write(
        root,
        "crates/unbak-server/README.md",
        "# unbak-server\n\n"
        "Supports `--allowed-backup-dir` and `--cors-origin`.\n\n"
        "Allowed credential secret purposes: `connection_credential`, `sink_credential`, "
        "`backup_cert`, `connection_auth`.\n\n"
        "Allowed webhook secret purposes: `webhook_signing`.\n\n"
        "Key events: `key_created`, `key_updated`.\n\n"
        "PQC AADs: `auth.login:<username>:<challenge>`, "
        "`auth.change-password.current:<user_id>:<challenge>`, "
        "`auth.change-password.new:<user_id>:<challenge>`, "
        "`keys.create:<name>:<purpose>:<challenge>`, "
        "`keys.update:<secret_id>:<purpose>:<challenge>`.\n\n"
        "Routes: `POST /api/pipelines/bulk-schedule`, `POST /api/pipelines/{id}/clone`, "
        "`GET /api/runs` (`include_partitions=false`), `POST /api/runs/{id}/retry-failed`, "
        "`/api/notifications/channels`, `/api/notifications/channels/{id}`, "
        "`POST /api/notifications/channels/{id}/test`, `GET /api/notifications/deliveries`, "
        "`POST /api/notifications/deliveries/{id}/retry`, "
        "`POST /api/policies/{id}/privacy-summary`, `/api/transform-presets`, "
        "`/api/transform-presets/{id}`, `GET /api/runs/{id}/logs`, "
        "`GET /api/runs/{id}/logs/download`, `POST /api/worker/work/lease`, "
        "`POST /api/worker/partitions/{id}/logs`, "
        "`PATCH /api/keys/{id}`, `GET /api/connections/credential-keys`, "
        "`GET /api/governance/readiness`, `POST /api/runs/{id}/post-job`, "
        "`POST /api/runs/{id}/post-job/results`.\n",
    )
    _write(
        root,
        "crates/unbak-server/src/store.rs",
        "pub const ALLOWED_CREDENTIAL_SECRET_PURPOSES: &[&str] = &[\n"
        '    "connection_credential",\n'
        '    "sink_credential",\n'
        '    "backup_cert",\n'
        '    "connection_auth",\n'
        "];\n"
        'pub const ALLOWED_WEBHOOK_SECRET_PURPOSES: &[&str] = &["webhook_signing"];\n',
    )
    _write(
        root,
        "crates/unbak-server/src/store_memory.rs",
        "fn secret_aads() {\n"
        '    let aad = format!("keys.create:{name}:{purpose}:{challenge}");\n'
        '    let aad = format!("keys.update:{secret_id_str}:{existing_purpose}:{challenge}");\n'
        "}\n"
        "#[cfg(test)]\n"
        "mod tests {\n"
        "    fn ignored() {\n"
        '        let aad = format!("test.ignored:{challenge}");\n'
        "    }\n"
        "}\n",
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
        '        .route("/api/notifications/deliveries/{id}/retry", post(retry_notification_delivery))\n'
        '        .route("/api/policies/{id}/privacy-summary", post(policy_privacy_summary))\n'
        '        .route("/api/transform-presets", get(list_transform_presets))\n'
        '        .route("/api/transform-presets/{id}", patch(update_transform_preset))\n'
        '        .route("/api/runs/{id}/logs", get(list_run_logs))\n'
        '        .route("/api/runs/{id}/logs/download", get(download_run_logs))\n'
        '        .route("/api/worker/work/lease", post(lease_work))\n'
        '        .route("/api/worker/partitions/{id}/logs", post(push_partition_logs))\n'
        '        .route("/api/keys/{id}", patch(update_key).delete(delete_key))\n'
        '        .route("/api/connections/credential-keys", get(list_connection_credential_keys))\n'
        '        .route("/api/governance/readiness", get(get_governance_readiness))\n'
        '        .route("/api/runs/{id}/post-job", post(start_run_post_job))\n'
        '        .route("/api/runs/{id}/post-job/results", post(record_run_post_job_result));\n'
        "}\n"
        "fn auth_aads() {\n"
        '    let aad = format!("auth.login:{}", req.username);\n'
        '    let current_aad = format!("auth.change-password.current:{}", user.id());\n'
        '    let new_aad = format!("auth.change-password.new:{}", user.id());\n'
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
        "    /// Key created.\n"
        "    KeyCreated,\n"
        "    /// Key updated.\n"
        "    KeyUpdated,\n"
        "}\n",
    )
    _write(
        root,
        "docs/adr/0012-rbac-permissions-and-pqc.md",
        "# ADR 0012\n\n"
        "## Decision\n\n"
        "- Authorization is governed by **3 colon-namespaced permissions**:\n"
        "  - `catalog:read`, `audit:read`, `notifications:manage`\n"
        "- AAD binds across all four endpoints:\n"
        "  - `auth.login:<username>:<challenge>`\n"
        "  - `auth.change-password.current:<user_id>:<challenge>` & `auth.change-password.new:<user_id>:<challenge>`\n"
        "  - `keys.create:<name>:<purpose>:<challenge>`\n"
        "  - `keys.update:<secret_id>:<purpose>:<challenge>`\n\n"
        "## Implementation Updates (2026-12-14)\n\n"
        "- Historical note: `Permission::ALL` expanded to **2** permissions earlier.\n"
        "- Webhook signing requires `webhook_signing`.\n",
    )
    _write(
        root,
        "docs/adr/0013-realtime-websockets-sharedworker.md",
        "# ADR 0013\n\n"
        "## Decision\n\n"
        "- `EventHub` fans out 4 strongly typed `RealtimeEventKind` variants.\n"
        "- `key_created` / `key_updated`: only holders of `keys:read`, `keys:manage`, or `audit:read`.\n"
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
        "> **Historical snapshot (2026-12-08):** Originally had 2 screens, 2 permissions, and 2 event kinds.\n\n"
        "| Scope | Details |\n"
        "|---|---|\n"
        "| Server | 2 original event kinds across all 2 screens |\n\n"
        "## Final Verified Workspace Snapshot (`main`, 2026-12-21)\n\n"
        "| Gate | Result | Details |\n"
        "|---|---|---|\n"
        "| Metadata DB migrations, RBAC & key security | **VERIFIED** | Embedded reversible migrations `0001`–`0002` (`0001_initial_schema`, `0002_rbac_permissions_pqc` in `crates/unbak-server/src/sql.rs`); **3** granular RBAC permissions, **4** `RealtimeEventKind` variants, **4** PQC-challenged endpoints |\n"
        "| Governance UI (`ui/`) | **PASS** | Verified across all **3 authenticated screens** plus 3 public auth screens outside `AppShell`. |\n"
        "| Local dev stack image bump (2026-12-21, after #210) | **PASS** | All 1 `migrations/*.up.sql` init scripts apply cleanly on a fresh volume. |\n",
    )
    _write(root, "migrations/0001_initial_schema.up.sql", "-- 0001 up\n")
    _write(root, "migrations/0001_initial_schema.down.sql", "-- 0001 down\n")
    _write(root, "migrations/0002_rbac_permissions_pqc.up.sql", "-- 0002 up\n")
    _write(root, "migrations/0002_rbac_permissions_pqc.down.sql", "-- 0002 down\n")
    _write(
        root,
        "README.md",
        "# unbak\n\n"
        "Keeps all 3 authenticated screens updated live.\n\n"
        "## Repository Layout\n\n"
        "| Path | Purpose |\n"
        "|---|---|\n"
        "| [ui/](ui/README.md) | Governance Console (3 authenticated screens + 3 public auth screens: `LoginScreen`, `InviteActivationScreen`, `PasswordResetScreen`) |\n"
        "| [migrations/](migrations/0001_initial_schema.up.sql) | Reversible Postgres schema (`0001_initial_schema`: core metadata; `0002_rbac_permissions_pqc`: granular RBAC) |\n",
    )
    _write(
        root,
        "docs/adr/0003-control-plane-axum-postgres.md",
        "# ADR 0003\n\n"
        "## Decision\n"
        "Uses Postgres.\n\n"
        "## Implementation status\n"
        "All 2 reversible PostgreSQL migration pairs\n"
        "(`0001`–`0002`, from `0001_initial_schema` through `0002_rbac_permissions_pqc` in `migrations/`) are embedded.\n",
    )
    _write(
        root,
        "deploy/README.md",
        "# Deploy\n\n"
        "## 1. Local Development Stack (Docker Compose)\n\n"
        "`deploy/docker-compose.yml` omits `--cors-origin` on `unbak-server`, "
        "so proxied `/api/events/ws` upgrades return HTTP 403 today.\n\n"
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
    _write(
        root,
        "rust-toolchain.toml",
        '[toolchain]\nchannel = "1.100.0"\n',
    )
    _write(
        root,
        "deploy/docker-compose.yml",
        "services:\n"
        "  unbak-build:\n"
        "    image: rust:1.100.1-bookworm\n"
        "    environment:\n"
        '      RUSTUP_TOOLCHAIN: "1.100.0"\n'
        "  unbak-server:\n"
        "    command:\n"
        "      - /cargo-target/debug/unbak-server\n"
        "      - --bind\n"
        "      - 0.0.0.0:8080\n"
        "  ui:\n"
        "    environment:\n"
        '      VITE_USE_MOCKS: "false"\n'
        "      VITE_API_PROXY_TARGET: http://unbak-server:8080\n",
    )
    _write(
        root,
        "deploy/helm/unbak/values.yaml",
        "postgres:\n"
        "  # Dedicated Postgres schema for unbak's LakeCatalog Iceberg v2 SQL catalog in crates/sink-iceberg (ADR 0004).\n"
        '  icebergCatalogSchema: "iceberg"\n'
        "  # Run embedded raw SQL migrations (crates/unbak-server/src/sql.rs) automatically on server startup.\n"
        "  runMigrationsOnStartup: false\n",
    )
    _write(
        root,
        "ui/package.json",
        "{\n"
        '  "name": "unbak-ui",\n'
        '  "scripts": {\n'
        '    "gen:api:check": "echo ok",\n'
        '    "lint": "eslint .",\n'
        '    "check:unused": "knip",\n'
        '    "typecheck": "tsc --noEmit",\n'
        '    "test": "vitest run",\n'
        '    "build": "vite build",\n'
        '    "test:e2e": "playwright test"\n'
        "  }\n"
        "}\n",
    )
    _write(
        root,
        ".github/workflows/ci.yml",
        "name: CI\n"
        "jobs:\n"
        "  ui-checks:\n"
        "    runs-on: ubuntu-latest\n"
        "    defaults:\n"
        "      run:\n"
        "        working-directory: ui\n"
        "    steps:\n"
        "      - uses: actions/checkout@0000000000000000000000000000000000000000\n"
        "      - uses: actions/setup-node@0000000000000000000000000000000000000000\n"
        "      - run: npm ci\n"
        "      - name: Generated API schema matches OpenAPI spec\n"
        "        run: |\n"
        "          npm run gen:api:check \\\n"
        '            || { echo "::error::stale. Run: (cd ui && npm run gen:api)"; exit 1; }\n'
        "      - run: npm run lint\n"
        "      - run: npm run check:unused\n"
        "      - run: npm run typecheck\n"
        "      - run: npm run build\n"
        "  ui-unit:\n"
        "    runs-on: ubuntu-latest\n"
        "    defaults:\n"
        "      run:\n"
        "        working-directory: ui\n"
        "    steps:\n"
        "      - uses: actions/checkout@0000000000000000000000000000000000000000\n"
        "      - uses: actions/setup-node@0000000000000000000000000000000000000000\n"
        "      - run: npm ci\n"
        "      - run: npm test\n"
        "  ui-e2e:\n"
        "    runs-on: ubuntu-latest\n"
        "    defaults:\n"
        "      run:\n"
        "        working-directory: ui\n"
        "    steps:\n"
        "      - uses: actions/checkout@0000000000000000000000000000000000000000\n"
        "      - uses: actions/setup-node@0000000000000000000000000000000000000000\n"
        "      - run: npm ci\n"
        "      - name: Read Playwright version\n"
        "        run: |\n"
        '          version=$(node -e "console.log(1)")\n'
        "      - name: Install Playwright Chromium\n"
        "        run: npx playwright install --with-deps chromium\n"
        "      - name: Run Playwright E2E suite\n"
        "        run: npm run test:e2e\n"
        "  ui:\n"
        "    needs: [detect, ui-checks, ui-unit, ui-e2e]\n"
        "    runs-on: ubuntu-latest\n"
        "    steps:\n"
        "      - run: echo ok\n"
        "  docs:\n"
        "    runs-on: ubuntu-latest\n"
        "    steps:\n"
        "      - run: python3 .github/scripts/check_doc_sync.py\n",
    )
    _write(
        root,
        "docs/ci.md",
        "# CI\n\n"
        "## Pre-PR verification commands\n\n"
        "### UI (`ui-checks`, `ui-unit`, `ui-e2e`, and `ui` jobs)\n\n"
        "```bash\n"
        "cd ui\n"
        "npm ci\n"
        "npm run gen:api:check\n"
        "npm run lint\n"
        "npm run check:unused\n"
        "npm run typecheck\n"
        "npm test\n"
        "npm run build\n"
        "npx playwright install --with-deps chromium\n"
        "npm run test:e2e\n"
        "```\n",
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
        self.assertIn("32 migration(s)", proc.stdout)
        self.assertIn("63 workspace benchmark(s)", proc.stdout)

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
            self.assertIn("2 key realtime event(s)", proc.stdout)
            self.assertIn("4 PQC-challenged endpoint(s)", proc.stdout)
            self.assertIn("4 probe secret purpose(s)", proc.stdout)
            self.assertIn("1 webhook secret purpose(s)", proc.stdout)
            self.assertIn("20 tracked server route(s)", proc.stdout)
            self.assertIn("1 deploy toolchain pin(s)", proc.stdout)
            self.assertIn("3 server flag(s)", proc.stdout)
            self.assertIn("3 worker flag(s)", proc.stdout)
            self.assertIn("3 UI proxy CORS doc(s)", proc.stdout)
            self.assertIn("8 UI CI command(s)", proc.stdout)
            self.assertIn("2 migration(s)", proc.stdout)
            self.assertIn("2 workspace benchmark(s)", proc.stdout)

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

    def test_mismatched_cli_flag_counts_in_deploy_readme_fail(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            _write(
                root,
                "deploy/README.md",
                "> - **Active CLI flags:**\n"
                ">   - `unbak-server` (2 flags in `crates/unbak-server/src/main.rs`): `--bind`, `--cors-origin`.\n"
                ">   - `unbak-worker` (4 flags in `crates/unbak-worker/src/main.rs`): `--server-url`, `--memory-limit-bytes`, `--poll-interval-ms`.\n",
            )
            _, _, errors = check_doc_sync.check_cli_flags(root)
            self.assertTrue(
                any(
                    "deploy/README.md:2" in err
                    and "unbak-server" in err
                    and "documented 2, expected 3" in err
                    for err in errors
                ),
                msg=f"expected unbak-server flag count error, got {errors}",
            )
            self.assertTrue(
                any(
                    "deploy/README.md:3" in err
                    and "unbak-worker" in err
                    and "documented 4, expected 3" in err
                    for err in errors
                ),
                msg=f"expected unbak-worker flag count error, got {errors}",
            )

    def test_helm_notes_mismatched_flag_counts_and_unknown_flags_fail_while_ignoring_templates(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            _write(
                root,
                "deploy/helm/unbak/templates/NOTES.txt",
                "2. Worker pool summary:\n"
                '   - Active worker flags: --server-url, --memory-limit-bytes={{ printf "%d" (int64 .Values.worker.byteBudgetBytes) }}, --poll-interval-ms={{ printf "--ignored-template-flag" }}, --bogus-active-worker-flag\n'
                "\n"
                "3. CURRENT RUNTIME LIMITS:\n"
                "   - Container images: build locally via `docker build --target unbak-server`.\n"
                "   - Control plane (unbak-server): runs in-memory.\n"
                "     Supported CLI flags (2): --bind (set to 0.0.0.0:{{ .Values.server.listenPort }}),\n"
                "     --cors-origin, --allowed-backup-dir, --phantom-server-note-flag.\n"
                "   - Worker pool (unbak-worker): runs lease loop.\n"
                "     Supported CLI flags (9): --server-url, --memory-limit-bytes, --poll-interval-ms,\n"
                "     --stale-worker-note-flag.\n",
            )
            _, _, errors = check_doc_sync.check_cli_flags(root)
            self.assertTrue(
                any(
                    "NOTES.txt:2" in err
                    and "--bogus-active-worker-flag" in err
                    and "unbak-worker" in err
                    for err in errors
                ),
                msg=f"expected --bogus-active-worker-flag error, got {errors}",
            )
            self.assertFalse(
                any("--ignored-template-flag" in err for err in errors),
                msg=f"template directive should be ignored, got {errors}",
            )
            self.assertFalse(
                any("--target" in err for err in errors),
                msg=f"docker build --target should be ignored, got {errors}",
            )
            self.assertTrue(
                any(
                    "NOTES.txt:7" in err
                    and "unbak-server" in err
                    and "documented 2, expected 3" in err
                    for err in errors
                ),
                msg=f"expected unbak-server NOTES.txt count error, got {errors}",
            )
            self.assertTrue(
                any(
                    "NOTES.txt:8" in err
                    and "--phantom-server-note-flag" in err
                    and "unbak-server" in err
                    for err in errors
                ),
                msg=f"expected --phantom-server-note-flag error, got {errors}",
            )
            self.assertTrue(
                any(
                    "NOTES.txt:10" in err
                    and "unbak-worker" in err
                    and "documented 9, expected 3" in err
                    for err in errors
                ),
                msg=f"expected unbak-worker NOTES.txt count error, got {errors}",
            )
            self.assertTrue(
                any(
                    "NOTES.txt:11" in err
                    and "--stale-worker-note-flag" in err
                    and "unbak-worker" in err
                    for err in errors
                ),
                msg=f"expected --stale-worker-note-flag error, got {errors}",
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

    def test_ui_screens_derived_from_workspace_router_and_public_auth_screens(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            # Adding a new public auth screen in App.tsx should keep authenticated count at 3.
            _write(root, "ui/src/screens/MfaEnrollScreen.tsx", "export {};\n")
            _write(
                root,
                "ui/src/App.tsx",
                "import { InviteActivationScreen } from './screens/InviteActivationScreen';\n"
                "import { LoginScreen } from './screens/LoginScreen';\n"
                "import { MfaEnrollScreen } from './screens/MfaEnrollScreen';\n"
                "import { PasswordResetScreen } from './screens/PasswordResetScreen';\n"
                "export function App() {\n"
                "  return { InviteActivationScreen, LoginScreen, MfaEnrollScreen, PasswordResetScreen };\n"
                "}\n",
            )
            count, errors = check_doc_sync.check_ui_screens(root)
            self.assertEqual(count, 3)
            self.assertEqual(errors, [])

    def test_unaccounted_and_overlapping_ui_screens_fail(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            _write(root, "ui/src/screens/OrphanScreen.tsx", "export {};\n")
            _, errors = check_doc_sync.check_ui_screens(root)
            self.assertTrue(
                any("OrphanScreen.tsx" in err and "not wired" in err for err in errors),
                msg=f"expected unaccounted screen error, got {errors}",
            )

        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            _write(
                root,
                "ui/src/App.tsx",
                "import { InviteActivationScreen } from './screens/InviteActivationScreen';\n"
                "import { LoginScreen } from './screens/LoginScreen';\n"
                "import { PasswordResetScreen } from './screens/PasswordResetScreen';\n"
                "import { SecurityAuditScreen } from './screens/SecurityAuditScreen';\n"
                "export function App() {\n"
                "  return { InviteActivationScreen, LoginScreen, PasswordResetScreen, SecurityAuditScreen };\n"
                "}\n",
            )
            _, errors = check_doc_sync.check_ui_screens(root)
            self.assertTrue(
                any("SecurityAuditScreen.tsx" in err and "both wire" in err for err in errors),
                msg=f"expected overlapping screen error, got {errors}",
            )

    def test_root_readme_stale_screen_count_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            _write(
                root,
                "README.md",
                "# unbak\n\n"
                "Keeps all 5 authenticated screens updated live.\n",
            )
            _, errors = check_doc_sync.check_ui_screens(root)
            self.assertTrue(
                any("README.md:3" in err and "all 5 authenticated screens" in err for err in errors),
                msg=f"expected README.md screen count mismatch error, got {errors}",
            )

    def test_status_snapshot_stale_screen_count_fails_while_historical_ignored(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            _write(
                root,
                "docs/plan/status.md",
                "# Status\n\n"
                "## Post-P4 Milestone (2026-12-08)\n\n"
                "> **Historical snapshot (2026-12-08):** Originally had 12 screens.\n\n"
                "## Final Verified Workspace Snapshot (`main`, 2026-12-25)\n\n"
                "| Gate | Result | Details |\n"
                "|---|---|---|\n"
                "| Governance UI (`ui/`) | **PASS** | Verified across all **5 authenticated screens** |\n",
            )
            _, errors = check_doc_sync.check_ui_screens(root)
            self.assertEqual(len(errors), 1, msg=f"expected only snapshot error, got {errors}")
            self.assertIn("docs/plan/status.md:11", errors[0])
            self.assertIn("5 authenticated screens", errors[0])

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

    def test_cargo_bin_flag_does_not_trigger_direct_bin_flag_check(self) -> None:
        doc = (
            "Runs `cargo check --locked --bin unbak --bin unbak-server --bin unbak-worker`.\n"
            "```bash\n"
            "cargo check --locked --bin unbak --bin unbak-server --bin unbak-worker\n"
            "```\n"
        )
        errors = check_doc_sync.check_cli_flags_in_doc(
            "docs/ci.md",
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
                "`POST /api/notifications/deliveries/{id}/retry`, "
                "`/api/transform-presets/{id}`, "
                "`GET /api/runs/{id}/logs/download`.\n",
            )
            count, errors = check_doc_sync.check_server_readme_routes(root)
            self.assertEqual(count, len(check_doc_sync.TRACKED_SERVER_README_ROUTES))
            for missing_route in (
                "/api/pipelines/{id}/clone",
                "/api/notifications/channels",
                "/api/policies/{id}/privacy-summary",
                "/api/transform-presets",
                "/api/runs/{id}/logs",
                "/api/worker/work/lease",
                "/api/worker/partitions/{id}/logs",
                "/api/governance/readiness",
            ):
                self.assertTrue(
                    any(
                        "crates/unbak-server/README.md" in err
                        and f"'{missing_route}'" in err
                        for err in errors
                    ),
                    msg=f"expected missing {missing_route} error, got {errors}",
                )
            self.assertTrue(
                any(
                    "crates/unbak-server/README.md" in err and "include_partitions" in err
                    for err in errors
                ),
                msg=f"expected missing include_partitions error, got {errors}",
            )

    def test_helm_values_stale_crate_comments_fail_and_plan_risks_note_is_allowed(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            _write(
                root,
                "deploy/helm/unbak/values.yaml",
                "postgres:\n"
                "  # Dedicated Postgres schema used by iceberg-rust SQL catalog (ADR 0004).\n"
                '  icebergCatalogSchema: "iceberg"\n'
                "  # Run sqlx migrations automatically on server startup.\n"
                "  runMigrationsOnStartup: false\n",
            )
            _write(
                root,
                "docs/plan/08-risks-open-questions.md",
                "# Risks\n\n"
                "| R8 | `crates/sink-iceberg` does not depend on `iceberg-rust`. |\n",
            )
            _, errors = check_doc_sync.check_banned_terms(root)
            self.assertTrue(
                any(
                    "deploy/helm/unbak/values.yaml:2" in err and "iceberg-rust" in err
                    for err in errors
                ),
                msg=f"expected iceberg-rust error in Helm values, got {errors}",
            )
            self.assertTrue(
                any(
                    "deploy/helm/unbak/values.yaml:4" in err and "sqlx" in err
                    for err in errors
                ),
                msg=f"expected sqlx error in Helm values, got {errors}",
            )
            self.assertFalse(
                any("docs/plan/08-risks-open-questions.md" in err for err in errors),
                msg=f"expected risks doc iceberg-rust note to remain allowed, got {errors}",
            )

    def test_deploy_toolchain_sync_mismatch_and_missing_fail(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            _write(
                root,
                "deploy/docker-compose.yml",
                "services:\n"
                "  unbak-build:\n"
                "    image: rust:1.100.1-bookworm\n"
                "    environment:\n"
                '      RUSTUP_TOOLCHAIN: "1.99.0"\n',
            )
            checked, errors = check_doc_sync.check_deploy_toolchain_sync(root)
            self.assertEqual(checked, 1)
            self.assertEqual(len(errors), 1, msg=f"unexpected errors: {errors}")
            self.assertIn("deploy/docker-compose.yml:5", errors[0])
            self.assertIn("1.99.0", errors[0])
            self.assertIn("1.100.0", errors[0])

            _write(
                root,
                "deploy/docker-compose.yml",
                "services:\n"
                "  unbak-build:\n"
                "    image: rust:1.100.1-bookworm\n",
            )
            checked_missing, missing_errors = check_doc_sync.check_deploy_toolchain_sync(root)
            self.assertEqual(checked_missing, 0)
            self.assertTrue(
                any("missing RUSTUP_TOOLCHAIN" in err for err in missing_errors),
                msg=f"expected missing RUSTUP_TOOLCHAIN error, got {missing_errors}",
            )

    def test_deploy_toolchain_sync_allows_different_rust_image_patch_tag(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            _write(
                root,
                "deploy/docker-compose.yml",
                "services:\n"
                "  unbak-build:\n"
                "    image: rust:1.100.2-bookworm\n"
                "    environment:\n"
                '      RUSTUP_TOOLCHAIN: "1.100.0"\n',
            )
            checked, errors = check_doc_sync.check_deploy_toolchain_sync(root)
            self.assertEqual(checked, 1)
            self.assertEqual(errors, [], msg=f"unexpected errors: {errors}")

    def test_ui_proxy_cors_docs_pass_on_valid_fixture(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            checked, errors = check_doc_sync.check_ui_proxy_cors_docs(root)
            self.assertEqual(checked, 3)
            self.assertEqual(errors, [], msg=f"unexpected errors: {errors}")

    def test_ui_proxy_cors_docs_missing_native_cors_origin_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            _write(
                root,
                "ui/README.md",
                "# UI\n\n"
                "## Scripts\n\n"
                "Against a running server:\n\n"
                "```bash\n"
                "VITE_USE_MOCKS=false VITE_API_PROXY_TARGET=http://localhost:8080 npm run dev\n"
                "```\n\n"
                "The compose `ui` profile (`deploy/docker-compose.yml`) omits `--cors-origin` (HTTP 403).\n",
            )
            _write(
                root,
                "docs/DEVELOPMENT.md",
                "### 5.4 The UI\n\n"
                "Vite proxies `/api` to `VITE_API_PROXY_TARGET`.\n\n"
                "### 5.5 Local infrastructure (Docker Compose)\n\n"
                "#### The whole stack in containers\n\n"
                "`deploy/docker-compose.yml` omits `--cors-origin` (HTTP 403).\n",
            )
            _, errors = check_doc_sync.check_ui_proxy_cors_docs(root)
            self.assertTrue(
                any("ui/README.md" in err and "--cors-origin" in err for err in errors),
                msg=f"expected ui/README.md missing --cors-origin error, got {errors}",
            )
            self.assertTrue(
                any("docs/DEVELOPMENT.md" in err and "--cors-origin" in err for err in errors),
                msg=f"expected docs/DEVELOPMENT.md missing --cors-origin error, got {errors}",
            )

    def test_ui_proxy_cors_docs_missing_compose_caveat_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            _write(
                root,
                "deploy/README.md",
                "# Deploy\n\n"
                "## 1. Local Development Stack (Docker Compose)\n\n"
                "5. `ui` proxies `/api` to `http://unbak-server:8080`.\n",
            )
            _write(
                root,
                "docs/DEVELOPMENT.md",
                "### 5.4 The UI\n\n"
                "Pass `--cors-origin http://localhost:5173`.\n\n"
                "### 5.5 Local infrastructure (Docker Compose)\n\n"
                "#### The whole stack in containers\n\n"
                "The UI is on http://localhost:5173.\n",
            )
            _write(
                root,
                "ui/README.md",
                "# UI\n\n"
                "## Scripts\n\n"
                "Pass `--cors-origin http://localhost:5173` for native runs.\n\n"
                "The compose `ui` profile (`deploy/docker-compose.yml`) sets both variables.\n",
            )
            _, errors = check_doc_sync.check_ui_proxy_cors_docs(root)
            for doc in ("deploy/README.md", "docs/DEVELOPMENT.md", "ui/README.md"):
                self.assertTrue(
                    any(doc in err and "--cors-origin" in err for err in errors),
                    msg=f"expected {doc} missing --cors-origin Compose error, got {errors}",
                )
                self.assertTrue(
                    any(doc in err and "403" in err for err in errors),
                    msg=f"expected {doc} missing 403 Compose caveat error, got {errors}",
                )

    def test_ui_proxy_cors_docs_stale_403_fails_when_compose_adds_cors_origin(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            _write(
                root,
                "deploy/docker-compose.yml",
                "services:\n"
                "  unbak-server:\n"
                "    command:\n"
                "      - /cargo-target/debug/unbak-server\n"
                "      - --bind\n"
                "      - 0.0.0.0:8080\n"
                "      - --cors-origin\n"
                "      - http://localhost:5173\n"
                "  ui:\n"
                "    environment:\n"
                '      VITE_USE_MOCKS: "false"\n'
                "      VITE_API_PROXY_TARGET: http://unbak-server:8080\n",
            )
            _, errors = check_doc_sync.check_ui_proxy_cors_docs(root)
            for doc in ("deploy/README.md", "docs/DEVELOPMENT.md", "ui/README.md"):
                self.assertTrue(
                    any(doc in err and "403" in err for err in errors),
                    msg=f"expected stale 403 error for {doc}, got {errors}",
                )

    def test_ui_proxy_cors_docs_passes_when_compose_adds_cors_origin_and_docs_updated(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            _write(
                root,
                "deploy/docker-compose.yml",
                "services:\n"
                "  unbak-server:\n"
                "    command:\n"
                "      - /cargo-target/debug/unbak-server\n"
                "      - --cors-origin\n"
                "      - http://localhost:5173\n"
                "  ui:\n"
                "    environment:\n"
                '      VITE_USE_MOCKS: "false"\n'
                "      VITE_API_PROXY_TARGET: http://unbak-server:8080\n",
            )
            _write(
                root,
                "deploy/README.md",
                "# Deploy\n\n"
                "## 1. Local Development Stack (Docker Compose)\n\n"
                "`deploy/docker-compose.yml` passes `--cors-origin http://localhost:5173`.\n",
            )
            _write(
                root,
                "docs/DEVELOPMENT.md",
                "### 5.4 The UI\n\n"
                "Pass `--cors-origin http://localhost:5173`.\n\n"
                "### 5.5 Local infrastructure (Docker Compose)\n\n"
                "#### The whole stack in containers\n\n"
                "`deploy/docker-compose.yml` passes `--cors-origin http://localhost:5173`.\n",
            )
            _write(
                root,
                "ui/README.md",
                "# UI\n\n"
                "## Scripts\n\n"
                "Pass `--cors-origin http://localhost:5173` for native runs (else HTTP 403).\n\n"
                "The compose `ui` profile (`deploy/docker-compose.yml`) passes `--cors-origin`.\n",
            )
            _, errors = check_doc_sync.check_ui_proxy_cors_docs(root)
            self.assertEqual(errors, [], msg=f"unexpected errors: {errors}")

    def test_ui_proxy_cors_docs_ignores_commented_out_compose_flag(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            _write(
                root,
                "deploy/docker-compose.yml",
                "services:\n"
                "  unbak-server:\n"
                "    command:\n"
                "      - /cargo-target/debug/unbak-server\n"
                "      # - --cors-origin\n"
                "      # - http://localhost:5173\n"
                "  ui:\n"
                "    environment:\n"
                '      VITE_USE_MOCKS: "false"\n'
                "      VITE_API_PROXY_TARGET: http://unbak-server:8080\n",
            )
            _, errors = check_doc_sync.check_ui_proxy_cors_docs(root)
            self.assertEqual(errors, [], msg=f"unexpected errors: {errors}")

    def test_missing_key_and_credential_key_routes_in_server_readme_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            _write(
                root,
                "crates/unbak-server/README.md",
                "# unbak-server\n\n"
                "Routes: `POST /api/pipelines/bulk-schedule`, `POST /api/pipelines/{id}/clone`, "
                "`GET /api/runs` (`include_partitions=false`), `POST /api/runs/{id}/retry-failed`, "
                "`/api/notifications/channels`, `/api/notifications/channels/{id}`, "
                "`POST /api/notifications/channels/{id}/test`, `GET /api/notifications/deliveries`, "
                "`POST /api/notifications/deliveries/{id}/retry`.\n",
            )
            count, errors = check_doc_sync.check_server_readme_routes(root)
            self.assertEqual(count, len(check_doc_sync.TRACKED_SERVER_README_ROUTES))
            self.assertTrue(
                any(
                    "crates/unbak-server/README.md" in err and "'/api/keys/{id}'" in err
                    for err in errors
                ),
                msg=f"expected missing /api/keys/{{id}} error, got {errors}",
            )
            self.assertTrue(
                any(
                    "crates/unbak-server/README.md" in err
                    and "'/api/connections/credential-keys'" in err
                    for err in errors
                ),
                msg=f"expected missing /api/connections/credential-keys error, got {errors}",
            )

    def test_missing_post_job_routes_in_server_readme_fails(self) -> None:
        for omitted_route in (
            "/api/runs/{id}/post-job",
            "/api/runs/{id}/post-job/results",
        ):
            with self.subTest(omitted_route=omitted_route):
                with tempfile.TemporaryDirectory() as tmpdir:
                    root = Path(tmpdir)
                    _create_valid_fixture(root)
                    readme_path = root / "crates" / "unbak-server" / "README.md"
                    original = readme_path.read_text(encoding="utf-8")
                    updated = original.replace(f"`POST {omitted_route}`", "`POST /api/removed`")
                    self.assertNotEqual(original, updated)
                    readme_path.write_text(updated, encoding="utf-8")

                    count, errors = check_doc_sync.check_server_readme_routes(root)
                    self.assertEqual(count, len(check_doc_sync.TRACKED_SERVER_README_ROUTES))
                    self.assertTrue(
                        any(
                            "crates/unbak-server/README.md" in err
                            and f"'{omitted_route}'" in err
                            for err in errors
                        ),
                        msg=f"expected missing {omitted_route} error, got {errors}",
                    )

    def test_pqc_endpoint_count_and_aad_prefix_drift_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            count, ok_errors = check_doc_sync.check_pqc_endpoints(root)
            self.assertEqual(count, 4)
            self.assertEqual(ok_errors, [], msg=f"unexpected errors on valid fixture: {ok_errors}")

            _write(
                root,
                "docs/adr/0012-rbac-permissions-and-pqc.md",
                "# ADR 0012\n\n"
                "## Decision\n\n"
                "- AAD binds across all three endpoints:\n"
                "  - `auth.login:<username>:<challenge>`\n"
                "  - `auth.change-password.current:<user_id>:<challenge>` & `auth.change-password.new:<user_id>:<challenge>`\n"
                "  - `keys.create:<name>:<purpose>:<challenge>`\n",
            )
            _write(
                root,
                "crates/unbak-server/README.md",
                "# unbak-server\n\n"
                "PQC AADs: `auth.login:<username>:<challenge>`, "
                "`auth.change-password.current:<user_id>:<challenge>`, "
                "`auth.change-password.new:<user_id>:<challenge>`, "
                "`keys.create:<name>:<purpose>:<challenge>`.\n",
            )
            _write(
                root,
                "ui/README.md",
                "# UI\n\n"
                "Uses AADs `auth.login:${username}:${challenge}`, "
                "`auth.change-password.current:${userId}:${challenge}`, "
                "`auth.change-password.new:${userId}:${challenge}`, "
                "`keys.create:${name}:${purpose}:${challenge}`.\n",
            )
            _write(
                root,
                "docs/plan/status.md",
                "# Status\n\n"
                "## Final Verified Workspace Snapshot (`main`, 2026-12-21)\n\n"
                "| Gate | Result | Details |\n"
                "|---|---|---|\n"
                "| PQC | **VERIFIED** | **3** PQC-challenged endpoints |\n",
            )
            _, errors = check_doc_sync.check_pqc_endpoints(root)
            self.assertTrue(
                any(
                    "docs/adr/0012-rbac-permissions-and-pqc.md:5" in err
                    and "three endpoints" in err
                    for err in errors
                ),
                msg=f"expected ADR 0012 stale PQC endpoint count error, got {errors}",
            )
            self.assertTrue(
                any(
                    "docs/plan/status.md:7" in err and "PQC-challenged endpoints" in err
                    for err in errors
                ),
                msg=f"expected status.md stale PQC endpoint count error, got {errors}",
            )
            for rel_path in (
                "docs/adr/0012-rbac-permissions-and-pqc.md",
                "crates/unbak-server/README.md",
                "ui/README.md",
            ):
                self.assertTrue(
                    any(rel_path in err and "keys.update:" in err for err in errors),
                    msg=f"expected missing keys.update: AAD prefix error for {rel_path}, got {errors}",
                )

    def test_missing_webhook_secret_purpose_in_adr_0012_and_server_readme_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            count, ok_errors = check_doc_sync.check_webhook_secret_purposes(root)
            self.assertEqual(count, 1)
            self.assertEqual(ok_errors, [], msg=f"unexpected errors on valid fixture: {ok_errors}")

            _write(
                root,
                "docs/adr/0012-rbac-permissions-and-pqc.md",
                "# ADR 0012\n\n## Decision\n\nNo webhook purpose listed.\n",
            )
            _write(
                root,
                "crates/unbak-server/README.md",
                "# unbak-server\n\nNo webhook purpose listed.\n",
            )
            _, errors = check_doc_sync.check_webhook_secret_purposes(root)
            for rel_path in (
                "docs/adr/0012-rbac-permissions-and-pqc.md",
                "crates/unbak-server/README.md",
            ):
                self.assertTrue(
                    any(rel_path in err and "webhook_signing" in err for err in errors),
                    msg=f"expected missing webhook_signing error for {rel_path}, got {errors}",
                )

    def test_missing_key_realtime_event_in_adr_0013_and_server_readme_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            count, ok_errors = check_doc_sync.check_key_realtime_events(root)
            self.assertEqual(count, 2)
            self.assertEqual(ok_errors, [], msg=f"unexpected errors on valid fixture: {ok_errors}")

            _write(
                root,
                "docs/adr/0013-realtime-websockets-sharedworker.md",
                "# ADR 0013\n\n"
                "## Decision\n\n"
                "- `key_created`: only holders of `keys:read`.\n\n"
                "## Implementation Updates (2026-12-22)\n\n"
                "- Historical mention of `key_updated` in addendum only.\n",
            )
            _write(
                root,
                "crates/unbak-server/README.md",
                "# unbak-server\n\nKey events: `key_created`.\n",
            )
            _, errors = check_doc_sync.check_key_realtime_events(root)
            for rel_path in (
                "docs/adr/0013-realtime-websockets-sharedworker.md",
                "crates/unbak-server/README.md",
            ):
                self.assertTrue(
                    any(rel_path in err and "key_updated" in err for err in errors),
                    msg=f"expected missing key_updated error for {rel_path}, got {errors}",
                )

    def test_ui_ci_commands_valid_fixture_ignores_non_npm_and_echo_strings(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            count, errors = check_doc_sync.check_ui_ci_commands(root)
            self.assertEqual(count, 8)
            self.assertEqual(errors, [], msg=f"unexpected errors: {errors}")

    def test_ui_ci_commands_missing_in_docs_ci_md_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            ci_doc = root / "docs" / "ci.md"
            ci_doc.write_text(
                ci_doc.read_text(encoding="utf-8").replace("npm run check:unused\n", ""),
                encoding="utf-8",
            )
            _, errors = check_doc_sync.check_ui_ci_commands(root)
            self.assertEqual(len(errors), 1)
            self.assertIn("docs/ci.md", errors[0])
            self.assertIn("npm run check:unused", errors[0])

    def test_ui_ci_commands_missing_in_ui_readme_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            ui_readme = root / "ui" / "README.md"
            ui_readme.write_text(
                ui_readme.read_text(encoding="utf-8").replace("npm run check:unused\n", ""),
                encoding="utf-8",
            )
            _, errors = check_doc_sync.check_ui_ci_commands(root)
            self.assertEqual(len(errors), 1)
            self.assertIn("ui/README.md", errors[0])
            self.assertIn("npm run check:unused", errors[0])

    def test_ui_ci_commands_missing_script_in_package_json_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            pkg = root / "ui" / "package.json"
            pkg.write_text(
                pkg.read_text(encoding="utf-8").replace('    "check:unused": "knip",\n', ""),
                encoding="utf-8",
            )
            _, errors = check_doc_sync.check_ui_ci_commands(root)
            self.assertEqual(len(errors), 1)
            self.assertIn("ui/package.json", errors[0])
            self.assertIn("check:unused", errors[0])

    def test_ui_ci_commands_missing_e2e_in_docs_ci_md_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            ci_doc = root / "docs" / "ci.md"
            ci_doc.write_text(
                ci_doc.read_text(encoding="utf-8").replace("npm run test:e2e\n", ""),
                encoding="utf-8",
            )
            _, errors = check_doc_sync.check_ui_ci_commands(root)
            self.assertEqual(len(errors), 1)
            self.assertIn("docs/ci.md", errors[0])
            self.assertIn("npm run test:e2e", errors[0])

    def test_ui_ci_commands_zero_commands_fails_closed(self) -> None:
        for empty_job in ("ui-checks", "ui-unit", "ui-e2e"):
            with self.subTest(empty_job=empty_job), tempfile.TemporaryDirectory() as tmpdir:
                root = Path(tmpdir)
                _create_valid_fixture(root)
                checks_step = (
                    "      - run: npx playwright install --with-deps chromium\n"
                    if empty_job == "ui-checks"
                    else "      - run: npm ci\n      - run: npm run lint\n"
                )
                unit_step = (
                    "      - run: echo noop\n"
                    if empty_job == "ui-unit"
                    else "      - run: npm ci\n      - run: npm test\n"
                )
                e2e_step = (
                    "      - run: npx playwright install --with-deps chromium\n"
                    if empty_job == "ui-e2e"
                    else "      - run: npm ci\n      - run: npm run test:e2e\n"
                )
                _write(
                    root,
                    ".github/workflows/ci.yml",
                    "name: CI\n"
                    "jobs:\n"
                    "  ui-checks:\n"
                    "    runs-on: ubuntu-latest\n"
                    "    steps:\n"
                    "      - uses: actions/checkout@0000000000000000000000000000000000000000\n"
                    f"{checks_step}"
                    "  ui-unit:\n"
                    "    runs-on: ubuntu-latest\n"
                    "    steps:\n"
                    "      - uses: actions/checkout@0000000000000000000000000000000000000000\n"
                    f"{unit_step}"
                    "  ui-e2e:\n"
                    "    runs-on: ubuntu-latest\n"
                    "    steps:\n"
                    "      - uses: actions/checkout@0000000000000000000000000000000000000000\n"
                    f"{e2e_step}",
                )
                count, errors = check_doc_sync.check_ui_ci_commands(root)
                self.assertEqual(count, 0)
                self.assertEqual(len(errors), 1)
                self.assertIn("zero npm commands", errors[0])
                self.assertIn(f"jobs.{empty_job}", errors[0])

    def test_ui_ci_commands_missing_ui_job_fails_closed(self) -> None:
        all_jobs = (
            ("ui-checks", "npm run lint"),
            ("ui-unit", "npm test"),
            ("ui-e2e", "npm run test:e2e"),
        )
        for missing_job, _ in all_jobs:
            with self.subTest(missing_job=missing_job), tempfile.TemporaryDirectory() as tmpdir:
                root = Path(tmpdir)
                _create_valid_fixture(root)
                present_blocks = "".join(
                    f"  {job_name}:\n"
                    "    runs-on: ubuntu-latest\n"
                    "    steps:\n"
                    f"      - run: {cmd}\n"
                    for job_name, cmd in all_jobs
                    if job_name != missing_job
                )
                _write(
                    root,
                    ".github/workflows/ci.yml",
                    "name: CI\n"
                    "jobs:\n"
                    f"{present_blocks}"
                    "  docs:\n"
                    "    runs-on: ubuntu-latest\n"
                    "    steps:\n"
                    "      - run: python3 .github/scripts/check_doc_sync.py\n",
                )
                count, errors = check_doc_sync.check_ui_ci_commands(root)
                self.assertEqual(count, 0)
                self.assertEqual(len(errors), 1)
                self.assertIn(f"jobs.{missing_job}", errors[0])

    def test_migrations_repo_passes(self) -> None:
        count, errors = check_doc_sync.check_migrations(REPO_ROOT)
        self.assertEqual(errors, [])
        self.assertEqual(count, 32)

    def test_migrations_unpaired_up_or_down_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            (root / "migrations" / "0002_rbac_permissions_pqc.down.sql").unlink()
            _write(root, "migrations/0099_orphan.down.sql", "-- orphan down\n")
            count, errors = check_doc_sync.check_migrations(root)
            self.assertEqual(count, 2)
            self.assertTrue(
                any("0002_rbac_permissions_pqc.down.sql" in e for e in errors),
                msg=f"unexpected errors: {errors}",
            )
            self.assertTrue(
                any("0099_orphan.up.sql" in e for e in errors),
                msg=f"unexpected errors: {errors}",
            )

    def test_migrations_missing_stem_in_readme_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            _write(
                root,
                "README.md",
                "# unbak\n\n"
                "## Repository Layout\n\n"
                "| Path | Purpose |\n"
                "|---|---|\n"
                "| [migrations/](migrations/0001_initial_schema.up.sql) | Reversible Postgres schema (`0001_initial_schema`: core metadata) |\n",
            )
            count, errors = check_doc_sync.check_migrations(root)
            self.assertEqual(count, 2)
            self.assertEqual(len(errors), 1)
            self.assertIn("README.md", errors[0])
            self.assertIn("0002_rbac_permissions_pqc", errors[0])

    def test_migrations_missing_stem_in_development_md_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            _write(
                root,
                "docs/DEVELOPMENT.md",
                "## 3. Repository tour\n\n"
                "| Path | What it is |\n"
                "|---|---|\n"
                "| `migrations/` | Reversible Postgres schema (`0001_initial_schema` core governance) |\n",
            )
            count, errors = check_doc_sync.check_migrations(root)
            self.assertEqual(count, 2)
            self.assertEqual(len(errors), 1)
            self.assertIn("docs/DEVELOPMENT.md", errors[0])
            self.assertIn("0002_rbac_permissions_pqc", errors[0])

    def test_migrations_stale_count_range_and_stem_in_adr_0003_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            _write(
                root,
                "docs/adr/0003-control-plane-axum-postgres.md",
                "# ADR 0003\n\n"
                "## Implementation status\n"
                "All 1 reversible PostgreSQL migration pairs\n"
                "(`0001`–`0001`, from `0001_initial_schema` through `0001_initial_schema` in `migrations/`) are embedded.\n",
            )
            count, errors = check_doc_sync.check_migrations(root)
            self.assertEqual(count, 2)
            self.assertEqual(len(errors), 3, msg=f"unexpected errors: {errors}")
            self.assertTrue(
                any("1 reversible PostgreSQL migration pairs" in e for e in errors),
                msg=f"unexpected errors: {errors}",
            )
            self.assertTrue(
                any("`0001`–`0001`" in e for e in errors),
                msg=f"unexpected errors: {errors}",
            )
            self.assertTrue(
                any("0002_rbac_permissions_pqc" in e for e in errors),
                msg=f"unexpected errors: {errors}",
            )

    def test_migrations_stale_range_and_missing_stem_in_status_md_fails_while_historical_note_is_ignored(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            # Valid fixture already includes a dated historical row mentioning 1 migration;
            # confirm it passes cleanly before mutating the snapshot row.
            _, valid_errors = check_doc_sync.check_migrations(root)
            self.assertEqual(valid_errors, [])

            _write(
                root,
                "docs/plan/status.md",
                "# Status\n\n"
                "## Final Verified Workspace Snapshot (`main`, 2026-12-21)\n\n"
                "| Gate | Result | Details |\n"
                "|---|---|---|\n"
                "| Metadata DB migrations, RBAC & key security | **VERIFIED** | Embedded reversible migrations `0001`–`0001` (`0001_initial_schema` in `crates/unbak-server/src/sql.rs`) |\n"
                "| Local dev stack image bump (2026-12-21, after #210) | **PASS** | All 1 `migrations/*.up.sql` init scripts apply cleanly on a fresh volume. |\n",
            )
            count, errors = check_doc_sync.check_migrations(root)
            self.assertEqual(count, 2)
            self.assertEqual(len(errors), 2, msg=f"unexpected errors: {errors}")
            self.assertTrue(
                any("docs/plan/status.md" in e and "`0001`–`0001`" in e for e in errors),
                msg=f"unexpected errors: {errors}",
            )
            self.assertTrue(
                any(
                    "docs/plan/status.md" in e and "0002_rbac_permissions_pqc" in e
                    for e in errors
                ),
                msg=f"unexpected errors: {errors}",
            )

    def test_workspace_benchmarks_missing_target_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            _write(
                root,
                "crates/unbak-worker/Cargo.toml",
                "[package]\n"
                'name = "unbak-worker"\n'
                'version = "0.1.0"\n\n'
                "[[bench]]\n"
                'name = "deid_pipeline_overlap"\n'
                "harness = false\n\n"
                "[[bench]]\n"
                'name = "subset_hot_path"\n'
                "harness = false\n",
            )
            count, errors = check_doc_sync.check_workspace_benchmarks(root)
            self.assertEqual(count, 3)
            self.assertEqual(len(errors), 1, msg=f"unexpected errors: {errors}")
            self.assertIn("docs/DEVELOPMENT.md", errors[0])
            self.assertIn("cargo bench -p unbak-worker --bench subset_hot_path", errors[0])

    def test_workspace_benchmarks_stale_documented_target_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            _write(
                root,
                "docs/DEVELOPMENT.md",
                "### 6.5 Benchmarks (optional)\n\n"
                "```bash\n"
                "cargo bench -p unbak-server --bench list_runs_latency\n"
                "cargo bench -p unbak-worker --bench deid_pipeline_overlap\n"
                "cargo bench -p unbak-worker --bench removed_bench\n"
                "```\n",
            )
            count, errors = check_doc_sync.check_workspace_benchmarks(root)
            self.assertEqual(count, 2)
            self.assertEqual(len(errors), 1, msg=f"unexpected errors: {errors}")
            self.assertIn("docs/DEVELOPMENT.md:6", errors[0])
            self.assertIn("cargo bench -p unbak-worker --bench removed_bench", errors[0])

    def test_workspace_benchmarks_ignores_non_workspace_and_other_sections(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _create_valid_fixture(root)
            # Non-workspace fuzz/Cargo.toml [[bench]] is ignored, and cargo bench examples
            # outside section 6.5 neither satisfy missing targets nor report stale targets.
            _write(
                root,
                "docs/DEVELOPMENT.md",
                "### 6.4 Fuzzing (optional)\n\n"
                "```bash\n"
                "cargo bench -p unbak-worker --bench deid_pipeline_overlap\n"
                "cargo bench -p unbak-server --bench unrelated_example\n"
                "```\n\n"
                "### 6.5 Benchmarks (optional)\n\n"
                "```bash\n"
                "cargo bench -p unbak-server --bench list_runs_latency\n"
                "```\n",
            )
            count, errors = check_doc_sync.check_workspace_benchmarks(root)
            self.assertEqual(count, 2)
            self.assertEqual(len(errors), 1, msg=f"unexpected errors: {errors}")
            self.assertIn("cargo bench -p unbak-worker --bench deid_pipeline_overlap", errors[0])
            self.assertFalse(any("fuzz_only_bench" in e for e in errors))
            self.assertFalse(any("unrelated_example" in e for e in errors))


class PreCommitHookParityTest(unittest.TestCase):
    """Verify .githooks/pre-commit runs check_doc_sync.py for every input check_doc_sync.py inspects."""

    @staticmethod
    def _init_temp_repo(root: Path) -> tuple[Path, Path, dict[str, str]]:
        git_base = [
            "git",
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "-c",
            "commit.gpgsign=false",
            "-c",
            "core.hooksPath=/dev/null",
        ]
        subprocess.run([*git_base, "init", "-q"], cwd=root, check=True)
        _write(root, "docs/deck/unbak-plan.html", "<html>initial</html>\n")
        subprocess.run([*git_base, "add", "docs/deck/unbak-plan.html"], cwd=root, check=True)
        subprocess.run(
            [*git_base, "commit", "-q", "-m", "initial"],
            cwd=root,
            check=True,
        )
        (root / "ui" / "node_modules").mkdir(parents=True, exist_ok=True)

        stub_bin = root / ".stub-bin"
        stub_bin.mkdir(parents=True, exist_ok=True)
        log_path = root / ".stub-invocations.log"

        for tool in ("cargo", "npm", "python3", "lychee"):
            stub = stub_bin / tool
            stub.write_text(
                "#!/usr/bin/env sh\n"
                f'printf "%s %s\\n" "{tool}" "$*" >> "{log_path}"\n'
                "exit 0\n",
                encoding="utf-8",
            )
            stub.chmod(stub.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)

        env = os.environ.copy()
        env["PATH"] = f"{stub_bin}{os.pathsep}{env.get('PATH', '')}"
        return root, log_path, env

    def _run_hook_for_staged_path(
        self, repo_root: Path, log_path: Path, env: dict[str, str], rel_path: str
    ) -> tuple[subprocess.CompletedProcess[str], list[str]]:
        log_path.write_text("", encoding="utf-8")
        _write(repo_root, rel_path, "test content\n")
        subprocess.run(["git", "add", "--", rel_path], cwd=repo_root, check=True)
        try:
            proc = subprocess.run(
                ["bash", str(PRE_COMMIT_HOOK)],
                cwd=repo_root,
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            invocations = [
                line for line in log_path.read_text(encoding="utf-8").splitlines() if line
            ]
            return proc, invocations
        finally:
            subprocess.run(["git", "reset", "-q", "HEAD", "--", rel_path], cwd=repo_root, check=True)
            target = repo_root / rel_path
            if target.exists():
                target.unlink()

    def test_pre_commit_triggers_check_doc_sync_for_all_watched_inputs(self) -> None:
        watched_paths = (
            "crates/unbak-core/src/classification.rs",
            "crates/unbak-server/src/api.rs",
            "crates/unbak-server/src/main.rs",
            "crates/unbak-server/src/models.rs",
            "crates/unbak-server/src/events.rs",
            "crates/unbak-server/src/store.rs",
            "crates/unbak-server/src/store_memory.rs",
            "crates/unbak-worker/src/main.rs",
            "Cargo.toml",
            "crates/unbak-server/Cargo.toml",
            "crates/unbak-worker/Cargo.toml",
            "docs/deck/source/slides/screens.html",
            "docs/deck/source/slides/deid.html",
            "ui/src/App.tsx",
            "ui/src/AuthenticatedWorkspace.tsx",
            "ui/src/screens/SecurityAuditScreen.tsx",
            "ui/vite.config.ts",
            ".github/CODEOWNERS",
            ".github/scripts/check_doc_sync.py",
            ".github/scripts/clap_flags.py",
            ".github/workflows/ci.yml",
            "ui/package.json",
            "deploy/docker-compose.yml",
            "deploy/helm/unbak/values.yaml",
            "deploy/helm/unbak/templates/NOTES.txt",
            "migrations/0024_test.up.sql",
            "migrations/0024_test.down.sql",
            "rust-toolchain.toml",
            "docs/api/openapi.json",
            "docs/DEVELOPMENT.md",
            "ui/README.md",
            "docs/plan/03-governance-deid.md",
        )
        unwatched_paths = (
            "crates/unbak-core/src/lib.rs",
            "docs/deck/source/style.css",
            "ui/src/main.tsx",
        )

        with tempfile.TemporaryDirectory() as tmpdir:
            repo_root, log_path, env = self._init_temp_repo(Path(tmpdir))

            for rel_path in watched_paths:
                with self.subTest(watched=rel_path):
                    proc, invocations = self._run_hook_for_staged_path(
                        repo_root, log_path, env, rel_path
                    )
                    self.assertEqual(
                        proc.returncode,
                        0,
                        msg=f"hook failed for {rel_path}: stdout={proc.stdout!r} stderr={proc.stderr!r}",
                    )
                    self.assertIn(
                        "python3 .github/scripts/check_doc_sync.py",
                        invocations,
                        msg=f"expected check_doc_sync.py for {rel_path}, got {invocations}",
                    )
                    if rel_path.startswith("docs/deck/source/slides/"):
                        self.assertIn(
                            "python3 docs/deck/build.py",
                            invocations,
                            msg=f"expected docs/deck/build.py for {rel_path}, got {invocations}",
                        )
                        self.assertLess(
                            invocations.index("python3 docs/deck/build.py"),
                            invocations.index("python3 .github/scripts/check_doc_sync.py"),
                            msg=f"expected deck freshness check before doc-sync for {rel_path}: {invocations}",
                        )

            for rel_path in unwatched_paths:
                with self.subTest(unwatched=rel_path):
                    proc, invocations = self._run_hook_for_staged_path(
                        repo_root, log_path, env, rel_path
                    )
                    self.assertEqual(
                        proc.returncode,
                        0,
                        msg=f"hook failed for {rel_path}: stdout={proc.stdout!r} stderr={proc.stderr!r}",
                    )
                    self.assertNotIn(
                        "python3 .github/scripts/check_doc_sync.py",
                        invocations,
                        msg=f"did not expect check_doc_sync.py for {rel_path}, got {invocations}",
                    )

    def test_pre_commit_covers_every_input_discovered_by_check_repo(self) -> None:
        read_paths: set[str] = set()
        glob_representatives: dict[tuple[str, str], str] = {}
        glob_matched_paths: set[str] = set()
        iterdir_representatives: dict[str, str] = {}

        orig_read_text = Path.read_text
        orig_glob = Path.glob
        orig_iterdir = Path.iterdir

        def _rel_posix(path_obj: Path) -> str | None:
            try:
                return path_obj.resolve().relative_to(REPO_ROOT).as_posix()
            except ValueError:
                return None

        def traced_read_text(path_obj: Path, *args: object, **kwargs: object) -> str:
            rel = _rel_posix(path_obj)
            if rel is not None:
                read_paths.add(rel)
            return orig_read_text(path_obj, *args, **kwargs)

        def traced_glob(path_obj: Path, pattern: str, *args: object, **kwargs: object):
            matches = list(orig_glob(path_obj, pattern, *args, **kwargs))
            rel_dir = _rel_posix(path_obj)
            if rel_dir is not None:
                file_matches = sorted(p for p in matches if p.is_file())
                if file_matches:
                    rel_files = [
                        rel for p in file_matches if (rel := _rel_posix(p)) is not None
                    ]
                    if rel_files:
                        glob_representatives.setdefault((rel_dir, pattern), rel_files[0])
                        glob_matched_paths.update(rel_files)
                elif not matches:
                    synthesized = _rel_posix(path_obj / pattern.replace("*", "sample"))
                    if synthesized is not None:
                        glob_representatives.setdefault((rel_dir, pattern), synthesized)
            return iter(matches)

        def traced_iterdir(path_obj: Path, *args: object, **kwargs: object):
            entries = list(orig_iterdir(path_obj, *args, **kwargs))
            rel_dir = _rel_posix(path_obj)
            if rel_dir is not None:
                file_entries = sorted(p for p in entries if p.is_file())
                if file_entries:
                    rel_file = _rel_posix(file_entries[0])
                    if rel_file is not None:
                        iterdir_representatives.setdefault(rel_dir, rel_file)
            return iter(entries)

        with (
            patch.object(Path, "read_text", traced_read_text),
            patch.object(Path, "glob", traced_glob),
            patch.object(Path, "iterdir", traced_iterdir),
        ):
            _, errors = check_doc_sync.check_repo(REPO_ROOT)

        self.assertEqual(errors, [], msg=f"check_repo failed on repo root: {errors}")

        discovered_paths = (
            set(glob_representatives.values())
            | set(iterdir_representatives.values())
            | (read_paths - glob_matched_paths)
        )
        self.assertIn("crates/unbak-server/src/store_memory.rs", discovered_paths)
        self.assertTrue(
            any(p.startswith("migrations/") and p.endswith(".up.sql") for p in discovered_paths),
            msg=f"expected a migrations/*.up.sql input in {sorted(discovered_paths)}",
        )
        self.assertTrue(
            any(p.startswith("migrations/") and p.endswith(".down.sql") for p in discovered_paths),
            msg=f"expected a migrations/*.down.sql input in {sorted(discovered_paths)}",
        )

        with tempfile.TemporaryDirectory() as tmpdir:
            repo_root, log_path, env = self._init_temp_repo(Path(tmpdir))

            for rel_path in sorted(discovered_paths):
                with self.subTest(discovered=rel_path):
                    proc, invocations = self._run_hook_for_staged_path(
                        repo_root, log_path, env, rel_path
                    )
                    self.assertEqual(
                        proc.returncode,
                        0,
                        msg=f"hook failed for {rel_path}: stdout={proc.stdout!r} stderr={proc.stderr!r}",
                    )
                    self.assertIn(
                        "python3 .github/scripts/check_doc_sync.py",
                        invocations,
                        msg=(
                            f"check_doc_sync.py inspects {rel_path}, but .githooks/pre-commit "
                            f"did not invoke check_doc_sync.py (got {invocations})"
                        ),
                    )

    def test_pre_commit_stale_deck_output_fails_cleanly_before_doc_sync(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            repo_root, log_path, env = self._init_temp_repo(Path(tmpdir))
            _write(repo_root, "docs/deck/unbak-plan.html", "<html>stale</html>\n")
            proc, invocations = self._run_hook_for_staged_path(
                repo_root, log_path, env, "docs/deck/source/slides/screens.html"
            )
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("docs/deck/unbak-plan.html is stale or unstaged", proc.stderr)
            self.assertIn("python3 docs/deck/build.py", invocations)
            self.assertNotIn("python3 .github/scripts/check_doc_sync.py", invocations)

    def test_pre_commit_rustfmt_toml_checks_workspace_and_fuzz_formatting(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            repo_root, log_path, env = self._init_temp_repo(Path(tmpdir))
            proc, invocations = self._run_hook_for_staged_path(
                repo_root, log_path, env, "rustfmt.toml"
            )
            self.assertEqual(
                proc.returncode,
                0,
                msg=f"hook failed for rustfmt.toml: stdout={proc.stdout!r} stderr={proc.stderr!r}",
            )
            self.assertIn("cargo fmt --all --check", invocations)
            self.assertIn("cargo fmt --manifest-path fuzz/Cargo.toml --all --check", invocations)

    def test_pre_commit_hand_edited_deck_html_fails_when_rebuild_differs(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            repo_root, log_path, env = self._init_temp_repo(Path(tmpdir))
            python_stub = repo_root / ".stub-bin" / "python3"
            python_stub.write_text(
                "#!/usr/bin/env sh\n"
                f'printf "%s %s\\n" "python3" "$*" >> "{log_path}"\n'
                'if [ "${1:-}" = "docs/deck/build.py" ]; then\n'
                '    printf "%s\\n" "<html>generated</html>" > docs/deck/unbak-plan.html\n'
                "fi\n"
                "exit 0\n",
                encoding="utf-8",
            )
            python_stub.chmod(
                python_stub.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH
            )

            proc, invocations = self._run_hook_for_staged_path(
                repo_root, log_path, env, "docs/deck/unbak-plan.html"
            )
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("docs/deck/unbak-plan.html is stale or unstaged", proc.stderr)
            self.assertIn("python3 docs/deck/build.py", invocations)

    def test_pre_commit_rebuilt_deck_html_passes_when_rebuild_matches(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            repo_root, log_path, env = self._init_temp_repo(Path(tmpdir))
            python_stub = repo_root / ".stub-bin" / "python3"
            python_stub.write_text(
                "#!/usr/bin/env sh\n"
                f'printf "%s %s\\n" "python3" "$*" >> "{log_path}"\n'
                'if [ "${1:-}" = "docs/deck/build.py" ]; then\n'
                '    printf "%s\\n" "test content" > docs/deck/unbak-plan.html\n'
                "fi\n"
                "exit 0\n",
                encoding="utf-8",
            )
            python_stub.chmod(
                python_stub.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH
            )

            proc, invocations = self._run_hook_for_staged_path(
                repo_root, log_path, env, "docs/deck/unbak-plan.html"
            )
            self.assertEqual(
                proc.returncode,
                0,
                msg=(
                    "hook failed for up-to-date docs/deck/unbak-plan.html: "
                    f"stdout={proc.stdout!r} stderr={proc.stderr!r}"
                ),
            )
            self.assertIn("python3 docs/deck/build.py", invocations)

if __name__ == "__main__":
    unittest.main()
