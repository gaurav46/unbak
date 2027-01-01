import { useRef, useState } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { InlineConfirmAction, InlineConfirmStrip } from './InlineConfirmAction';

function ConfirmListHarness() {
  const [items, setItems] = useState(['alpha', 'beta']);
  const [status, setStatus] = useState<string | null>(null);
  const statusRef = useRef<HTMLDivElement | null>(null);
  const headingRef = useRef<HTMLHeadingElement | null>(null);

  return (
    <div>
      <h2 ref={headingRef} tabIndex={-1}>
        Items
      </h2>
      <div ref={statusRef} tabIndex={-1} role="status">
        {status}
      </div>
      {items.map((item) => (
        <div key={item} data-testid={`row-${item}`}>
          <span>{item}</span>
          <InlineConfirmAction
            triggerLabel={`Delete ${item}`}
            triggerDisabled={item === 'beta'}
            triggerTitle={item === 'beta' ? 'Protected item' : undefined}
            onConfirm={() => {
              setItems((prev) => prev.filter((x) => x !== item));
              setStatus(`Deleted ${item}`);
            }}
            fallbackFocusRef={headingRef}
          />
        </div>
      ))}
    </div>
  );
}

function DelayedUnmountControlledHarness() {
  const [confirming, setConfirming] = useState(false);
  const [mounted, setMounted] = useState(true);
  const [status, setStatus] = useState<string | null>(null);
  const statusRef = useRef<HTMLDivElement | null>(null);

  return (
    <div>
      <div ref={statusRef} tabIndex={-1} role="status">
        {status}
      </div>
      <button type="button">Other control</button>
      <button type="button" onClick={() => setMounted(false)}>
        Unmount row
      </button>
      {mounted && (
        <InlineConfirmAction
          confirming={confirming}
          onConfirmingChange={setConfirming}
          triggerLabel="Delete user"
          onConfirm={async () => {
            await Promise.resolve();
            setConfirming(false);
            setStatus('Deleted user');
          }}
          fallbackFocusRef={statusRef}
        />
      )}
    </div>
  );
}

function NonUnmountingUncontrolledHarness({
  onConfirm,
}: {
  onConfirm: () => void | Promise<void>;
}) {
  const [mounted, setMounted] = useState(true);
  const headingRef = useRef<HTMLHeadingElement | null>(null);

  return (
    <div>
      <h2 ref={headingRef} tabIndex={-1}>
        Section heading
      </h2>
      <button type="button">Other control</button>
      <button type="button" onClick={() => setMounted(false)}>
        Unmount action
      </button>
      {mounted && (
        <InlineConfirmAction
          triggerLabel="Reset item"
          onConfirm={onConfirm}
          fallbackFocusRef={headingRef}
        />
      )}
    </div>
  );
}

