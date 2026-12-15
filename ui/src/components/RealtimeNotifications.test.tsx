import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { RealtimeEvent } from '../api/types';
import {
  RealtimeActionsContext,
  RealtimeConnectionContext,
  RealtimeFeedContext,
  type LiveNotificationItem,
  type RealtimeActionsContextValue,
  type RealtimeFeedContextValue,
} from '../context/RealtimeContext';
import type { RealtimeConnectionState, RealtimeTransportKind } from '../lib/realtime/types';
import { RealtimeHeaderControls } from './RealtimeNotifications';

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

interface RealtimeTestProvidersProps {
  connectionState: RealtimeConnectionState;
  transportKind?: RealtimeTransportKind;
  feedOverrides?: Partial<RealtimeFeedContextValue>;
  actionOverrides?: Partial<RealtimeActionsContextValue>;
  children: ReactNode;
}

function RealtimeTestProviders({
  connectionState,
  transportKind = 'shared-worker',
  feedOverrides,
  actionOverrides,
  children,
}: RealtimeTestProvidersProps) {
  const actionsValue: RealtimeActionsContextValue = {
    markAllRead: vi.fn(),
    dismissToast: vi.fn(),
    pauseToast: vi.fn(),
    resumeToast: vi.fn(),
    setPersistToasts: vi.fn(),
    clearFeed: vi.fn(),
    ...actionOverrides,
  };
  const feedValue: RealtimeFeedContextValue = {
    feed: [],
    unreadCount: 0,
    persistToasts: false,
    ...feedOverrides,
  };
  return (
    <RealtimeActionsContext.Provider value={actionsValue}>
      <RealtimeConnectionContext.Provider value={{ connectionState, transportKind }}>
        <RealtimeFeedContext.Provider value={feedValue}>{children}</RealtimeFeedContext.Provider>
      </RealtimeConnectionContext.Provider>
    </RealtimeActionsContext.Provider>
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
    badgeLabel: string;
    subheader: string;
    tooltipTransport: string;
    expectedCopy: RegExp[];
    unexpectedCopy: RegExp[];
  }>([
    {
      state: 'connected',
      transport: 'shared-worker',
      badgeLabel: 'Live Sync',
      subheader: 'Live Sync · Connected',
      tooltipTransport: 'SharedWorker WS',
      expectedCopy: [/Connected and listening for live updates across all screens\./i],
      unexpectedCopy: [/SharedWorker WS/i, /Direct WS/i, /Reconnecting to live updates/i],
    },
    {
      state: 'connected',
      transport: 'direct-ws',
      badgeLabel: 'Live Sync',
      subheader: 'Live Sync · Connected',
      tooltipTransport: 'Direct WS',
      expectedCopy: [/Connected and listening for live updates across all screens\./i],
      unexpectedCopy: [/SharedWorker WS/i, /Direct WS/i],
    },
    {
      state: 'connecting',
      transport: 'shared-worker',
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
      state: 'disconnected',
      transport: 'shared-worker',
      badgeLabel: 'Offline',
      subheader: 'Live Sync · Offline',
      tooltipTransport: 'SharedWorker WS',
      expectedCopy: [
        /Live updates are offline\./i,
        /Check that the unbak server is running and reload if needed\./i,
      ],
      unexpectedCopy: [/Connected and listening for live updates/i, /SharedWorker WS/i],
    },
  ])(
    'renders user-friendly header label and empty-state copy for $state ($transport)',
    async ({
      state,
      transport,
      badgeLabel,
      subheader,
      tooltipTransport,
      expectedCopy,
      unexpectedCopy,
    }) => {
      const user = userEvent.setup();
      renderHeaderControls(state, transport);

      const badge = screen.getByRole('group', { name: `Live sync status: ${state}` });
      expect(badge).toHaveTextContent(badgeLabel);
      expect(badge).toHaveAttribute('title', expect.stringContaining(tooltipTransport));
      expect(badge.textContent).not.toMatch(/SharedWorker WS|Direct WS/i);

      await user.click(screen.getByRole('button', { name: /^live notifications$/i }));
      const dialog = screen.getByRole('dialog', { name: /live activity notifications/i });

      expect(within(dialog).getByText(subheader)).toBeInTheDocument();
      for (const pattern of expectedCopy) {
        expect(within(dialog).getByText(pattern)).toBeInTheDocument();
      }
      for (const pattern of unexpectedCopy) {
        expect(within(dialog).queryByText(pattern)).not.toBeInTheDocument();
      }
    },
  );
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
        feedOverrides={{ feed: [{ event: SAMPLE_EVENT, read: false }] }}
        actionOverrides={{ markAllRead: markAllReadSpy }}
      >
        <div>
          <RealtimeHeaderControls onNavigate={vi.fn()} />
          <p>Outside non-focusable content</p>
        </div>
      </RealtimeTestProviders>,
    );

    const bell = screen.getByRole('button', { name: /^live notifications$/i });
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

    const beforeControl = screen.getByRole('button', { name: 'Before notifications' });
    const bell = screen.getByRole('button', { name: /^live notifications$/i });

    await user.click(bell);
    expect(screen.getByRole('dialog', { name: /live activity notifications/i })).toHaveFocus();

    // Shift+Tab onto bellButtonRef keeps the popover open because bellButtonRef is inside containerRef.
    await user.tab({ shift: true });
    expect(bell).toHaveFocus();
    expect(
      screen.getByRole('dialog', { name: /live activity notifications/i }),
    ).toBeInTheDocument();

    // A second Shift+Tab leaves containerRef and closes the popover cleanly.
    await user.tab({ shift: true });
    expect(beforeControl).toHaveFocus();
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

  it('shows Manage alerts link only when canManageAlerts is true and navigates to /security?tab=notifications', async () => {
    const user = userEvent.setup();
    const onNavigate = vi.fn();

    const { rerender } = render(
      <RealtimeContext.Provider value={makeContextValue('connected', 'shared-worker')}>
        <RealtimeHeaderControls onNavigate={onNavigate} canManageAlerts={false} />
      </RealtimeContext.Provider>,
    );

    await user.click(screen.getByRole('button', { name: /^live notifications$/i }));
    expect(screen.queryByRole('button', { name: /manage alerts/i })).not.toBeInTheDocument();

    rerender(
      <RealtimeContext.Provider value={makeContextValue('connected', 'shared-worker')}>
        <RealtimeHeaderControls onNavigate={onNavigate} canManageAlerts />
      </RealtimeContext.Provider>,
    );

    const manageButton = screen.getByRole('button', { name: /manage alerts/i });
    expect(manageButton).toBeInTheDocument();
    await user.click(manageButton);

    expect(onNavigate).toHaveBeenCalledWith(
      { screen: 'security', params: { tab: 'notifications' } },
      expect.any(Object),
    );
  });
});
