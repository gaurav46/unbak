import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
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
    await user.click(within(publicUrlRow).getByRole('button', { name: /^edit$/i }));
    const urlInput = within(publicUrlRow).getByLabelText('Edit public_url');
    await user.clear(urlInput);
    await user.type(urlInput, 'https://console.example.com/nested');
    await user.click(within(publicUrlRow).getByRole('button', { name: /^save$/i }));

    expect(await within(publicUrlRow).findByRole('alert')).toHaveTextContent(/without a path/i);

    // Fix to a valid origin and save -> source changes to Override and Reset appears.
    await user.clear(urlInput);
    await user.type(urlInput, 'https://console.internal.example');
    await user.click(within(publicUrlRow).getByRole('button', { name: /^save$/i }));

    await waitFor(() => {
      expect(within(publicUrlRow).getByText('https://console.internal.example')).toBeVisible();
      expect(within(publicUrlRow).getByText('Override')).toBeVisible();
    });

    // Overrides-only toggle filters down to only overridden settings.
    const overridesSwitch = screen.getByRole('switch', { name: /overrides only/i });
    await user.click(overridesSwitch);
    expect(screen.getByTestId('setting-row-public_url')).toBeVisible();
    expect(screen.queryByTestId('setting-row-bind')).not.toBeInTheDocument();

    // Clearing public_url in inline edit and clicking Save calls DELETE and restores Default.
    await user.click(within(publicUrlRow).getByRole('button', { name: /^edit$/i }));
    const clearUrlInput = within(publicUrlRow).getByLabelText('Edit public_url');
    await user.clear(clearUrlInput);
    await user.click(within(publicUrlRow).getByRole('button', { name: /^save$/i }));
    await waitFor(() => {
      expect(
        screen.getByText(/no runtime setting overrides match your current filters/i),
      ).toBeVisible();
    });

    // Turn off overrides-only, set override again, and verify explicit Reset button works.
    await user.click(overridesSwitch);
    const publicUrlRowAgain = await screen.findByTestId('setting-row-public_url');
    await user.click(within(publicUrlRowAgain).getByRole('button', { name: /^edit$/i }));
    const reEditInput = within(publicUrlRowAgain).getByLabelText('Edit public_url');
    await user.type(reEditInput, 'https://console2.internal.example');
    await user.click(within(publicUrlRowAgain).getByRole('button', { name: /^save$/i }));
    await waitFor(() => {
      expect(within(publicUrlRowAgain).getByText('Override')).toBeVisible();
    });
    await user.click(within(publicUrlRowAgain).getByRole('button', { name: /^reset$/i }));
    await waitFor(() => {
      expect(within(publicUrlRowAgain).getByText('Default')).toBeVisible();
    });

    // Verify search + category filtering.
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

    await user.click(within(loopbackRow).getByRole('button', { name: /^edit$/i }));
    const boolSelect = within(loopbackRow).getByLabelText('Edit probe_allow_loopback');
    await user.selectOptions(boolSelect, 'true');
    await user.click(within(loopbackRow).getByRole('button', { name: /^save$/i }));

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
    await user.click(within(loopbackRow).getByRole('button', { name: /^save$/i }));
    const dialogAgain = await screen.findByRole('dialog', {
      name: /enable loopback probe targets/i,
    });
    await user.click(within(dialogAgain).getByRole('button', { name: /enable loopback probes/i }));

    await waitFor(() => {
      expect(within(loopbackRow).getByText('true')).toBeVisible();
      expect(within(loopbackRow).getByText('Override')).toBeVisible();
    });
  });

  it('shows restricted permission notice and hides server settings for non-admin users', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'system');

    await user.click(await screen.findByTestId('system-tab-settings'));
    expect(await screen.findByText(/system settings access required/i)).toBeVisible();
    expect(screen.getByText('system:settings_manage')).toBeVisible();

    expect(screen.queryByTestId('setting-row-public_url')).not.toBeInTheDocument();
    expect(screen.queryByTestId('setting-row-bind')).not.toBeInTheDocument();
    expect(screen.queryByTestId('setting-row-allowed_backup_dir')).not.toBeInTheDocument();
  });
});
