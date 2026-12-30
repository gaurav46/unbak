import { memo, useCallback, useRef, useState, type RefObject } from 'react';
import {
  Bell,
  Funnel,
  Globe,
  Lock,
  Mail,
  MessageSquare,
  PenLine,
  Plus,
  Send,
  Trash,
  TriangleExclamationPoint,
} from 'lucide-react';
import { errorMessage } from '../api/client';
import {
  useDeleteNotificationChannel,
  useTestNotificationChannel,
  useUpdateNotificationChannel,
} from '../api/hooks';
import type { NotificationChannel } from '../api/types';
import { AsyncSection } from './AsyncSection';
import { EmptyState } from './EmptyState';
import { ActionButton, Heading, OutlinedButton, Switch } from './FormControls';
import { InlineConfirmAction } from './InlineConfirmAction';
import { LiveStatusRegion } from './LiveStatusRegion';
import { formatTimestamp } from '../lib/format';
import { usePendingSet } from '../lib/usePendingSet';
import {
  channelKindLabel,
  environmentLabel,
  eventKindLabel,
  maskUrlForDisplay,
  type FeedbackMessage,
} from './notificationChannelHelpers';

interface ConfiguredChannelCardProps {
  channel: NotificationChannel;
  isEditing: boolean;
  isTesting: boolean;
  isToggling: boolean;
  isDeleting: boolean;
  isConfirmingDelete: boolean;
  pipelineNameById: ReadonlyMap<string, string>;
  canReadCatalog: boolean;
  pipelinesIsSuccess: boolean;
  configuredChannelsHeadingRef: RefObject<HTMLHeadingElement | null>;
  onToggleEnabled: (channel: NotificationChannel) => Promise<void>;
  onSendTest: (channel: NotificationChannel) => Promise<void>;
  onEditChannel: (channel: NotificationChannel) => void;
  onConfirmDeleteChange: (channelId: string, confirming: boolean) => void;
  onDelete: (channel: NotificationChannel) => Promise<void>;
}

