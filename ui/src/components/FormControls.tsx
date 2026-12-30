import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentPropsWithRef,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowDown,
  ArrowUp,
  Check,
  CircleExclamationPoint,
  Copy,
  LoaderCircle,
  X,
} from 'lucide-react';
import { useLiveAnnounce } from '../context/LiveAnnouncerContext';
import { useCopyFeedback, type CopyFeedbackStatus } from '../lib/useCopyFeedback';
import {
  useDismissFocusRestore,
  type ReorderDirection,
  type UseListReorderFocusResult,
} from '../lib/useDismissFocusRestore';

function cx(...classes: readonly (string | false | null | undefined)[]): string {
  return classes.filter(Boolean).join(' ');
}

/**
 * Merges space-separated `aria-describedby` ID lists, trimming whitespace, ignoring falsy values,
 * and deduplicating tokens while preserving order. Returns `undefined` when no IDs remain.
 */
export function mergeDescribedBy(
  ...ids: readonly (string | false | null | undefined)[]
): string | undefined {
  const tokens: string[] = [];
  for (const entry of ids) {
    if (!entry) continue;
    for (const token of entry.trim().split(/\s+/)) {
      if (token && !tokens.includes(token)) {
        tokens.push(token);
      }
    }
  }
  return tokens.length > 0 ? tokens.join(' ') : undefined;
}

const VALID_BORDER_CLASS = 'border-outline';
const INVALID_BORDER_CLASS = 'border-rose-600 ring-2 ring-rose-600/20 focus:border-rose-600';

/**
 * Minimum 24x24 CSS pixel pointer target floor (WCAG 2.2 SC 2.5.8 Target Size (Minimum),
 * Technique C42) enforced on compact interactive controls.
 */
const MIN_TARGET_SIZE_CLASS = 'min-h-6 min-w-6';

export interface TextInputProps extends ComponentPropsWithRef<'input'> {
  /** Marks the input invalid with `aria-invalid="true"` and a high-contrast rose error border. */
  invalid?: boolean;
}

/**
 * Shared text/search/password/number input using the Material 3 `--md-outline` border token
 * (`border-outline`) for WCAG 2.2 SC 1.4.11 (>= 3:1) non-text contrast and `--md-placeholder`
 * (`placeholder:text-placeholder placeholder:opacity-100`) for SC 1.4.3 (>= 4.5:1) placeholder
 * contrast in light and dark themes.
 */
export function TextInput({
  invalid = false,
  'aria-invalid': ariaInvalid,
  className,
  ...props
}: TextInputProps) {
  const isInvalid = Boolean(
    invalid || (ariaInvalid !== undefined && ariaInvalid !== false && ariaInvalid !== 'false'),
  );
  return (
    <input
      {...props}
      aria-invalid={invalid ? true : ariaInvalid}
      className={cx(
        'border bg-white text-on-surface placeholder:text-placeholder placeholder:opacity-100 disabled:bg-slate-100 disabled:text-slate-500',
        isInvalid ? INVALID_BORDER_CLASS : VALID_BORDER_CLASS,
        className,
      )}
    />
  );
}

export interface SelectProps extends ComponentPropsWithRef<'select'> {
  /** Marks the select invalid with `aria-invalid="true"` and a high-contrast rose error border. */
  invalid?: boolean;
}

/**
 * Shared native `<select>` using the Material 3 `--md-outline` border token (`border-outline`)
 * for WCAG 2.2 SC 1.4.11 (>= 3:1) non-text contrast in light and dark themes.
 */
export function Select({
  invalid = false,
  'aria-invalid': ariaInvalid,
  className,
  ...props
}: SelectProps) {
  const isInvalid = Boolean(
    invalid || (ariaInvalid !== undefined && ariaInvalid !== false && ariaInvalid !== 'false'),
  );
  return (
    <select
      {...props}
      aria-invalid={invalid ? true : ariaInvalid}
      className={cx(
        'border bg-white text-on-surface disabled:bg-slate-100 disabled:text-slate-500',
        isInvalid ? INVALID_BORDER_CLASS : VALID_BORDER_CLASS,
        className,
      )}
    />
  );
}

export interface TextAreaProps extends ComponentPropsWithRef<'textarea'> {
  /** Marks the textarea invalid with `aria-invalid="true"` and a high-contrast rose error border. */
  invalid?: boolean;
}

/**
 * Shared native `<textarea>` using the Material 3 `--md-outline` border token (`border-outline`)
 * for WCAG 2.2 SC 1.4.11 (>= 3:1) non-text contrast and `--md-placeholder`
 * (`placeholder:text-placeholder placeholder:opacity-100`) for SC 1.4.3 (>= 4.5:1) placeholder
 * contrast in light and dark themes.
 */
export function TextArea({
  invalid = false,
  'aria-invalid': ariaInvalid,
  className,
  ...props
}: TextAreaProps) {
  const isInvalid = Boolean(
    invalid || (ariaInvalid !== undefined && ariaInvalid !== false && ariaInvalid !== 'false'),
  );
  return (
    <textarea
      {...props}
      aria-invalid={invalid ? true : ariaInvalid}
      className={cx(
        'border bg-white text-on-surface placeholder:text-placeholder placeholder:opacity-100 disabled:bg-slate-100 disabled:text-slate-500',
        isInvalid ? INVALID_BORDER_CLASS : VALID_BORDER_CLASS,
        className,
      )}
    />
  );
}

export interface FieldErrorProps {
  id?: string;
  /** Validation error message. When null/empty, nothing is rendered for `alert` mode. */
  error?: string | null;
  children?: ReactNode;
  /**
   * Announcement mode:
   * - `'alert'` (default): uses `role="alert"` for submit-time validation errors.
   * - `'polite'`: keeps a mounted `aria-live="polite" aria-atomic="true"` container for
   *   keystroke-time validation errors without interrupting typing.
   */
  live?: 'alert' | 'polite';
  /** Compact density for narrow table/grid cells (`mt-0.5 gap-1 text-[10px] leading-tight` and `h-3 w-3` icon). */
  compact?: boolean;
  className?: string;
}

/**
 * Inline field validation error with a non-color icon indicator (WCAG 2.2 SC 1.4.1 & SC 3.3.1)
 * and assistive-technology live announcement (SC 4.1.3).
 */
export function FieldError({
  id,
  error,
  children,
  live = 'alert',
  compact = false,
  className,
}: FieldErrorProps) {
  const content = children ?? error;
  const hasContent = Boolean(content);
  const layoutClass = compact
    ? 'mt-0.5 flex items-start gap-1 text-[10px] font-medium leading-tight text-rose-700'
    : 'mt-1.5 flex items-start gap-1.5 text-xs font-medium text-rose-700';
  const iconClass = compact
    ? 'mt-0.5 h-3 w-3 shrink-0 text-rose-600'
    : 'mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-600';

  if (live === 'polite') {
    return (
      <div
        id={id}
        aria-live="polite"
        aria-atomic="true"
        className={hasContent ? cx(layoutClass, className) : undefined}
      >
        {hasContent && (
          <>
            <CircleExclamationPoint className={iconClass} aria-hidden="true" />
            <span className="min-w-0 wrap-break-word">{content}</span>
          </>
        )}
      </div>
    );
  }

  if (!hasContent) return null;

  return (
    <p id={id} role="alert" className={cx(layoutClass, className)}>
      <CircleExclamationPoint className={iconClass} aria-hidden="true" />
      <span className="min-w-0 wrap-break-word">{content}</span>
    </p>
  );
}

export interface FormErrorSummaryProps {
  id?: string;
  /** Server-side or cross-field error message that does not belong to a single field. */
  error?: string | null;
  children?: ReactNode;
  className?: string;
  /**
   * Omit `role="alert"` when the caller wraps `FormErrorSummary` inside a persistent
   * `aria-live="assertive"` container so assistive technologies do not see nested alert roles.
   */
  omitAlertRole?: boolean;
}

