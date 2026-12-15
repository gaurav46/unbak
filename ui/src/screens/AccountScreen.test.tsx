import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import { server } from '../mocks/server';
import { renderAppAs } from '../test/renderApp';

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
