import { type ReactNode, type Ref, type RefObject } from 'react';
import { CircleCheck, CircleExclamationPoint, Info, TriangleExclamationPoint } from 'lucide-react';
import { useDismissFocusRestore } from '../lib/useDismissFocusRestore';

export { restoreFocusOrFallback } from '../lib/useDismissFocusRestore';

export type LiveStatusTone = 'success' | 'info' | 'warning' | 'neutral' | 'error';

export type LiveStatusVariant = 'banner' | 'compact' | 'inline';

export interface LiveStatusAction {
  label: string;
  onClick: () => void;
}

export interface LiveStatusRegionProps {
  /** Optional DOM `id` applied to the active `role="status"` or `role="alert"` container (for `aria-describedby` wiring). */
  id?: string;
  /** Current status or error message. Pass `null` or `""` when idle. */
  message: string | null;
  /** Visual and semantic tone. `'error'` defaults to `role="alert"`; others default to `role="status"`. */
  tone?: LiveStatusTone;
  /**
   * Optional ARIA live-region role override. Defaults to `'alert'` when `tone === 'error'` and
   * `'status'` otherwise. Pass `liveRole="alert"` with `tone="warning"` for assertive amber alerts
   * (ARIA19) while keeping `children`, actions, and `Dismiss` strictly outside `role="alert"`.
   */
  liveRole?: 'status' | 'alert';
  /** Visual layout variant. Defaults to `'banner'`. */
  variant?: LiveStatusVariant;
  /** Optional custom leading icon, or `null` to omit the icon. Defaults to tone icon for `'banner'`/`'compact'` and none for `'inline'`. */
  icon?: ReactNode | null;
  /** Optional rich body content rendered below the concise announced message and outside `role="status"`/`role="alert"`. */
  children?: ReactNode;
  /** Optional inline next-step action button rendered beside Dismiss. */
  action?: LiveStatusAction;
  /** Optional custom action control(s) rendered outside `role="status"`/`role="alert"` beside Dismiss. */
  actionSlot?: ReactNode;
  /** Optional ref forwarded to the action button (e.g. for focus handoff). */
  actionRef?: Ref<HTMLButtonElement>;
  /** Optional callback to render a Dismiss button inside the inline banner. */
  onDismiss?: () => void;
  /** Accessible label for the Dismiss button. Defaults to `"Dismiss"`. */
  dismissLabel?: string;
  /** Optional element to focus after the dismiss button unmounts; falls back to `fallbackRef` or `#main-content`. */
  returnFocusRef?: RefObject<HTMLElement | null>;
  /** Optional secondary element to focus when `returnFocusRef` is unavailable or disabled. */
  fallbackRef?: RefObject<HTMLElement | null>;
  /** Whether to fall back to `#main-content` when focus targets are unavailable. Defaults to `true`. */
  fallbackToMainContent?: boolean;
  /** Optional class applied only when a visible banner is rendered. */
  className?: string;
  /** Optional `data-testid` applied to the persistent `role="status"` container. */
  testId?: string;
  /** Optional `data-testid` applied to the outer banner wrapper only when visible. */
  bannerTestId?: string;
  /** Optional `data-testid` applied to the `role="alert"` error message node. */
  alertTestId?: string;
  /** Optional ref forwarded to the persistent `role="status"` element for focus handoff. */
  statusRef?: Ref<HTMLDivElement>;
}

const BANNER_STYLES: Record<
  LiveStatusTone,
  {
    border: string;
    bg: string;
    text: string;
    icon: string;
    button: string;
    actionButton: string;
    inlineText: string;
  }
> = {
  success: {
    border: 'border-emerald-200',
    bg: 'bg-emerald-50',
    text: 'text-emerald-900',
    icon: 'text-emerald-700',
    button: 'border-emerald-600 text-emerald-900 hover:bg-emerald-100',
    actionButton: 'border-emerald-600 bg-white text-emerald-900 hover:bg-emerald-100',
    inlineText: 'text-emerald-800',
  },
  info: {
    border: 'border-indigo-200',
    bg: 'bg-indigo-50',
    text: 'text-indigo-900',
    icon: 'text-indigo-700',
    button: 'border-primary text-indigo-900 hover:bg-indigo-100',
    actionButton: 'border-primary bg-white text-indigo-900 hover:bg-indigo-100',
    inlineText: 'text-indigo-800',
  },
  warning: {
    border: 'border-amber-200',
    bg: 'bg-amber-50',
    text: 'text-amber-950',
    icon: 'text-amber-700',
    button: 'border-amber-600 text-amber-900 hover:bg-amber-100',
    actionButton: 'border-amber-600 bg-white text-amber-900 hover:bg-amber-100',
    inlineText: 'text-amber-800',
  },
  neutral: {
    border: 'border-slate-200',
    bg: 'bg-slate-50',
    text: 'text-slate-700',
    icon: 'text-slate-500',
    button: 'border-slate-400 text-slate-800 hover:bg-slate-100',
    actionButton: 'border-slate-400 bg-white text-slate-800 hover:bg-slate-100',
    inlineText: 'text-slate-600',
  },
  error: {
    border: 'border-rose-200',
    bg: 'bg-rose-50',
    text: 'text-rose-800',
    icon: 'text-rose-700',
    button: 'border-rose-600 text-rose-900 hover:bg-rose-100',
    actionButton: 'border-rose-600 bg-white text-rose-900 hover:bg-rose-100',
    inlineText: 'text-rose-800',
  },
};

