import { useCallback, useEffect, useId, useRef, useState, type RefObject } from 'react';
import { Info, Lock, TriangleExclamationPoint } from 'lucide-react';
import { useDismissFocusRestore, useListRemovalFocus } from '../../lib/useDismissFocusRestore';
import type {
  Permission,
  PermissionEffect,
  PermissionInfo,
  PermissionOverride,
  RoleRecord,
} from '../../api/types';
import {
  ActionButton,
  Checkbox,
  FieldError,
  FormErrorSummary,
  OutlinedButton,
  Select,
  TextInput,
} from '../../components/FormControls';
import { useLiveAnnounce } from '../../context/LiveAnnouncerContext';

export type FeedbackMessage = { kind: 'ok' | 'err'; text: string };

export const HIGH_RISK_PERMISSIONS = new Set<Permission>([
  'samples:unmask',
  'policies:approve',
  'keys:manage',
  'users:manage',
  'roles:manage',
]);

export const PLATFORM_ONLY_PERMISSIONS = new Set<Permission>(['worker:execute']);

export const DELEGABLE_APPROVER_PERMISSIONS = new Set<Permission>([
  'samples:unmask',
  'policies:approve',
]);

export function hasFullAdminPermissions(perms: readonly Permission[]): boolean {
  return perms.includes('users:manage') && perms.includes('roles:manage');
}

function canGrantPermission(
  callerPermissions: readonly Permission[],
  perm: Permission,
  isSelf: boolean,
): boolean {
  if (PLATFORM_ONLY_PERMISSIONS.has(perm)) return false;
  if (callerPermissions.includes(perm)) return true;
  return (
    !isSelf &&
    hasFullAdminPermissions(callerPermissions) &&
    DELEGABLE_APPROVER_PERMISSIONS.has(perm)
  );
}

export function canApplyOverrideDraft(
  callerPermissions: readonly Permission[],
  permission: Permission,
  effect: PermissionEffect,
  isSelf: boolean,
): boolean {
  if (PLATFORM_ONLY_PERMISSIONS.has(permission)) return false;
  return effect === 'deny' || canGrantPermission(callerPermissions, permission, isSelf);
}

export interface PermissionOverrideDraftController {
  permission: Permission;
  effect: PermissionEffect;
  reason: string;
  hasPendingDraft: boolean;
  setPermission: (permission: Permission) => void;
  setEffect: (effect: PermissionEffect) => void;
  setReason: (reason: string) => void;
  markApplied: () => void;
  clearDraft: () => void;
  buildOverride: () => PermissionOverride;
}

export function usePermissionOverrideDraft(
  defaultEffect: PermissionEffect,
): PermissionOverrideDraftController {
  const [permission, setPermissionState] = useState<Permission>('audit:read');
  const [effect, setEffectState] = useState<PermissionEffect>(defaultEffect);
  const [reason, setReasonState] = useState('');
  const [selectorTouched, setSelectorTouched] = useState(false);

  const setPermission = useCallback((next: Permission) => {
    setPermissionState(next);
    setSelectorTouched(true);
  }, []);

  const setEffect = useCallback((next: PermissionEffect) => {
    setEffectState(next);
    setSelectorTouched(true);
  }, []);

  const setReason = useCallback((next: string) => {
    setReasonState(next);
  }, []);

  const markApplied = useCallback(() => {
    setReasonState('');
    setSelectorTouched(false);
  }, []);

  const clearDraft = useCallback(() => {
    setPermissionState('audit:read');
    setEffectState(defaultEffect);
    setReasonState('');
    setSelectorTouched(false);
  }, [defaultEffect]);

  const buildOverride = useCallback(
    (): PermissionOverride => ({
      permission,
      effect,
      reason: reason.trim(),
    }),
    [permission, effect, reason],
  );

  const hasPendingDraft = selectorTouched || reason.trim().length > 0;

  return {
    permission,
    effect,
    reason,
    hasPendingDraft,
    setPermission,
    setEffect,
    setReason,
    markApplied,
    clearDraft,
    buildOverride,
  };
}

export function missingGrantablePermissions(
  callerPermissions: readonly Permission[],
  targetPermissions: readonly Permission[],
  isSelf: boolean,
): Permission[] {
  return targetPermissions.filter((p) => !canGrantPermission(callerPermissions, p, isSelf));
}

