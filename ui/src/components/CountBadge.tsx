type CountBadgeTone = 'rose' | 'indigo' | 'slate';

const TONE_CLASSES: Record<CountBadgeTone, string> = {
  rose: 'bg-rose-700 text-white',
  indigo: 'bg-indigo-600 text-white',
  slate: 'bg-slate-700 text-white',
};

export interface CountBadgeProps {
  /** Numeric count to display in the visual pill. */
  count: number;
  /** Maximum count shown before clamping to `${max}+`. Defaults to 99. */
  max?: number;
  /** Optional screen-reader context appended after the count (e.g. "unresolved schema changes"). */
  srSuffix?: string;
  /** Visual color tone with >= 4.5:1 text contrast. Defaults to "rose". */
  tone?: CountBadgeTone;
  /** Additional classes applied to the visual count pill (e.g. positioning or ring). */
  className?: string;
  /** Optional test ID applied directly to the visual count pill. */
  'data-testid'?: string;
}

/**
 * Shared compact numeric badge primitive that exposes its visible count directly to assistive
 * technology and optionally appends an `sr-only` context suffix without duplicating the number.
 */
export function CountBadge({
  count,
  max = 99,
  srSuffix,
  tone = 'rose',
  className,
  'data-testid': testId,
}: CountBadgeProps) {
  const displayCount = count > max ? `${max}+` : String(count);

  return (
    <>
      {' '}
      <span
        data-testid={testId}
        className={[
          'inline-flex min-w-[18px] h-[18px] items-center justify-center rounded-full px-1 text-[10px] font-bold leading-none',
          TONE_CLASSES[tone],
          className,
        ]
          .filter(Boolean)
          .join(' ')}
      >
        {displayCount}
      </span>
      {srSuffix && (
        <>
          {' '}
          <span className="sr-only">{srSuffix}</span>
        </>
      )}
    </>
  );
}
