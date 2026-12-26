import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  CircleExclamationPoint,
  Plus,
  Sparkles,
  Terminal,
  Trash,
  TriangleExclamationPoint,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { PostJobFailurePolicy, PostJobScriptInput } from '../api/types';
import {
  beautifyPostJobSql,
  validatePostJobSql,
  type PostJobSqlDiagnostic,
  type PostJobSqlDialect,
  type PostJobSqlValidationResult,
} from '../lib/postJobSql';
import { useDebouncedValue } from '../lib/useDebouncedValue';
import { useListRemovalFocus } from '../lib/useDismissFocusRestore';
import {
  FieldError,
  focusFieldById,
  FormErrorSummary,
  FormField,
  OutlinedButton,
  Select,
  Switch,
  TextInput,
} from './FormControls';
import { LiveStatusRegion } from './LiveStatusRegion';

const MAX_POST_JOB_SCRIPTS_PER_PIPELINE = 32;
const MAX_POST_JOB_SCRIPT_NAME_BYTES = 128;
const MIN_POST_JOB_SCRIPT_TIMEOUT_SECS = 1;
const MAX_POST_JOB_SCRIPT_TIMEOUT_SECS = 3600;
const DEFAULT_POST_JOB_SCRIPT_TIMEOUT_SECS = 120;
const MAX_POST_JOB_SCRIPT_SQL_BYTES = 64 * 1024;

const utf8Encoder = new TextEncoder();

function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).length;
}

export interface PostJobScriptDraft {
  clientKey: string;
  id?: string | null;
  name: string;
  sql: string;
  enabled: boolean;
  timeout_secs: string;
  on_failure: PostJobFailurePolicy;
}

type PostJobScriptFieldName = 'name' | 'timeout_secs' | 'sql';

interface PostJobScriptFieldErrors {
  name?: string;
  timeout_secs?: string;
  sql?: string;
}

export interface PostJobScriptsValidationResult {
  isValid: boolean;
  listError: string | null;
  byClientKey: Record<string, PostJobScriptFieldErrors>;
  firstInvalidClientKey: string | null;
  firstInvalidIndex: number | null;
  firstInvalidField: PostJobScriptFieldName | null;
}

export interface PostJobScriptFocusRequest {
  clientKey: string | null;
  fieldId: string;
  nonce: number;
}

export function getPostJobScriptFieldId(
  idPrefix: string,
  index: number,
  field: PostJobScriptFieldName,
): string {
  switch (field) {
    case 'name':
      return `${idPrefix}-post-job-name-${index}`;
    case 'timeout_secs':
      return `${idPrefix}-post-job-timeout-${index}`;
    case 'sql':
      return `${idPrefix}-post-job-sql-${index}`;
  }
}

export function getPostJobListErrorId(idPrefix: string): string {
  return `${idPrefix}-post-job-list-error`;
}

export function postJobScriptsToDrafts(
  scripts: ReadonlyArray<{
    id?: string | null;
    name: string;
    sql: string;
    enabled: boolean;
    timeout_secs: number;
    on_failure: PostJobFailurePolicy;
  }>,
): PostJobScriptDraft[] {
  return scripts.map((script, idx) => ({
    clientKey: script.id ?? `existing-${idx}-${script.name}`,
    id: script.id ?? null,
    name: script.name,
    sql: script.sql,
    enabled: script.enabled,
    timeout_secs: String(script.timeout_secs),
    on_failure: script.on_failure,
  }));
}

export function draftsToPostJobScriptInputs(
  drafts: ReadonlyArray<PostJobScriptDraft>,
): PostJobScriptInput[] {
  return drafts.map((draft) => {
    const parsedTimeout = Number.parseInt(draft.timeout_secs.trim(), 10);
    return {
      ...(draft.id ? { id: draft.id } : {}),
      name: draft.name.trim(),
      sql: draft.sql,
      enabled: draft.enabled,
      timeout_secs: Math.max(
        MIN_POST_JOB_SCRIPT_TIMEOUT_SECS,
        Math.min(
          MAX_POST_JOB_SCRIPT_TIMEOUT_SECS,
          Number.isFinite(parsedTimeout) ? parsedTimeout : DEFAULT_POST_JOB_SCRIPT_TIMEOUT_SECS,
        ),
      ),
      on_failure: draft.on_failure,
    };
  });
}

