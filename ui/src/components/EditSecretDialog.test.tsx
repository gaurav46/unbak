import { useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import type { SecretRef } from '../api/types';
import * as secretEnvelope from '../lib/secretEnvelope';
import { EXTERNAL_SECRET_BACKENDS } from '../lib/secretMetadata';
import { server } from '../mocks/server';
import { EditSecretDialog } from './EditSecretDialog';

const BACKUP_CERT_SECRET: SecretRef = {
  id: 'sec-backup-cert-1',
  name: 'tde-backup-cert',
  purpose: 'backup_cert',
  kek_id: 'kek-primary-2026',
  storage_backend: 'internal_envelope',
  algorithm: 'AES-256-GCM',
  version: 1,
  created_by: 'u-admin',
  created_at: '2026-01-10T00:00:00Z',
  rotated_at: null,
  used_by: [
    {
      resource_kind: 'connection',
      resource_id: 'conn-mssql-1',
      resource_name: 'mssql-clinical-prod',
    },
  ],
};

const CONNECTION_CRED_SECRET: SecretRef = {
  id: 'sec-conn-cred-1',
  name: 's3-clinical-backups-cred',
  purpose: 'connection_credential',
  kek_id: 'kek-primary-2026',
  storage_backend: 'internal_envelope',
  algorithm: 'AES-256-GCM',
  version: 1,
  created_by: 'u-admin',
  created_at: '2026-01-10T00:00:00Z',
  rotated_at: null,
  used_by: [],
};

const SSH_TUNNEL_SECRET: SecretRef = {
  id: 'sec-ssh-tunnel-1',
  name: 'prod-bastion-ssh-key',
  purpose: 'ssh_tunnel_credential',
  kek_id: 'kek-primary-2026',
  storage_backend: 'internal_envelope',
  algorithm: 'AES-256-GCM',
  version: 2,
  created_by: 'u-admin',
  created_at: '2026-01-10T00:00:00Z',
  rotated_at: '2026-02-14T00:00:00Z',
  used_by: [
    {
      resource_kind: 'connection',
      resource_id: 'conn-pg-1',
      resource_name: 'prod-analytics-pg',
    },
  ],
};

const TLS_CLIENT_CERT_SECRET: SecretRef = {
  id: 'sec-tls-client-1',
  name: 'pg-claims-mtls-client',
  purpose: 'tls_client_cert',
  kek_id: 'kek-primary-2026',
  storage_backend: 'internal_envelope',
  algorithm: 'AES-256-GCM',
  version: 2,
  created_by: 'u-admin',
  created_at: '2026-01-10T00:00:00Z',
  rotated_at: '2026-03-01T00:00:00Z',
  used_by: [
    {
      resource_kind: 'connection',
      resource_id: 'conn-pg-claims',
      resource_name: 'prod-claims-pg',
    },
  ],
};

function EditSecretHarness({
  initialSecret,
  onUpdated,
}: {
  initialSecret: SecretRef;
  onUpdated?: (secret: SecretRef, valueUpdated: boolean) => void;
}) {
  const [activeSecret, setActiveSecret] = useState<SecretRef | null>(initialSecret);
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
      }),
  );

  return (
    <QueryClientProvider client={queryClient}>
      <button type="button" onClick={() => setActiveSecret(initialSecret)}>
        Reopen Edit Modal
      </button>
      <EditSecretDialog
        secret={activeSecret}
        onClose={() => setActiveSecret(null)}
        onUpdated={(updated, valueUpdated) => {
          onUpdated?.(updated, valueUpdated);
          setActiveSecret(null);
        }}
      />
    </QueryClientProvider>
  );
}

