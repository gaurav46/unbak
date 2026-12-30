import { useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import * as secretEnvelope from '../lib/secretEnvelope';
import type { SecretPurposeValue } from '../lib/secretMetadata';
import { server } from '../mocks/server';
import { CreateSecretDialog } from './CreateSecretDialog';
import type { ConnectionCredentialFormat } from './ConnectionCredentialFields';
import type { SshCredentialMode } from './SshCredentialFields';

function CreateSecretHarness({
  defaultPurpose = 'tokenization',
  defaultSshCredentialMode,
  defaultConnectionCredentialFormat,
  connectorKind,
  allowedPurposes,
}: {
  defaultPurpose?: SecretPurposeValue;
  defaultSshCredentialMode?: SshCredentialMode;
  defaultConnectionCredentialFormat?: ConnectionCredentialFormat;
  connectorKind?: string;
  allowedPurposes?: readonly SecretPurposeValue[];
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
        defaultSshCredentialMode={defaultSshCredentialMode}
        defaultConnectionCredentialFormat={defaultConnectionCredentialFormat}
        connectorKind={connectorKind}
        allowedPurposes={allowedPurposes}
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
    const bodyRegion = within(dialog).getByRole('region', {
      name: /create envelope-encrypted key or secret/i,
    });
    const nameInput = within(dialog).getByLabelText(/secret name/i);
    const submitBtn = within(dialog).getByRole('button', { name: /generate key/i });

    expect(nameInput).toHaveFocus();

    // Shift+Tab from Secret Name -> ScrollableRegion body -> Close button -> wraps to Submit button.
    await user.keyboard('{Shift>}{Tab}{/Shift}');
    expect(bodyRegion).toHaveFocus();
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
      const encryptingBtn = within(dialog).getByRole('button', { name: /encrypting/i });
      expect(encryptingBtn).not.toBeDisabled();
      expect(encryptingBtn).toHaveAttribute('aria-disabled', 'true');
      expect(encryptingBtn).toHaveAttribute('aria-busy', 'true');
      expect(encryptingBtn).toHaveFocus();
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

describe('CreateSecretDialog active KEK discovery and secret preservation', () => {
  it('prefills KEK ID from GET /keys/metadata and displays server active KEK helper text', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/keys/metadata`, () =>
        HttpResponse.json({ active_kek_id: 'dev-kek-01' }),
      ),
    );

    render(<CreateSecretHarness defaultPurpose="connection_credential" />);
    await user.click(screen.getByRole('button', { name: /launch secret modal/i }));

    const dialog = screen.getByRole('dialog');
    const kekInput = within(dialog).getByLabelText(/kek id/i);
    await waitFor(() => {
      expect(kekInput).toHaveValue('dev-kek-01');
    });
    expect(
      within(dialog).getByText(/server active kek:.*leave blank to use the active kek/i),
    ).toBeInTheDocument();
  });

  it('sends kek_id: null when KEK ID is cleared or metadata is unavailable', async () => {
    const user = userEvent.setup();
    const capturedBodies: Array<Record<string, unknown>> = [];
    server.use(
      http.get(`${API_BASE}/keys/metadata`, () =>
        HttpResponse.json({ active_kek_id: 'dev-kek-01' }),
      ),
      http.post(`${API_BASE}/keys`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        capturedBodies.push(body);
        return HttpResponse.json(
          {
            id: 'sec-blank-kek',
            name: String(body.name),
            purpose: String(body.purpose),
            kek_id: 'dev-kek-01',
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

    render(<CreateSecretHarness defaultPurpose="tokenization" />);
    await user.click(screen.getByRole('button', { name: /launch secret modal/i }));

    const dialog = screen.getByRole('dialog');
    const kekInput = within(dialog).getByLabelText(/kek id/i);
    await waitFor(() => {
      expect(kekInput).toHaveValue('dev-kek-01');
    });

    await user.clear(kekInput);
    await user.type(within(dialog).getByLabelText(/secret name/i), 'blank-kek-token');
    await user.click(within(dialog).getByRole('button', { name: /generate key/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(capturedBodies).toHaveLength(1);
    expect(capturedBodies[0]?.kek_id).toBeNull();
  });

  it('preserves secretValue on POST /keys 422 error, allows clean retry with fresh challenge, and clears on close', async () => {
    const user = userEvent.setup();
    let attempt = 0;
    const seenChallenges: string[] = [];

    server.use(
      http.get(`${API_BASE}/keys/metadata`, () =>
        HttpResponse.json({ active_kek_id: 'dev-kek-01' }),
      ),
      http.post(`${API_BASE}/keys`, async ({ request }) => {
        attempt += 1;
        const body = (await request.json()) as {
          name: string;
          purpose: string;
          kek_id: string | null;
          pqc_encrypted_secret?: { challenge?: string } | null;
        };
        if (body.pqc_encrypted_secret?.challenge) {
          seenChallenges.push(body.pqc_encrypted_secret.challenge);
        }
        if (attempt === 1) {
          return HttpResponse.json(
            { error: { code: 'validation_error', message: 'unknown kek_id `wrong-kek`' } },
            { status: 422 },
          );
        }
        return HttpResponse.json(
          {
            id: 'sec-retried-1',
            name: body.name,
            purpose: body.purpose,
            kek_id: body.kek_id ?? 'dev-kek-01',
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

    render(<CreateSecretHarness defaultPurpose="connection_credential" />);
    await user.click(screen.getByRole('button', { name: /launch secret modal/i }));

    const dialog = screen.getByRole('dialog');
    const kekInput = within(dialog).getByLabelText(/kek id/i);
    await waitFor(() => {
      expect(kekInput).toHaveValue('dev-kek-01');
    });

    await user.type(within(dialog).getByLabelText(/secret name/i), 's3-backup-cred');
    await user.clear(kekInput);
    await user.type(kekInput, 'wrong-kek');
    const secretInput = within(dialog).getByLabelText(/secret value/i);
    await user.type(secretInput, 'super-secret-value');
    await user.click(within(dialog).getByRole('button', { name: /save secret/i }));

    // First attempt fails with 422; secretValue must remain intact.
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/unknown kek_id/i);
    expect(secretInput).toHaveValue('super-secret-value');

    // Fix KEK ID and retry without re-typing secretValue -> fetches fresh challenge and succeeds.
    await user.clear(kekInput);
    await user.type(kekInput, 'dev-kek-01');
    await user.click(within(dialog).getByRole('button', { name: /save secret/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(attempt).toBe(2);
    expect(seenChallenges).toHaveLength(2);
    expect(seenChallenges[0]).not.toBe(seenChallenges[1]);

    // Reopen dialog, enter a secret, close via Cancel, and verify secretValue is cleared on reopen.
    await user.click(screen.getByRole('button', { name: /launch secret modal/i }));
    const reopened = screen.getByRole('dialog');
    const secretInput2 = within(reopened).getByLabelText(/secret value/i);
    expect(secretInput2).toHaveValue('');
    await user.type(secretInput2, 'transient-secret');
    expect(secretInput2).toHaveValue('transient-secret');
    await user.click(within(reopened).getByRole('button', { name: /cancel/i }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /launch secret modal/i }));
    expect(within(screen.getByRole('dialog')).getByLabelText(/secret value/i)).toHaveValue('');
  });

  it('refreshes GET /crypto/pqc-keys on key_id mismatch before retrying POST /crypto/pqc-challenge', async () => {
    const user = userEvent.setup();
    const { generateMlKem768Keypair } = await import('../lib/pqcMock');
    const oldKp = await generateMlKem768Keypair();
    const newKp = await generateMlKem768Keypair();
    let keysRequests = 0;
    let challengeRequests = 0;
    const uploadedKeyIds: string[] = [];
    const uploadedChallenges: string[] = [];

    server.use(
      http.get(`${API_BASE}/keys/metadata`, () =>
        HttpResponse.json({ active_kek_id: 'dev-kek-01' }),
      ),
      http.get(`${API_BASE}/crypto/pqc-keys`, () => {
        keysRequests += 1;
        const kp = keysRequests === 1 ? oldKp : newKp;
        const keyId = keysRequests === 1 ? 'kem-old' : 'kem-rotated';
        return HttpResponse.json({
          credential_kem: {
            active: true,
            algorithm: 'ML-KEM-768',
            created_at: '2026-12-21T00:00:00Z',
            fingerprint_sha256: kp.fingerprintSha256,
            key_id: keyId,
            public_key_b64: kp.publicKeyB64,
            purpose: 'credential_kem',
            rotated_at: null,
            standard: 'NIST FIPS 203',
          },
          audit_signing: {
            active: true,
            algorithm: 'ML-DSA-65',
            created_at: '2026-12-21T00:00:00Z',
            fingerprint_sha256: 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
            key_id: 'dsa-audit-v1',
            public_key_b64: 'BBBB',
            purpose: 'audit_signing',
            rotated_at: null,
            standard: 'NIST FIPS 204',
          },
          token_signing: {
            active: true,
            algorithm: 'ML-DSA-65',
            created_at: '2026-12-21T00:00:00Z',
            fingerprint_sha256: 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
            key_id: 'dsa-token-v1',
            public_key_b64: 'CCCC',
            purpose: 'token_signing',
            rotated_at: null,
            standard: 'NIST FIPS 204',
          },
          retired_signing_keys: [],
        });
      }),
      http.post(`${API_BASE}/crypto/pqc-challenge`, () => {
        challengeRequests += 1;
        return HttpResponse.json({
          challenge: challengeRequests === 1 ? 'chal-mid-rotation' : 'chal-rotated-final',
          key_id: challengeRequests === 1 ? 'kem-intermediate' : 'kem-rotated',
          expires_at: '2026-12-21T00:05:00Z',
        });
      }),
      http.post(`${API_BASE}/keys`, async ({ request }) => {
        const body = (await request.json()) as {
          name: string;
          purpose: string;
          kek_id: string | null;
          pqc_encrypted_secret?: { key_id?: string; challenge?: string } | null;
        };
        if (body.pqc_encrypted_secret?.key_id) {
          uploadedKeyIds.push(body.pqc_encrypted_secret.key_id);
        }
        if (body.pqc_encrypted_secret?.challenge) {
          uploadedChallenges.push(body.pqc_encrypted_secret.challenge);
        }
        return HttpResponse.json(
          {
            id: 'sec-rotated-1',
            name: body.name,
            purpose: body.purpose,
            kek_id: body.kek_id ?? 'dev-kek-01',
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

    render(<CreateSecretHarness defaultPurpose="connection_credential" />);
    await user.click(screen.getByRole('button', { name: /launch secret modal/i }));

    const dialog = screen.getByRole('dialog');
    await user.type(within(dialog).getByLabelText(/secret name/i), 'rotated-secret');
    await user.type(within(dialog).getByLabelText(/secret value/i), 'synthetic-secret-val');
    await user.click(within(dialog).getByRole('button', { name: /save secret/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(keysRequests).toBe(2);
    expect(challengeRequests).toBe(2);
    expect(uploadedKeyIds).toEqual(['kem-rotated']);
    expect(uploadedChallenges).toEqual(['chal-rotated-final']);
  });

  it('scopes Purpose options when allowedPurposes is passed, keeps all six by default, and resets Secret Name on cancel/reopen', async () => {
    const user = userEvent.setup();
    const { unmount } = render(
      <CreateSecretHarness
        defaultPurpose="connection_credential"
        allowedPurposes={['connection_credential', 'backup_cert']}
      />,
    );

    await user.click(screen.getByRole('button', { name: /launch secret modal/i }));
    const scopedDialog = screen.getByRole('dialog');
    const scopedPurposeSelect = within(scopedDialog).getByLabelText(/^purpose$/i);
    const scopedValues = within(scopedPurposeSelect)
      .getAllByRole('option')
      .map((opt) => (opt as HTMLOptionElement).value);
    expect(scopedValues).toEqual(['connection_credential', 'backup_cert']);

    // Typing a Secret Name, canceling, and reopening must reset Secret Name.
    const nameInput = within(scopedDialog).getByLabelText(/secret name/i);
    await user.type(nameInput, 'stale-cert-name');
    expect(nameInput).toHaveValue('stale-cert-name');
    await user.click(within(scopedDialog).getByRole('button', { name: /^cancel$/i }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /launch secret modal/i }));
    expect(within(screen.getByRole('dialog')).getByLabelText(/secret name/i)).toHaveValue('');
    unmount();

    // Omitting allowedPurposes (e.g. KeysSecretsScreen) preserves all seven purposes.
    render(<CreateSecretHarness defaultPurpose="tokenization" />);
    await user.click(screen.getByRole('button', { name: /launch secret modal/i }));
    const allValues = within(within(screen.getByRole('dialog')).getByLabelText(/^purpose$/i))
      .getAllByRole('option')
      .map((opt) => (opt as HTMLOptionElement).value);
    expect(allValues).toEqual([
      'tokenization',
      'date_shift',
      'fake_seed',
      'connection_credential',
      'backup_cert',
      'webhook_signing',
      'smtp_credential',
      'ssh_tunnel_credential',
      'tls_client_cert',
    ]);
  });

  it('renders a multi-line monospace textarea for backup_cert and preserves PEM newlines', async () => {
    const user = userEvent.setup();
    const capturedBodies: Array<Record<string, unknown>> = [];
    server.use(
      http.post(`${API_BASE}/keys`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        capturedBodies.push(body);
        return HttpResponse.json(
          {
            id: 'sec-cert-pem-1',
            name: String(body.name),
            purpose: String(body.purpose),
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

    render(
      <CreateSecretHarness
        defaultPurpose="connection_credential"
        allowedPurposes={['connection_credential', 'backup_cert']}
      />,
    );
    await user.click(screen.getByRole('button', { name: /launch secret modal/i }));
    const dialog = screen.getByRole('dialog');

    // Default connection_credential uses a password <input>.
    expect(within(dialog).getByLabelText(/secret value/i).tagName).toBe('INPUT');

    // Switching to backup_cert switches to a multi-line <textarea> preserving newlines.
    await user.selectOptions(within(dialog).getByLabelText(/^purpose$/i), 'backup_cert');
    const certArea = within(dialog).getByLabelText(/secret value/i);
    expect(certArea.tagName).toBe('TEXTAREA');

    const multiLinePem =
      '-----BEGIN CERTIFICATE-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A\n-----END CERTIFICATE-----';
    await user.type(within(dialog).getByLabelText(/secret name/i), 'tde-backup-cert');
    await user.click(certArea);
    await user.paste(multiLinePem);
    expect(certArea).toHaveValue(multiLinePem);
    expect((certArea as HTMLTextAreaElement).value.split('\n')).toHaveLength(3);

    await user.click(within(dialog).getByRole('button', { name: /save secret/i }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(capturedBodies).toHaveLength(1);
    expect(capturedBodies[0]?.purpose).toBe('backup_cert');
    expect(capturedBodies[0]?.pqc_encrypted_secret).toBeTruthy();
  });

  it('supports selecting webhook_signing and seals a write-only signing secret', async () => {
    const user = userEvent.setup();
    const capturedBodies: Array<Record<string, unknown>> = [];

    server.use(
      http.get(`${API_BASE}/keys/metadata`, () =>
        HttpResponse.json({ active_kek_id: 'dev-kek-01' }),
      ),
      http.post(`${API_BASE}/keys`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        capturedBodies.push(body);
        return HttpResponse.json(
          {
            id: 'sec-webhook-1',
            name: String(body.name),
            purpose: String(body.purpose),
            kek_id: typeof body.kek_id === 'string' ? body.kek_id : 'dev-kek-01',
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

    render(<CreateSecretHarness defaultPurpose="webhook_signing" />);
    await user.click(screen.getByRole('button', { name: /launch secret modal/i }));

    const dialog = screen.getByRole('dialog');
    const purposeSelect = within(dialog).getByLabelText(/purpose/i);
    expect(purposeSelect).toHaveValue('webhook_signing');
    expect(
      within(purposeSelect).getByRole('option', { name: /webhook signing secret/i }),
    ).toBeInTheDocument();

    // webhook_signing is user-supplied (write-only), not server-generated.
    const secretInput = within(dialog).getByLabelText(/secret value/i);
    expect(secretInput).toHaveAttribute('type', 'password');
    await user.type(within(dialog).getByLabelText(/secret name/i), 'siem-hmac-key');
    await user.type(secretInput, 'whsec_test_hmac_value_12345');
    await user.click(within(dialog).getByRole('button', { name: /save secret/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(capturedBodies).toHaveLength(1);
    expect(capturedBodies[0]?.name).toBe('siem-hmac-key');
    expect(capturedBodies[0]?.purpose).toBe('webhook_signing');
    expect(capturedBodies[0]?.pqc_encrypted_secret).toBeTruthy();
  });

  describe('ssh_tunnel_credential structured editor', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('defaults to Bastion Password masked input when defaultSshCredentialMode is password and omits ADR 0008 jargon', async () => {
      const user = userEvent.setup();
      const sealSpy = vi.spyOn(secretEnvelope, 'sealSecretForUpload');

      server.use(
        http.get(`${API_BASE}/keys/metadata`, () =>
          HttpResponse.json({ active_kek_id: 'dev-kek-01' }),
        ),
        http.post(`${API_BASE}/keys`, async ({ request }) => {
          const body = (await request.json()) as Record<string, unknown>;
          return HttpResponse.json(
            {
              id: 'sec-ssh-pass-1',
              name: String(body.name),
              purpose: String(body.purpose),
              kek_id: 'dev-kek-01',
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

      render(
        <CreateSecretHarness
          defaultPurpose="ssh_tunnel_credential"
          defaultSshCredentialMode="password"
          allowedPurposes={['ssh_tunnel_credential']}
        />,
      );
      await user.click(screen.getByRole('button', { name: /launch secret modal/i }));
      const dialog = screen.getByRole('dialog');

      expect(dialog).not.toHaveTextContent(/ADR 0008/i);
      expect(within(dialog).getByRole('button', { name: /bastion password/i })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      const passwordInput = within(dialog).getByLabelText(/bastion password \(write-only\)/i);
      expect(passwordInput.tagName).toBe('INPUT');
      expect(passwordInput).toHaveAttribute('type', 'password');

      await user.click(within(dialog).getByLabelText(/secret name/i));
      await user.paste('prod-bastion-pass');
      await user.click(passwordInput);
      await user.paste('synthetic-bastion-secret');
      await user.click(within(dialog).getByRole('button', { name: /save secret/i }));

      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });
      expect(sealSpy).toHaveBeenCalledTimes(1);
      expect(sealSpy.mock.calls[0]?.[4]).toBe('synthetic-bastion-secret');
    });

    it('validates PEM markers and serializes JSON payload when a key passphrase is provided', async () => {
      const user = userEvent.setup();
      const sealSpy = vi.spyOn(secretEnvelope, 'sealSecretForUpload');

      server.use(
        http.get(`${API_BASE}/keys/metadata`, () =>
          HttpResponse.json({ active_kek_id: 'dev-kek-01' }),
        ),
        http.post(`${API_BASE}/keys`, async ({ request }) => {
          const body = (await request.json()) as Record<string, unknown>;
          return HttpResponse.json(
            {
              id: 'sec-ssh-key-1',
              name: String(body.name),
              purpose: String(body.purpose),
              kek_id: 'dev-kek-01',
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

      render(<CreateSecretHarness defaultPurpose="ssh_tunnel_credential" />);
      await user.click(screen.getByRole('button', { name: /launch secret modal/i }));
      const dialog = screen.getByRole('dialog');

      await user.click(within(dialog).getByLabelText(/secret name/i));
      await user.paste('prod-bastion-ssh-key');

      const keyArea = within(dialog).getByLabelText(/ssh private key \(write-only\)/i);
      expect(keyArea.tagName).toBe('TEXTAREA');
      await user.click(keyArea);
      await user.paste('not-a-valid-pem-key');
      await user.click(within(dialog).getByRole('button', { name: /save secret/i }));

      expect(within(dialog).getByRole('alert')).toHaveTextContent(
        /valid multi-line pem private key/i,
      );
      expect(sealSpy).not.toHaveBeenCalled();

      const validPem =
        '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmU=\n-----END OPENSSH PRIVATE KEY-----';
      await user.clear(keyArea);
      await user.paste(validPem);
      const passphraseInput = within(dialog).getByLabelText(/key passphrase/i);
      expect(passphraseInput).toHaveAttribute('type', 'password');
      await user.click(passphraseInput);
      await user.paste('synthetic-passphrase-1');
      await user.click(within(dialog).getByRole('button', { name: /save secret/i }));

      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });
      expect(sealSpy).toHaveBeenCalledTimes(1);
      expect(JSON.parse(sealSpy.mock.calls[0]![4])).toEqual({
        private_key: validPem,
        passphrase: 'synthetic-passphrase-1',
      });
    });
  });

  describe('backup_cert and tls_client_cert PEM validation', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('blocks non-PEM text for backup_cert before sealing and focuses Secret Value', async () => {
      const user = userEvent.setup();
      const sealSpy = vi.spyOn(secretEnvelope, 'sealSecretForUpload');
      server.use(
        http.get(`${API_BASE}/keys/metadata`, () =>
          HttpResponse.json({ active_kek_id: 'dev-kek-01' }),
        ),
      );

      render(
        <CreateSecretHarness defaultPurpose="backup_cert" allowedPurposes={['backup_cert']} />,
      );
      await user.click(screen.getByRole('button', { name: /launch secret modal/i }));
      const dialog = screen.getByRole('dialog');

      await user.type(within(dialog).getByLabelText(/secret name/i), 'invalid-tde-cert');
      const certArea = within(dialog).getByLabelText(/secret value/i);
      await user.click(certArea);
      await user.paste('not-a-pem-certificate');
      await user.click(within(dialog).getByRole('button', { name: /save secret/i }));

      expect(within(dialog).getByRole('alert')).toHaveTextContent(
        /valid multi-line pem certificate/i,
      );
      expect(certArea).toHaveAttribute('aria-invalid', 'true');
      expect(certArea).toHaveFocus();
      expect(sealSpy).not.toHaveBeenCalled();
    });

    it('renders dual mTLS fields, blocks partial input with focus movement, splits combined bundles, seals JSON, and clears on close', async () => {
      const user = userEvent.setup();
      const sealSpy = vi.spyOn(secretEnvelope, 'sealSecretForUpload');

      server.use(
        http.get(`${API_BASE}/keys/metadata`, () =>
          HttpResponse.json({ active_kek_id: 'dev-kek-01' }),
        ),
        http.post(`${API_BASE}/keys`, async ({ request }) => {
          const body = (await request.json()) as Record<string, unknown>;
          return HttpResponse.json(
            {
              id: 'sec-mtls-1',
              name: String(body.name),
              purpose: String(body.purpose),
              kek_id: 'dev-kek-01',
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

      render(<CreateSecretHarness defaultPurpose="tls_client_cert" />);
      await user.click(screen.getByRole('button', { name: /launch secret modal/i }));
      const dialog = screen.getByRole('dialog');

      await user.type(within(dialog).getByLabelText(/secret name/i), 'pg-claims-mtls-client');
      const certArea = within(dialog).getByLabelText(/client certificate \(pem\)/i);
      const keyArea = within(dialog).getByLabelText(/client private key \(pem\)/i);

      const validCert =
        '-----BEGIN CERTIFICATE-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A\n-----END CERTIFICATE-----';
      const validKey =
        '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAtestkeymaterial\n-----END RSA PRIVATE KEY-----';

      // Certificate only -> blocked with inline error and focus moves to private key field.
      await user.click(certArea);
      await user.paste(validCert);
      expect(within(dialog).getByText(/certificate block detected/i)).toBeInTheDocument();
      await user.click(within(dialog).getByRole('button', { name: /save secret/i }));

      expect(within(dialog).getByRole('alert')).toHaveTextContent(
        /enter a pem private key.*alongside the client certificate/i,
      );
      expect(keyArea).toHaveAttribute('aria-invalid', 'true');
      expect(keyArea).toHaveFocus();
      expect(sealSpy).not.toHaveBeenCalled();

      // Private key only -> blocked with inline error and focus moves to certificate field.
      await user.clear(certArea);
      await user.click(keyArea);
      await user.paste(validKey);
      expect(within(dialog).getByText(/private key block detected/i)).toBeInTheDocument();
      await user.click(within(dialog).getByRole('button', { name: /save secret/i }));

      expect(within(dialog).getByRole('alert')).toHaveTextContent(
        /enter a pem client certificate.*alongside the private key/i,
      );
      expect(certArea).toHaveAttribute('aria-invalid', 'true');
      expect(certArea).toHaveFocus();
      expect(sealSpy).not.toHaveBeenCalled();

      // Closing clears both mTLS fields on reopen.
      await user.click(within(dialog).getByRole('button', { name: /^cancel$/i }));
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: /launch secret modal/i }));
      const reopened = screen.getByRole('dialog');
      const certArea2 = within(reopened).getByLabelText(/client certificate \(pem\)/i);
      const keyArea2 = within(reopened).getByLabelText(/client private key \(pem\)/i);
      expect(certArea2).toHaveValue('');
      expect(keyArea2).toHaveValue('');

      // Pasting a combined bundle into Client Certificate splits cleanly into both fields.
      await user.type(within(reopened).getByLabelText(/secret name/i), 'pg-claims-mtls-client');
      await user.click(certArea2);
      await user.paste(`${validCert}\n${validKey}`);
      expect(certArea2).toHaveValue(validCert);
      expect(keyArea2).toHaveValue(validKey);
      expect(
        within(reopened)
          .getAllByRole('status')
          .some((el) => /combined pem bundle/i.test(el.textContent ?? '')),
      ).toBe(true);

      await user.click(within(reopened).getByRole('button', { name: /save secret/i }));
      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });

      expect(sealSpy).toHaveBeenCalledTimes(1);
      expect(JSON.parse(sealSpy.mock.calls[0]![4])).toEqual({
        client_certificate: validCert,
        client_key: validKey,
      });
    });
  });

  describe('structured connection_credential subforms', () => {
    it('pre-selects AWS / S3 Access Keys, focuses missing Secret Access Key on validation error, and seals structured JSON', async () => {
      const user = userEvent.setup();
      const sealSpy = vi.spyOn(secretEnvelope, 'sealSecretForUpload');

      server.use(
        http.get(`${API_BASE}/keys/metadata`, () =>
          HttpResponse.json({ active_kek_id: 'dev-kek-01' }),
        ),
        http.post(`${API_BASE}/keys`, async ({ request }) => {
          const body = (await request.json()) as Record<string, unknown>;
          return HttpResponse.json(
            {
              id: 'sec-aws-1',
              name: String(body.name),
              purpose: String(body.purpose),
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

      render(
        <CreateSecretHarness
          defaultPurpose="connection_credential"
          defaultConnectionCredentialFormat="aws_s3"
        />,
      );
      await user.click(screen.getByRole('button', { name: /launch secret modal/i }));
      const dialog = screen.getByRole('dialog');

      expect(
        within(dialog).getByRole('button', { name: /aws \/ s3 access keys/i }),
      ).toHaveAttribute('aria-pressed', 'true');

      await user.click(within(dialog).getByLabelText(/secret name/i));
      await user.paste('s3-clinical-backups-cred');

      const accessKeyInput = within(dialog).getByLabelText(/access key id/i);
      const secretKeyInput = within(dialog).getByLabelText(/secret access key \(write-only\)/i);
      expect(secretKeyInput).toHaveAttribute('type', 'password');

      await user.click(accessKeyInput);
      await user.paste('AKIAIOSFODNN7EXAMPLE');

      // Submitting without Secret Access Key blocks sealing and focuses Secret Access Key.
      await user.click(within(dialog).getByRole('button', { name: /save secret/i }));
      expect(within(dialog).getByRole('alert')).toHaveTextContent(
        /enter an aws secret access key/i,
      );
      expect(secretKeyInput).toHaveAttribute('aria-invalid', 'true');
      expect(secretKeyInput).toHaveFocus();
      expect(sealSpy).not.toHaveBeenCalled();

      await user.paste('wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY');
      await user.click(within(dialog).getByLabelText(/session token \(optional\)/i));
      await user.paste('sts-synthetic-token');
      await user.click(within(dialog).getByLabelText(/region \(optional\)/i));
      await user.paste('us-west-2');

      await user.click(within(dialog).getByRole('button', { name: /save secret/i }));
      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });

      expect(sealSpy).toHaveBeenCalledTimes(1);
      expect(JSON.parse(sealSpy.mock.calls[0]![4])).toEqual({
        access_key_id: 'AKIAIOSFODNN7EXAMPLE',
        secret_access_key: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
        session_token: 'sts-synthetic-token',
        region: 'us-west-2',
      });
    });

    it('pre-selects Azure Blob SAS / Token and trims leading ? before sealing', async () => {
      const user = userEvent.setup();
      const sealSpy = vi.spyOn(secretEnvelope, 'sealSecretForUpload');

      server.use(
        http.post(`${API_BASE}/keys`, async ({ request }) => {
          const body = (await request.json()) as Record<string, unknown>;
          return HttpResponse.json(
            {
              id: 'sec-az-1',
              name: String(body.name),
              purpose: String(body.purpose),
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

      render(
        <CreateSecretHarness
          defaultPurpose="connection_credential"
          defaultConnectionCredentialFormat="azure_blob"
        />,
      );
      await user.click(screen.getByRole('button', { name: /launch secret modal/i }));
      const dialog = screen.getByRole('dialog');

      expect(
        within(dialog).getByRole('button', { name: /azure blob sas \/ token/i }),
      ).toHaveAttribute('aria-pressed', 'true');
      expect(within(dialog).getByRole('button', { name: /^sas token$/i })).toHaveAttribute(
        'aria-pressed',
        'true',
      );

      await user.click(within(dialog).getByLabelText(/secret name/i));
      await user.paste('az-clinical-sas-cred');
      const sasInput = within(dialog).getByLabelText(/sas token \(write-only\)/i);
      expect(sasInput).toHaveAttribute('type', 'password');
      await user.click(sasInput);
      await user.paste('?sv=2022-11-02&ss=b&srt=co&sp=rl&sig=synthetic');

      await user.click(within(dialog).getByRole('button', { name: /save secret/i }));
      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });

      expect(sealSpy).toHaveBeenCalledTimes(1);
      expect(JSON.parse(sealSpy.mock.calls[0]![4])).toEqual({
        sas_token: 'sv=2022-11-02&ss=b&srt=co&sp=rl&sig=synthetic',
      });
    });

    it('pre-selects Database Credentials and seals username and password JSON', async () => {
      const user = userEvent.setup();
      const sealSpy = vi.spyOn(secretEnvelope, 'sealSecretForUpload');

      server.use(
        http.post(`${API_BASE}/keys`, async ({ request }) => {
          const body = (await request.json()) as Record<string, unknown>;
          return HttpResponse.json(
            {
              id: 'sec-db-1',
              name: String(body.name),
              purpose: String(body.purpose),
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

      render(
        <CreateSecretHarness
          defaultPurpose="connection_credential"
          defaultConnectionCredentialFormat="database"
        />,
      );
      await user.click(screen.getByRole('button', { name: /launch secret modal/i }));
      const dialog = screen.getByRole('dialog');

      expect(within(dialog).getByRole('button', { name: /database credentials/i })).toHaveAttribute(
        'aria-pressed',
        'true',
      );

      await user.click(within(dialog).getByLabelText(/secret name/i));
      await user.paste('pg-claims-reader-cred');
      await user.click(within(dialog).getByLabelText(/username \(optional\)/i));
      await user.paste('claims_reader');
      const passInput = within(dialog).getByLabelText(/password \(write-only\)/i);
      expect(passInput).toHaveAttribute('type', 'password');
      await user.click(passInput);
      await user.paste('synthetic-pg-password');

      await user.click(within(dialog).getByRole('button', { name: /save secret/i }));
      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });

      expect(sealSpy).toHaveBeenCalledTimes(1);
      expect(JSON.parse(sealSpy.mock.calls[0]![4])).toEqual({
        username: 'claims_reader',
        password: 'synthetic-pg-password',
      });
    });

    it('tailors database username placeholder and hint by connectorKind and preserves omitted username serialization', async () => {
      const user = userEvent.setup();
      const sealSpy = vi.spyOn(secretEnvelope, 'sealSecretForUpload');

      server.use(
        http.post(`${API_BASE}/keys`, async ({ request }) => {
          const body = (await request.json()) as Record<string, unknown>;
          return HttpResponse.json(
            {
              id: 'sec-ch-1',
              name: String(body.name),
              purpose: String(body.purpose),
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

      // 1. ClickHouse connectorKind -> unbak_writer + ClickHouse default hint, omits username when blank
      const { unmount } = render(
        <CreateSecretHarness
          defaultPurpose="connection_credential"
          defaultConnectionCredentialFormat="database"
          connectorKind="clickhouse"
        />,
      );
      await user.click(screen.getByRole('button', { name: /launch secret modal/i }));
      let dialog = screen.getByRole('dialog');
      let usernameInput = within(dialog).getByLabelText(/username \(optional\)/i);
      expect(usernameInput).toHaveAttribute('placeholder', 'e.g. unbak_writer');
      expect(usernameInput).toHaveValue('');
      expect(
        within(dialog).getByText('Leave blank to use the ClickHouse default user.'),
      ).toBeInTheDocument();
      expect(dialog.textContent).not.toMatch(/postgres|unbak_reader/i);

      await user.click(within(dialog).getByLabelText(/secret name/i));
      await user.paste('ch-sink-default-cred');
      await user.click(within(dialog).getByLabelText(/password \(write-only\)/i));
      await user.paste('synthetic-ch-password');
      await user.click(within(dialog).getByRole('button', { name: /save secret/i }));
      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });
      expect(sealSpy).toHaveBeenCalledTimes(1);
      expect(JSON.parse(sealSpy.mock.calls[0]![4])).toEqual({
        password: 'synthetic-ch-password',
      });
      unmount();

      // 2. PostgreSQL connectorKind -> unbak_ro + postgres default hint
      const { unmount: unmountPg } = render(
        <CreateSecretHarness
          defaultPurpose="connection_credential"
          defaultConnectionCredentialFormat="database"
          connectorKind="postgres"
        />,
      );
      await user.click(screen.getByRole('button', { name: /launch secret modal/i }));
      dialog = screen.getByRole('dialog');
      usernameInput = within(dialog).getByLabelText(/username \(optional\)/i);
      expect(usernameInput).toHaveAttribute('placeholder', 'e.g. unbak_ro');
      expect(within(dialog).getByText('Leave blank to default to postgres.')).toBeInTheDocument();
      unmountPg();

      // 3. Omitted connectorKind (standalone) -> neutral guidance
      render(
        <CreateSecretHarness
          defaultPurpose="connection_credential"
          defaultConnectionCredentialFormat="database"
        />,
      );
      await user.click(screen.getByRole('button', { name: /launch secret modal/i }));
      dialog = screen.getByRole('dialog');
      usernameInput = within(dialog).getByLabelText(/username \(optional\)/i);
      expect(usernameInput).toHaveAttribute('placeholder', 'e.g. unbak_writer or unbak_ro');
      expect(
        within(dialog).getByText(
          'Leave blank to use the engine default (postgres for PostgreSQL, default for ClickHouse).',
        ),
      ).toBeInTheDocument();
    });
  });

  describe('KEK metadata loading, error recovery, and manual entry', () => {
    it('shows explicit loading state while /keys/metadata is pending', async () => {
      const user = userEvent.setup();
      let resolveMetadata!: () => void;
      const pendingMetadata = new Promise<void>((resolve) => {
        resolveMetadata = resolve;
      });
      server.use(
        http.get(`${API_BASE}/keys/metadata`, async () => {
          await pendingMetadata;
          return HttpResponse.json({ active_kek_id: 'dev-kek-02' });
        }),
      );

      render(<CreateSecretHarness defaultPurpose="tokenization" />);
      await user.click(screen.getByRole('button', { name: /launch secret modal/i }));

      const dialog = screen.getByRole('dialog');
      expect(within(dialog).getByRole('status')).toHaveTextContent(/loading server active kek/i);

      resolveMetadata();
      await waitFor(() => {
        expect(within(dialog).getByLabelText(/kek id/i)).toHaveValue('dev-kek-02');
      });
      expect(
        within(dialog).getByText(/server active kek:.*leave blank to use the active kek/i),
      ).toBeInTheDocument();
    });

    it('renders role="alert" with Retry on /keys/metadata error, recovers on Retry, and preserves manual KEK ID entry', async () => {
      const user = userEvent.setup();
      let metadataAttempts = 0;
      const capturedBodies: Array<Record<string, unknown>> = [];

      server.use(
        http.get(`${API_BASE}/keys/metadata`, () => {
          metadataAttempts += 1;
          if (metadataAttempts === 1) {
            return HttpResponse.json(
              { error: { code: 'internal_error', message: 'KMS backend unavailable' } },
              { status: 503 },
            );
          }
          return HttpResponse.json({ active_kek_id: 'dev-kek-recovered' });
        }),
        http.post(`${API_BASE}/keys`, async ({ request }) => {
          const body = (await request.json()) as Record<string, unknown>;
          capturedBodies.push(body);
          return HttpResponse.json(
            {
              id: 'sec-manual-kek',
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

      render(<CreateSecretHarness defaultPurpose="tokenization" />);
      await user.click(screen.getByRole('button', { name: /launch secret modal/i }));

      const dialog = screen.getByRole('dialog');
      const alert = await within(dialog).findByRole('alert');
      expect(alert).toHaveTextContent(/could not load server active kek metadata/i);
      expect(alert).toHaveTextContent(/kms backend unavailable/i);

      // Manual KEK ID entry remains enabled even while metadata failed to load.
      const kekInput = within(dialog).getByLabelText(/kek id/i);
      expect(kekInput).toBeEnabled();
      await user.type(kekInput, 'manual-kek-override');
      expect(kekInput).toHaveValue('manual-kek-override');

      // Clicking Retry re-fetches /keys/metadata, clears the alert without overwriting manual input,
      // and keeps focus inside the open modal rather than dropping to document.body.
      const retryBtn = within(alert).getByRole('button', { name: /retry/i });
      retryBtn.focus();
      await user.keyboard('{Enter}');
      await waitFor(() => {
        expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument();
      });
      expect(document.activeElement).not.toBe(document.body);
      expect(dialog.contains(document.activeElement)).toBe(true);
      expect(metadataAttempts).toBe(2);
      expect(within(dialog).getByText(/dev-kek-recovered/i)).toBeInTheDocument();
      expect(kekInput).toHaveValue('manual-kek-override');

      // Submitting with the manual KEK ID succeeds.
      await user.type(within(dialog).getByLabelText(/secret name/i), 'manual-kek-secret');
      await user.click(within(dialog).getByRole('button', { name: /generate key/i }));
      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });
      expect(capturedBodies).toHaveLength(1);
      expect(capturedBodies[0]?.kek_id).toBe('manual-kek-override');
    });
  });

  describe('pending submit guards', () => {
    it('ignores rapid duplicate submits while PQC sealing and POST /keys are pending', async () => {
      const user = userEvent.setup();
      const { generateMlKem768Keypair } = await import('../lib/pqcMock');
      const kp = await generateMlKem768Keypair();
      let challengeRequests = 0;
      let createRequests = 0;
      let resolveChallenge!: () => void;
      const challengeGate = new Promise<void>((resolve) => {
        resolveChallenge = resolve;
      });
      let resolveCreate!: () => void;
      const createGate = new Promise<void>((resolve) => {
        resolveCreate = resolve;
      });

      server.use(
        http.get(`${API_BASE}/keys/metadata`, () =>
          HttpResponse.json({ active_kek_id: 'dev-kek-01' }),
        ),
        http.get(`${API_BASE}/crypto/pqc-keys`, () =>
          HttpResponse.json({
            credential_kem: {
              active: true,
              algorithm: 'ML-KEM-768',
              created_at: '2026-12-21T00:00:00Z',
              fingerprint_sha256: kp.fingerprintSha256,
              key_id: 'kem-guard-1',
              public_key_b64: kp.publicKeyB64,
              purpose: 'credential_kem',
              rotated_at: null,
              standard: 'NIST FIPS 203',
            },
            audit_signing: {
              active: true,
              algorithm: 'ML-DSA-65',
              created_at: '2026-12-21T00:00:00Z',
              fingerprint_sha256:
                'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
              key_id: 'dsa-audit-v1',
              public_key_b64: 'BBBB',
              purpose: 'audit_signing',
              rotated_at: null,
              standard: 'NIST FIPS 204',
            },
            token_signing: {
              active: true,
              algorithm: 'ML-DSA-65',
              created_at: '2026-12-21T00:00:00Z',
              fingerprint_sha256:
                'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
              key_id: 'dsa-token-v1',
              public_key_b64: 'CCCC',
              purpose: 'token_signing',
              rotated_at: null,
              standard: 'NIST FIPS 204',
            },
            retired_signing_keys: [],
          }),
        ),
        http.post(`${API_BASE}/crypto/pqc-challenge`, async () => {
          challengeRequests += 1;
          await challengeGate;
          return HttpResponse.json({
            challenge: 'chal-create-guard-1',
            key_id: 'kem-guard-1',
            expires_at: '2026-12-21T00:05:00Z',
          });
        }),
        http.post(`${API_BASE}/keys`, async ({ request }) => {
          createRequests += 1;
          const body = (await request.json()) as Record<string, unknown>;
          await createGate;
          return HttpResponse.json(
            {
              id: 'sec-create-guard-1',
              name: String(body.name),
              purpose: String(body.purpose),
              kek_id: 'dev-kek-01',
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

      render(<CreateSecretHarness defaultPurpose="webhook_signing" />);
      await user.click(screen.getByRole('button', { name: /launch secret modal/i }));

      const dialog = screen.getByRole('dialog');
      const form = within(dialog).getByRole('form', {
        name: /create envelope-encrypted key or secret/i,
      });
      await user.click(within(dialog).getByLabelText(/secret name/i));
      await user.paste('dup-guard-webhook');
      await user.click(within(dialog).getByLabelText(/secret value/i));
      await user.paste('webhook-signing-secret-value');

      // Synchronous duplicate submits before React re-renders.
      fireEvent.submit(form);
      fireEvent.submit(form);
      await waitFor(() => {
        expect(challengeRequests).toBe(1);
      });

      // Another click while PQC challenge is still pending must be ignored.
      await user.click(within(dialog).getByRole('button', { name: /encrypting/i }));
      expect(challengeRequests).toBe(1);
      expect(createRequests).toBe(0);

      // Release sealing and wait for POST /keys to start, then trigger duplicate submits again.
      resolveChallenge();
      await waitFor(() => {
        expect(createRequests).toBe(1);
      });
      fireEvent.submit(form);
      await user.click(within(dialog).getByRole('button', { name: /encrypting/i }));
      expect(challengeRequests).toBe(1);
      expect(createRequests).toBe(1);

      resolveCreate();
      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });
      expect(challengeRequests).toBe(1);
      expect(createRequests).toBe(1);
    });

    it('releases the submit lock after validation, PQC challenge, and POST /keys errors so retry succeeds', async () => {
      const user = userEvent.setup();
      const { generateMlKem768Keypair } = await import('../lib/pqcMock');
      const kp = await generateMlKem768Keypair();
      let challengeRequests = 0;
      let createRequests = 0;

      server.use(
        http.get(`${API_BASE}/keys/metadata`, () =>
          HttpResponse.json({ active_kek_id: 'dev-kek-01' }),
        ),
        http.get(`${API_BASE}/crypto/pqc-keys`, () =>
          HttpResponse.json({
            credential_kem: {
              active: true,
              algorithm: 'ML-KEM-768',
              created_at: '2026-12-21T00:00:00Z',
              fingerprint_sha256: kp.fingerprintSha256,
              key_id: 'kem-retry-1',
              public_key_b64: kp.publicKeyB64,
              purpose: 'credential_kem',
              rotated_at: null,
              standard: 'NIST FIPS 203',
            },
            audit_signing: {
              active: true,
              algorithm: 'ML-DSA-65',
              created_at: '2026-12-21T00:00:00Z',
              fingerprint_sha256:
                'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
              key_id: 'dsa-audit-v1',
              public_key_b64: 'BBBB',
              purpose: 'audit_signing',
              rotated_at: null,
              standard: 'NIST FIPS 204',
            },
            token_signing: {
              active: true,
              algorithm: 'ML-DSA-65',
              created_at: '2026-12-21T00:00:00Z',
              fingerprint_sha256:
                'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
              key_id: 'dsa-token-v1',
              public_key_b64: 'CCCC',
              purpose: 'token_signing',
              rotated_at: null,
              standard: 'NIST FIPS 204',
            },
            retired_signing_keys: [],
          }),
        ),
        http.post(`${API_BASE}/crypto/pqc-challenge`, () => {
          challengeRequests += 1;
          if (challengeRequests === 1) {
            return HttpResponse.json(
              { error: { code: 'service_unavailable', message: 'Challenge service busy' } },
              { status: 503 },
            );
          }
          return HttpResponse.json({
            challenge: `chal-retry-${challengeRequests}`,
            key_id: 'kem-retry-1',
            expires_at: '2026-12-21T00:05:00Z',
          });
        }),
        http.post(`${API_BASE}/keys`, async ({ request }) => {
          createRequests += 1;
          const body = (await request.json()) as Record<string, unknown>;
          if (createRequests === 1) {
            return HttpResponse.json(
              { error: { code: 'internal_error', message: 'Temporary key store failure' } },
              { status: 500 },
            );
          }
          return HttpResponse.json(
            {
              id: 'sec-retry-ok',
              name: String(body.name),
              purpose: String(body.purpose),
              kek_id: 'dev-kek-01',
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

      render(<CreateSecretHarness defaultPurpose="webhook_signing" />);
      await user.click(screen.getByRole('button', { name: /launch secret modal/i }));

      const dialog = screen.getByRole('dialog');
      const saveBtn = within(dialog).getByRole('button', { name: /save secret/i });

      // 1. Validation failure must not lock resubmission.
      await user.click(saveBtn);
      expect(within(dialog).getByText(/secret name is required/i)).toBeInTheDocument();
      expect(challengeRequests).toBe(0);

      await user.click(within(dialog).getByLabelText(/secret name/i));
      await user.paste('retry-webhook-secret');
      await user.click(within(dialog).getByLabelText(/secret value/i));
      await user.paste('retry-secret-payload');

      // 2. PQC challenge failure must release the lock.
      await user.click(saveBtn);
      expect(await within(dialog).findByRole('alert')).toHaveTextContent(/challenge service busy/i);
      expect(challengeRequests).toBe(1);
      expect(createRequests).toBe(0);

      // 3. POST /keys failure must release the lock.
      await user.click(within(dialog).getByRole('button', { name: /save secret/i }));
      expect(await within(dialog).findByRole('alert')).toHaveTextContent(
        /temporary key store failure/i,
      );
      expect(challengeRequests).toBe(2);
      expect(createRequests).toBe(1);

      // 4. Subsequent retry succeeds and closes the dialog.
      await user.click(within(dialog).getByRole('button', { name: /save secret/i }));
      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });
      expect(challengeRequests).toBe(3);
      expect(createRequests).toBe(2);
    });
  });

  describe('external secret store references', () => {
    it('validates and saves an AWS Secrets Manager reference without sealing plaintext', async () => {
      const user = userEvent.setup();
      const capturedCreateBodies: Array<Record<string, unknown>> = [];
      const capturedValidateBodies: Array<Record<string, unknown>> = [];

      server.use(
        http.get(`${API_BASE}/keys/metadata`, () =>
          HttpResponse.json({
            active_kek_id: 'dev-kek-01',
            external_backends: [
              {
                backend: 'aws_secrets_manager',
                configured: true,
                detail: 'AWS Secrets Manager (region: us-east-1)',
              },
            ],
          }),
        ),
        http.post(`${API_BASE}/keys/validate-external-ref`, async ({ request }) => {
          const body = (await request.json()) as Record<string, unknown>;
          capturedValidateBodies.push(body);
          return HttpResponse.json({
            valid: true,
            syntax_valid: true,
            reachable: true,
            message: 'Reference verified and reachable.',
            hint: null,
          });
        }),
        http.post(`${API_BASE}/keys`, async ({ request }) => {
          const body = (await request.json()) as Record<string, unknown>;
          capturedCreateBodies.push(body);
          return HttpResponse.json(
            {
              id: 'sec-ext-aws-1',
              name: String(body.name),
              purpose: String(body.purpose),
              kek_id: 'external:aws_secrets_manager',
              algorithm: 'external-ref',
              storage_backend: body.storage_backend,
              external_ref: body.external_ref,
              version: 1,
              created_by: 'u-admin',
              created_at: new Date().toISOString(),
              rotated_at: null,
              used_by: [],
            },
            { status: 201 },
          );
        }),
      );

      render(<CreateSecretHarness defaultPurpose="connection_credential" />);
      await user.click(screen.getByRole('button', { name: /launch secret modal/i }));
      const dialog = screen.getByRole('dialog');

      // Switch to External Secret Store.
      await user.click(within(dialog).getByRole('button', { name: /external secret store/i }));
      expect(
        within(dialog).getByRole('button', { name: /external secret store/i }),
      ).toHaveAttribute('aria-pressed', 'true');

      const arn = 'arn:aws:secretsmanager:us-east-1:123456789012:secret:unbak/prod/postgres-AbCdEf';
      await user.click(within(dialog).getByLabelText(/secret name/i));
      await user.paste('prod-pg-aws-ref');
      await user.click(within(dialog).getByLabelText(/external secret reference/i));
      await user.paste(arn);

      // Test Reference verifies against POST /api/keys/validate-external-ref.
      await user.click(within(dialog).getByRole('button', { name: /test reference/i }));
      expect(
        await within(dialog).findByText(/reference verified and reachable/i),
      ).toBeInTheDocument();
      expect(capturedValidateBodies).toHaveLength(1);
      expect(capturedValidateBodies[0]).toEqual({
        storage_backend: 'aws_secrets_manager',
        external_ref: arn,
      });

      // Submit saves pointer without PQC sealing.
      await user.click(within(dialog).getByRole('button', { name: /save secret reference/i }));
      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });
      expect(capturedCreateBodies).toHaveLength(1);
      expect(capturedCreateBodies[0]).toMatchObject({
        name: 'prod-pg-aws-ref',
        purpose: 'connection_credential',
        storage_backend: 'aws_secrets_manager',
        external_ref: arn,
      });
      expect(capturedCreateBodies[0]?.pqc_encrypted_secret).toBeNull();
    });

    it('does not offer External Secret Store for tokenization purpose', async () => {
      const user = userEvent.setup();
      render(<CreateSecretHarness defaultPurpose="tokenization" />);
      await user.click(screen.getByRole('button', { name: /launch secret modal/i }));
      const dialog = screen.getByRole('dialog');

      expect(
        within(dialog).queryByRole('button', { name: /external secret store/i }),
      ).not.toBeInTheDocument();
    });

    it('preserves focus on Test Reference while pending, pre-mounts role="status", and links provider hint via aria-describedby', async () => {
      const user = userEvent.setup();
      const deferred: { resolve: ((value: Response) => void) | null } = { resolve: null };
      let validateRequests = 0;

      server.use(
        http.get(`${API_BASE}/keys/metadata`, () =>
          HttpResponse.json({
            active_kek_id: 'dev-kek-01',
            external_backends: [
              {
                backend: 'aws_secrets_manager',
                label: 'AWS Secrets Manager',
                configured: true,
                detail: 'AWS Secrets Manager (region: us-east-1)',
              },
            ],
          }),
        ),
        http.post(`${API_BASE}/keys/validate-external-ref`, () => {
          validateRequests += 1;
          return new Promise<Response>((resolve) => {
            deferred.resolve = resolve;
          });
        }),
      );

      render(<CreateSecretHarness defaultPurpose="connection_credential" />);
      await user.click(screen.getByRole('button', { name: /launch secret modal/i }));
      const dialog = screen.getByRole('dialog');

      // Switch to External Secret Store.
      await user.click(within(dialog).getByRole('button', { name: /external secret store/i }));

      // 1. Provider select is programmatically described by its configured-backends summary.
      const providerSelect = within(dialog).getByLabelText(/secret manager provider/i);
      expect(providerSelect).toHaveAttribute('id', 'secret-external-provider');
      expect(providerSelect).toHaveAttribute('aria-describedby', 'secret-external-provider-hint');
      await waitFor(() => {
        const hintEl = dialog.querySelector('#secret-external-provider-hint');
        expect(hintEl).not.toBeNull();
        expect(hintEl).toHaveTextContent(/configured backends:.*aws secrets manager/i);
      });

      // 2. Persistent role="status" live region is mounted before testing.
      const statusRegion = within(dialog).getByRole('status');
      expect(statusRegion).toHaveAttribute('aria-live', 'polite');
      expect(statusRegion).toHaveAttribute('aria-atomic', 'true');
      expect(statusRegion).toHaveTextContent('');
      expect(
        within(dialog).queryByTestId('external-ref-validation-banner'),
      ).not.toBeInTheDocument();

      // Fill reference and activate Test Reference.
      const arn = 'arn:aws:secretsmanager:us-east-1:123456789012:secret:unbak/prod/postgres-AbCdEf';
      await user.click(within(dialog).getByLabelText(/external secret reference/i));
      await user.paste(arn);

      const testButton = within(dialog).getByRole('button', { name: /test reference/i });
      await user.click(testButton);

      // 3. While pending, Test Reference stays focused with soft-disabled ARIA state and blocks duplicate clicks.
      await waitFor(() => {
        expect(testButton).toHaveAttribute('aria-busy', 'true');
      });
      expect(testButton).toHaveAttribute('aria-disabled', 'true');
      expect(testButton).not.toBeDisabled();
      expect(testButton).toHaveTextContent(/testing…/i);
      expect(testButton).toHaveFocus();

      await user.click(testButton);
      expect(validateRequests).toBe(1);

      // Resolve with a warning result that includes both message and hint.
      deferred.resolve?.(
        HttpResponse.json({
          valid: false,
          syntax_valid: true,
          reachable: false,
          message: 'Backend could not reach the secret.',
          hint: 'Verify IAM permissions for secretsmanager:GetSecretValue.',
        }),
      );

      await waitFor(() => {
        expect(within(dialog).getByTestId('external-ref-validation-banner')).toBeInTheDocument();
      });

      // Same persistent role="status" node now announces the combined message and hint.
      expect(within(dialog).getByRole('status')).toBe(statusRegion);
      expect(statusRegion).toHaveTextContent(
        'Backend could not reach the secret. Verify IAM permissions for secretsmanager:GetSecretValue.',
      );
      expect(testButton).not.toHaveAttribute('aria-busy');
      expect(testButton).not.toHaveAttribute('aria-disabled');
      expect(testButton).toHaveFocus();
    });

    it('shows a loading status message while /keys/metadata is pending and never shows the unconfigured message prematurely', async () => {
      const user = userEvent.setup();
      const deferred: { resolve: ((value: Response) => void) | null } = { resolve: null };

      server.use(
        http.get(`${API_BASE}/keys/metadata`, () => {
          return new Promise<Response>((resolve) => {
            deferred.resolve = resolve;
          });
        }),
      );

      render(<CreateSecretHarness defaultPurpose="connection_credential" />);
      await user.click(screen.getByRole('button', { name: /launch secret modal/i }));
      const dialog = screen.getByRole('dialog');

      await user.click(within(dialog).getByRole('button', { name: /external secret store/i }));

      const hintEl = dialog.querySelector('#secret-external-provider-hint');
      expect(hintEl).toHaveTextContent(/loading configured external secret store backends/i);
      expect(dialog).not.toHaveTextContent(
        /no external secret store backends are currently configured on this server/i,
      );

      // While loading, provider options must not be annotated as "(not configured)".
      const providerSelect = within(dialog).getByLabelText(/secret manager provider/i);
      const loadingOptionLabels = within(providerSelect)
        .getAllByRole('option')
        .map((opt) => opt.textContent);
      expect(loadingOptionLabels.every((label) => !label?.includes('(not configured)'))).toBe(true);

      // Resolve with zero configured backends -> transitions to explicit unconfigured copy.
      deferred.resolve?.(
        HttpResponse.json({
          active_kek_id: 'dev-kek-01',
          external_backends: [],
        }),
      );

      await waitFor(() => {
        expect(dialog.querySelector('#secret-external-provider-hint')).toHaveTextContent(
          /no external secret store backends are currently configured on this server/i,
        );
      });
      const loadedOptionLabels = within(providerSelect)
        .getAllByRole('option')
        .map((opt) => opt.textContent);
      expect(loadedOptionLabels.every((label) => label?.includes('(not configured)'))).toBe(true);
    });

    it('shows an error alert with Retry when /keys/metadata fails, recovers on Retry, and never blocks manual saving', async () => {
      const user = userEvent.setup();
      let metadataAttempts = 0;
      const capturedCreateBodies: Array<Record<string, unknown>> = [];

      server.use(
        http.get(`${API_BASE}/keys/metadata`, () => {
          metadataAttempts += 1;
          if (metadataAttempts === 1) {
            return HttpResponse.json(
              { error: { code: 'service_unavailable', message: 'Metadata API unavailable' } },
              { status: 503 },
            );
          }
          return HttpResponse.json({
            active_kek_id: 'dev-kek-01',
            external_backends: [
              {
                backend: 'hashicorp_vault',
                label: 'HashiCorp Vault',
                configured: true,
                healthy: true,
                message: 'Configured',
              },
            ],
          });
        }),
        http.post(`${API_BASE}/keys`, async ({ request }) => {
          const body = (await request.json()) as Record<string, unknown>;
          capturedCreateBodies.push(body);
          return HttpResponse.json(
            {
              id: 'sec-ext-fallback-1',
              name: String(body.name),
              purpose: String(body.purpose),
              kek_id: `external:${String(body.storage_backend)}`,
              algorithm: 'external-ref',
              storage_backend: body.storage_backend,
              external_ref: body.external_ref,
              version: 1,
              created_by: 'u-admin',
              created_at: new Date().toISOString(),
              rotated_at: null,
              used_by: [],
            },
            { status: 201 },
          );
        }),
      );

      render(<CreateSecretHarness defaultPurpose="connection_credential" />);
      await user.click(screen.getByRole('button', { name: /launch secret modal/i }));
      const dialog = screen.getByRole('dialog');

      await user.click(within(dialog).getByRole('button', { name: /external secret store/i }));

      const alert = await within(dialog).findByRole('alert');
      expect(alert).toHaveTextContent(/could not load external secret store metadata/i);
      expect(alert).toHaveTextContent(/metadata api unavailable/i);
      expect(dialog).not.toHaveTextContent(
        /no external secret store backends are currently configured on this server/i,
      );

      // Accessible description ID sits on the message <p> so "Retry" is not appended to <Select>.
      const errorHintEl = dialog.querySelector('#secret-external-provider-hint');
      expect(errorHintEl?.tagName).toBe('P');
      expect(errorHintEl).toHaveTextContent(/could not load external secret store metadata/i);
      expect(errorHintEl).not.toHaveTextContent(/\bretry\b$/i);

      // Save button and provider select remain enabled while metadata failed to load.
      const providerSelect = within(dialog).getByLabelText(/secret manager provider/i);
      expect(providerSelect).toBeEnabled();
      expect(within(dialog).getByRole('button', { name: /save secret reference/i })).toBeEnabled();

      // Clicking Retry reloads metadata, clears the alert, keeps focus inside the modal,
      // and pre-selects the configured HashiCorp Vault backend.
      const retryBtn = within(alert).getByRole('button', { name: /retry/i });
      retryBtn.focus();
      await user.keyboard('{Enter}');

      await waitFor(() => {
        expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument();
      });
      expect(metadataAttempts).toBe(2);
      expect(document.activeElement).not.toBe(document.body);
      expect(dialog.contains(document.activeElement)).toBe(true);
      expect(dialog.querySelector('#secret-external-provider-hint')).toHaveTextContent(
        /configured backends:.*hashicorp vault/i,
      );
      expect(providerSelect).toHaveValue('hashicorp_vault');

      // Saving with the recovered default succeeds.
      await user.click(within(dialog).getByLabelText(/secret name/i));
      await user.paste('vault-db-cred');
      await user.click(within(dialog).getByLabelText(/external secret reference/i));
      await user.paste('secret/data/unbak/prod-db#password');
      await user.click(within(dialog).getByRole('button', { name: /save secret reference/i }));

      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });
      expect(capturedCreateBodies).toHaveLength(1);
      expect(capturedCreateBodies[0]).toMatchObject({
        storage_backend: 'hashicorp_vault',
        external_ref: 'secret/data/unbak/prod-db#password',
      });
    });

    it('allows saving an external reference even while /keys/metadata is in an error state', async () => {
      const user = userEvent.setup();
      const capturedCreateBodies: Array<Record<string, unknown>> = [];

      server.use(
        http.get(`${API_BASE}/keys/metadata`, () =>
          HttpResponse.json(
            { error: { code: 'service_unavailable', message: 'KMS metadata timeout' } },
            { status: 503 },
          ),
        ),
        http.post(`${API_BASE}/keys`, async ({ request }) => {
          const body = (await request.json()) as Record<string, unknown>;
          capturedCreateBodies.push(body);
          return HttpResponse.json(
            {
              id: 'sec-ext-manual-1',
              name: String(body.name),
              purpose: String(body.purpose),
              kek_id: `external:${String(body.storage_backend)}`,
              algorithm: 'external-ref',
              storage_backend: body.storage_backend,
              external_ref: body.external_ref,
              version: 1,
              created_by: 'u-admin',
              created_at: new Date().toISOString(),
              rotated_at: null,
              used_by: [],
            },
            { status: 201 },
          );
        }),
      );

      render(<CreateSecretHarness defaultPurpose="connection_credential" />);
      await user.click(screen.getByRole('button', { name: /launch secret modal/i }));
      const dialog = screen.getByRole('dialog');

      await user.click(within(dialog).getByRole('button', { name: /external secret store/i }));
      expect(await within(dialog).findByRole('alert')).toHaveTextContent(/kms metadata timeout/i);

      await user.selectOptions(
        within(dialog).getByLabelText(/secret manager provider/i),
        'gcp_secret_manager',
      );
      await user.click(within(dialog).getByLabelText(/secret name/i));
      await user.paste('manual-gcp-ref');
      await user.click(within(dialog).getByLabelText(/external secret reference/i));
      await user.paste('projects/demo/secrets/db-pass/versions/latest');
      await user.click(within(dialog).getByRole('button', { name: /save secret reference/i }));

      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });
      expect(capturedCreateBodies).toHaveLength(1);
      expect(capturedCreateBodies[0]).toMatchObject({
        storage_backend: 'gcp_secret_manager',
        external_ref: 'projects/demo/secrets/db-pass/versions/latest',
      });
    });

    it('ignores stale Test Reference responses and clears Testing… immediately after editing externalRef, changing provider, or switching to internal mode', async () => {
      const user = userEvent.setup();
      const pendingResolvers: Array<(value: Response) => void> = [];

      server.use(
        http.get(`${API_BASE}/keys/metadata`, () =>
          HttpResponse.json({
            active_kek_id: 'dev-kek-01',
            external_backends: [
              {
                backend: 'aws_secrets_manager',
                label: 'AWS Secrets Manager',
                configured: true,
                healthy: true,
              },
            ],
          }),
        ),
        http.post(`${API_BASE}/keys/validate-external-ref`, () => {
          return new Promise<Response>((resolve) => {
            pendingResolvers.push(resolve);
          });
        }),
      );

      render(<CreateSecretHarness defaultPurpose="connection_credential" />);
      await user.click(screen.getByRole('button', { name: /launch secret modal/i }));
      const dialog = screen.getByRole('dialog');

      await user.click(within(dialog).getByRole('button', { name: /external secret store/i }));
      const refInput = within(dialog).getByLabelText(/external secret reference/i);
      const providerSelect = within(dialog).getByLabelText(/secret manager provider/i);

      // 1. Editing externalRef mid-flight clears Testing… immediately and ignores stale resolution.
      await user.click(refInput);
      await user.paste('arn:aws:secretsmanager:us-east-1:123456789012:secret:typo-ref');
      await user.click(within(dialog).getByRole('button', { name: /test reference/i }));

      await waitFor(() => {
        expect(within(dialog).getByRole('button', { name: /testing…/i })).toHaveAttribute(
          'aria-busy',
          'true',
        );
      });

      await user.type(refInput, '-fixed');
      const testBtnAfterEdit = within(dialog).getByRole('button', { name: /test reference/i });
      expect(testBtnAfterEdit).not.toHaveAttribute('aria-busy');
      expect(testBtnAfterEdit).not.toHaveAttribute('aria-disabled');

      await act(async () => {
        pendingResolvers[0]?.(
          HttpResponse.json({
            valid: true,
            syntax_valid: true,
            reachable: true,
            message: 'Stale valid response.',
            hint: null,
          }),
        );
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(
        within(dialog).queryByTestId('external-ref-validation-banner'),
      ).not.toBeInTheDocument();
      expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument();

      // 2. Changing externalBackend mid-flight clears Testing… and ignores stale rejection.
      await user.click(testBtnAfterEdit);
      await waitFor(() => {
        expect(within(dialog).getByRole('button', { name: /testing…/i })).toHaveAttribute(
          'aria-busy',
          'true',
        );
      });

      await user.selectOptions(providerSelect, 'hashicorp_vault');
      expect(within(dialog).getByRole('button', { name: /test reference/i })).not.toHaveAttribute(
        'aria-busy',
      );

      await act(async () => {
        pendingResolvers[1]?.(
          HttpResponse.json(
            { error: { code: 'bad_gateway', message: 'Stale backend error' } },
            { status: 502 },
          ),
        );
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(
        within(dialog).queryByTestId('external-ref-validation-banner'),
      ).not.toBeInTheDocument();
      expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument();

      // 3. Switching to internal mode mid-flight ignores stale response even after switching back.
      await user.click(within(dialog).getByRole('button', { name: /test reference/i }));
      await waitFor(() => {
        expect(within(dialog).getByRole('button', { name: /testing…/i })).toHaveAttribute(
          'aria-busy',
          'true',
        );
      });

      await user.click(within(dialog).getByRole('button', { name: /internal envelope/i }));
      await act(async () => {
        pendingResolvers[2]?.(
          HttpResponse.json({
            valid: true,
            syntax_valid: true,
            reachable: true,
            message: 'Stale mode-switch response.',
            hint: null,
          }),
        );
        await new Promise((r) => setTimeout(r, 20));
      });

      await user.click(within(dialog).getByRole('button', { name: /external secret store/i }));
      expect(
        within(dialog).queryByTestId('external-ref-validation-banner'),
      ).not.toBeInTheDocument();
      expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument();
    });

    it('pre-selects the first configured backend, annotates unconfigured providers, and cleans Purpose labels and form aria-label in external mode', async () => {
      const user = userEvent.setup();

      server.use(
        http.get(`${API_BASE}/keys/metadata`, () =>
          HttpResponse.json({
            active_kek_id: 'dev-kek-01',
            external_backends: [
              {
                backend: 'aws_secrets_manager',
                label: 'AWS Secrets Manager',
                configured: false,
                healthy: false,
              },
              {
                backend: 'hashicorp_vault',
                label: 'HashiCorp Vault',
                configured: true,
                healthy: true,
              },
            ],
          }),
        ),
      );

      render(<CreateSecretHarness defaultPurpose="connection_credential" />);
      await user.click(screen.getByRole('button', { name: /launch secret modal/i }));
      const dialog = screen.getByRole('dialog');

      // Internal mode keeps "(envelope-encrypted)" purpose labels and internal form aria-label.
      expect(
        within(dialog).getByRole('form', { name: /create envelope-encrypted key or secret/i }),
      ).toBeInTheDocument();
      const purposeSelect = within(dialog).getByLabelText(/^purpose$/i);
      const internalPurposeLabels = within(purposeSelect)
        .getAllByRole('option')
        .map((opt) => opt.textContent ?? '');
      expect(internalPurposeLabels.some((label) => label.includes('(envelope-encrypted)'))).toBe(
        true,
      );

      // Switch to External Secret Store.
      await user.click(within(dialog).getByRole('button', { name: /external secret store/i }));

      // Form aria-label updates for external mode and Purpose options omit "(envelope-encrypted)".
      expect(
        within(dialog).getByRole('form', { name: /create external secret store reference/i }),
      ).toBeInTheDocument();
      const externalPurposeLabels = within(purposeSelect)
        .getAllByRole('option')
        .map((opt) => opt.textContent ?? '');
      expect(externalPurposeLabels.every((label) => !label.includes('(envelope-encrypted)'))).toBe(
        true,
      );
      expect(externalPurposeLabels).toContain('Connection credential');
      expect(externalPurposeLabels).toContain('TLS client certificate');

      // Provider defaults to configured hashicorp_vault and annotates unconfigured providers.
      const providerSelect = within(dialog).getByLabelText(/secret manager provider/i);
      await waitFor(() => {
        expect(providerSelect).toHaveValue('hashicorp_vault');
      });
      const providerOptionLabels = within(providerSelect)
        .getAllByRole('option')
        .map((opt) => opt.textContent ?? '');
      expect(providerOptionLabels).toEqual([
        'AWS Secrets Manager (not configured)',
        'Google Cloud Secret Manager (not configured)',
        'Azure Key Vault (not configured)',
        'HashiCorp Vault',
      ]);
    });

    it('hides stale validation result and error when /keys/metadata resolves and silently switches the default backend', async () => {
      const user = userEvent.setup();
      let metadataDeferred: { resolve: ((value: Response) => void) | null } = { resolve: null };
      let validateAttempt = 0;

      server.use(
        http.get(`${API_BASE}/keys/metadata`, () => {
          return new Promise<Response>((resolve) => {
            metadataDeferred.resolve = resolve;
          });
        }),
        http.post(`${API_BASE}/keys/validate-external-ref`, () => {
          validateAttempt += 1;
          if (validateAttempt === 1) {
            return HttpResponse.json({
              valid: true,
              syntax_valid: true,
              reachable: true,
              message: 'AWS reference reachable.',
              hint: null,
            });
          }
          return HttpResponse.json(
            { error: { code: 'bad_gateway', message: 'AWS backend unreachable' } },
            { status: 502 },
          );
        }),
      );

      // 1. Validation result banner disappears on silent default switch.
      const first = render(<CreateSecretHarness defaultPurpose="connection_credential" />);
      await user.click(screen.getByRole('button', { name: /launch secret modal/i }));
      const dialog1 = screen.getByRole('dialog');

      await user.click(within(dialog1).getByRole('button', { name: /external secret store/i }));
      const providerSelect1 = within(dialog1).getByLabelText(/secret manager provider/i);
      expect(providerSelect1).toHaveValue('aws_secrets_manager');

      const refInput1 = within(dialog1).getByLabelText(/external secret reference/i);
      await user.click(refInput1);
      await user.paste('arn:aws:secretsmanager:us-east-1:123456789012:secret:unbak/db');
      await user.click(within(dialog1).getByRole('button', { name: /test reference/i }));

      expect(
        await within(dialog1).findByTestId('external-ref-validation-banner'),
      ).toHaveTextContent('AWS reference reachable.');

      metadataDeferred.resolve?.(
        HttpResponse.json({
          active_kek_id: 'dev-kek-01',
          external_backends: [
            {
              backend: 'hashicorp_vault',
              label: 'HashiCorp Vault',
              configured: true,
              healthy: true,
            },
          ],
        }),
      );

      await waitFor(() => {
        expect(providerSelect1).toHaveValue('hashicorp_vault');
      });
      expect(
        within(dialog1).queryByTestId('external-ref-validation-banner'),
      ).not.toBeInTheDocument();
      expect(within(dialog1).getByRole('status')).toHaveTextContent('');
      first.unmount();

      // 2. Validation error alert disappears on silent default switch.
      metadataDeferred = { resolve: null };
      render(<CreateSecretHarness defaultPurpose="connection_credential" />);
      await user.click(screen.getByRole('button', { name: /launch secret modal/i }));
      const dialog2 = screen.getByRole('dialog');

      await user.click(within(dialog2).getByRole('button', { name: /external secret store/i }));
      const providerSelect2 = within(dialog2).getByLabelText(/secret manager provider/i);
      expect(providerSelect2).toHaveValue('aws_secrets_manager');

      const refInput2 = within(dialog2).getByLabelText(/external secret reference/i);
      await user.click(refInput2);
      await user.paste('arn:aws:secretsmanager:us-east-1:123456789012:secret:unbak/db');
      await user.click(within(dialog2).getByRole('button', { name: /test reference/i }));

      expect(await within(dialog2).findByRole('alert')).toHaveTextContent(
        /aws backend unreachable/i,
      );

      metadataDeferred.resolve?.(
        HttpResponse.json({
          active_kek_id: 'dev-kek-01',
          external_backends: [
            {
              backend: 'hashicorp_vault',
              label: 'HashiCorp Vault',
              configured: true,
              healthy: true,
            },
          ],
        }),
      );

      await waitFor(() => {
        expect(providerSelect2).toHaveValue('hashicorp_vault');
      });
      expect(within(dialog2).queryByRole('alert')).not.toBeInTheDocument();
    });
  });
});
