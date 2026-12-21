import type { ReactNode } from 'react';
import { Lock } from 'lucide-react';

function cx(...classes: readonly (string | false | null | undefined)[]): string {
  return classes.filter(Boolean).join(' ');
}

export interface PermissionNoticeProps {
  /** Optional bold lead-in heading (e.g. "Read-only pipeline view"). */
  title?: string;
  /** Plain-language summary explaining which roles can perform blocked actions. */
  children: ReactNode;
  /** Optional right-aligned status label (e.g. "View only", "Masked only"). */
  badge?: string;
  /** Compact density for narrow containers such as sidebars. */
  compact?: boolean;
  className?: string;
}

/**
 * Shared read-only / permission notice banner using `role="note"` and the Material 3 primary-tint
 * surface (`bg-indigo-50/70`, `border-indigo-200`, `text-indigo-950`) so light and dark theme
 * contrast ratios (>= 4.5:1 text, >= 3:1 border) are preserved automatically.
 */
export function PermissionNotice({
  title,
  children,
  badge,
  compact = false,
  className,
}: PermissionNoticeProps) {
  return (
    <div
      role="note"
      className={cx(
        'rounded-xl border border-indigo-200 bg-indigo-50/70 flex flex-wrap items-center justify-between gap-2.5',
        compact ? 'px-3 py-2.5' : 'px-4 sm:px-5 py-3',
        className,
      )}
    >
      <div
        className={cx(
          'flex items-start gap-2.5 text-indigo-950 min-w-0 flex-1',
          compact ? 'text-xs' : 'text-xs sm:text-sm',
        )}
      >
        <Lock className="h-4 w-4 text-indigo-600 shrink-0 mt-0.5" aria-hidden="true" />
        <span className="min-w-0 leading-relaxed">
          {title && <strong className="font-semibold">{title}: </strong>}
          {children}
        </span>
      </div>
      {badge && <span className="text-xs font-semibold text-indigo-800 shrink-0">{badge}</span>}
    </div>
  );
}
