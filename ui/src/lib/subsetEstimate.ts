import type {
  PolicyDefinition,
  PolicySubsettingConfig,
  PolicySubsetEstimateRequest,
} from '../api/types';
import type { SubsetTableSummary } from './subsetGraph';

/**
 * Project policy tables and subsetting config down to the minimal {@link PolicyDefinition}
 * inspected by `POST /api/policies/{id}/subset-estimate` (`schema_name`, `table_name`, `mode`,
 * and `subsetting`). Column-transform edits do not alter the projected payload.
 */
export function projectPolicyDefinitionForSubsetEstimate(
  tables: readonly SubsetTableSummary[],
  subsetting: PolicySubsettingConfig | null | undefined,
): PolicyDefinition {
  return {
    tables: tables.map((table) => ({
      schema_name: table.schema_name,
      table_name: table.table_name,
      mode: table.mode ?? 'de_identify',
      columns: [],
      rows: [],
    })),
    subsetting: subsetting ?? null,
  };
}

const FNV64_OFFSET_A = 0xcbf29ce484222325n;
const FNV64_OFFSET_B = 0x84222325cbf29ce4n;
const FNV64_PRIME_A = 0x100000001b3n;
const FNV64_PRIME_B = 0x100000001b5n;
const U64_MASK = 0xffffffffffffffffn;

class DeterministicHasher {
  private h1 = FNV64_OFFSET_A;
  private h2 = FNV64_OFFSET_B;

  private writeByte(byte: number): void {
    const b = BigInt(byte & 0xff);
    this.h1 = ((this.h1 ^ b) * FNV64_PRIME_A) & U64_MASK;
    this.h2 = ((this.h2 ^ b) * FNV64_PRIME_B) & U64_MASK;
  }

  private writeUint32(value: number): void {
    this.writeByte(value & 0xff);
    this.writeByte((value >>> 8) & 0xff);
    this.writeByte((value >>> 16) & 0xff);
    this.writeByte((value >>> 24) & 0xff);
  }

  private writeString(value: string): void {
    this.writeByte(0x53);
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
      this.writeByte(0x55);
      return;
    }
    if (value === null) {
      this.writeByte(0x4e);
      return;
    }
    switch (typeof value) {
      case 'boolean':
        this.writeByte(value ? 0x54 : 0x46);
        return;
      case 'number':
        this.writeByte(0x44);
        this.writeString(Number.isFinite(value) ? String(value) : 'NaN');
        return;
      case 'string':
        this.writeString(value);
        return;
      case 'object': {
        if (Array.isArray(value)) {
          this.writeByte(0x41);
          this.writeUint32(value.length);
          for (let i = 0; i < value.length; i += 1) {
            this.writeValue(value[i]);
          }
          return;
        }
        const record = value as Record<string, unknown>;
        const keys = Object.keys(record).sort();
        this.writeByte(0x4f);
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
 * Deterministic 128-bit FNV-1a digest for {@link PolicySubsetEstimateRequest} used as a stable
 * React Query cache key segment.
 */
export function hashPolicySubsetEstimateRequest(req: PolicySubsetEstimateRequest): string {
  const hasher = new DeterministicHasher();
  hasher.writeValue(req);
  return hasher.digestHex();
}
