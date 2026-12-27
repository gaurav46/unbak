import { useState } from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { DeleteResourceDialog } from './DeleteResourceDialog';

function DeleteDialogHarness({
  deleting = false,
  error = null,
  onConfirm = vi.fn(),
}: {
  deleting?: boolean;
  error?: string | null;
  onConfirm?: () => void;
}) {
  const [open, setOpen] = useState(false);

  return (
    <div>
      <button type="button" onClick={() => setOpen(true)}>
        Open delete dialog
      </button>
      <DeleteResourceDialog
        open={open}
        resourceLabel="connection"
        resourceName="prod-sql-01"
        deleting={deleting}
        error={error}
        onCancel={() => setOpen(false)}
        onConfirm={onConfirm}
      />
    </div>
  );
}

describe('DeleteResourceDialog', () => {
  it('uses semantic scrim backdrop classes in light and dark mode instead of bg-slate-900/50', async () => {
    const user = userEvent.setup();
    render(<DeleteDialogHarness />);
    await user.click(screen.getByRole('button', { name: /open delete dialog/i }));

    const backdrop = screen.getByRole('presentation');
    expect(backdrop).toHaveClass('bg-scrim/50', 'dark:bg-scrim/70');
    expect(backdrop).not.toHaveClass('bg-slate-900/50');
  });

  it('composes ModalDialog with focus trap, Escape/backdrop close, focus restoration, and exact-name confirmation', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    render(<DeleteDialogHarness onConfirm={onConfirm} />);

    const trigger = screen.getByRole('button', { name: /open delete dialog/i });
    await user.click(trigger);

    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toHaveClass('rounded-2xl', 'border', 'border-outline', 'bg-white', 'shadow-xl');
    expect(dialog).not.toHaveClass('rounded-xl');

    const input = within(dialog).getByLabelText(/type prod-sql-01 to confirm/i);
    const cancelBtn = within(dialog).getByRole('button', { name: /^cancel$/i });
    const confirmBtn = within(dialog).getByRole('button', { name: /delete connection/i });

    expect(input).toHaveFocus();
    expect(confirmBtn).toBeDisabled();

    // Tab wraps between input and Cancel while Delete is disabled.
    await user.keyboard('{Tab}');
    expect(cancelBtn).toHaveFocus();
    await user.keyboard('{Tab}');
    expect(input).toHaveFocus();
    await user.keyboard('{Shift>}{Tab}{/Shift}');
    expect(cancelBtn).toHaveFocus();

    // Escape closes when idle and restores focus to trigger.
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(trigger).toHaveFocus();

    // Reopen: typed name resets and exact match enables confirm button.
    await user.click(trigger);
    const reopened = screen.getByRole('dialog');
    const reopenedInput = within(reopened).getByLabelText(/type prod-sql-01 to confirm/i);
    const reopenedConfirm = within(reopened).getByRole('button', { name: /delete connection/i });
    expect(reopenedInput).toHaveValue('');
    expect(reopenedConfirm).toBeDisabled();

    await user.type(reopenedInput, 'prod-sql-01');
    expect(reopenedConfirm).toBeEnabled();
    await user.click(reopenedConfirm);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('blocks Escape and backdrop dismissal and shows aria-busy spinner while deleting', async () => {
    const user = userEvent.setup();
    render(<DeleteDialogHarness deleting={true} />);

    await user.click(screen.getByRole('button', { name: /open delete dialog/i }));
    const dialog = screen.getByRole('dialog');
    const deletingBtn = within(dialog).getByRole('button', { name: /deleting…/i });
    expect(deletingBtn).not.toBeDisabled();
    expect(deletingBtn).toHaveAttribute('aria-disabled', 'true');
    expect(deletingBtn).toHaveAttribute('aria-busy', 'true');

    await user.keyboard('{Escape}');
    fireEvent.mouseDown(screen.getByRole('presentation'));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('renders optional impactNotice above the confirmation input and keeps default width when omitted', async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <DeleteResourceDialog
        open={true}
        resourceLabel="source connection"
        resourceName="prod-orders-pg"
        deleting={false}
        error={null}
        onCancel={vi.fn()}
        onConfirm={vi.fn()}
      />,
    );

    const defaultDialog = screen.getByRole('dialog');
    expect(defaultDialog).toHaveClass('max-w-md');
    expect(within(defaultDialog).queryByTestId('custom-impact')).not.toBeInTheDocument();

    rerender(
      <DeleteResourceDialog
        open={true}
        resourceLabel="source connection"
        resourceName="prod-orders-pg"
        impactNotice={
          <div data-testid="custom-impact">Blocking dependencies (3): orders-to-clickhouse</div>
        }
        deleting={false}
        error={null}
        onCancel={vi.fn()}
        onConfirm={vi.fn()}
      />,
    );

    const dialogWithImpact = screen.getByRole('dialog');
    expect(dialogWithImpact).toHaveClass('max-w-lg');
    const impact = within(dialogWithImpact).getByTestId('custom-impact');
    const input = within(dialogWithImpact).getByLabelText(/type prod-orders-pg to confirm/i);
    expect(
      impact.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeGreaterThan(0);

    await user.type(input, 'prod-orders-pg');
    expect(
      within(dialogWithImpact).getByRole('button', { name: /delete source connection/i }),
    ).toBeEnabled();
  });

  it('submits via Enter key once when typed name matches and ignores empty or mismatched input', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    const onCancel = vi.fn();

    render(
      <DeleteResourceDialog
        open={true}
        resourceLabel="connection"
        resourceName="prod-sql-01"
        deleting={false}
        error={null}
        onCancel={onCancel}
        onConfirm={onConfirm}
      />,
    );

    const dialog = screen.getByRole('dialog');
    const input = within(dialog).getByLabelText(/type prod-sql-01 to confirm/i);
    const cancelBtn = within(dialog).getByRole('button', { name: /^cancel$/i });
    const confirmBtn = within(dialog).getByRole('button', { name: /delete connection/i });

    expect(cancelBtn).toHaveAttribute('type', 'button');
    expect(confirmBtn).toHaveAttribute('type', 'submit');

    // Pressing Enter while empty is a no-op and never cancels.
    await user.keyboard('{Enter}');
    expect(onConfirm).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();

    // Pressing Enter with a mismatched name is also a no-op.
    await user.type(input, 'prod-sql-02{Enter}');
    expect(onConfirm).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();

    // Typing the exact resource name and pressing Enter invokes onConfirm once.
    await user.clear(input);
    await user.type(input, 'prod-sql-01{Enter}');
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('blocks duplicate form submissions while deleting is true', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();

    function DeletingTransitionHarness() {
      const [deleting, setDeleting] = useState(false);

      return (
        <DeleteResourceDialog
          open={true}
          resourceLabel="connection"
          resourceName="prod-sql-01"
          deleting={deleting}
          error={null}
          onCancel={vi.fn()}
          onConfirm={() => {
            onConfirm();
            setDeleting(true);
          }}
        />
      );
    }

    render(<DeletingTransitionHarness />);

    const dialog = screen.getByRole('dialog');
    const input = within(dialog).getByLabelText(/type prod-sql-01 to confirm/i);
    await user.type(input, 'prod-sql-01{Enter}');
    expect(onConfirm).toHaveBeenCalledTimes(1);

    const deletingBtn = within(dialog).getByRole('button', { name: /deleting…/i });
    expect(deletingBtn).toHaveAttribute('type', 'submit');
    expect(deletingBtn).toHaveAttribute('aria-disabled', 'true');
    expect(deletingBtn).toHaveAttribute('aria-busy', 'true');

    // Clicking the soft-disabled submit button or submitting the form directly does not re-trigger onConfirm.
    await user.click(deletingBtn);
    const form = dialog.querySelector('form');
    expect(form).not.toBeNull();
    fireEvent.submit(form!);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('keeps a persistent polite role="status" container mounted for async impactNotice updates without affecting default layout', () => {
    const { rerender } = render(
      <DeleteResourceDialog
        open={true}
        resourceLabel="source connection"
        resourceName="prod-orders-pg"
        deleting={false}
        error={null}
        onCancel={vi.fn()}
        onConfirm={vi.fn()}
      />,
    );

    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveClass('max-w-md');
    const statusRegion = within(dialog).getByRole('status');
    expect(statusRegion).toHaveAttribute('aria-live', 'polite');
    expect(statusRegion).toHaveAttribute('aria-atomic', 'true');
    expect(statusRegion).toHaveClass('sr-only');
    expect(statusRegion).toHaveTextContent('');

    rerender(
      <DeleteResourceDialog
        open={true}
        resourceLabel="source connection"
        resourceName="prod-orders-pg"
        impactNotice={
          <div data-testid="delete-impact-note">
            Checking dependent pipelines, policies, and snapshots…
          </div>
        }
        deleting={false}
        error={null}
        onCancel={vi.fn()}
        onConfirm={vi.fn()}
      />,
    );

    expect(within(dialog).getByRole('status')).toBe(statusRegion);
    expect(statusRegion).not.toHaveClass('sr-only');
    expect(statusRegion).toHaveTextContent(
      /checking dependent pipelines, policies, and snapshots/i,
    );

    rerender(
      <DeleteResourceDialog
        open={true}
        resourceLabel="source connection"
        resourceName="prod-orders-pg"
        impactNotice={<div data-testid="delete-impact-summary">Blocking dependencies (2)</div>}
        deleting={false}
        error="Cannot delete while dependencies exist."
        onCancel={vi.fn()}
        onConfirm={vi.fn()}
      />,
    );

    expect(within(dialog).getByRole('status')).toBe(statusRegion);
    expect(statusRegion).not.toHaveClass('sr-only');
    expect(statusRegion).toHaveTextContent(/blocking dependencies \(2\)/i);
    expect(within(dialog).getByRole('alert')).toHaveTextContent(
      'Cannot delete while dependencies exist.',
    );
  });
});
