import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  Info,
  LinkHorizontal,
  MapPin,
  RefreshCw,
  ShieldCheck,
  TriangleExclamationPoint,
  X,
} from 'lucide-react';
import { previewPolicyColumns } from '../api/hooks';
import type {
  CatalogTable,
  ClassificationLabel,
  GeoPreviewRow,
  GeoRole,
  PolicyColumnRule,
  PolicyEnvironment,
  PolicyPreviewRequest,
  PolicyTableRule,
  TransformParams,
} from '../api/types';
import { useOptionalSession } from '../context/SessionContext';
import {
  DEFAULT_GEO_GRID_SIZE_KM,
  DEFAULT_GEO_MIN_CELL_COUNT,
  MAX_GEO_GRID_SIZE_KM,
  MAX_GEO_MIN_CELL_COUNT,
  MIN_GEO_GRID_SIZE_KM,
  MIN_LOWER_ENV_GEO_CELL_COUNT,
  validateGeoGroupName,
} from '../lib/transformParams';
import { useTokenizationKeyPicker } from '../lib/useTokenizationKeyPicker';
import {
  ActionButton,
  Checkbox,
  FormErrorSummary,
  FormField,
  Heading,
  OutlinedButton,
  Select,
  SoftDisabledButton,
  Switch,
  TextInput,
} from './FormControls';
import { LiveStatusRegion } from './LiveStatusRegion';
import { QueryBackedSelect } from './PickerQueryState';
import { ScrollableRegion } from './ScrollableRegion';
import { SlideOverDrawer } from './SlideOverDrawer';
import { UnsavedChangesDialog } from './UnsavedChangesDialog';

export interface GeoColumnPairUpdate {
  column: string;
  patch: Partial<PolicyColumnRule>;
}

export interface GeoRuleDrawerProps {
  policyId: string;
  snapshotId: string | null;
  environment: PolicyEnvironment;
  tableRule: PolicyTableRule;
  columnRule: PolicyColumnRule;
  catalogTable?: CatalogTable;
  catalogClassifications?: ReadonlyMap<string, ClassificationLabel>;
  editable: boolean;
  canPreview: boolean;
  onApplyPair: (updates: readonly GeoColumnPairUpdate[]) => void;
  onClose: () => void;
  returnFocusRef?: React.RefObject<HTMLElement | null>;
}

interface PreviewState {
  rows: GeoPreviewRow[] | null;
  warnings: string[];
  error: string | null;
  fetching: boolean;
}

const INITIAL_PREVIEW: PreviewState = {
  rows: null,
  warnings: [],
  error: null,
  fetching: false,
};

const PREVIEW_DEBOUNCE_MS = 280;

const GEO_COMPATIBLE_TYPE_RE = /^(float32|float64|decimal(?:128)?(?:\s*\([^)]*\))?)$/i;

function isGeoCompatibleColumnType(typeName: string | null | undefined): boolean {
  if (!typeName) return false;
  return GEO_COMPATIBLE_TYPE_RE.test(typeName.trim());
}

function inferRoleFromColumnName(colName: string): GeoRole {
  const lower = colName.toLowerCase();
  if (lower.includes('lon') || lower.includes('lng')) {
    return 'longitude';
  }
  return 'latitude';
}

function inferGeoGroupFromColumnName(colName: string): string {
  const stripped = colName
    .replace(/(^|_|-)(lat|latitude|lon|lng|longitude)$/i, '')
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return stripped || 'geo_location';
}

function inferPairedSibling(
  currentCol: string,
  role: GeoRole,
  candidates: readonly string[],
  occupiedColumns: ReadonlySet<string>,
): string {
  const available = candidates.filter((c) => c !== currentCol && !occupiedColumns.has(c));
  const pool = available.length > 0 ? available : candidates.filter((c) => c !== currentCol);
  const targetTokens = role === 'latitude' ? ['lon', 'lng', 'longitude'] : ['lat', 'latitude'];
  const prefix = inferGeoGroupFromColumnName(currentCol).toLowerCase();
  const exactPrefixMatch = pool.find((c) => {
    const lower = c.toLowerCase();
    return lower.startsWith(prefix) && targetTokens.some((tok) => lower.includes(tok));
  });
  if (exactPrefixMatch) return exactPrefixMatch;

  const tokenMatch = pool.find((c) => {
    const lower = c.toLowerCase();
    return targetTokens.some((tok) => lower.includes(tok));
  });
  return tokenMatch ?? pool[0] ?? '';
}

function formatCoordPair(lat: string | null | undefined, lon: string | null | undefined): string {
  if (lat === null || lat === undefined || lon === null || lon === undefined) {
    return 'NULL, NULL';
  }
  return `${lat}, ${lon}`;
}

