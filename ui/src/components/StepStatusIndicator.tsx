import {
  Check,
  CircleCheck,
  CircleX,
  LoaderCircle,
  Minus,
  TriangleExclamationPoint,
} from 'lucide-react';

export type StepStatus =
  'complete' | 'incomplete' | 'current' | 'pass' | 'warning' | 'fatal' | 'running' | 'skipped';

export const STEP_STATUS_TEXT: Record<StepStatus, string> = {
  complete: 'Complete',
  incomplete: 'Not started',
  current: 'Current step',
  pass: 'Passed',
  warning: 'Warning',
  fatal: 'Failed',
  running: 'Running',
  skipped: 'Skipped',
};

export interface StepStatusIndicatorProps {
  /** Semantic status of the workflow or verification step. */
  status: StepStatus;
  /** Optional screen-reader text override; defaults to `STEP_STATUS_TEXT[status]`. */
  label?: string;
  /** Optional leading separator included inside the `sr-only` span (e.g. `", "` or `" "`). */
  prefix?: string;
  /** Optional trailing separator included inside the `sr-only` span (e.g. `" "`). */
  suffix?: string;
  /** Whether to render the decorative `aria-hidden="true"` icon or dot. Defaults to `true`. */
  showVisual?: boolean;
  /** Optional additional classes merged onto the decorative icon or dot. */
  visualClassName?: string;
}

function renderDecorativeVisual(status: StepStatus, visualClassName?: string) {
  const extra = visualClassName ? ` ${visualClassName}` : '';

  switch (status) {
    case 'complete':
      return (
        <CircleCheck className={`h-4 w-4 shrink-0 text-emerald-600${extra}`} aria-hidden="true" />
      );
    case 'current':
      return (
        <span
          className={`h-2 w-2 shrink-0 rounded-full bg-indigo-600${extra}`}
          aria-hidden="true"
        />
      );
    case 'incomplete':
      return null;
    case 'pass':
      return <Check className={`h-4 w-4 shrink-0 text-emerald-700${extra}`} aria-hidden="true" />;
    case 'warning':
      return (
        <TriangleExclamationPoint
          className={`h-4 w-4 shrink-0 text-amber-600${extra}`}
          aria-hidden="true"
        />
      );
    case 'fatal':
      return <CircleX className={`h-4 w-4 shrink-0 text-rose-600${extra}`} aria-hidden="true" />;
    case 'running':
      return (
        <LoaderCircle
          className={`h-4 w-4 shrink-0 animate-spin text-indigo-600${extra}`}
          aria-hidden="true"
        />
      );
    case 'skipped':
      return <Minus className={`h-4 w-4 shrink-0 text-slate-400${extra}`} aria-hidden="true" />;
    default: {
      const _exhaustive: never = status;
      return _exhaustive;
    }
  }
}

/**
 * Shared accessible step-status primitive that pairs an optional decorative `aria-hidden="true"`
 * icon or dot with canonical visually hidden status text (`sr-only`) so assistive technology
 * announces step state consistently across workflow steppers, checklists, and verification probes.
 */
export function StepStatusIndicator({
  status,
  label,
  prefix = '',
  suffix = '',
  showVisual = true,
  visualClassName,
}: StepStatusIndicatorProps) {
  const srText = label ?? STEP_STATUS_TEXT[status];

  return (
    <>
      {showVisual && renderDecorativeVisual(status, visualClassName)}
      <span className="sr-only">{`${prefix}${srText}${suffix}`}</span>
    </>
  );
}
