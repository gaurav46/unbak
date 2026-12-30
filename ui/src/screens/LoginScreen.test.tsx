import { focusManager } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { API_BASE, SERVER_UNREACHABLE_MESSAGE, apiCall, setBearerToken } from '../api/client';
import { issueMockSession } from '../mocks/handlers';
import { server } from '../mocks/server';

const PQC_KEYS_URL = `${API_BASE}/crypto/pqc-keys`;
const PQC_CHALLENGE_URL = `${API_BASE}/crypto/pqc-challenge`;
const OIDC_STATUS_URL = `${API_BASE}/auth/oidc/status`;
const SIGNUP_STATUS_URL = `${API_BASE}/auth/signup/status`;

describe('LoginScreen', () => {
  afterEach(() => {
    window.history.replaceState(null, '', '/');
  });
  it('shows neutral loading status and disables Sign in until the PQC key loads', async () => {
    let releaseKeys!: () => void;
    const keysGate = new Promise<void>((resolve) => {
      releaseKeys = resolve;
    });

    server.use(
      http.get(PQC_KEYS_URL, async ({ request }) => {
        await keysGate;
        return HttpResponse.json(
          {
            credential_kem: {
              algorithm: 'ML-KEM-768',
              key_id: 'kem-2026-01',
              public_key_b64: 'AAAA',
              fingerprint_sha256: '0123456789abcdef0123456789abcdef',
            },
            audit_signature: {
              algorithm: 'ML-DSA-65',
              key_id: 'dsa-2026-01',
              public_key_b64: 'BBBB',
              fingerprint_sha256: 'fedcba9876543210fedcba9876543210',
            },
          },
          { status: 200, headers: { 'X-Seen': request.method } },
        );
      }),
    );

    render(<App />);

    const statusRegion = await screen.findByRole('region', { name: /sign-in security status/i });
    expect(statusRegion).toHaveClass('bg-slate-50');
    expect(within(statusRegion).getByRole('status')).toHaveTextContent(
      /connecting to unbak-server/i,
    );
    expect(statusRegion).toHaveTextContent(/preparing encrypted sign-in/i);
    expect(statusRegion).not.toHaveTextContent(/encrypted sign-in active/i);
    expect(screen.getByRole('button', { name: /sign in/i })).toBeDisabled();

    releaseKeys();

    await waitFor(() => {
      expect(statusRegion).toHaveTextContent(/encrypted sign-in active/i);
    });
    expect(statusRegion).toHaveClass('bg-emerald-50');
    expect(statusRegion).not.toHaveTextContent(/kem-2026-01/);
    const detailsToggle = within(statusRegion).getByRole('button', { name: /security details/i });
    expect(detailsToggle).toHaveAttribute('aria-expanded', 'false');
    await userEvent.setup().click(detailsToggle);
    expect(detailsToggle).toHaveAttribute('aria-expanded', 'true');
    expect(statusRegion).toHaveTextContent(/kem-2026-01/);
    expect(screen.getByRole('button', { name: /sign in/i })).toBeEnabled();
  });

  it('shows an offline alert with Retry, disables Retry while refetching, and recovers when the server comes back', async () => {
    const user = userEvent.setup();
    let offline = true;
    let releaseRetry: (() => void) | null = null;

    server.use(
      http.get(PQC_KEYS_URL, async () => {
        if (offline) {
          return new HttpResponse('Bad Gateway', {
            status: 502,
            headers: { 'Content-Type': 'text/plain' },
          });
        }
        if (releaseRetry === null) {
          await new Promise<void>((resolve) => {
            releaseRetry = resolve;
          });
        }
        return HttpResponse.json({
          credential_kem: {
            algorithm: 'ML-KEM-768',
            key_id: 'kem-recovered',
            public_key_b64: 'AAAA',
            fingerprint_sha256: '0123456789abcdef0123456789abcdef',
          },
          audit_signature: {
            algorithm: 'ML-DSA-65',
            key_id: 'dsa-recovered',
            public_key_b64: 'BBBB',
            fingerprint_sha256: 'fedcba9876543210fedcba9876543210',
          },
        });
      }),
    );

    render(<App />);

    const statusRegion = await screen.findByRole('region', {
      name: /sign-in security status/i,
    });
    await waitFor(() => {
      expect(within(statusRegion).getByRole('alert')).toHaveTextContent(/server unreachable/i);
    });
    expect(statusRegion).toHaveClass('bg-rose-50');
    expect(statusRegion).toHaveTextContent(
      /cannot reach unbak-server to fetch the encryption key/i,
    );
    expect(screen.getByRole('button', { name: /sign in/i })).toBeDisabled();

    // Bring the server back, click Retry, and verify the Retrying… disabled state before recovery.
    offline = false;
    await user.click(within(statusRegion).getByRole('button', { name: /^retry$/i }));

    await waitFor(() => {
      const retryingButton = within(statusRegion).getByRole('button', { name: /retrying…/i });
      expect(retryingButton).toBeDisabled();
    });

    releaseRetry!();

    await waitFor(() => {
      expect(statusRegion).toHaveTextContent(/encrypted sign-in active/i);
    });
    expect(statusRegion).toHaveClass('bg-emerald-50');
    await user.click(within(statusRegion).getByRole('button', { name: /security details/i }));
    expect(statusRegion).toHaveTextContent(/kem-recovered/);
    expect(screen.getByRole('button', { name: /sign in/i })).toBeEnabled();
  });

  it('recovers automatically on window focus when the server becomes reachable', async () => {
    let offline = true;

    server.use(
      http.get(PQC_KEYS_URL, () => {
        if (offline) {
          return new HttpResponse(null, { status: 502 });
        }
        return HttpResponse.json({
          credential_kem: {
            algorithm: 'ML-KEM-768',
            key_id: 'kem-focus-recovered',
            public_key_b64: 'AAAA',
            fingerprint_sha256: '0123456789abcdef0123456789abcdef',
          },
          audit_signature: {
            algorithm: 'ML-DSA-65',
            key_id: 'dsa-focus-recovered',
            public_key_b64: 'BBBB',
            fingerprint_sha256: 'fedcba9876543210fedcba9876543210',
          },
        });
      }),
    );

    render(<App />);

    const statusRegion = await screen.findByRole('region', { name: /sign-in security status/i });
    await waitFor(() => {
      expect(within(statusRegion).getByRole('alert')).toHaveTextContent(/server unreachable/i);
    });

    offline = false;
    focusManager.setFocused(false);
    focusManager.setFocused(true);

    await waitFor(() => {
      expect(statusRegion).toHaveTextContent(/encrypted sign-in active/i);
    });
    await userEvent
      .setup()
      .click(within(statusRegion).getByRole('button', { name: /security details/i }));
    expect(statusRegion).toHaveTextContent(/kem-focus-recovered/);
    expect(screen.getByRole('button', { name: /sign in/i })).toBeEnabled();
  });

  it('shows the formatted offline message in the form alert on mid-submit disconnect and clears it when retry succeeds', async () => {
    const user = userEvent.setup();

    render(<App />);

    const statusRegion = await screen.findByRole('region', { name: /sign-in security status/i });
    await waitFor(() => {
      expect(statusRegion).toHaveTextContent(/encrypted sign-in active/i);
    });

    await user.type(screen.getByLabelText(/username/i), 'casey.admin');
    await user.type(screen.getByLabelText(/password/i), 'demo-password');

    // Simulate unbak-server going offline right before submit.
    server.use(
      http.get(
        PQC_KEYS_URL,
        () =>
          new HttpResponse('<html>502 Bad Gateway</html>', {
            status: 502,
            headers: { 'Content-Type': 'text/html' },
          }),
      ),
      http.post(PQC_CHALLENGE_URL, () => new HttpResponse(null, { status: 502 })),
    );

    await user.click(screen.getByRole('button', { name: /sign in/i }));

    const form = screen.getByRole('form', { name: /sign in/i });
    await waitFor(() => {
      expect(within(form).getByRole('alert')).toHaveTextContent(SERVER_UNREACHABLE_MESSAGE);
    });

    await waitFor(() => {
      expect(within(statusRegion).getByRole('alert')).toHaveTextContent(/server unreachable/i);
    });

    // Server recovers -> clicking Retry clears the stale form submit error.
    server.resetHandlers();
    await user.click(within(statusRegion).getByRole('button', { name: /^retry$/i }));

    await waitFor(() => {
      expect(statusRegion).toHaveTextContent(/encrypted sign-in active/i);
    });
    expect(within(form).queryByRole('alert')).not.toBeInTheDocument();
  });

  it('renders username and password with TextInput border-outline and exposes aria-busy on ActionButton while signing in', async () => {
    const user = userEvent.setup();
    let releaseChallenge!: () => void;
    const challengeGate = new Promise<void>((resolve) => {
      releaseChallenge = resolve;
    });

    server.use(
      http.post(PQC_CHALLENGE_URL, async () => {
        await challengeGate;
        return HttpResponse.json(
          { error: { code: 'invalid_credentials', message: 'Invalid credentials' } },
          { status: 401 },
        );
      }),
    );

    render(<App />);
    const statusRegion = await screen.findByRole('region', { name: /sign-in security status/i });
    await waitFor(() => {
      expect(statusRegion).toHaveTextContent(/encrypted sign-in active/i);
    });

    const usernameInput = screen.getByLabelText(/username/i);
    const passwordInput = screen.getByLabelText(/password/i);
    expect(usernameInput).toHaveClass('border-outline');
    expect(passwordInput).toHaveClass('border-outline');

    await user.type(usernameInput, 'casey.admin');
    await user.type(passwordInput, 'demo-password');
    await user.click(screen.getByRole('button', { name: /^sign in$/i }));

    const pendingBtn = await screen.findByRole('button', { name: /signing in…/i });
    expect(pendingBtn).toHaveAttribute('aria-disabled', 'true');
    expect(pendingBtn).toHaveAttribute('aria-busy', 'true');

    releaseChallenge();
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /^sign in$/i })).toBeEnabled();
    });
  });

  it('shows the amber secure-context blocker banner, disables Sign in, and sends zero auth/challenge requests when crypto.subtle is unavailable', async () => {
    const user = userEvent.setup();
    let challengeCalls = 0;
    let loginCalls = 0;

    server.use(
      http.get(PQC_KEYS_URL, () =>
        HttpResponse.json({
          credential_kem: {
            algorithm: 'ML-KEM-768',
            key_id: 'kem-2026-01',
            public_key_b64: 'AAAA',
            fingerprint_sha256: '0123456789abcdef0123456789abcdef',
          },
          audit_signature: {
            algorithm: 'ML-DSA-65',
            key_id: 'dsa-2026-01',
            public_key_b64: 'BBBB',
            fingerprint_sha256: 'fedcba9876543210fedcba9876543210',
          },
        }),
      ),
      http.post(PQC_CHALLENGE_URL, () => {
        challengeCalls += 1;
        return HttpResponse.json({ challenge: 'unused', key_id: 'kem-2026-01' });
      }),
      http.post(`${API_BASE}/auth/login`, () => {
        loginCalls += 1;
        return HttpResponse.json({}, { status: 401 });
      }),
    );

    vi.stubGlobal('crypto', {
      getRandomValues: globalThis.crypto.getRandomValues.bind(globalThis.crypto),
      subtle: undefined,
    });
    try {
      render(<App />);

      const statusRegion = await screen.findByRole('region', { name: /sign-in security status/i });
      expect(statusRegion).toHaveClass('bg-amber-50');
      expect(statusRegion).not.toHaveClass('bg-emerald-50');
      expect(statusRegion).not.toHaveTextContent(/encrypted sign-in active/i);

      const alert = within(statusRegion).getByRole('alert');
      expect(alert).toHaveTextContent(/secure connection required/i);
      expect(alert).toHaveTextContent(/browser encryption is unavailable/i);
      expect(within(alert).queryByRole('button', { name: /^copy$/i })).not.toBeInTheDocument();
      expect(statusRegion).toHaveTextContent(/open this console over https/i);
      expect(statusRegion).toHaveTextContent(/http:\/\/localhost:5173/i);
      expect(statusRegion).toHaveTextContent(/ssh -L 5173:localhost:5173 <host>/i);
      expect(within(statusRegion).getByRole('button', { name: /^copy$/i })).toBeEnabled();

      await user.type(screen.getByLabelText(/username/i), 'casey.admin');
      await user.type(screen.getByLabelText(/password/i), 'demo-password');

      const signInBtn = screen.getByRole('button', { name: /^sign in$/i });
      expect(signInBtn).toBeDisabled();

      // Submitting the form via keyboard Enter also sends zero requests and surfaces no TypeError.
      await user.keyboard('{Enter}');
      expect(challengeCalls).toBe(0);
      expect(loginCalls).toBe(0);
      const form = screen.getByRole('form', { name: /sign in/i });
      expect(within(form).queryByRole('alert')).not.toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('sends a single PQC key request on initial offline load and on each manual Retry without retry backoff', async () => {
    const user = userEvent.setup();
    let pqcKeyRequests = 0;

    server.use(
      http.get(PQC_KEYS_URL, () => {
        pqcKeyRequests += 1;
        return new HttpResponse('Bad Gateway', {
          status: 502,
          headers: { 'Content-Type': 'text/plain' },
        });
      }),
    );

    render(<App />);

    const statusRegion = await screen.findByRole('region', { name: /sign-in security status/i });
    await waitFor(() => {
      expect(within(statusRegion).getByRole('alert')).toHaveTextContent(/server unreachable/i);
    });
    expect(pqcKeyRequests).toBe(1);

    const retryButton = within(statusRegion).getByRole('button', { name: /^retry$/i });
    expect(retryButton).toBeEnabled();
    await user.click(retryButton);

    await waitFor(() => {
      expect(within(statusRegion).getByRole('button', { name: /^retry$/i })).toBeEnabled();
    });
    expect(pqcKeyRequests).toBe(2);
  });

  it('immediately replaces the active-encryption banner on mid-submit disconnect and sends one PQC key refetch', async () => {
    const user = userEvent.setup();
    let pqcKeyRequests = 0;
    let releaseDisconnectRefetch!: () => void;
    const disconnectRefetchGate = new Promise<void>((resolve) => {
      releaseDisconnectRefetch = resolve;
    });
    let offline = false;

    server.use(
      http.get(PQC_KEYS_URL, async () => {
        pqcKeyRequests += 1;
        if (offline) {
          await disconnectRefetchGate;
          return new HttpResponse('Bad Gateway', {
            status: 502,
            headers: { 'Content-Type': 'text/plain' },
          });
        }
        return HttpResponse.json({
          credential_kem: {
            algorithm: 'ML-KEM-768',
            key_id: 'kem-2026-01',
            public_key_b64: 'AAAA',
            fingerprint_sha256: '0123456789abcdef0123456789abcdef',
          },
          audit_signature: {
            algorithm: 'ML-DSA-65',
            key_id: 'dsa-2026-01',
            public_key_b64: 'BBBB',
            fingerprint_sha256: 'fedcba9876543210fedcba9876543210',
          },
        });
      }),
    );

    render(<App />);

    const statusRegion = await screen.findByRole('region', { name: /sign-in security status/i });
    await waitFor(() => {
      expect(statusRegion).toHaveTextContent(/encrypted sign-in active/i);
    });
    expect(pqcKeyRequests).toBe(1);

    await user.type(screen.getByLabelText(/username/i), 'casey.admin');
    await user.type(screen.getByLabelText(/password/i), 'demo-password');

    offline = true;
    server.use(http.post(PQC_CHALLENGE_URL, () => new HttpResponse(null, { status: 502 })));

    await user.click(screen.getByRole('button', { name: /^sign in$/i }));

    // Offline banner replaces the active-encryption banner immediately while the single refetch is still in flight.
    await waitFor(() => {
      expect(within(statusRegion).getByRole('alert')).toHaveTextContent(/server unreachable/i);
    });
    expect(statusRegion).not.toHaveTextContent(/encrypted sign-in active/i);
    expect(within(statusRegion).getByRole('button', { name: /retrying…/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /^sign in$/i })).toBeDisabled();

    releaseDisconnectRefetch();

    await waitFor(() => {
      expect(within(statusRegion).getByRole('button', { name: /^retry$/i })).toBeEnabled();
    });
    // 1 initial load + 1 login() key fetch + 1 disconnect refetch (zero automatic retries).
    expect(pqcKeyRequests).toBe(3);
    expect(within(statusRegion).getByRole('alert')).toHaveTextContent(/server unreachable/i);
  });

  it('restores the active-encryption banner and clears the submit error when a brief mid-submit blip recovers during refetch', async () => {
    const user = userEvent.setup();
    let pqcKeyRequests = 0;
    let releaseDisconnectRefetch!: () => void;
    const disconnectRefetchGate = new Promise<void>((resolve) => {
      releaseDisconnectRefetch = resolve;
    });
    let holdNextKeysFetch = false;

    server.use(
      http.get(PQC_KEYS_URL, async () => {
        pqcKeyRequests += 1;
        if (holdNextKeysFetch) {
          await disconnectRefetchGate;
        }
        return HttpResponse.json({
          credential_kem: {
            algorithm: 'ML-KEM-768',
            key_id: 'kem-2026-01',
            public_key_b64: 'AAAA',
            fingerprint_sha256: '0123456789abcdef0123456789abcdef',
          },
          audit_signature: {
            algorithm: 'ML-DSA-65',
            key_id: 'dsa-2026-01',
            public_key_b64: 'BBBB',
            fingerprint_sha256: 'fedcba9876543210fedcba9876543210',
          },
        });
      }),
    );

    render(<App />);

    const statusRegion = await screen.findByRole('region', { name: /sign-in security status/i });
    await waitFor(() => {
      expect(statusRegion).toHaveTextContent(/encrypted sign-in active/i);
    });

    await user.type(screen.getByLabelText(/username/i), 'casey.admin');
    await user.type(screen.getByLabelText(/password/i), 'demo-password');

    holdNextKeysFetch = true;
    server.use(http.post(PQC_CHALLENGE_URL, () => new HttpResponse(null, { status: 502 })));

    await user.click(screen.getByRole('button', { name: /^sign in$/i }));

    const form = screen.getByRole('form', { name: /sign in/i });
    await waitFor(() => {
      expect(within(statusRegion).getByRole('alert')).toHaveTextContent(/server unreachable/i);
    });
    expect(within(form).getByRole('alert')).toHaveTextContent(SERVER_UNREACHABLE_MESSAGE);

    releaseDisconnectRefetch();

    await waitFor(() => {
      expect(statusRegion).toHaveTextContent(/encrypted sign-in active/i);
    });
    expect(within(form).queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^sign in$/i })).toBeEnabled();
    // 1 initial load + 1 login() key fetch + 1 disconnect refetch.
    expect(pqcKeyRequests).toBe(3);
  });

  it('shows a Server unreachable alert with Retry in the forgot-password panel when status returns 503 and recovers on retry', async () => {
    const user = userEvent.setup();
    let statusCalls = 0;
    let statusResponse: 'error' | 'smtp_disabled' | 'smtp_enabled' = 'error';

    server.use(
      http.get(`${API_BASE}/auth/password-reset/status`, () => {
        statusCalls += 1;
        if (statusResponse === 'error') {
          return new HttpResponse('Service Unavailable', {
            status: 503,
            headers: { 'Content-Type': 'text/plain' },
          });
        }
        return HttpResponse.json({
          smtp_configured: statusResponse === 'smtp_enabled',
          available: statusResponse === 'smtp_enabled',
        });
      }),
    );

    render(<App />);
    await screen.findByRole('button', { name: /forgot password/i });
    await user.click(screen.getByRole('button', { name: /forgot password/i }));

    const resetSection = screen.getByRole('region', { name: /reset password/i });
    await waitFor(() => {
      expect(within(resetSection).getByRole('alert')).toHaveTextContent(
        /unable to check password reset availability/i,
      );
    });
    expect(
      within(resetSection).queryByRole('form', { name: /request password reset/i }),
    ).not.toBeInTheDocument();
    expect(
      within(resetSection).queryByRole('button', { name: /send reset link/i }),
    ).not.toBeInTheDocument();
    expect(statusCalls).toBe(1);

    // Retry recovers to the email reset form when SMTP is configured.
    statusResponse = 'smtp_enabled';
    await user.click(within(resetSection).getByRole('button', { name: /^retry$/i }));

    await waitFor(() => {
      expect(
        within(resetSection).getByRole('form', { name: /request password reset/i }),
      ).toBeInTheDocument();
    });
    expect(within(resetSection).queryByRole('alert')).not.toBeInTheDocument();
    expect(within(resetSection).getByRole('button', { name: /send reset link/i })).toBeEnabled();
    expect(statusCalls).toBe(2);

    // Close and reopen while failing, then recover to the SMTP-disabled notice.
    statusResponse = 'error';
    await user.click(within(resetSection).getByRole('button', { name: /back to sign in/i }));
    await user.click(screen.getByRole('button', { name: /forgot password/i }));

    const reopenedSection = screen.getByRole('region', { name: /reset password/i });
    await waitFor(() => {
      expect(within(reopenedSection).getByRole('alert')).toHaveTextContent(
        /unable to check password reset availability/i,
      );
    });

    statusResponse = 'smtp_disabled';
    await user.click(within(reopenedSection).getByRole('button', { name: /^retry$/i }));

    await waitFor(() => {
      expect(
        within(reopenedSection).getByText(/self-service email reset is not enabled/i),
      ).toBeInTheDocument();
    });
    expect(within(reopenedSection).queryByRole('alert')).not.toBeInTheDocument();
  });

  it('moves focus to the reset heading when opening Forgot password and returns focus to the trigger when closing', async () => {
    const user = userEvent.setup();

    render(<App />);

    const statusRegion = await screen.findByRole('region', { name: /sign-in security status/i });
    await waitFor(() => {
      expect(statusRegion).toHaveTextContent(/encrypted sign-in active/i);
    });

    await user.click(screen.getByRole('button', { name: /forgot password\?/i }));

    const resetHeading = screen.getByRole('heading', { name: /reset your password/i });
    expect(resetHeading).toHaveAttribute('tabindex', '-1');
    expect(resetHeading).toHaveFocus();

    await user.click(screen.getByRole('button', { name: /back to sign in/i }));

    expect(screen.getByRole('button', { name: /forgot password\?/i })).toHaveFocus();
  });

  it('restores focus to the username input instead of document.body after offline Retry recovers', async () => {
    const user = userEvent.setup();
    let offline = true;

    server.use(
      http.get(PQC_KEYS_URL, () => {
        if (offline) {
          return new HttpResponse('Bad Gateway', {
            status: 502,
            headers: { 'Content-Type': 'text/plain' },
          });
        }
        return HttpResponse.json({
          credential_kem: {
            algorithm: 'ML-KEM-768',
            key_id: 'kem-focus-retry',
            public_key_b64: 'AAAA',
            fingerprint_sha256: '0123456789abcdef0123456789abcdef',
          },
          audit_signature: {
            algorithm: 'ML-DSA-65',
            key_id: 'dsa-focus-retry',
            public_key_b64: 'BBBB',
            fingerprint_sha256: 'fedcba9876543210fedcba9876543210',
          },
        });
      }),
    );

    render(<App />);

    const statusRegion = await screen.findByRole('region', {
      name: /sign-in security status/i,
    });
    await waitFor(() => {
      expect(within(statusRegion).getByRole('alert')).toHaveTextContent(/server unreachable/i);
    });

    offline = false;
    await user.click(within(statusRegion).getByRole('button', { name: /^retry$/i }));

    await waitFor(() => {
      expect(statusRegion).toHaveTextContent(/encrypted sign-in active/i);
    });
    expect(document.activeElement).not.toBe(document.body);
    expect(screen.getByLabelText(/username/i)).toHaveFocus();
  });

  it('falls back focus to main when offline Retry recovers while the sign-in form is unmounted', async () => {
    const user = userEvent.setup();
    let offline = true;

    server.use(
      http.get(PQC_KEYS_URL, () => {
        if (offline) {
          return new HttpResponse('Bad Gateway', {
            status: 502,
            headers: { 'Content-Type': 'text/plain' },
          });
        }
        return HttpResponse.json({
          credential_kem: {
            algorithm: 'ML-KEM-768',
            key_id: 'kem-main-fallback',
            public_key_b64: 'AAAA',
            fingerprint_sha256: '0123456789abcdef0123456789abcdef',
          },
          audit_signature: {
            algorithm: 'ML-DSA-65',
            key_id: 'dsa-main-fallback',
            public_key_b64: 'BBBB',
            fingerprint_sha256: 'fedcba9876543210fedcba9876543210',
          },
        });
      }),
    );

    render(<App />);

    const statusRegion = await screen.findByRole('region', {
      name: /sign-in security status/i,
    });
    await waitFor(() => {
      expect(within(statusRegion).getByRole('alert')).toHaveTextContent(/server unreachable/i);
    });

    // Switch to the password reset view so the sign-in inputs are unmounted.
    await user.click(screen.getByRole('button', { name: /forgot password\?/i }));
    expect(screen.getByRole('heading', { name: /reset your password/i })).toHaveFocus();

    offline = false;
    await user.click(within(statusRegion).getByRole('button', { name: /^retry$/i }));

    await waitFor(() => {
      expect(statusRegion).toHaveTextContent(/encrypted sign-in active/i);
    });
    expect(document.activeElement).not.toBe(document.body);
    expect(screen.getByRole('main')).toHaveFocus();
  });

  it('exposes polite status live regions for SMTP loading and disabled password reset notices', async () => {
    const user = userEvent.setup();
    let releaseResetStatus!: () => void;
    const resetStatusGate = new Promise<void>((resolve) => {
      releaseResetStatus = resolve;
    });

    server.use(
      http.get(`${API_BASE}/auth/password-reset/status`, async () => {
        await resetStatusGate;
        return HttpResponse.json({
          smtp_configured: false,
          available: false,
        });
      }),
    );

    render(<App />);

    const securityRegion = await screen.findByRole('region', { name: /sign-in security status/i });
    await waitFor(() => {
      expect(securityRegion).toHaveTextContent(/encrypted sign-in active/i);
    });

    await user.click(screen.getByRole('button', { name: /forgot password\?/i }));

    const resetSection = screen.getByRole('region', { name: /reset password/i });
    const loadingStatus = within(resetSection).getByRole('status');
    expect(loadingStatus).toHaveAttribute('aria-live', 'polite');
    expect(loadingStatus).toHaveAttribute('aria-atomic', 'true');
    expect(loadingStatus).toHaveTextContent(/checking workspace email configuration/i);

    releaseResetStatus();

    await waitFor(() => {
      const disabledStatus = within(resetSection).getByRole('status');
      expect(disabledStatus).toHaveAttribute('aria-live', 'polite');
      expect(disabledStatus).toHaveAttribute('aria-atomic', 'true');
      expect(disabledStatus).toHaveTextContent(/self-service email reset is not enabled/i);
    });
  });

  it('shows an error banner with Retry when password reset status lookup fails and recovers on Retry', async () => {
    const user = userEvent.setup();
    let statusOffline = true;

    server.use(
      http.get(`${API_BASE}/auth/password-reset/status`, () => {
        if (statusOffline) {
          return new HttpResponse('Service Unavailable', {
            status: 503,
            headers: { 'Content-Type': 'text/plain' },
          });
        }
        return HttpResponse.json({ smtp_configured: true });
      }),
    );

    render(<App />);
    await screen.findByRole('button', { name: /^sign in$/i });
    await user.click(screen.getByRole('button', { name: /forgot password/i }));

    const resetSection = screen.getByRole('region', { name: /reset password/i });
    const alert = await within(resetSection).findByRole('alert');
    expect(alert).toHaveTextContent(/unable to check password reset availability/i);
    expect(
      within(resetSection).queryByRole('form', { name: /request password reset/i }),
    ).not.toBeInTheDocument();

    statusOffline = false;
    await user.click(within(resetSection).getByRole('button', { name: /^retry$/i }));

    expect(
      await within(resetSection).findByRole('form', { name: /request password reset/i }),
    ).toBeInTheDocument();
  });

  it('renders an amber warning banner instead of green confirmation when password reset returns accepted: false', async () => {
    const user = userEvent.setup();

    server.use(
      http.get(`${API_BASE}/auth/password-reset/status`, () =>
        HttpResponse.json({ smtp_configured: true }),
      ),
      http.post(`${API_BASE}/auth/password-reset/request`, () =>
        HttpResponse.json({
          accepted: false,
          smtp_configured: false,
          message:
            'Workspace SMTP relay is not configured. Contact a workspace administrator to reset your password in Users & Access.',
        }),
      ),
    );

    render(<App />);
    await screen.findByRole('button', { name: /^sign in$/i });
    await user.click(screen.getByRole('button', { name: /forgot password/i }));

    const resetForm = await screen.findByRole('form', { name: /request password reset/i });
    await user.type(within(resetForm).getByLabelText(/username or email/i), 'casey.admin');
    await user.click(within(resetForm).getByRole('button', { name: /send reset link/i }));

    const warningBanner = await within(resetForm).findByRole('alert');
    expect(warningBanner).toHaveClass('bg-amber-50');
    expect(warningBanner).not.toHaveClass('bg-emerald-50');
    expect(warningBanner).toHaveTextContent(/contact a workspace administrator/i);
    expect(within(resetForm).getByRole('status')).toBeEmptyDOMElement();
  });

  it('exposes #main-content on the login main landmark and restores focus to the reset heading after password reset retry recovers', async () => {
    const user = userEvent.setup();
    let statusResponse: 'error' | 'smtp_enabled' | 'smtp_disabled' = 'error';

    server.use(
      http.get(`${API_BASE}/auth/password-reset/status`, () => {
        if (statusResponse === 'error') {
          return new HttpResponse('Service Unavailable', {
            status: 503,
            headers: { 'Content-Type': 'text/plain' },
          });
        }
        return HttpResponse.json({
          smtp_configured: statusResponse === 'smtp_enabled',
          available: statusResponse === 'smtp_enabled',
        });
      }),
    );

    render(<App />);

    const main = await screen.findByRole('main');
    expect(main).toHaveAttribute('id', 'main-content');
    expect(main).toHaveAttribute('tabindex', '-1');

    await user.click(await screen.findByRole('button', { name: /forgot password/i }));

    // 1. SMTP-enabled recovery moves focus to the "Reset your password" heading, never document.body.
    const resetSection = screen.getByRole('region', { name: /reset password/i });
    await within(resetSection).findByRole('alert');

    statusResponse = 'smtp_enabled';
    await user.click(within(resetSection).getByRole('button', { name: /^retry$/i }));

    await within(resetSection).findByRole('form', { name: /request password reset/i });
    expect(document.activeElement).not.toBe(document.body);
    expect(screen.getByRole('heading', { name: /reset your password/i })).toHaveFocus();

    // 2. SMTP-disabled recovery also moves focus to the "Reset your password" heading, never document.body.
    statusResponse = 'error';
    await user.click(within(resetSection).getByRole('button', { name: /back to sign in/i }));
    await user.click(screen.getByRole('button', { name: /forgot password/i }));

    const reopenedSection = screen.getByRole('region', { name: /reset password/i });
    await within(reopenedSection).findByRole('alert');

    statusResponse = 'smtp_disabled';
    await user.click(within(reopenedSection).getByRole('button', { name: /^retry$/i }));

    await waitFor(() => {
      expect(
        within(reopenedSection).getByText(/self-service email reset is not enabled/i),
      ).toBeInTheDocument();
    });
    expect(document.activeElement).not.toBe(document.body);
    expect(screen.getByRole('heading', { name: /reset your password/i })).toHaveFocus();
  });

  it('keeps user focus undisturbed if focus moves elsewhere while a password reset status retry is in flight', async () => {
    const user = userEvent.setup();
    let offline = true;
    let releaseRetry: (() => void) | null = null;

    server.use(
      http.get(`${API_BASE}/auth/password-reset/status`, async () => {
        if (offline) {
          return new HttpResponse('Service Unavailable', {
            status: 503,
            headers: { 'Content-Type': 'text/plain' },
          });
        }
        await new Promise<void>((resolve) => {
          releaseRetry = resolve;
        });
        return HttpResponse.json({ smtp_configured: true, available: true });
      }),
    );

    render(<App />);
    await user.click(await screen.findByRole('button', { name: /forgot password/i }));

    const resetSection = screen.getByRole('region', { name: /reset password/i });
    await within(resetSection).findByRole('alert');

    offline = false;
    await user.click(within(resetSection).getByRole('button', { name: /^retry$/i }));
    await waitFor(() => {
      expect(releaseRetry).not.toBeNull();
    });

    const backButton = within(resetSection).getByRole('button', { name: /back to sign in/i });
    backButton.focus();
    expect(backButton).toHaveFocus();

    releaseRetry!();

    await within(resetSection).findByRole('form', { name: /request password reset/i });
    expect(backButton).toHaveFocus();
  });

  it('mounts an empty persistent role="status" in the reset form before submit and populates it on acceptance', async () => {
    const user = userEvent.setup();

    server.use(
      http.get(`${API_BASE}/auth/password-reset/status`, () =>
        HttpResponse.json({ smtp_configured: true }),
      ),
      http.post(`${API_BASE}/auth/password-reset/request`, () =>
        HttpResponse.json({
          accepted: true,
          smtp_configured: true,
          message: 'If an account matches that identifier, a password reset email has been sent.',
        }),
      ),
    );

    render(<App />);
    await screen.findByRole('button', { name: /^sign in$/i });
    await user.click(screen.getByRole('button', { name: /forgot password\?/i }));

    const resetForm = await screen.findByRole('form', { name: /request password reset/i });
    const statusRegion = within(resetForm).getByRole('status');
    expect(statusRegion).toHaveAttribute('aria-live', 'polite');
    expect(statusRegion).toHaveAttribute('aria-atomic', 'true');
    expect(statusRegion).toBeEmptyDOMElement();

    await user.type(within(resetForm).getByLabelText(/username or email/i), 'casey.admin');
    await user.click(within(resetForm).getByRole('button', { name: /send reset link/i }));

    await waitFor(() => {
      expect(statusRegion).toHaveTextContent(
        /if an account matches that identifier, a password reset email has been sent/i,
      );
    });
    expect(within(resetForm).getByRole('status')).toBe(statusRegion);
  });

  it('updates document.title to Reset password when opening Forgot password and restores Sign in on close', async () => {
    const user = userEvent.setup();

    render(<App />);

    await screen.findByRole('button', { name: /forgot password\?/i });
    expect(document.title).toBe('Sign in - unbak');

    await user.click(screen.getByRole('button', { name: /forgot password\?/i }));
    expect(screen.getByRole('region', { name: /reset password/i })).toBeInTheDocument();
    expect(document.title).toBe('Reset password - unbak');

    await user.click(screen.getByRole('button', { name: /back to sign in/i }));
    expect(screen.queryByRole('region', { name: /reset password/i })).not.toBeInTheDocument();
    expect(document.title).toBe('Sign in - unbak');
  });

  it('keeps document.title as Sign in when require_sso_auth hides local password reset', async () => {
    const user = userEvent.setup();
    let releaseOidcStatus!: () => void;
    const oidcStatusGate = new Promise<void>((resolve) => {
      releaseOidcStatus = resolve;
    });

    server.use(
      http.get(`${API_BASE}/auth/oidc/status`, async () => {
        await oidcStatusGate;
        return HttpResponse.json({
          enabled: true,
          provider_label: 'Okta',
          require_sso_auth: true,
        });
      }),
    );

    render(<App />);

    const forgotPasswordButton = await screen.findByRole('button', { name: /forgot password\?/i });
    expect(document.title).toBe('Sign in - unbak');

    await user.click(forgotPasswordButton);
    expect(screen.getByRole('region', { name: /reset password/i })).toBeInTheDocument();
    expect(document.title).toBe('Reset password - unbak');

    releaseOidcStatus();

    await screen.findByRole('button', { name: /sign in with sso \(okta\)/i });
    expect(screen.queryByRole('region', { name: /reset password/i })).not.toBeInTheDocument();
    expect(document.title).toBe('Sign in - unbak');
  });

  it('automatically retries transient 503 on OIDC status and renders the SSO button without reload', async () => {
    let oidcCalls = 0;

    server.use(
      http.get(OIDC_STATUS_URL, () => {
        oidcCalls += 1;
        if (oidcCalls === 1) {
          return new HttpResponse('Service Unavailable', {
            status: 503,
            headers: { 'Content-Type': 'text/plain' },
          });
        }
        return HttpResponse.json({
          enabled: true,
          provider_label: 'Okta',
          require_sso_auth: false,
        });
      }),
    );

    render(<App />);

    expect(
      await screen.findByRole('button', { name: /sign in with sso \(okta\)/i }),
    ).toBeInTheDocument();
    expect(oidcCalls).toBe(2);
  });

  it('refetches OIDC and signup status when PQC key recovery succeeds after a full server outage', async () => {
    const user = userEvent.setup();
    let offline = true;

    server.use(
      http.get(PQC_KEYS_URL, () => {
        if (offline) {
          return new HttpResponse('Bad Gateway', {
            status: 502,
            headers: { 'Content-Type': 'text/plain' },
          });
        }
        return HttpResponse.json({
          credential_kem: {
            algorithm: 'ML-KEM-768',
            key_id: 'kem-recovered-auth',
            public_key_b64: 'AAAA',
            fingerprint_sha256: '0123456789abcdef0123456789abcdef',
          },
          audit_signature: {
            algorithm: 'ML-DSA-65',
            key_id: 'dsa-recovered-auth',
            public_key_b64: 'BBBB',
            fingerprint_sha256: 'fedcba9876543210fedcba9876543210',
          },
        });
      }),
      http.get(OIDC_STATUS_URL, () => {
        if (offline) {
          return new HttpResponse('Bad Gateway', {
            status: 502,
            headers: { 'Content-Type': 'text/plain' },
          });
        }
        return HttpResponse.json({
          enabled: true,
          provider_label: 'Okta',
          require_sso_auth: false,
        });
      }),
      http.get(SIGNUP_STATUS_URL, () => {
        if (offline) {
          return new HttpResponse('Bad Gateway', {
            status: 502,
            headers: { 'Content-Type': 'text/plain' },
          });
        }
        return HttpResponse.json({ enabled: true });
      }),
    );

    render(<App />);

    const statusRegion = await screen.findByRole('region', { name: /sign-in security status/i });
    await waitFor(() => {
      expect(within(statusRegion).getByRole('alert')).toHaveTextContent(/server unreachable/i);
    });
    // While the offline PQC banner is displayed, do not show a duplicate auth-status error banner.
    expect(screen.queryByText(/unable to check/i)).not.toBeInTheDocument();

    // Server comes back; clicking Retry on PQC banner recovers SSO and signup controls without reload.
    offline = false;
    await user.click(within(statusRegion).getByRole('button', { name: /^retry$/i }));

    expect(
      await screen.findByRole('button', { name: /sign in with sso \(okta\)/i }),
    ).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: /create account/i })).toBeInTheDocument();
  });

  it('surfaces an inline error banner with Retry when OIDC status fails persistently while PQC is healthy, and does not retry 4xx errors', async () => {
    const user = userEvent.setup();
    let oidcCalls = 0;
    let mode: 'client_error' | 'recovered' = 'client_error';

    server.use(
      http.get(OIDC_STATUS_URL, () => {
        oidcCalls += 1;
        if (mode === 'client_error') {
          return HttpResponse.json(
            { error: { code: 'bad_request', message: 'Invalid OIDC discovery request' } },
            { status: 400 },
          );
        }
        return HttpResponse.json({
          enabled: true,
          provider_label: 'Okta',
          require_sso_auth: false,
        });
      }),
    );

    render(<App />);

    const statusRegion = await screen.findByRole('region', { name: /sign-in security status/i });
    await waitFor(() => {
      expect(statusRegion).toHaveTextContent(/encrypted sign-in active/i);
    });

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/unable to check sso sign-in availability/i);
    expect(alert).toHaveTextContent(/invalid oidc discovery request/i);
    expect(oidcCalls).toBe(1);

    mode = 'recovered';
    await user.click(within(alert).getByRole('button', { name: /^retry$/i }));

    expect(
      await screen.findByRole('button', { name: /sign in with sso \(okta\)/i }),
    ).toBeInTheDocument();
    expect(screen.queryByText(/unable to check sso sign-in availability/i)).not.toBeInTheDocument();
    expect(oidcCalls).toBe(2);
  });

  it('preserves full deep-link path and query parameters in SSO return_to after involuntary session expiry, but not after voluntary sign-out', async () => {
    const user = userEvent.setup();
    const adminSession = issueMockSession('casey.admin');
    const assignedUrls: string[] = [];
    const originalLocation = window.location;
    const mockAssign = vi.fn((url: string | URL) => {
      assignedUrls.push(String(url));
    });

    const locationProxy = new Proxy({} as Location, {
      get(_target, prop): unknown {
        if (prop === 'assign') {
          return mockAssign;
        }
        const value: unknown = Reflect.get(originalLocation, prop, originalLocation);
        if (typeof value === 'function') {
          return (...args: unknown[]): unknown =>
            Reflect.apply(value as (...fnArgs: unknown[]) => unknown, originalLocation, args);
        }
        return value;
      },
    });

    Object.defineProperty(window, 'location', {
      configurable: true,
      value: locationProxy,
    });

    try {
      server.use(
        http.get(OIDC_STATUS_URL, () =>
          HttpResponse.json({
            enabled: true,
            provider_label: 'Okta',
            require_sso_auth: false,
          }),
        ),
      );

      window.history.replaceState(
        null,
        '',
        '/catalog?connectionId=conn-1&snapshotId=snap-2&view=changes',
      );
      const { unmount } = render(<App initialSession={adminSession} />);

      expect(
        await screen.findByRole('heading', { name: /catalog explorer/i, level: 1 }),
      ).toBeInTheDocument();

      // Trigger an involuntary 401 expiry while on the deep-linked catalog route.
      setBearerToken('revoked-token');
      await act(async () => {
        await apiCall('get', '/auth/me').catch(() => undefined);
      });

      const ssoButton = await screen.findByRole('button', { name: /sign in with sso \(okta\)/i });
      await waitFor(() => {
        expect(screen.getByText(/session expired\./i)).toBeInTheDocument();
      });

      await user.click(ssoButton);
      expect(mockAssign).toHaveBeenCalledTimes(1);
      const expiredAuthorizeUrl = new URL(assignedUrls[0]!, window.location.origin);
      expect(expiredAuthorizeUrl.pathname).toBe(`${API_BASE}/auth/oidc/authorize`);
      expect(expiredAuthorizeUrl.searchParams.get('return_to')).toBe(
        '/catalog?connectionId=conn-1&snapshotId=snap-2&view=changes',
      );

      unmount();

      // Voluntary sign-out resets the URL and must not preserve the previous user's deep link.
      server.resetHandlers();
      server.use(
        http.get(OIDC_STATUS_URL, () =>
          HttpResponse.json({
            enabled: true,
            provider_label: 'Okta',
            require_sso_auth: false,
          }),
        ),
      );
      window.history.replaceState(
        null,
        '',
        '/catalog?connectionId=conn-1&snapshotId=snap-2&view=changes',
      );
      render(<App initialSession={adminSession} />);

      const userPanel = await screen.findByRole('region', { name: /signed-in user/i });
      await user.click(within(userPanel).getByRole('button', { name: /account menu$/i }));
      await user.click(
        within(screen.getByRole('menu', { name: /^account menu$/i })).getByRole('menuitem', {
          name: /sign out/i,
        }),
      );

      const postSignOutSsoButton = await screen.findByRole('button', {
        name: /sign in with sso \(okta\)/i,
      });
      await user.click(postSignOutSsoButton);
      expect(mockAssign).toHaveBeenCalledTimes(2);
      const voluntaryAuthorizeUrl = new URL(assignedUrls[1]!, window.location.origin);
      expect(voluntaryAuthorizeUrl.pathname).toBe(`${API_BASE}/auth/oidc/authorize`);
      expect(voluntaryAuthorizeUrl.searchParams.get('return_to')).toBeNull();
    } finally {
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: originalLocation,
      });
    }
  });

  it('hides the ready-state PqcKeyStatusBanner when require_sso_auth is true', async () => {
    server.use(
      http.get(OIDC_STATUS_URL, () =>
        HttpResponse.json({
          enabled: true,
          provider_label: 'Okta',
          require_sso_auth: true,
        }),
      ),
    );

    render(<App />);

    expect(
      await screen.findByRole('button', { name: /sign in with sso \(okta\)/i }),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByText(/encrypted sign-in active/i)).not.toBeInTheDocument();
      expect(
        screen.queryByRole('region', { name: /sign-in security status/i }),
      ).not.toBeInTheDocument();
    });
  });
});
