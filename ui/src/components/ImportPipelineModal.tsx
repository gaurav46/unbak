import {
  ChevronDown,
  ChevronUp,
  CircleCheck,
  CircleExclamationPoint,
  ClipboardPaste,
  FileBraces,
  TriangleExclamationPoint,
  Upload,
  X,
} from 'lucide-react';
import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type RefObject,
  type SubmitEvent,
} from 'react';
import {
  useConnections,
  useImportPipeline,
  usePolicies,
  usePolicyVersionSummaries,
  useSinks,
} from '../api/hooks';
import type {
  ImportPipelineOverrides,
  Pipeline,
  PipelineExport,
  PipelineImportMode,
  PipelineScheduleEntryInput,
  PipelineTag,
  Policy,
} from '../api/types';
import { errorMessage } from '../api/client';
import { useLiveAnnounce } from '../context/LiveAnnouncerContext';
import { useDismissFocusRestore } from '../lib/useDismissFocusRestore';
import {
  ActionButton,
  FieldError,
  focusFieldById,
  FormErrorSummary,
  OutlinedButton,
  Select,
  TextArea,
  TextInput,
  Heading,
} from './FormControls';
import { ModalDialog, useModalFocusContext } from './ModalDialog';
import { QueryBackedSelect, type PickerQueryStatus } from './PickerQueryState';
import { QueryErrorBanner } from './QueryErrorBanner';
import { ScrollableRegion } from './ScrollableRegion';

const MAX_IMPORT_BYTES = 1024 * 1024; // 1 MiB
const MAX_IMPORT_JSON_DEPTH = 32;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function checkImportPayloadSafety(value: unknown, depth = 0): 'forbidden_key' | 'max_depth' | null {
  if (depth > MAX_IMPORT_JSON_DEPTH) return 'max_depth';
  if (value === null || typeof value !== 'object') return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const issue = checkImportPayloadSafety(item, depth + 1);
      if (issue) return issue;
    }
    return null;
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (FORBIDDEN_KEYS.has(key)) return 'forbidden_key';
    const issue = checkImportPayloadSafety(record[key], depth + 1);
    if (issue) return issue;
  }
  return null;
}

export interface ParsedPipelineExportResult {
  exportBundle: PipelineExport | null;
  fieldCount: number;
  error: string | null;
}

export function parsePipelineExportJson(rawText: string): ParsedPipelineExportResult {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { exportBundle: null, fieldCount: 0, error: null };
  }
  const byteLength = new TextEncoder().encode(trimmed).byteLength;
  if (byteLength > MAX_IMPORT_BYTES) {
    return {
      exportBundle: null,
      fieldCount: 0,
      error: 'JSON file exceeds the 1 MiB maximum import size.',
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {
      exportBundle: null,
      fieldCount: 0,
      error: 'Invalid JSON syntax. Please check the file or pasted text and try again.',
    };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      exportBundle: null,
      fieldCount: 0,
      error: 'Pipeline export must be a JSON object with `export_version` and `pipeline`.',
    };
  }
  const safetyIssue = checkImportPayloadSafety(parsed);
  if (safetyIssue === 'forbidden_key') {
    return {
      exportBundle: null,
      fieldCount: 0,
      error: 'JSON payload contains disallowed property names.',
    };
  }
  if (safetyIssue === 'max_depth') {
    return {
      exportBundle: null,
      fieldCount: 0,
      error: 'JSON payload exceeds the maximum supported nesting depth.',
    };
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.export_version !== '1') {
    const found =
      typeof obj.export_version === 'string' || typeof obj.export_version === 'number'
        ? String(obj.export_version)
        : 'missing';
    return {
      exportBundle: null,
      fieldCount: 0,
      error: `Unsupported export_version "${found}". Expected "1".`,
    };
  }
  const pipelineVal = obj.pipeline;
  if (pipelineVal === null || typeof pipelineVal !== 'object' || Array.isArray(pipelineVal)) {
    return {
      exportBundle: null,
      fieldCount: 0,
      error: 'Missing required `pipeline` configuration object.',
    };
  }
  const pipeObj = pipelineVal as Record<string, unknown>;
  const requiredStringFields = [
    'name',
    'connection_id',
    'sink_id',
    'policy_id',
    'target_mode',
    'drift_policy',
  ] as const;
  for (const field of requiredStringFields) {
    if (typeof pipeObj[field] !== 'string' || pipeObj[field].trim() === '') {
      return {
        exportBundle: null,
        fieldCount: 0,
        error: `Missing or invalid required field \`pipeline.${field}\`.`,
      };
    }
  }
  if (typeof pipeObj.policy_version !== 'number' || !Number.isInteger(pipeObj.policy_version)) {
    return {
      exportBundle: null,
      fieldCount: 0,
      error: 'Missing or invalid required integer field `pipeline.policy_version`.',
    };
  }

  return {
    exportBundle: parsed as PipelineExport,
    fieldCount: Object.keys(pipeObj).length,
    error: null,
  };
}

interface ImportPipelineFieldErrors {
  targetPipeline?: string;
  json?: string;
  connection?: string;
  sink?: string;
  policy?: string;
  name?: string;
  policyVersion?: string;
}

interface LookupOption {
  id: string;
  name: string;
}

interface PolicyLookupOption extends LookupOption {
  connection_id: string;
  sink_id: string;
  target_mode: Policy['target_mode'];
}

function isPolicyCompatible(
  policy: Pick<Policy, 'connection_id' | 'sink_id' | 'target_mode'>,
  targetMode: string,
  connectionId: string,
  sinkId: string,
): boolean {
  if (policy.target_mode !== targetMode) return false;
  if (connectionId && policy.connection_id !== connectionId) return false;
  if (sinkId && policy.sink_id !== sinkId) return false;
  return true;
}

interface PolicyVersionOption {
  id: string;
  version: number;
}

interface ImportPipelineModalBodyProps {
  mode: PipelineImportMode;
  pipelines: readonly Pipeline[];
  effectiveTargetPipelineId: string;
  sourceFileName: string | null;
  rawJson: string;
  showPasteEditor: boolean;
  showJsonPreview: boolean;
  parsed: ParsedPipelineExportResult;
  bundle: PipelineExport | null;
  allReferencesResolved: boolean;
  connections: readonly LookupOption[];
  sinks: readonly LookupOption[];
  policies: readonly PolicyLookupOption[];
  approvedVersions: readonly PolicyVersionOption[];
  connectionsQueryStatus: PickerQueryStatus;
  sinksQueryStatus: PickerQueryStatus;
  policiesQueryStatus: PickerQueryStatus;
  approvedVersionsQueryStatus: PickerQueryStatus;
  effectiveConnectionId: string;
  effectiveSinkId: string;
  effectivePolicyId: string;
  effectiveName: string;
  effectivePolicyVersion: number | null;
  keepSchedulePaused: boolean;
  exportedSchedules: readonly PipelineScheduleEntryInput[];
  tagResolution: {
    resolvedIds: readonly string[];
    matchedNames: readonly string[];
    skippedNames: readonly string[];
  };
  hasLookupError: boolean;
  isAnyLookupLoading: boolean;
  fieldErrors: ImportPipelineFieldErrors;
  summaryError: string | null;
  uploadTriggerRef: RefObject<HTMLButtonElement | null>;
  onModeChange: (nextMode: PipelineImportMode) => void;
  onTargetPipelineChange: (pipelineId: string) => void;
  onShowPasteEditorChange: (show: boolean) => void;
  onToggleJsonPreview: () => void;
  onRawJsonChange: (value: string) => void;
  onFileLoaded: (fileName: string, text: string) => void;
  onFileError: (message: string) => void;
  onClearFileAndSubmitErrors: () => void;
  onConnectionChange: (value: string) => void;
  onSinkChange: (value: string) => void;
  onPolicyChange: (value: string) => void;
  onNameChange: (value: string) => void;
  onPolicyVersionChange: (value: number | null) => void;
  onKeepSchedulePausedChange: (checked: boolean) => void;
}

