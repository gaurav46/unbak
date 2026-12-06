import { useEffect, useMemo, useState } from 'react';
import { AlertOctagon, Eye, Plus, Send, ShieldCheck, Trash2, Users } from 'lucide-react';
import {
  usePolicies,
  usePolicyMaskedPreview,
  usePolicyVersion,
  useSubmitPolicyForApproval,
  useUpdatePolicyVersion,
} from '../api/hooks';
import type {
  ColumnRuleKind,
  EntityType,
  EnvironmentTag,
  PolicyRowRule,
  PolicyTableConfig,
} from '../api/types';
import { ClassificationBadge, PolicyStateBadge } from '../components/StatusBadge';
import { useSession } from '../context/SessionContext';

const ALL_COLUMN_RULES: readonly ColumnRuleKind[] = [
  'keep',
  'drop',
  'null',
  'redact',
  'tokenize',
  'fake',
  'date_shift',
  'generalize',
  'cast',
] as const;

const ENTITY_TYPES: readonly EntityType[] = ['patient', 'member'] as const;

export function PolicyEditorScreen() {
  const { user } = useSession();
  const canEditRole = user.role === 'DataSteward' || user.role === 'Admin';

  const policiesQuery = usePolicies();
  const policies = useMemo(() => policiesQuery.data ?? [], [policiesQuery.data]);

  const [selectedPolicyId, setSelectedPolicyId] = useState<string>('pol-lowerenv-clinical');
  const activeSummary = useMemo(
    () => policies.find((p) => p.id === selectedPolicyId) ?? policies[0],
    [policies, selectedPolicyId],
  );

  const policyId = activeSummary?.id ?? 'pol-lowerenv-clinical';
  const versionId = activeSummary?.latest_version_id ?? 'pv-lowerenv-2';

  const versionQuery = usePolicyVersion(policyId, versionId);
  const updateMutation = useUpdatePolicyVersion(policyId, versionId);
  const submitMutation = useSubmitPolicyForApproval(policyId, versionId);
  const previewMutation = usePolicyMaskedPreview(policyId, versionId);

  const policy = versionQuery.data;
  const isDraft = policy?.state === 'draft';
  const isEditable = canEditRole && isDraft;

  const [selectedTableName, setSelectedTableName] = useState<string>('Patients');
  const [newRuleKind, setNewRuleKind] = useState<'exclude_when' | 'conditional_column'>(
    'exclude_when',
  );
  const [newRuleExpr, setNewRuleExpr] = useState('');
  const [newRuleTargetCol, setNewRuleTargetCol] = useState('');
  const [newRuleAction, setNewRuleAction] = useState<ColumnRuleKind>('redact');
  const [newEntityType, setNewEntityType] = useState<EntityType>('member');
  const [newEntityKeyCol, setNewEntityKeyCol] = useState('');
  const [submitMessage, setSubmitMessage] = useState<string | null>(null);

  const activeTable: PolicyTableConfig | undefined = useMemo(() => {
    if (!policy) return undefined;
    return policy.tables.find((t) => t.table_name === selectedTableName) ?? policy.tables[0];
  }, [policy, selectedTableName]);

  useEffect(() => {
    previewMutation.reset();
    submitMutation.reset();
    setSubmitMessage(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [policyId, versionId, selectedTableName]);

  const persistTables = (
    nextTables: PolicyTableConfig[],
    overrideEnv?: EnvironmentTag,
    overrideMode?: 'RAW' | 'LAKE',
  ) => {
    if (!policy) return;
    updateMutation.mutate({
      environment_tag: overrideEnv ?? policy.environment_tag,
      target_type_mode: overrideMode ?? policy.target_type_mode,
      tables: nextTables,
    });
  };

  const handleToggleTableIncluded = (tableName: string, included: boolean) => {
    if (!policy || !isEditable) return;
    const nextTables = policy.tables.map((t) =>
      t.table_name === tableName ? { ...t, included } : t,
    );
    persistTables(nextTables);
  };

  const handleToggleColumnIncluded = (columnName: string, included: boolean) => {
    if (!policy || !activeTable || !isEditable) return;
    const nextTables = policy.tables.map((t) => {
      if (t.table_name !== activeTable.table_name) return t;
      return {
        ...t,
        columns: t.columns.map((c) => (c.column_name === columnName ? { ...c, included } : c)),
      };
    });
    persistTables(nextTables);
  };

  const handleColumnRuleChange = (columnName: string, rule: ColumnRuleKind) => {
    if (!policy || !activeTable || !isEditable) return;
    const nextTables = policy.tables.map((t) => {
      if (t.table_name !== activeTable.table_name) return t;
      return {
        ...t,
        columns: t.columns.map((c) => (c.column_name === columnName ? { ...c, rule } : c)),
      };
    });
    persistTables(nextTables);
  };

  const handleColumnEntityChange = (columnName: string, entityType: string) => {
    if (!policy || !activeTable || !isEditable) return;
    const nextTables = policy.tables.map((t) => {
      if (t.table_name !== activeTable.table_name) return t;
      return {
        ...t,
        columns: t.columns.map((c) =>
          c.column_name === columnName
            ? { ...c, entity_type: entityType ? (entityType as EntityType) : undefined }
            : c,
        ),
      };
    });
    persistTables(nextTables);
  };

  const handleAddEntityBinding = () => {
    if (!policy || !activeTable || !isEditable || !newEntityKeyCol.trim()) return;
    const nextTables = policy.tables.map((t) => {
      if (t.table_name !== activeTable.table_name) return t;
      return {
        ...t,
        entity_bindings: [
          ...t.entity_bindings,
          {
            entity_type: newEntityType,
            key_column: newEntityKeyCol.trim(),
            is_primary: t.entity_bindings.length === 0,
          },
        ],
      };
    });
    persistTables(nextTables);
    setNewEntityKeyCol('');
  };

  const handleRemoveEntityBinding = (index: number) => {
    if (!policy || !activeTable || !isEditable) return;
    const nextTables = policy.tables.map((t) => {
      if (t.table_name !== activeTable.table_name) return t;
      return {
        ...t,
        entity_bindings: t.entity_bindings.filter((_, idx) => idx !== index),
      };
    });
    persistTables(nextTables);
  };

  const handleAddRowRule = () => {
    if (!policy || !activeTable || !isEditable || !newRuleExpr.trim()) return;
    const newRule: PolicyRowRule =
      newRuleKind === 'exclude_when'
        ? {
            id: `rr-${Date.now()}`,
            kind: 'exclude_when',
            expression: newRuleExpr.trim(),
          }
        : {
            id: `rr-${Date.now()}`,
            kind: 'conditional_column',
            expression: newRuleExpr.trim(),
            target_column: newRuleTargetCol || activeTable.columns[0]?.column_name,
            column_rule: newRuleAction,
          };

    const nextTables = policy.tables.map((t) =>
      t.table_name === activeTable.table_name ? { ...t, row_rules: [...t.row_rules, newRule] } : t,
    );
    persistTables(nextTables);
    setNewRuleExpr('');
  };

  const handleRemoveRowRule = (ruleId: string) => {
    if (!policy || !activeTable || !isEditable) return;
    const nextTables = policy.tables.map((t) =>
      t.table_name === activeTable.table_name
        ? { ...t, row_rules: t.row_rules.filter((r) => r.id !== ruleId) }
        : t,
    );
    persistTables(nextTables);
  };

  const handleRunPreview = () => {
    if (!activeTable) return;
    previewMutation.mutate({
      table_name: `${activeTable.schema_name}.${activeTable.table_name}`,
      limit: 5,
    });
  };

  const handleSubmitForReview = () => {
    setSubmitMessage(null);
    submitMutation.mutate(undefined, {
      onSuccess: () => {
        setSubmitMessage('Policy version submitted for four-eyes approval.');
      },
    });
  };

  return (
    <div className="space-y-5">
      {/* Top Policy Selector & Controls */}
      <div className="rounded-xl border border-slate-200 bg-white px-5 py-4 shadow-xs flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-wrap items-center gap-3">
          <div>
            <label
              htmlFor="policy-selector"
              className="block text-[11px] font-semibold uppercase tracking-wide text-slate-500"
            >
              Policy Version
            </label>
            <select
              id="policy-selector"
              value={policyId}
              onChange={(e) => setSelectedPolicyId(e.target.value)}
              className="mt-1 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium text-slate-900"
            >
              {policies.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} (v{p.latest_version_number} · {p.environment_tag})
                </option>
              ))}
            </select>
          </div>

          {policy && (
            <div className="flex flex-wrap items-center gap-2 pt-4">
              <PolicyStateBadge state={policy.state} />
              <span
                className={`rounded-full border px-2.5 py-0.5 text-xs font-semibold ${
                  policy.environment_tag === 'lower-env'
                    ? 'border-indigo-200 bg-indigo-50 text-indigo-800'
                    : 'border-slate-200 bg-slate-100 text-slate-700'
                }`}
              >
                Env: {policy.environment_tag}
              </span>
              <span className="rounded-full border border-slate-200 bg-slate-50 px-2.5 py-0.5 text-xs font-mono text-slate-700">
                Mode: {policy.target_type_mode}
              </span>
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={!activeTable || previewMutation.isPending}
            onClick={handleRunPreview}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-50 disabled:opacity-50"
          >
            <Eye className="h-3.5 w-3.5" aria-hidden="true" />
            Run Masked Preview
          </button>

          <button
            type="button"
            disabled={
              !isEditable || (policy?.validation_errors.length ?? 0) > 0 || submitMutation.isPending
            }
            onClick={handleSubmitForReview}
            className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Send className="h-3.5 w-3.5" aria-hidden="true" />
            Submit for Approval
          </button>
        </div>
      </div>

      {submitMutation.isError && (
        <div
          role="alert"
          className="rounded-xl border border-rose-300 bg-rose-50 px-5 py-3 text-sm text-rose-900"
        >
          {submitMutation.error instanceof Error
            ? submitMutation.error.message
            : 'Failed to submit policy version for approval.'}
        </div>
      )}

      {/* Server-Computed Lower-Env / Governance Validation Banner */}
      {policy && policy.validation_errors.length > 0 && (
        <div
          role="alert"
          aria-live="assertive"
          className="rounded-xl border border-rose-300 bg-rose-50 px-5 py-4 space-y-2"
        >
          <div className="flex items-center gap-2 text-sm font-bold text-rose-900">
            <AlertOctagon className="h-5 w-5 text-rose-700 shrink-0" aria-hidden="true" />
            Server Policy Validation Blocked ({policy.validation_errors.length}{' '}
            {policy.validation_errors.length === 1 ? 'error' : 'errors'})
          </div>
          <ul className="list-disc pl-6 space-y-1 text-xs text-rose-800">
            {policy.validation_errors.map((err, idx) => (
              <li key={`${err.code}-${idx}`}>
                <span className="font-mono font-semibold">[{err.code}]</span> {err.message}
              </li>
            ))}
          </ul>
        </div>
      )}

      {policy && policy.validation_errors.length === 0 && (
        <div
          role="status"
          className="rounded-xl border border-emerald-200 bg-emerald-50/70 px-5 py-3 flex items-center gap-2 text-xs font-medium text-emerald-900"
        >
          <ShieldCheck className="h-4 w-4 text-emerald-700 shrink-0" aria-hidden="true" />
          <span>
            Server validation passed · Deny-by-default allow-list active (unlisted tables and
            columns are never decoded or emitted).
            {submitMessage && <strong className="ml-2">{submitMessage}</strong>}
          </span>
        </div>
      )}

      {versionQuery.isLoading && (
        <div className="rounded-xl border border-slate-200 bg-white px-5 py-8 text-sm text-slate-500">
          Loading policy version…
        </div>
      )}

      {policy && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          {/* Deny-by-Default Table Allow-List */}
          <aside
            aria-label="Table allow-list"
            className="lg:col-span-4 xl:col-span-3 rounded-xl border border-slate-200 bg-white shadow-xs overflow-hidden"
          >
            <div className="border-b border-slate-200 px-4 py-3">
              <h2 className="text-sm font-semibold text-slate-900">
                Table Allow-List (Deny-by-Default)
              </h2>
              <p className="text-[11px] text-slate-500 mt-0.5">
                Unchecked tables are excluded at the source I/O layer
              </p>
            </div>
            <ul className="divide-y divide-slate-100">
              {policy.tables.map((tbl) => {
                const isSelected = activeTable?.table_name === tbl.table_name;
                const includedColsCount = tbl.columns.filter((c) => c.included).length;
                return (
                  <li
                    key={`${tbl.schema_name}.${tbl.table_name}`}
                    className={`px-4 py-3 flex items-start gap-2.5 ${
                      isSelected ? 'bg-indigo-50/70' : 'hover:bg-slate-50'
                    }`}
                  >
                    <input
                      type="checkbox"
                      aria-label={`Include table ${tbl.schema_name}.${tbl.table_name} in allow-list`}
                      checked={tbl.included}
                      disabled={!isEditable}
                      onChange={(e) => handleToggleTableIncluded(tbl.table_name, e.target.checked)}
                      className="mt-1 h-4 w-4 rounded border-slate-300 text-indigo-600"
                    />
                    <button
                      type="button"
                      onClick={() => setSelectedTableName(tbl.table_name)}
                      className="flex-1 text-left min-w-0"
                    >
                      <div className="font-mono text-xs font-semibold text-slate-900 truncate">
                        {tbl.schema_name}.{tbl.table_name}
                      </div>
                      <div className="mt-0.5 text-[11px] text-slate-500">
                        {tbl.included ? (
                          <span className="text-emerald-700 font-medium">
                            Allowed · {includedColsCount}/{tbl.columns.length} cols
                          </span>
                        ) : (
                          <span className="text-slate-500 font-medium">
                            Excluded (Deny-by-default)
                          </span>
                        )}
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
          </aside>

          {/* Table Rules Editor */}
          <div className="lg:col-span-8 xl:col-span-9 space-y-5">
            {activeTable && (
              <>
                {/* Entity Bindings */}
                <section
                  aria-labelledby="entity-bindings-heading"
                  className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs space-y-3"
                >
                  <div className="flex items-center gap-2">
                    <Users className="h-4 w-4 text-indigo-600" aria-hidden="true" />
                    <h2
                      id="entity-bindings-heading"
                      className="text-sm font-semibold text-slate-900"
                    >
                      Entity Bindings for {activeTable.schema_name}.{activeTable.table_name}
                    </h2>
                  </div>

                  <div className="flex flex-wrap gap-2">
                    {activeTable.entity_bindings.length === 0 ? (
                      <span className="text-xs text-slate-500">
                        No entity bindings declared (row-scoped or non-entity table).
                      </span>
                    ) : (
                      activeTable.entity_bindings.map((binding, idx) => (
                        <div
                          key={`${binding.entity_type}-${binding.key_column}-${idx}`}
                          className="inline-flex items-center gap-2 rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-1.5 text-xs text-indigo-950"
                        >
                          <span className="font-semibold capitalize">{binding.entity_type}</span>
                          <span className="text-indigo-400">→</span>
                          <code className="font-mono font-semibold">{binding.key_column}</code>
                          {binding.is_primary && (
                            <span className="rounded bg-indigo-200/70 px-1.5 py-0.5 text-[10px] font-semibold">
                              Primary
                            </span>
                          )}
                          {isEditable && (
                            <button
                              type="button"
                              aria-label={`Remove entity binding ${binding.entity_type}`}
                              onClick={() => handleRemoveEntityBinding(idx)}
                              className="text-indigo-700 hover:text-rose-700"
                            >
                              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                            </button>
                          )}
                        </div>
                      ))
                    )}
                  </div>

                  {isEditable && (
                    <div className="flex flex-wrap items-end gap-2 pt-1">
                      <div>
                        <label
                          htmlFor="entity-type-select"
                          className="block text-[11px] font-medium text-slate-600"
                        >
                          Entity Type
                        </label>
                        <select
                          id="entity-type-select"
                          value={newEntityType}
                          onChange={(e) => setNewEntityType(e.target.value as EntityType)}
                          className="mt-1 rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs"
                        >
                          {ENTITY_TYPES.map((et) => (
                            <option key={et} value={et}>
                              {et}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div>
                        <label
                          htmlFor="entity-key-col"
                          className="block text-[11px] font-medium text-slate-600"
                        >
                          Key Column
                        </label>
                        <select
                          id="entity-key-col"
                          value={newEntityKeyCol}
                          onChange={(e) => setNewEntityKeyCol(e.target.value)}
                          className="mt-1 rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-mono"
                        >
                          <option value="">Select column…</option>
                          {activeTable.columns.map((c) => (
                            <option key={c.column_name} value={c.column_name}>
                              {c.column_name}
                            </option>
                          ))}
                        </select>
                      </div>
                      <button
                        type="button"
                        onClick={handleAddEntityBinding}
                        disabled={!newEntityKeyCol}
                        className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                      >
                        <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                        Add Binding
                      </button>
                    </div>
                  )}
                </section>

                {/* Column Allow-List & Transform Rules */}
                <section
                  aria-labelledby="column-rules-heading"
                  className="rounded-xl border border-slate-200 bg-white shadow-xs overflow-hidden"
                >
                  <div className="border-b border-slate-200 px-5 py-3.5 flex items-center justify-between">
                    <h2 id="column-rules-heading" className="text-sm font-semibold text-slate-900">
                      Column Projection &amp; De-identification Rules
                    </h2>
                    <span className="text-xs text-slate-500">
                      {activeTable.columns.filter((c) => c.included).length} of{' '}
                      {activeTable.columns.length} columns allowed
                    </span>
                  </div>

                  <div className="overflow-x-auto">
                    <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
                      <thead className="bg-slate-50 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                        <tr>
                          <th scope="col" className="px-4 py-2.5">
                            Allow
                          </th>
                          <th scope="col" className="px-4 py-2.5">
                            Column
                          </th>
                          <th scope="col" className="px-4 py-2.5">
                            Classification
                          </th>
                          <th scope="col" className="px-4 py-2.5">
                            Rule
                          </th>
                          <th scope="col" className="px-4 py-2.5">
                            Entity Scope
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {activeTable.columns.map((col) => (
                          <tr
                            key={col.column_name}
                            className={!col.included ? 'bg-slate-50/60 opacity-75' : ''}
                          >
                            <td className="px-4 py-2.5">
                              <input
                                type="checkbox"
                                aria-label={`Allow column ${col.column_name}`}
                                checked={col.included}
                                disabled={!isEditable || !activeTable.included}
                                onChange={(e) =>
                                  handleToggleColumnIncluded(col.column_name, e.target.checked)
                                }
                                className="h-4 w-4 rounded border-slate-300 text-indigo-600"
                              />
                            </td>
                            <td className="px-4 py-2.5">
                              <div className="font-mono font-semibold text-slate-900">
                                {col.column_name}
                              </div>
                              <div className="font-mono text-[11px] text-slate-500">
                                {col.logical_type}
                              </div>
                            </td>
                            <td className="px-4 py-2.5">
                              <ClassificationBadge label={col.classification_label} />
                            </td>
                            <td className="px-4 py-2.5">
                              <select
                                aria-label={`Transform rule for ${col.column_name}`}
                                value={col.rule}
                                disabled={!isEditable || !activeTable.included}
                                onChange={(e) =>
                                  handleColumnRuleChange(
                                    col.column_name,
                                    e.target.value as ColumnRuleKind,
                                  )
                                }
                                className="rounded-md border border-slate-300 bg-white px-2 py-1 text-xs font-mono"
                              >
                                {ALL_COLUMN_RULES.map((rule) => (
                                  <option key={rule} value={rule}>
                                    {rule}
                                  </option>
                                ))}
                              </select>
                            </td>
                            <td className="px-4 py-2.5">
                              <select
                                aria-label={`Entity scope for ${col.column_name}`}
                                value={col.entity_type ?? ''}
                                disabled={!isEditable || !activeTable.included}
                                onChange={(e) =>
                                  handleColumnEntityChange(col.column_name, e.target.value)
                                }
                                className="rounded-md border border-slate-300 bg-white px-2 py-1 text-xs"
                              >
                                <option value="">None / table default</option>
                                {ENTITY_TYPES.map((et) => (
                                  <option key={et} value={et}>
                                    {et}
                                  </option>
                                ))}
                              </select>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>

                {/* Row-Rule Builder */}
                <section
                  aria-labelledby="row-rules-heading"
                  className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs space-y-3"
                >
                  <h2 id="row-rules-heading" className="text-sm font-semibold text-slate-900">
                    Row Rules (Exclusion Predicates &amp; Conditional Masking)
                  </h2>

                  {activeTable.row_rules.length === 0 ? (
                    <p className="text-xs text-slate-500">No row rules defined on this table.</p>
                  ) : (
                    <ul className="space-y-2">
                      {activeTable.row_rules.map((rr) => (
                        <li
                          key={rr.id}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs"
                        >
                          <div className="space-y-0.5">
                            <span className="inline-block rounded bg-slate-900 px-1.5 py-0.5 font-mono text-[10px] text-white mr-2">
                              {rr.kind}
                            </span>
                            <code className="font-mono text-slate-800">{rr.expression}</code>
                            {rr.kind === 'conditional_column' && rr.target_column && (
                              <span className="ml-2 text-indigo-800 font-medium">
                                → {rr.target_column}: {rr.column_rule}
                              </span>
                            )}
                          </div>
                          {isEditable && (
                            <button
                              type="button"
                              aria-label={`Delete row rule ${rr.expression}`}
                              onClick={() => handleRemoveRowRule(rr.id)}
                              className="text-slate-500 hover:text-rose-700"
                            >
                              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                            </button>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}

                  {isEditable && (
                    <div className="grid grid-cols-1 md:grid-cols-12 gap-2 pt-2 border-t border-slate-100">
                      <div className="md:col-span-3">
                        <label
                          htmlFor="row-rule-kind"
                          className="block text-[11px] font-medium text-slate-600"
                        >
                          Rule Kind
                        </label>
                        <select
                          id="row-rule-kind"
                          value={newRuleKind}
                          onChange={(e) =>
                            setNewRuleKind(e.target.value as 'exclude_when' | 'conditional_column')
                          }
                          className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2 py-1.5 text-xs"
                        >
                          <option value="exclude_when">exclude_when</option>
                          <option value="conditional_column">conditional_column</option>
                        </select>
                      </div>
                      <div
                        className={
                          newRuleKind === 'conditional_column' ? 'md:col-span-4' : 'md:col-span-7'
                        }
                      >
                        <label
                          htmlFor="row-rule-expr"
                          className="block text-[11px] font-medium text-slate-600"
                        >
                          Predicate Expression
                        </label>
                        <input
                          id="row-rule-expr"
                          type="text"
                          value={newRuleExpr}
                          onChange={(e) => setNewRuleExpr(e.target.value)}
                          placeholder="e.g. category = 'integration'"
                          className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-mono"
                        />
                      </div>
                      {newRuleKind === 'conditional_column' && (
                        <>
                          <div className="md:col-span-2">
                            <label
                              htmlFor="row-rule-col"
                              className="block text-[11px] font-medium text-slate-600"
                            >
                              Column
                            </label>
                            <select
                              id="row-rule-col"
                              value={newRuleTargetCol}
                              onChange={(e) => setNewRuleTargetCol(e.target.value)}
                              className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2 py-1.5 text-xs font-mono"
                            >
                              {activeTable.columns.map((c) => (
                                <option key={c.column_name} value={c.column_name}>
                                  {c.column_name}
                                </option>
                              ))}
                            </select>
                          </div>
                          <div className="md:col-span-1">
                            <label
                              htmlFor="row-rule-action"
                              className="block text-[11px] font-medium text-slate-600"
                            >
                              Action
                            </label>
                            <select
                              id="row-rule-action"
                              value={newRuleAction}
                              onChange={(e) => setNewRuleAction(e.target.value as ColumnRuleKind)}
                              className="mt-1 w-full rounded-md border border-slate-300 bg-white px-1.5 py-1.5 text-xs font-mono"
                            >
                              <option value="redact">redact</option>
                              <option value="null">null</option>
                              <option value="tokenize">tokenize</option>
                            </select>
                          </div>
                        </>
                      )}
                      <div className="md:col-span-2 flex items-end">
                        <button
                          type="button"
                          onClick={handleAddRowRule}
                          disabled={!newRuleExpr.trim()}
                          className="w-full inline-flex items-center justify-center gap-1 rounded-md bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
                        >
                          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                          Add Rule
                        </button>
                      </div>
                    </div>
                  )}
                </section>

                {/* Masked Preview Panel */}
                {previewMutation.data && (
                  <section
                    aria-labelledby="masked-preview-heading"
                    className="rounded-xl border border-indigo-200 bg-white shadow-xs overflow-hidden"
                  >
                    <div className="border-b border-indigo-100 bg-indigo-50/70 px-5 py-3 flex flex-wrap items-center justify-between gap-2">
                      <h2
                        id="masked-preview-heading"
                        className="text-sm font-semibold text-indigo-950"
                      >
                        Masked Worker Preview · {previewMutation.data.table_name}
                      </h2>
                      <div className="text-xs text-indigo-800">
                        Worker: <code className="font-mono">{previewMutation.data.worker_id}</code>{' '}
                        · Row-rules excluded:{' '}
                        <strong>{previewMutation.data.row_rules_excluded_count}</strong>
                      </div>
                    </div>
                    <div className="overflow-x-auto">
                      <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
                        <thead className="bg-slate-50 font-mono text-[11px] text-slate-600">
                          <tr>
                            {previewMutation.data.columns.map((col) => (
                              <th key={col} scope="col" className="px-4 py-2">
                                {col}
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100 font-mono">
                          {previewMutation.data.rows.map((row, rowIdx) => (
                            <tr key={`preview-row-${rowIdx}`}>
                              {previewMutation.data.columns.map((col) => (
                                <td key={col} className="px-4 py-2 text-slate-800">
                                  {row[col] ?? ''}
                                </td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </section>
                )}
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
