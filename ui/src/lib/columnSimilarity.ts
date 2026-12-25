import type {
  ClassificationLabel,
  ColumnPrivacyStatus,
  SimilarColumnGroup,
  SimilarColumnMember,
} from '../api/types';

/**
 * Pre-indexed similarity metadata for a single `(tableKey, columnName)` row in `PolicyColumnGrid`.
 * Built once via `buildSimilarityLookupMap` so virtualized row renders stay O(1).
 */
export interface RowSimilarityInfo {
  groupId: string;
  anchorTableKey: string;
  anchorColumnName: string;
  matchReason: string;
  /** Matching columns from the same similarity group (excluding the anchor column itself). */
  similarColumns: readonly SimilarColumnMember[];
  /** Distinct table count across `similarColumns`. */
  tableCount: number;
  /** Full set of `${table_ref}.${column_name}` keys in the group (anchor + matches). */
  memberRowKeys: ReadonlySet<string>;
}

/** Active similarity-group filter state in `AllColumnsRuleEditor`. */
export interface ActiveSimilarityFilter {
  groupId: string;
  anchorTableKey: string;
  anchorColumnName: string;
  matchCount: number;
  matchReason: string;
  memberRowKeys: ReadonlySet<string>;
}

/** Build a canonical row lookup key matching `AllColumnsRuleEditor`'s `rowKey` format. */
export function columnSimilarityKey(tableRef: string, columnName: string): string {
  return `${tableRef}.${columnName}`;
}

/**
 * Build an O(1) lookup map from `${table_ref}.${column_name}` to `RowSimilarityInfo`.
 * Only columns with at least one cross-table match are included in the map.
 */
export function buildSimilarityLookupMap(
  groups: readonly SimilarColumnGroup[] | undefined,
): ReadonlyMap<string, RowSimilarityInfo> {
  const map = new Map<string, RowSimilarityInfo>();
  if (!groups || groups.length === 0) return map;

  for (const group of groups) {
    if (group.members.length < 2) continue;

    const distinctTables = new Set(group.members.map((m) => m.table_ref));
    if (distinctTables.size < 2) continue;

    const memberRowKeys = new Set(
      group.members.map((m) => columnSimilarityKey(m.table_ref, m.column_name)),
    );

    for (const anchor of group.members) {
      const anchorKey = columnSimilarityKey(anchor.table_ref, anchor.column_name);
      const similarColumns = group.members.filter(
        (m) => m.table_ref !== anchor.table_ref || m.column_name !== anchor.column_name,
      );
      const hasCrossTableMatch = similarColumns.some((m) => m.table_ref !== anchor.table_ref);
      if (!hasCrossTableMatch || similarColumns.length === 0) continue;

      const otherTables = new Set(similarColumns.map((m) => m.table_ref));
      map.set(anchorKey, {
        groupId: group.group_id,
        anchorTableKey: anchor.table_ref,
        anchorColumnName: anchor.column_name,
        matchReason: group.match_reason,
        similarColumns,
        tableCount: otherTables.size,
        memberRowKeys,
      });
    }
  }

  return map;
}

const GENERIC_TOKENS = new Set([
  'id',
  'pk',
  'fk',
  'key',
  'no',
  'num',
  'number',
  'code',
  'cd',
  'val',
  'value',
  'col',
  'fld',
  'field',
  'of',
  'the',
  'a',
  'an',
  'at',
  'on',
  'by',
  'in',
  'to',
  'from',
  'is',
  'has',
  'flag',
  'ind',
  'str',
  'txt',
  'text',
  'date',
  'dt',
  'time',
  'ts',
  'primary',
  'secondary',
  'alt',
  'alternate',
  'backup',
  'work',
  'home',
  'personal',
  'contact',
  'billing',
  'shipping',
  'mailing',
  'requester',
  'customer',
  'client',
  'patient',
  'member',
  'subscriber',
  'claimant',
  'provider',
  'user',
  'account',
  'src',
  'dst',
  'orig',
]);