export function validatePostJobScripts(
  drafts: ReadonlyArray<PostJobScriptDraft>,
): PostJobScriptsValidationResult {
  const listError =
    drafts.length > MAX_POST_JOB_SCRIPTS_PER_PIPELINE
      ? `A pipeline may configure at most ${MAX_POST_JOB_SCRIPTS_PER_PIPELINE} post-job scripts.`
      : null;

  const byClientKey: Record<string, PostJobScriptFieldErrors> = {};
  const seenNames = new Set<string>();
  let firstInvalidClientKey: string | null = null;
  let firstInvalidIndex: number | null = null;
  let firstInvalidField: PostJobScriptFieldName | null = null;

  const recordFirstInvalid = (clientKey: string, index: number, field: PostJobScriptFieldName) => {
    if (firstInvalidClientKey === null) {
      firstInvalidClientKey = clientKey;
      firstInvalidIndex = index;
      firstInvalidField = field;
    }
  };

  for (let index = 0; index < drafts.length; index += 1) {
    const draft = drafts[index]!;
    const fieldErrors: PostJobScriptFieldErrors = {};

    const trimmedName = draft.name.trim();
    if (!trimmedName) {
      fieldErrors.name = 'Script name is required.';
      recordFirstInvalid(draft.clientKey, index, 'name');
    } else if (utf8ByteLength(trimmedName) > MAX_POST_JOB_SCRIPT_NAME_BYTES) {
      fieldErrors.name = `Script name must be at most ${MAX_POST_JOB_SCRIPT_NAME_BYTES} characters.`;
      recordFirstInvalid(draft.clientKey, index, 'name');
    } else {
      const normalized = trimmedName.toLowerCase();
      if (seenNames.has(normalized)) {
        fieldErrors.name = `Duplicate script name "${trimmedName}". Names must be unique.`;
        recordFirstInvalid(draft.clientKey, index, 'name');
      } else {
        seenNames.add(normalized);
      }
    }

    const trimmedTimeout = draft.timeout_secs.trim();
    if (!trimmedTimeout) {
      fieldErrors.timeout_secs = `Timeout is required (${MIN_POST_JOB_SCRIPT_TIMEOUT_SECS}–${MAX_POST_JOB_SCRIPT_TIMEOUT_SECS} seconds).`;
      recordFirstInvalid(draft.clientKey, index, 'timeout_secs');
    } else if (!/^\d+$/.test(trimmedTimeout)) {
      fieldErrors.timeout_secs = `Timeout must be a whole number between ${MIN_POST_JOB_SCRIPT_TIMEOUT_SECS} and ${MAX_POST_JOB_SCRIPT_TIMEOUT_SECS} seconds.`;
      recordFirstInvalid(draft.clientKey, index, 'timeout_secs');
    } else {
      const parsedTimeout = Number.parseInt(trimmedTimeout, 10);
      if (
        !Number.isSafeInteger(parsedTimeout) ||
        parsedTimeout < MIN_POST_JOB_SCRIPT_TIMEOUT_SECS ||
        parsedTimeout > MAX_POST_JOB_SCRIPT_TIMEOUT_SECS
      ) {
        fieldErrors.timeout_secs = `Timeout must be between ${MIN_POST_JOB_SCRIPT_TIMEOUT_SECS} and ${MAX_POST_JOB_SCRIPT_TIMEOUT_SECS} seconds.`;
        recordFirstInvalid(draft.clientKey, index, 'timeout_secs');
      }
    }

    if (!draft.sql.trim()) {
      fieldErrors.sql = 'SQL statements are required.';
      recordFirstInvalid(draft.clientKey, index, 'sql');
    } else if (utf8ByteLength(draft.sql) > MAX_POST_JOB_SCRIPT_SQL_BYTES) {
      fieldErrors.sql = `SQL statements exceed the maximum size of 64 KiB (${MAX_POST_JOB_SCRIPT_SQL_BYTES} bytes).`;
      recordFirstInvalid(draft.clientKey, index, 'sql');
    }

    if (fieldErrors.name || fieldErrors.timeout_secs || fieldErrors.sql) {
      byClientKey[draft.clientKey] = fieldErrors;
    }
  }

  return {
    isValid: listError === null && Object.keys(byClientKey).length === 0,
    listError,
    byClientKey,
    firstInvalidClientKey,
    firstInvalidIndex,
    firstInvalidField,
  };
}

