import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import { server } from '../mocks/server';
import { renderAppAs } from '../test/renderApp';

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
    expect(newKeyBtn).toBeDisabled();
    expect(newKeyBtn).toHaveAttribute(
      'title',
      'Creating keys and secrets requires the Admin role.',
    );
    expect(newKeyBtn).toHaveAccessibleDescription(
      'Creating keys and secrets requires the Admin role.',
    );

    const rotateBtn = screen.getByRole('button', { name: /rotate key patient-token-key/i });
    expect(rotateBtn).toBeDisabled();
    expect(rotateBtn).toHaveAttribute('title', 'Rotating keys requires the Admin role.');
    expect(rotateBtn).toHaveAccessibleDescription('Rotating keys requires the Admin role.');

    const editBtn = screen.getByRole('button', { name: /edit secret patient-token-key/i });
    expect(editBtn).toBeDisabled();
    expect(editBtn).toHaveAttribute('title', 'Editing keys and secrets requires the Admin role.');

    const deleteBtn = screen.getByRole('button', { name: /delete secret patient-token-key/i });
    expect(deleteBtn).toBeDisabled();
    expect(deleteBtn).toHaveAttribute(
      'title',
      'Deleting keys and secrets requires the Admin role.',
    );
  });

  it('lets admin generate tokenization keys, create envelope-encrypted secrets, and rotate with join-continuity warning', async () => {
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

    // Reopen and confirm rotation -> displays join-continuity warning and increments version.
    await user.click(rotateTrigger);
    const rotateDialog = await screen.findByRole('dialog');
    expect(
      within(rotateDialog).getByText(
        /warning: rotating a tokenization key breaks join continuity/i,
      ),
    ).toBeInTheDocument();
    const kekInput = within(rotateDialog).getByLabelText(/target kek id/i);
    await user.clear(kekInput);
    await user.type(kekInput, 'kek-2026-q4');
    await user.type(within(rotateDialog).getByLabelText(/rotation reason/i), 'Quarterly rotation');
    await user.click(within(rotateDialog).getByRole('button', { name: /confirm rotation/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(screen.getByTestId('keys-status-region')).toBe(statusRegion);
    expect(statusRegion).toHaveTextContent(
      /rotated "patient-token-key" to v2 under kek kek-2026-q4/i,
    );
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
    const kekInput = within(dialog).getByLabelText(/target kek id/i);
    const confirmBtn = within(dialog).getByRole('button', { name: /confirm rotation/i });

    expect(kekInput).toHaveFocus();

    // Shift+Tab from first control wraps to Confirm Rotation.
    await user.keyboard('{Shift>}{Tab}{/Shift}');
    expect(confirmBtn).toHaveFocus();

    // Tab from last control wraps back to Target KEK ID.
    await user.keyboard('{Tab}');
    expect(kekInput).toHaveFocus();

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
      expect(within(pendingDialog).getByRole('button', { name: /rotating/i })).toBeDisabled();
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
      name: /^copy secret id for pg-claims-readonly-cred$/i,
    });
    expect(copyRowBtn).toBeInTheDocument();
    const row = copyRowBtn.closest('tr')!;
    const truncatedCode = within(row).getByTitle(/^[0-9a-f-]{36}$/i);
    const fullRowId = truncatedCode.getAttribute('title')!;
    expect(truncatedCode).toHaveTextContent(`${fullRowId.slice(0, 8)}…${fullRowId.slice(-4)}`);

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
});
