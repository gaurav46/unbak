import { useId } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useHoverFocusTooltip } from './useHoverFocusTooltip';

interface TooltipHarnessProps {
  items?: string[];
  closeDelayMs?: number;
}

function TooltipHarness({ items = ['First', 'Second'], closeDelayMs }: TooltipHarnessProps) {
  const tooltipId = useId();
  const tooltip = useHoverFocusTooltip({ itemCount: items.length, closeDelayMs });
  const activeItem = tooltip.activeIndex !== null ? items[tooltip.activeIndex] : null;

  return (
    <div>
      <input aria-label="Outside input" />
      {activeItem !== null && (
        <div
          id={tooltipId}
          role="tooltip"
          onMouseEnter={tooltip.onTooltipMouseEnter}
          onMouseLeave={tooltip.onTooltipMouseLeave}
        >
          Tooltip for {activeItem}
        </div>
      )}
      {items.map((label, idx) => (
        <button
          key={label}
          type="button"
          aria-describedby={tooltip.activeIndex === idx ? tooltipId : undefined}
          onMouseEnter={() => tooltip.onTriggerMouseEnter(idx)}
          onMouseLeave={() => tooltip.onTriggerMouseLeave(idx)}
          onFocus={() => tooltip.onTriggerFocus(idx)}
          onBlur={() => tooltip.onTriggerBlur(idx)}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

describe('useHoverFocusTooltip', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps the tooltip open when pointer moves from trigger onto tooltip and closes after the 150ms grace delay', () => {
    vi.useFakeTimers();
    render(<TooltipHarness />);

    const first = screen.getByRole('button', { name: 'First' });
    fireEvent.mouseEnter(first);

    const tooltip = screen.getByRole('tooltip');
    expect(tooltip).toHaveTextContent('Tooltip for First');
    expect(first).toHaveAttribute('aria-describedby', tooltip.id);

    // Leaving the trigger starts the 150ms grace timer.
    fireEvent.mouseLeave(first);
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(screen.getByRole('tooltip')).toBeInTheDocument();

    // Entering the tooltip cancels the close timer so the tooltip stays open indefinitely.
    fireEvent.mouseEnter(tooltip);
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(screen.getByRole('tooltip')).toHaveTextContent('Tooltip for First');

    // Leaving the tooltip closes it after 150ms.
    fireEvent.mouseLeave(tooltip);
    act(() => {
      vi.advanceTimersByTime(149);
    });
    expect(screen.getByRole('tooltip')).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    expect(first).not.toHaveAttribute('aria-describedby');
  });

  it('tracks pointer hover and keyboard focus independently', () => {
    vi.useFakeTimers();
    render(<TooltipHarness />);

    const first = screen.getByRole('button', { name: 'First' });
    const second = screen.getByRole('button', { name: 'Second' });

    // Focusing First opens its tooltip; hovering and leaving First does not hide the focused tooltip.
    act(() => {
      first.focus();
    });
    expect(screen.getByRole('tooltip')).toHaveTextContent('Tooltip for First');

    fireEvent.mouseEnter(first);
    fireEvent.mouseLeave(first);
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(screen.getByRole('tooltip')).toHaveTextContent('Tooltip for First');

    // Hovering Second while First is focused switches to Second; leaving Second falls back to focused First.
    fireEvent.mouseEnter(second);
    expect(screen.getByRole('tooltip')).toHaveTextContent('Tooltip for Second');

    fireEvent.mouseLeave(second);
    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(screen.getByRole('tooltip')).toHaveTextContent('Tooltip for First');

    // Blurring First while Second is hovered keeps Second open.
    fireEvent.mouseEnter(second);
    fireEvent.blur(first);
    expect(screen.getByRole('tooltip')).toHaveTextContent('Tooltip for Second');
  });

  it('dismisses on Escape without moving focus, stops propagation only when open, and allows re-opening', () => {
    render(<TooltipHarness />);

    const outsideInput = screen.getByLabelText('Outside input');
    const first = screen.getByRole('button', { name: 'First' });
    const second = screen.getByRole('button', { name: 'Second' });

    // When no tooltip is open, Escape must not stop propagation.
    const closedEscape = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    const closedStopSpy = vi.spyOn(closedEscape, 'stopPropagation');
    document.dispatchEvent(closedEscape);
    expect(closedStopSpy).not.toHaveBeenCalled();

    // Hover-opened tooltip: Escape dismisses without moving focus away from outsideInput.
    act(() => {
      outsideInput.focus();
    });
    fireEvent.mouseEnter(first);
    expect(screen.getByRole('tooltip')).toHaveTextContent('Tooltip for First');

    const hoverEscape = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    const hoverStopSpy = vi.spyOn(hoverEscape, 'stopPropagation');
    act(() => {
      document.dispatchEvent(hoverEscape);
    });
    expect(hoverStopSpy).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    expect(outsideInput).toHaveFocus();

    // Moving pointer to another trigger or re-entering the same trigger re-opens the tooltip.
    fireEvent.mouseEnter(second);
    expect(screen.getByRole('tooltip')).toHaveTextContent('Tooltip for Second');
    fireEvent.mouseEnter(first);
    expect(screen.getByRole('tooltip')).toHaveTextContent('Tooltip for First');

    // Focus-opened tooltip: Escape dismisses while leaving focus on the trigger.
    act(() => {
      first.focus();
    });
    expect(screen.getByRole('tooltip')).toHaveTextContent('Tooltip for First');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    expect(first).toHaveFocus();
    expect(first).not.toHaveAttribute('aria-describedby');

    // Moving focus to another trigger re-opens the tooltip.
    act(() => {
      second.focus();
    });
    expect(screen.getByRole('tooltip')).toHaveTextContent('Tooltip for Second');
  });

  it('clears out-of-range active index when itemCount shrinks and does not resurrect it on regrowth', () => {
    const { rerender } = render(<TooltipHarness items={['First', 'Second', 'Third']} />);

    const third = screen.getByRole('button', { name: 'Third' });
    fireEvent.mouseEnter(third);
    expect(screen.getByRole('tooltip')).toHaveTextContent('Tooltip for Third');

    // Shrinking itemCount below the active index immediately closes the tooltip.
    rerender(<TooltipHarness items={['First']} />);
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();

    // Regrowing itemCount must not resurrect the stale tooltip.
    rerender(<TooltipHarness items={['First', 'Second', 'Third']} />);
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });

  it('cleans up pending close timers and document keydown listeners on unmount', () => {
    vi.useFakeTimers();
    const removeListenerSpy = vi.spyOn(document, 'removeEventListener');
    const clearTimeoutSpy = vi.spyOn(window, 'clearTimeout');

    const { unmount } = render(<TooltipHarness />);
    const first = screen.getByRole('button', { name: 'First' });

    fireEvent.mouseEnter(first);
    fireEvent.mouseLeave(first);
    expect(screen.getByRole('tooltip')).toBeInTheDocument();

    unmount();

    expect(clearTimeoutSpy).toHaveBeenCalled();
    expect(removeListenerSpy).toHaveBeenCalledWith('keydown', expect.any(Function));

    // Advancing timers after unmount should not throw or leak.
    act(() => {
      vi.advanceTimersByTime(500);
    });

    removeListenerSpy.mockRestore();
    clearTimeoutSpy.mockRestore();
  });
});
