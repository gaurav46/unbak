import { useCallback, useId, useRef, type ChangeEvent, type Ref } from 'react';
import type { ColumnAction } from '../api/types';
import { restoreFocusOrFallback } from '../lib/useDismissFocusRestore';
import { Select } from './FormControls';

function cx(...classes: readonly (string | false | null | undefined)[]): string {
  return classes.filter(Boolean).join(' ');
}

function assignRef<T>(ref: Ref<T> | undefined, node: T | null): (() => void) | void {
  if (typeof ref === 'function') {
    return ref(node);
  }
  if (ref) {
    ref.current = node;
  }
}

interface LowerEnvGuardrailNoticeProps {
  /** Stable ID linked from the associated action `Select` via `aria-describedby`. */
  id?: string;
  /** Active error reason when the currently selected action is forbidden in `lower-env`. */
  forbiddenReason?: string | null;
  /** Informational hint listing actions blocked in `lower-env` (rendered without `role="alert"`). */
  blockedHint?: string | null;
  /** Truncates long text to a single line with a tooltip title (used in compact grid rows). */
  truncate?: boolean;
  /** Optional extra classes applied to the rendered paragraph. */
  className?: string;
}

/**
 * Shared inline guardrail error/hint notice for `lower-env` column action controls.
 *
 * Uses `role="alert"` exclusively for active forbidden-action errors (`forbiddenReason`) and a
 * plain non-alert paragraph for informational hints (`blockedHint`) so screen readers are not
 * interrupted unnecessarily (WCAG 2.2 SC 1.3.1, SC 3.3.1).
 */
export function LowerEnvGuardrailNotice({
  id,
  forbiddenReason,
  blockedHint,
  truncate = false,
  className,
}: LowerEnvGuardrailNoticeProps) {
  if (forbiddenReason) {
    return (
      <p
        id={id}
        role="alert"
        title={truncate ? forbiddenReason : undefined}
        className={cx(
          'text-[11px] font-medium text-rose-800',
          truncate && 'leading-tight truncate',
          className,
        )}
      >
        {forbiddenReason}
      </p>
    );
  }

  if (blockedHint) {
    return (
      <p
        id={id}
        title={truncate ? blockedHint : undefined}
        className={cx(
          'text-[11px] text-slate-600',
          truncate && 'leading-tight truncate',
          className,
        )}
      >
        {blockedHint}
      </p>
    );
  }

  return null;
}

interface ActionGuardrailLeadingOption {
  value: string;
  label: string;
}

interface ActionGuardrailFieldProps {
  /** Optional HTML `id` for the action `Select`. Generated automatically when `label` is provided. */
  id?: string;
  /** Optional visible `<label>` text rendered above the action `Select`. */
  label?: string;
  /** Accessible label for the action `Select` when no visible `label` is rendered. */
  ariaLabel?: string;
  /** Optional ref forwarded to the underlying `<select>` element. */
  selectRef?: Ref<HTMLSelectElement>;
  /** Current value of the action `Select`. */
  value: string;
  /** Ordered list of selectable `ColumnAction` options. */
  actions: readonly ColumnAction[];
  /** Optional leading option rendered before `actions` (e.g. `{ value: '__unchanged__', label: 'Keep action' }`). */
  leadingOption?: ActionGuardrailLeadingOption;
  /** Set of actions forbidden in the current environment/classification context. */
  forbiddenSet: ReadonlySet<ColumnAction>;
  /** Whether the currently selected action is forbidden. */
  isCurrentActionForbidden: boolean;
  /** Additional invalid state (e.g. form submission validation error). */
  invalid?: boolean;
  /** Disables the action `Select`. */
  disabled?: boolean;
  /** Optional native title attribute on the action `Select`. */
  title?: string;
  /** Called when the user selects a new value. */
  onChange: (nextValue: string) => void;
  /** Recommended safe replacement action offered as a one-click fix when the current action is forbidden. */
  safeReplacementAction?: ColumnAction;
  /** Whether to show the `Use <safeReplacementAction>` quick-fix button when forbidden. */
  showQuickFix?: boolean;
  /** Called when the user activates `Use <safeReplacementAction>`. */
  onApplySafeReplacement?: (safeAction: ColumnAction) => void;
  /** Active error reason when the current action is forbidden. */
  forbiddenReason?: string | null;
  /** Informational hint listing blocked actions in `lower-env`. */
  blockedHint?: string | null;
  /**
   * Optional explicit ID for the guardrail notice element. When `renderNotice` is `false`, pass
   * the same `useId()` value to `<LowerEnvGuardrailNotice id={...} />` rendered elsewhere.
   */
  noticeId?: string;
  /**
   * Whether to render `<LowerEnvGuardrailNotice>` inside this component. Set to `false` for
   * inline toolbars that render the notice full-width below the control row. Defaults to `true`.
   */
  renderNotice?: boolean;
  /** Additional ID(s) appended to `aria-describedby` alongside the guardrail notice ID. */
  extraDescribedBy?: string;
  /** Truncates the rendered guardrail notice to a single line with a `title` tooltip. */
  truncateNotice?: boolean;
  /** Class applied to the outer wrapper when `renderNotice` or `label` or quick-fix is used. */
  containerClassName?: string;
  /** Class applied to the row wrapping the action `Select` and optional quick-fix button. */
  controlRowClassName?: string;
  /** Class applied to the action `Select`. */
  selectClassName?: string;
  /** Class applied to the `Use <safeReplacementAction>` quick-fix button. */
  quickFixButtonClassName?: string;
}