export function refreshPostJobScriptsValidation(
  previous: PostJobScriptsValidationResult | null,
  nextDrafts: ReadonlyArray<PostJobScriptDraft>,
): PostJobScriptsValidationResult | null {
  if (!previous) return null;
  const fresh = validatePostJobScripts(nextDrafts);
  const filteredByClientKey: Record<string, PostJobScriptFieldErrors> = {};
  let firstInvalidClientKey: string | null = null;
  let firstInvalidIndex: number | null = null;
  let firstInvalidField: PostJobScriptFieldName | null = null;

  for (let index = 0; index < nextDrafts.length; index += 1) {
    const key = nextDrafts[index]!.clientKey;
    if (!(key in previous.byClientKey)) continue;
    const errors = fresh.byClientKey[key];
    if (!errors) continue;
    filteredByClientKey[key] = errors;
    if (firstInvalidClientKey === null) {
      firstInvalidClientKey = key;
      firstInvalidIndex = index;
      firstInvalidField = errors.name ? 'name' : errors.timeout_secs ? 'timeout_secs' : 'sql';
    }
  }

  if (fresh.listError === null && Object.keys(filteredByClientKey).length === 0) {
    return null;
  }

  return {
    isValid: false,
    listError: fresh.listError,
    byClientKey: filteredByClientKey,
    firstInvalidClientKey,
    firstInvalidIndex,
    firstInvalidField,
  };
}

const SQL_VALIDATION_DEBOUNCE_MS = 250;
const SQL_EDITOR_LINE_HEIGHT_PX = 20;

interface SqlScriptEditorFieldProps {
  id: string;
  value: string;
  disabled: boolean;
  error?: string;
  sqlDialect: PostJobSqlDialect;
  allowedDatabase?: string | null;
  validationResult: PostJobSqlValidationResult;
  onChange: (nextSql: string) => void;
}

interface BeautifyFeedbackState {
  sql: string;
  kind: 'formatted' | 'unchanged' | 'error';
  error?: PostJobSqlDiagnostic;
}

