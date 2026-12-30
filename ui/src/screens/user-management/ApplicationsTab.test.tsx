import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { renderAppAs } from '../../test/renderApp';

async function openApplicationsTab(user: ReturnType<typeof userEvent.setup>) {
  renderAppAs('casey.admin', 'users');
  const tab = await screen.findByRole('tab', { name: /^applications$/i });
  await user.click(tab);
  await screen.findByRole('heading', { name: /workspace oauth2 applications/i });
}

describe('ApplicationsTab in Users & Access', () => {
  it('renders seeded OAuth2 applications and filters by search query and status', async () => {
    const user = userEvent.setup();
    await openApplicationsTab(user);

    expect(screen.getByText('github-actions-deploy')).toBeInTheDocument();
    expect(screen.getByText('airflow-nightly-sync')).toBeInTheDocument();
    expect(screen.getByText('legacy-ci-runner')).toBeInTheDocument();

    const statusSelect = screen.getByLabelText(/filter by status/i);
    await user.selectOptions(statusSelect, 'revoked');
    expect(screen.getByText('legacy-ci-runner')).toBeInTheDocument();
    expect(screen.queryByText('github-actions-deploy')).not.toBeInTheDocument();

    await user.selectOptions(statusSelect, 'all');
    const searchInput = screen.getByLabelText(/search application name or client id/i);
    await user.type(searchInput, 'unbak_app_3d7e1c4a9b2f');
    expect(screen.getByText('airflow-nightly-sync')).toBeInTheDocument();
    expect(screen.queryByText('github-actions-deploy')).not.toBeInTheDocument();
  });

  it('creates an application, excludes privileged scopes, and reveals one-time credentials with curl command', async () => {
    const user = userEvent.setup();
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
