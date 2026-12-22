#!/usr/bin/env bash
# Launch an isolated unbak instance from an empty disposable scratch directory
# for end-to-end verification.
#
# Usage:
#   .cursor/skills/verify-unbak/scripts/launch.sh [options]
#
# Options:
#   --mode <live|mock>       live (default): unbak-server + Vite UI (VITE_USE_MOCKS=false)
#                            mock: Vite UI only with MSW synthetic fixtures (VITE_USE_MOCKS=true)
#   --skip-ui                In live mode, start unbak-server only (API/CLI verification)
#   --no-build               Reuse existing target/debug/{unbak-server,unbak} binaries
#   --server-port <port>     Explicit port for unbak-server (default: auto-selected free port)
#   --ui-port <port>         Explicit port for Vite UI (default: auto-selected free port)
#   --proof-dir <dir>        Directory for durable proof artifacts (default: /tmp/unbak-proof-<id>)
#   --run-id <id>            Custom run identifier (default: timestamp + random hex)
#   -h, --help               Show this help text
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../../../.." && pwd)"

MODE="live"
SKIP_UI=0
NO_BUILD=0
SERVER_PORT=""
UI_PORT=""
PROOF_DIR=""
RUN_ID=""

usage() {
  sed -n '2,18p' "$0" | sed 's/^# \{0,1\}//'
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --mode)
      MODE="${2:?--mode requires live or mock}"
      shift 2
      ;;
    --skip-ui)
      SKIP_UI=1
      shift
      ;;
    --no-build)
      NO_BUILD=1
      shift
      ;;
    --server-port)
      SERVER_PORT="${2:?--server-port requires a port number}"
      shift 2
      ;;
    --ui-port)
      UI_PORT="${2:?--ui-port requires a port number}"
      shift 2
      ;;
    --proof-dir)
      PROOF_DIR="${2:?--proof-dir requires a path}"
      shift 2
      ;;
    --run-id)
      RUN_ID="${2:?--run-id requires a value}"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "launch.sh: unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ "$MODE" != "live" && "$MODE" != "mock" ]]; then
  echo "launch.sh: --mode must be 'live' or 'mock' (got '$MODE')" >&2
  exit 2
fi

pick_free_port() {
  python3 - <<'PY'
import socket
with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
    s.bind(("127.0.0.1", 0))
    print(s.getsockname()[1])
PY
}

if [[ -z "$RUN_ID" ]]; then
  RUN_ID="$(date -u +%Y%m%dT%H%M%SZ)-$(openssl rand -hex 3)"
fi

SCRATCH_DIR="/tmp/unbak-verify-${RUN_ID}"
if [[ -z "$PROOF_DIR" ]]; then
  PROOF_DIR="/tmp/unbak-proof-${RUN_ID}"
fi

mkdir -p "$SCRATCH_DIR/backups" "$SCRATCH_DIR/logs" "$PROOF_DIR"
chmod 0700 "$SCRATCH_DIR"

