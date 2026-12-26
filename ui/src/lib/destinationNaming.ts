import type { DestinationNamespaceMode, Pipeline, SinkRecord } from '../api/types';

export const SOURCE_NAMESPACE_TOKEN = '${SOURCE_NAMESPACE}';
export const MAX_IDENT_LEN = 255;

const STRICT_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PREFIX_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export type DestinationSinkKind = 'clickhouse' | 'iceberg';

export interface SourceTableRef {
  schema_name: string;
  table_name: string;
}

export interface DestinationNamingDraft {
  mode: DestinationNamespaceMode | null;
  format: string;
  tablePrefix: string;
}

export interface ResolvedDestinationRow {
  sourceSchema: string;
  sourceTable: string;
  destinationNamespace: string;
  destinationTable: string;
  error: string | null;
}

export interface DestinationCollision {
  target: string;
  pipelineId: string;
  pipelineName: string;
  policyId: string;
  policyVersion: number;
}

export interface IntraPipelineDuplicate {
  target: string;
  sourceTables: string[];
}

export interface DestinationCollisionReport {
  crossPipelineCollisions: DestinationCollision[];
  intraPipelineDuplicates: IntraPipelineDuplicate[];
  checkedSiblingCount: number;
  uncheckedSiblingCount: number;
  totalSiblingCount: number;
}

export interface SiblingDestinationIndex {
  collisionsByTarget: ReadonlyMap<string, readonly DestinationCollision[]>;
  checkedSiblingCount: number;
  uncheckedSiblingCount: number;
  totalSiblingCount: number;
}

export interface DestinationNamingValidation {
  formatError: string | null;
  prefixError: string | null;
  rowErrors: string[];
  isValid: boolean;
}

export function sinkKindFromRecord(
  sink: SinkRecord | null | undefined,
): DestinationSinkKind | null {
  if (!sink) return null;
  return sink.kind.toLowerCase() === 'iceberg' ? 'iceberg' : 'clickhouse';
}

function defaultNamespaceModeForSinkKind(sinkKind: DestinationSinkKind): DestinationNamespaceMode {
  return sinkKind === 'iceberg' ? 'source_defined' : 'destination_defined';
}

export function defaultNamespaceModeForSink(
  sink: SinkRecord | null | undefined,
): DestinationNamespaceMode | null {
  const kind = sinkKindFromRecord(sink);
  return kind ? defaultNamespaceModeForSinkKind(kind) : null;
}

export function sinkDefaultNamespace(sink: SinkRecord | null | undefined): string {
  const cfg = sink?.config;
  if (cfg && typeof cfg === 'object' && !Array.isArray(cfg)) {
    const rec = cfg as Record<string, unknown>;
    for (const key of ['database', 'default_database', 'namespace', 'default_namespace']) {
      const val = rec[key];
      if (typeof val === 'string' && val.trim().length > 0) {
        return val.trim();
      }
    }
  }
  return 'default';
}

function hasPathTraversalOrUnsafeChars(value: string): boolean {
  return (
    value.includes('..') ||
    value.includes('/') ||
    value.includes('\\') ||
    value.includes(';') ||
    value.includes("'") ||
    value.includes('"') ||
    value.includes('`') ||
    /\s/.test(value)
  );
}

export function validateIdentifier(value: string, label: string): string | null {
  if (!value) {
    return `${label} must not be empty.`;
  }
  if (hasPathTraversalOrUnsafeChars(value)) {
    return `${label} contains forbidden characters or path traversal.`;
  }
  if (value.length > MAX_IDENT_LEN) {
    return `${label} exceeds maximum identifier length (${MAX_IDENT_LEN} characters).`;
  }
  if (!STRICT_IDENT_RE.test(value)) {
    return `${label} must start with a letter or underscore and contain only letters, digits, and underscores.`;
  }
  return null;
}

export function validateNamespaceFormat(
  mode: DestinationNamespaceMode | null,
  rawFormat: string,
): string | null {
  if (mode !== 'custom') return null;
  const trimmed = rawFormat.trim();
  if (!trimmed) {
    return 'Namespace format is required for custom template mode.';
  }
  if (hasPathTraversalOrUnsafeChars(trimmed)) {
    return 'Namespace format contains forbidden SQL or path characters.';
  }
  const stripped = trimmed.split(SOURCE_NAMESPACE_TOKEN).join('source_ns');
  if (stripped.includes('$') || stripped.includes('{') || stripped.includes('}')) {
    return `Only the ${SOURCE_NAMESPACE_TOKEN} token is supported in namespace format.`;
  }
  return validateIdentifier(stripped, 'Namespace format');
}