describe('InlineConfirmAction', () => {
  it('focuses Cancel on open, restores focus to Delete on Cancel or Escape, and preserves disabled state', async () => {
    const user = userEvent.setup();
    render(<ConfirmListHarness />);

    const disabledTrigger = screen.getByRole('button', { name: /delete beta/i });
    expect(disabledTrigger).toBeDisabled();
    expect(disabledTrigger).toHaveAttribute('title', 'Protected item');

    const { unmount: unmountReason } = render(
      <InlineConfirmAction
        triggerLabel="Sign out other devices"
        triggerDisabled
        triggerDisabledReason="No other active sessions to sign out"
        onConfirm={vi.fn()}
      />,
    );
    const softDisabledTrigger = screen.getByRole('button', { name: /sign out other devices/i });
    expect(softDisabledTrigger).not.toBeDisabled();
    expect(softDisabledTrigger).toHaveAttribute('aria-disabled', 'true');
    expect(softDisabledTrigger).toHaveAccessibleDescription('No other active sessions to sign out');
    await user.click(softDisabledTrigger);
    expect(screen.queryByRole('group')).not.toBeInTheDocument();
    unmountReason();

    const deleteTrigger = screen.getByRole('button', { name: /delete alpha/i });
    expect(deleteTrigger.className).toContain('border-rose-600');
    await user.click(deleteTrigger);

    const cancelBtn = screen.getByRole('button', { name: /^cancel$/i });
    expect(cancelBtn).toHaveFocus();
    expect(cancelBtn.className).toContain('border-outline');

    // Cancel restores focus to Delete trigger.
    await user.click(cancelBtn);
    expect(screen.getByRole('button', { name: /delete alpha/i })).toHaveFocus();

    // Escape restores focus to Delete trigger.
    await user.click(screen.getByRole('button', { name: /delete alpha/i }));
    expect(screen.getByRole('button', { name: /^cancel$/i })).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.getByRole('button', { name: /delete alpha/i })).toHaveFocus();
  });

  it('moves focus to fallbackFocusRef after confirming removes the row', async () => {
    const user = userEvent.setup();
    render(<ConfirmListHarness />);

    await user.click(screen.getByRole('button', { name: /delete alpha/i }));
    await user.click(screen.getByRole('button', { name: /confirm delete/i }));

    await waitFor(() => {
      expect(screen.queryByTestId('row-alpha')).not.toBeInTheDocument();
    });
    expect(screen.getByRole('heading', { name: /items/i })).toHaveFocus();
    expect(document.activeElement).not.toBe(document.body);
  });

  it('does not steal focus on a later unmount after confirming already closed', async () => {
    const user = userEvent.setup();
    render(<DelayedUnmountControlledHarness />);

    await user.click(screen.getByRole('button', { name: /delete user/i }));
    await user.click(screen.getByRole('button', { name: /confirm delete/i }));

    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveFocus();
    });

    // User moves focus elsewhere before the row unmounts on refetch/filter/tab change.
    const otherControl = screen.getByRole('button', { name: /other control/i });
    otherControl.focus();
    expect(otherControl).toHaveFocus();

    // Unmounting the row afterward must NOT pull focus back to the status banner.
    await user.click(screen.getByRole('button', { name: /unmount row/i }));
    expect(screen.getByRole('status')).not.toHaveFocus();
  });

  it('closes cleanly in uncontrolled mode when onConfirm resolves without unmounting', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn().mockResolvedValue(undefined);
    render(<NonUnmountingUncontrolledHarness onConfirm={onConfirm} />);

    await user.click(screen.getByRole('button', { name: /reset item/i }));
    await user.click(screen.getByRole('button', { name: /confirm delete/i }));

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /reset item/i })).toBeInTheDocument();
    });
    expect(onConfirm).toHaveBeenCalledTimes(1);

    // Re-opening and clicking Cancel restores focus to the trigger (not fallbackFocusRef).
    await user.click(screen.getByRole('button', { name: /reset item/i }));
    await user.click(screen.getByRole('button', { name: /^cancel$/i }));
    expect(screen.getByRole('button', { name: /reset item/i })).toHaveFocus();
  });

  it('resets confirmed state when onConfirm throws synchronously or rejects', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn(() => {
      throw new Error('sync boom');
    });
    render(<NonUnmountingUncontrolledHarness onConfirm={onConfirm} />);

    await user.click(screen.getByRole('button', { name: /reset item/i }));
    await user.click(screen.getByRole('button', { name: /confirm delete/i }));

    // Confirmation remains open after a synchronous failure.
    await waitFor(() => {
      expect(onConfirm).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByRole('button', { name: /^cancel$/i })).toBeInTheDocument();

    // Clicking Cancel afterward takes the cancel focus branch back to the trigger.
    await user.click(screen.getByRole('button', { name: /^cancel$/i }));
    expect(screen.getByRole('button', { name: /reset item/i })).toHaveFocus();

    // Unmounting afterward does not pull focus to fallbackFocusRef.
    const otherControl = screen.getByRole('button', { name: /other control/i });
    otherControl.focus();
    await user.click(screen.getByRole('button', { name: /unmount action/i }));
    expect(screen.getByRole('heading', { name: /section heading/i })).not.toHaveFocus();
  });

  it('prevents duplicate confirmations while an async onConfirm is in flight when pending is omitted', async () => {
    const user = userEvent.setup();
    let resolveConfirm: (() => void) | null = null;
    const onConfirm = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveConfirm = resolve;
        }),
    );
    render(<NonUnmountingUncontrolledHarness onConfirm={onConfirm} />);

    await user.click(screen.getByRole('button', { name: /reset item/i }));
    const confirmBtn = screen.getByRole('button', { name: /confirm delete/i });
    await user.click(confirmBtn);

    expect(confirmBtn).not.toBeDisabled();
    expect(confirmBtn).toHaveAttribute('aria-disabled', 'true');
    expect(confirmBtn).toHaveAttribute('aria-busy', 'true');
    expect(confirmBtn).toHaveFocus();
    expect(confirmBtn.className).toContain('aria-disabled:cursor-not-allowed');
    expect(confirmBtn.className).toContain('aria-disabled:opacity-50');
    await user.click(confirmBtn);
    await user.keyboard('{Enter}');
    expect(onConfirm).toHaveBeenCalledTimes(1);

    resolveConfirm!();
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /reset item/i })).toBeInTheDocument();
    });
  });

  it('respects onBeforeOpen guard and renders confirmSummary and confirmPendingLabel', async () => {
    const user = userEvent.setup();
    let allowOpen = false;
    let resolveConfirm: (() => void) | null = null;
    const onConfirm = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveConfirm = resolve;
        }),
    );

    render(
      <InlineConfirmAction
        triggerLabel="Reject policy"
        confirmLabel="Confirm reject"
        confirmPendingLabel="Rejecting…"
        onBeforeOpen={() => allowOpen}
        confirmSummary={<span>Permanent audit decision</span>}
        onConfirm={onConfirm}
      />,
    );

    await user.click(screen.getByRole('button', { name: /reject policy/i }));
    expect(screen.queryByText(/permanent audit decision/i)).not.toBeInTheDocument();

    allowOpen = true;
    await user.click(screen.getByRole('button', { name: /reject policy/i }));
    expect(screen.getByText(/permanent audit decision/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^cancel$/i })).toHaveFocus();

    await user.click(screen.getByRole('button', { name: /confirm reject/i }));
    const busyBtn = screen.getByRole('button', { name: /rejecting…/i });
    expect(busyBtn).not.toBeDisabled();
    expect(busyBtn).toHaveAttribute('aria-disabled', 'true');
    expect(busyBtn).toHaveAttribute('aria-busy', 'true');
    expect(busyBtn).toHaveFocus();

    resolveConfirm!();
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /reject policy/i })).toBeInTheDocument();
    });
  });

  it('keeps keyboard focus on confirm button, blocks mid-flight Escape and parent handlers, and preserves unmount focus handoff', async () => {
    const user = userEvent.setup();
    let resolveDelete: (() => void) | null = null;
    const onParentKeyDown = vi.fn();
    const onDocumentEscape = vi.fn((event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        onParentKeyDown('document-escape');
      }
    });
    document.addEventListener('keydown', onDocumentEscape);

    function AsyncDeleteRowHarness() {
      const [mounted, setMounted] = useState(true);
      const headingRef = useRef<HTMLHeadingElement | null>(null);

      return (
        <div
          role="presentation"
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              onParentKeyDown('react-escape');
            }
          }}
        >
          <h2 ref={headingRef} tabIndex={-1}>
            Items
          </h2>
          {mounted && (
            <InlineConfirmAction
              triggerLabel="Delete alpha"
              confirmLabel="Confirm delete"
              confirmPendingLabel="Deleting…"
              onConfirm={() =>
                new Promise<void>((resolve) => {
                  resolveDelete = () => {
                    setMounted(false);
                    resolve();
                  };
                })
              }
              fallbackFocusRef={headingRef}
            />
          )}
        </div>
      );
    }

    try {
      render(<AsyncDeleteRowHarness />);

      await user.click(screen.getByRole('button', { name: /delete alpha/i }));
      const confirmBtn = screen.getByRole('button', { name: /confirm delete/i });
      confirmBtn.focus();
      await user.keyboard('{Enter}');

      const pendingBtn = screen.getByRole('button', { name: /deleting…/i });
      expect(pendingBtn).toHaveFocus();
      expect(pendingBtn).toHaveAttribute('aria-disabled', 'true');
      expect(pendingBtn).toHaveAttribute('aria-busy', 'true');

      // Pressing Escape mid-flight keeps the confirmation strip open and blocks parent handlers.
      await user.keyboard('{Escape}');
      expect(screen.getByRole('button', { name: /deleting…/i })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /deleting…/i })).toHaveFocus();
      expect(onParentKeyDown).not.toHaveBeenCalled();

      // Programmatic Cancel click while busy cannot dismiss or clear unmount focus recovery.
      fireEvent.click(screen.getByRole('button', { name: /^cancel$/i }));
      expect(screen.getByRole('button', { name: /deleting…/i })).toBeInTheDocument();

      // Resolving and unmounting the row still hands focus to fallbackFocusRef.
      act(() => {
        resolveDelete!();
      });
      await waitFor(() => {
        expect(screen.queryByRole('button', { name: /deleting…/i })).not.toBeInTheDocument();
      });
      expect(screen.getByRole('heading', { name: /items/i })).toHaveFocus();
    } finally {
      document.removeEventListener('keydown', onDocumentEscape);
    }
  });

  it('blocks Escape dismissal while controlled pending is true', async () => {
    const user = userEvent.setup();
    const onConfirmingChange = vi.fn();
    const onParentEscape = vi.fn();

    render(
      <div
        role="presentation"
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            onParentEscape();
          }
        }}
      >
        <InlineConfirmAction
          confirming
          onConfirmingChange={onConfirmingChange}
          pending
          triggerLabel="Delete preset"
          confirmLabel="Confirm delete"
          confirmPendingLabel="Deleting…"
          onConfirm={vi.fn()}
        />
      </div>,
    );

    const pendingBtn = screen.getByRole('button', { name: /deleting…/i });
    pendingBtn.focus();
    expect(pendingBtn).toHaveFocus();
    expect(pendingBtn).toHaveAttribute('aria-disabled', 'true');
    expect(pendingBtn).toHaveAttribute('aria-busy', 'true');

    await user.keyboard('{Escape}');
    expect(onConfirmingChange).not.toHaveBeenCalled();
    expect(onParentEscape).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /deleting…/i })).toBeInTheDocument();
  });

  it('clears busy state and preserves focus on async rejection so the operator can retry or Escape back to trigger', async () => {
    const user = userEvent.setup();
    let rejectConfirm: ((reason?: unknown) => void) | null = null;
    const onConfirm = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectConfirm = reject;
        }),
    );

    render(<NonUnmountingUncontrolledHarness onConfirm={onConfirm} />);

    await user.click(screen.getByRole('button', { name: /reset item/i }));
    const confirmBtn = screen.getByRole('button', { name: /confirm delete/i });
    await user.click(confirmBtn);
    expect(confirmBtn).toHaveAttribute('aria-disabled', 'true');
    expect(confirmBtn).toHaveAttribute('aria-busy', 'true');
    expect(confirmBtn).toHaveFocus();

    rejectConfirm!(new Error('network failure'));
    await waitFor(() => {
      expect(confirmBtn).not.toHaveAttribute('aria-disabled');
      expect(confirmBtn).not.toHaveAttribute('aria-busy');
    });
    expect(confirmBtn).toHaveFocus();
    expect(screen.getByRole('button', { name: /^cancel$/i })).not.toBeDisabled();

    // Pressing Escape after rejection restores focus to the trigger button.
    await user.keyboard('{Escape}');
    expect(screen.getByRole('button', { name: /reset item/i })).toHaveFocus();
  });

  it('forwards optional triggerAriaLabel and confirmAriaLabel while keeping visible labels short', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();

    render(
      <InlineConfirmAction
        triggerLabel="Reset state"
        triggerAriaLabel="Reset state for partition public.events#001"
        confirmLabel="Reset"
        confirmAriaLabel="Reset checkpoint for partition public.events#001"
        confirmGroupLabel="Confirm reset checkpoint for partition public.events#001"
        onConfirm={onConfirm}
      />,
    );

    const triggerBtn = screen.getByRole('button', {
      name: 'Reset state for partition public.events#001',
    });
    expect(triggerBtn).toHaveTextContent('Reset state');
    await user.click(triggerBtn);

    expect(
      screen.getByRole('group', {
        name: 'Confirm reset checkpoint for partition public.events#001',
      }),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^cancel$/i })).toHaveFocus();

    const confirmBtn = screen.getByRole('button', {
      name: 'Reset checkpoint for partition public.events#001',
    });
    expect(confirmBtn).toHaveTextContent('Reset');
    await user.click(confirmBtn);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('switches confirm aria-label to confirmPendingAriaLabel while busy and omits stale confirmAriaLabel when absent', async () => {
    const user = userEvent.setup();
    let resolveWithPendingLabel: (() => void) | null = null;
    const onConfirmWithPendingLabel = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveWithPendingLabel = resolve;
        }),
    );

    const { rerender } = render(
      <InlineConfirmAction
        triggerLabel="Reset state"
        confirmLabel="Reset"
        confirmAriaLabel="Reset checkpoint for partition public.events#001"
        confirmPendingLabel="Resetting…"
        confirmPendingAriaLabel="Resetting… checkpoint for partition public.events#001"
        onConfirm={onConfirmWithPendingLabel}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Reset state' }));
    const confirmBtn = screen.getByRole('button', {
      name: 'Reset checkpoint for partition public.events#001',
    });
    expect(confirmBtn).toHaveAttribute(
      'aria-label',
      'Reset checkpoint for partition public.events#001',
    );

    await user.click(confirmBtn);
    const pendingBtn = screen.getByRole('button', {
      name: 'Resetting… checkpoint for partition public.events#001',
    });
    expect(pendingBtn).toHaveTextContent('Resetting…');
    expect(pendingBtn).toHaveAttribute(
      'aria-label',
      'Resetting… checkpoint for partition public.events#001',
    );
    expect(pendingBtn).toHaveAttribute('aria-busy', 'true');
    expect(pendingBtn).toHaveAttribute('aria-disabled', 'true');

    resolveWithPendingLabel!();
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Reset state' })).toBeInTheDocument();
    });

    // When confirmPendingAriaLabel is omitted while confirmPendingLabel is shown, omit stale confirmAriaLabel.
    rerender(
      <InlineConfirmAction
        confirming
        pending
        triggerLabel="Reset state"
        confirmLabel="Reset"
        // eslint-disable-next-line no-restricted-syntax -- testing runtime fallback when confirmPendingAriaLabel is omitted
        confirmAriaLabel="Reset checkpoint for partition public.events#001"
        confirmPendingLabel="Resetting…"
        onConfirm={vi.fn()}
      />,
    );

    const fallbackPendingBtn = screen.getByRole('button', { name: 'Resetting…' });
    expect(fallbackPendingBtn).not.toHaveAttribute('aria-label');
    expect(fallbackPendingBtn).toHaveAttribute('aria-busy', 'true');
    expect(fallbackPendingBtn).toHaveAttribute('aria-disabled', 'true');
  });
});

