import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { Policy } from '../api/types';
import { SessionProvider } from '../context/SessionContext';
import { POLICY_CLINICAL } from '../mocks/data';
import { issueMockSession } from '../mocks/handlers';
import { PolicyVersionHistoryDrawer } from './PolicyVersionHistoryDrawer';

const SAMPLE_POLICY: Policy = {
  id: POLICY_CLINICAL,
  connection_id: 'conn-1',
  sink_id: 'sink-1',
  name: 'clinical-lower-env',
  description: 'Synthetic clinical policy',
  environment: 'lower-env',
  target_mode: 'lake',
  latest_version: 2,
  archived_at: null,
  created_by: 'casey.admin',
  created_at: '2026-04-01T00:00:00Z',
};

function renderDrawer(onClose = vi.fn()) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: 0 },
      mutations: { retry: false },
    },
  });
  const session = issueMockSession('casey.admin');

  return {
    onClose,
    ...render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={session}>
          <PolicyVersionHistoryDrawer
            open
            policy={SAMPLE_POLICY}
            latest={undefined}
            canAuthor
            canReviewPreSubmit={false}
            onClose={onClose}
            onRestoreVersion={() => {}}
            onOpenPreSubmitDiff={() => {}}
          />
        </SessionProvider>
      </QueryClientProvider>,
    ),
  };
}

describe('PolicyVersionHistoryDrawer', () => {
  it('uses semantic scrim backdrop classes and preserves its 540px slide-over panel width', () => {
    renderDrawer();

    const backdrop = screen.getByRole('presentation');
    expect(backdrop).toHaveClass('justify-end', 'bg-scrim/40', 'dark:bg-scrim/60');
    expect(backdrop).not.toHaveClass('bg-slate-900/25');

    const dialog = screen.getByRole('dialog', { name: /version history/i });
    expect(dialog).toHaveClass('max-w-[540px]', 'border-l', 'border-outline');
  });

  it('closes on Escape and backdrop click', async () => {
    const user = userEvent.setup();
    const { onClose } = renderDrawer();

    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('presentation'));
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
