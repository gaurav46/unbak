import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { RealtimeEvent } from '../api/types';
import {
  RealtimeActionsContext,
  RealtimeConnectionContext,
  RealtimeFeedContext,
  RealtimeToastsContext,
  type LiveNotificationItem,
  type RealtimeActionsContextValue,
  type RealtimeFeedContextValue,
} from '../context/RealtimeContext';
import type { RealtimeConnectionState, RealtimeTransportKind } from '../lib/realtime/types';
import { RealtimeHeaderControls, RealtimeToastStack } from './RealtimeNotifications';

const SAMPLE_EVENT: RealtimeEvent = {
  id: '00000000-0000-0000-0000-000000000001',
  seq: 1,
  kind: 'policy_version_approved',
  severity: 'success',
  summary: 'Policy v2 approved',
  actor_id: '00000000-0000-0000-0000-000000000010',
  actor_username: 'morgan.approver',
  actor_role: 'approver',
  resource_kind: 'policy',
  resource_id: '00000000-0000-0000-0000-000000000020',
  screen: 'approvals',
  occurred_at: '2026-04-01T12:00:00Z',
};

const PQC_ROTATED_EVENT: RealtimeEvent = {
  id: '00000000-0000-0000-0000-000000000002',
  seq: 2,
  kind: 'pqc_keys_rotated',
  severity: 'warning',
  summary: 'PQC signing keys rotated to pqc-audit-v2',
  actor_id: '00000000-0000-0000-0000-000000000011',
  actor_username: 'casey.admin',
  actor_role: 'admin',
  resource_kind: 'pqc_key',
  resource_id: 'pqc-audit-v2',
  screen: 'security',
  occurred_at: '2026-04-01T12:05:00Z',
};

interface RealtimeTestProvidersProps {
  connectionState: RealtimeConnectionState;
  transportKind?: RealtimeTransportKind;
  feedOverrides?: Partial<RealtimeFeedContextValue>;
  toasts?: readonly RealtimeEvent[];
  actionOverrides?: Partial<RealtimeActionsContextValue>;
  children: ReactNode;
}

function RealtimeTestProviders({
  connectionState,
  transportKind = 'shared-worker',
  feedOverrides,
  toasts = [],
  actionOverrides,
  children,
}: RealtimeTestProvidersProps) {
  const actionsValue: RealtimeActionsContextValue = {
    markRead: vi.fn(),
    markAllRead: vi.fn(),
    dismissToast: vi.fn(),
    pauseToast: vi.fn(),
    resumeToast: vi.fn(),
    setPersistToasts: vi.fn(),
    clearFeed: vi.fn(),
    retryConnection: vi.fn(),
    refreshWorkspace: vi.fn().mockResolvedValue(undefined),
    ...actionOverrides,
  };
  const feedValue: RealtimeFeedContextValue = {
    feed: [],
    unreadCount: 0,
    persistToasts: false,
    ...feedOverrides,
  };
  return (
    <RealtimeActionsContext value={actionsValue}>
      <RealtimeConnectionContext value={{ connectionState, transportKind }}>
        <RealtimeFeedContext value={feedValue}>
          <RealtimeToastsContext value={{ toasts }}>{children}</RealtimeToastsContext>
        </RealtimeFeedContext>
      </RealtimeConnectionContext>
    </RealtimeActionsContext>
  );
}

function renderHeaderControls(
  connectionState: RealtimeConnectionState,
  transportKind: RealtimeTransportKind = 'shared-worker',
) {
  return render(
    <RealtimeTestProviders connectionState={connectionState} transportKind={transportKind}>
      <RealtimeHeaderControls onNavigate={vi.fn()} />
    </RealtimeTestProviders>,
  );
}

