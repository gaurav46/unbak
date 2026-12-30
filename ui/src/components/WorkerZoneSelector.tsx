import { useMemo, useState } from 'react';
import { TriangleExclamationPoint } from 'lucide-react';
import type { WorkerStatus } from '../api/types';
import {
  collectKnownZones,
  countOnlineWorkersInZone,
  formatWorkerZoneLabel,
  normalizeWorkerZoneOrNull,
  validateWorkerZone,
} from '../lib/workerZone';
import { FormField, Select, TextInput } from './FormControls';

const CUSTOM_ZONE_OPTION = '__custom__';

export interface WorkerZoneSelectorProps {
  value: string | null;
  onChange: (zone: string | null) => void;
  workers?: readonly WorkerStatus[];
  workersLoaded?: boolean;
  knownZones?: readonly (string | null | undefined)[];
  disabled?: boolean;
  id?: string;
  label?: string;
  hint?: string;
  testIdPrefix?: string;
}

/**
 * Reusable optional worker zone selector for connection, sink, and pipeline forms.
 * Allows selecting Default (Unzoned), any known zone, or entering a custom DNS-label zone tag,
 * and displays an inline warning when 0 online workers are currently serving the chosen zone.
 */
export function WorkerZoneSelector({
  value,
  onChange,
  workers = [],
  workersLoaded = true,
  knownZones = [],
  disabled = false,
  id,
  label = 'Worker Zone (optional)',
  hint = 'Leave as Default (Unzoned) to run on unzoned workers, or pin to a specific zone for strict isolation.',
  testIdPrefix = 'worker-zone',
}: WorkerZoneSelectorProps) {
  const normalizedValue = normalizeWorkerZoneOrNull(value);
  const [customMode, setCustomMode] = useState(false);
  const [customDraft, setCustomDraft] = useState(normalizedValue ?? '');

  const zoneOptions = useMemo(
    () => collectKnownZones(workers, [...knownZones, normalizedValue]),
    [workers, knownZones, normalizedValue],
  );

  const customValidation = useMemo(() => validateWorkerZone(customDraft), [customDraft]);
  const effectiveZone = customMode
    ? customValidation.ok
      ? customValidation.value
      : null
    : normalizedValue;

  const onlineInZone = useMemo(
    () => countOnlineWorkersInZone(workers, effectiveZone),
    [workers, effectiveZone],
  );

  const showZeroOnlineWarning =
    workersLoaded &&
    (!customMode || customValidation.ok) &&
    onlineInZone === 0 &&
    (effectiveZone !== null || workers.length > 0);

  const selectValue = customMode ? CUSTOM_ZONE_OPTION : (normalizedValue ?? '');

  return (
    <div className="space-y-2" data-testid={`${testIdPrefix}-selector`}>
      <FormField
        id={id}
        label={label}
        hint={hint}
        error={customMode && !customValidation.ok ? customValidation.error : null}
        errorLive="polite"
      >
        {(controlProps) => (
          <div className="space-y-2">
            <Select
              {...controlProps}
              data-testid={`${testIdPrefix}-select`}
              value={selectValue}
              disabled={disabled}
              onChange={(e) => {
                const next = e.target.value;
                if (next === CUSTOM_ZONE_OPTION) {
                  setCustomMode(true);
                  setCustomDraft(normalizedValue ?? '');
                  return;
                }
                setCustomMode(false);
                setCustomDraft(next);
                onChange(next ? next : null);
              }}
              className="w-full"
            >
              <option value="">
                Default (Unzoned)
                {workersLoaded ? ` (${countOnlineWorkersInZone(workers, null)} online)` : ''}
              </option>
              {zoneOptions.map((zone) => (
                <option key={zone} value={zone}>
                  {zone}
                  {workersLoaded ? ` (${countOnlineWorkersInZone(workers, zone)} online)` : ''}
                </option>
              ))}
              <option value={CUSTOM_ZONE_OPTION}>Custom zone…</option>
            </Select>

            {customMode && (
              <TextInput
                type="text"
                data-testid={`${testIdPrefix}-custom-input`}
                aria-label={`${label} custom name`}
                value={customDraft}
                disabled={disabled}
                placeholder="e.g. us-east-vpc"
                onChange={(e) => {
                  const raw = e.target.value;
                  setCustomDraft(raw);
                  const validated = validateWorkerZone(raw);
                  if (validated.ok) {
                    onChange(validated.value);
                  }
                }}
                className={`w-full font-mono text-xs ${
                  customValidation.ok ? '' : 'border-rose-600'
                }`}
              />
            )}
          </div>
        )}
      </FormField>

      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        data-testid={showZeroOnlineWarning ? `${testIdPrefix}-zero-online-warning` : undefined}
        className={
          showZeroOnlineWarning
            ? 'flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50/80 px-3 py-2 text-xs text-amber-950'
            : 'sr-only'
        }
      >
        {showZeroOnlineWarning ? (
          <>
            <TriangleExclamationPoint
              className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700"
              aria-hidden="true"
            />
            <span>
              {effectiveZone ? (
                <>
                  No online workers are currently serving zone{' '}
                  <code className="font-mono font-semibold">{effectiveZone}</code>. Jobs routed to
                  this zone will wait until a matching worker joins.
                </>
              ) : (
                <>
                  No online unzoned workers are currently available. Jobs routed to the default zone
                  will wait until an unzoned worker joins.
                </>
              )}
            </span>
          </>
        ) : null}
      </div>
    </div>
  );
}