export function validateTablePrefix(rawPrefix: string): string | null {
  const trimmed = rawPrefix.trim();
  if (!trimmed) return null;
  if (hasPathTraversalOrUnsafeChars(trimmed)) {
    return 'Table prefix contains forbidden SQL or path characters.';
  }
  if (trimmed.length >= MAX_IDENT_LEN) {
    return `Table prefix must be shorter than ${MAX_IDENT_LEN} characters.`;
  }
  if (!PREFIX_RE.test(trimmed)) {
    return 'Table prefix must start with a letter or underscore and contain only letters, digits, and underscores.';
  }
  return null;
}

export function resolveDestinationTarget(
  source: SourceTableRef,
  draft: DestinationNamingDraft,
  sinkDefaultNs: string,
  sinkKind: DestinationSinkKind | null,
): ResolvedDestinationRow {
  const sourceSchema = source.schema_name.trim();
  const sourceTable = source.table_name.trim();
  const fallbackNs = sinkDefaultNs.trim() || 'default';
  const effectiveSourceNs = sourceSchema || fallbackNs;
  const prefix = draft.tablePrefix.trim();

  let namespace: string;
  if (draft.mode === null) {
    namespace = '';
  } else if (draft.mode === 'destination_defined') {
    namespace = fallbackNs;
  } else if (draft.mode === 'source_defined') {
    namespace = effectiveSourceNs;
  } else {
    const fmt = draft.format.trim();
    namespace = fmt ? fmt.split(SOURCE_NAMESPACE_TOKEN).join(effectiveSourceNs) : '';
  }

  let baseTable = sourceTable;
  if (
    sinkKind === 'clickhouse' &&
    draft.mode === 'destination_defined' &&
    sourceSchema &&
    sourceSchema !== fallbackNs
  ) {
    baseTable = `${sourceSchema}_${sourceTable}`;
  }
  const table = prefix ? `${prefix}${baseTable}` : baseTable;

  const nsErr = draft.mode === null ? null : validateIdentifier(namespace, 'Resolved namespace');
  const tblErr = validateIdentifier(table, 'Resolved table name');
  const error = nsErr ?? tblErr;

  return {
    sourceSchema,
    sourceTable,
    destinationNamespace: namespace,
    destinationTable: table,
    error,
  };
}

export function validateDestinationNamingDraft(
  draft: DestinationNamingDraft,
  tables: readonly SourceTableRef[],
  sinkDefaultNs: string,
  sinkKind: DestinationSinkKind | null,
  resolvedRows?: readonly ResolvedDestinationRow[],
): DestinationNamingValidation {
  const formatError = validateNamespaceFormat(draft.mode, draft.format);
  const prefixError = validateTablePrefix(draft.tablePrefix);
  const rowErrors: string[] = [];

  if (!formatError && !prefixError) {
    for (let i = 0; i < tables.length; i += 1) {
      const table = tables[i];
      if (!table) continue;
      const resolved =
        resolvedRows?.[i] ?? resolveDestinationTarget(table, draft, sinkDefaultNs, sinkKind);
      if (resolved.error) {
        rowErrors.push(`${table.schema_name}.${table.table_name}: ${resolved.error}`);
      }
    }
  }

  return {
    formatError,
    prefixError,
    rowErrors,
    isValid: formatError === null && prefixError === null && rowErrors.length === 0,
  };
}

