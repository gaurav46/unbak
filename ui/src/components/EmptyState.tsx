import type { ComponentType, ReactNode } from 'react';
import { OutlinedButton } from './FormControls';

export interface EmptyStateAction {
  label: string;
  onClick?: () => void;
  href?: string;
  disabled?: boolean;
  title?: string;
  variant?: 'primary' | 'outlined';
}

export interface EmptyStateProps {
  icon: ComponentType<{ className?: string; 'aria-hidden'?: boolean }>;
  title: string;
  description: ReactNode;
  headingLevel?: 'h2' | 'h3';
  headingRef?: (node: HTMLElement | null) => void;
  action?: EmptyStateAction;
  compact?: boolean;
  className?: string;
}

const PRIMARY_ACTION_CLASS =
  'mt-4 inline-flex items-center gap-1.5 rounded-full bg-indigo-600 px-5 py-2 text-xs font-semibold text-white hover:bg-indigo-700 transition-colors disabled:cursor-not-allowed disabled:opacity-50';

const OUTLINED_ACTION_CLASS =
  'mt-4 inline-flex items-center gap-1.5 rounded-full px-5 py-2 text-xs font-semibold transition-colors disabled:cursor-not-allowed';

/**
 * Shared centered empty-state block used across panels and screens when a collection or
 * prerequisite selection is empty. Never render alongside a `QueryErrorBanner`.
 */
export function EmptyState({
  icon: Icon,
  title,
  description,
  headingLevel = 'h3',
  headingRef,
  action,
  compact = false,
  className = '',
}: EmptyStateProps) {
  const Heading = headingLevel;
  const paddingClass = compact ? 'px-4 py-6' : 'px-6 py-10';
  const variant = action?.variant ?? 'primary';

  return (
    <div className={`${paddingClass} flex flex-col items-center text-center ${className}`.trim()}>
      <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-full bg-slate-100 text-slate-500">
        <Icon className="h-5 w-5" aria-hidden={true} />
      </div>
      <Heading
        ref={headingRef}
        tabIndex={headingRef ? -1 : undefined}
        className="text-sm font-semibold text-slate-900"
      >
        {title}
      </Heading>
      <p className="mt-1 max-w-md text-xs text-slate-500">{description}</p>
      {action &&
        (action.href && !action.disabled ? (
          <a
            href={action.href}
            onClick={action.onClick}
            title={action.title}
            className={
              variant === 'outlined'
                ? `${OUTLINED_ACTION_CLASS} border border-outline bg-white text-slate-700 hover:bg-slate-50`
                : PRIMARY_ACTION_CLASS
            }
          >
            {action.label}
          </a>
        ) : variant === 'outlined' ? (
          <OutlinedButton
            onClick={action.onClick}
            disabled={action.disabled}
            title={action.title}
            className={OUTLINED_ACTION_CLASS}
          >
            {action.label}
          </OutlinedButton>
        ) : (
          <button
            type="button"
            onClick={action.onClick}
            disabled={action.disabled}
            title={action.title}
            className={PRIMARY_ACTION_CLASS}
          >
            {action.label}
          </button>
        ))}
    </div>
  );
}
