import { useId, type ComponentPropsWithRef, type ReactNode } from 'react';
import { Loader2 } from 'lucide-react';

function cx(...classes: readonly (string | false | null | undefined)[]): string {
  return classes.filter(Boolean).join(' ');
}

export type TextInputProps = ComponentPropsWithRef<'input'>;

/**
 * Shared text/search/password/number input using the Material 3 `--md-outline` border token
 * (`border-outline`) for WCAG 2.2 SC 1.4.11 (>= 3:1) non-text contrast and `--md-placeholder`
 * (`placeholder:text-placeholder placeholder:opacity-100`) for SC 1.4.3 (>= 4.5:1) placeholder
 * contrast in light and dark themes.
 */
export function TextInput({ className, ...props }: TextInputProps) {
  return (
    <input
      {...props}
      className={cx(
        'border border-outline bg-white text-on-surface placeholder:text-placeholder placeholder:opacity-100 disabled:bg-slate-100 disabled:text-slate-500',
        className,
      )}
    />
  );
}

export type SelectProps = ComponentPropsWithRef<'select'>;

/**
 * Shared native `<select>` using the Material 3 `--md-outline` border token (`border-outline`)
 * for WCAG 2.2 SC 1.4.11 (>= 3:1) non-text contrast in light and dark themes.
 */
export function Select({ className, ...props }: SelectProps) {
  return (
    <select
      {...props}
      className={cx(
        'border border-outline bg-white text-on-surface disabled:bg-slate-100 disabled:text-slate-500',
        className,
      )}
    />
  );
}

export type TextAreaProps = ComponentPropsWithRef<'textarea'>;

/**
 * Shared native `<textarea>` using the Material 3 `--md-outline` border token (`border-outline`)
 * for WCAG 2.2 SC 1.4.11 (>= 3:1) non-text contrast and `--md-placeholder`
 * (`placeholder:text-placeholder placeholder:opacity-100`) for SC 1.4.3 (>= 4.5:1) placeholder
 * contrast in light and dark themes.
 */
export function TextArea({ className, ...props }: TextAreaProps) {
  return (
    <textarea
      {...props}
      className={cx(
        'border border-outline bg-white text-on-surface placeholder:text-placeholder placeholder:opacity-100 disabled:bg-slate-100 disabled:text-slate-500',
        className,
      )}
    />
  );
}

export type CheckboxProps = Omit<ComponentPropsWithRef<'input'>, 'type'>;

/**
 * Shared native checkbox that preserves `appearance: auto` and the global
 * `accent-color: var(--md-primary)` while applying the `--md-outline` border token.
 */
export function Checkbox({ className, ...props }: CheckboxProps) {
  return (
    <input
      {...props}
      type="checkbox"
      className={cx('h-4 w-4 rounded border border-outline accent-primary', className)}
    />
  );
}

type OutlinedButtonTone = 'neutral' | 'primary' | 'danger';

export interface OutlinedButtonProps extends ComponentPropsWithRef<'button'> {
  tone?: OutlinedButtonTone;
  /** Plain-language explanation surfaced via `title` and `aria-describedby` when disabled. */
  disabledReason?: string;
}

const OUTLINED_BUTTON_TONES: Record<OutlinedButtonTone, string> = {
  neutral: 'border border-outline bg-white text-slate-700 hover:bg-slate-50',
  primary: 'border border-primary bg-white text-indigo-700 hover:bg-indigo-50',
  danger: 'border border-rose-600 bg-white text-rose-700 hover:bg-rose-50',
};

/**
 * Shared outlined `<button>` with a >= 3:1 contrast border in light and dark themes.
 * Defaults to `type="button"` and preserves the global 2px `--md-primary` `:focus-visible` ring.
 */
export function OutlinedButton({
  tone = 'neutral',
  type = 'button',
  disabled,
  disabledReason,
  title,
  'aria-describedby': ariaDescribedBy,
  className,
  ...props
}: OutlinedButtonProps) {
  const reasonId = useId();
  const showReason = Boolean(disabled && disabledReason);
  const describedBy = showReason
    ? [ariaDescribedBy, reasonId].filter(Boolean).join(' ')
    : ariaDescribedBy;

  return (
    <>
      <button
        {...props}
        type={type}
        disabled={disabled}
        title={showReason ? (title ?? disabledReason) : title}
        aria-describedby={describedBy}
        className={cx(
          OUTLINED_BUTTON_TONES[tone],
          'disabled:cursor-not-allowed disabled:opacity-50',
          className,
        )}
      />
      {showReason && (
        <span id={reasonId} className="sr-only">
          {disabledReason}
        </span>
      )}
    </>
  );
}

type ActionButtonTone =
  | 'primary'
  | 'success'
  | 'danger'
  | 'outlined'
  | 'outlined-primary'
  | 'outlined-danger'
  | 'soft-success'
  | 'soft-danger';

export interface ActionButtonProps extends ComponentPropsWithRef<'button'> {
  /** Visual tone for the action button. Defaults to `'primary'`. */
  tone?: ActionButtonTone;
  /** True while the mutation or async action triggered by this button is in flight. */
  pending?: boolean;
  /** Replacement label shown alongside the spinner while `pending` is true. */
  pendingLabel?: string;
  /** Optional leading icon rendered when not pending. */
  icon?: ReactNode;
  /** Plain-language explanation surfaced via `title` and `aria-describedby` when disabled. */
  disabledReason?: string;
}