/**
 * Form-level alert banner (`role="alert"`) for server-side or cross-field errors that cannot be
 * attributed to a single input (e.g. authentication failure, network error, or permission denial).
 */
export function FormErrorSummary({
  id,
  error,
  children,
  className,
  omitAlertRole = false,
}: FormErrorSummaryProps) {
  const content = children ?? error;
  if (!content) return null;

  return (
    <div
      id={id}
      role={omitAlertRole ? undefined : 'alert'}
      className={cx(
        'flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-medium text-rose-800',
        className,
      )}
    >
      <CircleExclamationPoint
        className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-600"
        aria-hidden="true"
      />
      <span className="min-w-0 wrap-break-word">{content}</span>
    </div>
  );
}

interface FormFieldControlProps {
  id: string;
  invalid: boolean;
  'aria-invalid': true | undefined;
  'aria-describedby': string | undefined;
}

export interface FormFieldProps {
  /** Optional explicit control ID; defaults to a stable `useId()` value. */
  id?: string;
  /** Visible (or visually hidden when `srOnlyLabel` is true) label for the control. Omit when the control supplies its own `aria-label` or `aria-labelledby`. */
  label?: ReactNode;
  labelClassName?: string;
  srOnlyLabel?: boolean;
  /**
   * Field layout mode:
   * - `'stacked'` (default): label above control, error and `<p>` hint stacked below.
   * - `'inline'`: compact inline layout rendering `hint` as a `<span>` without stacked top margin.
   * - `'row'`: label and control side-by-side in a flex row, with error and `<p>` hint below.
   */
  layout?: 'stacked' | 'inline' | 'row';
  /** Optional class override for the label + control wrapper when `layout="row"`. */
  controlRowClassName?: string;
  /** Optional helper text linked via `aria-describedby`. */
  hint?: ReactNode;
  hintClassName?: string;
  /** Optional `data-testid` applied to the primary hint element. */
  hintTestId?: string;
  /**
   * Optional secondary hint element (for example, a live character counter) rendered alongside
   * `hint` in a flex container with its own deterministic ID merged into `aria-describedby`.
   */
  hintTrailing?: ReactNode;
  /** Optional class override for the flex container rendered when `hintTrailing` is present. */
  hintContainerClassName?: string;
  /** Optional class override for the trailing hint `<span>`. */
  hintTrailingClassName?: string;
  /** Optional inline validation error linked via `aria-describedby` and rendered below the control. */
  error?: string | null;
  /** Live-region politeness for `FieldError` (`'alert'` for submit-time, `'polite'` for keystroke-time). */
  errorLive?: 'alert' | 'polite';
  /** Compact density for `FieldError` in tight multi-column grids (`text-[10px] leading-tight`). */
  errorCompact?: boolean;
  /** Additional external element ID(s) to merge into `aria-describedby`. */
  extraDescribedBy?: string;
  className?: string;
  children: (controlProps: FormFieldControlProps) => ReactNode;
}

/**
 * Shared accessible field wrapper that generates stable IDs with `useId()`, merges helper-text
 * and error IDs into `aria-describedby`, and renders `FieldError` directly below the control.
 */
export function FormField({
  id,
  label,
  labelClassName,
  srOnlyLabel = false,
  layout = 'stacked',
  controlRowClassName,
  hint,
  hintClassName,
  hintTestId,
  hintTrailing,
  hintContainerClassName,
  hintTrailingClassName,
  error,
  errorLive = 'alert',
  errorCompact = false,
  extraDescribedBy,
  className,
  children,
}: FormFieldProps) {
  const generatedId = useId();
  const controlId = id ?? generatedId;
  const hintId = `${controlId}-hint`;
  const hintTrailingId = `${controlId}-hint-trailing`;
  const errorId = `${controlId}-error`;
  const hasHint = hint !== undefined && hint !== null && hint !== false && hint !== '';
  const hasHintTrailing =
    hintTrailing !== undefined &&
    hintTrailing !== null &&
    hintTrailing !== false &&
    hintTrailing !== '';
  const hasError = Boolean(error);

  const describedBy = mergeDescribedBy(
    extraDescribedBy,
    hasHint && hintId,
    hasHintTrailing && hintTrailingId,
    hasError && errorId,
  );

  const hasLabel = label !== undefined && label !== null && label !== false && label !== '';

  const labelElement = hasLabel ? (
    <label
      htmlFor={controlId}
      className={
        srOnlyLabel
          ? 'sr-only'
          : layout === 'row'
            ? (labelClassName ?? 'text-xs text-slate-600')
            : layout === 'inline'
              ? cx('text-xs font-medium text-slate-700', labelClassName)
              : cx('block text-xs font-medium text-slate-700', labelClassName)
      }
    >
      {label}
    </label>
  ) : null;

  const controlElement = children({
    id: controlId,
    invalid: hasError,
    'aria-invalid': hasError ? true : undefined,
    'aria-describedby': describedBy,
  });

  const hintElement = hasHintTrailing ? (
    <div
      className={cx(
        'mt-1.5 flex items-center justify-between gap-2 text-[11px] text-slate-600',
        hintContainerClassName,
      )}
    >
      {hasHint && (
        <span id={hintId} data-testid={hintTestId} className={hintClassName}>
          {hint}
        </span>
      )}
      <span id={hintTrailingId} className={cx('shrink-0 tabular-nums', hintTrailingClassName)}>
        {hintTrailing}
      </span>
    </div>
  ) : hasHint ? (
    layout === 'inline' ? (
      <span
        id={hintId}
        data-testid={hintTestId}
        className={cx('text-[11px] text-slate-600', hintClassName)}
      >
        {hint}
      </span>
    ) : (
      <p
        id={hintId}
        data-testid={hintTestId}
        className={
          layout === 'row'
            ? cx('text-[11px] text-slate-600', hintClassName)
            : cx('mt-1 text-[11px] text-slate-500', hintClassName)
        }
      >
        {hint}
      </p>
    )
  ) : null;

  return (
    <div className={className}>
      {layout === 'row' ? (
        <div className={controlRowClassName ?? 'flex items-center justify-between gap-3'}>
          {labelElement}
          {controlElement}
        </div>
      ) : (
        <>
          {labelElement}
          {controlElement}
        </>
      )}
      <FieldError id={errorId} error={error} live={errorLive} compact={errorCompact} />
      {hintElement}
    </div>
  );
}

/**
 * Synchronously moves focus to a form control by ID, or to the first enabled focusable control
 * inside a container (such as a `<fieldset>` or `role="group"`).
 */
export function focusFieldById(id: string): boolean {
  const target = document.getElementById(id);
  if (!target) return false;
  if (
    target instanceof HTMLInputElement ||
    target instanceof HTMLSelectElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLButtonElement
  ) {
    if (!target.disabled) {
      target.focus();
      return true;
    }
  }
  const focusable = target.querySelector<HTMLElement>(
    'input:not(:disabled), select:not(:disabled), textarea:not(:disabled), button:not(:disabled), [tabindex]:not([tabindex="-1"])',
  );
  if (focusable) {
    focusable.focus();
    return true;
  }
  if (target.tabIndex >= 0 || target.hasAttribute('tabindex')) {
    target.focus();
    return true;
  }
  return false;
}

interface CheckboxGroupContextValue {
  hasError: boolean;
  errorId: string;
  disabled: boolean;
}

const CheckboxGroupContext = createContext<CheckboxGroupContextValue | null>(null);

export interface CheckboxGroupProps extends Omit<
  ComponentPropsWithRef<'fieldset'>,
  'aria-invalid'
