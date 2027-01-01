import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import {
  createElement,
  memo,
  Profiler,
  type ComponentType,
  type ProfilerOnRenderCallback,
} from 'react';
import { describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { API_BASE, buildApiUrl } from '../api/client';
import { truncateExternalRef } from '../lib/secretMetadata';
import { emitSimulatedRemotePacket } from '../lib/realtime/mockRealtimeBus';
import { SECRET_PAGERDUTY_WEBHOOK } from '../mocks/data';
import { issueMockSession } from '../mocks/handlers';
import { server } from '../mocks/server';
import { renderAppAs } from '../test/renderApp';
import type * as ChannelEditorFormModule from './ChannelEditorForm';
import type * as ConfiguredChannelsListModule from './ConfiguredChannelsList';
import type * as DeliveryHistoryRowModule from './DeliveryHistoryRow';
import type * as NotificationChannelHelpersModule from './notificationChannelHelpers';
import type * as RecentDeliveriesSectionModule from './RecentDeliveriesSection';
import type * as WorkspaceSmtpSectionModule from './WorkspaceSmtpSection';

const profilerCounts = vi.hoisted(() => ({
  smtp: 0,
  channels: 0,
  editor: 0,
  deliveries: 0,
  deliveryRow: 0,
  formatPayloadPreview: 0,
}));

const instrumentForProfiler = vi.hoisted(
  () =>
    function instrumentComponent<P extends object>(
      component: ComponentType<P>,
      profilerId: string,
      onRender: ProfilerOnRenderCallback,
    ): ComponentType<P> {
      const maybeMemo = component as unknown as {
        $$typeof?: symbol;
        type?: ComponentType<P>;
        compare?: ((prev: P, next: P) => boolean) | null;
      };
      if (maybeMemo.$$typeof === Symbol.for('react.memo') && maybeMemo.type) {
        const Inner = maybeMemo.type;
        const ProfiledInner = (props: P) =>
          createElement(Profiler, { id: profilerId, onRender }, createElement(Inner, props));
        return memo(ProfiledInner, maybeMemo.compare ?? undefined) as ComponentType<P>;
      }
      return (props: P) =>
        createElement(Profiler, { id: profilerId, onRender }, createElement(component, props));
    },
);

vi.mock('./WorkspaceSmtpSection', async (importOriginal) => {
  const actual = await importOriginal<typeof WorkspaceSmtpSectionModule>();
  return {
    ...actual,
    WorkspaceSmtpSection: instrumentForProfiler(
      actual.WorkspaceSmtpSection,
      'workspace-smtp-section',
      () => {
        profilerCounts.smtp += 1;
      },
    ),
  };
});

vi.mock('./ConfiguredChannelsList', async (importOriginal) => {
  const actual = await importOriginal<typeof ConfiguredChannelsListModule>();
  return {
    ...actual,
    ConfiguredChannelsList: instrumentForProfiler(
      actual.ConfiguredChannelsList,
      'configured-channels-list',
      () => {
        profilerCounts.channels += 1;
      },
    ),
  };
});

vi.mock('./ChannelEditorForm', async (importOriginal) => {
  const actual = await importOriginal<typeof ChannelEditorFormModule>();
  return {
    ...actual,
    ChannelEditorForm: instrumentForProfiler(
      actual.ChannelEditorForm,
      'channel-editor-form',
      () => {
        profilerCounts.editor += 1;
      },
    ),
  };
});

vi.mock('./RecentDeliveriesSection', async (importOriginal) => {
  const actual = await importOriginal<typeof RecentDeliveriesSectionModule>();
  return {
    ...actual,
    RecentDeliveriesSection: instrumentForProfiler(
      actual.RecentDeliveriesSection,
      'recent-deliveries-section',
      () => {
        profilerCounts.deliveries += 1;
      },
    ),
  };
});

vi.mock('./DeliveryHistoryRow', async (importOriginal) => {
  const actual = await importOriginal<typeof DeliveryHistoryRowModule>();
  return {
    ...actual,
    DeliveryHistoryRow: instrumentForProfiler(
      actual.DeliveryHistoryRow,
      'delivery-history-row',
      () => {
        profilerCounts.deliveryRow += 1;
      },
    ),
  };
});

vi.mock('./notificationChannelHelpers', async (importOriginal) => {
  const actual = await importOriginal<typeof NotificationChannelHelpersModule>();
  return {
    ...actual,
    formatPayloadPreview: (preview: string | null | undefined) => {
      profilerCounts.formatPayloadPreview += 1;
      return actual.formatPayloadPreview(preview);
    },
  };
});

describe('AlertsScreen — Alert Channels & Webhooks', () => {
  it('renders seeded channels and deliveries, creates a signed webhook, and sends a test notification', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'alerts');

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

    renderAppAs('casey.admin', 'alerts');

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
    const purposeSelect = within(dialog).getByLabelText(/purpose/i);
    expect(purposeSelect).toHaveValue('webhook_signing');
    expect(within(purposeSelect).getAllByRole('option')).toHaveLength(1);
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
    const channelsRegion = screen.getByRole('region', { name: /configured alert channels/i });
    await user.click(
      within(channelsRegion).getByRole('button', { name: /^edit legacy signed webhook$/i }),
    );
    await user.click(await screen.findByRole('button', { name: /discard changes/i }));
    const editForm = screen.getByRole('region', { name: /edit alert channel/i });
    const editSecretSelect = within(editForm).getByLabelText(/signing secret/i);
    expect(editSecretSelect).toHaveValue(legacySecretId);
    expect(
      within(editSecretSelect).getByRole('option', {
        name: /patient-token-key \(tokenization key\)/i,
      }),
    ).toBeInTheDocument();
  });

  it('locks webhook signing secret controls and signed URL when user has keys:read but lacks keys:manage', async () => {
    const user = userEvent.setup();
    const baseSession = issueMockSession('casey.admin');
    const limitedSession = {
      ...baseSession,
      user: {
        ...baseSession.user,
        permissions: baseSession.user.permissions.filter((p) => p !== 'keys:manage'),
      },
    };

    render(<App initialScreen="alerts" initialSession={limitedSession} />);

    const formRegion = await screen.findByRole('region', { name: /new alert channel/i });
    await user.click(within(formRegion).getByRole('button', { name: /generic https/i }));

    const newSecretBtn = within(formRegion).getByRole('button', { name: /\+ new secret/i });
    expect(newSecretBtn).not.toHaveAttribute('disabled');
    expect(newSecretBtn).toHaveAttribute('aria-disabled', 'true');
    expect(newSecretBtn).toHaveAccessibleDescription(
      'Creating secrets requires keys:manage (Admin role)',
    );
    expect(within(formRegion).getByLabelText(/signing secret/i)).toBeDisabled();
    expect(
      within(formRegion).getByText(/attaching or changing a signing secret requires/i),
    ).toHaveTextContent(/keys:manage.*admin role/i);

    // When keys lookup fails while editing a signed webhook, fallback TextInput is also locked.
    server.use(
      http.get(`${API_BASE}/keys`, () =>
        HttpResponse.json(
          { error: { code: 'internal_error', message: 'Key catalog temporarily unavailable' } },
          { status: 500 },
        ),
      ),
    );
    const channelsRegion = screen.getByRole('region', { name: /configured alert channels/i });
    const pagerDutyCard = (
      await within(channelsRegion).findByText('PagerDuty Security Webhook')
    ).closest('li')!;
    await user.click(
      within(pagerDutyCard).getByRole('button', { name: /^edit pagerduty security webhook$/i }),
    );
    await user.click(await screen.findByRole('button', { name: /discard changes/i }));

    const editForm = screen.getByRole('region', { name: /edit alert channel/i });
    expect(within(editForm).getByRole('button', { name: /slack webhook/i })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(within(editForm).getByRole('button', { name: /generic https/i })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(within(editForm).getByRole('button', { name: /^email$/i })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(within(editForm).getByText(/target type requires/i)).toHaveTextContent(
      /keys:manage.*admin role/i,
    );
    expect(within(editForm).getByLabelText(/endpoint url/i)).toBeDisabled();
    expect(within(editForm).getByText(/endpoint url requires/i)).toHaveTextContent(
      /keys:manage.*admin role/i,
    );
    expect(within(editForm).getByLabelText(/signing secret/i)).toBeDisabled();
  });

  it('defaults Operator directly to Alert Channels & Webhooks and locks webhook secret and signed URL fields', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'alerts');
    const channelsRegion = await screen.findByRole('region', {
      name: /configured alert channels/i,
    });
    expect(await within(channelsRegion).findByText('Slack #data-platform-ops')).toBeInTheDocument();

    // Operator sees a locked Signing secret ID input instead of a select dropdown on a new webhook,
    // while Endpoint URL remains editable for creating an unsigned webhook.
    const formRegion = screen.getByRole('region', { name: /new alert channel/i });
    await user.click(within(formRegion).getByRole('button', { name: /generic https/i }));
    expect(
      within(formRegion).queryByRole('button', { name: /\+ new secret/i }),
    ).not.toBeInTheDocument();

    const newUrlInput = within(formRegion).getByLabelText(/endpoint url/i);
    expect(newUrlInput).toBeEnabled();
    const secretUuidInput = within(formRegion).getByLabelText(
      /signing secret id \(optional uuid\)/i,
    );
    expect(secretUuidInput.tagName).toBe('INPUT');
    expect(secretUuidInput).toBeDisabled();
    expect(
      within(formRegion).getByText(/attaching or changing a signing secret requires/i),
    ).toHaveTextContent(/keys:manage.*admin role/i);

    // Operator can create an unsigned Generic HTTPS webhook and later edit its Endpoint URL freely.
    await user.type(within(formRegion).getByLabelText(/^name$/i), 'Unsigned Ops Webhook');
    await user.type(newUrlInput, 'https://hooks.example.com/unsigned-ops');
    await user.click(within(formRegion).getByRole('button', { name: /save channel/i }));
    expect(
      await within(formRegion).findByText(/saved alert channel "unsigned ops webhook"/i),
    ).toBeInTheDocument();

    const unsignedCard = (await within(channelsRegion).findByText('Unsigned Ops Webhook')).closest(
      'li',
    )!;
    await user.click(
      within(unsignedCard).getByRole('button', { name: /^edit unsigned ops webhook$/i }),
    );
    const unsignedEditForm = screen.getByRole('region', { name: /edit alert channel/i });
    expect(within(unsignedEditForm).getByRole('button', { name: /slack webhook/i })).toBeEnabled();
    expect(within(unsignedEditForm).getByRole('button', { name: /generic https/i })).toBeEnabled();
    expect(within(unsignedEditForm).getByRole('button', { name: /^email$/i })).toBeEnabled();
    expect(within(unsignedEditForm).getByLabelText(/endpoint url/i)).toBeEnabled();
    expect(
      within(unsignedEditForm).getByLabelText(/signing secret id \(optional uuid\)/i),
    ).toBeDisabled();

    // Editing a signed webhook locks Target type, Endpoint URL, and Signing secret ID (without Clear button).
    const pagerDutyCard = within(channelsRegion)
      .getByText('PagerDuty Security Webhook')
      .closest('li')!;
    await user.click(
      within(pagerDutyCard).getByRole('button', { name: /^edit pagerduty security webhook$/i }),
    );
    const signedEditForm = screen.getByRole('region', { name: /edit alert channel/i });
    const slackTypeBtn = within(signedEditForm).getByRole('button', { name: /slack webhook/i });
    const genericTypeBtn = within(signedEditForm).getByRole('button', { name: /generic https/i });
    const emailTypeBtn = within(signedEditForm).getByRole('button', { name: /^email$/i });
    expect(slackTypeBtn).toHaveAttribute('aria-disabled', 'true');
    expect(genericTypeBtn).toHaveAttribute('aria-disabled', 'true');
    expect(emailTypeBtn).toHaveAttribute('aria-disabled', 'true');
    expect(within(signedEditForm).getByText(/target type requires/i)).toHaveTextContent(
      /keys:manage.*admin role/i,
    );
    expect(within(signedEditForm).getByLabelText(/endpoint url/i)).toBeDisabled();
    expect(within(signedEditForm).getByText(/endpoint url requires/i)).toHaveTextContent(
      /keys:manage.*admin role/i,
    );
    const editSecretInput = within(signedEditForm).getByLabelText(
      /signing secret id \(optional uuid\)/i,
    );
    expect(editSecretInput).toHaveValue(SECRET_PAGERDUTY_WEBHOOK);
    expect(editSecretInput).toBeDisabled();
    expect(
      within(signedEditForm).queryByRole('button', { name: /clear signing secret id/i }),
    ).not.toBeInTheDocument();

    // Operator can still update non-locked fields (like Name) on the signed webhook.
    const nameInput = within(signedEditForm).getByLabelText(/^name$/i);
    await user.clear(nameInput);
    await user.type(nameInput, 'PagerDuty SecOps Webhook');
    await user.click(within(signedEditForm).getByRole('button', { name: /update channel/i }));
    expect(
      await within(signedEditForm).findByText(/updated alert channel "pagerduty secops webhook"/i),
    ).toBeInTheDocument();
  });

  it('syncs open edit form enabled state with row toggle on success and preserves it on failure', async () => {
    const user = userEvent.setup();
    let failNextToggle = false;
    const patchPayloads: Record<string, unknown>[] = [];

    server.use(
      http.patch(`${API_BASE}/notifications/channels/:id`, async ({ request, params }) => {
        const body = (await request.json()) as Record<string, unknown>;
        patchPayloads.push(body);
        if (failNextToggle) {
          failNextToggle = false;
          return HttpResponse.json(
            { error: { code: 'internal_error', message: 'Temporary toggle failure' } },
            { status: 500 },
          );
        }
        return HttpResponse.json({
          id: String(params.id),
          name: (body.name as string | undefined) ?? 'PagerDuty Security Webhook',
          kind: (body.kind as string | undefined) ?? 'generic_webhook',
          url: (body.url as string | undefined) ?? 'https://hooks.example.com/unbak-alerts',
          recipients: [],
          events: (body.events as string[] | undefined) ?? ['run_failed'],
          pipeline_ids: [],
          environments: [],
          enabled: (body.enabled as boolean | undefined) ?? false,
          secret_id: SECRET_PAGERDUTY_WEBHOOK,
          created_at: '2026-12-01T10:00:00Z',
          updated_at: '2026-12-25T10:00:00Z',
        });
      }),
    );

    renderAppAs('riley.operator', 'alerts');
    const channelsRegion = await screen.findByRole('region', {
      name: /configured alert channels/i,
    });
    const pagerDutyCard = (
      await within(channelsRegion).findByText('PagerDuty Security Webhook')
    ).closest('li')!;

    await user.click(
      within(pagerDutyCard).getByRole('button', { name: /^edit pagerduty security webhook$/i }),
    );
    const editForm = screen.getByRole('region', { name: /edit alert channel/i });
    const enabledCheckbox = within(editForm).getByLabelText(/enable channel immediately/i);
    expect(enabledCheckbox).toBeChecked();

    // If the row toggle fails on the server, open edit form checkbox stays unchanged.
    failNextToggle = true;
    const rowToggle = within(pagerDutyCard).getByRole('switch', {
      name: /enable pagerduty security webhook/i,
    });
    await user.click(rowToggle);
    expect(
      await within(channelsRegion).findByText(/temporary toggle failure/i),
    ).toBeInTheDocument();
    expect(enabledCheckbox).toBeChecked();

    // When the row toggle succeeds, open edit form checkbox syncs to unchecked.
    await user.click(rowToggle);
    await waitFor(() => {
      expect(enabledCheckbox).not.toBeChecked();
    });

    // Saving the open edit form submits enabled: false (preserving the live toggle state).
    await user.click(within(editForm).getByRole('button', { name: /update channel/i }));
    await waitFor(() => {
      expect(patchPayloads).toHaveLength(3);
    });
    expect(patchPayloads[2]).toMatchObject({ enabled: false });
  });

  it('renders the Recent Deliveries table inside a keyboard-focusable ScrollableRegion landmark', async () => {
    renderAppAs('casey.admin', 'alerts');

    const tableRegion = await screen.findByRole('region', {
      name: 'Recent notification deliveries table',
    });
    expect(tableRegion).toHaveAttribute('role', 'region');
    expect(tableRegion).toHaveAttribute('tabindex', '0');
    expect(tableRegion).toHaveClass('overflow-x-auto', 'focus-visible:outline-offset-[-2px]');
    expect(
      within(tableRegion).getByRole('table', { name: 'Recent notification deliveries' }),
    ).toBeInTheDocument();
  });

  it('configures environment scope filters, inspects delivery payload/response details, and replays a failed delivery', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'alerts');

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
    await user.click(within(failedRow!).getByRole('button', { name: /^details for delivery /i }));

    expect(
      await within(deliveriesRegion).findByText(/request payload preview/i),
    ).toBeInTheDocument();
    expect(within(deliveriesRegion).getByText(/receiver response snippet/i)).toBeInTheDocument();
    expect(
      within(deliveriesRegion).getByText(/upstream receiver unavailable/i),
    ).toBeInTheDocument();

    // Click Retry on the failed delivery and verify the new linked Replayed delivery succeeds
    await user.click(within(failedRow!).getByRole('button', { name: /^retry delivery /i }));
    expect(
      await within(deliveriesRegion).findByText(
        /replayed delivery to "pagerduty security webhook" \(http 200\)/i,
      ),
    ).toBeInTheDocument();
    expect(await within(deliveriesRegion).findByText('Replayed')).toBeInTheDocument();
  });

  it('guards unsaved alert channel edits across channel switches, Add channel, and tab switches, and resets kind and enabled after saving an edit', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'alerts');
    const channelsRegion = await screen.findByRole('region', {
      name: /configured alert channels/i,
    });
    await within(channelsRegion).findByText('PagerDuty Security Webhook');

    // Load PagerDuty Security Webhook (generic_webhook) for edit.
    const pagerDutyCard = within(channelsRegion)
      .getByText('PagerDuty Security Webhook')
      .closest('li');
    expect(pagerDutyCard).not.toBeNull();
    await user.click(
      within(pagerDutyCard!).getByRole('button', { name: /^edit pagerduty security webhook$/i }),
    );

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
    await user.click(
      within(slackCard!).getByRole('button', { name: /^edit slack #data-platform-ops$/i }),
    );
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
    await user.click(
      within(screen.getByRole('navigation', { name: 'Primary navigation' })).getByRole('link', {
        name: /audit log/i,
      }),
    );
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

  it('uses human-readable event pills, resets deleted channel filter, and locks sibling row actions with Escape focus restore during InlineConfirmAction', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'alerts');
    const channelsRegion = await screen.findByRole('region', {
      name: /configured alert channels/i,
    });
    const deliveriesRegion = screen.getByRole('region', {
      name: /^recent notification deliveries$/i,
    });
    expect(await within(channelsRegion).findByText('Slack #data-platform-ops')).toBeInTheDocument();

    // Recent Deliveries table uses human-readable event pills instead of raw snake_case
    const tableRegion = within(deliveriesRegion).getByRole('region', {
      name: 'Recent notification deliveries table',
    });
    expect(tableRegion).toHaveAttribute('tabindex', '0');
    expect(within(tableRegion).getByText('Run failed')).toBeInTheDocument();
    expect(within(tableRegion).queryByText('run_failed')).not.toBeInTheDocument();

    // Create a brand-new channel that has zero deliveries
    const formRegion = screen.getByRole('region', { name: /new alert channel/i });
    await user.type(within(formRegion).getByLabelText(/^name$/i), 'Zero Deliveries Hook');
    await user.type(
      within(formRegion).getByLabelText(/endpoint url/i),
      'https://hooks.slack.com/services/T111/B222/ZERO',
    );
    await user.click(within(formRegion).getByRole('button', { name: /save channel/i }));
    expect(await within(channelsRegion).findByText('Zero Deliveries Hook')).toBeInTheDocument();

    // Filter Recent Deliveries to the zero-delivery channel -> filtered EmptyState + Clear filter
    const filterSelect = within(deliveriesRegion).getByLabelText(/filter deliveries by channel/i);
    const zeroOption = within(filterSelect).getByRole('option', { name: 'Zero Deliveries Hook' });
    await user.selectOptions(filterSelect, (zeroOption as HTMLOptionElement).value);

    expect(
      await within(deliveriesRegion).findByText(/no deliveries match this channel filter/i),
    ).toBeInTheDocument();
    const clearFilterBtn = within(deliveriesRegion).getByRole('button', { name: /clear filter/i });
    await user.click(clearFilterBtn);
    expect((filterSelect as HTMLSelectElement).value).toBe('');
    expect(await within(deliveriesRegion).findByText('502 Failed')).toBeInTheDocument();

    // Re-filter to Zero Deliveries Hook, then delete it -> filter resets to All channels and shows deliveries
    await user.selectOptions(filterSelect, (zeroOption as HTMLOptionElement).value);
    expect(
      await within(deliveriesRegion).findByText(/no deliveries match this channel filter/i),
    ).toBeInTheDocument();

    const zeroCard = within(channelsRegion).getByText('Zero Deliveries Hook').closest('li');
    expect(zeroCard).not.toBeNull();
    await user.click(within(zeroCard!).getByRole('button', { name: /^delete$/i }));

    // Sibling row actions are disabled while confirming delete
    expect(within(zeroCard!).getByRole('switch')).toBeDisabled();
    expect(
      within(zeroCard!).getByRole('button', { name: /^send test for zero deliveries hook$/i }),
    ).toBeDisabled();
    expect(
      within(zeroCard!).getByRole('button', { name: /^edit zero deliveries hook$/i }),
    ).toBeDisabled();

    // Escape cancels confirmation and restores focus to Delete button + unlocks siblings
    await user.keyboard('{Escape}');
    expect(within(zeroCard!).getByRole('button', { name: /^delete$/i })).toHaveFocus();
    expect(within(zeroCard!).getByRole('switch')).not.toBeDisabled();
    expect(
      within(zeroCard!).getByRole('button', { name: /^send test for zero deliveries hook$/i }),
    ).not.toBeDisabled();
    expect(
      within(zeroCard!).getByRole('button', { name: /^edit zero deliveries hook$/i }),
    ).not.toBeDisabled();

    // Re-open delete confirmation and confirm -> focus moves to Configured Channels heading and filter clears
    await user.click(within(zeroCard!).getByRole('button', { name: /^delete$/i }));
    await user.click(within(zeroCard!).getByRole('button', { name: /confirm delete/i }));

    await waitFor(() => {
      expect(within(channelsRegion).queryByText('Zero Deliveries Hook')).not.toBeInTheDocument();
    });
    expect((filterSelect as HTMLSelectElement).value).toBe('');
    expect(await within(deliveriesRegion).findByText('502 Failed')).toBeInTheDocument();
    expect(
      within(channelsRegion).getByRole('heading', { name: /configured channels/i }),
    ).toHaveFocus();
  });

  it('surfaces signing secret load errors with Retry instead of unsigned fallback', async () => {
    const user = userEvent.setup();
    let failKeys = true;
    server.use(
      http.get(buildApiUrl('/keys'), () => {
        if (failKeys) {
          return HttpResponse.json(
            { error: { code: 'internal', message: 'Key vault temporarily unavailable' } },
            { status: 503 },
          );
        }
        return HttpResponse.json([
          {
            id: '00000000-0000-4000-8000-000000000777',
            name: 'webhook-hmac-key',
            purpose: 'webhook_signing',
            kek_id: 'kek-v1',
            algorithm: 'AES-256-GCM',
            version: 1,
            created_at: '2026-12-01T00:00:00Z',
            rotated_at: null,
          },
        ]);
      }),
    );

    renderAppAs('casey.admin', 'alerts');

    const formRegion = await screen.findByRole('region', { name: /new alert channel/i });
    await user.click(within(formRegion).getByRole('button', { name: /generic https/i }));

    // Error banner with Retry appears alongside a disabled labeled select instead of None (unsigned) dropdown
    expect(
      await within(formRegion).findByText(/could not load signing secrets/i),
    ).toBeInTheDocument();
    const disabledSecretSelect = within(formRegion).getByLabelText(/signing secret/i);
    expect(disabledSecretSelect).toBeDisabled();
    expect(
      within(disabledSecretSelect).queryByRole('option', { name: /none \(unsigned\)/i }),
    ).not.toBeInTheDocument();

    // Retry recovers and renders the dropdown with the loaded webhook_signing key
    failKeys = false;
    await user.click(within(formRegion).getByRole('button', { name: /^retry$/i }));
    const secretSelect = await within(formRegion).findByLabelText(
      /signing secret \(hmac-sha256\)/i,
    );
    expect(
      await within(secretSelect).findByRole('option', {
        name: /webhook-hmac-key \(v1\)/i,
      }),
    ).toBeInTheDocument();
    expect(secretSelect).toBeEnabled();
  });

  it('refreshes Configured Channels and Recent Deliveries automatically on remote realtime events', async () => {
    renderAppAs('casey.admin', 'alerts');

    const channelsRegion = await screen.findByRole('region', {
      name: /configured alert channels/i,
    });
    const deliveriesRegion = screen.getByRole('region', {
      name: /^recent notification deliveries$/i,
    });
    expect(await within(channelsRegion).findByText('Slack #data-platform-ops')).toBeInTheDocument();

    let remoteChannelAdded = false;
    let remoteDeliveryAdded = false;
    server.use(
      http.get(buildApiUrl('/notifications/channels'), () => {
        const list = [
          {
            id: '00000000-0000-4000-8000-000000000091',
            name: 'Slack #data-platform-ops',
            kind: 'slack_webhook',
            url: 'https://hooks.slack.com/services/T00000000/B00000000/XXXXXX',
            events: ['run_failed'],
            pipeline_ids: [],
            environments: [],
            enabled: true,
            secret_id: null,
            created_at: '2026-12-01T10:00:00Z',
            updated_at: '2026-12-01T10:00:00Z',
          },
        ];
        if (remoteChannelAdded) {
          list.push({
            id: '00000000-0000-4000-8000-000000000099',
            name: 'Remote Tab Webhook',
            kind: 'generic_webhook',
            url: 'https://remote.example.com/hook',
            events: ['run_failed'],
            pipeline_ids: [],
            environments: [],
            enabled: true,
            secret_id: null,
            created_at: '2026-12-08T10:00:00Z',
            updated_at: '2026-12-08T10:00:00Z',
          });
        }
        return HttpResponse.json(list);
      }),
      http.get(buildApiUrl('/notifications/deliveries'), () => {
        const list = [];
        if (remoteDeliveryAdded) {
          list.push({
            id: '00000000-0000-4000-8000-000000000888',
            channel_id: '00000000-0000-4000-8000-000000000099',
            channel_name: 'Remote Tab Webhook',
            channel_kind: 'generic_webhook',
            event_id: '00000000-0000-4000-8000-000000000889',
            event_kind: 'schema_drift_detected',
            status: 'delivered',
            http_status: 202,
            attempts: 1,
            error_detail: null,
            request_payload_preview: null,
            response_body_snippet: null,
            replayed_from_delivery_id: null,
            is_test: false,
            attempted_at: '2026-12-08T10:01:00Z',
          });
        }
        return HttpResponse.json(list);
      }),
    );

    remoteChannelAdded = true;
    act(() => {
      emitSimulatedRemotePacket({
        event: {
          id: '00000000-0000-4000-8fff-000000000901',
          seq: 901,
          occurred_at: '2026-12-08T10:00:00Z',
          kind: 'notification_channel_created',
          screen: 'security',
          actor_id: '00000000-0000-4000-8001-000000000002',
          actor_username: 'riley.operator',
          actor_role: 'operator',
          resource_kind: 'notification_channel',
          resource_id: '00000000-0000-4000-8000-000000000099',
          parent_id: null,
          summary: 'riley.operator created alert channel 00000000-0000-4000-8000-000000000099',
          affected_user_ids: null,
          severity: 'success',
        },
      });
    });

    expect(await within(channelsRegion).findByText('Remote Tab Webhook')).toBeInTheDocument();

    remoteDeliveryAdded = true;
    act(() => {
      emitSimulatedRemotePacket({
        event: {
          id: '00000000-0000-4000-8fff-000000000902',
          seq: 902,
          occurred_at: '2026-12-08T10:01:00Z',
          kind: 'notification_delivery_recorded',
          screen: 'security',
          actor_id: '00000000-0000-4000-8001-000000000002',
          actor_username: 'riley.operator',
          actor_role: 'operator',
          resource_kind: 'notification_delivery',
          resource_id: '00000000-0000-4000-8000-000000000888',
          parent_id: '00000000-0000-4000-8000-000000000099',
          summary: 'Notification delivery 00000000-0000-4000-8000-000000000888 (delivered)',
          affected_user_ids: null,
          severity: 'success',
        },
      });
    });

    expect(await within(deliveriesRegion).findByText('202 OK')).toBeInTheDocument();
    expect(within(deliveriesRegion).getByText('Schema drift detected')).toBeInTheDocument();
  });

  it('masks Slack webhook URLs only for hooks.slack.com and its subdomains', async () => {
    server.use(
      http.get(buildApiUrl('/notifications/channels'), () =>
        HttpResponse.json([
          {
            id: '00000000-0000-4000-8000-000000000201',
            name: 'Valid Slack Host',
            kind: 'slack_webhook',
            url: 'https://hooks.slack.com/services/T111/B222/SECRET_SLACK',
            events: ['run_failed'],
            pipeline_ids: [],
            environments: [],
            enabled: true,
            secret_id: null,
            created_at: '2026-12-01T10:00:00Z',
            updated_at: '2026-12-01T10:00:00Z',
          },
          {
            id: '00000000-0000-4000-8000-000000000202',
            name: 'Slack Subdomain Host',
            kind: 'slack_webhook',
            url: 'https://enterprise.hooks.slack.com/services/T333/B444/SECRET_SUB',
            events: ['run_failed'],
            pipeline_ids: [],
            environments: [],
            enabled: true,
            secret_id: null,
            created_at: '2026-12-01T10:00:00Z',
            updated_at: '2026-12-01T10:00:00Z',
          },
          {
            id: '00000000-0000-4000-8000-000000000203',
            name: 'Lookalike Host',
            kind: 'generic_webhook',
            url: 'https://evilhooks.slack.com/services/T555/B666/UNMASKED_HOST',
            events: ['run_failed'],
            pipeline_ids: [],
            environments: [],
            enabled: true,
            secret_id: null,
            created_at: '2026-12-01T10:00:00Z',
            updated_at: '2026-12-01T10:00:00Z',
          },
        ]),
      ),
    );

    renderAppAs('casey.admin', 'alerts');

    const channelsRegion = await screen.findByRole('region', {
      name: /configured alert channels/i,
    });
    expect(
      await within(channelsRegion).findByText('https://hooks.slack.com/services/T111/B222/••••••'),
    ).toBeInTheDocument();
    expect(
      within(channelsRegion).getByText(
        'https://enterprise.hooks.slack.com/services/T333/B444/••••••',
      ),
    ).toBeInTheDocument();
    expect(
      within(channelsRegion).getByText(
        'https://evilhooks.slack.com/services/T555/B666/UNMASKED_HOST',
      ),
    ).toBeInTheDocument();
    expect(within(channelsRegion).queryByText(/SECRET_SLACK/)).not.toBeInTheDocument();
    expect(within(channelsRegion).queryByText(/SECRET_SUB/)).not.toBeInTheDocument();
  });

  it('exposes channel-scoped button names and wires Show more events disclosure ARIA and Escape restore', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'alerts');
    const channelsRegion = await screen.findByRole('region', {
      name: /configured alert channels/i,
    });
    expect(await within(channelsRegion).findByText('Slack #data-platform-ops')).toBeInTheDocument();

    // Repeated Send test and Edit buttons include each channel's name in their accessible name.
    expect(
      within(channelsRegion).getByRole('button', {
        name: 'Send test for Slack #data-platform-ops',
      }),
    ).toBeInTheDocument();
    expect(
      within(channelsRegion).getByRole('button', {
        name: 'Edit Slack #data-platform-ops',
      }),
    ).toBeInTheDocument();
    expect(
      within(channelsRegion).getByRole('button', {
        name: 'Send test for PagerDuty Security Webhook',
      }),
    ).toBeInTheDocument();
    expect(
      within(channelsRegion).getByRole('button', {
        name: 'Edit PagerDuty Security Webhook',
      }),
    ).toBeInTheDocument();

    // Show more events disclosure exposes aria-expanded and aria-controls pointing to the container.
    const formRegion = screen.getByRole('region', { name: /new alert channel/i });
    const toggleBtn = within(formRegion).getByRole('button', { name: /show more events/i });
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'false');
    expect(toggleBtn).not.toHaveAttribute('aria-controls');

    await user.click(toggleBtn);
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'true');
    const controlsId = toggleBtn.getAttribute('aria-controls');
    expect(controlsId).toBeTruthy();
    const additionalContainer = document.getElementById(controlsId!);
    expect(additionalContainer).not.toBeNull();
    expect(
      within(additionalContainer!).getByRole('checkbox', { name: /run committed/i }),
    ).toBeInTheDocument();

    // Pressing Escape collapses the disclosure and restores focus to the trigger button.
    await user.keyboard('{Escape}');
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'false');
    expect(toggleBtn).not.toHaveAttribute('aria-controls');
    expect(toggleBtn).toHaveFocus();
  });

  it('displays workspace SMTP relay status, updates settings with inline smtp_credential secret, and supports Clear SMTP', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'alerts');

    const smtpRegion = await screen.findByRole('region', { name: /workspace smtp relay/i });
    expect(await within(smtpRegion).findByText(/^configured$/i)).toBeInTheDocument();
    expect(
      within(smtpRegion).getByText(
        /smtp\.corp\.example\.com:587 \(STARTTLS\) · alerts@unbak\.example\.com/i,
      ),
    ).toBeInTheDocument();

    // Open Configure SMTP modal
    await user.click(within(smtpRegion).getByRole('button', { name: /configure smtp/i }));
    const modal = await screen.findByRole('dialog', { name: /configure workspace smtp relay/i });

    const hostInput = within(modal).getByLabelText(/smtp host/i);
    const portInput = within(modal).getByLabelText(/^port$/i);
    const tlsSelect = within(modal).getByLabelText(/tls mode/i);
    const fromInput = within(modal).getByLabelText(/from address/i);

    await user.clear(hostInput);
    await user.type(hostInput, 'relay.internal.example.com');
    await user.clear(portInput);
    await user.type(portInput, '465');
    await user.selectOptions(tlsSelect, 'tls');
    await user.clear(fromInput);
    await user.type(fromInput, 'governance@unbak.example.com');

    // Create an inline smtp_credential secret and verify it is preselected
    await user.click(within(modal).getByRole('button', { name: /\+ new secret/i }));
    const secretDialog = await screen.findByRole('dialog', {
      name: /new smtp relay credential secret/i,
    });
    expect(within(secretDialog).getByLabelText(/^purpose$/i)).toHaveValue('smtp_credential');
    await user.type(within(secretDialog).getByLabelText(/secret name/i), 'smtp-relay-prod-pass');
    await user.type(within(secretDialog).getByLabelText(/secret value/i), 'super-secret-smtp-pass');
    await user.click(within(secretDialog).getByRole('button', { name: /save secret/i }));

    await waitFor(() => {
      expect(
        screen.queryByRole('dialog', { name: /new smtp relay credential secret/i }),
      ).not.toBeInTheDocument();
    });
    const smtpSecretSelect = within(modal).getByLabelText(/password secret/i);
    await waitFor(() => {
      const createdOpt = within(smtpSecretSelect).getByRole<HTMLOptionElement>('option', {
        name: /smtp-relay-prod-pass/i,
      });
      expect(smtpSecretSelect).toHaveValue(createdOpt.value);
    });

    await user.click(within(modal).getByRole('button', { name: /save smtp settings/i }));
    await waitFor(() => {
      expect(
        screen.queryByRole('dialog', { name: /configure workspace smtp relay/i }),
      ).not.toBeInTheDocument();
    });

    expect(
      await within(smtpRegion).findByText(
        /relay\.internal\.example\.com:465 \(TLS\) · governance@unbak\.example\.com/i,
      ),
    ).toBeInTheDocument();

    // Reopen modal and Clear SMTP via inline confirmation guard
    await user.click(within(smtpRegion).getByRole('button', { name: /configure smtp/i }));
    const clearModal = await screen.findByRole('dialog', {
      name: /configure workspace smtp relay/i,
    });
    await user.click(within(clearModal).getByRole('button', { name: /clear smtp/i }));
    const confirmGroup = within(clearModal).getByRole('group', {
      name: /confirm clear workspace smtp relay/i,
    });
    expect(within(confirmGroup).getByText(/affects 1 active email channel/i)).toBeInTheDocument();
    // Cancelling inline confirmation keeps modal open without clearing
    await user.click(within(confirmGroup).getByRole('button', { name: /^cancel$/i }));
    expect(
      screen.getByRole('dialog', { name: /configure workspace smtp relay/i }),
    ).toBeInTheDocument();
    // Confirming clear deletes the SMTP relay and closes the modal
    await user.click(within(clearModal).getByRole('button', { name: /clear smtp/i }));
    const confirmGroupAgain = within(clearModal).getByRole('group', {
      name: /confirm clear workspace smtp relay/i,
    });
    await user.click(within(confirmGroupAgain).getByRole('button', { name: /confirm clear/i }));
    await waitFor(() => {
      expect(
        screen.queryByRole('dialog', { name: /configure workspace smtp relay/i }),
      ).not.toBeInTheDocument();
    });

    expect(await within(smtpRegion).findByText(/^not configured$/i)).toBeInTheDocument();
  });

  it('shows SMTP relay error state with Retry and disables Configure SMTP when GET /api/notifications/smtp fails', async () => {
    const user = userEvent.setup();
    let shouldFail = true;
    server.use(
      http.get(`${API_BASE}/notifications/smtp`, () => {
        if (shouldFail) {
          return HttpResponse.json({ error: 'smtp store unavailable' }, { status: 500 });
        }
        return HttpResponse.json({
          configured: true,
          host: 'smtp.corp.example.com',
          port: 587,
          tls_mode: 'starttls',
          from_address: 'alerts@unbak.example.com',
          username: 'alerts-relay',
          secret_id: null,
        });
      }),
    );

    renderAppAs('casey.admin', 'alerts');

    const smtpRegion = await screen.findByRole('region', { name: /workspace smtp relay/i });
    expect(await within(smtpRegion).findByText(/could not load smtp relay/i)).toBeInTheDocument();
    expect(within(smtpRegion).queryByText(/^not configured$/i)).not.toBeInTheDocument();

    const configureBtn = within(smtpRegion).getByRole('button', { name: /configure smtp/i });
    expect(configureBtn).not.toBeDisabled();
    expect(configureBtn).toHaveAttribute('aria-disabled', 'true');

    shouldFail = false;
    await user.click(within(smtpRegion).getByRole('button', { name: /^retry$/i }));

    expect(await within(smtpRegion).findByText(/^configured$/i)).toBeInTheDocument();
    expect(configureBtn).toBeEnabled();
  });

  it('traps Tab and closes only CreateSecretDialog on Escape when nested over the SMTP modal', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'alerts');
    const smtpRegion = await screen.findByRole('region', { name: /workspace smtp relay/i });
    await within(smtpRegion).findByText(/^configured$/i);

    await user.click(within(smtpRegion).getByRole('button', { name: /configure smtp/i }));
    const smtpModal = await screen.findByRole('dialog', {
      name: /configure workspace smtp relay/i,
    });
    const newSecretBtn = within(smtpModal).getByRole('button', { name: /\+ new secret/i });
    await user.click(newSecretBtn);

    const secretDialog = await screen.findByRole('dialog', {
      name: /new smtp relay credential secret/i,
    });
    const secretNameInput = within(secretDialog).getByLabelText(/secret name/i);
    expect(secretNameInput).toHaveFocus();

    // Tab stays inside CreateSecretDialog rather than escaping to the underlying SMTP modal.
    await user.keyboard('{Tab}');
    expect(secretDialog.contains(document.activeElement)).toBe(true);

    // Pressing Escape dismisses only CreateSecretDialog and restores focus to + New Secret.
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(
        screen.queryByRole('dialog', { name: /new smtp relay credential secret/i }),
      ).not.toBeInTheDocument();
    });
    expect(
      screen.getByRole('dialog', { name: /configure workspace smtp relay/i }),
    ).toBeInTheDocument();
    expect(newSecretBtn).toHaveFocus();
  });

  it('shows secret lookup error banner with Retry inside the SMTP modal when GET /api/keys fails', async () => {
    const user = userEvent.setup();
    let failKeys = true;
    server.use(
      http.get(`${API_BASE}/keys`, () => {
        if (failKeys) {
          return HttpResponse.json({ error: 'key service down' }, { status: 500 });
        }
        return HttpResponse.json([
          {
            id: '00000000-0000-4000-8013-000000000077',
            name: 'smtp-prod-relay',
            purpose: 'smtp_credential',
            version: 1,
            created_at: '2026-12-01T10:00:00Z',
            updated_at: '2026-12-01T10:00:00Z',
          },
        ]);
      }),
    );

    renderAppAs('casey.admin', 'alerts');
    const smtpRegion = await screen.findByRole('region', { name: /workspace smtp relay/i });
    await within(smtpRegion).findByText(/^configured$/i);

    await user.click(within(smtpRegion).getByRole('button', { name: /configure smtp/i }));
    const smtpModal = await screen.findByRole('dialog', {
      name: /configure workspace smtp relay/i,
    });

    expect(
      await within(smtpModal).findByText(/could not load smtp credential secrets/i),
    ).toBeInTheDocument();
    const disabledSmtpSelect = within(smtpModal).getByLabelText(/smtp password secret/i);
    expect(disabledSmtpSelect).toBeDisabled();
    expect(
      within(disabledSmtpSelect).queryByRole('option', { name: /none \(unauthenticated relay\)/i }),
    ).not.toBeInTheDocument();

    failKeys = false;
    await user.click(within(smtpModal).getByRole('button', { name: /^retry$/i }));

    const secretSelect = await within(smtpModal).findByLabelText(/smtp password secret/i);
    expect(
      await within(secretSelect).findByRole('option', { name: /smtp-prod-relay \(v1\)/i }),
    ).toBeInTheDocument();
    expect(secretSelect).toBeEnabled();
  });

  it('locks SMTP host, port, and password secret controls for users without keys:manage when a secret is bound', async () => {
    const user = userEvent.setup();
    const baseSession = issueMockSession('casey.admin');
    const limitedSession = {
      ...baseSession,
      user: {
        ...baseSession.user,
        permissions: baseSession.user.permissions.filter((p) => p !== 'keys:manage'),
      },
    };
    server.use(
      http.get(`${API_BASE}/notifications/smtp`, () =>
        HttpResponse.json({
          configured: true,
          host: 'smtp.corp.example.com',
          port: 587,
          tls_mode: 'starttls',
          from_address: 'alerts@unbak.example.com',
          username: 'alerts-relay',
          secret_id: '00000000-0000-4000-8013-000000000088',
        }),
      ),
    );

    render(<App initialScreen="alerts" initialSession={limitedSession} />);

    const smtpRegion = await screen.findByRole('region', { name: /workspace smtp relay/i });
    await within(smtpRegion).findByText(/^configured$/i);
    await user.click(within(smtpRegion).getByRole('button', { name: /configure smtp/i }));

    const smtpModal = await screen.findByRole('dialog', {
      name: /configure workspace smtp relay/i,
    });
    expect(within(smtpModal).getByLabelText(/smtp host/i)).toBeDisabled();
    expect(within(smtpModal).getByLabelText(/^port$/i)).toBeDisabled();
    expect(within(smtpModal).getByLabelText(/smtp password secret/i)).toBeDisabled();
    const smtpNewSecretBtn = within(smtpModal).getByRole('button', { name: /\+ new secret/i });
    expect(smtpNewSecretBtn).not.toHaveAttribute('disabled');
    expect(smtpNewSecretBtn).toHaveAttribute('aria-disabled', 'true');
    expect(smtpNewSecretBtn).toHaveAccessibleDescription(
      'Creating secrets requires keys:manage (Admin role)',
    );
    expect(
      within(smtpModal).getByText(/host, port, and password secret require/i),
    ).toHaveTextContent(/keys:manage.*admin role/i);

    // Changing TLS mode does not mutate the locked port value
    await user.selectOptions(within(smtpModal).getByLabelText(/tls mode/i), 'tls');
    expect(within(smtpModal).getByLabelText(/^port$/i)).toHaveValue(587);
  });

  it('commits valid email recipients once and leaves only uncommitted invalid tokens in the draft input', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'alerts');

    const formRegion = await screen.findByRole('region', { name: /new alert channel/i });
    await user.click(within(formRegion).getByRole('button', { name: /^email$/i }));

    const recipientsInput = within(formRegion).getByLabelText(/^recipients$/i);
    await user.click(recipientsInput);
    await user.paste('valid@corp.example, invalid');
    await user.keyboard('{Enter}');

    // valid@corp.example is committed once as a chip, and only "invalid" remains in the input
    expect(within(formRegion).getAllByText('valid@corp.example')).toHaveLength(1);
    expect(recipientsInput).toHaveValue('invalid');
    expect(
      within(formRegion).getByText(/"invalid" is not a valid email address\./i),
    ).toBeInTheDocument();
  });

  it('mentions email, Slack, and HTTPS webhook channels in the empty state description', async () => {
    server.use(http.get(`${API_BASE}/notifications/channels`, () => HttpResponse.json([])));

    renderAppAs('casey.admin', 'alerts');

    const channelsRegion = await screen.findByRole('region', {
      name: /configured alert channels/i,
    });
    expect(
      await within(channelsRegion).findByText(
        /add an email alert channel, slack incoming webhook, or hmac-signed https endpoint/i,
      ),
    ).toBeInTheDocument();
  });

  it('creates an email channel with recipient chips, validates RFC 5322 addresses, and sends an SMTP test delivery', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'alerts');

    const channelsRegion = await screen.findByRole('region', {
      name: /configured alert channels/i,
    });
    const deliveriesRegion = screen.getByRole('region', {
      name: /^recent notification deliveries$/i,
    });

    // Seeded email channel and 250 OK delivery are displayed
    expect(await within(channelsRegion).findByText('On-Call Data Ops Email')).toBeInTheDocument();
    expect(
      within(channelsRegion).getByText('data-oncall@example.com, sre-alerts@example.com'),
    ).toBeInTheDocument();
    expect(await within(deliveriesRegion).findByText('250 OK')).toBeInTheDocument();

    // Switch Target type to Email in New Alert Channel form
    const formRegion = screen.getByRole('region', { name: /new alert channel/i });
    await user.click(within(formRegion).getByRole('button', { name: /^email$/i }));
    expect(within(formRegion).getByRole('button', { name: /^email$/i })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(within(formRegion).queryByLabelText(/endpoint url/i)).not.toBeInTheDocument();

    await user.type(within(formRegion).getByLabelText(/^name$/i), 'Compliance Email Digest');

    // Invalid recipient is rejected with validation feedback
    const recipientsInput = within(formRegion).getByLabelText(/^recipients$/i);
    const recipientsWrapper = recipientsInput.parentElement;
    expect(recipientsWrapper).not.toBeNull();
    expect(recipientsWrapper).toHaveClass(
      'focus-within:outline-2',
      'focus-within:outline-offset-2',
      'focus-within:outline-indigo-600',
    );
    expect(recipientsWrapper?.className).not.toContain('focus-within:ring-indigo-500/20');
    expect(recipientsWrapper?.className).not.toContain('focus-within:ring-rose-600/20');

    await user.type(recipientsInput, 'not-an-email{Enter}');
    expect(
      await within(formRegion).findByText(/is not a valid email address/i),
    ).toBeInTheDocument();
    expect(recipientsWrapper).toHaveClass(
      'border-rose-600',
      'focus-within:outline-2',
      'focus-within:outline-offset-2',
      'focus-within:outline-rose-600',
    );
    expect(recipientsWrapper?.className).not.toContain('focus-within:ring-rose-600/20');

    // Add valid recipients via Enter and comma, and test chip removal
    await user.clear(recipientsInput);
    await user.type(recipientsInput, 'secops@example.com{Enter}');
    await user.type(recipientsInput, 'temp@example.com,compliance@example.com{Enter}');

    expect(within(formRegion).getByText('secops@example.com')).toBeInTheDocument();
    expect(within(formRegion).getByText('temp@example.com')).toBeInTheDocument();
    expect(within(formRegion).getByText('compliance@example.com')).toBeInTheDocument();

    await user.click(within(formRegion).getByRole('button', { name: /remove temp@example\.com/i }));
    expect(within(formRegion).queryByText('temp@example.com')).not.toBeInTheDocument();

    await user.click(within(formRegion).getByRole('button', { name: /save channel/i }));
    expect(
      await within(formRegion).findByText(/saved alert channel "compliance email digest"/i),
    ).toBeInTheDocument();

    const newCardHeading = await within(channelsRegion).findByText('Compliance Email Digest');
    const newCard = newCardHeading.closest('li')!;
    expect(within(newCard).getByText('Email')).toBeInTheDocument();
    expect(
      within(newCard).getByText('secops@example.com, compliance@example.com'),
    ).toBeInTheDocument();

    // Send test on the new email channel -> SMTP 250 feedback
    await user.click(
      within(newCard).getByRole('button', { name: /^send test for compliance email digest$/i }),
    );
    expect(
      await within(channelsRegion).findByText(
        /test notification delivered to "compliance email digest" \(smtp 250\)/i,
      ),
    ).toBeInTheDocument();
  });

  it('applies focus-ring-visible to the Configured Channels programmatic focus heading', async () => {
    renderAppAs('casey.admin', 'alerts');
    const heading = await screen.findByRole('heading', { name: /configured channels/i, level: 2 });

    expect(heading).toHaveAttribute('tabindex', '-1');
    expect(heading).toHaveClass('focus-ring-visible');
    expect(heading).not.toHaveClass('focus:outline-none');
  });

  it('tests the saved SMTP relay from the status strip and tests draft SMTP settings in the modal without saving or closing', async () => {
    const user = userEvent.setup();
    interface SmtpTestBody {
      host: string;
      port: number;
      tls_mode?: string;
      username?: string | null;
      secret_id?: string | null;
      test_recipient?: string | null;
    }
    const smtpTestBodies: SmtpTestBody[] = [];
    server.use(
      http.post(`${API_BASE}/notifications/smtp/test`, async ({ request }) => {
        const body = (await request.json()) as SmtpTestBody;
        smtpTestBodies.push(body);
        const tlsMode = body.tls_mode ?? 'starttls';
        if (body.host === 'bad-auth.example.com') {
          return HttpResponse.json({
            status: 'failed',
            mode: body.test_recipient ? 'test_email' : 'connection_check',
            tls_mode: tlsMode,
            authenticated: true,
            smtp_status: 535,
            latency_ms: 88,
            detail: 'SMTP authentication failed. Verify username and selected password secret.',
            response_snippet: '535 5.7.8 Authentication credentials invalid',
            tested_at: '2026-12-25T00:00:00Z',
          });
        }
        return HttpResponse.json({
          status: 'delivered',
          mode: body.test_recipient ? 'test_email' : 'connection_check',
          tls_mode: tlsMode,
          authenticated: Boolean(body.username || body.secret_id),
          smtp_status: 250,
          latency_ms: 42,
          detail: body.test_recipient
            ? `Test email accepted by ${body.host}:${String(body.port)}`
            : `Connected to ${body.host}:${String(body.port)} (${tlsMode.toUpperCase()})`,
          response_snippet: null,
          tested_at: '2026-12-25T00:00:00Z',
        });
      }),
    );

    renderAppAs('casey.admin', 'alerts');

    const smtpRegion = await screen.findByRole('region', { name: /workspace smtp relay/i });
    expect(await within(smtpRegion).findByText(/^configured$/i)).toBeInTheDocument();

    // 1. Strip-level Test SMTP tests the saved relay inline without opening the modal
    await user.click(within(smtpRegion).getByRole('button', { name: /test smtp/i }));
    expect(
      await within(smtpRegion).findByText(
        /smtp relay verified: connected to smtp\.corp\.example\.com:587 \(starttls\) in 42 ms \(250 ok\)/i,
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('dialog', { name: /configure workspace smtp relay/i }),
    ).not.toBeInTheDocument();

    // 2. Open modal, edit draft fields + optional Test Recipient, and run Test SMTP without closing or persisting
    await user.click(within(smtpRegion).getByRole('button', { name: /configure smtp/i }));
    const modal = await screen.findByRole('dialog', { name: /configure workspace smtp relay/i });

    const hostInput = within(modal).getByLabelText(/smtp host/i);
    await user.clear(hostInput);
    await user.type(hostInput, 'draft-relay.example.com');
    await user.type(
      within(modal).getByLabelText(/test recipient \(optional\)/i),
      'ops@example.com',
    );
    await user.click(within(modal).getByRole('button', { name: /test smtp/i }));

    expect(
      await within(modal).findByText(
        /smtp relay verified: test email accepted by draft-relay\.example\.com:587 to ops@example\.com in 42 ms \(250 ok\)/i,
      ),
    ).toBeInTheDocument();
    // Modal stays open and strip still shows the saved relay
    expect(
      screen.getByRole('dialog', { name: /configure workspace smtp relay/i }),
    ).toBeInTheDocument();
    expect(
      within(smtpRegion).getByText(
        /smtp\.corp\.example\.com:587 \(STARTTLS\) · alerts@unbak\.example\.com/i,
      ),
    ).toBeInTheDocument();

    // 3. Failure diagnostic renders inline in the modal
    await user.clear(hostInput);
    await user.type(hostInput, 'bad-auth.example.com');
    await user.click(within(modal).getByRole('button', { name: /test smtp/i }));
    expect(
      await within(modal).findByText(
        /smtp relay test failed \(smtp 535\): smtp authentication failed/i,
      ),
    ).toBeInTheDocument();

    expect(smtpTestBodies).toHaveLength(3);
    expect(smtpTestBodies[1]).toMatchObject({
      host: 'draft-relay.example.com',
      test_recipient: 'ops@example.com',
    });
  });

  it('sends a pre-save draft test from New Alert Channel and Edit Alert Channel without persisting the channel or delivery log', async () => {
    const user = userEvent.setup();
    const draftTestBodies: Record<string, unknown>[] = [];
    server.use(
      http.post(`${API_BASE}/notifications/channels/test`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        draftTestBodies.push(body);
        if (body.url === 'https://failing.example.com/hook') {
          return HttpResponse.json({
            channel_kind: 'generic_webhook',
            event_kind: 'run_failed',
            status: 'failed',
            http_status: 503,
            latency_ms: 91,
            error_detail: 'HTTP 503 Service Unavailable',
            request_payload_preview: null,
            response_body_snippet: 'upstream unavailable',
            tested_at: '2026-12-25T00:00:00Z',
          });
        }
        return HttpResponse.json({
          channel_kind: 'generic_webhook',
          event_kind: 'run_failed',
          status: 'delivered',
          http_status: 200,
          latency_ms: 37,
          error_detail: null,
          request_payload_preview: null,
          response_body_snippet: 'ok',
          tested_at: '2026-12-25T00:00:00Z',
        });
      }),
    );

    renderAppAs('casey.admin', 'alerts');

    const channelsRegion = await screen.findByRole('region', {
      name: /configured alert channels/i,
    });
    const deliveriesRegion = screen.getByRole('region', {
      name: /^recent notification deliveries$/i,
    });
    expect(await within(channelsRegion).findByText('Slack #data-platform-ops')).toBeInTheDocument();
    const initialDeliveryRowCount = within(deliveriesRegion).getAllByRole('row').length;

    // 1. Test an unsaved Generic HTTPS draft channel
    const formRegion = screen.getByRole('region', { name: /new alert channel/i });
    await user.click(within(formRegion).getByRole('button', { name: /generic https/i }));
    await user.type(within(formRegion).getByLabelText(/^name$/i), 'Unsaved SIEM Draft');
    await user.type(
      within(formRegion).getByLabelText(/endpoint url/i),
      'https://siem.example.com/draft-hook',
    );
    await user.click(within(formRegion).getByRole('button', { name: /send test/i }));

    expect(
      await within(formRegion).findByText(
        /draft test delivered: http 200 ok in 37 ms \(not yet saved\)/i,
      ),
    ).toBeInTheDocument();
    // Neither the channel list nor the Recent Deliveries table was mutated
    expect(within(channelsRegion).queryByText('Unsaved SIEM Draft')).not.toBeInTheDocument();
    expect(within(deliveriesRegion).getAllByRole('row')).toHaveLength(initialDeliveryRowCount);

    // 2. Test a failing URL in the same draft form
    const urlInput = within(formRegion).getByLabelText(/endpoint url/i);
    await user.clear(urlInput);
    await user.type(urlInput, 'https://failing.example.com/hook');
    await user.click(within(formRegion).getByRole('button', { name: /send test/i }));
    expect(
      await within(formRegion).findByText(
        /draft test failed: http 503 service unavailable \(not yet saved\)/i,
      ),
    ).toBeInTheDocument();

    // 3. Edit an existing channel and click Send test -> includes channel_id in payload
    const pagerDutyCard = within(channelsRegion)
      .getByText('PagerDuty Security Webhook')
      .closest('li')!;
    await user.click(
      within(pagerDutyCard).getByRole('button', { name: /^edit pagerduty security webhook$/i }),
    );
    await user.click(await screen.findByRole('button', { name: /discard changes/i }));
    const editForm = screen.getByRole('region', { name: /edit alert channel/i });
    await user.click(within(editForm).getByRole('button', { name: /send test/i }));
    expect(
      await within(editForm).findByText(
        /draft test delivered: http 200 ok in 37 ms \(not yet saved\)/i,
      ),
    ).toBeInTheDocument();

    expect(draftTestBodies).toHaveLength(3);
    expect(draftTestBodies[0]).toMatchObject({
      channel_id: null,
      name: 'Unsaved SIEM Draft',
      kind: 'generic_webhook',
      url: 'https://siem.example.com/draft-hook',
    });
    expect(draftTestBodies[2]?.channel_id).toBeTruthy();
  });

  it('shows inline loading, error with Retry, and never false empty state when pipelinesQuery loads or fails', async () => {
    const user = userEvent.setup();
    let resolveLoading!: () => void;
    const loadingGate = new Promise<void>((resolve) => {
      resolveLoading = resolve;
    });
    let mode: 'fail' | 'empty' = 'fail';

    server.use(
      http.get(`${API_BASE}/pipelines`, async () => {
        if (mode === 'fail') {
          await loadingGate;
          return HttpResponse.json(
            { error: { code: 'bad_request', message: 'Pipeline catalog offline' } },
            { status: 400 },
          );
        }
        return HttpResponse.json([]);
      }),
    );

    renderAppAs('casey.admin', 'alerts');
    const formRegion = await screen.findByRole('region', { name: /new alert channel/i });
    const pipelinesFieldset = within(formRegion)
      .getByText(/^pipelines \(optional\)$/i)
      .closest('fieldset')!;

    // Loading state shows role="status" and never the false empty message.
    expect(await within(pipelinesFieldset).findByRole('status')).toHaveTextContent(
      /loading pipelines/i,
    );
    expect(
      within(pipelinesFieldset).queryByText(
        /no pipelines configured yet\. leave empty to match all pipelines\./i,
      ),
    ).not.toBeInTheDocument();

    // Error state shows compact alert with Retry and never the false empty message.
    resolveLoading();
    const alert = await within(pipelinesFieldset).findByRole('alert');
    expect(alert).toHaveTextContent(/could not load pipelines/i);
    expect(alert).toHaveTextContent(/pipeline catalog offline/i);
    expect(
      within(pipelinesFieldset).queryByText(
        /no pipelines configured yet\. leave empty to match all pipelines\./i,
      ),
    ).not.toBeInTheDocument();

    // Retry recovers into the true empty state when the API returns [].
    mode = 'empty';
    await user.click(within(alert).getByRole('button', { name: /^retry$/i }));
    expect(
      await within(pipelinesFieldset).findByText(
        /no pipelines configured yet\. leave empty to match all pipelines\./i,
      ),
    ).toBeInTheDocument();
    expect(within(pipelinesFieldset).queryByRole('alert')).not.toBeInTheDocument();
  });

  it('exposes keyboard-focusable delivery preview regions and unique delivery-scoped row action labels', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/notifications/deliveries`, () =>
        HttpResponse.json([
          {
            id: 'a1b2c3d4-0000-4000-8021-000000000001',
            channel_id: '00000000-0000-4000-8020-000000000002',
            channel_name: 'PagerDuty Security Webhook',
            channel_kind: 'generic_webhook',
            event_id: 'evt-failed-001',
            event_kind: 'run_failed',
            status: 'failed',
            http_status: 502,
            attempts: 3,
            is_test: false,
            error_detail: 'Upstream receiver unavailable',
            request_payload_preview: '{"event":"run_failed","run_id":"run-1"}',
            response_body_snippet: '502 Bad Gateway',
            attempted_at: '2026-12-20T12:00:00Z',
          },
          {
            id: 'e5f60718-0000-4000-8021-000000000002',
            channel_id: '00000000-0000-4000-8020-000000000001',
            channel_name: 'Slack #data-platform-ops',
            channel_kind: 'slack_webhook',
            event_id: 'evt-ok-002',
            event_kind: 'schema_drift_detected',
            status: 'delivered',
            http_status: 200,
            attempts: 1,
            is_test: false,
            error_detail: null,
            request_payload_preview: '{"event":"schema_drift_detected"}',
            response_body_snippet: 'ok',
            attempted_at: '2026-12-20T11:55:00Z',
          },
        ]),
      ),
    );

    renderAppAs('casey.admin', 'alerts');
    const deliveriesRegion = await screen.findByRole('region', {
      name: /^recent notification deliveries$/i,
    });
    const failedBadge = await within(deliveriesRegion).findByText('502 Failed');
    const failedRow = failedBadge.closest('tr')!;

    // Row Details buttons expose unique delivery-scoped accessible names starting with "Details".
    const detailsButtons = within(deliveriesRegion).getAllByRole('button', {
      name: /^details for delivery [0-9a-f]{8}$/i,
    });
    expect(detailsButtons).toHaveLength(2);
    const uniqueNames = new Set(detailsButtons.map((btn) => btn.getAttribute('aria-label')));
    expect(uniqueNames.size).toBe(2);

    const failedDetailsBtn = within(failedRow).getByRole('button', {
      name: /^Details for delivery a1b2c3d4$/,
    });
    expect(failedDetailsBtn).toHaveTextContent(/^Details$/);

    const failedRetryBtn = within(failedRow).getByRole('button', {
      name: /^Retry delivery a1b2c3d4$/,
    });
    expect(failedRetryBtn).toHaveTextContent(/^Retry$/);

    // Expanding exposes Hide label and two keyboard-focusable ScrollableRegion preview landmarks.
    await user.click(failedDetailsBtn);
    const hideBtn = within(failedRow).getByRole('button', {
      name: /^Hide delivery a1b2c3d4 details$/,
    });
    expect(hideBtn).toHaveTextContent(/^Hide$/);

    const payloadRegion = await within(deliveriesRegion).findByRole('region', {
      name: /^Request payload preview for delivery a1b2c3d4$/,
    });
    const responseRegion = within(deliveriesRegion).getByRole('region', {
      name: /^Receiver response snippet for delivery a1b2c3d4$/,
    });
    expect(payloadRegion).toHaveAttribute('tabindex', '0');
    expect(responseRegion).toHaveAttribute('tabindex', '0');
    payloadRegion.focus();
    expect(payloadRegion).toHaveFocus();
    responseRegion.focus();
    expect(responseRegion).toHaveFocus();
  });

  it('announces SMTP loading with role="status" and restores focus after SMTP Retry recovery', async () => {
    const user = userEvent.setup();
    let releaseInitialLoad!: () => void;
    const initialLoadGate = new Promise<void>((resolve) => {
      releaseInitialLoad = resolve;
    });
    let shouldFail = true;

    server.use(
      http.get(`${API_BASE}/notifications/smtp`, async () => {
        if (shouldFail) {
          await initialLoadGate;
          return HttpResponse.json({ error: 'smtp store unavailable' }, { status: 500 });
        }
        return HttpResponse.json({
          configured: true,
          host: 'smtp.corp.example.com',
          port: 587,
          tls_mode: 'starttls',
          from_address: 'alerts@unbak.example.com',
          username: 'alerts-relay',
          secret_id: null,
        });
      }),
    );

    renderAppAs('casey.admin', 'alerts');

    const smtpRegion = await screen.findByRole('region', { name: /workspace smtp relay/i });
    const loadingStatus = await within(smtpRegion).findByText(/^Checking…$/);
    expect(loadingStatus).toHaveAttribute('role', 'status');
    expect(loadingStatus).toHaveAttribute('aria-live', 'polite');

    // Transition to error state and activate Retry.
    releaseInitialLoad();
    const retryBtn = await within(smtpRegion).findByRole('button', { name: /^retry$/i });
    const configureBtn = within(smtpRegion).getByRole('button', { name: /configure smtp/i });
    expect(configureBtn).not.toBeDisabled();
    expect(configureBtn).toHaveAttribute('aria-disabled', 'true');

    shouldFail = false;
    await user.click(retryBtn);

    expect(await within(smtpRegion).findByText(/^configured$/i)).toBeInTheDocument();
    await waitFor(() => {
      expect(configureBtn).toBeEnabled();
      expect(configureBtn).toHaveFocus();
    });
  });

  it('restores focus to the top Configure SMTP button when saving from the inline email warning banner', async () => {
    const user = userEvent.setup();
    let configured = false;

    server.use(
      http.get(`${API_BASE}/notifications/smtp`, () =>
        HttpResponse.json(
          configured
            ? {
                configured: true,
                host: 'smtp.inline.example.com',
                port: 587,
                tls_mode: 'starttls',
                from_address: 'alerts@unbak.example.com',
                username: null,
                secret_id: null,
              }
            : {
                configured: false,
                host: null,
                port: null,
                tls_mode: null,
                from_address: null,
                username: null,
                secret_id: null,
              },
        ),
      ),
      http.put(`${API_BASE}/notifications/smtp`, () => {
        configured = true;
        return HttpResponse.json({
          configured: true,
          host: 'smtp.inline.example.com',
          port: 587,
          tls_mode: 'starttls',
          from_address: 'alerts@unbak.example.com',
          username: null,
          secret_id: null,
        });
      }),
    );

    renderAppAs('casey.admin', 'alerts');

    const smtpRegion = await screen.findByRole('region', { name: /workspace smtp relay/i });
    expect(await within(smtpRegion).findByText(/^not configured$/i)).toBeInTheDocument();
    const topConfigureBtn = within(smtpRegion).getByRole('button', { name: /configure smtp/i });

    const formRegion = screen.getByRole('region', { name: /new alert channel/i });
    await user.click(within(formRegion).getByRole('button', { name: /^email$/i }));

    const inlineConfigureBtn = await within(formRegion).findByRole('button', {
      name: /^configure smtp$/i,
    });
    await user.click(inlineConfigureBtn);

    const smtpModal = await screen.findByRole('dialog', {
      name: /configure workspace smtp relay/i,
    });
    await user.type(within(smtpModal).getByLabelText(/smtp host/i), 'smtp.inline.example.com');
    await user.type(within(smtpModal).getByLabelText(/from address/i), 'alerts@unbak.example.com');
    await user.click(within(smtpModal).getByRole('button', { name: /save smtp settings/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(
        within(formRegion).queryByRole('button', { name: /^configure smtp$/i }),
      ).not.toBeInTheDocument();
      expect(topConfigureBtn).toHaveFocus();
    });
  });

  it('restores focus to the channel filter select when Clear filter unmounts the filtered empty state', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'alerts');
    const channelsRegion = await screen.findByRole('region', {
      name: /configured alert channels/i,
    });
    const deliveriesRegion = screen.getByRole('region', {
      name: /^recent notification deliveries$/i,
    });
    await within(channelsRegion).findByText('Slack #data-platform-ops');

    // Create a channel with zero deliveries so filtering to it triggers the filtered EmptyState.
    const formRegion = screen.getByRole('region', { name: /new alert channel/i });
    await user.type(within(formRegion).getByLabelText(/^name$/i), 'Empty Filter Hook');
    await user.type(
      within(formRegion).getByLabelText(/endpoint url/i),
      'https://hooks.slack.com/services/T111/B222/EMPTY',
    );
    await user.click(within(formRegion).getByRole('button', { name: /save channel/i }));
    expect(await within(channelsRegion).findByText('Empty Filter Hook')).toBeInTheDocument();

    const filterSelect = within(deliveriesRegion).getByLabelText(/filter deliveries by channel/i);
    const emptyOption = within(filterSelect).getByRole<HTMLOptionElement>('option', {
      name: 'Empty Filter Hook',
    });
    await user.selectOptions(filterSelect, emptyOption.value);

    const clearFilterBtn = await within(deliveriesRegion).findByRole('button', {
      name: /^clear filter$/i,
    });
    await user.click(clearFilterBtn);

    await waitFor(() => {
      expect(filterSelect).toHaveValue('');
      expect(filterSelect).toHaveFocus();
    });
  });

  it('edits seeded generic webhook custom headers and message body properties with variable chips and live JSON preview', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'alerts');

    // Seeded PagerDuty channel displays custom header & JSON badges
    const channelsList = await screen.findByRole('list', {
      name: /configured alert channels list/i,
    });
    expect(within(channelsList).getByText(/2 custom headers/i)).toBeInTheDocument();
    expect(within(channelsList).getByText(/custom json \(3\)/i)).toBeInTheDocument();

    await user.click(
      within(channelsList).getByRole('button', { name: /edit pagerduty security webhook/i }),
    );

    const formRegion = await screen.findByRole('region', { name: /edit alert channel/i });
    expect(within(formRegion).getByText(/2 custom headers configured/i)).toBeInTheDocument();
    expect(within(formRegion).getByLabelText(/custom header 1 name/i)).toHaveValue('X-Routing-Key');
    expect(within(formRegion).getByLabelText(/custom header 2 name/i)).toHaveValue('Authorization');
    expect(within(formRegion).getByLabelText(/custom header 2 value prefix/i)).toHaveValue(
      'Bearer ',
    );

    // Switch to Message Body tab
    await user.click(within(formRegion).getByRole('tab', { name: /message body/i }));
    expect(within(formRegion).getByLabelText(/property 1 json key/i)).toHaveValue('title');
    expect(within(formRegion).getByLabelText(/property 2 json key/i)).toHaveValue('severity');
    expect(within(formRegion).getByLabelText(/property 3 json key/i)).toHaveValue('source_url');

    // Live JSON preview reflects seeded custom properties with real server event schema values
    const preview = within(formRegion).getByTestId('webhook-live-json-preview');
    expect(preview.textContent).toContain(
      '"title": "pqc_keys_rotated: casey.admin rotated NIST PQC keys (KEM key_01, Audit audit_01)"',
    );
    expect(preview.textContent).toContain('"severity": "warning"');
    expect(preview.textContent).toContain('"source_url": "/security"');

    // Clicking a variable chip inserts into the focused value template input
    const prop1Val = within(formRegion).getByLabelText(/property 1 value template/i);
    await user.click(prop1Val);
    await user.click(within(formRegion).getByRole('button', { name: '{occurred_at}' }));
    expect(prop1Val).toHaveValue('{event_kind}: {summary}{occurred_at}');
    expect(within(formRegion).getByTestId('webhook-live-json-preview').textContent).toContain(
      '2026-12-25T16:00:00Z',
    );

    // Unknown tokens (including Object.prototype keys) remain verbatim in preview substitution
    await user.click(prop1Val);
    await user.paste(' {unknown_token} {toString}');
    expect(within(formRegion).getByTestId('webhook-live-json-preview').textContent).toContain(
      '{unknown_token} {toString}',
    );

    // Switching to Default payload mode shows the aligned 14-field payload with boolean is_test
    await user.click(within(formRegion).getByRole('button', { name: /default payload/i }));
    const defaultPreview = JSON.parse(
      within(formRegion).getByTestId('webhook-live-json-preview').textContent ?? '{}',
    ) as Record<string, unknown>;
    expect(defaultPreview).toMatchObject({
      event_kind: 'pqc_keys_rotated',
      severity: 'warning',
      screen: 'security',
      console_path: '/security',
      summary: 'casey.admin rotated NIST PQC keys (KEM key_01, Audit audit_01)',
      is_test: false,
    });

    // Collapsing Live JSON preview hides the <pre>
    await user.click(within(formRegion).getByRole('button', { name: /live json preview/i }));
    expect(within(formRegion).queryByTestId('webhook-live-json-preview')).not.toBeInTheDocument();
  });

  it('validates reserved headers and saves a generic webhook with custom headers, custom JSON properties, and draft test', async () => {
    const user = userEvent.setup();
    const draftBodies: Array<Record<string, unknown>> = [];
    const createBodies: Array<Record<string, unknown>> = [];

    server.use(
      http.post(`${API_BASE}/notifications/channels/test`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        draftBodies.push(body);
        return HttpResponse.json({
          status: 'delivered',
          channel_kind: body.kind,
          event_kind: 'run_failed',
          http_status: 200,
          latency_ms: 42,
          error_detail: null,
          request_payload_preview: JSON.stringify({ summary: 'ok' }),
          response_body_snippet: '{"ok":true}',
          tested_at: '2026-12-25T16:00:00Z',
        });
      }),
      http.post(`${API_BASE}/notifications/channels`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        createBodies.push(body);
        return HttpResponse.json(
          {
            id: '00000000-0000-4000-80aa-000000000099',
            name: body.name,
            kind: body.kind,
            url: body.url,
            recipients: [],
            events: body.events,
            pipeline_ids: [],
            environments: [],
            enabled: true,
            secret_id: body.secret_id ?? null,
            custom_headers: body.custom_headers ?? [],
            payload_properties: body.payload_properties ?? [],
            created_at: '2026-12-25T16:00:00Z',
            updated_at: '2026-12-25T16:00:00Z',
          },
          { status: 201 },
        );
      }),
    );

    renderAppAs('casey.admin', 'alerts');
    const formRegion = await screen.findByRole('region', { name: /new alert channel/i });

    await user.click(within(formRegion).getByRole('button', { name: /generic https/i }));
    const nameInput = within(formRegion).getByLabelText(/^name$/i);
    await user.click(nameInput);
    await user.paste('Opsgenie Incident API');
    const urlInput = within(formRegion).getByLabelText(/endpoint url/i);
    await user.click(urlInput);
    await user.paste('https://api.opsgenie.example.com/v2/alerts');

    // Add a reserved header -> submit triggers inline error
    await user.click(within(formRegion).getByRole('button', { name: /add header/i }));
    const header1Name = within(formRegion).getByLabelText(/custom header 1 name/i);
    await user.click(header1Name);
    await user.paste('Content-Type');
    const header1Value = within(formRegion).getByLabelText(/custom header 1 value$/i);
    await user.click(header1Value);
    await user.paste('text/plain');

    await user.click(within(formRegion).getByRole('button', { name: /save channel/i }));
    expect(await within(formRegion).findByRole('alert')).toHaveTextContent(/reserved/i);

    // Fix to a valid header name
    await user.clear(header1Name);
    await user.click(header1Name);
    await user.paste('X-Team-Key');

    // Switch to Message Body -> Custom properties
    await user.click(within(formRegion).getByRole('tab', { name: /message body/i }));
    await user.click(within(formRegion).getByRole('button', { name: /custom properties/i }));
    expect(within(formRegion).getByLabelText(/property 1 json key/i)).toHaveValue('title');

    // Send draft test and verify custom_headers & payload_properties are sent
    await user.click(within(formRegion).getByRole('button', { name: /send test/i }));
    expect(await within(formRegion).findByText(/draft test delivered/i)).toBeInTheDocument();
    expect(draftBodies).toHaveLength(1);
    expect(draftBodies[0]).toMatchObject({
      custom_headers: [
        { name: 'X-Team-Key', value: 'text/plain', secret_id: null, value_prefix: null },
      ],
      payload_properties: [{ key: 'title', value_template: '{event_kind}: {summary}' }],
    });

    // Save channel and verify payload
    await user.click(within(formRegion).getByRole('button', { name: /save channel/i }));
    expect(await within(formRegion).findByText(/saved alert channel/i)).toBeInTheDocument();
    expect(createBodies).toHaveLength(1);
    expect(createBodies[0]).toMatchObject({
      name: 'Opsgenie Incident API',
      kind: 'generic_webhook',
      custom_headers: [
        { name: 'X-Team-Key', value: 'text/plain', secret_id: null, value_prefix: null },
      ],
      payload_properties: [{ key: 'title', value_template: '{event_kind}: {summary}' }],
    });
  });

  it('links custom header and payload property row errors via aria-invalid and aria-describedby', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'alerts');
    const formRegion = await screen.findByRole('region', { name: /new alert channel/i });

    await user.click(within(formRegion).getByRole('button', { name: /generic https/i }));
    const nameInput = within(formRegion).getByLabelText(/^name$/i);
    await user.click(nameInput);
    await user.paste('Webhook Error Links');
    const urlInput = within(formRegion).getByLabelText(/endpoint url/i);
    await user.click(urlInput);
    await user.paste('https://hooks.example.com/errors');

    // 1. Failing header name links error to name input
    await user.click(within(formRegion).getByRole('button', { name: /add header/i }));
    await user.click(within(formRegion).getByRole('button', { name: /save channel/i }));

    const headerName = within(formRegion).getByLabelText(/custom header 1 name/i);
    const headerValue = within(formRegion).getByLabelText(/custom header 1 value$/i);
    const nameErrorId = headerName.getAttribute('aria-describedby');
    expect(headerName).toHaveAttribute('aria-invalid', 'true');
    expect(nameErrorId).toBeTruthy();
    expect(document.getElementById(nameErrorId!)).toHaveTextContent(/header name is required/i);
    expect(headerValue).not.toHaveAttribute('aria-invalid', 'true');

    // 2. Failing plain header value links error to value input
    await user.click(headerName);
    await user.paste('X-Custom-Token');
    await user.click(within(formRegion).getByRole('button', { name: /save channel/i }));

    const valueErrorId = headerValue.getAttribute('aria-describedby');
    expect(headerName).not.toHaveAttribute('aria-invalid', 'true');
    expect(headerValue).toHaveAttribute('aria-invalid', 'true');
    expect(valueErrorId).toBeTruthy();
    expect(document.getElementById(valueErrorId!)).toHaveTextContent(
      /enter a value for header "x-custom-token"/i,
    );

    // 3. Failing secret header links error to secret select
    await user.selectOptions(
      within(formRegion).getByLabelText(/custom header 1 value source/i),
      'secret',
    );
    await user.click(within(formRegion).getByRole('button', { name: /save channel/i }));

    const headerSecret = within(formRegion).getByLabelText(/custom header 1 secret/i);
    const secretErrorId = headerSecret.getAttribute('aria-describedby');
    expect(headerSecret).toHaveAttribute('aria-invalid', 'true');
    expect(secretErrorId).toBeTruthy();
    expect(document.getElementById(secretErrorId!)).toHaveTextContent(
      /select a webhook_signing secret/i,
    );

    // 4. Failing secret header prefix links error to prefix input
    await user.selectOptions(headerSecret, SECRET_PAGERDUTY_WEBHOOK);
    const headerPrefix = within(formRegion).getByLabelText(/custom header 1 value prefix/i);
    await user.click(headerPrefix);
    await user.paste('Bearer\u0007 ');
    await user.click(within(formRegion).getByRole('button', { name: /save channel/i }));

    const prefixErrorId = headerPrefix.getAttribute('aria-describedby');
    expect(headerSecret).not.toHaveAttribute('aria-invalid', 'true');
    expect(headerPrefix).toHaveAttribute('aria-invalid', 'true');
    expect(prefixErrorId).toBeTruthy();
    expect(document.getElementById(prefixErrorId!)).toHaveTextContent(
      /prefix must not contain control characters/i,
    );

    // Fix prefix so header passes, then verify payload property key error link
    await user.clear(headerPrefix);
    await user.click(headerPrefix);
    await user.paste('Bearer ');

    await user.click(within(formRegion).getByRole('tab', { name: /message body/i }));
    await user.click(within(formRegion).getByRole('button', { name: /custom properties/i }));
    const propKey = within(formRegion).getByLabelText(/property 1 json key/i);
    await user.clear(propKey);
    await user.click(within(formRegion).getByRole('button', { name: /save channel/i }));

    const propErrorId = propKey.getAttribute('aria-describedby');
    expect(propKey).toHaveAttribute('aria-invalid', 'true');
    expect(propErrorId).toBeTruthy();
    expect(document.getElementById(propErrorId!)).toHaveTextContent(
      /json property key is required/i,
    );
  });

  it('defers cross-tab validation focus on Save channel and Send test until the target tab mounts', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'alerts');
    const formRegion = await screen.findByRole('region', { name: /new alert channel/i });

    await user.click(within(formRegion).getByRole('button', { name: /generic https/i }));
    const nameInput = within(formRegion).getByLabelText(/^name$/i);
    await user.click(nameInput);
    await user.paste('Cross Tab Focus Hook');
    const urlInput = within(formRegion).getByLabelText(/endpoint url/i);
    await user.click(urlInput);
    await user.paste('http://insecure.example.com/hook');

    // Switch to Message Body tab and submit -> switches to Settings & Headers and focuses URL
    await user.click(within(formRegion).getByRole('tab', { name: /message body/i }));
    await user.click(within(formRegion).getByRole('button', { name: /save channel/i }));

    await waitFor(() => {
      expect(within(formRegion).getByLabelText(/endpoint url/i)).toHaveFocus();
    });

    // Fix URL, add header with missing value, switch to Message Body, click Send test -> focuses header value
    const mountedUrlInput = within(formRegion).getByLabelText(/endpoint url/i);
    await user.clear(mountedUrlInput);
    await user.click(mountedUrlInput);
    await user.paste('https://hooks.example.com/cross-tab');
    await user.click(within(formRegion).getByRole('button', { name: /add header/i }));
    const headerName = within(formRegion).getByLabelText(/custom header 1 name/i);
    await user.click(headerName);
    await user.paste('X-Api-Key');

    await user.click(within(formRegion).getByRole('tab', { name: /message body/i }));
    await user.click(within(formRegion).getByRole('button', { name: /send test/i }));

    await waitFor(() => {
      expect(within(formRegion).getByLabelText(/custom header 1 value$/i)).toHaveFocus();
    });

    // Fix header value, create invalid property on Message Body, return to Settings & Headers, test Save & Send test
    const headerValue = within(formRegion).getByLabelText(/custom header 1 value$/i);
    await user.click(headerValue);
    await user.paste('token-123');

    await user.click(within(formRegion).getByRole('tab', { name: /message body/i }));
    await user.click(within(formRegion).getByRole('button', { name: /custom properties/i }));
    await user.clear(within(formRegion).getByLabelText(/property 1 json key/i));

    await user.click(within(formRegion).getByRole('tab', { name: /settings & headers/i }));
    await user.click(within(formRegion).getByRole('button', { name: /save channel/i }));
    await waitFor(() => {
      expect(within(formRegion).getByLabelText(/property 1 json key/i)).toHaveFocus();
    });

    await user.click(within(formRegion).getByRole('tab', { name: /settings & headers/i }));
    await user.click(within(formRegion).getByRole('button', { name: /send test/i }));
    await waitFor(() => {
      expect(within(formRegion).getByLabelText(/property 1 json key/i)).toHaveFocus();
    });
  });

  it('preserves focus via useFocusHandoff when removing custom header and payload property rows', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'alerts');
    const formRegion = await screen.findByRole('region', { name: /new alert channel/i });

    await user.click(within(formRegion).getByRole('button', { name: /generic https/i }));

    // Add 3 custom headers
    const addHeaderBtn = within(formRegion).getByRole('button', { name: /add header/i });
    await user.click(addHeaderBtn);
    await user.click(addHeaderBtn);
    await user.click(addHeaderBtn);

    const h1 = within(formRegion).getByLabelText(/custom header 1 name/i);
    await user.click(h1);
    await user.paste('X-First');
    const h2 = within(formRegion).getByLabelText(/custom header 2 name/i);
    await user.click(h2);
    await user.paste('X-Second');
    const h3 = within(formRegion).getByLabelText(/custom header 3 name/i);
    await user.click(h3);
    await user.paste('X-Third');

    // Remove middle -> focus moves to next row (X-Third)
    await user.click(within(formRegion).getByRole('button', { name: /remove header x-second/i }));
    await waitFor(() => {
      expect(within(formRegion).getByLabelText(/custom header 2 name/i)).toHaveValue('X-Third');
      expect(within(formRegion).getByLabelText(/custom header 2 name/i)).toHaveFocus();
    });

    // Remove last -> focus moves to previous row (X-First)
    await user.click(within(formRegion).getByRole('button', { name: /remove header x-third/i }));
    await waitFor(() => {
      expect(within(formRegion).getByLabelText(/custom header 1 name/i)).toHaveValue('X-First');
      expect(within(formRegion).getByLabelText(/custom header 1 name/i)).toHaveFocus();
    });

    // Remove last remaining -> focus moves to Add header button
    await user.click(within(formRegion).getByRole('button', { name: /remove header x-first/i }));
    await waitFor(() => {
      expect(addHeaderBtn).toHaveFocus();
    });

    // Payload properties handoff: next -> prev -> Add property
    await user.click(within(formRegion).getByRole('tab', { name: /message body/i }));
    await user.click(within(formRegion).getByRole('button', { name: /custom properties/i }));
    const addPropBtn = within(formRegion).getByRole('button', { name: /add property/i });
    await user.click(addPropBtn);
    await user.click(addPropBtn);

    const p2Key = within(formRegion).getByLabelText(/property 2 json key/i);
    await user.click(p2Key);
    await user.paste('severity');
    const p3Key = within(formRegion).getByLabelText(/property 3 json key/i);
    await user.click(p3Key);
    await user.paste('source');

    // Focus p2 value template first so removing p2 also clears lastFocusedPropInputRef
    await user.click(within(formRegion).getByLabelText(/property 2 value template/i));
    await user.click(within(formRegion).getByRole('button', { name: /remove property severity/i }));
    await waitFor(() => {
      expect(within(formRegion).getByLabelText(/property 2 json key/i)).toHaveValue('source');
      expect(within(formRegion).getByLabelText(/property 2 json key/i)).toHaveFocus();
    });

    await user.click(within(formRegion).getByRole('button', { name: /remove property source/i }));
    await waitFor(() => {
      expect(within(formRegion).getByLabelText(/property 1 json key/i)).toHaveValue('title');
      expect(within(formRegion).getByLabelText(/property 1 json key/i)).toHaveFocus();
    });

    await user.click(within(formRegion).getByRole('button', { name: /remove property title/i }));
    await waitFor(() => {
      expect(addPropBtn).toHaveFocus();
    });
  });

  it('wires InlineDisclosure for Live JSON preview and announces variable chip insertions with focus', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'alerts');
    const formRegion = await screen.findByRole('region', { name: /new alert channel/i });

    await user.click(within(formRegion).getByRole('button', { name: /generic https/i }));
    await user.click(within(formRegion).getByRole('tab', { name: /message body/i }));
    await user.click(within(formRegion).getByRole('button', { name: /custom properties/i }));

    // Persistent polite status region is mounted before the first chip click
    const chipStatus = within(formRegion).getByTestId('webhook-variable-chip-status');
    expect(chipStatus).toHaveAttribute('role', 'status');
    expect(chipStatus).toHaveAttribute('aria-live', 'polite');
    expect(chipStatus).toHaveAttribute('aria-atomic', 'true');
    expect(chipStatus).toHaveTextContent('');

    // Fallback insertion (no property value input focused yet) focuses row 1 value input and announces status
    await user.click(within(formRegion).getByRole('button', { name: '{severity}' }));
    await waitFor(() => {
      const prop1Val = within(formRegion).getByLabelText(/property 1 value template/i);
      expect(prop1Val).toHaveValue('{event_kind}: {summary}{severity}');
      expect(prop1Val).toHaveFocus();
    });
    expect(chipStatus).toHaveTextContent(/inserted \{severity\} into title/i);

    // Removing the only property clears lastFocusedPropInputRef; next chip click creates a row, focuses its value input, and announces status
    await user.click(within(formRegion).getByRole('button', { name: /remove property title/i }));
    await user.click(within(formRegion).getByRole('button', { name: '{resource_id}' }));
    await waitFor(() => {
      expect(within(formRegion).getByLabelText(/property 1 json key/i)).toHaveValue('resource_id');
      const createdVal = within(formRegion).getByLabelText(/property 1 value template/i);
      expect(createdVal).toHaveValue('{resource_id}');
      expect(createdVal).toHaveFocus();
    });
    expect(chipStatus).toHaveTextContent(/added property "resource_id" with \{resource_id\}/i);

    // Live JSON preview uses InlineDisclosure: aria-expanded, aria-controls, Escape close, focusFirstOnOpen={false}
    const previewToggle = within(formRegion).getByRole('button', { name: /live json preview/i });
    expect(previewToggle).toHaveAttribute('aria-expanded', 'true');
    const panelId = previewToggle.getAttribute('aria-controls');
    expect(panelId).toBeTruthy();
    const previewPanel = document.getElementById(panelId!);
    expect(previewPanel).not.toBeNull();
    expect(within(previewPanel!).getByTestId('webhook-live-json-preview')).toBeInTheDocument();

    previewToggle.focus();
    await user.keyboard('{Escape}');
    expect(previewToggle).toHaveAttribute('aria-expanded', 'false');
    expect(previewToggle).not.toHaveAttribute('aria-controls');
    expect(within(formRegion).queryByTestId('webhook-live-json-preview')).not.toBeInTheDocument();
    expect(previewToggle).toHaveFocus();

    // Re-opening keeps focus on the toggle button instead of moving into read-only <pre>
    await user.click(previewToggle);
    expect(previewToggle).toHaveAttribute('aria-expanded', 'true');
    expect(previewToggle).toHaveAttribute('aria-controls');
    expect(within(formRegion).getByTestId('webhook-live-json-preview')).toBeInTheDocument();
    expect(previewToggle).toHaveFocus();
  });

  it('locks target type, endpoint URL, and secret-backed custom headers for non-admins while keeping plain headers editable', async () => {
    const user = userEvent.setup();
    const patchBodies: Array<Record<string, unknown>> = [];
    const headerSecretChannel = {
      id: '00000000-0000-4000-8020-000000000077',
      name: 'Header-Auth Security Webhook',
      kind: 'generic_webhook' as const,
      url: 'https://events.pagerduty.example.com/v2/enqueue',
      recipients: [],
      events: ['run_failed'],
      pipeline_ids: [],
      environments: [],
      enabled: true,
      secret_id: null,
      custom_headers: [
        {
          name: 'Authorization',
          value: null,
          secret_id: SECRET_PAGERDUTY_WEBHOOK,
          value_prefix: 'Bearer ',
        },
        {
          name: 'X-Environment',
          value: 'prod-analytics',
          secret_id: null,
          value_prefix: null,
        },
      ],
      payload_properties: [],
      created_at: '2026-12-01T10:00:00Z',
      updated_at: '2026-12-01T10:00:00Z',
    };

    server.use(
      http.get(`${API_BASE}/notifications/channels`, () =>
        HttpResponse.json([headerSecretChannel]),
      ),
      http.patch(`${API_BASE}/notifications/channels/:id`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        patchBodies.push(body);
        return HttpResponse.json({
          ...headerSecretChannel,
          ...body,
          updated_at: '2026-12-26T00:00:00Z',
        });
      }),
    );

    // Operator (no keys:read, no keys:manage) editing a webhook with ONLY a header secret (secret_id: null)
    renderAppAs('riley.operator', 'alerts');
    const channelsRegion = await screen.findByRole('region', {
      name: /configured alert channels/i,
    });
    const card = (await within(channelsRegion).findByText('Header-Auth Security Webhook')).closest(
      'li',
    )!;
    await user.click(
      within(card).getByRole('button', { name: /^edit header-auth security webhook$/i }),
    );

    const editForm = screen.getByRole('region', { name: /edit alert channel/i });
    expect(within(editForm).getByRole('button', { name: /slack webhook/i })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(within(editForm).getByRole('button', { name: /generic https/i })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(within(editForm).getByRole('button', { name: /^email$/i })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(within(editForm).getByText(/target type requires/i)).toHaveTextContent(
      /signing or header secret is bound/i,
    );
    expect(within(editForm).getByLabelText(/endpoint url/i)).toBeDisabled();
    expect(within(editForm).getByText(/endpoint url requires/i)).toHaveTextContent(
      /signing or header secret is bound/i,
    );

    // Secret-backed custom header row controls are all locked
    expect(within(editForm).getByLabelText(/custom header 1 name/i)).toBeDisabled();
    expect(within(editForm).getByLabelText(/custom header 1 value source/i)).toBeDisabled();
    expect(within(editForm).getByLabelText(/custom header 1 value prefix/i)).toBeDisabled();
    expect(within(editForm).getByLabelText(/custom header 1 secret id/i)).toBeDisabled();
    expect(
      within(editForm).getByRole('button', { name: /remove header authorization/i }),
    ).toHaveAttribute('aria-disabled', 'true');
    expect(
      within(editForm).getByText(/modifying secret-backed headers requires/i),
    ).toHaveTextContent(/keys:manage.*admin role/i);

    // Plain custom header row remains editable and removable, but its Secret mode option is disabled
    const plainNameInput = within(editForm).getByLabelText(/custom header 2 name/i);
    const plainModeSelect = within(editForm).getByLabelText(/custom header 2 value source/i);
    const plainValueInput = within(editForm).getByLabelText(/custom header 2 value$/i);
    expect(plainNameInput).toBeEnabled();
    expect(plainModeSelect).toBeEnabled();
    expect(plainValueInput).toBeEnabled();
    expect(within(plainModeSelect).getByRole('option', { name: /^secret$/i })).toBeDisabled();
    expect(
      within(editForm).getByRole('button', { name: /remove header x-environment/i }),
    ).toBeEnabled();

    // Operator can still edit the plain header value and save the channel
    await user.clear(plainValueInput);
    await user.type(plainValueInput, 'staging-analytics');
    await user.click(within(editForm).getByRole('button', { name: /update channel/i }));
    expect(
      await within(editForm).findByText(/updated alert channel "header-auth security webhook"/i),
    ).toBeInTheDocument();
    expect(patchBodies).toHaveLength(1);
    expect(patchBodies[0]).toMatchObject({
      custom_headers: [
        {
          name: 'Authorization',
          value: null,
          secret_id: SECRET_PAGERDUTY_WEBHOOK,
          value_prefix: 'Bearer ',
        },
        {
          name: 'X-Environment',
          value: 'staging-analytics',
          secret_id: null,
          value_prefix: null,
        },
      ],
    });
  });

  it('shows QueryBackedSelect error banner with Retry and fallback UUID input on custom header secrets, and locks inline creation to webhook_signing', async () => {
    const user = userEvent.setup();
    let failKeys = true;

    server.use(
      http.get(`${API_BASE}/keys`, ({ request }) => {
        if (failKeys) {
          return HttpResponse.json(
            { error: { code: 'internal_error', message: 'Key catalog temporarily unavailable' } },
            { status: 500 },
          );
        }
        return HttpResponse.json([
          {
            id: SECRET_PAGERDUTY_WEBHOOK,
            name: 'pagerduty-hmac-secret',
            purpose: 'webhook_signing',
            version: 2,
            created_at: '2026-12-01T10:00:00Z',
            updated_at: '2026-12-01T10:00:00Z',
            url: request.url,
          },
        ]);
      }),
      http.get(`${API_BASE}/notifications/channels`, () =>
        HttpResponse.json([
          {
            id: '00000000-0000-4000-8020-000000000088',
            name: 'Retryable Header Webhook',
            kind: 'generic_webhook',
            url: 'https://hooks.example.com/retryable',
            recipients: [],
            events: ['run_failed'],
            pipeline_ids: [],
            environments: [],
            enabled: true,
            secret_id: null,
            custom_headers: [
              {
                name: 'Authorization',
                value: null,
                secret_id: SECRET_PAGERDUTY_WEBHOOK,
                value_prefix: 'Bearer ',
              },
            ],
            payload_properties: [],
            created_at: '2026-12-01T10:00:00Z',
            updated_at: '2026-12-01T10:00:00Z',
          },
        ]),
      ),
    );

    renderAppAs('casey.admin', 'alerts');

    const channelsRegion = await screen.findByRole('region', {
      name: /configured alert channels/i,
    });
    const card = (await within(channelsRegion).findByText('Retryable Header Webhook')).closest(
      'li',
    )!;
    await user.click(
      within(card).getByRole('button', { name: /^edit retryable header webhook$/i }),
    );

    const editForm = screen.getByRole('region', { name: /edit alert channel/i });
    // Fallback UUID TextInput preserves the bound secret ID while keysQuery is in error state
    expect(
      await within(editForm).findByText(/could not load webhook secrets/i),
    ).toBeInTheDocument();
    const fallbackInput = within(editForm).getByLabelText(/custom header 1 secret/i);
    expect(fallbackInput.tagName).toBe('INPUT');
    expect(fallbackInput).toHaveValue(SECRET_PAGERDUTY_WEBHOOK);

    // Clicking Retry recovers the QueryBackedSelect dropdown
    failKeys = false;
    const retryButtons = within(editForm).getAllByRole('button', { name: /retry/i });
    await user.click(retryButtons.at(-1)!);

    await waitFor(() => {
      const recoveredSelect = within(editForm).getByLabelText(/custom header 1 secret/i);
      expect(recoveredSelect.tagName).toBe('SELECT');
      expect(
        within(recoveredSelect).getByRole('option', { name: /pagerduty-hmac-secret \(v2\)/i }),
      ).toBeInTheDocument();
    });

    // Clicking "+ New Secret for this header" locks CreateSecretDialog purpose to webhook_signing
    await user.click(
      within(editForm).getByRole('button', { name: /\+ new secret for this header/i }),
    );
    const dialog = screen.getByRole('dialog');
    const purposeSelect = within(dialog).getByLabelText(/purpose/i);
    expect(purposeSelect).toHaveValue('webhook_signing');
    expect(within(purposeSelect).getAllByRole('option')).toHaveLength(1);

    await user.type(within(dialog).getByLabelText(/secret name/i), 'header-bearer-token');
    await user.type(within(dialog).getByLabelText(/secret value/i), 'tok_inline_header_secret');
    await user.click(within(dialog).getByRole('button', { name: /save secret/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    await waitFor(() => {
      expect(within(editForm).getByLabelText(/custom header 1 secret/i)).not.toHaveValue(
        SECRET_PAGERDUTY_WEBHOOK,
      );
    });
  });

  it('defers cross-tab validation focus until tab mounts and rejects empty custom payload lists', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'alerts');

    const formRegion = await screen.findByRole('region', { name: /new alert channel/i });
    await user.click(within(formRegion).getByRole('button', { name: /generic https/i }));
    await user.type(within(formRegion).getByLabelText(/^name$/i), 'Cross-Tab Focus Webhook');
    await user.type(
      within(formRegion).getByLabelText(/endpoint url/i),
      'http://insecure.example.com',
    );

    // Switch to Message Body tab while URL is invalid, then submit -> switches back and focuses URL
    await user.click(within(formRegion).getByRole('tab', { name: /message body/i }));
    await user.click(within(formRegion).getByRole('button', { name: /save channel/i }));

    await waitFor(() => {
      expect(within(formRegion).getByRole('tab', { name: /settings & headers/i })).toHaveAttribute(
        'aria-selected',
        'true',
      );
      expect(document.activeElement).toBe(within(formRegion).getByLabelText(/endpoint url/i));
    });

    // Fix URL to valid https://
    const urlInput = within(formRegion).getByLabelText(/endpoint url/i);
    await user.clear(urlInput);
    await user.type(urlInput, 'https://secure.example.com/hook');

    // Switch to Message Body -> Custom properties -> remove the default row so list is empty
    await user.click(within(formRegion).getByRole('tab', { name: /message body/i }));
    await user.click(within(formRegion).getByRole('button', { name: /custom properties/i }));
    await user.click(within(formRegion).getByRole('button', { name: /remove property title/i }));

    // Switch back to Settings & Headers and trigger Send test -> switches to Message Body, shows alert, focuses Add property
    await user.click(within(formRegion).getByRole('tab', { name: /settings & headers/i }));
    await user.click(within(formRegion).getByRole('button', { name: /send test/i }));

    await waitFor(() => {
      expect(within(formRegion).getByRole('tab', { name: /message body/i })).toHaveAttribute(
        'aria-selected',
        'true',
      );
      expect(within(formRegion).getByRole('alert')).toHaveTextContent(
        /add at least one custom json property/i,
      );
      expect(document.activeElement).toBe(
        within(formRegion).getByRole('button', { name: /add property/i }),
      );
    });

    // Save channel also rejects empty custom payload and keeps focus on Add property
    await user.click(within(formRegion).getByRole('button', { name: /save channel/i }));
    expect(within(formRegion).getByRole('alert')).toHaveTextContent(
      /add at least one custom json property/i,
    );
    expect(document.activeElement).toBe(
      within(formRegion).getByRole('button', { name: /add property/i }),
    );

    // Adding a property clears the alert; leaving key blank and saving from Settings tab focuses the key input
    await user.click(within(formRegion).getByRole('button', { name: /add property/i }));
    expect(within(formRegion).queryByRole('alert')).not.toBeInTheDocument();

    await user.click(within(formRegion).getByRole('tab', { name: /settings & headers/i }));
    await user.click(within(formRegion).getByRole('button', { name: /save channel/i }));
    await waitFor(() => {
      expect(within(formRegion).getByRole('tab', { name: /message body/i })).toHaveAttribute(
        'aria-selected',
        'true',
      );
      expect(document.activeElement).toBe(
        within(formRegion).getByLabelText(/property 1 json key/i),
      );
    });

    // Manual tab switch back to Settings & Headers does not steal focus to a stale element
    const settingsTab = within(formRegion).getByRole('tab', { name: /settings & headers/i });
    await user.click(settingsTab);
    expect(document.activeElement).toBe(settingsTab);
  });

  it('preserves existing name and events validation errors across draft-test failure and success', async () => {
    const user = userEvent.setup();
    const draftBodies: Array<Record<string, unknown>> = [];

    server.use(
      http.post(`${API_BASE}/notifications/channels/test`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        draftBodies.push(body);
        return HttpResponse.json({
          status: 'delivered',
          channel_kind: body.kind,
          event_kind: 'run_failed',
          http_status: 200,
          latency_ms: 25,
          error_detail: null,
          request_payload_preview: null,
          response_body_snippet: 'ok',
          tested_at: '2026-12-25T16:00:00Z',
        });
      }),
    );

    renderAppAs('casey.admin', 'alerts');
    const formRegion = await screen.findByRole('region', { name: /new alert channel/i });

    await user.click(within(formRegion).getByRole('button', { name: /generic https/i }));

    // Uncheck default events so both name and events fail save validation
    await user.click(within(formRegion).getByLabelText(/run failed/i));
    await user.click(within(formRegion).getByLabelText(/^breaking schema drift/i));

    // Trigger save validation with empty name, empty URL, and no events
    await user.click(within(formRegion).getByRole('button', { name: /save channel/i }));
    expect(await within(formRegion).findByText('Channel name is required.')).toBeInTheDocument();
    expect(
      within(formRegion).getByText(
        'Endpoint URL must start with https:// (plain HTTP is blocked in production).',
      ),
    ).toBeInTheDocument();
    expect(
      within(formRegion).getByText('Select at least one subscribed event.'),
    ).toBeInTheDocument();

    // Trigger draft-test validation failure (invalid http:// URL) -> keeps name & events errors
    const urlInput = within(formRegion).getByLabelText(/endpoint url/i);
    await user.click(urlInput);
    await user.paste('http://insecure.example.com/hook');
    await user.click(within(formRegion).getByRole('button', { name: /send test/i }));

    expect(
      within(formRegion).getByText(
        'Endpoint URL must start with https:// (plain HTTP is blocked in production).',
      ),
    ).toBeInTheDocument();
    expect(within(formRegion).getByText('Channel name is required.')).toBeInTheDocument();
    expect(
      within(formRegion).getByText('Select at least one subscribed event.'),
    ).toBeInTheDocument();
    expect(draftBodies).toHaveLength(0);

    // Fix URL and send draft test -> clears URL error, succeeds, and still keeps name & events errors
    await user.clear(urlInput);
    await user.click(urlInput);
    await user.paste('https://hooks.example.com/unbak-alerts');
    await user.click(within(formRegion).getByRole('button', { name: /send test/i }));

    expect(await within(formRegion).findByText(/draft test delivered/i)).toBeInTheDocument();
    expect(draftBodies).toHaveLength(1);
    expect(
      within(formRegion).queryByText(
        'Endpoint URL must start with https:// (plain HTTP is blocked in production).',
      ),
    ).not.toBeInTheDocument();
    expect(within(formRegion).getByText('Channel name is required.')).toBeInTheDocument();
    expect(
      within(formRegion).getByText('Select at least one subscribed event.'),
    ).toBeInTheDocument();
  });

  it('focuses the first event checkbox and propagates aria-invalid and aria-describedby to primary and disclosed event checkboxes', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'alerts');
    const formRegion = await screen.findByRole('region', { name: /new alert channel/i });

    const nameInput = within(formRegion).getByLabelText(/^name$/i);
    await user.click(nameInput);
    await user.paste('Slack Ops Alerts');
    const urlInput = within(formRegion).getByLabelText(/webhook url|endpoint url/i);
    await user.click(urlInput);
    await user.paste('https://hooks.slack.com/services/T000/B000/XXX');

    const eventsGroup = within(formRegion).getByRole('group', { name: /^events$/i });
    const runFailed = within(eventsGroup).getByRole('checkbox', { name: /run failed/i });
    const schemaDrift = within(eventsGroup).getByRole('checkbox', {
      name: /^breaking schema drift/i,
    });
    await user.click(runFailed);
    await user.click(schemaDrift);

    await user.click(within(formRegion).getByRole('button', { name: /save channel/i }));

    const alert = within(eventsGroup).getByRole('alert');
    expect(alert).toHaveAttribute('id', 'notif-events-error');
    expect(alert).toHaveTextContent('Select at least one subscribed event.');
    expect(eventsGroup).not.toHaveAttribute('aria-invalid');
    expect(eventsGroup).toHaveAttribute('aria-describedby', 'notif-events-error');

    const primaryCheckboxes = within(eventsGroup).getAllByRole('checkbox');
    expect(primaryCheckboxes.length).toBeGreaterThan(0);
    expect(primaryCheckboxes[0]).toHaveFocus();
    for (const cb of primaryCheckboxes) {
      expect(cb).toHaveAttribute('aria-invalid', 'true');
      expect(cb).toHaveAttribute('aria-describedby', 'notif-events-error');
    }

    // Disclosing additional events exposes the same error attributes on newly revealed checkboxes.
    await user.click(within(eventsGroup).getByRole('button', { name: /show more events/i }));
    const allEventCheckboxes = within(eventsGroup).getAllByRole('checkbox');
    expect(allEventCheckboxes.length).toBeGreaterThan(primaryCheckboxes.length);
    for (const cb of allEventCheckboxes) {
      expect(cb).toHaveAttribute('aria-invalid', 'true');
      expect(cb).toHaveAttribute('aria-describedby', 'notif-events-error');
    }

    // Selecting an event clears the validation error and checkbox ARIA attributes.
    await user.click(runFailed);
    expect(within(eventsGroup).queryByRole('alert')).not.toBeInTheDocument();
    expect(eventsGroup).not.toHaveAttribute('aria-describedby');
    for (const cb of allEventCheckboxes) {
      expect(cb).not.toHaveAttribute('aria-invalid');
      expect(cb).not.toHaveAttribute('aria-describedby');
    }
  });

  it('renders auto-paused and deleted-pipeline warning badges, exposes Other subscribed events, and removes deleted pipelines cleanly', async () => {
    const user = userEvent.setup();
    const channelId = '00000000-0000-4000-8020-000000000199';
    const deletedPipelineId = 'f4a9c210-0000-4000-8000-000000000001';
    let currentChannel = {
      id: channelId,
      name: 'Prod Failure Alerts',
      kind: 'slack_webhook' as const,
      url: 'https://hooks.slack.com/services/T000/B000/XXXX',
      recipients: [],
      events: ['run_failed', 'worker_fleet_updated'],
      pipeline_ids: [deletedPipelineId],
      environments: ['prod-analytics'],
      enabled: false,
      auto_paused_reason: 'scoped_pipeline_deleted' as string | null,
      secret_id: null,
      custom_headers: [],
      payload_properties: [],
      created_at: '2026-12-01T10:00:00Z',
      updated_at: '2026-12-01T10:05:00Z',
    };
    const patchBodies: Record<string, unknown>[] = [];

    server.use(
      http.get(`${API_BASE}/notifications/channels`, () => HttpResponse.json([currentChannel])),
      http.patch(`${API_BASE}/notifications/channels/${channelId}`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        patchBodies.push(body);
        currentChannel = {
          ...currentChannel,
          name: (body.name as string | undefined) ?? currentChannel.name,
          events: (body.events as string[] | undefined) ?? currentChannel.events,
          pipeline_ids: (body.pipeline_ids as string[] | undefined) ?? currentChannel.pipeline_ids,
          enabled: (body.enabled as boolean | undefined) ?? currentChannel.enabled,
          auto_paused_reason: body.enabled === true ? null : currentChannel.auto_paused_reason,
          updated_at: '2026-12-01T10:10:00Z',
        };
        return HttpResponse.json(currentChannel);
      }),
    );

    renderAppAs('casey.admin', 'alerts');

    const channelsRegion = await screen.findByRole('region', {
      name: /configured alert channels/i,
    });
    expect(await within(channelsRegion).findByText('Prod Failure Alerts')).toBeInTheDocument();
    expect(
      within(channelsRegion).getByText('Auto-paused: scoped pipeline deleted'),
    ).toBeInTheDocument();
    expect(await within(channelsRegion).findByText(/deleted pipeline \(/i)).toBeInTheDocument();
    expect(within(channelsRegion).getByText('f4a9c210')).toBeInTheDocument();
    expect(within(channelsRegion).queryByText('pipeline:f4a9c210')).not.toBeInTheDocument();
    expect(within(channelsRegion).getByText('Worker fleet updated')).toBeInTheDocument();

    // Open Edit Alert Channel form
    await user.click(
      within(channelsRegion).getByRole('button', { name: /^edit prod failure alerts$/i }),
    );
    const editForm = screen.getByRole('region', { name: /edit alert channel/i });

    // Other subscribed events subsection shows the extra backend event kind as a checked checkbox
    expect(within(editForm).getByText('Other subscribed events (1)')).toBeInTheDocument();
    const extraEventCheckbox = within(editForm).getByRole('checkbox', {
      name: /worker fleet updated/i,
    });
    expect(extraEventCheckbox).toBeChecked();
    await user.click(extraEventCheckbox);
    expect(extraEventCheckbox).not.toBeChecked();
    expect(within(editForm).getByText('Other subscribed events (0)')).toBeInTheDocument();

    // Deleted pipeline callout appears above live checklist and supports bulk removal
    expect(within(editForm).getByText('1 deleted pipeline in scope')).toBeInTheDocument();
    expect(
      within(editForm).queryByRole('button', { name: /clear pipeline scope/i }),
    ).not.toBeInTheDocument();
    expect(
      within(editForm).queryByText(/clearing these scopes lets this channel match all pipelines/i),
    ).not.toBeInTheDocument();
    await user.click(within(editForm).getByRole('button', { name: /remove deleted pipelines/i }));
    expect(within(editForm).queryByText('1 deleted pipeline in scope')).not.toBeInTheDocument();

    await user.click(within(editForm).getByRole('button', { name: /update channel/i }));
    expect(
      await within(editForm).findByText(/updated alert channel "prod failure alerts"/i),
    ).toBeInTheDocument();

    expect(patchBodies).toHaveLength(1);
    expect(patchBodies[0]).toMatchObject({
      events: ['run_failed'],
      pipeline_ids: [],
    });
  });

  it('allows operators without catalog:read to view preserved scope chips, clear pipeline scope, and save edits', async () => {
    const user = userEvent.setup();
    const baseSession = issueMockSession('casey.admin');
    const noCatalogSession = {
      ...baseSession,
      user: {
        ...baseSession.user,
        permissions: baseSession.user.permissions.filter((perm) => perm !== 'catalog:read'),
      },
    };
    const channelId = '00000000-0000-4000-8020-000000000201';
    const preservedPipelineId = 'd1e2f3a4-0000-4000-8000-000000000002';
    let currentChannel = {
      id: channelId,
      name: 'No Catalog Ops Channel',
      kind: 'slack_webhook' as const,
      url: 'https://hooks.slack.com/services/T000/B000/NOCAT',
      recipients: [],
      events: ['run_failed'],
      pipeline_ids: [preservedPipelineId],
      environments: [],
      enabled: true,
      secret_id: null,
      custom_headers: [],
      payload_properties: [],
      created_at: '2026-12-01T10:00:00Z',
      updated_at: '2026-12-01T10:05:00Z',
    };
    const patchBodies: Record<string, unknown>[] = [];

    server.use(
      http.get(`${API_BASE}/notifications/channels`, () => HttpResponse.json([currentChannel])),
      http.patch(`${API_BASE}/notifications/channels/${channelId}`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        patchBodies.push(body);
        currentChannel = {
          ...currentChannel,
          name: (body.name as string | undefined) ?? currentChannel.name,
          pipeline_ids: (body.pipeline_ids as string[] | undefined) ?? currentChannel.pipeline_ids,
          updated_at: '2026-12-01T10:10:00Z',
        };
        return HttpResponse.json(currentChannel);
      }),
    );

    render(<App initialScreen="alerts" initialSession={noCatalogSession} />);

    const channelsRegion = await screen.findByRole('region', {
      name: /configured alert channels/i,
    });
    expect(await within(channelsRegion).findByText('No Catalog Ops Channel')).toBeInTheDocument();
    expect(within(channelsRegion).getByText(/scoped pipeline \(/i)).toBeInTheDocument();
    expect(within(channelsRegion).getByText('d1e2f3a4')).toBeInTheDocument();

    await user.click(
      within(channelsRegion).getByRole('button', { name: /^edit no catalog ops channel$/i }),
    );
    const editForm = screen.getByRole('region', { name: /edit alert channel/i });

    expect(within(editForm).getByText('1 preserved pipeline in scope')).toBeInTheDocument();
    expect(
      within(editForm).getByText('Clearing these scopes lets this channel match all pipelines.'),
    ).toBeInTheDocument();
    expect(
      within(editForm).queryByRole('button', { name: /remove deleted pipelines/i }),
    ).not.toBeInTheDocument();
    expect(
      within(editForm).getByRole('button', { name: /remove scoped pipeline d1e2f3a4/i }),
    ).toBeInTheDocument();

    // Clear the preserved pipeline scope and rename the channel
    await user.click(within(editForm).getByRole('button', { name: /clear pipeline scope/i }));
    expect(within(editForm).queryByText('1 preserved pipeline in scope')).not.toBeInTheDocument();
    expect(
      within(editForm).queryByText('Clearing these scopes lets this channel match all pipelines.'),
    ).not.toBeInTheDocument();

    const nameInput = within(editForm).getByLabelText(/^name$/i);
    await user.clear(nameInput);
    await user.click(nameInput);
    await user.paste('No Catalog Ops Renamed');
    await user.click(within(editForm).getByRole('button', { name: /update channel/i }));

    expect(
      await within(editForm).findByText(/updated alert channel "no catalog ops renamed"/i),
    ).toBeInTheDocument();
    expect(patchBodies).toHaveLength(1);
    expect(patchBodies[0]).toMatchObject({
      name: 'No Catalog Ops Renamed',
      pipeline_ids: [],
    });
  });

  it('preserves focus on SMTP Retry while refetching and across repeated failures', async () => {
    const user = userEvent.setup();
    let smtpPhase: 'initial-fail' | 'retry-fail' | 'retry-succeed' = 'initial-fail';
    let retryFailAttempts = 0;
    let releaseRetryFail!: () => void;
    const retryFailGate = new Promise<void>((resolve) => {
      releaseRetryFail = resolve;
    });
    let releaseRetrySucceed!: () => void;
    const retrySucceedGate = new Promise<void>((resolve) => {
      releaseRetrySucceed = resolve;
    });

    server.use(
      http.get(`${API_BASE}/notifications/smtp`, async () => {
        if (smtpPhase === 'initial-fail') {
          return HttpResponse.json({ error: 'smtp store unavailable' }, { status: 500 });
        }
        if (smtpPhase === 'retry-fail') {
          retryFailAttempts += 1;
          await retryFailGate;
          return HttpResponse.json({ error: 'smtp store still unavailable' }, { status: 500 });
        }
        await retrySucceedGate;
        return HttpResponse.json({
          configured: true,
          host: 'smtp.corp.example.com',
          port: 587,
          tls_mode: 'starttls',
          from_address: 'alerts@unbak.example.com',
          username: 'alerts-relay',
          secret_id: null,
        });
      }),
    );

    renderAppAs('casey.admin', 'alerts');

    const smtpRegion = await screen.findByRole('region', { name: /workspace smtp relay/i });
    const retryBtn = await within(smtpRegion).findByRole('button', { name: /^retry$/i });
    const configureBtn = within(smtpRegion).getByRole('button', { name: /configure smtp/i });

    smtpPhase = 'retry-fail';
    await user.click(retryBtn);

    await waitFor(() => {
      expect(retryBtn).toHaveAttribute('aria-disabled', 'true');
      expect(retryBtn).toHaveAttribute('aria-busy', 'true');
    });
    expect(retryBtn).not.toBeDisabled();
    expect(retryBtn).toHaveTextContent('Retrying…');
    expect(retryBtn).toHaveFocus();
    expect(document.activeElement).toBe(retryBtn);

    // Duplicate click while soft-disabled does not trigger another fetch.
    await user.click(retryBtn);
    expect(retryFailAttempts).toBe(1);

    // Failing again keeps focus on Retry.
    releaseRetryFail();
    await waitFor(() => {
      expect(retryBtn).not.toHaveAttribute('aria-disabled');
      expect(retryBtn).not.toHaveAttribute('aria-busy');
    });
    expect(retryBtn).toHaveTextContent('Retry');
    expect(retryBtn).toHaveFocus();

    // Succeeding on the next retry restores focus to Configure SMTP.
    smtpPhase = 'retry-succeed';
    await user.click(retryBtn);
    await waitFor(() => {
      expect(retryBtn).toHaveAttribute('aria-busy', 'true');
    });
    expect(retryBtn).toHaveFocus();
    releaseRetrySucceed();

    expect(await within(smtpRegion).findByText(/^configured$/i)).toBeInTheDocument();
    await waitFor(() => {
      expect(configureBtn).toBeEnabled();
      expect(configureBtn).toHaveFocus();
    });
  });

  it('preserves focus with soft-disabled states across Test SMTP, channel Switch, Send test, draft Send test, Save channel, and Refresh', async () => {
    const user = userEvent.setup();
    const channelId = '00000000-0000-4000-8020-000000000077';
    let channelRecord = {
      id: channelId,
      name: 'Ops Slack Focus Channel',
      kind: 'slack_webhook' as const,
      url: 'https://hooks.slack.com/services/T000/B000/FOCUS',
      recipients: [],
      events: ['run_failed'],
      pipeline_ids: [],
      environments: [],
      enabled: true,
      secret_id: null,
      custom_headers: [],
      payload_properties: [],
      created_at: '2026-12-01T10:00:00Z',
      updated_at: '2026-12-01T10:05:00Z',
    };

    let releaseSmtpTest!: () => void;
    const smtpTestGate = new Promise<void>((resolve) => {
      releaseSmtpTest = resolve;
    });
    let releaseToggle!: () => void;
    const toggleGate = new Promise<void>((resolve) => {
      releaseToggle = resolve;
    });
    let releaseChannelTest!: () => void;
    const channelTestGate = new Promise<void>((resolve) => {
      releaseChannelTest = resolve;
    });
    let releaseDraftTest!: () => void;
    const draftTestGate = new Promise<void>((resolve) => {
      releaseDraftTest = resolve;
    });
    let releaseCreate!: () => void;
    const createGate = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    let gateDeliveriesRefresh = false;
    let releaseDeliveriesRefresh!: () => void;
    const deliveriesRefreshGate = new Promise<void>((resolve) => {
      releaseDeliveriesRefresh = resolve;
    });

    let smtpTestCount = 0;
    let toggleCount = 0;
    let channelTestCount = 0;
    let draftTestCount = 0;
    let createCount = 0;
    let gatedDeliveriesRefreshCount = 0;

    server.use(
      http.get(`${API_BASE}/notifications/smtp`, () =>
        HttpResponse.json({
          configured: true,
          host: 'smtp.corp.example.com',
          port: 587,
          tls_mode: 'starttls',
          from_address: 'alerts@unbak.example.com',
          username: 'alerts-relay',
          secret_id: null,
        }),
      ),
      http.post(`${API_BASE}/notifications/smtp/test`, async () => {
        smtpTestCount += 1;
        await smtpTestGate;
        return HttpResponse.json({ ok: true, message: 'SMTP 250 OK' });
      }),
      http.get(`${API_BASE}/notifications/channels`, () => HttpResponse.json([channelRecord])),
      http.patch(`${API_BASE}/notifications/channels/${channelId}`, async ({ request }) => {
        toggleCount += 1;
        const body = (await request.json()) as { enabled?: boolean };
        await toggleGate;
        channelRecord = {
          ...channelRecord,
          enabled: body.enabled ?? channelRecord.enabled,
          updated_at: '2026-12-01T10:06:00Z',
        };
        return HttpResponse.json(channelRecord);
      }),
      http.post(`${API_BASE}/notifications/channels/${channelId}/test`, async () => {
        channelTestCount += 1;
        await channelTestGate;
        return HttpResponse.json({
          id: '00000000-0000-4000-8021-000000000077',
          channel_id: channelId,
          channel_name: channelRecord.name,
          event_kind: 'test',
          status: 'delivered',
          http_status: 200,
          created_at: '2026-12-01T10:07:00Z',
        });
      }),
      http.post(`${API_BASE}/notifications/channels/test`, async () => {
        draftTestCount += 1;
        await draftTestGate;
        return HttpResponse.json({
          status: 'delivered',
          http_status: 200,
          message: 'Draft test delivered',
        });
      }),
      http.post(`${API_BASE}/notifications/channels`, async ({ request }) => {
        createCount += 1;
        const body = (await request.json()) as { name: string; url: string };
        await createGate;
        return HttpResponse.json(
          {
            ...channelRecord,
            id: '00000000-0000-4000-8020-000000000078',
            name: body.name,
            url: body.url,
          },
          { status: 201 },
        );
      }),
      http.get(`${API_BASE}/notifications/deliveries`, async () => {
        if (gateDeliveriesRefresh) {
          gatedDeliveriesRefreshCount += 1;
          await deliveriesRefreshGate;
        }
        return HttpResponse.json([]);
      }),
    );

    renderAppAs('casey.admin', 'alerts');

    const smtpRegion = await screen.findByRole('region', { name: /workspace smtp relay/i });
    const channelsRegion = await screen.findByRole('region', {
      name: /configured alert channels/i,
    });
    const formRegion = screen.getByRole('region', { name: /new alert channel/i });
    const deliveriesRegion = screen.getByRole('region', {
      name: /^recent notification deliveries$/i,
    });
    expect(await within(channelsRegion).findByText('Ops Slack Focus Channel')).toBeInTheDocument();

    // 1. Status strip Test SMTP
    const testSmtpBtn = await within(smtpRegion).findByRole('button', { name: /^test smtp$/i });
    await user.click(testSmtpBtn);
    await waitFor(() => {
      expect(testSmtpBtn).toHaveAttribute('aria-disabled', 'true');
      expect(testSmtpBtn).toHaveAttribute('aria-busy', 'true');
    });
    expect(testSmtpBtn).not.toBeDisabled();
    expect(testSmtpBtn).toHaveTextContent('Testing…');
    expect(document.activeElement).toBe(testSmtpBtn);
    await user.click(testSmtpBtn);
    expect(smtpTestCount).toBe(1);
    releaseSmtpTest();
    await waitFor(() => {
      expect(testSmtpBtn).not.toHaveAttribute('aria-busy');
    });

    // 2. Per-channel Switch
    const toggleSwitch = within(channelsRegion).getByRole('switch', {
      name: 'Enable Ops Slack Focus Channel',
    });
    await user.click(toggleSwitch);
    await waitFor(() => {
      expect(toggleSwitch).toHaveAttribute('aria-disabled', 'true');
      expect(toggleSwitch).toHaveAttribute('aria-busy', 'true');
    });
    expect(toggleSwitch).not.toBeDisabled();
    expect(document.activeElement).toBe(toggleSwitch);
    await user.click(toggleSwitch);
    expect(toggleCount).toBe(1);
    releaseToggle();
    await waitFor(() => {
      expect(toggleSwitch).not.toHaveAttribute('aria-busy');
    });

    // 3. Per-channel Send test
    const rowSendTestBtn = within(channelsRegion).getByRole('button', {
      name: 'Send test for Ops Slack Focus Channel',
    });
    await user.click(rowSendTestBtn);
    await waitFor(() => {
      expect(rowSendTestBtn).toHaveAttribute('aria-disabled', 'true');
      expect(rowSendTestBtn).toHaveAttribute('aria-busy', 'true');
    });
    expect(rowSendTestBtn).not.toBeDisabled();
    expect(rowSendTestBtn).toHaveTextContent('Sending…');
    expect(document.activeElement).toBe(rowSendTestBtn);
    await user.click(rowSendTestBtn);
    expect(channelTestCount).toBe(1);
    releaseChannelTest();
    await waitFor(() => {
      expect(rowSendTestBtn).not.toHaveAttribute('aria-busy');
    });

    // 4. Draft Send test
    const nameInput = within(formRegion).getByLabelText(/^name$/i);
    await user.click(nameInput);
    await user.paste('Draft Focus Channel');
    const urlInput = within(formRegion).getByLabelText(/endpoint url/i);
    await user.click(urlInput);
    await user.paste('https://hooks.slack.com/services/T000/B000/DRAFT');

    const draftSendTestBtn = within(formRegion).getByRole('button', { name: /^send test$/i });
    await user.click(draftSendTestBtn);
    await waitFor(() => {
      expect(draftSendTestBtn).toHaveAttribute('aria-disabled', 'true');
      expect(draftSendTestBtn).toHaveAttribute('aria-busy', 'true');
    });
    expect(draftSendTestBtn).not.toBeDisabled();
    expect(draftSendTestBtn).toHaveTextContent('Testing…');
    expect(document.activeElement).toBe(draftSendTestBtn);
    await user.click(draftSendTestBtn);
    expect(draftTestCount).toBe(1);
    releaseDraftTest();
    await waitFor(() => {
      expect(draftSendTestBtn).not.toHaveAttribute('aria-busy');
    });

    // 5. Save channel ActionButton + duplicate Enter submit guard in handleSubmit
    const saveBtn = within(formRegion).getByRole('button', { name: /^save channel$/i });
    await user.click(saveBtn);
    await waitFor(() => {
      expect(saveBtn).toHaveAttribute('aria-disabled', 'true');
      expect(saveBtn).toHaveAttribute('aria-busy', 'true');
    });
    expect(saveBtn).not.toBeDisabled();
    expect(saveBtn).toHaveTextContent('Saving…');
    expect(document.activeElement).toBe(saveBtn);
    await user.click(saveBtn);
    expect(createCount).toBe(1);

    // Pressing Enter inside a sibling form input while saving must not submit a duplicate request.
    nameInput.focus();
    await user.keyboard('{Enter}');
    expect(createCount).toBe(1);
    releaseCreate();
    await waitFor(() => {
      expect(saveBtn).not.toHaveAttribute('aria-busy');
    });

    // 6. Recent Deliveries Refresh
    const refreshBtn = within(deliveriesRegion).getByRole('button', { name: /^refresh$/i });
    await waitFor(() => {
      expect(refreshBtn).not.toHaveAttribute('aria-busy');
    });
    gateDeliveriesRefresh = true;
    await user.click(refreshBtn);
    await waitFor(() => {
      expect(refreshBtn).toHaveAttribute('aria-disabled', 'true');
      expect(refreshBtn).toHaveAttribute('aria-busy', 'true');
    });
    expect(refreshBtn).not.toBeDisabled();
    expect(refreshBtn).toHaveTextContent('Refresh');
    expect(document.activeElement).toBe(refreshBtn);
    await user.click(refreshBtn);
    expect(gatedDeliveriesRefreshCount).toBe(1);
    releaseDeliveriesRefresh();
    await waitFor(() => {
      expect(refreshBtn).not.toHaveAttribute('aria-busy');
    });
  });

  it('splits breaking and non-breaking drift checkboxes, defaults to breaking drift, updates routing preview, and preserves legacy schema_drift_detected', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'alerts');

    const formRegion = await screen.findByRole('region', { name: /new alert channel/i });
    const eventsGroup = within(formRegion).getByRole('group', { name: /^events$/i });

    const runFailedCb = within(eventsGroup).getByRole('checkbox', { name: /run failed/i });
    const breakingCb = within(eventsGroup).getByRole('checkbox', {
      name: /^breaking schema drift/i,
    });
    const nonBreakingCb = within(eventsGroup).getByRole('checkbox', {
      name: /^non-breaking schema drift/i,
    });

    // New channels default to run_failed + schema_drift_breaking (actionable breaking alerts only).
    expect(runFailedCb).toBeChecked();
    expect(breakingCb).toBeChecked();
    expect(nonBreakingCb).not.toBeChecked();
    expect(within(eventsGroup).getByText('Action required')).toBeInTheDocument();

    const preview = within(eventsGroup).getByTestId('drift-routing-preview');
    expect(preview).toHaveTextContent(
      /breaking drift alerts enabled · non-breaking additions muted for this channel\./i,
    );

    // Enabling non-breaking drift alongside breaking drift routes both.
    await user.click(nonBreakingCb);
    expect(preview).toHaveTextContent(
      /breaking and non-breaking drift alerts enabled for this channel\./i,
    );

    // Unchecking breaking drift leaves non-breaking-only routing.
    await user.click(breakingCb);
    expect(preview).toHaveTextContent(
      /non-breaking drift alerts enabled · breaking drift alerts muted for this channel\./i,
    );

    // Unchecking non-breaking drift mutes all schema drift alerts.
    await user.click(nonBreakingCb);
    expect(preview).toHaveTextContent(/schema drift alerts muted for this channel\./i);

    // Re-checking breaking drift restores the clean default selection.
    await user.click(breakingCb);
    expect(preview).toHaveTextContent(
      /breaking drift alerts enabled · non-breaking additions muted for this channel\./i,
    );

    // Editing a legacy channel with schema_drift_detected keeps it visible under Other subscribed events.
    const channelsRegion = screen.getByRole('region', {
      name: /configured alert channels/i,
    });
    expect(await within(channelsRegion).findByText('Slack #data-platform-ops')).toBeInTheDocument();
    await user.click(
      within(channelsRegion).getByRole('button', { name: /edit slack #data-platform-ops/i }),
    );

    const editRegion = await screen.findByRole('region', { name: /edit alert channel/i });
    const editEventsGroup = within(editRegion).getByRole('group', { name: /^events$/i });
    expect(within(editEventsGroup).getByText(/other subscribed events \(1\)/i)).toBeInTheDocument();
    expect(
      within(editEventsGroup).getByRole('checkbox', { name: /schema drift detected/i }),
    ).toBeChecked();
    expect(within(editEventsGroup).getByTestId('drift-routing-preview')).toHaveTextContent(
      /breaking and non-breaking drift alerts enabled \(via legacy schema_drift_detected subscription\)\./i,
    );
  });

  it('preserves independent pending states across concurrent toggles, test sends, channel deletes, and delivery retries', async () => {
    const user = userEvent.setup();
    const channelAId = '00000000-0000-4000-8020-000000000101';
    const channelBId = '00000000-0000-4000-8020-000000000102';
    const channelCId = '00000000-0000-4000-8020-000000000103';
    let mockChannels = [
      {
        id: channelAId,
        name: 'Slack Alpha',
        kind: 'slack_webhook',
        url: 'https://hooks.slack.com/services/T000/B000/ALPHA',
        events: ['run_failed'],
        enabled: true,
        secret_id: null,
        created_at: '2026-12-01T10:00:00Z',
        updated_at: '2026-12-01T10:00:00Z',
      },
      {
        id: channelBId,
        name: 'Slack Beta',
        kind: 'slack_webhook',
        url: 'https://hooks.slack.com/services/T000/B000/BETA',
        events: ['run_failed'],
        enabled: true,
        secret_id: null,
        created_at: '2026-12-01T10:05:00Z',
        updated_at: '2026-12-01T10:05:00Z',
      },
      {
        id: channelCId,
        name: 'Slack Gamma',
        kind: 'slack_webhook',
        url: 'https://hooks.slack.com/services/T000/B000/GAMMA',
        events: ['run_failed'],
        enabled: true,
        secret_id: null,
        created_at: '2026-12-01T10:10:00Z',
        updated_at: '2026-12-01T10:10:00Z',
      },
    ];

    const deliveryAId = 'aaaa0000-0000-4000-8021-000000000201';
    const deliveryBId = 'bbbb0000-0000-4000-8021-000000000202';
    const mockDeliveries = [
      {
        id: deliveryAId,
        channel_id: channelAId,
        channel_name: 'Slack Alpha',
        channel_kind: 'slack_webhook',
        event_kind: 'run_failed',
        status: 'failed',
        http_status: 502,
        error_detail: 'upstream gateway timeout',
        attempts: 1,
        created_at: '2026-12-26T10:00:00Z',
        delivered_at: null,
      },
      {
        id: deliveryBId,
        channel_id: channelBId,
        channel_name: 'Slack Beta',
        channel_kind: 'slack_webhook',
        event_kind: 'run_failed',
        status: 'failed',
        http_status: 503,
        error_detail: 'service unavailable',
        attempts: 1,
        created_at: '2026-12-26T10:05:00Z',
        delivered_at: null,
      },
    ];

    const toggleResolvers = new Map<string, () => void>();
    const testResolvers = new Map<string, () => void>();
    const deleteResolvers = new Map<string, () => void>();
    const retryResolvers = new Map<string, () => void>();

    server.use(
      http.get(`${API_BASE}/notifications/channels`, () => HttpResponse.json(mockChannels)),
      http.patch(`${API_BASE}/notifications/channels/:id`, async ({ params, request }) => {
        const id = String(params.id);
        const body = (await request.json()) as { enabled?: boolean };
        return new Promise<Response>((resolve) => {
          toggleResolvers.set(id, () => {
            mockChannels = mockChannels.map((c) =>
              c.id === id ? { ...c, enabled: body.enabled ?? c.enabled } : c,
            );
            const updated = mockChannels.find((c) => c.id === id)!;
            resolve(HttpResponse.json(updated));
          });
        });
      }),
      http.post(`${API_BASE}/notifications/channels/:id/test`, ({ params }) => {
        const id = String(params.id);
        return new Promise<Response>((resolve) => {
          testResolvers.set(id, () => {
            const channel = mockChannels.find((c) => c.id === id)!;
            resolve(
              HttpResponse.json({
                id: `test-${id}`,
                channel_id: id,
                channel_name: channel.name,
                channel_kind: channel.kind,
                event_kind: 'test',
                status: 'delivered',
                http_status: 200,
                error_detail: null,
                attempts: 1,
                created_at: '2026-12-26T12:00:00Z',
                delivered_at: '2026-12-26T12:00:00Z',
              }),
            );
          });
        });
      }),
      http.delete(`${API_BASE}/notifications/channels/:id`, ({ params }) => {
        const id = String(params.id);
        return new Promise<Response>((resolve) => {
          deleteResolvers.set(id, () => {
            mockChannels = mockChannels.filter((c) => c.id !== id);
            resolve(new HttpResponse(null, { status: 204 }));
          });
        });
      }),
      http.get(`${API_BASE}/notifications/deliveries`, () => HttpResponse.json(mockDeliveries)),
      http.post(`${API_BASE}/notifications/deliveries/:id/retry`, ({ params }) => {
        const id = String(params.id);
        return new Promise<Response>((resolve) => {
          retryResolvers.set(id, () => {
            const existing = mockDeliveries.find((d) => d.id === id)!;
            resolve(
              HttpResponse.json({
                ...existing,
                status: 'delivered',
                http_status: 200,
                error_detail: null,
                delivered_at: '2026-12-26T12:01:00Z',
              }),
            );
          });
        });
      }),
    );

    renderAppAs('casey.admin', 'alerts');
    const channelsRegion = await screen.findByRole('region', {
      name: /configured alert channels/i,
    });
    expect(await within(channelsRegion).findByText('Slack Alpha')).toBeInTheDocument();
    expect(within(channelsRegion).getByText('Slack Beta')).toBeInTheDocument();

    // 1. Concurrent toggles
    const toggleA = within(channelsRegion).getByRole('switch', { name: 'Enable Slack Alpha' });
    const toggleB = within(channelsRegion).getByRole('switch', { name: 'Enable Slack Beta' });
    await user.click(toggleA);
    await user.click(toggleB);

    await waitFor(() => {
      expect(toggleA).toHaveAttribute('aria-busy', 'true');
      expect(toggleB).toHaveAttribute('aria-busy', 'true');
    });

    toggleResolvers.get(channelAId)?.();
    await waitFor(() => {
      expect(toggleA).not.toHaveAttribute('aria-busy');
    });
    expect(toggleB).toHaveAttribute('aria-busy', 'true');
    expect(toggleB).toHaveAttribute('aria-disabled', 'true');

    toggleResolvers.get(channelBId)?.();
    await waitFor(() => {
      expect(toggleB).not.toHaveAttribute('aria-busy');
    });

    // 2. Concurrent test sends
    const sendTestA = within(channelsRegion).getByRole('button', {
      name: 'Send test for Slack Alpha',
    });
    const sendTestB = within(channelsRegion).getByRole('button', {
      name: 'Send test for Slack Beta',
    });
    await user.click(sendTestA);
    await user.click(sendTestB);

    await waitFor(() => {
      expect(sendTestA).toHaveAttribute('aria-busy', 'true');
      expect(sendTestB).toHaveAttribute('aria-busy', 'true');
    });
    expect(sendTestA).toHaveTextContent('Sending…');
    expect(sendTestB).toHaveTextContent('Sending…');

    testResolvers.get(channelAId)?.();
    await waitFor(() => {
      expect(sendTestA).not.toHaveAttribute('aria-busy');
    });
    expect(sendTestB).toHaveAttribute('aria-busy', 'true');
    expect(sendTestB).toHaveTextContent('Sending…');

    testResolvers.get(channelBId)?.();
    await waitFor(() => {
      expect(sendTestB).not.toHaveAttribute('aria-busy');
    });

    // 3. Concurrent delivery retries
    const deliveriesRegion = screen.getByRole('region', {
      name: /^recent notification deliveries$/i,
    });
    const retryA = await within(deliveriesRegion).findByRole('button', {
      name: `Retry delivery ${deliveryAId.slice(0, 8)}`,
    });
    const retryB = within(deliveriesRegion).getByRole('button', {
      name: `Retry delivery ${deliveryBId.slice(0, 8)}`,
    });

    await user.click(retryA);
    await user.click(retryB);

    await waitFor(() => {
      expect(retryA).toHaveAttribute('aria-disabled', 'true');
      expect(retryA).toHaveAttribute('aria-busy', 'true');
      expect(retryB).toHaveAttribute('aria-disabled', 'true');
      expect(retryB).toHaveAttribute('aria-busy', 'true');
    });
    expect(retryA).toHaveTextContent('Retrying…');
    expect(retryB).toHaveTextContent('Retrying…');

    retryResolvers.get(deliveryAId)?.();
    await waitFor(() => {
      expect(retryA).not.toHaveAttribute('aria-disabled');
      expect(retryA).not.toHaveAttribute('aria-busy');
    });
    expect(retryB).toHaveAttribute('aria-disabled', 'true');
    expect(retryB).toHaveAttribute('aria-busy', 'true');
    expect(retryB).toHaveTextContent('Retrying…');

    retryResolvers.get(deliveryBId)?.();
    await waitFor(() => {
      expect(retryB).not.toHaveAttribute('aria-disabled');
      expect(retryB).not.toHaveAttribute('aria-busy');
    });

    // 4. Delete channel A while opening delete confirmation on channel B, then overlap deletes on B and C
    const rowA = within(channelsRegion).getByText('Slack Alpha').closest('li')!;
    const rowB = within(channelsRegion).getByText('Slack Beta').closest('li')!;
    const rowC = within(channelsRegion).getByText('Slack Gamma').closest('li')!;

    await user.click(within(rowA).getByRole('button', { name: /^delete$/i }));
    await user.click(within(rowA).getByRole('button', { name: /^confirm delete$/i }));

    // Immediately open delete confirmation on channel B while channel A is still deleting.
    await user.click(within(rowB).getByRole('button', { name: /^delete$/i }));
    expect(within(rowB).getByRole('group', { name: 'Confirm delete Slack Beta' })).toBeVisible();

    // Channel A stays locked while its delete is still in flight.
    expect(within(rowA).getByRole('button', { name: /^delete$/i })).toBeDisabled();
    expect(within(rowA).getByRole('button', { name: 'Edit Slack Alpha' })).toBeDisabled();

    // Resolving channel A removes A without dismissing channel B's confirmation controls.
    deleteResolvers.get(channelAId)?.();
    await waitFor(() => {
      expect(within(channelsRegion).queryByText('Slack Alpha')).not.toBeInTheDocument();
    });
    expect(within(rowB).getByRole('group', { name: 'Confirm delete Slack Beta' })).toBeVisible();

    // Confirm delete on channel B and concurrently confirm delete on channel C.
    await user.click(within(rowB).getByRole('button', { name: /^confirm delete$/i }));
    await user.click(within(rowC).getByRole('button', { name: /^delete$/i }));
    const confirmC = within(rowC).getByRole('button', { name: /^confirm delete$/i });
    await user.click(confirmC);

    await waitFor(() => {
      expect(confirmC).toHaveAttribute('aria-busy', 'true');
      expect(confirmC).toHaveTextContent('Deleting…');
    });

    // Resolving channel B first must keep channel C in Deleting… state.
    deleteResolvers.get(channelBId)?.();
    await waitFor(() => {
      expect(within(channelsRegion).queryByText('Slack Beta')).not.toBeInTheDocument();
    });
    expect(confirmC).toHaveAttribute('aria-disabled', 'true');
    expect(confirmC).toHaveAttribute('aria-busy', 'true');
    expect(confirmC).toHaveTextContent('Deleting…');

    deleteResolvers.get(channelCId)?.();
    await waitFor(() => {
      expect(within(channelsRegion).queryByText('Slack Gamma')).not.toBeInTheDocument();
    });
  });

  it('preserves focus on delivery Retry and blocks duplicate requests while pending', async () => {
    const user = userEvent.setup();
    const channelId = '00000000-0000-4000-8020-000000000301';
    const deliveryId = '00000000-0000-4000-8021-000000000301';
    let retryCount = 0;
    let releaseRetry!: () => void;
    const retryGate = new Promise<void>((resolve) => {
      releaseRetry = resolve;
    });

    server.use(
      http.get(`${API_BASE}/notifications/channels`, () =>
        HttpResponse.json([
          {
            id: channelId,
            name: 'Retry Focus Slack',
            kind: 'slack_webhook',
            url: 'https://hooks.slack.com/services/T000/B000/RETRY',
            recipients: [],
            events: ['run_failed'],
            pipeline_ids: [],
            environments: [],
            enabled: true,
            secret_id: null,
            custom_headers: [],
            payload_properties: [],
            created_at: '2026-12-01T10:00:00Z',
            updated_at: '2026-12-01T10:00:00Z',
          },
        ]),
      ),
      http.get(`${API_BASE}/notifications/deliveries`, () =>
        HttpResponse.json([
          {
            id: deliveryId,
            channel_id: channelId,
            channel_name: 'Retry Focus Slack',
            channel_kind: 'slack_webhook',
            event_id: '00000000-0000-4000-8022-000000000301',
            event_kind: 'run_failed',
            status: 'failed',
            http_status: 502,
            is_test: false,
            error_detail: 'upstream timeout',
            replayed_from_delivery_id: null,
            request_payload_preview: null,
            response_body_snippet: '502 Bad Gateway',
            attempted_at: '2026-12-01T10:05:00Z',
          },
        ]),
      ),
      http.post(`${API_BASE}/notifications/deliveries/${deliveryId}/retry`, async () => {
        retryCount += 1;
        await retryGate;
        return HttpResponse.json({
          id: '00000000-0000-4000-8021-000000000399',
          channel_id: channelId,
          channel_name: 'Retry Focus Slack',
          channel_kind: 'slack_webhook',
          event_id: '00000000-0000-4000-8022-000000000301',
          event_kind: 'run_failed',
          status: 'delivered',
          http_status: 200,
          is_test: false,
          error_detail: null,
          replayed_from_delivery_id: deliveryId,
          request_payload_preview: null,
          response_body_snippet: 'ok',
          attempted_at: '2026-12-01T10:06:00Z',
        });
      }),
    );

    renderAppAs('casey.admin', 'alerts');

    const deliveriesRegion = await screen.findByRole('region', {
      name: /^recent notification deliveries$/i,
    });
    const retryBtn = await within(deliveriesRegion).findByRole('button', {
      name: `Retry delivery ${deliveryId.slice(0, 8)}`,
    });

    await user.click(retryBtn);

    await waitFor(() => {
      expect(retryBtn).toHaveAttribute('aria-disabled', 'true');
      expect(retryBtn).toHaveAttribute('aria-busy', 'true');
    });
    expect(retryBtn).not.toBeDisabled();
    expect(document.activeElement).toBe(retryBtn);

    // Clicking again while soft-disabled must not trigger a duplicate retry request.
    await user.click(retryBtn);
    expect(retryCount).toBe(1);

    releaseRetry();
    await waitFor(() => {
      expect(retryBtn).not.toHaveAttribute('aria-disabled');
      expect(retryBtn).not.toHaveAttribute('aria-busy');
    });
  });

  it('preserves focus on SMTP modal Test SMTP and Save SMTP settings buttons while pending', async () => {
    const user = userEvent.setup();
    let testCount = 0;
    let saveCount = 0;
    let releaseTest!: () => void;
    const testGate = new Promise<void>((resolve) => {
      releaseTest = resolve;
    });
    let releaseSave!: () => void;
    const saveGate = new Promise<void>((resolve) => {
      releaseSave = resolve;
    });

    const smtpRecord = {
      configured: true,
      host: 'smtp.corp.example.com',
      port: 587,
      tls_mode: 'starttls',
      from_address: 'alerts@unbak.example.com',
      username: 'alerts-relay',
      secret_id: null,
    };

    server.use(
      http.get(`${API_BASE}/notifications/smtp`, () => HttpResponse.json(smtpRecord)),
      http.post(`${API_BASE}/notifications/smtp/test`, async () => {
        testCount += 1;
        await testGate;
        return HttpResponse.json({ ok: true, message: 'SMTP 250 OK' });
      }),
      http.put(`${API_BASE}/notifications/smtp`, async () => {
        saveCount += 1;
        await saveGate;
        return HttpResponse.json(smtpRecord);
      }),
    );

    renderAppAs('casey.admin', 'alerts');

    const configureBtn = await screen.findByRole('button', { name: /configure smtp/i });
    await user.click(configureBtn);

    const dialog = await screen.findByRole('dialog', { name: /configure workspace smtp relay/i });
    const testBtn = within(dialog).getByRole('button', { name: /^test smtp$/i });
    const saveBtn = within(dialog).getByRole('button', { name: /^save smtp settings$/i });

    await user.click(testBtn);
    await waitFor(() => {
      expect(testBtn).toHaveAttribute('aria-disabled', 'true');
      expect(testBtn).toHaveAttribute('aria-busy', 'true');
    });
    expect(testBtn).not.toBeDisabled();
    expect(document.activeElement).toBe(testBtn);
    expect(saveBtn).toBeDisabled();

    await user.click(testBtn);
    expect(testCount).toBe(1);

    releaseTest();
    await waitFor(() => {
      expect(testBtn).not.toHaveAttribute('aria-disabled');
      expect(testBtn).not.toHaveAttribute('aria-busy');
    });
    expect(saveBtn).toBeEnabled();

    await user.click(saveBtn);
    await waitFor(() => {
      expect(saveBtn).toHaveAttribute('aria-disabled', 'true');
      expect(saveBtn).toHaveAttribute('aria-busy', 'true');
    });
    expect(saveBtn).not.toBeDisabled();
    expect(saveBtn).toHaveTextContent('Saving…');
    expect(document.activeElement).toBe(saveBtn);
    expect(testBtn).toBeDisabled();

    await user.click(saveBtn);
    expect(saveCount).toBe(1);

    releaseSave();
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
  });

  it('moves focus to surviving unresolved pipeline chips and then to the Pipelines fieldset on removal', async () => {
    const user = userEvent.setup();
    const channelId = '00000000-0000-4000-8020-000000000302';
    const deletedId1 = 'aaaa1111-0000-4000-8000-000000000001';
    const deletedId2 = 'bbbb2222-0000-4000-8000-000000000002';
    const deletedId3 = 'cccc3333-0000-4000-8000-000000000003';

    server.use(
      http.get(`${API_BASE}/notifications/channels`, () =>
        HttpResponse.json([
          {
            id: channelId,
            name: 'Multi Deleted Scope Channel',
            kind: 'slack_webhook',
            url: 'https://hooks.slack.com/services/T000/B000/MULTI',
            recipients: [],
            events: ['run_failed'],
            pipeline_ids: [deletedId1, deletedId2, deletedId3],
            environments: [],
            enabled: true,
            secret_id: null,
            custom_headers: [],
            payload_properties: [],
            created_at: '2026-12-01T10:00:00Z',
            updated_at: '2026-12-01T10:00:00Z',
          },
        ]),
      ),
    );

    renderAppAs('casey.admin', 'alerts');

    const channelsRegion = await screen.findByRole('region', {
      name: /configured alert channels/i,
    });
    await user.click(
      await within(channelsRegion).findByRole('button', {
        name: /^edit multi deleted scope channel$/i,
      }),
    );

    const editForm = screen.getByRole('region', { name: /edit alert channel/i });
    const remove1 = await within(editForm).findByRole('button', {
      name: /remove deleted pipeline aaaa1111/i,
    });
    const remove2 = within(editForm).getByRole('button', {
      name: /remove deleted pipeline bbbb2222/i,
    });
    const remove3 = within(editForm).getByRole('button', {
      name: /remove deleted pipeline cccc3333/i,
    });

    // Removing the first chip moves focus to the next surviving chip (index 0 -> bbbb2222).
    await user.click(remove1);
    await waitFor(() => {
      expect(document.activeElement).toBe(remove2);
    });

    // Removing the last chip of the remaining two moves focus to the previous surviving chip (bbbb2222).
    await user.click(remove3);
    await waitFor(() => {
      expect(document.activeElement).toBe(remove2);
    });

    // Removing the final chip moves focus to the Pipelines fieldset.
    const pipelinesFieldset = within(editForm).getByRole('group', {
      name: /pipelines \(optional\)/i,
    });
    await user.click(remove2);
    await waitFor(() => {
      expect(document.activeElement).toBe(pipelinesFieldset);
    });
  });

  it('links custom payload zero-properties error on #notif-add-payload-property via FieldError', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'alerts');

    const formRegion = await screen.findByRole('region', { name: /new alert channel/i });
    await user.click(within(formRegion).getByRole('button', { name: /generic https/i }));
    await user.type(within(formRegion).getByLabelText(/^name$/i), 'Payload Error Link Webhook');
    await user.type(
      within(formRegion).getByLabelText(/endpoint url/i),
      'https://hooks.example.com/custom-payload',
    );

    await user.click(within(formRegion).getByRole('tab', { name: /message body/i }));
    await user.click(within(formRegion).getByRole('button', { name: /custom properties/i }));
    await user.click(within(formRegion).getByRole('button', { name: /remove property title/i }));

    const addPropertyBtn = within(formRegion).getByRole('button', { name: /add property/i });
    expect(addPropertyBtn).toHaveAttribute('id', 'notif-add-payload-property');
    expect(addPropertyBtn).not.toHaveAttribute('aria-invalid');
    expect(addPropertyBtn).not.toHaveAttribute('aria-describedby');

    await user.click(within(formRegion).getByRole('button', { name: /save channel/i }));

    await waitFor(() => {
      expect(document.activeElement).toBe(addPropertyBtn);
    });
    expect(addPropertyBtn).not.toHaveAttribute('aria-invalid');
    expect(addPropertyBtn).toHaveAttribute('aria-describedby', 'notif-payload-properties-error');

    const errorAlert = within(formRegion).getByRole('alert');
    expect(errorAlert).toHaveAttribute('id', 'notif-payload-properties-error');
    expect(errorAlert).toHaveTextContent(/add at least one custom json property/i);

    await user.click(addPropertyBtn);
    expect(addPropertyBtn).not.toHaveAttribute('aria-invalid');
    expect(addPropertyBtn).not.toHaveAttribute('aria-describedby');
    expect(within(formRegion).queryByRole('alert')).not.toBeInTheDocument();
  });

  it('announces filtered delivery counts and zero-match state after async loading clears, without announcing on mount or manual refresh', async () => {
    const user = userEvent.setup();
    const channelAId = '55555555-5555-4555-8555-555555555501';
    const channelBId = '55555555-5555-4555-8555-555555555502';

    const channels = [
      {
        id: channelAId,
        name: 'Ops Slack',
        kind: 'slack_webhook' as const,
        enabled: true,
        config: { url: 'https://hooks.slack.com/services/T000/B000/OPS' },
        events: ['run_failed' as const],
        min_severity: 'warning' as const,
        environment_filter: [],
        pipeline_filter: [],
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
      },
      {
        id: channelBId,
        name: 'Quiet Webhook',
        kind: 'webhook' as const,
        enabled: true,
        config: { url: 'https://hooks.example.com/quiet' },
        events: ['run_failed' as const],
        min_severity: 'warning' as const,
        environment_filter: [],
        pipeline_filter: [],
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
      },
    ];

    const deliveryForA = {
      id: '66666666-6666-4666-8666-666666666601',
      channel_id: channelAId,
      channel_name: 'Ops Slack',
      channel_kind: 'slack_webhook' as const,
      event_kind: 'run_failed' as const,
      severity: 'critical' as const,
      status: 'delivered' as const,
      attempts: 1,
      response_status: 200,
      last_error: null,
      payload_summary: 'Pipeline nightly failed',
      created_at: '2026-01-02T00:00:00Z',
      delivered_at: '2026-01-02T00:00:01Z',
    };

    let releaseEmptyFetch!: () => void;
    server.use(
      http.get(`${API_BASE}/notifications/channels`, () => HttpResponse.json(channels)),
      http.get(`${API_BASE}/notifications/deliveries`, async ({ request }) => {
        const channelId = new URL(request.url).searchParams.get('channel_id');
        if (channelId === channelBId) {
          await new Promise<void>((resolve) => {
            releaseEmptyFetch = resolve;
          });
          return HttpResponse.json([]);
        }
        return HttpResponse.json([deliveryForA]);
      }),
    );

    renderAppAs('casey.admin', 'alerts');
    const deliveriesSection = await screen.findByRole('region', {
      name: /recent notification deliveries/i,
    });
    expect(
      await within(deliveriesSection).findByRole('cell', { name: /ops slack/i }),
    ).toBeInTheDocument();

    const announcer = screen.getByTestId('live-announcer');
    const initialAnnouncement = announcer.textContent;
    expect(initialAnnouncement).not.toMatch(/deliveries|delivery/i);

    // Manual Refresh does not emit a filter announcement.
    await user.click(within(deliveriesSection).getByRole('button', { name: /^refresh$/i }));
    await waitFor(() => {
      expect(
        within(deliveriesSection).getByRole('cell', { name: /ops slack/i }),
      ).toBeInTheDocument();
    });
    expect(announcer.textContent).toBe(initialAnnouncement);

    // Selecting Quiet Webhook waits until "Loading recent deliveries…" clears before announcing zero matches.
    const channelSelect = within(deliveriesSection).getByLabelText(/filter deliveries by channel/i);
    await user.selectOptions(channelSelect, channelBId);
    expect(
      await within(deliveriesSection).findByText(/loading recent deliveries…/i),
    ).toBeInTheDocument();
    expect(announcer.textContent).not.toMatch(/no deliveries match/i);

    releaseEmptyFetch();

    await waitFor(() => {
      expect(
        within(deliveriesSection).getByText(/no deliveries match this channel filter/i),
      ).toBeInTheDocument();
    });
    expect(announcer).toHaveTextContent('No deliveries match the "Quiet Webhook" channel filter.');

    // Clicking Clear filter restores all deliveries, announces the count, and returns focus to the select.
    await user.click(within(deliveriesSection).getByRole('button', { name: /clear filter/i }));
    await waitFor(() => {
      expect(announcer).toHaveTextContent('Showing 1 delivery across all channels.');
    });
    expect(channelSelect).toHaveFocus();
  });

  it('blocks SMTP modal dismissal and concurrent or duplicate mutations while saving, and re-enables controls on failure', async () => {
    const user = userEvent.setup();
    let putCount = 0;
    let deleteCount = 0;
    let resolvePut: (() => void) | null = null;

    server.use(
      http.put(`${API_BASE}/notifications/smtp`, async () => {
        putCount += 1;
        await new Promise<void>((resolve) => {
          resolvePut = resolve;
        });
        return HttpResponse.json(
          { error: { code: 'internal_error', message: 'smtp relay save timed out' } },
          { status: 500 },
        );
      }),
      http.delete(`${API_BASE}/notifications/smtp`, () => {
        deleteCount += 1;
        return new HttpResponse(null, { status: 204 });
      }),
    );

    renderAppAs('casey.admin', 'alerts');
    const smtpRegion = await screen.findByRole('region', { name: /workspace smtp relay/i });
    await within(smtpRegion).findByText(/^configured$/i);

    const configureBtn = within(smtpRegion).getByRole('button', { name: /configure smtp/i });
    await user.click(configureBtn);
    const modal = await screen.findByRole('dialog', { name: /configure workspace smtp relay/i });

    // Open inline clear confirmation before save starts to verify concurrent clear is also blocked.
    await user.click(within(modal).getByRole('button', { name: /clear smtp/i }));
    const confirmGroup = within(modal).getByRole('group', {
      name: /confirm clear workspace smtp relay/i,
    });

    const hostInput = within(modal).getByLabelText(/smtp host/i);
    await user.click(hostInput);
    await user.keyboard('{Enter}');

    await waitFor(() => {
      expect(within(modal).getByRole('button', { name: /saving…/i })).toHaveAttribute(
        'aria-disabled',
        'true',
      );
      expect(within(modal).getByRole('button', { name: /saving…/i })).toHaveAttribute(
        'aria-busy',
        'true',
      );
    });
    expect(putCount).toBe(1);

    const headerCloseBtn = within(modal).getByRole('button', {
      name: /close smtp settings dialog/i,
    });
    const footerCancelBtn = within(modal)
      .getAllByRole('button', { name: /^cancel$/i })
      .find((btn) => !confirmGroup.contains(btn))!;

    expect(headerCloseBtn).toBeDisabled();
    expect(footerCancelBtn).toBeDisabled();
    expect(within(modal).getByRole('button', { name: /test smtp/i })).toBeDisabled();

    // Backdrop click and Escape must not dismiss the modal while saving.
    await user.click(modal.parentElement!);
    expect(
      screen.getByRole('dialog', { name: /configure workspace smtp relay/i }),
    ).toBeInTheDocument();

    // Pressing Enter again while saving must not trigger a duplicate PUT request.
    await user.click(hostInput);
    await user.keyboard('{Enter}');
    expect(putCount).toBe(1);

    // Confirming an already-open inline clear while saving must not fire DELETE.
    await user.click(within(confirmGroup).getByRole('button', { name: /confirm clear/i }));
    expect(deleteCount).toBe(0);

    // Escape stays blocked even after the inline confirm group closes.
    await user.keyboard('{Escape}');
    expect(
      screen.getByRole('dialog', { name: /configure workspace smtp relay/i }),
    ).toBeInTheDocument();

    // When save fails, error feedback is shown and controls re-enable.
    resolvePut!();
    expect(await within(modal).findByText(/smtp relay save timed out/i)).toBeInTheDocument();
    expect(
      screen.getByRole('dialog', { name: /configure workspace smtp relay/i }),
    ).toBeInTheDocument();

    await waitFor(() => {
      expect(headerCloseBtn).toBeEnabled();
      expect(footerCancelBtn).toBeEnabled();
      expect(within(modal).getByRole('button', { name: /save smtp settings/i })).toBeEnabled();
      expect(within(modal).getByRole('button', { name: /test smtp/i })).toBeEnabled();
      expect(within(modal).getByRole('button', { name: /clear smtp/i })).toBeEnabled();
    });

    // Normal dismissal works again and restores focus.
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(
        screen.queryByRole('dialog', { name: /configure workspace smtp relay/i }),
      ).not.toBeInTheDocument();
    });
    expect(configureBtn).toHaveFocus();
  });

  it('blocks SMTP modal dismissal, disables Clear SMTP, and blocks concurrent Enter saves while testing draft SMTP', async () => {
    const user = userEvent.setup();
    let testCount = 0;
    let putCount = 0;
    let resolveTest: (() => void) | null = null;

    server.use(
      http.post(`${API_BASE}/notifications/smtp/test`, async () => {
        testCount += 1;
        await new Promise<void>((resolve) => {
          resolveTest = resolve;
        });
        return HttpResponse.json({
          status: 'delivered',
          mode: 'handshake',
          smtp_status: 250,
          latency_ms: 42,
          detail: 'STARTTLS handshake succeeded',
        });
      }),
      http.put(`${API_BASE}/notifications/smtp`, () => {
        putCount += 1;
        return HttpResponse.json({
          configured: true,
          host: 'smtp.corp.example.com',
          port: 587,
          tls_mode: 'starttls',
          from_address: 'alerts@unbak.example.com',
          username: 'alerts-relay',
          secret_id: null,
        });
      }),
    );

    renderAppAs('casey.admin', 'alerts');
    const smtpRegion = await screen.findByRole('region', { name: /workspace smtp relay/i });
    await within(smtpRegion).findByText(/^configured$/i);

    await user.click(within(smtpRegion).getByRole('button', { name: /configure smtp/i }));
    const modal = await screen.findByRole('dialog', { name: /configure workspace smtp relay/i });

    await user.click(within(modal).getByRole('button', { name: /test smtp/i }));
    await waitFor(() => {
      expect(within(modal).getByRole('button', { name: /testing…/i })).toHaveAttribute(
        'aria-disabled',
        'true',
      );
      expect(within(modal).getByRole('button', { name: /testing…/i })).toHaveAttribute(
        'aria-busy',
        'true',
      );
    });
    expect(testCount).toBe(1);

    const headerCloseBtn = within(modal).getByRole('button', {
      name: /close smtp settings dialog/i,
    });
    const cancelBtn = within(modal).getByRole('button', { name: /^cancel$/i });
    const clearBtn = within(modal).getByRole('button', { name: /clear smtp/i });
    const saveBtn = within(modal).getByRole('button', { name: /save smtp settings/i });

    expect(headerCloseBtn).toBeDisabled();
    expect(cancelBtn).toBeDisabled();
    expect(clearBtn).toBeDisabled();
    expect(saveBtn).toBeDisabled();

    // Backdrop click and Escape must not dismiss the modal while testing.
    await user.click(modal.parentElement!);
    await user.keyboard('{Escape}');
    expect(
      screen.getByRole('dialog', { name: /configure workspace smtp relay/i }),
    ).toBeInTheDocument();

    // Pressing Enter in an input while testing must not fire a concurrent save.
    const hostInput = within(modal).getByLabelText(/smtp host/i);
    await user.click(hostInput);
    await user.keyboard('{Enter}');
    expect(putCount).toBe(0);
    expect(testCount).toBe(1);

    resolveTest!();
    expect(await within(modal).findByText(/smtp relay verified/i)).toBeInTheDocument();

    await waitFor(() => {
      expect(headerCloseBtn).toBeEnabled();
      expect(cancelBtn).toBeEnabled();
      expect(clearBtn).toBeEnabled();
      expect(saveBtn).toBeEnabled();
      expect(within(modal).getByRole('button', { name: /test smtp/i })).toBeEnabled();
    });

    await user.click(cancelBtn);
    await waitFor(() => {
      expect(
        screen.queryByRole('dialog', { name: /configure workspace smtp relay/i }),
      ).not.toBeInTheDocument();
    });
  });

  it('blocks SMTP modal dismissal and concurrent Enter saves while clearing SMTP settings, and recovers on failure', async () => {
    const user = userEvent.setup();
    let deleteCount = 0;
    let putCount = 0;
    let shouldFailDelete = true;
    let resolveDelete: (() => void) | null = null;

    server.use(
      http.delete(`${API_BASE}/notifications/smtp`, async () => {
        deleteCount += 1;
        await new Promise<void>((resolve) => {
          resolveDelete = resolve;
        });
        if (shouldFailDelete) {
          return HttpResponse.json(
            { error: { code: 'internal_error', message: 'smtp clear rejected' } },
            { status: 500 },
          );
        }
        return new HttpResponse(null, { status: 204 });
      }),
      http.put(`${API_BASE}/notifications/smtp`, () => {
        putCount += 1;
        return HttpResponse.json({
          configured: true,
          host: 'smtp.corp.example.com',
          port: 587,
          tls_mode: 'starttls',
          from_address: 'alerts@unbak.example.com',
          username: 'alerts-relay',
          secret_id: null,
        });
      }),
    );

    renderAppAs('casey.admin', 'alerts');
    const smtpRegion = await screen.findByRole('region', { name: /workspace smtp relay/i });
    await within(smtpRegion).findByText(/^configured$/i);

    await user.click(within(smtpRegion).getByRole('button', { name: /configure smtp/i }));
    const modal = await screen.findByRole('dialog', { name: /configure workspace smtp relay/i });

    await user.click(within(modal).getByRole('button', { name: /clear smtp/i }));
    const confirmGroup = within(modal).getByRole('group', {
      name: /confirm clear workspace smtp relay/i,
    });
    await user.click(within(confirmGroup).getByRole('button', { name: /confirm clear/i }));

    await waitFor(() => {
      expect(within(confirmGroup).getByRole('button', { name: /clearing…/i })).toHaveAttribute(
        'aria-busy',
        'true',
      );
    });
    expect(deleteCount).toBe(1);

    const headerCloseBtn = within(modal).getByRole('button', {
      name: /close smtp settings dialog/i,
    });
    const footerCancelBtn = within(modal)
      .getAllByRole('button', { name: /^cancel$/i })
      .find((btn) => !confirmGroup.contains(btn))!;

    expect(headerCloseBtn).toBeDisabled();
    expect(footerCancelBtn).toBeDisabled();
    expect(within(modal).getByRole('button', { name: /test smtp/i })).toBeDisabled();
    expect(within(modal).getByRole('button', { name: /save smtp settings/i })).toBeDisabled();

    // Backdrop click and Escape must not dismiss the modal while clearing.
    await user.click(modal.parentElement!);
    await user.keyboard('{Escape}');
    expect(
      screen.getByRole('dialog', { name: /configure workspace smtp relay/i }),
    ).toBeInTheDocument();

    // Pressing Enter while clearing must not fire a concurrent save.
    const hostInput = within(modal).getByLabelText(/smtp host/i);
    await user.click(hostInput);
    await user.keyboard('{Enter}');
    expect(putCount).toBe(0);
    expect(deleteCount).toBe(1);

    // Fail the first clear attempt and verify error feedback + control recovery.
    resolveDelete!();
    expect(await within(modal).findByText(/smtp clear rejected/i)).toBeInTheDocument();
    expect(
      screen.getByRole('dialog', { name: /configure workspace smtp relay/i }),
    ).toBeInTheDocument();

    await waitFor(() => {
      expect(headerCloseBtn).toBeEnabled();
      expect(footerCancelBtn).toBeEnabled();
      expect(within(modal).getByRole('button', { name: /test smtp/i })).toBeEnabled();
      expect(within(modal).getByRole('button', { name: /save smtp settings/i })).toBeEnabled();
    });

    // Retrying clear succeeds and closes the modal.
    shouldFailDelete = false;
    await user.click(within(modal).getByRole('button', { name: /clear smtp/i }));
    const confirmGroupRetry = within(modal).getByRole('group', {
      name: /confirm clear workspace smtp relay/i,
    });
    await user.click(within(confirmGroupRetry).getByRole('button', { name: /confirm clear/i }));
    await waitFor(() => {
      expect(deleteCount).toBe(2);
    });
    resolveDelete!();

    await waitFor(() => {
      expect(
        screen.queryByRole('dialog', { name: /configure workspace smtp relay/i }),
      ).not.toBeInTheDocument();
    });
  });

  it('isolates channel form and SMTP modal keystrokes from sibling sections and memoizes expanded delivery payload formatting', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'alerts');

    // Wait for all sections and seeded data to finish initial load.
    const channelsRegion = await screen.findByRole('region', {
      name: /configured alert channels/i,
    });
    expect(await within(channelsRegion).findByText('Slack #data-platform-ops')).toBeInTheDocument();

    const deliveriesRegion = screen.getByRole('region', {
      name: /^recent notification deliveries$/i,
    });
    expect(await within(deliveriesRegion).findByText('502 Failed')).toBeInTheDocument();

    const smtpRegion = screen.getByRole('region', { name: /workspace smtp relay/i });
    const configureSmtpBtn = within(smtpRegion).getByRole('button', { name: /configure smtp/i });
    await waitFor(() => {
      expect(configureSmtpBtn).toBeEnabled();
    });

    // Expand the first delivery row and verify formatPayloadPreview runs once for that expansion.
    profilerCounts.formatPayloadPreview = 0;
    const expandButtons = within(deliveriesRegion).getAllByRole('button', {
      name: /^details for delivery/i,
    });
    await user.click(expandButtons[0]!);
    expect(
      await within(deliveriesRegion).findByText(/request payload preview/i),
    ).toBeInTheDocument();
    expect(profilerCounts.formatPayloadPreview).toBe(1);

    // Switch channel editor to Generic HTTPS and add a custom header row before measuring keystrokes.
    const formRegion = screen.getByRole('region', { name: /new alert channel/i });
    await user.click(within(formRegion).getByRole('button', { name: /generic https/i }));
    await user.click(within(formRegion).getByRole('button', { name: /add header/i }));

    const nameInput = within(formRegion).getByLabelText(/^name$/i);
    const urlInput = within(formRegion).getByLabelText(/endpoint url/i);
    const headerNameInput = within(formRegion).getByLabelText(/^custom header 1 name$/i);
    const headerValueInput = within(formRegion).getByLabelText(/^custom header 1 value$/i);

    // 1. Typing 10+ characters into channel name, webhook URL, and custom header inputs
    //    must trigger 0 renders in ConfiguredChannelsList, RecentDeliveriesSection, DeliveryHistoryRow,
    //    and WorkspaceSmtpSection, and 0 formatPayloadPreview calls.
    profilerCounts.smtp = 0;
    profilerCounts.channels = 0;
    profilerCounts.editor = 0;
    profilerCounts.deliveries = 0;
    profilerCounts.deliveryRow = 0;
    profilerCounts.formatPayloadPreview = 0;

    await user.type(nameInput, 'PagerDuty1');
    await user.type(urlInput, 'https://a.io');
    await user.type(headerNameInput, 'X-Team-Key');
    await user.type(headerValueInput, 'val-123456');

    expect(profilerCounts.editor).toBeGreaterThan(0);
    expect(profilerCounts.channels).toBe(0);
    expect(profilerCounts.deliveries).toBe(0);
    expect(profilerCounts.deliveryRow).toBe(0);
    expect(profilerCounts.smtp).toBe(0);
    expect(profilerCounts.formatPayloadPreview).toBe(0);

    // 2. Opening the SMTP modal and typing into host and from-address inputs
    //    must trigger 0 renders in ChannelEditorForm, ConfiguredChannelsList,
    //    RecentDeliveriesSection, and DeliveryHistoryRow.
    await user.click(configureSmtpBtn);
    const modal = await screen.findByRole('dialog', { name: /configure workspace smtp relay/i });
    const hostInput = within(modal).getByLabelText(/smtp host/i);
    const fromInput = within(modal).getByLabelText(/from address/i);

    profilerCounts.channels = 0;
    profilerCounts.editor = 0;
    profilerCounts.deliveries = 0;
    profilerCounts.deliveryRow = 0;
    profilerCounts.formatPayloadPreview = 0;

    await user.type(hostInput, 'relay-01');
    await user.type(fromInput, 'ops@ex.io');

    expect(profilerCounts.editor).toBe(0);
    expect(profilerCounts.channels).toBe(0);
    expect(profilerCounts.deliveries).toBe(0);
    expect(profilerCounts.deliveryRow).toBe(0);
    expect(profilerCounts.formatPayloadPreview).toBe(0);
  });

  it('displays external backend labels, provenance badges, truncated external_ref, and accurate button titles across webhook HMAC, custom header, and SMTP secret pickers', async () => {
    const user = userEvent.setup();
    const awsWebhookRef = 'arn:aws:secretsmanager:us-east-1:123456789012:secret:prod/webhook-hmac';
    const vaultHeaderRef = 'secret/data/unbak/alerts/siem-bearer-token#token';
    const azureSmtpRef = 'https://prod-alerts.vault.azure.net/secrets/smtp-relay-password';

    const customKeys = [
      {
        id: '00000000-0000-4000-8013-000000000801',
        name: 'local-hmac-secret',
        purpose: 'webhook_signing',
        kek_id: 'kek-primary-2026',
        storage_backend: 'internal_envelope',
        algorithm: 'AES-256-GCM',
        version: 1,
        created_by: null,
        created_at: '2026-11-02T09:46:00Z',
        rotated_at: null,
        used_by: [],
      },
      {
        id: '00000000-0000-4000-8013-000000000802',
        name: 'aws-hmac-secret',
        purpose: 'webhook_signing',
        kek_id: '',
        storage_backend: 'aws_secrets_manager',
        external_ref: awsWebhookRef,
        algorithm: 'EXTERNAL',
        version: 2,
        created_by: null,
        created_at: '2026-11-02T09:46:00Z',
        rotated_at: null,
        used_by: [],
      },
      {
        id: '00000000-0000-4000-8013-000000000803',
        name: 'vault-header-token',
        purpose: 'webhook_signing',
        kek_id: '',
        storage_backend: 'hashicorp_vault',
        external_ref: vaultHeaderRef,
        algorithm: 'EXTERNAL',
        version: 3,
        created_by: null,
        created_at: '2026-11-02T09:46:00Z',
        rotated_at: null,
        used_by: [],
      },
      {
        id: '00000000-0000-4000-8013-000000000804',
        name: 'azure-smtp-pass',
        purpose: 'smtp_credential',
        kek_id: '',
        storage_backend: 'azure_key_vault',
        external_ref: azureSmtpRef,
        algorithm: 'EXTERNAL',
        version: 4,
        created_by: null,
        created_at: '2026-11-02T09:46:00Z',
        rotated_at: null,
        used_by: [],
      },
    ];

    server.use(http.get(`${API_BASE}/keys`, () => HttpResponse.json(customKeys)));

    renderAppAs('casey.admin', 'alerts');

    const formRegion = await screen.findByRole('region', { name: /new alert channel/i });
    await user.click(within(formRegion).getByRole('button', { name: /generic https/i }));

    // 1. Webhook HMAC signing secret picker.
    const hmacSelect = await within(formRegion).findByLabelText(/signing secret \(hmac-sha256\)/i);
    expect(
      within(hmacSelect).getByRole('option', { name: 'local-hmac-secret (v1)' }),
    ).toBeInTheDocument();
    expect(
      within(hmacSelect).getByRole('option', { name: 'aws-hmac-secret (v2 · AWS SM)' }),
    ).toBeInTheDocument();
    expect(
      within(hmacSelect).getByRole('option', { name: 'vault-header-token (v3 · Vault)' }),
    ).toBeInTheDocument();

    const newWebhookSecretBtn = within(formRegion).getByRole('button', { name: /\+ new secret/i });
    expect(newWebhookSecretBtn.getAttribute('title') ?? '').not.toMatch(/envelope-encrypted/i);

    await user.selectOptions(hmacSelect, '00000000-0000-4000-8013-000000000801');
    expect(within(formRegion).getByText('Internal Envelope')).toBeInTheDocument();

    await user.selectOptions(hmacSelect, '00000000-0000-4000-8013-000000000802');
    expect(within(formRegion).getByText('AWS Secrets Manager')).toBeInTheDocument();
    await user.click(
      within(formRegion).getByRole('button', { name: truncateExternalRef(awsWebhookRef) }),
    );
    expect(screen.getByText(awsWebhookRef)).toBeInTheDocument();

    // 2. Webhook custom header secret picker.
    await user.click(within(formRegion).getByRole('button', { name: /add header/i }));
    const headerModeSelect = within(formRegion).getByLabelText(/custom header 1 value source/i);
    await user.selectOptions(headerModeSelect, 'secret');

    const headerSecretSelect = within(formRegion).getByLabelText(/custom header 1 secret/i);
    expect(
      within(headerSecretSelect).getByRole('option', { name: 'vault-header-token (v3 · Vault)' }),
    ).toBeInTheDocument();
    await user.selectOptions(headerSecretSelect, '00000000-0000-4000-8013-000000000803');
    expect(within(formRegion).getByText('HashiCorp Vault')).toBeInTheDocument();
    await user.click(
      within(formRegion).getByRole('button', { name: truncateExternalRef(vaultHeaderRef) }),
    );
    expect(screen.getByText(vaultHeaderRef)).toBeInTheDocument();

    // 3. Workspace SMTP Relay secret picker.
    const configureSmtpBtn = await screen.findByRole('button', { name: /configure smtp/i });
    await user.click(configureSmtpBtn);
    const modal = await screen.findByRole('dialog', { name: /configure workspace smtp relay/i });

    const newSmtpSecretBtn = within(modal).getByRole('button', { name: /\+ new secret/i });
    expect(newSmtpSecretBtn.getAttribute('title') ?? '').not.toMatch(/envelope-encrypted/i);

    const smtpSelect = within(modal).getByLabelText(/smtp password secret/i);
    expect(
      within(smtpSelect).getByRole('option', { name: 'azure-smtp-pass (v4 · Azure KV)' }),
    ).toBeInTheDocument();
    await user.selectOptions(smtpSelect, '00000000-0000-4000-8013-000000000804');
    expect(within(modal).getByText('Azure Key Vault')).toBeInTheDocument();
    await user.click(
      within(modal).getByRole('button', { name: truncateExternalRef(azureSmtpRef) }),
    );
    expect(screen.getByText(azureSmtpRef)).toBeInTheDocument();
  });

  it('skips GET /api/notifications/smtp, shows platform-managed SMTP notice, and suppresses Configure SMTP action for non-platform-admins', async () => {
    const user = userEvent.setup();
    const smtpSpy = vi.fn();
    server.use(
      http.get(`${API_BASE}/notifications/smtp`, () => {
        smtpSpy();
        return HttpResponse.json(
          {
            error: { code: 'forbidden', message: 'endpoint requires platform administrator role' },
          },
          { status: 403 },
        );
      }),
    );

    renderAppAs('riley.operator', 'alerts');

    expect(await screen.findByText(/platform-managed smtp relay/i)).toBeVisible();
    expect(screen.queryByRole('region', { name: /workspace smtp relay/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /configure smtp/i })).not.toBeInTheDocument();

    // Selecting Email channel kind must not expose the Configure SMTP button either.
    const emailTypeBtn = await screen.findByRole('button', { name: /^email$/i });
    await user.click(emailTypeBtn);
    expect(screen.queryByRole('button', { name: /configure smtp/i })).not.toBeInTheDocument();
    expect(smtpSpy).not.toHaveBeenCalled();
  });
});
