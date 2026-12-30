import type { ComponentPropsWithRef, CSSProperties } from 'react';

type ScrollableRegionAxis = 'x' | 'y' | 'both';

const AXIS_CLASSES: Record<ScrollableRegionAxis, string> = {
  x: 'overflow-x-auto',
  y: 'overflow-y-auto',
  both: 'overflow-auto',
};

function cx(...classes: readonly (string | false | null | undefined)[]): string {
  return classes.filter(Boolean).join(' ');
}

type ScrollableRegionBaseProps = Omit<
  ComponentPropsWithRef<'div'>,
  'role' | 'tabIndex' | 'aria-label' | 'aria-labelledby'
> & {
  /** Scroll overflow direction. Defaults to `'x'` (`overflow-x-auto`). */
  axis?: ScrollableRegionAxis;
  /**
   * Optional vertical scroll-padding offset (`scroll-padding-top`) to keep focused descendants
   * clear of sticky headers inside the scroll container (WCAG 2.2 SC 2.4.11 / Technique C43).
   */
  scrollPaddingTop?: number | string;
  /**
   * Optional horizontal scroll-padding offset (`scroll-padding-left`) to keep focused descendants
   * clear of sticky left columns inside the scroll container (WCAG 2.2 SC 2.4.11 / Technique C43).
   */
  scrollPaddingLeft?: number | string;
};

export type ScrollableRegionProps = ScrollableRegionBaseProps &
  (
    | {
        /** Accessible name for the scrollable landmark region. */
        ariaLabel: string;
        ariaLabelledBy?: never;
      }
    | {
        ariaLabel?: never;
        /** ID reference to a visible heading or label naming the scrollable landmark region. */
        ariaLabelledBy: string;
      }
  );

/**
 * Shared keyboard-focusable scrollable region following WCAG 2.2 SC 2.1.1 (Keyboard / G202),
 * SC 2.4.7 (Focus Visible / C45, G195), SC 2.4.11 (Focus Not Obscured (Minimum) / C43), and
 * SC 1.4.10 (Reflow) for two-dimensional data tables and vertical feeds.
 *
 * Centralizes `tabIndex={0}`, `role="region"`, required accessible naming, `relative` positioning
 * (so `sr-only` and other absolutely positioned descendants stay contained inside the scroll
 * container), optional CSS `scroll-padding` offsets for sticky headers and columns, and the inset
 * `focus-visible:outline-offset-[-2px]` ring so keyboard users can Tab into any overflowing
 * container and scroll with native browser arrow keys.
 */
export function ScrollableRegion({
  axis = 'x',
  ariaLabel,
  ariaLabelledBy,
  scrollPaddingTop,
  scrollPaddingLeft,
  className,
  style,
  ref,
  children,
  ...props
}: ScrollableRegionProps) {
  const mergedStyle: CSSProperties | undefined =
    scrollPaddingTop !== undefined || scrollPaddingLeft !== undefined
      ? {
          ...(scrollPaddingTop !== undefined ? { scrollPaddingTop } : undefined),
          ...(scrollPaddingLeft !== undefined ? { scrollPaddingLeft } : undefined),
          ...style,
        }
      : style;

  return (
    <div
      {...props}
      ref={ref}
      role="region"
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      tabIndex={props.inert ? undefined : 0}
      className={cx(
        'relative',
        AXIS_CLASSES[axis],
        'focus-visible:outline-offset-[-2px]',
        className,
      )}
      style={mergedStyle}
    >
      {children}
    </div>
  );
}