> {
  /** Visible (or visually hidden when `srOnlyLegend` is true) legend for the checkbox group. */
  legend: ReactNode;
  legendClassName?: string;
  srOnlyLegend?: boolean;
  /** Optional content rendered after the legend and before the error slot when `errorPlacement="top"`. */
  header?: ReactNode;
  /** Optional inline validation error rendered via `FieldError` and propagated to enabled child `Checkbox` inputs. */
  error?: string | null;
  /** Optional explicit error element ID; defaults to a stable `useId()` value. */
  errorId?: string;
  /** Live-region politeness for `FieldError` (`'alert'` for submit-time, `'polite'` for keystroke-time). */
  errorLive?: 'alert' | 'polite';
  /** Where to render `FieldError` relative to `children`: `'bottom'` (default) or `'top'`. */
  errorPlacement?: 'top' | 'bottom';
  /** Optional classes applied to `FieldError`. */
  errorClassName?: string;
  children?: ReactNode;
}

/**
 * Shared accessible checkbox-group wrapper that renders a native `<fieldset>` + `<legend>`
 * (WCAG 2.2 H71) without setting disallowed `aria-invalid` on `<fieldset>` (SC 4.1.2).
 * Active validation errors are rendered via `FieldError` and propagated through context to every
 * enabled descendant `Checkbox` (`aria-invalid="true"` + merged `aria-describedby`), while keeping
 * disabled checkboxes free of error attributes.
 */
export function CheckboxGroup({
  legend,
  legendClassName,
  srOnlyLegend = false,
  header,
  error,
  errorId,
  errorLive = 'alert',
  errorPlacement = 'bottom',
  errorClassName,
  disabled,
  'aria-describedby': ariaDescribedBy,
  className,
  children,
  ...props
}: CheckboxGroupProps) {
  const generatedId = useId();
  const resolvedErrorId = errorId ?? `${generatedId}-error`;
  const hasError = Boolean(error);

  const resolvedDescribedBy = mergeDescribedBy(ariaDescribedBy, hasError && resolvedErrorId);

  const contextValue = useMemo<CheckboxGroupContextValue>(
    () => ({
      hasError,
      errorId: resolvedErrorId,
      disabled: Boolean(disabled),
    }),
    [hasError, resolvedErrorId, disabled],
  );

  const errorNode = (
    <FieldError id={resolvedErrorId} error={error} live={errorLive} className={errorClassName} />
  );

  return (
    <CheckboxGroupContext value={contextValue}>
      <fieldset
        {...props}
        disabled={disabled}
        aria-describedby={resolvedDescribedBy}
        className={className}
      >
        <legend className={srOnlyLegend ? 'sr-only' : legendClassName}>{legend}</legend>
        {header}
        {errorPlacement === 'top' && errorNode}
        {children}
        {errorPlacement === 'bottom' && errorNode}
      </fieldset>
    </CheckboxGroupContext>
  );
}

/**
 * Synchronously moves focus to the first enabled `<input type="checkbox">` inside a container
 * (or element referenced by ID), skipping earlier non-checkbox controls such as preset buttons
 * and disabled checkboxes.
 */
export function focusFirstCheckbox(target: ParentNode | string | null | undefined): boolean {
  const container = typeof target === 'string' ? document.getElementById(target) : target;
  if (!container) return false;
  const checkboxes = container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
  for (const checkbox of checkboxes) {
    if (
      !checkbox.disabled &&
      checkbox.getAttribute('aria-disabled') !== 'true' &&
      !checkbox.closest('fieldset[disabled]')
    ) {
      checkbox.focus();
      return true;
    }
  }
  return false;
}

const TOOLTIP_VIEWPORT_MARGIN = 8;
const TOOLTIP_GAP = 6;
const TOOLTIP_HOVER_CLOSE_DELAY_MS = 150;

function useDisabledReasonTooltip(showReason: boolean, trimmedReason: string) {
  const reasonId = useId();
  const triggerRef = useRef<HTMLElement | null>(null);
  const tooltipRef = useRef<HTMLDivElement | null>(null);
  const hoverTimerRef = useRef<number | null>(null);
  const isFocusedRef = useRef(false);
  const isHoveredRef = useRef(false);
  const [tooltipOpen, setTooltipOpen] = useState(false);

  const isTooltipVisible = showReason && tooltipOpen;

  const clearHoverTimer = useCallback(() => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  }, []);

  const openTooltip = useCallback(() => {
    if (showReason) {
      clearHoverTimer();
      setTooltipOpen(true);
    }
  }, [clearHoverTimer, showReason]);

  const dismissTooltip = useCallback(() => {
    clearHoverTimer();
    setTooltipOpen(false);
  }, [clearHoverTimer]);

  const scheduleHoverClose = useCallback(() => {
    clearHoverTimer();
    hoverTimerRef.current = window.setTimeout(() => {
      hoverTimerRef.current = null;
      if (!isFocusedRef.current && !isHoveredRef.current) {
        setTooltipOpen(false);
      }
    }, TOOLTIP_HOVER_CLOSE_DELAY_MS);
  }, [clearHoverTimer]);

  const updateTooltipPosition = useCallback(() => {
    const triggerEl = triggerRef.current;
    const tooltipEl = tooltipRef.current;
    if (!triggerEl || !tooltipEl) return;

    const triggerRect = triggerEl.getBoundingClientRect();
    const tooltipRect = tooltipEl.getBoundingClientRect();
    const tooltipWidth = tooltipRect.width > 0 ? tooltipRect.width : 220;
    const tooltipHeight = tooltipRect.height > 0 ? tooltipRect.height : 36;

    const preferredLeft =
      triggerRect.right - tooltipWidth >= TOOLTIP_VIEWPORT_MARGIN &&
      triggerRect.left + tooltipWidth > window.innerWidth - TOOLTIP_VIEWPORT_MARGIN
        ? triggerRect.right - tooltipWidth
        : triggerRect.left;
    const maxLeft = Math.max(
      TOOLTIP_VIEWPORT_MARGIN,
      window.innerWidth - tooltipWidth - TOOLTIP_VIEWPORT_MARGIN,
    );
    const left = Math.min(Math.max(TOOLTIP_VIEWPORT_MARGIN, preferredLeft), maxLeft);

    const aboveTop = triggerRect.top - tooltipHeight - TOOLTIP_GAP;
    const belowTop = triggerRect.bottom + TOOLTIP_GAP;
    const maxTop = Math.max(
      TOOLTIP_VIEWPORT_MARGIN,
      window.innerHeight - tooltipHeight - TOOLTIP_VIEWPORT_MARGIN,
    );
    const top = aboveTop >= TOOLTIP_VIEWPORT_MARGIN ? aboveTop : Math.min(belowTop, maxTop);

    tooltipEl.style.left = `${left}px`;
    tooltipEl.style.top = `${top}px`;
  }, []);

  useLayoutEffect(() => {
    if (!isTooltipVisible) return;
    updateTooltipPosition();
  }, [isTooltipVisible, trimmedReason, updateTooltipPosition]);

  useEffect(() => {
    if (!isTooltipVisible) return;

    const handleDocumentKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        dismissTooltip();
      }
    };

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (triggerRef.current?.contains(target) || tooltipRef.current?.contains(target)) {
        return;
      }
      isHoveredRef.current = false;
      dismissTooltip();
    };

    document.addEventListener('keydown', handleDocumentKeyDown);
    document.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('scroll', updateTooltipPosition, { passive: true, capture: true });
    window.addEventListener('resize', updateTooltipPosition, { passive: true });

    return () => {
      document.removeEventListener('keydown', handleDocumentKeyDown);
      document.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('scroll', updateTooltipPosition, true);
      window.removeEventListener('resize', updateTooltipPosition);
    };
  }, [isTooltipVisible, dismissTooltip, updateTooltipPosition]);

  useEffect(() => {
    return () => {
      clearHoverTimer();
    };
  }, [clearHoverTimer]);

  const handleTriggerFocus = useCallback(() => {
    isFocusedRef.current = true;
    openTooltip();
  }, [openTooltip]);

  const handleTriggerBlur = useCallback(() => {
    isFocusedRef.current = false;
    if (!isHoveredRef.current) {
      dismissTooltip();
    }
  }, [dismissTooltip]);

  const handleTriggerMouseEnter = useCallback(() => {
    isHoveredRef.current = true;
    openTooltip();
  }, [openTooltip]);

  const handleTriggerMouseLeave = useCallback(() => {
    isHoveredRef.current = false;
    if (!isFocusedRef.current) {
      scheduleHoverClose();
    }
  }, [scheduleHoverClose]);

  const handleTooltipMouseEnter = useCallback(() => {
    isHoveredRef.current = true;
    clearHoverTimer();
  }, [clearHoverTimer]);

  const handleTooltipMouseLeave = useCallback(() => {
    isHoveredRef.current = false;
    if (!isFocusedRef.current) {
      scheduleHoverClose();
    }
  }, [scheduleHoverClose]);

  return {
    reasonId,
    triggerRef,
    tooltipRef,
    isTooltipVisible,
    openTooltip,
    dismissTooltip,
    handleTriggerFocus,
    handleTriggerBlur,
    handleTriggerMouseEnter,
    handleTriggerMouseLeave,
    handleTooltipMouseEnter,
    handleTooltipMouseLeave,
  };
}

