import { isValidElement, type ComponentType, type ReactNode, type Ref } from 'react';
import { ActionButton } from './FormControls';

interface EmptyStateAction {
  label: string;
  onClick?: () => void;
  href?: string;
  disabled?: boolean;
  title?: string;
  variant?: 'primary' | 'outlined';
}

type EmptyStateSurface = 'card' | 'plain';

export type EmptyStateIconComponent = ComponentType<{
  className?: string;
  'aria-hidden'?: boolean;
}>;

export interface EmptyStateProps {
  /** Optional icon element or icon component rendered inside a decorative badge above the title. */
  icon?: ReactNode | EmptyStateIconComponent;
  /** Concise plain-language heading for the empty state. */
  title: ReactNode;
  /** Optional guidance explaining why the section is empty and what to do next. */
  description?: ReactNode;
  /** Optional static role or prerequisite note rendered below `description` with `role="note"`. */
  note?: ReactNode;
  /** Optional primary call-to-action control (structured `EmptyStateAction` or custom JSX such as `ActionButton`). */
  action?: ReactNode | EmptyStateAction;
  /** Optional secondary call-to-action control rendered beside `action`. */
  secondaryAction?: ReactNode | EmptyStateAction;
  /** Heading element to render for `title`. Defaults to `'h3'`. */
  headingAs?: 'h2' | 'h3' | 'p';
  /** Alias for `headingAs` (`'h2' | 'h3'`). */
  headingLevel?: 'h2' | 'h3';
  /** Optional ref forwarded to the title element (used by focus handoff targets). */
  headingRef?: Ref<HTMLHeadingElement & HTMLParagraphElement>;
  /** Optional `tabIndex` forwarded to the title element (defaults to `-1` when `headingRef` is provided). */
  headingTabIndex?: number;
  /** Uses tighter padding suitable for sidebars and nested panels. */
  compact?: boolean;
  /** Outer surface style. Defaults to `'card'`; use `'plain'` when nested flush inside an already-bordered card. */
  surface?: EmptyStateSurface;
  /** Optional extra classes for the outer container. */
  className?: string;
  /** Optional `data-testid` for targeted testing. */
  testId?: string;
}

const STRUCTURED_ACTION_CLASS = 'rounded-full px-5 py-2 text-xs font-semibold';

function isEmptyStateAction(action: ReactNode | EmptyStateAction): action is EmptyStateAction {
  return (
    typeof action === 'object' &&
    action !== null &&
    !isValidElement(action) &&
    'label' in action &&
    typeof action.label === 'string'
  );
}

function isIconComponent(
  icon: ReactNode | EmptyStateIconComponent,
): icon is EmptyStateIconComponent {
  if (typeof icon === 'function') {
    return true;
  }
  if (typeof icon === 'object' && icon !== null && !isValidElement(icon)) {
    return typeof (icon as { $$typeof?: symbol }).$$typeof === 'symbol';
  }
  return false;
}

function renderEmptyStateAction(action: ReactNode | EmptyStateAction): ReactNode {
  if (!isEmptyStateAction(action)) {
    return action;
  }

  const variant = action.variant ?? 'primary';

  if (action.href && !action.disabled) {
    return (
      <a
        href={action.href}
        onClick={action.onClick}
        title={action.title}
        className={`inline-flex items-center justify-center gap-1.5 transition-colors ${STRUCTURED_ACTION_CLASS} ${
          variant === 'outlined'
            ? 'border border-outline bg-white text-slate-700 hover:bg-slate-50'
            : 'bg-indigo-600 text-white hover:bg-indigo-700'
        }`}
      >
        {action.label}
      </a>
    );
  }

  return (
    <ActionButton
      tone={variant === 'outlined' ? 'outlined' : 'primary'}
      onClick={action.onClick}
      disabled={action.disabled}
      title={action.title}
      className={STRUCTURED_ACTION_CLASS}
    >
      {action.label}
    </ActionButton>
  );
}

/**
 * Shared structured empty-state surface aligned with the Material 3 console tokens.
 * Gives operators plain-language guidance and an optional primary CTA instead of blank containers.
 * Never render alongside a `QueryErrorBanner`.
 */
export function EmptyState({
  icon,
  title,
  description,
  note,
  action,
  secondaryAction,
  headingAs,
  headingLevel,
  headingRef,
  headingTabIndex,
  compact = false,
  surface = 'card',
  className,
  testId,
}: EmptyStateProps) {
  const resolvedHeading = headingAs ?? headingLevel ?? 'h3';
  const resolvedTabIndex = headingTabIndex ?? (headingRef ? -1 : undefined);

  const headingClass = compact
    ? 'rounded-sm text-sm font-semibold text-slate-900'
    : 'rounded-sm text-sm font-bold text-slate-900';

  const surfaceClass = surface === 'card' ? 'rounded-xl border border-slate-200 bg-white' : '';

  const heading =
    resolvedHeading === 'h2' ? (
      <h2 ref={headingRef} tabIndex={resolvedTabIndex} className={headingClass}>
        {title}
      </h2>
    ) : resolvedHeading === 'p' ? (
      <p ref={headingRef} tabIndex={resolvedTabIndex} className={headingClass}>
        {title}
      </p>
    ) : (
      <h3 ref={headingRef} tabIndex={resolvedTabIndex} className={headingClass}>
        {title}
      </h3>
    );

  const renderedIcon = icon
    ? isIconComponent(icon)
      ? (() => {
          const Icon = icon;
          return <Icon className="h-5 w-5" aria-hidden={true} />;
        })()
      : icon
    : null;

  return (
    <div
      data-testid={testId}
      className={`${surfaceClass} flex flex-col items-center justify-center text-center ${
        compact ? 'px-4 py-6' : 'px-6 py-10'
      } ${className ?? ''}`.trim()}
    >
      {renderedIcon && (
        <div
          className={`${
            compact ? 'h-9 w-9 mb-2.5' : 'h-10 w-10 mb-3'
          } rounded-full bg-indigo-50 flex items-center justify-center text-indigo-600 shrink-0`}
          aria-hidden="true"
        >
          {renderedIcon}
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
      {note && (
        <p
          role="note"
          className={`${
            compact ? 'mt-1.5 text-[11px] max-w-sm' : 'mt-2 text-xs max-w-md'
          } text-slate-500 leading-relaxed`}
        >
          {note}
        </p>
      )}
      {(action || secondaryAction) && (
        <div className="mt-4 flex flex-wrap items-center justify-center gap-2.5">
          {action && renderEmptyStateAction(action)}
          {secondaryAction && renderEmptyStateAction(secondaryAction)}
        </div>
      )}
    </div>
  );
}
