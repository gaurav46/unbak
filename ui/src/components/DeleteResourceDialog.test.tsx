import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { DeleteResourceDialog } from './DeleteResourceDialog';

describe('DeleteResourceDialog', () => {
  it('uses semantic scrim backdrop classes in light and dark mode instead of bg-slate-900/50', () => {
    render(
      <DeleteResourceDialog
        open
        resourceLabel="connection"
        resourceName="prod-primary"
        deleting={false}
        error={null}
        onCancel={() => {}}
        onConfirm={() => {}}
      />,
    );

    const backdrop = screen.getByRole('presentation');
    expect(backdrop).toHaveClass('bg-scrim/50', 'dark:bg-scrim/70');
    expect(backdrop).not.toHaveClass('bg-slate-900/50');
  });

  it('requires typing the exact resource name to confirm and blocks dismissal while deleting', async () => {
    const user = userEvent.setup();
    const onCancel = vi.fn();
    const onConfirm = vi.fn();

    const { rerender } = render(
      <DeleteResourceDialog
        open
        resourceLabel="connection"
        resourceName="prod-primary"
        deleting={false}
        error={null}
        onCancel={onCancel}
        onConfirm={onConfirm}
      />,
    );

    const confirmBtn = screen.getByRole('button', { name: /delete connection/i });
    expect(confirmBtn).toBeDisabled();

    const input = screen.getByPlaceholderText('prod-primary');
    await user.type(input, 'prod-primary');
    expect(confirmBtn).toBeEnabled();

    await user.click(confirmBtn);
    expect(onConfirm).toHaveBeenCalledTimes(1);

    rerender(
      <DeleteResourceDialog
        open
        resourceLabel="connection"
        resourceName="prod-primary"
        deleting
        error="Referenced by active policy"
        onCancel={onCancel}
        onConfirm={onConfirm}
      />,
    );

    expect(screen.getByRole('alert')).toHaveTextContent('Referenced by active policy');
    await user.keyboard('{Escape}');
    fireEvent.mouseDown(screen.getByRole('presentation'));
    expect(onCancel).not.toHaveBeenCalled();
  });
});
