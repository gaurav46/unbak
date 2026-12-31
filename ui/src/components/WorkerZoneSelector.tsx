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
import { LiveStatusRegion } from './LiveStatusRegion';

const CUSTOM_ZONE_OPTION = '__custom__';

export interface WorkerZoneSelectorProps {
  value: string | null;
  onChange: (zone: string | null) => void;
  error?: string | null;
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
  error = null,
  workers = [],
  workersLoaded = true,
  knownZones = [],
  disabled = false,
  id,
  label = 'Worker Zone (optional)',
  hint = 'Leave as Default (Unzoned) to run on unzoned workers, or pin to a specific zone for strict isolation.',
  testIdPrefix = 'worker-zone',
}: WorkerZoneSelectorProps) {
  const validation = useMemo(() => validateWorkerZone(value ?? ''), [value]);
  const [customMode, setCustomMode] = useState(!validation.ok);
  const [prevValue, setPrevValue] = useState(value);
  const [lastCustomValue, setLastCustomValue] = useState<string | null | undefined>(undefined);

  if (value !== prevValue) {
    setPrevValue(value);
    const matchesLastCustom =
      lastCustomValue !== undefined &&
      (value === lastCustomValue ||
        (validation.ok &&
          (() => {
            const lastValidation = validateWorkerZone(lastCustomValue ?? '');
            return lastValidation.ok && lastValidation.value === validation.value;
          })()));
    if (!matchesLastCustom) {
      setLastCustomValue(undefined);
      if (validation.ok) {
        setCustomMode(false);
      }
    }
  }

  const effectiveCustomMode = customMode || !validation.ok;
  const validatedZone = validation.ok ? validation.value : null;

  const zoneOptions = useMemo(
    () =>
      collectKnownZones(workers, [...knownZones, ...(effectiveCustomMode ? [] : [validatedZone])]),
    [workers, knownZones, effectiveCustomMode, validatedZone],
  );

  const onlineInZone = useMemo(
    () => countOnlineWorkersInZone(workers, validatedZone),
    [workers, validatedZone],
  );

  const showZeroOnlineWarning =
    workersLoaded &&
    validation.ok &&
    onlineInZone === 0 &&
    (validatedZone !== null || workers.length > 0);

  const customError = error ?? (!validation.ok ? validation.error : null);
  const selectValue = effectiveCustomMode ? CUSTOM_ZONE_OPTION : (validatedZone ?? '');

  return (
    <div className="space-y-2" data-testid={`${testIdPrefix}-selector`}>
      <FormField id={id} label={label} hint={hint} error={effectiveCustomMode ? null : error}>
        {(controlProps) => (
          <Select
            {...controlProps}
            data-testid={`${testIdPrefix}-select`}
            value={selectValue}
            disabled={disabled}
            onChange={(e) => {
              const next = e.target.value;
              if (next === CUSTOM_ZONE_OPTION) {
                setCustomMode(true);
                setLastCustomValue(value);
                return;
              }
              setCustomMode(false);
              setLastCustomValue(undefined);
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
        )}
      </FormField>

      {effectiveCustomMode && (
        <FormField
          id={id ? `${id}-custom` : undefined}
          srOnlyLabel
          label={`${label} custom name`}
          error={customError}
          errorLive="polite"
        >
          {(controlProps) => (
            <TextInput
              {...controlProps}
              type="text"
              data-testid={`${testIdPrefix}-custom-input`}
              value={value ?? ''}
              disabled={disabled}
              placeholder="e.g. us-east-vpc"
              onChange={(e) => {
                const raw = e.target.value;
                const next = raw ? raw : null;
                setLastCustomValue(next);
                onChange(next);
              }}
              className="w-full font-mono text-xs"
            />
          )}
        </FormField>
      )}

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
              {validatedZone ? (
                <>
                  No online workers are currently serving zone{' '}
                  <code className="font-mono font-semibold">{validatedZone}</code>. Jobs routed to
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
  const pipelineValidation = validateWorkerZone(pipelineZone ?? '');
  const normalizedPipelineZone = pipelineValidation.ok ? pipelineValidation.value : null;
  const normalizedSourceZone = normalizeWorkerZoneOrNull(sourceConnectionZone);
  const normalizedSinkZone = normalizeWorkerZoneOrNull(targetSinkZone);

  const sourceDiffers =
    pipelineValidation.ok &&
    sourceConnectionName !== undefined &&
    normalizedPipelineZone !== normalizedSourceZone;
  const sinkDiffers =
    pipelineValidation.ok &&
    targetSinkName !== undefined &&
    normalizedPipelineZone !== normalizedSinkZone;

  const pipelineLabel = formatWorkerZoneLabel(normalizedPipelineZone);
  const sourceLabel = formatWorkerZoneLabel(normalizedSourceZone);
  const sinkLabel = formatWorkerZoneLabel(normalizedSinkZone);

  const message =
    sourceDiffers && sinkDiffers
      ? `Selected pipeline zone ${pipelineLabel} differs from source connection ${sourceConnectionName} (${sourceLabel}) and target sink ${targetSinkName} (${sinkLabel}). Ensure workers in ${pipelineLabel} can reach both endpoints.`
      : sourceDiffers
        ? `Selected pipeline zone ${pipelineLabel} differs from source connection ${sourceConnectionName} (${sourceLabel}). Ensure workers in ${pipelineLabel} can reach the source.`
        : sinkDiffers
          ? `Selected pipeline zone ${pipelineLabel} differs from target sink ${targetSinkName} (${sinkLabel}). Ensure workers in ${pipelineLabel} can reach the target sink.`
          : null;

  return (
    <LiveStatusRegion
      message={message}
      tone="warning"
      bannerTestId={`${testIdPrefix}-mismatch-warning`}
      icon={
        <TriangleExclamationPoint
          className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700"
          aria-hidden="true"
        />
      }
      className="rounded-lg border-amber-300 bg-amber-50/80 px-3 py-2 text-xs font-normal"
    />
  );
}