export interface PipelineZoneMismatchWarningProps {
  pipelineZone: string | null | undefined;
  sourceConnectionName?: string;
  sourceConnectionZone?: string | null;
  targetSinkName?: string;
  targetSinkZone?: string | null;
  testIdPrefix?: string;
}

/**
 * Displays an inline amber warning in pipeline forms when the selected pipeline worker zone
 * differs from the configured worker zone of its source connection or target sink.
 */
export function PipelineZoneMismatchWarning({
  pipelineZone,
  sourceConnectionName,
  sourceConnectionZone,
  targetSinkName,
  targetSinkZone,
  testIdPrefix = 'pipeline-worker-zone',
}: PipelineZoneMismatchWarningProps) {
  const normalizedPipelineZone = normalizeWorkerZoneOrNull(pipelineZone);
  const normalizedSourceZone = normalizeWorkerZoneOrNull(sourceConnectionZone);
  const normalizedSinkZone = normalizeWorkerZoneOrNull(targetSinkZone);

  const sourceDiffers =
    sourceConnectionName !== undefined && normalizedPipelineZone !== normalizedSourceZone;
  const sinkDiffers = targetSinkName !== undefined && normalizedPipelineZone !== normalizedSinkZone;

  if (!sourceDiffers && !sinkDiffers) {
    return null;
  }

  const pipelineLabel = formatWorkerZoneLabel(normalizedPipelineZone);
  const sourceLabel = formatWorkerZoneLabel(normalizedSourceZone);
  const sinkLabel = formatWorkerZoneLabel(normalizedSinkZone);

  return (
    <div
      role="status"
      data-testid={`${testIdPrefix}-mismatch-warning`}
      className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50/80 px-3 py-2 text-xs text-amber-950"
    >
      <TriangleExclamationPoint
        className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700"
        aria-hidden="true"
      />
      <span>
        {sourceDiffers && sinkDiffers ? (
          <>
            Selected pipeline zone <code className="font-mono font-semibold">{pipelineLabel}</code>{' '}
            differs from source connection{' '}
            <span className="font-medium">{sourceConnectionName}</span> (
            <code className="font-mono">{sourceLabel}</code>) and target sink{' '}
            <span className="font-medium">{targetSinkName}</span> (
            <code className="font-mono">{sinkLabel}</code>). Ensure workers in{' '}
            <code className="font-mono font-semibold">{pipelineLabel}</code> can reach both
            endpoints.
          </>
        ) : sourceDiffers ? (
          <>
            Selected pipeline zone <code className="font-mono font-semibold">{pipelineLabel}</code>{' '}
            differs from source connection{' '}
            <span className="font-medium">{sourceConnectionName}</span> (
            <code className="font-mono">{sourceLabel}</code>). Ensure workers in{' '}
            <code className="font-mono font-semibold">{pipelineLabel}</code> can reach the source.
          </>
        ) : (
          <>
            Selected pipeline zone <code className="font-mono font-semibold">{pipelineLabel}</code>{' '}
            differs from target sink <span className="font-medium">{targetSinkName}</span> (
            <code className="font-mono">{sinkLabel}</code>). Ensure workers in{' '}
            <code className="font-mono font-semibold">{pipelineLabel}</code> can reach the target
            sink.
          </>
        )}
      </span>
    </div>
  );
}