function SqlScriptEditorField({
  id,
  value,
  disabled,
  error,
  sqlDialect,
  allowedDatabase,
  validationResult,
  onChange,
}: SqlScriptEditorFieldProps) {
  const gutterRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [manualValidation, setManualValidation] = useState<{
    sql: string;
    result: PostJobSqlValidationResult;
  } | null>(null);
  const [beautifyFeedback, setBeautifyFeedback] = useState<BeautifyFeedbackState | null>(null);

  const lineCount = Math.max(4, value.split('\n').length);
  const errorId = `${id}-error`;
  const hasError = Boolean(error);
  const isEmpty = value.trim().length === 0;

  const activeValidation =
    manualValidation && manualValidation.sql === value ? manualValidation.result : validationResult;
  const activeBeautify =
    beautifyFeedback && beautifyFeedback.sql === value ? beautifyFeedback : null;

  const diagnostics = useMemo(() => {
    const list = [...activeValidation.diagnostics];
    if (activeBeautify?.error) {
      const err = activeBeautify.error;
      const alreadyPresent = list.some(
        (item) =>
          item.line === err.line && item.column === err.column && item.message === err.message,
      );
      if (!alreadyPresent) {
        list.push(err);
      }
    }
    return list;
  }, [activeValidation.diagnostics, activeBeautify]);

  const { errorLines, warningLines } = useMemo(() => {
    const errors = new Set<number>();
    const warnings = new Set<number>();
    for (const diagnostic of diagnostics) {
      if (diagnostic.severity === 'error') {
        errors.add(diagnostic.line);
      } else {
        warnings.add(diagnostic.line);
      }
    }
    return { errorLines: errors, warningLines: warnings };
  }, [diagnostics]);

  const safetyErrorCount = diagnostics.filter((item) => item.severity === 'error').length;
  const warningCount = diagnostics.filter((item) => item.severity === 'warning').length;

  let statusText: string | null = null;
  let statusClassName = 'text-slate-600';
  if (activeBeautify?.kind === 'formatted') {
    statusText = 'Formatted SQL';
    statusClassName = 'text-emerald-800';
  } else if (activeBeautify?.kind === 'error') {
    statusText = 'Unable to format malformed SQL';
    statusClassName = 'text-amber-800';
  } else if (safetyErrorCount > 0) {
    const safetyLabel =
      safetyErrorCount === 1 ? '1 safety error' : `${safetyErrorCount} safety errors`;
    const warningSuffix =
      warningCount > 0
        ? ` · ${warningCount === 1 ? '1 syntax warning' : `${warningCount} syntax warnings`}`
        : '';
    statusText = `${safetyLabel}${warningSuffix}`;
    statusClassName = 'text-rose-700';
  } else if (warningCount > 0) {
    statusText =
      warningCount === 1
        ? '1 syntax warning (save still allowed)'
        : `${warningCount} syntax warnings (save still allowed)`;
    statusClassName = 'text-amber-800';
  } else if (activeValidation.status === 'valid') {
    statusText = 'Valid SQL';
    statusClassName = 'text-emerald-800';
  }

  function handleValidateClick() {
    const result = validatePostJobSql(value, { dialect: sqlDialect, allowedDatabase });
    setManualValidation({ sql: value, result });
    setBeautifyFeedback(null);
  }

  function handleBeautifyClick() {
    const result = beautifyPostJobSql(value);
    if (result.error) {
      setBeautifyFeedback({ sql: value, kind: 'error', error: result.error });
      return;
    }
    if (result.changed) {
      onChange(result.formatted);
      setManualValidation({
        sql: result.formatted,
        result: validatePostJobSql(result.formatted, { dialect: sqlDialect, allowedDatabase }),
      });
      setBeautifyFeedback({ sql: result.formatted, kind: 'formatted' });
    } else {
      setBeautifyFeedback({ sql: value, kind: 'unchanged' });
    }
  }

  function jumpToDiagnostic(diagnostic: PostJobSqlDiagnostic) {
    const textarea = textareaRef.current;
    if (!textarea || textarea.disabled) return;
    textarea.focus();
    textarea.setSelectionRange(diagnostic.offset, diagnostic.offset);
    const targetScrollTop = Math.max(0, (diagnostic.line - 2) * SQL_EDITOR_LINE_HEIGHT_PX);
    textarea.scrollTop = targetScrollTop;
    if (gutterRef.current) {
      gutterRef.current.scrollTop = targetScrollTop;
    }
  }

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor={id} className="block text-xs font-medium text-slate-700">
            SQL Statements
          </label>
          <LiveStatusRegion
            variant="inline"
            tone={
              activeBeautify?.kind === 'formatted' ||
              (safetyErrorCount === 0 && warningCount === 0 && activeValidation.status === 'valid')
                ? 'success'
                : 'warning'
            }
            message={statusText}
            testId="sql-validation-status"
            fallbackToMainContent={false}
            className={`text-xs font-medium ${statusClassName}`}
          />
        </div>
        <div className="flex items-center gap-1.5">
          <OutlinedButton size="sm" disabled={disabled || isEmpty} onClick={handleValidateClick}>
            <CircleCheck className="h-3.5 w-3.5 text-indigo-600" aria-hidden="true" />
            Validate SQL
          </OutlinedButton>
          <OutlinedButton size="sm" disabled={disabled || isEmpty} onClick={handleBeautifyClick}>
            <Sparkles className="h-3.5 w-3.5 text-indigo-600" aria-hidden="true" />
            Beautify
          </OutlinedButton>
        </div>
      </div>

      <div
        className={`mt-1.5 flex items-stretch rounded-lg border bg-surface font-mono text-xs text-on-surface ${
          hasError
            ? 'border-rose-600 ring-2 ring-rose-600/20 focus-within:border-rose-600'
            : 'border-outline focus-within:border-indigo-500'
        }`}
      >
        <div className="relative min-w-[2.75rem] shrink-0 rounded-l-[7px] border-r border-outline-variant bg-surface-container">
          <div
            aria-hidden="true"
            className="invisible select-none px-2.5 text-right tabular-nums leading-5"
          >
            {lineCount}
          </div>
          <div
            ref={gutterRef}
            aria-hidden="true"
            data-testid="sql-line-gutter"
            className="absolute inset-0 overflow-hidden rounded-l-[7px] select-none pt-2 pb-6 text-right tabular-nums leading-5 text-on-surface-variant"
          >
            {Array.from({ length: lineCount }, (_, idx) => {
              const lineNumber = idx + 1;
              if (errorLines.has(lineNumber)) {
                return (
                  <div
                    key={idx}
                    data-diagnostic-severity="error"
                    className="flex h-5 items-center justify-end gap-1 bg-rose-100 px-2 font-semibold leading-5 text-rose-800"
                  >
                    <CircleExclamationPoint className="h-3 w-3 shrink-0" aria-hidden="true" />
                    <span>{lineNumber}</span>
                  </div>
                );
              }
              if (warningLines.has(lineNumber)) {
                return (
                  <div
                    key={idx}
                    data-diagnostic-severity="warning"
                    className="flex h-5 items-center justify-end gap-1 bg-amber-100 px-2 font-semibold leading-5 text-amber-900"
                  >
                    <TriangleExclamationPoint className="h-3 w-3 shrink-0" aria-hidden="true" />
                    <span>{lineNumber}</span>
                  </div>
                );
              }
              return (
                <div key={idx} className="h-5 px-2.5 leading-5">
                  {lineNumber}
                </div>
              );
            })}
          </div>
        </div>
        <textarea
          ref={textareaRef}
          id={id}
          rows={Math.min(10, Math.max(4, lineCount))}
          wrap="off"
          required
          disabled={disabled}
          aria-invalid={hasError ? true : undefined}
          aria-describedby={hasError ? errorId : undefined}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onScroll={(e) => {
            if (gutterRef.current) {
              gutterRef.current.scrollTop = e.currentTarget.scrollTop;
            }
          }}
          placeholder="REFRESH MATERIALIZED VIEW analytics.mv_orders;"
          spellCheck={false}
          className="min-w-0 flex-1 resize-y overflow-auto whitespace-pre rounded-r-[7px] bg-transparent px-3 py-2 font-mono text-xs leading-5 text-on-surface placeholder:text-placeholder placeholder:opacity-100 disabled:opacity-60"
        />
      </div>

      <FieldError id={errorId} error={error} />

      {diagnostics.length > 0 && (
        <div data-testid="sql-diagnostics-panel" className="mt-2 space-y-1.5">
          {diagnostics.map((diagnostic, idx) => {
            const isSafetyError = diagnostic.severity === 'error';
            return (
              <div
                key={`${diagnostic.source}-${diagnostic.line}-${diagnostic.column}-${idx}`}
                className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs ${
                  isSafetyError
                    ? 'border-rose-200 bg-rose-50 text-rose-900'
                    : 'border-amber-200 bg-amber-50 text-amber-900'
                }`}
              >
                <div className="flex min-w-0 flex-1 items-start gap-2">
                  {isSafetyError ? (
                    <CircleExclamationPoint
                      className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-700"
                      aria-hidden="true"
                    />
                  ) : (
                    <TriangleExclamationPoint
                      className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700"
                      aria-hidden="true"
                    />
                  )}
                  <span className="min-w-0 wrap-break-word">
                    <span className="font-semibold tabular-nums">
                      Line {diagnostic.line}, Col {diagnostic.column}:
                    </span>{' '}
                    {diagnostic.message}
                  </span>
                </div>
                <OutlinedButton
                  size="sm"
                  tone={isSafetyError ? 'danger' : 'warning'}
                  disabled={disabled}
                  onClick={() => jumpToDiagnostic(diagnostic)}
                  className="shrink-0"
                >
                  Jump to line
                </OutlinedButton>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

interface PostJobScriptCardProps {
  script: PostJobScriptDraft;
  index: number;
  totalCount: number;
  idPrefix: string;
  disabled: boolean;
  expanded: boolean;
  sqlDialect: PostJobSqlDialect;
  allowedDatabase?: string | null;
  scriptErrors?: PostJobScriptFieldErrors;
  removeButtonRef: (el: HTMLButtonElement | null) => void;
  onToggleExpanded: () => void;
  onUpdate: (patch: Partial<PostJobScriptDraft>) => void;
  onMove: (delta: -1 | 1) => void;
  onRemove: () => void;
}

function PostJobScriptCard({
  script,
  index,
  totalCount,
  idPrefix,
  disabled,
  expanded,
  sqlDialect,
  allowedDatabase,
  scriptErrors,
  removeButtonRef,
  onToggleExpanded,
  onUpdate,
  onMove,
  onRemove,
}: PostJobScriptCardProps) {
  const debouncedSql = useDebouncedValue(script.sql, {
    delayMs: SQL_VALIDATION_DEBOUNCE_MS,
    flushImmediately: (value) => value.trim().length === 0,
  });
  const liveValidation = useMemo(
    () => validatePostJobSql(debouncedSql, { dialect: sqlDialect, allowedDatabase }),
    [debouncedSql, sqlDialect, allowedDatabase],
  );

  const scriptLabel = script.name.trim() || `Untitled script #${index + 1}`;
  const nameInputId = getPostJobScriptFieldId(idPrefix, index, 'name');
  const timeoutInputId = getPostJobScriptFieldId(idPrefix, index, 'timeout_secs');
  const failureSelectId = `${idPrefix}-post-job-failure-${index}`;
  const sqlTextareaId = getPostJobScriptFieldId(idPrefix, index, 'sql');
  const errorCount =
    (scriptErrors?.name ? 1 : 0) +
    (scriptErrors?.timeout_secs ? 1 : 0) +
    (scriptErrors?.sql ? 1 : 0);
  const hasScriptError = errorCount > 0;
  const trimmedTimeout = script.timeout_secs.trim();
  const liveSafetyCount = liveValidation.diagnostics.filter((d) => d.severity === 'error').length;
  const liveWarningCount = liveValidation.diagnostics.filter(
    (d) => d.severity === 'warning',
  ).length;

  return (
    <li
      className={`overflow-hidden rounded-xl border bg-white shadow-2xs ${
        hasScriptError ? 'border-rose-400' : 'border-slate-200'
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5">
        <button
          type="button"
          onClick={onToggleExpanded}
          aria-expanded={expanded}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
        >
          {expanded ? (
            <ChevronDown className="h-4 w-4 shrink-0 text-slate-500" aria-hidden="true" />
          ) : (
            <ChevronRight className="h-4 w-4 shrink-0 text-slate-500" aria-hidden="true" />
          )}
          <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-indigo-100 text-[11px] font-bold text-indigo-800">
            {index + 1}
          </span>
          <span className="truncate text-sm font-semibold text-slate-900">{scriptLabel}</span>
        </button>

        <div className="flex flex-wrap items-center gap-1.5">
          {hasScriptError ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-rose-100 px-2 py-0.5 text-[11px] font-semibold text-rose-800">
              <CircleExclamationPoint className="h-3 w-3 shrink-0" aria-hidden="true" />
              {errorCount === 1 ? '1 error' : `${errorCount} errors`}
            </span>
          ) : liveSafetyCount > 0 ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-rose-100 px-2 py-0.5 text-[11px] font-semibold text-rose-800">
              <CircleExclamationPoint className="h-3 w-3 shrink-0" aria-hidden="true" />
              {liveSafetyCount === 1 ? '1 safety error' : `${liveSafetyCount} safety errors`}
            </span>
          ) : liveWarningCount > 0 ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-semibold text-amber-900">
              <TriangleExclamationPoint className="h-3 w-3 shrink-0" aria-hidden="true" />
              {liveWarningCount === 1 ? '1 warning' : `${liveWarningCount} warnings`}
            </span>
          ) : null}
          <div className="inline-flex items-center gap-1.5">
            <Switch
              size="sm"
              checked={script.enabled}
              disabled={disabled}
              onClick={() => onUpdate({ enabled: !script.enabled })}
              aria-label={`Enable ${scriptLabel}`}
            />
            <span
              aria-hidden="true"
              className={`text-[11px] font-semibold ${
                script.enabled ? 'text-emerald-900' : 'text-slate-600'
              }`}
            >
              {script.enabled ? 'Enabled' : 'Disabled'}
            </span>
          </div>
          <span className="rounded-md bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-700">
            {trimmedTimeout ? `${trimmedTimeout}s` : '—'}
          </span>
          <span className="rounded-md bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-700">
            {FAILURE_POLICY_LABELS[script.on_failure]}
          </span>
          <button
            type="button"
            disabled={disabled || index === 0}
            onClick={() => onMove(-1)}
            aria-label={`Move script ${index + 1} up`}
            className="rounded-md border border-outline p-1 text-slate-700 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            disabled={disabled || index === totalCount - 1}
            onClick={() => onMove(1)}
            aria-label={`Move script ${index + 1} down`}
            className="rounded-md border border-outline p-1 text-slate-700 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
          <button
            ref={removeButtonRef}
            type="button"
            disabled={disabled}
            onClick={onRemove}
            aria-label={`Remove script ${index + 1}`}
            className="rounded-md border border-outline p-1 text-rose-700 transition hover:bg-rose-50 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Trash className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>

      {expanded && (
        <div className="space-y-3 border-t border-slate-200 bg-slate-50/50 px-3.5 py-3">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-12">
            <FormField
              id={nameInputId}
              label="Script Name"
              error={scriptErrors?.name}
              className="sm:col-span-6"
            >
              {(fieldProps) => (
                <TextInput
                  {...fieldProps}
                  type="text"
                  required
                  disabled={disabled}
                  value={script.name}
                  onChange={(e) => onUpdate({ name: e.target.value })}
                  placeholder="e.g. Refresh Materialized Views"
                  className="mt-1 w-full rounded-lg px-2.5 py-1.5 text-sm focus:border-indigo-500"
                />
              )}
            </FormField>

            <FormField
              id={timeoutInputId}
              label="Timeout (secs)"
              error={scriptErrors?.timeout_secs}
              className="sm:col-span-3"
            >
              {(fieldProps) => (
                <TextInput
                  {...fieldProps}
                  type="number"
                  min={MIN_POST_JOB_SCRIPT_TIMEOUT_SECS}
                  max={MAX_POST_JOB_SCRIPT_TIMEOUT_SECS}
                  step={1}
                  required
                  disabled={disabled}
                  value={script.timeout_secs}
                  onChange={(e) => onUpdate({ timeout_secs: e.target.value })}
                  className="mt-1 w-full rounded-lg px-2.5 py-1.5 text-sm focus:border-indigo-500"
                />
              )}
            </FormField>

            <FormField id={failureSelectId} label="On Failure" className="sm:col-span-3">
              {(fieldProps) => (
                <Select
                  {...fieldProps}
                  disabled={disabled}
                  value={script.on_failure}
                  onChange={(e) =>
                    onUpdate({
                      on_failure: e.target.value as PostJobFailurePolicy,
                    })
                  }
                  className="mt-1 w-full rounded-lg px-2.5 py-1.5 text-sm focus:border-indigo-500"
                >
                  <option value="fail_run">Fail run</option>
                  <option value="warn_continue">Warn &amp; continue</option>
                </Select>
              )}
            </FormField>
          </div>

          <SqlScriptEditorField
            id={sqlTextareaId}
            value={script.sql}
            disabled={disabled}
            error={scriptErrors?.sql}
            sqlDialect={sqlDialect}
            allowedDatabase={allowedDatabase}
            validationResult={liveValidation}
            onChange={(nextSql) => onUpdate({ sql: nextSql })}
          />
        </div>
      )}
    </li>
  );
}

interface PostJobScriptsEditorProps {
  scripts: PostJobScriptDraft[];
  onChange: (next: PostJobScriptDraft[]) => void;
  disabled?: boolean;
  idPrefix: string;
  validation?: PostJobScriptsValidationResult | null;
  focusRequest?: PostJobScriptFocusRequest | null;
  headingLevel?: 'h3' | 'h4';
  sqlDialect?: PostJobSqlDialect;
  allowedDatabase?: string | null;
}

const FAILURE_POLICY_LABELS: Record<PostJobFailurePolicy, string> = {
  fail_run: 'Fail run',
  warn_continue: 'Warn & continue',
};

export function PostJobScriptsEditor({
  scripts,
  onChange,
  disabled = false,
  idPrefix,
  validation = null,
  focusRequest = null,
  headingLevel = 'h3',
  sqlDialect = 'default',
  allowedDatabase,
}: PostJobScriptsEditorProps) {
  const HeadingTag = headingLevel;
  const addScriptBtnRef = useRef<HTMLButtonElement | null>(null);
  const { armRemovalFocus, getItemRef } = useListRemovalFocus({
    itemCount: scripts.length,
    fallbackRef: addScriptBtnRef,
  });

  const [expandedKeys, setExpandedKeys] = useState<Record<string, boolean>>(() => {
    const initial: Record<string, boolean> = {};
    if (scripts[0]) {
      initial[scripts[0].clientKey] = true;
    }
    return initial;
  });

  const [lastHandledFocusNonce, setLastHandledFocusNonce] = useState<number | null>(null);
  if (focusRequest && focusRequest.nonce !== lastHandledFocusNonce) {
    setLastHandledFocusNonce(focusRequest.nonce);
    if (focusRequest.clientKey && !expandedKeys[focusRequest.clientKey]) {
      setExpandedKeys((prev) => ({ ...prev, [focusRequest.clientKey!]: true }));
    }
  }

  useEffect(() => {
    if (!focusRequest) return;
    focusFieldById(focusRequest.fieldId);
  }, [focusRequest]);

  function isExpanded(key: string): boolean {
    return Boolean(expandedKeys[key]);
  }

  function toggleExpanded(key: string) {
    setExpandedKeys((prev) => ({ ...prev, [key]: !prev[key] }));
  }

  function addScript() {
    const key = `draft-${Date.now()}-${scripts.length + 1}`;
    const next: PostJobScriptDraft = {
      clientKey: key,
      id: null,
      name: '',
      sql: '',
      enabled: true,
      timeout_secs: String(DEFAULT_POST_JOB_SCRIPT_TIMEOUT_SECS),
      on_failure: 'fail_run',
    };
    onChange([...scripts, next]);
    setExpandedKeys((prev) => ({ ...prev, [key]: true }));
  }

  function updateScript(index: number, patch: Partial<PostJobScriptDraft>) {
    onChange(scripts.map((item, idx) => (idx === index ? { ...item, ...patch } : item)));
  }

  function moveScript(index: number, delta: -1 | 1) {
    const target = index + delta;
    if (target < 0 || target >= scripts.length) return;
    const copy = [...scripts];
    const [item] = copy.splice(index, 1);
    if (!item) return;
    copy.splice(target, 0, item);
    onChange(copy);
  }

  function removeScript(index: number) {
    armRemovalFocus(index);
    onChange(scripts.filter((_, idx) => idx !== index));
  }

  const atScriptLimit = scripts.length >= MAX_POST_JOB_SCRIPTS_PER_PIPELINE;

  return (
    <div className="space-y-3 rounded-xl border border-slate-200 bg-slate-50/70 p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-0.5">
          <div className="flex items-center gap-2">
            <Terminal className="h-4 w-4 text-indigo-600" aria-hidden="true" />
            <HeadingTag className="text-sm font-semibold text-slate-900">
              Post-Job Scripts
            </HeadingTag>
            <span className="rounded-full bg-slate-200/80 px-2 py-0.5 text-[11px] font-semibold text-slate-700">
              {scripts.length}
            </span>
          </div>
          <p className="text-xs text-slate-600">
            Ordered SQL scripts executed against the destination immediately after data commit
            succeeds. Script errors never roll back committed snapshots.
          </p>
        </div>
        <button
          ref={addScriptBtnRef}
          type="button"
          onClick={addScript}
          disabled={disabled || atScriptLimit}
          title={
            atScriptLimit
              ? `Maximum of ${MAX_POST_JOB_SCRIPTS_PER_PIPELINE} post-job scripts reached`
              : undefined
          }
          className="inline-flex items-center gap-1.5 rounded-lg border border-outline bg-white px-2.5 py-1.5 text-xs font-semibold text-indigo-700 shadow-xs transition hover:bg-indigo-50 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          Add Script
        </button>
      </div>

      {validation?.listError && (
        <div id={getPostJobListErrorId(idPrefix)} tabIndex={-1} className="focus-ring-visible">
          <FormErrorSummary error={validation.listError} />
        </div>
      )}

      {scripts.length === 0 ? (
        <div className="rounded-lg border border-dashed border-slate-300 bg-white px-4 py-4 text-center">
          <p className="text-xs text-slate-600">
            No post-job scripts configured. Add a script to refresh materialized views, grant read
            roles, or run destination validation queries after commit.
          </p>
        </div>
      ) : (
        <ol className="space-y-2.5">
          {scripts.map((script, index) => (
            <PostJobScriptCard
              key={script.clientKey}
              script={script}
              index={index}
              totalCount={scripts.length}
              idPrefix={idPrefix}
              disabled={disabled}
              expanded={isExpanded(script.clientKey)}
              sqlDialect={sqlDialect}
              allowedDatabase={allowedDatabase}
              scriptErrors={validation?.byClientKey[script.clientKey]}
              removeButtonRef={getItemRef(index)}
              onToggleExpanded={() => toggleExpanded(script.clientKey)}
              onUpdate={(patch) => updateScript(index, patch)}
              onMove={(delta) => moveScript(index, delta)}
              onRemove={() => removeScript(index)}
            />
          ))}
        </ol>
      )}
    </div>
  );
}
