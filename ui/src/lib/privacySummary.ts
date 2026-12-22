import type { PolicyDefinition, PolicyPrivacySummaryRequest } from '../api/types';

/**
 * Project a {@link PolicyDefinition} down to the minimal subset of fields inspected by
 * `POST /api/policies/{id}/privacy-summary` (`schema_name`, `table_name`, `column`,
 * `action`, and `classification`).
 *
 * Non-privacy fields (`subsetting`, `mode`, `entity_type`, `entity_key_column`, `rows`,
 * `key_name`, `transform_params`, `preset_id`) are omitted so edits to those fields do
 * not alter the privacy summary request or trigger redundant server recomputations.
 */
export function projectPolicyDefinitionForPrivacySummary(
  definition: PolicyDefinition,
): PolicyDefinition {
  return {
    tables: definition.tables.map((table) => ({
      schema_name: table.schema_name,
      table_name: table.table_name,
      columns: table.columns.map((col) => ({
        column: col.column,
        action: col.action,
        classification: col.classification ?? null,
      })),
    })),
  };
}

// Dual 64-bit FNV-1a parameters (producing a deterministic 128-bit / 32-hex-char digest)
// without allocating a full JSON string for large PolicyDefinition payloads.
const FNV64_OFFSET_A = 0xcbf29ce484222325n;
const FNV64_OFFSET_B = 0x84222325cbf29ce4n;
const FNV64_PRIME_A = 0x100000001b3n;
const FNV64_PRIME_B = 0x100000001b5n;
const U64_MASK = 0xffffffffffffffffn;

class DeterministicHasher {
  private h1 = FNV64_OFFSET_A;
  private h2 = FNV64_OFFSET_B;

  writeByte(byte: number): void {
    const b = BigInt(byte & 0xff);
    this.h1 = ((this.h1 ^ b) * FNV64_PRIME_A) & U64_MASK;
    this.h2 = ((this.h2 ^ b) * FNV64_PRIME_B) & U64_MASK;
  }

  writeUint32(value: number): void {
    this.writeByte(value & 0xff);
    this.writeByte((value >>> 8) & 0xff);
    this.writeByte((value >>> 16) & 0xff);
    this.writeByte((value >>> 24) & 0xff);
  }

  writeString(value: string): void {
    this.writeByte(0x53); // 'S'
    this.writeUint32(value.length);
    for (let i = 0; i < value.length; i += 1) {
      const code = value.charCodeAt(i);
      this.writeByte(code & 0xff);
      if (code > 0xff) {
        this.writeByte((code >>> 8) & 0xff);
      }
    }
  }

  writeValue(value: unknown): void {
    if (value === undefined) {
      this.writeByte(0x55); // 'U'
      return;
    }
    if (value === null) {
      this.writeByte(0x4e); // 'N'
      return;
    }
    switch (typeof value) {
      case 'boolean':
        this.writeByte(value ? 0x54 : 0x46); // 'T' / 'F'
        return;
      case 'number':
        this.writeByte(0x44); // 'D'
        this.writeString(Number.isFinite(value) ? String(value) : 'NaN');
        return;
      case 'string':
        this.writeString(value);
        return;
      case 'object': {
        if (Array.isArray(value)) {
          this.writeByte(0x41); // 'A'
          this.writeUint32(value.length);
          for (let i = 0; i < value.length; i += 1) {
            this.writeValue(value[i]);
          }
          return;
        }
        const record = value as Record<string, unknown>;
        const keys = Object.keys(record).sort();
        this.writeByte(0x4f); // 'O'
        let definedCount = 0;
        for (const k of keys) {
          if (record[k] !== undefined) {
            definedCount += 1;
          }
        }
        this.writeUint32(definedCount);
        for (const k of keys) {
          const v = record[k];
          if (v === undefined) continue;
          this.writeString(k);
          this.writeValue(v);
        }
        return;
      }
      default:
        this.writeByte(0x58);
    }
  }

  digestHex(): string {
    return this.h1.toString(16).padStart(16, '0') + this.h2.toString(16).padStart(16, '0');
  }
}

/**
 * Compute a compact, deterministic 32-character hexadecimal hash for a
 * {@link PolicyPrivacySummaryRequest} without invoking `JSON.stringify`.
 */
export function hashPolicyPrivacySummaryRequest(body: PolicyPrivacySummaryRequest): string {
  const hasher = new DeterministicHasher();
  hasher.writeValue(body);
  return hasher.digestHex();
}
