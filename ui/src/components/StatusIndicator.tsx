import { CircleDot, Clock, ScanSearch } from 'lucide-react';

export type StatusIndicatorTone = 'live' | 'active' | 'warning' | 'error' | 'neutral';
export type StatusIndicatorVisual = 'dot' | 'clock' | 'scan' | 'running';
export type StatusIndicatorSize = 'sm' | 'md';

export interface StatusIndicatorProps {
  /** Semantic status tone mapped to Material 3 palette tokens. */
  tone: StatusIndicatorTone;
  /** Static visual shape rendered with `aria-hidden="true"`. Defaults to `'dot'`. */
  visual?: StatusIndicatorVisual;
  /** Visual size token. Defaults to `'md'`. */
  size?: StatusIndicatorSize;
  /** Optional accessible text paired with the decorative visual. */
  label?: string;
  /** Controls whether `label` is visibly rendered or visually hidden (`sr-only`). Defaults to `'visible'`. */
  labelVisibility?: 'visible' | 'sr-only';
  /**
   * Optional finite entrance pulse lasting 3 seconds (<= 5s, WCAG 2.2 Technique G11).
   * Automatically disabled when OS `prefers-reduced-motion: reduce` is active.
   * Defaults to `false` (completely static).
   */
  entrancePulse?: boolean;
  /** Optional extra classes merged onto the decorative icon or dot. */
  visualClassName?: string;
  /** Optional extra classes merged onto the visible label span. */
  labelClassName?: string;
  /** Optional wrapper classes when `label` is rendered visibly. */
  className?: string;
}

const DOT_TONE_CLASSES: Record<StatusIndicatorTone, string> = {
  live: 'bg-emerald-600',
  active: 'bg-indigo-600',
  warning: 'bg-amber-600',
  error: 'bg-rose-600',
  neutral: 'bg-slate-400',
};

const ICON_TONE_CLASSES: Record<StatusIndicatorTone, string> = {
  live: 'text-emerald-600',
  active: 'text-indigo-600',
  warning: 'text-amber-600',
  error: 'text-rose-600',
  neutral: 'text-slate-500',
};

const DOT_SIZE_CLASSES: Record<StatusIndicatorSize, string> = {
  sm: 'h-1.5 w-1.5',
  md: 'h-2 w-2',
};

const ICON_SIZE_CLASSES: Record<StatusIndicatorSize, string> = {
  sm: 'h-3 w-3',
  md: 'h-3.5 w-3.5',
};

function renderVisual({
  tone,
  visual,
  size,
  entrancePulse,
  visualClassName,
}: {
  tone: StatusIndicatorTone;
  visual: StatusIndicatorVisual;
  size: StatusIndicatorSize;
  entrancePulse: boolean;
  visualClassName?: string;
}) {
  const pulseClass = entrancePulse ? ' status-entrance-pulse' : '';
  const extra = visualClassName ? ` ${visualClassName}` : '';

  switch (visual) {
    case 'dot':
      return (
        <span
          className={`inline-block shrink-0 rounded-full ${DOT_SIZE_CLASSES[size]} ${DOT_TONE_CLASSES[tone]}${pulseClass}${extra}`}
          aria-hidden="true"
        />
      );
    case 'clock':
      return (
        <Clock
          className={`shrink-0 ${ICON_SIZE_CLASSES[size]} ${ICON_TONE_CLASSES[tone]}${pulseClass}${extra}`}
          aria-hidden="true"
        />
      );
    case 'scan':
      return (
        <ScanSearch
          className={`shrink-0 ${ICON_SIZE_CLASSES[size]} ${ICON_TONE_CLASSES[tone]}${pulseClass}${extra}`}
          aria-hidden="true"
        />
      );
    case 'running':
      return (
        <CircleDot
          className={`shrink-0 ${ICON_SIZE_CLASSES[size]} ${ICON_TONE_CLASSES[tone]}${pulseClass}${extra}`}
          aria-hidden="true"
        />
      );
    default: {
      const _exhaustive: never = visual;
      return _exhaustive;
    }
  }
}

/**
 * Shared static status indicator primitive (WCAG 2.2 SC 2.2.2 compliant).
 *
 * Renders high-contrast decorative visuals marked `aria-hidden="true"` without infinite
 * CSS animations (`animate-ping`, `animate-pulse`, `animate-spin`), optionally paired with
 * a visible or `sr-only` text label and an optional finite (<= 5s) entrance pulse.
 */
export function StatusIndicator({
  tone,
  visual = 'dot',
  size = 'md',
  label,
  labelVisibility = 'visible',
  entrancePulse = false,
  visualClassName,
  labelClassName,
  className,
}: StatusIndicatorProps) {
  const decorative = renderVisual({ tone, visual, size, entrancePulse, visualClassName });

  if (!label) {
    return decorative;
  }

  if (labelVisibility === 'sr-only') {
    return (
      <>
        {decorative}
        <span className="sr-only">{label}</span>
      </>
    );
  }

  return (
    <span className={`inline-flex items-center gap-2${className ? ` ${className}` : ''}`}>
      {decorative}
      <span className={labelClassName}>{label}</span>
    </span>
  );
}
