import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { App } from '../App';
import { API_BASE } from '../api/client';
import { SECRET_PAGERDUTY_WEBHOOK } from '../mocks/data';
import { issueMockSession } from '../mocks/handlers';
import { server } from '../mocks/server';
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

  it('filters signing secret dropdown to webhook_signing, supports inline + New Secret, and preserves legacy secret IDs on edit', async () => {
    const user = userEvent.setup();
    const legacySecretId = '00000000-0000-4000-8014-000000000001'; // patient-token-key (tokenization)

    server.use(
      http.get(`${API_BASE}/notifications/channels`, () =>
        HttpResponse.json([
          {
            id: '00000000-0000-4000-8020-000000000099',
            name: 'Legacy Signed Webhook',
            kind: 'generic_webhook',
            url: 'https://legacy.example.com/hook',
            events: ['run_failed'],
            enabled: true,
            secret_id: legacySecretId,
            created_at: '2026-12-01T10:00:00Z',
            updated_at: '2026-12-01T10:00:00Z',
          },
        ]),
      ),
    );

    renderAppAs('casey.admin', 'security');
    await user.click(await screen.findByRole('tab', { name: /alert channels & webhooks/i }));

    const formRegion = await screen.findByRole('region', { name: /new alert channel/i });
    await user.click(within(formRegion).getByRole('button', { name: /generic https/i }));

    const secretSelect = within(formRegion).getByLabelText(/signing secret/i);
    await waitFor(() => {
      expect(
        within(secretSelect).getByRole('option', { name: /pagerduty-hmac-secret/i }),
      ).toBeInTheDocument();
    });
    expect(
      within(secretSelect).queryByRole('option', { name: /patient-token-key/i }),
    ).not.toBeInTheDocument();
    expect(
      within(secretSelect).queryByRole('option', { name: /s3-clinical-backups-cred/i }),
    ).not.toBeInTheDocument();

    // Clicking + New Secret opens CreateSecretDialog defaulting to webhook_signing and preselects the new secret.
    const newSecretBtn = within(formRegion).getByRole('button', { name: /\+ new secret/i });
    expect(newSecretBtn).toBeEnabled();
    await user.click(newSecretBtn);

    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByLabelText(/purpose/i)).toHaveValue('webhook_signing');
    await user.type(within(dialog).getByLabelText(/secret name/i), 'siem-inline-hmac');
    await user.type(within(dialog).getByLabelText(/secret value/i), 'whsec_inline_secret_value');
    await user.click(within(dialog).getByRole('button', { name: /save secret/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    await waitFor(() => {
      const selectedOption = within(secretSelect).getByRole<HTMLOptionElement>('option', {
        name: /siem-inline-hmac/i,
      });
      expect(secretSelect).toHaveValue(selectedOption.value);
    });

    // Editing a channel with a legacy non-webhook_signing secret preserves the legacy option.
    // Because creating a secret preselected it on the New Alert Channel form, confirm discarding the unsaved draft.
    const channelsRegion = screen.getByRole('region', { name: /configured alert channels/i });
    await user.click(within(channelsRegion).getByRole('button', { name: /^edit$/i }));
    const dirtyDialog = await screen.findByRole('dialog', {
      name: /unsaved alert channel/i,
    });
    await user.click(within(dirtyDialog).getByRole('button', { name: /discard/i }));
    const editForm = await screen.findByRole('region', { name: /edit alert channel/i });
    const editSecretSelect = within(editForm).getByLabelText(/signing secret/i);
    expect(editSecretSelect).toHaveValue(legacySecretId);
    expect(
      within(editSecretSelect).getByRole('option', { name: /patient-token-key \(tokenization\)/i }),
    ).toBeInTheDocument();
  });

  it('disables inline + New Secret when user has keys:read but lacks keys:manage', async () => {
    const user = userEvent.setup();
    const baseSession = issueMockSession('casey.admin');
    const limitedSession = {
      ...baseSession,
      user: {
        ...baseSession.user,
        permissions: baseSession.user.permissions.filter((p) => p !== 'keys:manage'),
      },
    };

    render(<App initialScreen="security" initialSession={limitedSession} />);
    await user.click(await screen.findByRole('tab', { name: /alert channels & webhooks/i }));

    const formRegion = await screen.findByRole('region', { name: /new alert channel/i });
    await user.click(within(formRegion).getByRole('button', { name: /generic https/i }));

    const newSecretBtn = within(formRegion).getByRole('button', { name: /\+ new secret/i });
    expect(newSecretBtn).toBeDisabled();
  });

  it('defaults Operator directly to Alert Channels & Webhooks and lets them attach and clear a signing secret UUID without keys:read', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'security');

    const alertsTab = await screen.findByRole('tab', { name: /alert channels & webhooks/i });
    expect(alertsTab).toHaveAttribute('aria-selected', 'true');
    const channelsRegion = await screen.findByRole('region', {
      name: /configured alert channels/i,
    });
    expect(await within(channelsRegion).findByText('Slack #data-platform-ops')).toBeInTheDocument();

    // Operator sees Signing secret ID (optional UUID) text input instead of a select dropdown.
    const formRegion = screen.getByRole('region', { name: /new alert channel/i });
    await user.click(within(formRegion).getByRole('button', { name: /generic https/i }));
    expect(
      within(formRegion).queryByRole('button', { name: /\+ new secret/i }),
    ).not.toBeInTheDocument();

    const secretUuidInput = within(formRegion).getByLabelText(
      /signing secret id \(optional uuid\)/i,
    );
    expect(secretUuidInput.tagName).toBe('INPUT');

    await user.type(within(formRegion).getByLabelText(/^name$/i), 'SIEM Incident Webhook');
    await user.type(
      within(formRegion).getByLabelText(/endpoint url/i),
      'https://hooks.example.com/unbak-alerts',
    );
    await user.type(secretUuidInput, SECRET_PAGERDUTY_WEBHOOK);
    await user.click(within(formRegion).getByRole('button', { name: /save channel/i }));

    expect(
      await within(formRegion).findByText(/saved alert channel "siem incident webhook"/i),
    ).toBeInTheDocument();

    // Newly created channel displays HMAC-SHA256 signed badge.
    const siemHeading = await within(channelsRegion).findByText('SIEM Incident Webhook');
    const siemCard = siemHeading.closest('li')!;
    expect(within(siemCard).getByText(/hmac-sha256 signed/i)).toBeInTheDocument();

    // Operator can edit the channel and clear the signing secret UUID via the inline Clear button.
    await user.click(within(siemCard).getByRole('button', { name: /^edit$/i }));
    const editForm = screen.getByRole('region', { name: /edit alert channel/i });
    const editSecretInput = within(editForm).getByLabelText(/signing secret id \(optional uuid\)/i);
    expect(editSecretInput).toHaveValue(SECRET_PAGERDUTY_WEBHOOK);

    await user.click(within(editForm).getByRole('button', { name: /clear signing secret id/i }));
    expect(editSecretInput).toHaveValue('');
    await user.click(within(editForm).getByRole('button', { name: /update channel/i }));

    const newFormAfterUpdate = await screen.findByRole('region', { name: /new alert channel/i });
    expect(
      await within(newFormAfterUpdate).findByText(/updated alert channel "siem incident webhook"/i),
    ).toBeInTheDocument();
    await waitFor(() => {
      const updatedCard = within(channelsRegion).getByText('SIEM Incident Webhook').closest('li')!;
      expect(within(updatedCard).queryByText(/hmac-sha256 signed/i)).not.toBeInTheDocument();
    });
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