function DisabledReasonTooltipPortal({
  showReason,
  isTooltipVisible,
  reasonId,
  trimmedReason,
  tooltipRef,
  onMouseEnter,
  onMouseLeave,
}: {
  showReason: boolean;
  isTooltipVisible: boolean;
  reasonId: string;
  trimmedReason: string;
  tooltipRef: React.RefObject<HTMLDivElement | null>;
  onMouseEnter: () => void;
  onMouseLeave: () => void;
}) {
  if (!showReason || typeof document === 'undefined') {
    return null;
  }

  return createPortal(
    isTooltipVisible ? (
      <div
        ref={tooltipRef}
        id={reasonId}
        role="tooltip"
        onMouseEnter={onMouseEnter}
        onMouseLeave={onMouseLeave}
        style={{
          position: 'fixed',
          top: TOOLTIP_VIEWPORT_MARGIN,
          left: TOOLTIP_VIEWPORT_MARGIN,
        }}
        className="z-[70] max-w-xs rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-left text-xs font-normal leading-snug text-slate-700 shadow-lg"
      >
        {trimmedReason}
      </div>
    ) : (
      <span id={reasonId} hidden>
        {trimmedReason}
      </span>
    ),
    document.body,
  );
}

export interface CheckboxProps extends Omit<ComponentPropsWithRef<'input'>, 'type'> {
  /** Marks the checkbox invalid with `aria-invalid="true"` and a rose error border/ring. */
  invalid?: boolean;
  /**
   * Plain-language explanation surfaced via `aria-disabled="true"` and an accessible
   * `aria-describedby` tooltip when `disabled` is true, keeping the checkbox keyboard-focusable.
   */
  disabledReason?: string;
  /**
   * Wraps the 16x16px native checkbox in a centered 24x24 CSS pixel clickable `<label>` hit
   * target (WCAG 2.2 SC 2.5.8 / Technique C42). Use for standalone checkboxes that are not already
   * enclosed in an outer `<label>`.
   */
  minTargetSize?: boolean;
  /** Optional classes applied to the 24x24 `<label>` wrapper when `minTargetSize` is enabled. */
  wrapperClassName?: string;
}

/**
 * Shared native checkbox that preserves `appearance: auto` and the global
 * `accent-color: var(--md-primary)` while applying the `--md-outline` border token.
 * When rendered inside a `CheckboxGroup` with an active error, enabled checkboxes automatically
 * receive `aria-invalid="true"` and merge the group's error ID into `aria-describedby`.
 * Pass `minTargetSize` for standalone checkboxes (not already inside a `<label>`) to wrap the
 * 16x16px input in a 24x24 CSS pixel clickable `<label>` target (WCAG 2.2 SC 2.5.8 / C42).
 */
export function Checkbox({
  invalid = false,
  disabledReason,
  minTargetSize = false,
  wrapperClassName,
  className,
  disabled,
  title,
  'aria-invalid': ariaInvalid,
  'aria-describedby': ariaDescribedBy,
  'aria-disabled': ariaDisabledProp,
  onClick,
  onChange,
  onKeyDown,
  onFocus,
  onBlur,
  onMouseEnter,
  onMouseLeave,
  ref,
  ...props
}: CheckboxProps) {
  const group = useContext(CheckboxGroupContext);
  const trimmedReason = disabledReason?.trim() ?? '';
  const isSoftDisabled = Boolean(disabled && trimmedReason.length > 0 && !group?.disabled);
  const isNativeDisabled = Boolean(disabled && !isSoftDisabled);
  const isDisabled = Boolean(disabled || group?.disabled);
  const showReason = isSoftDisabled;
  const applyGroupError = Boolean(group?.hasError && !isDisabled);

  const {
    reasonId,
    triggerRef,
    tooltipRef,
    isTooltipVisible,
    openTooltip,
    dismissTooltip,
    handleTriggerFocus,
    handleTriggerBlur,
    handleTriggerMouseEnter,
    handleTriggerMouseLeave,
    handleTooltipMouseEnter,
    handleTooltipMouseLeave,
  } = useDisabledReasonTooltip(showReason, trimmedReason);

  const setInputRef = useCallback(
    (node: HTMLInputElement | null) => {
      if (!minTargetSize) {
        triggerRef.current = node;
      }
      if (typeof ref === 'function') {
        ref(node);
      } else if (ref) {
        ref.current = node;
      }
    },
    [minTargetSize, ref, triggerRef],
  );

  const setLabelRef = useCallback(
    (node: HTMLLabelElement | null) => {
      if (minTargetSize) {
        triggerRef.current = node;
      }
    },
    [minTargetSize, triggerRef],
  );

  const resolvedAriaInvalid = invalid
    ? true
    : ariaInvalid !== undefined
      ? ariaInvalid
      : applyGroupError
        ? true
        : undefined;
  const isInvalid = Boolean(
    resolvedAriaInvalid !== undefined &&
    resolvedAriaInvalid !== false &&
    resolvedAriaInvalid !== 'false',
  );

  const resolvedAriaDescribedBy = mergeDescribedBy(
    ariaDescribedBy,
    applyGroupError && group?.errorId,
    showReason && reasonId,
  );
  const resolvedTitle = showReason ? (title ?? trimmedReason) : title;

  const handleClick: ComponentPropsWithRef<'input'>['onClick'] = (event) => {
    if (isSoftDisabled) {
      event.preventDefault();
      event.stopPropagation();
      openTooltip();
      return;
    }
    onClick?.(event);
  };

  const handleChange: ComponentPropsWithRef<'input'>['onChange'] = (event) => {
    if (isSoftDisabled) {
      event.preventDefault();
      return;
    }
    onChange?.(event);
  };

  const handleKeyDown: ComponentPropsWithRef<'input'>['onKeyDown'] = (event) => {
    if (event.key === 'Escape' && isTooltipVisible) {
      event.preventDefault();
      event.stopPropagation();
      dismissTooltip();
      return;
    }
    if (isSoftDisabled && (event.key === ' ' || event.key === 'Enter')) {
      event.preventDefault();
      event.stopPropagation();
      openTooltip();
      return;
    }
    onKeyDown?.(event);
  };

  const handleFocus: ComponentPropsWithRef<'input'>['onFocus'] = (event) => {
    handleTriggerFocus();
    onFocus?.(event);
  };

  const handleBlur: ComponentPropsWithRef<'input'>['onBlur'] = (event) => {
    handleTriggerBlur();
    onBlur?.(event);
  };

  const handleInputMouseEnter: ComponentPropsWithRef<'input'>['onMouseEnter'] = (event) => {
    if (!minTargetSize) {
      handleTriggerMouseEnter();
    }
    onMouseEnter?.(event);
  };

  const handleInputMouseLeave: ComponentPropsWithRef<'input'>['onMouseLeave'] = (event) => {
    if (!minTargetSize) {
      handleTriggerMouseLeave();
    }
    onMouseLeave?.(event);
  };

  const input = (
    <input
      {...props}
      ref={setInputRef}
      type="checkbox"
      disabled={isNativeDisabled}
      title={minTargetSize ? undefined : resolvedTitle}
      aria-disabled={isSoftDisabled ? true : ariaDisabledProp}
      aria-invalid={resolvedAriaInvalid}
      aria-describedby={resolvedAriaDescribedBy}
      onClick={onClick || isSoftDisabled ? handleClick : undefined}
      onChange={onChange || isSoftDisabled ? handleChange : undefined}
      onKeyDown={onKeyDown || isSoftDisabled || showReason ? handleKeyDown : undefined}
      onFocus={onFocus || showReason ? handleFocus : undefined}
      onBlur={onBlur || showReason ? handleBlur : undefined}
      onMouseEnter={
        onMouseEnter || (!minTargetSize && showReason) ? handleInputMouseEnter : undefined
      }
      onMouseLeave={
        onMouseLeave || (!minTargetSize && showReason) ? handleInputMouseLeave : undefined
      }
      className={cx(
        'h-4 w-4 shrink-0 rounded border accent-primary focus-ring-visible disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50',
        isInvalid ? INVALID_BORDER_CLASS : VALID_BORDER_CLASS,
        className,
      )}
    />
  );

  const tooltip = (
    <DisabledReasonTooltipPortal
      showReason={showReason}
      isTooltipVisible={isTooltipVisible}
      reasonId={reasonId}
      trimmedReason={trimmedReason}
      tooltipRef={tooltipRef}
      onMouseEnter={handleTooltipMouseEnter}
      onMouseLeave={handleTooltipMouseLeave}
    />
  );

  if (!minTargetSize) {
    return (
      <>
        {input}
        {tooltip}
      </>
    );
  }

  return (
    <>
      <label
        ref={setLabelRef}
        title={resolvedTitle}
        onMouseEnter={showReason ? handleTriggerMouseEnter : undefined}
        onMouseLeave={showReason ? handleTriggerMouseLeave : undefined}
        className={cx(
          'inline-flex shrink-0 items-center justify-center',
          MIN_TARGET_SIZE_CLASS,
          isDisabled ? 'cursor-not-allowed' : 'cursor-pointer',
          wrapperClassName,
        )}
      >
        {input}
      </label>
      {tooltip}
    </>
  );
}

