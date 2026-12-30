import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderAppAs } from '../../test/renderApp';

async function openApplicationsTab(user: ReturnType<typeof userEvent.setup>) {
  renderAppAs('casey.admin', 'users');
  const tab = await screen.findByRole('tab', { name: /^applications$/i });
  await user.click(tab);
  await screen.findByRole('heading', { name: /workspace oauth2 applications/i });
}

describe('ApplicationsTab in Users & Access', () => {
  const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  const originalExecCommand = Object.getOwnPropertyDescriptor(document, 'execCommand');

  afterEach(() => {
    if (originalClipboard) {
      Object.defineProperty(navigator, 'clipboard', originalClipboard);
    } else {
      Reflect.deleteProperty(navigator, 'clipboard');
    }
    if (originalExecCommand) {
      Object.defineProperty(document, 'execCommand', originalExecCommand);
    } else {
      Reflect.deleteProperty(document, 'execCommand');
    }
    vi.restoreAllMocks();
  });

  it('renders seeded OAuth2 applications, announces filter counts, and supports keyboard DetailPopover without title attributes', async () => {
    const user = userEvent.setup();
    await openApplicationsTab(user);

    expect(screen.getByText('github-actions-deploy')).toBeInTheDocument();
    expect(screen.getByText('airflow-nightly-sync')).toBeInTheDocument();
    expect(screen.getByText('legacy-ci-runner')).toBeInTheDocument();

    // Toolbar wrapper uses min-w-0 w-full for 320px reflow without horizontal overflow.
    const toolbar = screen.getByRole('region', { name: /oauth2 applications toolbar/i });
    const toolbarControls = toolbar.firstElementChild;
    expect(toolbarControls).toHaveClass('min-w-0', 'w-full', 'sm:min-w-[260px]');

    // Truncated descriptions and timestamps use keyboard-accessible DetailPopover with no hover-only title.
    const table = screen.getByRole('table');
    expect(table.querySelectorAll('[title]')).toHaveLength(0);

    const deployRow = screen.getByText('github-actions-deploy').closest('tr')!;
    const descTrigger = within(deployRow).getAllByRole('button')[0]!;
    expect(descTrigger).not.toHaveAttribute('title');
    descTrigger.focus();
    await user.keyboard('{Enter}');
    const descDialog = screen.getByRole('dialog', {
      name: /full description for github-actions-deploy/i,
    });
    expect(descDialog).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(
      screen.queryByRole('dialog', { name: /full description for github-actions-deploy/i }),
    ).not.toBeInTheDocument();
    expect(descTrigger).toHaveFocus();

    const lastUsedTrigger = within(deployRow).getAllByRole('button')[1]!;
    expect(lastUsedTrigger).not.toHaveAttribute('title');
    lastUsedTrigger.focus();
    await user.keyboard('{Enter}');
    expect(
      screen.getByRole('dialog', {
        name: /exact last used timestamp for github-actions-deploy/i,
      }),
    ).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(lastUsedTrigger).toHaveFocus();

    const announcer = screen.getByTestId('live-announcer');

    const statusSelect = screen.getByLabelText(/filter by status/i);
    await user.selectOptions(statusSelect, 'revoked');
    expect(screen.getByText('legacy-ci-runner')).toBeInTheDocument();
    expect(screen.queryByText('github-actions-deploy')).not.toBeInTheDocument();
    expect(announcer).toHaveTextContent(/showing 1 of 3 applications\./i);

    await user.selectOptions(statusSelect, 'all');
    expect(announcer).toHaveTextContent(/showing 3 of 3 applications\./i);

    const searchInput = screen.getByLabelText(/search application name or client id/i);
    await user.type(searchInput, 'unbak_app_3d7e1c4a9b2f');
    expect(screen.getByText('airflow-nightly-sync')).toBeInTheDocument();
    expect(screen.queryByText('github-actions-deploy')).not.toBeInTheDocument();
    await waitFor(() => {
      expect(announcer).toHaveTextContent(/showing 1 of 3 applications\./i);
    });
  });

  it('creates an application, exposes distinct CopyButton names, and announces copy success and failure', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    await openApplicationsTab(user);

    await user.click(screen.getByRole('button', { name: /create application/i }));
    const dialog = await screen.findByRole('dialog', { name: /create oauth2 application/i });

    // Privileged identity scopes must never be offered.
    expect(within(dialog).queryByLabelText(/users:manage/i)).not.toBeInTheDocument();
    expect(within(dialog).queryByLabelText(/roles:manage/i)).not.toBeInTheDocument();

    await user.type(within(dialog).getByLabelText(/application name/i), 'terraform-cloud-sync');
    await user.type(
      within(dialog).getByLabelText(/description/i),
      'Infrastructure automation client',
    );
    await user.click(within(dialog).getByLabelText(/catalog:read/i));
    await user.click(within(dialog).getByRole('button', { name: /^create application$/i }));

    const banner = await screen.findByRole('region', { name: /one-time client secret reveal/i });
    expect(within(banner).getByText(/application created:/i)).toBeInTheDocument();
    expect(within(banner).getByText('terraform-cloud-sync')).toBeInTheDocument();
    expect(within(banner).getAllByText(/unbak_sec_/i).length).toBeGreaterThanOrEqual(1);
    expect(within(banner).getByText(/grant_type=client_credentials/i)).toBeInTheDocument();

    const copyClientIdBtn = within(banner).getByRole('button', { name: 'Copy Client ID' });
    const copySecretBtn = within(banner).getByRole('button', { name: 'Copy Client Secret' });
    const copyCurlBtn = within(banner).getByRole('button', { name: 'Copy curl command' });

    const announcer = screen.getByTestId('live-announcer');
    await user.click(copyClientIdBtn);
    expect(announcer).toHaveTextContent(/copied client id to clipboard\./i);

    await user.click(copySecretBtn);
    expect(announcer).toHaveTextContent(/copied client secret to clipboard\./i);

    await user.click(copyCurlBtn);
    expect(announcer).toHaveTextContent(/copied curl command to clipboard\./i);

    // Clipboard failure surfaces through role="alert".
    writeText.mockRejectedValue(new Error('Clipboard blocked'));
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: vi.fn().mockReturnValue(false),
    });
    await user.click(within(banner).getByRole('button', { name: /client id/i }));
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/failed to copy client id/i);
    });

    // Dismissing hides the one-time secret banner.
    await user.click(within(banner).getByRole('button', { name: /dismiss credential banner/i }));
    expect(
      screen.queryByRole('region', { name: /one-time client secret reveal/i }),
    ).not.toBeInTheDocument();
  });

  it('rotates secret with overlap window, edits application, and revokes application', async () => {
    const user = userEvent.setup();
    await openApplicationsTab(user);

    // Rotate secret for airflow-nightly-sync
    await user.click(screen.getByRole('button', { name: /rotate secret.*airflow-nightly-sync/i }));
    const rotateDialog = await screen.findByRole('dialog', { name: /rotate client secret/i });
    await user.selectOptions(within(rotateDialog).getByLabelText(/overlap window/i), '30');
    await user.click(within(rotateDialog).getByRole('button', { name: /^rotate secret$/i }));

    const banner = await screen.findByRole('region', { name: /one-time client secret reveal/i });
    expect(within(banner).getByText(/secret rotated:/i)).toBeInTheDocument();
    expect(within(banner).getByText(/rotation overlap window/i)).toBeInTheDocument();

    // Edit application TTL
    await user.click(screen.getByRole('button', { name: /edit.*airflow-nightly-sync/i }));
    const editDialog = await screen.findByRole('dialog', {
      name: /edit airflow-nightly-sync/i,
    });
    const ttlInput = within(editDialog).getByLabelText(/access token ttl/i);
    await user.clear(ttlInput);
    await user.type(ttlInput, '30');
    await user.click(within(editDialog).getByRole('button', { name: /save changes/i }));
    await waitFor(() => {
      expect(screen.getByText('30 min')).toBeInTheDocument();
    });

    // Revoke application
    await user.click(screen.getByRole('button', { name: /revoke.*airflow-nightly-sync/i }));
    const revokeDialog = await screen.findByRole('dialog', {
      name: /revoke oauth2 application/i,
    });
    await user.click(within(revokeDialog).getByRole('button', { name: /revoke application/i }));

    await waitFor(() => {
      expect(
        screen.queryByRole('button', { name: /rotate secret.*airflow-nightly-sync/i }),
      ).not.toBeInTheDocument();
    });
  });
});
