import { useRef, useState } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { useDismissiblePopover } from './useDismissiblePopover';

interface PopoverHarnessProps {
  initialOpen?: boolean;
  useCustomFocusContain?: boolean;
  onDismissSpy?: () => void;
  onOpenFocusSpy?: () => void;
  renderCount?: number;
}

function PopoverHarness({
  initialOpen = false,
  useCustomFocusContain = false,
  onDismissSpy,
  onOpenFocusSpy,
  renderCount = 0,
}: PopoverHarnessProps) {
  const [open, setOpen] = useState(initialOpen);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);

  useDismissiblePopover({
    open,
    onDismiss: () => {
      onDismissSpy?.();
      setOpen(false);
    },
    containerRef,
    triggerRef,
    focusContainRefs: useCustomFocusContain ? [panelRef, triggerRef] : undefined,
    onOpenFocus: () => {
      onOpenFocusSpy?.();
      panelRef.current?.focus();
    },
  });

  return (
    <div data-render-count={renderCount}>
      <button type="button">Outside before</button>
      <div ref={containerRef}>
        <button
          ref={triggerRef}
          type="button"
          aria-expanded={open}
          aria-controls={open ? 'test-popover-panel' : undefined}
          onClick={() => setOpen((prev) => !prev)}
        >
          Toggle popover
        </button>
        <button type="button">Sibling in container</button>
        {open && (
          <div
            id="test-popover-panel"
            ref={panelRef}
            role="dialog"
            aria-label="Test popover"
            tabIndex={-1}
          >
            <button type="button">Inside action</button>
          </div>
        )}
      </div>
      <p>Outside non-focusable</p>
      <button type="button">Outside after</button>
    </div>
  );
}

