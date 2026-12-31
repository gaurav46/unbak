import { memo, useCallback, useImperativeHandle, useMemo, useRef, useState, type Ref } from 'react';
import { Bell, Funnel, RefreshCw } from 'lucide-react';
import { errorMessage } from '../api/client';
import { useNotificationDeliveries, useRetryNotificationDelivery } from '../api/hooks';
import type { NotificationChannel, NotificationDelivery } from '../api/types';
import { AsyncSection } from './AsyncSection';
import { DeliveryHistoryRow } from './DeliveryHistoryRow';
import { EmptyState } from './EmptyState';
import { ActionButton, Heading, Select } from './FormControls';
import { LiveStatusRegion } from './LiveStatusRegion';
import { ScrollableRegion } from './ScrollableRegion';
import { useDismissFocusRestore } from '../lib/useDismissFocusRestore';
import { useFilteredResultAnnouncement } from '../lib/useFilteredResultAnnouncement';
import { usePendingSet } from '../lib/usePendingSet';
import type { FeedbackMessage } from './notificationChannelHelpers';

export interface RecentDeliveriesSectionHandle {
  clearFilterIfMatches: (channelId: string) => void;
}

export interface RecentDeliveriesSectionProps {
  sectionRef: Ref<RecentDeliveriesSectionHandle>;
  channels: readonly NotificationChannel[];
  channelsIsSuccess: boolean;
}

