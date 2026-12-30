import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { renderAppAs } from '../../test/renderApp';

describe('UserManagementScreen — Groups tab & Users group filter', () => {
  it('renders seeded groups, OIDC claim sync banner, roles, and members, and supports creating a new group', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'users');

    // Switch to the Groups tab
    const groupsTab = await screen.findByRole('tab', { name: 'Groups' });
    await user.click(groupsTab);

    expect(
      await screen.findByRole('heading', { name: /User Groups & Role Inheritance/i }),
    ).toBeInTheDocument();

    // Seeded groups appear in the list
    const groupList = screen.getByRole('group', { name: 'User group list' });
    expect(within(groupList).getByRole('button', { name: /Data Stewards EMEA/i })).toBeVisible();
    expect(within(groupList).getByRole('button', { name: /Platform Operators/i })).toBeVisible();

    // Select Data Stewards EMEA to verify OIDC claim callout and slug
    await user.click(within(groupList).getByRole('button', { name: /Data Stewards EMEA/i }));
    expect(await screen.findByText(/okta-data-stewards-emea/i)).toBeVisible();
    expect(screen.getByText(/data_stewards_emea/i)).toBeVisible();

    // Create a new group
    await user.click(screen.getByRole('button', { name: /New group/i }));
    await user.type(screen.getByLabelText(/Display name/i), 'Clinical Engineering');
    await user.type(screen.getByLabelText(/Group slug/i), 'clinical-eng');
    await user.type(screen.getByLabelText(/External OIDC claim/i), 'idp-clinical-eng');
    await user.click(screen.getByRole('button', { name: /^Create group$/i }));

    await waitFor(() => {
      expect(screen.getByTestId('groups-status-region')).toHaveTextContent(
        /Created group "Clinical Engineering"/i,
      );
    });
    expect(within(groupList).getByRole('button', { name: /Clinical Engineering/i })).toBeVisible();
  });

  it('shows inherited group badges in Users tab and filters users by group', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'users');

    // Wait for users and groups to load
    const groupSelect = await screen.findByLabelText('Filter by group');
    await waitFor(() => {
      expect(groupSelect).not.toBeDisabled();
    });

    // Alex Chen belongs to Data Stewards EMEA
    const alexCard = screen.getByRole('article', { name: /User alex\.steward/i });
    expect(within(alexCard).getByText('Data Stewards EMEA')).toBeVisible();

    // Filter by Platform Operators -> Riley Brooks remains, Alex Chen is filtered out
    const platformOpt = within(groupSelect).getByRole('option', { name: 'Platform Operators' });
    await user.selectOptions(groupSelect, (platformOpt as HTMLOptionElement).value);

    expect(screen.getByRole('article', { name: /User riley\.operator/i })).toBeVisible();
    expect(screen.queryByRole('article', { name: /User alex\.steward/i })).not.toBeInTheDocument();
  });
});