/**
 * Shared action `Select` with lower-environment guardrail linkage and safe-replacement focus
 * restoration (WCAG 2.2 SC 1.3.1, SC 2.4.3, SC 3.3.1).
 *
 * Keeps no React state so it can be rendered directly inside virtualized grid rows.
 */
export function ActionGuardrailField({
  id,
  label,
  ariaLabel,
  selectRef,
  value,
  actions,
  leadingOption,
  forbiddenSet,
  isCurrentActionForbidden,
  invalid = false,
  disabled = false,
  title,
  onChange,
  safeReplacementAction,
  showQuickFix = false,
  onApplySafeReplacement,
  forbiddenReason,
  blockedHint,
  noticeId,
  renderNotice = true,
  extraDescribedBy,
  truncateNotice = false,
  containerClassName,
  controlRowClassName,
  selectClassName,
  quickFixButtonClassName,
}: ActionGuardrailFieldProps) {
  const generatedSelectId = useId();
  const generatedNoticeId = useId();
  const localSelectRef = useRef<HTMLSelectElement | null>(null);
  const assignSelectRef = useCallback(
    (node: HTMLSelectElement | null) => {
      localSelectRef.current = node;
      const cleanup = assignRef(selectRef, node);
      if (typeof cleanup === 'function') {
        return () => {
          localSelectRef.current = null;
          cleanup();
        };
      }
      return undefined;
    },
    [selectRef],
  );

  const effectiveSelectId = id ?? (label ? generatedSelectId : undefined);
  const effectiveNoticeId = noticeId ?? generatedNoticeId;
  const hasNotice = Boolean(forbiddenReason || blockedHint);
  const describedBy =
    [extraDescribedBy, hasNotice ? effectiveNoticeId : null].filter(Boolean).join(' ') || undefined;

  const handleSelectChange = (event: ChangeEvent<HTMLSelectElement>) => {
    onChange(event.target.value);
  };

  const canQuickFix = Boolean(
    isCurrentActionForbidden && showQuickFix && safeReplacementAction && onApplySafeReplacement,
  );

  const handleQuickFix = () => {
    if (!safeReplacementAction || !onApplySafeReplacement) return;
    onApplySafeReplacement(safeReplacementAction);
    restoreFocusOrFallback(localSelectRef);
  };

  const selectElement = (
    <Select
      ref={assignSelectRef}
      id={effectiveSelectId}
      aria-label={label ? undefined : ariaLabel}
      aria-invalid={isCurrentActionForbidden || invalid || undefined}
      aria-describedby={describedBy}
      disabled={disabled}
      title={title}
      value={value}
      onChange={handleSelectChange}
      className={cx(
        selectClassName,
        isCurrentActionForbidden &&
          'border-rose-500 text-rose-900 focus:border-rose-600 focus:ring-rose-500',
      )}
    >
      {leadingOption && <option value={leadingOption.value}>{leadingOption.label}</option>}
      {actions.map((action) => {
        const isOptionForbidden = forbiddenSet.has(action);
        return (
          <option key={action} value={action} disabled={isOptionForbidden}>
            {isOptionForbidden ? `${action} (Blocked in lower-env)` : action}
          </option>
        );
      })}
    </Select>
  );

  if (!label && !renderNotice && !canQuickFix) {
    return selectElement;
  }

  return (
    <div className={containerClassName}>
      {label && (
        <label htmlFor={effectiveSelectId} className="block text-xs font-medium text-slate-700">
          {label}
        </label>
      )}
      <div className={controlRowClassName}>
        {selectElement}
        {canQuickFix && safeReplacementAction && (
          <button
            type="button"
            onClick={handleQuickFix}
            className={cx(
              'shrink-0 rounded-md border border-indigo-600 bg-white font-medium text-indigo-700 hover:bg-indigo-50 whitespace-nowrap',
              quickFixButtonClassName,
            )}
          >
            Use {safeReplacementAction}
          </button>
        )}
      </div>
      {renderNotice && (
        <LowerEnvGuardrailNotice
          id={effectiveNoticeId}
          forbiddenReason={forbiddenReason}
          blockedHint={blockedHint}
          truncate={truncateNotice}
        />
      )}
    </div>
  );
}