export const RecentDeliveriesSection = memo(function RecentDeliveriesSection({
  sectionRef,
  channels,
  channelsIsSuccess,
}: RecentDeliveriesSectionProps) {
  const [deliveryChannelFilter, setDeliveryChannelFilter] = useState('');
  const [expandedDeliveryId, setExpandedDeliveryId] = useState<string | null>(null);
  const [deliveryFeedback, setDeliveryFeedback] = useState<FeedbackMessage | null>(null);
  const deliveryChannelFilterRef = useRef<HTMLSelectElement | null>(null);

  const retryDelivery = useRetryNotificationDelivery();
  const { isPending: isRetryingDelivery, run: runRetryDelivery } = usePendingSet();

  useImperativeHandle(
    sectionRef,
    () => ({
      clearFilterIfMatches(channelId: string) {
        setDeliveryChannelFilter((prev) => (prev === channelId ? '' : prev));
      },
    }),
    [],
  );

  const effectiveDeliveryChannelFilter =
    channelsIsSuccess &&
    deliveryChannelFilter &&
    !channels.some((channel) => channel.id === deliveryChannelFilter)
      ? ''
      : deliveryChannelFilter;

  const deliveriesQuery = useNotificationDeliveries(true, {
    ...(effectiveDeliveryChannelFilter ? { channel_id: effectiveDeliveryChannelFilter } : {}),
    limit: 50,
  });

  const deliveries = deliveriesQuery.data ?? [];
  const showFilteredDeliveriesEmpty =
    !deliveriesQuery.isLoading &&
    !deliveriesQuery.isError &&
    deliveries.length === 0 &&
    Boolean(effectiveDeliveryChannelFilter);

  const armClearFilterFocusRestore = useDismissFocusRestore({
    isVisible: showFilteredDeliveriesEmpty,
    returnFocusRef: deliveryChannelFilterRef,
  });

  const filteredChannelName = useMemo(
    () => channels.find((ch) => ch.id === effectiveDeliveryChannelFilter)?.name ?? null,
    [channels, effectiveDeliveryChannelFilter],
  );

  const { notifyFilterChange: notifyDeliveryFilterChange } = useFilteredResultAnnouncement({
    filteredCount: deliveries.length,
    isLoading: deliveriesQuery.isLoading || deliveriesQuery.isFetching,
    isError: deliveriesQuery.isError,
    formatMessage: ({ filteredCount }) => {
      if (filteredCount === 0) {
        if (effectiveDeliveryChannelFilter) {
          return filteredChannelName
            ? `No deliveries match the "${filteredChannelName}" channel filter.`
            : 'No deliveries match this channel filter.';
        }
        return 'No outbound deliveries recorded yet.';
      }
      const noun = filteredCount === 1 ? 'delivery' : 'deliveries';
      if (effectiveDeliveryChannelFilter) {
        return filteredChannelName
          ? `Showing ${filteredCount} ${noun} for ${filteredChannelName}.`
          : `Showing ${filteredCount} ${noun} for the selected channel.`;
      }
      return `Showing ${filteredCount} ${noun} across all channels.`;
    },
  });

  const handleToggleExpand = useCallback((deliveryId: string) => {
    setExpandedDeliveryId((prev) => (prev === deliveryId ? null : deliveryId));
  }, []);

  const handleRetryDelivery = useCallback(
    async (delivery: NotificationDelivery) => {
      await runRetryDelivery(delivery.id, async () => {
        setDeliveryFeedback(null);
        try {
          const replayed = await retryDelivery.mutateAsync(delivery.id);
          if (replayed.status === 'delivered') {
            const protocol = replayed.channel_kind === 'email' ? 'SMTP' : 'HTTP';
            const fallbackCode = replayed.channel_kind === 'email' ? 250 : 200;
            setDeliveryFeedback({
              kind: 'ok',
              text: `Replayed delivery to "${replayed.channel_name}" (${protocol} ${replayed.http_status ?? fallbackCode}).`,
            });
          } else {
            setDeliveryFeedback({
              kind: 'err',
              text: `Replay to "${replayed.channel_name}" ${replayed.status}${replayed.error_detail ? `: ${replayed.error_detail}` : ''}.`,
            });
          }
          setExpandedDeliveryId(replayed.id);
        } catch (err) {
          setDeliveryFeedback({ kind: 'err', text: errorMessage(err) });
        }
      });
    },
    [runRetryDelivery, retryDelivery],
  );

  return (
    <section
      aria-label="Recent notification deliveries"
      className="rounded-2xl border border-slate-200 bg-white p-5 space-y-4 shadow-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <Heading level="section">Recent Deliveries</Heading>
          <p className="text-xs text-slate-600 mt-0.5">
            Bounded delivery audit of recent webhook, Slack, and SMTP email dispatches (up to 3
            exponential retries on transient errors).
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Select
            ref={deliveryChannelFilterRef}
            aria-label="Filter deliveries by channel"
            value={effectiveDeliveryChannelFilter}
            onChange={(ev) => {
              setDeliveryChannelFilter(ev.target.value);
              notifyDeliveryFilterChange('immediate');
            }}
            className="w-52 rounded-lg px-2.5 py-1.5 text-xs"
          >
            <option value="">All channels</option>
            {channels.map((ch) => (
              <option key={ch.id} value={ch.id}>
                {ch.name}
              </option>
            ))}
          </Select>
          <ActionButton
            tone="outlined"
            icon={<RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />}
            pending={deliveriesQuery.isFetching}
            size="sm"
            onClick={() => void deliveriesQuery.refetch()}
          >
            Refresh
          </ActionButton>
        </div>
      </div>

      <LiveStatusRegion
        message={deliveryFeedback?.text ?? null}
        tone={deliveryFeedback?.kind === 'err' ? 'error' : 'success'}
        className="text-xs"
        onDismiss={() => setDeliveryFeedback(null)}
      />

      <AsyncSection
        isLoading={deliveriesQuery.isLoading}
        error={deliveriesQuery.isError ? deliveriesQuery.error : undefined}
        isEmpty={deliveries.length === 0}
        onRetry={() => void deliveriesQuery.refetch()}
        isRetrying={deliveriesQuery.isFetching}
        loadingLabel="Loading recent deliveries…"
        loadingVariant="table"
        loadingCount={5}
        errorTitle="Could not load recent deliveries"
        empty={
          effectiveDeliveryChannelFilter ? (
            <EmptyState
              icon={Funnel}
              title="No deliveries match this channel filter"
              description={
                filteredChannelName
                  ? `No recent deliveries have been recorded for "${filteredChannelName}".`
                  : 'No recent deliveries have been recorded for the selected channel.'
              }
              action={{
                label: 'Clear filter',
                variant: 'outlined',
                onClick: () => {
                  armClearFilterFocusRestore();
                  setDeliveryChannelFilter('');
                  notifyDeliveryFilterChange('immediate');
                },
              }}
              surface="plain"
              compact
            />
          ) : (
            <EmptyState
              icon={Bell}
              title="No outbound deliveries recorded yet"
              description="Use Send test on any channel to verify connectivity."
              surface="plain"
              compact
            />
          )
        }
      >
        <ScrollableRegion
          axis="x"
          ariaLabel="Recent notification deliveries table"
          className="rounded-xl border border-slate-200"
        >
          <table
            aria-label="Recent notification deliveries"
            className="min-w-full divide-y divide-slate-200 text-left text-xs"
          >
            <thead className="bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-600">
              <tr>
                <th scope="col" className="px-4 py-2.5">
                  Timestamp (UTC)
                </th>
                <th scope="col" className="px-4 py-2.5">
                  Channel
                </th>
                <th scope="col" className="px-4 py-2.5">
                  Event
                </th>
                <th scope="col" className="px-4 py-2.5">
                  Status
                </th>
                <th scope="col" className="px-4 py-2.5">
                  Attempts
                </th>
                <th scope="col" className="px-4 py-2.5 text-right">
                  Actions
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 bg-white">
              {deliveries.map((delivery) => (
                <DeliveryHistoryRow
                  key={delivery.id}
                  delivery={delivery}
                  isExpanded={expandedDeliveryId === delivery.id}
                  isRetrying={isRetryingDelivery(delivery.id)}
                  onToggleExpand={handleToggleExpand}
                  onRetryDelivery={handleRetryDelivery}
                />
              ))}
            </tbody>
          </table>
        </ScrollableRegion>
      </AsyncSection>
    </section>
  );
});
