import { useMemo, useState, type FormEvent } from 'react';
import { KeyRound, Plus, Save, Send, ShieldCheck, Trash2, Users } from 'lucide-react';
import { errorMessage } from '../api/client';
import {
  latestSnapshot,
  useCatalog,
  useConnections,
  useCreatePolicy,
  useCreatePolicyVersion,
  useKeys,
  usePolicies,
  usePolicyVersion,
  useSinks,
  useSnapshots,
  useSubmitPolicyVersion,
} from '../api/hooks';
import type {
  CatalogTable,
  ClassificationLabel,
  ColumnAction,
  Policy,
  PolicyColumnRule,
  PolicyDefinition,
  PolicyEnvironment,
  PolicyRowRule,
  PolicyTableRule,
  TargetMode,
} from '../api/types';
import { Checkbox, OutlinedButton, Select, TextInput } from '../components/FormControls';
import { InlineDisclosure } from '../components/InlineDisclosure';
import { LoadingStatus } from '../components/LiveStatusRegion';
import { ClassificationBadge, PolicyStateBadge } from '../components/StatusBadge';
import { useSession } from '../context/SessionContext';

const COLUMN_ACTIONS: readonly ColumnAction[] = [
  'keep',
  'drop',
  'null',
  'redact',
  'tokenize',
  'fake',
  'date_shift',
  'generalize',
  'cast',
];

const LABELS: readonly ClassificationLabel[] = [
  'phi.direct',
  'phi.quasi',
  'pii',
  'secret',
  'confidential',
  'public',
  'free_text_possible_phi',
];

/** Rendering thousands of editable rows at once is slow; the filter narrows wide tables. */
const MAX_EDITOR_ROWS = 200;

function tableKey(t: { schema_name: string; table_name: string }): string {
  return `${t.schema_name}.${t.table_name}`;
}

function asLabel(value: string | null | undefined): ClassificationLabel | null {
  return value && (LABELS as readonly string[]).includes(value)
    ? (value as ClassificationLabel)
    : null;
}

export function PolicyEditorScreen({ onOpenKeys }: { onOpenKeys?: () => void } = {}) {
  const { hasPermission } = useSession();
  const canAuthor = hasPermission('policies:author');

  const policiesQuery = usePolicies();
  const policies = useMemo(() => policiesQuery.data ?? [], [policiesQuery.data]);
  const [selectedPolicyId, setSelectedPolicyId] = useState<string | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const policy = policies.find((p) => p.id === selectedPolicyId) ?? policies[0];

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
      <aside
        aria-label="Policies"
        className="lg:col-span-3 rounded-xl border border-slate-200 bg-white shadow-xs overflow-hidden self-start"
      >
        <InlineDisclosure open={showCreate} onOpenChange={setShowCreate}>
          {({ open, triggerProps, panelProps, toggle }) => (
            <>
              <div className="border-b border-slate-200 px-4 py-3 flex items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-slate-900">Policies</h2>
                <button
                  {...triggerProps}
                  type="button"
                  disabled={!canAuthor}
                  onClick={toggle}
                  className="inline-flex items-center gap-1 rounded-full bg-indigo-600 px-2.5 py-1 text-xs font-semibold text-white whitespace-nowrap shrink-0 disabled:opacity-50"
                >
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  New Policy
                </button>
              </div>
              {open && (
                <div {...panelProps}>
                  <CreatePolicyForm
                    onCreated={(created) => {
                      setSelectedPolicyId(created.id);
                      setShowCreate(false);
                    }}
                  />
                </div>
              )}
            </>
          )}
        </InlineDisclosure>
        {policiesQuery.isLoading && (
          <LoadingStatus className="p-4 text-xs text-slate-500">Loading…</LoadingStatus>
        )}
        {policiesQuery.error && (
          <div role="alert" className="p-4 text-xs text-rose-700">
            {errorMessage(policiesQuery.error)}
          </div>
        )}
        <ul className="p-2 space-y-1">
          {policies.map((p) => (
            <li key={p.id}>
              <button
                type="button"
                aria-pressed={policy?.id === p.id}
                onClick={() => setSelectedPolicyId(p.id)}
                className={`w-full rounded-lg px-2.5 py-2 text-left text-sm ${
                  policy?.id === p.id
                    ? 'bg-indigo-50 text-indigo-950 ring-1 ring-indigo-200'
                    : 'hover:bg-slate-50 text-slate-800'
                }`}
              >
                <div className="font-medium">{p.name}</div>
                <div className="text-[11px] text-slate-500">
                  {p.environment} · {p.target_mode} · v{p.latest_version}
                </div>
              </button>
            </li>
          ))}
        </ul>
      </aside>

      <div className="lg:col-span-9">
        {policy ? (
          <PolicyVersionEditor key={policy.id} policy={policy} onOpenKeys={onOpenKeys} />
        ) : (
          !policiesQuery.isLoading && (
            <div className="rounded-xl border border-slate-200 bg-white p-6 text-sm text-slate-500">
              No policies yet.
            </div>
          )
        )}
      </div>
    </div>
  );
}

