import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import { server } from '../mocks/server';
import { renderAppAs } from '../test/renderApp';
import { formatExpiry } from './AccountScreen';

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
      within(signedInRegion).getByRole('button', { name: /^account menu for riley\.operator$/i }),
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
    expect(await screen.findByText(/tokens inherit your/i)).toHaveTextContent(
      /tokens inherit your \d+ effective permissions/i,
    );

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

    // One-time reveal banner displays unbak_pqt_ secret and copy controls.
    const banner = await screen.findByTestId('one-time-token-banner');
    expect(banner).toHaveTextContent(/token created: worker-local-1/i);
    const revealedValue = within(banner).getByTestId('revealed-token-value').textContent ?? '';
    expect(revealedValue).toMatch(/^unbak_pqt_/);

    await user.click(within(banner).getByRole('button', { name: /^copy token$/i }));
    expect(writeText).toHaveBeenCalledWith(revealedValue);

    await user.click(within(banner).getByRole('button', { name: /copy --token-file snippet/i }));
    expect(writeText).toHaveBeenLastCalledWith(
      expect.stringContaining(`unbak-worker --token-file ~/.unbak-token`),
    );

    // Dismiss banner — secret is no longer shown.
    await user.click(within(banner).getByRole('button', { name: /dismiss new token banner/i }));
    expect(screen.queryByTestId('one-time-token-banner')).not.toBeInTheDocument();

    // Revoke worker-local-1 via inline confirm; nightly-iceberg-ci stays Active.
    const table = screen.getByRole('table');
    const workerRow = within(table).getByText('worker-local-1').closest('tr');
    expect(workerRow).not.toBeNull();
    await user.click(within(workerRow!).getByRole('button', { name: /^revoke$/i }));
    await user.click(within(workerRow!).getByRole('button', { name: /confirm revoke/i }));

    await screen.findByText(/revoked api token "worker-local-1"/i);
    const refreshedWorkerRow = within(screen.getByRole('table'))
      .getByText('worker-local-1')
      .closest('tr');
    expect(within(refreshedWorkerRow!).queryByRole('button', { name: /^revoke$/i })).toBeNull();

    const ciRow = within(screen.getByRole('table')).getByText('nightly-iceberg-ci').closest('tr');
    expect(within(ciRow!).getByRole('button', { name: /^revoke$/i })).toBeInTheDocument();
  });

  it('lets a viewer open /account directly and shows the empty state when they have no tokens', async () => {
    renderAppAs('pat.viewer', 'account');

    expect(
      await screen.findByRole('heading', { name: 'Account Settings', level: 1 }),
    ).toBeVisible();
    expect(await screen.findByText(/no personal api tokens yet/i)).toBeInTheDocument();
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
      formatExpiry(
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
    ).toBe('Dec 15, 2026 (<1d left)');

    expect(
      formatExpiry(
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
    ).toBe('Jan 15, 2027 (31d left)');

    renderAppAs('riley.operator', 'account');

    const table = await screen.findByRole('table');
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
      name: /tokens inherit your 5 effective permissions/i,
    });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(within(profileCard).queryByText('catalog:read')).not.toBeInTheDocument();

    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');

    const permList = within(profileCard).getByRole('list', { name: /effective permissions/i });
    for (const perm of [
      'catalog:read',
      'connections:manage',
      'pipelines:manage',
      'pipelines:dry_run',
      'runs:execute',
    ]) {
      expect(within(permList).getByText(perm)).toBeVisible();
    }
  });

  it('opens ChangePasswordDialog from the profile card and displays the password update notice on completion', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'account');

    const profileCard = await screen.findByRole('region', { name: /account profile/i });
    await user.click(within(profileCard).getByRole('button', { name: /^change password$/i }));

    const modal = await screen.findByRole('dialog', { name: /^change password$/i });
    expect(modal).toBeVisible();
    expect(
      await within(modal).findByText(/ml-kem-768 post-quantum encryption active/i),
    ).toBeVisible();

    await user.type(within(modal).getByLabelText(/^current password$/i), 'demo-password');
    await user.type(within(modal).getByLabelText(/^new password$/i), 'rotated-operator-pass-1');
    await user.type(
      within(modal).getByLabelText(/^confirm new password$/i),
      'rotated-operator-pass-1',
    );
    await user.click(within(modal).getByRole('button', { name: /update password/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: /^change password$/i })).not.toBeInTheDocument();
    });
    const main = screen.getByRole('main');
    expect(await within(main).findByRole('status')).toHaveTextContent(/password updated\./i);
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
});
