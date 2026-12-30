import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { API_BASE } from '../api/client';
import type { SecretRef } from '../api/types';
import { LiveAnnouncerProvider } from '../context/LiveAnnouncerContext';
import { SessionProvider } from '../context/SessionContext';
import { issueMockSession } from '../mocks/handlers';
import { server } from '../mocks/server';
import { renderAppAs } from '../test/renderApp';
import { KeysSecretsScreen } from './KeysSecretsScreen';

describe('KeysSecretsScreen', () => {
  it('shows restricted notice without calling /keys for users lacking keys:read', async () => {
    let keysFetched = false;
    server.use(
      http.get(`${API_BASE}/keys`, () => {
        keysFetched = true;
        return HttpResponse.json([]);
      }),
    );

    renderAppAs('pat.viewer', 'keys');
    expect(
      await screen.findByRole('heading', { name: /key metadata access restricted/i }),
    ).toBeInTheDocument();
    expect(screen.getByText(/keys:read/i)).toBeInTheDocument();
    expect(keysFetched).toBe(false);
  });

  it('allows approver (keys:read) to inspect metadata read-only with disabled mutations', async () => {
    renderAppAs('morgan.approver', 'keys');

    expect(await screen.findByText('patient-token-key')).toBeInTheDocument();
    expect(screen.getByText('s3-clinical-backups-cred')).toBeInTheDocument();

    const notice = screen.getByRole('note');
    expect(notice).toHaveTextContent(/read-only key view/i);
    expect(notice).toHaveTextContent(/admin role/i);
    expect(notice).not.toHaveTextContent(/keys:manage/i);

    const newKeyBtn = screen.getByRole('button', { name: /new key \/ secret/i });
    expect(newKeyBtn).not.toBeDisabled();
    expect(newKeyBtn).toHaveAttribute('aria-disabled', 'true');
    expect(newKeyBtn).toHaveAttribute(
      'title',
      'Creating keys and secrets requires the Admin role.',
    );
    expect(newKeyBtn).toHaveAccessibleDescription(
      'Creating keys and secrets requires the Admin role.',
    );

    const rotateBtn = screen.getByRole('button', { name: /rotate key patient-token-key/i });
    expect(rotateBtn).not.toBeDisabled();
    expect(rotateBtn).toHaveAttribute('aria-disabled', 'true');
    expect(rotateBtn).toHaveAttribute('title', 'Rotating keys requires the Admin role.');
    expect(rotateBtn).toHaveAccessibleDescription('Rotating keys requires the Admin role.');

    const editBtn = screen.getByRole('button', { name: /edit secret patient-token-key/i });
    expect(editBtn).not.toBeDisabled();
    expect(editBtn).toHaveAttribute('aria-disabled', 'true');
    expect(editBtn).toHaveAttribute('title', 'Editing keys and secrets requires the Admin role.');

    const deleteBtn = screen.getByRole('button', { name: /delete secret patient-token-key/i });
    expect(deleteBtn).not.toBeDisabled();
    expect(deleteBtn).toHaveAttribute('aria-disabled', 'true');
    expect(deleteBtn).toHaveAttribute(
      'title',
      'Deleting keys and secrets requires the Admin role.',
    );
  });

  it('lets admin generate tokenization keys, create envelope-encrypted secrets, and rotate with accurate DEK re-wrap notice', async () => {
    const user = userEvent.setup();
    const capturedCreates: Array<Record<string, unknown>> = [];
    server.use(
      http.post(`${API_BASE}/keys`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        capturedCreates.push(body);
        return HttpResponse.json(
          {
            id: `sec-created-${capturedCreates.length}`,
            name: String(body.name),
            purpose: String(body.purpose),
            kek_id: String(body.kek_id),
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

    renderAppAs('casey.admin', 'keys');
    expect(await screen.findByText('patient-token-key')).toBeInTheDocument();

    // Persistent polite status region exists empty in the DOM before any action runs.
    const statusRegion = screen.getByTestId('keys-status-region');
    expect(statusRegion).toHaveAttribute('role', 'status');
    expect(statusRegion).toHaveAttribute('aria-live', 'polite');
    expect(statusRegion).toHaveAttribute('aria-atomic', 'true');
    expect(statusRegion).toBeEmptyDOMElement();

    // 1. Create a server-generated tokenization key (empty ciphertext -> server generates).
    await user.click(screen.getByRole('button', { name: /new key \/ secret/i }));
    const createDialog = await screen.findByRole('dialog');
    await user.type(within(createDialog).getByLabelText(/secret name/i), 'encounter-token-key');
    await user.click(within(createDialog).getByRole('button', { name: /generate key/i }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(capturedCreates[0]).toMatchObject({
      name: 'encounter-token-key',
      purpose: 'tokenization',
    });
    expect(capturedCreates[0]?.ciphertext_hex ?? null).toBeNull();

    // 2. Create a connection credential sealed with ML-KEM-768 PQC envelope (plaintext never sent).
    await user.click(screen.getByRole('button', { name: /new key \/ secret/i }));
    const credDialog = await screen.findByRole('dialog');
    await user.type(within(credDialog).getByLabelText(/secret name/i), 'ch-prod-password');
    await user.selectOptions(
      within(credDialog).getByLabelText(/^purpose$/i),
      'connection_credential',
    );
    await user.type(within(credDialog).getByLabelText(/secret value/i), 'my-top-secret-password');
    await user.click(within(credDialog).getByRole('button', { name: /save secret/i }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(capturedCreates[1]).toMatchObject({
      name: 'ch-prod-password',
      purpose: 'connection_credential',
      ciphertext_hex: null,
      wrapped_dek_hex: null,
    });
    expect(JSON.stringify(capturedCreates[1])).not.toContain('my-top-secret-password');
    const pqcEnv = capturedCreates[1]?.pqc_encrypted_secret as Record<string, unknown> | null;
    expect(typeof pqcEnv?.key_id === 'string' && pqcEnv.key_id.length > 0).toBe(true);
    expect(
      typeof pqcEnv?.kem_ciphertext_b64 === 'string' && pqcEnv.kem_ciphertext_b64.length > 0,
    ).toBe(true);
    expect(typeof pqcEnv?.nonce_b64 === 'string' && pqcEnv.nonce_b64.length > 0).toBe(true);
    expect(typeof pqcEnv?.ciphertext_b64 === 'string' && pqcEnv.ciphertext_b64.length > 0).toBe(
      true,
    );
    expect(screen.queryByText(/my-top-secret-password/)).not.toBeInTheDocument();

    // Reset handlers so default MSW rotate updates the in-memory store.
    server.resetHandlers();

    // 3. Rotate a tokenization key -> static warning is not role="alert", Escape dismisses and restores focus.
    const rotateTrigger = screen.getByRole('button', { name: /rotate key patient-token-key/i });
    await user.click(rotateTrigger);
    const firstRotateDialog = await screen.findByRole('dialog');
    expect(within(firstRotateDialog).queryByRole('alert')).not.toBeInTheDocument();
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(rotateTrigger).toHaveFocus();

    // Reopen and confirm rotation -> displays accurate DEK re-wrap notice and increments version.
    await user.click(rotateTrigger);
    const rotateDialog = await screen.findByRole('dialog');
    expect(within(rotateDialog).getByText(/dek re-wrap notice/i)).toBeInTheDocument();
    expect(
      within(rotateDialog).getByText(
        /underlying key material and tokenization join continuity remain unchanged/i,
      ),
    ).toBeInTheDocument();
    expect(within(rotateDialog).getByText(/key\.rotate/i)).toBeInTheDocument();
    expect(within(rotateDialog).queryByText(/breaks join continuity/i)).not.toBeInTheDocument();
    const confirmBtn = within(rotateDialog).getByRole('button', { name: /confirm rotation/i });
    expect(confirmBtn.className).not.toContain('bg-amber-700');
    const kekInput = within(rotateDialog).getByLabelText(/target kek id/i);
    await user.clear(kekInput);
    await user.type(kekInput, 'kek-2026-q4');
    await user.type(within(rotateDialog).getByLabelText(/rotation reason/i), 'Quarterly rotation');
    await user.click(confirmBtn);

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(screen.getByTestId('keys-status-region')).toBe(statusRegion);
    expect(statusRegion).toHaveTextContent(
      /rotated "patient-token-key" to v2 under kek kek-2026-q4/i,
    );
  });

  it('queries /keys/metadata only when Rotate Key modal opens, shows active KEK status, and warns on same-KEK no-op rotation', async () => {
    const user = userEvent.setup();
    let metadataRequests = 0;
    server.use(
      http.get(`${API_BASE}/keys/metadata`, () => {
        metadataRequests += 1;
        return HttpResponse.json({ active_kek_id: 'kek-primary-2026' });
      }),
    );

    renderAppAs('casey.admin', 'keys');
    expect(await screen.findByText('patient-token-key')).toBeInTheDocument();
    expect(metadataRequests).toBe(0);

    await user.click(screen.getByRole('button', { name: /rotate key patient-token-key/i }));
    const dialog = await screen.findByRole('dialog');

    await waitFor(() => {
      expect(metadataRequests).toBe(1);
    });
    expect(within(dialog).getByText(/already on active kek/i)).toBeInTheDocument();
    expect(
      within(dialog).queryByRole('button', { name: /use active kek/i }),
    ).not.toBeInTheDocument();

    const kekInput = within(dialog).getByLabelText(/target kek id/i);
    expect(kekInput).toHaveValue('kek-primary-2026');
    expect(kekInput).toHaveAttribute('placeholder', 'kek-primary-2026');
    expect(
      within(dialog).getByText(/increment the key version without changing the wrapping key/i),
    ).toBeInTheDocument();
    expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument();

    // Intentional same-KEK rotation remains allowed when reason is supplied.
    await user.type(within(dialog).getByLabelText(/rotation reason/i), 'Audited version bump');
    await user.click(within(dialog).getByRole('button', { name: /confirm rotation/i }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(screen.getByTestId('keys-status-region')).toHaveTextContent(
      /rotated "patient-token-key" to v2 under kek kek-primary-2026/i,
    );
  });

  it('defaults Target KEK ID to server active KEK when newer, and restores it with Use active KEK after manual edits', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/keys/metadata`, () =>
        HttpResponse.json({ active_kek_id: 'kek-primary-2027' }),
      ),
    );

    renderAppAs('casey.admin', 'keys');
    expect(await screen.findByText('patient-token-key')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /rotate key patient-token-key/i }));
    const dialog = await screen.findByRole('dialog');

    const kekInput = within(dialog).getByLabelText(/target kek id/i);
    await waitFor(() => {
      expect(kekInput).toHaveValue('kek-primary-2027');
    });
    expect(within(dialog).getByText(/active kek available/i)).toBeInTheDocument();
    expect(kekInput).toHaveAttribute('placeholder', 'kek-primary-2027');
    expect(
      within(dialog).queryByRole('button', { name: /use active kek/i }),
    ).not.toBeInTheDocument();
    expect(
      within(dialog).queryByText(/increment the key version without changing the wrapping key/i),
    ).not.toBeInTheDocument();

    // Manually editing Target KEK ID to the current KEK reveals Use active KEK and the same-KEK caution.
    await user.clear(kekInput);
    await user.type(kekInput, 'kek-primary-2026');
    expect(
      within(dialog).getByText(/increment the key version without changing the wrapping key/i),
    ).toBeInTheDocument();

    const useActiveBtn = within(dialog).getByRole('button', { name: /use active kek/i });
    await user.click(useActiveBtn);

    expect(kekInput).toHaveValue('kek-primary-2027');
    expect(kekInput).toHaveFocus();
    expect(
      within(dialog).queryByRole('button', { name: /use active kek/i }),
    ).not.toBeInTheDocument();
    expect(
      within(dialog).queryByText(/increment the key version without changing the wrapping key/i),
    ).not.toBeInTheDocument();
  });

  it('falls back to secret current KEK ID and generic placeholder when /keys/metadata is unavailable', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/keys/metadata`, () =>
        HttpResponse.json({ error: 'metadata unavailable' }, { status: 500 }),
      ),
    );

    renderAppAs('casey.admin', 'keys');
    expect(await screen.findByText('patient-token-key')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /rotate key patient-token-key/i }));
    const dialog = await screen.findByRole('dialog');

    const kekInput = within(dialog).getByLabelText(/target kek id/i);
    expect(kekInput).toHaveValue('kek-primary-2026');
    expect(kekInput).toHaveAttribute('placeholder', 'Server active KEK');
    expect(
      within(dialog).queryByRole('button', { name: /use active kek/i }),
    ).not.toBeInTheDocument();
    expect(
      within(dialog).getByText(/increment the key version without changing the wrapping key/i),
    ).toBeInTheDocument();
  });

  it('exposes LoadingStatus with role="status" while keys are loading', async () => {
    server.use(
      http.get(`${API_BASE}/keys`, async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
        return HttpResponse.json([]);
      }),
    );

    renderAppAs('casey.admin', 'keys');
    const loading = await screen.findByText(/loading keys…/i);
    expect(loading).toHaveAttribute('role', 'status');
    expect(loading).toHaveAttribute('aria-live', 'polite');
    expect(loading).toHaveAttribute('aria-atomic', 'true');
  });

  it('traps Tab/Shift+Tab in Rotate Key dialog, restores focus on backdrop close, and blocks dismissal while rotating', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'keys');
    expect(await screen.findByText('patient-token-key')).toBeInTheDocument();

    const rotateTrigger = screen.getByRole('button', { name: /rotate key patient-token-key/i });
    await user.click(rotateTrigger);

    const dialog = await screen.findByRole('dialog');
    const usageLinks = within(dialog).getAllByRole('link');
    expect(usageLinks.length).toBeGreaterThanOrEqual(1);
    const firstUsageLink = usageLinks[0]!;
    const kekInput = within(dialog).getByLabelText(/target kek id/i);
    const confirmBtn = within(dialog).getByRole('button', { name: /confirm rotation/i });

    expect(kekInput).toHaveFocus();

    // Shift+Tab past the clickable dependent resource links to reach the first focusable control, then wrap to Confirm Rotation.
    for (let i = 0; i < usageLinks.length; i += 1) {
      await user.keyboard('{Shift>}{Tab}{/Shift}');
    }
    expect(firstUsageLink).toHaveFocus();

    await user.keyboard('{Shift>}{Tab}{/Shift}');
    expect(confirmBtn).toHaveFocus();

    // Tab from last control wraps back to the first focusable control (first dependent resource link).
    await user.keyboard('{Tab}');
    expect(firstUsageLink).toHaveFocus();

    // Backdrop mousedown closes dialog and restores focus to Rotate button.
    fireEvent.mouseDown(screen.getByRole('presentation'));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(rotateTrigger).toHaveFocus();

    // Verify preventClose while rotateKey.isPending is true.
    let resolveRotate!: () => void;
    const pendingRotate = new Promise<void>((resolve) => {
      resolveRotate = resolve;
    });
    server.use(
      http.post(`${API_BASE}/keys/:secretId/rotate`, async () => {
        await pendingRotate;
        return HttpResponse.json({
          id: 'sec-token-patient',
          name: 'patient-token-key',
          purpose: 'tokenization',
          kek_id: 'kek-2027-q1',
          storage_backend: 'internal_envelope',
          algorithm: 'AES-256-GCM',
          version: 2,
          created_by: 'u-admin',
          created_at: new Date().toISOString(),
          rotated_at: new Date().toISOString(),
        });
      }),
    );

    await user.click(rotateTrigger);
    const pendingDialog = await screen.findByRole('dialog');
    await user.type(within(pendingDialog).getByLabelText(/rotation reason/i), 'Annual rotation');
    await user.click(within(pendingDialog).getByRole('button', { name: /confirm rotation/i }));

    await waitFor(() => {
      const rotatingBtn = within(pendingDialog).getByRole('button', { name: /rotating/i });
      expect(rotatingBtn).toHaveAttribute('aria-disabled', 'true');
      expect(rotatingBtn).toHaveAttribute('aria-busy', 'true');
    });

    await user.keyboard('{Escape}');
    fireEvent.mouseDown(screen.getByRole('presentation'));
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    await user.keyboard('{Tab}');
    expect(pendingDialog.contains(document.activeElement)).toBe(true);

    resolveRotate();
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(rotateTrigger).toHaveFocus();
  });

  it('renders structured EmptyState with primary CTA when zero keys exist', async () => {
    const user = userEvent.setup();
    server.use(http.get(`${API_BASE}/keys`, () => HttpResponse.json([])));

    renderAppAs('casey.admin', 'keys');
    expect(
      await screen.findByRole('heading', {
        name: /no envelope-encrypted keys or secrets registered yet/i,
      }),
    ).toBeInTheDocument();

    const createButtons = screen.getAllByRole('button', { name: /new key \/ secret/i });
    expect(createButtons).toHaveLength(2);
    await user.click(createButtons[1]!);
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });

  it('displays truncated monospace Secret ID with Copy ID button per row and in the post-creation banner', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    const createdId = '00000000-0000-4000-8014-000000000099';
    server.use(
      http.post(`${API_BASE}/keys`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json(
          {
            id: createdId,
            name: String(body.name),
            purpose: String(body.purpose),
            kek_id: String(body.kek_id),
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

    renderAppAs('casey.admin', 'keys');
    expect(await screen.findByText('pg-claims-readonly-cred')).toBeInTheDocument();

    // Table renders Secret ID column with truncated UUID and accessible per-row Copy ID button.
    expect(screen.getByRole('columnheader', { name: /^secret id$/i })).toBeInTheDocument();
    const copyRowBtn = screen.getByRole('button', {
      name: /^copy id for secret pg-claims-readonly-cred$/i,
    });
    expect(copyRowBtn).toBeInTheDocument();
    const row = copyRowBtn.closest('tr')!;
    const idTrigger = within(row)
      .getAllByRole('button')
      .find((btn) => btn.hasAttribute('aria-expanded') && btn.querySelector('code'));
    expect(idTrigger).toBeDefined();
    expect(idTrigger).not.toHaveAttribute('title');
    await user.click(idTrigger!);
    const idPopover = await screen.findByRole('dialog', {
      name: /full secret id for pg-claims-readonly-cred/i,
    });
    const fullRowIdMatch = idPopover.textContent?.match(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
    );
    expect(fullRowIdMatch).not.toBeNull();
    const fullRowId = fullRowIdMatch![0];
    expect(idTrigger).toHaveTextContent(`${fullRowId.slice(0, 8)}…${fullRowId.slice(-4)}`);
    await user.keyboard('{Escape}');

    await user.click(copyRowBtn);
    expect(writeText).toHaveBeenCalledWith(fullRowId);
    const statusRegion = screen.getByTestId('keys-status-region');
    expect(statusRegion).toHaveTextContent(
      new RegExp(`copied secret id for "pg-claims-readonly-cred" \\(${fullRowId}\\)`, 'i'),
    );

    // Creating a new key shows its full UUID in the post-creation banner with a Copy ID action.
    await user.click(screen.getByRole('button', { name: /new key \/ secret/i }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText(/secret name/i), 'api-automation-key');
    await user.click(within(dialog).getByRole('button', { name: /generate key/i }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    expect(statusRegion).toHaveTextContent(createdId);
    const bannerCopyBtn = screen.getByRole('button', { name: /^copy id$/i });
    await user.click(bannerCopyBtn);
    expect(writeText).toHaveBeenLastCalledWith(createdId);
    expect(statusRegion).toHaveTextContent(
      new RegExp(`copied secret id for "api-automation-key" \\(${createdId}\\)`, 'i'),
    );
  });

  it('preserves the post-creation banner and shows a role="alert" error when clipboard copy rejects, then clears on retry', async () => {
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const originalExecCommand = Object.getOwnPropertyDescriptor(document, 'execCommand');
    const user = userEvent.setup();
    const writeText = vi
      .fn()
      .mockRejectedValueOnce(new Error('Clipboard write denied'))
      .mockResolvedValueOnce(undefined);

    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    delete (document as Partial<Document>).execCommand;

    try {
      const createdId = '00000000-0000-4000-8014-000000000101';
      server.use(
        http.post(`${API_BASE}/keys`, async ({ request }) => {
          const body = (await request.json()) as Record<string, unknown>;
          return HttpResponse.json(
            {
              id: createdId,
              name: String(body.name),
              purpose: String(body.purpose),
              kek_id: String(body.kek_id),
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

      renderAppAs('casey.admin', 'keys');
      expect(await screen.findByText('pg-claims-readonly-cred')).toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: /new key \/ secret/i }));
      const dialog = await screen.findByRole('dialog');
      const nameInput = within(dialog).getByLabelText(/secret name/i);
      await user.click(nameInput);
      await user.paste('retry-copy-key');
      await user.click(within(dialog).getByRole('button', { name: /generate key/i }));
      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });

      const bannerCopyBtn = screen.getByRole('button', { name: /^copy id$/i });
      await user.click(bannerCopyBtn);

      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent(
        new RegExp(`unable to copy secret id for "retry-copy-key" \\(${createdId}\\)`, 'i'),
      );
      expect(alert).toHaveTextContent(/copy it manually or try again/i);
      expect(screen.getByTestId('keys-status-region')).toHaveTextContent('');
      // Banner Copy ID action stays available outside role="alert" so the operator can retry.
      const alertBanner = alert.closest('div.w-full') as HTMLElement;
      expect(within(alert).queryByRole('button', { name: /^copy id$/i })).not.toBeInTheDocument();
      const retryCopyBtn = within(alertBanner).getByRole('button', { name: /^copy id$/i });

      await user.click(retryCopyBtn);
      await waitFor(() => {
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      });
      expect(writeText).toHaveBeenCalledTimes(2);
      expect(writeText).toHaveBeenLastCalledWith(createdId);
      expect(screen.getByTestId('keys-status-region')).toHaveTextContent(
        new RegExp(`copied secret id for "retry-copy-key" \\(${createdId}\\)`, 'i'),
      );
      expect(screen.queryByRole('button', { name: /^copy id$/i })).not.toBeInTheDocument();
    } finally {
      if (originalClipboard) {
        Object.defineProperty(navigator, 'clipboard', originalClipboard);
      } else {
        Reflect.deleteProperty(navigator, 'clipboard');
      }
      if (originalExecCommand) {
        Object.defineProperty(document, 'execCommand', originalExecCommand);
      } else {
        delete (document as Partial<Document>).execCommand;
      }
    }
  });

  it('reports a role="alert" error and preserves an open creation banner when per-row Copy ID fails without clipboard support', async () => {
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const originalExecCommand = Object.getOwnPropertyDescriptor(document, 'execCommand');
    const user = userEvent.setup();
    const execCommand = vi.fn().mockReturnValue(false);

    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: undefined,
    });
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      writable: true,
      value: execCommand,
    });

    try {
      const createdId = '00000000-0000-4000-8014-000000000102';
      server.use(
        http.post(`${API_BASE}/keys`, async ({ request }) => {
          const body = (await request.json()) as Record<string, unknown>;
          return HttpResponse.json(
            {
              id: createdId,
              name: String(body.name),
              purpose: String(body.purpose),
              kek_id: String(body.kek_id),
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

      renderAppAs('casey.admin', 'keys');
      expect(await screen.findByText('pg-claims-readonly-cred')).toBeInTheDocument();

      // Open a post-creation banner first so we verify row copy failure preserves it.
      await user.click(screen.getByRole('button', { name: /new key \/ secret/i }));
      const dialog = await screen.findByRole('dialog');
      const nameInput = within(dialog).getByLabelText(/secret name/i);
      await user.click(nameInput);
      await user.paste('keep-banner-key');
      await user.click(within(dialog).getByRole('button', { name: /generate key/i }));
      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });

      const copyRowBtn = screen.getByRole('button', {
        name: /^copy id for secret pg-claims-readonly-cred$/i,
      });
      const row = copyRowBtn.closest('tr')!;
      const idTrigger = within(row)
        .getAllByRole('button')
        .find((btn) => btn.hasAttribute('aria-expanded') && btn.querySelector('code'))!;
      await user.click(idTrigger);
      const idPopover = await screen.findByRole('dialog', {
        name: /full secret id for pg-claims-readonly-cred/i,
      });
      const fullRowId = idPopover.textContent.match(
        /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
      )![0];
      await user.keyboard('{Escape}');

      await user.click(copyRowBtn);
      expect(execCommand).toHaveBeenCalledWith('copy');

      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent(
        new RegExp(
          `unable to copy secret id for "pg-claims-readonly-cred" \\(${fullRowId}\\)`,
          'i',
        ),
      );
      expect(alert).toHaveTextContent(/copy it manually or try again/i);
      expect(copyRowBtn).toHaveTextContent(/^copy id$/i);
      // Creation banner Copy ID action remains intact outside role="alert".
      const alertBanner = alert.closest('div.w-full') as HTMLElement;
      expect(within(alert).queryByRole('button', { name: /^copy id$/i })).not.toBeInTheDocument();
      expect(within(alertBanner).getByRole('button', { name: /^copy id$/i })).toBeInTheDocument();

      // A subsequent create resets statusTone back to success (role="status").
      await user.click(screen.getByRole('button', { name: /new key \/ secret/i }));
      const secondDialog = await screen.findByRole('dialog');
      const secondNameInput = within(secondDialog).getByLabelText(/secret name/i);
      await user.click(secondNameInput);
      await user.paste('reset-tone-key');
      await user.click(within(secondDialog).getByRole('button', { name: /generate key/i }));
      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });

      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(screen.getByTestId('keys-status-region')).toHaveTextContent(createdId);
    } finally {
      if (originalClipboard) {
        Object.defineProperty(navigator, 'clipboard', originalClipboard);
      } else {
        Reflect.deleteProperty(navigator, 'clipboard');
      }
      if (originalExecCommand) {
        Object.defineProperty(document, 'execCommand', originalExecCommand);
      } else {
        delete (document as Partial<Document>).execCommand;
      }
    }
  });

  it('falls back to document.execCommand("copy") for row and banner Copy ID when navigator.clipboard is unavailable or rejects', async () => {
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const originalExecCommand = Object.getOwnPropertyDescriptor(document, 'execCommand');
    const user = userEvent.setup();
    const execCommand = vi.fn().mockReturnValue(true);

    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: undefined,
    });
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      writable: true,
      value: execCommand,
    });

    try {
      const createdId = '00000000-0000-4000-8014-000000000103';
      server.use(
        http.post(`${API_BASE}/keys`, async ({ request }) => {
          const body = (await request.json()) as Record<string, unknown>;
          return HttpResponse.json(
            {
              id: createdId,
              name: String(body.name),
              purpose: String(body.purpose),
              kek_id: String(body.kek_id),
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

      renderAppAs('casey.admin', 'keys');
      expect(await screen.findByText('pg-claims-readonly-cred')).toBeInTheDocument();

      // 1. Per-row Copy ID succeeds via execCommand when navigator.clipboard is undefined.
      const copyRowBtn = screen.getByRole('button', {
        name: /^copy id for secret pg-claims-readonly-cred$/i,
      });
      const row = copyRowBtn.closest('tr')!;
      const idTrigger = within(row)
        .getAllByRole('button')
        .find((btn) => btn.hasAttribute('aria-expanded') && btn.querySelector('code'))!;
      await user.click(idTrigger);
      const idPopover = await screen.findByRole('dialog', {
        name: /full secret id for pg-claims-readonly-cred/i,
      });
      const fullRowId = idPopover.textContent.match(
        /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
      )![0];
      await user.keyboard('{Escape}');

      await user.click(copyRowBtn);
      expect(execCommand).toHaveBeenCalledWith('copy');
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(screen.getByTestId('keys-status-region')).toHaveTextContent(
        new RegExp(`copied secret id for "pg-claims-readonly-cred" \\(${fullRowId}\\)`, 'i'),
      );
      expect(
        screen.getByRole('button', { name: /^copied id for secret pg-claims-readonly-cred$/i }),
      ).toBeInTheDocument();

      // 2. Banner Copy ID succeeds via execCommand when navigator.clipboard.writeText rejects.
      const writeText = vi.fn().mockRejectedValue(new Error('NotAllowedError'));
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText },
      });

      await user.click(screen.getByRole('button', { name: /new key \/ secret/i }));
      const dialog = await screen.findByRole('dialog');
      const nameInput = within(dialog).getByLabelText(/secret name/i);
      await user.click(nameInput);
      await user.paste('fallback-banner-key');
      await user.click(within(dialog).getByRole('button', { name: /generate key/i }));
      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });

      const bannerCopyBtn = screen.getByRole('button', { name: /^copy id$/i });
      await user.click(bannerCopyBtn);
      expect(writeText).toHaveBeenCalledWith(createdId);
      expect(execCommand).toHaveBeenCalledTimes(2);
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(screen.getByTestId('keys-status-region')).toHaveTextContent(
        new RegExp(`copied secret id for "fallback-banner-key" \\(${createdId}\\)`, 'i'),
      );
      expect(screen.queryByRole('button', { name: /^copy id$/i })).not.toBeInTheDocument();
    } finally {
      if (originalClipboard) {
        Object.defineProperty(navigator, 'clipboard', originalClipboard);
      } else {
        Reflect.deleteProperty(navigator, 'clipboard');
      }
      if (originalExecCommand) {
        Object.defineProperty(document, 'execCommand', originalExecCommand);
      } else {
        delete (document as Partial<Document>).execCommand;
      }
    }
  });

  it('ignores pending clipboard writes cleanly if KeysSecretsScreen unmounts before resolution', async () => {
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const user = userEvent.setup();
    let resolveClipboard: (() => void) | undefined;
    const writeText = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveClipboard = resolve;
        }),
    );

    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    try {
      const rendered = renderAppAs('casey.admin', 'keys');
      expect(await screen.findByText('pg-claims-readonly-cred')).toBeInTheDocument();

      const copyRowBtn = screen.getByRole('button', {
        name: /^copy id for secret pg-claims-readonly-cred$/i,
      });
      await user.click(copyRowBtn);
      expect(writeText).toHaveBeenCalledTimes(1);

      rendered.unmount();

      await act(async () => {
        resolveClipboard?.();
        await Promise.resolve();
      });
    } finally {
      if (originalClipboard) {
        Object.defineProperty(navigator, 'clipboard', originalClipboard);
      } else {
        Reflect.deleteProperty(navigator, 'clipboard');
      }
    }
  });

  it('renders Used By chips, edits credentials with ML-KEM-768, renames tokenization keys, shows Rotate impact, and enforces safe Delete', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'keys');

    // Wait for table to render with Used By column and chips from mock connections.
    expect(await screen.findByText('s3-clinical-backups-cred')).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: /used by/i })).toBeInTheDocument();
    expect(screen.getByText(/conn: clinical-backups-s3/i)).toBeInTheDocument();
    expect(screen.getAllByText('Unused').length).toBeGreaterThanOrEqual(2);

    // 1. Rotate modal lists dependent resources for a referenced credential.
    await user.click(screen.getByRole('button', { name: /rotate key s3-clinical-backups-cred/i }));
    const rotateDialog = await screen.findByRole('dialog');
    expect(within(rotateDialog).getByText(/dependent resources \(1\)/i)).toBeInTheDocument();
    expect(within(rotateDialog).getByText(/conn: clinical-backups-s3/i)).toBeInTheDocument();
    await user.click(within(rotateDialog).getByRole('button', { name: /cancel/i }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    // 2. Delete modal on a referenced secret warns and blocks deletion.
    await user.click(
      screen.getByRole('button', { name: /delete secret s3-clinical-backups-cred/i }),
    );
    const blockedDeleteDialog = await screen.findByRole('dialog');
    expect(
      within(blockedDeleteDialog).getByText(/cannot delete secret while referenced/i),
    ).toBeInTheDocument();
    expect(within(blockedDeleteDialog).getByText(/conn: clinical-backups-s3/i)).toBeInTheDocument();
    expect(
      within(blockedDeleteDialog).queryByRole('button', { name: /delete secret/i }),
    ).not.toBeInTheDocument();
    await user.click(within(blockedDeleteDialog).getByRole('button', { name: /close/i }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    // 3. Edit credential in place with ML-KEM-768 encapsulation; plaintext must never leak.
    await user.click(screen.getByRole('button', { name: /edit secret s3-clinical-backups-cred/i }));
    const editDialog = await screen.findByRole('dialog');
    expect(within(editDialog).getByText(/used by 1 connection/i)).toBeInTheDocument();
    expect(within(editDialog).getByText(/sealed in browser with ml-kem-768/i)).toBeInTheDocument();

    const secretInput = within(editDialog).getByLabelText(/new secret value/i);
    await user.type(secretInput, 'rotated-synthetic-db-secret-99');
    await user.type(
      within(editDialog).getByLabelText(/update reason/i),
      'Quarterly database password rotation',
    );
    await user.click(within(editDialog).getByRole('button', { name: /save & encrypt/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(screen.queryByText(/rotated-synthetic-db-secret-99/)).not.toBeInTheDocument();
    expect(screen.getByTestId('keys-status-region')).toHaveTextContent(
      /updated "s3-clinical-backups-cred" to v2/i,
    );

    // 4. Policy-referenced tokenization key blocks delete and shows Policy chip.
    await user.click(screen.getByRole('button', { name: /delete secret member-token-key/i }));
    const policyBlockedDialog = await screen.findByRole('dialog');
    expect(
      within(policyBlockedDialog).getByText(/cannot delete secret while referenced/i),
    ).toBeInTheDocument();
    expect(within(policyBlockedDialog).getByText(/policy:/i)).toBeInTheDocument();
    await user.click(within(policyBlockedDialog).getByRole('button', { name: /close/i }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    // 5. Create an unreferenced tokenization key, rename it (password input omitted), and delete it.
    await user.click(screen.getByRole('button', { name: /new key \/ secret/i }));
    const createDialog = await screen.findByRole('dialog');
    await user.type(within(createDialog).getByLabelText(/secret name/i), 'scratch-token-key');
    await user.click(within(createDialog).getByRole('button', { name: /generate key/i }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(await screen.findByText('scratch-token-key')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /edit secret scratch-token-key/i }));
    const renameDialog = await screen.findByRole('dialog');
    expect(within(renameDialog).queryByLabelText(/new secret value/i)).not.toBeInTheDocument();
    const nameInput = within(renameDialog).getByLabelText(/secret name/i);
    await user.clear(nameInput);
    await user.type(nameInput, 'scratch-token-key-v2');
    await user.type(within(renameDialog).getByLabelText(/update reason/i), 'Naming cleanup');
    await user.click(within(renameDialog).getByRole('button', { name: /save changes/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(await screen.findByText('scratch-token-key-v2')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /delete secret scratch-token-key-v2/i }));
    const deleteDialog = await screen.findByRole('dialog');
    expect(within(deleteDialog).getByText(/confirm permanent deletion/i)).toBeInTheDocument();
    await user.click(within(deleteDialog).getByRole('button', { name: /^delete secret$/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(screen.getByTestId('keys-status-region')).toHaveTextContent(
      /deleted "scratch-token-key-v2"/i,
    );
    await waitFor(() => {
      expect(screen.queryByText('scratch-token-key-v2')).not.toBeInTheDocument();
    });
  });

  it('filters secrets client-side by name, secret ID, KEK ID, purpose, and unused status without extra network calls', async () => {
    const user = userEvent.setup();
    let fetchCount = 0;
    const customSecrets = [
      {
        id: '00000000-0000-4000-8014-000000000101',
        name: 'prod-pii-token-key',
        purpose: 'tokenization',
        kek_id: 'kek-alpha-2026',
        storage_backend: 'internal_envelope',
        algorithm: 'AES-256-GCM',
        version: 3,
        created_by: 'u-admin',
        created_at: '2026-11-01T09:15:00Z',
        rotated_at: null,
        used_by: [
          {
            resource_kind: 'policy',
            resource_id: 'pol-1',
            resource_name: 'customer-pii-mask',
          },
        ],
      },
      {
        id: '00000000-0000-4000-8014-000000000102',
        name: 'staging-date-shift',
        purpose: 'date_shift',
        kek_id: 'kek-beta-2026',
        storage_backend: 'internal_envelope',
        algorithm: 'AES-256-GCM',
        version: 1,
        created_by: 'u-admin',
        created_at: '2026-11-02T09:15:00Z',
        rotated_at: null,
        used_by: [],
      },
      {
        id: '00000000-0000-4000-8014-000000000103',
        name: 'webhook-alert-secret',
        purpose: 'webhook_signing',
        kek_id: 'kek-alpha-2026',
        storage_backend: 'internal_envelope',
        algorithm: 'AES-256-GCM',
        version: 1,
        created_by: 'u-admin',
        created_at: '2026-11-03T09:15:00Z',
        rotated_at: null,
        used_by: [
          {
            resource_kind: 'notification_channel',
            resource_id: 'ch-1',
            resource_name: 'sec-ops-slack',
          },
        ],
      },
    ];
    server.use(
      http.get(`${API_BASE}/keys`, () => {
        fetchCount += 1;
        return HttpResponse.json(customSecrets);
      }),
    );

    renderAppAs('casey.admin', 'keys');
    expect(await screen.findByText('prod-pii-token-key')).toBeInTheDocument();
    expect(screen.getByTestId('keys-filter-count')).toHaveTextContent('Showing 3 of 3 secrets');
    expect(screen.queryByRole('button', { name: /clear filters/i })).not.toBeInTheDocument();
    const announcer = screen.getByTestId('live-announcer');
    // Stays silent on initial mount and initial /keys load.
    await new Promise((r) => setTimeout(r, 350));
    expect(announcer).toHaveTextContent('');
    const initialFetches = fetchCount;

    // 1. Search by secret name
    const searchInput = screen.getByRole('searchbox', { name: /search keys and secrets/i });
    await user.click(searchInput);
    await user.paste('staging-date');
    expect(screen.getByText('staging-date-shift')).toBeInTheDocument();
    expect(screen.queryByText('prod-pii-token-key')).not.toBeInTheDocument();
    expect(screen.getByTestId('keys-filter-count')).toHaveTextContent('Showing 1 of 3 secrets');
    await waitFor(
      () => {
        expect(announcer).toHaveTextContent('Showing 1 of 3 secrets');
      },
      { timeout: 1300 },
    );

    // 2. Search by secret ID fragment
    await user.clear(searchInput);
    await user.click(searchInput);
    await user.paste('000000000103');
    expect(screen.getByText('webhook-alert-secret')).toBeInTheDocument();
    expect(screen.queryByText('staging-date-shift')).not.toBeInTheDocument();

    // 3. Search by KEK ID
    await user.clear(searchInput);
    await user.click(searchInput);
    await user.paste('kek-beta-2026');
    expect(screen.getByText('staging-date-shift')).toBeInTheDocument();
    expect(screen.queryByText('webhook-alert-secret')).not.toBeInTheDocument();

    // 4. Clear filters restores full table
    await user.click(screen.getByRole('button', { name: /clear filters/i }));
    expect(screen.getByTestId('keys-filter-count')).toHaveTextContent('Showing 3 of 3 secrets');
    await waitFor(
      () => {
        expect(announcer).toHaveTextContent('Showing 3 of 3 secrets');
      },
      { timeout: 1300 },
    );

    // 5. Filter by purpose dropdown (covers user-creatable purposes with plain labels and raw values)
    const purposeSelect = screen.getByLabelText(/filter by purpose/i);
    for (const [value, label] of [
      ['tokenization', 'Tokenization key'],
      ['date_shift', 'Date-shift key'],
      ['fake_seed', 'Fake-data seed key'],
      ['connection_credential', 'Connection credential'],
      ['backup_cert', 'Backup / TDE certificate'],
      ['webhook_signing', 'Webhook signing secret'],
      ['smtp_credential', 'SMTP relay credential'],
      ['ssh_tunnel_credential', 'SSH tunnel credential'],
      ['tls_client_cert', 'TLS client certificate'],
    ] as const) {
      const option = within(purposeSelect).getByRole<HTMLOptionElement>('option', { name: label });
      expect(option).toBeInTheDocument();
      expect(option.value).toBe(value);
    }
    await user.selectOptions(purposeSelect, 'webhook_signing');
    expect(screen.getByText('webhook-alert-secret')).toBeInTheDocument();
    expect(screen.queryByText('prod-pii-token-key')).not.toBeInTheDocument();
    expect(window.location.search).toContain('purpose=webhook_signing');
    await waitFor(
      () => {
        expect(announcer).toHaveTextContent('Showing 1 of 3 secrets');
      },
      { timeout: 1300 },
    );

    // 6. Combine with Unused only -> shows filtered empty state with Clear filters action
    const unusedToggle = screen.getByRole('button', { name: /unused only/i });
    expect(unusedToggle).toHaveAttribute('aria-pressed', 'false');
    await user.click(unusedToggle);
    expect(unusedToggle).toHaveAttribute('aria-pressed', 'true');
    expect(window.location.search).toContain('unused=true');
    expect(
      screen.getByRole('heading', { name: /no keys or secrets match the current filters/i }),
    ).toBeInTheDocument();
    await waitFor(
      () => {
        expect(announcer).toHaveTextContent('Showing 0 of 3 secrets');
      },
      { timeout: 1300 },
    );

    // Clear filters from the filtered empty state
    const clearButtons = screen.getAllByRole('button', { name: /clear filters/i });
    await user.click(clearButtons.at(-1)!);
    expect(screen.getByTestId('keys-filter-count')).toHaveTextContent('Showing 3 of 3 secrets');
    expect(unusedToggle).toHaveAttribute('aria-pressed', 'false');

    // 7. Unused only alone shows only unreferenced secret
    await user.click(unusedToggle);
    expect(screen.getByText('staging-date-shift')).toBeInTheDocument();
    expect(screen.queryByText('prod-pii-token-key')).not.toBeInTheDocument();
    expect(screen.getByTestId('keys-filter-count')).toHaveTextContent('Showing 1 of 3 secrets');
    await waitFor(
      () => {
        expect(announcer).toHaveTextContent('Showing 1 of 3 secrets');
      },
      { timeout: 1300 },
    );

    // Zero extra /keys requests were triggered by filtering
    expect(fetchCount).toBe(initialFetches);
  });

  it('highlights and scrolls to deep-linked /keys?secretId=<id> and notifies when hidden by active filters', async () => {
    const user = userEvent.setup();
    const scrollIntoViewMock = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewMock;

    // 1. Direct deep link with conflicting unused=true filter notifies the user
    const targetSecretId = '00000000-0000-4000-8014-000000000001'; // patient-token-key (used by policy)
    window.history.replaceState(null, '', `/keys?secretId=${targetSecretId}&unused=true`);

    renderAppAs('casey.admin', 'keys');
    expect(await screen.findByText(/deep-linked secret/i)).toBeInTheDocument();
    expect(screen.getByText(/hidden by active filters/i)).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /rotate key patient-token-key/i }),
    ).not.toBeInTheDocument();

    // Clicking "Show secret" clears conflicting filters, highlights the row, and scrolls it into view
    await user.click(screen.getByRole('button', { name: /show secret/i }));
    const row = screen.getByText('patient-token-key').closest('tr');
    expect(row).not.toBeNull();
    expect(row).toHaveAttribute('data-selected', 'true');
    await waitFor(() => {
      expect(scrollIntoViewMock).toHaveBeenCalled();
    });

    window.history.replaceState(null, '', '/');
  });

  it('navigates from clickable usage links in table, Rotate dialog, and Delete blocker while keeping probe_job static', async () => {
    const user = userEvent.setup();
    const secretsWithAllUsageKinds = [
      {
        id: '00000000-0000-4000-8014-000000000201',
        name: 'multi-ref-secret',
        purpose: 'connection_credential',
        kek_id: 'kek-primary-2026',
        storage_backend: 'internal_envelope',
        algorithm: 'AES-256-GCM',
        version: 2,
        created_by: 'u-admin',
        created_at: '2026-11-01T09:15:00Z',
        rotated_at: null,
        used_by: [
          {
            resource_kind: 'connection',
            resource_id: '00000000-0000-4000-8002-000000000001',
            resource_name: 'clinical-backups-s3',
          },
          {
            resource_kind: 'sink',
            resource_id: '00000000-0000-4000-8015-000000000001',
            resource_name: 'analytics-clickhouse',
          },
          {
            resource_kind: 'policy',
            resource_id: '00000000-0000-4000-8008-000000000001',
            resource_name: 'Lower-Env Clinical De-ID',
          },
          {
            resource_kind: 'notification_channel',
            resource_id: '00000000-0000-4000-8016-000000000001',
            resource_name: 'sec-ops-pagerduty',
          },
          {
            resource_kind: 'probe_job',
            resource_id: 'probe-99',
            resource_name: 'nightly-probe',
          },
        ],
      },
    ];
    server.use(http.get(`${API_BASE}/keys`, () => HttpResponse.json(secretsWithAllUsageKinds)));

    renderAppAs('casey.admin', 'keys');
    expect(await screen.findByText('multi-ref-secret')).toBeInTheDocument();

    // Verify table links and hrefs
    const connLink = screen.getByRole('link', { name: /conn: clinical-backups-s3/i });
    expect(connLink).toHaveAttribute(
      'href',
      '/connections?connectionId=00000000-0000-4000-8002-000000000001',
    );
    const sinkLink = screen.getByRole('link', { name: /sink: analytics-clickhouse/i });
    expect(sinkLink).toHaveAttribute(
      'href',
      '/connections?sinkId=00000000-0000-4000-8015-000000000001',
    );
    const policyLink = screen.getByRole('link', { name: /policy: lower-env clinical de-id/i });
    expect(policyLink).toHaveAttribute(
      'href',
      '/policies?policyId=00000000-0000-4000-8008-000000000001',
    );
    const alertLink = screen.getByRole('link', { name: /alert: sec-ops-pagerduty/i });
    expect(alertLink).toHaveAttribute('href', '/alerts');

    // Verify probe_job is a static badge with tooltip and NOT a link
    const probeBadge = screen.getByText('Probe: nightly-probe');
    expect(probeBadge.tagName).toBe('SPAN');
    expect(probeBadge).toHaveAttribute('title', expect.stringMatching(/no dedicated screen/i));
    expect(screen.queryByRole('link', { name: /probe: nightly-probe/i })).not.toBeInTheDocument();

    // Clicking a usage link inside Rotate Key dialog closes the dialog and navigates to /policies?policyId=...
    await user.click(screen.getByRole('button', { name: /rotate key multi-ref-secret/i }));
    const rotateDialog = await screen.findByRole('dialog');
    await user.click(
      within(rotateDialog).getByRole('link', { name: /policy: lower-env clinical de-id/i }),
    );
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(window.location.pathname).toBe('/policies');
      expect(window.location.search).toBe('?policyId=00000000-0000-4000-8008-000000000001');
    });

    // Navigate back to /keys and test Delete Secret blocker dialog link closes dialog and navigates to /alerts
    await user.click(screen.getByRole('link', { name: /keys & secrets/i }));
    expect(await screen.findByText('multi-ref-secret')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /delete secret multi-ref-secret/i }));
    const deleteDialog = await screen.findByRole('dialog');
    await user.click(within(deleteDialog).getByRole('link', { name: /alert: sec-ops-pagerduty/i }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(window.location.pathname).toBe('/alerts');
      expect(window.location.search).toBe('');
    });

    window.history.replaceState(null, '', '/');
  });

  it('guards unsaved Post-Quantum Keys rotation justification when switching tabs in Keys & Secrets', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'keys');

    const pqcTab = await screen.findByRole('tab', { name: /post-quantum keys/i });
    await user.click(pqcTab);
    expect(window.location.pathname + window.location.search).toBe('/keys?tab=pqc');

    const rotateForm = await screen.findByRole('form', { name: /rotate post-quantum keys/i });
    await user.type(
      within(rotateForm).getByLabelText(/rotation justification/i),
      'Unsaved rotation reason',
    );

    // Switching back to Secrets & Tokenization opens UnsavedChangesDialog.
    await user.click(screen.getByRole('tab', { name: /secrets & tokenization/i }));
    const dialog = await screen.findByRole('dialog', { name: /unsaved pqc rotation form/i });
    await user.click(within(dialog).getByRole('button', { name: /^stay$/i }));
    expect(pqcTab).toHaveAttribute('aria-selected', 'true');

    // Discarding allows switching back to Secrets & Tokenization.
    await user.click(screen.getByRole('tab', { name: /secrets & tokenization/i }));
    const discardDialog = await screen.findByRole('dialog', { name: /unsaved pqc rotation form/i });
    await user.click(within(discardDialog).getByRole('button', { name: /discard changes/i }));
    expect(await screen.findByRole('tab', { name: /secrets & tokenization/i })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(window.location.pathname + window.location.search).toBe('/keys');
  });

  it('deep-links from Policy Editor Manage keys to /keys?secretId=<id> and highlights the active tokenization key', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'policies');

    // Wait for Policy Editor to load the default policy and its table rules referencing patient-token-key
    const manageKeysBtn = await screen.findByRole('button', { name: /manage keys/i });
    await user.click(manageKeysBtn);

    await waitFor(() => {
      expect(window.location.pathname).toBe('/keys');
      expect(window.location.search).toBe('?secretId=00000000-0000-4000-8014-000000000001');
    });

    const row = (await screen.findByText('patient-token-key')).closest('tr');
    expect(row).toHaveAttribute('data-selected', 'true');

    window.history.replaceState(null, '', '/');
  });

  it('restores focus to search input on Clear filters, Show secret, and EmptyState reset, and to keysHeadingRef after deleting a secret', async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, '', '/keys?secretId=00000000-0000-4000-8014-000000000001');
    try {
      renderAppAs('casey.admin', 'keys');
      expect(await screen.findByText('patient-token-key')).toBeInTheDocument();

      const searchInput = screen.getByRole('searchbox', { name: /search keys and secrets/i });

      // 1. Toolbar Clear filters restores focus to search input.
      await user.type(searchInput, 'patient');
      const toolbarClearBtn = screen.getByRole('button', { name: /^clear filters$/i });
      toolbarClearBtn.focus();
      await user.keyboard('{Enter}');
      expect(searchInput).toHaveFocus();

      // 2. Deep-linked Show secret banner button restores focus to search input.
      await user.type(searchInput, 'unmatched-query-xyz');
      const showSecretBtn = screen.getByRole('button', { name: /^show secret$/i });
      showSecretBtn.focus();
      await user.keyboard('{Enter}');
      expect(searchInput).toHaveFocus();

      // 3. EmptyState Clear filters button restores focus to search input.
      await user.type(searchInput, 'definitely-not-a-secret');
      const emptyClearBtns = screen.getAllByRole('button', { name: /^clear filters$/i });
      const emptyStateClearBtn = emptyClearBtns.at(-1)!;
      emptyStateClearBtn.focus();
      await user.keyboard('{Enter}');
      expect(searchInput).toHaveFocus();

      // 4. Confirming Delete Secret on an unused secret restores focus to keysHeadingRef.
      await user.click(screen.getByRole('button', { name: /unused only/i }));
      const unusedDeleteBtn = screen.getAllByRole('button', { name: /delete secret/i })[0]!;
      await user.click(unusedDeleteBtn);
      const deleteDialog = await screen.findByRole('dialog');
      await user.click(within(deleteDialog).getByRole('button', { name: /delete secret/i }));
      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });
      expect(
        screen.getByRole('heading', { name: /envelope-encrypted keys & secrets/i }),
      ).toHaveFocus();
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });

  it('lists ssh_tunnel_credential in default purpose filter when zero tunnel secrets exist and styles its badge', async () => {
    renderAppAs('casey.admin', 'keys');
    expect(await screen.findByText('patient-token-key')).toBeInTheDocument();

    // Default mock keys have zero ssh_tunnel_credential entries, yet the filter lists it.
    const purposeSelect = screen.getByRole('combobox', { name: /filter by purpose/i });
    const optionValues = within(purposeSelect)
      .getAllByRole('option')
      .map((opt) => (opt as HTMLOptionElement).value);
    expect(optionValues).toContain('ssh_tunnel_credential');

    // When an ssh_tunnel_credential secret exists, it renders with its dedicated amber badge style.
    server.use(
      http.get(`${API_BASE}/keys`, () =>
        HttpResponse.json([
          {
            id: '00000000-0000-4000-8019-000000000001',
            name: 'prod-bastion-ssh-key',
            purpose: 'ssh_tunnel_credential',
            kek_id: 'kek-primary-2026',
            storage_backend: 'internal_envelope',
            algorithm: 'AES-256-GCM',
            version: 2,
            created_by: '00000000-0000-4000-8001-000000000005',
            created_at: '2026-01-10T00:00:00Z',
            rotated_at: '2026-02-14T00:00:00Z',
            used_by: [],
          },
        ]),
      ),
    );

    const { unmount } = renderAppAs('casey.admin', 'keys');
    const row = (await screen.findByText('prod-bastion-ssh-key')).closest('tr');
    expect(row).not.toBeNull();
    const badge = within(row!).getByText('SSH tunnel credential');
    expect(badge.className).toContain('bg-amber-50');
    expect(badge.className).toContain('text-amber-800');
    expect(badge.className).toContain('border-amber-200');
    unmount();
  });

  it('returns to Secrets & Tokenization on sidebar click, browser back, and /keys?secretId deep-links after visiting Post-Quantum Keys', async () => {
    const user = userEvent.setup();
    const scrollIntoViewMock = vi.fn();
    const originalScrollIntoView = Object.getOwnPropertyDescriptor(
      Element.prototype,
      'scrollIntoView',
    );
    Object.defineProperty(Element.prototype, 'scrollIntoView', {
      value: scrollIntoViewMock,
      configurable: true,
      writable: true,
    });

    try {
      window.history.replaceState(null, '', '/keys');
      renderAppAs('casey.admin', 'keys');

      expect(await screen.findByText('patient-token-key')).toBeInTheDocument();
      const secretsTab = screen.getByRole('tab', { name: /secrets & tokenization/i });
      const pqcTab = screen.getByRole('tab', { name: /post-quantum keys/i });
      expect(secretsTab).toHaveAttribute('aria-selected', 'true');

      // 1. Switch to Post-Quantum Keys -> replaces /keys?tab=pqc history entry in place.
      const pushStateSpy = vi.spyOn(window.history, 'pushState');
      const replaceStateSpy = vi.spyOn(window.history, 'replaceState');
      await user.click(pqcTab);
      expect(pqcTab).toHaveAttribute('aria-selected', 'true');
      expect(window.location.pathname + window.location.search).toBe('/keys?tab=pqc');
      expect(replaceStateSpy).toHaveBeenCalledWith(
        expect.objectContaining({ __unbakHistoryIdx: 0 }),
        '',
        '/keys?tab=pqc',
      );
      expect(pushStateSpy).not.toHaveBeenCalled();
      pushStateSpy.mockRestore();
      replaceStateSpy.mockRestore();
      expect(
        await screen.findByRole('region', { name: /active post-quantum keys/i }),
      ).toBeInTheDocument();

      // 2. Clicking Keys in the sidebar navigates to /keys and returns to Secrets & Tokenization.
      const nav = screen.getByRole('navigation', { name: /primary navigation/i });
      await user.click(within(nav).getByRole('link', { name: /keys & secrets/i }));
      await waitFor(() => {
        expect(window.location.pathname + window.location.search).toBe('/keys');
        expect(screen.getByRole('tab', { name: /secrets & tokenization/i })).toHaveAttribute(
          'aria-selected',
          'true',
        );
      });
      expect(await screen.findByText('patient-token-key')).toBeInTheDocument();

      // 3. Switch to Post-Quantum Keys again, then simulate browser Back (popstate to /keys).
      await user.click(screen.getByRole('tab', { name: /post-quantum keys/i }));
      expect(window.location.pathname + window.location.search).toBe('/keys?tab=pqc');
      expect(screen.getByRole('tab', { name: /post-quantum keys/i })).toHaveAttribute(
        'aria-selected',
        'true',
      );

      act(() => {
        window.history.replaceState(null, '', '/keys');
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      await waitFor(() => {
        expect(screen.getByRole('tab', { name: /secrets & tokenization/i })).toHaveAttribute(
          'aria-selected',
          'true',
        );
      });

      // 4. Visit Post-Quantum Keys, then navigate via /keys?secretId=<id> deep-link ->
      //    returns to Secrets & Tokenization, highlights row, and scrolls it into view.
      await user.click(screen.getByRole('tab', { name: /post-quantum keys/i }));
      expect(window.location.pathname + window.location.search).toBe('/keys?tab=pqc');
      scrollIntoViewMock.mockClear();

      act(() => {
        window.history.pushState(null, '', '/keys?secretId=00000000-0000-4000-8014-000000000001');
        window.dispatchEvent(new PopStateEvent('popstate'));
      });

      await waitFor(() => {
        expect(screen.getByRole('tab', { name: /secrets & tokenization/i })).toHaveAttribute(
          'aria-selected',
          'true',
        );
      });
      const row = (await screen.findByText('patient-token-key')).closest('tr');
      expect(row).toHaveAttribute('data-selected', 'true');
      expect(scrollIntoViewMock).toHaveBeenCalled();

      // 5. Switching from /keys?secretId=<id> to Post-Quantum Keys clears stale secretId param.
      await user.click(screen.getByRole('tab', { name: /post-quantum keys/i }));
      expect(window.location.pathname + window.location.search).toBe('/keys?tab=pqc');
    } finally {
      if (originalScrollIntoView) {
        Object.defineProperty(Element.prototype, 'scrollIntoView', originalScrollIntoView);
      } else {
        delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
      }
      window.history.replaceState(null, '', '/');
    }
  });

  it('renders Post-Quantum Keys directly with a read-only keys:read scope notice and no Secrets tab for auditors', async () => {
    const user = userEvent.setup();
    let keysFetched = false;
    server.use(
      http.get(`${API_BASE}/keys`, () => {
        keysFetched = true;
        return HttpResponse.json([]);
      }),
    );

    window.history.replaceState(null, '', '/');
    const baseSession = issueMockSession('pat.viewer');
    const auditorSession = {
      ...baseSession,
      user: {
        ...baseSession.user,
        id: '00000000-0000-4000-8001-000000000099',
        username: 'ava.auditor',
        display_name: 'Ava Auditor',
        roles: ['auditor'],
        permissions: ['audit:read' as const],
      },
    };

    try {
      render(<App initialSession={auditorSession} />);

      // Auditor lands on Audit Log by default.
      expect(await screen.findByRole('heading', { name: 'Audit Log', level: 1 })).toBeVisible();

      // Click Keys in the sidebar (unlocked for audit:read).
      const nav = screen.getByRole('navigation', { name: /primary navigation/i });
      await user.click(within(nav).getByRole('link', { name: /keys & secrets/i }));

      expect(
        await screen.findByRole('heading', { name: 'Keys & Secrets', level: 1 }),
      ).toBeVisible();
      expect(
        await screen.findByRole('region', { name: /active post-quantum keys/i }),
      ).toBeInTheDocument();

      // Only the Post-Quantum Keys tab is rendered; Secrets & Tokenization is omitted.
      expect(screen.getByRole('tab', { name: /^post-quantum keys$/i })).toHaveAttribute(
        'aria-selected',
        'true',
      );
      expect(
        screen.queryByRole('tab', { name: /secrets & tokenization/i }),
      ).not.toBeInTheDocument();

      // Concise read-only scope notice explains keys:read requirement, and /keys is never fetched.
      const notice = screen.getByRole('note');
      expect(notice).toHaveTextContent(/viewing post-quantum keys only/i);
      expect(notice).toHaveTextContent(/keys:read/i);
      expect(
        screen.queryByRole('form', { name: /rotate post-quantum keys/i }),
      ).not.toBeInTheDocument();
      expect(keysFetched).toBe(false);
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });

  describe('live modal resolution and KEK error recovery', () => {
    function renderKeysScreenWithClient() {
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
      });
      const session = issueMockSession('casey.admin');
      const result = render(
        <LiveAnnouncerProvider>
          <QueryClientProvider client={queryClient}>
            <SessionProvider initialSession={session}>
              <KeysSecretsScreen />
            </SessionProvider>
          </QueryClientProvider>
        </LiveAnnouncerProvider>,
      );
      return { ...result, queryClient };
    }

    const REFERENCED_SECRET: SecretRef = {
      id: '00000000-0000-4000-8014-000000000701',
      name: 'live-sync-token-key',
      purpose: 'tokenization',
      kek_id: 'kek-2025-q4',
      storage_backend: 'internal_envelope',
      algorithm: 'AES-256-GCM',
      version: 3,
      created_by: 'u-admin',
      created_at: '2026-01-10T00:00:00Z',
      rotated_at: null,
      used_by: [
        {
          resource_kind: 'connection',
          resource_id: 'conn-ehr-1',
          resource_name: 'prod-ehr-postgres',
        },
      ],
    };

    it('unblocks an open Delete Secret modal immediately when keysQuery.data refreshes with empty used_by', async () => {
      const user = userEvent.setup();
      let currentSecrets: SecretRef[] = [REFERENCED_SECRET];
      let deletedId: string | null = null;

      server.use(
        http.get(`${API_BASE}/keys`, () => HttpResponse.json(currentSecrets)),
        http.delete(`${API_BASE}/keys/:id`, ({ params }) => {
          deletedId = String(params.id);
          currentSecrets = currentSecrets.filter((s) => s.id !== deletedId);
          return HttpResponse.json({ deleted: true, id: deletedId });
        }),
      );

      const { queryClient } = renderKeysScreenWithClient();
      expect(await screen.findByText('live-sync-token-key')).toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: /delete secret live-sync-token-key/i }));
      const dialog = await screen.findByRole('dialog');
      expect(
        within(dialog).getByText(/cannot delete secret while referenced by active resources/i),
      ).toBeInTheDocument();
      expect(within(dialog).getByText(/conn: prod-ehr-postgres/i)).toBeInTheDocument();
      expect(
        within(dialog).queryByRole('button', { name: /^delete secret$/i }),
      ).not.toBeInTheDocument();

      // Background update detaches the last dependency without closing the modal.
      currentSecrets = [{ ...REFERENCED_SECRET, used_by: [] }];
      await act(async () => {
        await queryClient.invalidateQueries({ queryKey: ['keys'] });
      });

      await waitFor(() => {
        expect(within(dialog).getByText(/confirm permanent deletion/i)).toBeInTheDocument();
      });
      expect(
        within(dialog).queryByText(/cannot delete secret while referenced/i),
      ).not.toBeInTheDocument();

      const deleteBtn = within(dialog).getByRole('button', { name: /^delete secret$/i });
      expect(deleteBtn).toBeEnabled();
      await user.click(deleteBtn);

      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });
      expect(deletedId).toBe(REFERENCED_SECRET.id);
      expect(screen.getByTestId('keys-status-region')).toHaveTextContent(
        /deleted "live-sync-token-key"/i,
      );
    });

    it('updates Rotate Key metadata live on background refresh while preserving typed inputs', async () => {
      const user = userEvent.setup();
      let currentSecrets: SecretRef[] = [REFERENCED_SECRET];

      server.use(
        http.get(`${API_BASE}/keys`, () => HttpResponse.json(currentSecrets)),
        http.get(`${API_BASE}/keys/metadata`, () =>
          HttpResponse.json({ active_kek_id: 'kek-2026-q1' }),
        ),
      );

      const { queryClient } = renderKeysScreenWithClient();
      expect(await screen.findByText('live-sync-token-key')).toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: /rotate key live-sync-token-key/i }));
      const dialog = await screen.findByRole('dialog');
      expect(within(dialog).getByText(/current version v3/i)).toBeInTheDocument();
      expect(within(dialog).getByText(/dependent resources \(1\)/i)).toBeInTheDocument();

      const kekInput = within(dialog).getByLabelText(/target kek id/i);
      const reasonInput = within(dialog).getByLabelText(/rotation reason/i);
      await user.clear(kekInput);
      await user.type(kekInput, 'kek-custom-target');
      await user.type(reasonInput, 'Scheduled quarterly rotation');

      // Background update increments version and adds a second dependent resource.
      currentSecrets = [
        {
          ...REFERENCED_SECRET,
          version: 4,
          used_by: [
            ...(REFERENCED_SECRET.used_by ?? []),
            {
              resource_kind: 'policy',
              resource_id: 'pol-hipaa-2',
              resource_name: 'hipaa-masking-v2',
            },
          ],
        },
      ];
      await act(async () => {
        await queryClient.invalidateQueries({ queryKey: ['keys'] });
      });

      await waitFor(() => {
        expect(within(dialog).getByText(/current version v4/i)).toBeInTheDocument();
      });
      expect(within(dialog).getByText(/dependent resources \(2\)/i)).toBeInTheDocument();
      expect(within(dialog).getByText(/policy: hipaa-masking-v2/i)).toBeInTheDocument();
      expect(kekInput).toHaveValue('kek-custom-target');
      expect(reasonInput).toHaveValue('Scheduled quarterly rotation');
    });

    it('shows removed-secret notice and disables submit/delete controls when a secret disappears from keysQuery.data', async () => {
      const user = userEvent.setup();
      let currentSecrets: SecretRef[] = [REFERENCED_SECRET];

      server.use(
        http.get(`${API_BASE}/keys`, () => HttpResponse.json(currentSecrets)),
        http.get(`${API_BASE}/keys/metadata`, () =>
          HttpResponse.json({ active_kek_id: 'kek-2026-q1' }),
        ),
      );

      const { queryClient } = renderKeysScreenWithClient();
      expect(await screen.findByText('live-sync-token-key')).toBeInTheDocument();

      // 1. Delete modal open when secret is removed.
      await user.click(screen.getByRole('button', { name: /delete secret live-sync-token-key/i }));
      const deleteDialog = await screen.findByRole('dialog');

      currentSecrets = [];
      await act(async () => {
        await queryClient.invalidateQueries({ queryKey: ['keys'] });
      });

      await waitFor(() => {
        expect(within(deleteDialog).getByRole('alert')).toHaveTextContent(
          /this secret was removed/i,
        );
      });
      expect(within(deleteDialog).getByRole('heading')).toHaveTextContent(/live-sync-token-key/i);
      expect(within(deleteDialog).getByRole('button', { name: /^delete secret$/i })).toBeDisabled();
      await user.click(within(deleteDialog).getByRole('button', { name: /^close$/i }));
      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });

      // 2. Restore secret, open Rotate modal, then remove secret.
      currentSecrets = [REFERENCED_SECRET];
      await act(async () => {
        await queryClient.invalidateQueries({ queryKey: ['keys'] });
      });
      expect(await screen.findByText('live-sync-token-key')).toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: /rotate key live-sync-token-key/i }));
      const rotateDialog = await screen.findByRole('dialog');
      const rotateKekInput = within(rotateDialog).getByLabelText(/target kek id/i);
      rotateKekInput.focus();
      expect(rotateKekInput).toHaveFocus();

      currentSecrets = [];
      await act(async () => {
        await queryClient.invalidateQueries({ queryKey: ['keys'] });
      });

      await waitFor(() => {
        expect(within(rotateDialog).getByRole('alert')).toHaveTextContent(
          /this secret was removed/i,
        );
      });
      expect(within(rotateDialog).getByRole('heading')).toHaveTextContent(/live-sync-token-key/i);
      expect(
        within(rotateDialog).getByRole('button', { name: /confirm rotation/i }),
      ).toBeDisabled();
      await waitFor(() => {
        expect(document.activeElement).not.toBe(document.body);
        expect(rotateDialog.contains(document.activeElement)).toBe(true);
        expect(document.activeElement).toBe(
          within(rotateDialog).getByRole('button', { name: /^close$/i }),
        );
      });
    });

    it('renders role="alert" with Retry when /keys/metadata fails in Rotate Key modal and recovers on Retry', async () => {
      const user = userEvent.setup();
      let metadataCalls = 0;

      server.use(
        http.get(`${API_BASE}/keys`, () => HttpResponse.json([REFERENCED_SECRET])),
        http.get(`${API_BASE}/keys/metadata`, () => {
          metadataCalls += 1;
          if (metadataCalls === 1) {
            return HttpResponse.json(
              { error: { code: 'service_unavailable', message: 'KEK store timeout' } },
              { status: 503 },
            );
          }
          return HttpResponse.json({ active_kek_id: 'kek-2026-q2' });
        }),
      );

      renderKeysScreenWithClient();
      expect(await screen.findByText('live-sync-token-key')).toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: /rotate key live-sync-token-key/i }));
      const dialog = await screen.findByRole('dialog');

      const alert = await within(dialog).findByRole('alert');
      expect(alert).toHaveTextContent(/could not load server active kek metadata/i);
      expect(alert).toHaveTextContent(/kek store timeout/i);
      expect(within(dialog).getByText(/load failed/i)).toBeInTheDocument();

      // Target KEK ID input remains editable for manual entry during failure.
      const kekInput = within(dialog).getByLabelText(/target kek id/i);
      expect(kekInput).toBeEnabled();
      expect(kekInput).toHaveValue('kek-2025-q4');

      // Clicking Retry re-fetches /keys/metadata and updates to the active KEK.
      await user.click(within(alert).getByRole('button', { name: /retry/i }));
      await waitFor(() => {
        expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument();
      });
      expect(metadataCalls).toBe(2);
      expect(within(dialog).getByText(/active kek available/i)).toBeInTheDocument();
      expect(kekInput).toHaveValue('kek-2026-q2');
    });
  });

  describe('pending mutation guards for delete and rotate', () => {
    const UNREFERENCED_SECRET: SecretRef = {
      id: '00000000-0000-4000-8014-000000000801',
      name: 'guard-test-secret',
      purpose: 'tokenization',
      kek_id: 'kek-primary-2026',
      storage_backend: 'internal_envelope',
      algorithm: 'AES-256-GCM',
      version: 1,
      created_by: 'u-admin',
      created_at: '2026-01-10T00:00:00Z',
      rotated_at: null,
      used_by: [],
    };

    it('ignores rapid duplicate Delete Secret clicks while DELETE /keys/:id is pending and allows retry after error', async () => {
      const user = userEvent.setup();
      let deleteRequests = 0;
      let resolveFirstDelete!: () => void;
      const firstDeleteGate = new Promise<void>((resolve) => {
        resolveFirstDelete = resolve;
      });

      server.use(
        http.get(`${API_BASE}/keys`, () => HttpResponse.json([UNREFERENCED_SECRET])),
        http.delete(`${API_BASE}/keys/:id`, async () => {
          deleteRequests += 1;
          if (deleteRequests === 1) {
            await firstDeleteGate;
            return HttpResponse.json(
              { error: { code: 'internal_error', message: 'Delete failed transiently' } },
              { status: 500 },
            );
          }
          return new HttpResponse(null, { status: 204 });
        }),
      );

      renderAppAs('casey.admin', 'keys');
      expect(await screen.findByText('guard-test-secret')).toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: /delete secret guard-test-secret/i }));
      const dialog = await screen.findByRole('dialog');
      const deleteBtn = within(dialog).getByRole('button', { name: /delete secret/i });

      // Synchronous duplicate clicks before React re-renders.
      fireEvent.click(deleteBtn);
      fireEvent.click(deleteBtn);
      await waitFor(() => {
        expect(deleteRequests).toBe(1);
      });

      // Clicking while pending must remain blocked.
      await user.click(within(dialog).getByRole('button', { name: /deleting/i }));
      expect(deleteRequests).toBe(1);

      // Fail first attempt -> error shown and lock released for retry.
      resolveFirstDelete();
      expect(await within(dialog).findByRole('alert')).toHaveTextContent(
        /delete failed transiently/i,
      );

      await user.click(within(dialog).getByRole('button', { name: /delete secret/i }));
      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });
      expect(deleteRequests).toBe(2);
    });

    it('ignores rapid duplicate Rotate Key submits while POST /keys/:id/rotate is pending and allows retry after validation or API error', async () => {
      const user = userEvent.setup();
      let rotateRequests = 0;
      let resolveFirstRotate!: () => void;
      const firstRotateGate = new Promise<void>((resolve) => {
        resolveFirstRotate = resolve;
      });

      server.use(
        http.get(`${API_BASE}/keys`, () => HttpResponse.json([UNREFERENCED_SECRET])),
        http.get(`${API_BASE}/keys/metadata`, () =>
          HttpResponse.json({ active_kek_id: 'kek-2026-q4' }),
        ),
        http.post(`${API_BASE}/keys/:id/rotate`, async () => {
          rotateRequests += 1;
          if (rotateRequests === 1) {
            await firstRotateGate;
            return HttpResponse.json(
              { error: { code: 'internal_error', message: 'Rotate failed transiently' } },
              { status: 500 },
            );
          }
          return HttpResponse.json({
            ...UNREFERENCED_SECRET,
            kek_id: 'kek-2026-q4',
            storage_backend: 'internal_envelope',
            version: 2,
            rotated_at: new Date().toISOString(),
          });
        }),
      );

      renderAppAs('casey.admin', 'keys');
      expect(await screen.findByText('guard-test-secret')).toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: /rotate key guard-test-secret/i }));
      const dialog = await screen.findByRole('dialog');
      const form = within(dialog).getByRole('form', { name: /confirm key rotation/i });

      // 1. Validation failure (missing reason) must not lock resubmission.
      await user.click(within(dialog).getByRole('button', { name: /confirm rotation/i }));
      expect(within(dialog).getByText(/rotation reason is required/i)).toBeInTheDocument();
      expect(rotateRequests).toBe(0);

      await user.click(within(dialog).getByLabelText(/rotation reason/i));
      await user.paste('Quarterly KEK rotation');

      // 2. Synchronous duplicate submits before React re-renders.
      fireEvent.submit(form);
      fireEvent.submit(form);
      await waitFor(() => {
        expect(rotateRequests).toBe(1);
      });

      // Clicking while pending must remain blocked.
      await user.click(within(dialog).getByRole('button', { name: /rotating/i }));
      expect(rotateRequests).toBe(1);

      // 3. Fail first attempt -> error shown and lock released for retry.
      resolveFirstRotate();
      expect(await within(dialog).findByRole('alert')).toHaveTextContent(
        /rotate failed transiently/i,
      );

      await user.click(within(dialog).getByRole('button', { name: /confirm rotation/i }));
      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });
      expect(rotateRequests).toBe(2);
    });

    it('renders plain purpose labels across filter, badges, search, SMTP usage chips, and modal subtitles', async () => {
      const user = userEvent.setup();
      server.use(
        http.get(`${API_BASE}/keys`, () =>
          HttpResponse.json([
            {
              id: '00000000-0000-4000-8020-000000000001',
              name: 'workspace-smtp-pass',
              purpose: 'smtp_credential',
              kek_id: 'kek-primary-2026',
              storage_backend: 'internal_envelope',
              algorithm: 'AES-256-GCM',
              version: 3,
              created_by: '00000000-0000-4000-8001-000000000005',
              created_at: '2026-01-10T00:00:00Z',
              rotated_at: null,
              used_by: [
                {
                  resource_kind: 'smtp_settings',
                  resource_id: 'workspace-smtp',
                  resource_name: 'Workspace SMTP Relay',
                },
              ],
            },
            {
              id: '00000000-0000-4000-8020-000000000002',
              name: 'custom-kms-token',
              purpose: 'custom_kms_token',
              kek_id: 'kek-primary-2026',
              storage_backend: 'internal_envelope',
              algorithm: 'AES-256-GCM',
              version: 1,
              created_by: '00000000-0000-4000-8001-000000000005',
              created_at: '2026-01-12T00:00:00Z',
              rotated_at: null,
              used_by: [],
            },
          ]),
        ),
      );

      renderAppAs('casey.admin', 'keys');
      const smtpRow = (await screen.findByText('workspace-smtp-pass')).closest('tr');
      expect(smtpRow).not.toBeNull();

      // Purpose filter uses plain labels while keeping raw wire enum values.
      const purposeSelect = screen.getByRole('combobox', { name: /filter by purpose/i });
      const smtpOption = within(purposeSelect).getByRole<HTMLOptionElement>('option', {
        name: 'SMTP relay credential',
      });
      expect(smtpOption.value).toBe('smtp_credential');
      const customOption = within(purposeSelect).getByRole<HTMLOptionElement>('option', {
        name: 'Custom KMS Token',
      });
      expect(customOption.value).toBe('custom_kms_token');

      // Table badges render plain labels and smtp_settings chip renders "SMTP: ...".
      expect(within(smtpRow!).getByText('SMTP relay credential')).toBeInTheDocument();
      expect(within(smtpRow!).queryByText('smtp_credential')).not.toBeInTheDocument();
      const smtpChip = within(smtpRow!).getByRole('link', {
        name: /open smtp: workspace smtp relay in alerts & webhooks/i,
      });
      expect(smtpChip).toHaveTextContent('SMTP: Workspace SMTP Relay');

      const customRow = screen.getByText('custom-kms-token').closest('tr');
      expect(within(customRow!).getByText('Custom KMS Token')).toBeInTheDocument();

      // Search matches plain display label.
      const searchInput = screen.getByRole('searchbox', { name: /search keys and secrets/i });
      await user.type(searchInput, 'SMTP relay');
      expect(screen.getByText('workspace-smtp-pass')).toBeInTheDocument();
      expect(screen.queryByText('custom-kms-token')).not.toBeInTheDocument();
      await user.clear(searchInput);

      // Rotate modal subtitle uses plain purpose label.
      await user.click(screen.getByRole('button', { name: /rotate key workspace-smtp-pass/i }));
      const rotateDialog = await screen.findByRole('dialog');
      expect(
        within(rotateDialog).getByText(/current version v3 · purpose: smtp relay credential/i),
      ).toBeInTheDocument();
      await user.click(within(rotateDialog).getByRole('button', { name: /cancel/i }));

      // Delete modal subtitle uses plain purpose label.
      await user.click(screen.getByRole('button', { name: /delete secret workspace-smtp-pass/i }));
      const deleteDialog = await screen.findByRole('dialog');
      expect(
        within(deleteDialog).getByText(/current version v3 · purpose: smtp relay credential/i),
      ).toBeInTheDocument();
      await user.click(within(deleteDialog).getByRole('button', { name: /close/i }));
    });
  });

  describe('external secret store rows and filtering', () => {
    it('displays Backend badge, truncated external ref, backend filter, and disables Rotate for external secrets', async () => {
      const user = userEvent.setup();
      const externalSecret: SecretRef = {
        id: '00000000-0000-4000-8014-000000000901',
        name: 'prod-pg-aws-secret',
        purpose: 'connection_credential',
        kek_id: 'external:aws_secrets_manager',
        storage_backend: 'aws_secrets_manager',
        external_ref:
          'arn:aws:secretsmanager:us-east-1:123456789012:secret:unbak/prod/postgres-AbCdEf',
        algorithm: 'external-ref',
        version: 1,
        created_by: 'u-admin',
        created_at: '2026-04-10T00:00:00Z',
        rotated_at: null,
        used_by: [],
      };
      const internalSecret: SecretRef = {
        id: '00000000-0000-4000-8014-000000000902',
        name: 'internal-token-key',
        purpose: 'tokenization',
        kek_id: 'kek-primary-2026',
        storage_backend: 'internal_envelope',
        external_ref: null,
        algorithm: 'AES-256-GCM',
        version: 1,
        created_by: 'u-admin',
        created_at: '2026-04-10T00:00:00Z',
        rotated_at: null,
        used_by: [],
      };

      server.use(
        http.get(`${API_BASE}/keys`, () => HttpResponse.json([externalSecret, internalSecret])),
      );

      renderAppAs('casey.admin', 'keys');
      expect(await screen.findByText('prod-pg-aws-secret')).toBeInTheDocument();
      expect(screen.getByText('internal-token-key')).toBeInTheDocument();

      const externalRow = screen.getByText('prod-pg-aws-secret').closest('tr');
      expect(externalRow).not.toBeNull();
      expect(within(externalRow!).getByText('AWS Secrets Manager')).toBeInTheDocument();
      expect(
        within(externalRow!).getByRole('button', { name: /rotate key prod-pg-aws-secret/i }),
      ).toHaveAttribute('aria-disabled', 'true');

      // Truncated external_ref opens a keyboard-accessible DetailPopover with full monospace value
      // and has no redundant native title attribute.
      const refTrigger = within(externalRow!).getByRole('button', {
        name: /arn:aws:secrets/i,
      });
      expect(refTrigger).not.toHaveAttribute('title');
      expect(refTrigger).toHaveClass('focus-ring-visible');
      refTrigger.focus();
      await user.keyboard('{Enter}');
      const refDialog = screen.getByRole('dialog', {
        name: /external reference for prod-pg-aws-secret/i,
      });
      expect(refDialog).toHaveTextContent(externalSecret.external_ref!);
      await user.keyboard('{Escape}');
      expect(
        screen.queryByRole('dialog', { name: /external reference for prod-pg-aws-secret/i }),
      ).not.toBeInTheDocument();
      expect(refTrigger).toHaveFocus();

      // Adjacent Copy Ref button includes the secret name in its accessible name and copies full ref.
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText },
        configurable: true,
      });
      const copyRefBtn = within(externalRow!).getByRole('button', {
        name: /copy ref for secret prod-pg-aws-secret/i,
      });
      await user.click(copyRefBtn);
      expect(writeText).toHaveBeenCalledWith(externalSecret.external_ref);
      expect(
        await within(externalRow!).findByRole('button', {
          name: /copied ref for secret prod-pg-aws-secret/i,
        }),
      ).toHaveTextContent('Copied');

      const internalRow = screen.getByText('internal-token-key').closest('tr');
      expect(internalRow).not.toBeNull();
      expect(within(internalRow!).getByText('Internal Envelope')).toBeInTheDocument();
      expect(
        within(internalRow!).getByRole('button', { name: /rotate key internal-token-key/i }),
      ).toBeEnabled();

      // Filter by backend.
      const backendSelect = screen.getByLabelText(/filter by backend/i);
      await user.selectOptions(backendSelect, 'aws_secrets_manager');
      expect(screen.getByText('prod-pg-aws-secret')).toBeInTheDocument();
      expect(screen.queryByText('internal-token-key')).not.toBeInTheDocument();
    });

    it('uses backend-aware create title, external reference update announcement, and remote-safe delete warning', async () => {
      const user = userEvent.setup();
      const vaultSecret: SecretRef = {
        id: '00000000-0000-4000-8014-000000000903',
        name: 'prod-vault-db-cred',
        purpose: 'connection_credential',
        kek_id: 'external:hashicorp_vault',
        storage_backend: 'hashicorp_vault',
        external_ref: 'secret/data/unbak/prod-db#password',
        algorithm: 'external-ref',
        version: 2,
        created_by: 'u-admin',
        created_at: '2026-04-10T00:00:00Z',
        rotated_at: null,
        used_by: [],
      };

      server.use(
        http.get(`${API_BASE}/keys`, () => HttpResponse.json([vaultSecret])),
        http.patch(`${API_BASE}/keys/:id`, async ({ request }) => {
          const body = (await request.json()) as Record<string, unknown>;
          return HttpResponse.json({
            ...vaultSecret,
            external_ref:
              typeof body.external_ref === 'string' ? body.external_ref : vaultSecret.external_ref,
            version: 3,
            rotated_at: new Date().toISOString(),
          });
        }),
      );

      renderAppAs('casey.admin', 'keys');
      expect(await screen.findByText('prod-vault-db-cred')).toBeInTheDocument();

      // 1. Create dialog title is "Create Key or Secret" without envelope-only framing.
      await user.click(screen.getByRole('button', { name: /new key \/ secret/i }));
      const createDialog = screen.getByRole('dialog');
      expect(
        within(createDialog).getByRole('heading', { name: 'Create Key or Secret' }),
      ).toBeInTheDocument();
      await user.click(within(createDialog).getByRole('button', { name: /^cancel$/i }));

      // 2. Editing an external secret announces a new external secret reference (never encryption).
      const row = screen.getByText('prod-vault-db-cred').closest('tr')!;
      await user.click(
        within(row).getByRole('button', { name: /edit secret prod-vault-db-cred/i }),
      );
      const editDialog = screen.getByRole('dialog');
      const refInput = within(editDialog).getByLabelText(/^external secret reference$/i);
      await user.clear(refInput);
      await user.paste('secret/data/unbak/prod-db-v2#password');
      await user.click(within(editDialog).getByLabelText(/update reason/i));
      await user.paste('Rotate Vault KV path');
      await user.click(within(editDialog).getByRole('button', { name: 'Save Reference' }));

      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });
      const statusBanner = screen.getByText(
        /updated "prod-vault-db-cred" to v3 with a new external secret reference \(hashicorp vault\)\./i,
      );
      expect(statusBanner).toBeInTheDocument();
      expect(statusBanner.textContent?.toLowerCase()).not.toContain('encrypt');

      // 3. Delete modal clarifies that only the Unbak reference pointer is removed, not the remote Vault secret.
      await user.click(
        within(row).getByRole('button', { name: /delete secret prod-vault-db-cred/i }),
      );
      const deleteDialog = screen.getByRole('dialog');
      expect(
        within(deleteDialog).getByText(
          /removes only the stored reference pointer in unbak — the remote secret in hashicorp vault is not deleted/i,
        ),
      ).toBeInTheDocument();
      expect(
        within(deleteDialog).queryByText(/envelope-encrypted material/i),
      ).not.toBeInTheDocument();
    });

    it('exposes full secret UUID in a keyboard-accessible DetailPopover without hover-only title on code elements', async () => {
      const user = userEvent.setup();
      renderAppAs('casey.admin', 'keys');

      const table = await screen.findByRole('table');
      expect(table.querySelectorAll('code[title]')).toHaveLength(0);

      const firstRow = (await within(table).findByText('pg-claims-readonly-cred')).closest('tr');
      expect(firstRow).not.toBeNull();
      const idTrigger = within(firstRow!)
        .getAllByRole('button')
        .find((btn) => btn.hasAttribute('aria-expanded') && btn.querySelector('code'));
      expect(idTrigger).toBeDefined();

      idTrigger!.focus();
      await user.keyboard('{Enter}');
      const dialog = await screen.findByRole('dialog', {
        name: /full secret id for pg-claims-readonly-cred/i,
      });
      expect(dialog).toHaveTextContent(/secret id/i);
      expect(dialog.textContent).toMatch(
        /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
      );

      await user.keyboard('{Escape}');
      expect(
        screen.queryByRole('dialog', { name: /full secret id for pg-claims-readonly-cred/i }),
      ).not.toBeInTheDocument();
      expect(idTrigger).toHaveFocus();
    });
  });
});