function CreatePolicyForm({ onCreated }: { onCreated: (policy: Policy) => void }) {
  const connections = useConnections().data ?? [];
  const sinks = useSinks().data ?? [];
  const createPolicy = useCreatePolicy();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [environment, setEnvironment] = useState<PolicyEnvironment>('lower-env');
  const [targetMode, setTargetMode] = useState<TargetMode>('raw');
  const [connectionId, setConnectionId] = useState('');
  const [sinkId, setSinkId] = useState('');
  const [error, setError] = useState<string | null>(null);

  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const conn = connectionId || connections[0]?.id;
    const sink = sinkId || sinks[0]?.id;
    if (!conn || !sink) {
      setError('Register a source connection and a sink first.');
      return;
    }
    setError(null);
    createPolicy.mutate(
      {
        name: name.trim(),
        description: description.trim(),
        environment,
        target_mode: targetMode,
        connection_id: conn,
        sink_id: sink,
      },
      { onSuccess: onCreated, onError: (err) => setError(errorMessage(err)) },
    );
  };

  return (
    <form
      onSubmit={submit}
      aria-label="Create policy"
      className="border-b border-slate-200 bg-slate-50 p-3 space-y-2 text-xs"
    >
      <label className="block">
        <span className="font-medium text-slate-700">Name</span>
        <TextInput
          required
          value={name}
          onChange={(e) => setName(e.target.value)}
          className="mt-1 w-full rounded-md px-2 py-1"
        />
      </label>
      <label className="block">
        <span className="font-medium text-slate-700">Description</span>
        <TextInput
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          className="mt-1 w-full rounded-md px-2 py-1"
        />
      </label>
      <label className="block">
        <span className="font-medium text-slate-700">Environment</span>
        <Select
          value={environment}
          onChange={(e) => setEnvironment(e.target.value as PolicyEnvironment)}
          className="mt-1 w-full rounded-md px-2 py-1 text-xs"
        >
          <option value="lower-env">lower-env</option>
          <option value="prod-analytics">prod-analytics</option>
        </Select>
      </label>
      <label className="block">
        <span className="font-medium text-slate-700">Target mode</span>
        <Select
          value={targetMode}
          onChange={(e) => setTargetMode(e.target.value as TargetMode)}
          className="mt-1 w-full rounded-md px-2 py-1 text-xs"
        >
          <option value="raw">raw</option>
          <option value="lake">lake</option>
        </Select>
      </label>
      <label className="block">
        <span className="font-medium text-slate-700">Source connection</span>
        <Select
          value={connectionId}
          onChange={(e) => setConnectionId(e.target.value)}
          className="mt-1 w-full rounded-md px-2 py-1 text-xs"
        >
          {connections.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </Select>
      </label>
      <label className="block">
        <span className="font-medium text-slate-700">Sink</span>
        <Select
          value={sinkId}
          onChange={(e) => setSinkId(e.target.value)}
          className="mt-1 w-full rounded-md px-2 py-1 text-xs"
        >
          {sinks.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </Select>
      </label>
      {error && (
        <div role="alert" className="text-rose-700">
          {error}
        </div>
      )}
      <button
        type="submit"
        disabled={createPolicy.isPending}
        className="rounded-full bg-indigo-600 px-2.5 py-1 font-semibold text-white"
      >
        Create Policy
      </button>
    </form>
  );
}

function PolicyVersionEditor({ policy, onOpenKeys }: { policy: Policy; onOpenKeys?: () => void }) {
  const { hasPermission } = useSession();
  const canAuthor = hasPermission('policies:author');

  const versionQuery = usePolicyVersion(policy.id, policy.latest_version);
  const latest = versionQuery.data?.version;
  const createVersion = useCreatePolicyVersion(policy.id);
  const submitVersion = useSubmitPolicyVersion(policy.id);

  // Columns come from the newest snapshot of the policy's source connection.
  const snapshotsQuery = useSnapshots(policy.connection_id);
  const snapshot = latestSnapshot(snapshotsQuery.data);
  const catalogQuery = useCatalog(snapshot?.id ?? null);
  const catalogTables = useMemo(() => catalogQuery.data?.tables ?? [], [catalogQuery.data]);

  const [editState, setEditState] = useState<{
    baseVersionId: string | null;
    draft: PolicyDefinition;
  } | null>(null);
  const [message, setMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [selectedTable, setSelectedTable] = useState<string | null>(null);

  const baseVersionId = latest?.id ?? null;
  const dirty = editState !== null && editState.baseVersionId === baseVersionId;
  const draft: PolicyDefinition = useMemo(
    () => (dirty ? editState.draft : (latest?.definition ?? { tables: [] })),
    [dirty, editState, latest],
  );

  const editable = canAuthor;
  const allTableKeys = useMemo(() => {
    const keys = new Set(catalogTables.map(tableKey));
    for (const t of draft.tables) keys.add(tableKey(t));
    return [...keys];
  }, [catalogTables, draft.tables]);
  const firstIncluded = draft.tables[0];
  const activeKey =
    selectedTable ?? (firstIncluded ? tableKey(firstIncluded) : (allTableKeys[0] ?? null));

  const update = (mutator: (tables: PolicyTableRule[]) => PolicyTableRule[]) => {
    setEditState((prev) => {
      const current =
        prev && prev.baseVersionId === baseVersionId
          ? prev.draft
          : structuredClone(latest?.definition ?? { tables: [] });
      return { baseVersionId, draft: { tables: mutator(current.tables) } };
    });
    setMessage(null);
  };

  const toggleTable = (key: string, include: boolean) => {
    const [schema_name = '', ...rest] = key.split('.');
    const table_name = rest.join('.');
    update((tables) =>
      include
        ? [...tables, { schema_name, table_name, columns: [], rows: [] }]
        : tables.filter((t) => tableKey(t) !== key),
    );
    setSelectedTable(key);
  };

  const saveVersion = () => {
    createVersion.mutate(draft, {
      onSuccess: (created) => {
        setEditState(null);
        setMessage({ tone: 'ok', text: `Saved as draft v${created.version}.` });
      },
      onError: (err) => setMessage({ tone: 'error', text: errorMessage(err) }),
    });
  };

  const submitForApproval = () => {
    if (!latest) return;
    submitVersion.mutate(latest.version, {
      onSuccess: (pv) => setMessage({ tone: 'ok', text: `v${pv.version} submitted for approval.` }),
      onError: (err) => setMessage({ tone: 'error', text: errorMessage(err) }),
    });
  };

  const activeRule = draft.tables.find((t) => tableKey(t) === activeKey);
  const activeCatalog = catalogTables.find((t) => tableKey(t) === activeKey);

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-slate-200 bg-white px-5 py-4 shadow-xs space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-slate-900">{policy.name}</h2>
            <p className="text-xs text-slate-600">
              {policy.description || 'No description'} · {policy.environment} · target{' '}
              {policy.target_mode}
            </p>
          </div>
          <div className="flex items-center gap-2 text-xs">
            {latest ? (
              <>
                <span className="font-mono">v{latest.version}</span>
                <PolicyStateBadge state={latest.state} />
              </>
            ) : (
              <span className="text-slate-500">No versions yet</span>
            )}
          </div>
        </div>
        <p role="note" className="flex items-center gap-2 text-xs text-slate-600">
          <ShieldCheck className="h-4 w-4 text-indigo-600" aria-hidden="true" />
          Table allow-list (deny-by-default): only the tables and columns listed in a version are
          read. The server validates every version when it is saved.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={!editable || !dirty || createVersion.isPending}
            onClick={saveVersion}
            className="inline-flex items-center gap-1.5 rounded-full bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
          >
            <Save className="h-3.5 w-3.5" aria-hidden="true" />
            Save as v{policy.latest_version + 1} (draft)
          </button>
          {latest && (
            <OutlinedButton
              disabled={!editable || dirty || latest?.state !== 'draft' || submitVersion.isPending}
              onClick={submitForApproval}
              className="inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-semibold"
            >
              <Send className="h-3.5 w-3.5" aria-hidden="true" />
              Submit v{policy.latest_version} for Approval
            </OutlinedButton>
          )}
          {!canAuthor && (
            <span className="text-xs text-slate-500">
              Editing requires the Data Steward or Admin role.
            </span>
          )}
        </div>
        {message && (
          <div
            role={message.tone === 'error' ? 'alert' : 'status'}
            className={`rounded-md px-3 py-2 text-sm ${
              message.tone === 'error'
                ? 'border border-rose-200 bg-rose-50 text-rose-800'
                : 'border border-emerald-200 bg-emerald-50 text-emerald-800'
            }`}
          >
            {message.text}
          </div>
        )}
        {versionQuery.error && (
          <div role="alert" className="text-sm text-rose-700">
            {errorMessage(versionQuery.error)}
          </div>
        )}
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
        <section
          aria-label="Table allow-list"
          className="xl:col-span-4 rounded-xl border border-slate-200 bg-white shadow-xs self-start"
        >
          <div className="border-b border-slate-200 px-4 py-3">
            <h3 className="text-sm font-semibold text-slate-900">Tables</h3>
            <p className="text-[11px] text-slate-500">
              {snapshot
                ? `From ${snapshot.snapshot_key}`
                : 'No snapshot discovered for this source'}
            </p>
          </div>
          <ul className="p-2 space-y-1">
            {allTableKeys.map((key) => {
              const included = draft.tables.some((t) => tableKey(t) === key);
              return (
                <li
                  key={key}
                  className="flex items-center gap-2 rounded-md px-2 py-1 hover:bg-slate-50"
                >
                  <Checkbox
                    aria-label={`Include table ${key}`}
                    checked={included}
                    disabled={!editable}
                    onChange={(e) => toggleTable(key, e.target.checked)}
                  />
                  <button
                    type="button"
                    aria-pressed={activeKey === key}
                    onClick={() => setSelectedTable(key)}
                    className={`flex-1 text-left font-mono text-xs ${
                      activeKey === key ? 'font-bold text-indigo-800' : 'text-slate-700'
                    }`}
                  >
                    {key}
                  </button>
                </li>
              );
            })}
          </ul>
        </section>

        <div className="xl:col-span-8 space-y-4">
          {activeKey && activeRule ? (
            <TableRuleEditor
              key={activeKey}
              rule={activeRule}
              catalog={activeCatalog}
              editable={editable}
              onOpenKeys={onOpenKeys}
              onChange={(next) =>
                update((tables) => tables.map((t) => (tableKey(t) === activeKey ? next : t)))
              }
            />
          ) : (
            <div className="rounded-xl border border-slate-200 bg-white p-5 text-sm text-slate-500">
              {activeKey
                ? `${activeKey} is not in the allow-list, so nothing from it is read.`
                : 'Select a table.'}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

interface TableRuleEditorProps {
  rule: PolicyTableRule;
  catalog: CatalogTable | undefined;
  editable: boolean;
  onOpenKeys?: () => void;
  onChange: (next: PolicyTableRule) => void;
}

function TableRuleEditor({ rule, catalog, editable, onOpenKeys, onChange }: TableRuleEditorProps) {
  const { hasPermission } = useSession();
  const canReadKeys = hasPermission('keys:read');
  const keysQuery = useKeys(canReadKeys);
  const tokenizationKeys = useMemo(
    () => (keysQuery.data ?? []).filter((k) => k.purpose === 'tokenization'),
    [keysQuery.data],
  );
  const [filter, setFilter] = useState('');
  const [allowedOnly, setAllowedOnly] = useState(false);
  const [ruleKind, setRuleKind] = useState<'exclude_when' | 'when'>('exclude_when');
  const [ruleExpr, setRuleExpr] = useState('');
  const [ruleColumn, setRuleColumn] = useState('');
  const [ruleAction, setRuleAction] = useState<ColumnAction>('null');

  const rows = useMemo(() => {
    const names = new Map<string, string | null>();
    for (const c of catalog?.columns ?? []) names.set(c.name, c.classification_label ?? null);
    for (const c of rule.columns) if (!names.has(c.column)) names.set(c.column, null);
    return [...names.entries()].map(([name, catalogLabel]) => ({
      name,
      catalogLabel,
      rule: rule.columns.find((c) => c.column === name),
    }));
  }, [catalog, rule.columns]);

  const term = filter.trim().toLowerCase();
  const visible = rows.filter(
    (r) => (!allowedOnly || r.rule) && (!term || r.name.toLowerCase().includes(term)),
  );

  const setColumn = (name: string, next: PolicyColumnRule | null) => {
    const others = rule.columns.filter((c) => c.column !== name);
    onChange({ ...rule, columns: next ? [...others, next] : others });
  };

  const patchColumn = (name: string, patch: Partial<PolicyColumnRule>) => {
    const current = rule.columns.find((c) => c.column === name);
    if (!current) return;
    onChange({
      ...rule,
      columns: rule.columns.map((c) => (c.column === name ? { ...c, ...patch } : c)),
    });
  };

  const addRowRule = () => {
    if (!ruleExpr.trim()) return;
    const next: PolicyRowRule =
      ruleKind === 'exclude_when'
        ? { exclude_when: ruleExpr.trim(), column_overrides: {} }
        : {
            when: ruleExpr.trim(),
            column_overrides: ruleColumn ? { [ruleColumn]: ruleAction } : {},
          };
    onChange({ ...rule, rows: [...(rule.rows ?? []), next] });
    setRuleExpr('');
  };

  const allowedNames = rule.columns.map((c) => c.column);

  return (
    <>
      <section
        aria-labelledby="entity-binding-heading"
        className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs space-y-2"
      >
        <h3 id="entity-binding-heading" className="flex items-center gap-2 text-sm font-semibold">
          <Users className="h-4 w-4 text-indigo-600" aria-hidden="true" />
          Entity binding · {tableKey(rule)}
        </h3>
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <label htmlFor="entity-type">Entity type</label>
          <TextInput
            id="entity-type"
            disabled={!editable}
            value={rule.entity_type ?? ''}
            onChange={(e) => onChange({ ...rule, entity_type: e.target.value || null })}
            placeholder="e.g. patient"
            className="rounded-md px-2 py-1"
          />
          <label htmlFor="entity-key">Key column</label>
          <Select
            id="entity-key"
            disabled={!editable}
            value={rule.entity_key_column ?? ''}
            onChange={(e) => onChange({ ...rule, entity_key_column: e.target.value || null })}
            className="rounded-md px-2 py-1 text-xs"
          >
            <option value="">(none)</option>
            {rows.map((r) => (
              <option key={r.name} value={r.name}>
                {r.name}
              </option>
            ))}
          </Select>
        </div>
      </section>

      <section
        aria-labelledby="column-rules-heading"
        className="rounded-xl border border-slate-200 bg-white shadow-xs"
      >
        <div className="border-b border-slate-200 px-4 py-3 flex flex-wrap items-center justify-between gap-2">
          <h3 id="column-rules-heading" className="text-sm font-semibold text-slate-900">
            Column allow-list ({rule.columns.length} of {rows.length} allowed)
          </h3>
          <div className="flex flex-wrap items-center gap-2">
            <TextInput
              type="search"
              aria-label="Filter columns"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="Filter columns…"
              className="min-w-0 rounded-md px-2 py-1 text-xs"
            />
            <label className="inline-flex items-center gap-1 text-xs">
              <Checkbox checked={allowedOnly} onChange={(e) => setAllowedOnly(e.target.checked)} />
              Allowed only
            </label>
            {onOpenKeys && (
              <button
                type="button"
                onClick={onOpenKeys}
                className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-indigo-700 hover:bg-indigo-50 whitespace-nowrap"
              >
                <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
                Manage keys
              </button>
            )}
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="min-w-full text-left text-xs">
            <thead className="bg-slate-50 text-[11px] uppercase tracking-wider text-slate-500">
              <tr>
                <th scope="col" className="px-3 py-2">
                  Allow
                </th>
                <th scope="col" className="px-3 py-2">
                  Column
                </th>
                <th scope="col" className="px-3 py-2">
                  Classification
                </th>
                <th scope="col" className="px-3 py-2">
                  Action
                </th>
                <th scope="col" className="px-3 py-2">
                  Key name
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {visible.slice(0, MAX_EDITOR_ROWS).map(({ name, catalogLabel, rule: col }) => (
                <tr key={name}>
                  <td className="px-3 py-1.5">
                    <Checkbox
                      aria-label={`Allow column ${name}`}
                      checked={Boolean(col)}
                      disabled={!editable}
                      onChange={(e) =>
                        setColumn(
                          name,
                          e.target.checked
                            ? {
                                column: name,
                                action: 'drop',
                                classification: asLabel(catalogLabel),
                              }
                            : null,
                        )
                      }
                    />
                  </td>
                  <td className="px-3 py-1.5 font-mono">{name}</td>
                  <td className="px-3 py-1.5">
                    {col ? (
                      <Select
                        aria-label={`Classification for ${name}`}
                        disabled={!editable}
                        value={col.classification ?? ''}
                        onChange={(e) =>
                          patchColumn(name, { classification: asLabel(e.target.value) })
                        }
                        className="rounded-md px-2 py-1 text-xs"
                      >
                        <option value="">unclassified</option>
                        {LABELS.map((l) => (
                          <option key={l} value={l}>
                            {l}
                          </option>
                        ))}
                      </Select>
                    ) : (
                      <ClassificationBadge label={catalogLabel} />
                    )}
                  </td>
                  <td className="px-3 py-1.5">
                    {col ? (
                      <Select
                        aria-label={`Action for ${name}`}
                        disabled={!editable}
                        value={col.action}
                        onChange={(e) =>
                          patchColumn(name, { action: e.target.value as ColumnAction })
                        }
                        className="rounded-md px-2 py-1 text-xs"
                      >
                        {COLUMN_ACTIONS.map((a) => (
                          <option key={a} value={a}>
                            {a}
                          </option>
                        ))}
                      </Select>
                    ) : (
                      <span className="text-slate-500">denied</span>
                    )}
                  </td>
                  <td className="px-3 py-1.5">
                    {col &&
                      col.action === 'tokenize' &&
                      (canReadKeys ? (
                        <Select
                          aria-label={`Key name for ${name}`}
                          disabled={!editable}
                          value={col.key_name ?? ''}
                          onChange={(e) => patchColumn(name, { key_name: e.target.value || null })}
                          className="w-40 rounded-md px-2 py-1 font-mono text-xs"
                        >
                          <option value="">Select key…</option>
                          {col.key_name &&
                            !tokenizationKeys.some((k) => k.name === col.key_name) && (
                              <option value={col.key_name}>{col.key_name} (unregistered)</option>
                            )}
                          {tokenizationKeys.map((k) => (
                            <option key={k.id} value={k.name}>
                              {k.name} (v{k.version})
                            </option>
                          ))}
                        </Select>
                      ) : (
                        <TextInput
                          aria-label={`Key name for ${name}`}
                          disabled={!editable}
                          value={col.key_name ?? ''}
                          onChange={(e) => patchColumn(name, { key_name: e.target.value || null })}
                          placeholder="patient-token-key"
                          className="w-40 rounded-md px-2 py-1 font-mono"
                        />
                      ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {visible.length > MAX_EDITOR_ROWS && (
            <p className="px-4 py-2 text-xs text-slate-500">
              Showing {MAX_EDITOR_ROWS} of {visible.length} columns. Filter to see the rest.
            </p>
          )}
        </div>
      </section>

      <section
        aria-labelledby="row-rules-heading"
        className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs space-y-3"
      >
        <h3 id="row-rules-heading" className="text-sm font-semibold text-slate-900">
          Row rules
        </h3>
        <ul className="space-y-1.5">
          {(rule.rows ?? []).length === 0 && (
            <li className="text-xs text-slate-500">No row rules: every row is read.</li>
          )}
          {(rule.rows ?? []).map((rr, idx) => {
            const text = rr.exclude_when
              ? `exclude when ${rr.exclude_when}`
              : `when ${rr.when ?? '?'}: ${Object.entries(rr.column_overrides ?? {})
                  .map(([c, a]) => `${c} → ${a}`)
                  .join(', ')}`;
            return (
              <li
                key={`${idx}-${text}`}
                className="flex items-center justify-between gap-2 rounded-md border border-slate-200 px-3 py-1.5 text-xs font-mono break-all sm:break-normal"
              >
                {text}
                <button
                  type="button"
                  aria-label={`Delete row rule ${text}`}
                  disabled={!editable}
                  onClick={() =>
                    onChange({ ...rule, rows: (rule.rows ?? []).filter((_, i) => i !== idx) })
                  }
                  className="text-rose-700 shrink-0 disabled:opacity-40"
                >
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </li>
            );
          })}
        </ul>
        {editable && (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <Select
              aria-label="Row rule kind"
              value={ruleKind}
              onChange={(e) => setRuleKind(e.target.value as 'exclude_when' | 'when')}
              className="rounded-md px-2 py-1 text-xs"
            >
              <option value="exclude_when">exclude rows when</option>
              <option value="when">override a column when</option>
            </Select>
            <TextInput
              aria-label="Row rule expression"
              value={ruleExpr}
              onChange={(e) => setRuleExpr(e.target.value)}
              placeholder="facility_code = 'BH01'"
              className="flex-1 min-w-0 w-full sm:w-auto sm:min-w-[180px] rounded-md px-2 py-1 font-mono"
            />
            {ruleKind === 'when' && (
              <>
                <Select
                  aria-label="Override column"
                  value={ruleColumn}
                  onChange={(e) => setRuleColumn(e.target.value)}
                  className="rounded-md px-2 py-1 text-xs"
                >
                  <option value="">(column)</option>
                  {allowedNames.map((n) => (
                    <option key={n} value={n}>
                      {n}
                    </option>
                  ))}
                </Select>
                <Select
                  aria-label="Override action"
                  value={ruleAction}
                  onChange={(e) => setRuleAction(e.target.value as ColumnAction)}
                  className="rounded-md px-2 py-1 text-xs"
                >
                  {COLUMN_ACTIONS.map((a) => (
                    <option key={a} value={a}>
                      {a}
                    </option>
                  ))}
                </Select>
              </>
            )}
            <button
              type="button"
              onClick={addRowRule}
              className="rounded-full bg-indigo-600 px-3 py-1 font-semibold text-white hover:bg-indigo-700"
            >
              Add Rule
            </button>
          </div>
        )}
      </section>
    </>
  );
}