export function isDelegatedApproverRole(
  role: RoleRecord,
  callerPermissions: readonly Permission[],
  isSelf: boolean,
): boolean {
  if (isSelf || !hasFullAdminPermissions(callerPermissions)) return false;
  const usesDelegation = role.permissions.some(
    (p) => !callerPermissions.includes(p) && DELEGABLE_APPROVER_PERMISSIONS.has(p),
  );
  if (!usesDelegation) return false;
  return missingGrantablePermissions(callerPermissions, role.permissions, false).length === 0;
}

export function groupPermissions(infos: readonly PermissionInfo[]): [string, PermissionInfo[]][] {
  const groups = new Map<string, PermissionInfo[]>();
  for (const info of infos) {
    const existing = groups.get(info.category);
    if (existing) existing.push(info);
    else groups.set(info.category, [info]);
  }
  return [...groups.entries()];
}

export function computeLocalEffectivePermissions(
  selectedRoleNames: readonly string[],
  overrides: readonly PermissionOverride[],
  roles: readonly RoleRecord[],
): Map<Permission, 'role' | 'grant' | 'deny'> {
  const result = new Map<Permission, 'role' | 'grant' | 'deny'>();
  for (const roleName of selectedRoleNames) {
    const role = roles.find((r) => r.name === roleName);
    if (role) {
      for (const perm of role.permissions) result.set(perm, 'role');
    }
  }
  for (const ov of overrides) {
    if (ov.effect === 'grant') result.set(ov.permission, 'grant');
  }
  for (const ov of overrides) {
    if (ov.effect === 'deny') result.set(ov.permission, 'deny');
  }
  return result;
}

export interface PermissionOverridesEditorProps {
  overrides: readonly PermissionOverride[];
  permissions: readonly PermissionInfo[];
  callerPermissions: readonly Permission[];
  isSelf?: boolean;
  disabled?: boolean;
  defaultEffect: PermissionEffect;
  draft?: PermissionOverrideDraftController;
  onChange: (next: PermissionOverride[]) => void;
  onDraftApplied?: () => void;
  heading: string;
  permissionAriaLabel: string;
  effectAriaLabel: string;
  reasonAriaLabel: string;
  reasonPlaceholder: string;
  actionLabel: string;
  removeAriaLabel: (permission: Permission) => string;
}