const TEXT_SIZE_RE = /^text-(?:xs|sm|base|lg|xl|[2-9]xl|\[[^\]]+\])$/;
const TEXT_NON_COLOR_RE =
  /^text-(?:xs|sm|base|lg|xl|[2-9]xl|\[[^\]]+\]|left|center|right|justify|start|end|wrap|nowrap|balance|pretty|ellipsis|clip)$/;
const FONT_WEIGHT_RE =
  /^font-(?:thin|extralight|light|normal|medium|semibold|bold|extrabold|black)$/;
const BORDER_NON_COLOR_RE =
  /^border(?:-(?:0|2|4|8|t|r|b|l|x|y|s|e|solid|dashed|dotted|double|hidden|none|collapse|separate|spacing(?:-[^\s]+)?))?$/;
const BG_NON_COLOR_RE =
  /^bg-(?:clip-|origin-|repeat|no-repeat|cover|contain|auto|fixed|local|scroll|bottom|center|left|right|top|none)/;

/**
 * Strips default Tailwind utility tokens that conflict with unprefixed caller overrides.
 *
 * In Tailwind v4, CSS cascade order follows the generated stylesheet rather than class
 * attribute order, so omitting conflicting defaults guarantees caller overrides take effect.
 */
function mergeLiveStatusClasses(defaults: readonly string[], className?: string): string {
  const callerTokens = className ? className.trim().split(/\s+/).filter(Boolean) : [];
  if (callerTokens.length === 0) {
    return defaults.join(' ');
  }

  const baseTokens = callerTokens.filter((token) => !token.includes(':'));
  const hasRounded = baseTokens.some((token) => /^rounded(?:-[^\s]+)?$/.test(token));
  const hasPaddingAll = baseTokens.some((token) => /^p-/.test(token));
  const hasPaddingX = hasPaddingAll || baseTokens.some((token) => /^px-/.test(token));
  const hasPaddingY = hasPaddingAll || baseTokens.some((token) => /^py-/.test(token));
  const hasGap = baseTokens.some((token) => /^gap-/.test(token));
  const hasWidth = baseTokens.some((token) => /^w-/.test(token));
  const hasItems = baseTokens.some((token) => /^items-/.test(token));
  const hasJustify = baseTokens.some((token) => /^justify-/.test(token));
  const hasTextSize = baseTokens.some((token) => TEXT_SIZE_RE.test(token));
  const hasFontWeight = baseTokens.some((token) => FONT_WEIGHT_RE.test(token));
  const hasBorderColor = baseTokens.some(
    (token) => token.startsWith('border-') && !BORDER_NON_COLOR_RE.test(token),
  );
  const hasBgColor = baseTokens.some(
    (token) => token.startsWith('bg-') && !BG_NON_COLOR_RE.test(token),
  );
  const hasTextColor = baseTokens.some(
    (token) => token.startsWith('text-') && !TEXT_NON_COLOR_RE.test(token),
  );

  const keptDefaults = defaults.filter((token) => {
    if (hasRounded && /^rounded(?:-[^\s]+)?$/.test(token)) return false;
    if (hasPaddingX && /^px-/.test(token)) return false;
    if (hasPaddingY && /^py-/.test(token)) return false;
    if (hasGap && /^gap-/.test(token)) return false;
    if (hasWidth && /^w-/.test(token)) return false;
    if (hasItems && /^items-/.test(token)) return false;
    if (hasJustify && /^justify-/.test(token)) return false;
    if (hasTextSize && TEXT_SIZE_RE.test(token)) return false;
    if (hasFontWeight && FONT_WEIGHT_RE.test(token)) return false;
    if (hasBorderColor && token.startsWith('border-') && !BORDER_NON_COLOR_RE.test(token)) {
      return false;
    }
    if (hasBgColor && token.startsWith('bg-') && !BG_NON_COLOR_RE.test(token)) return false;
    if (hasTextColor && token.startsWith('text-') && !TEXT_NON_COLOR_RE.test(token)) return false;
    return true;
  });

  return [...keptDefaults, ...callerTokens].join(' ');
}

