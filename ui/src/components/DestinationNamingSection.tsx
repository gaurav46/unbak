import { AlertTriangle, Check, CheckCircle2 } from 'lucide-react';
import { type KeyboardEvent, useMemo, useRef } from 'react';

import type { DestinationNamespaceMode, Pipeline, SinkRecord } from '../api/types';
import {
  type DestinationNamingDraft,
  SOURCE_NAMESPACE_TOKEN,
  type SourceTableRef,
  detectDestinationCollisions,
  resolveDestinationTarget,
  sinkDefaultNamespace,
  sinkKindFromRecord,
  validateDestinationNamingDraft,
} from '../lib/destinationNaming';
import { FormField, TextInput } from './FormControls';

const MODE_OPTIONS: {
  value: DestinationNamespaceMode;
  label: string;
  description: string;
}[] = [
  {
    value: 'destination_defined',
    label: 'Sink default',
    description: 'Write tables into the sink default database or namespace.',
  },
  {
    value: 'source_defined',
    label: 'Mirror source schema',
    description: 'Preserve each source table schema as the destination namespace.',
  },
  {
    value: 'custom',
    label: 'Custom template',
    description: 'Route tables using a custom identifier or ${SOURCE_NAMESPACE} template.',
  },
];

export interface DestinationNamingSectionProps {
  idPrefix: string;
  sink: SinkRecord | null | undefined;
  tables: readonly SourceTableRef[];
  draft: DestinationNamingDraft;
  onChange: (next: DestinationNamingDraft) => void;
  otherPipelines?: readonly Pipeline[];
  policyTablesByKey?: ReadonlyMap<string, readonly SourceTableRef[]>;
  currentPipelineId?: string;
  disabled?: boolean;
}

