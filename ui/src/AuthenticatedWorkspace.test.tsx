import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { API_BASE } from './api/client';
import { readHistoryIndex } from './lib/historyState';
import { loadPolicyDraft } from './lib/policyDraftStorage';
import { MOCK_USERS } from './mocks/data';
import { server } from './mocks/server';
import { renderAppAs } from './test/renderApp';

const POLICY_CLINICAL_ID = '00000000-0000-4000-8008-000000000001';

function dispatchBeforeUnload(): { defaultPrevented: boolean; returnValue: unknown } {
  const event = new Event('beforeunload', { cancelable: true });
  let assignedReturnValue: unknown = undefined;
  Object.defineProperty(event, 'returnValue', {
    configurable: true,
    get: () => assignedReturnValue,
    set: (value: unknown) => {
      assignedReturnValue = value;
    },
  });
  window.dispatchEvent(event);
  return { defaultPrevented: event.defaultPrevented, returnValue: assignedReturnValue };
}

describe('AuthenticatedWorkspace centralized dirty guard and indexed history', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/');
    sessionStorage.clear();
  });

  describe('centralized beforeunload lifecycle across all seven guarded editors', () => {
    it('binds and detaches beforeunload on PolicyEditorScreen and cleans up on unmount', async () => {
      const user = userEvent.setup();
      const { unmount } = renderAppAs('alex.steward', 'policies');
      await screen.findByText('v3');

      expect(dispatchBeforeUnload().defaultPrevented).toBe(false);

      const rowRulesSection = screen.getByRole('region', { name: /row rules/i });
      await user.type(
        within(rowRulesSection).getByLabelText(/row rule expression/i),
        "facility_code = 'UNLOAD01'",
      );
      await user.click(within(rowRulesSection).getByRole('button', { name: /^add rule$/i }));

      const dirtyEvent = dispatchBeforeUnload();
      expect(dirtyEvent.defaultPrevented).toBe(true);
      expect(dirtyEvent.returnValue).toBe('');

      // Unmounting the workspace must detach the window beforeunload listener.
      unmount();
      expect(dispatchBeforeUnload().defaultPrevented).toBe(false);
    });

    it('binds and detaches beforeunload on ConnectionsSnapshotsScreen', async () => {
      const user = userEvent.setup();
      renderAppAs('casey.admin', 'connections');
      await screen.findByRole('region', { name: /source connections/i });

      expect(dispatchBeforeUnload().defaultPrevented).toBe(false);

      await user.click(screen.getByRole('button', { name: /add source/i }));
      const nameInput = await screen.findByLabelText(/connection name/i);
      await user.type(nameInput, 'unsaved-conn');

      const dirtyEvent = dispatchBeforeUnload();
      expect(dirtyEvent.defaultPrevented).toBe(true);
      expect(dirtyEvent.returnValue).toBe('');

      await user.clear(nameInput);
      expect(dispatchBeforeUnload().defaultPrevented).toBe(false);
    });

    it('binds and detaches beforeunload on PqcKeyManagementPanel', async () => {
      const user = userEvent.setup();
      window.history.replaceState(null, '', '/keys?tab=pqc');
      renderAppAs('casey.admin', 'keys');

      const reasonInput = await screen.findByLabelText(/rotation justification/i);
      expect(dispatchBeforeUnload().defaultPrevented).toBe(false);

      await user.type(reasonInput, 'Quarterly key rotation');
      const dirtyEvent = dispatchBeforeUnload();
      expect(dirtyEvent.defaultPrevented).toBe(true);
      expect(dirtyEvent.returnValue).toBe('');

      await user.clear(reasonInput);
      expect(dispatchBeforeUnload().defaultPrevented).toBe(false);
    });

    it('binds and detaches beforeunload on NotificationChannelsPanel', async () => {
      const user = userEvent.setup();
      renderAppAs('casey.admin', 'alerts');
      const addChannelBtn = await screen.findByRole('button', { name: /add channel/i });

      expect(dispatchBeforeUnload().defaultPrevented).toBe(false);

      await user.click(addChannelBtn);
      const channelNameInput = await screen.findByLabelText(/^name/i);
      await user.type(channelNameInput, 'PagerDuty Escalations');

      const dirtyEvent = dispatchBeforeUnload();
      expect(dirtyEvent.defaultPrevented).toBe(true);
      expect(dirtyEvent.returnValue).toBe('');

      await user.clear(channelNameInput);
      expect(dispatchBeforeUnload().defaultPrevented).toBe(false);
    });

    it('binds and detaches beforeunload on UsersTab and RolesTab', async () => {
      const user = userEvent.setup();
      renderAppAs('casey.admin', 'users');
      await screen.findByRole('heading', { name: 'Users & Access', level: 1 });

      // UsersTab editor
      expect(dispatchBeforeUnload().defaultPrevented).toBe(false);
      const alexCard = await screen.findByRole('article', { name: /user alex\.steward/i });
      await user.click(within(alexCard).getByRole('button', { name: /edit access/i }));
      const editForm = within(alexCard).getByRole('form', {
        name: /edit access for alex\.steward/i,
      });
      const displayNameInput = within(editForm).getByLabelText(/display name/i);
      const originalDisplayName = (displayNameInput as HTMLInputElement).value;
      await user.type(displayNameInput, ' Jr.');

      const usersDirtyEvent = dispatchBeforeUnload();
      expect(usersDirtyEvent.defaultPrevented).toBe(true);
      expect(usersDirtyEvent.returnValue).toBe('');

      await user.clear(displayNameInput);
      await user.type(displayNameInput, originalDisplayName);
      expect(dispatchBeforeUnload().defaultPrevented).toBe(false);

      // RolesTab editor
      await user.click(screen.getByRole('tab', { name: /roles & permissions/i }));
      const roleForm = await screen.findByRole('form', { name: /edit role admin/i });
      const descInput = within(roleForm).getByLabelText(/description/i);
      await user.type(descInput, ' updated');

      const rolesDirtyEvent = dispatchBeforeUnload();
      expect(rolesDirtyEvent.defaultPrevented).toBe(true);
      expect(rolesDirtyEvent.returnValue).toBe('');

      await user.click(within(roleForm).getByRole('button', { name: /discard edits/i }));
      expect(dispatchBeforeUnload().defaultPrevented).toBe(false);
    });

    it('binds and detaches beforeunload on AccountScreen with returnValue set', async () => {
      const user = userEvent.setup();
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText },
      });

      renderAppAs('riley.operator', 'account');
      await screen.findByText('nightly-iceberg-ci');

      expect(dispatchBeforeUnload().defaultPrevented).toBe(false);

      await user.click(screen.getByRole('button', { name: /create api token/i }));
      const createDialog = screen.getByRole('dialog', { name: /create personal api token/i });
      await user.type(
        within(createDialog).getByLabelText(/token name/i),
        'centralized-unload-token',
      );
      await user.click(within(createDialog).getByRole('button', { name: /^create token$/i }));
      const banner = await screen.findByTestId('one-time-token-banner');

      const dirtyEvent = dispatchBeforeUnload();
      expect(dirtyEvent.defaultPrevented).toBe(true);
      expect(dirtyEvent.returnValue).toBe('');

      await user.click(within(banner).getByRole('button', { name: /^copy token$/i }));
      await within(banner).findByRole('button', { name: /^copied$/i });
      expect(dispatchBeforeUnload().defaultPrevented).toBe(false);
    });
  });

  describe('indexed history traversal and popstate reversal/replay', () => {
    it('reverses indexed Back via history.go without pushState on Stay and replays on Discard', async () => {
      const user = userEvent.setup();
      renderAppAs('alex.steward', 'connections');
      await screen.findByRole('region', { name: /source connections/i });

      expect(readHistoryIndex(window.history.state)).toBe(0);

      const nav = screen.getByRole('navigation', { name: /primary navigation/i });
      await user.click(within(nav).getByRole('link', { name: /policy editor/i }));
      await screen.findByText('v3');
      const policyIdx = readHistoryIndex(window.history.state);
      expect(policyIdx).toBe(1);

      // Make policy dirty.
      const rowRulesSection = screen.getByRole('region', { name: /row rules/i });
      await user.type(
        within(rowRulesSection).getByLabelText(/row rule expression/i),
        "facility_code = 'BACK01'",
      );
      await user.click(within(rowRulesSection).getByRole('button', { name: /^add rule$/i }));

      const goSpy = vi.spyOn(window.history, 'go').mockImplementation(() => {});
      const pushStateSpy = vi.spyOn(window.history, 'pushState');

      try {
        // Simulate browser Back to index 0 (/connections).
        act(() => {
          window.history.replaceState({ __unbakHistoryIdx: 0 }, '', '/connections');
          window.dispatchEvent(new PopStateEvent('popstate', { state: { __unbakHistoryIdx: 0 } }));
        });

        // Must reverse via history.go(+1) without calling pushState.
        expect(goSpy).toHaveBeenCalledTimes(1);
        expect(goSpy).toHaveBeenCalledWith(1);
        expect(pushStateSpy).not.toHaveBeenCalled();

        // Simulate the browser completing the reversal back to index 1.
        act(() => {
          window.history.replaceState(
            { __unbakHistoryIdx: 1 },
            '',
            `/policies?policyId=${POLICY_CLINICAL_ID}`,
          );
          window.dispatchEvent(new PopStateEvent('popstate', { state: { __unbakHistoryIdx: 1 } }));
        });

        // Reversal popstate must be ignored (no second history.go call).
        expect(goSpy).toHaveBeenCalledTimes(1);

        const guardDialog = await screen.findByRole('dialog', { name: /unsaved policy changes/i });
        await user.click(within(guardDialog).getByRole('button', { name: /^stay$/i }));
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        expect(pushStateSpy).not.toHaveBeenCalled();

        // Press Back again, then confirm Discard changes -> replays history.go(-1).
        goSpy.mockClear();
        act(() => {
          window.history.replaceState({ __unbakHistoryIdx: 0 }, '', '/connections');
          window.dispatchEvent(new PopStateEvent('popstate', { state: { __unbakHistoryIdx: 0 } }));
        });
        expect(goSpy).toHaveBeenCalledWith(1);

        act(() => {
          window.history.replaceState(
            { __unbakHistoryIdx: 1 },
            '',
            `/policies?policyId=${POLICY_CLINICAL_ID}`,
          );
          window.dispatchEvent(new PopStateEvent('popstate', { state: { __unbakHistoryIdx: 1 } }));
        });

        const secondDialog = await screen.findByRole('dialog', { name: /unsaved policy changes/i });
        goSpy.mockClear();
        await user.click(within(secondDialog).getByRole('button', { name: /discard changes/i }));

        expect(goSpy).toHaveBeenCalledTimes(1);
        expect(goSpy).toHaveBeenCalledWith(-1);
        expect(dispatchBeforeUnload().defaultPrevented).toBe(false);

        // Browser completes the replayed Back traversal to index 0 -> workspace renders Connections.
        act(() => {
          window.history.replaceState({ __unbakHistoryIdx: 0 }, '', '/connections');
          window.dispatchEvent(new PopStateEvent('popstate', { state: { __unbakHistoryIdx: 0 } }));
        });
        expect(
          await screen.findByRole('region', { name: /source connections/i }),
        ).toBeInTheDocument();
      } finally {
        goSpy.mockRestore();
        pushStateSpy.mockRestore();
      }
    });

    it('replays indexed Back via history.go(-1) after Save & continue', async () => {
      const user = userEvent.setup();
      renderAppAs('alex.steward', 'connections');
      await screen.findByRole('region', { name: /source connections/i });

      const nav = screen.getByRole('navigation', { name: /primary navigation/i });
      await user.click(within(nav).getByRole('link', { name: /policy editor/i }));
      await screen.findByText('v3');

      const rowRulesSection = screen.getByRole('region', { name: /row rules/i });
      await user.type(
        within(rowRulesSection).getByLabelText(/row rule expression/i),
        "facility_code = 'SAVEBACK01'",
      );
      await user.click(within(rowRulesSection).getByRole('button', { name: /^add rule$/i }));

      const goSpy = vi.spyOn(window.history, 'go').mockImplementation(() => {});
      try {
        act(() => {
          window.history.replaceState({ __unbakHistoryIdx: 0 }, '', '/connections');
          window.dispatchEvent(new PopStateEvent('popstate', { state: { __unbakHistoryIdx: 0 } }));
        });
        expect(goSpy).toHaveBeenCalledWith(1);

        act(() => {
          window.history.replaceState(
            { __unbakHistoryIdx: 1 },
            '',
            `/policies?policyId=${POLICY_CLINICAL_ID}`,
          );
          window.dispatchEvent(new PopStateEvent('popstate', { state: { __unbakHistoryIdx: 1 } }));
        });

        const dialog = await screen.findByRole('dialog', { name: /unsaved policy changes/i });
        goSpy.mockClear();
        await user.click(within(dialog).getByRole('button', { name: /save as v4 & continue/i }));

        await waitFor(() => {
          expect(goSpy).toHaveBeenCalledWith(-1);
        });
        expect(dispatchBeforeUnload().defaultPrevented).toBe(false);
      } finally {
        goSpy.mockRestore();
      }
    });

    it('handles unindexed external history entries safely without calling history.go', async () => {
      const user = userEvent.setup();
      renderAppAs('alex.steward', 'policies');
      await screen.findByText('v3');

      const rowRulesSection = screen.getByRole('region', { name: /row rules/i });
      await user.type(
        within(rowRulesSection).getByLabelText(/row rule expression/i),
        "facility_code = 'EXTERNAL01'",
      );
      await user.click(within(rowRulesSection).getByRole('button', { name: /^add rule$/i }));

      const goSpy = vi.spyOn(window.history, 'go').mockImplementation(() => {});
      try {
        act(() => {
          window.history.replaceState(null, '', '/approvals');
          window.dispatchEvent(new PopStateEvent('popstate', { state: null }));
        });

        expect(goSpy).not.toHaveBeenCalled();
        const dialog = await screen.findByRole('dialog', { name: /unsaved policy changes/i });
        await user.click(within(dialog).getByRole('button', { name: /discard changes/i }));

        expect(window.location.pathname).toBe('/approvals');
        expect(goSpy).not.toHaveBeenCalled();
      } finally {
        goSpy.mockRestore();
      }
    });
  });

  describe('ActiveSessionConflictDialog dirty guard coordination', () => {
    it('routes Sign out and continue through UnsavedChangesDialog, prevents modal overlap, restores route on Stay, and signs out on Discard', async () => {
      const user = userEvent.setup();
      const steward = MOCK_USERS.find((u) => u.username === 'alex.steward')!;

      renderAppAs('alex.steward', 'policies');
      await screen.findByText('v3');

      // Make policy dirty and flush draft into sessionStorage.
      const rowRulesSection = screen.getByRole('region', { name: /row rules/i });
      await user.type(
        within(rowRulesSection).getByLabelText(/row rule expression/i),
        "facility_code = 'CONFLICT01'",
      );
      await user.click(within(rowRulesSection).getByRole('button', { name: /^add rule$/i }));
      act(() => {
        window.dispatchEvent(new Event('pagehide'));
      });
      expect(loadPolicyDraft(steward.id, null, POLICY_CLINICAL_ID)).not.toBeNull();

      // Open an invite link while signed in with unsaved edits.
      act(() => {
        window.history.pushState({}, '', '/invite/unbak_inv_seed_elena_demo');
        window.dispatchEvent(new PopStateEvent('popstate'));
      });

      const conflictDialog = await screen.findByRole('dialog', {
        name: /you are already signed in/i,
      });
      await user.click(
        within(conflictDialog).getByRole('button', { name: /sign out and continue/i }),
      );

      // ActiveSessionConflictDialog must hide while UnsavedChangesDialog is open.
      const unsavedDialog = await screen.findByRole('dialog', {
        name: /unsaved policy changes/i,
      });
      expect(
        screen.queryByRole('dialog', { name: /you are already signed in/i }),
      ).not.toBeInTheDocument();

      // User is still signed in and local draft has NOT been cleared.
      expect(screen.getByRole('region', { name: /signed-in user/i })).toHaveTextContent(
        'alex.steward',
      );
      expect(loadPolicyDraft(steward.id, null, POLICY_CLINICAL_ID)).not.toBeNull();

      // Choosing Stay closes UnsavedChangesDialog, restores the console route, and preserves edits.
      await user.click(within(unsavedDialog).getByRole('button', { name: /^stay$/i }));
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(window.location.pathname).toBe('/policies');
      expect(screen.getByText(/exclude when facility_code = 'CONFLICT01'/i)).toBeInTheDocument();
      expect(loadPolicyDraft(steward.id, null, POLICY_CLINICAL_ID)).not.toBeNull();

      // Trigger a password-reset link, click Sign out and continue, then confirm Discard changes.
      act(() => {
        window.history.pushState({}, '', '/reset-password/unbak_rst_seed_casey_demo');
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      const resetConflictDialog = await screen.findByRole('dialog', {
        name: /you are already signed in/i,
      });
      await user.click(
        within(resetConflictDialog).getByRole('button', { name: /sign out and continue/i }),
      );

      const secondUnsavedDialog = await screen.findByRole('dialog', {
        name: /unsaved policy changes/i,
      });
      await user.click(
        within(secondUnsavedDialog).getByRole('button', { name: /discard changes/i }),
      );

      expect(
        await screen.findByRole('form', { name: /confirm password reset/i }),
      ).toBeInTheDocument();
      expect(window.location.pathname).toBe('/reset-password/unbak_rst_seed_casey_demo');
      expect(loadPolicyDraft(steward.id, null, POLICY_CLINICAL_ID)).toBeNull();
    });

    it('saves edits before signing out when choosing Save & continue from conflict sign-out', async () => {
      const user = userEvent.setup();
      renderAppAs('alex.steward', 'policies');
      await screen.findByText('v3');

      const rowRulesSection = screen.getByRole('region', { name: /row rules/i });
      await user.type(
        within(rowRulesSection).getByLabelText(/row rule expression/i),
        "facility_code = 'CONFLICTSAVE'",
      );
      await user.click(within(rowRulesSection).getByRole('button', { name: /^add rule$/i }));

      act(() => {
        window.history.pushState({}, '', '/invite/unbak_inv_seed_elena_demo');
        window.dispatchEvent(new PopStateEvent('popstate'));
      });

      const conflictDialog = await screen.findByRole('dialog', {
        name: /you are already signed in/i,
      });
      await user.click(
        within(conflictDialog).getByRole('button', { name: /sign out and continue/i }),
      );

      const unsavedDialog = await screen.findByRole('dialog', {
        name: /unsaved policy changes/i,
      });
      await user.click(
        within(unsavedDialog).getByRole('button', { name: /save as v4 & continue/i }),
      );

      expect(
        await screen.findByRole('heading', { name: /activate your unbak account/i }),
      ).toBeInTheDocument();
      expect(window.location.pathname).toBe('/invite/unbak_inv_seed_elena_demo');
      expect(dispatchBeforeUnload().defaultPrevented).toBe(false);
    });
  });

  describe('workspace switch dirty guard, screen remount, and history sync', () => {
    it('opens UnsavedChangesDialog on WorkspaceSwitcher selection, aborts on Stay, and remounts cleanly on Discard', async () => {
      const user = userEvent.setup();
      renderAppAs('casey.admin', 'connections');
      await screen.findByRole('region', { name: /source connections/i });
      expect(await screen.findByTestId('active-workspace-pill')).toHaveTextContent(
        'Workspace: Default Workspace',
      );

      const navBefore = screen.getByRole('navigation', { name: /primary navigation/i });

      // Dirty the Connections form so a dirty guard is registered.
      await user.click(screen.getByRole('button', { name: /add source/i }));
      const nameInput = await screen.findByLabelText(/connection name/i);
      await user.type(nameInput, 'unsaved-ws-conn');
      expect(dispatchBeforeUnload().defaultPrevented).toBe(true);

      // Attempt to switch workspace via WorkspaceSwitcher.
      const trigger = screen.getByRole('button', { name: /switch workspace/i });
      await user.click(trigger);
      const menu = await screen.findByRole('menu', { name: /workspaces/i });
      await user.click(within(menu).getByRole('menuitemradio', { name: /finance analytics/i }));

      // UnsavedChangesDialog opens and workspace has not switched yet.
      const guardDialog = await screen.findByRole('dialog', { name: /unsaved/i });
      expect(screen.getByTestId('active-workspace-pill')).toHaveTextContent(
        'Workspace: Default Workspace',
      );

      // Choosing Stay aborts the switch, preserves local edits, and returns focus to the switcher trigger.
      await user.click(within(guardDialog).getByRole('button', { name: /^stay$/i }));
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(screen.queryByRole('menu', { name: /workspaces/i })).not.toBeInTheDocument();
      expect(trigger).toHaveFocus();
      expect(screen.getByTestId('active-workspace-pill')).toHaveTextContent(
        'Workspace: Default Workspace',
      );
      expect(screen.getByLabelText(/connection name/i)).toHaveValue('unsaved-ws-conn');
      expect(dispatchBeforeUnload().defaultPrevented).toBe(true);

      // Retry switch and confirm Discard changes.
      await user.click(trigger);
      const retryMenu = await screen.findByRole('menu', { name: /workspaces/i });
      await user.click(
        within(retryMenu).getByRole('menuitemradio', { name: /finance analytics/i }),
      );
      const secondDialog = await screen.findByRole('dialog', { name: /unsaved/i });
      await user.click(within(secondDialog).getByRole('button', { name: /discard/i }));

      await waitFor(() => {
        expect(screen.getByTestId('active-workspace-pill')).toHaveTextContent(
          'Workspace: Finance Analytics',
        );
      });

      // Dirty guard is cleared, screen boundary remounted (Add source form closed), and AppShell stayed mounted.
      expect(dispatchBeforeUnload().defaultPrevented).toBe(false);
      expect(screen.queryByLabelText(/connection name/i)).not.toBeInTheDocument();
      expect(screen.getByRole('navigation', { name: /primary navigation/i })).toBe(navBefore);
    });

    it('clears previous-tenant URL query parameters on workspace switch', async () => {
      const user = userEvent.setup();
      window.history.replaceState(null, '', '/connections?connectionId=conn-tenant-a');
      renderAppAs('casey.admin', 'connections');
      await screen.findByRole('region', { name: /source connections/i });
      expect(await screen.findByTestId('active-workspace-pill')).toHaveTextContent(
        'Workspace: Default Workspace',
      );
      expect(window.location.search).toBe('?connectionId=conn-tenant-a');

      const trigger = screen.getByRole('button', { name: /switch workspace/i });
      await user.click(trigger);
      const menu = await screen.findByRole('menu', { name: /workspaces/i });
      await user.click(within(menu).getByRole('menuitemradio', { name: /finance analytics/i }));

      await waitFor(() => {
        expect(screen.getByTestId('active-workspace-pill')).toHaveTextContent(
          'Workspace: Finance Analytics',
        );
      });
      expect(window.location.pathname).toBe('/connections');
      expect(window.location.search).toBe('');
    });

    it('keeps WorkspaceSwitcher popover open to surface post-guard switchWorkspace() errors after Discard', async () => {
      const user = userEvent.setup();
      server.use(
        http.get(`${API_BASE}/auth/me`, ({ request }) => {
          if (request.headers.get('x-unbak-workspace') === '00000000-0000-0000-0000-000000000002') {
            return HttpResponse.json(
              { error: { code: 'FORBIDDEN', message: 'Workspace access revoked.' } },
              { status: 403 },
            );
          }
          return undefined;
        }),
      );

      renderAppAs('casey.admin', 'connections');
      await screen.findByRole('region', { name: /source connections/i });
      expect(await screen.findByTestId('active-workspace-pill')).toHaveTextContent(
        'Workspace: Default Workspace',
      );

      // Make the screen dirty so UnsavedChangesDialog intercepts the switch.
      await user.click(screen.getByRole('button', { name: /add source/i }));
      const nameInput = await screen.findByLabelText(/connection name/i);
      await user.type(nameInput, 'unsaved-error-conn');

      const trigger = screen.getByRole('button', { name: /switch workspace/i });
      await user.click(trigger);
      const menu = await screen.findByRole('menu', { name: /workspaces/i });
      await user.click(within(menu).getByRole('menuitemradio', { name: /finance analytics/i }));

      await screen.findByRole('dialog', { name: /unsaved/i });
      // Pressing Escape dismisses UnsavedChangesDialog (not the underlying menu) and restores focus to trigger.
      await user.keyboard('{Escape}');
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(screen.queryByRole('menu', { name: /workspaces/i })).not.toBeInTheDocument();
      expect(trigger).toHaveFocus();

      // Re-open, select Finance Analytics, and confirm Discard -> switchWorkspace fails and alert stays visible.
      await user.click(trigger);
      const retryMenu = await screen.findByRole('menu', { name: /workspaces/i });
      await user.click(
        within(retryMenu).getByRole('menuitemradio', { name: /finance analytics/i }),
      );
      const secondDialog = await screen.findByRole('dialog', { name: /unsaved/i });
      await user.click(within(secondDialog).getByRole('button', { name: /discard/i }));

      const openMenu = await screen.findByRole('menu', { name: /workspaces/i });
      const alert = await within(openMenu).findByRole('alert');
      expect(alert).toHaveTextContent('Workspace access revoked.');
      expect(openMenu).toHaveFocus();
      expect(screen.getByTestId('active-workspace-pill')).toHaveTextContent(
        'Workspace: Default Workspace',
      );
    });
  });
});
