import { Suspense, lazy, useRef, useState } from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { InlineDisclosure } from './InlineDisclosure';

function DisclosureHarness({ initialOpen = false }: { initialOpen?: boolean }) {
  const [open, setOpen] = useState(initialOpen);
  const [submitted, setSubmitted] = useState(false);

  return (
    <div>
      <button type="button">External button</button>
      <InlineDisclosure open={open} onOpenChange={setOpen}>
        {({ open: isOpen, triggerProps, panelProps, toggle, close }) => (
          <div>
            <button {...triggerProps} type="button" onClick={toggle}>
              Toggle panel
            </button>
            {isOpen && (
              <div {...panelProps}>
                <input aria-label="First field" type="text" />
                <button
                  type="button"
                  onClick={() => {
                    setSubmitted(true);
                    close();
                  }}
                >
                  Submit
                </button>
                <button type="button" onClick={close}>
                  Cancel
                </button>
              </div>
            )}
          </div>
        )}
      </InlineDisclosure>
      {submitted && <span>Submitted</span>}
    </div>
  );
}

function UnmountingTriggerHarness() {
  const [open, setOpen] = useState(false);
  const [swapped, setSwapped] = useState(false);
  const fallbackRef = useRef<HTMLButtonElement | null>(null);

  return (
    <InlineDisclosure open={open} onOpenChange={setOpen} fallbackFocusRef={fallbackRef}>
      {({ open: isOpen, triggerProps, panelProps, toggle }) => (
        <div>
          {swapped ? (
            <button ref={fallbackRef} type="button">
              Fallback action
            </button>
          ) : (
            <button {...triggerProps} type="button" onClick={toggle}>
              Open prompt
            </button>
          )}
          {isOpen && (
            <div {...panelProps}>
              <input aria-label="Reason" type="text" />
              <button
                type="button"
                onClick={() => {
                  setSwapped(true);
                  setOpen(false);
                }}
              >
                Confirm
              </button>
            </div>
          )}
        </div>
      )}
    </InlineDisclosure>
  );
}

describe('InlineDisclosure', () => {
  it('exposes aria-expanded and aria-controls, focuses first control on open, and restores focus on cancel and Escape', async () => {
    const user = userEvent.setup();
    render(<DisclosureHarness />);

    const trigger = screen.getByRole('button', { name: /toggle panel/i });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).not.toHaveAttribute('aria-controls');

    // Opening focuses the first interactive control inside the panel and exposes aria-controls.
    await user.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    const panelId = trigger.getAttribute('aria-controls');
    expect(panelId).toBeTruthy();
    const input = screen.getByLabelText(/first field/i);
    expect(document.getElementById(panelId!)).toContainElement(input);
    expect(input).toHaveFocus();

    // Clicking Cancel closes the panel, omits aria-controls, and restores focus to the trigger.
    await user.click(screen.getByRole('button', { name: /^cancel$/i }));
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).not.toHaveAttribute('aria-controls');
    expect(screen.queryByLabelText(/first field/i)).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();

    // Re-opening and pressing Escape dismisses the panel and restores focus to the trigger.
    await user.click(trigger);
    expect(screen.getByLabelText(/first field/i)).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveFocus();

    // Submitting closes the panel and restores focus to the trigger.
    await user.click(trigger);
    await user.click(screen.getByRole('button', { name: /^submit$/i }));
    expect(screen.getByText('Submitted')).toBeInTheDocument();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveFocus();
  });

  it('does not auto-focus on initial mount when open starts true', () => {
    render(<DisclosureHarness initialOpen />);
    expect(screen.getByLabelText(/first field/i)).not.toHaveFocus();
  });

  it('moves focus to fallbackFocusRef when the trigger unmounts on close', async () => {
    const user = userEvent.setup();
    render(<UnmountingTriggerHarness />);

    await user.click(screen.getByRole('button', { name: /open prompt/i }));
    expect(screen.getByLabelText(/reason/i)).toHaveFocus();

    await user.click(screen.getByRole('button', { name: /^confirm$/i }));
    expect(screen.getByRole('button', { name: /fallback action/i })).toHaveFocus();
  });

  it('moves focus to the first interactive control when lazy disclosure content resolves asynchronously', async () => {
    const user = userEvent.setup();
    let resolvePanel: (() => void) | null = null;
    const AsyncPanel = lazy(
      () =>
        new Promise<{ default: () => React.JSX.Element }>((resolve) => {
          resolvePanel = () =>
            resolve({
              default: function LoadedPanel() {
                return (
                  <div>
                    <input aria-label="Async first field" type="text" />
                    <button type="button">Save</button>
                  </div>
                );
              },
            });
        }),
    );

    function AsyncDisclosureHarness() {
      const [open, setOpen] = useState(false);
      return (
        <div>
          <button type="button">External button</button>
          <InlineDisclosure open={open} onOpenChange={setOpen}>
            {({ open: isOpen, triggerProps, panelProps, toggle }) => (
              <div>
                <button {...triggerProps} type="button" onClick={toggle}>
                  Open async panel
                </button>
                {isOpen && (
                  <div {...panelProps}>
                    <Suspense fallback={<div role="status">Loading panel…</div>}>
                      <AsyncPanel />
                    </Suspense>
                  </div>
                )}
              </div>
            )}
          </InlineDisclosure>
        </div>
      );
    }

    render(<AsyncDisclosureHarness />);
    const trigger = screen.getByRole('button', { name: /open async panel/i });

    await user.click(trigger);
    expect(await screen.findByRole('status')).toHaveTextContent('Loading panel…');
    expect(trigger).toHaveFocus();

    resolvePanel!();
    const firstField = await screen.findByLabelText(/async first field/i);
    await waitFor(() => {
      expect(firstField).toHaveFocus();
    });

    await user.keyboard('{Escape}');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveFocus();
  });
});
