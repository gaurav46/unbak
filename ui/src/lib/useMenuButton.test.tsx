import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { useMenuButton } from './useMenuButton';

interface MenuButtonHarnessProps {
  onTriggerRef?: (el: HTMLButtonElement | null) => void;
  allDisabled?: boolean;
  includeLinkItem?: boolean;
  triggerAriaDisabled?: boolean;
  triggerDisabled?: boolean;
  onAction?: (name: string) => void;
}

function MenuButtonHarness({
  onTriggerRef,
  allDisabled = false,
  includeLinkItem = false,
  triggerAriaDisabled = false,
  triggerDisabled = false,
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
          disabled={triggerDisabled}
          aria-disabled={triggerAriaDisabled ? 'true' : undefined}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-controls={open ? 'test-actions-menu' : undefined}
          onClick={handleTriggerClick}
          onKeyDown={handleTriggerKeyDown}
        >
          Actions
        </button>

        {open && (
          <div
            id="test-actions-menu"
            ref={menuRef}
            role="menu"
            aria-label="Test actions"
            tabIndex={-1}
            onKeyDown={handleMenuKeyDown}
          >
            {includeLinkItem && (
              <a
                href="#account"
                role="menuitem"
                aria-disabled={allDisabled ? 'true' : undefined}
                onClick={(event) => {
                  event.preventDefault();
                  close();
                  onAction?.('link');
                }}
              >
                Link action
              </a>
            )}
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
            <button
              type="button"
              role="menuitem"
              disabled={allDisabled}
              aria-disabled="true"
              onClick={() => {
                close();
                onAction?.('aria-disabled');
              }}
            >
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
  it('opens on first focusable item via click, skips native disabled items, and visits aria-disabled items with ArrowDown, ArrowUp, Home, and End', async () => {
    const user = userEvent.setup();
    const onAction = vi.fn();
    render(<MenuButtonHarness onAction={onAction} />);

    const trigger = screen.getByRole('button', { name: 'Actions' });
    await user.click(trigger);

    const first = screen.getByRole('menuitem', { name: 'First action' });
    const ariaDisabled = screen.getByRole('menuitem', { name: 'Aria disabled' });
    const second = screen.getByRole('menuitem', { name: 'Second action' });
    const third = screen.getByRole('menuitem', { name: 'Third action' });

    expect(first).toHaveFocus();

    // ArrowDown skips native disabled items and lands on aria-disabled="true" items.
    await user.keyboard('{ArrowDown}');
    expect(ariaDisabled).toHaveFocus();

    // Enter, Space, and click on an aria-disabled="true" item do not activate or close the menu.
    await user.keyboard('{Enter}');
    await user.keyboard(' ');
    await user.click(ariaDisabled);
    expect(onAction).not.toHaveBeenCalled();
    expect(screen.getByRole('menu', { name: 'Test actions' })).toBeInTheDocument();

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

    // ArrowUp visits aria-disabled="true" items and skips native disabled items going backwards.
    await user.keyboard('{ArrowUp}');
    expect(second).toHaveFocus();
    await user.keyboard('{ArrowUp}');
    expect(ariaDisabled).toHaveFocus();
    await user.keyboard('{ArrowUp}');
    expect(first).toHaveFocus();

    // End and Home jump to last and first focusable items.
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

  it('activates a focused anchor menuitem on Space, prevents default scroll, and closes the menu', async () => {
    const user = userEvent.setup();
    const onAction = vi.fn();
    render(<MenuButtonHarness includeLinkItem onAction={onAction} />);

    const trigger = screen.getByRole('button', { name: 'Actions' });
    trigger.focus();
    await user.keyboard('{ArrowDown}');

    const linkItem = screen.getByRole('menuitem', { name: 'Link action' });
    expect(linkItem).toHaveFocus();

    let spaceDefaultPrevented = false;
    const onDocumentKeyDown = (event: KeyboardEvent) => {
      if (event.key === ' ') {
        spaceDefaultPrevented = event.defaultPrevented;
      }
    };
    document.addEventListener('keydown', onDocumentKeyDown);
    try {
      await user.keyboard(' ');
    } finally {
      document.removeEventListener('keydown', onDocumentKeyDown);
    }

    expect(spaceDefaultPrevented).toBe(true);
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onAction).toHaveBeenCalledWith('link');
    expect(screen.queryByRole('menu', { name: 'Test actions' })).not.toBeInTheDocument();
  });

  it('fires onClick once for a native button menuitem on Space and ignores repeated, modified, or container-focused Space', async () => {
    const user = userEvent.setup();
    const onAction = vi.fn();
    render(<MenuButtonHarness includeLinkItem onAction={onAction} />);

    const trigger = screen.getByRole('button', { name: 'Actions' });
    trigger.focus();
    await user.keyboard('{ArrowDown}');

    const linkItem = screen.getByRole('menuitem', { name: 'Link action' });
    expect(linkItem).toHaveFocus();

    // Repeated, modified, and already-prevented Space keydowns must not activate the anchor item.
    fireEvent.keyDown(linkItem, { key: ' ', repeat: true });
    fireEvent.keyDown(linkItem, { key: ' ', altKey: true });
    fireEvent.keyDown(linkItem, { key: ' ', ctrlKey: true });
    fireEvent.keyDown(linkItem, { key: ' ', metaKey: true });
    const preventedSpace = new KeyboardEvent('keydown', {
      key: ' ',
      bubbles: true,
      cancelable: true,
    });
    preventedSpace.preventDefault();
    fireEvent(linkItem, preventedSpace);
    expect(onAction).not.toHaveBeenCalled();
    expect(screen.getByRole('menu', { name: 'Test actions' })).toBeInTheDocument();

    // Space when focus rests on the menu container (currentIndex === -1) is a no-op.
    const menu = screen.getByRole('menu', { name: 'Test actions' });
    act(() => {
      menu.focus();
    });
    expect(menu).toHaveFocus();
    fireEvent.keyDown(menu, { key: ' ' });
    expect(onAction).not.toHaveBeenCalled();
    expect(screen.getByRole('menu', { name: 'Test actions' })).toBeInTheDocument();

    // Native button menuitem keeps single browser activation on Space.
    await user.keyboard('{ArrowDown}');
    await user.keyboard('{ArrowDown}');
    const firstButton = screen.getByRole('menuitem', { name: 'First action' });
    expect(firstButton).toHaveFocus();

    await user.keyboard(' ');
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onAction).toHaveBeenCalledWith('first');
    expect(screen.queryByRole('menu', { name: 'Test actions' })).not.toBeInTheDocument();
  });

  it('does not open the menu on ArrowDown or ArrowUp when the trigger has aria-disabled="true" or disabled', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<MenuButtonHarness triggerAriaDisabled />);

    const trigger = screen.getByRole('button', { name: 'Actions' });
    trigger.focus();
    expect(trigger).toHaveFocus();

    await user.keyboard('{ArrowDown}');
    expect(screen.queryByRole('menu', { name: 'Test actions' })).not.toBeInTheDocument();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');

    await user.keyboard('{ArrowUp}');
    expect(screen.queryByRole('menu', { name: 'Test actions' })).not.toBeInTheDocument();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');

    rerender(<MenuButtonHarness triggerDisabled />);
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    fireEvent.keyDown(trigger, { key: 'ArrowUp' });
    expect(screen.queryByRole('menu', { name: 'Test actions' })).not.toBeInTheDocument();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
  });

  it('navigates menuitemradio and menuitemcheckbox items with ArrowDown, ArrowUp, Home, End, Escape, and blocks aria-disabled activation', async () => {
    const user = userEvent.setup();
    const onAction = vi.fn();

    function MixedRoleMenuHarness() {
      const {
        open,
        close,
        containerRef,
        setTriggerRef,
        menuRef,
        handleTriggerClick,
        handleTriggerKeyDown,
        handleMenuKeyDown,
      } = useMenuButton();

      return (
        <div ref={containerRef}>
          <button
            ref={setTriggerRef}
            type="button"
            aria-haspopup="menu"
            aria-expanded={open}
            aria-controls={open ? 'mixed-role-menu' : undefined}
            onClick={handleTriggerClick}
            onKeyDown={handleTriggerKeyDown}
          >
            Workspaces
          </button>

          {open && (
            <div
              id="mixed-role-menu"
              ref={menuRef}
              role="menu"
              aria-label="Workspaces menu"
              tabIndex={-1}
              onKeyDown={handleMenuKeyDown}
            >
              <button
                type="button"
                role="menuitemradio"
                aria-checked="true"
                onClick={() => {
                  close();
                  onAction('radio-1');
                }}
              >
                Default Workspace
              </button>
              <button type="button" role="menuitemradio" aria-checked="false" disabled>
                Native Disabled Radio
              </button>
              <button
                type="button"
                role="menuitemradio"
                aria-checked="false"
                aria-disabled="true"
                onClick={() => {
                  close();
                  onAction('radio-disabled');
                }}
              >
                Disabled Radio
              </button>
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked="true"
                aria-disabled="true"
                onClick={() => {
                  close();
                  onAction('checkbox-disabled');
                }}
              >
                Disabled Checkbox
              </button>
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked="false"
                onClick={() => {
                  close();
                  onAction('checkbox-1');
                }}
              >
                Show Archived
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  close();
                  onAction('manage');
                }}
              >
                Manage workspaces
              </button>
            </div>
          )}
        </div>
      );
    }

    render(<MixedRoleMenuHarness />);

    const trigger = screen.getByRole('button', { name: 'Workspaces' });
    trigger.focus();
    await user.keyboard('{ArrowDown}');

    const firstRadio = screen.getByRole('menuitemradio', { name: 'Default Workspace' });
    const disabledRadio = screen.getByRole('menuitemradio', { name: 'Disabled Radio' });
    const disabledCheckbox = screen.getByRole('menuitemcheckbox', { name: 'Disabled Checkbox' });
    const enabledCheckbox = screen.getByRole('menuitemcheckbox', { name: 'Show Archived' });
    const manageItem = screen.getByRole('menuitem', { name: 'Manage workspaces' });

    expect(firstRadio).toHaveFocus();

    // ArrowDown skips native disabled radio and lands on aria-disabled="true" menuitemradio.
    await user.keyboard('{ArrowDown}');
    expect(disabledRadio).toHaveFocus();

    // Enter, Space, and click on aria-disabled="true" menuitemradio are blocked.
    await user.keyboard('{Enter}');
    await user.keyboard(' ');
    await user.click(disabledRadio);
    expect(onAction).not.toHaveBeenCalled();
    expect(screen.getByRole('menu', { name: 'Workspaces menu' })).toBeInTheDocument();

    // ArrowDown moves to aria-disabled="true" menuitemcheckbox; activation is also blocked.
    await user.keyboard('{ArrowDown}');
    expect(disabledCheckbox).toHaveFocus();
    await user.keyboard('{Enter}');
    await user.keyboard(' ');
    await user.click(disabledCheckbox);
    expect(onAction).not.toHaveBeenCalled();
    expect(screen.getByRole('menu', { name: 'Workspaces menu' })).toBeInTheDocument();

    // ArrowDown continues to enabled menuitemcheckbox and menuitem, then wraps.
    await user.keyboard('{ArrowDown}');
    expect(enabledCheckbox).toHaveFocus();
    await user.keyboard('{ArrowDown}');
    expect(manageItem).toHaveFocus();
    await user.keyboard('{ArrowDown}');
    expect(firstRadio).toHaveFocus();

    // End, Home, and ArrowUp work across mixed roles.
    await user.keyboard('{End}');
    expect(manageItem).toHaveFocus();
    await user.keyboard('{Home}');
    expect(firstRadio).toHaveFocus();
    await user.keyboard('{ArrowUp}');
    expect(manageItem).toHaveFocus();

    // Escape closes the menu and restores focus to the trigger.
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu', { name: 'Workspaces menu' })).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });
});