type ButtonSize = 'sm' | 'md' | 'lg';

const BUTTON_SIZES: Record<ButtonSize, string> = {
  sm: 'min-h-7 px-3 py-1 text-xs leading-4',
  md: 'min-h-9 px-4 py-2 text-xs leading-4',
  lg: 'min-h-10 px-5 py-2.5 text-sm leading-5',
};

const ICON_ONLY_BUTTON_SIZES: Record<ButtonSize, string> = {
  sm: 'h-7 w-7 p-0 text-xs',
  md: 'h-8 w-8 p-0 text-xs',
  lg: 'h-10 w-10 p-0 text-sm',
};

export interface SoftDisableProps {
  /** True while the mutation or async action triggered by this control is in flight. */
  pending?: boolean;
  /**
   * When `true` (default), keeps the control focusable while `pending` (using `aria-disabled="true"`
   * instead of native `disabled`) so activating the control does not drop keyboard focus.
   * Pass `false` to opt into native `disabled` while pending.
   */
  preserveFocusWhenPending?: boolean;
  /** Plain-language explanation surfaced via `title` and `aria-describedby` when disabled. */
  disabledReason?: string;
  /**
   * Accessible name (`aria-label`) applied while `pending` is true so the accessible name
   * stays aligned with the visible pending label (WCAG 2.2 SC 2.5.3 / SC 4.1.2).
   */
  pendingAriaLabel?: string;
}

const SOFT_DISABLE_CLASSES =
  'disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50';

type SoftDisabledButtonProps = ComponentPropsWithRef<'button'> & SoftDisableProps;