export function DestinationNamingSection({
  idPrefix,
  sink,
  tables,
  draft,
  onChange,
  otherPipelines = [],
  policyTablesByKey,
  currentPipelineId,
  disabled = false,
}: DestinationNamingSectionProps) {
  const sinkKind = sinkKindFromRecord(sink);
  const defaultNs = sinkDefaultNamespace(sink);
  const sinkName = sink?.name ?? 'unassigned';
  const targetColumnLabel = sinkKind === 'iceberg' ? 'Iceberg target' : 'ClickHouse target';

  const validation = useMemo(
    () => validateDestinationNamingDraft(draft, tables, defaultNs, sinkKind),
    [draft, tables, defaultNs, sinkKind],
  );

  const previewRows = useMemo(
    () => tables.map((t) => resolveDestinationTarget(t, draft, defaultNs, sinkKind)),
    [tables, draft, defaultNs, sinkKind],
  );

  const collisions = useMemo(() => {
    if (!policyTablesByKey) return [];
    return detectDestinationCollisions(
      previewRows,
      sink?.id,
      defaultNs,
      sinkKind,
      otherPipelines,
      policyTablesByKey,
      currentPipelineId,
    );
  }, [
    previewRows,
    sink?.id,
    defaultNs,
    sinkKind,
    otherPipelines,
    policyTablesByKey,
    currentPipelineId,
  ]);

  const radioRefs = useRef<Map<DestinationNamespaceMode, HTMLButtonElement>>(new Map());
  const modeLabelId = `${idPrefix}-namespace-mode-label`;
  const tabStopMode: DestinationNamespaceMode =
    MODE_OPTIONS.find((opt) => opt.value === draft.mode)?.value ??
    MODE_OPTIONS[0]?.value ??
    'destination_defined';

  const handleModeKeyDown = (event: KeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
    if (disabled) return;
    let nextIndex: number;
    switch (event.key) {
      case 'ArrowRight':
      case 'ArrowDown':
        nextIndex = (currentIndex + 1) % MODE_OPTIONS.length;
        break;
      case 'ArrowLeft':
      case 'ArrowUp':
        nextIndex = (currentIndex - 1 + MODE_OPTIONS.length) % MODE_OPTIONS.length;
        break;
      default:
        return;
    }

    event.preventDefault();
    const nextOption = MODE_OPTIONS[nextIndex];
    if (!nextOption) return;
    onChange({
      ...draft,
      mode: nextOption.value,
    });
    radioRefs.current.get(nextOption.value)?.focus();
  };

  const visibleRows = previewRows.slice(0, 6);
  const hiddenRowCount = Math.max(0, previewRows.length - visibleRows.length);

  return (
    <section
      aria-labelledby={`${idPrefix}-destination-naming-heading`}
      className="rounded-xl border border-slate-200 bg-white/95 p-4 space-y-4 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3
          id={`${idPrefix}-destination-naming-heading`}
          className="text-sm font-semibold text-slate-900"
        >
          Destination naming
        </h3>
        <span className="inline-flex items-center rounded-full border border-slate-200 bg-slate-50 px-2.5 py-0.5 font-mono text-[11px] text-slate-700">
          sink: {sinkName}
        </span>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        <div className="space-y-3.5">
          <div>
            <span id={modeLabelId} className="block font-medium text-slate-700 mb-1.5">
              Namespace mode
            </span>
            <div
              role="radiogroup"
              aria-labelledby={modeLabelId}
              className="grid grid-cols-1 sm:grid-cols-3 gap-2"
            >
              {MODE_OPTIONS.map((opt, index) => {
                const selected = draft.mode === opt.value;
                return (
                  <button
                    key={opt.value}
                    ref={(el) => {
                      if (el) {
                        radioRefs.current.set(opt.value, el);
                      } else {
                        radioRefs.current.delete(opt.value);
                      }
                    }}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    tabIndex={opt.value === tabStopMode ? 0 : -1}
                    disabled={disabled}
                    onClick={() =>
                      onChange({
                        ...draft,
                        mode: opt.value,
                      })
                    }
                    onKeyDown={(event) => handleModeKeyDown(event, index)}
                    title={opt.description}
                    className={`inline-flex items-center justify-center gap-1.5 rounded-lg border px-2.5 py-2 text-center text-xs transition-colors focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-700 disabled:opacity-50 ${
                      selected
                        ? 'border-emerald-600 bg-emerald-50 font-semibold text-emerald-800 shadow-2xs'
                        : 'border-outline bg-white font-medium text-slate-700 hover:bg-slate-50'
                    }`}
                  >
                    {selected && <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
                    <span>{opt.label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {draft.mode === 'custom' && (
            <FormField
              id={`${idPrefix}-namespace-format`}
              label="Namespace format"
              error={validation.formatError}
              labelClassName="font-medium text-slate-700"
              hint={
                <span className="text-[11px] text-slate-500">
                  Supports{' '}
                  <code className="rounded border border-slate-200 bg-slate-50 px-1 py-0.5 font-mono text-[10px] text-slate-700">
                    {SOURCE_NAMESPACE_TOKEN}
                  </code>{' '}
                  token or plain identifier.
                </span>
              }
            >
              {(fieldProps) => (
                <TextInput
                  {...fieldProps}
                  disabled={disabled}
                  value={draft.format}
                  placeholder={`staging_${SOURCE_NAMESPACE_TOKEN}`}
                  onChange={(e) =>
                    onChange({
                      ...draft,
                      format: e.target.value,
                    })
                  }
                  className="w-full rounded-md px-2.5 py-1.5 font-mono text-xs"
                />
              )}
            </FormField>
          )}

          <FormField
            id={`${idPrefix}-table-prefix`}
            label="Table prefix"
            error={validation.prefixError}
            labelClassName="font-medium text-slate-700"
          >
            {(fieldProps) => (
              <TextInput
                {...fieldProps}
                disabled={disabled}
                value={draft.tablePrefix}
                placeholder="stg_"
                onChange={(e) =>
                  onChange({
                    ...draft,
                    tablePrefix: e.target.value,
                  })
                }
                className="w-full rounded-md px-2.5 py-1.5 font-mono text-xs"
              />
            )}
          </FormField>
        </div>

        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium text-slate-700">Resolved destination preview</span>
            <span className="text-[11px] text-slate-500">
              {previewRows.length === 1 ? '1 table' : `${previewRows.length} tables`}
            </span>
          </div>

          <div className="overflow-hidden rounded-lg border border-slate-200 bg-white">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/80 text-[11px] font-medium text-slate-600">
                  <th className="px-3 py-2 font-medium">Source table</th>
                  <th className="px-3 py-2 font-medium">{targetColumnLabel}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 font-mono text-[11px]">
                {visibleRows.length === 0 ? (
                  <tr>
                    <td
                      colSpan={2}
                      className="px-3 py-4 text-center font-sans text-xs text-slate-500"
                    >
                      Select an approved policy version to preview resolved table targets.
                    </td>
                  </tr>
                ) : (
                  visibleRows.map((row) => (
                    <tr key={`${row.sourceSchema}.${row.sourceTable}`}>
                      <td className="px-3 py-2 text-slate-800 break-all">
                        {row.sourceSchema
                          ? `${row.sourceSchema}.${row.sourceTable}`
                          : row.sourceTable}
                      </td>
                      <td className="px-3 py-2 break-all">
                        {row.error ? (
                          <span className="font-sans text-rose-700">{row.error}</span>
                        ) : (
                          <span className="font-medium text-emerald-800">
                            {row.destinationNamespace}.{row.destinationTable}
                          </span>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
            {hiddenRowCount > 0 && (
              <div className="border-t border-slate-100 bg-slate-50/60 px-3 py-1.5 text-[11px] text-slate-500">
                +{hiddenRowCount} more {hiddenRowCount === 1 ? 'table' : 'tables'}
              </div>
            )}
          </div>

          {validation.rowErrors.length > 0 && (
            <div
              role="alert"
              className="rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-2 text-[11px] text-rose-800"
            >
              {validation.rowErrors[0]}
            </div>
          )}

          {collisions.length > 0 ? (
            <div
              role="status"
              className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-2 text-[11px] text-amber-900"
            >
              <AlertTriangle
                className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700"
                aria-hidden="true"
              />
              <div className="space-y-0.5">
                <p className="font-medium">
                  Target collision on sink <span className="font-mono">{sinkName}</span>
                </p>
                <p className="text-amber-800">
                  {collisions
                    .slice(0, 3)
                    .map((c) => `${c.target} (pipeline ${c.pipelineName})`)
                    .join(', ')}
                  {collisions.length > 3 ? ` +${collisions.length - 3} more` : ''}
                </p>
              </div>
            </div>
          ) : (
            <div className="flex items-center gap-1.5 text-[11px] text-emerald-800">
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-700" aria-hidden="true" />
              <span>
                No collisions on sink <span className="font-mono">{sinkName}</span>
              </span>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
