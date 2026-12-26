import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ClipboardPaste,
  FileJson,
  Upload,
  X,
} from 'lucide-react';
import { useId, useMemo, useRef, useState, type ChangeEvent, type SubmitEvent } from 'react';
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
} from '../api/types';
import { errorMessage } from '../api/client';
import { ActionButton, OutlinedButton, Select, TextInput } from './FormControls';
import { ModalDialog } from './ModalDialog';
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

export interface ImportPipelineModalProps {
  open: boolean;
  pipelines: readonly Pipeline[];
  workspaceTags: readonly PipelineTag[];
  onClose: () => void;
  onImported: (pipeline: Pipeline, mode: PipelineImportMode) => void;
}

export function ImportPipelineModal({
  open,
  pipelines,
  workspaceTags,
  onClose,
  onImported,
}: ImportPipelineModalProps) {
  const titleId = useId();
  const fileInputRef = useRef<HTMLInputElement | null>(null);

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

  // Resolve policy_id: user override -> exact ID match -> reference name match -> empty.
  const effectivePolicyId = useMemo(() => {
    if (policyOverride !== null) return policyOverride;
    if (!bundle) return '';
    if (policies.some((p) => p.id === bundle.pipeline.policy_id)) {
      return bundle.pipeline.policy_id;
    }
    const refName = bundle.references?.policy_name;
    if (refName) {
      const byName = policies.find((p) => p.name === refName);
      if (byName) return byName.id;
    }
    return '';
  }, [policyOverride, bundle, policies]);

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
    Boolean(effectivePolicyId) &&
    effectivePolicyVersion !== null;

  const resetOverrides = () => {
    setNameOverride(null);
    setConnectionOverride(null);
    setSinkOverride(null);
    setPolicyOverride(null);
    setPolicyVersionOverride(null);
    setSubmitError(null);
  };

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setFileError(null);
    setSubmitError(null);
    if (file.size > MAX_IMPORT_BYTES) {
      setFileError('Selected file exceeds the 1 MiB maximum import size.');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const text = typeof reader.result === 'string' ? reader.result : '';
      setSourceFileName(file.name);
      setRawJson(text);
      setShowPasteEditor(false);
      setShowJsonPreview(false);
      resetOverrides();
    };
    reader.onerror = () => {
      setFileError('Could not read the selected file.');
    };
    reader.readAsText(file);
  };

  const handleSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSubmitError(null);
    if (!bundle) {
      setSubmitError(parsed.error ?? 'Upload or paste a valid v1 pipeline JSON file first.');
      return;
    }
    if (mode === 'update' && !effectiveTargetPipelineId) {
      setSubmitError('Select an existing pipeline to update.');
      return;
    }
    if (!effectiveName.trim()) {
      setSubmitError('Pipeline name is required.');
      return;
    }
    if (
      !effectiveConnectionId ||
      !effectiveSinkId ||
      !effectivePolicyId ||
      effectivePolicyVersion === null
    ) {
      setSubmitError('Select a valid source connection, target sink, and approved policy version.');
      return;
    }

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

  const canSubmit =
    !importPipeline.isPending &&
    !hasLookupError &&
    !isAnyLookupLoading &&
    Boolean(bundle) &&
    allReferencesResolved &&
    Boolean(effectiveName.trim()) &&
    (mode === 'create' || Boolean(effectiveTargetPipelineId));

  const displayedError = submitError ?? fileError ?? parsed.error;

  return (
    <ModalDialog
      open={open}
      onClose={onClose}
      labelledBy={titleId}
      preventClose={importPipeline.isPending}
      className="w-full max-w-2xl rounded-xl border border-slate-200 bg-white shadow-xl"
      dialogTestId="import-pipeline-modal"
      header={
        <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-6 py-4">
          <div className="min-w-0">
            <h2 id={titleId} className="text-lg font-semibold text-slate-900">
              Import Pipeline JSON
            </h2>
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
          <OutlinedButton
            type="button"
            disabled={importPipeline.isPending}
            onClick={onClose}
            className="rounded-full px-4 py-1.5 text-xs font-semibold"
          >
            Cancel
          </OutlinedButton>
          <ActionButton
            type="submit"
            disabled={!canSubmit}
            pending={importPipeline.isPending}
            pendingLabel={mode === 'create' ? 'Importing…' : 'Updating…'}
            className="rounded-full px-4 py-1.5 text-xs font-semibold"
          >
            {mode === 'create' ? 'Import & Create Pipeline' : 'Import & Update Pipeline'}
          </ActionButton>
        </div>
      }
    >
      {/* Hidden file input */}
      <input
        ref={fileInputRef}
        type="file"
        accept=".json,application/json"
        aria-label="Upload pipeline JSON file"
        onChange={handleFileChange}
        className="sr-only"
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
            onClick={() => {
              setMode('create');
              setSubmitError(null);
            }}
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
            onClick={() => {
              setMode('update');
              setSubmitError(null);
            }}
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
              value={effectiveTargetPipelineId}
              onChange={(e) => {
                setTargetPipelineId(e.target.value);
                setSubmitError(null);
              }}
              className="w-full rounded-lg border border-outline px-3 py-1.5 text-xs"
            >
              {pipelines.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </Select>
          </div>
        )}
      </div>

      {/* 2. File upload dropzone / loaded summary bar / paste editor */}
      {bundle && !showPasteEditor ? (
        <div className="rounded-lg border border-outline bg-slate-50/80 p-3.5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <FileJson className="h-4 w-4 shrink-0 text-indigo-700" aria-hidden="true" />
              <span className="truncate font-mono text-xs font-semibold text-slate-900">
                {sourceFileName ?? `${bundle.pipeline.name}.json`}
              </span>
              <span className="text-slate-600">
                · Valid v{bundle.export_version} config · {parsed.fieldCount} fields
              </span>
            </div>
            <div className="flex items-center gap-3 shrink-0">
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="font-medium text-indigo-700 hover:underline focus-ring-visible rounded"
              >
                Replace file
              </button>
              <button
                type="button"
                onClick={() => setShowPasteEditor(true)}
                className="font-medium text-slate-700 hover:text-slate-900 hover:underline focus-ring-visible rounded"
              >
                Edit JSON
              </button>
              <button
                type="button"
                aria-expanded={showJsonPreview}
                onClick={() => setShowJsonPreview((prev) => !prev)}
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
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium"
              >
                <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                Upload JSON file
              </OutlinedButton>
              {!showPasteEditor && (
                <OutlinedButton
                  type="button"
                  onClick={() => setShowPasteEditor(true)}
                  className="inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium"
                >
                  <ClipboardPaste className="h-3.5 w-3.5" aria-hidden="true" />
                  Paste JSON
                </OutlinedButton>
              )}
              {showPasteEditor && bundle && (
                <OutlinedButton
                  type="button"
                  onClick={() => setShowPasteEditor(false)}
                  className="rounded-full px-3 py-1 text-xs font-medium"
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
              <textarea
                id="import-pipeline-json-textarea"
                rows={7}
                value={rawJson}
                onChange={(e) => {
                  setRawJson(e.target.value);
                  setSourceFileName('pasted-config.json');
                  setFileError(null);
                  resetOverrides();
                }}
                placeholder='{"export_version":"1","pipeline":{"name":"...","connection_id":"..."}}'
                className="w-full rounded-lg border border-outline bg-white p-3 font-mono text-xs text-slate-900 placeholder:text-slate-500 focus-ring-visible"
              />
            </div>
          )}
        </div>
      )}

      {/* Error banner */}
      {displayedError && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-800"
        >
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600" aria-hidden="true" />
          <span className="wrap-break-word">{displayedError}</span>
        </div>
      )}

      {/* 3. Target bindings section */}
      {bundle && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-slate-900">Target bindings</h3>
            {hasLookupError ? (
              <span className="inline-flex items-center gap-1 rounded-full border border-rose-200 bg-rose-50 px-2.5 py-0.5 text-[11px] font-medium text-rose-800">
                <AlertCircle className="h-3.5 w-3.5 text-rose-700" aria-hidden="true" />
                Lookup error
              </span>
            ) : allReferencesResolved ? (
              <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-[11px] font-medium text-emerald-800">
                <CheckCircle2 className="h-3.5 w-3.5 text-emerald-700" aria-hidden="true" />
                All references resolved
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 rounded-full border border-amber-200 bg-amber-50 px-2.5 py-0.5 text-[11px] font-medium text-amber-800">
                <AlertCircle className="h-3.5 w-3.5 text-amber-700" aria-hidden="true" />
                {isAnyLookupLoading ? 'Loading target bindings…' : 'Select missing target bindings'}
              </span>
            )}
          </div>

          {connectionsQuery.isError && connectionsQuery.error && (
            <QueryErrorBanner
              error={connectionsQuery.error}
              title="Unable to load source connections."
              onRetry={() => void connectionsQuery.refetch()}
              isRetrying={connectionsQuery.isFetching}
              compact
              testId="import-connections-error-banner"
            />
          )}
          {sinksQuery.isError && sinksQuery.error && (
            <QueryErrorBanner
              error={sinksQuery.error}
              title="Unable to load target sinks."
              onRetry={() => void sinksQuery.refetch()}
              isRetrying={sinksQuery.isFetching}
              compact
              testId="import-sinks-error-banner"
            />
          )}
          {policiesQuery.isError && policiesQuery.error && (
            <QueryErrorBanner
              error={policiesQuery.error}
              title="Unable to load policies."
              onRetry={() => void policiesQuery.refetch()}
              isRetrying={policiesQuery.isFetching}
              compact
              testId="import-policies-error-banner"
            />
          )}
          {Boolean(effectivePolicyId) &&
            approvedVersionsQuery.isError &&
            approvedVersionsQuery.error && (
              <QueryErrorBanner
                error={approvedVersionsQuery.error}
                title="Unable to load approved policy versions."
                onRetry={() => void approvedVersionsQuery.refetch()}
                isRetrying={approvedVersionsQuery.isFetching}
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
              <Select
                id="import-source-connection"
                disabled={connectionsQuery.isLoading || connectionsQuery.isError}
                value={
                  connectionsQuery.isLoading || connectionsQuery.isError
                    ? ''
                    : effectiveConnectionId
                }
                onChange={(e) => {
                  setConnectionOverride(e.target.value);
                  setSubmitError(null);
                }}
                className="w-full rounded-lg border border-outline px-3 py-2 text-xs"
              >
                <option value="">
                  {connectionsQuery.isLoading
                    ? 'Loading connections…'
                    : connectionsQuery.isError
                      ? 'Failed to load connections'
                      : 'Select connection…'}
                </option>
                {connections.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </Select>
            </div>

            <div className="space-y-1">
              <label
                htmlFor="import-target-sink"
                className="block text-xs font-medium text-slate-700"
              >
                Target sink
              </label>
              <Select
                id="import-target-sink"
                disabled={sinksQuery.isLoading || sinksQuery.isError}
                value={sinksQuery.isLoading || sinksQuery.isError ? '' : effectiveSinkId}
                onChange={(e) => {
                  setSinkOverride(e.target.value);
                  setSubmitError(null);
                }}
                className="w-full rounded-lg border border-outline px-3 py-2 text-xs"
              >
                <option value="">
                  {sinksQuery.isLoading
                    ? 'Loading sinks…'
                    : sinksQuery.isError
                      ? 'Failed to load sinks'
                      : 'Select sink…'}
                </option>
                {sinks.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </Select>
            </div>

            <div className="space-y-1">
              <label
                htmlFor="import-approved-policy"
                className="block text-xs font-medium text-slate-700"
              >
                Approved policy
              </label>
              <Select
                id="import-approved-policy"
                disabled={policiesQuery.isLoading || policiesQuery.isError}
                value={policiesQuery.isLoading || policiesQuery.isError ? '' : effectivePolicyId}
                onChange={(e) => {
                  setPolicyOverride(e.target.value);
                  setPolicyVersionOverride(null);
                  setSubmitError(null);
                }}
                className="w-full rounded-lg border border-outline px-3 py-2 text-xs"
              >
                <option value="">
                  {policiesQuery.isLoading
                    ? 'Loading policies…'
                    : policiesQuery.isError
                      ? 'Failed to load policies'
                      : 'Select policy…'}
                </option>
                {policies.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </Select>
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
                value={effectiveName}
                onChange={(e) => {
                  setNameOverride(e.target.value);
                  setSubmitError(null);
                }}
                placeholder="Pipeline name"
                className="w-full rounded-lg border border-outline px-3 py-1.5 text-xs"
              />
            </div>

            <div className="space-y-1">
              <label
                htmlFor="import-policy-version"
                className="block text-xs font-medium text-slate-700"
              >
                Approved policy version
              </label>
              <Select
                id="import-policy-version"
                disabled={
                  !effectivePolicyId ||
                  approvedVersionsQuery.isLoading ||
                  approvedVersionsQuery.isError ||
                  approvedVersions.length === 0
                }
                value={
                  approvedVersionsQuery.isLoading ||
                  approvedVersionsQuery.isError ||
                  effectivePolicyVersion === null
                    ? ''
                    : String(effectivePolicyVersion)
                }
                onChange={(e) => {
                  const num = Number(e.target.value);
                  setPolicyVersionOverride(Number.isInteger(num) && num > 0 ? num : null);
                  setSubmitError(null);
                }}
                className="w-full rounded-lg border border-outline px-3 py-1.5 text-xs"
              >
                {approvedVersionsQuery.isLoading ? (
                  <option value="">Loading approved versions…</option>
                ) : approvedVersionsQuery.isError ? (
                  <option value="">Failed to load approved versions</option>
                ) : approvedVersions.length === 0 ? (
                  <option value="">No approved versions available</option>
                ) : (
                  approvedVersions.map((v) => (
                    <option key={v.id} value={v.version}>
                      v{v.version} (Approved)
                    </option>
                  ))
                )}
              </Select>
            </div>
          </div>

          {/* 4. Schedule safety checkbox + exported schedules preview */}
          <div className="space-y-2 pt-1">
            <label className="flex items-center gap-2.5 text-xs text-slate-800 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={keepSchedulePaused}
                disabled={exportedSchedules.length === 0}
                onChange={(e) => setKeepSchedulePaused(e.target.checked)}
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

          {/* 5. Unmatched exported tags notice */}
          {tagResolution.skippedNames.length > 0 && (
            <div
              data-testid="import-skipped-tags-notice"
              className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3.5 py-2 text-xs text-amber-900"
            >
              <AlertTriangle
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
      )}
    </ModalDialog>
  );
}
