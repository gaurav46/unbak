#!/usr/bin/env bash
# Model-check InMemoryStore partition lease safety with TLC.
set -euo pipefail

SKILL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MODEL_DIR="${SKILL_DIR}/model"
CACHE_DIR="${UNBAK_TLA_CACHE:-${TMPDIR:-/tmp}/unbak-tla-cache}"
JAR="${CACHE_DIR}/tla2tools.jar"
JAR_URL="https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar"
JAR_SHA256="936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88"
METADIR="${CACHE_DIR}/tlc-states-$$"

if ! command -v java >/dev/null 2>&1; then
  echo "java is required to run TLC" >&2
  exit 2
fi

mkdir -p "${CACHE_DIR}"
if [[ ! -f "${JAR}" ]]; then
  echo "Downloading tla2tools.jar v1.7.4..."
  curl -fsSL -o "${JAR}.partial" "${JAR_URL}"
  mv "${JAR}.partial" "${JAR}"
fi

echo "${JAR_SHA256}  ${JAR}" | sha256sum -c -

cleanup() {
  rm -rf "${METADIR}"
}
trap cleanup EXIT

java -XX:+UseParallelGC -cp "${JAR}" tlc2.TLC \
  -workers 1 \
  -metadir "${METADIR}" \
  -config "${MODEL_DIR}/PartitionLeases.cfg" \
  "${MODEL_DIR}/PartitionLeases.tla"
