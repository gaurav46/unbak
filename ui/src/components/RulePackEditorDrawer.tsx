import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Plus, Trash2, X } from 'lucide-react';
import type {
  ClassificationLabel,
  ClassificationRulePackRecord,
  ColumnRule,
  ColumnTypeClass,
} from '../api/types';
import { ActionButton, Checkbox, OutlinedButton, Select, TextInput } from './FormControls';

const SENSITIVITY_LABELS: readonly ClassificationLabel[] = [
  'phi.direct',
  'phi.quasi',
  'pii',
  'secret',
  'confidential',
  'public',
  'free_text_possible_phi',
];

const COLUMN_TYPE_CLASSES: readonly ColumnTypeClass[] = [
  'string',
  'date_or_timestamp',
  'integer',
  'binary',
  'uuid',
  'any',
];

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

interface RuleDraft {
  key: string;
  id: string;
  description: string;
  label: ClassificationLabel;
  name_pattern: string;
  preferred_types: ColumnTypeClass[];
  required_types: ColumnTypeClass[];
  base_score: string;
  type_match_bonus: string;
}

export interface RulePackFormSubmission {
  name: string;
  version: string;
  description: string;
  enabled: boolean;
  rules: ColumnRule[];
}

export interface RulePackEditorDrawerProps {
  open: boolean;
  mode: 'create' | 'edit';
  initialPack: ClassificationRulePackRecord | null;
  saving: boolean;
  serverError: string | null;
  onClose: () => void;
  onSubmit: (payload: RulePackFormSubmission) => void;
}

let draftKeySeq = 1;
function nextDraftKey(): string {
  draftKeySeq += 1;
  return `rule-draft-${draftKeySeq}`;
}

function emptyRuleDraft(): RuleDraft {
  return {
    key: nextDraftKey(),
    id: '',
    description: '',
    label: 'phi.direct',
    name_pattern: '',
    preferred_types: ['string'],
    required_types: [],
    base_score: '0.88',
    type_match_bonus: '0.05',
  };
}

function ruleToDraft(rule: ColumnRule): RuleDraft {
  return {
    key: nextDraftKey(),
    id: rule.id,
    description: rule.description,
    label: rule.label,
    name_pattern: rule.name_pattern,
    preferred_types: [...(rule.preferred_types ?? [])],
    required_types: [...(rule.required_types ?? [])],
    base_score: String(rule.base_score),
    type_match_bonus: String(rule.type_match_bonus ?? 0),
  };
}

export function RulePackEditorDrawer({
  open,
  mode,
  initialPack,
  saving,
  serverError,
  onClose,
  onSubmit,
}: RulePackEditorDrawerProps) {
  if (!open) return null;

  const instanceKey = `${mode}:${initialPack?.id ?? 'new'}:${initialPack?.updated_at ?? ''}`;
  return (
    <RulePackEditorDrawerContent
      key={instanceKey}
      mode={mode}
      initialPack={initialPack}
      saving={saving}
      serverError={serverError}
      onClose={onClose}
      onSubmit={onSubmit}
    />
  );
}

