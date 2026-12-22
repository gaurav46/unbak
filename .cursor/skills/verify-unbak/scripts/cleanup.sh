#!/usr/bin/env bash
# Tear down ONLY the processes and scratch directory created by a verify-unbak run,
# while preserving all durable proof artifacts in PROOF_DIR.
#
# Usage:
#   .cursor/skills/verify-unbak/scripts/cleanup.sh <path-to-state.env>
set -euo pipefail

if [[ $# -ne 1 ]]; then
  echo "Usage: $0 <path-to-state.env>" >&2
  exit 2
fi

STATE_FILE="$1"
if [[ ! -f "$STATE_FILE" ]]; then
  echo "cleanup: state file already removed or not found: $STATE_FILE" >&2
  exit 0
fi

# shellcheck disable=SC1090
source "$STATE_FILE"

stop_pid() {
  local pid="$1"
  local label="$2"
  if [[ -z "$pid" ]]; then
    return 0
  fi
  if ! kill -0 "$pid" 2>/dev/null; then
    echo "cleanup: ${label} (PID ${pid}) already exited"
    return 0
  fi

  echo "cleanup: sending SIGTERM to ${label} (PID ${pid})"
  kill -TERM "$pid" 2>/dev/null || true

  for _ in $(seq 1 20); do
    if ! kill -0 "$pid" 2>/dev/null; then
      echo "cleanup: ${label} (PID ${pid}) stopped cleanly"
      return 0
    fi
    sleep 0.25
  done

  echo "cleanup: sending SIGKILL to stubborn ${label} (PID ${pid})"
  kill -KILL "$pid" 2>/dev/null || true
  sleep 0.2
  if kill -0 "$pid" 2>/dev/null; then
    echo "cleanup: WARN — ${label} (PID ${pid}) still alive after SIGKILL" >&2
    return 1
  fi
  echo "cleanup: ${label} (PID ${pid}) terminated"
}

# Stop only the exact PIDs recorded by launch.sh (never kill by process name).
stop_pid "${UI_PID:-}" "Vite UI"
stop_pid "${SERVER_PID:-}" "unbak-server"

# Remove ONLY the disposable scratch directory; guard against deleting PROOF_DIR.
if [[ -n "${SCRATCH_DIR:-}" && -d "$SCRATCH_DIR" ]]; then
  case "$SCRATCH_DIR" in
    /tmp/unbak-verify-*)
      if [[ -n "${PROOF_DIR:-}" && "$PROOF_DIR" == "$SCRATCH_DIR"* ]]; then
        echo "cleanup: REFUSING to remove SCRATCH_DIR because PROOF_DIR is inside it" >&2
        exit 1
      fi
      rm -rf "$SCRATCH_DIR"
      echo "cleanup: removed scratch directory ${SCRATCH_DIR}"
      ;;
    *)
      echo "cleanup: REFUSING to remove unexpected SCRATCH_DIR path: ${SCRATCH_DIR}" >&2
      exit 1
      ;;
  esac
fi

# Confirm proof artifacts survived cleanup.
if [[ -n "${PROOF_DIR:-}" && -d "$PROOF_DIR" ]]; then
  proof_count="$(find "$PROOF_DIR" -maxdepth 2 -type f | wc -l | tr -d ' ')"
  echo "cleanup: preserved PROOF_DIR=${PROOF_DIR} (${proof_count} file(s))"
else
  echo "cleanup: WARN — PROOF_DIR not found: ${PROOF_DIR:-<unset>}" >&2
fi
