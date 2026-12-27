import { useState } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LiveAnnouncerProvider } from '../context/LiveAnnouncerContext';
import {
  DEFAULT_FILTER_ANNOUNCE_DEBOUNCE_MS,
  useFilteredResultAnnouncement,
  type FilteredResultAnnouncementOptions,
} from './useFilteredResultAnnouncement';

interface HarnessProps {
  items: readonly string[];
  isLoading?: boolean;
  isError?: boolean;
  omitTotalCount?: boolean;
  debounceMs?: number;
  singularLabel?: string;
  pluralLabel?: string;
  emptyMessage?: string;
  formatMessage?: FilteredResultAnnouncementOptions['formatMessage'];
}

function FilterAnnouncementHarness({
  items,
  isLoading = false,
  isError = false,
  omitTotalCount = false,
  debounceMs,
  singularLabel = 'record',
  pluralLabel = 'records',
  emptyMessage,
  formatMessage,
}: HarnessProps) {
  const [query, setQuery] = useState('');
  const [prefix, setPrefix] = useState<'all' | 'a' | 'z'>('all');

  const filtered = items.filter((item) => {
    if (prefix !== 'all' && !item.toLowerCase().startsWith(prefix)) {
      return false;
    }
    if (query.trim() && !item.toLowerCase().includes(query.trim().toLowerCase())) {
      return false;
    }
    return true;
  });

  const { notifyFilterChange } = useFilteredResultAnnouncement({
    filteredCount: filtered.length,
    totalCount: omitTotalCount ? undefined : items.length,
    singularLabel,
    pluralLabel,
    emptyMessage,
    formatMessage,
    isLoading,
    isError,
    debounceMs,
  });

  return (
    <div>
      <input
        aria-label="Search records"
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          notifyFilterChange('debounced');
        }}
      />
      <select
        aria-label="Filter prefix"
        value={prefix}
        onChange={(e) => {
          setPrefix(e.target.value as 'all' | 'a' | 'z');
          notifyFilterChange('immediate');
        }}
      >
        <option value="all">All</option>
        <option value="a">Starts with A</option>
        <option value="z">Starts with Z</option>
      </select>
      <button
        type="button"
        onClick={() => {
          setQuery('');
          setPrefix('all');
          notifyFilterChange('immediate');
        }}
      >
        Clear filters
      </button>
    </div>
  );
}

