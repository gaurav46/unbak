import { Fragment, memo, useMemo } from 'react';
import { ChevronDown, ChevronRight, RotateCcw } from 'lucide-react';
import type { NotificationDelivery } from '../api/types';
import { OutlinedButton } from './FormControls';
import { ScrollableRegion } from './ScrollableRegion';
import { formatTimestamp } from '../lib/format';
import {
  channelKindLabel,
  deliveryStatusBadge,
  eventKindLabel,
  formatPayloadPreview,
} from './notificationChannelHelpers';

export interface DeliveryHistoryRowProps {
  delivery: NotificationDelivery;
  isExpanded: boolean;
  isRetrying: boolean;
  onToggleExpand: (deliveryId: string) => void;
  onRetryDelivery: (delivery: NotificationDelivery) => Promise<void>;
}

export const DeliveryHistoryRow = memo(function DeliveryHistoryRow({
  delivery,
  isExpanded,
  isRetrying,
  onToggleExpand,
  onRetryDelivery,
}: DeliveryHistoryRowProps) {
  const badge = deliveryStatusBadge(delivery);
  const BadgeIcon = badge.Icon;
  const canRetry = delivery.status === 'failed' || delivery.status === 'blocked';
  const detailRowId = `delivery-detail-${delivery.id}`;
  const shortDeliveryId = delivery.id.slice(0, 8);

  const formattedPayloadPreview = useMemo(
    () => (isExpanded ? formatPayloadPreview(delivery.request_payload_preview) : null),
    [isExpanded, delivery.request_payload_preview],
  );

  return (
    <Fragment>
      <tr className="hover:bg-slate-50/70">
        <td className="px-4 py-3 font-mono text-[11px] text-slate-700 whitespace-nowrap">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              aria-expanded={isExpanded}
              aria-controls={isExpanded ? detailRowId : undefined}
              aria-label={
                isExpanded
                  ? `Collapse delivery ${shortDeliveryId} details`
                  : `Expand delivery ${shortDeliveryId} details`
              }
              onClick={() => onToggleExpand(delivery.id)}
              className="inline-flex h-6 w-6 items-center justify-center rounded-md text-slate-600 hover:bg-slate-100 hover:text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-indigo-600"
            >
              {isExpanded ? (
                <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
              )}
            </button>
            <span>{formatTimestamp(delivery.attempted_at)}</span>
          </div>
        </td>
        <td className="px-4 py-3">
          <div className="font-medium text-slate-900">{delivery.channel_name}</div>
          <div className="text-[11px] text-slate-500">
            {channelKindLabel(delivery.channel_kind)}
          </div>
        </td>
        <td className="px-4 py-3 whitespace-nowrap">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="rounded-md border border-slate-200 bg-slate-50 px-2 py-0.5 text-[11px] font-medium text-slate-700">
              {eventKindLabel(delivery.event_kind)}
            </span>
            {delivery.is_test && (
              <span className="rounded-full border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[10px] font-semibold text-indigo-700">
                Test
              </span>
            )}
            {delivery.replayed_from_delivery_id && (
              <span className="rounded-full border border-sky-200 bg-sky-50 px-2 py-0.5 text-[10px] font-semibold text-sky-800">
                Replayed
              </span>
            )}
          </div>
        </td>
        <td className="px-4 py-3">
          <span
            className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold whitespace-nowrap ${badge.className}`}
          >
            <BadgeIcon className="h-3 w-3" aria-hidden="true" />
            {badge.label}
          </span>
          {delivery.error_detail && (
            <div className="mt-1 max-w-xs text-[11px] text-slate-500 wrap-break-word">
              {delivery.error_detail}
            </div>
          )}
        </td>
        <td className="px-4 py-3 font-mono text-slate-700 whitespace-nowrap">
          {delivery.attempts}
          {delivery.attempts > 1 && (
            <span className="ml-1 font-sans text-[11px] text-slate-500">
              ({delivery.attempts - 1} {delivery.attempts - 1 === 1 ? 'retry' : 'retries'})
            </span>
          )}
        </td>
        <td className="px-4 py-3 text-right whitespace-nowrap">
          <div className="inline-flex items-center justify-end gap-1.5">
            <OutlinedButton
              size="sm"
              aria-expanded={isExpanded}
              aria-controls={isExpanded ? detailRowId : undefined}
              aria-label={
                isExpanded
                  ? `Hide delivery ${shortDeliveryId} details`
                  : `Details for delivery ${shortDeliveryId}`
              }
              onClick={() => onToggleExpand(delivery.id)}
            >
              {isExpanded ? 'Hide' : 'Details'}
            </OutlinedButton>
            {canRetry && (
              <OutlinedButton
                size="sm"
                pending={isRetrying}
                aria-label={
                  isRetrying
                    ? `Retrying delivery ${shortDeliveryId}`
                    : `Retry delivery ${shortDeliveryId}`
                }
                onClick={() => void onRetryDelivery(delivery)}
              >
                <RotateCcw
                  className={`h-3 w-3 ${isRetrying ? 'animate-spin' : ''}`}
                  aria-hidden="true"
                />
                {isRetrying ? 'Retrying…' : 'Retry'}
              </OutlinedButton>
            )}
          </div>
        </td>
      </tr>
      {isExpanded && (
        <tr id={detailRowId} className="bg-slate-50/80">
          <td colSpan={6} className="px-4 py-3.5">
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-slate-600">
                <span>
                  Delivery ID: <code className="font-mono text-slate-800">{delivery.id}</code>
                </span>
                <span>
                  Event ID: <code className="font-mono text-slate-800">{delivery.event_id}</code>
                </span>
                {delivery.replayed_from_delivery_id && (
                  <span>
                    Replayed from:{' '}
                    <code className="font-mono text-slate-800">
                      {delivery.replayed_from_delivery_id}
                    </code>
                  </span>
                )}
              </div>
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
                <div className="space-y-1">
                  <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                    Request Payload Preview (metadata-only)
                  </div>
                  <ScrollableRegion
                    axis="both"
                    ariaLabel={`Request payload preview for delivery ${shortDeliveryId}`}
                    className="max-h-56 rounded-lg border border-slate-200 bg-white p-3"
                  >
                    <pre className="font-mono text-[11px] text-slate-800 whitespace-pre-wrap wrap-break-word">
                      {formattedPayloadPreview}
                    </pre>
                  </ScrollableRegion>
                </div>
                <div className="space-y-1">
                  <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                    Receiver Response Snippet
                  </div>
                  <ScrollableRegion
                    axis="both"
                    ariaLabel={`Receiver response snippet for delivery ${shortDeliveryId}`}
                    className="max-h-56 rounded-lg border border-slate-200 bg-white p-3"
                  >
                    <pre className="font-mono text-[11px] text-slate-800 whitespace-pre-wrap wrap-break-word">
                      {delivery.response_body_snippet ?? 'No response body returned.'}
                    </pre>
                  </ScrollableRegion>
                </div>
              </div>
            </div>
          </td>
        </tr>
      )}
    </Fragment>
  );
});
