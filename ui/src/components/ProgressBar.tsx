export type ProgressBarTone = 'primary' | 'success' | 'warning' | 'error';

export interface ProgressBarProps {
  /** Current progress value (clamped to [0, max]). */
  value: number;
  /** Maximum value (defaults to 100). */
  max?: number;
  /** Accessible name describing what the progress bar measures. */
  ariaLabel: string;
  /** High-contrast semantic fill tone against `bg-surface-container`. */
  tone?: ProgressBarTone;
  /** Optional extra classes on the outer progress track. */
  className?: string;
}

const FILL_CLASSES: Record<ProgressBarTone, string> = {
  primary: 'bg-indigo-600',
  success: 'bg-emerald-600',
  warning: 'bg-amber-500',
  error: 'bg-rose-600',
};

/**
 * Shared accessible progress bar with a `bg-surface-container` track, a 1px `border-outline`
 * boundary (>= 3:1 contrast in light and dark themes), and high-contrast semantic fill variants
 * satisfying WCAG 2.2 SC 1.4.11 and Technique G209.
 */
export function ProgressBar({
  value,
  max = 100,
  ariaLabel,
  tone = 'primary',
  className,
}: ProgressBarProps) {
  const safeMax = Number.isFinite(max) && max > 0 ? max : 100;
  const safeValue = Number.isFinite(value) ? value : 0;
  const clamped = Math.min(Math.max(safeValue, 0), safeMax);
  const pct = Math.round((clamped / safeMax) * 100);

  return (
    <div
      role="progressbar"
      aria-label={ariaLabel}
      aria-valuenow={clamped}
      aria-valuemin={0}
      aria-valuemax={safeMax}
      className={`h-2.5 w-full rounded-full border border-outline bg-surface-container overflow-hidden${
        className ? ` ${className}` : ''
      }`}
    >
      <div className={`h-full rounded-full ${FILL_CLASSES[tone]}`} style={{ width: `${pct}%` }} />
    </div>
  );
}
