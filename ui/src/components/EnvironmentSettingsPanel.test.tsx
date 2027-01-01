import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import type { RuntimeEnvironmentSettingEntry } from '../api/types';
import { LiveAnnouncerProvider } from '../context/LiveAnnouncerContext';
import { SessionProvider } from '../context/SessionContext';
import type { WorkspaceDirtyGuard } from '../lib/dirtyGuard';
import { issueMockSession } from '../mocks/handlers';
import { server } from '../mocks/server';
import {
  EnvironmentSettingsPanel,
  type EnvironmentSettingsPanelProps,
} from './EnvironmentSettingsPanel';

function renderPanel(username = 'casey.admin', props?: EnvironmentSettingsPanelProps) {
  const session = issueMockSession(username);
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });

  return render(
    <QueryClientProvider client={queryClient}>
      <SessionProvider initialSession={session}>
        <LiveAnnouncerProvider>
          <main id="main-content" tabIndex={-1}>
            <EnvironmentSettingsPanel {...props} />
          </main>
        </LiveAnnouncerProvider>
      </SessionProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  vi.useRealTimers();
});

describe('EnvironmentSettingsPanel accessibility', () => {
  it('renders setting descriptions visibly without relying on td[title]', async () => {
    renderPanel();

    const publicUrlRow = await screen.findByTestId('setting-row-public_url');
    expect(screen.getByRole('table', { name: 'Runtime environment settings' })).toBeInTheDocument();
    const settingCell = publicUrlRow.querySelector('td');
    expect(settingCell).not.toBeNull();
    expect(settingCell).not.toHaveAttribute('title');
    expect(within(publicUrlRow).getByText(/canonical public origin/i)).toBeVisible();

    const rows = screen.getAllByTestId(/^setting-row-/);
    expect(rows.length).toBe(13);
    for (const row of rows) {
      expect(row.querySelector('td')).not.toHaveAttribute('title');
    }
  });

  it('exposes restart-only action cell text via sr-only instead of aria-label on a generic span', async () => {
    renderPanel();

    const corsOriginsRow = await screen.findByTestId('setting-row-cors_origins');
    const cells = within(corsOriginsRow).getAllByRole('cell');
    const actionCell = cells.at(-1);
    expect(actionCell).toBeDefined();
    if (!actionCell) {
      return;
    }

    expect(actionCell.querySelector('[aria-label]')).toBeNull();

    const dash = within(actionCell).getByText('—');
    expect(dash).toHaveAttribute('aria-hidden', 'true');

    const srOnlyText = within(actionCell).getByText('Restart required');
    expect(srOnlyText).toHaveClass('sr-only');
  });

  it('uses setting-specific accessible names starting with visible text on row buttons', async () => {
    const user = userEvent.setup();
    renderPanel();

    const publicUrlRow = await screen.findByTestId('setting-row-public_url');
    const editBtn = within(publicUrlRow).getByRole('button', { name: 'Edit public_url' });
    expect(editBtn).toHaveTextContent('Edit');

    await user.click(editBtn);

    const saveBtn = within(publicUrlRow).getByRole('button', { name: 'Save public_url' });
    const cancelBtn = within(publicUrlRow).getByRole('button', {
      name: 'Cancel editing public_url',
    });
    expect(saveBtn).toHaveTextContent('Save');
    expect(cancelBtn).toHaveTextContent('Cancel');

    const input = within(publicUrlRow).getByLabelText('Edit public_url');
    await user.clear(input);
    await user.type(input, 'https://console.example.com');
    await user.click(saveBtn);

    const resetBtn = await within(publicUrlRow).findByRole('button', {
      name: 'Reset public_url',
    });
    expect(resetBtn).toHaveTextContent('Reset');
  });

  it('manages focus across edit, cancel, Escape, save, and reset transitions', async () => {
    const user = userEvent.setup();
    renderPanel();

    const publicUrlRow = await screen.findByTestId('setting-row-public_url');
    const editBtn = within(publicUrlRow).getByRole('button', { name: 'Edit public_url' });

    // Edit moves focus to inline TextInput.
    await user.click(editBtn);
    const input = within(publicUrlRow).getByLabelText('Edit public_url');
    expect(input).toHaveFocus();

    // Escape returns focus to Edit button.
    await user.keyboard('{Escape}');
    expect(within(publicUrlRow).getByRole('button', { name: 'Edit public_url' })).toHaveFocus();

    // Edit -> Cancel button returns focus to Edit button.
    await user.click(within(publicUrlRow).getByRole('button', { name: 'Edit public_url' }));
    expect(within(publicUrlRow).getByLabelText('Edit public_url')).toHaveFocus();
    await user.click(
      within(publicUrlRow).getByRole('button', { name: 'Cancel editing public_url' }),
    );
    expect(within(publicUrlRow).getByRole('button', { name: 'Edit public_url' })).toHaveFocus();

    // Save valid value returns focus to Edit button.
    await user.click(within(publicUrlRow).getByRole('button', { name: 'Edit public_url' }));
    const editInput = within(publicUrlRow).getByLabelText('Edit public_url');
    await user.clear(editInput);
    await user.type(editInput, 'https://console.example.com');
    await user.keyboard('{Enter}');

    await waitFor(() => {
      expect(within(publicUrlRow).getByRole('button', { name: 'Edit public_url' })).toHaveFocus();
    });

    // Reset returns focus to Edit button.
    await user.click(within(publicUrlRow).getByRole('button', { name: 'Reset public_url' }));
    await waitFor(() => {
      expect(
        within(publicUrlRow).queryByRole('button', { name: 'Reset public_url' }),
      ).not.toBeInTheDocument();
    });
    expect(within(publicUrlRow).getByRole('button', { name: 'Edit public_url' })).toHaveFocus();
  });

  it('restores focus to next visible row or Overrides only switch when overridesOnly removes a row', async () => {
    const user = userEvent.setup();
    renderPanel();

    // Create two overrides: public_url and audit_export_max_bytes.
    const publicUrlRow = await screen.findByTestId('setting-row-public_url');
    await user.click(within(publicUrlRow).getByRole('button', { name: 'Edit public_url' }));
    const urlInput = within(publicUrlRow).getByLabelText('Edit public_url');
    await user.clear(urlInput);
    await user.type(urlInput, 'https://console.example.com');
    await user.click(within(publicUrlRow).getByRole('button', { name: 'Save public_url' }));
    await within(publicUrlRow).findByRole('button', { name: 'Reset public_url' });

    const auditRow = screen.getByTestId('setting-row-audit_export_max_bytes');
    await user.click(within(auditRow).getByRole('button', { name: 'Edit audit_export_max_bytes' }));
    const auditInput = within(auditRow).getByLabelText('Edit audit_export_max_bytes');
    await user.clear(auditInput);
    await user.type(auditInput, '10485760');
    await user.click(within(auditRow).getByRole('button', { name: 'Save audit_export_max_bytes' }));
    await within(auditRow).findByRole('button', { name: 'Reset audit_export_max_bytes' });

    // Enable Overrides only.
    const overridesSwitch = screen.getByRole('switch', { name: /overrides only/i });
    await user.click(overridesSwitch);

    // Clearing public_url via Save removes its row -> focus moves to next visible row's Edit button.
    const filteredPublicUrlRow = screen.getByTestId('setting-row-public_url');
    await user.click(within(filteredPublicUrlRow).getByRole('button', { name: 'Edit public_url' }));
    const clearInput = within(filteredPublicUrlRow).getByLabelText('Edit public_url');
    await user.clear(clearInput);
    await user.click(within(filteredPublicUrlRow).getByRole('button', { name: 'Save public_url' }));

    await waitFor(() => {
      expect(screen.queryByTestId('setting-row-public_url')).not.toBeInTheDocument();
    });
    expect(screen.getByRole('button', { name: 'Edit audit_export_max_bytes' })).toHaveFocus();

    // Resetting the last remaining override removes all rows -> focus falls back to Overrides only switch.
    await user.click(screen.getByRole('button', { name: 'Reset audit_export_max_bytes' }));
    await waitFor(() => {
      expect(screen.queryByTestId('setting-row-audit_export_max_bytes')).not.toBeInTheDocument();
    });
    expect(overridesSwitch).toHaveFocus();
  });

  it('links inline validation errors via FieldError and returns focus to invalid TextInput and Select', async () => {
    const user = userEvent.setup();
    renderPanel();

    // 1) TextInput validation error linkage.
    const publicUrlRow = await screen.findByTestId('setting-row-public_url');
    await user.click(within(publicUrlRow).getByRole('button', { name: 'Edit public_url' }));
    const urlInput = within(publicUrlRow).getByLabelText('Edit public_url');
    await user.clear(urlInput);
    await user.type(urlInput, 'https://console.example.com/nested');
    await user.click(within(publicUrlRow).getByRole('button', { name: 'Save public_url' }));

    const alert = await within(publicUrlRow).findByRole('alert');
    expect(alert).toHaveTextContent(/without a path/i);
    expect(alert.id).toBeTruthy();
    expect(urlInput).toHaveAttribute('aria-invalid', 'true');
    expect(urlInput).toHaveAttribute('aria-describedby', alert.id);
    expect(urlInput).toHaveFocus();

    await user.click(
      within(publicUrlRow).getByRole('button', { name: 'Cancel editing public_url' }),
    );

    // 2) probe_allow_loopback Select error after confirmation modal closes -> returns focus to Select.
    server.use(
      http.put(`${API_BASE}/system/settings/probe_allow_loopback`, () =>
        HttpResponse.json(
          {
            error: { code: 'invalid_argument', message: 'Loopback probes disallowed in this env.' },
          },
          { status: 400 },
        ),
      ),
    );

    const loopbackRow = screen.getByTestId('setting-row-probe_allow_loopback');
    await user.click(
      within(loopbackRow).getByRole('button', { name: 'Edit probe_allow_loopback' }),
    );
    const boolSelect = within(loopbackRow).getByLabelText('Edit probe_allow_loopback');
    expect(boolSelect).toHaveFocus();
    await user.selectOptions(boolSelect, 'true');
    await user.click(
      within(loopbackRow).getByRole('button', { name: 'Save probe_allow_loopback' }),
    );

    const dialog = await screen.findByRole('dialog', {
      name: /enable loopback probe targets/i,
    });
    await user.click(within(dialog).getByRole('button', { name: /enable loopback probes/i }));

    await waitFor(() => {
      expect(
        screen.queryByRole('dialog', { name: /enable loopback probe targets/i }),
      ).not.toBeInTheDocument();
    });

    const selectAlert = await within(loopbackRow).findByRole('alert');
    expect(selectAlert).toHaveTextContent(/loopback probes disallowed/i);
    expect(boolSelect).toHaveAttribute('aria-invalid', 'true');
    expect(boolSelect).toHaveAttribute('aria-describedby', selectAlert.id);
    expect(boolSelect).toHaveFocus();
  });

  it('keeps focus with soft-disabled aria-disabled/aria-busy during pending Refresh, Save, Reset, and loopback enable', async () => {
    const user = userEvent.setup();
    renderPanel();

    await screen.findByTestId('setting-row-public_url');

    // 1) Refresh soft-disabled pending state.
    let resolveRefetch!: () => void;
    const refetchGate = new Promise<void>((resolve) => {
      resolveRefetch = resolve;
    });
    server.use(
      http.get(`${API_BASE}/system/settings`, async () => {
        await refetchGate;
        return HttpResponse.json({ settings: [] });
      }),
    );

    const refreshBtn = screen.getByRole('button', { name: 'Refresh environment settings' });
    await user.click(refreshBtn);

    await waitFor(() => {
      expect(refreshBtn).toHaveAttribute('aria-disabled', 'true');
      expect(refreshBtn).toHaveAttribute('aria-busy', 'true');
      expect(refreshBtn).toHaveAttribute('aria-label', 'Refreshing environment settings');
      expect(refreshBtn).not.toBeDisabled();
      expect(refreshBtn).toHaveFocus();
    });

    server.resetHandlers();
    resolveRefetch();
    await waitFor(() => {
      expect(refreshBtn).not.toHaveAttribute('aria-busy', 'true');
    });

    // Reload real settings after mock reset.
    await user.click(refreshBtn);
    const reloadedRow = await screen.findByTestId('setting-row-public_url');

    // 2) Save + inline TextInput soft-disabled pending state (pressing Enter does not drop focus or double-submit).
    let putCount = 0;
    let resolveSave!: () => void;
    const saveGate = new Promise<void>((resolve) => {
      resolveSave = resolve;
    });
    const publicUrlOverridden: RuntimeEnvironmentSettingEntry = {
      key: 'public_url',
      category: 'network',
      description:
        'Canonical public origin used when generating invitation and password-reset email links.',
      value_type: 'string',
      reload_mode: 'live',
      dev_only: false,
      default_value: null,
      startup_value: null,
      effective_value: 'https://console.example.com',
      source: 'override',
    };
    const publicUrlDefault: RuntimeEnvironmentSettingEntry = {
      ...publicUrlOverridden,
      effective_value: null,
      source: 'default',
    };
    const loopbackSetting: RuntimeEnvironmentSettingEntry = {
      key: 'probe_allow_loopback',
      category: 'network',
      description: 'Allow loopback probes.',
      value_type: 'boolean',
      reload_mode: 'live',
      dev_only: true,
      default_value: false,
      startup_value: null,
      effective_value: false,
      source: 'default',
    };
    let currentPublicUrl: RuntimeEnvironmentSettingEntry = publicUrlDefault;
    let currentLoopback: RuntimeEnvironmentSettingEntry = loopbackSetting;

    server.use(
      http.get(`${API_BASE}/system/settings`, () =>
        HttpResponse.json({ settings: [currentPublicUrl, currentLoopback] }),
      ),
      http.put(`${API_BASE}/system/settings/public_url`, async () => {
        putCount += 1;
        await saveGate;
        currentPublicUrl = publicUrlOverridden;
        return HttpResponse.json(currentPublicUrl);
      }),
    );

    await user.click(within(reloadedRow).getByRole('button', { name: 'Edit public_url' }));
    const urlInput = within(reloadedRow).getByLabelText('Edit public_url');
    await user.clear(urlInput);
    await user.type(urlInput, 'https://console.example.com');
    await user.keyboard('{Enter}');

    await waitFor(() => {
      expect(urlInput).toHaveAttribute('aria-disabled', 'true');
      expect(urlInput).not.toBeDisabled();
      expect(urlInput).toHaveFocus();
    });

    const savingBtn = within(reloadedRow).getByRole('button', { name: 'Saving public_url' });
    expect(savingBtn).toHaveAttribute('aria-disabled', 'true');
    expect(savingBtn).toHaveAttribute('aria-busy', 'true');
    expect(savingBtn).not.toBeDisabled();

    // Pressing Enter again while saving must not drop focus or trigger a second request.
    await user.keyboard('{Enter}');
    expect(urlInput).toHaveFocus();
    expect(putCount).toBe(1);

    resolveSave();
    await waitFor(() => {
      expect(within(reloadedRow).getByRole('button', { name: 'Reset public_url' })).toBeVisible();
    });

    // 3) Reset soft-disabled pending state.
    let resolveReset!: () => void;
    const resetGate = new Promise<void>((resolve) => {
      resolveReset = resolve;
    });
    server.use(
      http.delete(`${API_BASE}/system/settings/public_url`, async () => {
        await resetGate;
        currentPublicUrl = publicUrlDefault;
        return HttpResponse.json(currentPublicUrl);
      }),
    );

    const resetBtn = within(reloadedRow).getByRole('button', { name: 'Reset public_url' });
    await user.click(resetBtn);

    await waitFor(() => {
      expect(resetBtn).toHaveAttribute('aria-disabled', 'true');
      expect(resetBtn).toHaveAttribute('aria-busy', 'true');
      expect(resetBtn).toHaveAttribute('aria-label', 'Resetting public_url');
      expect(resetBtn).not.toBeDisabled();
      expect(resetBtn).toHaveFocus();
    });

    resolveReset();
    await waitFor(() => {
      expect(within(reloadedRow).getByRole('button', { name: 'Edit public_url' })).toHaveFocus();
    });

    // 4) Enable loopback probes modal button soft-disabled pending state.
    let resolveLoopback!: () => void;
    const loopbackGate = new Promise<void>((resolve) => {
      resolveLoopback = resolve;
    });
    server.use(
      http.put(`${API_BASE}/system/settings/probe_allow_loopback`, async () => {
        await loopbackGate;
        currentLoopback = {
          ...loopbackSetting,
          effective_value: true,
          source: 'override',
        };
        return HttpResponse.json(currentLoopback);
      }),
    );

    const loopbackRow = screen.getByTestId('setting-row-probe_allow_loopback');
    await user.click(
      within(loopbackRow).getByRole('button', { name: 'Edit probe_allow_loopback' }),
    );
    await user.selectOptions(
      within(loopbackRow).getByLabelText('Edit probe_allow_loopback'),
      'true',
    );
    await user.click(
      within(loopbackRow).getByRole('button', { name: 'Save probe_allow_loopback' }),
    );

    const dialog = await screen.findByRole('dialog', { name: /enable loopback probe targets/i });
    const enableBtn = within(dialog).getByRole('button', { name: /enable loopback probes/i });
    await user.click(enableBtn);

    await waitFor(() => {
      expect(enableBtn).toHaveAttribute('aria-disabled', 'true');
      expect(enableBtn).toHaveAttribute('aria-busy', 'true');
      expect(enableBtn).not.toBeDisabled();
      expect(enableBtn).toHaveFocus();
    });

    resolveLoopback();
    await waitFor(() => {
      expect(
        screen.queryByRole('dialog', { name: /enable loopback probe targets/i }),
      ).not.toBeInTheDocument();
    });
    expect(
      within(loopbackRow).getByRole('button', { name: 'Edit probe_allow_loopback' }),
    ).toHaveFocus();
  });

  it('announces filter results immediately for category/switch and debounces search announcements', async () => {
    renderPanel();

    await screen.findByTestId('setting-row-public_url');
    const announcer = screen.getByTestId('live-announcer');

    // No announcement on initial mount/load.
    expect(announcer).toHaveTextContent('');

    // Category filter announces immediately.
    const categorySelect = screen.getByLabelText(/filter settings by category/i);
    fireEvent.change(categorySelect, { target: { value: 'audit' } });
    expect(announcer).toHaveTextContent('Showing 2 of 13 runtime settings.');

    // Overrides-only toggle announces immediately (0 overrides).
    const overridesSwitch = screen.getByRole('switch', { name: /overrides only/i });
    fireEvent.click(overridesSwitch);
    expect(announcer).toHaveTextContent('No runtime setting overrides match your current filters.');

    // Clear Overrides only and category -> announces all settings.
    fireEvent.click(overridesSwitch);
    fireEvent.change(categorySelect, { target: { value: 'all' } });
    expect(announcer).toHaveTextContent('Showing all 13 runtime settings.');

    // Search input debounces by 250 ms.
    vi.useFakeTimers();
    const searchInput = screen.getByLabelText(/filter settings by key or description/i);
    fireEvent.change(searchInput, { target: { value: 'audit_export' } });
    expect(announcer).toHaveTextContent('Showing all 13 runtime settings.');

    act(() => {
      vi.advanceTimersByTime(249);
    });
    expect(announcer).toHaveTextContent('Showing all 13 runtime settings.');

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(announcer).toHaveTextContent('Showing 1 of 13 runtime settings.');

    // Empty search result announces empty-state message after debounce.
    fireEvent.change(searchInput, { target: { value: 'nonexistent_setting_xyz' } });
    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(announcer).toHaveTextContent('No runtime settings match your current filters.');
  });

  it('cleans up pending search debounce timer on unmount', async () => {
    const { unmount } = renderPanel();
    await screen.findByTestId('setting-row-public_url');

    vi.useFakeTimers();
    const searchInput = screen.getByLabelText(/filter settings by key or description/i);
    fireEvent.change(searchInput, { target: { value: 'audit' } });

    unmount();

    // Advancing timers after unmount must not throw or trigger stale state updates.
    expect(() => {
      act(() => {
        vi.advanceTimersByTime(300);
      });
    }).not.toThrow();
  });

  it('hides filter controls and empty-filter table on initial load error, then recovers on retry', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/system/settings`, () =>
        HttpResponse.json(
          { error: { code: 'internal', message: 'Control plane unavailable' } },
          { status: 503 },
        ),
      ),
    );

    renderPanel();

    expect(await screen.findByText('Unable to load runtime environment settings.')).toBeVisible();
    expect(screen.getByText(/control plane unavailable/i)).toBeVisible();
    expect(
      screen.queryByLabelText(/filter settings by key or description/i),
    ).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/filter settings by category/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('switch', { name: /overrides only/i })).not.toBeInTheDocument();
    expect(
      screen.queryByText(/no runtime settings match your current filters/i),
    ).not.toBeInTheDocument();

    server.resetHandlers();
    await user.click(screen.getByRole('button', { name: /retry/i }));

    expect(await screen.findByTestId('setting-row-public_url')).toBeVisible();
    expect(screen.getByLabelText(/filter settings by key or description/i)).toBeVisible();
  });

  it('keeps cached rows visible below QueryErrorBanner when a background refresh fails', async () => {
    const user = userEvent.setup();
    renderPanel();

    expect(await screen.findByTestId('setting-row-public_url')).toBeVisible();

    server.use(
      http.get(`${API_BASE}/system/settings`, () =>
        HttpResponse.json(
          { error: { code: 'internal', message: 'Temporary refresh outage' } },
          { status: 503 },
        ),
      ),
    );

    await user.click(screen.getByRole('button', { name: 'Refresh environment settings' }));

    expect(await screen.findByText('Unable to load runtime environment settings.')).toBeVisible();
    expect(screen.getByTestId('setting-row-public_url')).toBeVisible();
    expect(screen.getByLabelText(/filter settings by key or description/i)).toBeVisible();
  });

  it('registers a dirty guard only when draft differs, routes row switches through onRequestNavigation, and disables Save & continue for probe_allow_loopback', async () => {
    const user = userEvent.setup();
    let activeGuard: WorkspaceDirtyGuard | null = null;
    const onRegisterDirtyGuard = vi.fn((guard: WorkspaceDirtyGuard | null) => {
      activeGuard = guard;
    });
    const pendingActions: (() => void)[] = [];
    const onRequestNavigation = vi.fn((action: () => void) => {
      if (activeGuard) {
        pendingActions.push(action);
        return false;
      }
      action();
      return true;
    });

    renderPanel('casey.admin', { onRegisterDirtyGuard, onRequestNavigation });

    const publicUrlRow = await screen.findByTestId('setting-row-public_url');
    const auditRow = screen.getByTestId('setting-row-audit_export_max_bytes');
    const loopbackRow = screen.getByTestId('setting-row-probe_allow_loopback');

    // Editing without changing value does not register a dirty guard or prompt on row switch.
    await user.click(within(publicUrlRow).getByRole('button', { name: 'Edit public_url' }));
    expect(activeGuard).toBeNull();

    await user.click(within(auditRow).getByRole('button', { name: 'Edit audit_export_max_bytes' }));
    expect(onRequestNavigation).not.toHaveBeenCalled();
    expect(within(auditRow).getByLabelText('Edit audit_export_max_bytes')).toBeVisible();

    // Changing the draft registers a dirty guard and blocks row-to-row switch via onRequestNavigation.
    const auditInput = within(auditRow).getByLabelText('Edit audit_export_max_bytes');
    await user.clear(auditInput);
    await user.type(auditInput, '20971520');

    expect(activeGuard).not.toBeNull();
    expect(activeGuard!.title).toBe('Unsaved environment setting changes');
    expect(activeGuard!.canSave).toBe(true);

    await user.click(within(publicUrlRow).getByRole('button', { name: 'Edit public_url' }));
    expect(onRequestNavigation).toHaveBeenCalledTimes(1);
    // Still editing audit_export_max_bytes until user discards or saves.
    expect(within(auditRow).getByLabelText('Edit audit_export_max_bytes')).toHaveValue(20971520);

    // Discarding clears the draft and lets the queued row switch open public_url.
    act(() => {
      activeGuard?.discard();
      pendingActions.shift()?.();
    });
    expect(within(publicUrlRow).getByLabelText('Edit public_url')).toBeVisible();
    expect(activeGuard).toBeNull();

    // Editing probe_allow_loopback to true disables Save & continue in the dirty guard.
    await user.click(
      within(loopbackRow).getByRole('button', { name: 'Edit probe_allow_loopback' }),
    );
    await user.selectOptions(
      within(loopbackRow).getByLabelText('Edit probe_allow_loopback'),
      'true',
    );

    expect(activeGuard).not.toBeNull();
    expect(activeGuard!.canSave).toBe(false);
    expect(activeGuard!.saveDisabledReason).toMatch(/dev-only security dialog/i);
    await expect(activeGuard!.save()).rejects.toThrow(/dev-only security dialog/i);
  });

  it('tracks concurrent row resets independently and disables Edit on resetting rows', async () => {
    const user = userEvent.setup();
    const publicUrlOverridden: RuntimeEnvironmentSettingEntry = {
      key: 'public_url',
      category: 'network',
      description: 'Canonical public origin.',
      value_type: 'string',
      reload_mode: 'live',
      dev_only: false,
      default_value: null,
      startup_value: null,
      effective_value: 'https://console.example.com',
      source: 'override',
    };
    const auditOverridden: RuntimeEnvironmentSettingEntry = {
      key: 'audit_export_max_bytes',
      category: 'audit',
      description: 'Maximum audit export size.',
      value_type: 'integer',
      unit: 'bytes',
      reload_mode: 'live',
      dev_only: false,
      default_value: 5242880,
      startup_value: null,
      effective_value: 10485760,
      source: 'override',
    };

    let currentPublicUrl: RuntimeEnvironmentSettingEntry = publicUrlOverridden;
    let currentAudit: RuntimeEnvironmentSettingEntry = auditOverridden;

    let resolveFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      resolveFirst = resolve;
    });
    let resolveSecond!: () => void;
    const secondGate = new Promise<void>((resolve) => {
      resolveSecond = resolve;
    });

    server.use(
      http.get(`${API_BASE}/system/settings`, () =>
        HttpResponse.json({ settings: [currentPublicUrl, currentAudit] }),
      ),
      http.delete(`${API_BASE}/system/settings/public_url`, async () => {
        await firstGate;
        currentPublicUrl = { ...publicUrlOverridden, effective_value: null, source: 'default' };
        return HttpResponse.json(currentPublicUrl);
      }),
      http.delete(`${API_BASE}/system/settings/audit_export_max_bytes`, async () => {
        await secondGate;
        currentAudit = { ...auditOverridden, effective_value: 5242880, source: 'default' };
        return HttpResponse.json(currentAudit);
      }),
    );

    renderPanel();

    const publicUrlRow = await screen.findByTestId('setting-row-public_url');
    const auditRow = screen.getByTestId('setting-row-audit_export_max_bytes');

    // Start resetting both rows concurrently.
    await user.click(within(publicUrlRow).getByRole('button', { name: 'Reset public_url' }));
    await user.click(
      within(auditRow).getByRole('button', { name: 'Reset audit_export_max_bytes' }),
    );

    await waitFor(() => {
      expect(
        within(publicUrlRow).getByRole('button', { name: 'Resetting public_url' }),
      ).toHaveAttribute('aria-busy', 'true');
      expect(
        within(auditRow).getByRole('button', { name: 'Resetting audit_export_max_bytes' }),
      ).toHaveAttribute('aria-busy', 'true');
    });

    // Edit buttons on resetting rows are disabled while their reset is in flight.
    expect(within(publicUrlRow).getByRole('button', { name: 'Edit public_url' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(
      within(auditRow).getByRole('button', { name: 'Edit audit_export_max_bytes' }),
    ).toHaveAttribute('aria-disabled', 'true');

    // Resolving row A must NOT clear row B's resetting spinner.
    resolveFirst();
    await waitFor(() => {
      expect(
        within(publicUrlRow).queryByRole('button', { name: /reset.*public_url/i }),
      ).not.toBeInTheDocument();
    });
    expect(
      within(auditRow).getByRole('button', { name: 'Resetting audit_export_max_bytes' }),
    ).toHaveAttribute('aria-busy', 'true');
    expect(
      within(auditRow).getByRole('button', { name: 'Edit audit_export_max_bytes' }),
    ).toHaveAttribute('aria-disabled', 'true');

    // Resolving row B finishes its reset cleanly.
    resolveSecond();
    await waitFor(() => {
      expect(
        within(auditRow).queryByRole('button', { name: /reset.*audit_export_max_bytes/i }),
      ).not.toBeInTheDocument();
    });
    expect(
      within(auditRow).getByRole('button', { name: 'Edit audit_export_max_bytes' }),
    ).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('formats and edits session_inactivity_timeout_secs and session_max_length_hours under Security & CORS', async () => {
    const user = userEvent.setup();
    renderPanel();

    const idleRow = await screen.findByTestId('setting-row-session_inactivity_timeout_secs');
    const maxLenRow = screen.getByTestId('setting-row-session_max_length_hours');

    // Default values: 0 -> Disabled, 12 -> 12h.
    expect(within(idleRow).getByText('Disabled')).toBeVisible();
    expect(within(maxLenRow).getByText('12h')).toBeVisible();

    // Filter to Security & CORS and verify both live session timeout settings are visible.
    const categorySelect = screen.getByRole('combobox', { name: /filter settings by category/i });
    await user.selectOptions(categorySelect, 'security');
    expect(screen.getByTestId('setting-row-session_inactivity_timeout_secs')).toBeVisible();
    expect(screen.getByTestId('setting-row-session_max_length_hours')).toBeVisible();
    expect(
      screen.queryByTestId('setting-row-probe_long_poll_timeout_secs'),
    ).not.toBeInTheDocument();

    // Edit session_inactivity_timeout_secs to 1800 -> inline hint shows 30m; saved value shows 1800s (30m).
    await user.click(
      within(idleRow).getByRole('button', { name: 'Edit session_inactivity_timeout_secs' }),
    );
    const idleInput = within(idleRow).getByLabelText('Edit session_inactivity_timeout_secs');
    await user.clear(idleInput);
    await user.type(idleInput, '1800');
    expect(within(idleRow).getByText('30m')).toBeVisible();

    await user.click(
      within(idleRow).getByRole('button', { name: 'Save session_inactivity_timeout_secs' }),
    );
    await waitFor(() => {
      expect(within(idleRow).getByText('1800s')).toBeVisible();
    });
    expect(within(idleRow).getByText('(30m)')).toBeVisible();

    // Resetting session_inactivity_timeout_secs returns to Disabled.
    await user.click(
      within(idleRow).getByRole('button', { name: 'Reset session_inactivity_timeout_secs' }),
    );
    await waitFor(() => {
      expect(within(idleRow).getByText('Disabled')).toBeVisible();
    });

    // Edit session_max_length_hours to 24 -> inline hint shows 1d; saved value shows 24h (1d).
    await user.click(
      within(maxLenRow).getByRole('button', { name: 'Edit session_max_length_hours' }),
    );
    const maxLenInput = within(maxLenRow).getByLabelText('Edit session_max_length_hours');
    await user.clear(maxLenInput);
    await user.type(maxLenInput, '24');
    expect(within(maxLenRow).getByText('1d')).toBeVisible();

    await user.click(
      within(maxLenRow).getByRole('button', { name: 'Save session_max_length_hours' }),
    );
    await waitFor(() => {
      expect(within(maxLenRow).getByText('24h')).toBeVisible();
    });
    expect(within(maxLenRow).getByText('(1d)')).toBeVisible();
  });

  it('skips GET /api/system/settings and shows platform-admin notice when rendered for a non-platform-admin', async () => {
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

    renderPanel('riley.operator');

    expect(
      await screen.findByRole('heading', { name: /platform administrator access required/i }),
    ).toBeVisible();
    expect(
      screen.queryByRole('table', { name: 'Runtime environment settings' }),
    ).not.toBeInTheDocument();
    expect(settingsSpy).not.toHaveBeenCalled();
  });

  it('skips /api/system/settings and renders a platform-admin gate notice for workspace admins', () => {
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
        username: 'alex.workspace-admin',
        is_platform_admin: false,
        permissions: ['catalog:read' as const, 'system:settings_manage' as const],
      },
    };
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={workspaceAdminSession}>
          <LiveAnnouncerProvider>
            <main id="main-content" tabIndex={-1}>
              <EnvironmentSettingsPanel />
            </main>
          </LiveAnnouncerProvider>
        </SessionProvider>
      </QueryClientProvider>,
    );

    expect(
      screen.getByRole('heading', { name: /platform administrator access required/i }),
    ).toBeVisible();
    expect(
      screen.queryByRole('table', { name: 'Runtime environment settings' }),
    ).not.toBeInTheDocument();
    expect(settingsRequested).toBe(false);
  });
});
