import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import { server } from '../mocks/server';
import { renderAppAs } from '../test/renderApp';
import {
  buildCurlExampleSnippet,
  buildTokenFileSnippet,
  escapePosixSingleQuoted,
  formatLastUsed,
  getExpiryInfo,
  isViteDevProxyUrl,
  resolveDefaultServerUrl,
  validateServerUrl,
  validateWorkerPath,
} from './AccountScreen';

describe('AccountScreen', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('lets a non-admin operator navigate from the top bar, create a token, copy once, and revoke individually', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    renderAppAs('riley.operator', 'connections');
    await screen.findByRole('heading', { name: /connections/i, level: 2 });

    // Open desktop account menu and navigate to /account.
    const signedInRegion = screen.getByRole('region', { name: /signed-in user/i });
    await user.click(
      within(signedInRegion).getByRole('button', { name: /^riley\.operator account menu$/i }),
    );
    const accountMenu = screen.getByRole('menu', { name: /^account menu$/i });
    const accountLink = within(accountMenu).getByRole('menuitem', {
      name: /account & api tokens/i,
    });
    expect(accountLink).toHaveAttribute('href', '/account');
    await user.click(accountLink);

    expect(
      await screen.findByRole('heading', { name: 'Account Settings', level: 1 }),
    ).toBeVisible();
    expect(
      screen.getByText(
        /personal profile and ml-dsa-65 api tokens for workers and rest api clients/i,
      ),
    ).toBeInTheDocument();
    expect(await screen.findByText(/personal api tokens can be scoped/i)).toHaveTextContent(
      /personal api tokens can be scoped to any subset of your \d+ effective permissions/i,
    );
    expect(screen.getByText(/rest api only \(no worker:execute\)/i)).toBeInTheDocument();
    expect(screen.queryByText(/worker eligible/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/cli scripts|cli automation/i)).not.toBeInTheDocument();

    // Seeded operator tokens are listed.
    expect(await screen.findByText('nightly-iceberg-ci')).toBeInTheDocument();
    expect(screen.getByText('dev-laptop-old')).toBeInTheDocument();

    // Open Create API Token modal, fill name & TTL, and submit.
    await user.click(screen.getByRole('button', { name: /create api token/i }));
    const dialog = screen.getByRole('dialog', { name: /create personal api token/i });
    const nameInput = within(dialog).getByLabelText(/token name/i);
    expect(nameInput).toHaveFocus();

    await user.type(nameInput, 'worker-local-1');
    await user.selectOptions(within(dialog).getByLabelText(/expiration/i), '90');
    await user.click(within(dialog).getByRole('button', { name: /^create token$/i }));

    // One-time reveal banner displays unbak_pqt_ secret, prefilled Server URL, and copy controls.
    const banner = await screen.findByTestId('one-time-token-banner');
    expect(banner).toHaveTextContent(/token created: worker-local-1/i);
    const revealedValue = within(banner).getByTestId('revealed-token-value').textContent ?? '';
    expect(revealedValue).toMatch(/^unbak_pqt_/);

    const serverUrlInput = within(banner).getByLabelText(/server url/i);
    expect(serverUrlInput).toHaveValue(window.location.origin);

    await user.click(within(banner).getByRole('button', { name: /^copy token$/i }));
    expect(writeText).toHaveBeenCalledWith(revealedValue);

    expect(
      within(banner).queryByRole('button', { name: /^copy worker snippet$/i }),
    ).not.toBeInTheDocument();
    expect(within(banner).getByTestId('worker-permission-notice')).toHaveTextContent(
      /worker:execute.*platform admin or worker service account/i,
    );

    await user.click(within(banner).getByRole('button', { name: /^copy curl example$/i }));
    expect(writeText).toHaveBeenLastCalledWith(
      buildCurlExampleSnippet(revealedValue, window.location.origin),
    );

    // Dismiss banner — secret is no longer shown.
    await user.click(within(banner).getByRole('button', { name: /dismiss new token banner/i }));
    expect(screen.queryByTestId('one-time-token-banner')).not.toBeInTheDocument();

    // Revoke worker-local-1 via inline confirm; nightly-iceberg-ci stays Active.
    const table = screen.getByRole('table', { name: /personal api tokens/i });
    const workerRow = within(table).getByText('worker-local-1').closest('tr');
    expect(workerRow).not.toBeNull();
    const workerRevokeBtn = within(workerRow!).getByRole('button', {
      name: /^revoke api token worker-local-1$/i,
    });
    expect(workerRevokeBtn).toHaveTextContent(/^Revoke$/);
    await user.click(workerRevokeBtn);
    const workerConfirmBtn = within(workerRow!).getByRole('button', {
      name: /^confirm revoke api token worker-local-1$/i,
    });
    expect(workerConfirmBtn).toHaveTextContent(/^Confirm revoke$/);
    await user.click(workerConfirmBtn);

    const confirmationBanner = await screen.findByTestId('revoke-confirmation-banner');
    expect(confirmationBanner).toBeVisible();
    expect(confirmationBanner).toHaveTextContent(/revoked api token "worker-local-1"/i);
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(
      /revoked api token "worker-local-1"/i,
    );
    await user.click(
      within(confirmationBanner).getByRole('button', { name: /dismiss revocation confirmation/i }),
    );
    expect(screen.queryByTestId('revoke-confirmation-banner')).not.toBeInTheDocument();

    const refreshedWorkerRow = within(screen.getByRole('table', { name: /personal api tokens/i }))
      .getByText('worker-local-1')
      .closest('tr');
    expect(within(refreshedWorkerRow!).queryByRole('button', { name: /revoke/i })).toBeNull();

    const ciRow = within(screen.getByRole('table', { name: /personal api tokens/i }))
      .getByText('nightly-iceberg-ci')
      .closest('tr');
    expect(
      within(ciRow!).getByRole('button', { name: /^revoke api token nightly-iceberg-ci$/i }),
    ).toBeInTheDocument();
  });

  it('updates copied worker and curl snippets on custom Server URL and disables copy on invalid URLs', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    renderAppAs('casey.admin', 'account');
    await screen.findByRole('heading', { name: 'Account Settings', level: 1 });
    expect(screen.getByText(/worker eligible \(worker:execute\)/i)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /create api token/i }));
    const dialog = screen.getByRole('dialog', { name: /create personal api token/i });
    await user.type(within(dialog).getByLabelText(/token name/i), 'worker-prod-1');
    await user.click(within(dialog).getByRole('button', { name: /^create token$/i }));

    const banner = await screen.findByTestId('one-time-token-banner');
    const revealedValue = within(banner).getByTestId('revealed-token-value').textContent ?? '';
    const serverUrlInput = within(banner).getByLabelText(/server url/i);

    // Override with trailing slashes — stripped in copied snippets.
    await user.clear(serverUrlInput);
    await user.type(serverUrlInput, 'https://unbak.example.com:8443///');

    await user.click(within(banner).getByRole('button', { name: /^copy worker snippet$/i }));
    expect(writeText).toHaveBeenLastCalledWith(
      expect.stringContaining(
        `unbak-worker --server-url 'https://unbak.example.com:8443' --token-file ~/.unbak-token`,
      ),
    );

    await user.click(within(banner).getByRole('button', { name: /^copy curl example$/i }));
    expect(writeText).toHaveBeenLastCalledWith(
      `curl -fsS -H 'Authorization: Bearer ${revealedValue}' 'https://unbak.example.com:8443/api/auth/me'`,
    );

    // Invalid URL disables snippet copy buttons and renders polite inline validation error (no role="alert"), while Copy token stays enabled.
    await user.clear(serverUrlInput);
    await user.type(serverUrlInput, "https://unbak.example.com' && id");

    expect(serverUrlInput).toHaveAttribute('aria-invalid', 'true');
    expect(within(banner).queryByRole('alert')).not.toBeInTheDocument();
    const serverUrlErrorId = serverUrlInput.getAttribute('aria-describedby');
    expect(serverUrlErrorId).toBeTruthy();
    const serverUrlError = document.getElementById(serverUrlErrorId!);
    expect(serverUrlError).toHaveAttribute('aria-live', 'polite');
    expect(serverUrlError).toHaveAttribute('aria-atomic', 'true');
    expect(serverUrlError).toHaveTextContent(/must not contain quotes/i);
    expect(within(banner).getByRole('button', { name: /^copy worker snippet$/i })).toBeDisabled();
    expect(within(banner).getByRole('button', { name: /^copy curl example$/i })).toBeDisabled();
    expect(within(banner).getByRole('button', { name: /^copy token$/i })).toBeEnabled();

    // Non-http(s) protocol is rejected via the same polite live region.
    await user.clear(serverUrlInput);
    await user.type(serverUrlInput, 'ftp://unbak.example.com');
    expect(within(banner).queryByRole('alert')).not.toBeInTheDocument();
    expect(serverUrlError).toHaveTextContent(/http:\/\/ or https:\/\//i);
    expect(within(banner).getByRole('button', { name: /^copy worker snippet$/i })).toBeDisabled();
    expect(within(banner).getByRole('button', { name: /^copy curl example$/i })).toBeDisabled();

    // Restoring a valid URL keeps the polite live container mounted (empty) and removes its ID from aria-describedby.
    await user.clear(serverUrlInput);
    await user.type(serverUrlInput, 'https://unbak.example.com:8443');
    expect(serverUrlInput).toHaveAttribute('aria-invalid', 'false');
    expect(serverUrlError).toBeInTheDocument();
    expect(serverUrlError).toHaveTextContent('');
    expect(serverUrlInput.getAttribute('aria-describedby')?.split(/\s+/)).not.toContain(
      serverUrlErrorId,
    );
  });

  it.each([
    ['riley.operator', 'Operator'],
    ['morgan.approver', 'Approver'],
    ['alex.steward', 'Data Steward'],
    ['pat.viewer', 'Viewer'],
  ])(
    'hides worker snippet and shows worker:execute notice and curl example for non-worker role %s (%s)',
    async (username) => {
      const user = userEvent.setup();
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText },
      });

      renderAppAs(username, 'account');
      await screen.findByRole('heading', { name: 'Account Settings', level: 1 });
      expect(screen.getByText(/rest api only \(no worker:execute\)/i)).toBeInTheDocument();
      expect(screen.queryByText(/worker eligible/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/cli scripts|cli automation/i)).not.toBeInTheDocument();

      await user.click(screen.getAllByRole('button', { name: /create api token/i })[0]!);
      const dialog = screen.getByRole('dialog', { name: /create personal api token/i });
      await user.type(within(dialog).getByLabelText(/token name/i), 'rest-client-1');
      await user.click(within(dialog).getByRole('button', { name: /^create token$/i }));

      const banner = await screen.findByTestId('one-time-token-banner');
      const revealedValue = within(banner).getByTestId('revealed-token-value').textContent ?? '';

      expect(
        within(banner).queryByRole('button', { name: /copy worker snippet/i }),
      ).not.toBeInTheDocument();
      expect(within(banner).queryByLabelText(/kek file path/i)).not.toBeInTheDocument();
      expect(within(banner).queryByLabelText(/allowed backup directory/i)).not.toBeInTheDocument();
      expect(within(banner).queryByTestId('worker-command-preview')).not.toBeInTheDocument();
      const notice = within(banner).getByTestId('worker-permission-notice');
      expect(notice).toHaveTextContent(/unbak-worker/i);
      expect(notice).toHaveTextContent(/worker:execute/i);
      expect(notice).toHaveTextContent(/platform admin or worker service account/i);
      expect(notice).not.toHaveTextContent(/operator or admin/i);

      await user.click(within(banner).getByRole('button', { name: /^copy token$/i }));
      expect(writeText).toHaveBeenLastCalledWith(revealedValue);

      const serverUrlInput = within(banner).getByLabelText(/server url/i);
      expect(serverUrlInput).toHaveValue(window.location.origin);
      await user.click(within(banner).getByRole('button', { name: /^copy curl example$/i }));
      expect(writeText).toHaveBeenLastCalledWith(
        `curl -fsS -H 'Authorization: Bearer ${revealedValue}' '${window.location.origin}/api/auth/me'`,
      );

      // Port 5173 displays the non-operator Vite proxy warning while keeping curl copy enabled.
      await user.clear(serverUrlInput);
      await user.type(serverUrlInput, 'http://localhost:5173');
      expect(within(banner).getByTestId('vite-proxy-warning')).toHaveTextContent(
        /point requests directly at unbak-server/i,
      );
      expect(within(banner).getByRole('button', { name: /^copy curl example$/i })).toBeEnabled();

      // Invalid URL renders polite inline validation error (no role="alert") and disables curl copy while keeping token copy enabled.
      await user.clear(serverUrlInput);
      await user.type(serverUrlInput, 'ftp://unbak.example.com');
      expect(serverUrlInput).toHaveAttribute('aria-invalid', 'true');
      expect(within(banner).queryByRole('alert')).not.toBeInTheDocument();
      const nonWorkerErrorId = serverUrlInput.getAttribute('aria-describedby');
      expect(nonWorkerErrorId).toBeTruthy();
      const nonWorkerError = document.getElementById(nonWorkerErrorId!);
      expect(nonWorkerError).toHaveAttribute('aria-live', 'polite');
      expect(nonWorkerError).toHaveTextContent(/http:\/\/ or https:\/\//i);
      expect(within(banner).getByRole('button', { name: /^copy curl example$/i })).toBeDisabled();
      expect(within(banner).getByRole('button', { name: /^copy token$/i })).toBeEnabled();
    },
  );

  it('lets a viewer open /account directly and shows the empty state when they have no tokens', async () => {
    renderAppAs('pat.viewer', 'account');

    expect(
      await screen.findByRole('heading', { name: 'Account Settings', level: 1 }),
    ).toBeVisible();
    expect(await screen.findByText(/no personal api tokens yet/i)).toBeInTheDocument();
    expect(
      screen.getByText(
        /authenticate unbak-worker \(requires worker:execute\) or rest api clients/i,
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/cli automation/i)).not.toBeInTheDocument();
  });

  it('provides an Account & API Tokens link inside the mobile user menu', async () => {
    const user = userEvent.setup();
    renderAppAs('pat.viewer', 'connections');
    await screen.findByRole('heading', { name: /connections/i, level: 2 });

    const menuBtn = screen.getByRole('button', {
      name: /account and theme menu for pat\.viewer/i,
    });
    await user.click(menuBtn);

    const dialog = screen.getByRole('dialog', { name: /account and theme menu/i });
    const mobileAccountLink = within(dialog).getByRole('link', { name: /account & api tokens/i });
    expect(mobileAccountLink).toHaveAttribute('href', '/account');

    await user.click(mobileAccountLink);
    expect(
      await screen.findByRole('heading', { name: 'Account Settings', level: 1 }),
    ).toBeVisible();
    expect(
      screen.queryByRole('dialog', { name: /account and theme menu/i }),
    ).not.toBeInTheDocument();
  });

  it('shows an error alert, selects the fallback secret, and keeps the banner open when clipboard write rejects', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockRejectedValue(new DOMException('Denied', 'NotAllowedError'));
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    renderAppAs('riley.operator', 'account');
    await screen.findByText('nightly-iceberg-ci');

    await user.click(screen.getByRole('button', { name: /create api token/i }));
    const dialog = screen.getByRole('dialog', { name: /create personal api token/i });
    await user.type(within(dialog).getByLabelText(/token name/i), 'worker-restricted');
    await user.click(within(dialog).getByRole('button', { name: /^create token$/i }));

    const banner = await screen.findByTestId('one-time-token-banner');
    const revealedValue = within(banner).getByTestId('revealed-token-value').textContent ?? '';
    expect(revealedValue).toMatch(/^unbak_pqt_/);

    await user.click(within(banner).getByRole('button', { name: /^copy token$/i }));
    expect(writeText).toHaveBeenCalledWith(revealedValue);

    const alert = await within(banner).findByRole('alert');
    expect(alert).toHaveTextContent(/clipboard unavailable/i);
    expect(within(banner).queryByRole('button', { name: /^copied$/i })).not.toBeInTheDocument();
    expect(within(banner).getByRole('button', { name: /^copy token$/i })).toBeInTheDocument();
    expect(window.getSelection()?.toString()).toBe(revealedValue);
    expect(screen.getByTestId('one-time-token-banner')).toBeInTheDocument();
  });

  it('requires confirmation before dismissing an uncopied token banner, but closes immediately after a verified copy', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    renderAppAs('riley.operator', 'account');
    await screen.findByText('nightly-iceberg-ci');

    // Create first token and attempt to dismiss without copying.
    await user.click(screen.getByRole('button', { name: /create api token/i }));
    const dialog1 = screen.getByRole('dialog', { name: /create personal api token/i });
    await user.type(within(dialog1).getByLabelText(/token name/i), 'worker-uncopied');
    await user.click(within(dialog1).getByRole('button', { name: /^create token$/i }));

    const banner1 = await screen.findByTestId('one-time-token-banner');
    // Creating a token moves focus to Copy token on the next frame; let that settle first.
    await waitFor(() =>
      expect(within(banner1).getByRole('button', { name: /^copy token$/i })).toHaveFocus(),
    );
    await user.click(within(banner1).getByRole('button', { name: /dismiss new token banner/i }));

    const confirmGroup = within(banner1).getByRole('group', {
      name: /confirm dismissing uncopied token/i,
    });
    expect(confirmGroup).toBeVisible();
    expect(within(confirmGroup).getByRole('button', { name: /^keep open$/i })).toHaveFocus();

    // Canceling keeps the banner open.
    await user.click(within(confirmGroup).getByRole('button', { name: /^keep open$/i }));
    expect(
      within(banner1).queryByRole('group', { name: /confirm dismissing uncopied token/i }),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId('one-time-token-banner')).toBeInTheDocument();

    // Confirming dismissal closes the banner.
    await user.click(within(banner1).getByRole('button', { name: /dismiss new token banner/i }));
    await user.click(within(banner1).getByRole('button', { name: /^dismiss anyway$/i }));
    expect(screen.queryByTestId('one-time-token-banner')).not.toBeInTheDocument();

    // Create second token, copy successfully, and verify immediate dismissal.
    await user.click(screen.getByRole('button', { name: /create api token/i }));
    const dialog2 = screen.getByRole('dialog', { name: /create personal api token/i });
    await user.type(within(dialog2).getByLabelText(/token name/i), 'worker-copied');
    await user.click(within(dialog2).getByRole('button', { name: /^create token$/i }));

    const banner2 = await screen.findByTestId('one-time-token-banner');
    // Creating a token moves focus to Copy token on the next frame; let that settle first.
    await waitFor(() =>
      expect(within(banner2).getByRole('button', { name: /^copy token$/i })).toHaveFocus(),
    );
    await user.click(within(banner2).getByRole('button', { name: /^copy token$/i }));
    await within(banner2).findByRole('button', { name: /^copied$/i });

    await user.click(within(banner2).getByRole('button', { name: /dismiss new token banner/i }));
    expect(screen.queryByTestId('one-time-token-banner')).not.toBeInTheDocument();
  });

  it('computes remaining expiry days from Date.now() and highlights tokens expiring within 14 days', async () => {
    const fixedNow = Date.parse('2026-12-15T01:00:00Z');
    vi.spyOn(Date, 'now').mockReturnValue(fixedNow);

    // Direct helper checks including <24h remaining.
    expect(
      getExpiryInfo(
        {
          id: 'tok-under-day',
          name: 'under-day',
          pqc_key_id: 'pqc-token-v1',
          created_at: '2026-12-01T00:00:00Z',
          expires_at: '2026-12-15T12:00:00Z',
          revoked_at: null,
          status: 'active',
        },
        fixedNow,
      ),
    ).toEqual({ label: 'Dec 15, 2026 (<1d left)', expiringSoon: true, expired: false });

    expect(
      getExpiryInfo(
        {
          id: 'tok-long',
          name: 'long-lived',
          pqc_key_id: 'pqc-token-v1',
          created_at: '2026-11-01T00:00:00Z',
          expires_at: '2027-01-15T01:00:00Z',
          revoked_at: null,
          status: 'active',
        },
        fixedNow,
      ),
    ).toEqual({ label: 'Jan 15, 2027 (31d left)', expiringSoon: false, expired: false });

    server.use(
      http.get(`${API_BASE}/auth/tokens`, () =>
        HttpResponse.json([
          {
            id: 'tok-nightly-ci',
            name: 'nightly-iceberg-ci',
            pqc_key_id: 'pqc-token-v1',
            scopes: ['runs:execute'],
            created_at: '2026-11-28T10:00:00Z',
            last_used_at: '2026-12-23T11:00:00Z',
            expires_at: '2026-12-28T10:00:00Z',
            revoked_at: null,
            status: 'active',
          },
          {
            id: 'tok-dev-old',
            name: 'dev-laptop-old',
            pqc_key_id: 'pqc-token-v1',
            scopes: null,
            created_at: '2026-10-02T14:30:00Z',
            last_used_at: null,
            expires_at: '2026-10-09T14:30:00Z',
            revoked_at: '2026-10-05T09:15:00Z',
            status: 'revoked',
          },
        ]),
      ),
    );

    renderAppAs('riley.operator', 'account');

    const table = await screen.findByRole('table', { name: /personal api tokens/i });
    const ciRow = within(table).getByText('nightly-iceberg-ci').closest('tr');
    expect(ciRow).not.toBeNull();
    expect(ciRow).toHaveTextContent('Dec 28, 2026 (13d left)');
    expect(within(ciRow!).getByText('Expiring soon')).toBeVisible();

    const revokedRow = within(table).getByText('dev-laptop-old').closest('tr');
    expect(revokedRow).not.toBeNull();
    expect(revokedRow).toHaveTextContent('Oct 09, 2026');
    expect(within(revokedRow!).queryByText('Expiring soon')).not.toBeInTheDocument();
  });

  it('reveals all effective permissions when toggling the profile permissions disclosure', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'account');

    const profileCard = await screen.findByRole('region', { name: /account profile/i });
    const toggle = within(profileCard).getByRole('button', {
      name: /personal api tokens can be scoped to any subset of your 7 effective permissions/i,
    });
    expect(toggle.className).toContain('min-h-6');
    expect(toggle.className).toContain('py-1.5');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(within(profileCard).queryByText('catalog:read')).not.toBeInTheDocument();

    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');

    const permList = within(profileCard).getByRole('list', { name: /effective permissions/i });
    for (const perm of [
      'catalog:read',
      'connections:manage',
      'notifications:manage',
      'pipelines:manage',
      'pipelines:dry_run',
      'runs:diagnostic_logs',
      'runs:execute',
    ]) {
      expect(within(permList).getByText(perm)).toBeVisible();
    }
  });

  it('leaves Change password to the account menu instead of duplicating it on the profile card', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'account');

    const profileCard = await screen.findByRole('region', { name: /account profile/i });
    expect(
      within(profileCard).queryByRole('button', { name: /change password/i }),
    ).not.toBeInTheDocument();

    const signedInRegion = screen.getByRole('region', { name: 'Signed-in user' });
    await user.click(
      within(signedInRegion).getByRole('button', { name: /^riley\.operator account menu$/i }),
    );
    const menu = screen.getByRole('menu', { name: /^account menu$/i });
    await user.click(within(menu).getByRole('menuitem', { name: /change password/i }));
    expect(await screen.findByRole('dialog', { name: /^change password$/i })).toBeVisible();
  });

  it('exposes LoadingStatus with role="status" while personal API tokens are loading', async () => {
    let resolveTokens!: () => void;
    const pendingTokens = new Promise<void>((resolve) => {
      resolveTokens = resolve;
    });
    server.use(
      http.get(`${API_BASE}/auth/tokens`, async () => {
        await pendingTokens;
        return HttpResponse.json([]);
      }),
    );

    renderAppAs('riley.operator', 'account');
    const loading = await screen.findByText(/loading personal api tokens…/i);
    expect(loading).toHaveAttribute('role', 'status');
    expect(loading).toHaveAttribute('aria-live', 'polite');
    expect(loading).toHaveAttribute('aria-atomic', 'true');

    resolveTokens();
    expect(await screen.findByText(/no personal api tokens yet/i)).toBeInTheDocument();
  });

  it('renders both the tokens table and revealed token inside focusable ScrollableRegion landmarks', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'account');

    expect(await screen.findByText('nightly-iceberg-ci')).toBeInTheDocument();

    const tableRegion = screen.getByRole('region', { name: 'Personal API tokens table' });
    expect(tableRegion).toHaveAttribute('tabindex', '0');
    expect(within(tableRegion).getByRole('table')).toBeInTheDocument();

    // Create a token to reveal the one-time bearer token banner.
    await user.click(screen.getByRole('button', { name: /create api token/i }));
    const dialog = screen.getByRole('dialog', { name: /create personal api token/i });
    await user.type(within(dialog).getByLabelText(/token name/i), 'a11y-scroll-token');
    await user.click(within(dialog).getByRole('button', { name: /^create token$/i }));

    const tokenRegion = await screen.findByRole('region', {
      name: 'New personal API token value',
    });
    expect(tokenRegion).toHaveAttribute('tabindex', '0');
    const revealedCode = within(tokenRegion).getByTestId('revealed-token-value');
    expect(revealedCode.textContent).toMatch(/^unbak_pqt_/);
    expect(revealedCode).not.toHaveClass('overflow-x-auto');
    expect(revealedCode).toHaveClass('select-all');
  });

  it('validates server URLs strictly against control characters, quotes, credentials, and non-origin paths', () => {
    expect(validateServerUrl('https://unbak.example.com/')).toEqual({
      ok: true,
      url: 'https://unbak.example.com',
    });
    expect(validateServerUrl('http://127.0.0.1:8080///')).toEqual({
      ok: true,
      url: 'http://127.0.0.1:8080',
    });
    expect(validateServerUrl('')).toMatchObject({ ok: false });
    expect(validateServerUrl('http://127.0.0.1:8080\nrm -rf /')).toMatchObject({ ok: false });
    expect(validateServerUrl("https://unbak.example.com'")).toMatchObject({ ok: false });
    expect(validateServerUrl('https://user:pass@unbak.example.com')).toMatchObject({ ok: false });
    expect(validateServerUrl('https://unbak.example.com/api')).toMatchObject({ ok: false });
    expect(validateServerUrl('javascript:alert(1)')).toMatchObject({ ok: false });
  });

  it('allows plain http:// only for loopback servers so tokens never cross the network unencrypted', () => {
    for (const loopback of [
      'http://localhost:8080',
      'http://LOCALHOST',
      'http://console.localhost:5173',
      'http://127.0.0.1:8080',
      'http://127.1.2.3',
      'http://[::1]:8080',
    ]) {
      expect(validateServerUrl(loopback)).toMatchObject({ ok: true });
    }
    for (const remote of [
      'http://unbak.example.com',
      'http://10.0.0.5:8080',
      'http://192.168.1.20',
      'http://localhost.example.com',
      'http://127.0.0.1.example.com',
      'http://[::ffff:7f00:1]',
      'http://0.0.0.0:8080',
    ]) {
      const result = validateServerUrl(remote);
      expect(result).toMatchObject({ ok: false });
      expect(result.ok ? '' : result.error).toMatch(/https:\/\//);
    }
    expect(validateServerUrl('https://10.0.0.5:8443')).toEqual({
      ok: true,
      url: 'https://10.0.0.5:8443',
    });
  });

  it('resolves default Server URL from VITE_WORKER_SERVER_URL, Vite dev proxy fallback, or production origin', () => {
    expect(
      resolveDefaultServerUrl({
        envServerUrl: 'https://control-plane.example.com/',
        isDev: true,
        windowOrigin: 'http://localhost:5173',
      }),
    ).toBe('https://control-plane.example.com');

    expect(
      resolveDefaultServerUrl({
        envServerUrl: 'http://127.0.0.1:9090///',
        isDev: false,
        windowOrigin: 'https://console.example.com',
      }),
    ).toBe('http://127.0.0.1:9090');

    expect(
      resolveDefaultServerUrl({
        envServerUrl: '',
        isDev: true,
        windowOrigin: 'http://localhost:5173',
      }),
    ).toBe('http://127.0.0.1:8080');

    expect(
      resolveDefaultServerUrl({
        envServerUrl: '',
        isDev: true,
        windowOrigin: 'http://127.0.0.1:5173',
      }),
    ).toBe('http://127.0.0.1:8080');

    expect(
      resolveDefaultServerUrl({
        envServerUrl: '',
        isDev: false,
        windowOrigin: 'https://console.example.com',
      }),
    ).toBe('https://console.example.com');

    // Non-loopback or non-5173 origins are preserved even in dev mode, and invalid env overrides fall back.
    expect(
      resolveDefaultServerUrl({
        envServerUrl: 'http://unbak.example.com',
        isDev: false,
        windowOrigin: 'https://console.example.com',
      }),
    ).toBe('https://console.example.com');

    expect(isViteDevProxyUrl('http://localhost:5173')).toBe(true);
    expect(isViteDevProxyUrl('http://127.0.0.1:5173')).toBe(true);
    expect(isViteDevProxyUrl('http://[::1]:5173')).toBe(true);
    expect(isViteDevProxyUrl('http://127.0.0.1:8080')).toBe(false);
    expect(isViteDevProxyUrl('https://unbak.example.com:5173')).toBe(false);
  });

  it('validates worker path inputs and applies safe POSIX single-quote escaping to worker snippets', () => {
    expect(validateWorkerPath('', 'KEK file path')).toEqual({ ok: true, value: null });
    expect(validateWorkerPath('   ', 'KEK file path')).toEqual({ ok: true, value: null });
    expect(validateWorkerPath('  .dev-secrets/kek.json  ', 'KEK file path')).toEqual({
      ok: true,
      value: '.dev-secrets/kek.json',
    });
    expect(validateWorkerPath('/tmp/kek\nrm -rf /', 'KEK file path')).toMatchObject({ ok: false });
    expect(validateWorkerPath('\r\n/tmp/kek.json', 'KEK file path')).toMatchObject({ ok: false });
    expect(validateWorkerPath('/tmp/kek\t.json', 'KEK file path')).toMatchObject({ ok: false });
    expect(validateWorkerPath('/tmp/kek\0.json', 'KEK file path')).toMatchObject({ ok: false });

    expect(escapePosixSingleQuoted(".dev-secrets/bob's kek.json")).toBe(
      "'.dev-secrets/bob'\\''s kek.json'",
    );

    expect(
      buildTokenFileSnippet('unbak_pqt_test', 'http://127.0.0.1:8080', {
        kekFile: "/opt/unbak/team's/kek.json",
        allowedBackupDir: '/var/lib/unbak/my backups/$(id)',
      }),
    ).toBe(
      "printf '%s\\n' 'unbak_pqt_test' > ~/.unbak-token && chmod 600 ~/.unbak-token && unbak-worker --server-url 'http://127.0.0.1:8080' --token-file ~/.unbak-token --kek-file '/opt/unbak/team'\\''s/kek.json' --allowed-backup-dir '/var/lib/unbak/my backups/$(id)'",
    );

    expect(
      buildTokenFileSnippet('unbak_pqt_test', 'http://127.0.0.1:8080', {
        kekFile: '.dev-secrets/kek.json',
        allowedBackupDir: null,
      }),
    ).toBe(
      "printf '%s\\n' 'unbak_pqt_test' > ~/.unbak-token && chmod 600 ~/.unbak-token && unbak-worker --server-url 'http://127.0.0.1:8080' --token-file ~/.unbak-token --kek-file '.dev-secrets/kek.json'",
    );
  });

  it('updates live worker command preview, empty-field hints, Vite proxy warning, and clipboard output', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    renderAppAs('casey.admin', 'account');
    await screen.findByRole('heading', { name: 'Account Settings', level: 1 });

    await user.click(screen.getByRole('button', { name: /create api token/i }));
    const dialog = screen.getByRole('dialog', { name: /create personal api token/i });
    await user.type(within(dialog).getByLabelText(/token name/i), 'worker-flags-test');
    await user.click(within(dialog).getByRole('button', { name: /^create token$/i }));

    const banner = await screen.findByTestId('one-time-token-banner');
    const revealedValue = within(banner).getByTestId('revealed-token-value').textContent ?? '';
    const serverUrlInput = within(banner).getByLabelText(/server url/i);
    const kekInput = within(banner).getByLabelText(/kek file path/i);
    const backupDirInput = within(banner).getByLabelText(/allowed backup directory/i);

    // Initially empty paths show fail-closed hints and omit both flags from the live preview.
    expect(banner).toHaveTextContent(/omits --kek-file.*UNBAK_KEK_FILE/i);
    expect(banner).toHaveTextContent(
      /omits --allowed-backup-dir.*local \.bak discovery and local iceberg probes fail closed/i,
    );
    const previewRegion = within(banner).getByRole('region', { name: 'Worker command preview' });
    expect(previewRegion).toHaveAttribute('tabindex', '0');
    const preview = within(previewRegion).getByTestId('worker-command-preview');
    expect(preview).toHaveTextContent(
      buildTokenFileSnippet('unbak_pqt_...', window.location.origin),
    );
    expect(preview.textContent).not.toContain('--kek-file');
    expect(preview.textContent).not.toContain('--allowed-backup-dir');

    // Entering a local Vite dev port shows a non-blocking warning while keeping copy enabled.
    await user.clear(serverUrlInput);
    await user.type(serverUrlInput, 'http://localhost:5173');
    expect(within(banner).getByTestId('vite-proxy-warning')).toHaveTextContent(
      /port 5173 routes through the vite dev proxy/i,
    );
    expect(within(banner).getByRole('button', { name: /^copy worker snippet$/i })).toBeEnabled();

    // Switch to direct local control plane and fill both paths (including single quote + space).
    await user.clear(serverUrlInput);
    await user.type(serverUrlInput, 'http://127.0.0.1:8080');
    expect(within(banner).queryByTestId('vite-proxy-warning')).not.toBeInTheDocument();

    await user.type(kekInput, ".dev-secrets/dev's-kek.json");
    await user.type(backupDirInput, '/var/lib/unbak/my backups');

    const expectedPreview = buildTokenFileSnippet('unbak_pqt_...', 'http://127.0.0.1:8080', {
      kekFile: ".dev-secrets/dev's-kek.json",
      allowedBackupDir: '/var/lib/unbak/my backups',
    });
    const expectedClipboard = buildTokenFileSnippet(revealedValue, 'http://127.0.0.1:8080', {
      kekFile: ".dev-secrets/dev's-kek.json",
      allowedBackupDir: '/var/lib/unbak/my backups',
    });
    expect(within(banner).getByTestId('worker-command-preview')).toHaveTextContent(expectedPreview);

    await user.click(within(banner).getByRole('button', { name: /^copy worker snippet$/i }));
    expect(writeText).toHaveBeenLastCalledWith(expectedClipboard);

    // Control characters in path inputs reject worker snippet copy with polite live errors (no role="alert") while keeping curl and token copy enabled.
    fireEvent.change(kekInput, { target: { value: '/tmp/kek\x07.json' } });
    expect(kekInput).toHaveAttribute('aria-invalid', 'true');
    expect(within(banner).queryByRole('alert')).not.toBeInTheDocument();
    const kekErrorId = kekInput.getAttribute('aria-describedby');
    expect(kekErrorId).toBeTruthy();
    const kekError = document.getElementById(kekErrorId!);
    expect(kekError).toHaveAttribute('aria-live', 'polite');
    expect(kekError).toHaveAttribute('aria-atomic', 'true');
    expect(kekError).toHaveTextContent(/must not contain control characters or newlines/i);
    expect(within(banner).getByTestId('worker-command-preview')).toHaveTextContent(
      /fix the validation errors above/i,
    );
    expect(within(banner).getByRole('button', { name: /^copy worker snippet$/i })).toBeDisabled();
    expect(within(banner).getByRole('button', { name: /^copy curl example$/i })).toBeEnabled();
    expect(within(banner).getByRole('button', { name: /^copy token$/i })).toBeEnabled();

    // Clearing KEK error keeps polite container mounted; invalid Allowed backup directory also uses aria-live="polite".
    fireEvent.change(kekInput, { target: { value: '.dev-secrets/kek.json' } });
    expect(kekInput).toHaveAttribute('aria-invalid', 'false');
    expect(kekError).toBeInTheDocument();
    expect(kekError).toHaveTextContent('');
    expect(kekInput.getAttribute('aria-describedby')).not.toBe(kekErrorId);

    fireEvent.change(backupDirInput, { target: { value: '/var/lib/unbak\x07backups' } });
    expect(backupDirInput).toHaveAttribute('aria-invalid', 'true');
    expect(within(banner).queryByRole('alert')).not.toBeInTheDocument();
    const backupDirErrorId = backupDirInput.getAttribute('aria-describedby');
    expect(backupDirErrorId).toBeTruthy();
    const backupDirError = document.getElementById(backupDirErrorId!);
    expect(backupDirError).toHaveAttribute('aria-live', 'polite');
    expect(backupDirError).toHaveAttribute('aria-atomic', 'true');
    expect(backupDirError).toHaveTextContent(/must not contain control characters or newlines/i);
    expect(within(banner).getByRole('button', { name: /^copy worker snippet$/i })).toBeDisabled();
  });

  it('guards sidebar navigation and browser Back while an uncopied token banner is open', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockRejectedValueOnce(new DOMException('Denied', 'NotAllowedError'));
    writeText.mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    renderAppAs('riley.operator', 'account');
    await screen.findByText('nightly-iceberg-ci');

    // Create an uncopied token.
    await user.click(screen.getByRole('button', { name: /create api token/i }));
    const createDialog = screen.getByRole('dialog', { name: /create personal api token/i });
    await user.type(within(createDialog).getByLabelText(/token name/i), 'guard-nav-token');
    await user.click(within(createDialog).getByRole('button', { name: /^create token$/i }));

    const banner = await screen.findByTestId('one-time-token-banner');
    const revealedValue = within(banner).getByTestId('revealed-token-value').textContent ?? '';
    expect(revealedValue).toMatch(/^unbak_pqt_/);

    // Clicking a sidebar route opens UnsavedChangesDialog with token-specific labels.
    await user.click(screen.getByRole('link', { name: /connections & snapshots/i }));
    const guardDialog = await screen.findByRole('dialog', {
      name: /uncopied personal api token/i,
    });
    expect(within(guardDialog).getByRole('button', { name: /^stay$/i })).toBeVisible();
    expect(
      within(guardDialog).getByRole('button', { name: /^leave without copying$/i }),
    ).toBeVisible();
    expect(
      within(guardDialog).getByRole('button', { name: /^copy token & continue$/i }),
    ).toBeVisible();

    // Clipboard failure keeps the dialog open with an inline alert.
    await user.click(within(guardDialog).getByRole('button', { name: /^copy token & continue$/i }));
    expect(await within(guardDialog).findByRole('alert')).toHaveTextContent(
      /clipboard unavailable/i,
    );
    expect(screen.getByRole('heading', { name: 'Account Settings', level: 1 })).toBeVisible();

    // Stay keeps the user on Account Settings with the banner intact.
    await user.click(within(guardDialog).getByRole('button', { name: /^stay$/i }));
    expect(
      screen.queryByRole('dialog', { name: /uncopied personal api token/i }),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId('one-time-token-banner')).toBeVisible();

    // Browser Back (popstate) also triggers the navigation guard.
    window.history.replaceState(null, '', '/connections');
    fireEvent(window, new PopStateEvent('popstate'));
    const popstateGuard = await screen.findByRole('dialog', {
      name: /uncopied personal api token/i,
    });

    // Copy token & continue copies the secret and completes navigation.
    await user.click(
      within(popstateGuard).getByRole('button', { name: /^copy token & continue$/i }),
    );
    expect(writeText).toHaveBeenLastCalledWith(revealedValue);
    expect(await screen.findByRole('heading', { name: /connections/i, level: 2 })).toBeVisible();
  });

  it('allows Leave without copying and unblocks navigation after copying token, worker snippet, or curl example', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    renderAppAs('casey.admin', 'account');
    await screen.findByRole('heading', { name: 'Account Settings', level: 1 });

    // Leave without copying clears the guard and navigates.
    await user.click(screen.getByRole('button', { name: /create api token/i }));
    let createDialog = screen.getByRole('dialog', { name: /create personal api token/i });
    await user.type(within(createDialog).getByLabelText(/token name/i), 'leave-uncopied-token');
    await user.click(within(createDialog).getByRole('button', { name: /^create token$/i }));
    await screen.findByTestId('one-time-token-banner');

    await user.click(screen.getByRole('link', { name: /connections & snapshots/i }));
    const guardDialog = await screen.findByRole('dialog', {
      name: /uncopied personal api token/i,
    });
    await user.click(within(guardDialog).getByRole('button', { name: /^leave without copying$/i }));
    expect(await screen.findByRole('heading', { name: /connections/i, level: 2 })).toBeVisible();
    expect(writeText).not.toHaveBeenCalled();

    // Copying via worker snippet or curl example immediately unblocks navigation.
    for (const [tokenName, buttonName] of [
      ['copied-worker-tok', /^copy worker snippet$/i],
      ['copied-curl-tok', /^copy curl example$/i],
    ] as const) {
      const signedInRegion = screen.getByRole('region', { name: /signed-in user/i });
      await user.click(
        within(signedInRegion).getByRole('button', { name: /^casey\.admin account menu$/i }),
      );
      await user.click(
        within(screen.getByRole('menu', { name: /^account menu$/i })).getByRole('menuitem', {
          name: /account & api tokens/i,
        }),
      );
      await screen.findByRole('heading', { name: 'Account Settings', level: 1 });

      await user.click(screen.getByRole('button', { name: /create api token/i }));
      createDialog = screen.getByRole('dialog', { name: /create personal api token/i });
      await user.type(within(createDialog).getByLabelText(/token name/i), tokenName);
      await user.click(within(createDialog).getByRole('button', { name: /^create token$/i }));

      const banner = await screen.findByTestId('one-time-token-banner');
      await user.click(within(banner).getByRole('button', { name: buttonName }));
      await within(banner).findByRole('button', { name: /^copied$/i });

      await user.click(screen.getByRole('link', { name: /connections & snapshots/i }));
      expect(
        screen.queryByRole('dialog', { name: /uncopied personal api token/i }),
      ).not.toBeInTheDocument();
      expect(await screen.findByRole('heading', { name: /connections/i, level: 2 })).toBeVisible();
    }
  });

  it('attaches a beforeunload warning only while an uncopied token banner is open', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    const dispatchBeforeUnload = () => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event;
    };

    renderAppAs('riley.operator', 'account');
    await screen.findByText('nightly-iceberg-ci');

    // No unload warning before creating a token.
    expect(dispatchBeforeUnload().defaultPrevented).toBe(false);

    // Uncopied token enables beforeunload guard.
    await user.click(screen.getByRole('button', { name: /create api token/i }));
    const createDialog = screen.getByRole('dialog', { name: /create personal api token/i });
    await user.type(within(createDialog).getByLabelText(/token name/i), 'unload-guard-token');
    await user.click(within(createDialog).getByRole('button', { name: /^create token$/i }));
    const banner = await screen.findByTestId('one-time-token-banner');

    const blockedEvent = dispatchBeforeUnload();
    expect(blockedEvent.defaultPrevented).toBe(true);

    // Copying clears the beforeunload guard.
    await user.click(within(banner).getByRole('button', { name: /^copy token$/i }));
    await within(banner).findByRole('button', { name: /^copied$/i });
    expect(dispatchBeforeUnload().defaultPrevented).toBe(false);
  });

  it('clears the revealed token secret and shows a dismissible inline notice when revoked during a password change', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'account');
    await screen.findByText('nightly-iceberg-ci');

    // Create a token and keep the reveal banner open.
    await user.click(screen.getByRole('button', { name: /create api token/i }));
    const createDialog = screen.getByRole('dialog', { name: /create personal api token/i });
    await user.type(within(createDialog).getByLabelText(/token name/i), 'pw-revoked-token');
    await user.click(within(createDialog).getByRole('button', { name: /^create token$/i }));

    const banner = await screen.findByTestId('one-time-token-banner');
    const revealedSecret = within(banner).getByTestId('revealed-token-value').textContent ?? '';
    expect(revealedSecret).toMatch(/^unbak_pqt_/);

    // Open Change password dialog from the account menu and revoke active personal API tokens.
    const signedInRegion = screen.getByRole('region', { name: /signed-in user/i });
    await user.click(
      within(signedInRegion).getByRole('button', { name: /^riley\.operator account menu$/i }),
    );
    await user.click(
      within(screen.getByRole('menu', { name: /^account menu$/i })).getByRole('menuitem', {
        name: /change password/i,
      }),
    );

    const pwDialog = await screen.findByRole('dialog', { name: /^change password$/i });
    await user.type(within(pwDialog).getByLabelText(/current password/i), 'demo-password');
    await user.type(within(pwDialog).getByLabelText(/^new password$/i), 'NewStrongPassword123!');
    await user.type(
      within(pwDialog).getByLabelText(/confirm new password/i),
      'NewStrongPassword123!',
    );
    await user.click(within(pwDialog).getByLabelText(/also revoke active personal api tokens/i));
    await user.click(within(pwDialog).getByRole('button', { name: /update password/i }));

    // Reveal banner clears and switches to a dismissible inline notice without retaining the secret.
    const notice = await screen.findByTestId('revoked-token-notice');
    expect(notice).toBeVisible();
    expect(notice).toHaveTextContent(
      /token "pw-revoked-token" was revoked and is no longer valid\./i,
    );
    expect(screen.queryByTestId('one-time-token-banner')).not.toBeInTheDocument();
    expect(document.body.textContent ?? '').not.toContain(revealedSecret);

    // Dismissing the notice removes it cleanly.
    await user.click(within(notice).getByRole('button', { name: /dismiss revoked token notice/i }));
    expect(screen.queryByTestId('revoked-token-notice')).not.toBeInTheDocument();
  });

  it('marks past-due active tokens as Expired instead of Expiring soon and hides Revoke', async () => {
    const fixedNow = Date.parse('2026-12-22T12:00:00Z');
    vi.spyOn(Date, 'now').mockReturnValue(fixedNow);

    const exactExpiryTok = {
      id: 'tok-exact-expired',
      name: 'exact-expired',
      pqc_key_id: 'pqc-token-v1',
      created_at: '2026-11-22T12:00:00Z',
      expires_at: '2026-12-22T12:00:00Z',
      revoked_at: null,
      status: 'active' as const,
    };
    const pastExpiryTok = {
      id: 'tok-past-expired',
      name: 'staging-cli',
      pqc_key_id: 'pqc-token-v1',
      created_at: '2026-11-15T00:00:00Z',
      expires_at: '2026-12-22T00:00:00Z',
      revoked_at: null,
      status: 'active' as const,
    };

    expect(getExpiryInfo(exactExpiryTok, fixedNow)).toEqual({
      label: 'Dec 22, 2026 (Expired)',
      expiringSoon: false,
      expired: true,
    });
    expect(getExpiryInfo(pastExpiryTok, fixedNow)).toEqual({
      label: 'Dec 22, 2026 (Expired)',
      expiringSoon: false,
      expired: true,
    });

    server.use(
      http.get(`${API_BASE}/auth/tokens`, () =>
        HttpResponse.json([
          {
            id: 'tok-healthy',
            name: 'prod-backup-worker',
            pqc_key_id: 'pqc-token-v1',
            created_at: '2026-12-01T00:00:00Z',
            expires_at: '2027-03-01T00:00:00Z',
            revoked_at: null,
            status: 'active',
          },
          pastExpiryTok,
        ]),
      ),
    );

    renderAppAs('riley.operator', 'account');
    const table = await screen.findByRole('table', { name: /personal api tokens/i });
    const expiredRow = within(table).getByText('staging-cli').closest('tr');
    expect(expiredRow).not.toBeNull();
    expect(expiredRow).toHaveTextContent('Dec 22, 2026 (Expired)');
    expect(expiredRow).not.toHaveTextContent('(<1d left)');
    expect(within(expiredRow!).queryByText('Expiring soon')).not.toBeInTheDocument();
    expect(within(expiredRow!).queryByRole('button', { name: /revoke/i })).toBeNull();
    expect(within(expiredRow!).getAllByText('Expired')).toHaveLength(2);

    // Active count excludes past-due expired tokens.
    expect(screen.getByText(/\(1\/25 active\)/i)).toBeInTheDocument();
  });

  it('formats last_used_at relative times and exact UTC timestamps accurately', () => {
    const now = Date.parse('2026-12-23T13:00:00Z');
    expect(formatLastUsed(null, now)).toEqual({ label: 'Never used', exactUtc: null });
    expect(formatLastUsed('2026-12-23T12:59:30Z', now)).toEqual({
      label: 'Just now',
      exactUtc: '2026-12-23 12:59:30 UTC',
    });
    expect(formatLastUsed('2026-12-23T12:55:00Z', now)).toEqual({
      label: '5 minutes ago',
      exactUtc: '2026-12-23 12:55:00 UTC',
    });
    expect(formatLastUsed('2026-12-23T11:00:00Z', now)).toEqual({
      label: '2 hours ago',
      exactUtc: '2026-12-23 11:00:00 UTC',
    });
    expect(formatLastUsed('2026-11-08T13:00:00Z', now)).toEqual({
      label: '45 days ago',
      exactUtc: '2026-11-08 13:00:00 UTC',
    });
  });

  it('displays Scopes and Last used columns with accessible UTC timestamp and All permissions popovers', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'account');

    const table = await screen.findByRole('table', { name: /personal api tokens/i });
    expect(within(table).getByRole('columnheader', { name: /^scopes$/i })).toBeInTheDocument();
    expect(within(table).getByRole('columnheader', { name: /^last used$/i })).toBeInTheDocument();

    const ciRow = within(table).getByText('nightly-iceberg-ci').closest('tr')!;
    const singleScopeBadge = within(ciRow).getByText('runs:execute');
    expect(singleScopeBadge).toBeInTheDocument();
    expect(singleScopeBadge).not.toHaveAttribute('title');
    const lastUsedTime = ciRow.querySelector('time');
    expect(lastUsedTime).not.toBeNull();
    expect(lastUsedTime).not.toHaveAttribute('title');
    const lastUsedTrigger = lastUsedTime!.closest('button')!;
    lastUsedTrigger.focus();
    await user.keyboard('{Enter}');
    expect(
      screen.getByRole('dialog', {
        name: 'Exact last used timestamp for nightly-iceberg-ci: 2026-12-23 11:00:00 UTC',
      }),
    ).toHaveTextContent('2026-12-23 11:00:00 UTC');
    await user.keyboard('{Escape}');
    expect(lastUsedTrigger).toHaveFocus();

    const legacyRow = within(table).getByText('dev-laptop-old').closest('tr')!;
    const allPermsTrigger = within(legacyRow).getByRole('button', { name: 'All permissions' });
    allPermsTrigger.focus();
    await user.keyboard(' ');
    expect(
      screen.getByRole('dialog', { name: 'Permission scope details for dev-laptop-old' }),
    ).toHaveTextContent('Inherits all live effective permissions');
    await user.keyboard('{Escape}');
    expect(allPermsTrigger).toHaveFocus();
    expect(within(legacyRow).getByText('Never used')).toBeInTheDocument();
  });

  it('supports scope presets, domain-grouped checkboxes, empty-scope validation, and Worker token minting', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'account');
    await screen.findByRole('heading', { name: 'Account Settings', level: 1 });

    await user.click(screen.getByRole('button', { name: /create api token/i }));
    const dialog = screen.getByRole('dialog', { name: /create personal api token/i });

    // Defaults to All my permissions (18 scopes for mock Platform Admin, including worker:execute).
    expect(within(dialog).getByText('18 scopes selected')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: /^all my permissions$/i })).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    // Click Read-only preset -> selects read-only subset.
    await user.click(within(dialog).getByRole('button', { name: /^read-only$/i }));
    expect(within(dialog).getByRole('button', { name: /^read-only$/i })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(within(dialog).getByText('5 scopes selected')).toBeInTheDocument();

    // Click Worker preset -> selects only worker:execute.
    await user.click(within(dialog).getByRole('button', { name: /^worker$/i }));
    expect(within(dialog).getByRole('button', { name: /^worker$/i })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(within(dialog).getByText('1 scope selected')).toBeInTheDocument();
    expect(await within(dialog).findByLabelText('Execute Platform Workers')).toBeChecked();
    expect(within(dialog).getByLabelText('Execute Runs')).not.toBeChecked();
    expect(within(dialog).getByLabelText('Manage Users & Sessions')).not.toBeChecked();
    expect(within(dialog).getByText('worker:execute')).toBeInTheDocument();
    expect(within(dialog).getAllByText('High risk').length).toBeGreaterThan(0);

    // Unchecking the last scope and submitting triggers inline validation error.
    await user.click(within(dialog).getByLabelText('Execute Platform Workers'));
    expect(within(dialog).getByText('0 scopes selected')).toBeInTheDocument();
    await user.type(within(dialog).getByLabelText(/token name/i), 'worker-eu-2');
    await user.click(within(dialog).getByRole('button', { name: /^create token$/i }));
    expect(within(dialog).getByRole('alert')).toHaveTextContent(
      /select at least one permission scope/i,
    );

    // Re-select Worker preset and submit.
    await user.click(within(dialog).getByRole('button', { name: /^worker$/i }));
    await user.click(within(dialog).getByRole('button', { name: /^create token$/i }));

    const banner = await screen.findByTestId('one-time-token-banner');
    expect(banner).toHaveTextContent(/token created: worker-eu-2/i);
    expect(within(banner).getByRole('button', { name: /^copy worker snippet$/i })).toBeEnabled();
    expect(within(banner).queryByTestId('worker-permission-notice')).not.toBeInTheDocument();

    const table = screen.getByRole('table', { name: /personal api tokens/i });
    const row = within(table).getByText('worker-eu-2').closest('tr')!;
    expect(within(row).getByText('worker:execute')).toBeInTheDocument();
    expect(within(row).getByText('Never used')).toBeInTheDocument();
  });

  it.each([
    ['pat.viewer', 'Viewer', false],
    ['riley.operator', 'Operator', true],
  ])(
    'filters modal scope checkboxes to the caller effective permissions and disables Worker preset for %s (%s)',
    async (username, _roleLabel, hasExecuteRuns) => {
      const user = userEvent.setup();
      renderAppAs(username, 'account');
      await screen.findByRole('heading', { name: 'Account Settings', level: 1 });

      await user.click(screen.getAllByRole('button', { name: /create api token/i })[0]!);
      const dialog = screen.getByRole('dialog', { name: /create personal api token/i });

      const workerPresetBtn = within(dialog).getByRole('button', { name: /^worker$/i });
      expect(workerPresetBtn).not.toBeDisabled();
      expect(workerPresetBtn).toHaveAttribute('aria-disabled', 'true');
      expect(workerPresetBtn).toHaveAccessibleDescription(
        'Requires worker:execute permission (platform admin or worker service account)',
      );
      expect(await within(dialog).findByLabelText('Read Catalog')).toBeChecked();
      expect(within(dialog).queryByLabelText('Execute Platform Workers')).not.toBeInTheDocument();
      if (hasExecuteRuns) {
        expect(within(dialog).getByLabelText('Execute Runs')).toBeChecked();
      } else {
        expect(within(dialog).queryByLabelText('Execute Runs')).not.toBeInTheDocument();
      }
      expect(within(dialog).queryByLabelText('Manage Users & Sessions')).not.toBeInTheDocument();
    },
  );

  it('renders All permissions badge and Never used text with remapped amber classes and no dark: overrides', async () => {
    server.use(
      http.get(`${API_BASE}/auth/tokens`, () =>
        HttpResponse.json([
          {
            id: 'tok-unscoped-active',
            name: 'prod-admin-cli',
            pqc_key_id: 'pqc-token-v1',
            created_at: '2026-12-01T00:00:00Z',
            expires_at: '2027-06-01T00:00:00Z',
            revoked_at: null,
            status: 'active',
            scopes: null,
            last_used_at: null,
          },
        ]),
      ),
    );

    renderAppAs('casey.admin', 'account');
    const table = await screen.findByRole('table', { name: 'Personal API tokens' });
    const row = within(table).getByText('prod-admin-cli').closest('tr')!;

    const allPermBadge = within(row).getByText('All permissions');
    expect(allPermBadge).toHaveClass('border-amber-600', 'bg-amber-100', 'text-amber-900');
    expect(allPermBadge.className).not.toContain('dark:');

    const neverUsed = within(row).getByText('Never used');
    expect(neverUsed).toHaveClass('text-amber-800');
    expect(neverUsed.className).not.toContain('dark:');
  });

  it('shows scope-based worker-permission-notice for Platform Admin when a revealed scoped token omits worker:execute', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'account');
    await screen.findByRole('heading', { name: 'Account Settings', level: 1 });

    await user.click(screen.getByRole('button', { name: /create api token/i }));
    const dialog = screen.getByRole('dialog', { name: /create personal api token/i });
    await user.type(within(dialog).getByLabelText(/token name/i), 'ci-audit-reader');
    await user.click(within(dialog).getByRole('button', { name: /^read-only$/i }));
    await user.click(within(dialog).getByRole('button', { name: /^create token$/i }));

    const banner = await screen.findByTestId('one-time-token-banner');
    expect(
      within(banner).queryByRole('button', { name: /copy worker snippet/i }),
    ).not.toBeInTheDocument();
    const notice = within(banner).getByTestId('worker-permission-notice');
    expect(notice).toHaveTextContent(/running unbak-worker requires worker:execute/i);
    expect(notice).toHaveTextContent(/this scoped token omits worker:execute/i);
    expect(notice).not.toHaveTextContent(/operator or admin role/i);
  });

  it('hides worker snippet when a revealed token is workspace-pinned even for a Platform Admin', async () => {
    const user = userEvent.setup();
    server.use(
      http.post(`${API_BASE}/auth/tokens`, () =>
        HttpResponse.json(
          {
            token: {
              id: '00000000-0000-4000-8032-000000000099',
              name: 'ws-pinned-ci',
              pqc_key_id: 'pqc-token-v1',
              scopes: null,
              workspace_id: '00000000-0000-4000-8000-000000000001',
              created_at: '2026-12-20T10:00:00Z',
              last_used_at: null,
              expires_at: '2027-03-20T10:00:00Z',
              revoked_at: null,
              status: 'active',
            },
            access_token: 'unbak_pqt_pinned_token_example',
            token_type: 'Bearer',
            token_signature_algorithm: 'ML-DSA-65',
          },
          { status: 201 },
        ),
      ),
    );

    renderAppAs('casey.admin', 'account');
    await screen.findByRole('heading', { name: 'Account Settings', level: 1 });

    await user.click(screen.getByRole('button', { name: /create api token/i }));
    const dialog = screen.getByRole('dialog', { name: /create personal api token/i });
    await user.type(within(dialog).getByLabelText(/token name/i), 'ws-pinned-ci');
    await user.click(within(dialog).getByRole('button', { name: /^create token$/i }));

    const banner = await screen.findByTestId('one-time-token-banner');
    expect(
      within(banner).queryByRole('button', { name: /copy worker snippet/i }),
    ).not.toBeInTheDocument();
    expect(within(banner).queryByTestId('worker-command-preview')).not.toBeInTheDocument();
    const notice = within(banner).getByTestId('worker-permission-notice');
    expect(notice).toHaveTextContent(/unpinned token with worker:execute/i);
    expect(notice).toHaveTextContent(/workspace-pinned token/i);
  });

  it('opens an accessible multi-scope popover with catalog labels and slugs, closing on Escape or outside click', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/auth/tokens`, () =>
        HttpResponse.json([
          {
            id: 'tok-multi',
            name: 'ci-audit-reader',
            pqc_key_id: 'pqc-token-v1',
            created_at: '2026-12-01T00:00:00Z',
            expires_at: '2027-06-01T00:00:00Z',
            revoked_at: null,
            status: 'active',
            scopes: ['catalog:read', 'audit:read', 'samples:view_masked', 'pipelines:dry_run'],
            last_used_at: null,
          },
        ]),
      ),
    );

    renderAppAs('casey.admin', 'account');
    const table = await screen.findByRole('table', { name: 'Personal API tokens' });
    const row = within(table).getByText('ci-audit-reader').closest('tr')!;
    const trigger = within(row).getByRole('button', { name: /^4 scopes for ci-audit-reader$/i });

    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).not.toHaveAttribute('aria-controls');

    // Open via click / activation.
    await user.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    const controlsId = trigger.getAttribute('aria-controls');
    expect(controlsId).toBeTruthy();

    const popover = screen.getByRole('dialog', { name: /granted scopes for ci-audit-reader/i });
    expect(popover).toHaveAttribute('id', controlsId!);
    expect(within(popover).getByText('Granted scopes (4)')).toBeVisible();

    const scrollRegion = within(popover).getByRole('region', {
      name: 'Granted scopes list for ci-audit-reader',
    });
    expect(scrollRegion).toHaveAttribute('tabindex', '0');
    expect(scrollRegion).toHaveClass('overflow-y-auto');
    expect(within(scrollRegion).getByRole('list')).toBeInTheDocument();

    expect(await within(scrollRegion).findByText('Read Catalog')).toBeVisible();
    expect(within(scrollRegion).getByText('catalog:read')).toBeVisible();
    expect(within(scrollRegion).getByText('audit:read')).toBeVisible();
    expect(within(scrollRegion).getByText('samples:view_masked')).toBeVisible();
    expect(within(scrollRegion).getByText('pipelines:dry_run')).toBeVisible();

    // Focusing and scrolling inside the ScrollableRegion keeps the popover open.
    scrollRegion.focus();
    expect(scrollRegion).toHaveFocus();
    fireEvent.scroll(scrollRegion);
    expect(
      screen.getByRole('dialog', { name: /granted scopes for ci-audit-reader/i }),
    ).toBeVisible();
    expect(trigger).toHaveAttribute('aria-expanded', 'true');

    // Escape closes the popover and restores focus to the trigger.
    await user.keyboard('{Escape}');
    expect(
      screen.queryByRole('dialog', { name: /granted scopes for ci-audit-reader/i }),
    ).not.toBeInTheDocument();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveFocus();

    // Re-open via keyboard Enter and dismiss via outside click.
    await user.keyboard('{Enter}');
    expect(
      screen.getByRole('dialog', { name: /granted scopes for ci-audit-reader/i }),
    ).toBeVisible();
    await user.click(screen.getByRole('heading', { name: 'Personal API Tokens', level: 2 }));
    expect(
      screen.queryByRole('dialog', { name: /granted scopes for ci-audit-reader/i }),
    ).not.toBeInTheDocument();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
  });

  it('keeps aria-pressed on All my permissions even when user permissions match Read-only preset', async () => {
    const user = userEvent.setup();
    renderAppAs('pat.viewer', 'account');
    await screen.findByRole('heading', { name: 'Account Settings', level: 1 });

    await user.click(screen.getByRole('button', { name: /create api token/i }));
    const dialog = screen.getByRole('dialog', { name: /create personal api token/i });

    const readOnlyBtn = within(dialog).getByRole('button', { name: /^read-only$/i });
    const allBtn = within(dialog).getByRole('button', { name: /^all my permissions$/i });

    // Defaults to All my permissions on open even though Viewer's permissions equal Read-only.
    expect(allBtn).toHaveAttribute('aria-pressed', 'true');
    expect(readOnlyBtn).toHaveAttribute('aria-pressed', 'false');

    // Clicking Read-only highlights Read-only.
    await user.click(readOnlyBtn);
    expect(readOnlyBtn).toHaveAttribute('aria-pressed', 'true');
    expect(allBtn).toHaveAttribute('aria-pressed', 'false');

    // Clicking All my permissions highlights All my permissions again.
    await user.click(allBtn);
    expect(allBtn).toHaveAttribute('aria-pressed', 'true');
    expect(readOnlyBtn).toHaveAttribute('aria-pressed', 'false');
  });

  it('places uncataloged permissions in Other and falls back gracefully when GET /api/permissions fails', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/permissions`, () =>
        HttpResponse.json(
          { error: { code: 'internal', message: 'catalog unavailable' } },
          { status: 500 },
        ),
      ),
    );

    renderAppAs('pat.viewer', 'account');
    await screen.findByRole('heading', { name: 'Account Settings', level: 1 });

    await user.click(screen.getByRole('button', { name: /create api token/i }));
    const dialog = screen.getByRole('dialog', { name: /create personal api token/i });

    expect(within(dialog).getByText('Other')).toBeVisible();
    expect(within(dialog).getByLabelText('catalog:read')).toBeChecked();
  });

  it('exposes Permission scopes and domain subgroups as accessible groups and links scopesError via aria-describedby', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'account');
    await screen.findByRole('heading', { name: 'Account Settings', level: 1 });

    await user.click(screen.getByRole('button', { name: /create api token/i }));
    const dialog = screen.getByRole('dialog', { name: /create personal api token/i });

    const scopesGroup = within(dialog).getByRole('group', { name: /^permission scopes$/i });
    expect(scopesGroup.tagName).toBe('FIELDSET');
    expect(scopesGroup.firstElementChild?.tagName).toBe('LEGEND');
    expect(scopesGroup).not.toHaveAttribute('aria-describedby');

    const pipelinesGroup = await within(scopesGroup).findByRole('group', {
      name: 'Pipelines & Execution',
    });
    for (const label of [
      'Pipelines & Execution',
      'Catalog & Sources',
      'Classification & Samples',
      'Governance & Policies',
      'Keys & Audit',
      'Administration',
    ]) {
      const subgroup = within(scopesGroup).getByRole('group', { name: label });
      expect(subgroup.tagName).toBe('FIELDSET');
      expect(subgroup.firstElementChild?.tagName).toBe('LEGEND');
    }

    const runsCheckbox = within(pipelinesGroup).getByRole('checkbox', {
      name: 'Execute Runs',
    });
    expect(runsCheckbox).not.toHaveAttribute('aria-invalid');
    const runsDescribedByIds = (runsCheckbox.getAttribute('aria-describedby') ?? '')
      .split(/\s+/)
      .filter(Boolean);
    expect(runsDescribedByIds).toContain(`${runsCheckbox.id}-code`);
    expect(runsDescribedByIds).toContain(`${runsCheckbox.id}-desc`);
    expect(runsDescribedByIds).not.toContain(`${runsCheckbox.id}-risk`);
    expect(document.getElementById(`${runsCheckbox.id}-code`)).toHaveTextContent('runs:execute');
    expect(document.getElementById(`${runsCheckbox.id}-desc`)).toHaveTextContent(/.+/);

    // High-risk scopes also link their High risk badge via aria-describedby.
    const usersManageCheckbox = within(scopesGroup).getByRole('checkbox', {
      name: 'Manage Users & Sessions',
    });
    const usersManageDescribedByIds = (usersManageCheckbox.getAttribute('aria-describedby') ?? '')
      .split(/\s+/)
      .filter(Boolean);
    expect(usersManageDescribedByIds).toEqual([
      `${usersManageCheckbox.id}-code`,
      `${usersManageCheckbox.id}-risk`,
      `${usersManageCheckbox.id}-desc`,
    ]);
    expect(document.getElementById(`${usersManageCheckbox.id}-code`)).toHaveTextContent(
      'users:manage',
    );
    expect(document.getElementById(`${usersManageCheckbox.id}-risk`)).toHaveTextContent(
      /^High risk$/,
    );
    expect(document.getElementById(`${usersManageCheckbox.id}-desc`)).toHaveTextContent(/.+/);

    const allScopeCheckboxesBeforeError = within(scopesGroup).getAllByRole('checkbox');
    const initialDescribedByByCheckbox = new Map(
      allScopeCheckboxesBeforeError.map((cb) => [cb, cb.getAttribute('aria-describedby')]),
    );

    // Trigger empty-scope validation error.
    await user.click(within(dialog).getByRole('button', { name: /^worker$/i }));
    await user.click(within(dialog).getByLabelText('Execute Platform Workers'));
    const nameInput = within(dialog).getByLabelText(/token name/i);
    await user.click(nameInput);
    await user.paste('scoped-check');
    await user.click(within(dialog).getByRole('button', { name: /^create token$/i }));

    const alert = within(scopesGroup).getByRole('alert');
    expect(alert).toHaveTextContent(/select at least one permission scope/i);
    expect(alert.id).not.toBe('');
    expect(scopesGroup).not.toHaveAttribute('aria-invalid');
    expect(scopesGroup).toHaveAttribute('aria-describedby', alert.id);

    const allScopeCheckboxes = within(scopesGroup).getAllByRole('checkbox');
    expect(allScopeCheckboxes.length).toBeGreaterThan(0);
    for (const cb of allScopeCheckboxes) {
      expect(cb).toHaveAttribute('aria-invalid', 'true');
      const baseDescribedBy = initialDescribedByByCheckbox.get(cb);
      expect(baseDescribedBy).toBeTruthy();
      expect(cb).toHaveAttribute('aria-describedby', `${baseDescribedBy} ${alert.id}`);
    }
    expect(allScopeCheckboxes[0]).toHaveFocus();
    expect(within(dialog).getByRole('button', { name: /^worker$/i })).not.toHaveFocus();

    // Selecting a scope clears the error and invalid state while keeping metadata descriptions linked.
    await user.click(within(dialog).getByRole('button', { name: /^worker$/i }));
    expect(within(scopesGroup).queryByRole('alert')).not.toBeInTheDocument();
    expect(scopesGroup).not.toHaveAttribute('aria-describedby');
    for (const cb of allScopeCheckboxes) {
      expect(cb).not.toHaveAttribute('aria-invalid');
      expect(cb).toHaveAttribute('aria-describedby', initialDescribedByByCheckbox.get(cb)!);
    }
  });

  it('opens and dismisses the multi-scope popover via keyboard and Escape', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'account');
    await screen.findByRole('heading', { name: 'Account Settings', level: 1 });

    await user.click(screen.getByRole('button', { name: /create api token/i }));
    const dialog = screen.getByRole('dialog', { name: /create personal api token/i });

    await user.click(within(dialog).getByRole('button', { name: /^read-only$/i }));
    const nameInput = within(dialog).getByLabelText(/token name/i);
    await user.click(nameInput);
    await user.paste('readonly-ci');
    await user.click(within(dialog).getByRole('button', { name: /^create token$/i }));

    await screen.findByTestId('one-time-token-banner');

    const table = screen.getByRole('table', { name: 'Personal API tokens' });
    const row = within(table).getByText('readonly-ci').closest('tr')!;
    const trigger = within(row).getByRole('button', { name: /^5 scopes for readonly-ci$/i });
    expect(trigger).toHaveTextContent(/^5 scopes$/);

    expect(trigger).not.toHaveAttribute('title');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).not.toHaveAttribute('aria-controls');

    trigger.focus();
    await user.keyboard('{Enter}');

    const popover = screen.getByRole('dialog', { name: /granted scopes for readonly-ci/i });
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(trigger).toHaveAttribute('aria-controls', popover.id);
    expect(trigger).toHaveAttribute('aria-describedby', popover.id);
    expect(within(popover).getByText('Granted scopes (5)')).toBeInTheDocument();
    for (const scope of [
      'catalog:read',
      'keys:read',
      'audit:read',
      'samples:view_masked',
      'pipelines:dry_run',
    ]) {
      expect(within(popover).getByText(scope)).toBeInTheDocument();
    }

    await user.keyboard('{Escape}');
    expect(
      screen.queryByRole('dialog', { name: /granted scopes for readonly-ci/i }),
    ).not.toBeInTheDocument();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveFocus();
  });

  it('moves focus into TokenScopesBadge ScrollableRegion on open, cycles Tab / Shift+Tab with Close, and restores focus on Close or Escape', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/auth/tokens`, () =>
        HttpResponse.json([
          {
            id: 'tok-keyboard-focus',
            name: 'keyboard-scopes-ci',
            pqc_key_id: 'pqc-token-v1',
            created_at: '2026-12-01T00:00:00Z',
            expires_at: '2027-06-01T00:00:00Z',
            revoked_at: null,
            status: 'active',
            scopes: [
              'catalog:read',
              'keys:read',
              'audit:read',
              'samples:view_masked',
              'pipelines:dry_run',
            ],
            last_used_at: null,
          },
        ]),
      ),
    );

    renderAppAs('casey.admin', 'account');
    const table = await screen.findByRole('table', { name: 'Personal API tokens' });
    const row = within(table).getByText('keyboard-scopes-ci').closest('tr')!;
    const trigger = within(row).getByRole('button', {
      name: /^5 scopes for keyboard-scopes-ci$/i,
    });
    expect(trigger).toHaveTextContent(/^5 scopes$/);

    expect(trigger).toHaveAttribute('aria-haspopup', 'dialog');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');

    // Open via keyboard Enter -> focus moves immediately into the ScrollableRegion.
    trigger.focus();
    await user.keyboard('{Enter}');

    const popover = screen.getByRole('dialog', { name: /granted scopes for keyboard-scopes-ci/i });
    expect(popover).toHaveAttribute('tabindex', '-1');

    const scrollRegion = within(popover).getByRole('region', {
      name: 'Granted scopes list for keyboard-scopes-ci',
    });
    const closeBtn = within(popover).getByRole('button', { name: /^close$/i });

    expect(scrollRegion).toHaveFocus();

    // Tab cycles forward: ScrollableRegion -> Close -> ScrollableRegion without dismissing.
    await user.tab();
    expect(
      screen.getByRole('dialog', { name: /granted scopes for keyboard-scopes-ci/i }),
    ).toBeVisible();
    expect(closeBtn).toHaveFocus();

    await user.tab();
    expect(
      screen.getByRole('dialog', { name: /granted scopes for keyboard-scopes-ci/i }),
    ).toBeVisible();
    expect(scrollRegion).toHaveFocus();

    // Shift+Tab cycles backward: ScrollableRegion -> Close -> ScrollableRegion.
    await user.tab({ shift: true });
    expect(
      screen.getByRole('dialog', { name: /granted scopes for keyboard-scopes-ci/i }),
    ).toBeVisible();
    expect(closeBtn).toHaveFocus();

    await user.tab({ shift: true });
    expect(
      screen.getByRole('dialog', { name: /granted scopes for keyboard-scopes-ci/i }),
    ).toBeVisible();
    expect(scrollRegion).toHaveFocus();

    // Activating Close via keyboard closes the dialog and restores focus to the trigger.
    await user.tab();
    expect(closeBtn).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(
      screen.queryByRole('dialog', { name: /granted scopes for keyboard-scopes-ci/i }),
    ).not.toBeInTheDocument();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveFocus();

    // Re-open, verify inner scroll keeps popover open, outer container scroll dismisses it.
    await user.keyboard('{Enter}');
    const reopenedPopover = screen.getByRole('dialog', {
      name: /granted scopes for keyboard-scopes-ci/i,
    });
    const reopenedScrollRegion = within(reopenedPopover).getByRole('region', {
      name: 'Granted scopes list for keyboard-scopes-ci',
    });
    expect(reopenedScrollRegion).toHaveFocus();

    fireEvent.scroll(reopenedScrollRegion);
    expect(
      screen.getByRole('dialog', { name: /granted scopes for keyboard-scopes-ci/i }),
    ).toBeVisible();

    const tableRegion = screen.getByRole('region', { name: 'Personal API tokens table' });
    fireEvent.scroll(tableRegion);
    expect(
      screen.queryByRole('dialog', { name: /granted scopes for keyboard-scopes-ci/i }),
    ).not.toBeInTheDocument();

    // Re-open and move focus to an external control -> closes without stealing focus back.
    await user.click(trigger);
    expect(
      screen.getByRole('dialog', { name: /granted scopes for keyboard-scopes-ci/i }),
    ).toBeVisible();
    const createBtn = screen.getByRole('button', { name: /create api token/i });
    act(() => {
      createBtn.focus();
    });
    expect(
      screen.queryByRole('dialog', { name: /granted scopes for keyboard-scopes-ci/i }),
    ).not.toBeInTheDocument();
    expect(createBtn).toHaveFocus();
  });

  it('displays Active Sessions with current session badge and disables Sign out other devices when only current session exists', async () => {
    server.use(
      http.get(`${API_BASE}/auth/sessions`, () =>
        HttpResponse.json([
          {
            id: '00000000-0000-4000-8027-000000000001',
            device: 'Chrome on macOS',
            client_ip: '192.0.2.10',
            created_at: '2026-12-23T11:30:00Z',
            last_seen_at: '2026-12-23T11:44:00Z',
            expires_at: '2026-12-24T11:30:00Z',
            is_current: true,
          },
        ]),
      ),
    );

    renderAppAs('pat.viewer', 'account');
    await screen.findByRole('heading', { name: 'Active Sessions', level: 2 });

    const sessionsTable = await screen.findByRole('table', { name: /active sessions/i });
    expect(within(sessionsTable).getByText('Chrome on macOS')).toBeInTheDocument();
    expect(within(sessionsTable).getByText('192.0.2.10')).toBeInTheDocument();
    expect(within(sessionsTable).getByText('Current session')).toBeInTheDocument();

    const signOutOthersBtn = screen.getByRole('button', { name: /sign out other devices/i });
    expect(signOutOthersBtn).not.toBeDisabled();
    expect(signOutOthersBtn).toHaveAttribute('aria-disabled', 'true');
    expect(signOutOthersBtn).not.toHaveAttribute('title');
    expect(signOutOthersBtn).toHaveAccessibleDescription('No other active sessions to sign out');
  });

  it('allows revoking an individual session and signing out all other devices while preserving current session and API tokens', async () => {
    const user = userEvent.setup();
    let mockSessions = [
      {
        id: '00000000-0000-4000-8027-000000000001',
        device: 'Chrome on macOS',
        client_ip: '198.51.100.14',
        created_at: '2026-12-23T10:00:00Z',
        last_seen_at: '2026-12-23T11:44:00Z',
        expires_at: '2026-12-24T10:00:00Z',
        is_current: true,
      },
      {
        id: '00000000-0000-4000-8027-000000000002',
        device: 'Safari on iOS',
        client_ip: '203.0.113.42',
        created_at: '2026-12-22T09:15:00Z',
        last_seen_at: '2026-12-23T08:00:00Z',
        expires_at: '2026-12-23T21:15:00Z',
        is_current: false,
      },
      {
        id: '00000000-0000-4000-8027-000000000003',
        device: 'Firefox on Linux',
        client_ip: '198.51.100.99',
        created_at: '2026-12-21T16:40:00Z',
        last_seen_at: '2026-12-22T14:20:00Z',
        expires_at: '2026-12-24T04:00:00Z',
        is_current: false,
      },
    ];

    server.use(
      http.get(`${API_BASE}/auth/sessions`, () => HttpResponse.json(mockSessions)),
      http.delete(`${API_BASE}/auth/sessions/:id`, ({ params }) => {
        const id = String(params.id);
        mockSessions = mockSessions.filter((s) => s.id !== id);
        return HttpResponse.json({ id, revoked: true });
      }),
      http.post(`${API_BASE}/auth/logout-all`, () => {
        const before = mockSessions.length;
        mockSessions = mockSessions.filter((s) => s.is_current);
        return HttpResponse.json({ revoked_count: before - mockSessions.length });
      }),
    );

    renderAppAs('riley.operator', 'account');
    const sessionsTable = await screen.findByRole('table', { name: /active sessions/i });

    expect(within(sessionsTable).getByText('Chrome on macOS')).toBeInTheDocument();
    expect(within(sessionsTable).getByText('Safari on iOS')).toBeInTheDocument();
    expect(within(sessionsTable).getByText('Firefox on Linux')).toBeInTheDocument();

    // Personal API token is still present in its own table.
    const tokensTable = await screen.findByRole('table', { name: /personal api tokens/i });
    expect(within(tokensTable).getByText('nightly-iceberg-ci')).toBeInTheDocument();

    // Revoke single non-current session (Safari on iOS).
    const safariRow = within(sessionsTable).getByText('Safari on iOS').closest('tr')!;
    await user.click(
      within(safariRow).getByRole('button', { name: /revoke session safari on ios/i }),
    );

    const confirmation = await screen.findByTestId('session-revoke-confirmation-banner');
    expect(confirmation).toHaveTextContent(/revoked session on safari on ios/i);
    await waitFor(() => {
      expect(within(sessionsTable).queryByText('Safari on iOS')).not.toBeInTheDocument();
    });
    expect(within(sessionsTable).getByText('Chrome on macOS')).toBeInTheDocument();
    expect(within(sessionsTable).getByText('Firefox on Linux')).toBeInTheDocument();

    // Sign out all other devices via inline confirmation.
    const signOutBtn = screen.getByRole('button', { name: /sign out other devices/i });
    expect(signOutBtn).toBeEnabled();
    await user.click(signOutBtn);
    await user.click(screen.getByRole('button', { name: /confirm sign out/i }));

    await waitFor(() => {
      expect(within(sessionsTable).queryByText('Firefox on Linux')).not.toBeInTheDocument();
    });
    expect(await screen.findByTestId('session-revoke-confirmation-banner')).toHaveTextContent(
      /signed out 1 other device/i,
    );
    expect(within(sessionsTable).getByText('Chrome on macOS')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /sign out other devices/i })).toHaveAttribute(
      'aria-disabled',
      'true',
    );

    // Personal API token remains intact after revoking sessions.
    expect(within(tokensTable).getByText('nightly-iceberg-ci')).toBeInTheDocument();
  });

  it('restores focus to the next non-current Revoke button when revoking a middle session', async () => {
    const user = userEvent.setup();
    let mockSessions = [
      {
        id: '00000000-0000-4000-8028-000000000001',
        device: 'Safari on iOS',
        client_ip: '203.0.113.42',
        created_at: '2026-12-23T10:00:00Z',
        last_seen_at: '2026-12-23T11:55:00Z',
        expires_at: '2026-12-23T22:00:00Z',
        is_current: false,
      },
      {
        id: '00000000-0000-4000-8028-000000000002',
        device: 'Chrome on macOS',
        client_ip: '198.51.100.10',
        created_at: '2026-12-23T09:00:00Z',
        last_seen_at: '2026-12-23T11:50:00Z',
        expires_at: '2026-12-23T21:00:00Z',
        is_current: true,
      },
      {
        id: '00000000-0000-4000-8028-000000000003',
        device: 'Firefox on Linux',
        client_ip: '198.51.100.20',
        created_at: '2026-12-22T09:15:00Z',
        last_seen_at: '2026-12-23T08:00:00Z',
        expires_at: '2026-12-23T21:15:00Z',
        is_current: false,
      },
      {
        id: '00000000-0000-4000-8028-000000000004',
        device: 'Edge on Windows',
        client_ip: '198.51.100.30',
        created_at: '2026-12-21T16:40:00Z',
        last_seen_at: '2026-12-22T14:20:00Z',
        expires_at: '2026-12-24T04:00:00Z',
        is_current: false,
      },
    ];

    server.use(
      http.get(`${API_BASE}/auth/sessions`, () => HttpResponse.json(mockSessions)),
      http.delete(`${API_BASE}/auth/sessions/:id`, ({ params }) => {
        const id = String(params.id);
        mockSessions = mockSessions.filter((s) => s.id !== id);
        return HttpResponse.json({ id, revoked: true });
      }),
    );

    renderAppAs('riley.operator', 'account');
    const sessionsTable = await screen.findByRole('table', { name: /active sessions/i });

    const firefoxBtn = within(sessionsTable).getByRole('button', {
      name: /revoke session firefox on linux/i,
    });
    firefoxBtn.focus();
    await user.keyboard('{Enter}');

    await waitFor(() => {
      expect(within(sessionsTable).queryByText('Firefox on Linux')).not.toBeInTheDocument();
    });
    await waitFor(() => {
      expect(
        within(sessionsTable).getByRole('button', { name: /revoke session edge on windows/i }),
      ).toHaveFocus();
    });
  });

  it('restores focus to the previous non-current Revoke button when revoking the last session', async () => {
    const user = userEvent.setup();
    let mockSessions = [
      {
        id: '00000000-0000-4000-8029-000000000001',
        device: 'Chrome on macOS',
        client_ip: '203.0.113.42',
        created_at: '2026-12-23T10:00:00Z',
        last_seen_at: '2026-12-23T11:55:00Z',
        expires_at: '2026-12-23T22:00:00Z',
        is_current: true,
      },
      {
        id: '00000000-0000-4000-8029-000000000002',
        device: 'Safari on iOS',
        client_ip: '198.51.100.14',
        created_at: '2026-12-22T09:15:00Z',
        last_seen_at: '2026-12-23T08:00:00Z',
        expires_at: '2026-12-23T21:15:00Z',
        is_current: false,
      },
      {
        id: '00000000-0000-4000-8029-000000000003',
        device: 'Firefox on Linux',
        client_ip: '198.51.100.99',
        created_at: '2026-12-21T16:40:00Z',
        last_seen_at: '2026-12-22T14:20:00Z',
        expires_at: '2026-12-24T04:00:00Z',
        is_current: false,
      },
    ];

    server.use(
      http.get(`${API_BASE}/auth/sessions`, () => HttpResponse.json(mockSessions)),
      http.delete(`${API_BASE}/auth/sessions/:id`, ({ params }) => {
        const id = String(params.id);
        mockSessions = mockSessions.filter((s) => s.id !== id);
        return HttpResponse.json({ id, revoked: true });
      }),
    );

    renderAppAs('riley.operator', 'account');
    const sessionsTable = await screen.findByRole('table', { name: /active sessions/i });

    const firefoxBtn = within(sessionsTable).getByRole('button', {
      name: /revoke session firefox on linux/i,
    });
    firefoxBtn.focus();
    await user.keyboard('{Enter}');

    await waitFor(() => {
      expect(within(sessionsTable).queryByText('Firefox on Linux')).not.toBeInTheDocument();
    });
    await waitFor(() => {
      expect(
        within(sessionsTable).getByRole('button', { name: /revoke session safari on ios/i }),
      ).toHaveFocus();
    });
  });

  it('restores focus to the Active Sessions heading when revoking the only non-current session', async () => {
    const user = userEvent.setup();
    let mockSessions = [
      {
        id: '00000000-0000-4000-8030-000000000001',
        device: 'Chrome on macOS',
        client_ip: '203.0.113.42',
        created_at: '2026-12-23T10:00:00Z',
        last_seen_at: '2026-12-23T11:55:00Z',
        expires_at: '2026-12-23T22:00:00Z',
        is_current: true,
      },
      {
        id: '00000000-0000-4000-8030-000000000002',
        device: 'Safari on iOS',
        client_ip: '198.51.100.14',
        created_at: '2026-12-22T09:15:00Z',
        last_seen_at: '2026-12-23T08:00:00Z',
        expires_at: '2026-12-23T21:15:00Z',
        is_current: false,
      },
    ];

    server.use(
      http.get(`${API_BASE}/auth/sessions`, () => HttpResponse.json(mockSessions)),
      http.delete(`${API_BASE}/auth/sessions/:id`, ({ params }) => {
        const id = String(params.id);
        mockSessions = mockSessions.filter((s) => s.id !== id);
        return HttpResponse.json({ id, revoked: true });
      }),
    );

    renderAppAs('riley.operator', 'account');
    const sessionsTable = await screen.findByRole('table', { name: /active sessions/i });

    const safariBtn = within(sessionsTable).getByRole('button', {
      name: /revoke session safari on ios/i,
    });
    safariBtn.focus();
    await user.keyboard('{Enter}');

    await waitFor(() => {
      expect(within(sessionsTable).queryByText('Safari on iOS')).not.toBeInTheDocument();
    });
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /active sessions/i, level: 2 })).toHaveFocus();
    });
  });

  it('keeps keyboard focus on the Revoke button while pending and on error, and blocks duplicate revoke requests', async () => {
    const user = userEvent.setup();
    const mockSessions = [
      {
        id: '00000000-0000-4000-8031-000000000001',
        device: 'Chrome on macOS',
        client_ip: '203.0.113.42',
        created_at: '2026-12-23T10:00:00Z',
        last_seen_at: '2026-12-23T11:55:00Z',
        expires_at: '2026-12-23T22:00:00Z',
        is_current: true,
      },
      {
        id: '00000000-0000-4000-8031-000000000002',
        device: 'Safari on iOS',
        client_ip: '198.51.100.14',
        created_at: '2026-12-22T09:15:00Z',
        last_seen_at: '2026-12-23T08:00:00Z',
        expires_at: '2026-12-23T21:15:00Z',
        is_current: false,
      },
    ];

    let deleteCalls = 0;
    const deleteGate: { finish: (() => void) | null } = { finish: null };
    server.use(
      http.get(`${API_BASE}/auth/sessions`, () => HttpResponse.json(mockSessions)),
      http.delete(`${API_BASE}/auth/sessions/:id`, () => {
        deleteCalls += 1;
        return new Promise<Response>((resolve) => {
          deleteGate.finish = () => {
            resolve(
              HttpResponse.json(
                { error: { code: 'internal', message: 'session store temporarily unavailable' } },
                { status: 500 },
              ),
            );
          };
        });
      }),
    );

    renderAppAs('riley.operator', 'account');
    const sessionsTable = await screen.findByRole('table', { name: /active sessions/i });

    const safariBtn = within(sessionsTable).getByRole('button', {
      name: /revoke session safari on ios/i,
    });
    safariBtn.focus();
    await user.keyboard('{Enter}');

    await waitFor(() => {
      expect(safariBtn).toHaveAttribute('aria-busy', 'true');
    });
    expect(safariBtn).toHaveTextContent('Revoking…');
    expect(safariBtn).not.toBeDisabled();
    expect(safariBtn).toHaveAttribute('aria-disabled', 'true');
    expect(safariBtn).toHaveFocus();

    // Duplicate activations while pending must be suppressed without losing focus.
    await user.click(safariBtn);
    await user.keyboard('{Enter}');
    expect(deleteCalls).toBe(1);
    expect(safariBtn).toHaveFocus();

    expect(deleteGate.finish).not.toBeNull();
    deleteGate.finish?.();

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /session store temporarily unavailable/i,
    );
    expect(within(sessionsTable).getByText('Safari on iOS')).toBeInTheDocument();
    await waitFor(() => {
      expect(safariBtn).toHaveTextContent('Revoke');
    });
    expect(safariBtn).not.toHaveAttribute('aria-disabled');
    expect(safariBtn).not.toHaveAttribute('aria-busy');
    expect(safariBtn).toHaveFocus();
  });

  it('keeps independent pending states during concurrent session and API token revocations', async () => {
    const user = userEvent.setup();
    const sessionAId = '00000000-0000-4000-8031-000000000011';
    const sessionBId = '00000000-0000-4000-8031-000000000012';
    let mockSessions = [
      {
        id: '00000000-0000-4000-8031-000000000010',
        device: 'Chrome on macOS',
        client_ip: '203.0.113.42',
        created_at: '2026-12-23T10:00:00Z',
        last_seen_at: '2026-12-23T11:55:00Z',
        expires_at: '2026-12-23T22:00:00Z',
        is_current: true,
      },
      {
        id: sessionAId,
        device: 'Safari on iOS',
        client_ip: '198.51.100.14',
        created_at: '2026-12-22T09:15:00Z',
        last_seen_at: '2026-12-23T08:00:00Z',
        expires_at: '2026-12-23T21:15:00Z',
        is_current: false,
      },
      {
        id: sessionBId,
        device: 'Firefox on Linux',
        client_ip: '198.51.100.15',
        created_at: '2026-12-22T10:00:00Z',
        last_seen_at: '2026-12-23T09:00:00Z',
        expires_at: '2026-12-23T21:30:00Z',
        is_current: false,
      },
    ];

    const tokenAId = '00000000-0000-4000-8032-000000000021';
    const tokenBId = '00000000-0000-4000-8032-000000000022';
    let mockTokens: {
      id: string;
      name: string;
      token_prefix: string;
      scopes: string[];
      status: string;
      created_at: string;
      expires_at: string;
      last_used_at: string | null;
      revoked_at: string | null;
    }[] = [
      {
        id: tokenAId,
        name: 'worker-alpha',
        token_prefix: 'unbak_pqt_aaaa',
        scopes: ['runs:execute'],
        status: 'active',
        created_at: '2026-12-20T10:00:00Z',
        expires_at: '2027-03-20T10:00:00Z',
        last_used_at: null,
        revoked_at: null,
      },
      {
        id: tokenBId,
        name: 'worker-beta',
        token_prefix: 'unbak_pqt_bbbb',
        scopes: ['runs:execute'],
        status: 'active',
        created_at: '2026-12-21T10:00:00Z',
        expires_at: '2027-03-21T10:00:00Z',
        last_used_at: null,
        revoked_at: null,
      },
    ];

    const sessionResolvers = new Map<string, () => void>();
    const sessionCalls = new Map<string, number>();
    const tokenResolvers = new Map<string, () => void>();
    const tokenCalls = new Map<string, number>();

    server.use(
      http.get(`${API_BASE}/auth/sessions`, () => HttpResponse.json(mockSessions)),
      http.delete(`${API_BASE}/auth/sessions/:id`, ({ params }) => {
        const id = String(params.id);
        sessionCalls.set(id, (sessionCalls.get(id) ?? 0) + 1);
        return new Promise<Response>((resolve) => {
          sessionResolvers.set(id, () => {
            mockSessions = mockSessions.filter((s) => s.id !== id);
            resolve(new HttpResponse(null, { status: 204 }));
          });
        });
      }),
      http.get(`${API_BASE}/auth/tokens`, () => HttpResponse.json(mockTokens)),
      http.delete(`${API_BASE}/auth/tokens/:id`, ({ params }) => {
        const id = String(params.id);
        tokenCalls.set(id, (tokenCalls.get(id) ?? 0) + 1);
        return new Promise<Response>((resolve) => {
          tokenResolvers.set(id, () => {
            mockTokens = mockTokens.map((t) =>
              t.id === id ? { ...t, status: 'revoked', revoked_at: '2026-12-26T18:00:00Z' } : t,
            );
            resolve(new HttpResponse(null, { status: 204 }));
          });
        });
      }),
    );

    renderAppAs('riley.operator', 'account');

    // 1. Concurrent session revocations
    const sessionsTable = await screen.findByRole('table', { name: /active sessions/i });
    const safariBtn = within(sessionsTable).getByRole('button', {
      name: /revoke session safari on ios/i,
    });
    const firefoxBtn = within(sessionsTable).getByRole('button', {
      name: /revoke session firefox on linux/i,
    });

    await user.click(safariBtn);
    await user.click(firefoxBtn);

    await waitFor(() => {
      expect(safariBtn).toHaveAttribute('aria-busy', 'true');
      expect(firefoxBtn).toHaveAttribute('aria-busy', 'true');
    });
    expect(safariBtn).toHaveTextContent('Revoking…');
    expect(firefoxBtn).toHaveTextContent('Revoking…');

    // Duplicate click on an already-pending row does not dispatch a second request.
    await user.click(firefoxBtn);
    expect(sessionCalls.get(sessionAId)).toBe(1);
    expect(sessionCalls.get(sessionBId)).toBe(1);

    // Resolve session A first; session B must remain pending.
    sessionResolvers.get(sessionAId)?.();
    await waitFor(() => {
      expect(within(sessionsTable).queryByText('Safari on iOS')).not.toBeInTheDocument();
    });
    expect(firefoxBtn).toHaveAttribute('aria-busy', 'true');
    expect(firefoxBtn).toHaveAttribute('aria-disabled', 'true');
    expect(firefoxBtn).toHaveTextContent('Revoking…');

    // Resolve session B; it clears and disappears.
    sessionResolvers.get(sessionBId)?.();
    await waitFor(() => {
      expect(within(sessionsTable).queryByText('Firefox on Linux')).not.toBeInTheDocument();
    });

    // 2. Concurrent API token revocations
    const tokensTable = await screen.findByRole('table', { name: /personal api tokens/i });
    const alphaRow = within(tokensTable).getByText('worker-alpha').closest('tr')!;
    const betaRow = within(tokensTable).getByText('worker-beta').closest('tr')!;

    await user.click(
      within(alphaRow).getByRole('button', { name: /^revoke api token worker-alpha$/i }),
    );
    const confirmAlphaBtn = within(alphaRow).getByRole('button', {
      name: /^confirm revoke api token worker-alpha$/i,
    });
    await user.click(confirmAlphaBtn);

    await user.click(
      within(betaRow).getByRole('button', { name: /^revoke api token worker-beta$/i }),
    );
    const confirmBetaBtn = within(betaRow).getByRole('button', {
      name: /^confirm revoke api token worker-beta$/i,
    });
    await user.click(confirmBetaBtn);

    await waitFor(() => {
      expect(confirmAlphaBtn).toHaveAttribute('aria-busy', 'true');
      expect(confirmBetaBtn).toHaveAttribute('aria-busy', 'true');
    });
    expect(confirmAlphaBtn).toHaveAttribute('aria-disabled', 'true');
    expect(confirmBetaBtn).toHaveAttribute('aria-disabled', 'true');
    expect(tokenCalls.get(tokenAId)).toBe(1);
    expect(tokenCalls.get(tokenBId)).toBe(1);

    // Resolve token A first; token B must remain soft-disabled with aria-busy.
    tokenResolvers.get(tokenAId)?.();
    await waitFor(() => {
      expect(
        within(alphaRow).queryByRole('button', { name: /confirm revoke/i }),
      ).not.toBeInTheDocument();
    });
    expect(confirmBetaBtn).toHaveAttribute('aria-disabled', 'true');
    expect(confirmBetaBtn).toHaveAttribute('aria-busy', 'true');

    // Resolve token B.
    tokenResolvers.get(tokenBId)?.();
    await waitFor(() => {
      expect(
        within(betaRow).queryByRole('button', { name: /confirm revoke/i }),
      ).not.toBeInTheDocument();
    });
  });
});