describe('EditSecretDialog', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders a multi-line monospace textarea for backup_cert and preserves PEM newlines through encryption', async () => {
    const user = userEvent.setup();
    const capturedBodies: Array<Record<string, unknown>> = [];
    const sealSpy = vi.spyOn(secretEnvelope, 'sealSecretForUpdate');
    const onUpdated = vi.fn();

    server.use(
      http.patch(`${API_BASE}/keys/:id`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        capturedBodies.push(body);
        return HttpResponse.json({
          ...BACKUP_CERT_SECRET,
          version: 2,
          rotated_at: new Date().toISOString(),
        });
      }),
    );

    render(<EditSecretHarness initialSecret={BACKUP_CERT_SECRET} onUpdated={onUpdated} />);
    const dialog = screen.getByRole('dialog');

    const certArea = within(dialog).getByLabelText(/new secret value/i);
    expect(certArea.tagName).toBe('TEXTAREA');
    expect(certArea).toHaveAttribute('rows', '5');
    expect(certArea).toHaveAttribute('spellcheck', 'false');
    expect(
      within(dialog).getByText(
        /leave blank to keep the current certificate\. sealed in browser with ml-kem-768 before upload with line breaks preserved\./i,
      ),
    ).toBeInTheDocument();
    expect(within(dialog).getByLabelText(/update reason/i)).toHaveAttribute(
      'placeholder',
      'e.g. Annual TDE backup certificate rotation',
    );

    const multiLinePem =
      '-----BEGIN CERTIFICATE-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A\n-----END CERTIFICATE-----';
    await user.click(certArea);
    await user.paste(multiLinePem);
    expect(certArea).toHaveValue(multiLinePem);
    expect((certArea as HTMLTextAreaElement).value.split('\n')).toHaveLength(3);

    await user.click(within(dialog).getByLabelText(/update reason/i));
    await user.paste('Annual TDE backup certificate rotation');
    await user.click(within(dialog).getByRole('button', { name: /save & encrypt/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    expect(sealSpy).toHaveBeenCalledTimes(1);
    expect(sealSpy.mock.calls[0]?.[4]).toBe(multiLinePem);
    expect(capturedBodies).toHaveLength(1);
    expect(capturedBodies[0]?.pqc_encrypted_secret).toBeTruthy();
    expect(capturedBodies[0]?.reason).toBe('Annual TDE backup certificate rotation');
    expect(onUpdated).toHaveBeenCalledWith(expect.objectContaining({ version: 2 }), true);
  });

  it('accepts pasted PEM certificates with CRLF line breaks and leading/trailing blank lines', async () => {
    const user = userEvent.setup();
    const capturedBodies: Array<Record<string, unknown>> = [];

    server.use(
      http.patch(`${API_BASE}/keys/:id`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        capturedBodies.push(body);
        return HttpResponse.json({
          ...BACKUP_CERT_SECRET,
          version: 2,
          rotated_at: new Date().toISOString(),
        });
      }),
    );

    render(<EditSecretHarness initialSecret={BACKUP_CERT_SECRET} />);
    const dialog = screen.getByRole('dialog');

    const crlfPem =
      '\r\n\r\n-----BEGIN CERTIFICATE-----\r\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A\r\n-----END CERTIFICATE-----\r\n';
    const certArea = within(dialog).getByLabelText(/new secret value/i);
    await user.click(certArea);
    await user.paste(crlfPem);

    await user.click(within(dialog).getByLabelText(/update reason/i));
    await user.paste('Windows workstation certificate rotation');
    await user.click(within(dialog).getByRole('button', { name: /save & encrypt/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(capturedBodies).toHaveLength(1);
    expect(capturedBodies[0]?.pqc_encrypted_secret).toBeTruthy();
  });

  it('blocks single-line or malformed PEM input before sealing and shows an inline alert', async () => {
    const user = userEvent.setup();
    const sealSpy = vi.spyOn(secretEnvelope, 'sealSecretForUpdate');
    const capturedBodies: Array<Record<string, unknown>> = [];

    server.use(
      http.patch(`${API_BASE}/keys/:id`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        capturedBodies.push(body);
        return HttpResponse.json(BACKUP_CERT_SECRET);
      }),
    );

    render(<EditSecretHarness initialSecret={BACKUP_CERT_SECRET} />);
    const dialog = screen.getByRole('dialog');
    const certArea = within(dialog).getByLabelText(/new secret value/i);
    const reasonInput = within(dialog).getByLabelText(/update reason/i);
    const submitBtn = within(dialog).getByRole('button', { name: /save & encrypt/i });

    await user.click(reasonInput);
    await user.paste('Certificate rotation');

    // 1. Single-line PEM (newlines stripped).
    await user.click(certArea);
    await user.paste(
      '-----BEGIN CERTIFICATE-----MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A-----END CERTIFICATE-----',
    );
    await user.click(submitBtn);
    expect(within(dialog).getByRole('alert')).toHaveTextContent(
      /valid multi-line pem certificate/i,
    );
    expect(sealSpy).not.toHaveBeenCalled();
    expect(capturedBodies).toHaveLength(0);

    // 2. Truncated PEM missing -----END footer.
    await user.clear(certArea);
    await user.paste('-----BEGIN CERTIFICATE-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A');
    await user.click(submitBtn);
    expect(within(dialog).getByRole('alert')).toHaveTextContent(
      /valid multi-line pem certificate/i,
    );
    expect(sealSpy).not.toHaveBeenCalled();
    expect(capturedBodies).toHaveLength(0);
  });

  it('allows metadata-only rename of a backup_cert when the textarea is left blank', async () => {
    const user = userEvent.setup();
    const sealSpy = vi.spyOn(secretEnvelope, 'sealSecretForUpdate');
    const capturedBodies: Array<Record<string, unknown>> = [];
    const onUpdated = vi.fn();

    server.use(
      http.patch(`${API_BASE}/keys/:id`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        capturedBodies.push(body);
        return HttpResponse.json({
          ...BACKUP_CERT_SECRET,
          name: typeof body.name === 'string' ? body.name : BACKUP_CERT_SECRET.name,
        });
      }),
    );

    render(<EditSecretHarness initialSecret={BACKUP_CERT_SECRET} onUpdated={onUpdated} />);
    const dialog = screen.getByRole('dialog');

    const nameInput = within(dialog).getByLabelText(/secret name/i);
    await user.clear(nameInput);
    await user.paste('tde-backup-cert-2026');
    await user.click(within(dialog).getByLabelText(/update reason/i));
    await user.paste('Standardize naming convention');
    await user.click(within(dialog).getByRole('button', { name: /save & encrypt/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    expect(sealSpy).not.toHaveBeenCalled();
    expect(capturedBodies).toHaveLength(1);
    expect(capturedBodies[0]).toMatchObject({
      name: 'tde-backup-cert-2026',
      pqc_encrypted_secret: null,
      reason: 'Standardize naming convention',
    });
    expect(onUpdated).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'tde-backup-cert-2026' }),
      false,
    );
  });

  it('clears secretValue when the modal is closed and reopened', async () => {
    const user = userEvent.setup();
    render(<EditSecretHarness initialSecret={BACKUP_CERT_SECRET} />);

    const dialog = screen.getByRole('dialog');
    const certArea = within(dialog).getByLabelText(/new secret value/i);
    await user.click(certArea);
    await user.paste('-----BEGIN CERTIFICATE-----\nDRAFT\n-----END CERTIFICATE-----');
    expect(certArea).not.toHaveValue('');

    await user.click(within(dialog).getByRole('button', { name: /^cancel$/i }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /reopen edit modal/i }));
    const reopenedDialog = screen.getByRole('dialog');
    expect(within(reopenedDialog).getByLabelText(/new secret value/i)).toHaveValue('');
  });

  it('keeps a masked password input for connection_credential secrets', () => {
    render(<EditSecretHarness initialSecret={CONNECTION_CRED_SECRET} />);
    const dialog = screen.getByRole('dialog');

    const secretInput = within(dialog).getByLabelText(/new secret value/i);
    expect(secretInput.tagName).toBe('INPUT');
    expect(secretInput).toHaveAttribute('type', 'password');
    expect(within(dialog).getByLabelText(/update reason/i)).toHaveAttribute(
      'placeholder',
      'e.g. Quarterly database password rotation',
    );
  });

  it('rotates an ssh_tunnel_credential PEM key preserving newlines and serializes JSON when passphrase is provided', async () => {
    const user = userEvent.setup();
    const sealSpy = vi.spyOn(secretEnvelope, 'sealSecretForUpdate');
    const onUpdated = vi.fn();

    server.use(
      http.patch(`${API_BASE}/keys/:id`, () =>
        HttpResponse.json({
          ...SSH_TUNNEL_SECRET,
          version: 3,
          rotated_at: new Date().toISOString(),
        }),
      ),
    );

    render(<EditSecretHarness initialSecret={SSH_TUNNEL_SECRET} onUpdated={onUpdated} />);
    const dialog = screen.getByRole('dialog');

    const keyModeBtn = within(dialog).getByRole('button', { name: /ssh private key/i });
    const passModeBtn = within(dialog).getByRole('button', { name: /bastion password/i });
    expect(keyModeBtn).toHaveAttribute('aria-pressed', 'true');
    expect(passModeBtn).toHaveAttribute('aria-pressed', 'false');

    const keyArea = within(dialog).getByLabelText(/new ssh private key/i);
    expect(keyArea.tagName).toBe('TEXTAREA');
    const passphraseInput = within(dialog).getByLabelText(/key passphrase/i);
    expect(passphraseInput).toHaveAttribute('type', 'password');

    const multiLinePem =
      '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmU=\n-----END OPENSSH PRIVATE KEY-----';
    await user.click(keyArea);
    await user.paste(multiLinePem);
    await user.click(passphraseInput);
    await user.paste('synthetic-key-passphrase');
    await user.click(within(dialog).getByLabelText(/update reason/i));
    await user.paste('Quarterly bastion SSH key rotation');
    await user.click(within(dialog).getByRole('button', { name: /save & encrypt/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    expect(sealSpy).toHaveBeenCalledTimes(1);
    const sealedPayload = sealSpy.mock.calls[0]?.[4];
    expect(typeof sealedPayload).toBe('string');
    const parsed = JSON.parse(sealedPayload!) as { private_key: string; passphrase: string };
    expect(parsed).toEqual({
      private_key: multiLinePem,
      passphrase: 'synthetic-key-passphrase',
    });
    expect(parsed.private_key.split('\n')).toHaveLength(3);
    expect(onUpdated).toHaveBeenCalledWith(expect.objectContaining({ version: 3 }), true);
  });

  it('rotates an ssh_tunnel_credential raw PEM key without JSON wrapper when passphrase is empty', async () => {
    const user = userEvent.setup();
    const sealSpy = vi.spyOn(secretEnvelope, 'sealSecretForUpdate');

    server.use(
      http.patch(`${API_BASE}/keys/:id`, () =>
        HttpResponse.json({
          ...SSH_TUNNEL_SECRET,
          version: 3,
          rotated_at: new Date().toISOString(),
        }),
      ),
    );

    render(<EditSecretHarness initialSecret={SSH_TUNNEL_SECRET} />);
    const dialog = screen.getByRole('dialog');

    const multiLinePem =
      '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmU=\n-----END OPENSSH PRIVATE KEY-----';
    const keyArea = within(dialog).getByLabelText(/new ssh private key/i);
    await user.click(keyArea);
    await user.paste(multiLinePem);
    await user.click(within(dialog).getByLabelText(/update reason/i));
    await user.paste('Rotate unencrypted key');
    await user.click(within(dialog).getByRole('button', { name: /save & encrypt/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    expect(sealSpy).toHaveBeenCalledTimes(1);
    expect(sealSpy.mock.calls[0]?.[4]).toBe(multiLinePem);
  });

  it('masks bastion password input in EditSecretDialog, validates PEM markers, and clears state on close', async () => {
    const user = userEvent.setup();
    const sealSpy = vi.spyOn(secretEnvelope, 'sealSecretForUpdate');

    server.use(
      http.patch(`${API_BASE}/keys/:id`, () =>
        HttpResponse.json({
          ...SSH_TUNNEL_SECRET,
          version: 3,
          rotated_at: new Date().toISOString(),
        }),
      ),
    );

    render(<EditSecretHarness initialSecret={SSH_TUNNEL_SECRET} />);
    const dialog = screen.getByRole('dialog');

    await user.click(within(dialog).getByLabelText(/update reason/i));
    await user.paste('Rotate bastion credential');

    // Reject single-line PEM before sealing.
    const keyArea = within(dialog).getByLabelText(/new ssh private key/i);
    await user.click(keyArea);
    await user.paste(
      '-----BEGIN OPENSSH PRIVATE KEY-----singleline-----END OPENSSH PRIVATE KEY-----',
    );
    await user.click(within(dialog).getByRole('button', { name: /save & encrypt/i }));
    expect(within(dialog).getByRole('alert')).toHaveTextContent(
      /valid multi-line pem private key/i,
    );
    expect(sealSpy).not.toHaveBeenCalled();

    // Switch to Bastion Password mode -> masked password input.
    await user.click(within(dialog).getByRole('button', { name: /bastion password/i }));
    const passwordInput = within(dialog).getByLabelText(/new bastion password/i);
    expect(passwordInput).toHaveAttribute('type', 'password');
    await user.click(passwordInput);
    await user.paste('synthetic-bastion-pass');

    // Cancel and reopen -> state is cleared.
    await user.click(within(dialog).getByRole('button', { name: /^cancel$/i }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /reopen edit modal/i }));
    const reopened = screen.getByRole('dialog');
    expect(within(reopened).getByLabelText(/new ssh private key/i)).toHaveValue('');
    expect(within(reopened).getByLabelText(/key passphrase/i)).toHaveValue('');
    await user.click(within(reopened).getByRole('button', { name: /bastion password/i }));
    expect(within(reopened).getByLabelText(/new bastion password/i)).toHaveValue('');

    // Submit a masked bastion password.
    await user.click(within(reopened).getByLabelText(/new bastion password/i));
    await user.paste('synthetic-bastion-pass-2');
    await user.click(within(reopened).getByLabelText(/update reason/i));
    await user.paste('Rotate bastion password');
    await user.click(within(reopened).getByRole('button', { name: /save & encrypt/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(sealSpy).toHaveBeenCalledTimes(1);
    expect(sealSpy.mock.calls[0]?.[4]).toBe('synthetic-bastion-pass-2');
  });

  it('renders dual mTLS fields with mTLS audit placeholder, blocks partial input with focus movement, and seals JSON on rotation', async () => {
    const user = userEvent.setup();
    const sealSpy = vi.spyOn(secretEnvelope, 'sealSecretForUpdate');
    const onUpdated = vi.fn();

    server.use(
      http.patch(`${API_BASE}/keys/:id`, () =>
        HttpResponse.json({
          ...TLS_CLIENT_CERT_SECRET,
          version: 3,
          rotated_at: new Date().toISOString(),
        }),
      ),
    );

    render(<EditSecretHarness initialSecret={TLS_CLIENT_CERT_SECRET} onUpdated={onUpdated} />);
    const dialog = screen.getByRole('dialog');

    const form = within(dialog).getByRole('form', { name: /edit envelope-encrypted secret/i });
    expect(form).toHaveAttribute('novalidate');

    const reasonInput = within(dialog).getByLabelText(/update reason/i);
    expect(reasonInput).toHaveAttribute(
      'placeholder',
      'e.g. Quarterly PostgreSQL mTLS client certificate rotation',
    );

    const certArea = within(dialog).getByLabelText(/client certificate \(pem\)/i);
    const keyArea = within(dialog).getByLabelText(/client private key \(pem\)/i);

    const validCert =
      '-----BEGIN CERTIFICATE-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A\n-----END CERTIFICATE-----';
    const validEcKey =
      '-----BEGIN EC PRIVATE KEY-----\nMHcCAQEEI syntheticEcKeyMaterial\n-----END EC PRIVATE KEY-----';

    // Fill reason and certificate only -> blocked with inline error on Client Private Key and focus moves there.
    await user.click(reasonInput);
    await user.paste('Quarterly PostgreSQL mTLS client certificate rotation');
    await user.click(certArea);
    await user.paste(validCert);
    await user.click(within(dialog).getByRole('button', { name: /save & encrypt/i }));

    expect(within(dialog).getByRole('alert')).toHaveTextContent(
      /enter a pem private key.*alongside the client certificate/i,
    );
    expect(keyArea).toHaveAttribute('aria-invalid', 'true');
    expect(keyArea).toHaveFocus();
    expect(sealSpy).not.toHaveBeenCalled();

    // Fill private key only -> blocked with inline error on Client Certificate and focus moves there.
    await user.clear(certArea);
    await user.click(keyArea);
    await user.paste(validEcKey);
    await user.click(within(dialog).getByRole('button', { name: /save & encrypt/i }));

    expect(within(dialog).getByRole('alert')).toHaveTextContent(
      /enter a pem client certificate.*alongside the private key/i,
    );
    expect(certArea).toHaveAttribute('aria-invalid', 'true');
    expect(certArea).toHaveFocus();
    expect(sealSpy).not.toHaveBeenCalled();

    // Fill both valid blocks -> seals JSON {client_certificate, client_key}.
    await user.click(certArea);
    await user.paste(validCert);
    await user.click(within(dialog).getByRole('button', { name: /save & encrypt/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    expect(sealSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(sealSpy.mock.calls[0]![4])).toEqual({
      client_certificate: validCert,
      client_key: validEcKey,
    });
    expect(onUpdated).toHaveBeenCalledWith(expect.objectContaining({ version: 3 }), true);
  });

  it('allows metadata-only rename of a tls_client_cert when both fields are blank and focuses missing audit reason', async () => {
    const user = userEvent.setup();
    const sealSpy = vi.spyOn(secretEnvelope, 'sealSecretForUpdate');
    const capturedBodies: Array<Record<string, unknown>> = [];
    const onUpdated = vi.fn();

    server.use(
      http.patch(`${API_BASE}/keys/:id`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        capturedBodies.push(body);
        return HttpResponse.json({
          ...TLS_CLIENT_CERT_SECRET,
          name: typeof body.name === 'string' ? body.name : TLS_CLIENT_CERT_SECRET.name,
        });
      }),
    );

    render(<EditSecretHarness initialSecret={TLS_CLIENT_CERT_SECRET} onUpdated={onUpdated} />);
    const dialog = screen.getByRole('dialog');

    const nameInput = within(dialog).getByLabelText(/secret name/i);
    await user.clear(nameInput);
    await user.paste('pg-claims-mtls-client-2026');

    // Submitting with blank audit reason triggers FormField error and moves focus to Update Reason.
    await user.click(within(dialog).getByRole('button', { name: /save & encrypt/i }));
    const reasonInput = within(dialog).getByLabelText(/update reason/i);
    expect(within(dialog).getByRole('alert')).toHaveTextContent(/audit reason is required/i);
    expect(reasonInput).toHaveAttribute('aria-invalid', 'true');
    expect(reasonInput).toHaveFocus();
    expect(capturedBodies).toHaveLength(0);

    await user.paste('Standardize mTLS secret naming');
    await user.click(within(dialog).getByRole('button', { name: /save & encrypt/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    expect(sealSpy).not.toHaveBeenCalled();
    expect(capturedBodies).toHaveLength(1);
    expect(capturedBodies[0]).toMatchObject({
      name: 'pg-claims-mtls-client-2026',
      pqc_encrypted_secret: null,
      reason: 'Standardize mTLS secret naming',
    });
    expect(onUpdated).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'pg-claims-mtls-client-2026' }),
      false,
    );
  });

  it('renders all four credential formats for connection_credential, allows rename-only save with empty fields, and rotates structured AWS JSON', async () => {
    const user = userEvent.setup();
    const sealSpy = vi.spyOn(secretEnvelope, 'sealSecretForUpdate');
    const capturedBodies: Array<Record<string, unknown>> = [];
    const onUpdated = vi.fn();

    server.use(
      http.patch(`${API_BASE}/keys/:id`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        capturedBodies.push(body);
        return HttpResponse.json({
          ...CONNECTION_CRED_SECRET,
          name: typeof body.name === 'string' ? body.name : CONNECTION_CRED_SECRET.name,
          version: body.pqc_encrypted_secret ? 2 : 1,
        });
      }),
    );

    render(<EditSecretHarness initialSecret={CONNECTION_CRED_SECRET} onUpdated={onUpdated} />);
    const dialog = screen.getByRole('dialog');

    // All four credential formats are selectable; Raw Token is active by default.
    const awsBtn = within(dialog).getByRole('button', { name: /aws \/ s3 access keys/i });
    const azureBtn = within(dialog).getByRole('button', { name: /azure blob sas \/ token/i });
    const dbBtn = within(dialog).getByRole('button', { name: /database credentials/i });
    const rawBtn = within(dialog).getByRole('button', { name: /raw token/i });
    expect(rawBtn).toHaveAttribute('aria-pressed', 'true');
    expect(awsBtn).toHaveAttribute('aria-pressed', 'false');
    expect(azureBtn).toHaveAttribute('aria-pressed', 'false');
    expect(dbBtn).toHaveAttribute('aria-pressed', 'false');

    // Switch to AWS / S3 Access Keys and perform a rename-only update with all fields empty.
    await user.click(awsBtn);
    expect(awsBtn).toHaveAttribute('aria-pressed', 'true');

    const nameInput = within(dialog).getByLabelText(/secret name/i);
    await user.clear(nameInput);
    await user.paste('s3-clinical-backups-cred-v2');
    await user.click(within(dialog).getByLabelText(/update reason/i));
    await user.paste('Rename S3 backup secret');
    await user.click(within(dialog).getByRole('button', { name: /save & encrypt/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(sealSpy).not.toHaveBeenCalled();
    expect(capturedBodies).toHaveLength(1);
    expect(capturedBodies[0]).toMatchObject({
      name: 's3-clinical-backups-cred-v2',
      pqc_encrypted_secret: null,
      reason: 'Rename S3 backup secret',
    });

    // Reopen and rotate with structured AWS / S3 keys, verifying partial validation focuses missing field.
    await user.click(screen.getByRole('button', { name: /reopen edit modal/i }));
    const reopened = screen.getByRole('dialog');
    await user.click(within(reopened).getByRole('button', { name: /aws \/ s3 access keys/i }));

    const accessKeyInput = within(reopened).getByLabelText(/access key id/i);
    const secretKeyInput = within(reopened).getByLabelText(/new secret access key \(write-only\)/i);
    await user.click(accessKeyInput);
    await user.paste('AKIAROTATEDEXAMPLE');
    await user.click(within(reopened).getByLabelText(/update reason/i));
    await user.paste('Quarterly S3 key rotation');
    await user.click(within(reopened).getByRole('button', { name: /save & encrypt/i }));

    expect(within(reopened).getByRole('alert')).toHaveTextContent(
      /enter an aws secret access key/i,
    );
    expect(secretKeyInput).toHaveFocus();
    expect(sealSpy).not.toHaveBeenCalled();

    await user.paste('rotated-secret-access-key');
    await user.click(within(reopened).getByRole('button', { name: /save & encrypt/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(sealSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(sealSpy.mock.calls[0]![4])).toEqual({
      access_key_id: 'AKIAROTATEDEXAMPLE',
      secret_access_key: 'rotated-secret-access-key',
    });
  });

  it('preserves unsaved form inputs when version, name, or used_by updates on the server and shows a non-destructive notice', async () => {
    const user = userEvent.setup();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <EditSecretDialog
          open
          secret={CONNECTION_CRED_SECRET}
          fallbackName={CONNECTION_CRED_SECRET.name}
          onClose={vi.fn()}
          onUpdated={vi.fn()}
        />
      </QueryClientProvider>,
    );

    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(/current version v1/i)).toBeInTheDocument();
    expect(
      within(dialog).getByText(/not currently referenced by any connection or sink/i),
    ).toBeInTheDocument();

    const nameInput = within(dialog).getByLabelText(/secret name/i);
    const secretInput = within(dialog).getByLabelText(/new secret value/i);
    const reasonInput = within(dialog).getByLabelText(/update reason/i);

    await user.clear(nameInput);
    await user.paste('s3-clinical-backups-renamed');
    await user.click(secretInput);
    await user.paste('draft-unsaved-secret-value');
    await user.click(reasonInput);
    await user.paste('Mid-edit audit reason');

    // Background update changes version, name, and used_by for the same secret ID.
    const updatedFromServer: SecretRef = {
      ...CONNECTION_CRED_SECRET,
      name: 's3-clinical-backups-server-name',
      version: 2,
      used_by: [
        {
          resource_kind: 'connection',
          resource_id: 'conn-s3-1',
          resource_name: 'clinical-backups-s3',
        },
      ],
    };

    rerender(
      <QueryClientProvider client={queryClient}>
        <EditSecretDialog
          open
          secret={updatedFromServer}
          fallbackName={CONNECTION_CRED_SECRET.name}
          onClose={vi.fn()}
          onUpdated={vi.fn()}
        />
      </QueryClientProvider>,
    );

    // Header and usage summary update live while unsaved inputs remain intact.
    expect(within(dialog).getByText(/current version v2/i)).toBeInTheDocument();
    expect(within(dialog).getByText(/used by 1 connection/i)).toBeInTheDocument();
    expect(within(dialog).getByText(/clinical-backups-s3/i)).toBeInTheDocument();
    expect(nameInput).toHaveValue('s3-clinical-backups-renamed');
    expect(secretInput).toHaveValue('draft-unsaved-secret-value');
    expect(reasonInput).toHaveValue('Mid-edit audit reason');

    const statusNotice = within(dialog).getByRole('status');
    expect(statusNotice).toHaveTextContent(/updated on the server while you were editing/i);
    expect(statusNotice).toHaveTextContent(/version is now v2/i);
    expect(statusNotice).toHaveTextContent(/s3-clinical-backups-server-name/i);
  });

  it('shows a removed-secret notice and disables submit when the secret disappears while editing', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <EditSecretDialog
          open
          secret={CONNECTION_CRED_SECRET}
          fallbackName={CONNECTION_CRED_SECRET.name}
          onClose={onClose}
          onUpdated={vi.fn()}
        />
      </QueryClientProvider>,
    );

    const dialog = screen.getByRole('dialog');
    await user.click(within(dialog).getByLabelText(/new secret value/i));
    await user.paste('transient-secret-before-removal');

    // Secret disappears from keysQuery.data while modal stays open.
    rerender(
      <QueryClientProvider client={queryClient}>
        <EditSecretDialog
          open
          secret={null}
          fallbackName={CONNECTION_CRED_SECRET.name}
          onClose={onClose}
          onUpdated={vi.fn()}
        />
      </QueryClientProvider>,
    );

    expect(within(dialog).getByRole('heading')).toHaveTextContent(/s3-clinical-backups-cred/i);
    expect(within(dialog).getByRole('alert')).toHaveTextContent(/this secret was removed/i);
    expect(within(dialog).queryByText(/transient-secret-before-removal/)).not.toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: /save changes/i })).toBeDisabled();

    // ModalDialog automatically recovers focus inside the open dialog instead of dropping to document.body.
    await waitFor(() => {
      expect(document.activeElement).not.toBe(document.body);
      expect(dialog.contains(document.activeElement)).toBe(true);
    });

    await user.click(within(dialog).getByRole('button', { name: /^close$/i }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('ignores rapid duplicate submits while PQC sealing and PATCH /keys/:id are pending', async () => {
    const user = userEvent.setup();
    const { generateMlKem768Keypair } = await import('../lib/pqcMock');
    const kp = await generateMlKem768Keypair();
    const onUpdated = vi.fn();
    let challengeRequests = 0;
    let patchRequests = 0;
    let resolveChallenge!: () => void;
    const challengeGate = new Promise<void>((resolve) => {
      resolveChallenge = resolve;
    });
    let resolvePatch!: () => void;
    const patchGate = new Promise<void>((resolve) => {
      resolvePatch = resolve;
    });

    server.use(
      http.get(`${API_BASE}/crypto/pqc-keys`, () =>
        HttpResponse.json({
          credential_kem: {
            active: true,
            algorithm: 'ML-KEM-768',
            created_at: '2026-12-21T00:00:00Z',
            fingerprint_sha256: kp.fingerprintSha256,
            key_id: 'kem-edit-guard-1',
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
        }),
      ),
      http.post(`${API_BASE}/crypto/pqc-challenge`, async () => {
        challengeRequests += 1;
        await challengeGate;
        return HttpResponse.json({
          challenge: 'chal-edit-guard-1',
          key_id: 'kem-edit-guard-1',
          expires_at: '2026-12-21T00:05:00Z',
        });
      }),
      http.patch(`${API_BASE}/keys/:id`, async () => {
        patchRequests += 1;
        await patchGate;
        return HttpResponse.json({
          ...CONNECTION_CRED_SECRET,
          version: 2,
          rotated_at: new Date().toISOString(),
        });
      }),
    );

    render(<EditSecretHarness initialSecret={CONNECTION_CRED_SECRET} onUpdated={onUpdated} />);
    const dialog = screen.getByRole('dialog');
    const form = within(dialog).getByRole('form', {
      name: /edit envelope-encrypted secret/i,
    });

    await user.click(within(dialog).getByLabelText(/new secret value/i));
    await user.paste('updated-secret-value');
    await user.click(within(dialog).getByLabelText(/update reason/i));
    await user.paste('Routine credential update');

    // Synchronous duplicate submits before React re-renders.
    fireEvent.submit(form);
    fireEvent.submit(form);
    await waitFor(() => {
      expect(challengeRequests).toBe(1);
    });

    // Clicking the pending button during sealing must be ignored.
    await user.click(within(dialog).getByRole('button', { name: /encrypting/i }));
    expect(challengeRequests).toBe(1);
    expect(patchRequests).toBe(0);

    // Release sealing and wait for PATCH /keys/:id to start, then trigger duplicate submits again.
    resolveChallenge();
    await waitFor(() => {
      expect(patchRequests).toBe(1);
    });
    fireEvent.submit(form);
    await user.click(within(dialog).getByRole('button', { name: /encrypting|saving/i }));
    expect(challengeRequests).toBe(1);
    expect(patchRequests).toBe(1);

    resolvePatch();
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(challengeRequests).toBe(1);
    expect(patchRequests).toBe(1);
    expect(onUpdated).toHaveBeenCalledTimes(1);
  });

  it('releases the submit lock after validation, PQC challenge, and PATCH /keys/:id errors so retry succeeds', async () => {
    const user = userEvent.setup();
    const { generateMlKem768Keypair } = await import('../lib/pqcMock');
    const kp = await generateMlKem768Keypair();
    const onUpdated = vi.fn();
    let challengeRequests = 0;
    let patchRequests = 0;

    server.use(
      http.get(`${API_BASE}/crypto/pqc-keys`, () =>
        HttpResponse.json({
          credential_kem: {
            active: true,
            algorithm: 'ML-KEM-768',
            created_at: '2026-12-21T00:00:00Z',
            fingerprint_sha256: kp.fingerprintSha256,
            key_id: 'kem-edit-retry-1',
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
        }),
      ),
      http.post(`${API_BASE}/crypto/pqc-challenge`, () => {
        challengeRequests += 1;
        if (challengeRequests === 1) {
          return HttpResponse.json(
            { error: { code: 'service_unavailable', message: 'Challenge backend unavailable' } },
            { status: 503 },
          );
        }
        return HttpResponse.json({
          challenge: `chal-edit-retry-${challengeRequests}`,
          key_id: 'kem-edit-retry-1',
          expires_at: '2026-12-21T00:05:00Z',
        });
      }),
      http.patch(`${API_BASE}/keys/:id`, () => {
        patchRequests += 1;
        if (patchRequests === 1) {
          return HttpResponse.json(
            { error: { code: 'internal_error', message: 'Update failed transiently' } },
            { status: 500 },
          );
        }
        return HttpResponse.json({
          ...CONNECTION_CRED_SECRET,
          version: 2,
          rotated_at: new Date().toISOString(),
        });
      }),
    );

    render(<EditSecretHarness initialSecret={CONNECTION_CRED_SECRET} onUpdated={onUpdated} />);
    const dialog = screen.getByRole('dialog');
    const saveBtn = within(dialog).getByRole('button', { name: /save & encrypt/i });

    // 1. Missing audit reason fails validation without locking the form.
    await user.click(saveBtn);
    expect(within(dialog).getByText(/an audit reason is required/i)).toBeInTheDocument();
    expect(challengeRequests).toBe(0);

    await user.click(within(dialog).getByLabelText(/new secret value/i));
    await user.paste('retry-edit-secret');
    await user.click(within(dialog).getByLabelText(/update reason/i));
    await user.paste('Retry rotation reason');

    // 2. PQC challenge error releases the lock.
    await user.click(saveBtn);
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      /challenge backend unavailable/i,
    );
    expect(challengeRequests).toBe(1);
    expect(patchRequests).toBe(0);

    // 3. PATCH error releases the lock.
    await user.click(within(dialog).getByRole('button', { name: /save & encrypt/i }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      /update failed transiently/i,
    );
    expect(challengeRequests).toBe(2);
    expect(patchRequests).toBe(1);

    // 4. Subsequent retry succeeds.
    await user.click(within(dialog).getByRole('button', { name: /save & encrypt/i }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(challengeRequests).toBe(3);
    expect(patchRequests).toBe(2);
    expect(onUpdated).toHaveBeenCalledTimes(1);
  });

  it('renders plain purpose labels and purpose-aware impact banners for webhook, SMTP, and tokenization secrets', () => {
    const webhookSecret: SecretRef = {
      id: '00000000-0000-4000-8030-000000000001',
      name: 'pagerduty-hmac',
      purpose: 'webhook_signing',
      kek_id: 'kek-primary-2026',
      storage_backend: 'internal_envelope',
      algorithm: 'AES-256-GCM',
      version: 2,
      created_by: '00000000-0000-4000-8001-000000000005',
      created_at: '2026-01-10T00:00:00Z',
      rotated_at: null,
      used_by: [
        {
          resource_kind: 'notification_channel',
          resource_id: 'chan-1',
          resource_name: 'PagerDuty Alerts',
        },
      ],
    };

    const { unmount } = render(<EditSecretHarness initialSecret={webhookSecret} />);
    const webhookDialog = screen.getByRole('dialog');
    expect(
      within(webhookDialog).getByText(/current version v2 · purpose: webhook signing secret/i),
    ).toBeInTheDocument();
    expect(within(webhookDialog).getByText(/used by 1 alert channel:/i)).toHaveTextContent(
      /PagerDuty Alerts\. Saving a new secret immediately applies to future webhook deliveries without recreating alert channels\./i,
    );
    unmount();

    const unusedSmtpSecret: SecretRef = {
      ...webhookSecret,
      id: '00000000-0000-4000-8030-000000000002',
      name: 'relay-smtp-pass',
      purpose: 'smtp_credential',
      used_by: [],
    };
    const smtpRender = render(<EditSecretHarness initialSecret={unusedSmtpSecret} />);
    const smtpDialog = screen.getByRole('dialog');
    expect(
      within(smtpDialog).getByText(/current version v2 · purpose: smtp relay credential/i),
    ).toBeInTheDocument();
    expect(
      within(smtpDialog).getByText(/not currently referenced by smtp relay settings\./i),
    ).toBeInTheDocument();
    smtpRender.unmount();

    const tokenizationSecret: SecretRef = {
      ...webhookSecret,
      id: '00000000-0000-4000-8030-000000000003',
      name: 'patient-token-key',
      purpose: 'tokenization',
      used_by: [
        {
          resource_kind: 'policy',
          resource_id: 'pol-1',
          resource_name: 'Clinical De-ID Policy',
        },
      ],
    };
    render(<EditSecretHarness initialSecret={tokenizationSecret} />);
    const tokenDialog = screen.getByRole('dialog');
    expect(
      within(tokenDialog).getByText(/current version v2 · purpose: tokenization key/i),
    ).toBeInTheDocument();
    expect(within(tokenDialog).getByText(/used by 1 policy:/i)).toHaveTextContent(
      /Clinical De-ID Policy\. Renaming updates the logical label only; server-generated key material and dependent policies remain unchanged\./i,
    );
    expect(within(tokenDialog).getByText(/key material for/i)).toHaveTextContent(
      /Key material for Tokenization key is generated on the server and cannot be overwritten manually\./i,
    );
  });

  it('keeps an empty role="status" node mounted before server changes and populates the same node when the secret updates externally', () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <EditSecretDialog secret={CONNECTION_CRED_SECRET} onClose={vi.fn()} onUpdated={vi.fn()} />
      </QueryClientProvider>,
    );

    const dialog = screen.getByRole('dialog');
    const statusNode = within(dialog).getByRole('status');
    expect(statusNode).toBeEmptyDOMElement();

    rerender(
      <QueryClientProvider client={queryClient}>
        <EditSecretDialog
          secret={{ ...CONNECTION_CRED_SECRET, version: 2 }}
          onClose={vi.fn()}
          onUpdated={vi.fn()}
        />
      </QueryClientProvider>,
    );

    expect(within(dialog).getByRole('status')).toBe(statusNode);
    expect(statusNode).toHaveTextContent(
      /this secret was updated on the server while you were editing \(version is now v2\)/i,
    );
  });

  it('renders provider placeholder, spellCheck=false, Test Reference, and backend-aware labels for all four external backends', async () => {
    const user = userEvent.setup();
    const capturedValidateBodies: Array<Record<string, unknown>> = [];

    server.use(
      http.post(`${API_BASE}/keys/validate-external-ref`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        capturedValidateBodies.push(body);
        return HttpResponse.json({
          storage_backend: body.storage_backend,
          valid: true,
          syntax_valid: true,
          readable: true,
          message: `Verified in ${String(body.storage_backend)}.`,
          hint: null,
        });
      }),
    );

    for (const backend of EXTERNAL_SECRET_BACKENDS) {
      const externalSecret: SecretRef = {
        id: `sec-ext-${backend.value}`,
        name: `prod-${backend.value}-cred`,
        purpose: 'connection_credential',
        kek_id: `external:${backend.value}`,
        storage_backend: backend.value,
        external_ref: backend.refPlaceholder,
        algorithm: 'external-ref',
        version: 3,
        created_by: 'u-admin',
        created_at: '2026-04-01T00:00:00Z',
        rotated_at: null,
        used_by: [],
      };

      const { unmount } = render(<EditSecretHarness initialSecret={externalSecret} />);
      const dialog = screen.getByRole('dialog');

      expect(
        within(dialog).getByRole('form', { name: 'Edit external secret reference' }),
      ).toBeInTheDocument();
      expect(within(dialog).getByRole('button', { name: 'Save Reference' })).toBeInTheDocument();
      expect(
        within(dialog).queryByRole('button', { name: /save & encrypt/i }),
      ).not.toBeInTheDocument();

      const refInput = within(dialog).getByLabelText(/^external secret reference$/i);
      expect(refInput).toHaveAttribute('placeholder', backend.refPlaceholder);
      expect(refInput).toHaveAttribute('spellcheck', 'false');
      expect(within(dialog).getByText(new RegExp(backend.label, 'i'))).toBeInTheDocument();

      await user.click(within(dialog).getByRole('button', { name: /test reference/i }));
      expect(await within(dialog).findByTestId('external-ref-validation-banner')).toHaveTextContent(
        `Verified in ${backend.value}.`,
      );

      unmount();
    }

    expect(capturedValidateBodies).toHaveLength(EXTERNAL_SECRET_BACKENDS.length);
    for (const [idx, backend] of EXTERNAL_SECRET_BACKENDS.entries()) {
      expect(capturedValidateBodies[idx]).toEqual({
        storage_backend: backend.value,
        external_ref: backend.refPlaceholder,
      });
    }
  });

  it('uses Save Changes when only the external secret name changes and Save Reference when the reference changes', async () => {
    const user = userEvent.setup();
    const awsSecret: SecretRef = {
      id: 'sec-ext-aws-rename',
      name: 'prod-clinical-db-cred',
      purpose: 'connection_credential',
      kek_id: 'external:aws_secrets_manager',
      storage_backend: 'aws_secrets_manager',
      external_ref: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:prod/db-cred',
      algorithm: 'external-ref',
      version: 3,
      created_by: 'u-admin',
      created_at: '2026-04-01T00:00:00Z',
      rotated_at: null,
      used_by: [],
    };

    render(<EditSecretHarness initialSecret={awsSecret} />);
    const dialog = screen.getByRole('dialog');

    // Initial state displays Save Reference.
    expect(within(dialog).getByRole('button', { name: 'Save Reference' })).toBeInTheDocument();

    // Changing only the name switches the primary label to Save Changes.
    const nameInput = within(dialog).getByLabelText(/secret name/i);
    await user.clear(nameInput);
    await user.paste('prod-clinical-db-cred-v2');
    expect(within(dialog).getByRole('button', { name: 'Save Changes' })).toBeInTheDocument();

    // Changing the external reference switches the primary label back to Save Reference.
    const refInput = within(dialog).getByLabelText(/^external secret reference$/i);
    await user.clear(refInput);
    await user.paste('arn:aws:secretsmanager:us-east-1:123456789012:secret:prod/db-cred-v2');
    expect(within(dialog).getByRole('button', { name: 'Save Reference' })).toBeInTheDocument();
  });

  it('clears prior validation banners on edit and discards stale in-flight Test Reference responses', async () => {
    const user = userEvent.setup();
    const resolvers: Array<(res: Response) => void> = [];
    const awsSecret: SecretRef = {
      id: 'sec-ext-aws-race',
      name: 'prod-clinical-db-cred',
      purpose: 'connection_credential',
      kek_id: 'external:aws_secrets_manager',
      storage_backend: 'aws_secrets_manager',
      external_ref: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:prod/db-cred',
      algorithm: 'external-ref',
      version: 3,
      created_by: 'u-admin',
      created_at: '2026-04-01T00:00:00Z',
      rotated_at: null,
      used_by: [],
    };

    server.use(
      http.post(`${API_BASE}/keys/validate-external-ref`, () => {
        return new Promise<Response>((resolve) => {
          resolvers.push(resolve);
        });
      }),
    );

    render(<EditSecretHarness initialSecret={awsSecret} />);
    const dialog = screen.getByRole('dialog');
    const refInput = within(dialog).getByLabelText(/^external secret reference$/i);
    const testBtn = within(dialog).getByRole('button', { name: /test reference/i });

    // Start first Test Reference request.
    await user.click(testBtn);
    await waitFor(() => {
      expect(resolvers).toHaveLength(1);
    });
    expect(testBtn).toHaveAttribute('aria-busy', 'true');

    // Edit externalRef while first request is still in flight -> clears pending state and invalidates request #1.
    await user.clear(refInput);
    await user.paste('arn:aws:secretsmanager:us-east-1:123456789012:secret:prod/db-cred-new');
    expect(testBtn).not.toHaveAttribute('aria-busy');

    // Resolve stale request #1 -> must be ignored (no banner shown).
    resolvers[0]!(
      HttpResponse.json({
        storage_backend: 'aws_secrets_manager',
        valid: true,
        syntax_valid: true,
        readable: true,
        message: 'Stale response from old ARN.',
        hint: null,
      }),
    );
    await Promise.resolve();
    expect(within(dialog).queryByTestId('external-ref-validation-banner')).not.toBeInTheDocument();

    // Run Test Reference for the new ARN and verify banner appears, then disappears on subsequent edit.
    await user.click(testBtn);
    await waitFor(() => {
      expect(resolvers).toHaveLength(2);
    });
    resolvers[1]!(
      HttpResponse.json({
        storage_backend: 'aws_secrets_manager',
        valid: true,
        syntax_valid: true,
        readable: true,
        message: 'Verified new ARN.',
        hint: null,
      }),
    );
    expect(await within(dialog).findByTestId('external-ref-validation-banner')).toHaveTextContent(
      'Verified new ARN.',
    );

    await user.type(refInput, '-v2');
    expect(within(dialog).queryByTestId('external-ref-validation-banner')).not.toBeInTheDocument();

    // Start request #3 and close the dialog before it resolves -> stale response is discarded on unmount.
    await user.click(testBtn);
    await waitFor(() => {
      expect(resolvers).toHaveLength(3);
    });
    await user.click(within(dialog).getByRole('button', { name: /^cancel$/i }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    resolvers[2]!(
      HttpResponse.json({
        storage_backend: 'aws_secrets_manager',
        valid: true,
        syntax_valid: true,
        readable: true,
        message: 'Response after dialog closed.',
        hint: null,
      }),
    );
    await Promise.resolve();

    // Reopen dialog -> clean state with no stale banner.
    await user.click(screen.getByRole('button', { name: /reopen edit modal/i }));
    const reopened = screen.getByRole('dialog');
    expect(
      within(reopened).queryByTestId('external-ref-validation-banner'),
    ).not.toBeInTheDocument();
  });

  it('allows non-blocking Save Reference during emergency rotations even when Test Reference returns a warning', async () => {
    const user = userEvent.setup();
    const sealSpy = vi.spyOn(secretEnvelope, 'sealSecretForUpdate');
    const capturedBodies: Array<Record<string, unknown>> = [];
    const onUpdated = vi.fn();
    const awsSecret: SecretRef = {
      id: 'sec-ext-aws-emergency',
      name: 'prod-clinical-db-cred',
      purpose: 'connection_credential',
      kek_id: 'external:aws_secrets_manager',
      storage_backend: 'aws_secrets_manager',
      external_ref: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:prod/db-cred',
      algorithm: 'external-ref',
      version: 3,
      created_by: 'u-admin',
      created_at: '2026-04-01T00:00:00Z',
      rotated_at: null,
      used_by: [],
    };

    server.use(
      http.post(`${API_BASE}/keys/validate-external-ref`, () =>
        HttpResponse.json({
          storage_backend: 'aws_secrets_manager',
          valid: false,
          syntax_valid: true,
          readable: false,
          message: 'Remote secret manager endpoint temporarily unreachable.',
          hint: 'You can still save the reference during emergency rotation.',
        }),
      ),
      http.patch(`${API_BASE}/keys/:id`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        capturedBodies.push(body);
        return HttpResponse.json({
          ...awsSecret,
          external_ref:
            typeof body.external_ref === 'string' ? body.external_ref : awsSecret.external_ref,
          version: 4,
          rotated_at: new Date().toISOString(),
        });
      }),
    );

    render(<EditSecretHarness initialSecret={awsSecret} onUpdated={onUpdated} />);
    const dialog = screen.getByRole('dialog');

    const refInput = within(dialog).getByLabelText(/^external secret reference$/i);
    await user.clear(refInput);
    const emergencyArn =
      'arn:aws:secretsmanager:us-east-1:123456789012:secret:prod/db-cred-emergency';
    await user.paste(emergencyArn);

    await user.click(within(dialog).getByRole('button', { name: /test reference/i }));
    expect(await within(dialog).findByTestId('external-ref-validation-banner')).toHaveTextContent(
      /remote secret manager endpoint temporarily unreachable/i,
    );

    await user.click(within(dialog).getByLabelText(/update reason/i));
    await user.paste('Emergency credential failover');
    await user.click(within(dialog).getByRole('button', { name: 'Save Reference' }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    expect(sealSpy).not.toHaveBeenCalled();
    expect(capturedBodies).toHaveLength(1);
    expect(capturedBodies[0]).toMatchObject({
      name: null,
      external_ref: emergencyArn,
      pqc_encrypted_secret: null,
      reason: 'Emergency credential failover',
    });
    expect(onUpdated).toHaveBeenCalledWith(
      expect.objectContaining({ version: 4, external_ref: emergencyArn }),
      true,
    );
  });
});