describe('useFilteredResultAnnouncement', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('skips announcements on initial mount and on passive data refreshes', () => {
    const { rerender } = render(
      <LiveAnnouncerProvider>
        <FilterAnnouncementHarness items={['Alpha', 'Beta', 'Gamma']} />
      </LiveAnnouncerProvider>,
    );

    const announcer = screen.getByTestId('live-announcer');
    expect(announcer).toHaveTextContent('');

    // Simulate a background refetch returning different data without user filter interaction.
    rerender(
      <LiveAnnouncerProvider>
        <FilterAnnouncementHarness items={['Alpha', 'Beta', 'Gamma', 'Delta']} />
      </LiveAnnouncerProvider>,
    );
    expect(announcer).toHaveTextContent('');

    // Simulate a manual refresh loading cycle without user filter interaction.
    rerender(
      <LiveAnnouncerProvider>
        <FilterAnnouncementHarness items={['Alpha', 'Beta', 'Gamma', 'Delta']} isLoading={true} />
      </LiveAnnouncerProvider>,
    );
    rerender(
      <LiveAnnouncerProvider>
        <FilterAnnouncementHarness items={['Alpha', 'Beta']} isLoading={false} />
      </LiveAnnouncerProvider>,
    );
    expect(announcer).toHaveTextContent('');
  });

  it('debounces text search announcements and resets the timer while typing', () => {
    vi.useFakeTimers();

    render(
      <LiveAnnouncerProvider>
        <FilterAnnouncementHarness items={['Alpha', 'Apricot', 'Beta']} />
      </LiveAnnouncerProvider>,
    );

    const announcer = screen.getByTestId('live-announcer');
    const search = screen.getByLabelText('Search records');

    fireEvent.change(search, { target: { value: 'a' } });
    act(() => {
      vi.advanceTimersByTime(DEFAULT_FILTER_ANNOUNCE_DEBOUNCE_MS - 50);
    });
    expect(announcer).toHaveTextContent('');

    fireEvent.change(search, { target: { value: 'alp' } });
    act(() => {
      vi.advanceTimersByTime(DEFAULT_FILTER_ANNOUNCE_DEBOUNCE_MS - 50);
    });
    expect(announcer).toHaveTextContent('');

    act(() => {
      vi.advanceTimersByTime(50);
    });
    expect(announcer).toHaveTextContent('Showing 1 of 3 records.');
  });

  it('cancels a pending debounced announcement when the consuming component unmounts', () => {
    vi.useFakeTimers();
    const formatMessage = vi.fn(
      ({ filteredCount, totalCount }: { filteredCount: number; totalCount?: number }) =>
        `Showing ${filteredCount} of ${totalCount ?? '?'} records.`,
    );

    const { rerender } = render(
      <LiveAnnouncerProvider>
        <FilterAnnouncementHarness items={['Alpha', 'Beta']} formatMessage={formatMessage} />
      </LiveAnnouncerProvider>,
    );

    const announcer = screen.getByTestId('live-announcer');
    fireEvent.change(screen.getByLabelText('Search records'), { target: { value: 'al' } });

    // Unmount the consumer while keeping LiveAnnouncerProvider mounted to observe stray timers.
    rerender(<LiveAnnouncerProvider>{null}</LiveAnnouncerProvider>);

    act(() => {
      vi.advanceTimersByTime(DEFAULT_FILTER_ANNOUNCE_DEBOUNCE_MS + 100);
    });

    expect(formatMessage).not.toHaveBeenCalled();
    expect(announcer).toHaveTextContent('');
  });

  it('announces discrete filter changes and clear actions immediately and cancels pending debounce', () => {
    vi.useFakeTimers();

    render(
      <LiveAnnouncerProvider>
        <FilterAnnouncementHarness
          items={['Alpha', 'Beta']}
          emptyMessage="No records match the current filters."
        />
      </LiveAnnouncerProvider>,
    );

    const announcer = screen.getByTestId('live-announcer');
    const search = screen.getByLabelText('Search records');
    const select = screen.getByLabelText('Filter prefix');

    // Start typing (pending debounce), then immediately select a discrete zero-match option.
    fireEvent.change(search, { target: { value: 'al' } });
    fireEvent.change(select, { target: { value: 'z' } });

    expect(announcer).toHaveTextContent('No records match the current filters.');

    // Advancing past the debounce window should not overwrite with a stale debounced message.
    act(() => {
      vi.advanceTimersByTime(DEFAULT_FILTER_ANNOUNCE_DEBOUNCE_MS + 100);
    });
    expect(announcer).toHaveTextContent('No records match the current filters.');

    // Clicking Clear filters immediately announces the restored count.
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(announcer).toHaveTextContent('Showing 2 of 2 records.');
  });

  it('gates announcements while async queries are loading and suppresses announcements on error', () => {
    const { rerender } = render(
      <LiveAnnouncerProvider>
        <FilterAnnouncementHarness
          items={['Alpha', 'Beta']}
          omitTotalCount
          singularLabel="delivery"
          pluralLabel="deliveries"
        />
      </LiveAnnouncerProvider>,
    );

    const announcer = screen.getByTestId('live-announcer');
    const select = screen.getByLabelText('Filter prefix');

    // User selects a filter, triggering an async loading state.
    fireEvent.change(select, { target: { value: 'a' } });
    rerender(
      <LiveAnnouncerProvider>
        <FilterAnnouncementHarness
          items={['Alpha', 'Beta']}
          omitTotalCount
          singularLabel="delivery"
          pluralLabel="deliveries"
          isLoading={true}
        />
      </LiveAnnouncerProvider>,
    );

    // Trigger another filter change while loading starts immediately.
    fireEvent.change(select, { target: { value: 'z' } });
    expect(announcer).toHaveTextContent('Showing 1 delivery.');

    // Simulate settling after loading with 0 matching deliveries.
    rerender(
      <LiveAnnouncerProvider>
        <FilterAnnouncementHarness
          items={[]}
          omitTotalCount
          singularLabel="delivery"
          pluralLabel="deliveries"
          isLoading={false}
        />
      </LiveAnnouncerProvider>,
    );
    expect(announcer).toHaveTextContent('No deliveries match the current filter.');

    // Simulate a filter change that enters loading and then settles in an error state.
    rerender(
      <LiveAnnouncerProvider>
        <FilterAnnouncementHarness
          items={[]}
          omitTotalCount
          singularLabel="delivery"
          pluralLabel="deliveries"
          isLoading={true}
        />
      </LiveAnnouncerProvider>,
    );
    fireEvent.change(select, { target: { value: 'all' } });
    rerender(
      <LiveAnnouncerProvider>
        <FilterAnnouncementHarness
          items={[]}
          omitTotalCount
          singularLabel="delivery"
          pluralLabel="deliveries"
          isLoading={false}
          isError={true}
        />
      </LiveAnnouncerProvider>,
    );
    // Still holds the previous message; no misleading empty-state announcement fired for the error.
    expect(announcer).toHaveTextContent('No deliveries match the current filter.');
  });

  it('supports singular totalCount grammar and custom formatMessage', () => {
    render(
      <LiveAnnouncerProvider>
        <FilterAnnouncementHarness
          items={['Alpha']}
          formatMessage={({ filteredCount, totalCount }) =>
            `Custom: ${filteredCount}/${totalCount ?? '?'}`
          }
        />
      </LiveAnnouncerProvider>,
    );

    fireEvent.change(screen.getByLabelText('Filter prefix'), { target: { value: 'a' } });
    expect(screen.getByTestId('live-announcer')).toHaveTextContent('Custom: 1/1');
  });
});