describe('RealtimeHeaderControls connection-aware labels and empty states', () => {
  it.each<{
    state: RealtimeConnectionState;
    transport: RealtimeTransportKind;
    statusLabel: string;
    badgeLabel: string;
    subheader: string;
    tooltipTransport: string;
    expectedCopy: RegExp[];
    unexpectedCopy: RegExp[];
  }>([
    {
      state: 'connected',
      transport: 'shared-worker',
      statusLabel: 'Connected',
      badgeLabel: 'Live Sync',
      subheader: 'Live Sync · Connected',
      tooltipTransport: 'SharedWorker WS',
      expectedCopy: [/Connected and listening for live updates across all screens\./i],
      unexpectedCopy: [/SharedWorker WS/i, /Direct WS/i, /Reconnecting to live updates/i],
    },
    {
      state: 'connected',
      transport: 'direct-ws',
      statusLabel: 'Connected',
      badgeLabel: 'Live Sync',
      subheader: 'Live Sync · Connected',
      tooltipTransport: 'Direct WS',
      expectedCopy: [/Connected and listening for live updates across all screens\./i],
      unexpectedCopy: [/SharedWorker WS/i, /Direct WS/i],
    },
    {
      state: 'syncing',
      transport: 'shared-worker',
      statusLabel: 'Syncing…',
      badgeLabel: 'Syncing…',
      subheader: 'Live Sync · Syncing after reconnect',
      tooltipTransport: 'SharedWorker WS',
      expectedCopy: [/Refreshing active views and permissions…/i, /Syncing after reconnect…/i],
      unexpectedCopy: [/Connected and listening for live updates/i, /SharedWorker WS/i],
    },
    {
      state: 'sync_failed',
      transport: 'shared-worker',
      statusLabel: 'Sync incomplete',
      badgeLabel: 'Sync incomplete',
      subheader: 'Live Sync · Sync incomplete',
      tooltipTransport: 'SharedWorker WS',
      expectedCopy: [
        /Live updates are connected, but some views or permissions failed to refresh\./i,
      ],
      unexpectedCopy: [/Connected and listening for live updates/i, /SharedWorker WS/i],
    },
    {
      state: 'connecting',
      transport: 'shared-worker',
      statusLabel: 'Connecting…',
      badgeLabel: 'Connecting…',
      subheader: 'Live Sync · Connecting…',
      tooltipTransport: 'SharedWorker WS',
      expectedCopy: [
        /Reconnecting to live updates…/i,
        /Activity will resume automatically when the server is reachable\./i,
      ],
      unexpectedCopy: [/Connected and listening for live updates/i, /SharedWorker WS/i],
    },
    {
      state: 'reconnecting',
      transport: 'direct-ws',
      statusLabel: 'Reconnecting…',
      badgeLabel: 'Reconnecting…',
      subheader: 'Live Sync · Reconnecting…',
      tooltipTransport: 'Direct WS',
      expectedCopy: [
        /Reconnecting to live updates…/i,
        /Activity will resume automatically when the server is reachable\./i,
      ],
      unexpectedCopy: [/Connected and listening for live updates/i, /Direct WS/i],
    },
    {
      state: 'blocked',
      transport: 'shared-worker',
      statusLabel: 'Blocked',
      badgeLabel: 'Sync blocked',
      subheader: 'Live Sync · Blocked',
      tooltipTransport: 'SharedWorker WS',
      expectedCopy: [
        /Live sync blocked by origin policy/i,
        /REST actions still work, but real-time updates were rejected\. Check your server allowed origins or reverse-proxy Host header\./i,
        /REST API reachable/i,
      ],
      unexpectedCopy: [/Connected and listening for live updates/i, /SharedWorker WS/i],
    },
    {
      state: 'disconnected',
      transport: 'shared-worker',
      statusLabel: 'Offline',
      badgeLabel: 'Offline',
      subheader: 'Live Sync · Offline',
      tooltipTransport: 'SharedWorker WS',
      expectedCopy: [
        /Live updates are offline/i,
        /Your active session stays signed in\. Check that the unbak server is running and retry live sync\./i,
      ],
      unexpectedCopy: [
        /reload/i,
        /REST API reachable/i,
        /Connected and listening for live updates/i,
        /SharedWorker WS/i,
      ],
    },
  ])(
    'renders user-friendly header label and empty-state copy for $state ($transport)',
    async ({
      state,
      transport,
      statusLabel,
      badgeLabel,
      subheader,
      tooltipTransport,
      expectedCopy,
      unexpectedCopy,
    }) => {
      const user = userEvent.setup();
      renderHeaderControls(state, transport);

      const badge = screen.getByRole('button', {
        name: `Live sync status: ${statusLabel} (${tooltipTransport})`,
      });
      expect(badge).toHaveTextContent(badgeLabel);
      expect(badge).not.toHaveAttribute('title');
      expect(badge.textContent).not.toMatch(/SharedWorker WS|Direct WS/i);

      badge.focus();
      await user.keyboard('{Enter}');
      const statusDialog = screen.getByRole('dialog', {
        name: 'Real-time updates status details',
      });
      expect(statusDialog).toHaveTextContent(`${statusLabel} (${tooltipTransport})`);
      await user.keyboard('{Escape}');
      expect(
        screen.queryByRole('dialog', { name: 'Real-time updates status details' }),
      ).not.toBeInTheDocument();
      expect(badge).toHaveFocus();

      const bellButton = screen.getByRole('button', { name: /^live notifications$/i });
      expect(bellButton).toHaveAttribute('aria-expanded', 'false');
      expect(bellButton).not.toHaveAttribute('aria-controls');

      await user.click(bellButton);
      const dialog = screen.getByRole('dialog', { name: /live activity notifications/i });
      expect(dialog.id).toBeTruthy();
      expect(bellButton).toHaveAttribute('aria-expanded', 'true');
      expect(bellButton).toHaveAttribute('aria-controls', dialog.id);

      expect(within(dialog).getByText(subheader)).toBeInTheDocument();
      for (const pattern of expectedCopy) {
        expect(within(dialog).getByText(pattern)).toBeInTheDocument();
      }
      for (const pattern of unexpectedCopy) {
        expect(within(dialog).queryByText(pattern)).not.toBeInTheDocument();
      }
    },
  );

  it('invokes retryConnection when clicking Retry connection in the blocked popover', async () => {
    const user = userEvent.setup();
    const retryConnection = vi.fn();

    render(
      <RealtimeTestProviders
        connectionState="blocked"
        transportKind="shared-worker"
        actionOverrides={{ retryConnection }}
      >
        <RealtimeHeaderControls onNavigate={vi.fn()} />
      </RealtimeTestProviders>,
    );

    const badge = screen.getByRole('button', {
      name: 'Live sync status: Blocked (SharedWorker WS)',
    });
    expect(badge).toHaveTextContent('Sync blocked');

    await user.click(screen.getByRole('button', { name: /^live notifications$/i }));
    const dialog = screen.getByRole('dialog', { name: /live activity notifications/i });
    const retryButton = within(dialog).getByRole('button', { name: /retry connection/i });
    await user.click(retryButton);

    expect(retryConnection).toHaveBeenCalledTimes(1);
  });

  it('invokes retryConnection when clicking Retry connection in the disconnected empty popover', async () => {
    const user = userEvent.setup();
    const retryConnection = vi.fn();

    render(
      <RealtimeTestProviders
        connectionState="disconnected"
        transportKind="shared-worker"
        actionOverrides={{ retryConnection }}
      >
        <RealtimeHeaderControls onNavigate={vi.fn()} />
      </RealtimeTestProviders>,
    );

    const badge = screen.getByRole('button', {
      name: 'Live sync status: Offline (SharedWorker WS)',
    });
    expect(badge).toHaveTextContent('Offline');

    await user.click(screen.getByRole('button', { name: /^live notifications$/i }));
    const dialog = screen.getByRole('dialog', { name: /live activity notifications/i });
    expect(within(dialog).getByText(/your active session stays signed in/i)).toBeInTheDocument();
    expect(within(dialog).queryByText(/reload/i)).not.toBeInTheDocument();
    expect(within(dialog).queryByText(/REST API reachable/i)).not.toBeInTheDocument();

    const retryButton = within(dialog).getByRole('button', { name: /retry connection/i });
    await user.click(retryButton);

    expect(retryConnection).toHaveBeenCalledTimes(1);
  });

  it('renders an offline recovery banner with Retry connection above populated feed items when disconnected', async () => {
    const user = userEvent.setup();
    const retryConnection = vi.fn();

    render(
      <RealtimeTestProviders
        connectionState="disconnected"
        transportKind="shared-worker"
        feedOverrides={{
          feed: [{ event: SAMPLE_EVENT, read: false }],
          unreadCount: 1,
        }}
        actionOverrides={{ retryConnection }}
      >
        <RealtimeHeaderControls onNavigate={vi.fn()} />
      </RealtimeTestProviders>,
    );

    await user.click(screen.getByRole('button', { name: /live notifications \(1 unread\)/i }));
    const dialog = screen.getByRole('dialog', { name: /live activity notifications/i });

    const bannerHeading = within(dialog).getByText(/live updates are offline/i);
    const feedItem = within(dialog).getByText(SAMPLE_EVENT.summary);
    expect(within(dialog).getByText(/your active session stays signed in/i)).toBeInTheDocument();
    expect(within(dialog).queryByText(/REST API reachable/i)).not.toBeInTheDocument();
    expect(
      bannerHeading.compareDocumentPosition(feedItem) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    await user.click(within(dialog).getByRole('button', { name: /retry connection/i }));
    expect(retryConnection).toHaveBeenCalledTimes(1);
  });

  it('aligns the Live Activity popover to the left edge when controls sit near the left side of the viewport', async () => {
    const user = userEvent.setup();
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(112, 64, 140, 32));

    try {
      renderHeaderControls('blocked', 'shared-worker');
      await user.click(screen.getByRole('button', { name: /^live notifications$/i }));
      const dialog = screen.getByRole('dialog', { name: /live activity notifications/i });
      expect(dialog.className).toContain('sm:left-0');
      expect(dialog.className).toContain('sm:right-auto');
    } finally {
      rectSpy.mockRestore();
    }
  });
});

