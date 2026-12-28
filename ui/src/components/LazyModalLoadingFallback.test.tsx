import { useRef, useState } from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import {
  LazyModalLoadingFallback,
  type LazyModalLoadingFallbackProps,
} from './LazyModalLoadingFallback';

function FallbackHarness({
  title,
  loadingLabel,
  dialogId,
  onClose,
}: Omit<LazyModalLoadingFallbackProps, 'returnFocusRef'>) {
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(true);

  return (
    <>
      <button ref={triggerRef} type="button">
        Open trigger
      </button>
      {open && (
        <LazyModalLoadingFallback
          title={title}
          loadingLabel={loadingLabel}
          dialogId={dialogId}
          returnFocusRef={triggerRef}
          onClose={() => {
            onClose();
            setOpen(false);
          }}
        />
      )}
    </>
  );
}

describe('LazyModalLoadingFallback', () => {
  it('renders the default title, role="status" loading label, and focuses Cancel initially', () => {
    render(<FallbackHarness loadingLabel="Loading drawer…" onClose={vi.fn()} />);

    const dialog = screen.getByRole('dialog', { name: 'Opening drawer' });
    expect(dialog).toBeInTheDocument();

    const heading = screen.getByRole('heading', { name: 'Opening drawer' });
    expect(dialog).toHaveAttribute('aria-labelledby', heading.id);

    const status = screen.getByRole('status');
    expect(status).toHaveAttribute('aria-live', 'polite');
    expect(status).toHaveTextContent('Loading drawer…');
    expect(status.querySelector('[aria-hidden="true"]')).toBeInTheDocument();

    const cancelButton = screen.getByRole('button', { name: 'Cancel' });
    expect(cancelButton).toHaveFocus();
  });

  it('applies dialogId to the dialog element when provided', () => {
    render(
      <FallbackHarness
        title="Command palette"
        loadingLabel="Loading command palette…"
        dialogId="global-command-palette"
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByRole('dialog', { name: 'Command palette' })).toHaveAttribute(
      'id',
      'global-command-palette',
    );
  });

  it('renders a custom title when provided', () => {
    render(
      <FallbackHarness
        title="Import Pipeline JSON"
        loadingLabel="Loading Import Pipeline JSON…"
        onClose={vi.fn()}
      />,
    );

    const dialog = screen.getByRole('dialog', { name: 'Import Pipeline JSON' });
    expect(dialog).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Loading Import Pipeline JSON…');
  });

  it('calls onClose and restores focus to returnFocusRef when Cancel is clicked', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();

    render(
      <FallbackHarness
        title="Import Pipeline JSON"
        loadingLabel="Loading Import Pipeline JSON…"
        onClose={onClose}
      />,
    );

    const trigger = screen.getByRole('button', { name: 'Open trigger' });
    const cancelButton = screen.getByRole('button', { name: 'Cancel' });
    expect(cancelButton).toHaveFocus();

    await user.click(cancelButton);

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await waitFor(() => {
      expect(trigger).toHaveFocus();
    });
  });

  it('calls onClose and restores focus to returnFocusRef when Escape is pressed', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();

    render(<FallbackHarness loadingLabel="Loading drawer…" onClose={onClose} />);

    const trigger = screen.getByRole('button', { name: 'Open trigger' });

    await user.keyboard('{Escape}');

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await waitFor(() => {
      expect(trigger).toHaveFocus();
    });
  });
});