# Verify PROOF_DIR is not inside SCRATCH_DIR so cleanup never deletes proofs.
SCRATCH_REAL="$(cd "$SCRATCH_DIR" && pwd -P)"
PROOF_REAL="$(cd "$PROOF_DIR" && pwd -P)"
case "$PROOF_REAL" in
  "$SCRATCH_REAL"|"$SCRATCH_REAL"/*)
    echo "launch.sh: --proof-dir ($PROOF_REAL) must NOT be inside scratch dir ($SCRATCH_REAL)" >&2
    exit 2
    ;;
esac

STATE_FILE="${SCRATCH_DIR}/state.env"
SERVER_PID=""
UI_PID=""
SERVER_URL=""
UI_URL=""
KEK_FILE=""
ADMIN_PW_FILE=""
APPROVER_PW_FILE=""
SERVER_BIN="${REPO_ROOT}/target/debug/unbak-server"
CLI_BIN="${REPO_ROOT}/target/debug/unbak"

cleanup_on_failure() {
  local rc=$?
  if [[ $rc -ne 0 ]]; then
    echo "launch.sh: startup failed (exit $rc); cleaning up launched processes..." >&2
    if [[ -n "$UI_PID" ]] && kill -0 "$UI_PID" 2>/dev/null; then
      kill -TERM "$UI_PID" 2>/dev/null || true
    fi
    if [[ -n "$SERVER_PID" ]] && kill -0 "$SERVER_PID" 2>/dev/null; then
      kill -TERM "$SERVER_PID" 2>/dev/null || true
    fi
    if [[ -f "${SCRATCH_DIR}/logs/unbak-server.log" ]]; then
      echo "--- unbak-server.log ---" >&2
      tail -n 30 "${SCRATCH_DIR}/logs/unbak-server.log" >&2 || true
    fi
    if [[ -f "${SCRATCH_DIR}/logs/ui.log" ]]; then
      echo "--- ui.log ---" >&2
      tail -n 30 "${SCRATCH_DIR}/logs/ui.log" >&2 || true
    fi
  fi
}
trap cleanup_on_failure EXIT

if [[ "$MODE" == "live" ]]; then
  if [[ "$NO_BUILD" -eq 0 ]] || [[ ! -x "$SERVER_BIN" ]] || [[ ! -x "$CLI_BIN" ]]; then
    echo "launch.sh: building unbak-server and unbak-cli..." >&2
    (cd "$REPO_ROOT" && cargo build --locked -p unbak-server -p unbak-cli)
  fi

  if [[ -z "$SERVER_PORT" ]]; then
    SERVER_PORT="$(pick_free_port)"
  fi
  SERVER_URL="http://127.0.0.1:${SERVER_PORT}"

  if [[ "$SKIP_UI" -eq 0 && -z "$UI_PORT" ]]; then
    UI_PORT="$(pick_free_port)"
    while [[ "$UI_PORT" == "$SERVER_PORT" ]]; do
      UI_PORT="$(pick_free_port)"
    done
  fi

  # Generate disposable dev-only KEK (0400) and bootstrap passwords (0600).
  KEK_FILE="${SCRATCH_DIR}/kek.json"
  ADMIN_PW_FILE="${SCRATCH_DIR}/admin-password"
  APPROVER_PW_FILE="${SCRATCH_DIR}/approver-password"

  DEV_KEK_B64="$(openssl rand -base64 32)"
  printf '{"active_kek_id":"verify-kek-01","keys":{"verify-kek-01":"%s"}}\n' "$DEV_KEK_B64" > "$KEK_FILE"
  chmod 0400 "$KEK_FILE"

  openssl rand -base64 18 > "$ADMIN_PW_FILE"
  chmod 0600 "$ADMIN_PW_FILE"

  openssl rand -base64 18 > "$APPROVER_PW_FILE"
  chmod 0600 "$APPROVER_PW_FILE"

  SERVER_ARGS=(
    --bind "127.0.0.1:${SERVER_PORT}"
    --bootstrap-admin-user admin
    --bootstrap-admin-password-file "$ADMIN_PW_FILE"
    --bootstrap-approver-user approver
    --bootstrap-approver-password-file "$APPROVER_PW_FILE"
    --allowed-backup-dir "${SCRATCH_DIR}/backups"
  )
  if [[ "$SKIP_UI" -eq 0 ]]; then
    SERVER_ARGS+=(
      --cors-origin "http://127.0.0.1:${UI_PORT}"
      --cors-origin "http://localhost:${UI_PORT}"
    )
  fi

  UNBAK_KEK_FILE="$KEK_FILE" RUST_LOG="unbak_server=info" \
    "$SERVER_BIN" "${SERVER_ARGS[@]}" \
    >"${SCRATCH_DIR}/logs/unbak-server.log" 2>&1 &
  SERVER_PID=$!

  # Wait until unbak-server passes both /healthz and /api/crypto/pqc-keys.
  server_ready=0
  for _ in $(seq 1 60); do
    if ! kill -0 "$SERVER_PID" 2>/dev/null; then
      echo "launch.sh: unbak-server (PID $SERVER_PID) exited unexpectedly" >&2
      exit 1
    fi
    if curl -fsS "${SERVER_URL}/healthz" >/dev/null 2>&1 \
      && curl -fsS "${SERVER_URL}/api/crypto/pqc-keys" 2>/dev/null | jq -e '.credential_kem.key_id and .audit_signing.key_id and .token_signing.key_id' >/dev/null 2>&1; then
      server_ready=1
      break
    fi
    sleep 0.25
  done
  if [[ "$server_ready" -ne 1 ]]; then
    echo "launch.sh: timed out waiting for unbak-server readiness on ${SERVER_URL}" >&2
    exit 1
  fi
else
  # Mock mode: UI only with MSW synthetic fixtures.
  SKIP_UI=0
  if [[ -z "$UI_PORT" ]]; then
    UI_PORT="$(pick_free_port)"
  fi
fi

if [[ "$SKIP_UI" -eq 0 ]]; then
  VITE_BIN="${REPO_ROOT}/ui/node_modules/.bin/vite"
  if [[ ! -x "$VITE_BIN" ]]; then
    echo "launch.sh: ui/node_modules/.bin/vite not found. Run: (cd ui && npm ci)" >&2
    exit 1
  fi
  UI_URL="http://127.0.0.1:${UI_PORT}"

  if [[ "$MODE" == "live" ]]; then
    (
      cd "${REPO_ROOT}/ui"
      VITE_USE_MOCKS=false VITE_API_PROXY_TARGET="${SERVER_URL}" \
        exec "$VITE_BIN" --host 127.0.0.1 --port "$UI_PORT" --strictPort
    ) >"${SCRATCH_DIR}/logs/ui.log" 2>&1 &
    UI_PID=$!
  else
    (
      cd "${REPO_ROOT}/ui"
      VITE_USE_MOCKS=true \
        exec "$VITE_BIN" --host 127.0.0.1 --port "$UI_PORT" --strictPort
    ) >"${SCRATCH_DIR}/logs/ui.log" 2>&1 &
    UI_PID=$!
  fi

  # Wait until Vite serves index.html (and in live mode proxies /api/crypto/pqc-keys).
  ui_ready=0
  for _ in $(seq 1 80); do
    if ! kill -0 "$UI_PID" 2>/dev/null; then
      echo "launch.sh: Vite UI (PID $UI_PID) exited unexpectedly" >&2
      exit 1
    fi
    if curl -fsS "${UI_URL}/" 2>/dev/null | grep -q '<div id="root">'; then
      if [[ "$MODE" == "mock" ]]; then
        ui_ready=1
        break
      elif curl -fsS "${UI_URL}/api/crypto/pqc-keys" 2>/dev/null | jq -e '.credential_kem.key_id' >/dev/null 2>&1; then
        ui_ready=1
        break
      fi
    fi
    sleep 0.25
  done
  if [[ "$ui_ready" -ne 1 ]]; then
    echo "launch.sh: timed out waiting for Vite UI readiness on ${UI_URL}" >&2
    exit 1
  fi
fi

cat > "$STATE_FILE" <<EOF
RUN_ID='${RUN_ID}'
MODE='${MODE}'
REPO_ROOT='${REPO_ROOT}'
SCRATCH_DIR='${SCRATCH_REAL}'
PROOF_DIR='${PROOF_REAL}'
SERVER_BIN='${SERVER_BIN}'
CLI_BIN='${CLI_BIN}'
SERVER_PORT='${SERVER_PORT}'
SERVER_URL='${SERVER_URL}'
SERVER_PID='${SERVER_PID}'
UI_PORT='${UI_PORT}'
UI_URL='${UI_URL}'
UI_PID='${UI_PID}'
KEK_FILE='${KEK_FILE}'
ADMIN_PW_FILE='${ADMIN_PW_FILE}'
APPROVER_PW_FILE='${APPROVER_PW_FILE}'
EOF
chmod 0600 "$STATE_FILE"

echo "STATE_FILE=${STATE_FILE}"
echo "SCRATCH_DIR=${SCRATCH_REAL}"
echo "PROOF_DIR=${PROOF_REAL}"
[[ -n "$SERVER_URL" ]] && echo "SERVER_URL=${SERVER_URL} (PID=${SERVER_PID})"
[[ -n "$UI_URL" ]] && echo "UI_URL=${UI_URL} (PID=${UI_PID})"
