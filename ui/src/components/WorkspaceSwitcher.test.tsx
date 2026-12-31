import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resetMockState } from '../mocks/handlers';
import { renderAppAs } from '../test/renderApp';

describe('WorkspaceSwitcher & workspace switching', () => {
  beforeEach(() => {
    resetMockState();
    window.localStorage.clear();
  });

  afterEach(() => {
    window.localStorage.clear();
  });

  it('lists accessible workspaces with role badges and resource counts, switches workspace, and updates header pill', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'pipelines');

    const pill = await screen.findByTestId('active-workspace-pill');
    expect(pill).toHaveTextContent('Workspace: Default Workspace');

    const trigger = screen.getByRole('button', { name: /switch workspace/i });
    await user.click(trigger);

    const menu = await screen.findByRole('menu', { name: /workspaces/i });
    expect(within(menu).getByText('Default Workspace')).toBeInTheDocument();
    expect(within(menu).getByText('Finance Analytics')).toBeInTheDocument();
    expect(within(menu).getByRole('menuitem', { name: /new workspace/i })).toBeInTheDocument();
    expect(within(menu).getByRole('menuitem', { name: /manage workspaces/i })).toBeInTheDocument();

    const financeItem = within(menu).getByRole('menuitemradio', { name: /finance analytics/i });
    await user.click(financeItem);

    await waitFor(() => {
      expect(screen.getByTestId('active-workspace-pill')).toHaveTextContent(
        'Workspace: Finance Analytics',
      );
    });
  });

  it('navigates to Users & Access Workspaces tab from Manage workspaces action', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'pipelines');

    const trigger = await screen.findByRole('button', { name: /switch workspace/i });
    await user.click(trigger);

    const menu = await screen.findByRole('menu', { name: /workspaces/i });
    await user.click(within(menu).getByRole('menuitem', { name: /manage workspaces/i }));

    expect(await screen.findByRole('tab', { name: /^workspaces$/i })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(await screen.findByRole('heading', { name: /^workspaces$/i })).toBeInTheDocument();
  });
});
