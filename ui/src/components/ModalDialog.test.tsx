import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { useEffect, useRef, useState } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { MODAL_DIALOG_SURFACE_CLASS, ModalDialog, useModalFocusContext } from './ModalDialog';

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
    expect(dialog).toHaveAttribute('tabindex', '-1');
    expect(dialog).toHaveClass('focus-ring-visible');
    expect(dialog).not.toHaveClass('focus:outline-none');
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

  it('caps default centered dialogs to the dynamic viewport with flex-col and fallback vertical scroll', () => {
    render(
      <ModalDialog open onClose={() => {}} labelledBy="viewport-cap-title">
        <h2 id="viewport-cap-title">Viewport Capped Modal</h2>
        <p>Long body content</p>
      </ModalDialog>,
    );

    const dialog = screen.getByRole('dialog', { name: /viewport capped modal/i });
    expect(dialog).toHaveClass('flex', 'flex-col', 'max-h-[calc(100dvh-2rem)]', 'overflow-y-auto');
  });

  it('adds viewport height cap and fallback vertical scroll to custom-styled centered dialogs without height overrides', () => {
    render(
      <ModalDialog
        open
        onClose={() => {}}
        labelledBy="custom-centered-title"
        className="w-full max-w-md rounded-2xl border border-outline bg-white p-5 shadow-xl space-y-4"
      >
        <h2 id="custom-centered-title">Custom Centered Modal</h2>
        <p>Body content</p>
      </ModalDialog>,
    );

    const dialog = screen.getByRole('dialog', { name: /custom centered modal/i });
    expect(dialog).toHaveClass('max-h-[calc(100dvh-2rem)]', 'overflow-y-auto');
    expect(dialog).not.toHaveClass('overflow-hidden');
  });

  it('pins header and footer slots around a focusable ScrollableRegion body container', () => {
    render(
      <ModalDialog
        open
        onClose={() => {}}
        labelledBy="slotted-modal-title"
        dialogTestId="slotted-modal-dialog"
        header={<h2 id="slotted-modal-title">Slotted Modal</h2>}
        bodyClassName="px-5 py-4"
        footer={<button type="button">Save</button>}
      >
        <p>Scrollable content</p>
      </ModalDialog>,
    );

    const dialog = screen.getByTestId('slotted-modal-dialog');
    expect(dialog).toHaveRole('dialog');
    expect(dialog).toHaveAccessibleName('Slotted Modal');
    expect(dialog).toHaveClass('flex', 'flex-col', 'max-h-[calc(100dvh-2rem)]', 'overflow-hidden');
    expect(dialog).not.toHaveClass('overflow-y-auto');

    const heading = screen.getByRole('heading', { name: /slotted modal/i });
    expect(heading.parentElement).toHaveClass('shrink-0');

    const bodyRegion = screen.getByRole('region', { name: /slotted modal/i });
    expect(bodyRegion).toHaveAttribute('tabindex', '0');
    expect(bodyRegion).toHaveAttribute('aria-labelledby', 'slotted-modal-title');
    expect(bodyRegion).not.toHaveAttribute('aria-label');
    expect(bodyRegion).toHaveClass(
      'flex-1',
      'min-h-0',
      'overflow-y-auto',
      'focus-visible:outline-offset-[-2px]',
      'px-5',
      'py-4',
    );
    expect(bodyRegion).toContainElement(screen.getByText('Scrollable content'));

    const saveButton = screen.getByRole('button', { name: /^save$/i });
    expect(saveButton.parentElement).toHaveClass('shrink-0');
  });

  it('supports a custom bodyAriaLabel for the slotted ScrollableRegion', () => {
    render(
      <ModalDialog
        open
        onClose={() => {}}
        labelledBy="custom-body-label-title"
        bodyAriaLabel="Policy diff details"
        header={<h2 id="custom-body-label-title">Review changes</h2>}
      >
        <p>Diff body</p>
      </ModalDialog>,
    );

    const bodyRegion = screen.getByRole('region', { name: 'Policy diff details' });
    expect(bodyRegion).toHaveAttribute('aria-label', 'Policy diff details');
    expect(bodyRegion).not.toHaveAttribute('aria-labelledby');
    expect(bodyRegion).toHaveAttribute('tabindex', '0');
  });

  it('prefers the first interactive control over ScrollableRegion for initial focus while keeping the body in the Tab loop', async () => {
    const user = userEvent.setup();
    render(
      <ModalDialog
        open
        onClose={() => {}}
        labelledBy="precedence-title"
        header={<h2 id="precedence-title">Precedence Modal</h2>}
        footer={<button type="button">Confirm</button>}
      >
        <p>Read-only summary</p>
        <button type="button">Body Action</button>
      </ModalDialog>,
    );

    const bodyRegion = screen.getByRole('region', { name: /precedence modal/i });
    const bodyAction = screen.getByRole('button', { name: /^body action$/i });
    const confirmButton = screen.getByRole('button', { name: /^confirm$/i });

    // Initial focus skips the ScrollableRegion and lands on the first interactive control.
    expect(bodyAction).toHaveFocus();

    // Forward Tab reaches footer, then wraps to the ScrollableRegion body, then back to Body Action.
    await user.keyboard('{Tab}');
    expect(confirmButton).toHaveFocus();
    await user.keyboard('{Tab}');
    expect(bodyRegion).toHaveFocus();
    await user.keyboard('{Tab}');
    expect(bodyAction).toHaveFocus();

    // Shift+Tab from Body Action moves directly to the ScrollableRegion body.
    await user.keyboard('{Shift>}{Tab}{/Shift}');
    expect(bodyRegion).toHaveFocus();
  });

  it('falls back to focusing the ScrollableRegion body when a slotted dialog has no interactive controls', async () => {
    const user = userEvent.setup();
    render(
      <ModalDialog
        open
        onClose={() => {}}
        labelledBy="readonly-slotted-title"
        header={<h2 id="readonly-slotted-title">Read-only Slotted Modal</h2>}
        footer={
          <button type="button" disabled>
            Disabled Footer Action
          </button>
        }
      >
        <p>Long read-only text with no focusable controls.</p>
      </ModalDialog>,
    );

    const bodyRegion = screen.getByRole('region', { name: /read-only slotted modal/i });
    expect(bodyRegion).toHaveFocus();

    await user.keyboard('{Tab}');
    expect(bodyRegion).toHaveFocus();
    await user.keyboard('{Shift>}{Tab}{/Shift}');
    expect(bodyRegion).toHaveFocus();
  });

  it('submits slotted form dialogs via both Enter key and pinned footer submit button', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn((e: React.SubmitEvent<HTMLFormElement>) => e.preventDefault());

    render(
      <ModalDialog
        open
        onClose={() => {}}
        labelledBy="slotted-form-title"
        header={<h2 id="slotted-form-title">Slotted Form Modal</h2>}
        formProps={{ onSubmit, 'aria-label': 'Slotted form' }}
        footer={<button type="submit">Submit form</button>}
      >
        <label htmlFor="slotted-input">Name</label>
        <input id="slotted-input" type="text" defaultValue="alpha" />
      </ModalDialog>,
    );

    const input = screen.getByLabelText('Name');
    await user.click(input);
    await user.keyboard('{Enter}');
    expect(onSubmit).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: /submit form/i }));
    expect(onSubmit).toHaveBeenCalledTimes(2);
  });

  it('preserves full-height slide-over drawer overrides without adding centered viewport caps', () => {
    render(
      <ModalDialog
        open
        onClose={() => {}}
        labelledBy="slide-over-title"
        backdropClassName="fixed inset-0 z-50 flex justify-end bg-slate-900/25"
        className="flex h-full w-full max-w-[480px] flex-col border-l border-slate-200 bg-white shadow-2xl"
        header={
          <div>
            <h2 id="slide-over-title">Slide-over Drawer</h2>
            <button type="button">Close</button>
          </div>
        }
        footer={<div>Drawer footer</div>}
      >
        <p>Slide-over drawer body</p>
      </ModalDialog>,
    );

    const dialog = screen.getByRole('dialog', { name: /slide-over drawer/i });
    expect(dialog).toHaveClass('h-full', 'flex', 'flex-col', 'max-w-[480px]', 'overflow-hidden');
    expect(dialog).not.toHaveClass('max-h-[calc(100dvh-2rem)]');
    expect(dialog).not.toHaveClass('overflow-y-auto');

    const bodyRegion = screen.getByRole('region', { name: /slide-over drawer/i });
    expect(bodyRegion).toHaveAttribute('tabindex', '0');
    expect(bodyRegion).toHaveClass('flex-1', 'min-h-0', 'overflow-y-auto');
  });

  it('scopes Escape, Tab focus trap, and backdrop clicks to the topmost nested dialog', async () => {
    const user = userEvent.setup();

    function NestedHarness() {
      const [outerOpen, setOuterOpen] = useState(false);
      const [innerOpen, setInnerOpen] = useState(false);

      return (
        <div>
          <button type="button" onClick={() => setOuterOpen(true)}>
            Open outer
          </button>
          <ModalDialog
            open={outerOpen}
            onClose={() => setOuterOpen(false)}
            labelledBy="outer-dialog-title"
          >
            <h2 id="outer-dialog-title">Outer Dialog</h2>
            <button type="button" onClick={() => setInnerOpen(true)}>
              Open inner
            </button>
            <button type="button">Outer trailing</button>
          </ModalDialog>
          <ModalDialog
            open={innerOpen}
            onClose={() => setInnerOpen(false)}
            labelledBy="inner-dialog-title"
          >
            <h2 id="inner-dialog-title">Inner Dialog</h2>
            <button type="button">Inner first</button>
            <button type="button">Inner second</button>
          </ModalDialog>
        </div>
      );
    }

    render(<NestedHarness />);

    const openOuterBtn = screen.getByRole('button', { name: /open outer/i });
    await user.click(openOuterBtn);

    const openInnerBtn = screen.getByRole('button', { name: /open inner/i });
    expect(openInnerBtn).toHaveFocus();

    await user.click(openInnerBtn);
    const innerFirst = screen.getByRole('button', { name: /inner first/i });
    const innerSecond = screen.getByRole('button', { name: /inner second/i });
    expect(innerFirst).toHaveFocus();

    // Tab and Shift+Tab cycle strictly inside the topmost (inner) dialog.
    await user.keyboard('{Tab}');
    expect(innerSecond).toHaveFocus();
    await user.keyboard('{Tab}');
    expect(innerFirst).toHaveFocus();
    await user.keyboard('{Shift>}{Tab}{/Shift}');
    expect(innerSecond).toHaveFocus();

    // Clicking the underlying outer backdrop is ignored while inner dialog is topmost.
    const backdrops = screen.getAllByRole('presentation');
    fireEvent.mouseDown(backdrops[0]!);
    expect(screen.getByRole('dialog', { name: /outer dialog/i })).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: /inner dialog/i })).toBeInTheDocument();

    // Pressing Escape closes only the inner dialog and restores focus to Open inner inside outer dialog.
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: /inner dialog/i })).not.toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: /outer dialog/i })).toBeInTheDocument();
    expect(openInnerBtn).toHaveFocus();

    // Pressing Escape again now closes the outer dialog and restores focus to Open outer.
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: /outer dialog/i })).not.toBeInTheDocument();
    expect(openOuterBtn).toHaveFocus();
  });

  it('invokes onPreventedClose on Escape and backdrop click when preventClose is true', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const onPreventedClose = vi.fn();

    render(
      <ModalDialog
        open
        onClose={onClose}
        preventClose
        onPreventedClose={onPreventedClose}
        labelledBy="guarded-title"
      >
        <h2 id="guarded-title">Guarded Modal</h2>
        <button type="button">Action</button>
      </ModalDialog>,
    );

    const dialog = screen.getByRole('dialog', { name: /guarded modal/i });
    const backdrop = dialog.parentElement;
    expect(backdrop).not.toBeNull();

    await user.keyboard('{Escape}');
    expect(onPreventedClose).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.mouseDown(backdrop!);
    expect(onPreventedClose).toHaveBeenCalledTimes(2);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('advances Tab and Shift+Tab in DOM order from a focused aria-disabled element while excluding aria-disabled from wrap targets', async () => {
    const user = userEvent.setup();
    render(
      <ModalDialog open onClose={() => {}} labelledBy="aria-disabled-tab-title">
        <h2 id="aria-disabled-tab-title">Aria Disabled Tab Modal</h2>
        <button type="button" aria-disabled="true">
          Leading busy
        </button>
        <button type="button">Close</button>
        <button type="button" aria-disabled="true">
          Retrying…
        </button>
        <button type="button">Cancel</button>
        <button type="button" aria-disabled="true">
          Trailing busy
        </button>
      </ModalDialog>,
    );

    const leadingBusy = screen.getByRole('button', { name: 'Leading busy' });
    const closeBtn = screen.getByRole('button', { name: 'Close' });
    const retryingBtn = screen.getByRole('button', { name: 'Retrying…' });
    const cancelBtn = screen.getByRole('button', { name: 'Cancel' });
    const trailingBusy = screen.getByRole('button', { name: 'Trailing busy' });

    // Middle aria-disabled control: Tab -> Cancel, Shift+Tab -> Close.
    retryingBtn.focus();
    expect(document.activeElement).toBe(retryingBtn);
    await user.keyboard('{Tab}');
    expect(document.activeElement).toBe(cancelBtn);

    retryingBtn.focus();
    await user.keyboard('{Shift>}{Tab}{/Shift}');
    expect(document.activeElement).toBe(closeBtn);

    // Leading aria-disabled control: Tab -> Close, Shift+Tab wraps to Cancel (skipping trailing busy).
    leadingBusy.focus();
    await user.keyboard('{Tab}');
    expect(document.activeElement).toBe(closeBtn);

    leadingBusy.focus();
    await user.keyboard('{Shift>}{Tab}{/Shift}');
    expect(document.activeElement).toBe(cancelBtn);

    // Trailing aria-disabled control: Tab wraps to Close (skipping leading busy), Shift+Tab -> Cancel.
    trailingBusy.focus();
    await user.keyboard('{Tab}');
    expect(document.activeElement).toBe(closeBtn);

    trailingBusy.focus();
    await user.keyboard('{Shift>}{Tab}{/Shift}');
    expect(document.activeElement).toBe(cancelBtn);
  });

  it('exposes restoreModalFocus via useModalFocusContext targeting initialFocusRef, first enabled control, or dialogRef', async () => {
    const user = userEvent.setup();

    function RestoreButton() {
      const modalFocus = useModalFocusContext();
      return (
        <button type="button" onClick={() => modalFocus?.restoreModalFocus()}>
          Restore focus
        </button>
      );
    }

    function ContextHarness({
      useInitialFocus = false,
      disableControls = false,
    }: {
      useInitialFocus?: boolean;
      disableControls?: boolean;
    }) {
      const initialRef = useRef<HTMLButtonElement | null>(null);
      return (
        <ModalDialog
          open
          onClose={() => {}}
          labelledBy="context-modal-title"
          initialFocusRef={useInitialFocus ? initialRef : undefined}
        >
          <h2 id="context-modal-title">Context Modal</h2>
          <button type="button" disabled={disableControls}>
            First Enabled
          </button>
          <button ref={initialRef} type="button" disabled={disableControls}>
            Preferred Initial
          </button>
          {!disableControls && <RestoreButton />}
        </ModalDialog>
      );
    }

    const withInitial = render(<ContextHarness useInitialFocus />);
    await user.click(screen.getByRole('button', { name: 'Restore focus' }));
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Preferred Initial' }));
    withInitial.unmount();

    const withFirstEnabled = render(<ContextHarness />);
    await user.click(screen.getByRole('button', { name: 'Restore focus' }));
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'First Enabled' }));
    withFirstEnabled.unmount();

    function DialogFallbackHarness() {
      const modalFocus = useModalFocusContext();
      return (
        <button type="button" aria-disabled="true" onClick={() => modalFocus?.restoreModalFocus()}>
          Only Busy
        </button>
      );
    }

    render(
      <ModalDialog open onClose={() => {}} labelledBy="dialog-fallback-title">
        <h2 id="dialog-fallback-title">Dialog Fallback Modal</h2>
        <DialogFallbackHarness />
      </ModalDialog>,
    );
    const dialog = screen.getByRole('dialog', { name: 'Dialog Fallback Modal' });
    await user.click(screen.getByRole('button', { name: 'Only Busy' }));
    expect(document.activeElement).toBe(dialog);
  });

  it('forwards optional dialogId onto the role="dialog" container', () => {
    const { rerender } = render(
      <ModalDialog open onClose={() => {}} labelledBy="dialog-id-title" dialogId="custom-dialog-id">
        <h2 id="dialog-id-title">Custom ID Modal</h2>
        <button type="button">Close</button>
      </ModalDialog>,
    );

    const dialog = screen.getByRole('dialog', { name: 'Custom ID Modal' });
    expect(dialog).toHaveAttribute('id', 'custom-dialog-id');

    rerender(
      <ModalDialog open onClose={() => {}} labelledBy="dialog-id-title">
        <h2 id="dialog-id-title">Custom ID Modal</h2>
        <button type="button">Close</button>
      </ModalDialog>,
    );

    expect(screen.getByRole('dialog', { name: 'Custom ID Modal' })).not.toHaveAttribute('id');
  });

  it('applies canonical Material 3 surface tokens by default and when only width/spacing classes are passed', () => {
    const expectedSurfaceClasses = MODAL_DIALOG_SURFACE_CLASS.split(' ');

    const { rerender } = render(
      <ModalDialog open onClose={() => {}} labelledBy="surface-title">
        <h2 id="surface-title">Default Surface Modal</h2>
        <button type="button">Close</button>
      </ModalDialog>,
    );

    const defaultDialog = screen.getByRole('dialog', { name: 'Default Surface Modal' });
    expect(defaultDialog).toHaveClass(...expectedSurfaceClasses);

    rerender(
      <ModalDialog
        open
        onClose={() => {}}
        labelledBy="surface-title"
        className="w-full max-w-lg p-6"
      >
        <h2 id="surface-title">Default Surface Modal</h2>
        <button type="button">Close</button>
      </ModalDialog>,
    );

    const inheritedDialog = screen.getByRole('dialog', { name: 'Default Surface Modal' });
    expect(inheritedDialog).toHaveClass('w-full', 'max-w-lg', 'p-6', ...expectedSurfaceClasses);

    rerender(
      <ModalDialog
        open
        onClose={() => {}}
        labelledBy="surface-title"
        className="flex h-full w-full max-w-[460px] flex-col border-l border-outline bg-white shadow-2xl"
      >
        <h2 id="surface-title">Default Surface Modal</h2>
        <button type="button">Close</button>
      </ModalDialog>,
    );

    const drawerDialog = screen.getByRole('dialog', { name: 'Default Surface Modal' });
    expect(drawerDialog).not.toHaveClass('rounded-2xl');
    expect(drawerDialog).not.toHaveClass('shadow-xl');
    expect(drawerDialog).toHaveClass('h-full', 'border-l', 'border-outline', 'shadow-2xl');
  });

  it('recovers focus inside the topmost dialog when a focused child unmounts while open', async () => {
    const user = userEvent.setup();

    function UnmountFocusedChildHarness() {
      const [showForm, setShowForm] = useState(true);
      const [showExtra, setShowExtra] = useState(true);

      return (
        <ModalDialog open onClose={() => {}} labelledBy="unmount-recovery-title">
          <h2 id="unmount-recovery-title">Unmount Recovery Modal</h2>
          <button type="button">Close</button>
          {showExtra && <p>Transient banner</p>}
          {showForm ? (
            <div>
              <label htmlFor="transient-input">Secret field</label>
              <input id="transient-input" type="text" />
              <button type="button" onClick={() => setShowForm(false)}>
                Remove form
              </button>
              <button type="button" onClick={() => setShowExtra(false)}>
                Remove banner
              </button>
            </div>
          ) : (
            <div role="alert">Resource removed</div>
          )}
        </ModalDialog>
      );
    }

    render(<UnmountFocusedChildHarness />);
    const dialog = screen.getByRole('dialog', { name: 'Unmount Recovery Modal' });
    const closeBtn = screen.getByRole('button', { name: 'Close' });
    const input = screen.getByLabelText('Secret field');

    // Removing an unfocused sibling does not steal focus from the currently focused input.
    input.focus();
    expect(document.activeElement).toBe(input);
    fireEvent.click(screen.getByRole('button', { name: 'Remove banner' }));
    await Promise.resolve();
    expect(screen.queryByText('Transient banner')).not.toBeInTheDocument();
    expect(document.activeElement).toBe(input);

    // Unmounting the currently focused control drops focus to document.body, which ModalDialog recovers.
    await user.click(screen.getByRole('button', { name: 'Remove form' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Resource removed');
    await waitFor(() => {
      expect(document.activeElement).not.toBe(document.body);
      expect(dialog.contains(document.activeElement)).toBe(true);
      expect(document.activeElement).toBe(closeBtn);
    });
  });

  it('does not trigger outer dialog focus recovery when a nested dialog is topmost or when closing', async () => {
    const user = userEvent.setup();

    function NestedRemovalHarness() {
      const [outerOpen, setOuterOpen] = useState(false);
      const [innerOpen, setInnerOpen] = useState(false);
      const [showOuterChild, setShowOuterChild] = useState(true);

      return (
        <div>
          <button type="button" onClick={() => setOuterOpen(true)}>
            Launch outer
          </button>
          <ModalDialog
            open={outerOpen}
            onClose={() => setOuterOpen(false)}
            labelledBy="outer-recovery-title"
          >
            <h2 id="outer-recovery-title">Outer Recovery Dialog</h2>
            <button type="button" onClick={() => setInnerOpen(true)}>
              Launch inner
            </button>
            {showOuterChild && <p>Outer transient node</p>}
          </ModalDialog>
          <ModalDialog
            open={innerOpen}
            onClose={() => setInnerOpen(false)}
            labelledBy="inner-recovery-title"
          >
            <h2 id="inner-recovery-title">Inner Recovery Dialog</h2>
            <button type="button" onClick={() => setShowOuterChild(false)}>
              Mutate outer
            </button>
          </ModalDialog>
        </div>
      );
    }

    render(<NestedRemovalHarness />);
    const launchOuter = screen.getByRole('button', { name: 'Launch outer' });
    await user.click(launchOuter);
    await user.click(screen.getByRole('button', { name: 'Launch inner' }));

    const mutateOuterBtn = screen.getByRole('button', { name: 'Mutate outer' });
    expect(mutateOuterBtn).toHaveFocus();

    // Mutating the underlying outer dialog while inner is topmost must leave focus inside inner.
    await user.click(mutateOuterBtn);
    expect(mutateOuterBtn).toHaveFocus();

    // Closing both dialogs restores focus to the original trigger rather than pulling it into the closing dialog.
    await user.keyboard('{Escape}');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(launchOuter).toHaveFocus();
  });

  it('locks document scroll while open, compensates scrollbar width preserving safe-area padding, and restores exact prior inline styles on close', async () => {
    const user = userEvent.setup();
    const originalInnerWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth');
    const originalClientWidth = Object.getOwnPropertyDescriptor(
      document.documentElement,
      'clientWidth',
    );
    const originalHtmlOverflow = document.documentElement.style.overflow;
    const originalBodyOverflow = document.body.style.overflow;
    const originalBodyPaddingRight = document.body.style.paddingRight;

    try {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
      Object.defineProperty(document.documentElement, 'clientWidth', {
        configurable: true,
        value: 1265,
      });

      // Case 1: Empty prior inline padding preserves env(safe-area-inset-right) via calc().
      document.documentElement.style.overflow = '';
      document.body.style.overflow = '';
      document.body.style.paddingRight = '';

      const first = render(<TestHarness />);
      await user.click(screen.getByRole('button', { name: /open modal/i }));

      expect(document.documentElement.style.overflow).toBe('hidden');
      expect(document.body.style.overflow).toBe('hidden');
      expect(document.body.style.paddingRight).toBe('calc(env(safe-area-inset-right, 0px) + 15px)');

      await user.keyboard('{Escape}');
      expect(document.documentElement.style.overflow).toBe('');
      expect(document.body.style.overflow).toBe('');
      expect(document.body.style.paddingRight).toBe('');
      first.unmount();

      // Case 2: Existing inline overflow and paddingRight are preserved and restored on unmount.
      document.documentElement.style.overflow = 'auto';
      document.body.style.overflow = 'scroll';
      document.body.style.paddingRight = '10px';

      const second = render(
        <ModalDialog open onClose={() => {}} labelledBy="inline-padding-title">
          <h2 id="inline-padding-title">Inline Padding Modal</h2>
          <button type="button">Close</button>
        </ModalDialog>,
      );

      expect(document.documentElement.style.overflow).toBe('hidden');
      expect(document.body.style.overflow).toBe('hidden');
      expect(document.body.style.paddingRight).toBe('calc(25px)');

      second.unmount();
      expect(document.documentElement.style.overflow).toBe('auto');
      expect(document.body.style.overflow).toBe('scroll');
      expect(document.body.style.paddingRight).toBe('10px');
    } finally {
      document.documentElement.style.overflow = originalHtmlOverflow;
      document.body.style.overflow = originalBodyOverflow;
      document.body.style.paddingRight = originalBodyPaddingRight;
      if (originalInnerWidth) {
        Object.defineProperty(window, 'innerWidth', originalInnerWidth);
      }
      if (originalClientWidth) {
        Object.defineProperty(document.documentElement, 'clientWidth', originalClientWidth);
      }
    }
  });

  it('keeps document scroll locked across stacked dialogs until the last dialog closes', async () => {
    const user = userEvent.setup();
    const originalInnerWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth');
    const originalClientWidth = Object.getOwnPropertyDescriptor(
      document.documentElement,
      'clientWidth',
    );
    const originalHtmlOverflow = document.documentElement.style.overflow;
    const originalBodyOverflow = document.body.style.overflow;
    const originalBodyPaddingRight = document.body.style.paddingRight;

    function StackedScrollHarness() {
      const [outerOpen, setOuterOpen] = useState(false);
      const [innerOpen, setInnerOpen] = useState(false);

      return (
        <div>
          <button type="button" onClick={() => setOuterOpen(true)}>
            Open outer
          </button>
          <ModalDialog
            open={outerOpen}
            onClose={() => setOuterOpen(false)}
            labelledBy="stacked-outer-title"
          >
            <h2 id="stacked-outer-title">Stacked Outer</h2>
            <button type="button" onClick={() => setInnerOpen(true)}>
              Open inner
            </button>
          </ModalDialog>
          <ModalDialog
            open={innerOpen}
            onClose={() => setInnerOpen(false)}
            labelledBy="stacked-inner-title"
          >
            <h2 id="stacked-inner-title">Stacked Inner</h2>
            <button type="button" onClick={() => setInnerOpen(false)}>
              Close inner
            </button>
          </ModalDialog>
        </div>
      );
    }

    try {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1200 });
      Object.defineProperty(document.documentElement, 'clientWidth', {
        configurable: true,
        value: 1184,
      });

      document.documentElement.style.overflow = '';
      document.body.style.overflow = '';
      document.body.style.paddingRight = '';

      render(<StackedScrollHarness />);

      // Open outer dialog -> locks scroll and applies 16px scrollbar compensation.
      await user.click(screen.getByRole('button', { name: /open outer/i }));
      expect(document.documentElement.style.overflow).toBe('hidden');
      expect(document.body.style.overflow).toBe('hidden');
      expect(document.body.style.paddingRight).toBe('calc(env(safe-area-inset-right, 0px) + 16px)');

      // Open inner dialog -> remains locked without double-compensating paddingRight.
      await user.click(screen.getByRole('button', { name: /open inner/i }));
      expect(document.documentElement.style.overflow).toBe('hidden');
      expect(document.body.style.overflow).toBe('hidden');
      expect(document.body.style.paddingRight).toBe('calc(env(safe-area-inset-right, 0px) + 16px)');

      // Close inner dialog -> outer is still open, so scroll stays locked.
      await user.keyboard('{Escape}');
      expect(screen.queryByRole('dialog', { name: /stacked inner/i })).not.toBeInTheDocument();
      expect(screen.getByRole('dialog', { name: /stacked outer/i })).toBeInTheDocument();
      expect(document.documentElement.style.overflow).toBe('hidden');
      expect(document.body.style.overflow).toBe('hidden');
      expect(document.body.style.paddingRight).toBe('calc(env(safe-area-inset-right, 0px) + 16px)');

      // Close outer dialog -> last dialog closed, styles restored.
      await user.keyboard('{Escape}');
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(document.documentElement.style.overflow).toBe('');
      expect(document.body.style.overflow).toBe('');
      expect(document.body.style.paddingRight).toBe('');
    } finally {
      document.documentElement.style.overflow = originalHtmlOverflow;
      document.body.style.overflow = originalBodyOverflow;
      document.body.style.paddingRight = originalBodyPaddingRight;
      if (originalInnerWidth) {
        Object.defineProperty(window, 'innerWidth', originalInnerWidth);
      }
      if (originalClientWidth) {
        Object.defineProperty(document.documentElement, 'clientWidth', originalClientWidth);
      }
    }
  });

  it('prevents scroll chaining with overscroll-contain on backdrop and scrollable body', () => {
    const { rerender } = render(
      <ModalDialog open onClose={() => {}} labelledBy="overscroll-default-title">
        <h2 id="overscroll-default-title">Default Overscroll Modal</h2>
        <p>Body</p>
      </ModalDialog>,
    );

    expect(screen.getByRole('presentation')).toHaveClass('overscroll-contain');
    expect(screen.getByRole('dialog', { name: /default overscroll modal/i })).toHaveClass(
      'overscroll-contain',
    );

    rerender(
      <ModalDialog
        open
        onClose={() => {}}
        labelledBy="overscroll-slotted-title"
        backdropClassName="fixed inset-0 z-50 flex justify-end bg-scrim/40"
        header={<h2 id="overscroll-slotted-title">Slotted Overscroll Modal</h2>}
      >
        <p>Scrollable body</p>
      </ModalDialog>,
    );

    expect(screen.getByRole('presentation')).toHaveClass('overscroll-contain');
    expect(screen.getByRole('region', { name: /slotted overscroll modal/i })).toHaveClass(
      'overscroll-contain',
    );
  });

  it('forwards bodyRef to the slotted ScrollableRegion while preserving internal focus management', () => {
    const bodyRef = { current: null as HTMLDivElement | null };

    const { rerender } = render(
      <ModalDialog
        open
        onClose={() => {}}
        labelledBy="body-ref-title"
        header={<h2 id="body-ref-title">Body Ref Modal</h2>}
        bodyRef={bodyRef}
      >
        <button type="button">Primary action</button>
      </ModalDialog>,
    );

    const region = screen.getByRole('region', { name: /body ref modal/i });
    expect(bodyRef.current).toBe(region);
    // Internal bodyScrollRef must still skip the scrollable region when picking initial focus.
    expect(screen.getByRole('button', { name: /primary action/i })).toHaveFocus();

    let callbackNode: HTMLDivElement | null = null;
    rerender(
      <ModalDialog
        open
        onClose={() => {}}
        labelledBy="body-ref-title"
        header={<h2 id="body-ref-title">Body Ref Modal</h2>}
        bodyRef={(node) => {
          callbackNode = node;
        }}
      >
        <button type="button">Primary action</button>
      </ModalDialog>,
    );

    expect(callbackNode).toBe(region);
  });

  it('recovers focus inside the dialog when a focused button or input receives the native disabled attribute', async () => {
    const user = userEvent.setup();

    function DisabledControlHarness() {
      const [buttonDisabled, setButtonDisabled] = useState(false);
      const [inputDisabled, setInputDisabled] = useState(false);
      const [softDisabled, setSoftDisabled] = useState(false);

      return (
        <ModalDialog open onClose={() => {}} labelledBy="disabled-recovery-title">
          <h2 id="disabled-recovery-title">Disabled Control Recovery</h2>
          <button type="button">Safe fallback</button>
          <label htmlFor="submitting-input">Submitting field</label>
          <input
            id="submitting-input"
            type="text"
            disabled={inputDisabled}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                setInputDisabled(true);
                // Simulate browser blurring a natively disabled input to document.body.
                e.currentTarget.blur();
              }
            }}
          />
          <button
            type="button"
            disabled={buttonDisabled}
            onClick={(e) => {
              setButtonDisabled(true);
              // Simulate browser blurring a natively disabled button to document.body.
              e.currentTarget.blur();
            }}
          >
            Disable self
          </button>
          <button
            type="button"
            aria-disabled={softDisabled || undefined}
            onClick={() => setSoftDisabled(true)}
          >
            Soft disable self
          </button>
        </ModalDialog>
      );
    }

    render(<DisabledControlHarness />);
    const dialog = screen.getByRole('dialog', { name: 'Disabled Control Recovery' });
    const safeFallback = screen.getByRole('button', { name: 'Safe fallback' });
    const disableSelfBtn = screen.getByRole('button', { name: 'Disable self' });
    const input = screen.getByLabelText('Submitting field');
    const softDisableBtn = screen.getByRole('button', { name: 'Soft disable self' });

    // Soft-disabling via aria-disabled="true" keeps focus on the control without stealing it.
    await user.click(softDisableBtn);
    expect(softDisableBtn).toHaveAttribute('aria-disabled', 'true');
    await new Promise((resolveFrame) => window.setTimeout(resolveFrame, 30));
    expect(softDisableBtn).toHaveFocus();

    // Disabling a focused button recovers focus inside the dialog to the first enabled control.
    await user.click(disableSelfBtn);
    expect(disableSelfBtn).toBeDisabled();
    await waitFor(() => {
      expect(document.activeElement).not.toBe(document.body);
      expect(dialog.contains(document.activeElement)).toBe(true);
      expect(safeFallback).toHaveFocus();
    });

    // Disabling a focused input on Enter recovers focus inside the dialog.
    input.focus();
    expect(input).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(input).toBeDisabled();
    await waitFor(() => {
      expect(document.activeElement).not.toBe(document.body);
      expect(dialog.contains(document.activeElement)).toBe(true);
      expect(safeFallback).toHaveFocus();
    });
  });

  it('recovers focus inside the dialog when an ancestor container receives the inert attribute', async () => {
    const user = userEvent.setup();

    function InertAncestorHarness() {
      const [sectionInert, setSectionInert] = useState(false);

      return (
        <ModalDialog open onClose={() => {}} labelledBy="inert-recovery-title">
          <h2 id="inert-recovery-title">Inert Ancestor Recovery</h2>
          <button type="button">Header close</button>
          <div data-testid="inert-section" inert={sectionInert}>
            <button type="button" onClick={() => setSectionInert(true)}>
              Lock section
            </button>
          </div>
        </ModalDialog>
      );
    }

    render(<InertAncestorHarness />);
    const dialog = screen.getByRole('dialog', { name: 'Inert Ancestor Recovery' });
    const headerClose = screen.getByRole('button', { name: 'Header close' });
    const lockBtn = screen.getByRole('button', { name: 'Lock section' });

    await user.click(lockBtn);
    expect(screen.getByTestId('inert-section')).toHaveAttribute('inert');

    await waitFor(() => {
      expect(document.activeElement).not.toBe(document.body);
      expect(dialog.contains(document.activeElement)).toBe(true);
      expect(headerClose).toHaveFocus();
    });
  });

  it('falls back to the dialog container when all interactive controls become disabled and keeps Escape and Tab contained', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();

    function AllDisabledHarness() {
      const [pending, setPending] = useState(false);

      return (
        <ModalDialog open onClose={onClose} labelledBy="all-disabled-recovery-title">
          <h2 id="all-disabled-recovery-title">All Disabled Recovery</h2>
          <label htmlFor="all-disabled-input">Confirmation</label>
          <input
            id="all-disabled-input"
            type="text"
            disabled={pending}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                setPending(true);
                e.currentTarget.blur();
              }
            }}
          />
          <button type="button" disabled={pending}>
            Confirm
          </button>
        </ModalDialog>
      );
    }

    render(<AllDisabledHarness />);
    const dialog = screen.getByRole('dialog', { name: 'All Disabled Recovery' });
    const input = screen.getByLabelText('Confirmation');

    expect(input).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(input).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Confirm' })).toBeDisabled();

    await waitFor(() => {
      expect(dialog).toHaveAttribute('tabindex', '-1');
      expect(dialog).toHaveFocus();
    });

    await user.keyboard('{Tab}');
    expect(dialog).toHaveFocus();
    await user.keyboard('{Shift>}{Tab}{/Shift}');
    expect(dialog).toHaveFocus();

    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('defers attribute-driven recovery by one frame so child focus handoff effects take precedence', async () => {
    const user = userEvent.setup();

    function ChildHandoffHarness() {
      const [submitted, setSubmitted] = useState(false);
      const initialRef = useRef<HTMLButtonElement | null>(null);
      const handoffTargetRef = useRef<HTMLInputElement | null>(null);

      useEffect(() => {
        if (submitted) {
          handoffTargetRef.current?.focus();
        }
      }, [submitted]);

      return (
        <ModalDialog
          open
          onClose={() => {}}
          labelledBy="child-handoff-title"
          initialFocusRef={initialRef}
        >
          <h2 id="child-handoff-title">Child Handoff Modal</h2>
          <button ref={initialRef} type="button">
            Default initial
          </button>
          <label htmlFor="handoff-input">Next entry</label>
          <input ref={handoffTargetRef} id="handoff-input" type="text" />
          <button
            type="button"
            disabled={submitted}
            onClick={(e) => {
              setSubmitted(true);
              // Simulate browser blurring the newly disabled button before passive effects run.
              e.currentTarget.blur();
            }}
          >
            Submit and hand off
          </button>
        </ModalDialog>
      );
    }

    render(<ChildHandoffHarness />);
    const handoffInput = screen.getByLabelText('Next entry');
    const submitBtn = screen.getByRole('button', { name: 'Submit and hand off' });

    await user.click(submitBtn);
    expect(submitBtn).toBeDisabled();

    // Wait beyond one animation frame to ensure ModalDialog's deferred recovery does not override child handoff.
    await new Promise((resolveFrame) => window.setTimeout(resolveFrame, 40));
    expect(handoffInput).toHaveFocus();
  });

  it('does not steal focus from an external portal or toast element when dialog controls become disabled', async () => {
    function ExternalPortalHarness() {
      const [disabled, setDisabled] = useState(false);

      return (
        <div>
          <ModalDialog open onClose={() => {}} labelledBy="external-portal-title">
            <h2 id="external-portal-title">External Portal Modal</h2>
            <button type="button" disabled={disabled}>
              Modal action
            </button>
          </ModalDialog>
          <div role="status">
            <button type="button" onClick={() => setDisabled(true)}>
              Dismiss toast
            </button>
          </div>
        </div>
      );
    }

    render(<ExternalPortalHarness />);
    const dismissToastBtn = screen.getByRole('button', { name: 'Dismiss toast' });
    dismissToastBtn.focus();
    expect(dismissToastBtn).toHaveFocus();

    fireEvent.click(dismissToastBtn);
    expect(screen.getByRole('button', { name: 'Modal action' })).toBeDisabled();

    // Wait beyond one animation frame to confirm external portal/toast focus is preserved.
    await new Promise((resolveFrame) => window.setTimeout(resolveFrame, 40));
    expect(dismissToastBtn).toHaveFocus();
  });
});