function RulePackEditorDrawerContent({
  mode,
  initialPack,
  saving,
  serverError,
  onClose,
  onSubmit,
}: Omit<RulePackEditorDrawerProps, 'open'>) {
  const titleId = useId();
  const baseId = useId();
  const drawerRef = useRef<HTMLDivElement | null>(null);
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const savingRef = useRef(saving);
  const onCloseRef = useRef(onClose);

  const [name, setName] = useState(initialPack?.name ?? '');
  const [version, setVersion] = useState(initialPack?.version ?? '1.0.0');
  const [description, setDescription] = useState(initialPack?.description ?? '');
  const [enabled, setEnabled] = useState(initialPack?.enabled ?? true);
  const [rules, setRules] = useState<RuleDraft[]>(() =>
    initialPack && initialPack.rules.length > 0
      ? initialPack.rules.map(ruleToDraft)
      : [emptyRuleDraft()],
  );
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    savingRef.current = saving;
    onCloseRef.current = onClose;
  }, [saving, onClose]);

  useEffect(() => {
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    nameInputRef.current?.focus();

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !savingRef.current) {
        event.preventDefault();
        onCloseRef.current();
        return;
      }

      if (event.key === 'Tab') {
        const dialog = drawerRef.current;
        if (!dialog) return;
        const focusable = Array.from(
          dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
        ).filter(
          (el) => !el.hasAttribute('disabled') && el.getAttribute('aria-disabled') !== 'true',
        );

        if (focusable.length === 0) {
          event.preventDefault();
          dialog.focus();
          return;
        }

        const first = focusable[0]!;
        const last = focusable[focusable.length - 1]!;
        const active = document.activeElement;

        if (event.shiftKey) {
          if (active === first || !dialog.contains(active)) {
            event.preventDefault();
            last.focus();
          }
        } else if (active === last || !dialog.contains(active)) {
          event.preventDefault();
          first.focus();
        }
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      const prev = previousFocusRef.current;
      if (prev && prev.isConnected) {
        prev.focus();
      }
      previousFocusRef.current = null;
    };
  }, []);

  const updateRule = (key: string, patch: Partial<RuleDraft>) => {
    setLocalError(null);
    setRules((prev) => prev.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  };

  const toggleRuleType = (
    key: string,
    field: 'preferred_types' | 'required_types',
    typeClass: ColumnTypeClass,
  ) => {
    setLocalError(null);
    setRules((prev) =>
      prev.map((r) => {
        if (r.key !== key) return r;
        const current = r[field];
        const next = current.includes(typeClass)
          ? current.filter((t) => t !== typeClass)
          : [...current, typeClass];
        return { ...r, [field]: next };
      }),
    );
  };

  const handleAddRule = () => {
    setLocalError(null);
    setRules((prev) => [...prev, emptyRuleDraft()]);
  };

  const handleRemoveRule = (key: string) => {
    setLocalError(null);
    setRules((prev) => (prev.length > 1 ? prev.filter((r) => r.key !== key) : prev));
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName) {
      setLocalError('Pack name is required.');
      return;
    }
    const trimmedVersion = version.trim() || '1.0.0';
    if (rules.length === 0) {
      setLocalError('Add at least one classification rule.');
      return;
    }

    const parsedRules: ColumnRule[] = [];
    for (let i = 0; i < rules.length; i += 1) {
      const draft = rules[i]!;
      const ruleId = draft.id.trim();
      if (!ruleId) {
        setLocalError(`Rule #${i + 1} requires a rule ID.`);
        return;
      }
      const pattern = draft.name_pattern.trim();
      if (!pattern) {
        setLocalError(`Rule \`${ruleId}\` requires a column name regex pattern.`);
        return;
      }
      const baseScore = Number(draft.base_score);
      if (!Number.isFinite(baseScore) || baseScore < 0 || baseScore > 1) {
        setLocalError(`Rule \`${ruleId}\`: base score must be between 0.0 and 1.0.`);
        return;
      }
      const typeMatchBonus = Number(draft.type_match_bonus);
      if (!Number.isFinite(typeMatchBonus) || typeMatchBonus < 0 || typeMatchBonus > 0.5) {
        setLocalError(`Rule \`${ruleId}\`: type match bonus must be between 0.0 and 0.5.`);
        return;
      }
      parsedRules.push({
        id: ruleId,
        description: draft.description.trim(),
        label: draft.label,
        name_pattern: pattern,
        preferred_types: draft.preferred_types,
        required_types: draft.required_types,
        base_score: baseScore,
        type_match_bonus: typeMatchBonus,
      });
    }

    setLocalError(null);
    onSubmit({
      name: trimmedName,
      version: trimmedVersion,
      description: description.trim(),
      enabled,
      rules: parsedRules,
    });
  };

  const displayError = localError ?? serverError;

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-slate-900/40"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !saving) {
          onClose();
        }
      }}
    >
      <div
        ref={drawerRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="flex h-full w-full max-w-[460px] flex-col border-l border-outline bg-white shadow-2xl focus:outline-none"
      >
        <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-6 py-4">
          <div className="min-w-0">
            <h2 id={titleId} className="text-base font-bold text-slate-900">
              {mode === 'create' ? 'Add Rule Pack' : 'Edit Rule Pack'}
            </h2>
            <p className="mt-0.5 text-xs text-slate-600">
              {mode === 'create'
                ? 'Define custom column-name regex rules dispatched to discovery workers.'
                : `Editing ${initialPack?.name ?? 'rule pack'} (compiled & validated on save).`}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            aria-label="Close rule pack editor"
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 hover:text-slate-800 disabled:opacity-50"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col">
          <div className="flex-1 space-y-5 overflow-y-auto px-6 py-5">
            <div className="space-y-3.5">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div className="sm:col-span-2">
                  <label
                    htmlFor={`${baseId}-name`}
                    className="block text-xs font-semibold text-slate-700"
                  >
                    Pack Name
                  </label>
                  <TextInput
                    ref={nameInputRef}
                    id={`${baseId}-name`}
                    type="text"
                    value={name}
                    onChange={(e) => {
                      setLocalError(null);
                      setName(e.target.value);
                    }}
                    placeholder="clinical-custom-ids"
                    className="mt-1 w-full rounded-lg px-3 py-2 text-sm"
                    disabled={saving}
                    required
                  />
                </div>
                <div>
                  <label
                    htmlFor={`${baseId}-version`}
                    className="block text-xs font-semibold text-slate-700"
                  >
                    Version
                  </label>
                  <TextInput
                    id={`${baseId}-version`}
                    type="text"
                    value={version}
                    onChange={(e) => {
                      setLocalError(null);
                      setVersion(e.target.value);
                    }}
                    placeholder="1.0.0"
                    className="mt-1 w-full rounded-lg px-3 py-2 font-mono text-xs"
                    disabled={saving}
                  />
                </div>
              </div>

              <div>
                <label
                  htmlFor={`${baseId}-description`}
                  className="block text-xs font-semibold text-slate-700"
                >
                  Description
                </label>
                <TextInput
                  id={`${baseId}-description`}
                  type="text"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="Internal hospital MRN and regional payer identifiers"
                  className="mt-1 w-full rounded-lg px-3 py-2 text-sm"
                  disabled={saving}
                />
              </div>

              <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-700">
                <Checkbox
                  checked={enabled}
                  onChange={(e) => setEnabled(e.target.checked)}
                  disabled={saving}
                />
                <span>Enabled for discovery workers</span>
              </label>
            </div>

            <div className="border-t border-slate-200 pt-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h3 className="text-xs font-bold uppercase tracking-wider text-slate-600">
                    Column Rules ({rules.length})
                  </h3>
                  <p className="text-xs text-slate-500">
                    Server compiles patterns with a 64 KiB NFA/DFA limit.
                  </p>
                </div>
                <OutlinedButton
                  type="button"
                  onClick={handleAddRule}
                  disabled={saving}
                  className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold"
                >
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  Add Rule
                </OutlinedButton>
              </div>

              <div className="space-y-4">
                {rules.map((rule, index) => {
                  const rulePrefix = `${baseId}-rule-${index}`;
                  return (
                    <fieldset
                      key={rule.key}
                      className="rounded-xl border border-slate-200 bg-slate-50/70 p-4 space-y-3"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <legend className="text-xs font-semibold text-slate-800">
                          Rule #{index + 1}
                        </legend>
                        {rules.length > 1 && (
                          <button
                            type="button"
                            onClick={() => handleRemoveRule(rule.key)}
                            disabled={saving}
                            aria-label={`Remove rule ${index + 1}`}
                            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-rose-700 hover:bg-rose-50 disabled:opacity-50"
                          >
                            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                            Remove
                          </button>
                        )}
                      </div>

                      <div>
                        <label
                          htmlFor={`${rulePrefix}-id`}
                          className="block text-xs font-semibold text-slate-700"
                        >
                          Rule ID
                        </label>
                        <TextInput
                          id={`${rulePrefix}-id`}
                          type="text"
                          value={rule.id}
                          onChange={(e) => updateRule(rule.key, { id: e.target.value })}
                          placeholder="custom.member_mrn_ext"
                          className="mt-1 w-full rounded-lg px-3 py-2 font-mono text-xs"
                          disabled={saving}
                          required
                        />
                      </div>

                      <div>
                        <label
                          htmlFor={`${rulePrefix}-pattern`}
                          className="block text-xs font-semibold text-slate-700"
                        >
                          Regex Pattern
                        </label>
                        <TextInput
                          id={`${rulePrefix}-pattern`}
                          type="text"
                          value={rule.name_pattern}
                          onChange={(e) => updateRule(rule.key, { name_pattern: e.target.value })}
                          placeholder="(?:^|_)(?:member_mrn_ext|clinic_chart_id)(?:$|_)"
                          className="mt-1 w-full rounded-lg px-3 py-2 font-mono text-xs"
                          disabled={saving}
                          required
                        />
                      </div>

                      <div>
                        <label
                          htmlFor={`${rulePrefix}-label`}
                          className="block text-xs font-semibold text-slate-700"
                        >
                          Sensitivity Label
                        </label>
                        <Select
                          id={`${rulePrefix}-label`}
                          value={rule.label}
                          onChange={(e) =>
                            updateRule(rule.key, {
                              label: e.target.value as ClassificationLabel,
                            })
                          }
                          className="mt-1 w-full rounded-lg px-3 py-2 text-sm"
                          disabled={saving}
                        >
                          {SENSITIVITY_LABELS.map((label) => (
                            <option key={label} value={label}>
                              {label}
                            </option>
                          ))}
                        </Select>
                      </div>

                      <div className="grid grid-cols-2 gap-3">
                        <div>
                          <label
                            htmlFor={`${rulePrefix}-base-score`}
                            className="block text-xs font-semibold text-slate-700"
                          >
                            Base Score (0–1)
                          </label>
                          <TextInput
                            id={`${rulePrefix}-base-score`}
                            type="number"
                            min="0"
                            max="1"
                            step="0.01"
                            value={rule.base_score}
                            onChange={(e) => updateRule(rule.key, { base_score: e.target.value })}
                            className="mt-1 w-full rounded-lg px-3 py-2 font-mono text-xs"
                            disabled={saving}
                            required
                          />
                        </div>
                        <div>
                          <label
                            htmlFor={`${rulePrefix}-bonus`}
                            className="block text-xs font-semibold text-slate-700"
                          >
                            Type Match Bonus (0–0.5)
                          </label>
                          <TextInput
                            id={`${rulePrefix}-bonus`}
                            type="number"
                            min="0"
                            max="0.5"
                            step="0.01"
                            value={rule.type_match_bonus}
                            onChange={(e) =>
                              updateRule(rule.key, { type_match_bonus: e.target.value })
                            }
                            className="mt-1 w-full rounded-lg px-3 py-2 font-mono text-xs"
                            disabled={saving}
                            required
                          />
                        </div>
                      </div>

                      <div>
                        <span className="block text-xs font-semibold text-slate-700">
                          Preferred Column Types
                        </span>
                        <div className="mt-1.5 flex flex-wrap gap-1.5">
                          {COLUMN_TYPE_CLASSES.map((tc) => {
                            const active = rule.preferred_types.includes(tc);
                            return (
                              <button
                                key={tc}
                                type="button"
                                aria-pressed={active}
                                disabled={saving}
                                onClick={() => toggleRuleType(rule.key, 'preferred_types', tc)}
                                className={`rounded-full px-2.5 py-1 text-xs font-medium transition-colors ${
                                  active
                                    ? 'bg-indigo-600 text-white'
                                    : 'border border-outline bg-white text-slate-700 hover:bg-slate-100'
                                }`}
                              >
                                {tc}
                              </button>
                            );
                          })}
                        </div>
                      </div>

                      <div>
                        <span className="block text-xs font-semibold text-slate-700">
                          Required Column Types (optional)
                        </span>
                        <div className="mt-1.5 flex flex-wrap gap-1.5">
                          {COLUMN_TYPE_CLASSES.map((tc) => {
                            const active = rule.required_types.includes(tc);
                            return (
                              <button
                                key={tc}
                                type="button"
                                aria-pressed={active}
                                disabled={saving}
                                onClick={() => toggleRuleType(rule.key, 'required_types', tc)}
                                className={`rounded-full px-2.5 py-1 text-xs font-medium transition-colors ${
                                  active
                                    ? 'bg-slate-900 text-white'
                                    : 'border border-outline bg-white text-slate-700 hover:bg-slate-100'
                                }`}
                              >
                                {tc}
                              </button>
                            );
                          })}
                        </div>
                      </div>

                      <div>
                        <label
                          htmlFor={`${rulePrefix}-desc`}
                          className="block text-xs font-semibold text-slate-700"
                        >
                          Rule Description
                        </label>
                        <TextInput
                          id={`${rulePrefix}-desc`}
                          type="text"
                          value={rule.description}
                          onChange={(e) => updateRule(rule.key, { description: e.target.value })}
                          placeholder="External member medical record number"
                          className="mt-1 w-full rounded-lg px-3 py-2 text-sm"
                          disabled={saving}
                        />
                      </div>
                    </fieldset>
                  );
                })}
              </div>
            </div>
          </div>

          <div className="border-t border-slate-200 bg-slate-50/70 px-6 py-4 space-y-3">
            {displayError && (
              <div
                role="alert"
                className="rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-medium text-rose-800"
              >
                {displayError}
              </div>
            )}
            <div className="flex items-center justify-end gap-2">
              <OutlinedButton
                type="button"
                onClick={onClose}
                disabled={saving}
                className="rounded-lg px-4 py-2 text-sm font-semibold"
              >
                Cancel
              </OutlinedButton>
              <ActionButton
                type="submit"
                tone="primary"
                pending={saving}
                pendingLabel="Saving…"
                className="rounded-lg px-4 py-2 text-sm font-semibold shadow-xs"
              >
                {mode === 'create' ? 'Create Rule Pack' : 'Save Rule Pack'}
              </ActionButton>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
