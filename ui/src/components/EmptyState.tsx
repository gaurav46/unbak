import type { ReactNode, Ref } from 'react';

export interface EmptyStateProps {
  /** Optional icon rendered inside a soft primary-tinted badge above the title. */
  icon?: ReactNode;
  /** Concise plain-language heading for the empty state. */
  title: ReactNode;
  /** Optional guidance explaining why the section is empty and what to do next. */
  description?: ReactNode;
  /** Optional primary call-to-action control (e.g. an RBAC-gated button). */
  action?: ReactNode;
  /** Heading element to render for `title`. Defaults to `'h3'`. */
  headingAs?: 'h2' | 'h3' | 'p';
  /** Optional ref forwarded to the title element (used by focus handoff targets). */
  headingRef?: Ref<HTMLHeadingElement & HTMLParagraphElement>;
  /** Optional `tabIndex` forwarded to the title element (e.g. `-1` for programmatic focus). */
  headingTabIndex?: number;
  /** Uses tighter padding suitable for sidebars and nested panels. */
  compact?: boolean;
  /** Optional extra classes for the outer container. */
  className?: string;
  /** Optional `data-testid` for targeted testing. */
  testId?: string;
}

/**
 * Shared structured empty-state surface aligned with the Material 3 console tokens.
 * Gives operators plain-language guidance and an optional primary CTA instead of blank containers.
 */
export function EmptyState({
  icon,
  title,
  description,
  action,
  headingAs = 'h3',
  headingRef,
  headingTabIndex,
  compact = false,
  className,
  testId,
}: EmptyStateProps) {
  const headingClass = compact
    ? 'rounded-sm text-sm font-semibold text-slate-900'
    : 'rounded-sm text-sm font-bold text-slate-900';

  const heading =
    headingAs === 'h2' ? (
      <h2 ref={headingRef} tabIndex={headingTabIndex} className={headingClass}>
        {title}
      </h2>
    ) : headingAs === 'p' ? (
      <p ref={headingRef} tabIndex={headingTabIndex} className={headingClass}>
        {title}
      </p>
    ) : (
      <h3 ref={headingRef} tabIndex={headingTabIndex} className={headingClass}>
        {title}
      </h3>
    );

  return (
    <div
      data-testid={testId}
      className={`rounded-xl border border-slate-200 bg-white flex flex-col items-center justify-center text-center ${
        compact ? 'px-4 py-6' : 'px-6 py-10'
      } ${className ?? ''}`}
    >
      {icon && (
        <div
          className={`${
            compact ? 'h-9 w-9 mb-2.5' : 'h-10 w-10 mb-3'
          } rounded-full bg-indigo-50 flex items-center justify-center text-indigo-600 shrink-0`}
          aria-hidden="true"
        >
          {icon}
        </div>
      )}
      {heading}
      {description && (
        <p
          className={`${
            compact ? 'mt-1 text-xs max-w-sm' : 'mt-1.5 text-xs sm:text-[13px] max-w-md'
          } text-slate-500 leading-relaxed`}
        >
          {description}
        </p>
      )}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}