function ToneIcon({ tone }: { tone: LiveStatusTone }) {
  const iconClass = `h-4 w-4 shrink-0 ${BANNER_STYLES[tone].icon}`;
  if (tone === 'error') {
    return <CircleExclamationPoint className={iconClass} aria-hidden="true" />;
  }
  if (tone === 'warning') {
    return <TriangleExclamationPoint className={iconClass} aria-hidden="true" />;
  }
  if (tone === 'info' || tone === 'neutral') {
    return <Info className={iconClass} aria-hidden="true" />;
  }
  return <CircleCheck className={iconClass} aria-hidden="true" />;
}

/**
 * Shared inline live status region following WCAG 4.1.3 (ARIA22 / G199).
 *
 * Keeps a persistent `role="status"` (`aria-live="polite"`, `aria-atomic="true"`) container
 * mounted in the DOM before text is injected so NVDA, JAWS, and VoiceOver reliably announce
 * the first message. Error messages render in a separate `role="alert"` container.
 *
 * Intentionally separate from `RealtimeToastStack` so local form/review confirmations never
 * collide with concurrent WebSocket notifications.
 */
export function LiveStatusRegion({
  id,
  message,
  tone = 'success',
  liveRole,
  variant = 'banner',
  icon,
  children,
  action,
  actionSlot,
  actionRef,
  onDismiss,
  dismissLabel = 'Dismiss',
  returnFocusRef,
  fallbackRef,
  fallbackToMainContent = true,
  className,
  testId,
  bannerTestId,
  alertTestId,
  statusRef,
}: LiveStatusRegionProps) {
  const text = message?.trim() ? message : null;
  const isVisible = text !== null;
  const resolvedLiveRole = liveRole ?? (tone === 'error' ? 'alert' : 'status');
  const isAlert = resolvedLiveRole === 'alert';
  const politeMessage = !isAlert ? text : null;
  const alertMessage = isAlert ? text : null;
  const styles = BANNER_STYLES[tone];

  const resolvedIcon =
    icon === null ? null : icon !== undefined ? (
      icon
    ) : variant === 'inline' ? null : (
      <ToneIcon tone={tone} />
    );

  const politeContainerClass =
    variant === 'compact'
      ? mergeLiveStatusClasses(
          [
            'inline-flex',
            'items-start',
            'gap-1.5',
            'min-w-0',
            'max-w-full',
            'rounded-lg',
            'border',
            'px-3',
            'py-1.5',
            'text-xs',
            'font-semibold',
            styles.border,
            styles.bg,
            styles.text,
          ],
          className,
        )
      : variant === 'inline'
        ? mergeLiveStatusClasses(['text-[11px]', 'font-medium', styles.inlineText], className)
        : mergeLiveStatusClasses(
            [
              'w-full',
              'rounded-xl',
              'border',
              'px-4',
              'py-2.5',
              'flex',
              'flex-wrap',
              'items-center',
              'justify-between',
              'gap-3',
              'text-sm',
              'font-medium',
              styles.border,
              styles.bg,
              styles.text,
            ],
            className,
          );

  const hasRichBody = Boolean(children);

  const politeContentClass =
    variant === 'compact'
      ? 'flex items-start gap-1.5 min-w-0'
      : variant === 'inline'
        ? resolvedIcon
          ? 'flex items-center gap-1.5 min-w-0'
          : undefined
        : hasRichBody
          ? 'flex items-start gap-2.5 min-w-0 flex-1'
          : 'flex items-center gap-2.5 min-w-0';

  const armFocusRestore = useDismissFocusRestore({
    isVisible,
    returnFocusRef,
    fallbackRef,
    fallbackToMainContent,
    restoreOnUnmount: true,
  });

  const armPoliteActionFocusRestore = useDismissFocusRestore({
    isVisible: Boolean(politeMessage && action),
    returnFocusRef,
    fallbackRef,
    fallbackToMainContent,
    restoreOnUnmount: true,
  });

  const armAlertActionFocusRestore = useDismissFocusRestore({
    isVisible: Boolean(alertMessage && action),
    returnFocusRef,
    fallbackRef,
    fallbackToMainContent,
    restoreOnUnmount: true,
  });

  const handleDismiss = () => {
    armFocusRestore();
    onDismiss?.();
  };

  const handlePoliteAction = () => {
    armPoliteActionFocusRestore();
    action?.onClick();
  };

  const handleAlertAction = () => {
    armAlertActionFocusRestore();
    action?.onClick();
  };

  const statusClassName =
    variant === 'inline'
      ? politeMessage
        ? className
        : 'sr-only'
      : politeMessage
        ? 'min-w-0 wrap-break-word'
        : undefined;

  return (
    <>
      <div
        data-testid={politeMessage ? bannerTestId : undefined}
        className={
          variant === 'inline' ? undefined : politeMessage ? politeContainerClass : 'sr-only'
        }
      >
        <div className={politeMessage ? politeContentClass : undefined}>
          {politeMessage && resolvedIcon}
          <div className={politeMessage && variant !== 'inline' ? 'min-w-0 flex-1' : undefined}>
            <div
              ref={statusRef}
              id={!isAlert ? id : undefined}
              tabIndex={statusRef ? -1 : undefined}
              role="status"
              aria-live="polite"
              aria-atomic="true"
              data-testid={testId}
              className={statusClassName}
            >
              {politeMessage}
            </div>
            {politeMessage && children && <div className="mt-1">{children}</div>}
          </div>
        </div>
        {politeMessage && (action || actionSlot || onDismiss) && (
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {action && (
              <button
                ref={actionRef}
                type="button"
                onClick={handlePoliteAction}
                className={`rounded-full border px-3 py-1 text-xs font-semibold transition-colors shrink-0 ${styles.actionButton}`}
              >
                {action.label}
              </button>
            )}
            {actionSlot}
            {onDismiss && (
              <button
                type="button"
                onClick={handleDismiss}
                className={`rounded-md border px-2.5 py-1 text-xs font-semibold transition-colors shrink-0 ${styles.button}`}
              >
                {dismissLabel}
              </button>
            )}
          </div>
        )}
      </div>

      {alertMessage && (
        <div
          data-testid={bannerTestId}
          className={mergeLiveStatusClasses(
            [
              'w-full',
              'rounded-xl',
              'border',
              'px-4',
              'py-2.5',
              'flex',
              'flex-wrap',
              'items-center',
              'justify-between',
              'gap-3',
              'text-sm',
              'font-medium',
              styles.border,
              styles.bg,
              styles.text,
            ],
            className,
          )}
        >
          <div
            className={
              hasRichBody
                ? 'flex items-start gap-2.5 min-w-0 flex-1'
                : 'flex items-center gap-2.5 min-w-0'
            }
          >
            {icon === null ? null : icon !== undefined ? icon : <ToneIcon tone={tone} />}
            <div className="min-w-0 flex-1">
              <div
                id={isAlert ? id : undefined}
                role="alert"
                data-testid={alertTestId}
                className="min-w-0 wrap-break-word"
              >
                {alertMessage}
              </div>
              {children && <div className="mt-1">{children}</div>}
            </div>
          </div>
          {(action || actionSlot || onDismiss) && (
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              {action && (
                <button
                  ref={actionRef}
                  type="button"
                  onClick={handleAlertAction}
                  className={`rounded-full border px-3 py-1 text-xs font-semibold transition-colors shrink-0 ${styles.actionButton}`}
                >
                  {action.label}
                </button>
              )}
              {actionSlot}
              {onDismiss && (
                <button
                  type="button"
                  onClick={handleDismiss}
                  className={`rounded-md border px-2.5 py-1 text-xs font-semibold transition-colors shrink-0 ${styles.button}`}
                >
                  {dismissLabel}
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </>
  );
}

export interface LoadingStatusProps {
  children: ReactNode;
  /** When `false`, keeps an empty `sr-only` `role="status"` container mounted in the DOM. Defaults to `true`. */
  active?: boolean;
  className?: string;
  as?: 'div' | 'p';
  /** Optional `data-testid` for targeted testing. */
  testId?: string;
}

/**
 * Shared accessible loading status message exposing `role="status"` (`aria-live="polite"`).
 *
 * Pass `active={isLoading}` to keep the `role="status"` container persistently mounted in the DOM
 * as an empty `sr-only` node while idle so screen readers reliably announce loading transitions.
 */
export function LoadingStatus({
  children,
  active = true,
  className,
  as = 'div',
  testId,
}: LoadingStatusProps) {
  const resolvedClassName = active ? className : 'sr-only';
  const content = active ? children : null;
  if (as === 'p') {
    return (
      <p
        role="status"
        aria-live="polite"
        aria-atomic="true"
        data-testid={testId}
        className={resolvedClassName}
      >
        {content}
      </p>
    );
  }
  return (
    <div
      role="status"
      aria-live="polite"
      aria-atomic="true"
      data-testid={testId}
      className={resolvedClassName}
    >
      {content}
    </div>
  );
}
