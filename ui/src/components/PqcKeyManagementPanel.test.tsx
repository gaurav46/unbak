import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import type { PqcPublicKeysResponse } from '../api/types';
import { SessionProvider } from '../context/SessionContext';
import { issueMockSession } from '../mocks/handlers';
import { server } from '../mocks/server';
import { PqcKeyManagementPanel } from './PqcKeyManagementPanel';

function renderPanel(username = 'casey.admin') {
  const session = issueMockSession(username);
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });

  return render(
    <QueryClientProvider client={queryClient}>
      <SessionProvider initialSession={session}>
        <main id="main-content" tabIndex={-1}>
          <PqcKeyManagementPanel />
        </main>
      </SessionProvider>
    </QueryClientProvider>,
  );
}

const SAMPLE_ROTATED_KEYS: PqcPublicKeysResponse = {
  credential_kem: {
    key_id: 'pqc-kem-v2',
    purpose: 'credential_kem',
    algorithm: 'ML-KEM-768',
    standard: 'NIST FIPS 203',
    public_key_b64: 'AAAA',
    fingerprint_sha256: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    created_at: '2026-02-01T00:00:00Z',
    rotated_at: null,
    active: true,
  },
  audit_signing: {
    key_id: 'pqc-audit-v2',
    purpose: 'audit_signing',
    algorithm: 'ML-DSA-65',
    standard: 'NIST FIPS 204',
    public_key_b64: 'BBBB',
    fingerprint_sha256: 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
    created_at: '2026-02-01T00:00:00Z',
    rotated_at: null,
    active: true,
  },
  token_signing: {
    key_id: 'pqc-token-v2',
    purpose: 'token_signing',
    algorithm: 'ML-DSA-65',
    standard: 'NIST FIPS 204',
    public_key_b64: 'CCCC',
    fingerprint_sha256: '1111111111111111111111111111111111111111111111111111111111111111',
    created_at: '2026-02-01T00:00:00Z',
    rotated_at: null,
    active: true,
  },
  retired_signing_keys: [
    {
      key_id: 'pqc-audit-v1',
      purpose: 'audit_signing',
      algorithm: 'ML-DSA-65',
      standard: 'NIST FIPS 204',
      public_key_b64: 'DDDD',
      fingerprint_sha256: '2222222222222222222222222222222222222222222222222222222222222222',
      created_at: '2026-01-01T00:00:00Z',
      rotated_at: '2026-02-01T00:00:00Z',
      active: false,
    },
  ],
};

