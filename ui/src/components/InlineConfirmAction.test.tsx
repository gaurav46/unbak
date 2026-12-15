import { useRef, useState } from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { InlineConfirmAction } from './InlineConfirmAction';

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
      {status && (
        <div ref={statusRef} tabIndex={-1} role="status">
          {status}
        </div>
      )}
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
      {status && (
        <div ref={statusRef} tabIndex={-1} role="status">
          {status}
        </div>
      )}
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

    expect(confirmBtn).toBeDisabled();
    await user.click(confirmBtn);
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
    expect(busyBtn).toBeDisabled();
    expect(busyBtn).toHaveAttribute('aria-busy', 'true');

    resolveConfirm!();
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /reject policy/i })).toBeInTheDocument();
    });
  });
});