describe('InlineConfirmStrip', () => {
  function ExternalTriggerBannerHarness() {
    const [bannerVisible, setBannerVisible] = useState(true);
    const [confirming, setConfirming] = useState(false);
    const dismissButtonRef = useRef<HTMLButtonElement | null>(null);
    const fallbackHeadingRef = useRef<HTMLHeadingElement | null>(null);

    return (
      <div>
        <h2 ref={fallbackHeadingRef} tabIndex={-1}>
          Credentials
        </h2>
        {bannerVisible && (
          <section aria-label="One-time secret banner">
            <button
              ref={dismissButtonRef}
              type="button"
              aria-label="Dismiss secret banner"
              onClick={() => setConfirming(true)}
            >
              Dismiss
            </button>
            <button type="button" onClick={() => setConfirming(false)}>
              Copy secret
            </button>
            <InlineConfirmStrip
              open={confirming}
              onCancel={() => setConfirming(false)}
              onConfirm={() => {
                setConfirming(false);
                setBannerVisible(false);
              }}
              groupLabel="Confirm dismissing uncopied secret"
              summary={<p>Secret not copied yet.</p>}
              cancelLabel="Keep open"
              confirmLabel="Dismiss anyway"
              returnFocusRef={dismissButtonRef}
              fallbackFocusRef={fallbackHeadingRef}
            />
          </section>
        )}
      </div>
    );
  }

  it('focuses cancel on open, keeps external trigger mounted, restores focus on cancel/Escape, avoids stealing focus on external close, and focuses fallback on confirm', async () => {
    const user = userEvent.setup();
    render(<ExternalTriggerBannerHarness />);

    const dismissBtn = screen.getByRole('button', { name: /dismiss secret banner/i });
    await user.click(dismissBtn);

    // External trigger stays mounted in place while confirmation strip opens.
    expect(dismissBtn).toBeInTheDocument();
    const confirmGroup = screen.getByRole('group', {
      name: /confirm dismissing uncopied secret/i,
    });
    expect(confirmGroup).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^keep open$/i })).toHaveFocus();

    // Clicking cancel closes the strip and restores focus to the external trigger.
    await user.click(screen.getByRole('button', { name: /^keep open$/i }));
    expect(
      screen.queryByRole('group', { name: /confirm dismissing uncopied secret/i }),
    ).not.toBeInTheDocument();
    expect(dismissBtn).toHaveFocus();

    // Pressing Escape closes the strip and restores focus to the external trigger.
    await user.click(dismissBtn);
    expect(screen.getByRole('button', { name: /^keep open$/i })).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(
      screen.queryByRole('group', { name: /confirm dismissing uncopied secret/i }),
    ).not.toBeInTheDocument();
    expect(dismissBtn).toHaveFocus();

    // Closing externally while focus moved to another button does not steal focus back to trigger.
    await user.click(dismissBtn);
    const copyBtn = screen.getByRole('button', { name: /^copy secret$/i });
    await user.click(copyBtn);
    expect(
      screen.queryByRole('group', { name: /confirm dismissing uncopied secret/i }),
    ).not.toBeInTheDocument();
    expect(copyBtn).toHaveFocus();

    // Confirming unmounts the banner and moves focus to fallbackFocusRef.
    await user.click(dismissBtn);
    await user.click(screen.getByRole('button', { name: /^dismiss anyway$/i }));
    await waitFor(() => {
      expect(
        screen.queryByRole('region', { name: /one-time secret banner/i }),
      ).not.toBeInTheDocument();
    });
    expect(screen.getByRole('heading', { name: /credentials/i })).toHaveFocus();
  });
});
