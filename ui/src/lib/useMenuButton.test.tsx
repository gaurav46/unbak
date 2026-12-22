import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { useMenuButton } from './useMenuButton';

interface MenuButtonHarnessProps {
  onTriggerRef?: (el: HTMLButtonElement | null) => void;
  allDisabled?: boolean;
  onAction?: (name: string) => void;
}

function MenuButtonHarness({
  onTriggerRef,
  allDisabled = false,
  onAction,
}: MenuButtonHarnessProps) {
  const {
    open,
    close,
    containerRef,
    setTriggerRef,
    menuRef,
    handleTriggerClick,
    handleTriggerKeyDown,
    handleMenuKeyDown,
  } = useMenuButton({ onTriggerRef });

  return (
    <div>
      <button type="button">Outside before</button>
      <div ref={containerRef}>
        <button
          ref={setTriggerRef}
          type="button"
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={handleTriggerClick}
          onKeyDown={handleTriggerKeyDown}
        >
          Actions
        </button>

        {open && (
          <div
            ref={menuRef}
            role="menu"
            aria-label="Test actions"
            tabIndex={-1}
            onKeyDown={handleMenuKeyDown}
          >
            <button
              type="button"
              role="menuitem"
              disabled={allDisabled}
              onClick={() => {
                close();
                onAction?.('first');
              }}
            >
              First action
            </button>
            <button type="button" role="menuitem" disabled>
              Native disabled
            </button>
            <button type="button" role="menuitem" aria-disabled="true">
              Aria disabled
            </button>
            <button
              type="button"
              role="menuitem"
              disabled={allDisabled}
              onClick={() => {
                close();
                onAction?.('second');
              }}
            >
              Second action
            </button>
            <button
              type="button"
              role="menuitem"
              disabled={allDisabled}
              onClick={() => {
                close();
                onAction?.('third');
              }}
            >
              Third action
            </button>
          </div>
        )}
      </div>
      <p>Outside non-focusable</p>
      <button type="button">Outside after</button>
    </div>
  );
}