export function GeoRuleDrawer({
  policyId,
  snapshotId,
  environment,
  tableRule,
  columnRule,
  catalogTable,
  catalogClassifications,
  editable,
  canPreview,
  onApplyPair,
  onClose,
  returnFocusRef,
}: GeoRuleDrawerProps) {
  const titleId = useId();
  const roleId = useId();
  const consistentId = useId();
  const consistentHintId = useId();
  const consistentWithId = useId();
  const preserveNullsId = useId();

  const session = useOptionalSession();
  const canReadKeys = session ? session.hasPermission('keys:read') : false;
  const { tokenizationKeys, keysQueryStatus } = useTokenizationKeyPicker({
    enabled: canReadKeys,
  });

  const initialParams = columnRule.transform_params ?? null;
  const initialRole: GeoRole =
    initialParams?.role === 'latitude' || initialParams?.role === 'longitude'
      ? initialParams.role
      : inferRoleFromColumnName(columnRule.column);
  const initialGroup =
    initialParams?.geo_group?.trim() || inferGeoGroupFromColumnName(columnRule.column);
  const initialKeyName = columnRule.key_name?.trim() ?? '';

  // Discover candidate sibling columns in the same table (strictly Float32, Float64, or Decimal when catalog types are present).
  const { candidateSiblings, typeByCol } = useMemo(() => {
    const types = new Map<string, string>();
    if (catalogTable) {
      for (const col of catalogTable.columns) {
        types.set(col.name, col.logical_type);
      }
    }
    const eligible: string[] = [];
    for (const col of tableRule.columns) {
      if (col.column === columnRule.column) continue;
      const logicalType = types.get(col.column);
      if (!logicalType || isGeoCompatibleColumnType(logicalType)) {
        eligible.push(col.column);
      }
    }
    return { candidateSiblings: eligible, typeByCol: types };
  }, [catalogTable, columnRule.column, tableRule.columns]);

  // Existing geo sibling currently linked to this column in the same geo_group.
  const previousLinkedSibling = useMemo(() => {
    if (columnRule.action !== 'geo') return null;
    const existingGroup = initialParams?.geo_group?.trim();
    if (!existingGroup) return null;
    const oppositeRole: GeoRole = initialRole === 'latitude' ? 'longitude' : 'latitude';
    const linked = tableRule.columns.find(
      (c) =>
        c.column !== columnRule.column &&
        c.action === 'geo' &&
        c.transform_params?.geo_group?.trim() === existingGroup &&
        c.transform_params?.role === oppositeRole,
    );
    return linked?.column ?? null;
  }, [
    columnRule.action,
    columnRule.column,
    initialParams?.geo_group,
    initialRole,
    tableRule.columns,
  ]);

  const existingPairedColumn = useMemo(() => {
    if (previousLinkedSibling && candidateSiblings.includes(previousLinkedSibling)) {
      return previousLinkedSibling;
    }
    const occupied = new Set<string>();
    for (const col of tableRule.columns) {
      if (col.column === columnRule.column || col.column === previousLinkedSibling) continue;
      if (col.action === 'geo' && col.transform_params?.geo_group?.trim()) {
        occupied.add(col.column);
      }
    }
    return inferPairedSibling(columnRule.column, initialRole, candidateSiblings, occupied);
  }, [candidateSiblings, columnRule.column, initialRole, previousLinkedSibling, tableRule.columns]);

  const [role, setRole] = useState<GeoRole>(initialRole);
  const [pairedColumn, setPairedColumn] = useState<string>(existingPairedColumn);
  const [geoGroup, setGeoGroup] = useState<string>(initialGroup);
  const [gridSizeInput, setGridSizeInput] = useState<string>(
    String(initialParams?.grid_size_km ?? DEFAULT_GEO_GRID_SIZE_KM),
  );
  const [minCellInput, setMinCellInput] = useState<string>(
    String(initialParams?.min_cell_count ?? DEFAULT_GEO_MIN_CELL_COUNT),
  );
  const [consistent, setConsistent] = useState<boolean>(Boolean(initialParams?.consistent));
  const [keyName, setKeyName] = useState<string>(initialKeyName);
  const [consistentWith, setConsistentWith] = useState<string>(
    initialParams?.consistent_with?.trim() || '',
  );
  const [preserveNulls, setPreserveNulls] = useState<boolean>(
    initialParams?.preserve_nulls !== false,
  );
  const [confirmDiscardOpen, setConfirmDiscardOpen] = useState(false);
  const [preview, setPreview] = useState<PreviewState>(INITIAL_PREVIEW);
  const [previewNonce, setPreviewNonce] = useState(0);

  const parsedGridSize = Number(gridSizeInput);
  const parsedMinCell = Number(minCellInput);
  const trimmedKeyName = keyName.trim();
  const isUnregisteredKey =
    canReadKeys &&
    !keysQueryStatus?.isLoading &&
    !keysQueryStatus?.error &&
    trimmedKeyName.length > 0 &&
    !tokenizationKeys.some((k) => k.name === trimmedKeyName);

  const unlinkedPreviousSibling =
    previousLinkedSibling && pairedColumn && pairedColumn !== previousLinkedSibling
      ? previousLinkedSibling
      : null;

  const effectiveClassification =
    catalogClassifications?.get(columnRule.column) ?? columnRule.classification ?? null;
  const pairedRule = useMemo(
    () => tableRule.columns.find((c) => c.column === pairedColumn) ?? null,
    [pairedColumn, tableRule.columns],
  );
  const pairedClassification =
    (pairedColumn ? catalogClassifications?.get(pairedColumn) : null) ??
    pairedRule?.classification ??
    null;

  const hasPhiDirect =
    effectiveClassification === 'phi.direct' ||
    effectiveClassification === 'free_text_possible_phi' ||
    pairedClassification === 'phi.direct' ||
    pairedClassification === 'free_text_possible_phi';
  const hasSecret = effectiveClassification === 'secret' || pairedClassification === 'secret';
  const isLowerEnvSafe =
    !hasSecret && (!hasPhiDirect || parsedMinCell >= MIN_LOWER_ENV_GEO_CELL_COUNT);

  const {
    pairedColumnError,
    geoGroupError,
    gridSizeError,
    minCellError,
    keyNameError,
    secretColumnError,
    firstValidationError,
  } = useMemo(() => {
    let nextPairedColumnError: string | null = null;
    if (candidateSiblings.length === 0) {
      nextPairedColumnError = `No compatible Float32, Float64, or Decimal sibling columns exist in ${tableRule.table_name}.`;
    } else if (!pairedColumn) {
      nextPairedColumnError = `Select a paired ${role === 'latitude' ? 'longitude' : 'latitude'} column in ${tableRule.table_name}.`;
    } else if (pairedColumn === columnRule.column) {
      nextPairedColumnError = 'Latitude and longitude must be distinct columns.';
    } else if (pairedColumn !== previousLinkedSibling && pairedRule?.action === 'geo') {
      const otherGroup = pairedRule.transform_params?.geo_group?.trim();
      if (otherGroup) {
        const otherPartner = tableRule.columns.find(
          (c) =>
            c.column !== columnRule.column &&
            c.column !== pairedColumn &&
            c.column !== previousLinkedSibling &&
            c.action === 'geo' &&
            c.transform_params?.geo_group?.trim() === otherGroup,
        );
        if (otherPartner) {
          nextPairedColumnError = `Column ${pairedColumn} is already paired with ${otherPartner.column} in geo group "${otherGroup}". Unlink that pair first or choose another column.`;
        }
      }
    }

    const trimmedGroup = geoGroup.trim();
    let nextGeoGroupError = validateGeoGroupName(geoGroup);
    if (!nextGeoGroupError && trimmedGroup) {
      const conflictingCols = tableRule.columns
        .filter(
          (c) =>
            c.column !== columnRule.column &&
            c.column !== pairedColumn &&
            c.column !== previousLinkedSibling &&
            c.action === 'geo' &&
            c.transform_params?.geo_group?.trim() === trimmedGroup,
        )
        .map((c) => c.column);
      if (conflictingCols.length > 0) {
        nextGeoGroupError = `Geo group "${trimmedGroup}" is already used by ${conflictingCols.join(', ')} in ${tableRule.table_name}.`;
      }
    }

    const nextGridSizeError =
      !Number.isFinite(parsedGridSize) ||
      parsedGridSize < MIN_GEO_GRID_SIZE_KM ||
      parsedGridSize > MAX_GEO_GRID_SIZE_KM
        ? `Grid cell size must be between ${MIN_GEO_GRID_SIZE_KM} and ${MAX_GEO_GRID_SIZE_KM} km.`
        : null;
    const nextMinCellRangeError =
      !Number.isInteger(parsedMinCell) ||
      parsedMinCell < 1 ||
      parsedMinCell > MAX_GEO_MIN_CELL_COUNT
        ? `Minimum records per cell must be an integer between 1 and ${MAX_GEO_MIN_CELL_COUNT.toLocaleString()}.`
        : null;
    const nextSecretColumnError =
      environment === 'lower-env' && hasSecret
        ? 'Blocked in lower-env: Geo coordinate resampling is not allowed on secret columns.'
        : null;
    const nextMinCellPhiError =
      environment === 'lower-env' && hasPhiDirect && parsedMinCell < MIN_LOWER_ENV_GEO_CELL_COUNT
        ? `Lower-env requires minimum records per cell >= ${MIN_LOWER_ENV_GEO_CELL_COUNT} on direct PHI columns.`
        : null;
    const nextMinCellError = nextMinCellRangeError ?? nextMinCellPhiError;

    let nextKeyNameError: string | null = null;
    if (consistent) {
      if (!trimmedKeyName) {
        nextKeyNameError = canReadKeys
          ? 'Select a registered tokenization key when consistent deterministic mode is enabled.'
          : 'Selecting a tokenization key requires the keys:read permission.';
      } else if (isUnregisteredKey) {
        nextKeyNameError = `Key "${trimmedKeyName}" is not a registered workspace tokenization key. Select a registered key.`;
      }
    }

    const nextFirstValidationError =
      nextPairedColumnError ??
      nextGeoGroupError ??
      nextGridSizeError ??
      nextMinCellRangeError ??
      nextSecretColumnError ??
      nextMinCellPhiError ??
      nextKeyNameError;

    return {
      pairedColumnError: nextPairedColumnError,
      geoGroupError: nextGeoGroupError,
      gridSizeError: nextGridSizeError,
      minCellError: nextMinCellError,
      keyNameError: nextKeyNameError,
      secretColumnError: nextSecretColumnError,
      firstValidationError: nextFirstValidationError,
    };
  }, [
    canReadKeys,
    candidateSiblings.length,
    columnRule.column,
    consistent,
    environment,
    geoGroup,
    hasPhiDirect,
    hasSecret,
    isUnregisteredKey,
    pairedColumn,
    pairedRule,
    parsedGridSize,
    parsedMinCell,
    previousLinkedSibling,
    role,
    tableRule.columns,
    tableRule.table_name,
    trimmedKeyName,
  ]);

  const isDirty = useMemo(() => {
    return (
      role !== initialRole ||
      pairedColumn !== existingPairedColumn ||
      geoGroup.trim() !== initialGroup ||
      gridSizeInput !== String(initialParams?.grid_size_km ?? DEFAULT_GEO_GRID_SIZE_KM) ||
      minCellInput !== String(initialParams?.min_cell_count ?? DEFAULT_GEO_MIN_CELL_COUNT) ||
      consistent !== Boolean(initialParams?.consistent) ||
      trimmedKeyName !== initialKeyName ||
      consistentWith.trim() !== (initialParams?.consistent_with?.trim() || '') ||
      preserveNulls !== (initialParams?.preserve_nulls !== false)
    );
  }, [
    consistent,
    consistentWith,
    existingPairedColumn,
    geoGroup,
    gridSizeInput,
    initialGroup,
    initialKeyName,
    initialParams?.consistent,
    initialParams?.consistent_with,
    initialParams?.grid_size_km,
    initialParams?.min_cell_count,
    initialParams?.preserve_nulls,
    initialRole,
    minCellInput,
    pairedColumn,
    preserveNulls,
    role,
    trimmedKeyName,
  ]);

  const buildPairUpdates = useCallback((): GeoColumnPairUpdate[] => {
    const trimmedGroup = geoGroup.trim();
    const oppositeRole: GeoRole = role === 'latitude' ? 'longitude' : 'latitude';
    const baseParams: Omit<TransformParams, 'role'> = {
      geo_group: trimmedGroup,
      grid_size_km: parsedGridSize,
      min_cell_count: parsedMinCell,
      consistent,
      preserve_nulls: preserveNulls,
      ...(consistent && consistentWith.trim() ? { consistent_with: consistentWith.trim() } : {}),
    };
    const nextKey = consistent ? trimmedKeyName : null;

    const updates: GeoColumnPairUpdate[] = [
      {
        column: columnRule.column,
        patch: {
          action: 'geo',
          key_name: nextKey,
          transform_params: {
            ...baseParams,
            role,
          },
        },
      },
    ];
    if (pairedColumn && pairedColumn !== columnRule.column) {
      updates.push({
        column: pairedColumn,
        patch: {
          action: 'geo',
          key_name: nextKey,
          transform_params: {
            ...baseParams,
            role: oppositeRole,
          },
        },
      });
    }
    if (
      unlinkedPreviousSibling &&
      unlinkedPreviousSibling !== columnRule.column &&
      unlinkedPreviousSibling !== pairedColumn
    ) {
      updates.push({
        column: unlinkedPreviousSibling,
        patch: {
          action: 'keep',
          key_name: null,
          transform_params: null,
        },
      });
    }
    return updates;
  }, [
    columnRule.column,
    consistent,
    consistentWith,
    geoGroup,
    pairedColumn,
    parsedGridSize,
    parsedMinCell,
    preserveNulls,
    role,
    trimmedKeyName,
    unlinkedPreviousSibling,
  ]);

  const previewRequest = useMemo<PolicyPreviewRequest | null>(() => {
    if (!canPreview || firstValidationError || !pairedColumn) return null;
    const updates = buildPairUpdates();
    const patchByCol = new Map(updates.map((u) => [u.column, u.patch]));
    const nextColumns = tableRule.columns.map((col) => {
      const patch = patchByCol.get(col.column);
      return patch ? { ...col, ...patch } : col;
    });
    return {
      snapshot_id: snapshotId,
      table_rule: {
        ...tableRule,
        columns: nextColumns,
      },
      column: columnRule.column,
      use_unmasked: false,
    };
  }, [
    buildPairUpdates,
    canPreview,
    columnRule.column,
    firstValidationError,
    pairedColumn,
    snapshotId,
    tableRule,
  ]);

  const previewReqRef = useRef(0);

  useEffect(() => {
    if (!previewRequest) {
      return;
    }
    const reqId = previewReqRef.current + 1;
    previewReqRef.current = reqId;
    const timer = window.setTimeout(() => {
      setPreview((prev) => ({ ...prev, fetching: true, error: null }));
      previewPolicyColumns(policyId, previewRequest)
        .then((resp) => {
          if (previewReqRef.current !== reqId) return;
          const groupTrimmed = geoGroup.trim();
          const matchingRows = (resp.geo_previews ?? []).filter(
            (r) => !groupTrimmed || r.geo_group === groupTrimmed,
          );
          const colWarnings =
            resp.columns.find((c) => c.column === columnRule.column)?.warnings ?? [];
          setPreview({
            rows: matchingRows,
            warnings: colWarnings,
            error: null,
            fetching: false,
          });
        })
        .catch((err: unknown) => {
          if (previewReqRef.current !== reqId) return;
          const message = err instanceof Error ? err.message : 'Unable to load Geo preview.';
          setPreview({
            rows: null,
            warnings: [],
            error: message,
            fetching: false,
          });
        });
    }, PREVIEW_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [columnRule.column, geoGroup, policyId, previewNonce, previewRequest]);

  const activePreview = previewRequest ? preview : INITIAL_PREVIEW;

  const previewStatusMessage = useMemo(() => {
    if (!canPreview || firstValidationError || !pairedColumn || activePreview.error) {
      return '';
    }
    if (activePreview.fetching) {
      return 'Refreshing paired coordinate preview…';
    }
    if (activePreview.rows === null) {
      return '';
    }
    const rowCount = activePreview.rows.length;
    const warningCount = activePreview.warnings.length;
    const warningSuffix =
      warningCount > 0
        ? ` with ${warningCount} ${warningCount === 1 ? 'warning' : 'warnings'}`
        : '';
    if (rowCount === 0) {
      return `Preview loaded with 0 sample rows${warningSuffix}.`;
    }
    const rowLabel =
      rowCount === 1 ? '1 paired coordinate row' : `${rowCount} paired coordinate rows`;
    return `Preview loaded: ${rowLabel}${warningSuffix}.`;
  }, [
    activePreview.error,
    activePreview.fetching,
    activePreview.rows,
    activePreview.warnings.length,
    canPreview,
    firstValidationError,
    pairedColumn,
  ]);

  const handleRequestClose = useCallback(() => {
    if (editable && isDirty) {
      setConfirmDiscardOpen(true);
    } else {
      onClose();
    }
  }, [editable, isDirty, onClose]);

  const handleApply = useCallback(() => {
    if (!editable || firstValidationError) return;
    onApplyPair(buildPairUpdates());
    onClose();
  }, [buildPairUpdates, editable, firstValidationError, onApplyPair, onClose]);

  const siblingColumnsForConsistentWith = useMemo(
    () =>
      tableRule.columns
        .map((c) => c.column)
        .filter((name) => name !== columnRule.column && name !== pairedColumn),
    [columnRule.column, pairedColumn, tableRule.columns],
  );

  const pairedLabel = role === 'latitude' ? 'Paired longitude column' : 'Paired latitude column';

  return (
    <>
      <SlideOverDrawer
        open
        labelledBy={titleId}
        onClose={handleRequestClose}
        returnFocusRef={returnFocusRef}
        widthClassName="max-w-[540px]"
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-outline px-6 py-4">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <MapPin className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
              <Heading id={titleId} level="drawer" className="truncate">
                Configure Geo Rule
              </Heading>
            </div>
            <p className="mt-1 truncate font-mono text-xs text-on-surface-variant">
              {tableRule.schema_name}.{tableRule.table_name}.{columnRule.column}
            </p>
          </div>
          <SoftDisabledButton
            type="button"
            onClick={handleRequestClose}
            aria-label="Close Geo rule drawer"
            className="rounded-lg p-1.5 text-on-surface-variant hover:bg-surface-container hover:text-on-surface"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </SoftDisabledButton>
        </div>

        {/* Body */}
        <ScrollableRegion axis="y" ariaLabelledBy={titleId} className="flex-1 px-6 py-5">
          <div className="space-y-6">
            {/* 1. Paired Coordinate Linking */}
            <section aria-labelledby="geo-section-linking" className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h3
                  id="geo-section-linking"
                  className="text-xs font-semibold tracking-wide text-on-surface-variant uppercase"
                >
                  1. Paired Coordinate Linking
                </h3>
                <span className="inline-flex items-center gap-1 rounded-full bg-primary-container/60 px-2.5 py-0.5 text-[11px] font-medium text-on-primary-container">
                  <LinkHorizontal className="h-3 w-3" aria-hidden="true" />
                  Syncs paired columns on save
                </span>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label
                    htmlFor={roleId}
                    className="mb-1 block text-xs font-medium text-on-surface"
                  >
                    Role
                  </label>
                  <Select
                    id={roleId}
                    value={role}
                    disabled={!editable}
                    className="w-full rounded-md px-3 py-2 text-xs"
                    onChange={(e) => {
                      const nextRole = e.target.value as GeoRole;
                      setRole(nextRole);
                    }}
                  >
                    <option value="latitude">Latitude</option>
                    <option value="longitude">Longitude</option>
                  </Select>
                </div>

                <FormField
                  label={pairedLabel}
                  labelClassName="mb-1 text-on-surface"
                  error={pairedColumnError}
                  errorLive="polite"
                  hint="Only Float32, Float64, and Decimal columns are eligible."
                  hintClassName="text-[11px] text-on-surface-variant"
                >
                  {(controlProps) => (
                    <Select
                      {...controlProps}
                      value={pairedColumn}
                      disabled={!editable || candidateSiblings.length === 0}
                      className="w-full rounded-md px-3 py-2 font-mono text-xs"
                      onChange={(e) => setPairedColumn(e.target.value)}
                    >
                      <option value="">
                        {candidateSiblings.length === 0
                          ? 'No compatible float/decimal columns'
                          : 'Select column…'}
                      </option>
                      {candidateSiblings.map((colName) => {
                        const colType = typeByCol.get(colName);
                        return (
                          <option key={colName} value={colName}>
                            {colType ? `${colName} (${colType})` : colName}
                          </option>
                        );
                      })}
                    </Select>
                  )}
                </FormField>
              </div>

              {unlinkedPreviousSibling && (
                <div
                  role="note"
                  className="flex items-start gap-2.5 rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900"
                >
                  <TriangleExclamationPoint
                    className="mt-0.5 h-4 w-4 shrink-0 text-amber-700"
                    aria-hidden="true"
                  />
                  <span>
                    Re-pairing will unlink previous sibling{' '}
                    <span className="rounded border border-amber-200 bg-white/80 px-1 py-0.5 font-mono text-[11px] font-medium">
                      {unlinkedPreviousSibling}
                    </span>{' '}
                    back to{' '}
                    <span className="rounded border border-amber-200 bg-white/80 px-1 py-0.5 font-medium">
                      Keep
                    </span>{' '}
                    on apply so no orphaned Geo column remains.
                  </span>
                </div>
              )}

              <FormField
                label="Geo group name"
                labelClassName="mb-1 text-on-surface"
                error={geoGroupError}
                errorLive="polite"
                hint={
                  <>
                    Links this {role} column with{' '}
                    <span className="font-mono">{pairedColumn || 'its paired column'}</span> into
                    one two-pass spatial grid.
                  </>
                }
                hintClassName="text-xs text-on-surface-variant"
              >
                {(controlProps) => (
                  <TextInput
                    {...controlProps}
                    value={geoGroup}
                    disabled={!editable}
                    placeholder="patient_home"
                    className="w-full rounded-md px-3 py-2 font-mono text-xs"
                    onChange={(e) => setGeoGroup(e.target.value)}
                  />
                )}
              </FormField>
            </section>

            {/* 2. Two-Pass Spatial Grid Privacy */}
            <section
              aria-labelledby="geo-section-grid"
              className="space-y-3 border-t border-outline-variant pt-5"
            >
              <h3
                id="geo-section-grid"
                className="text-xs font-semibold tracking-wide text-on-surface-variant uppercase"
              >
                2. Two-Pass Spatial Grid Privacy
              </h3>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <FormField
                  label="Grid cell size (km)"
                  labelClassName="mb-1 text-on-surface"
                  error={gridSizeError}
                  errorLive="polite"
                >
                  {(controlProps) => (
                    <TextInput
                      {...controlProps}
                      type="number"
                      step="0.1"
                      min={MIN_GEO_GRID_SIZE_KM}
                      max={MAX_GEO_GRID_SIZE_KM}
                      value={gridSizeInput}
                      disabled={!editable}
                      className="w-full rounded-md px-3 py-2 font-mono text-xs"
                      onChange={(e) => setGridSizeInput(e.target.value)}
                    />
                  )}
                </FormField>

                <FormField
                  label="Minimum records per cell"
                  labelClassName="mb-1 text-on-surface"
                  error={minCellError}
                  errorLive="polite"
                >
                  {(controlProps) => (
                    <TextInput
                      {...controlProps}
                      type="number"
                      step="1"
                      min={1}
                      max={MAX_GEO_MIN_CELL_COUNT}
                      value={minCellInput}
                      disabled={!editable}
                      className="w-full rounded-md px-3 py-2 font-mono text-xs"
                      onChange={(e) => setMinCellInput(e.target.value)}
                    />
                  )}
                </FormField>
              </div>

              {secretColumnError ? (
                <FormErrorSummary error={secretColumnError} />
              ) : !firstValidationError && isLowerEnvSafe ? (
                <div className="flex items-start gap-2.5 rounded-lg border border-primary/25 bg-primary-container/35 px-3.5 py-2.5 text-xs text-on-primary-container">
                  <ShieldCheck
                    className="mt-0.5 h-4 w-4 shrink-0 text-primary"
                    aria-hidden="true"
                  />
                  <span>
                    Lower-env safe: sparse cells with fewer than {parsedMinCell} records resample
                    from the nearest qualifying {parsedGridSize} km grid.
                  </span>
                </div>
              ) : !firstValidationError ? (
                <div className="flex items-start gap-2.5 rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900">
                  <Info className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" aria-hidden="true" />
                  <span>
                    {hasSecret
                      ? 'Not lower-env safe: Geo coordinate resampling is not allowed on secret columns in lower-env policies.'
                      : `Not lower-env safe: direct PHI columns require at least ${MIN_LOWER_ENV_GEO_CELL_COUNT} records per cell in lower-env policies.`}
                  </span>
                </div>
              ) : null}
            </section>

            {/* 3. Consistency & Nulls */}
            <section
              aria-labelledby="geo-section-consistency"
              className="space-y-3 border-t border-outline-variant pt-5"
            >
              <h3
                id="geo-section-consistency"
                className="text-xs font-semibold tracking-wide text-on-surface-variant uppercase"
              >
                3. Consistency &amp; Nulls
              </h3>

              <div className="flex items-center justify-between gap-3 rounded-lg border border-outline-variant bg-surface-container-low px-3.5 py-2.5">
                <div className="min-w-0">
                  <label
                    htmlFor={consistentId}
                    className="block text-xs font-medium text-on-surface"
                  >
                    Consistent (deterministic HMAC-SHA256)
                  </label>
                  <p id={consistentHintId} className="text-[11px] text-on-surface-variant">
                    Repeat the same resampled coordinate pair across runs for identical entity keys.
                  </p>
                </div>
                <Switch
                  id={consistentId}
                  checked={consistent}
                  disabled={!editable}
                  aria-describedby={consistentHintId}
                  onClick={() => setConsistent((prev) => !prev)}
                />
              </div>

              {consistent && (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <FormField
                    label="Tokenization key"
                    labelClassName="mb-1 text-on-surface"
                    error={keyNameError}
                    errorLive="polite"
                    hint={
                      canReadKeys
                        ? tokenizationKeys.length === 0 &&
                          !keysQueryStatus?.isLoading &&
                          !keysQueryStatus?.error
                          ? 'No registered tokenization keys exist in this workspace.'
                          : 'Registered workspace tokenization key'
                        : trimmedKeyName
                          ? 'Read-only: requires keys:read permission to change tokenization keys.'
                          : 'Requires keys:read permission to browse and select tokenization keys.'
                    }
                    hintClassName="text-[11px] text-on-surface-variant"
                  >
                    {(controlProps) =>
                      canReadKeys ? (
                        <QueryBackedSelect
                          {...controlProps}
                          value={keyName}
                          disabled={!editable}
                          isLoading={keysQueryStatus?.isLoading}
                          error={keysQueryStatus?.error}
                          isFetching={keysQueryStatus?.isFetching}
                          onRetry={keysQueryStatus?.onRetry}
                          loadingLabel="Loading tokenization keys…"
                          errorTitle="Could not load tokenization keys"
                          className="w-full rounded-md px-3 py-2 font-mono text-xs"
                          onChange={(e) => setKeyName(e.target.value)}
                        >
                          <option value="">Select tokenization key…</option>
                          {isUnregisteredKey && (
                            <option value={trimmedKeyName}>{trimmedKeyName} (unregistered)</option>
                          )}
                          {tokenizationKeys.map((k) => (
                            <option key={k.id} value={k.name}>
                              {k.name} (v{k.version})
                            </option>
                          ))}
                        </QueryBackedSelect>
                      ) : (
                        <TextInput
                          {...controlProps}
                          value={keyName}
                          readOnly
                          disabled
                          placeholder="Requires keys:read permission"
                          className="w-full rounded-md px-3 py-2 font-mono text-xs"
                        />
                      )
                    }
                  </FormField>
                  <div>
                    <label
                      htmlFor={consistentWithId}
                      className="mb-1 block text-xs font-medium text-on-surface"
                    >
                      Consistent with (optional)
                    </label>
                    <Select
                      id={consistentWithId}
                      value={consistentWith}
                      disabled={!editable}
                      className="w-full rounded-md px-3 py-2 font-mono text-xs"
                      onChange={(e) => setConsistentWith(e.target.value)}
                    >
                      <option value="">Table entity key (default)</option>
                      {siblingColumnsForConsistentWith.map((colName) => (
                        <option key={colName} value={colName}>
                          {colName}
                        </option>
                      ))}
                    </Select>
                  </div>
                </div>
              )}

              <div className="flex items-start gap-2.5 pt-1">
                <Checkbox
                  id={preserveNullsId}
                  checked={preserveNulls}
                  disabled={!editable}
                  onChange={(e) => setPreserveNulls(e.target.checked)}
                />
                <label htmlFor={preserveNullsId} className="text-xs text-on-surface">
                  Preserve nulls — emit <span className="font-mono">NULL</span> on both latitude and
                  longitude when either input coordinate is <span className="font-mono">NULL</span>.
                </label>
              </div>
            </section>

            {/* 4. Live Paired Preview */}
            <section
              aria-labelledby="geo-section-preview"
              className="space-y-3 border-t border-outline-variant pt-5"
            >
              <div className="flex items-center justify-between gap-2">
                <h3
                  id="geo-section-preview"
                  className="text-xs font-semibold tracking-wide text-on-surface-variant uppercase"
                >
                  4. Live Paired Preview
                </h3>
                {canPreview && (
                  <OutlinedButton
                    type="button"
                    size="sm"
                    disabled={Boolean(firstValidationError)}
                    pending={activePreview.fetching}
                    pendingAriaLabel="Refreshing preview"
                    onClick={() => setPreviewNonce((n) => n + 1)}
                  >
                    <RefreshCw
                      className={`h-3.5 w-3.5 ${activePreview.fetching ? 'animate-spin' : ''}`}
                      aria-hidden="true"
                    />
                    Refresh preview
                  </OutlinedButton>
                )}
              </div>

              <LiveStatusRegion
                variant="inline"
                tone="info"
                message={previewStatusMessage}
                className="text-xs text-on-surface-variant"
              />

              {!canPreview ? (
                <p className="rounded-lg border border-outline-variant bg-surface-container-low px-3.5 py-3 text-xs text-on-surface-variant">
                  Preview permission is required to inspect live resampled coordinate pairs.
                </p>
              ) : activePreview.error ? (
                <FormErrorSummary error={activePreview.error} />
              ) : activePreview.rows && activePreview.rows.length > 0 ? (
                <ScrollableRegion ariaLabel="Live paired coordinate preview">
                  <table
                    aria-label="Live paired coordinate preview"
                    className="w-full border-collapse text-left text-xs"
                  >
                    <thead>
                      <tr className="border-b border-outline-variant bg-surface-container-low text-[11px] font-medium text-on-surface-variant">
                        <th scope="col" className="px-3 py-2">
                          Original (lat, lon)
                        </th>
                        <th scope="col" className="px-3 py-2">
                          Masked (lat, lon)
                        </th>
                        <th scope="col" className="px-3 py-2">
                          Cell Status
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-outline-variant/60">
                      {activePreview.rows.map((row, idx) => (
                        <tr key={`${row.geo_group}-${idx}`} className="bg-surface">
                          <td className="px-3 py-2 font-mono text-[11px] text-on-surface-variant">
                            {formatCoordPair(row.original_lat, row.original_lon)}
                          </td>
                          <td className="px-3 py-2 font-mono text-[11px] font-medium text-on-surface">
                            {formatCoordPair(row.masked_lat, row.masked_lon)}
                          </td>
                          <td className="px-3 py-2">
                            <span
                              className={
                                row.is_fallback
                                  ? 'inline-flex items-center rounded-full bg-amber-100 px-2.5 py-0.5 text-[11px] font-medium text-amber-900'
                                  : row.target_cell_count > 0
                                    ? 'inline-flex items-center rounded-full bg-primary-container/60 px-2.5 py-0.5 text-[11px] font-medium text-on-primary-container'
                                    : 'inline-flex items-center rounded-full bg-surface-container px-2.5 py-0.5 text-[11px] font-medium text-on-surface-variant'
                              }
                            >
                              {row.cell_status}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </ScrollableRegion>
              ) : (
                <p className="rounded-lg border border-outline-variant bg-surface-container-low px-3.5 py-3 text-xs text-on-surface-variant">
                  {activePreview.fetching
                    ? 'Running two-pass spatial grid preview…'
                    : 'Configure a paired coordinate column to preview resampled locations.'}
                </p>
              )}

              <div aria-live="polite" aria-atomic="true">
                {activePreview.warnings.length > 0 && (
                  <ul className="space-y-1 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                    {activePreview.warnings.map((w) => (
                      <li key={w}>• {w}</li>
                    ))}
                  </ul>
                )}
              </div>
            </section>
          </div>
        </ScrollableRegion>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2.5 border-t border-outline bg-surface-container-lowest px-6 py-3.5">
          <OutlinedButton type="button" onClick={handleRequestClose}>
            Cancel
          </OutlinedButton>
          <ActionButton
            type="button"
            disabled={!editable || Boolean(firstValidationError)}
            onClick={handleApply}
          >
            Apply to both columns
          </ActionButton>
        </div>
      </SlideOverDrawer>

      <UnsavedChangesDialog
        open={confirmDiscardOpen}
        title="Discard Geo rule changes?"
        description="You have unsaved changes to this paired Geo coordinate configuration."
        canSave={editable && !firstValidationError}
        saveDisabledReason={firstValidationError ?? undefined}
        saving={false}
        saveError={null}
        onStay={() => setConfirmDiscardOpen(false)}
        onDiscard={() => {
          setConfirmDiscardOpen(false);
          onClose();
        }}
        onSaveAndContinue={() => {
          setConfirmDiscardOpen(false);
          handleApply();
        }}
      />
    </>
  );
}
