import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  Plus,
  Terminal,
  Trash2,
} from 'lucide-react';
import { useRef, useState } from 'react';
import type { PostJobFailurePolicy, PostJobScriptInput } from '../api/types';
import { useListRemovalFocus } from '../lib/useDismissFocusRestore';

export interface PostJobScriptDraft {
  clientKey: string;
  id?: string | null;
  name: string;
  sql: string;
  enabled: boolean;
  timeout_secs: number;
  on_failure: PostJobFailurePolicy;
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
    timeout_secs: script.timeout_secs,
    on_failure: script.on_failure,
  }));
}

export function draftsToPostJobScriptInputs(
  drafts: ReadonlyArray<PostJobScriptDraft>,
): PostJobScriptInput[] {
  return drafts.map((draft) => ({
    ...(draft.id ? { id: draft.id } : {}),
    name: draft.name.trim(),
    sql: draft.sql,
    enabled: draft.enabled,
    timeout_secs: Math.max(
      1,
      Math.min(3600, Number.isFinite(draft.timeout_secs) ? Math.trunc(draft.timeout_secs) : 120),
    ),
    on_failure: draft.on_failure,
  }));
}

interface PostJobScriptsEditorProps {
  scripts: PostJobScriptDraft[];
  onChange: (next: PostJobScriptDraft[]) => void;
  disabled?: boolean;
  idPrefix: string;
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
}: PostJobScriptsEditorProps) {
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
      timeout_secs: 120,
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

  return (
    <div className="space-y-3 rounded-xl border border-slate-200 bg-slate-50/70 p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-0.5">
          <div className="flex items-center gap-2">
            <Terminal className="h-4 w-4 text-indigo-600" aria-hidden="true" />
            <h4 className="text-sm font-semibold text-slate-900">Post-Job Scripts</h4>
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
          disabled={disabled}
          className="inline-flex items-center gap-1.5 rounded-lg border border-outline bg-white px-2.5 py-1.5 text-xs font-semibold text-indigo-700 shadow-xs transition hover:bg-indigo-50 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          Add Script
        </button>
      </div>

      {scripts.length === 0 ? (
        <div className="rounded-lg border border-dashed border-slate-300 bg-white px-4 py-4 text-center">
          <p className="text-xs text-slate-600">
            No post-job scripts configured. Add a script to refresh materialized views, grant read
            roles, or run destination validation queries after commit.
          </p>
        </div>
      ) : (
        <ol className="space-y-2.5">
          {scripts.map((script, index) => {
            const expanded = isExpanded(script.clientKey);
            const lineCount = Math.max(4, script.sql.split('\n').length);
            const nameInputId = `${idPrefix}-post-job-name-${index}`;
            const timeoutInputId = `${idPrefix}-post-job-timeout-${index}`;
            const failureSelectId = `${idPrefix}-post-job-failure-${index}`;
            const sqlTextareaId = `${idPrefix}-post-job-sql-${index}`;

            return (
              <li
                key={script.clientKey}
                className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-2xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5">
                  <button
                    type="button"
                    onClick={() => toggleExpanded(script.clientKey)}
                    aria-expanded={expanded}
                    className="flex min-w-0 flex-1 items-center gap-2 text-left"
                  >
                    {expanded ? (
                      <ChevronDown className="h-4 w-4 shrink-0 text-slate-500" aria-hidden="true" />
                    ) : (
                      <ChevronRight
                        className="h-4 w-4 shrink-0 text-slate-500"
                        aria-hidden="true"
                      />
                    )}
                    <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-indigo-100 text-[11px] font-bold text-indigo-800">
                      {index + 1}
                    </span>
                    <span className="truncate text-sm font-semibold text-slate-900">
                      {script.name.trim() || `Untitled script #${index + 1}`}
                    </span>
                  </button>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={() => updateScript(index, { enabled: !script.enabled })}
                      aria-pressed={script.enabled}
                      className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold transition ${
                        script.enabled
                          ? 'bg-emerald-100 text-emerald-900 hover:bg-emerald-200/80'
                          : 'bg-slate-100 text-slate-600 hover:bg-slate-200/80'
                      } disabled:cursor-not-allowed disabled:opacity-50`}
                    >
                      {script.enabled ? 'Enabled' : 'Disabled'}
                    </button>
                    <span className="rounded-md bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-700">
                      {script.timeout_secs}s
                    </span>
                    <span className="rounded-md bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-700">
                      {FAILURE_POLICY_LABELS[script.on_failure]}
                    </span>
                    <button
                      type="button"
                      disabled={disabled || index === 0}
                      onClick={() => moveScript(index, -1)}
                      aria-label={`Move script ${index + 1} up`}
                      className="rounded-md border border-outline p-1 text-slate-700 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      disabled={disabled || index === scripts.length - 1}
                      onClick={() => moveScript(index, 1)}
                      aria-label={`Move script ${index + 1} down`}
                      className="rounded-md border border-outline p-1 text-slate-700 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                    <button
                      ref={getItemRef(index)}
                      type="button"
                      disabled={disabled}
                      onClick={() => removeScript(index)}
                      aria-label={`Remove script ${index + 1}`}
                      className="rounded-md border border-outline p-1 text-rose-700 transition hover:bg-rose-50 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </div>
                </div>

                {expanded && (
                  <div className="space-y-3 border-t border-slate-200 bg-slate-50/50 px-3.5 py-3">
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-12">
                      <div className="sm:col-span-6">
                        <label
                          htmlFor={nameInputId}
                          className="block text-xs font-medium text-slate-700"
                        >
                          Script Name
                        </label>
                        <input
                          id={nameInputId}
                          type="text"
                          required
                          disabled={disabled}
                          value={script.name}
                          onChange={(e) => updateScript(index, { name: e.target.value })}
                          placeholder="e.g. Refresh Materialized Views"
                          className="mt-1 w-full rounded-lg border border-outline bg-white px-2.5 py-1.5 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none disabled:bg-slate-100"
                        />
                      </div>

                      <div className="sm:col-span-3">
                        <label
                          htmlFor={timeoutInputId}
                          className="block text-xs font-medium text-slate-700"
                        >
                          Timeout (secs)
                        </label>
                        <input
                          id={timeoutInputId}
                          type="number"
                          min={1}
                          max={3600}
                          required
                          disabled={disabled}
                          value={script.timeout_secs}
                          onChange={(e) =>
                            updateScript(index, {
                              timeout_secs: Math.max(
                                1,
                                Math.min(3600, Number.parseInt(e.target.value || '1', 10) || 1),
                              ),
                            })
                          }
                          className="mt-1 w-full rounded-lg border border-outline bg-white px-2.5 py-1.5 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none disabled:bg-slate-100"
                        />
                      </div>

                      <div className="sm:col-span-3">
                        <label
                          htmlFor={failureSelectId}
                          className="block text-xs font-medium text-slate-700"
                        >
                          On Failure
                        </label>
                        <select
                          id={failureSelectId}
                          disabled={disabled}
                          value={script.on_failure}
                          onChange={(e) =>
                            updateScript(index, {
                              on_failure: e.target.value as PostJobFailurePolicy,
                            })
                          }
                          className="mt-1 w-full rounded-lg border border-outline bg-white px-2.5 py-1.5 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none disabled:bg-slate-100"
                        >
                          <option value="fail_run">Fail run</option>
                          <option value="warn_continue">Warn &amp; continue</option>
                        </select>
                      </div>
                    </div>

                    <div>
                      <label
                        htmlFor={sqlTextareaId}
                        className="block text-xs font-medium text-slate-700"
                      >
                        SQL Statements
                      </label>
                      <div className="mt-1 flex overflow-hidden rounded-lg border border-outline bg-slate-950 font-mono text-xs text-slate-100 focus-within:border-indigo-500">
                        <div
                          aria-hidden="true"
                          className="select-none border-r border-slate-800 bg-slate-900 px-2.5 py-2 text-right leading-5 text-slate-500"
                        >
                          {Array.from({ length: lineCount }, (_, idx) => (
                            <div key={idx}>{idx + 1}</div>
                          ))}
                        </div>
                        <textarea
                          id={sqlTextareaId}
                          rows={Math.min(10, Math.max(4, lineCount))}
                          required
                          disabled={disabled}
                          value={script.sql}
                          onChange={(e) => updateScript(index, { sql: e.target.value })}
                          placeholder="REFRESH MATERIALIZED VIEW analytics.mv_orders;"
                          spellCheck={false}
                          className="w-full resize-y bg-transparent px-3 py-2 font-mono text-xs leading-5 text-slate-100 placeholder:text-slate-500 focus:outline-none disabled:opacity-60"
                        />
                      </div>
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}
