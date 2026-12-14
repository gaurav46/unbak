import type { ComponentPropsWithRef } from 'react';

export type ScrollableRegionAxis = 'x' | 'y' | 'both';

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
 * SC 2.4.7 (Focus Visible / C45, G195), and SC 1.4.10 (Reflow) for two-dimensional data tables
 * and vertical feeds.
 *
 * Centralizes `tabIndex={0}`, `role="region"`, required accessible naming, and the inset
 * `focus-visible:outline-offset-[-2px]` ring so keyboard users can Tab into any overflowing
 * container and scroll with native browser arrow keys.
 */
export function ScrollableRegion({
  axis = 'x',
  ariaLabel,
  ariaLabelledBy,
  className,
  ref,
  children,
  ...props
}: ScrollableRegionProps) {
  return (
    <div
      {...props}
      ref={ref}
      role="region"
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Scrollable region must be keyboard-focusable (WCAG 2.2 SC 2.1.1 / axe scrollable-region-focusable).
      tabIndex={0}
      className={cx(AXIS_CLASSES[axis], 'focus-visible:outline-offset-[-2px]', className)}
    >
      {children}
    </div>
  );
}
