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
});