function ImportPipelineModalBody({
  mode,
  pipelines,
  effectiveTargetPipelineId,
  sourceFileName,
  rawJson,
  showPasteEditor,
  showJsonPreview,
  parsed,
  bundle,
  allReferencesResolved,
  connections,
  sinks,
  policies,
  approvedVersions,
  connectionsQueryStatus,
  sinksQueryStatus,
  policiesQueryStatus,
  approvedVersionsQueryStatus,
  effectiveConnectionId,
  effectiveSinkId,
  effectivePolicyId,
  effectiveName,
  effectivePolicyVersion,
  keepSchedulePaused,
  exportedSchedules,
  tagResolution,
  hasLookupError,
  isAnyLookupLoading,
  fieldErrors,
  summaryError,
  uploadTriggerRef,
  onModeChange,
  onTargetPipelineChange,
  onShowPasteEditorChange,
  onToggleJsonPreview,
  onRawJsonChange,
  onFileLoaded,
  onFileError,
  onClearFileAndSubmitErrors,
  onConnectionChange,
  onSinkChange,
  onPolicyChange,
  onNameChange,
  onPolicyVersionChange,
  onKeepSchedulePausedChange,
}: ImportPipelineModalBodyProps) {
  const modalFocus = useModalFocusContext();
  const announce = useLiveAnnounce();

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const jsonTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const summaryActionRef = useRef<HTMLButtonElement | null>(null);
  const pendingRetryFocusIdRef = useRef<string | null>(null);
  const isMountedRef = useRef(true);
  const fileReadSeqRef = useRef(0);
  const pendingSummaryFocusRef = useRef(false);
  const [summaryFocusRequestSeq, setSummaryFocusRequestSeq] = useState(0);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const retryLookupWithFocus = (targetId: string, status: PickerQueryStatus) => {
    pendingRetryFocusIdRef.current = targetId;
    status.onRetry?.();
  };

  useEffect(() => {
    const targetId = pendingRetryFocusIdRef.current;
    if (!targetId) return;
    const statusMap: Record<string, PickerQueryStatus> = {
      'import-source-connection': connectionsQueryStatus,
      'import-target-sink': sinksQueryStatus,
      'import-approved-policy': policiesQueryStatus,
      'import-policy-version': approvedVersionsQueryStatus,
    };
    const status = statusMap[targetId];
    if (!status || status.isLoading || status.isFetching || status.error) return;
    pendingRetryFocusIdRef.current = null;
    focusFieldById(targetId);
  }, [connectionsQueryStatus, sinksQueryStatus, policiesQueryStatus, approvedVersionsQueryStatus]);

  const jsonPreviewId = useId();
  const formErrorId = useId();
  const targetPipelineErrorId = useId();
  const jsonErrorId = useId();
  const connectionErrorId = useId();
  const sinkErrorId = useId();
  const policyErrorId = useId();
  const policyHintId = useId();
  const nameErrorId = useId();
  const policyVersionErrorId = useId();

  const isLoadedSummaryVisible = Boolean(bundle) && !showPasteEditor;
  const hasSelectedPolicy = Boolean(effectivePolicyId);
  const jsonFieldError = fieldErrors.json ?? parsed.error;
  const showEmptyCompatiblePoliciesHint =
    Boolean(bundle) &&
    Boolean(effectiveConnectionId) &&
    Boolean(effectiveSinkId) &&
    !policiesQueryStatus.isLoading &&
    !policiesQueryStatus.error &&
    policies.length === 0 &&
    !fieldErrors.policy;
  const policyDescribedBy =
    [
      fieldErrors.policy ? policyErrorId : null,
      showEmptyCompatiblePoliciesHint ? policyHintId : null,
    ]
      .filter(Boolean)
      .join(' ') || undefined;

  const armEditorFocus = useDismissFocusRestore({
    isVisible: !showPasteEditor,
    returnFocusRef: jsonTextareaRef,
    onFallbackFocus: modalFocus?.restoreModalFocus,
    fallbackToMainContent: false,
  });

  const armSummaryFocus = () => {
    pendingSummaryFocusRef.current = true;
    setSummaryFocusRequestSeq((seq) => seq + 1);
  };

  useLayoutEffect(() => {
    if (!isLoadedSummaryVisible || !pendingSummaryFocusRef.current) return;
    pendingSummaryFocusRef.current = false;
    const target = summaryActionRef.current;
    if (target && target.isConnected && !target.disabled) {
      target.focus();
      if (document.activeElement === target) return;
    }
    modalFocus?.restoreModalFocus();
  }, [isLoadedSummaryVisible, summaryFocusRequestSeq, modalFocus]);

  const keepUploadTriggerFocus = () => {
    const trigger = isLoadedSummaryVisible ? summaryActionRef.current : uploadTriggerRef.current;
    if (trigger && trigger.isConnected && !trigger.disabled) {
      trigger.focus();
    }
  };

  const announceBindingStatus = (next: {
    connectionId: string;
    sinkId: string;
    policyId: string;
    policyVersion: number | null;
  }) => {
    const selectedPolicy = next.policyId ? policies.find((p) => p.id === next.policyId) : undefined;
    const policyClearedOrIncompatible =
      Boolean(next.policyId) &&
      (!bundle ||
        !selectedPolicy ||
        !isPolicyCompatible(
          selectedPolicy,
          bundle.pipeline.target_mode,
          next.connectionId,
          next.sinkId,
        ));
    const effectiveNextPolicyId = policyClearedOrIncompatible ? '' : next.policyId;
    const effectiveNextPolicyVersion = policyClearedOrIncompatible ? null : next.policyVersion;
    const resolved =
      Boolean(bundle) &&
      Boolean(next.connectionId) &&
      Boolean(next.sinkId) &&
      Boolean(effectiveNextPolicyId) &&
      effectiveNextPolicyVersion !== null;
    announce(
      resolved
        ? 'All target bindings resolved.'
        : policyClearedOrIncompatible
          ? 'Target binding updated. Selected policy cleared because it is incompatible with the new target bindings.'
          : 'Target binding updated. Select missing target bindings.',
    );
  };

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    onClearFileAndSubmitErrors();
    if (file.size > MAX_IMPORT_BYTES) {
      onFileError('Selected file exceeds the 1 MiB maximum import size.');
      keepUploadTriggerFocus();
      return;
    }
    const readSeq = fileReadSeqRef.current + 1;
    fileReadSeqRef.current = readSeq;
    const reader = new FileReader();
    reader.onload = () => {
      if (!isMountedRef.current || fileReadSeqRef.current !== readSeq) return;
      const text = typeof reader.result === 'string' ? reader.result : '';
      const nextParsed = parsePipelineExportJson(text);
      if (nextParsed.error || !nextParsed.exportBundle) {
        onFileError(nextParsed.error ?? 'Upload or paste a valid v1 pipeline JSON file first.');
        keepUploadTriggerFocus();
        return;
      }
      armSummaryFocus();
      onFileLoaded(file.name, text);
      announce(
        `Loaded ${file.name}. Valid v${nextParsed.exportBundle.export_version} config with ${nextParsed.fieldCount} fields.`,
      );
    };
    reader.onerror = () => {
      if (!isMountedRef.current || fileReadSeqRef.current !== readSeq) return;
      onFileError('Could not read the selected file.');
      keepUploadTriggerFocus();
    };
    reader.readAsText(file);
  };

  return (
    <>
      {/* Hidden file input */}
      <input
        ref={fileInputRef}
        type="file"
        accept=".json,application/json"
        tabIndex={-1}
        aria-hidden="true"
        aria-label="Upload pipeline JSON file"
        data-testid="import-pipeline-file-input"
        onChange={handleFileChange}
        className="hidden"
      />

      {/* 1. Compact segmented mode toggle */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div
          role="group"
          aria-label="Import mode"
          className="inline-flex rounded-lg border border-outline bg-slate-50 p-1"
        >
          <button
            type="button"
            aria-pressed={mode === 'create'}
            onClick={() => onModeChange('create')}
            className={`rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors focus-ring-visible ${
              mode === 'create'
                ? 'border border-indigo-200 bg-indigo-50 text-indigo-800 font-semibold'
                : 'text-slate-700 hover:text-slate-900'
            }`}
          >
            Create new pipeline
          </button>
          <button
            type="button"
            aria-pressed={mode === 'update'}
            disabled={pipelines.length === 0}
            onClick={() => onModeChange('update')}
            className={`rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors focus-ring-visible disabled:opacity-50 ${
              mode === 'update'
                ? 'border border-indigo-200 bg-indigo-50 text-indigo-800 font-semibold'
                : 'text-slate-700 hover:text-slate-900'
            }`}
          >
            Update existing pipeline
          </button>
        </div>

        {mode === 'update' && (
          <div className="min-w-[200px] flex-1 max-w-xs">
            <label htmlFor="import-target-pipeline" className="sr-only">
              Target pipeline to update
            </label>
            <Select
              id="import-target-pipeline"
              aria-label="Target pipeline to update"
              required
              aria-required="true"
              invalid={Boolean(fieldErrors.targetPipeline)}
              aria-describedby={fieldErrors.targetPipeline ? targetPipelineErrorId : undefined}
              value={effectiveTargetPipelineId}
              onChange={(e) => onTargetPipelineChange(e.target.value)}
              className="w-full rounded-lg border border-outline px-3 py-1.5 text-xs"
            >
              {pipelines.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </Select>
            <FieldError id={targetPipelineErrorId} error={fieldErrors.targetPipeline} />
          </div>
        )}
      </div>

      {/* 2. File upload dropzone / loaded summary bar / paste editor */}
      {isLoadedSummaryVisible && bundle ? (
        <div className="rounded-lg border border-outline bg-slate-50/80 p-3.5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div role="status" aria-live="polite" className="flex items-center gap-2 min-w-0">
              <FileBraces className="h-4 w-4 shrink-0 text-indigo-700" aria-hidden="true" />
              <span className="truncate font-mono text-xs font-semibold text-slate-900">
                {sourceFileName ?? `${bundle.pipeline.name}.json`}
              </span>
              <span className="text-slate-600">
                · Valid v{bundle.export_version} config · {parsed.fieldCount} fields
              </span>
            </div>
            <div className="flex items-center gap-3 shrink-0">
              <button
                ref={summaryActionRef}
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="font-medium text-indigo-700 hover:underline focus-ring-visible rounded"
              >
                Replace file
              </button>
              <button
                type="button"
                onClick={() => {
                  armEditorFocus();
                  onShowPasteEditorChange(true);
                }}
                className="font-medium text-slate-700 hover:text-slate-900 hover:underline focus-ring-visible rounded"
              >
                Edit JSON
              </button>
              <button
                type="button"
                aria-expanded={showJsonPreview}
                aria-controls={showJsonPreview ? jsonPreviewId : undefined}
                onClick={onToggleJsonPreview}
                className="inline-flex items-center gap-1 font-medium text-slate-700 hover:text-slate-900 focus-ring-visible rounded"
              >
                <span>{showJsonPreview ? 'Hide JSON' : 'View JSON'}</span>
                {showJsonPreview ? (
                  <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                )}
              </button>
            </div>
          </div>
          {showJsonPreview && (
            <ScrollableRegion
              id={jsonPreviewId}
              ariaLabel="Imported pipeline JSON preview"
              className="max-h-48 rounded-lg border border-slate-200 bg-white p-3"
            >
              <pre className="font-mono text-[11px] leading-relaxed text-slate-800 whitespace-pre">
                {JSON.stringify(bundle, null, 2)}
              </pre>
            </ScrollableRegion>
          )}
        </div>
      ) : (
        <div className="rounded-lg border border-outline bg-slate-50/70 p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-slate-700">
              <Upload className="h-4 w-4 text-indigo-700" aria-hidden="true" />
              <span className="font-medium text-slate-900">
                Choose a `.json` export file or paste JSON below
              </span>
            </div>
            <div className="flex items-center gap-2">
              <OutlinedButton
                id="import-upload-json-button"
                ref={uploadTriggerRef}
                type="button"
                onClick={() => fileInputRef.current?.click()}
                size="sm"
              >
                <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                Upload JSON file
              </OutlinedButton>
              {!showPasteEditor && (
                <OutlinedButton
                  type="button"
                  onClick={() => {
                    armEditorFocus();
                    onShowPasteEditorChange(true);
                  }}
                  size="sm"
                >
                  <ClipboardPaste className="h-3.5 w-3.5" aria-hidden="true" />
                  Paste JSON
                </OutlinedButton>
              )}
              {showPasteEditor && bundle && (
                <OutlinedButton
                  type="button"
                  onClick={() => {
                    armSummaryFocus();
                    onShowPasteEditorChange(false);
                  }}
                  size="sm"
                >
                  Done editing
                </OutlinedButton>
              )}
            </div>
          </div>

          {showPasteEditor && (
            <div className="space-y-1.5">
              <label
                htmlFor="import-pipeline-json-textarea"
                className="block text-xs font-medium text-slate-700"
              >
                Pipeline export JSON (v1)
              </label>
              <TextArea
                ref={jsonTextareaRef}
                id="import-pipeline-json-textarea"
                rows={7}
                required
                aria-required="true"
                invalid={Boolean(jsonFieldError)}
                aria-describedby={jsonFieldError ? jsonErrorId : undefined}
                value={rawJson}
                onChange={(e) => onRawJsonChange(e.target.value)}
                placeholder='{"export_version":"1","pipeline":{"name":"...","connection_id":"..."}}'
                className="w-full rounded-lg p-3 font-mono text-xs focus-ring-visible"
              />
              <FieldError id={jsonErrorId} error={jsonFieldError} live="polite" />
            </div>
          )}
        </div>
      )}

      {/* Form-level / file / API error summary */}
      <FormErrorSummary id={formErrorId} error={summaryError} />

      {/* 3. Target bindings section */}
      {bundle && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-slate-900">Target bindings</h3>
            <span
              role="status"
              aria-live="polite"
              className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${
                hasLookupError
                  ? 'border-rose-200 bg-rose-50 text-rose-800'
                  : allReferencesResolved
                    ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                    : 'border-amber-200 bg-amber-50 text-amber-800'
              }`}
            >
              {hasLookupError ? (
                <>
                  <CircleExclamationPoint
                    className="h-3.5 w-3.5 text-rose-700"
                    aria-hidden="true"
                  />
                  Lookup error
                </>
              ) : allReferencesResolved ? (
                <>
                  <CircleCheck className="h-3.5 w-3.5 text-emerald-700" aria-hidden="true" />
                  All references resolved
                </>
              ) : (
                <>
                  <CircleExclamationPoint
                    className="h-3.5 w-3.5 text-amber-700"
                    aria-hidden="true"
                  />
                  {isAnyLookupLoading
                    ? 'Loading target bindings…'
                    : 'Select missing target bindings'}
                </>
              )}
            </span>
          </div>

          {Boolean(connectionsQueryStatus.error) && (
            <QueryErrorBanner
              error={connectionsQueryStatus.error}
              title="Unable to load source connections."
              onRetry={() =>
                retryLookupWithFocus('import-source-connection', connectionsQueryStatus)
              }
              isRetrying={connectionsQueryStatus.isFetching}
              compact
              testId="import-connections-error-banner"
            />
          )}
          {Boolean(sinksQueryStatus.error) && (
            <QueryErrorBanner
              error={sinksQueryStatus.error}
              title="Unable to load target sinks."
              onRetry={() => retryLookupWithFocus('import-target-sink', sinksQueryStatus)}
              isRetrying={sinksQueryStatus.isFetching}
              compact
              testId="import-sinks-error-banner"
            />
          )}
          {Boolean(policiesQueryStatus.error) && (
            <QueryErrorBanner
              error={policiesQueryStatus.error}
              title="Unable to load policies."
              onRetry={() => retryLookupWithFocus('import-approved-policy', policiesQueryStatus)}
              isRetrying={policiesQueryStatus.isFetching}
              compact
              testId="import-policies-error-banner"
            />
          )}
          {hasSelectedPolicy && Boolean(approvedVersionsQueryStatus.error) && (
            <QueryErrorBanner
              error={approvedVersionsQueryStatus.error}
              title="Unable to load approved policy versions."
              onRetry={() =>
                retryLookupWithFocus('import-policy-version', approvedVersionsQueryStatus)
              }
              isRetrying={approvedVersionsQueryStatus.isFetching}
              compact
              testId="import-policy-versions-error-banner"
            />
          )}

          <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
            <div className="space-y-1">
              <label
                htmlFor="import-source-connection"
                className="block text-xs font-medium text-slate-700"
              >
                Source connection
              </label>
              <QueryBackedSelect
                id="import-source-connection"
                required
                aria-required="true"
                invalid={Boolean(fieldErrors.connection)}
                aria-describedby={fieldErrors.connection ? connectionErrorId : undefined}
                {...connectionsQueryStatus}
                error={undefined}
                disabled={
                  Boolean(connectionsQueryStatus.isLoading) || Boolean(connectionsQueryStatus.error)
                }
                loadingLabel="Loading source connections…"
                errorTitle="Could not load source connections"
                value={
                  connectionsQueryStatus.isLoading || connectionsQueryStatus.error
                    ? ''
                    : effectiveConnectionId
                }
                onChange={(e) => {
                  const nextValue = e.target.value;
                  onConnectionChange(nextValue);
                  announceBindingStatus({
                    connectionId: nextValue,
                    sinkId: effectiveSinkId,
                    policyId: effectivePolicyId,
                    policyVersion: effectivePolicyVersion,
                  });
                }}
                className="w-full rounded-lg px-3 py-2 text-xs"
              >
                <option value="">Select connection…</option>
                {connections.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </QueryBackedSelect>
              <FieldError id={connectionErrorId} error={fieldErrors.connection} />
            </div>

            <div className="space-y-1">
              <label
                htmlFor="import-target-sink"
                className="block text-xs font-medium text-slate-700"
              >
                Target sink
              </label>
              <QueryBackedSelect
                id="import-target-sink"
                required
                aria-required="true"
                invalid={Boolean(fieldErrors.sink)}
                aria-describedby={fieldErrors.sink ? sinkErrorId : undefined}
                {...sinksQueryStatus}
                error={undefined}
                disabled={Boolean(sinksQueryStatus.isLoading) || Boolean(sinksQueryStatus.error)}
                loadingLabel="Loading target sinks…"
                errorTitle="Could not load target sinks"
                value={sinksQueryStatus.isLoading || sinksQueryStatus.error ? '' : effectiveSinkId}
                onChange={(e) => {
                  const nextValue = e.target.value;
                  onSinkChange(nextValue);
                  announceBindingStatus({
                    connectionId: effectiveConnectionId,
                    sinkId: nextValue,
                    policyId: effectivePolicyId,
                    policyVersion: effectivePolicyVersion,
                  });
                }}
                className="w-full rounded-lg px-3 py-2 text-xs"
              >
                <option value="">Select sink…</option>
                {sinks.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </QueryBackedSelect>
              <FieldError id={sinkErrorId} error={fieldErrors.sink} />
            </div>

            <div className="space-y-1">
              <label
                htmlFor="import-approved-policy"
                className="block text-xs font-medium text-slate-700"
              >
                Approved policy
              </label>
              <QueryBackedSelect
                id="import-approved-policy"
                required
                aria-required="true"
                invalid={Boolean(fieldErrors.policy)}
                aria-describedby={policyDescribedBy}
                {...policiesQueryStatus}
                error={undefined}
                disabled={
                  Boolean(policiesQueryStatus.isLoading) || Boolean(policiesQueryStatus.error)
                }
                loadingLabel="Loading approved policies…"
                errorTitle="Could not load approved policies"
                value={
                  policiesQueryStatus.isLoading || policiesQueryStatus.error
                    ? ''
                    : effectivePolicyId
                }
                onChange={(e) => {
                  const nextValue = e.target.value;
                  onPolicyChange(nextValue);
                  announce(
                    nextValue
                      ? 'Approved policy updated.'
                      : 'Target binding updated. Select missing target bindings.',
                  );
                }}
                className="w-full rounded-lg px-3 py-2 text-xs"
              >
                <option value="">Select policy…</option>
                {policies.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </QueryBackedSelect>
              {showEmptyCompatiblePoliciesHint && bundle && (
                <p id={policyHintId} className="text-[11px] text-slate-600">
                  No active policies match the selected connection, sink, and target mode (
                  {bundle.pipeline.target_mode}).
                </p>
              )}
              <FieldError id={policyErrorId} error={fieldErrors.policy} />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            <div className="space-y-1">
              <label
                htmlFor="import-pipeline-name"
                className="block text-xs font-medium text-slate-700"
              >
                Pipeline name
              </label>
              <TextInput
                id="import-pipeline-name"
                required
                aria-required="true"
                invalid={Boolean(fieldErrors.name)}
                aria-describedby={fieldErrors.name ? nameErrorId : undefined}
                value={effectiveName}
                onChange={(e) => onNameChange(e.target.value)}
                placeholder="Pipeline name"
                className="w-full rounded-lg px-3 py-1.5 text-xs"
              />
              <FieldError id={nameErrorId} error={fieldErrors.name} />
            </div>

            <div className="space-y-1">
              <label
                htmlFor="import-policy-version"
                className="block text-xs font-medium text-slate-700"
              >
                Approved policy version
              </label>
              <QueryBackedSelect
                id="import-policy-version"
                required
                aria-required="true"
                invalid={Boolean(fieldErrors.policyVersion)}
                aria-describedby={fieldErrors.policyVersion ? policyVersionErrorId : undefined}
                {...approvedVersionsQueryStatus}
                error={undefined}
                loadingLabel="Loading approved policy versions…"
                errorTitle="Could not load approved policy versions"
                disabled={
                  !hasSelectedPolicy ||
                  Boolean(approvedVersionsQueryStatus.isLoading) ||
                  Boolean(approvedVersionsQueryStatus.error) ||
                  approvedVersions.length === 0
                }
                value={
                  approvedVersionsQueryStatus.isLoading ||
                  approvedVersionsQueryStatus.error ||
                  effectivePolicyVersion === null
                    ? ''
                    : String(effectivePolicyVersion)
                }
                onChange={(e) => {
                  const num = Number(e.target.value);
                  const nextVersion = Number.isInteger(num) && num > 0 ? num : null;
                  onPolicyVersionChange(nextVersion);
                  announceBindingStatus({
                    connectionId: effectiveConnectionId,
                    sinkId: effectiveSinkId,
                    policyId: effectivePolicyId,
                    policyVersion: nextVersion,
                  });
                }}
                className="w-full rounded-lg px-3 py-1.5 text-xs"
              >
                {approvedVersions.length === 0 ? (
                  <option value="">No approved versions available</option>
                ) : (
                  approvedVersions.map((v) => (
                    <option key={v.id} value={v.version}>
                      v{v.version} (Approved)
                    </option>
                  ))
                )}
              </QueryBackedSelect>
              <FieldError id={policyVersionErrorId} error={fieldErrors.policyVersion} />
            </div>
          </div>

          {/* 4. Schedule safety checkbox + exported schedules preview */}
          <div className="space-y-2 pt-1">
            <label className="flex items-center gap-2.5 text-xs text-slate-800 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={keepSchedulePaused}
                disabled={exportedSchedules.length === 0}
                onChange={(e) => onKeepSchedulePausedChange(e.target.checked)}
                className="h-4 w-4 rounded border-outline text-indigo-700 focus-ring-visible"
              />
              <span className="font-medium text-slate-900">
                {exportedSchedules.length > 1
                  ? `Keep all ${exportedSchedules.length} schedules paused on import`
                  : 'Keep schedule paused on import'}
                {exportedSchedules.length === 0 && (
                  <span className="font-normal text-slate-600"> (no cron schedule configured)</span>
                )}
              </span>
            </label>
            {exportedSchedules.length > 0 && (
              <ul
                data-testid="import-schedules-preview"
                className="ml-6 divide-y divide-slate-200 rounded-lg border border-outline bg-slate-50/80"
              >
                {exportedSchedules.map((entry, idx) => {
                  const label = entry.label?.trim();
                  const tz = entry.timezone?.trim() || 'UTC';
                  return (
                    <li
                      key={`${entry.cron}-${tz}-${idx}`}
                      className="px-3 py-1.5 font-mono text-[11px] text-slate-700"
                    >
                      {label ? `${label} · ` : ''}
                      {entry.cron} · {tz}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      )}

      {/* 5. Unmatched exported tags notice */}
      <div role="status" aria-live="polite" aria-atomic="true" className="empty:m-0">
        {bundle && tagResolution.skippedNames.length > 0 && (
          <div
            data-testid="import-skipped-tags-notice"
            className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3.5 py-2 text-xs text-amber-900"
          >
            <TriangleExclamationPoint
              className="mt-0.5 h-4 w-4 shrink-0 text-amber-700"
              aria-hidden="true"
            />
            <p className="wrap-break-word">
              {tagResolution.skippedNames.length === 1
                ? '1 exported tag not found in this workspace will be skipped: '
                : `${tagResolution.skippedNames.length} exported tags not found in this workspace will be skipped: `}
              <span className="font-mono text-[11px] font-medium">
                {tagResolution.skippedNames.join(', ')}
              </span>
              {tagResolution.matchedNames.length > 0 && (
                <>
                  {' '}
                  (
                  {tagResolution.matchedNames.length === 1
                    ? '1 tag matched: '
                    : `${tagResolution.matchedNames.length} tags matched: `}
                  <span className="font-mono text-[11px] font-medium">
                    {tagResolution.matchedNames.join(', ')}
                  </span>
                  )
                </>
              )}
              .
            </p>
          </div>
        )}
      </div>
    </>
  );
}

interface ImportPipelineModalProps {
  open: boolean;
  pipelines: readonly Pipeline[];
  workspaceTags: readonly PipelineTag[];
  returnFocusRef?: RefObject<HTMLElement | null>;
  onClose: () => void;
  onImported: (pipeline: Pipeline, mode: PipelineImportMode) => void;
}

export function ImportPipelineModal({
  open,
  pipelines,
  workspaceTags,
  returnFocusRef,
  onClose,
  onImported,
}: ImportPipelineModalProps) {
  const titleId = useId();
  const uploadTriggerRef = useRef<HTMLButtonElement | null>(null);

  const importPipeline = useImportPipeline();
  const connectionsQuery = useConnections();
  const sinksQuery = useSinks();
  const policiesQuery = usePolicies();

  const connections = useMemo(() => connectionsQuery.data ?? [], [connectionsQuery.data]);
  const sinks = useMemo(() => sinksQuery.data ?? [], [sinksQuery.data]);
  const policies = useMemo(
    () => (policiesQuery.data ?? []).filter((p) => !p.archived_at),
    [policiesQuery.data],
  );

  const [mode, setMode] = useState<PipelineImportMode>('create');
  const [targetPipelineId, setTargetPipelineId] = useState('');
  const [sourceFileName, setSourceFileName] = useState<string | null>(null);
  const [rawJson, setRawJson] = useState('');
  const [showPasteEditor, setShowPasteEditor] = useState(false);
  const [showJsonPreview, setShowJsonPreview] = useState(false);

  const [nameOverride, setNameOverride] = useState<string | null>(null);
  const [connectionOverride, setConnectionOverride] = useState<string | null>(null);
  const [sinkOverride, setSinkOverride] = useState<string | null>(null);
  const [policyOverride, setPolicyOverride] = useState<string | null>(null);
  const [policyVersionOverride, setPolicyVersionOverride] = useState<number | null>(null);
  const [keepSchedulePaused, setKeepSchedulePaused] = useState(true);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<ImportPipelineFieldErrors>({});

  const parsed = useMemo(() => parsePipelineExportJson(rawJson), [rawJson]);
  const bundle = parsed.exportBundle;

  // Auto-resolve target pipeline for update mode by matching exported name when user hasn't picked one.
  const effectiveTargetPipelineId = useMemo(() => {
    if (targetPipelineId && pipelines.some((p) => p.id === targetPipelineId)) {
      return targetPipelineId;
    }
    if (bundle) {
      const byName = pipelines.find((p) => p.name === bundle.pipeline.name);
      if (byName) return byName.id;
    }
    return pipelines[0]?.id ?? '';
  }, [targetPipelineId, pipelines, bundle]);

  const effectiveName = nameOverride ?? bundle?.pipeline.name ?? '';

  // Resolve connection_id: user override -> exact ID match -> reference name match -> empty.
  const effectiveConnectionId = useMemo(() => {
    if (connectionOverride !== null) return connectionOverride;
    if (!bundle) return '';
    if (connections.some((c) => c.id === bundle.pipeline.connection_id)) {
      return bundle.pipeline.connection_id;
    }
    const refName = bundle.references?.connection_name;
    if (refName) {
      const byName = connections.find((c) => c.name === refName);
      if (byName) return byName.id;
    }
    return '';
  }, [connectionOverride, bundle, connections]);

  // Resolve sink_id: user override -> exact ID match -> reference name match -> empty.
  const effectiveSinkId = useMemo(() => {
    if (sinkOverride !== null) return sinkOverride;
    if (!bundle) return '';
    if (sinks.some((s) => s.id === bundle.pipeline.sink_id)) {
      return bundle.pipeline.sink_id;
    }
    const refName = bundle.references?.sink_name;
    if (refName) {
      const byName = sinks.find((s) => s.name === refName);
      if (byName) return byName.id;
    }
    return '';
  }, [sinkOverride, bundle, sinks]);

  const compatiblePolicies = useMemo(() => {
    if (!bundle) return [];
    return policies.filter((p) =>
      isPolicyCompatible(p, bundle.pipeline.target_mode, effectiveConnectionId, effectiveSinkId),
    );
  }, [bundle, policies, effectiveConnectionId, effectiveSinkId]);

  // Resolve policy_id: compatible user override -> compatible exact ID match -> compatible reference name match -> empty.
  const effectivePolicyId = useMemo(() => {
    if (!bundle) return '';
    if (policyOverride !== null) {
      return compatiblePolicies.some((p) => p.id === policyOverride) ? policyOverride : '';
    }
    if (compatiblePolicies.some((p) => p.id === bundle.pipeline.policy_id)) {
      return bundle.pipeline.policy_id;
    }
    const refName = bundle.references?.policy_name;
    if (refName) {
      const byName = compatiblePolicies.find((p) => p.name === refName);
      if (byName) return byName.id;
    }
    return '';
  }, [policyOverride, bundle, compatiblePolicies]);

  const selectedCompatiblePolicy = useMemo(() => {
    if (!bundle || !effectivePolicyId || !effectiveConnectionId || !effectiveSinkId) {
      return null;
    }
    return compatiblePolicies.find((p) => p.id === effectivePolicyId) ?? null;
  }, [bundle, effectivePolicyId, effectiveConnectionId, effectiveSinkId, compatiblePolicies]);

  const approvedVersionsQuery = usePolicyVersionSummaries(effectivePolicyId || null, 'approved');
  const approvedVersions = useMemo(
    () => approvedVersionsQuery.data ?? [],
    [approvedVersionsQuery.data],
  );

  const effectivePolicyVersion = useMemo(() => {
    if (
      policyVersionOverride !== null &&
      approvedVersions.some((v) => v.version === policyVersionOverride)
    ) {
      return policyVersionOverride;
    }
    if (
      bundle &&
      effectivePolicyId === bundle.pipeline.policy_id &&
      approvedVersions.some((v) => v.version === bundle.pipeline.policy_version)
    ) {
      return bundle.pipeline.policy_version;
    }
    return approvedVersions[0]?.version ?? null;
  }, [policyVersionOverride, approvedVersions, bundle, effectivePolicyId]);

  // Resolve workspace tags by ID or name and surface any unmatched exported tags before import.
  const tagResolution = useMemo(() => {
    if (!bundle) {
      return {
        resolvedIds: [] as string[],
        matchedNames: [] as string[],
        skippedNames: [] as string[],
      };
    }
    const exportedIds = bundle.pipeline.tag_ids ?? [];
    const tagById = new Map(workspaceTags.map((t) => [t.id, t]));
    const tagByName = new Map(workspaceTags.map((t) => [t.name.toLowerCase(), t]));
    const refNameById = new Map((bundle.references?.tags ?? []).map((t) => [t.id, t.name]));
    const resolvedIds: string[] = [];
    const matchedNames: string[] = [];
    const skippedNames: string[] = [];
    for (const id of exportedIds) {
      const direct = tagById.get(id);
      if (direct) {
        if (!resolvedIds.includes(direct.id)) {
          resolvedIds.push(direct.id);
          matchedNames.push(direct.name);
        }
        continue;
      }
      const refName = refNameById.get(id);
      if (refName) {
        const byName = tagByName.get(refName.toLowerCase());
        if (byName) {
          if (!resolvedIds.includes(byName.id)) {
            resolvedIds.push(byName.id);
            matchedNames.push(byName.name);
          }
          continue;
        }
      }
      const skippedLabel = refName ?? id;
      if (!skippedNames.includes(skippedLabel)) {
        skippedNames.push(skippedLabel);
      }
    }
    return { resolvedIds, matchedNames, skippedNames };
  }, [bundle, workspaceTags]);

  const resolvedTagIds = tagResolution.resolvedIds;

  const exportedSchedules = useMemo((): PipelineScheduleEntryInput[] => {
    if (!bundle) return [];
    if (Array.isArray(bundle.pipeline.schedules)) {
      return bundle.pipeline.schedules;
    }
    const legacyCron = bundle.pipeline.schedule_cron?.trim();
    if (legacyCron) {
      return [
        {
          label: null,
          cron: legacyCron,
          timezone: bundle.pipeline.schedule_timezone ?? null,
          enabled: bundle.pipeline.schedule_enabled ?? false,
        },
      ];
    }
    return [];
  }, [bundle]);

  const hasLookupError =
    connectionsQuery.isError ||
    sinksQuery.isError ||
    policiesQuery.isError ||
    (Boolean(effectivePolicyId) && approvedVersionsQuery.isError);

  const isAnyLookupLoading =
    connectionsQuery.isLoading ||
    sinksQuery.isLoading ||
    policiesQuery.isLoading ||
    (Boolean(effectivePolicyId) && approvedVersionsQuery.isLoading);

  const allReferencesResolved =
    Boolean(bundle) &&
    !hasLookupError &&
    !isAnyLookupLoading &&
    Boolean(effectiveConnectionId) &&
    Boolean(effectiveSinkId) &&
    Boolean(selectedCompatiblePolicy) &&
    effectivePolicyVersion !== null;

  const resetOverrides = () => {
    setNameOverride(null);
    setConnectionOverride(null);
    setSinkOverride(null);
    setPolicyOverride(null);
    setPolicyVersionOverride(null);
    setSubmitError(null);
    setFieldErrors({});
  };

  const handleSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (importPipeline.isPending || hasLookupError || isAnyLookupLoading) return;
    setSubmitError(null);

    if (!bundle) {
      const message = parsed.error ?? 'Upload or paste a valid v1 pipeline JSON file first.';
      if (showPasteEditor) {
        setFieldErrors({ json: message });
        focusFieldById('import-pipeline-json-textarea');
      } else {
        setFieldErrors({});
        setSubmitError(message);
        focusFieldById('import-upload-json-button');
      }
      return;
    }

    const nextErrors: ImportPipelineFieldErrors = {};
    if (mode === 'update' && !effectiveTargetPipelineId) {
      nextErrors.targetPipeline = 'Select an existing pipeline to update.';
    }
    if (!effectiveConnectionId) {
      nextErrors.connection = 'Select a source connection.';
    }
    if (!effectiveSinkId) {
      nextErrors.sink = 'Select a target sink.';
    }
    if (!effectivePolicyId) {
      nextErrors.policy =
        effectiveConnectionId && effectiveSinkId && compatiblePolicies.length === 0
          ? `No compatible approved policy is available for the selected connection, sink, and target mode (${bundle.pipeline.target_mode}).`
          : 'Select an approved policy.';
    } else if (effectiveConnectionId && effectiveSinkId && !selectedCompatiblePolicy) {
      nextErrors.policy = `Selected policy does not match the chosen connection, sink, and target mode (${bundle.pipeline.target_mode}).`;
    }
    if (!effectiveName.trim()) {
      nextErrors.name = 'Pipeline name is required.';
    }
    if (effectivePolicyVersion === null) {
      nextErrors.policyVersion = 'Select an approved policy version.';
    }

    if (
      nextErrors.targetPipeline ||
      nextErrors.connection ||
      nextErrors.sink ||
      nextErrors.policy ||
      nextErrors.name ||
      nextErrors.policyVersion
    ) {
      setFieldErrors(nextErrors);
      if (nextErrors.targetPipeline) {
        focusFieldById('import-target-pipeline');
      } else if (nextErrors.connection) {
        focusFieldById('import-source-connection');
      } else if (nextErrors.sink) {
        focusFieldById('import-target-sink');
      } else if (nextErrors.policy) {
        focusFieldById('import-approved-policy');
      } else if (nextErrors.name) {
        focusFieldById('import-pipeline-name');
      } else if (!focusFieldById('import-policy-version')) {
        focusFieldById('import-approved-policy');
      }
      return;
    }

    setFieldErrors({});

    const overrides: ImportPipelineOverrides = {};
    if (effectiveName.trim() !== bundle.pipeline.name) {
      overrides.name = effectiveName.trim();
    }
    if (effectiveConnectionId !== bundle.pipeline.connection_id) {
      overrides.connection_id = effectiveConnectionId;
    }
    if (effectiveSinkId !== bundle.pipeline.sink_id) {
      overrides.sink_id = effectiveSinkId;
    }
    if (effectivePolicyId !== bundle.pipeline.policy_id) {
      overrides.policy_id = effectivePolicyId;
    }
    if (effectivePolicyVersion !== bundle.pipeline.policy_version) {
      overrides.policy_version = effectivePolicyVersion;
    }
    const exportedTagIds = bundle.pipeline.tag_ids ?? [];
    if (
      resolvedTagIds.length !== exportedTagIds.length ||
      resolvedTagIds.some((id, idx) => id !== exportedTagIds[idx])
    ) {
      overrides.tag_ids = resolvedTagIds;
    }

    const hasOverrides = Object.keys(overrides).length > 0;
    const hasSchedules = exportedSchedules.length > 0;

    importPipeline.mutate(
      {
        mode,
        target_pipeline_id: mode === 'update' ? effectiveTargetPipelineId : undefined,
        export: bundle,
        overrides: hasOverrides ? overrides : undefined,
        activate_schedule: hasSchedules && !keepSchedulePaused,
      },
      {
        onSuccess: (result) => {
          onImported(result, mode);
        },
        onError: (err) => {
          setSubmitError(errorMessage(err));
        },
      },
    );
  };

  if (!open) return null;

  const summaryError = submitError ?? fileError ?? (!showPasteEditor ? parsed.error : null);

  const connectionsQueryStatus: PickerQueryStatus = {
    isLoading: connectionsQuery.isLoading,
    error: connectionsQuery.error,
    isFetching: connectionsQuery.isFetching,
    onRetry: () => {
      void connectionsQuery.refetch();
    },
  };

  const sinksQueryStatus: PickerQueryStatus = {
    isLoading: sinksQuery.isLoading,
    error: sinksQuery.error,
    isFetching: sinksQuery.isFetching,
    onRetry: () => {
      void sinksQuery.refetch();
    },
  };

  const policiesQueryStatus: PickerQueryStatus = {
    isLoading: policiesQuery.isLoading,
    error: policiesQuery.error,
    isFetching: policiesQuery.isFetching,
    onRetry: () => {
      void policiesQuery.refetch();
    },
  };

  const approvedVersionsQueryStatus: PickerQueryStatus = effectivePolicyId
    ? {
        isLoading: approvedVersionsQuery.isLoading,
        error: approvedVersionsQuery.error,
        isFetching: approvedVersionsQuery.isFetching,
        onRetry: () => {
          void approvedVersionsQuery.refetch();
        },
      }
    : {};

  return (
    <ModalDialog
      open={open}
      onClose={onClose}
      labelledBy={titleId}
      returnFocusRef={returnFocusRef}
      preventClose={importPipeline.isPending}
      className="w-full max-w-2xl rounded-xl border border-slate-200 bg-white shadow-xl"
      dialogTestId="import-pipeline-modal"
      header={
        <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-6 py-4">
          <div className="min-w-0">
            <Heading level="dialog" id={titleId}>
              Import Pipeline JSON
            </Heading>
            <p className="mt-0.5 text-xs text-slate-600">
              Upload or paste a versioned pipeline configuration file (v1).
            </p>
          </div>
          <button
            type="button"
            disabled={importPipeline.isPending}
            onClick={onClose}
            aria-label="Close import pipeline dialog"
            className="shrink-0 rounded-lg p-1.5 text-slate-600 hover:bg-slate-100 hover:text-slate-900 focus-ring-visible disabled:opacity-50"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      }
      formProps={{
        onSubmit: handleSubmit,
        noValidate: true,
      }}
      bodyClassName="px-6 py-5 space-y-5 text-xs"
      footer={
        <div className="flex items-center justify-end gap-2.5 border-t border-slate-200 bg-slate-50/70 px-6 py-3.5">
          <OutlinedButton type="button" disabled={importPipeline.isPending} onClick={onClose}>
            Cancel
          </OutlinedButton>
          <ActionButton
            type="submit"
            disabled={hasLookupError || isAnyLookupLoading}
            pending={importPipeline.isPending}
            preserveFocusWhenPending
            pendingLabel={mode === 'create' ? 'Importing…' : 'Updating…'}
          >
            {mode === 'create' ? 'Import & Create Pipeline' : 'Import & Update Pipeline'}
          </ActionButton>
        </div>
      }
    >
      <ImportPipelineModalBody
        mode={mode}
        pipelines={pipelines}
        effectiveTargetPipelineId={effectiveTargetPipelineId}
        sourceFileName={sourceFileName}
        rawJson={rawJson}
        showPasteEditor={showPasteEditor}
        showJsonPreview={showJsonPreview}
        parsed={parsed}
        bundle={bundle}
        allReferencesResolved={allReferencesResolved}
        connections={connections}
        sinks={sinks}
        policies={compatiblePolicies}
        approvedVersions={approvedVersions}
        connectionsQueryStatus={connectionsQueryStatus}
        sinksQueryStatus={sinksQueryStatus}
        policiesQueryStatus={policiesQueryStatus}
        approvedVersionsQueryStatus={approvedVersionsQueryStatus}
        effectiveConnectionId={effectiveConnectionId}
        effectiveSinkId={effectiveSinkId}
        effectivePolicyId={effectivePolicyId}
        effectiveName={effectiveName}
        effectivePolicyVersion={effectivePolicyVersion}
        keepSchedulePaused={keepSchedulePaused}
        exportedSchedules={exportedSchedules}
        tagResolution={tagResolution}
        hasLookupError={hasLookupError}
        isAnyLookupLoading={isAnyLookupLoading}
        fieldErrors={fieldErrors}
        summaryError={summaryError}
        uploadTriggerRef={uploadTriggerRef}
        onModeChange={(nextMode) => {
          setMode(nextMode);
          setSubmitError(null);
          setFieldErrors((prev) => ({ ...prev, targetPipeline: undefined }));
        }}
        onTargetPipelineChange={(pipelineId) => {
          setTargetPipelineId(pipelineId);
          setSubmitError(null);
          setFieldErrors((prev) => ({ ...prev, targetPipeline: undefined }));
        }}
        onShowPasteEditorChange={setShowPasteEditor}
        onToggleJsonPreview={() => setShowJsonPreview((prev) => !prev)}
        onRawJsonChange={(value) => {
          setRawJson(value);
          setSourceFileName('pasted-config.json');
          setFileError(null);
          resetOverrides();
        }}
        onFileLoaded={(fileName, text) => {
          setSourceFileName(fileName);
          setRawJson(text);
          setShowPasteEditor(false);
          setShowJsonPreview(false);
          resetOverrides();
        }}
        onFileError={setFileError}
        onClearFileAndSubmitErrors={() => {
          setFileError(null);
          setSubmitError(null);
        }}
        onConnectionChange={(value) => {
          setConnectionOverride(value);
          setSubmitError(null);
          const selectedPolicy = effectivePolicyId
            ? policies.find((p) => p.id === effectivePolicyId)
            : undefined;
          const policyBecameIncompatible =
            Boolean(effectivePolicyId) &&
            (!bundle ||
              !selectedPolicy ||
              !isPolicyCompatible(
                selectedPolicy,
                bundle.pipeline.target_mode,
                value,
                effectiveSinkId,
              ));
          if (policyBecameIncompatible) {
            setPolicyOverride(null);
            setPolicyVersionOverride(null);
          }
          setFieldErrors((prev) => ({
            ...prev,
            connection: undefined,
            ...(policyBecameIncompatible ? { policy: undefined, policyVersion: undefined } : {}),
          }));
        }}
        onSinkChange={(value) => {
          setSinkOverride(value);
          setSubmitError(null);
          const selectedPolicy = effectivePolicyId
            ? policies.find((p) => p.id === effectivePolicyId)
            : undefined;
          const policyBecameIncompatible =
            Boolean(effectivePolicyId) &&
            (!bundle ||
              !selectedPolicy ||
              !isPolicyCompatible(
                selectedPolicy,
                bundle.pipeline.target_mode,
                effectiveConnectionId,
                value,
              ));
          if (policyBecameIncompatible) {
            setPolicyOverride(null);
            setPolicyVersionOverride(null);
          }
          setFieldErrors((prev) => ({
            ...prev,
            sink: undefined,
            ...(policyBecameIncompatible ? { policy: undefined, policyVersion: undefined } : {}),
          }));
        }}
        onPolicyChange={(value) => {
          setPolicyOverride(value);
          setPolicyVersionOverride(null);
          setSubmitError(null);
          setFieldErrors((prev) => ({ ...prev, policy: undefined, policyVersion: undefined }));
        }}
        onNameChange={(value) => {
          setNameOverride(value);
          setSubmitError(null);
          setFieldErrors((prev) => ({ ...prev, name: undefined }));
        }}
        onPolicyVersionChange={(value) => {
          setPolicyVersionOverride(value);
          setSubmitError(null);
          setFieldErrors((prev) => ({ ...prev, policyVersion: undefined }));
        }}
        onKeepSchedulePausedChange={setKeepSchedulePaused}
      />
    </ModalDialog>
  );
}
