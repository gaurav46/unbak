import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { RealtimeContext, type RealtimeContextValue } from '../context/RealtimeContext';
import type { RealtimeConnectionState, RealtimeTransportKind } from '../lib/realtime/types';
import { RealtimeHeaderControls } from './RealtimeNotifications';

function makeContextValue(
  connectionState: RealtimeConnectionState,
  transportKind: RealtimeTransportKind = 'shared-worker',
): RealtimeContextValue {
  return {
    connectionState,
    transportKind,
    feed: [],
    toasts: [],
    unreadCount: 0,
    persistToasts: false,
    markAllRead: vi.fn(),
    dismissToast: vi.fn(),
    pauseToast: vi.fn(),
    resumeToast: vi.fn(),
    setPersistToasts: vi.fn(),
    clearFeed: vi.fn(),
  };
}

function renderHeaderControls(
  connectionState: RealtimeConnectionState,
  transportKind: RealtimeTransportKind = 'shared-worker',
) {
  return render(
    <RealtimeContext.Provider value={makeContextValue(connectionState, transportKind)}>
      <RealtimeHeaderControls onNavigate={vi.fn()} />
    </RealtimeContext.Provider>,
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
