import type { ComponentPropsWithoutRef } from 'react';

function cx(...classes: readonly (string | false | null | undefined)[]): string {
  return classes.filter(Boolean).join(' ');
}

export type TextInputProps = ComponentPropsWithoutRef<'input'>;

/**
 * Shared text/search/password/number input using the Material 3 `--md-outline` border token
 * (`border-outline`) for WCAG 2.2 SC 1.4.11 (>= 3:1) non-text contrast in light and dark themes.
 */
export function TextInput({ className, ...props }: TextInputProps) {
  return (
    <input
      {...props}
      className={cx(
        'border border-outline bg-white text-on-surface disabled:bg-slate-100 disabled:text-slate-500',
        className,
      )}
    />
  );
}

export type SelectProps = ComponentPropsWithoutRef<'select'>;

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

export type TextAreaProps = ComponentPropsWithoutRef<'textarea'>;

/**
 * Shared native `<textarea>` using the Material 3 `--md-outline` border token (`border-outline`)
 * for WCAG 2.2 SC 1.4.11 (>= 3:1) non-text contrast in light and dark themes.
 */
export function TextArea({ className, ...props }: TextAreaProps) {
  return (
    <textarea
      {...props}
      className={cx(
        'border border-outline bg-white text-on-surface disabled:bg-slate-100 disabled:text-slate-500',
        className,
      )}
    />
  );
}

export type CheckboxProps = Omit<ComponentPropsWithoutRef<'input'>, 'type'>;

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

export type OutlinedButtonTone = 'neutral' | 'primary' | 'danger';

export interface OutlinedButtonProps extends ComponentPropsWithoutRef<'button'> {
  tone?: OutlinedButtonTone;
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
  className,
  ...props
}: OutlinedButtonProps) {
  return (
    <button
      {...props}
      type={type}
      className={cx(OUTLINED_BUTTON_TONES[tone], 'disabled:opacity-50', className)}
    />
  );
}