function normalizeTokens(name: string): string[] {
  const spaced = name
    .replace(/([a-z])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([a-zA-Z])(\d)/g, '$1_$2')
    .replace(/(\d)([a-zA-Z])/g, '$1_$2');
  return spaced
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 0);
}

function extractStems(tokens: readonly string[]): Set<string> {
  const stems = new Set<string>();
  const joined = tokens.join('_');
  if (
    joined.includes('date_of_birth') ||
    joined.includes('birth_date') ||
    joined.includes('birth_dt') ||
    joined.includes('birthdate')
  ) {
    stems.add('birth_date');
  }
  if (joined.includes('social_security')) stems.add('ssn');
  if (joined.includes('medical_record') || joined.includes('chart_no')) stems.add('mrn');
  if (
    joined.includes('zip_code') ||
    joined.includes('postal_code') ||
    joined.includes('post_code')
  ) {
    stems.add('postal_code');
  }
  if (joined.includes('first_name') || joined.includes('given_name')) stems.add('first_name');
  if (joined.includes('last_name') || joined.includes('family_name')) stems.add('last_name');
  if (
    joined.includes('full_name') ||
    joined.includes('person_name') ||
    joined.includes('patient_name') ||
    joined.includes('member_name') ||
    joined.includes('customer_name')
  ) {
    stems.add('person_name');
  }
  if (joined.includes('e_mail') || joined.includes('mail_addr') || joined.includes('email_addr')) {
    stems.add('email');
  }
  if (
    joined.includes('phone_num') ||
    joined.includes('phone_no') ||
    joined.includes('tel_no') ||
    joined.includes('tel_num')
  ) {
    stems.add('phone');
  }
  if (joined.includes('clinical_note') || joined.includes('free_text')) stems.add('notes');

  for (const t of tokens) {
    if (t === 'email' || t === 'mail' || t === 'emails') stems.add('email');
    else if (t === 'dob' || t === 'birthdate' || t === 'bday' || t === 'birthday')
      stems.add('birth_date');
    else if (t === 'ssn' || t === 'sin' || t === 'tin') stems.add('ssn');
    else if (t === 'mrn') stems.add('mrn');
    else if (t === 'npi') stems.add('npi');
    else if (
      t === 'zip' ||
      t === 'zipcode' ||
      t === 'postal' ||
      t === 'postalcode' ||
      t === 'postcode'
    )
      stems.add('postal_code');
    else if (
      t === 'phone' ||
      t === 'telephone' ||
      t === 'tel' ||
      t === 'mobile' ||
      t === 'cell' ||
      t === 'fax'
    )
      stems.add('phone');
    else if (t === 'address' || t === 'addr' || t === 'street') stems.add('address');
    else if (t === 'note' || t === 'notes' || t === 'comment' || t === 'comments')
      stems.add('notes');
  }
  return stems;
}

type TypeFamily = 'utf8' | 'int' | 'numeric' | 'date' | 'timestamp' | 'bool' | 'binary' | 'other';

function typeFamilyOf(logicalType: string): TypeFamily {
  const lower = logicalType.trim().toLowerCase();
  if (!lower) return 'other';
  if (lower.includes('timestamp') || lower.includes('datetime')) return 'timestamp';
  if (lower.startsWith('date')) return 'date';
  if (
    lower.includes('utf8') ||
    lower.includes('char') ||
    lower.includes('text') ||
    lower.includes('string')
  )
    return 'utf8';
  if (lower.includes('bool') || lower === 'bit') return 'bool';
  if (
    lower.includes('float') ||
    lower.includes('decimal') ||
    lower.includes('numeric') ||
    lower.includes('double')
  )
    return 'numeric';
  if (lower.includes('int')) return 'int';
  if (lower.includes('bin') || lower.includes('byte') || lower === 'uuid') return 'binary';
  return 'other';
}

function typeCompat(a: TypeFamily, b: TypeFamily): number {
  if (a === 'other' || b === 'other') return 0;
  if (a === b) return 1;
  if (
    (a === 'date' && b === 'timestamp') ||
    (a === 'timestamp' && b === 'date') ||
    (a === 'int' && b === 'numeric') ||
    (a === 'numeric' && b === 'int')
  ) {
    return 0.65;
  }
  return 0;
}