describe('RealtimeHeaderControls keyboard focus and dismissal', () => {
  it('closes the popover when tabbing past the last control and leaves focus on the next header control', async () => {
    const user = userEvent.setup();
    render(
      <RealtimeTestProviders connectionState="connected">
        <header>
          <button type="button">Before notifications</button>
          <RealtimeHeaderControls onNavigate={vi.fn()} />
          <button type="button">Light</button>
        </header>
      </RealtimeTestProviders>,
    );

    const bell = screen.getByRole('button', { name: /^live notifications$/i });
    const nextControl = screen.getByRole('button', { name: 'Light' });

    await user.click(bell);
    const dialog = screen.getByRole('dialog', { name: /live activity notifications/i });
    expect(dialog).toHaveFocus();

    // Tab through controls inside the popover, including the scrollable Live activity feed region.
    await user.tab();
    expect(within(dialog).getByRole('button', { name: /keep toasts open/i })).toHaveFocus();
    await user.tab();
    expect(within(dialog).getByRole('button', { name: /close notifications/i })).toHaveFocus();
    await user.tab();
    expect(within(dialog).getByRole('region', { name: /live activity feed/i })).toHaveFocus();
    expect(
      screen.getByRole('dialog', { name: /live activity notifications/i }),
    ).toBeInTheDocument();

    // Tabbing past the scrollable feed region exits containerRef and closes the dialog without stealing focus.
    await user.tab();
    expect(
      screen.queryByRole('dialog', { name: /live activity notifications/i }),
    ).not.toBeInTheDocument();
    expect(bell).toHaveAttribute('aria-expanded', 'false');
    expect(nextControl).toHaveFocus();
  });

  it('keeps the popover open when clicking non-focusable body or Mark all notifications read, and dismisses on outside mousedown', async () => {
    const user = userEvent.setup();
    const markAllReadSpy = vi.fn();
    render(
      <RealtimeTestProviders
        connectionState="connected"
        feedOverrides={{ feed: [{ event: SAMPLE_EVENT, read: false }], unreadCount: 1 }}
        actionOverrides={{ markAllRead: markAllReadSpy }}
      >
        <div>
          <RealtimeHeaderControls onNavigate={vi.fn()} />
          <p>Outside non-focusable content</p>
        </div>
      </RealtimeTestProviders>,
    );

    const bell = screen.getByRole('button', { name: /live notifications \(1 unread\)/i });
    await user.click(bell);
    const dialog = screen.getByRole('dialog', { name: /live activity notifications/i });

    // Clicking non-focusable popover body keeps the popover open.
    await user.click(within(dialog).getByText(SAMPLE_EVENT.summary));
    expect(
      screen.getByRole('dialog', { name: /live activity notifications/i }),
    ).toBeInTheDocument();

    // Clicking Mark all notifications read invokes markAllRead and keeps the popover open.
    await user.click(within(dialog).getByRole('button', { name: /mark all notifications read/i }));
    expect(markAllReadSpy).toHaveBeenCalledTimes(1);
    expect(
      screen.getByRole('dialog', { name: /live activity notifications/i }),
    ).toBeInTheDocument();

    // Clicking a non-focusable element outside containerRef dismisses via mousedown.
    await user.click(screen.getByText('Outside non-focusable content'));
    expect(
      screen.queryByRole('dialog', { name: /live activity notifications/i }),
    ).not.toBeInTheDocument();
    expect(bell).toHaveAttribute('aria-expanded', 'false');
  });

  it('keeps the popover open on Shift+Tab onto the bell button and closes on the next Shift+Tab outside', async () => {
    const user = userEvent.setup();
    render(
      <RealtimeTestProviders connectionState="connected">
        <header>
          <button type="button">Before notifications</button>
          <RealtimeHeaderControls onNavigate={vi.fn()} />
          <button type="button">Light</button>
        </header>
      </RealtimeTestProviders>,
    );

    const liveSyncBadge = screen.getByRole('button', {
      name: 'Live sync status: Connected (SharedWorker WS)',
    });
    const bell = screen.getByRole('button', { name: /^live notifications$/i });

    await user.click(bell);
    expect(screen.getByRole('dialog', { name: /live activity notifications/i })).toHaveFocus();

    // Shift+Tab onto bellButtonRef keeps the popover open because bellButtonRef is inside containerRef.
    await user.tab({ shift: true });
    expect(bell).toHaveFocus();
    expect(
      screen.getByRole('dialog', { name: /live activity notifications/i }),
    ).toBeInTheDocument();

    // A second Shift+Tab leaves containerRef onto the live-sync badge and closes the popover cleanly.
    await user.tab({ shift: true });
    expect(liveSyncBadge).toHaveFocus();
    expect(
      screen.queryByRole('dialog', { name: /live activity notifications/i }),
    ).not.toBeInTheDocument();
    expect(bell).toHaveAttribute('aria-expanded', 'false');
  });

  it('preserves Escape, close button, and clear feed focus behavior', async () => {
    const user = userEvent.setup();
    const clearFeedSpy = vi.fn();

    function StatefulHarness() {
      const [feed, setFeed] = useState<readonly LiveNotificationItem[]>([
        { event: SAMPLE_EVENT, read: false },
      ]);
      const clearFeed = () => {
        clearFeedSpy();
        setFeed([]);
      };
      return (
        <RealtimeTestProviders
          connectionState="connected"
          feedOverrides={{ feed }}
          actionOverrides={{ clearFeed }}
        >
          <RealtimeHeaderControls onNavigate={vi.fn()} />
        </RealtimeTestProviders>
      );
    }

    render(<StatefulHarness />);

    const bell = screen.getByRole('button', { name: /^live notifications$/i });

    // Escape closes the popover and restores focus to the bell button.
    await user.click(bell);
    expect(
      screen.getByRole('dialog', { name: /live activity notifications/i }),
    ).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(
      screen.queryByRole('dialog', { name: /live activity notifications/i }),
    ).not.toBeInTheDocument();
    expect(bell).toHaveFocus();

    // Activating Clear activity keeps the popover open and moves focus to the Close button.
    await user.click(bell);
    const dialog = screen.getByRole('dialog', { name: /live activity notifications/i });
    const clearButton = within(dialog).getByRole('button', { name: /clear live activity/i });
    const closeButton = within(dialog).getByRole('button', { name: /close notifications/i });
    await user.click(clearButton);
    expect(clearFeedSpy).toHaveBeenCalledTimes(1);
    expect(
      screen.getByRole('dialog', { name: /live activity notifications/i }),
    ).toBeInTheDocument();
    expect(closeButton).toHaveFocus();

    // Clicking Close closes the popover and restores focus to the bell button.
    await user.click(closeButton);
    expect(
      screen.queryByRole('dialog', { name: /live activity notifications/i }),
    ).not.toBeInTheDocument();
    expect(bell).toHaveFocus();
  });

  it('shows Manage alerts link only when canManageAlerts is true and navigates to /alerts', async () => {
    const user = userEvent.setup();
    const onNavigate = vi.fn();

    const { rerender } = render(
      <RealtimeTestProviders connectionState="connected" transportKind="shared-worker">
        <RealtimeHeaderControls onNavigate={onNavigate} canManageAlerts={false} />
      </RealtimeTestProviders>,
    );

    await user.click(screen.getByRole('button', { name: /^live notifications$/i }));
    expect(screen.queryByRole('button', { name: /manage alerts/i })).not.toBeInTheDocument();

    rerender(
      <RealtimeTestProviders connectionState="connected" transportKind="shared-worker">
        <RealtimeHeaderControls onNavigate={onNavigate} canManageAlerts />
      </RealtimeTestProviders>,
    );

    const manageButton = screen.getByRole('button', { name: /manage alerts/i });
    expect(manageButton).toBeInTheDocument();
    await user.click(manageButton);

    expect(onNavigate).toHaveBeenCalledWith({ screen: 'alerts', params: {} }, expect.any(Object));
  });

  it('moves focus to Clear live activity after activating Mark all notifications read', async () => {
    const user = userEvent.setup();

    function StatefulMarkAllHarness() {
      const [feed, setFeed] = useState<readonly LiveNotificationItem[]>([
        { event: PQC_ROTATED_EVENT, read: false },
        { event: SAMPLE_EVENT, read: false },
      ]);
      const unreadCount = feed.reduce((acc, item) => acc + (item.read ? 0 : 1), 0);

      const markAllRead = () => {
        setFeed((prev) => prev.map((item) => (item.read ? item : { ...item, read: true })));
      };

      return (
        <RealtimeTestProviders
          connectionState="connected"
          feedOverrides={{ feed, unreadCount }}
          actionOverrides={{ markAllRead }}
        >
          <RealtimeHeaderControls onNavigate={vi.fn()} />
        </RealtimeTestProviders>
      );
    }

    render(<StatefulMarkAllHarness />);

    await user.click(screen.getByRole('button', { name: /live notifications \(2 unread\)/i }));
    const dialog = screen.getByRole('dialog', { name: /live activity notifications/i });
    const markAllButton = within(dialog).getByRole('button', {
      name: /mark all notifications read/i,
    });
    const clearButton = within(dialog).getByRole('button', { name: /clear live activity/i });

    markAllButton.focus();
    await user.keyboard('{Enter}');

    expect(markAllButton).not.toBeDisabled();
    expect(markAllButton).toHaveAttribute('aria-disabled', 'true');
    expect(
      screen.getByRole('dialog', { name: /live activity notifications/i }),
    ).toBeInTheDocument();
    expect(clearButton).toHaveFocus();
  });

  it('moves focus to the next unread Mark read button, then preceding, then Clear live activity when marking items read', async () => {
    const user = userEvent.setup();
    const THIRD_EVENT: RealtimeEvent = {
      ...SAMPLE_EVENT,
      id: '00000000-0000-0000-0000-000000000003',
      seq: 3,
      summary: 'Pipeline run completed',
    };
    const ALREADY_READ_EVENT: RealtimeEvent = {
      ...SAMPLE_EVENT,
      id: '00000000-0000-0000-0000-000000000004',
      seq: 4,
      summary: 'Snapshot catalog synced',
    };

    function StatefulPerItemReadHarness() {
      const [feed, setFeed] = useState<readonly LiveNotificationItem[]>([
        { event: PQC_ROTATED_EVENT, read: false },
        { event: ALREADY_READ_EVENT, read: true },
        { event: SAMPLE_EVENT, read: false },
        { event: THIRD_EVENT, read: false },
      ]);
      const unreadCount = feed.reduce((acc, item) => acc + (item.read ? 0 : 1), 0);

      const markRead = (eventId: string) => {
        setFeed((prev) =>
          prev.map((item) => (item.event.id === eventId ? { ...item, read: true } : item)),
        );
      };

      return (
        <div>
          <RealtimeTestProviders
            connectionState="connected"
            feedOverrides={{ feed, unreadCount }}
            actionOverrides={{ markRead }}
          >
            <RealtimeHeaderControls onNavigate={vi.fn()} />
          </RealtimeTestProviders>
          <main id="main-content" tabIndex={-1}>
            Main content
          </main>
        </div>
      );
    }

    render(<StatefulPerItemReadHarness />);

    await user.click(screen.getByRole('button', { name: /live notifications \(3 unread\)/i }));
    const dialog = screen.getByRole('dialog', { name: /live activity notifications/i });
    const clearButton = within(dialog).getByRole('button', { name: /clear live activity/i });

    // Marking the first unread item read moves focus to the next unread item's Mark read button (skipping the read item).
    const firstMarkRead = within(dialog).getByRole('button', {
      name: `Mark read: ${PQC_ROTATED_EVENT.summary}`,
    });
    firstMarkRead.focus();
    await user.keyboard('{Enter}');
    expect(
      within(dialog).getByRole('button', { name: `Mark read: ${SAMPLE_EVENT.summary}` }),
    ).toHaveFocus();

    // Marking the last unread item read moves focus to the preceding unread item's Mark read button.
    const lastMarkRead = within(dialog).getByRole('button', {
      name: `Mark read: ${THIRD_EVENT.summary}`,
    });
    lastMarkRead.focus();
    await user.keyboard('{Enter}');
    expect(
      within(dialog).getByRole('button', { name: `Mark read: ${SAMPLE_EVENT.summary}` }),
    ).toHaveFocus();

    // Marking the final remaining unread item read moves focus to Clear live activity inside the dialog.
    await user.keyboard('{Enter}');
    expect(
      screen.getByRole('dialog', { name: /live activity notifications/i }),
    ).toBeInTheDocument();
    expect(clearButton).toHaveFocus();
  });

  it.each<{
    label: string;
    initialState: 'blocked' | 'disconnected';
    feed: readonly LiveNotificationItem[];
  }>([
    { label: 'empty blocked state', initialState: 'blocked', feed: [] },
    { label: 'empty disconnected state', initialState: 'disconnected', feed: [] },
    {
      label: 'populated blocked banner',
      initialState: 'blocked',
      feed: [{ event: SAMPLE_EVENT, read: false }],
    },
    {
      label: 'populated disconnected banner',
      initialState: 'disconnected',
      feed: [{ event: SAMPLE_EVENT, read: false }],
    },
  ])(
    'moves focus to Close notifications after activating Retry connection in $label',
    async ({ initialState, feed }) => {
      const user = userEvent.setup();

      function StatefulRetryHarness() {
        const [connectionState, setConnectionState] =
          useState<RealtimeConnectionState>(initialState);
        const unreadCount = feed.reduce((acc, item) => acc + (item.read ? 0 : 1), 0);

        return (
          <RealtimeTestProviders
            connectionState={connectionState}
            feedOverrides={{ feed, unreadCount }}
            actionOverrides={{
              retryConnection: () => setConnectionState('connecting'),
            }}
          >
            <RealtimeHeaderControls onNavigate={vi.fn()} />
          </RealtimeTestProviders>
        );
      }

      render(<StatefulRetryHarness />);

      await user.click(screen.getByRole('button', { name: /live notifications/i }));
      const dialog = screen.getByRole('dialog', { name: /live activity notifications/i });
      const closeButton = within(dialog).getByRole('button', { name: /close notifications/i });
      const retryButton = within(dialog).getByRole('button', { name: /retry connection/i });

      retryButton.focus();
      await user.keyboard('{Enter}');

      expect(
        within(dialog).queryByRole('button', { name: /retry connection/i }),
      ).not.toBeInTheDocument();
      expect(
        screen.getByRole('dialog', { name: /live activity notifications/i }),
      ).toBeInTheDocument();
      expect(closeButton).toHaveFocus();
    },
  );

  it('does not steal focus if the popover closes before an async retry updates connectionState', async () => {
    const user = userEvent.setup();
    let completeRetry: (() => void) | undefined;

    function AsyncRetryHarness() {
      const [connectionState, setConnectionState] =
        useState<RealtimeConnectionState>('disconnected');

      return (
        <RealtimeTestProviders
          connectionState={connectionState}
          actionOverrides={{
            retryConnection: () => {
              completeRetry = () => setConnectionState('connecting');
            },
          }}
        >
          <RealtimeHeaderControls onNavigate={vi.fn()} />
        </RealtimeTestProviders>
      );
    }

    render(<AsyncRetryHarness />);

    const bell = screen.getByRole('button', { name: /^live notifications$/i });
    await user.click(bell);
    const dialog = screen.getByRole('dialog', { name: /live activity notifications/i });
    const retryButton = within(dialog).getByRole('button', { name: /retry connection/i });

    await user.click(retryButton);
    await user.keyboard('{Escape}');
    expect(bell).toHaveFocus();

    act(() => {
      completeRetry?.();
    });
    expect(bell).toHaveFocus();
  });
});

