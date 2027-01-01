import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { API_BASE } from '../api/client';
import { issueMockSession } from '../mocks/handlers';
import { server } from '../mocks/server';
import { renderAppAs } from '../test/renderApp';

describe('SystemStatusScreen - Environment Settings tab', () => {
  it('switches to Environment Settings tab, syncs URL, filters, edits, validates, and resets settings as admin', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'system');

    const settingsTab = await screen.findByTestId('system-tab-settings');
    await user.click(settingsTab);

    await waitFor(() => {
      expect(window.location.pathname).toBe('/system');
      expect(window.location.search).toBe('?tab=settings');
    });

    // All 11 settings (6 live + 5 restart-only) are rendered.
    const publicUrlRow = await screen.findByTestId('setting-row-public_url');
    expect(publicUrlRow).toBeVisible();
    expect(screen.getByTestId('setting-row-probe_allow_private_networks')).toBeVisible();
    expect(screen.getByTestId('setting-row-probe_allow_loopback')).toBeVisible();
    expect(screen.getByTestId('setting-row-audit_export_max_bytes')).toBeVisible();
    expect(screen.getByTestId('setting-row-usage_export_max_bytes')).toBeVisible();
    expect(screen.getByTestId('setting-row-probe_long_poll_timeout_secs')).toBeVisible();
    expect(screen.getByTestId('setting-row-cors_origins')).toBeVisible();
    expect(screen.getByTestId('setting-row-bind')).toBeVisible();
    expect(screen.getByTestId('setting-row-allowed_backup_dir')).toBeVisible();
    expect(screen.getByTestId('setting-row-request_timeout')).toBeVisible();
    expect(screen.getByTestId('setting-row-login_request_timeout')).toBeVisible();

    // Restart-only rows do not expose Edit/Reset buttons.
    const bindRow = screen.getByTestId('setting-row-bind');
    expect(within(bindRow).getByText('Restart-only')).toBeVisible();
    expect(within(bindRow).queryByRole('button', { name: /edit/i })).not.toBeInTheDocument();

    // Inline edit public_url with an invalid URL containing a path -> displays 400 error inline.
    await user.click(within(publicUrlRow).getByRole('button', { name: 'Edit public_url' }));
    const urlInput = within(publicUrlRow).getByLabelText('Edit public_url');
    await user.clear(urlInput);
    await user.type(urlInput, 'https://console.example.com/nested');
    await user.click(within(publicUrlRow).getByRole('button', { name: 'Save public_url' }));

    expect(await within(publicUrlRow).findByRole('alert')).toHaveTextContent(/without a path/i);

    // Fix to a valid origin and save -> source changes to Override and Reset appears.
    await user.clear(urlInput);
    await user.type(urlInput, 'https://console.internal.example');
    await user.click(within(publicUrlRow).getByRole('button', { name: 'Save public_url' }));

    await waitFor(() => {
      expect(within(publicUrlRow).getByText('https://console.internal.example')).toBeVisible();
      expect(within(publicUrlRow).getByText('Override')).toBeVisible();
    });

    // Overrides-only toggle filters down to only overridden settings.
    const overridesSwitch = screen.getByRole('switch', { name: /overrides only/i });
    await user.click(overridesSwitch);
    expect(screen.getByTestId('setting-row-public_url')).toBeVisible();
    expect(screen.queryByTestId('setting-row-bind')).not.toBeInTheDocument();

    // Reset restores public_url back to Default.
    await user.click(within(publicUrlRow).getByRole('button', { name: 'Reset public_url' }));
    await waitFor(() => {
      expect(
        screen.getByText(/no runtime setting overrides match your current filters/i),
      ).toBeVisible();
    });

    // Turn off overrides-only and verify search + category filtering.
    await user.click(overridesSwitch);
    const searchInput = screen.getByLabelText(/filter settings by key or description/i);
    await user.type(searchInput, 'audit_export');
    expect(screen.getByTestId('setting-row-audit_export_max_bytes')).toBeVisible();
    expect(screen.queryByTestId('setting-row-public_url')).not.toBeInTheDocument();

    await user.clear(searchInput);
    const categorySelect = screen.getByLabelText(/filter settings by category/i);
    await user.selectOptions(categorySelect, 'audit');
    expect(screen.getByTestId('setting-row-audit_export_max_bytes')).toBeVisible();
    expect(screen.getByTestId('setting-row-usage_export_max_bytes')).toBeVisible();
    expect(screen.queryByTestId('setting-row-bind')).not.toBeInTheDocument();
  });

  it('requires explicit confirmation before enabling probe_allow_loopback', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'system');

    await user.click(await screen.findByTestId('system-tab-settings'));
    const loopbackRow = await screen.findByTestId('setting-row-probe_allow_loopback');
    expect(within(loopbackRow).getByText('Dev-only')).toBeVisible();

    await user.click(
      within(loopbackRow).getByRole('button', { name: 'Edit probe_allow_loopback' }),
    );
    const boolSelect = within(loopbackRow).getByLabelText('Edit probe_allow_loopback');
    await user.selectOptions(boolSelect, 'true');
    await user.click(
      within(loopbackRow).getByRole('button', { name: 'Save probe_allow_loopback' }),
    );

    // Confirmation dialog opens before applying the override.
    const dialog = await screen.findByRole('dialog', {
      name: /enable loopback probe targets/i,
    });
    expect(dialog).toBeVisible();
    expect(within(dialog).getByText(/dev-only security override/i)).toBeVisible();

    // Cancelling leaves the value unchanged.
    await user.click(within(dialog).getByRole('button', { name: /^cancel$/i }));
    await waitFor(() => {
      expect(
        screen.queryByRole('dialog', { name: /enable loopback probe targets/i }),
      ).not.toBeInTheDocument();
    });

    // Saving again and confirming enables the override.
    await user.click(
      within(loopbackRow).getByRole('button', { name: 'Save probe_allow_loopback' }),
    );
    const dialogAgain = await screen.findByRole('dialog', {
      name: /enable loopback probe targets/i,
    });
    await user.click(within(dialogAgain).getByRole('button', { name: /enable loopback probes/i }));

    await waitFor(() => {
      expect(within(loopbackRow).getByText('true')).toBeVisible();
      expect(within(loopbackRow).getByText('Override')).toBeVisible();
    });
  });

  it('hides Environment Settings tab and falls back to Status & Workers on ?tab=settings for non-platform-admins without calling GET /api/system/settings', async () => {
    const settingsSpy = vi.fn();
    server.use(
      http.get(`${API_BASE}/system/settings`, () => {
        settingsSpy();
        return HttpResponse.json(
          {
            error: { code: 'forbidden', message: 'endpoint requires platform administrator role' },
          },
          { status: 403 },
        );
      }),
    );

    try {
      window.history.replaceState(null, '', '/system?tab=settings');
      renderAppAs('riley.operator');

      const statusTab = await screen.findByTestId('system-tab-status');
      expect(statusTab).toHaveAttribute('aria-selected', 'true');
      expect(screen.queryByTestId('system-tab-settings')).not.toBeInTheDocument();
      await waitFor(() => {
        expect(window.location.pathname).toBe('/system');
        expect(window.location.search).toBe('?tab=status');
      });
      expect(settingsSpy).not.toHaveBeenCalled();
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });

  it('hides Environment Settings tab and falls back to Status & Workers on ?tab=settings for workspace admins without requesting /api/system/settings', async () => {
    let settingsRequested = false;
    server.use(
      http.get(`${API_BASE}/system/settings`, () => {
        settingsRequested = true;
        return HttpResponse.json({ settings: [] });
      }),
    );

    const baseSession = issueMockSession('casey.admin');
    const workspaceAdminSession = {
      ...baseSession,
      user: {
        ...baseSession.user,
        is_platform_admin: false,
        permissions: [
          'catalog:read' as const,
          'system:settings_manage' as const,
          'users:manage' as const,
          'roles:manage' as const,
        ],
      },
    };

    try {
      window.history.replaceState(null, '', '/system?tab=settings');
      render(<App initialSession={workspaceAdminSession} />);

      const statusTab = await screen.findByTestId('system-tab-status');
      expect(statusTab).toHaveAttribute('aria-selected', 'true');
      expect(screen.queryByTestId('system-tab-settings')).not.toBeInTheDocument();
      await waitFor(() => {
        expect(window.location.search).toBe('?tab=status');
      });
      expect(settingsRequested).toBe(false);
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });

  it('shows read-only permission notice and hides edit controls for platform admins lacking system:settings_manage', async () => {
    const user = userEvent.setup();
    const baseSession = issueMockSession('casey.admin');
    const readOnlyPlatformAdminSession = {
      ...baseSession,
      user: {
        ...baseSession.user,
        is_platform_admin: true,
        permissions: baseSession.user.permissions.filter((p) => p !== 'system:settings_manage'),
      },
    };

    render(<App initialScreen="system" initialSession={readOnlyPlatformAdminSession} />);

    await user.click(await screen.findByTestId('system-tab-settings'));
    expect(await screen.findByText(/read-only environment settings/i)).toBeVisible();
    expect(screen.getByText('system:settings_manage')).toBeVisible();

    const publicUrlRow = await screen.findByTestId('setting-row-public_url');
    expect(
      within(publicUrlRow).queryByRole('button', { name: /edit public_url/i }),
    ).not.toBeInTheDocument();
    expect(within(publicUrlRow).getByText('Read-only')).toBeVisible();
  });

  it('does not prompt on tab, route, or row switches when an open setting editor has no changes', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'system');

    await user.click(await screen.findByTestId('system-tab-settings'));
    const publicUrlRow = await screen.findByTestId('setting-row-public_url');
    const auditRow = screen.getByTestId('setting-row-audit_export_max_bytes');

    // Open editor without changing value -> row switch proceeds immediately.
    await user.click(within(publicUrlRow).getByRole('button', { name: 'Edit public_url' }));
    await user.click(within(auditRow).getByRole('button', { name: 'Edit audit_export_max_bytes' }));
    expect(
      screen.queryByRole('dialog', { name: /unsaved environment setting changes/i }),
    ).not.toBeInTheDocument();
    expect(within(auditRow).getByLabelText('Edit audit_export_max_bytes')).toBeVisible();

    // Tab switch proceeds immediately when unchanged.
    await user.click(screen.getByTestId('system-tab-status'));
    expect(
      screen.queryByRole('dialog', { name: /unsaved environment setting changes/i }),
    ).not.toBeInTheDocument();
    await waitFor(() => {
      expect(window.location.search).toBe('?tab=status');
    });

    // Sidebar route switch proceeds immediately when unchanged.
    await user.click(screen.getByTestId('system-tab-settings'));
    const reloadedPublicUrlRow = await screen.findByTestId('setting-row-public_url');
    await user.click(within(reloadedPublicUrlRow).getByRole('button', { name: 'Edit public_url' }));
    await user.click(screen.getByRole('link', { name: /connections/i }));
    expect(
      screen.queryByRole('dialog', { name: /unsaved environment setting changes/i }),
    ).not.toBeInTheDocument();
    await waitFor(() => {
      expect(window.location.pathname).toBe('/connections');
    });
  });

  it('prompts before discarding unsaved inline edits on tab, route, and row switches and supports Discard and Save & continue', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'system');

    await user.click(await screen.findByTestId('system-tab-settings'));
    const publicUrlRow = await screen.findByTestId('setting-row-public_url');
    const auditRow = screen.getByTestId('setting-row-audit_export_max_bytes');

    // Modify public_url -> clicking Status & Workers opens the unsaved-changes dialog.
    await user.click(within(publicUrlRow).getByRole('button', { name: 'Edit public_url' }));
    const urlInput = within(publicUrlRow).getByLabelText('Edit public_url');
    await user.clear(urlInput);
    await user.type(urlInput, 'https://console.unsaved.example');

    await user.click(screen.getByTestId('system-tab-status'));
    const tabDialog = await screen.findByRole('dialog', {
      name: /unsaved environment setting changes/i,
    });
    expect(within(tabDialog).getByText('public_url')).toBeVisible();

    // Choosing Stay keeps the draft open.
    await user.click(within(tabDialog).getByRole('button', { name: /^stay$/i }));
    await waitFor(() => {
      expect(
        screen.queryByRole('dialog', { name: /unsaved environment setting changes/i }),
      ).not.toBeInTheDocument();
    });
    expect(within(publicUrlRow).getByLabelText('Edit public_url')).toHaveValue(
      'https://console.unsaved.example',
    );

    // Clicking another row's Edit button prompts; choosing Discard switches to the new row.
    await user.click(within(auditRow).getByRole('button', { name: 'Edit audit_export_max_bytes' }));
    const rowDialog = await screen.findByRole('dialog', {
      name: /unsaved environment setting changes/i,
    });
    await user.click(within(rowDialog).getByRole('button', { name: /discard changes/i }));
    await waitFor(() => {
      expect(
        screen.queryByRole('dialog', { name: /unsaved environment setting changes/i }),
      ).not.toBeInTheDocument();
    });
    expect(within(auditRow).getByLabelText('Edit audit_export_max_bytes')).toBeVisible();

    // Modify audit_export_max_bytes -> click Status & Workers -> Save & continue persists and switches tab.
    const auditInput = within(auditRow).getByLabelText('Edit audit_export_max_bytes');
    await user.clear(auditInput);
    await user.type(auditInput, '20971520');

    await user.click(screen.getByTestId('system-tab-status'));
    const saveTabDialog = await screen.findByRole('dialog', {
      name: /unsaved environment setting changes/i,
    });
    await user.click(within(saveTabDialog).getByRole('button', { name: /save & continue/i }));
    await waitFor(() => {
      expect(window.location.search).toBe('?tab=status');
    });

    // Return to Environment Settings and verify the saved override persisted.
    await user.click(screen.getByTestId('system-tab-settings'));
    const savedAuditRow = await screen.findByTestId('setting-row-audit_export_max_bytes');
    expect(within(savedAuditRow).getByText('20971520')).toBeVisible();
    expect(within(savedAuditRow).getByText('Override')).toBeVisible();

    // Modify public_url -> click another sidebar route -> Save & continue persists and navigates.
    const reloadedPublicUrlRow = screen.getByTestId('setting-row-public_url');
    await user.click(within(reloadedPublicUrlRow).getByRole('button', { name: 'Edit public_url' }));
    const routeInput = within(reloadedPublicUrlRow).getByLabelText('Edit public_url');
    await user.clear(routeInput);
    await user.type(routeInput, 'https://console.saved-on-nav.example');

    await user.click(screen.getByRole('link', { name: /connections/i }));
    const routeDialog = await screen.findByRole('dialog', {
      name: /unsaved environment setting changes/i,
    });
    await user.click(within(routeDialog).getByRole('button', { name: /save & continue/i }));
    await waitFor(() => {
      expect(window.location.pathname).toBe('/connections');
    });
  });

  it('disables Save & continue in the unsaved-changes dialog when enabling probe_allow_loopback', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'system');

    await user.click(await screen.findByTestId('system-tab-settings'));
    const loopbackRow = await screen.findByTestId('setting-row-probe_allow_loopback');
    await user.click(
      within(loopbackRow).getByRole('button', { name: 'Edit probe_allow_loopback' }),
    );
    await user.selectOptions(
      within(loopbackRow).getByLabelText('Edit probe_allow_loopback'),
      'true',
    );

    await user.click(screen.getByTestId('system-tab-status'));
    const dialog = await screen.findByRole('dialog', {
      name: /unsaved environment setting changes/i,
    });
    const saveAndContinueBtn = within(dialog).getByRole('button', { name: /save & continue/i });
    expect(saveAndContinueBtn).toHaveAttribute('aria-disabled', 'true');
    expect(within(dialog).getByText(/dev-only security dialog/i)).toBeVisible();

    await user.click(within(dialog).getByRole('button', { name: /discard changes/i }));
    await waitFor(() => {
      expect(window.location.search).toBe('?tab=status');
    });
  });
});
