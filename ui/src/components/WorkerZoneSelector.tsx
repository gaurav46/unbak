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
  workers?: readonly WorkerStatus[];
  workersLoaded?: boolean;
  knownZones?: readonly (string | null | undefined)[];
  disabled?: boolean;
  id?: string;
  label?: string;
  hint?: string;
  error?: string | null;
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
  error = null,
  testIdPrefix = 'worker-zone',
}: WorkerZoneSelectorProps) {
  const valueValidation = useMemo(() => validateWorkerZone(value ?? ''), [value]);
  const validValue = valueValidation.ok ? valueValidation.value : null;
  const [customMode, setCustomMode] = useState(!valueValidation.ok);
  const [customDraft, setCustomDraft] = useState(value ?? '');
  const [prevValue, setPrevValue] = useState(value);

  if (value !== prevValue) {
    setPrevValue(value);
    const nextValidated = validateWorkerZone(value ?? '');
    const currentValidated = validateWorkerZone(customDraft);
    const matchesCurrentDraft =
      value === customDraft ||
      (nextValidated.ok && currentValidated.ok && nextValidated.value === currentValidated.value);
    if (!matchesCurrentDraft) {
      setCustomDraft(value ?? '');
      if (nextValidated.ok) {
        setCustomMode(false);
      }
    }
  }

  const isCustomMode = customMode || !valueValidation.ok;

  const zoneOptions = useMemo(
    () => collectKnownZones(workers, [...knownZones, validValue]),
    [workers, knownZones, validValue],
  );

  const customValidation = useMemo(() => validateWorkerZone(customDraft), [customDraft]);
  const effectiveZone = isCustomMode
    ? customValidation.ok
      ? customValidation.value
      : null
    : validValue;

  const onlineInZone = useMemo(
    () => countOnlineWorkersInZone(workers, effectiveZone),
    [workers, effectiveZone],
  );

  const showZeroOnlineWarning =
    workersLoaded &&
    valueValidation.ok &&
    (!isCustomMode || customValidation.ok) &&
    onlineInZone === 0 &&
    (effectiveZone !== null || workers.length > 0);

  const selectValue = isCustomMode ? CUSTOM_ZONE_OPTION : (validValue ?? '');
  const customError = !customValidation.ok ? customValidation.error : (error ?? null);

  return (
    <div className="space-y-2" data-testid={`${testIdPrefix}-selector`}>
      <FormField id={id} label={label} hint={hint} error={!isCustomMode ? (error ?? null) : null}>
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
                setCustomDraft(validValue ?? '');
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
        )}
      </FormField>

      {isCustomMode && (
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
              value={customDraft}
              disabled={disabled}
              placeholder="e.g. us-east-vpc"
              onChange={(e) => {
                const raw = e.target.value;
                setCustomDraft(raw);
                const validated = validateWorkerZone(raw);
                onChange(validated.ok ? validated.value : raw);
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
  const pipelineZoneValidation = validateWorkerZone(pipelineZone ?? '');
  const normalizedPipelineZone = pipelineZoneValidation.ok ? pipelineZoneValidation.value : null;
  const normalizedSourceZone = normalizeWorkerZoneOrNull(sourceConnectionZone);
  const normalizedSinkZone = normalizeWorkerZoneOrNull(targetSinkZone);

  const sourceDiffers =
    pipelineZoneValidation.ok &&
    sourceConnectionName !== undefined &&
    normalizedPipelineZone !== normalizedSourceZone;
  const sinkDiffers =
    pipelineZoneValidation.ok &&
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