describe('PqcKeyManagementPanel', () => {
  it('renders semantic h2 card headings and groups rotation checkboxes in a fieldset with legend', async () => {
    renderPanel();

    const activeSection = await screen.findByRole('region', {
      name: 'Active post-quantum keys',
    });

    expect(
      within(activeSection).getByRole('heading', {
        name: 'Credential Encapsulation',
        level: 2,
      }),
    ).toBeInTheDocument();
    expect(
      within(activeSection).getByRole('heading', {
        name: 'Audit Log Signing',
        level: 2,
      }),
    ).toBeInTheDocument();
    expect(
      within(activeSection).getByRole('heading', {
        name: 'Bearer Token Signing',
        level: 2,
      }),
    ).toBeInTheDocument();

    const form = screen.getByRole('form', { name: 'Rotate post-quantum keys' });
    const keyFamiliesGroup = within(form).getByRole('group', {
      name: 'Key families to rotate',
    });
    expect(keyFamiliesGroup.tagName).toBe('FIELDSET');

    const kemCheckbox = within(keyFamiliesGroup).getByRole('checkbox', {
      name: /rotate ml-kem-768/i,
    });
    const dsaCheckbox = within(keyFamiliesGroup).getByRole('checkbox', {
      name: /rotate ml-dsa-65/i,
    });
    expect(kemCheckbox).toBeChecked();
    expect(dsaCheckbox).toBeChecked();
  });

  it('exposes title and aria-describedby disabledReason when both key families are unchecked', async () => {
    const user = userEvent.setup();
    renderPanel();

    const form = await screen.findByRole('form', { name: 'Rotate post-quantum keys' });
    const kemCheckbox = within(form).getByRole('checkbox', { name: /rotate ml-kem-768/i });
    const dsaCheckbox = within(form).getByRole('checkbox', { name: /rotate ml-dsa-65/i });
    const rotateBtn = within(form).getByRole('button', { name: 'Rotate PQC keys' });

    expect(rotateBtn).toBeEnabled();
    expect(rotateBtn).not.toHaveAttribute('title');
    expect(rotateBtn).not.toHaveAttribute('aria-describedby');

    await user.click(kemCheckbox);
    await user.click(dsaCheckbox);

    expect(rotateBtn).not.toBeDisabled();
    expect(rotateBtn).toHaveAttribute('aria-disabled', 'true');
    expect(rotateBtn).not.toHaveAttribute('title');
    expect(rotateBtn).toHaveAttribute('aria-describedby');
    expect(rotateBtn).toHaveAccessibleDescription('Select at least one key family to rotate.');

    await user.click(kemCheckbox);

    expect(rotateBtn).toBeEnabled();
    expect(rotateBtn).not.toHaveAttribute('title');
    expect(rotateBtn).not.toHaveAttribute('aria-describedby');
  });

  it('renders h4 subsection headings under the h3 modal title and preserves pending soft-disabled behavior', async () => {
    const user = userEvent.setup();
    const pendingRotate: { resolve: ((value: PqcPublicKeysResponse) => void) | null } = {
      resolve: null,
    };
    let capturedPayload: Record<string, unknown> | null = null;

    server.use(
      http.post(`${API_BASE}/crypto/pqc-keys/rotate`, async ({ request }) => {
        capturedPayload = (await request.json()) as Record<string, unknown>;
        const result = await new Promise<PqcPublicKeysResponse>((resolve) => {
          pendingRotate.resolve = resolve;
        });
        return HttpResponse.json(result);
      }),
    );

    renderPanel();

    const reasonInput = await screen.findByLabelText(/rotation justification/i);
    await user.type(reasonInput, 'Quarterly scheduled rotation');
    await user.click(screen.getByRole('button', { name: 'Rotate PQC keys' }));

    const dialog = await screen.findByRole('dialog', {
      name: 'Confirm Global Post-Quantum Key Rotation',
    });

    expect(
      within(dialog).getByRole('heading', {
        name: 'Confirm Global Post-Quantum Key Rotation',
        level: 3,
      }),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByRole('heading', {
        name: 'Selected keypairs',
        level: 4,
      }),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByRole('heading', {
        name: 'Audit justification',
        level: 4,
      }),
    ).toBeInTheDocument();

    await user.click(within(dialog).getByRole('button', { name: 'Confirm PQC Rotation' }));

    await waitFor(() => {
      expect(capturedPayload).toEqual({
        reason: 'Quarterly scheduled rotation',
        rotate_kem: true,
        rotate_signing: true,
      });
    });

    const form = screen.getByRole('form', { name: 'Rotate post-quantum keys' });
    const pendingSubmitBtn = within(form).getByRole('button', { name: 'Rotating…' });
    expect(pendingSubmitBtn).not.toBeDisabled();
    expect(pendingSubmitBtn).toHaveAttribute('aria-disabled', 'true');
    expect(pendingSubmitBtn).toHaveAttribute('aria-busy', 'true');
    expect(pendingSubmitBtn).not.toHaveAttribute('title');
    expect(pendingSubmitBtn).not.toHaveAttribute('aria-describedby');

    pendingRotate.resolve?.(SAMPLE_ROTATED_KEYS);

    expect(
      await screen.findByRole('heading', {
        name: 'Retired ML-DSA-65 Verifying Keys (1)',
        level: 2,
      }),
    ).toBeInTheDocument();
  });

  it('shows read-only PQC key posture without dirty guard and replaces the rotation form with a platform-admin scope note for workspace admins', async () => {
    const baseSession = issueMockSession('casey.admin');
    const workspaceAdminSession = {
      ...baseSession,
      user: {
        ...baseSession.user,
        username: 'alex.workspace-admin',
        is_platform_admin: false,
        permissions: ['keys:read' as const, 'keys:manage' as const, 'audit:read' as const],
      },
    };
    const registerDirtyGuard = vi.fn();
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={workspaceAdminSession}>
          <main id="main-content" tabIndex={-1}>
            <PqcKeyManagementPanel onRegisterDirtyGuard={registerDirtyGuard} />
          </main>
        </SessionProvider>
      </QueryClientProvider>,
    );

    const activeSection = await screen.findByRole('region', {
      name: 'Active post-quantum keys',
    });
    expect(activeSection).toBeVisible();
    expect(
      screen.queryByRole('form', { name: 'Rotate post-quantum keys' }),
    ).not.toBeInTheDocument();
    const scopeNote = screen.getByRole('note');
    expect(scopeNote).toHaveTextContent(/platform administrator access required/i);
    expect(scopeNote).toHaveTextContent(/read-only visibility/i);
    expect(registerDirtyGuard).toHaveBeenCalledWith(null);
    expect(registerDirtyGuard.mock.calls.every(([guard]) => guard === null)).toBe(true);
  });
});
