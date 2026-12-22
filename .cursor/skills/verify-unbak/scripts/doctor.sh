#!/usr/bin/env bash
# Read-only doctor check for an active verify-unbak instance.
# Answers "is this instance worth driving?" without modifying server/UI state.
#
# Usage:
#   .cursor/skills/verify-unbak/scripts/doctor.sh <path-to-state.env>
set -euo pipefail

if [[ $# -ne 1 ]]; then
  echo "Usage: $0 <path-to-state.env>" >&2
  exit 2
fi

STATE_FILE="$1"
if [[ ! -f "$STATE_FILE" ]]; then
  echo "doctor: FAIL — state file not found: $STATE_FILE" >&2
  exit 1
fi

# shellcheck disable=SC1090
source "$STATE_FILE"

failures=0
pass() { echo "doctor: OK   — $1"; }
fail() { echo "doctor: FAIL — $1" >&2; failures=$((failures + 1)); }

check_port_owner() {
  local port="$1"
  local expected_pid="$2"
  local label="$3"
  if command -v ss >/dev/null 2>&1; then
    local line
    line="$(ss -tlnp "sport = :${port}" 2>/dev/null | tail -n +2 || true)"
    if [[ -z "$line" ]]; then
      fail "${label} port ${port} is not listening"
      return
    fi
    if echo "$line" | grep -q "pid=${expected_pid},"; then
      pass "${label} port ${port} owned by PID ${expected_pid}"
    else
      fail "${label} port ${port} not owned by expected PID ${expected_pid} (ss: ${line})"
    fi
  else
    pass "${label} port ${port} check skipped (ss unavailable; verified via HTTP)"
  fi
}

echo "doctor: checking run ${RUN_ID} (mode=${MODE})"

# 1. Proof directory safety check (must exist, be writable, and be outside SCRATCH_DIR).
if [[ -d "${PROOF_DIR:-}" && -w "${PROOF_DIR:-}" ]]; then
  case "$PROOF_DIR" in
    "$SCRATCH_DIR"|"$SCRATCH_DIR"/*)
      fail "PROOF_DIR (${PROOF_DIR}) is inside SCRATCH_DIR (${SCRATCH_DIR}); cleanup would delete proofs"
      ;;
    *)
      pass "PROOF_DIR exists, is writable, and is isolated from SCRATCH_DIR (${PROOF_DIR})"
      ;;
  esac
else
  fail "PROOF_DIR is missing or not writable: ${PROOF_DIR:-<unset>}"
fi

# 2. Check live unbak-server (when MODE=live).
SERVER_KEM_ID=""
if [[ "$MODE" == "live" ]]; then
  if [[ -n "${SERVER_PID:-}" ]] && kill -0 "$SERVER_PID" 2>/dev/null; then
    cmdline="$(tr '\0' ' ' < "/proc/${SERVER_PID}/cmdline" 2>/dev/null || ps -p "$SERVER_PID" -o args= 2>/dev/null || true)"
    if [[ "$cmdline" == *"unbak-server"* ]]; then
      pass "unbak-server process alive (PID ${SERVER_PID})"
    else
      fail "PID ${SERVER_PID} is alive but does not look like unbak-server (${cmdline})"
    fi
  else
    fail "unbak-server PID ${SERVER_PID:-<unset>} is not running"
  fi

  check_port_owner "$SERVER_PORT" "$SERVER_PID" "unbak-server"

  if [[ -x "${SERVER_BIN:-}" ]]; then
    ver="$("$SERVER_BIN" --version 2>/dev/null || echo unknown)"
    pass "unbak-server binary version: ${ver}"
  else
    fail "unbak-server binary missing: ${SERVER_BIN:-<unset>}"
  fi

  if [[ -x "${CLI_BIN:-}" ]]; then
    cli_ver="$("$CLI_BIN" --version 2>/dev/null || echo unknown)"
    pass "unbak CLI binary version: ${cli_ver}"
  else
    fail "unbak CLI binary missing: ${CLI_BIN:-<unset>}"
  fi

  if curl -fsS --max-time 5 "${SERVER_URL}/healthz" >/dev/null 2>&1; then
    pass "GET ${SERVER_URL}/healthz -> 200"
  else
    fail "GET ${SERVER_URL}/healthz failed"
  fi

  pqc_json="$(curl -fsS --max-time 5 "${SERVER_URL}/api/crypto/pqc-keys" 2>/dev/null || true)"
  SERVER_KEM_ID="$(printf '%s' "$pqc_json" | jq -r '.credential_kem.key_id // empty' 2>/dev/null || true)"
  audit_kid="$(printf '%s' "$pqc_json" | jq -r '.audit_signing.key_id // empty' 2>/dev/null || true)"
  token_kid="$(printf '%s' "$pqc_json" | jq -r '.token_signing.key_id // empty' 2>/dev/null || true)"
  if [[ -n "$SERVER_KEM_ID" && -n "$audit_kid" && -n "$token_kid" ]]; then
    pass "PQC keys initialized (kem=${SERVER_KEM_ID}, audit=${audit_kid}, token=${token_kid})"
  else
    fail "GET ${SERVER_URL}/api/crypto/pqc-keys did not return expected key IDs"
  fi

  # Verify bootstrap admin login (returns ML-DSA-65 signed token) and read-only audit chain verification.
  if [[ -r "${ADMIN_PW_FILE:-}" ]]; then
    login_resp="$(jq -n --arg p "$(cat "$ADMIN_PW_FILE")" '{username:"admin",password:$p}' \
      | curl -fsS --max-time 5 -H 'content-type: application/json' -d @- "${SERVER_URL}/api/auth/login" 2>/dev/null || true)"
    token="$(printf '%s' "$login_resp" | jq -r '.access_token // empty' 2>/dev/null || true)"
    if [[ "$token" == unbak_pqt_* ]]; then
      pass "Bootstrap admin login succeeded (ML-DSA-65 bearer token issued)"
      verify_resp="$(curl -fsS --max-time 5 -H "Authorization: Bearer ${token}" "${SERVER_URL}/api/audit/verify" 2>/dev/null || true)"
      if printf '%s' "$verify_resp" | jq -e '.chain_valid == true and .pqc_signatures_valid == true' >/dev/null 2>&1; then
        checked="$(printf '%s' "$verify_resp" | jq -r '.entries_checked // 0')"
        pass "GET /api/audit/verify -> chain_valid=true, pqc_signatures_valid=true (entries_checked=${checked})"
      else
        fail "GET /api/audit/verify did not return chain_valid=true and pqc_signatures_valid=true (${verify_resp})"
      fi
    else
      fail "Bootstrap admin login did not return an unbak_pqt_ token"
    fi
  else
    fail "ADMIN_PW_FILE not readable: ${ADMIN_PW_FILE:-<unset>}"
  fi
fi

# 3. Check Vite UI (when UI_PID is set).
if [[ -n "${UI_PID:-}" ]]; then
  if kill -0 "$UI_PID" 2>/dev/null; then
    pass "Vite UI process alive (PID ${UI_PID})"
  else
    fail "Vite UI PID ${UI_PID} is not running"
  fi

  check_port_owner "$UI_PORT" "$UI_PID" "Vite UI"

  if curl -fsS --max-time 5 "${UI_URL}/" 2>/dev/null | grep -q '<div id="root">'; then
    pass "GET ${UI_URL}/ serves Governance Console HTML (#root present)"
  else
    fail "GET ${UI_URL}/ did not serve expected #root HTML"
  fi

  if [[ "$MODE" == "live" ]]; then
    proxied_kem="$(curl -fsS --max-time 5 "${UI_URL}/api/crypto/pqc-keys" 2>/dev/null | jq -r '.credential_kem.key_id // empty' || true)"
    if [[ -n "$proxied_kem" && "$proxied_kem" == "$SERVER_KEM_ID" ]]; then
      pass "Vite /api proxy reaches this unbak-server (kem=${proxied_kem})"
    else
      fail "Vite /api/crypto/pqc-keys returned '${proxied_kem}', expected '${SERVER_KEM_ID}'"
    fi
  fi
fi

if [[ "$failures" -ne 0 ]]; then
  echo "doctor: UNHEALTHY (${failures} check(s) failed)" >&2
  exit 1
fi

echo "doctor: HEALTHY — instance is ready to drive"
