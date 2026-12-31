import { createRef } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { ScrollableRegion } from './ScrollableRegion';

describe('ScrollableRegion', () => {
  it('renders a focusable region with default horizontal overflow and inset focus outline', () => {
    render(
      <ScrollableRegion ariaLabel="Run history table" data-testid="run-history">
        <table aria-label="Run history">
          <tbody>
            <tr>
              <td>Row 1</td>
            </tr>
          </tbody>
        </table>
      </ScrollableRegion>,
    );

    const region = screen.getByRole('region', { name: 'Run history table' });
    expect(region).toBe(screen.getByTestId('run-history'));
    expect(region).toHaveAttribute('tabindex', '0');
    expect(region).toHaveClass(
      'relative',
      'overflow-x-auto',
      'focus-visible:outline-offset-[-2px]',
    );
  });

  it('supports ariaLabelledBy for naming via an external heading', () => {
    render(
      <>
        <h2 id="compliance-table-title">Compliance column summary</h2>
        <ScrollableRegion ariaLabelledBy="compliance-table-title">
          <div>Content</div>
        </ScrollableRegion>
      </>,
    );

    const region = screen.getByRole('region', { name: 'Compliance column summary' });
    expect(region).toHaveAttribute('aria-labelledby', 'compliance-table-title');
    expect(region).not.toHaveAttribute('aria-label');
  });

  it('applies axis overflow classes for x, y, and both while merging custom className', () => {
    const { rerender } = render(
      <ScrollableRegion ariaLabel="Wide table" axis="x" className="rounded-xl">
        <div>Table</div>
      </ScrollableRegion>,
    );

    const xRegion = screen.getByRole('region', { name: 'Wide table' });
    expect(xRegion).toHaveClass(
      'relative',
      'overflow-x-auto',
      'focus-visible:outline-offset-[-2px]',
      'rounded-xl',
    );
    expect(xRegion).not.toHaveClass('overflow-y-auto');

    rerender(
      <ScrollableRegion ariaLabel="Activity feed" axis="y" className="divide-y divide-slate-100">
        <div>Item</div>
      </ScrollableRegion>,
    );

    const yRegion = screen.getByRole('region', { name: 'Activity feed' });
    expect(yRegion).toHaveClass(
      'relative',
      'overflow-y-auto',
      'focus-visible:outline-offset-[-2px]',
      'divide-y',
      'divide-slate-100',
    );
    expect(yRegion).not.toHaveClass('overflow-x-auto');

    rerender(
      <ScrollableRegion ariaLabel="Catalog grid" axis="both" className="h-[460px] scroll-pt-14">
        <div>Grid</div>
      </ScrollableRegion>,
    );

    const bothRegion = screen.getByRole('region', { name: 'Catalog grid' });
    expect(bothRegion).toHaveClass(
      'relative',
      'overflow-auto',
      'focus-visible:outline-offset-[-2px]',
      'h-[460px]',
      'scroll-pt-14',
    );
  });

  it('forwards React 19 ref to the underlying div and receives keyboard focus via Tab', async () => {
    const user = userEvent.setup();
    const ref = createRef<HTMLDivElement>();

    render(
      <>
        <button type="button">Before</button>
        <ScrollableRegion ref={ref} ariaLabel="Partitions table">
          <div>Partitions</div>
        </ScrollableRegion>
      </>,
    );

    const region = screen.getByRole('region', { name: 'Partitions table' });
    expect(ref.current).toBe(region);

    await user.tab();
    expect(screen.getByRole('button', { name: 'Before' })).toHaveFocus();
    await user.tab();
    expect(region).toHaveFocus();
  });

  it('applies scrollPaddingLeft and scrollPaddingTop inline styles and preserves caller style keys', () => {
    const { rerender } = render(
      <ScrollableRegion
        ariaLabel="Virtualized column catalog grid"
        axis="both"
        scrollPaddingTop={56}
        scrollPaddingLeft={232}
        style={{ maxHeight: '460px' }}
      >
        <div>Grid</div>
      </ScrollableRegion>,
    );

    const region = screen.getByRole('region', { name: 'Virtualized column catalog grid' });
    expect(region.style.scrollPaddingTop).toBe('56px');
    expect(region.style.scrollPaddingLeft).toBe('232px');
    expect(region.style.maxHeight).toBe('460px');

    rerender(
      <ScrollableRegion
        ariaLabel="Virtualized column catalog grid"
        axis="both"
        scrollPaddingTop="3.5rem"
        scrollPaddingLeft={232}
        style={{ scrollPaddingLeft: '18rem', maxWidth: '100%' }}
      >
        <div>Grid</div>
      </ScrollableRegion>,
    );

    expect(region.style.scrollPaddingTop).toBe('3.5rem');
    expect(region.style.scrollPaddingLeft).toBe('18rem');
    expect(region.style.maxWidth).toBe('100%');
  });

  it('omits tabIndex and skips the region in Tab order when inert is true', async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <>
        <button type="button">Before</button>
        <ScrollableRegion ariaLabel="Obscured diagram canvas" data-testid="inert-region" inert>
          <div>Canvas content</div>
        </ScrollableRegion>
        <button type="button">After</button>
      </>,
    );

    const region = screen.getByTestId('inert-region');
    expect(region).toHaveAttribute('inert');
    expect(region).not.toHaveAttribute('tabindex');

    await user.tab();
    expect(screen.getByRole('button', { name: 'Before' })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole('button', { name: 'After' })).toHaveFocus();

    rerender(
      <>
        <button type="button">Before</button>
        <ScrollableRegion
          ariaLabel="Obscured diagram canvas"
          data-testid="inert-region"
          inert={false}
        >
          <div>Canvas content</div>
        </ScrollableRegion>
        <button type="button">After</button>
      </>,
    );

    expect(region).not.toHaveAttribute('inert');
    expect(region).toHaveAttribute('tabindex', '0');

    const beforeBtn = screen.getByRole('button', { name: 'Before' });
    beforeBtn.focus();
    await user.tab();
    expect(region).toHaveFocus();
  });
});
