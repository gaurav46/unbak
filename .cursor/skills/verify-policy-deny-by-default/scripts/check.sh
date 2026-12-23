#!/usr/bin/env bash
# Run the bounded deny-by-default checker against the real PolicyCompiler and DeidTransform.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)"
SKILL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if ! command -v cargo >/dev/null 2>&1; then
  echo "cargo is required (see rust-toolchain.toml)" >&2
  exit 1
fi

export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-${TMPDIR:-/tmp}/unbak-deny-by-default-target}"
exec cargo run --manifest-path "$SKILL_DIR/Cargo.toml" --locked --quiet