function isSensitive(label: ClassificationLabel | null): boolean {
  return label !== null && label !== 'public';
}

/**
 * Deterministic metadata-only column similarity computation used by the browser mock API handler
 * to mirror `crates/unbak-server/src/privacy.rs::compute_similar_column_groups`.
 */
export function computeMockSimilarColumnGroups(
  columns: readonly ColumnPrivacyStatus[],
  threshold = 0.6,
): SimilarColumnGroup[] {
  if (columns.length < 2) return [];

  const feats = columns.map((col) => {
    const tokens = normalizeTokens(col.column_name);
    return {
      normalizedName: tokens.join('_'),
      stems: extractStems(tokens),
      meaningful: new Set(tokens.filter((t) => t.length >= 2 && !GENERIC_TOKENS.has(t))),
      family: typeFamilyOf(col.logical_type),
      label: col.label,
      detectors: new Set(
        (col.detector ?? '')
          .split('+')
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean),
      ),
    };
  });

  type Edge = {
    score: number;
    exactName: boolean;
    synonym: boolean;
    tokenOverlap: boolean;
    typeMatch: boolean;
    labelMatch: boolean;
    detectorMatch: boolean;
    reasons: string[];
  };

  const adj: Array<Array<{ to: number; edge: Edge }>> = columns.map(() => []);

  for (let i = 0; i < columns.length; i += 1) {
    for (let j = i + 1; j < columns.length; j += 1) {
      if (columns[i]!.table_ref === columns[j]!.table_ref) continue;
      const a = feats[i]!;
      const b = feats[j]!;

      const exactName = a.normalizedName.length > 0 && a.normalizedName === b.normalizedName;
      let sharedStem = false;
      for (const s of a.stems) {
        if (b.stems.has(s)) {
          sharedStem = true;
          break;
        }
      }

      let nameScore = 0;
      let synonym = false;
      let tokenOverlap = false;
      if (exactName) {
        nameScore = 1;
      } else if (sharedStem) {
        nameScore = 0.9;
        synonym = true;
      } else if (a.meaningful.size > 0 && b.meaningful.size > 0) {
        let inter = 0;
        for (const t of a.meaningful) if (b.meaningful.has(t)) inter += 1;
        const union = a.meaningful.size + b.meaningful.size - inter;
        if (inter > 0 && union > 0) {
          nameScore = 0.85 * (inter / union);
          tokenOverlap = true;
        }
      }

      const tc = typeCompat(a.family, b.family);
      const sameSensitiveLabel = a.label !== null && a.label === b.label && isSensitive(a.label);
      const labelScore = sameSensitiveLabel
        ? 1
        : isSensitive(a.label) && isSensitive(b.label)
          ? 0.35
          : 0;

      let sharedDet: string | null = null;
      for (const d of a.detectors) {
        if (b.detectors.has(d)) {
          sharedDet = d;
          break;
        }
      }

      const raw = nameScore * 0.55 + tc * 0.2 + labelScore * 0.15 + (sharedDet ? 0.1 : 0);
      const score = Math.round(Math.min(1, Math.max(0, raw)) * 1000) / 1000;
      if (score < threshold) continue;

      const reasons: string[] = [];
      if (exactName) reasons.push('exact name');
      else if (synonym) reasons.push('token synonym');
      else if (tokenOverlap) reasons.push('shared tokens');
      if (tc > 0) reasons.push(`${a.family} type`);
      if (sameSensitiveLabel && a.label) reasons.push(`${a.label} label`);
      if (sharedDet) reasons.push(`${sharedDet} detector`);

      const edge: Edge = {
        score,
        exactName,
        synonym,
        tokenOverlap,
        typeMatch: tc > 0,
        labelMatch: sameSensitiveLabel,
        detectorMatch: sharedDet !== null,
        reasons,
      };
      adj[i]!.push({ to: j, edge });
      adj[j]!.push({ to: i, edge });
    }
  }

  const visited = new Array<boolean>(columns.length).fill(false);
  const groups: SimilarColumnGroup[] = [];

  for (let start = 0; start < columns.length; start += 1) {
    if (visited[start] || adj[start]!.length === 0) continue;
    const comp: number[] = [];
    const queue: number[] = [start];
    visited[start] = true;
    while (queue.length > 0) {
      const node = queue.shift()!;
      comp.push(node);
      for (const { to } of adj[node]!) {
        if (!visited[to]) {
          visited[to] = true;
          queue.push(to);
        }
      }
    }

    const distinctTables = new Set(comp.map((idx) => columns[idx]!.table_ref));
    if (distinctTables.size < 2) continue;

    const edges: Edge[] = [];
    const members: SimilarColumnMember[] = comp.map((idx) => {
      const col = columns[idx]!;
      let bestScore = 0;
      const reasonSet = new Set<string>();
      for (const { to, edge } of adj[idx]!) {
        if (idx < to) edges.push(edge);
        if (edge.score > bestScore) bestScore = edge.score;
        for (const r of edge.reasons) reasonSet.add(r);
      }
      return {
        schema_name: col.schema_name,
        table_name: col.table_name,
        table_ref: col.table_ref,
        column_name: col.column_name,
        logical_type: col.logical_type,
        table_included: col.table_included,
        label: col.label,
        current_action: col.current_action,
        detector: col.detector,
        similarity_score: bestScore,
        match_reasons: [...reasonSet].sort(),
      };
    });

    members.sort(
      (a, b) =>
        a.table_ref.localeCompare(b.table_ref) || a.column_name.localeCompare(b.column_name),
    );

    const parts: string[] = [];
    if (edges.some((e) => e.synonym)) parts.push('token synonym');
    else if (edges.some((e) => e.exactName)) parts.push('exact column name');
    else if (edges.some((e) => e.tokenOverlap)) parts.push('shared name tokens');

    if (edges.some((e) => e.typeMatch)) {
      const fams = new Set(comp.map((idx) => feats[idx]!.family).filter((f) => f !== 'other'));
      if (fams.size === 1) parts.push(`${[...fams][0]} type`);
      else if (fams.size > 1) parts.push('compatible types');
    }
    const sensitiveLabels = new Set(
      comp
        .map((idx) => columns[idx]!.label)
        .filter((l): l is ClassificationLabel => isSensitive(l)),
    );
    if (edges.some((e) => e.detectorMatch)) {
      parts.push(
        sensitiveLabels.size === 1 ? `${[...sensitiveLabels][0]} detector` : 'matching detector',
      );
    } else if (edges.some((e) => e.labelMatch) && sensitiveLabels.size === 1) {
      parts.push(`${[...sensitiveLabels][0]} classification`);
    }

    const matchReason =
      parts.length === 0
        ? 'Matched by column metadata'
        : parts.length === 1
          ? `Matched by ${parts[0]}`
          : parts.length === 2
            ? `Matched by ${parts[0]} and ${parts[1]}`
            : `Matched by ${parts.slice(0, -1).join(', ')}, and ${parts[parts.length - 1]}`;

    // Deterministic FNV-1a group id for mock mode.
    let hash = 0x811c9dc5;
    const key = members.map((m) => `${m.table_ref}.${m.column_name}`).join('\0');
    for (let k = 0; k < key.length; k += 1) {
      hash ^= key.charCodeAt(k);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }

    groups.push({
      group_id: `sim-${hash.toString(16).padStart(8, '0')}`,
      match_reason: matchReason,
      members,
    });
  }

  groups.sort(
    (a, b) =>
      b.members.length - a.members.length ||
      (a.members[0]?.table_ref ?? '').localeCompare(b.members[0]?.table_ref ?? '') ||
      (a.members[0]?.column_name ?? '').localeCompare(b.members[0]?.column_name ?? '') ||
      a.group_id.localeCompare(b.group_id),
  );

  return groups;
}