describe('RealtimeHeaderControls per-item read tracking and route-based labels', () => {
  it('preserves unread state on open, marks individual items read inline or on jump, and disables mark-all-read at zero', async () => {
    const user = userEvent.setup();
    const onNavigate = vi.fn();
    const markReadSpy = vi.fn();
    const markAllReadSpy = vi.fn();

    function StatefulFeedHarness() {
      const [feed, setFeed] = useState<readonly LiveNotificationItem[]>([
        { event: PQC_ROTATED_EVENT, read: false },
        { event: SAMPLE_EVENT, read: false },
      ]);
      const unreadCount = feed.reduce((acc, item) => acc + (item.read ? 0 : 1), 0);

      const markRead = (eventId: string) => {
        markReadSpy(eventId);
        setFeed((prev) =>
          prev.map((item) => (item.event.id === eventId ? { ...item, read: true } : item)),
        );
      };

      const markAllRead = () => {
        markAllReadSpy();
        setFeed((prev) => prev.map((item) => (item.read ? item : { ...item, read: true })));
      };

      return (
        <RealtimeTestProviders
          connectionState="connected"
          feedOverrides={{ feed, unreadCount }}
          actionOverrides={{ markRead, markAllRead }}
        >
          <RealtimeHeaderControls onNavigate={onNavigate} />
        </RealtimeTestProviders>
      );
    }

    render(<StatefulFeedHarness />);

    // Opening Live Activity preserves unreadCount and unread row styling without calling markAllRead.
    await user.click(screen.getByRole('button', { name: /live notifications \(2 unread\)/i }));
    expect(markAllReadSpy).not.toHaveBeenCalled();

    const dialog = screen.getByRole('dialog', { name: /live activity notifications/i });
    expect(within(dialog).getByText('2 unread')).toBeInTheDocument();
    expect(
      within(dialog).getByRole('button', { name: /mark all notifications read/i }),
    ).toBeEnabled();

    const pqcSummary = within(dialog).getByText(PQC_ROTATED_EVENT.summary);
    const pqcRow = pqcSummary.closest('div.px-4');
    expect(pqcRow).toHaveClass('bg-indigo-50/40');

    // Clicking the inline Mark read button marks only that item read and keeps the popover open.
    await user.click(
      within(dialog).getByRole('button', {
        name: `Mark read: ${SAMPLE_EVENT.summary}`,
      }),
    );
    expect(markReadSpy).toHaveBeenCalledWith(SAMPLE_EVENT.id);
    expect(
      screen.getByRole('dialog', { name: /live activity notifications/i }),
    ).toBeInTheDocument();
    expect(within(dialog).getByText('1 unread')).toBeInTheDocument();
    expect(
      within(dialog).queryByRole('button', { name: `Mark read: ${SAMPLE_EVENT.summary}` }),
    ).not.toBeInTheDocument();
    expect(pqcRow).toHaveClass('bg-indigo-50/40');

    // Clicking the header Mark all notifications read button clears remaining unread items and disables itself.
    await user.click(within(dialog).getByRole('button', { name: /mark all notifications read/i }));
    expect(markAllReadSpy).toHaveBeenCalledTimes(1);
    expect(within(dialog).queryByText(/unread/i)).not.toBeInTheDocument();
    const markAllAfterClick = within(dialog).getByRole('button', {
      name: /mark all notifications read/i,
    });
    expect(markAllAfterClick).not.toBeDisabled();
    expect(markAllAfterClick).toHaveAttribute('aria-disabled', 'true');
    expect(pqcRow).toHaveClass('bg-white');
  });

  it('marks item read on row jump, closes the popover, and uses route-derived PQC Key Management labels', async () => {
    const user = userEvent.setup();
    const onNavigate = vi.fn();
    const markReadSpy = vi.fn();

    render(
      <RealtimeTestProviders
        connectionState="connected"
        feedOverrides={{
          feed: [{ event: PQC_ROTATED_EVENT, read: false }],
          unreadCount: 1,
        }}
        toasts={[
          {
            ...PQC_ROTATED_EVENT,
            screen: 'users',
          },
        ]}
        actionOverrides={{ markRead: markReadSpy }}
      >
        <RealtimeHeaderControls onNavigate={onNavigate} />
        <RealtimeToastStack onNavigate={onNavigate} />
      </RealtimeTestProviders>,
    );

    // Toast action button derives "View in Post-Quantum Keys" from the resolved AppRoute even if event.screen is legacy "users".
    const toastJump = screen.getByRole('button', { name: /view in post-quantum keys/i });
    expect(toastJump).toBeInTheDocument();

    // Popover action button displays "Open Post-Quantum Keys", marks the item read, closes the popover, and navigates to /keys?tab=pqc.
    await user.click(screen.getByRole('button', { name: /live notifications \(1 unread\)/i }));
    const dialog = screen.getByRole('dialog', { name: /live activity notifications/i });
    const rowJump = within(dialog).getByRole('button', { name: /open post-quantum keys/i });
    await user.click(rowJump);

    expect(markReadSpy).toHaveBeenCalledWith(PQC_ROTATED_EVENT.id);
    expect(
      screen.queryByRole('dialog', { name: /live activity notifications/i }),
    ).not.toBeInTheDocument();
    expect(onNavigate).toHaveBeenCalledWith(
      { screen: 'keys', params: { tab: 'pqc' } },
      expect.any(Object),
    );
  });

  it('marks clicked toast events read and decrements unreadCount while keeping close-button dismissals unread', async () => {
    const user = userEvent.setup();
    const onNavigate = vi.fn();
    const markReadSpy = vi.fn();
    const dismissToastSpy = vi.fn();

    function StatefulToastAndBellHarness() {
      const [feed, setFeed] = useState<readonly LiveNotificationItem[]>([
        { event: PQC_ROTATED_EVENT, read: false },
        { event: SAMPLE_EVENT, read: false },
      ]);
      const [toasts, setToasts] = useState<readonly RealtimeEvent[]>([
        PQC_ROTATED_EVENT,
        SAMPLE_EVENT,
      ]);
      const unreadCount = feed.reduce((acc, item) => acc + (item.read ? 0 : 1), 0);

      const markRead = (eventId: string) => {
        markReadSpy(eventId);
        setFeed((prev) =>
          prev.map((item) => (item.event.id === eventId ? { ...item, read: true } : item)),
        );
      };

      const dismissToast = (eventId: string) => {
        dismissToastSpy(eventId);
        setToasts((prev) => prev.filter((item) => item.id !== eventId));
      };

      return (
        <RealtimeTestProviders
          connectionState="connected"
          feedOverrides={{ feed, unreadCount }}
          toasts={toasts}
          actionOverrides={{ markRead, dismissToast }}
        >
          <RealtimeHeaderControls onNavigate={onNavigate} />
          <RealtimeToastStack onNavigate={onNavigate} />
        </RealtimeTestProviders>
      );
    }

    render(<StatefulToastAndBellHarness />);

    expect(
      screen.getByRole('button', { name: /live notifications \(2 unread\)/i }),
    ).toBeInTheDocument();

    // Clicking "View in Approvals" marks the event read, dismisses the toast, and decrements unreadCount.
    await user.click(screen.getByRole('button', { name: /view in approvals/i }));
    expect(markReadSpy).toHaveBeenCalledWith(SAMPLE_EVENT.id);
    expect(dismissToastSpy).toHaveBeenCalledWith(SAMPLE_EVENT.id);
    expect(onNavigate).toHaveBeenCalledWith(
      { screen: 'approvals', params: { versionId: SAMPLE_EVENT.resource_id } },
      expect.any(Object),
    );
    expect(
      screen.getByRole('button', { name: /live notifications \(1 unread\)/i }),
    ).toBeInTheDocument();

    // Clicking the toast close X button dismisses the toast without marking the item read.
    await user.click(
      screen.getByRole('button', { name: `Dismiss notification: ${PQC_ROTATED_EVENT.summary}` }),
    );
    expect(dismissToastSpy).toHaveBeenCalledWith(PQC_ROTATED_EVENT.id);
    expect(markReadSpy).toHaveBeenCalledTimes(1);
    expect(
      screen.getByRole('button', { name: /live notifications \(1 unread\)/i }),
    ).toBeInTheDocument();

    // Opening the Live Activity popover confirms the X-dismissed item is still unread while the clicked toast is read.
    await user.click(screen.getByRole('button', { name: /live notifications \(1 unread\)/i }));
    const dialog = screen.getByRole('dialog', { name: /live activity notifications/i });
    expect(
      within(dialog).getByRole('button', { name: `Mark read: ${PQC_ROTATED_EVENT.summary}` }),
    ).toBeInTheDocument();
    expect(
      within(dialog).queryByRole('button', { name: `Mark read: ${SAMPLE_EVENT.summary}` }),
    ).not.toBeInTheDocument();
  });

  it('waits to mark a clicked toast read until deferred navigation completes', async () => {
    const user = userEvent.setup();
    const markReadSpy = vi.fn();
    const dismissToastSpy = vi.fn();
    let completeNavigation: (() => void) | undefined;
    const onNavigate = vi.fn((_route, options?: { onComplete?: () => void }) => {
      completeNavigation = options?.onComplete;
      return false;
    });

    render(
      <RealtimeTestProviders
        connectionState="connected"
        feedOverrides={{
          feed: [{ event: SAMPLE_EVENT, read: false }],
          unreadCount: 1,
        }}
        toasts={[SAMPLE_EVENT]}
        actionOverrides={{ markRead: markReadSpy, dismissToast: dismissToastSpy }}
      >
        <RealtimeToastStack onNavigate={onNavigate} />
      </RealtimeTestProviders>,
    );

    await user.click(screen.getByRole('button', { name: /view in approvals/i }));
    expect(markReadSpy).not.toHaveBeenCalled();
    expect(dismissToastSpy).not.toHaveBeenCalled();

    completeNavigation?.();
    expect(markReadSpy).toHaveBeenCalledWith(SAMPLE_EVENT.id);
    expect(dismissToastSpy).toHaveBeenCalledWith(SAMPLE_EVENT.id);
  });

  it.each<{
    label: string;
    feed: readonly LiveNotificationItem[];
  }>([
    {
      label: 'populated feed',
      feed: [{ event: SAMPLE_EVENT, read: false }],
    },
    {
      label: 'empty feed',
      feed: [],
    },
  ])(
    'preserves Refresh now focus across sync_failed -> syncing -> connected ($label), suppresses duplicate refreshes, and announces transitions',
    async ({ feed }) => {
      const user = userEvent.setup();
      let resolveRefresh: (() => void) | undefined;
      const refreshSpy = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveRefresh = resolve;
          }),
      );

      function StatefulSyncRecoveryHarness() {
        const [connectionState, setConnectionState] =
          useState<RealtimeConnectionState>('sync_failed');
        const unreadCount = feed.reduce((acc, item) => acc + (item.read ? 0 : 1), 0);

        const refreshWorkspace = async () => {
          setConnectionState('syncing');
          await refreshSpy();
          setConnectionState('connected');
        };

        return (
          <RealtimeTestProviders
            connectionState={connectionState}
            feedOverrides={{ feed, unreadCount }}
            actionOverrides={{ refreshWorkspace }}
          >
            <RealtimeHeaderControls onNavigate={vi.fn()} />
          </RealtimeTestProviders>
        );
      }

      render(<StatefulSyncRecoveryHarness />);

      const liveStatus = screen.getByRole('status');
      expect(liveStatus).toHaveAttribute('aria-live', 'polite');
      expect(liveStatus).toHaveAttribute('aria-atomic', 'true');
      expect(liveStatus).toBeEmptyDOMElement();

      const badge = screen.getByRole('button', {
        name: 'Live sync status: Sync incomplete (SharedWorker WS)',
      });
      expect(badge).toHaveTextContent('Sync incomplete');

      await user.click(screen.getByRole('button', { name: /live notifications/i }));
      const dialog = screen.getByRole('dialog', { name: /live activity notifications/i });
      const closeButton = within(dialog).getByRole('button', { name: /close notifications/i });
      const refreshButton = within(dialog).getByRole('button', { name: /refresh now/i });

      refreshButton.focus();
      await user.keyboard('{Enter}');

      expect(refreshSpy).toHaveBeenCalledTimes(1);
      expect(
        screen.getByRole('button', { name: 'Live sync status: Syncing… (SharedWorker WS)' }),
      ).toHaveTextContent('Syncing…');
      expect(within(dialog).getByRole('button', { name: /refresh now/i })).toBe(refreshButton);
      expect(refreshButton).toHaveFocus();
      expect(refreshButton).toHaveAttribute('aria-busy', 'true');
      expect(refreshButton).toHaveAttribute('aria-disabled', 'true');
      expect(refreshButton).not.toBeDisabled();
      expect(liveStatus).toHaveTextContent(/refreshing active views and permissions/i);

      // Duplicate activation while soft-disabled must not trigger another refresh.
      await user.keyboard('{Enter}');
      expect(refreshSpy).toHaveBeenCalledTimes(1);
      expect(refreshButton).toHaveFocus();

      await act(async () => {
        resolveRefresh?.();
        await Promise.resolve();
      });

      expect(
        screen.getByRole('button', { name: 'Live sync status: Connected (SharedWorker WS)' }),
      ).toHaveTextContent('Live Sync');
      expect(
        within(dialog).queryByRole('button', { name: /refresh now/i }),
      ).not.toBeInTheDocument();
      expect(closeButton).toHaveFocus();
      expect(liveStatus).toHaveTextContent(/live sync restored/i);
    },
  );

  it('keeps focus on Refresh now across sync_failed -> syncing -> sync_failed retries and announces each transition', async () => {
    const user = userEvent.setup();
    let finishAttempt: ((outcome: 'connected' | 'sync_failed') => void) | undefined;
    const refreshSpy = vi.fn(
      () =>
        new Promise<'connected' | 'sync_failed'>((resolve) => {
          finishAttempt = resolve;
        }),
    );

    function StatefulSyncRetryHarness() {
      const [connectionState, setConnectionState] =
        useState<RealtimeConnectionState>('sync_failed');

      const refreshWorkspace = async () => {
        setConnectionState('syncing');
        const nextState = await refreshSpy();
        setConnectionState(nextState);
      };

      return (
        <RealtimeTestProviders
          connectionState={connectionState}
          feedOverrides={{
            feed: [{ event: SAMPLE_EVENT, read: false }],
            unreadCount: 1,
          }}
          actionOverrides={{ refreshWorkspace }}
        >
          <RealtimeHeaderControls onNavigate={vi.fn()} />
        </RealtimeTestProviders>
      );
    }

    render(<StatefulSyncRetryHarness />);

    const liveStatus = screen.getByRole('status');
    expect(liveStatus).toBeEmptyDOMElement();

    await user.click(screen.getByRole('button', { name: /live notifications \(1 unread\)/i }));
    const dialog = screen.getByRole('dialog', { name: /live activity notifications/i });
    const closeButton = within(dialog).getByRole('button', { name: /close notifications/i });
    const refreshButton = within(dialog).getByRole('button', { name: /refresh now/i });

    refreshButton.focus();
    await user.keyboard('{Enter}');

    expect(refreshSpy).toHaveBeenCalledTimes(1);
    expect(refreshButton).toHaveFocus();
    expect(refreshButton).toHaveAttribute('aria-busy', 'true');
    expect(refreshButton).toHaveAttribute('aria-disabled', 'true');
    expect(liveStatus).toHaveTextContent(/refreshing active views and permissions/i);

    await act(async () => {
      finishAttempt?.('sync_failed');
      await Promise.resolve();
    });

    expect(
      screen.getByRole('button', { name: 'Live sync status: Sync incomplete (SharedWorker WS)' }),
    ).toHaveTextContent('Sync incomplete');
    expect(within(dialog).getByRole('button', { name: /refresh now/i })).toBe(refreshButton);
    expect(refreshButton).toHaveFocus();
    expect(refreshButton).not.toHaveAttribute('aria-busy');
    expect(refreshButton).not.toHaveAttribute('aria-disabled');
    expect(liveStatus).toHaveTextContent(/sync incomplete/i);

    // Retry again and succeed: focus restores to Close notifications.
    await user.keyboard('{Enter}');
    expect(refreshSpy).toHaveBeenCalledTimes(2);
    expect(refreshButton).toHaveFocus();
    expect(liveStatus).toHaveTextContent(/refreshing active views and permissions/i);

    await act(async () => {
      finishAttempt?.('connected');
      await Promise.resolve();
    });

    expect(within(dialog).queryByRole('button', { name: /refresh now/i })).not.toBeInTheDocument();
    expect(closeButton).toHaveFocus();
    expect(liveStatus).toHaveTextContent(/live sync restored/i);
  });

  it('does not steal focus if the user tabs away from Refresh now before sync recovers', async () => {
    const user = userEvent.setup();
    let resolveRefresh: (() => void) | undefined;

    function StatefulBackgroundRecoveryHarness() {
      const [connectionState, setConnectionState] =
        useState<RealtimeConnectionState>('sync_failed');

      const refreshWorkspace = async () => {
        setConnectionState('syncing');
        await new Promise<void>((resolve) => {
          resolveRefresh = resolve;
        });
        setConnectionState('connected');
      };

      return (
        <RealtimeTestProviders
          connectionState={connectionState}
          feedOverrides={{
            feed: [{ event: SAMPLE_EVENT, read: false }],
            unreadCount: 1,
          }}
          actionOverrides={{ refreshWorkspace }}
        >
          <RealtimeHeaderControls onNavigate={vi.fn()} />
        </RealtimeTestProviders>
      );
    }

    render(<StatefulBackgroundRecoveryHarness />);

    const liveStatus = screen.getByRole('status');
    await user.click(screen.getByRole('button', { name: /live notifications \(1 unread\)/i }));
    const dialog = screen.getByRole('dialog', { name: /live activity notifications/i });
    const keepToastsButton = within(dialog).getByRole('button', { name: /keep toasts open/i });
    const refreshButton = within(dialog).getByRole('button', { name: /refresh now/i });

    refreshButton.focus();
    await user.keyboard('{Enter}');
    expect(refreshButton).toHaveFocus();

    keepToastsButton.focus();
    expect(keepToastsButton).toHaveFocus();

    await act(async () => {
      resolveRefresh?.();
      await Promise.resolve();
    });

    expect(within(dialog).queryByRole('button', { name: /refresh now/i })).not.toBeInTheDocument();
    expect(keepToastsButton).toHaveFocus();
    expect(liveStatus).toHaveTextContent(/live sync restored/i);
  });

  it('keeps Mark all notifications read focusable with SoftDisabledButton tooltip and blocks activation when all items are read', async () => {
    const user = userEvent.setup();
    const markAllReadSpy = vi.fn();

    render(
      <RealtimeTestProviders
        connectionState="connected"
        feedOverrides={{
          feed: [{ event: SAMPLE_EVENT, read: true }],
          unreadCount: 0,
        }}
        actionOverrides={{ markAllRead: markAllReadSpy }}
      >
        <RealtimeHeaderControls onNavigate={vi.fn()} />
      </RealtimeTestProviders>,
    );

    await user.click(screen.getByRole('button', { name: /live notifications/i }));
    const dialog = screen.getByRole('dialog', { name: /live activity notifications/i });
    const markAllButton = within(dialog).getByRole('button', {
      name: /mark all notifications read/i,
    });

    expect(markAllButton).not.toBeDisabled();
    expect(markAllButton).toHaveAttribute('aria-disabled', 'true');
    expect(markAllButton).toHaveAttribute('aria-describedby');
    expect(markAllButton).toHaveAccessibleDescription('All notifications are already read.');

    act(() => {
      markAllButton.focus();
    });
    expect(markAllButton).toHaveFocus();
    expect(screen.getByRole('tooltip')).toHaveTextContent('All notifications are already read.');

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    expect(markAllButton).toHaveFocus();
    expect(
      screen.getByRole('dialog', { name: /live activity notifications/i }),
    ).toBeInTheDocument();

    await user.keyboard('{Enter}');
    await user.keyboard(' ');
    await user.click(markAllButton);
    expect(markAllReadSpy).not.toHaveBeenCalled();
  });
});
