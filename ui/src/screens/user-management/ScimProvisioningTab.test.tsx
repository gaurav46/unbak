import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { renderAppAs } from '../../test/renderApp';

describe('SCIM 2.0 Provisioning UI', () => {
  it('hides the SCIM Provisioning tab from users without users:manage', async () => {
    renderAppAs('pat.viewer', 'users');

    expect(await screen.findByText(/administrator permissions required/i)).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: /scim provisioning/i })).not.toBeInTheDocument();
  });

  it('shows SCIM badge and overwrite warning for SCIM-provisioned users on the Users tab', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'users');

    const jordanCard = await screen.findByRole('article', { name: /user jordan\.approver/i });
    expect(within(jordanCard).getByTestId('user-scim-badge')).toHaveTextContent('SCIM');

    const caseyCard = screen.getByRole('article', { name: /user casey\.admin/i });
    expect(within(caseyCard).queryByTestId('user-scim-badge')).not.toBeInTheDocument();

    await user.click(within(jordanCard).getByRole('button', { name: /edit access/i }));
    const warning = await within(jordanCard).findByTestId('scim-overwrite-warning');
    expect(warning).toHaveTextContent(/managed via scim 2\.0/i);
    expect(warning).toHaveTextContent(/overwritten on the next scim sync/i);
  });

  it('lets admins view SCIM Base URL, generate & revoke tokens, map IdP groups, and inspect activity', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'users');

    const scimTab = await screen.findByRole('tab', { name: /scim provisioning/i });
    await user.click(scimTab);

    // 1. SCIM Base URL
    const baseUrlInput = await screen.findByLabelText(/scim base url/i);
    expect(baseUrlInput).toHaveValue(`${window.location.origin}/scim/v2`);

    // 2. Seeded tokens, groups, and activity render
    expect(await screen.findByText('IdP Production')).toBeInTheDocument();
    expect(screen.getByText('Rotation Token')).toBeInTheDocument();
    expect(screen.getByText('unbak-approvers')).toBeInTheDocument();
    expect(screen.getByText('sam.contractor@unbak.example.com')).toBeInTheDocument();

    // 3. Generate a new SCIM bearer token -> one-time reveal banner + added to table
    await user.click(screen.getByRole('button', { name: /generate token/i }));
    await user.type(screen.getByLabelText(/token name/i), 'Okta Staging');
    await user.click(screen.getByRole('button', { name: /create scim token/i }));

    const revealBanner = await screen.findByTestId('scim-revealed-token-banner');
    expect(revealBanner).toHaveTextContent(/scim_live_/);
    expect(revealBanner).toHaveTextContent(/will not be shown again/i);

    // 4. Revoke the newly created token
    const tokensSection = screen.getByRole('region', { name: /^scim bearer tokens$/i });
    const stagingCell = await within(tokensSection).findByText('Okta Staging');
    const stagingRow = stagingCell.closest('tr') as HTMLTableRowElement;
    await user.click(within(stagingRow).getByRole('button', { name: /^revoke$/i }));
    await user.click(within(stagingRow).getByRole('button', { name: /confirm revoke/i }));

    await waitFor(() => {
      expect(within(stagingRow).getByText('Revoked')).toBeInTheDocument();
    });

    // 5. Update a synced IdP group's mapped unbak role
    const viewersSelect = screen.getByLabelText(/mapped unbak role for unbak-viewers/i);
    await user.selectOptions(viewersSelect, 'viewer');

    await waitFor(() => {
      expect(viewersSelect).toHaveValue('viewer');
    });

    // Recent SCIM activity reflects the mapping update
    const activitySection = screen.getByRole('region', { name: /^recent scim activity$/i });
    expect(await within(activitySection).findByText(/mapped to viewer/i)).toBeInTheDocument();
  });
});
