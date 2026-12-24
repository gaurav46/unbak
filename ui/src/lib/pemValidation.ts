interface PemBlock {
  label: string;
  raw: string;
}

const PEM_BEGIN_CAPTURE = /^-----BEGIN ([A-Za-z0-9][A-Za-z0-9 ._/]*)-----$/;
const PEM_END_CAPTURE = /^-----END ([A-Za-z0-9][A-Za-z0-9 ._/]*)-----$/;

const TLS_PRIVATE_KEY_LABELS = new Set(['PRIVATE KEY', 'RSA PRIVATE KEY', 'EC PRIVATE KEY']);

/**
 * Extracts structurally complete multi-line PEM blocks (`-----BEGIN <LABEL>-----` followed by at
 * least one non-empty body line and a matching `-----END <LABEL>-----` line).
 *
 * Inspects only PEM delimiters and line presence — never parses or surfaces key material.
 */
function extractPemBlocks(value: string): PemBlock[] {
  const normalized = value.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const blocks: PemBlock[] = [];

  let activeLabel: string | null = null;
  let activeLines: string[] = [];
  let hasBodyLine = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (activeLabel === null) {
      const beginMatch = PEM_BEGIN_CAPTURE.exec(trimmed);
      if (beginMatch?.[1]) {
        activeLabel = beginMatch[1];
        activeLines = [trimmed];
        hasBodyLine = false;
      }
      continue;
    }

    const endMatch = PEM_END_CAPTURE.exec(trimmed);
    if (endMatch?.[1] === activeLabel) {
      if (hasBodyLine) {
        activeLines.push(trimmed);
        blocks.push({ label: activeLabel, raw: activeLines.join('\n') });
      }
      activeLabel = null;
      activeLines = [];
      hasBodyLine = false;
      continue;
    }

    // Restart if a new BEGIN marker appears before a matching END marker.
    const nestedBegin = PEM_BEGIN_CAPTURE.exec(trimmed);
    if (nestedBegin?.[1]) {
      activeLabel = nestedBegin[1];
      activeLines = [trimmed];
      hasBodyLine = false;
      continue;
    }

    if (trimmed.length > 0) {
      hasBodyLine = true;
    }
    activeLines.push(line);
  }

  return blocks;
}

/**
 * Returns `true` when `value` contains at least one multi-line `-----BEGIN CERTIFICATE-----` PEM
 * block, matching `CertificateDer::pem_slice_iter` in `crates/unbak-worker/src/probes.rs`.
 */
export function hasPemCertificateBlock(value: string): boolean {
  return extractPemBlocks(value).some((block) => block.label === 'CERTIFICATE');
}

/**
 * Returns `true` when `value` contains at least one multi-line PEM private key block accepted by
 * `PrivateKeyDer::from_pem_slice` (`PRIVATE KEY`, `RSA PRIVATE KEY`, or `EC PRIVATE KEY`).
 */
export function hasTlsPrivateKeyBlock(value: string): boolean {
  return extractPemBlocks(value).some((block) => TLS_PRIVATE_KEY_LABELS.has(block.label));
}

/**
 * Detects a combined PEM bundle containing both certificate(s) and a supported TLS private key and
 * splits it into separate certificate and private key PEM strings without data loss.
 */
export function splitCombinedTlsPem(
  value: string,
): { certificatePem: string; privateKeyPem: string } | null {
  const blocks = extractPemBlocks(value);
  const certBlocks = blocks.filter((block) => block.label === 'CERTIFICATE');
  const keyBlocks = blocks.filter((block) => TLS_PRIVATE_KEY_LABELS.has(block.label));
  if (certBlocks.length === 0 || keyBlocks.length === 0) {
    return null;
  }
  return {
    certificatePem: certBlocks.map((block) => block.raw).join('\n'),
    privateKeyPem: keyBlocks.map((block) => block.raw).join('\n'),
  };
}
