import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { useRef, useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ModalDialog } from './ModalDialog';

function TestHarness({
  useInitialFocusRef = false,
  preventClose = false,
  allDisabled = false,
  includeHidden = false,
}: {
  useInitialFocusRef?: boolean;
  preventClose?: boolean;
  allDisabled?: boolean;
  includeHidden?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [tick, setTick] = useState(0);
  const secondBtnRef = useRef<HTMLButtonElement | null>(null);
  const restoreFocusRef = useRef(true);

  return (
    <div>
      <button type="button" onClick={() => setOpen(true)}>
        Open modal
      </button>
      <button type="button" onClick={() => setTick((n) => n + 1)}>
        Re-render ({tick})
      </button>
      <ModalDialog
        open={open}
        onClose={() => setOpen(false)}
        labelledBy="test-modal-title"
        describedBy="test-modal-desc"
        initialFocusRef={useInitialFocusRef ? secondBtnRef : undefined}
        preventClose={preventClose}
        restoreFocusRef={restoreFocusRef}
      >
        <h2 id="test-modal-title">Test Modal</h2>
        <p id="test-modal-desc">Modal description</p>
        <button type="button" disabled={allDisabled}>
          First
        </button>
        {includeHidden && (
          <>
            <button type="button" hidden>
              Hidden attr
            </button>
            <button type="button" style={{ display: 'none' }}>
              Display none
            </button>
            <button type="button" disabled>
              Disabled control
            </button>
          </>
        )}
        <button ref={secondBtnRef} type="button" disabled={allDisabled}>
          Second
        </button>
        <button
          type="button"
          disabled={allDisabled}
          onClick={() => {
            restoreFocusRef.current = false;
            setOpen(false);
          }}
        >
          Navigate away
        </button>
        {includeHidden && (
          <button type="button" aria-disabled="true">
            Aria disabled trailing
          </button>
        )}
      </ModalDialog>
    </div>
  );
}

describe('ModalDialog', () => {
  it('focuses the first focusable child by default, skips hidden/disabled controls, and wraps Tab/Shift+Tab', async () => {
    const user = userEvent.setup();
    render(<TestHarness includeHidden />);

    const trigger = screen.getByRole('button', { name: /open modal/i });
    await user.click(trigger);

    const dialog = screen.getByRole('dialog', { name: /test modal/i });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toHaveAttribute('aria-describedby', 'test-modal-desc');

    const first = screen.getByRole('button', { name: /^first$/i });
    const second = screen.getByRole('button', { name: /^second$/i });
    const navAway = screen.getByRole('button', { name: /navigate away/i });

    expect(first).toHaveFocus();

    // Shift+Tab from first wraps to last enabled visible button.
    await user.keyboard('{Shift>}{Tab}{/Shift}');
    expect(navAway).toHaveFocus();

    // Tab from last wraps back to first.
    await user.keyboard('{Tab}');
    expect(first).toHaveFocus();

    // Tab skips hidden, display:none, and aria-disabled controls to reach Second.
    await user.keyboard('{Tab}');
    expect(second).toHaveFocus();

    // Escape closes and restores focus to trigger.
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('respects initialFocusRef and allows opting out of focus restoration via restoreFocusRef', async () => {
    const user = userEvent.setup();
    render(<TestHarness useInitialFocusRef />);

    const trigger = screen.getByRole('button', { name: /open modal/i });
    await user.click(trigger);

    expect(screen.getByRole('button', { name: /^second$/i })).toHaveFocus();

    // Clicking "Navigate away" sets restoreFocusRef.current = false before closing.
    await user.click(screen.getByRole('button', { name: /navigate away/i }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).not.toHaveFocus();

    // Reopening resets restoreFocusRef.current to true so backdrop click restores focus.
    await user.click(trigger);
    fireEvent.mouseDown(screen.getByRole('presentation'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('keeps focus on the dialog container when no children are focusable and blocks Escape/backdrop when preventClose is true', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(
      <ModalDialog open onClose={onClose} labelledBy="busy-title" preventClose>
        <h2 id="busy-title">Busy Modal</h2>
        <button type="button" disabled>
          Disabled action
        </button>
      </ModalDialog>,
    );

    const dialog = screen.getByRole('dialog', { name: /busy modal/i });
    expect(dialog).toHaveFocus();

    await user.keyboard('{Escape}');
    fireEvent.mouseDown(screen.getByRole('presentation'));
    expect(onClose).not.toHaveBeenCalled();

    await user.keyboard('{Tab}');
    expect(dialog).toHaveFocus();
    await user.keyboard('{Shift>}{Tab}{/Shift}');
    expect(dialog).toHaveFocus();
  });

  it('does not steal focus when parent re-renders with a fresh inline onClose callback', async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <ModalDialog open onClose={() => {}} labelledBy="rerender-title">
        <h2 id="rerender-title">Rerender Modal</h2>
        <button type="button">Alpha</button>
        <button type="button">Beta</button>
      </ModalDialog>,
    );

    const beta = screen.getByRole('button', { name: /^beta$/i });
    await user.keyboard('{Tab}');
    expect(beta).toHaveFocus();

    rerender(
      <ModalDialog open onClose={() => {}} labelledBy="rerender-title">
        <h2 id="rerender-title">Rerender Modal</h2>
        <button type="button">Alpha</button>
        <button type="button">Beta</button>
      </ModalDialog>,
    );

    expect(beta).toHaveFocus();
  });

  it('uses semantic scrim backdrop classes by default instead of bg-slate-900/50', () => {
    render(
      <ModalDialog open onClose={() => {}} labelledBy="scrim-title">
        <h2 id="scrim-title">Scrim Modal</h2>
        <button type="button">Close</button>
      </ModalDialog>,
    );

    const backdrop = screen.getByRole('presentation');
    expect(backdrop).toHaveClass('bg-scrim/50', 'dark:bg-scrim/70');
    expect(backdrop).not.toHaveClass('bg-slate-900/50');
  });

  it('defines theme-invariant --md-scrim (#000000) and --color-scrim tokens in light and dark themes', () => {
    const indexCss = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8');
    const lightRootMatch = indexCss.match(/:root\s*\{([^}]*)\}/);
    const darkRootMatch = indexCss.match(/:root\[data-theme='dark'\]\s*\{([^}]*)\}/);
    const themeInlineMatch = indexCss.match(/@theme inline\s*\{([^}]*)\}/);

    expect(lightRootMatch?.[1]).toMatch(/--md-scrim:\s*#000000;/);
    expect(darkRootMatch?.[1]).toMatch(/--md-scrim:\s*#000000;/);
    expect(themeInlineMatch?.[1]).toMatch(/--color-scrim:\s*var\(--md-scrim\);/);

    const style = document.createElement('style');
    style.textContent = `${lightRootMatch?.[0] ?? ''}\n${darkRootMatch?.[0] ?? ''}`;
    document.head.appendChild(style);
    try {
      document.documentElement.removeAttribute('data-theme');
      expect(getComputedStyle(document.documentElement).getPropertyValue('--md-scrim').trim()).toBe(
        '#000000',
      );

      document.documentElement.setAttribute('data-theme', 'dark');
      expect(getComputedStyle(document.documentElement).getPropertyValue('--md-scrim').trim()).toBe(
        '#000000',
      );
    } finally {
      document.documentElement.removeAttribute('data-theme');
      style.remove();
    }
  });

  it('applies custom backdropClassName to the presentation backdrop container', () => {
    render(
      <ModalDialog
        open
        onClose={() => {}}
        labelledBy="drawer-title"
        backdropClassName="fixed inset-0 z-50 flex justify-end bg-slate-900/40"
      >
        <h2 id="drawer-title">Drawer Modal</h2>
        <button type="button">Close</button>
      </ModalDialog>,
    );

    const backdrop = screen.getByRole('presentation');
    expect(backdrop).toHaveClass('justify-end');
    expect(backdrop).toHaveClass('bg-slate-900/40');
  });

  it('restores focus to returnFocusRef when the triggering element unmounts before close', async () => {
    const user = userEvent.setup();

    function MenuTriggeredModalHarness() {
      const [menuOpen, setMenuOpen] = useState(false);
      const [modalOpen, setModalOpen] = useState(false);
      const menuButtonRef = useRef<HTMLButtonElement | null>(null);

      return (
        <div>
          <button ref={menuButtonRef} type="button" onClick={() => setMenuOpen((v) => !v)}>
            Account menu
          </button>
          {menuOpen && (
            <div role="menu">
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  setModalOpen(true);
                }}
              >
                Change password
              </button>
            </div>
          )}
          <ModalDialog
            open={modalOpen}
            onClose={() => setModalOpen(false)}
            labelledBy="fallback-modal-title"
            returnFocusRef={menuButtonRef}
          >
            <h2 id="fallback-modal-title">Fallback Modal</h2>
            <button type="button" onClick={() => setModalOpen(false)}>
              Cancel
            </button>
          </ModalDialog>
        </div>
      );
    }

    render(<MenuTriggeredModalHarness />);
    const menuButton = screen.getByRole('button', { name: /account menu/i });
    await user.click(menuButton);
    await user.click(screen.getByRole('menuitem', { name: /change password/i }));

    expect(screen.getByRole('dialog', { name: /fallback modal/i })).toBeInTheDocument();
    await user.keyboard('{Escape}');

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(menuButton).toHaveFocus();
  });
});