export function buildSiblingDestinationIndex(
  sinkId: string | null | undefined,
  sinkDefaultNs: string,
  sinkKind: DestinationSinkKind | null,
  otherPipelines: readonly Pipeline[],
  policyTablesByKey: ReadonlyMap<string, readonly SourceTableRef[]>,
  currentPipelineId?: string,
): SiblingDestinationIndex {
  const collisionsByTarget = new Map<string, DestinationCollision[]>();
  if (!sinkId) {
    return {
      collisionsByTarget,
      checkedSiblingCount: 0,
      uncheckedSiblingCount: 0,
      totalSiblingCount: 0,
    };
  }

  const seen = new Set<string>();
  let checkedSiblingCount = 0;
  let uncheckedSiblingCount = 0;

  for (const pipe of otherPipelines) {
    if (pipe.sink_id !== sinkId) continue;
    if (currentPipelineId && pipe.id === currentPipelineId) continue;

    const key = `${pipe.policy_id}:${pipe.policy_version}`;
    const otherTables = policyTablesByKey.get(key);
    if (otherTables === undefined) {
      uncheckedSiblingCount += 1;
      continue;
    }
    checkedSiblingCount += 1;

    const otherDraft: DestinationNamingDraft = {
      mode:
        pipe.destination_namespace_mode ??
        (sinkKind ? defaultNamespaceModeForSinkKind(sinkKind) : null),
      format: pipe.destination_namespace_format ?? '',
      tablePrefix: pipe.destination_table_prefix ?? '',
    };

    for (const table of otherTables) {
      const resolved = resolveDestinationTarget(table, otherDraft, sinkDefaultNs, sinkKind);
      if (resolved.error) continue;
      const fq = `${resolved.destinationNamespace}.${resolved.destinationTable}`;
      const dedup = `${pipe.id}:${fq}`;
      if (seen.has(dedup)) continue;
      seen.add(dedup);
      const collision: DestinationCollision = {
        target: fq,
        pipelineId: pipe.id,
        pipelineName: pipe.name,
        policyId: pipe.policy_id,
        policyVersion: pipe.policy_version,
      };
      const existing = collisionsByTarget.get(fq);
      if (existing) {
        existing.push(collision);
      } else {
        collisionsByTarget.set(fq, [collision]);
      }
    }
  }

  return {
    collisionsByTarget,
    checkedSiblingCount,
    uncheckedSiblingCount,
    totalSiblingCount: checkedSiblingCount + uncheckedSiblingCount,
  };
}

export function detectDestinationCollisions(
  resolvedRows: readonly ResolvedDestinationRow[],
  sinkId: string | null | undefined,
  sinkDefaultNs: string,
  sinkKind: DestinationSinkKind | null,
  otherPipelines: readonly Pipeline[],
  policyTablesByKey: ReadonlyMap<string, readonly SourceTableRef[]>,
  currentPipelineId?: string,
  siblingIndex?: SiblingDestinationIndex,
): DestinationCollisionReport {
  const sourcesByTarget = new Map<string, string[]>();
  for (const row of resolvedRows) {
    if (row.error || !row.destinationNamespace) continue;
    const fq = `${row.destinationNamespace}.${row.destinationTable}`;
    const sourceLabel = row.sourceSchema
      ? `${row.sourceSchema}.${row.sourceTable}`
      : row.sourceTable;
    const existing = sourcesByTarget.get(fq);
    if (existing) {
      existing.push(sourceLabel);
    } else {
      sourcesByTarget.set(fq, [sourceLabel]);
    }
  }

  const intraPipelineDuplicates: IntraPipelineDuplicate[] = [];
  for (const [target, sourceTables] of sourcesByTarget) {
    if (sourceTables.length > 1) {
      intraPipelineDuplicates.push({ target, sourceTables });
    }
  }

  if (!sinkId) {
    return {
      crossPipelineCollisions: [],
      intraPipelineDuplicates,
      checkedSiblingCount: 0,
      uncheckedSiblingCount: 0,
      totalSiblingCount: 0,
    };
  }

  const index =
    siblingIndex ??
    buildSiblingDestinationIndex(
      sinkId,
      sinkDefaultNs,
      sinkKind,
      otherPipelines,
      policyTablesByKey,
      currentPipelineId,
    );

  const crossPipelineCollisions: DestinationCollision[] = [];
  if (sourcesByTarget.size > 0 && index.collisionsByTarget.size > 0) {
    for (const target of sourcesByTarget.keys()) {
      const matches = index.collisionsByTarget.get(target);
      if (matches) {
        crossPipelineCollisions.push(...matches);
      }
    }
  }

  return {
    crossPipelineCollisions,
    intraPipelineDuplicates,
    checkedSiblingCount: index.checkedSiblingCount,
    uncheckedSiblingCount: index.uncheckedSiblingCount,
    totalSiblingCount: index.totalSiblingCount,
  };
}