export function PermissionOverridesEditor({
  overrides,
  permissions,
  callerPermissions,
  isSelf = false,
  disabled = false,
  defaultEffect,
  draft,
  onChange,
  onDraftApplied,
  heading,
  permissionAriaLabel,
  effectAriaLabel,
  reasonAriaLabel,
  reasonPlaceholder,
  actionLabel,
  removeAriaLabel,
}: PermissionOverridesEditorProps) {
  const localDraft = usePermissionOverrideDraft(defaultEffect);
  const activeDraft = draft ?? localDraft;
  const permissionSelectRef = useRef<HTMLSelectElement | null>(null);
  const { armRemovalFocus, getItemRef } = useListRemovalFocus({
    itemCount: overrides.length,
    fallbackRef: permissionSelectRef,
  });

  const assignablePermissions = permissions.filter(
    (p) => !PLATFORM_ONLY_PERMISSIONS.has(p.permission),
  );

  const canApplyOverride =
    !disabled &&
    canApplyOverrideDraft(callerPermissions, activeDraft.permission, activeDraft.effect, isSelf);

  const upsertOverride = () => {
    if (!canApplyOverride) return;
    onChange([
      ...overrides.filter((ov) => ov.permission !== activeDraft.permission),
      activeDraft.buildOverride(),
    ]);
    activeDraft.markApplied();
    onDraftApplied?.();
  };

  const removeOverride = (permission: Permission, idx: number) => {
    if (disabled) return;
    armRemovalFocus(idx);
    onChange(overrides.filter((item) => item.permission !== permission));
  };

  return (
    <div
      className={`rounded-xl border border-slate-200 bg-slate-50 p-3 space-y-2.5 ${
        disabled ? 'opacity-80' : ''
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="text-xs font-semibold text-slate-700">{heading}</div>
        {disabled && <span className="text-[11px] font-medium text-slate-600">Locked</span>}
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-12 gap-2">
        <Select
          ref={permissionSelectRef}
          aria-label={permissionAriaLabel}
          disabled={disabled}
          value={activeDraft.permission}
          onChange={(e) => activeDraft.setPermission(e.target.value as Permission)}
          className="sm:col-span-4 rounded-lg px-2.5 py-1.5 text-xs disabled:cursor-not-allowed"
        >
          {assignablePermissions.map((p) => {
            const permDisabled =
              activeDraft.effect === 'grant' &&
              !canGrantPermission(callerPermissions, p.permission, isSelf);
            return (
              <option key={p.permission} value={p.permission} disabled={permDisabled}>
                {p.permission} — {p.label}
                {permDisabled ? (isSelf ? ' (self-escalation blocked)' : ' (unheld)') : ''}
              </option>
            );
          })}
        </Select>
        <Select
          aria-label={effectAriaLabel}
          disabled={disabled}
          value={activeDraft.effect}
          onChange={(e) => activeDraft.setEffect(e.target.value as PermissionEffect)}
          className="sm:col-span-2 rounded-lg px-2.5 py-1.5 text-xs disabled:cursor-not-allowed"
        >
          <option value="grant">Grant (+)</option>
          <option value="deny">Deny (−)</option>
        </Select>
        <TextInput
          type="text"
          aria-label={reasonAriaLabel}
          disabled={disabled}
          placeholder={reasonPlaceholder}
          value={activeDraft.reason}
          onChange={(e) => activeDraft.setReason(e.target.value)}
          className="sm:col-span-4 rounded-lg px-2.5 py-1.5 text-xs disabled:cursor-not-allowed"
        />
        <OutlinedButton
          tone="primary"
          disabled={!canApplyOverride}
          onClick={upsertOverride}
          className="sm:col-span-2 disabled:opacity-40"
        >
          {actionLabel}
        </OutlinedButton>
      </div>
      {overrides.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {overrides.map((ov, idx) => (
            <span
              key={ov.permission}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-2 py-0.5 text-xs font-mono ${
                ov.effect === 'grant'
                  ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
                  : 'border-rose-200 bg-rose-50 text-rose-900'
              }`}
            >
              {ov.effect === 'grant' ? '+' : '−'}
              {ov.permission}
              <button
                ref={getItemRef(idx)}
                type="button"
                disabled={disabled}
                aria-label={removeAriaLabel(ov.permission)}
                onClick={() => removeOverride(ov.permission, idx)}
                className="ml-1 font-sans font-bold hover:opacity-75 disabled:cursor-not-allowed disabled:opacity-40"
              >
                ×
              </button>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

export interface PendingOverridePromptProps {
  draft: PermissionOverrideDraftController;
  canApply: boolean;
  pending: boolean;
  onApplyAndSave: () => void;
  onClearDraft: () => void;
  /** Optional element to focus when the prompt unmounts after applying or clearing the draft; falls back to `#main-content`. */
  restoreFocusTo?: RefObject<HTMLElement | null>;
}

export function PendingOverridePrompt({
  draft,
  canApply,
  pending,
  onApplyAndSave,
  onClearDraft,
  restoreFocusTo,
}: PendingOverridePromptProps) {
  const armFocusRestore = useDismissFocusRestore({
    restoreOnUnmount: true,
    returnFocusRef: restoreFocusTo,
  });

  const handleApplyAndSave = () => {
    armFocusRestore();
    onApplyAndSave();
  };

  const handleClearDraft = () => {
    armFocusRestore();
    onClearDraft();
  };

  const symbol = draft.effect === 'grant' ? '+' : '−';
  const trimmedReason = draft.reason.trim();
  return (
    <div
      role="alert"
      className="rounded-xl border border-amber-300 bg-amber-50 p-3 space-y-2.5 text-xs text-amber-950"
    >
      <div className="flex items-start gap-2">
        <TriangleExclamationPoint
          className="h-4 w-4 text-amber-700 shrink-0 mt-0.5"
          aria-hidden="true"
        />
        <div className="space-y-0.5">
          <div className="font-semibold">Uncommitted permission override</div>
          <p>
            You filled in{' '}
            <code className="font-mono font-semibold">
              {symbol}
              {draft.permission}
            </code>
            {trimmedReason ? ` (“${trimmedReason}”)` : ''} without applying it. Apply this override
            and save, or clear the draft before continuing.
          </p>
          {!canApply && (
            <p className="text-amber-900">
              This grant override cannot be applied because you do not hold or cannot delegate{' '}
              <code className="font-mono">{draft.permission}</code>. Clear the draft or switch it to
              Deny.
            </p>
          )}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 pl-6">
        <ActionButton
          type="button"
          tone="primary"
          pending={pending}
          disabled={!canApply}
          preserveFocusWhenPending
          onClick={handleApplyAndSave}
          size="sm"
        >
          Apply &amp; save
        </ActionButton>
        <OutlinedButton disabled={pending} onClick={handleClearDraft} size="sm">
          Clear draft
        </OutlinedButton>
      </div>
    </div>
  );
}

export interface HighRiskConfirmationBannerProps {
  permissions: readonly Permission[];
  headingPrefix: string;
  confirmationLabel: string;
  note?: string;
  confirmed: boolean;
  onConfirmedChange: (confirmed: boolean) => void;
  disabled?: boolean;
  checkboxId?: string;
  error?: string | null;
}

export function HighRiskConfirmationBanner({
  permissions,
  headingPrefix,
  confirmationLabel,
  note,
  confirmed,
  onConfirmedChange,
  disabled = false,
  checkboxId,
  error,
}: HighRiskConfirmationBannerProps) {
  const autoId = useId();
  if (permissions.length === 0) return null;
  const inputId = checkboxId ?? `${autoId}-confirm`;
  const errorId = `${inputId}-error`;
  return (
    <div
      className={`rounded-xl border p-3 space-y-2 text-xs text-amber-950 ${
        error
          ? 'border-rose-600 ring-2 ring-rose-600/20 bg-amber-50'
          : 'border-amber-300 bg-amber-50'
      }`}
    >
      <div className="flex items-center gap-2 font-semibold">
        <TriangleExclamationPoint className="h-4 w-4 text-amber-700 shrink-0" aria-hidden="true" />
        {headingPrefix}: {permissions.join(', ')}
      </div>
      <label
        htmlFor={inputId}
        className={`flex items-center gap-2 ${
          disabled ? 'cursor-not-allowed opacity-70' : 'cursor-pointer'
        }`}
      >
        <Checkbox
          id={inputId}
          checked={confirmed}
          disabled={disabled}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
          onChange={(e) => onConfirmedChange(e.target.checked)}
        />
        <span>{confirmationLabel}</span>
      </label>
      {note && <p className="pl-6 text-[11px] text-amber-900">{note}</p>}
      <FieldError id={errorId} error={error} />
    </div>
  );
}

export function InlineErrorAlert({ error }: { error: string | null }) {
  return <FormErrorSummary error={error} />;
}

export interface PermissionMatrixGridProps {
  grouped: readonly [string, PermissionInfo[]][];
  selected: readonly Permission[];
  lockedPermissions: readonly Permission[];
  onToggle: (perm: Permission) => void;
  error?: string | null;
  gridRef?: RefObject<HTMLDivElement | null>;
}

export function PermissionMatrixGrid({
  grouped,
  selected,
  lockedPermissions,
  onToggle,
  error,
  gridRef,
}: PermissionMatrixGridProps) {
  const baseId = useId();
  const resolvedErrorId = `${baseId}-error`;
  return (
    <div className="space-y-1.5">
      <div
        ref={gridRef}
        role="group"
        aria-label="Permission matrix"
        aria-describedby={error ? resolvedErrorId : undefined}
        className={`grid grid-cols-1 md:grid-cols-2 gap-3 rounded-xl ${
          error ? 'p-1.5 ring-2 ring-rose-600/30 border border-rose-600' : ''
        }`}
      >
        {grouped.map(([category, items]) => (
          <fieldset
            key={category}
            className="rounded-xl border border-slate-200 bg-slate-50/60 p-3 space-y-2"
          >
            <legend className="px-1 text-xs font-semibold text-slate-700">{category}</legend>
            {items.map((item) => {
              const checked = selected.includes(item.permission);
              const locked = lockedPermissions.includes(item.permission);
              const inputId = `${baseId}-${item.permission}`;
              return (
                <div
                  key={item.permission}
                  className={`flex items-start gap-2.5 rounded-lg p-1.5 text-xs ${
                    locked ? 'border border-slate-200 bg-slate-100/70' : 'hover:bg-white'
                  }`}
                >
                  <Checkbox
                    id={inputId}
                    checked={checked}
                    disabled={locked}
                    aria-invalid={error ? true : undefined}
                    onChange={() => onToggle(item.permission)}
                    className="mt-0.5 shrink-0"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <label
                        htmlFor={inputId}
                        className={`font-medium text-slate-900 ${
                          locked ? 'cursor-not-allowed' : 'cursor-pointer'
                        }`}
                      >
                        {item.label}
                      </label>
                      <code className="font-mono text-[11px] text-slate-500">
                        {item.permission}
                      </code>
                      {item.high_risk && (
                        <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-900">
                          High risk
                        </span>
                      )}
                      {locked && (
                        <span className="inline-flex items-center gap-1 rounded bg-slate-200 px-1.5 py-0.5 text-[10px] font-semibold text-slate-700">
                          <Lock className="h-2.5 w-2.5" aria-hidden="true" />
                          Required
                        </span>
                      )}
                    </div>
                    <p className="text-[11px] text-slate-500 mt-0.5">{item.description}</p>
                  </div>
                </div>
              );
            })}
          </fieldset>
        ))}
      </div>
      <FieldError id={resolvedErrorId} error={error} />
    </div>
  );
}

export function KpiCard({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-xl border border-slate-200 bg-white px-4 py-3">
      <div className="text-xs text-slate-500">{label}</div>
      <div className="mt-1 text-xl font-semibold text-slate-900">{value}</div>
    </div>
  );
}

export interface ConcurrentUpdateBannerProps {
  message: string;
  onReloadLatest: () => void;
  onKeepEdits: () => void;
  disabled?: boolean;
  testId?: string;
  /** Optional element to focus when the banner unmounts after resolving a conflict; falls back to `#main-content`. */
  restoreFocusTo?: RefObject<HTMLElement | null>;
}

export function ConcurrentUpdateBanner({
  message,
  onReloadLatest,
  onKeepEdits,
  disabled = false,
  testId,
  restoreFocusTo,
}: ConcurrentUpdateBannerProps) {
  const announce = useLiveAnnounce();
  const announcedRef = useRef<string | null>(null);
  const armFocusRestore = useDismissFocusRestore({
    restoreOnUnmount: true,
    returnFocusRef: restoreFocusTo,
  });

  useEffect(() => {
    const announcement = `Updated by another admin. ${message}`;
    if (announcedRef.current !== announcement) {
      announcedRef.current = announcement;
      announce(announcement);
    }
  }, [announce, message]);

  const handleReloadLatest = () => {
    armFocusRestore();
    onReloadLatest();
  };

  const handleKeepEdits = () => {
    armFocusRestore();
    onKeepEdits();
  };

  return (
    <div
      role="region"
      aria-label="Concurrent update notice"
      data-testid={testId}
      className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs text-amber-950"
    >
      <div className="flex items-start sm:items-center gap-2.5 min-w-0 flex-1">
        <Info className="h-4 w-4 text-amber-700 shrink-0 mt-0.5 sm:mt-0" aria-hidden="true" />
        <p className="leading-relaxed">
          <strong className="font-semibold">Updated by another admin</strong> — {message}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2 shrink-0">
        <button
          type="button"
          disabled={disabled}
          onClick={handleReloadLatest}
          className="inline-flex min-h-8 items-center rounded-full bg-amber-700 px-3.5 py-1 text-xs font-semibold text-white hover:bg-amber-800 transition-colors disabled:cursor-not-allowed disabled:opacity-50"
        >
          Reload latest
        </button>
        <OutlinedButton
          disabled={disabled}
          onClick={handleKeepEdits}
          size="sm"
          className="border-amber-400! bg-white! text-amber-950! hover:bg-amber-100!"
        >
          Keep my edits
        </OutlinedButton>
      </div>
    </div>
  );
}