const ACTION_BUTTON_TONES: Record<ActionButtonTone, string> = {
  primary: 'bg-indigo-600 text-white hover:bg-indigo-700',
  success: 'bg-emerald-600 text-white hover:bg-emerald-700',
  danger: 'bg-rose-600 text-white hover:bg-rose-700',
  outlined: OUTLINED_BUTTON_TONES.neutral,
  'outlined-primary': OUTLINED_BUTTON_TONES.primary,
  'outlined-danger': OUTLINED_BUTTON_TONES.danger,
  'soft-success': 'border border-emerald-600 bg-emerald-50 text-emerald-800 hover:bg-emerald-100',
  'soft-danger': 'border border-rose-600 bg-rose-50 text-rose-800 hover:bg-rose-100',
};

/**
 * Shared mutation/action button with built-in pending spinner, `pendingLabel`, `aria-busy`,
 * consistent disabled opacity/cursor classes, and >= 3:1 contrast across solid and outlined tones.
 */
export function ActionButton({
  tone = 'primary',
  type = 'button',
  pending = false,
  pendingLabel,
  icon,
  disabled,
  disabledReason,
  title,
  'aria-describedby': ariaDescribedBy,
  children,
  className,
  ...props
}: ActionButtonProps) {
  const reasonId = useId();
  const showReason = Boolean(disabled && disabledReason);
  const describedBy = showReason
    ? [ariaDescribedBy, reasonId].filter(Boolean).join(' ')
    : ariaDescribedBy;

  return (
    <>
      <button
        {...props}
        type={type}
        disabled={Boolean(disabled || pending)}
        aria-busy={pending ? true : undefined}
        title={showReason ? (title ?? disabledReason) : title}
        aria-describedby={describedBy}
        className={cx(
          'inline-flex items-center justify-center gap-1.5 transition-colors disabled:cursor-not-allowed disabled:opacity-50',
          ACTION_BUTTON_TONES[tone],
          className,
        )}
      >
        {pending ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" aria-hidden="true" />
        ) : (
          icon
        )}
        <span>{pending && pendingLabel ? pendingLabel : children}</span>
      </button>
      {showReason && (
        <span id={reasonId} className="sr-only">
          {disabledReason}
        </span>
      )}
    </>
  );
}

export type SwitchSize = 'sm' | 'md';

export interface SwitchProps extends Omit<
  ComponentPropsWithRef<'button'>,
  'type' | 'role' | 'aria-checked' | 'children'
> {
  /** Current toggle state, reflected in `aria-checked` and track/thumb styling. */
  checked: boolean;
  /** Visual size preset: `'sm'` (`h-5 w-9`) or `'md'` (`h-6 w-11`). Defaults to `'md'`. */
  size?: SwitchSize;
  /** Plain-language explanation surfaced via `title` and `aria-describedby` when disabled. */
  disabledReason?: string;
}

const SWITCH_SIZES: Record<
  SwitchSize,
  { track: string; thumb: string; thumbChecked: string; thumbUnchecked: string }
> = {
  sm: {
    track: 'h-5 w-9',
    thumb: 'h-3 w-3',
    thumbChecked: 'translate-x-4.5',
    thumbUnchecked: 'translate-x-0.5',
  },
  md: {
    track: 'h-6 w-11',
    thumb: 'h-4 w-4',
    thumbChecked: 'translate-x-5.5',
    thumbUnchecked: 'translate-x-0.5',
  },
};

/**
 * Shared Material 3 toggle switch (`<button type="button" role="switch">`) with >= 3:1
 * non-text contrast for both track boundaries and thumb indicators in light and dark themes
 * (WCAG 2.2 SC 1.4.11, Technique G209). Preserves the global 2px `--md-primary` `:focus-visible` ring.
 */
export function Switch({
  checked,
  size = 'md',
  disabled,
  disabledReason,
  title,
  'aria-describedby': ariaDescribedBy,
  className,
  ...props
}: SwitchProps) {
  const reasonId = useId();
  const showReason = Boolean(disabled && disabledReason);
  const describedBy = showReason
    ? [ariaDescribedBy, reasonId].filter(Boolean).join(' ')
    : ariaDescribedBy;
  const sizeStyles = SWITCH_SIZES[size];

  return (
    <>
      <button
        {...props}
        type="button"
        role="switch"
        aria-checked={checked}
        disabled={disabled}
        title={showReason ? (title ?? disabledReason) : title}
        aria-describedby={describedBy}
        className={cx(
          'relative inline-flex shrink-0 cursor-pointer items-center rounded-full border-2 transition-colors disabled:cursor-not-allowed disabled:opacity-50',
          sizeStyles.track,
          checked ? 'border-primary bg-primary' : 'border-outline bg-surface-container-high',
          className,
        )}
      >
        <span
          aria-hidden="true"
          className={cx(
            'pointer-events-none inline-block transform rounded-full transition-transform',
            sizeStyles.thumb,
            checked
              ? cx('bg-on-primary', sizeStyles.thumbChecked)
              : cx('bg-outline', sizeStyles.thumbUnchecked),
          )}
        />
      </button>
      {showReason && (
        <span id={reasonId} className="sr-only">
          {disabledReason}
        </span>
      )}
    </>
  );
}
