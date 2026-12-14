import { useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { API_BASE } from '../api/client';
import { server } from '../mocks/server';
import { CreateSecretDialog, type SecretPurposeValue } from './CreateSecretDialog';

function CreateSecretHarness({
  defaultPurpose = 'tokenization',
}: {
  defaultPurpose?: SecretPurposeValue;
}) {
  const [open, setOpen] = useState(false);
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
      }),
  );

  return (
    <QueryClientProvider client={queryClient}>
      <button type="button" onClick={() => setOpen(true)}>
        Launch Secret Modal
      </button>
      <button type="button">Background Control</button>
      <CreateSecretDialog
        open={open}
        defaultPurpose={defaultPurpose}
        title="Create Envelope-Encrypted Key or Secret"
        onClose={() => setOpen(false)}
        onCreated={() => setOpen(false)}
      />
    </QueryClientProvider>
  );
}

describe('CreateSecretDialog focus management', () => {
  it('focuses Secret Name, traps Tab/Shift+Tab cyclically, and restores focus on Escape and backdrop click', async () => {
    const user = userEvent.setup();
    render(<CreateSecretHarness />);

    const trigger = screen.getByRole('button', { name: /launch secret modal/i });
    await user.click(trigger);

    const dialog = screen.getByRole('dialog');
    const closeBtn = within(dialog).getByRole('button', { name: /close dialog/i });
    const nameInput = within(dialog).getByLabelText(/secret name/i);
    const submitBtn = within(dialog).getByRole('button', { name: /generate key/i });

    expect(nameInput).toHaveFocus();

    // Shift+Tab from Secret Name -> Close button; Shift+Tab from Close button -> wraps to Submit button.
    await user.keyboard('{Shift>}{Tab}{/Shift}');
    expect(closeBtn).toHaveFocus();
    await user.keyboard('{Shift>}{Tab}{/Shift}');
    expect(submitBtn).toHaveFocus();

    // Tab from Submit button -> wraps to Close button.
    await user.keyboard('{Tab}');
    expect(closeBtn).toHaveFocus();

    // Escape closes and restores focus to trigger.
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();

    // Reopen and close via backdrop mousedown -> restores focus to trigger.
    await user.click(trigger);
    expect(screen.getByLabelText(/secret name/i)).toHaveFocus();
    fireEvent.mouseDown(screen.getByRole('presentation'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('blocks Escape and backdrop dismissal while createKey mutation is pending', async () => {
    const user = userEvent.setup();
    let resolveCreate!: () => void;
    const pendingCreate = new Promise<void>((resolve) => {
      resolveCreate = resolve;
    });

    server.use(
      http.post(`${API_BASE}/keys`, async () => {
        await pendingCreate;
        return HttpResponse.json(
          {
            id: 'sec-pending-1',
            name: 'pending-token-key',
            purpose: 'tokenization',
            kek_id: 'kek-primary-2026',
            algorithm: 'AES-256-GCM',
            version: 1,
            created_by: 'u-admin',
            created_at: new Date().toISOString(),
            rotated_at: null,
          },
          { status: 201 },
        );
      }),
    );

    render(<CreateSecretHarness />);

    const trigger = screen.getByRole('button', { name: /launch secret modal/i });
    await user.click(trigger);

    const dialog = screen.getByRole('dialog');
    await user.type(within(dialog).getByLabelText(/secret name/i), 'pending-token-key');
    await user.click(within(dialog).getByRole('button', { name: /generate key/i }));

    await waitFor(() => {
      expect(within(dialog).getByRole('button', { name: /encrypting/i })).toBeDisabled();
    });

    // While pending, Escape and backdrop clicks must not close the dialog and Tab stays inside.
    await user.keyboard('{Escape}');
    fireEvent.mouseDown(screen.getByRole('presentation'));
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    await user.keyboard('{Tab}');
    expect(dialog.contains(document.activeElement)).toBe(true);

    resolveCreate();
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(trigger).toHaveFocus();
  });
});
