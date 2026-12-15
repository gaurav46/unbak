import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import { server } from '../mocks/server';
import { renderAppAs } from '../test/renderApp';
import { buildCurlExampleSnippet, buildTokenFileSnippet, validateServerUrl } from './AccountScreen';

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
    expect(
      screen.getByText(
        /personal profile and ml-dsa-65 api tokens for workers and rest api clients/i,
      ),
    ).toBeInTheDocument();
    expect(await screen.findByText(/tokens inherit your/i)).toHaveTextContent(
      /tokens inherit your \d+ effective permissions/i,
    );
    expect(screen.getByText(/worker eligible \(runs:execute\)/i)).toBeInTheDocument();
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

    await user.click(within(banner).getByRole('button', { name: /^copy worker snippet$/i }));
    expect(writeText).toHaveBeenLastCalledWith(
      buildTokenFileSnippet(revealedValue, window.location.origin),
    );
    expect(writeText).toHaveBeenLastCalledWith(
      expect.stringContaining(
        `unbak-worker --server-url '${window.location.origin}' --token-file ~/.unbak-token`,
      ),
    );

    await user.click(within(banner).getByRole('button', { name: /^copy curl example$/i }));
    expect(writeText).toHaveBeenLastCalledWith(
      buildCurlExampleSnippet(revealedValue, window.location.origin),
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

  it('updates copied worker and curl snippets on custom Server URL and disables copy on invalid URLs', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    renderAppAs('casey.admin', 'account');
    await screen.findByRole('heading', { name: 'Account Settings', level: 1 });
    expect(screen.getByText(/worker eligible \(runs:execute\)/i)).toBeInTheDocument();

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

    // Invalid URL disables snippet copy buttons and renders inline validation error, while Copy token stays enabled.
    await user.clear(serverUrlInput);
    await user.type(serverUrlInput, "https://unbak.example.com' && id");

    expect(serverUrlInput).toHaveAttribute('aria-invalid', 'true');
    expect(within(banner).getByRole('alert')).toHaveTextContent(/must not contain quotes/i);
    expect(within(banner).getByRole('button', { name: /^copy worker snippet$/i })).toBeDisabled();
    expect(within(banner).getByRole('button', { name: /^copy curl example$/i })).toBeDisabled();
    expect(within(banner).getByRole('button', { name: /^copy token$/i })).toBeEnabled();

    // Non-http(s) protocol is rejected.
    await user.clear(serverUrlInput);
    await user.type(serverUrlInput, 'ftp://unbak.example.com');
    expect(within(banner).getByRole('alert')).toHaveTextContent(/http:\/\/ or https:\/\//i);
    expect(within(banner).getByRole('button', { name: /^copy worker snippet$/i })).toBeDisabled();
    expect(within(banner).getByRole('button', { name: /^copy curl example$/i })).toBeDisabled();
  });

  it.each([
    ['morgan.approver', 'Approver'],
    ['alex.steward', 'Data Steward'],
    ['pat.viewer', 'Viewer'],
  ])(
    'hides worker snippet and shows runs:execute notice and curl example for non-worker role %s (%s)',
    async (username) => {
      const user = userEvent.setup();
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText },
      });

      renderAppAs(username, 'account');
      await screen.findByRole('heading', { name: 'Account Settings', level: 1 });
      expect(screen.getByText(/rest api only \(no runs:execute\)/i)).toBeInTheDocument();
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
      const notice = within(banner).getByTestId('worker-permission-notice');
      expect(notice).toHaveTextContent(/unbak-worker/i);
      expect(notice).toHaveTextContent(/runs:execute/i);
      expect(notice).toHaveTextContent(/operator or admin/i);

      await user.click(within(banner).getByRole('button', { name: /^copy token$/i }));
      expect(writeText).toHaveBeenLastCalledWith(revealedValue);

      const serverUrlInput = within(banner).getByLabelText(/server url/i);
      expect(serverUrlInput).toHaveValue(window.location.origin);
      await user.click(within(banner).getByRole('button', { name: /^copy curl example$/i }));
      expect(writeText).toHaveBeenLastCalledWith(
        `curl -fsS -H 'Authorization: Bearer ${revealedValue}' '${window.location.origin}/api/auth/me'`,
      );
    },
  );

  it('lets a viewer open /account directly and shows the empty state when they have no tokens', async () => {
    renderAppAs('pat.viewer', 'account');

    expect(
      await screen.findByRole('heading', { name: 'Account Settings', level: 1 }),
    ).toBeVisible();
    expect(await screen.findByText(/no personal api tokens yet/i)).toBeInTheDocument();
    expect(
      screen.getByText(/authenticate unbak-worker \(requires runs:execute\) or rest api clients/i),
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
});