export function SoftDisabledButton({
  type = 'button',
  pending = false,
  preserveFocusWhenPending = true,
  pendingAriaLabel,
  disabled,
  disabledReason,
  title,
  'aria-label': ariaLabel,
  'aria-describedby': ariaDescribedBy,
  'aria-disabled': ariaDisabledProp,
  'aria-busy': ariaBusyProp,
  onClick,
  onKeyDown,
  onFocus,
  onBlur,
  onMouseEnter,
  onMouseLeave,
  ref,
  className,
  ...props
}: SoftDisabledButtonProps) {
  const trimmedReason = disabledReason?.trim() ?? '';
  const isPendingSoftDisabled = Boolean(preserveFocusWhenPending && pending);
  const isReasonSoftDisabled = Boolean(
    disabled && trimmedReason.length > 0 && !isPendingSoftDisabled,
  );
  const isSoftDisabled = isPendingSoftDisabled || isReasonSoftDisabled;
  const isNativeDisabled = Boolean((disabled || pending) && !isSoftDisabled);
  const showReason = isReasonSoftDisabled;

  const {
    reasonId,
    triggerRef,
    tooltipRef,
    isTooltipVisible,
    openTooltip,
    dismissTooltip,
    handleTriggerFocus,
    handleTriggerBlur,
    handleTriggerMouseEnter,
    handleTriggerMouseLeave,
    handleTooltipMouseEnter,
    handleTooltipMouseLeave,
  } = useDisabledReasonTooltip(showReason, trimmedReason);

  const describedBy = mergeDescribedBy(ariaDescribedBy, showReason && reasonId);

  const setButtonRef = useCallback(
    (node: HTMLButtonElement | null) => {
      triggerRef.current = node;
      if (typeof ref === 'function') {
        ref(node);
      } else if (ref) {
        ref.current = node;
      }
    },
    [ref, triggerRef],
  );

  const handleClick: ComponentPropsWithRef<'button'>['onClick'] = (event) => {
    if (isSoftDisabled) {
      event.preventDefault();
      event.stopPropagation();
      openTooltip();
      return;
    }
    onClick?.(event);
  };

  const handleKeyDown: ComponentPropsWithRef<'button'>['onKeyDown'] = (event) => {
    if (event.key === 'Escape' && isTooltipVisible) {
      event.preventDefault();
      event.stopPropagation();
      dismissTooltip();
      return;
    }
    if (isSoftDisabled && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    onKeyDown?.(event);
  };

  const handleFocus: ComponentPropsWithRef<'button'>['onFocus'] = (event) => {
    handleTriggerFocus();
    onFocus?.(event);
  };

  const handleBlur: ComponentPropsWithRef<'button'>['onBlur'] = (event) => {
    handleTriggerBlur();
    onBlur?.(event);
  };

  const handleMouseEnter: ComponentPropsWithRef<'button'>['onMouseEnter'] = (event) => {
    handleTriggerMouseEnter();
    onMouseEnter?.(event);
  };

  const handleMouseLeave: ComponentPropsWithRef<'button'>['onMouseLeave'] = (event) => {
    handleTriggerMouseLeave();
    onMouseLeave?.(event);
  };

  return (
    <>
      <button
        {...props}
        ref={setButtonRef}
        type={type}
        disabled={isNativeDisabled}
        aria-label={pending && pendingAriaLabel ? pendingAriaLabel : ariaLabel}
        aria-disabled={isSoftDisabled ? true : ariaDisabledProp}
        aria-busy={pending ? true : ariaBusyProp}
        onClick={onClick || isSoftDisabled ? handleClick : undefined}
        onKeyDown={onKeyDown || isSoftDisabled || showReason ? handleKeyDown : undefined}
        onFocus={onFocus || showReason ? handleFocus : undefined}
        onBlur={onBlur || showReason ? handleBlur : undefined}
        onMouseEnter={onMouseEnter || showReason ? handleMouseEnter : undefined}
        onMouseLeave={onMouseLeave || showReason ? handleMouseLeave : undefined}
        title={showReason ? (title ?? trimmedReason) : title}
        aria-describedby={describedBy}
        className={cx(SOFT_DISABLE_CLASSES, className)}
      />
      <DisabledReasonTooltipPortal
        showReason={showReason}
        isTooltipVisible={isTooltipVisible}
        reasonId={reasonId}
        trimmedReason={trimmedReason}
        tooltipRef={tooltipRef}
        onMouseEnter={handleTooltipMouseEnter}
        onMouseLeave={handleTooltipMouseLeave}
      />
    </>
  );
}

type OutlinedButtonTone = 'neutral' | 'primary' | 'warning' | 'danger';

export interface OutlinedButtonProps extends ComponentPropsWithRef<'button'>, SoftDisableProps {
  tone?: OutlinedButtonTone;
  /** Standard Material 3 button size token (`'sm'`, `'md'`, `'lg'`). Defaults to `'md'`. */
  size?: ButtonSize;
  /** Renders a circular icon-only pill with equal width/height and zero padding. */
  iconOnly?: boolean;
}

const OUTLINED_BUTTON_TONES: Record<OutlinedButtonTone, string> = {
  neutral: 'border border-outline bg-white text-slate-700 hover:bg-slate-50',
  primary: 'border border-primary bg-white text-indigo-700 hover:bg-indigo-50',
  warning: 'border border-amber-600 bg-white text-amber-900 hover:bg-amber-100',
  danger: 'border border-rose-600 bg-white text-rose-700 hover:bg-rose-50',
};

/**
 * Shared outlined `<button>` with canonical Material 3 pill (`rounded-full`) shape, typed `size`,
 * `font-medium` weight, and a >= 3:1 contrast border in light and dark themes.
 * Defaults to `type="button"`, preserves keyboard focus while `pending` by default
 * (`aria-disabled="true"` + `aria-busy="true"`), and preserves the global 2px `--md-primary`
 * `:focus-visible` ring.
 */
export function OutlinedButton({
  tone = 'neutral',
  size = 'md',
  iconOnly = false,
  className,
  ...props
}: OutlinedButtonProps) {
  return (
    <SoftDisabledButton
      {...props}
      className={cx(
        'inline-flex items-center justify-center gap-1.5 rounded-full font-medium transition-colors',
        OUTLINED_BUTTON_TONES[tone],
        iconOnly ? ICON_ONLY_BUTTON_SIZES[size] : BUTTON_SIZES[size],
        className,
      )}
    />
  );
}

export interface ClearableTextInputProps extends Omit<TextInputProps, 'value'> {
  /** Controlled input value. The clear button is rendered when non-empty and editable. */
  value: string;
  /** Explicit accessible name (`aria-label`) for the side-by-side clear button. */
  clearLabel: string;
  /** Called when the operator activates the clear button. */
  onClear: () => void;
  /** Optional override controlling whether the clear button renders when editable. Defaults to `value.length > 0`. */
  showClear?: boolean;
  /** Size of the side-by-side clear button (`'sm'` = 28x28px, `'md'` = 32x32px). Defaults to `'sm'` when `clearButtonContent` is set, otherwise `'md'`. */
  clearButtonSize?: 'sm' | 'md';
  /** Optional decorative leading icon rendered inside the left side of the input (e.g. `Search`). */
  leadingIcon?: ReactNode;
  /** Optional visible label or icon inside the clear button. Defaults to an `X` icon. */
  clearButtonContent?: ReactNode;
  /** Optional classes applied to the outer flex container. */
  containerClassName?: string;
  /** Optional classes merged onto the side-by-side clear `OutlinedButton`. */
  clearButtonClassName?: string;
  /** Optional sibling elements rendered alongside the input (e.g. `<datalist>`). */
  children?: ReactNode;
}

/**
 * Shared text input paired with a side-by-side `OutlinedButton` clear control (>= 24x24 CSS px,
 * WCAG 2.2 SC 2.5.8 / C42) and automatic `useDismissFocusRestore` focus return to the input when
 * the clear button unmounts (WCAG 2.2 SC 2.4.3 / G59).
 */
export function ClearableTextInput({
  value,
  clearLabel,
  onClear,
  showClear,
  clearButtonSize,
  leadingIcon,
  clearButtonContent,
  containerClassName,
  clearButtonClassName,
  className,
  disabled,
  readOnly,
  ref,
  children,
  ...props
}: ClearableTextInputProps) {
  const internalInputRef = useRef<HTMLInputElement | null>(null);
  const setInputRef = useCallback(
    (node: HTMLInputElement | null) => {
      internalInputRef.current = node;
      if (typeof ref === 'function') {
        ref(node);
      } else if (ref) {
        ref.current = node;
      }
    },
    [ref],
  );

  const showClearButton = (showClear ?? value.length > 0) && !disabled && !readOnly;
  const resolvedClearButtonSize = clearButtonSize ?? (clearButtonContent ? 'sm' : 'md');
  const armFocusRestore = useDismissFocusRestore({
    isVisible: showClearButton,
    returnFocusRef: internalInputRef,
  });

  const handleClear = () => {
    armFocusRestore();
    onClear();
  };

  return (
    <div className={cx('flex items-center gap-1.5', containerClassName)}>
      {leadingIcon ? (
        <div className="relative min-w-0 flex-1">
          <span
            aria-hidden="true"
            className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-500"
          >
            {leadingIcon}
          </span>
          <TextInput
            {...props}
            ref={setInputRef}
            value={value}
            disabled={disabled}
            readOnly={readOnly}
            className={cx('w-full pl-8', className)}
          />
        </div>
      ) : (
        <TextInput
          {...props}
          ref={setInputRef}
          value={value}
          disabled={disabled}
          readOnly={readOnly}
          className={cx('min-w-0 flex-1', className)}
        />
      )}
      {showClearButton && (
        <OutlinedButton
          size={resolvedClearButtonSize}
          iconOnly={!clearButtonContent}
          onClick={handleClear}
          aria-label={clearLabel}
          className={cx(
            'shrink-0',
            resolvedClearButtonSize === 'sm' ? 'min-h-7 min-w-7' : 'min-h-8 min-w-8',
            clearButtonClassName,
          )}
        >
          {clearButtonContent ?? <X className="h-3.5 w-3.5" aria-hidden="true" />}
        </OutlinedButton>
      )}
      {children}
    </div>
  );
}

type ActionButtonTone =
  | 'primary'
  | 'success'
  | 'danger'
  | 'outlined'
  | 'outlined-primary'
  | 'outlined-warning'
  | 'outlined-danger'
  | 'soft-success'
  | 'soft-danger';

export interface ActionButtonProps extends ComponentPropsWithRef<'button'>, SoftDisableProps {
  /** Visual tone for the action button. Defaults to `'primary'`. */
  tone?: ActionButtonTone;
  /** Standard Material 3 button size token (`'sm'`, `'md'`, `'lg'`). Defaults to `'md'`. */
  size?: ButtonSize;
  /** Renders a circular icon-only pill with equal width/height and zero padding. */
  iconOnly?: boolean;
  /** Replacement label shown alongside the spinner while `pending` is true. */
  pendingLabel?: string;
  /** Optional leading icon rendered when not pending. */
  icon?: ReactNode;
}

const ACTION_BUTTON_TONES: Record<ActionButtonTone, string> = {
  primary: 'bg-indigo-600 text-white hover:bg-indigo-700',
  success: 'bg-emerald-600 text-white hover:bg-emerald-700',
  danger: 'bg-rose-600 text-white hover:bg-rose-700',
  outlined: OUTLINED_BUTTON_TONES.neutral,
  'outlined-primary': OUTLINED_BUTTON_TONES.primary,
  'outlined-warning': OUTLINED_BUTTON_TONES.warning,
  'outlined-danger': OUTLINED_BUTTON_TONES.danger,
  'soft-success': 'border border-emerald-600 bg-emerald-50 text-emerald-800 hover:bg-emerald-100',
  'soft-danger': 'border border-rose-600 bg-rose-50 text-rose-800 hover:bg-rose-100',
};

/**
 * Shared mutation/action button with canonical Material 3 pill (`rounded-full`) shape, typed `size`,
 * `font-medium` weight, built-in pending spinner, `pendingLabel`, `aria-busy`, consistent disabled
 * opacity/cursor classes, and >= 3:1 contrast across solid and outlined tones.
 */
export function ActionButton({
  tone = 'primary',
  size = 'md',
  iconOnly = false,
  pending = false,
  pendingLabel,
  pendingAriaLabel,
  'aria-label': ariaLabel,
  icon,
  children,
  className,
  ...props
}: ActionButtonProps) {
  const resolvedAriaLabel = pending && pendingLabel && !pendingAriaLabel ? undefined : ariaLabel;
  const labelContent = pending && pendingLabel ? pendingLabel : children;

  return (
    <SoftDisabledButton
      {...props}
      pending={pending}
      aria-label={resolvedAriaLabel}
      pendingAriaLabel={pendingAriaLabel}
      className={cx(
        'inline-flex items-center justify-center gap-1.5 rounded-full font-medium transition-colors',
        ACTION_BUTTON_TONES[tone],
        iconOnly ? ICON_ONLY_BUTTON_SIZES[size] : BUTTON_SIZES[size],
        className,
      )}
    >
      {pending ? (
        <LoaderCircle className="h-3.5 w-3.5 animate-spin shrink-0" aria-hidden="true" />
      ) : (
        icon
      )}
      {labelContent !== undefined && labelContent !== null && labelContent !== false && (
        <span>{labelContent}</span>
      )}
    </SoftDisabledButton>
  );
}

type SwitchSize = 'sm' | 'md';

export interface SwitchProps
  extends
    Omit<ComponentPropsWithRef<'button'>, 'type' | 'role' | 'aria-checked' | 'children'>,
    SoftDisableProps {
  /** Current toggle state, reflected in `aria-checked` and track/thumb styling. */
  checked: boolean;
  /** Visual size preset: `'sm'` (`h-5 w-9`) or `'md'` (`h-6 w-11`). Defaults to `'md'`. */
  size?: SwitchSize;
}

const SWITCH_SIZES: Record<
  SwitchSize,
  { track: string; thumb: string; thumbChecked: string; thumbUnchecked: string }
> = {
  sm: {
    track: 'h-5 w-9',
    thumb: 'h-3 w-3',
    thumbChecked: 'translate-x-4.5',
    thumbUnchecked: 'translate-x-0.5',
  },
  md: {
    track: 'h-6 w-11',
    thumb: 'h-4 w-4',
    thumbChecked: 'translate-x-5.5',
    thumbUnchecked: 'translate-x-0.5',
  },
};

/**
 * Shared Material 3 toggle switch (`<button type="button" role="switch">`) with >= 3:1
 * non-text contrast for both track boundaries and thumb indicators in light and dark themes
 * (WCAG 2.2 SC 1.4.11, Technique G209). Preserves the global 2px `--md-primary` `:focus-visible` ring.
 */
export function Switch({ checked, size = 'md', className, ...props }: SwitchProps) {
  const sizeStyles = SWITCH_SIZES[size];

  return (
    <SoftDisabledButton
      {...props}
      type="button"
      role="switch"
      aria-checked={checked}
      className={cx(
        'relative inline-flex shrink-0 cursor-pointer items-center rounded-full border-2 transition-colors',
        sizeStyles.track,
        checked ? 'border-primary bg-primary' : 'border-outline bg-surface-container-high',
        className,
      )}
    >
      <span
        aria-hidden="true"
        className={cx(
          'pointer-events-none inline-block transform rounded-full transition-transform',
          sizeStyles.thumb,
          checked
            ? cx('bg-on-primary', sizeStyles.thumbChecked)
            : cx('bg-outline', sizeStyles.thumbUnchecked),
        )}
      />
    </SoftDisabledButton>
  );
}

type HeadingLevel = 'page' | 'section' | 'dialog' | 'drawer' | 'card';
type HeadingElement = 'h1' | 'h2' | 'h3' | 'h4' | 'p';

export interface HeadingProps extends ComponentPropsWithRef<'h2'> {
  /** Semantic Material 3 heading scale level (`page`, `section`, `dialog`, `drawer`, `card`). */
  level: HeadingLevel;
  /** HTML element to render. Defaults to `'h1'` for `level="page"` and `'h2'` for other levels. */
  as?: HeadingElement;
}

const HEADING_LEVEL_CLASSES: Record<HeadingLevel, string> = {
  page: 'text-base leading-snug sm:text-heading-page sm:leading-7 font-medium text-on-surface',
  section: 'text-heading-section font-semibold text-on-surface',
  dialog: 'text-heading-dialog font-semibold text-on-surface',
  drawer: 'text-heading-drawer font-semibold text-on-surface',
  card: 'text-heading-card font-semibold text-on-surface',
};

/**
 * Shared Material 3 heading primitive mapping semantic levels (`page`, `section`, `dialog`,
 * `drawer`, `card`) to consistent size, line height, and font weight tokens from `src/index.css`.
 */
export function Heading({ level, as, className, ...props }: HeadingProps) {
  const Tag = as ?? (level === 'page' ? 'h1' : 'h2');
  return <Tag {...props} className={cx(HEADING_LEVEL_CLASSES[level], className)} />;
}

type ReorderButtonsVariant = 'outlined' | 'ghost';

export interface ReorderButtonsProps {
  /** 0-based index of the item in the ordered list. */
  index: number;
  /** Total number of items in the ordered list. */
  totalCount: number;
  /** Accessible name (`aria-label`) for the move-up button (WCAG 2.2 ARIA14). */
  moveUpLabel: string;
  /** Accessible name (`aria-label`) for the move-down button (WCAG 2.2 ARIA14). */
  moveDownLabel: string;
  /**
   * Human-readable item label announced via the persistent polite live region after reordering,
   * e.g. `"Moved Refresh Views to position 1 of 3"` (WCAG 2.2 SC 4.1.3, ARIA22).
   */
  itemLabel: string;
  /** Called with `-1` (up) or `1` (down) when an enabled reorder button is activated. */
  onMove: (delta: -1 | 1) => void;
  /** Disables both reorder buttons (for example, in read-only mode). */
  disabled?: boolean;
  /**
   * Optional `useListReorderFocus` controller for deterministic post-reorder focus management
   * (WCAG 2.2 SC 2.4.3, G59).
   */
  reorderFocus?: Pick<UseListReorderFocusResult, 'getButtonRef' | 'queueReorderFocus'>;
  /** Visual button style matching existing list editors. Defaults to `'ghost'`. */
  variant?: ReorderButtonsVariant;
  /** Optional extra classes merged onto each reorder button. */
  buttonClassName?: string;
  /** Optional `data-testid` for the move-up button. */
  moveUpTestId?: string;
  /** Optional `data-testid` for the move-down button. */
  moveDownTestId?: string;
}

const REORDER_BUTTON_VARIANTS: Record<ReorderButtonsVariant, string> = {
  outlined:
    'rounded-md border border-outline p-1 text-slate-700 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-40',
  ghost:
    'rounded p-1 text-slate-500 hover:bg-slate-200/70 hover:text-slate-800 disabled:opacity-35',
};

/**
 * Shared accessible move-up and move-down buttons for ordered lists.
 *
 * Wires `aria-label` (ARIA14), native boundary `disabled` states, `useListReorderFocus` refs and
 * post-commit focus handoff (WCAG 2.2 SC 2.4.3, G59), and polite `role="status"` announcements via
 * `useLiveAnnounce` (WCAG 2.2 SC 4.1.3, ARIA22).
 */
export function ReorderButtons({
  index,
  totalCount,
  moveUpLabel,
  moveDownLabel,
  itemLabel,
  onMove,
  disabled = false,
  reorderFocus,
  variant = 'ghost',
  buttonClassName,
  moveUpTestId,
  moveDownTestId,
}: ReorderButtonsProps) {
  const announce = useLiveAnnounce();
  const upButtonRef = reorderFocus?.getButtonRef(index, 'up');
  const downButtonRef = reorderFocus?.getButtonRef(index, 'down');
  const classes = cx(REORDER_BUTTON_VARIANTS[variant], buttonClassName);

  const handleMove = (delta: -1 | 1) => {
    const targetIndex = index + delta;
    if (disabled || targetIndex < 0 || targetIndex >= totalCount) return;
    const direction: ReorderDirection = delta === -1 ? 'up' : 'down';
    reorderFocus?.queueReorderFocus(targetIndex, direction);
    onMove(delta);
    announce(`Moved ${itemLabel} to position ${targetIndex + 1} of ${totalCount}`);
  };

  return (
    <>
      <button
        ref={upButtonRef}
        type="button"
        disabled={disabled || index === 0}
        onClick={() => handleMove(-1)}
        aria-label={moveUpLabel}
        data-testid={moveUpTestId}
        className={classes}
      >
        <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
      <button
        ref={downButtonRef}
        type="button"
        disabled={disabled || index >= totalCount - 1}
        onClick={() => handleMove(1)}
        aria-label={moveDownLabel}
        data-testid={moveDownTestId}
        className={classes}
      >
        <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
    </>
  );
}

type CompactPillButtonTone = 'ghost' | 'soft-primary' | 'soft-neutral';
type CompactPillButtonShape = 'pill' | 'rounded';

export interface CompactPillButtonProps extends ComponentPropsWithRef<'button'>, SoftDisableProps {
  /** Visual surface preset for the compact interactive pill or badge. Defaults to `'ghost'`. */
  tone?: CompactPillButtonTone;
  /** Corner shape: `'pill'` (`rounded-full`) or `'rounded'` (`rounded-md`). Defaults to `'pill'`. */
  shape?: CompactPillButtonShape;
}

const COMPACT_PILL_BUTTON_TONES: Record<CompactPillButtonTone, string> = {
  ghost: 'hover:bg-slate-100 hover:text-slate-900',
  'soft-primary': 'bg-indigo-50 text-indigo-700 hover:bg-indigo-100',
  'soft-neutral': 'bg-slate-100 text-slate-700 hover:bg-slate-200',
};

const COMPACT_PILL_BUTTON_SHAPES: Record<CompactPillButtonShape, string> = {
  pill: 'rounded-full',
  rounded: 'rounded-md',
};

/**
 * Shared compact interactive pill/badge `<button>` enforcing a 24x24 CSS pixel minimum pointer
 * target (`min-h-6 min-w-6`, WCAG 2.2 SC 2.5.8 / Technique C42) with native button semantics and
 * the global 2px `--md-primary` `:focus-visible` ring.
 */
export function CompactPillButton({
  tone = 'ghost',
  shape = 'pill',
  className,
  ...props
}: CompactPillButtonProps) {
  return (
    <SoftDisabledButton
      {...props}
      className={cx(
        'inline-flex items-center justify-center gap-1.5 px-2.5 py-1 font-medium transition-colors cursor-pointer focus-ring-visible',
        MIN_TARGET_SIZE_CLASS,
        COMPACT_PILL_BUTTON_SHAPES[shape],
        COMPACT_PILL_BUTTON_TONES[tone],
        className,
      )}
    />
  );
}

type CopyButtonSurface = 'white' | 'subtle';

export interface CopyButtonProps extends Omit<
  ComponentPropsWithRef<'button'>,
  'type' | 'children' | 'onClick'
> {
  /** Text written to the clipboard when activated. */
  value: string;
  /** Optional logical key forwarded to `useCopyFeedback`. */
  copyKey?: string;
  /** Human-readable item description used for live announcements and default status labels. */
  itemLabel: string;
  /** Accessible name when idle. Defaults to `Copy ${itemLabel}`. */
  ariaLabel?: string;
  /** Accessible name after a successful copy. Defaults to `Copied ${itemLabel}`. */
  copiedAriaLabel?: string;
  /** Accessible name after a failed copy. Defaults to `Failed to copy ${itemLabel}`. */
  failedAriaLabel?: string;
  /** Background surface preset (`'white'` or `'subtle'`). Defaults to `'white'`. */
  surface?: CopyButtonSurface;
  /** Enables legacy `document.execCommand('copy')` fallback when Clipboard API is unavailable. Defaults to `true`. */
  allowExecCommandFallback?: boolean;
  /** Resets `'failed'` status back to `'idle'` after the feedback timeout. Defaults to `true`. */
  resetStatusOnTimeout?: boolean;
  /** Optional callback invoked whenever the copy feedback status changes. */
  onStatusChange?: (status: CopyFeedbackStatus) => void;
}

const COPY_BUTTON_SURFACES: Record<CopyButtonSurface, string> = {
  white: 'border-outline bg-white text-slate-700 hover:bg-slate-50',
  subtle: 'border-outline bg-slate-50 text-slate-700 hover:bg-slate-100',
};

/**
 * Shared clipboard copy `<button>` enforcing a 24x24 CSS pixel minimum pointer target
 * (`min-h-6 min-w-6`, WCAG 2.2 SC 2.5.8 / Technique C42). Encapsulates `useCopyFeedback`,
 * polite live-region announcements, status icons, and synchronized `aria-label` updates.
 */
export function CopyButton({
  value,
  copyKey,
  itemLabel,
  ariaLabel,
  copiedAriaLabel,
  failedAriaLabel,
  surface = 'white',
  allowExecCommandFallback = true,
  resetStatusOnTimeout = true,
  onStatusChange,
  className,
  ...props
}: CopyButtonProps) {
  const announce = useLiveAnnounce();
  const onStatusChangeRef = useRef(onStatusChange);
  useEffect(() => {
    onStatusChangeRef.current = onStatusChange;
  }, [onStatusChange]);

  const resolvedIdleAriaLabel = ariaLabel ?? `Copy ${itemLabel}`;
  const resolvedCopiedAriaLabel = copiedAriaLabel ?? `Copied ${itemLabel}`;
  const resolvedFailedAriaLabel = failedAriaLabel ?? `Failed to copy ${itemLabel}`;

  const { status, copy } = useCopyFeedback({
    allowExecCommandFallback,
    resetStatusOnTimeout,
    onSuccess: () => announce(resolvedCopiedAriaLabel),
    onError: () => announce(resolvedFailedAriaLabel),
  });

  useEffect(() => {
    onStatusChangeRef.current?.(status);
  }, [status]);

  const isCopied = status === 'copied';
  const isFailed = status === 'failed';

  return (
    <button
      {...props}
      type="button"
      onClick={() => void copy(value, copyKey)}
      aria-label={
        isCopied
          ? resolvedCopiedAriaLabel
          : isFailed
            ? resolvedFailedAriaLabel
            : resolvedIdleAriaLabel
      }
      className={cx(
        'inline-flex items-center justify-center gap-1 rounded-md border px-2.5 py-1 text-[11px] leading-4 font-medium cursor-pointer focus-ring-visible transition-colors',
        MIN_TARGET_SIZE_CLASS,
        isFailed
          ? 'border-rose-600 bg-rose-50 text-rose-700 hover:bg-rose-100'
          : COPY_BUTTON_SURFACES[surface],
        className,
      )}
    >
      {isCopied ? (
        <Check className="h-3 w-3 shrink-0 text-emerald-700" aria-hidden="true" />
      ) : isFailed ? (
        <CircleExclamationPoint className="h-3 w-3 shrink-0 text-rose-700" aria-hidden="true" />
      ) : (
        <Copy className="h-3 w-3 shrink-0 text-slate-500" aria-hidden="true" />
      )}
      <span>{isCopied ? 'Copied' : isFailed ? 'Copy failed' : 'Copy'}</span>
    </button>
  );
}