const ConfiguredChannelCard = memo(function ConfiguredChannelCard({
  channel,
  isEditing,
  isTesting,
  isToggling,
  isDeleting,
  isConfirmingDelete,
  pipelineNameById,
  canReadCatalog,
  pipelinesIsSuccess,
  configuredChannelsHeadingRef,
  onToggleEnabled,
  onSendTest,
  onEditChannel,
  onConfirmDeleteChange,
  onDelete,
}: ConfiguredChannelCardProps) {
  const isSlack = channel.kind === 'slack_webhook';
  const isEmail = channel.kind === 'email';
  const isRowLockedForDelete = isConfirmingDelete || isDeleting;

  return (
    <li
      className={`rounded-xl border p-4 transition-colors ${
        isEditing ? 'border-indigo-300 bg-indigo-50/30' : 'border-slate-200 bg-slate-50/40'
      }`}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border ${
                isEmail
                  ? 'border-indigo-200 bg-indigo-50 text-indigo-700'
                  : 'border-slate-200 bg-white text-slate-700'
              }`}
            >
              {isEmail ? (
                <Mail className="h-3.5 w-3.5" aria-hidden="true" />
              ) : isSlack ? (
                <MessageSquare className="h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <Globe className="h-3.5 w-3.5" aria-hidden="true" />
              )}
            </span>
            <span className="text-sm font-semibold text-slate-900 wrap-break-word">
              {channel.name}
            </span>
            {isEditing && (
              <span className="rounded-full border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[11px] font-semibold text-indigo-800">
                Editing
              </span>
            )}
            <span className="rounded-full border border-slate-200 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-700">
              {channelKindLabel(channel.kind)}
            </span>
            {!channel.enabled && channel.auto_paused_reason === 'scoped_pipeline_deleted' && (
              <span className="inline-flex items-center gap-1 rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-900">
                <TriangleExclamationPoint className="h-3 w-3 shrink-0" aria-hidden="true" />
                Auto-paused: scoped pipeline deleted
              </span>
            )}
            {channel.secret_id && (
              <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-800">
                <Lock className="h-3 w-3" aria-hidden="true" />
                HMAC-SHA256 signed
              </span>
            )}
            {(channel.custom_headers?.length ?? 0) > 0 && (
              <span className="rounded-full border border-slate-200 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-700">
                {channel.custom_headers!.length}{' '}
                {channel.custom_headers!.length === 1 ? 'custom header' : 'custom headers'}
              </span>
            )}
            {(channel.payload_properties?.length ?? 0) > 0 && (
              <span className="rounded-full border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[11px] font-medium text-indigo-800">
                Custom JSON ({channel.payload_properties!.length})
              </span>
            )}
          </div>

          <div className="font-mono text-xs text-slate-600 break-all">
            {isEmail ? (channel.recipients ?? []).join(', ') : maskUrlForDisplay(channel.url)}
          </div>

          <div className="flex flex-wrap gap-1.5 pt-0.5">
            {channel.events.map((ev) => {
              const isBreakingDrift = ev === 'schema_drift_breaking';
              return (
                <span
                  key={ev}
                  className={
                    isBreakingDrift
                      ? 'inline-flex items-center gap-1 rounded-md border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-900'
                      : 'rounded-md bg-white border border-slate-200 px-2 py-0.5 text-[11px] font-medium text-slate-700'
                  }
                >
                  {isBreakingDrift && (
                    <TriangleExclamationPoint className="h-3 w-3 shrink-0" aria-hidden="true" />
                  )}
                  {eventKindLabel(ev)}
                </span>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center gap-1.5 pt-1">
            <span className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-600">
              <Funnel className="h-3 w-3" aria-hidden="true" />
              Scope:
            </span>
            {(channel.environments?.length ?? 0) === 0 &&
            (channel.pipeline_ids?.length ?? 0) === 0 ? (
              <span className="rounded-full border border-slate-200 bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-700">
                All pipelines &amp; environments
              </span>
            ) : (
              <>
                {(channel.environments ?? []).map((env) => (
                  <span
                    key={env}
                    className={`rounded-full border px-2 py-0.5 font-mono text-[11px] font-medium ${
                      env === 'prod-analytics'
                        ? 'border-indigo-200 bg-indigo-50 text-indigo-800'
                        : 'border-sky-200 bg-sky-50 text-sky-800'
                    }`}
                  >
                    {environmentLabel(env)}
                  </span>
                ))}
                {(channel.pipeline_ids ?? []).map((pid) => {
                  const resolvedName = pipelineNameById.get(pid);
                  if (resolvedName) {
                    return (
                      <span
                        key={pid}
                        className="rounded-full border border-slate-300 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-800"
                      >
                        {resolvedName}
                      </span>
                    );
                  }
                  const shortId = pid.slice(0, 8);
                  if (canReadCatalog && pipelinesIsSuccess) {
                    return (
                      <span
                        key={pid}
                        className="inline-flex items-center gap-1 rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-900"
                      >
                        <TriangleExclamationPoint className="h-3 w-3 shrink-0" aria-hidden="true" />
                        <span>
                          Deleted pipeline (<span className="font-mono">{shortId}</span>)
                        </span>
                      </span>
                    );
                  }
                  return (
                    <span
                      key={pid}
                      className="rounded-full border border-slate-300 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-800"
                    >
                      Scoped pipeline (<span className="font-mono">{shortId}</span>)
                    </span>
                  );
                })}
              </>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <Switch
            size="md"
            checked={channel.enabled}
            aria-label={`Enable ${channel.name}`}
            pending={isToggling}
            disabled={isRowLockedForDelete}
            onClick={() => void onToggleEnabled(channel)}
          />
        </div>
      </div>

      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-slate-200/80 pt-3">
        <span className="text-[11px] text-slate-500">
          {channel.enabled ? 'Active' : 'Paused'} · Updated {formatTimestamp(channel.updated_at)}
        </span>
        <div className="flex flex-wrap items-center gap-1.5">
          <ActionButton
            tone="outlined"
            aria-label={`Send test for ${channel.name}`}
            pendingAriaLabel={`Sending… test for ${channel.name}`}
            icon={<Send className="h-3 w-3" aria-hidden="true" />}
            pending={isTesting}
            pendingLabel="Sending…"
            disabled={isRowLockedForDelete}
            size="sm"
            onClick={() => void onSendTest(channel)}
          >
            Send test
          </ActionButton>
          <OutlinedButton
            aria-label={`Edit ${channel.name}`}
            size="sm"
            disabled={isRowLockedForDelete}
            onClick={() => onEditChannel(channel)}
          >
            <PenLine className="h-3 w-3" aria-hidden="true" />
            Edit
          </OutlinedButton>
          <InlineConfirmAction
            confirming={isConfirmingDelete}
            onConfirmingChange={(next) => onConfirmDeleteChange(channel.id, next)}
            triggerLabel="Delete"
            triggerIcon={<Trash className="h-3 w-3 text-rose-600" aria-hidden="true" />}
            triggerDisabled={isTesting || isToggling || isDeleting}
            confirmLabel="Confirm delete"
            confirmPendingLabel="Deleting…"
            cancelLabel="Cancel"
            confirmGroupLabel={`Confirm delete ${channel.name}`}
            pending={isDeleting}
            onConfirm={() => onDelete(channel)}
            fallbackFocusRef={configuredChannelsHeadingRef}
            triggerClassName="inline-flex items-center gap-1 rounded-lg border border-outline bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            confirmClassName="rounded-lg bg-rose-600 px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-rose-700 disabled:opacity-50"
            cancelClassName="rounded-lg border border-outline bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            confirmGroupClassName="inline-flex items-center gap-1"
          />
        </div>
      </div>
    </li>
  );
});

export interface ConfiguredChannelsListProps {
  channels: readonly NotificationChannel[];
  isLoading: boolean;
  isError: boolean;
  error: unknown;
  isFetching: boolean;
  onRetry: () => void;
  pipelineNameById: ReadonlyMap<string, string>;
  canReadCatalog: boolean;
  pipelinesIsSuccess: boolean;
  editingChannelId: string | null;
  onAddChannel: () => void;
  onEditChannel: (channel: NotificationChannel) => void;
  onChannelToggled: (channelId: string, enabled: boolean) => void;
  onChannelDeleted: (channelId: string) => void;
}

export const ConfiguredChannelsList = memo(function ConfiguredChannelsList({
  channels,
  isLoading,
  isError,
  error,
  isFetching,
  onRetry,
  pipelineNameById,
  canReadCatalog,
  pipelinesIsSuccess,
  editingChannelId,
  onAddChannel,
  onEditChannel,
  onChannelToggled,
  onChannelDeleted,
}: ConfiguredChannelsListProps) {
  const updateChannel = useUpdateNotificationChannel();
  const deleteChannel = useDeleteNotificationChannel();
  const testChannel = useTestNotificationChannel();

  const configuredChannelsHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const [channelFeedback, setChannelFeedback] = useState<FeedbackMessage | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const { isPending: isTestingChannel, run: runTestChannel } = usePendingSet();
  const { isPending: isTogglingChannel, run: runToggleChannel } = usePendingSet();
  const { isPending: isDeletingChannel, run: runDeleteChannel } = usePendingSet();

  const handleToggleEnabled = useCallback(
    async (channel: NotificationChannel) => {
      await runToggleChannel(channel.id, async () => {
        setChannelFeedback(null);
        const nextEnabled = !channel.enabled;
        try {
          await updateChannel.mutateAsync({
            id: channel.id,
            body: { enabled: nextEnabled },
          });
          onChannelToggled(channel.id, nextEnabled);
          setChannelFeedback({
            kind: 'ok',
            text: `${channel.name} ${nextEnabled ? 'enabled' : 'paused'}.`,
          });
        } catch (err) {
          setChannelFeedback({ kind: 'err', text: errorMessage(err) });
        }
      });
    },
    [runToggleChannel, updateChannel, onChannelToggled],
  );

  const handleSendTest = useCallback(
    async (channel: NotificationChannel) => {
      await runTestChannel(channel.id, async () => {
        setChannelFeedback(null);
        try {
          const delivery = await testChannel.mutateAsync(channel.id);
          if (delivery.status === 'delivered') {
            const protocol = channel.kind === 'email' ? 'SMTP' : 'HTTP';
            const fallbackCode = channel.kind === 'email' ? 250 : 200;
            setChannelFeedback({
              kind: 'ok',
              text: `Test notification delivered to "${channel.name}" (${protocol} ${delivery.http_status ?? fallbackCode}).`,
            });
          } else {
            setChannelFeedback({
              kind: 'err',
              text: `Test notification to "${channel.name}" ${delivery.status}${delivery.error_detail ? `: ${delivery.error_detail}` : ''}.`,
            });
          }
        } catch (err) {
          setChannelFeedback({ kind: 'err', text: errorMessage(err) });
        }
      });
    },
    [runTestChannel, testChannel],
  );

  const handleDelete = useCallback(
    async (channel: NotificationChannel) => {
      await runDeleteChannel(channel.id, async () => {
        setChannelFeedback(null);
        try {
          await deleteChannel.mutateAsync(channel.id);
          onChannelDeleted(channel.id);
          setConfirmDeleteId((prev) => (prev === channel.id ? null : prev));
          setChannelFeedback({ kind: 'ok', text: `Deleted alert channel "${channel.name}".` });
        } catch (err) {
          setChannelFeedback({ kind: 'err', text: errorMessage(err) });
          throw err;
        }
      });
    },
    [runDeleteChannel, deleteChannel, onChannelDeleted],
  );

  const handleConfirmDeleteChange = useCallback((channelId: string, confirming: boolean) => {
    setConfirmDeleteId(confirming ? channelId : null);
  }, []);

  return (
    <section
      aria-label="Configured alert channels"
      className="lg:col-span-7 rounded-2xl border border-slate-200 bg-white p-5 space-y-4 shadow-xs"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <Heading
            level="section"
            ref={configuredChannelsHeadingRef}
            tabIndex={-1}
            className="focus-ring-visible"
          >
            Configured Channels
          </Heading>
          <p className="text-xs text-slate-600 mt-0.5">
            Outbound email, Slack, and HTTPS webhook targets dispatched even when no browser is
            open.
          </p>
        </div>
        <OutlinedButton onClick={onAddChannel}>
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          Add channel
        </OutlinedButton>
      </div>

      <LiveStatusRegion
        message={channelFeedback?.text ?? null}
        tone={channelFeedback?.kind === 'err' ? 'error' : 'success'}
        className="text-xs"
        onDismiss={() => setChannelFeedback(null)}
      />

      <AsyncSection
        isLoading={isLoading}
        error={isError ? error : undefined}
        isEmpty={channels.length === 0}
        onRetry={onRetry}
        isRetrying={isFetching}
        loadingLabel="Loading alert channels…"
        loadingVariant="list"
        loadingCount={3}
        errorTitle="Could not load alert channels"
        empty={
          <EmptyState
            icon={Bell}
            title="No alert channels yet"
            description="Add an email alert channel, Slack incoming webhook, or HMAC-signed HTTPS endpoint on the right to receive real-time run failure, schema drift, and approval alerts."
            surface="plain"
            compact
          />
        }
      >
        <ul className="space-y-3" aria-label="Configured alert channels list">
          {channels.map((channel) => (
            <ConfiguredChannelCard
              key={channel.id}
              channel={channel}
              isEditing={editingChannelId === channel.id}
              isTesting={isTestingChannel(channel.id)}
              isToggling={isTogglingChannel(channel.id)}
              isDeleting={isDeletingChannel(channel.id)}
              isConfirmingDelete={confirmDeleteId === channel.id}
              pipelineNameById={pipelineNameById}
              canReadCatalog={canReadCatalog}
              pipelinesIsSuccess={pipelinesIsSuccess}
              configuredChannelsHeadingRef={configuredChannelsHeadingRef}
              onToggleEnabled={handleToggleEnabled}
              onSendTest={handleSendTest}
              onEditChannel={onEditChannel}
              onConfirmDeleteChange={handleConfirmDeleteChange}
              onDelete={handleDelete}
            />
          ))}
        </ul>
      </AsyncSection>
    </section>
  );
});
