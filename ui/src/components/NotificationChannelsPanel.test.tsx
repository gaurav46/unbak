import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { renderAppAs } from '../test/renderApp';

describe('SecurityAuditScreen — Alert Channels & Webhooks tab', () => {
  it('renders seeded channels and deliveries, creates a signed webhook, and sends a test notification', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'security');

    const alertsTab = await screen.findByRole('tab', { name: /alert channels & webhooks/i });
    await user.click(alertsTab);

    // Seeded channels & deliveries load
    const channelsRegion = await screen.findByRole('region', {
      name: /configured alert channels/i,
    });
    expect(await within(channelsRegion).findByText('Slack #data-platform-ops')).toBeInTheDocument();
    expect(within(channelsRegion).getByText('PagerDuty Security Webhook')).toBeInTheDocument();

    const deliveriesRegion = screen.getByRole('region', {
      name: /^recent notification deliveries$/i,
    });
    expect(await within(deliveriesRegion).findByText('502 Failed')).toBeInTheDocument();

    // Validation blocks plain http:// URL
    const formRegion = screen.getByRole('region', { name: /new alert channel/i });
    await user.click(within(formRegion).getByRole('button', { name: /generic https/i }));
    await user.type(within(formRegion).getByLabelText(/^name$/i), 'Ops SIEM Webhook');
    await user.type(
      within(formRegion).getByLabelText(/endpoint url/i),
      'http://siem.example.com/ingest',
    );
    await user.click(within(formRegion).getByRole('button', { name: /save channel/i }));
    expect(
      await within(formRegion).findByText(/endpoint url must start with https:\/\//i),
    ).toBeInTheDocument();

    // Fix URL to https:// and save
    const urlInput = within(formRegion).getByLabelText(/endpoint url/i);
    await user.clear(urlInput);
    await user.type(urlInput, 'https://siem.example.com/ingest');
    await user.click(within(formRegion).getByRole('button', { name: /save channel/i }));

    expect(
      await within(formRegion).findByText(/saved alert channel "ops siem webhook"/i),
    ).toBeInTheDocument();
    expect(await within(channelsRegion).findByText('Ops SIEM Webhook')).toBeInTheDocument();

    // Trigger Send test on the first channel and verify delivery feedback + Test pill
    const testButtons = within(channelsRegion).getAllByRole('button', { name: /send test/i });
    await user.click(testButtons[0]!);
    expect(
      await within(channelsRegion).findByText(/test notification delivered/i),
    ).toBeInTheDocument();
    expect(await within(deliveriesRegion).findByText('Test')).toBeInTheDocument();
  });

  it('defaults Operator directly to Alert Channels & Webhooks when they hold notifications:manage without audit:read', async () => {
    renderAppAs('riley.operator', 'security');

    const alertsTab = await screen.findByRole('tab', { name: /alert channels & webhooks/i });
    expect(alertsTab).toHaveAttribute('aria-selected', 'true');
    const channelsRegion = await screen.findByRole('region', {
      name: /configured alert channels/i,
    });
    expect(await within(channelsRegion).findByText('Slack #data-platform-ops')).toBeInTheDocument();
  });

  it('renders the Recent Deliveries table inside a keyboard-focusable ScrollableRegion landmark', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'security');

    const alertsTab = await screen.findByRole('tab', { name: /alert channels & webhooks/i });
    await user.click(alertsTab);

    const tableRegion = await screen.findByRole('region', {
      name: 'Recent notification deliveries table',
    });
    expect(tableRegion).toHaveAttribute('role', 'region');
    expect(tableRegion).toHaveAttribute('tabindex', '0');
    expect(tableRegion).toHaveClass('overflow-x-auto', 'focus-visible:outline-offset-[-2px]');
    expect(within(tableRegion).getByRole('table')).toBeInTheDocument();
  });

  it('configures environment scope filters, inspects delivery payload/response details, and replays a failed delivery', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'security');

    const alertsTab = await screen.findByRole('tab', { name: /alert channels & webhooks/i });
    await user.click(alertsTab);

    const channelsRegion = await screen.findByRole('region', {
      name: /configured alert channels/i,
    });
    expect(
      await within(channelsRegion).findByText('All pipelines & environments'),
    ).toBeInTheDocument();
    expect(within(channelsRegion).getByText('prod-analytics')).toBeInTheDocument();

    // Create a channel scoped to lower-env
    const formRegion = screen.getByRole('region', { name: /new alert channel/i });
    await user.type(within(formRegion).getByLabelText(/^name$/i), 'Staging Slack Alerts');
    await user.type(
      within(formRegion).getByLabelText(/endpoint url/i),
      'https://hooks.slack.com/services/T111/B222/STAGING',
    );
    await user.click(within(formRegion).getByLabelText(/lower \/ staging \(lower-env\)/i));
    await user.click(within(formRegion).getByRole('button', { name: /save channel/i }));

    expect(await within(channelsRegion).findByText('Staging Slack Alerts')).toBeInTheDocument();
    expect(within(channelsRegion).getByText('lower-env')).toBeInTheDocument();

    // Expand the failed 502 delivery row to inspect request payload preview & response snippet
    const deliveriesRegion = screen.getByRole('region', {
      name: /^recent notification deliveries$/i,
    });
    const failedBadge = await within(deliveriesRegion).findByText('502 Failed');
    const failedRow = failedBadge.closest('tr');
    expect(failedRow).not.toBeNull();
    await user.click(within(failedRow!).getByRole('button', { name: /^details$/i }));

    expect(
      await within(deliveriesRegion).findByText(/request payload preview/i),
    ).toBeInTheDocument();
    expect(within(deliveriesRegion).getByText(/receiver response snippet/i)).toBeInTheDocument();
    expect(
      within(deliveriesRegion).getByText(/upstream receiver unavailable/i),
    ).toBeInTheDocument();

    // Click Retry on the failed delivery and verify the new linked Replayed delivery succeeds
    await user.click(within(failedRow!).getByRole('button', { name: /^retry$/i }));
    expect(
      await within(deliveriesRegion).findByText(
        /replayed delivery to "pagerduty security webhook" \(http 200\)/i,
      ),
    ).toBeInTheDocument();
    expect(await within(deliveriesRegion).findByText('Replayed')).toBeInTheDocument();
  });

  it('guards unsaved alert channel edits across channel switches, Add channel, and tab switches, and resets kind and enabled after saving an edit', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'security');

    await user.click(await screen.findByRole('tab', { name: /alert channels & webhooks/i }));
    const channelsRegion = await screen.findByRole('region', {
      name: /configured alert channels/i,
    });
    await within(channelsRegion).findByText('PagerDuty Security Webhook');

    // Load PagerDuty Security Webhook (generic_webhook) for edit.
    const pagerDutyCard = within(channelsRegion)
      .getByText('PagerDuty Security Webhook')
      .closest('li');
    expect(pagerDutyCard).not.toBeNull();
    await user.click(within(pagerDutyCard!).getByRole('button', { name: /^edit$/i }));

    const editRegion = screen.getByRole('region', { name: /edit alert channel/i });
    expect(within(editRegion).getByRole('button', { name: /generic https/i })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    const nameInput = within(editRegion).getByLabelText(/^name$/i);
    await user.type(nameInput, ' Primary');
    const enabledCheckbox = within(editRegion).getByLabelText(/enable channel immediately/i);
    await user.click(enabledCheckbox);
    expect(enabledCheckbox).not.toBeChecked();

    // Clicking Edit on another channel while dirty opens UnsavedChangesDialog; Stay preserves edits.
    const slackCard = within(channelsRegion).getByText('Slack #data-platform-ops').closest('li');
    expect(slackCard).not.toBeNull();
    await user.click(within(slackCard!).getByRole('button', { name: /^edit$/i }));
    const switchDialog = await screen.findByRole('dialog', {
      name: /unsaved alert channel changes/i,
    });
    expect(switchDialog).toHaveTextContent(/pagerduty security webhook/i);
    await user.click(within(switchDialog).getByRole('button', { name: /^stay$/i }));
    expect(nameInput).toHaveValue('PagerDuty Security Webhook Primary');

    // Clicking Add channel while dirty also opens UnsavedChangesDialog.
    await user.click(within(channelsRegion).getByRole('button', { name: /add channel/i }));
    const addDialog = await screen.findByRole('dialog', {
      name: /unsaved alert channel changes/i,
    });
    await user.click(within(addDialog).getByRole('button', { name: /^stay$/i }));

    // Switching to Audit Log tab while dirty opens UnsavedChangesDialog; Stay keeps us on Alerts.
    await user.click(screen.getByRole('tab', { name: /audit log/i }));
    const tabDialog = await screen.findByRole('dialog', {
      name: /unsaved alert channel changes/i,
    });
    await user.click(within(tabDialog).getByRole('button', { name: /^stay$/i }));

    // Save the edited Generic HTTPS disabled channel -> resets kind to Slack webhook and enabled to true.
    await user.click(within(editRegion).getByRole('button', { name: /update channel/i }));
    const newRegion = await screen.findByRole('region', { name: /new alert channel/i });
    expect(
      await within(newRegion).findByText(
        /updated alert channel "pagerduty security webhook primary"/i,
      ),
    ).toBeInTheDocument();
    expect(within(newRegion).getByRole('button', { name: /slack webhook/i })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(within(newRegion).getByLabelText(/enable channel immediately/i)).toBeChecked();
  });
});