describe('useDismissiblePopover', () => {
  it('invokes onOpenFocus once when opened and focuses the target element', async () => {
    const user = userEvent.setup();
    const onOpenFocusSpy = vi.fn();
    render(<PopoverHarness onOpenFocusSpy={onOpenFocusSpy} />);

    expect(onOpenFocusSpy).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Toggle popover' }));
    expect(onOpenFocusSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('dialog', { name: 'Test popover' })).toHaveFocus();
  });

  it('dismisses on outside mousedown while keeping the popover open on inside mousedown', async () => {
    const user = userEvent.setup();
    const onDismissSpy = vi.fn();
    render(<PopoverHarness onDismissSpy={onDismissSpy} />);

    await user.click(screen.getByRole('button', { name: 'Toggle popover' }));
    expect(screen.getByRole('dialog', { name: 'Test popover' })).toBeInTheDocument();

    // Clicking inside the container does not dismiss.
    fireEvent.mouseDown(screen.getByRole('button', { name: 'Inside action' }));
    expect(onDismissSpy).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: 'Test popover' })).toBeInTheDocument();

    // Clicking outside the container dismisses.
    fireEvent.mouseDown(screen.getByText('Outside non-focusable'));
    expect(onDismissSpy).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog', { name: 'Test popover' })).not.toBeInTheDocument();
  });

  it('dismisses on Escape and restores focus to triggerRef', async () => {
    const user = userEvent.setup();
    const onDismissSpy = vi.fn();
    render(<PopoverHarness onDismissSpy={onDismissSpy} />);

    const trigger = screen.getByRole('button', { name: 'Toggle popover' });
    await user.click(trigger);
    expect(screen.getByRole('dialog', { name: 'Test popover' })).toHaveFocus();

    await user.keyboard('{Escape}');
    expect(onDismissSpy).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog', { name: 'Test popover' })).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('uses containerRef for default focusin containment', async () => {
    const user = userEvent.setup();
    const onDismissSpy = vi.fn();
    render(<PopoverHarness onDismissSpy={onDismissSpy} />);

    await user.click(screen.getByRole('button', { name: 'Toggle popover' }));

    // Focusing a sibling inside containerRef keeps the popover open.
    act(() => {
      screen.getByRole('button', { name: 'Sibling in container' }).focus();
    });
    expect(onDismissSpy).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: 'Test popover' })).toBeInTheDocument();

    // Focusing outside containerRef dismisses the popover.
    act(() => {
      screen.getByRole('button', { name: 'Outside after' }).focus();
    });
    expect(onDismissSpy).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog', { name: 'Test popover' })).not.toBeInTheDocument();
  });

  it('uses custom focusContainRefs for focusin containment when provided', async () => {
    const user = userEvent.setup();
    const onDismissSpy = vi.fn();
    render(<PopoverHarness useCustomFocusContain onDismissSpy={onDismissSpy} />);

    const trigger = screen.getByRole('button', { name: 'Toggle popover' });
    await user.click(trigger);

    // Focusing inside panelRef keeps it open.
    act(() => {
      screen.getByRole('button', { name: 'Inside action' }).focus();
    });
    expect(onDismissSpy).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: 'Test popover' })).toBeInTheDocument();

    // Focusing triggerRef (also in focusContainRefs) keeps it open.
    act(() => {
      trigger.focus();
    });
    expect(onDismissSpy).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: 'Test popover' })).toBeInTheDocument();

    // Focusing a sibling inside containerRef but outside focusContainRefs dismisses.
    act(() => {
      screen.getByRole('button', { name: 'Sibling in container' }).focus();
    });
    expect(onDismissSpy).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog', { name: 'Test popover' })).not.toBeInTheDocument();
  });

  it('cleans up document listeners when closed or unmounted', async () => {
    const user = userEvent.setup();
    const onDismissSpy = vi.fn();
    const { unmount } = render(<PopoverHarness onDismissSpy={onDismissSpy} />);

    // Open then close via Escape.
    await user.click(screen.getByRole('button', { name: 'Toggle popover' }));
    await user.keyboard('{Escape}');
    expect(onDismissSpy).toHaveBeenCalledTimes(1);

    // Subsequent events while closed do not call onDismiss again.
    fireEvent.mouseDown(document.body);
    fireEvent.keyDown(document, { key: 'Escape' });
    act(() => {
      screen.getByRole('button', { name: 'Outside before' }).focus();
    });
    expect(onDismissSpy).toHaveBeenCalledTimes(1);

    // Open again and unmount while open: listeners must be removed.
    await user.click(screen.getByRole('button', { name: 'Toggle popover' }));
    unmount();

    fireEvent.mouseDown(document.body);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onDismissSpy).toHaveBeenCalledTimes(1);
  });

  it('does not re-run onOpenFocus across parent re-renders and uses the latest onDismiss callback', async () => {
    const user = userEvent.setup();
    const onOpenFocusSpy = vi.fn();
    const firstDismiss = vi.fn();
    const secondDismiss = vi.fn();

    const { rerender } = render(
      <PopoverHarness
        onOpenFocusSpy={onOpenFocusSpy}
        onDismissSpy={firstDismiss}
        renderCount={1}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Toggle popover' }));
    expect(onOpenFocusSpy).toHaveBeenCalledTimes(1);

    // Move focus to an inside control before re-rendering to verify focus is not stolen back.
    const insideAction = screen.getByRole('button', { name: 'Inside action' });
    act(() => {
      insideAction.focus();
    });
    expect(insideAction).toHaveFocus();

    // Re-render with new inline callbacks while open.
    rerender(
      <PopoverHarness
        onOpenFocusSpy={onOpenFocusSpy}
        onDismissSpy={secondDismiss}
        renderCount={2}
      />,
    );

    expect(onOpenFocusSpy).toHaveBeenCalledTimes(1);
    expect(insideAction).toHaveFocus();

    // Dismissing invokes the latest callback from the most recent render.
    fireEvent.mouseDown(screen.getByText('Outside non-focusable'));
    expect(firstDismiss).not.toHaveBeenCalled();
    expect(secondDismiss).toHaveBeenCalledTimes(1);
  });

  it('falls back to #main-content on Escape when triggerRef is detached', async () => {
    const user = userEvent.setup();
    function DetachedTriggerHarness() {
      const [open, setOpen] = useState(true);
      const [showTrigger, setShowTrigger] = useState(true);
      const containerRef = useRef<HTMLDivElement | null>(null);
      const triggerRef = useRef<HTMLButtonElement | null>(null);

      useDismissiblePopover({
        open,
        onDismiss: () => setOpen(false),
        containerRef,
        triggerRef,
      });

      return (
        <main id="main-content" tabIndex={-1}>
          {showTrigger && (
            <button ref={triggerRef} type="button">
              Detached trigger
            </button>
          )}
          <div ref={containerRef}>
            {open && (
              <div role="dialog" aria-label="Detached popover">
                <button type="button" onClick={() => setShowTrigger(false)}>
                  Remove trigger
                </button>
              </div>
            )}
          </div>
        </main>
      );
    }

    render(<DetachedTriggerHarness />);
    await user.click(screen.getByRole('button', { name: 'Remove trigger' }));
    expect(screen.queryByRole('button', { name: 'Detached trigger' })).not.toBeInTheDocument();

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Detached popover' })).not.toBeInTheDocument();
    expect(document.getElementById('main-content')).toHaveFocus();
  });

  it('suspends outside mousedown, Escape, and focusin dismissal while suspendDismiss is true', async () => {
    const user = userEvent.setup();
    const onDismissSpy = vi.fn();
    const onOpenFocusSpy = vi.fn();

    function SuspendableHarness({ suspendDismiss }: { suspendDismiss: boolean }) {
      const [open, setOpen] = useState(true);
      const containerRef = useRef<HTMLDivElement | null>(null);
      const triggerRef = useRef<HTMLButtonElement | null>(null);
      const panelRef = useRef<HTMLDivElement | null>(null);

      useDismissiblePopover({
        open,
        onDismiss: () => {
          onDismissSpy();
          setOpen(false);
        },
        containerRef,
        triggerRef,
        suspendDismiss,
        onOpenFocus: () => {
          onOpenFocusSpy();
          panelRef.current?.focus();
        },
      });

      return (
        <div>
          <button type="button">Outside button</button>
          <div ref={containerRef}>
            <button ref={triggerRef} type="button" onClick={() => setOpen((prev) => !prev)}>
              Toggle
            </button>
            {open && (
              <div ref={panelRef} role="dialog" aria-label="Suspendable popover" tabIndex={-1}>
                <button type="button">Popover action</button>
              </div>
            )}
          </div>
        </div>
      );
    }

    const { rerender } = render(<SuspendableHarness suspendDismiss={true} />);
    expect(onOpenFocusSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('dialog', { name: 'Suspendable popover' })).toBeInTheDocument();

    // Outside mousedown, Escape, and outside focusin are all ignored while suspended.
    const outsideButton = screen.getByRole('button', { name: 'Outside button' });
    fireEvent.mouseDown(outsideButton);
    act(() => {
      outsideButton.focus();
    });
    await user.keyboard('{Escape}');
    expect(onDismissSpy).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: 'Suspendable popover' })).toBeInTheDocument();

    // Resuming dismissal does not re-run onOpenFocus, and Escape now dismisses normally.
    rerender(<SuspendableHarness suspendDismiss={false} />);
    expect(onOpenFocusSpy).toHaveBeenCalledTimes(1);
    await user.keyboard('{Escape}');
    expect(onDismissSpy).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog', { name: 'Suspendable popover' })).not.toBeInTheDocument();
  });
});
