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
    expect(dialog).toHaveClass('rounded-xl');
    expect(dialog).not.toHaveClass('rounded-2xl');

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
});
