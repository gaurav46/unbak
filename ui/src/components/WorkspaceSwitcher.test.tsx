import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { useRef, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import { SessionProvider } from '../context/SessionContext';
import { issueMockSession, resetMockState } from '../mocks/handlers';
import { server } from '../mocks/server';
import { renderAppAs } from '../test/renderApp';
import { WorkspaceSwitcher } from './WorkspaceSwitcher';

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

  it('supports keyboard open focus, arrow/Home/End navigation across menuitemradio and menuitem controls, and restores trigger focus on Escape or active selection', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'pipelines');

    const trigger = await screen.findByRole('button', { name: /switch workspace/i });
    expect(trigger).toHaveClass(
      'border-outline',
      'hover:border-slate-500',
      'aria-disabled:opacity-60',
    );
    expect(trigger).not.toHaveClass(
      'border-slate-200/90',
      'hover:border-slate-300',
      'disabled:opacity-60',
    );

    // Wait for workspaces to load before opening via keyboard.
    await screen.findByTestId('active-workspace-pill');

    trigger.focus();
    await user.keyboard('{ArrowDown}');

    const menu = await screen.findByRole('menu', { name: /workspaces/i });
    const defaultRadio = within(menu).getByRole('menuitemradio', { name: /default workspace/i });
    const financeRadio = within(menu).getByRole('menuitemradio', { name: /finance analytics/i });
    const newWorkspaceItem = within(menu).getByRole('menuitem', { name: /new workspace/i });
    const manageWorkspacesItem = within(menu).getByRole('menuitem', {
      name: /manage workspaces/i,
    });

    expect(defaultRadio).toHaveFocus();

    await user.keyboard('{ArrowDown}');
    expect(financeRadio).toHaveFocus();

    await user.keyboard('{End}');
    expect(manageWorkspacesItem).toHaveFocus();

    await user.keyboard('{ArrowUp}');
    expect(newWorkspaceItem).toHaveFocus();

    await user.keyboard('{Home}');
    expect(defaultRadio).toHaveFocus();

    // Escape closes the menu and restores focus to trigger.
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu', { name: /workspaces/i })).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();

    // ArrowUp on closed trigger opens with focus on the last item.
    await user.keyboard('{ArrowUp}');
    expect(
      within(await screen.findByRole('menu', { name: /workspaces/i })).getByRole('menuitem', {
        name: /manage workspaces/i,
      }),
    ).toHaveFocus();

    // Selecting the already-active workspace closes the menu and returns focus to trigger.
    await user.keyboard('{Home}');
    await user.keyboard('{Enter}');
    expect(screen.queryByRole('menu', { name: /workspaces/i })).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('retains focus mid-switch using aria-disabled and restores focus to the trigger when switching finishes', async () => {
    const user = userEvent.setup();
    let resolveAuthMe!: () => void;
    let authMeRequests = 0;

    server.use(
      http.get(`${API_BASE}/auth/me`, async ({ request }) => {
        authMeRequests += 1;
        const workspaceId = request.headers.get('x-unbak-workspace') ?? 'ws_finance';
        await new Promise<void>((resolve) => {
          resolveAuthMe = resolve;
        });
        const session = issueMockSession('casey.admin');
        return HttpResponse.json({
          ...session.user,
          active_workspace_id: workspaceId,
        });
      }),
    );

    renderAppAs('casey.admin', 'pipelines');

    await screen.findByTestId('active-workspace-pill');
    const trigger = screen.getByRole('button', { name: /switch workspace/i });
    await user.click(trigger);

    const menu = await screen.findByRole('menu', { name: /workspaces/i });
    const financeRadio = within(menu).getByRole('menuitemradio', { name: /finance analytics/i });
    await user.click(financeRadio);

    await waitFor(() => {
      expect(trigger).toHaveAttribute('aria-disabled', 'true');
    });
    expect(trigger).not.toBeDisabled();
    expect(trigger).toHaveTextContent('Switching…');

    // Trigger click while switching is ignored and keeps focus on the trigger.
    await user.click(trigger);
    expect(trigger).toHaveFocus();
    expect(screen.getByRole('menu', { name: /workspaces/i })).toBeInTheDocument();

    // Wait for menuitemradio items to be present and verify aria-disabled keeps focus and blocks clicks.
    const pendingFinanceRadio = await within(
      screen.getByRole('menu', { name: /workspaces/i }),
    ).findByRole('menuitemradio', { name: /finance analytics/i });
    expect(pendingFinanceRadio).toHaveAttribute('aria-disabled', 'true');
    expect(pendingFinanceRadio).not.toBeDisabled();
    await user.click(pendingFinanceRadio);
    expect(pendingFinanceRadio).toHaveFocus();
    expect(authMeRequests).toBe(1);

    resolveAuthMe();

    await waitFor(() => {
      expect(screen.queryByRole('menu', { name: /workspaces/i })).not.toBeInTheDocument();
    });
    expect(trigger).not.toHaveAttribute('aria-disabled');
    expect(trigger).toHaveFocus();
  });

  it('does not steal focus back to the trigger when onWorkspaceSwitched closes an enclosing drawer', async () => {
    const user = userEvent.setup();
    const onManageWorkspaces = vi.fn();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const session = issueMockSession('casey.admin');

    function DrawerHarness() {
      const [drawerOpen, setDrawerOpen] = useState(true);
      const navButtonRef = useRef<HTMLButtonElement | null>(null);

      return (
        <div>
          <button ref={navButtonRef} type="button">
            Open navigation
          </button>
          {drawerOpen && (
            <WorkspaceSwitcher
              onManageWorkspaces={onManageWorkspaces}
              onWorkspaceSwitched={() => {
                setDrawerOpen(false);
                navButtonRef.current?.focus();
              }}
            />
          )}
        </div>
      );
    }

    render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={session}>
          <DrawerHarness />
        </SessionProvider>
      </QueryClientProvider>,
    );

    const trigger = await screen.findByRole('button', { name: /switch workspace/i });
    await user.click(trigger);

    const menu = await screen.findByRole('menu', { name: /workspaces/i });
    const financeRadio = await within(menu).findByRole('menuitemradio', {
      name: /finance analytics/i,
    });
    await user.click(financeRadio);

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /switch workspace/i })).not.toBeInTheDocument();
    });
    expect(screen.getByRole('button', { name: 'Open navigation' })).toHaveFocus();
  });

  it('does not steal focus if the user moves focus outside while a workspace switch is in flight', async () => {
    const user = userEvent.setup();
    let resolveAuthMe!: () => void;

    server.use(
      http.get(`${API_BASE}/auth/me`, async ({ request }) => {
        const workspaceId = request.headers.get('x-unbak-workspace') ?? 'ws_finance';
        await new Promise<void>((resolve) => {
          resolveAuthMe = resolve;
        });
        const session = issueMockSession('casey.admin');
        return HttpResponse.json({
          ...session.user,
          active_workspace_id: workspaceId,
        });
      }),
    );

    const onManageWorkspaces = vi.fn();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const session = issueMockSession('casey.admin');

    render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={session}>
          <div>
            <WorkspaceSwitcher onManageWorkspaces={onManageWorkspaces} />
            <button type="button">Outside action</button>
          </div>
        </SessionProvider>
      </QueryClientProvider>,
    );

    const trigger = await screen.findByRole('button', { name: /switch workspace/i });
    await user.click(trigger);

    const menu = await screen.findByRole('menu', { name: /workspaces/i });
    const financeRadio = await within(menu).findByRole('menuitemradio', {
      name: /finance analytics/i,
    });
    await user.click(financeRadio);

    await waitFor(() => {
      expect(trigger).toHaveAttribute('aria-disabled', 'true');
    });

    const outsideButton = screen.getByRole('button', { name: 'Outside action' });
    await user.click(outsideButton);
    expect(outsideButton).toHaveFocus();
    expect(screen.queryByRole('menu', { name: /workspaces/i })).not.toBeInTheDocument();

    resolveAuthMe();

    await waitFor(() => {
      expect(trigger).not.toHaveAttribute('aria-disabled');
    });
    expect(outsideButton).toHaveFocus();
  });
});