describe('useMenuButton', () => {
  it('opens on first enabled item via click and skips disabled and aria-disabled items with ArrowDown, ArrowUp, Home, and End', async () => {
    const user = userEvent.setup();
    render(<MenuButtonHarness />);

    const trigger = screen.getByRole('button', { name: 'Actions' });
    await user.click(trigger);

    const first = screen.getByRole('menuitem', { name: 'First action' });
    const second = screen.getByRole('menuitem', { name: 'Second action' });
    const third = screen.getByRole('menuitem', { name: 'Third action' });

    expect(first).toHaveFocus();

    // ArrowDown skips both native disabled and aria-disabled="true" items.
    await user.keyboard('{ArrowDown}');
    expect(second).toHaveFocus();

    await user.keyboard('{ArrowDown}');
    expect(third).toHaveFocus();

    // Wraps from last back to first.
    await user.keyboard('{ArrowDown}');
    expect(first).toHaveFocus();

    // ArrowUp wraps from first back to last.
    await user.keyboard('{ArrowUp}');
    expect(third).toHaveFocus();

    // ArrowUp skips disabled and aria-disabled="true" items going backwards.
    await user.keyboard('{ArrowUp}');
    expect(second).toHaveFocus();
    await user.keyboard('{ArrowUp}');
    expect(first).toHaveFocus();

    // End and Home jump to last and first enabled items.
    await user.keyboard('{End}');
    expect(third).toHaveFocus();
    await user.keyboard('{Home}');
    expect(first).toHaveFocus();
  });

  it('focuses the last enabled item when ArrowUp is pressed while focus is on the menu container (currentIndex === -1)', async () => {
    const user = userEvent.setup();
    render(<MenuButtonHarness />);

    const trigger = screen.getByRole('button', { name: 'Actions' });
    await user.click(trigger);

    const menu = screen.getByRole('menu', { name: 'Test actions' });
    const first = screen.getByRole('menuitem', { name: 'First action' });
    const third = screen.getByRole('menuitem', { name: 'Third action' });

    act(() => {
      menu.focus();
    });
    expect(menu).toHaveFocus();

    await user.keyboard('{ArrowUp}');
    expect(third).toHaveFocus();

    // Also verify ArrowDown from menu container focuses the first enabled item.
    act(() => {
      menu.focus();
    });
    await user.keyboard('{ArrowDown}');
    expect(first).toHaveFocus();
  });

  it('handles trigger ArrowDown, ArrowUp, and Escape both when closed and when already open', async () => {
    const user = userEvent.setup();
    render(<MenuButtonHarness />);

    const trigger = screen.getByRole('button', { name: 'Actions' });

    // ArrowUp on closed trigger opens on the last enabled item.
    trigger.focus();
    await user.keyboard('{ArrowUp}');
    const first = screen.getByRole('menuitem', { name: 'First action' });
    const third = screen.getByRole('menuitem', { name: 'Third action' });
    expect(third).toHaveFocus();

    // Focusing trigger while menu is open and pressing ArrowDown moves focus to first item.
    act(() => {
      trigger.focus();
    });
    await user.keyboard('{ArrowDown}');
    expect(first).toHaveFocus();

    // Focusing trigger while menu is open and pressing ArrowUp moves focus to last item.
    act(() => {
      trigger.focus();
    });
    await user.keyboard('{ArrowUp}');
    expect(third).toHaveFocus();

    // Focusing trigger while menu is open and pressing Escape closes the menu.
    act(() => {
      trigger.focus();
    });
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu', { name: 'Test actions' })).not.toBeInTheDocument();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');

    // Clicking after an ArrowUp open resets focus target to first item.
    await user.click(trigger);
    expect(screen.getByRole('menuitem', { name: 'First action' })).toHaveFocus();
  });

  it('falls back to focusing the menu container when no enabled menu items exist', async () => {
    const user = userEvent.setup();
    render(<MenuButtonHarness allDisabled />);

    const trigger = screen.getByRole('button', { name: 'Actions' });
    await user.click(trigger);

    expect(screen.getByRole('menu', { name: 'Test actions' })).toHaveFocus();
  });

  it('closes on Escape (restoring trigger focus), Tab, outside mousedown, and outside focusin', async () => {
    const user = userEvent.setup();
    render(<MenuButtonHarness />);

    const trigger = screen.getByRole('button', { name: 'Actions' });

    // Menu Escape closes and restores focus to trigger.
    trigger.focus();
    await user.keyboard('{ArrowDown}');
    expect(screen.getByRole('menuitem', { name: 'First action' })).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu', { name: 'Test actions' })).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();

    // Tab closes without trapping focus.
    await user.keyboard('{ArrowDown}');
    expect(screen.getByRole('menu', { name: 'Test actions' })).toBeInTheDocument();
    await user.tab();
    expect(screen.queryByRole('menu', { name: 'Test actions' })).not.toBeInTheDocument();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');

    // Outside mousedown dismisses while inside mousedown keeps it open.
    await user.click(trigger);
    fireEvent.mouseDown(screen.getByRole('menuitem', { name: 'Second action' }));
    expect(screen.getByRole('menu', { name: 'Test actions' })).toBeInTheDocument();

    fireEvent.mouseDown(screen.getByText('Outside non-focusable'));
    expect(screen.queryByRole('menu', { name: 'Test actions' })).not.toBeInTheDocument();

    // Outside focusin dismisses the menu.
    await user.click(trigger);
    expect(screen.getByRole('menu', { name: 'Test actions' })).toBeInTheDocument();
    act(() => {
      screen.getByRole('button', { name: 'Outside after' }).focus();
    });
    expect(screen.queryByRole('menu', { name: 'Test actions' })).not.toBeInTheDocument();
  });

  it('forwards the trigger element to onTriggerRef on mount and null on unmount', () => {
    const onTriggerRef = vi.fn();
    const { unmount } = render(<MenuButtonHarness onTriggerRef={onTriggerRef} />);

    const trigger = screen.getByRole('button', { name: 'Actions' });
    expect(onTriggerRef).toHaveBeenCalledWith(trigger);

    unmount();
    expect(onTriggerRef).toHaveBeenLastCalledWith(null);
  });
});
