import { useId, useMemo, useRef, useState } from 'react';
import { TriangleExclamationPoint } from 'lucide-react';
import { errorMessage } from '../api/client';
import { usePipelines, usePipelineWatermarks, useResetPipelineTableWatermark } from '../api/hooks';
import type {
  CatalogTable,
  IncrementalWriteStrategy,
  PolicyIncrementalConfig,
  PolicyTableRule,
} from '../api/types';
import { useSession } from '../context/SessionContext';
import { formatNumber } from '../lib/format';
import { FieldError, Select } from './FormControls';
import { InlineConfirmAction } from './InlineConfirmAction';
import { LiveStatusRegion } from './LiveStatusRegion';

const ORDERABLE_WATERMARK_TYPES = new Set([
  'int8',
  'int16',
  'int32',
  'int64',
  'uint8',
  'date32',
  'date',
  'timestamp_microsecond',
  'timestamp_nanosecond',
  'timestamp[us]',
  'timestamp[ns]',
  'timestamp',
]);

/** Returns true if a catalog column's logical type is an orderable watermark type. */
export function isOrderableWatermarkType(logicalType: string): boolean {
  const normalized = logicalType.trim().toLowerCase();
  if (ORDERABLE_WATERMARK_TYPES.has(normalized)) return true;
  if (normalized.startsWith('timestamp[')) return true;
  return false;
}

/** Build a sensible default `PolicyIncrementalConfig` for a catalog table. */
export function defaultIncrementalConfig(
  catalog: CatalogTable | undefined,
): PolicyIncrementalConfig {
  const orderable = (catalog?.columns ?? []).filter((c) =>
    isOrderableWatermarkType(c.logical_type),
  );
  const preferred =
    orderable.find(
      (c) =>
        c.logical_type.toLowerCase().includes('timestamp') ||
        c.logical_type.toLowerCase().includes('date'),
    ) ?? orderable[0];
  const hasPk = (catalog?.primary_key.length ?? 0) > 0;
  return {
    watermark_column: preferred?.name ?? '',
    write_strategy: hasPk ? 'upsert' : 'append_only',
    lookback_seconds: 300,
  };
}

function formatWatermarkValue(raw: string): string {
  // Format ISO-8601 UTC timestamps cleanly as "YYYY-MM-DD HH:MM:SS UTC" to match control-plane display.
  const isoMatch = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})(?:\.\d+)?Z$/.exec(raw.trim());
  if (isoMatch) {
    return `${isoMatch[1]} ${isoMatch[2]} UTC`;
  }
  return raw;
}

export interface IncrementalTableModeConfigProps {
  policyId: string;
  rule: PolicyTableRule;
  catalog: CatalogTable | undefined;
  editable: boolean;
  onChange: (next: PolicyIncrementalConfig) => void;
}

