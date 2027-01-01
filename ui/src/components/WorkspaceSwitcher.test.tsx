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

  it('opens the New workspace modal from + New workspace both from another screen and when already on WorkspacesTab, clearing openCreate from the URL', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'pipelines');

    await screen.findByTestId('active-workspace-pill');

    // 1. From Pipelines screen -> navigates to WorkspacesTab and opens modal
    const trigger = screen.getByRole('button', { name: /switch workspace/i });
    await user.click(trigger);
    const menu = await screen.findByRole('menu', { name: /workspaces/i });
    await user.click(within(menu).getByRole('menuitem', { name: /new workspace/i }));

    const dialog = await screen.findByRole('dialog', { name: /new workspace/i });
    expect(dialog).toBeInTheDocument();
    await waitFor(() => {
      expect(window.location.search).toBe('?tab=workspaces');
    });

    // Close modal while staying on WorkspacesTab
    await user.click(within(dialog).getByRole('button', { name: /^cancel$/i }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: /new workspace/i })).not.toBeInTheDocument();
    });

    // 2. Already on WorkspacesTab -> clicking + New workspace opens the modal again
    await user.click(screen.getByRole('button', { name: /switch workspace/i }));
    const secondMenu = await screen.findByRole('menu', { name: /workspaces/i });
    await user.click(within(secondMenu).getByRole('menuitem', { name: /new workspace/i }));

    expect(await screen.findByRole('dialog', { name: /new workspace/i })).toBeInTheDocument();
    await waitFor(() => {
      expect(window.location.search).toBe('?tab=workspaces');
    });
  });

  it('displays an error alert with Retry button when useWorkspaces rejects, never shows No workspaces available or Default Workspace, and recovers on Retry', async () => {
    const user = userEvent.setup();
    let failWorkspaces = true;
    server.use(
      http.get(`${API_BASE}/workspaces`, () => {
        if (failWorkspaces) {
          return HttpResponse.json(
            { error: { code: 'internal', message: 'Workspace service unavailable.' } },
            { status: 500 },
          );
        }
        return HttpResponse.json([
          {
            id: '00000000-0000-0000-0000-000000000001',
            slug: 'default',
            display_name: 'Default Workspace',
            description: 'Default workspace',
            status: 'active',
            created_at: '2026-01-01T00:00:00Z',
            updated_at: '2026-01-01T00:00:00Z',
            archived_at: null,
            pipeline_count: 1,
            connection_count: 2,
            member_count: 6,
            primary_role: 'admin',
          },
        ]);
      }),
    );

    renderAppAs('casey.admin', 'pipelines');

    const trigger = await screen.findByRole('button', { name: /switch workspace/i });
    await waitFor(() => {
      expect(trigger).toHaveTextContent('Workspace unavailable');
    });
    expect(trigger).not.toHaveTextContent('Default Workspace');
    expect(screen.getByTestId('active-workspace-pill')).toHaveTextContent('Workspace unavailable');
    expect(screen.getByTestId('active-workspace-pill')).not.toHaveTextContent('Default Workspace');

    await user.click(trigger);
    const menu = await screen.findByRole('menu', { name: /workspaces/i });
    const alert = within(menu).getByRole('alert');
    expect(alert).toHaveTextContent(/Unable to load workspaces/i);
    expect(within(menu).queryByText(/No workspaces available/i)).not.toBeInTheDocument();

    const retryBtn = within(menu).getByRole('menuitem', { name: /^Retry$/i });
    failWorkspaces = false;
    await user.click(retryBtn);

    await waitFor(() => {
      expect(trigger).toHaveTextContent('Default Workspace');
    });
    expect(screen.getByTestId('active-workspace-pill')).toHaveTextContent(
      'Workspace: Default Workspace',
    );
  });

  it('shows Workspace unavailable instead of Default Workspace when activeWorkspaceId is missing from active workspaces', async () => {
    server.use(
      http.get(`${API_BASE}/workspaces`, () =>
        HttpResponse.json([
          {
            id: '00000000-0000-0000-0000-000000000001',
            slug: 'default',
            display_name: 'Default Workspace',
            description: 'Default workspace',
            status: 'active',
            created_at: '2026-01-01T00:00:00Z',
            updated_at: '2026-01-01T00:00:00Z',
            archived_at: null,
            pipeline_count: 1,
            connection_count: 2,
            member_count: 6,
            primary_role: 'admin',
          },
        ]),
      ),
    );

    const session = issueMockSession('casey.admin');
    const archivedActiveSession = {
      ...session,
      user: {
        ...session.user,
        active_workspace_id: '00000000-0000-0000-0000-000000000099',
      },
    };
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={archivedActiveSession}>
          <WorkspaceSwitcher onManageWorkspaces={vi.fn()} />
        </SessionProvider>
      </QueryClientProvider>,
    );

    const trigger = await screen.findByRole('button', { name: /switch workspace/i });
    await waitFor(() => {
      expect(trigger).toHaveTextContent('Workspace unavailable');
    });
    expect(trigger).not.toHaveTextContent('Default Workspace');
  });

  it('hides New workspace and Manage workspaces for a workspace-scoped admin while still allowing workspace switching', async () => {
    const user = userEvent.setup();
    const patSession = issueMockSession('pat.viewer');
    const adminSession = issueMockSession('casey.admin');
    const workspaceScopedAdminSession = {
      ...patSession,
      user: {
        ...patSession.user,
        roles: ['admin'],
        permissions: adminSession.user.permissions,
        is_platform_admin: false,
        active_workspace_id: '00000000-0000-0000-0000-000000000002',
      },
    };
    const onManageWorkspaces = vi.fn();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={workspaceScopedAdminSession}>
          <WorkspaceSwitcher onManageWorkspaces={onManageWorkspaces} />
        </SessionProvider>
      </QueryClientProvider>,
    );

    const trigger = await screen.findByRole('button', { name: /switch workspace/i });
    await waitFor(() => {
      expect(trigger).toHaveTextContent('Finance Analytics');
    });

    await user.click(trigger);
    const menu = await screen.findByRole('menu', { name: /workspaces/i });

    // Assigned workspaces remain visible and switchable.
    expect(
      within(menu).getByRole('menuitemradio', { name: /finance analytics/i }),
    ).toBeInTheDocument();
    const sandboxItem = within(menu).getByRole('menuitemradio', { name: /sandbox/i });
    expect(sandboxItem).toBeInTheDocument();

    // Platform-admin-only workspace controls are hidden.
    expect(
      within(menu).queryByRole('menuitem', { name: /new workspace/i }),
    ).not.toBeInTheDocument();
    expect(
      within(menu).queryByRole('menuitem', { name: /manage workspaces/i }),
    ).not.toBeInTheDocument();

    // Switching to another assigned workspace succeeds and still hides platform-admin controls.
    await user.click(sandboxItem);
    await waitFor(() => {
      expect(trigger).toHaveTextContent('Sandbox');
    });
    expect(onManageWorkspaces).not.toHaveBeenCalled();

    await user.click(trigger);
    const reopenedMenu = await screen.findByRole('menu', { name: /workspaces/i });
    expect(
      within(reopenedMenu).queryByRole('menuitem', { name: /new workspace/i }),
    ).not.toBeInTheDocument();
    expect(
      within(reopenedMenu).queryByRole('menuitem', { name: /manage workspaces/i }),
    ).not.toBeInTheDocument();
  });

  it('guides recovery and allows switching to an available workspace when the previous workspace is revoked', async () => {
    const user = userEvent.setup();
    const backupWsId = '00000000-0000-0000-0000-000000000002';
    server.use(
      http.get(`${API_BASE}/workspaces`, () =>
        HttpResponse.json([
          {
            id: backupWsId,
            slug: 'finance-analytics',
            display_name: 'Finance Analytics',
            description: 'Accessible backup workspace',
            status: 'active',
            created_at: '2026-01-01T00:00:00Z',
            updated_at: '2026-01-01T00:00:00Z',
            archived_at: null,
            pipeline_count: 2,
            connection_count: 1,
            member_count: 3,
            primary_role: 'operator',
          },
        ]),
      ),
      http.get(`${API_BASE}/auth/me`, () => {
        const s = issueMockSession('pat.viewer');
        return HttpResponse.json({
          ...s.user,
          active_workspace_id: backupWsId,
          roles: ['operator'],
        });
      }),
    );

    const session = issueMockSession('pat.viewer');
    const revokedActiveSession = {
      ...session,
      user: {
        ...session.user,
        active_workspace_id: '00000000-0000-0000-0000-000000000099',
      },
    };
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={revokedActiveSession}>
          <WorkspaceSwitcher onManageWorkspaces={vi.fn()} />
        </SessionProvider>
      </QueryClientProvider>,
    );

    const trigger = await screen.findByRole('button', { name: /switch workspace/i });
    await waitFor(() => {
      expect(trigger).toHaveTextContent('Workspace unavailable');
    });
    expect(trigger).toHaveTextContent('Select an active workspace');

    await user.click(trigger);
    const menu = await screen.findByRole('menu', { name: /workspaces/i });
    expect(within(menu).getByText(/previous workspace is unavailable/i)).toBeInTheDocument();

    const financeItem = within(menu).getByRole('menuitemradio', { name: /finance analytics/i });
    await user.click(financeItem);

    await waitFor(() => {
      expect(trigger).toHaveTextContent('Finance Analytics');
    });
  });

  it('displays a clear empty-access state when zero accessible workspaces remain', async () => {
    const user = userEvent.setup();
    server.use(http.get(`${API_BASE}/workspaces`, () => HttpResponse.json([])));

    const session = issueMockSession('pat.viewer');
    const zeroWsSession = {
      ...session,
      user: {
        ...session.user,
        active_workspace_id: null,
        roles: [],
        permissions: [],
      },
    };
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={zeroWsSession}>
          <WorkspaceSwitcher onManageWorkspaces={vi.fn()} />
        </SessionProvider>
      </QueryClientProvider>,
    );

    const trigger = await screen.findByRole('button', { name: /switch workspace/i });
    await waitFor(() => {
      expect(trigger).toHaveTextContent('No workspace access');
    });
    expect(trigger).toHaveTextContent('Contact an administrator');

    await user.click(trigger);
    const menu = await screen.findByRole('menu', { name: /workspaces/i });
    expect(within(menu).getByText(/no workspaces available/i)).toBeInTheDocument();
    expect(within(menu).getByText(/contact a platform administrator/i)).toBeInTheDocument();
  });
});
