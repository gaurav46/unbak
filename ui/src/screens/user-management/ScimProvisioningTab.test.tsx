import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderAppAs } from '../../test/renderApp';

describe('SCIM 2.0 Provisioning UI', () => {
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

    // 1. SCIM Base URL + accessible CopyButton
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    const baseUrlInput = await screen.findByLabelText(/^scim base url$/i);
    expect(baseUrlInput).toHaveValue(`${window.location.origin}/scim/v2`);

    const announcer = screen.getByTestId('live-announcer');
    const copyUrlBtn = screen.getByRole('button', { name: 'Copy SCIM base URL' });
    await user.click(copyUrlBtn);
    expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/scim/v2`);
    expect(announcer).toHaveTextContent(/copied scim base url to clipboard\./i);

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

    const copyTokenBtn = within(revealBanner).getByRole('button', {
      name: 'Copy SCIM bearer token',
    });
    await user.click(copyTokenBtn);
    expect(announcer).toHaveTextContent(/copied scim bearer token to clipboard\./i);

    // Clipboard error announces via role="alert"
    writeText.mockRejectedValue(new Error('Clipboard unavailable'));
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: vi.fn().mockReturnValue(false),
    });
    await user.click(within(revealBanner).getByRole('button', { name: /scim bearer token/i }));
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/failed to copy scim bearer token/i);
    });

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