export function IncrementalTableModeConfig({
  policyId,
  rule,
  catalog,
  editable,
  onChange,
}: IncrementalTableModeConfigProps) {
  const { hasPermission } = useSession();
  const canReadCatalog = hasPermission('catalog:read');
  const canManagePipelines = hasPermission('pipelines:manage');
  const [resetMessage, setResetMessage] = useState<{
    tone: 'success' | 'error';
    text: string;
  } | null>(null);

  const config: PolicyIncrementalConfig = useMemo(
    () => rule.incremental ?? defaultIncrementalConfig(catalog),
    [rule.incremental, catalog],
  );

  const orderableColumns = useMemo(
    () => (catalog?.columns ?? []).filter((c) => isOrderableWatermarkType(c.logical_type)),
    [catalog],
  );

  const selectedColumn = useMemo(
    () => catalog?.columns.find((c) => c.name === config.watermark_column) ?? null,
    [catalog, config.watermark_column],
  );

  const primaryKey = catalog?.primary_key ?? [];
  const hasPrimaryKey = primaryKey.length > 0;

  // Query pipelines bound to this policy so we can display and reset the committed watermark.
  const pipelinesQuery = usePipelines({ enabled: canReadCatalog && Boolean(policyId) });
  const boundPipelines = useMemo(
    () => (pipelinesQuery.data ?? []).filter((p) => p.policy_id === policyId),
    [pipelinesQuery.data, policyId],
  );
  const [selectedPipelineId, setSelectedPipelineId] = useState<string | null>(null);
  const activePipeline = useMemo(() => {
    if (boundPipelines.length === 0) return null;
    if (selectedPipelineId) {
      const matched = boundPipelines.find((p) => p.id === selectedPipelineId);
      if (matched) return matched;
    }
    return boundPipelines[0] ?? null;
  }, [boundPipelines, selectedPipelineId]);

  const watermarksQuery = usePipelineWatermarks(activePipeline?.id ?? null, {
    enabled: canReadCatalog && Boolean(activePipeline?.id),
  });
  const resetMutation = useResetPipelineTableWatermark();

  const tableWatermark = useMemo(
    () =>
      (watermarksQuery.data?.items ?? []).find(
        (w) => w.schema_name === rule.schema_name && w.table_name === rule.table_name,
      ) ?? null,
    [watermarksQuery.data, rule.schema_name, rule.table_name],
  );

  const handleStrategyChange = (strategy: IncrementalWriteStrategy) => {
    if (!editable) return;
    onChange({ ...config, write_strategy: strategy });
  };

  const handleLookbackChange = (raw: string) => {
    if (!editable) return;
    if (raw.trim() === '') {
      onChange({ ...config, lookback_seconds: null });
      return;
    }
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isNaN(parsed) && parsed >= 0) {
      onChange({ ...config, lookback_seconds: parsed });
    }
  };

  const handleResetWatermark = async () => {
    if (!activePipeline) return;
    setResetMessage(null);
    try {
      await resetMutation.mutateAsync({
        pipelineId: activePipeline.id,
        schema: rule.schema_name,
        table: rule.table_name,
      });
      setResetMessage({
        tone: 'success',
        text: `Watermark cleared for ${rule.schema_name}.${rule.table_name}. The next run will perform an initial full load.`,
      });
    } catch (err) {
      setResetMessage({
        tone: 'error',
        text: errorMessage(err, 'Failed to reset table watermark.'),
      });
    }
  };

  const idPrefix = useId();
  const resetStatusRef = useRef<HTMLDivElement | null>(null);
  const watermarkSelectId = `incremental-watermark-col-${rule.schema_name}-${rule.table_name}`;
  const lookbackInputId = `incremental-lookback-${rule.schema_name}-${rule.table_name}`;
  const watermarkHelperId = `${idPrefix}-watermark-helper`;
  const noOrderableColumnsErrorId = `${idPrefix}-no-orderable-columns-error`;
  const nullableWatermarkWarningId = `${idPrefix}-nullable-watermark-warning`;
  const writeStrategyHelperId = `${idPrefix}-write-strategy-helper`;
  const missingPrimaryKeyErrorId = `${idPrefix}-missing-pk-error`;

  const hasNoOrderableColumns = orderableColumns.length === 0;
  const isInvalidSelectedColumn = Boolean(
    config.watermark_column && !orderableColumns.some((c) => c.name === config.watermark_column),
  );
  const isNullableWatermark = Boolean(selectedColumn?.nullable);
  const isMissingPrimaryKeyForUpsert = config.write_strategy === 'upsert' && !hasPrimaryKey;
  const watermarkDescribedBy = [
    watermarkHelperId,
    hasNoOrderableColumns ? noOrderableColumnsErrorId : null,
    isNullableWatermark ? nullableWatermarkWarningId : null,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div data-testid="incremental-config-panel" className="space-y-4 pt-1">
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {/* Column 1: Watermark column */}
        <div className="space-y-1.5">
          <label htmlFor={watermarkSelectId} className="block text-xs font-medium text-slate-800">
            Watermark column
          </label>
          <Select
            id={watermarkSelectId}
            aria-label="Watermark column"
            disabled={!editable || hasNoOrderableColumns}
            invalid={hasNoOrderableColumns || isInvalidSelectedColumn}
            aria-describedby={watermarkDescribedBy}
            value={config.watermark_column}
            onChange={(e) => onChange({ ...config, watermark_column: e.target.value })}
            className="w-full rounded-lg px-2.5 py-1.5 font-mono text-xs"
          >
            {hasNoOrderableColumns && <option value="">No orderable columns available</option>}
            {isInvalidSelectedColumn && (
              <option value={config.watermark_column}>
                {config.watermark_column} (invalid type)
              </option>
            )}
            {orderableColumns.map((col) => (
              <option key={col.name} value={col.name}>
                {col.name} ({col.native_type || col.logical_type})
              </option>
            ))}
          </Select>
          <p id={watermarkHelperId} className="text-[11px] text-slate-500">
            Tracks source high-watermark in control plane
          </p>
          <FieldError
            id={noOrderableColumnsErrorId}
            live="alert"
            error={
              hasNoOrderableColumns
                ? 'No orderable integer, date, or timestamp columns were found in the catalog.'
                : null
            }
            className="mt-0 text-[11px] font-normal"
          />
          <div
            id={nullableWatermarkWarningId}
            role="status"
            aria-live="polite"
            aria-atomic="true"
            className={
              isNullableWatermark
                ? 'inline-flex items-start gap-1 text-[11px] text-amber-800'
                : 'sr-only'
            }
          >
            {isNullableWatermark && (
              <>
                <TriangleExclamationPoint
                  className="h-3.5 w-3.5 shrink-0 mt-0.5"
                  aria-hidden="true"
                />
                <span>
                  Selected watermark column is nullable; rows with NULL watermarks will be skipped
                  on delta runs.
                </span>
              </>
            )}
          </div>
        </div>

        {/* Column 2: Write strategy */}
        <div className="space-y-1.5">
          <span className="block text-xs font-medium text-slate-800">Write strategy</span>
          <div
            role="group"
            aria-label="Write strategy"
            aria-describedby={
              isMissingPrimaryKeyForUpsert ? missingPrimaryKeyErrorId : writeStrategyHelperId
            }
            className="grid grid-cols-2 gap-1 p-1 rounded-lg border border-slate-200 bg-slate-50"
          >
            <button
              type="button"
              disabled={!editable}
              aria-pressed={config.write_strategy === 'upsert'}
              aria-describedby={isMissingPrimaryKeyForUpsert ? missingPrimaryKeyErrorId : undefined}
              onClick={() => handleStrategyChange('upsert')}
              className={`px-2 py-1.5 rounded-md text-xs font-medium transition-colors ${
                config.write_strategy === 'upsert'
                  ? 'bg-white text-emerald-800 border border-slate-200 shadow-2xs'
                  : 'text-slate-600 hover:text-slate-900'
              } disabled:cursor-not-allowed disabled:opacity-60`}
            >
              Upsert by primary key
            </button>
            <button
              type="button"
              disabled={!editable}
              aria-pressed={config.write_strategy === 'append_only'}
              onClick={() => handleStrategyChange('append_only')}
              className={`px-2 py-1.5 rounded-md text-xs font-medium transition-colors ${
                config.write_strategy === 'append_only'
                  ? 'bg-white text-emerald-800 border border-slate-200 shadow-2xs'
                  : 'text-slate-600 hover:text-slate-900'
              } disabled:cursor-not-allowed disabled:opacity-60`}
            >
              Append only
            </button>
          </div>
          {config.write_strategy === 'upsert' ? (
            hasPrimaryKey ? (
              <p id={writeStrategyHelperId} className="font-mono text-[11px] text-slate-600">
                Key: {primaryKey.join(', ')}
              </p>
            ) : (
              <FieldError
                id={missingPrimaryKeyErrorId}
                live="alert"
                error="Table has no primary key. Switch to Append only or declare a primary key."
                className="mt-0 text-[11px] font-normal"
              />
            )
          ) : (
            <p id={writeStrategyHelperId} className="text-[11px] text-slate-500">
              Appends each delta batch as new rows without key deduplication
            </p>
          )}
        </div>

        {/* Column 3: Lookback overlap */}
        <div className="space-y-1.5">
          <label htmlFor={lookbackInputId} className="block text-xs font-medium text-slate-800">
            Lookback overlap
          </label>
          <div className="flex items-center rounded-lg border border-slate-300 bg-white focus-within:ring-2 focus-within:ring-emerald-600 focus-within:border-emerald-600 overflow-hidden">
            <input
              id={lookbackInputId}
              aria-label="Lookback overlap (seconds)"
              type="number"
              min={0}
              step={1}
              disabled={!editable}
              value={config.lookback_seconds ?? ''}
              placeholder="0"
              onChange={(e) => handleLookbackChange(e.target.value)}
              className="w-full px-2.5 py-1.5 border-0 bg-transparent text-slate-900 font-mono text-xs focus:outline-hidden focus:ring-0 disabled:bg-slate-50 disabled:text-slate-500"
            />
            <span className="px-2.5 py-1.5 bg-slate-50 border-l border-slate-200 font-mono text-[11px] text-slate-600">
              sec
            </span>
          </div>
          <p className="text-[11px] text-slate-500">
            Overlap window to re-read late-arriving updates
          </p>
        </div>
      </div>

      {/* Bottom committed watermark status strip */}
      <div
        data-testid="watermark-status-strip"
        className="-mx-4 -mb-4 mt-3 px-4 py-3 bg-slate-50 border-t border-slate-200 rounded-b-xl"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            {boundPipelines.length > 1 && (
              <Select
                aria-label="Pipeline for watermark status"
                value={activePipeline?.id ?? ''}
                onChange={(e) => setSelectedPipelineId(e.target.value)}
                className="rounded-md px-2 py-1 text-[11px]"
              >
                {boundPipelines.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </Select>
            )}
            <span className="font-mono text-xs text-slate-700">
              {!activePipeline
                ? 'No pipeline bound to this policy yet · Watermark will be tracked per pipeline after first run'
                : watermarksQuery.isLoading
                  ? 'Loading committed watermark…'
                  : tableWatermark
                    ? `Last committed watermark: ${formatWatermarkValue(tableWatermark.watermark_value)} · ${formatNumber(tableWatermark.last_delta_rows)} delta rows on last run`
                    : 'Last committed watermark: None yet · Next run will perform an initial full load'}
            </span>
          </div>

          {activePipeline && tableWatermark && canManagePipelines && (
            <InlineConfirmAction
              triggerLabel="Reset watermark"
              confirmLabel="Confirm reset"
              confirmPendingLabel="Resetting…"
              pending={resetMutation.isPending}
              confirmGroupLabel={`Confirm watermark reset for ${rule.schema_name}.${rule.table_name}`}
              confirmSummary={`Clear committed watermark for ${rule.schema_name}.${rule.table_name} on ${activePipeline.name}? Next run will do a full reload.`}
              onConfirm={handleResetWatermark}
              fallbackFocusRef={resetStatusRef}
            />
          )}
        </div>

        <LiveStatusRegion
          statusRef={resetStatusRef}
          message={resetMessage?.text ?? null}
          tone={resetMessage?.tone === 'error' ? 'error' : 'success'}
          variant="inline"
          testId="watermark-reset-status"
          className={resetMessage ? 'mt-2' : undefined}
        />
      </div>
    </div>
  );
}
