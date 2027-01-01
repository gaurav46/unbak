import { useCallback, useMemo, useRef, useState } from 'react';
import {
  useKeys,
  useNotificationChannels,
  usePipelines,
  useWorkspaceSmtpSettings,
} from '../api/hooks';
import type { NotificationChannel } from '../api/types';
import { useSession } from '../context/SessionContext';
import type { RegisterDirtyGuard, RequestNavigation } from '../lib/dirtyGuard';
import { ChannelEditorForm, type ChannelEditorFormHandle } from './ChannelEditorForm';
import { ConfiguredChannelsList } from './ConfiguredChannelsList';
import { PermissionNotice } from './PermissionNotice';
import {
  RecentDeliveriesSection,
  type RecentDeliveriesSectionHandle,
} from './RecentDeliveriesSection';
import { WorkspaceSmtpSection, type WorkspaceSmtpSectionHandle } from './WorkspaceSmtpSection';

export interface NotificationChannelsPanelProps {
  onRegisterDirtyGuard?: RegisterDirtyGuard;
  onRequestNavigation?: RequestNavigation;
}

export function NotificationChannelsPanel({
  onRegisterDirtyGuard,
  onRequestNavigation,
}: NotificationChannelsPanelProps = {}) {
  const { hasPermission, isPlatformAdmin } = useSession();
  const canReadKeys = hasPermission('keys:read');
  const canManageKeys = hasPermission('keys:manage');
  const canReadCatalog = hasPermission('catalog:read');

  const smtpQuery = useWorkspaceSmtpSettings(isPlatformAdmin);
  const channelsQuery = useNotificationChannels(true);
  const keysQuery = useKeys(canReadKeys);
  const pipelinesQuery = usePipelines(canReadCatalog);

  const [editingChannelId, setEditingChannelId] = useState<string | null>(null);
  const configureSmtpButtonRef = useRef<HTMLButtonElement | null>(null);
  const smtpSectionRef = useRef<WorkspaceSmtpSectionHandle | null>(null);
  const channelEditorRef = useRef<ChannelEditorFormHandle | null>(null);
  const deliveriesSectionRef = useRef<RecentDeliveriesSectionHandle | null>(null);

  const channels = useMemo(() => channelsQuery.data ?? [], [channelsQuery.data]);
  const secrets = useMemo(() => keysQuery.data ?? [], [keysQuery.data]);
  const pipelines = useMemo(() => pipelinesQuery.data ?? [], [pipelinesQuery.data]);
  const pipelineNameById = useMemo(
    () => new Map(pipelines.map((pipeline) => [pipeline.id, pipeline.name])),
    [pipelines],
  );
  const activeEmailChannelCount = useMemo(
    () => channels.filter((ch) => ch.kind === 'email' && ch.enabled).length,
    [channels],
  );
  const totalEmailChannelCount = useMemo(
    () => channels.filter((ch) => ch.kind === 'email').length,
    [channels],
  );

  const { refetch: refetchSmtp } = smtpQuery;
  const { refetch: refetchChannels } = channelsQuery;
  const { refetch: refetchKeys } = keysQuery;
  const { refetch: refetchPipelines } = pipelinesQuery;

  const handleRetrySmtp = useCallback(() => {
    void refetchSmtp();
  }, [refetchSmtp]);

  const handleRetryChannels = useCallback(() => {
    void refetchChannels();
  }, [refetchChannels]);

  const handleRetryKeys = useCallback(() => {
    void refetchKeys();
  }, [refetchKeys]);

  const handleRetryPipelines = useCallback(() => {
    void refetchPipelines();
  }, [refetchPipelines]);

  const handleOpenSmtpDialog = useCallback(() => {
    smtpSectionRef.current?.openDialog();
  }, []);

  const handleSmtpSaved = useCallback(() => {
    channelEditorRef.current?.armInlineSmtpBannerFocusRestore();
  }, []);

  const handleAddChannel = useCallback(() => {
    channelEditorRef.current?.resetToNew();
  }, []);

  const handleEditChannel = useCallback((channel: NotificationChannel) => {
    channelEditorRef.current?.loadChannel(channel);
  }, []);

  const handleChannelToggled = useCallback((channelId: string, enabled: boolean) => {
    channelEditorRef.current?.syncChannelEnabled(channelId, enabled);
  }, []);

  const handleChannelDeleted = useCallback((channelId: string) => {
    channelEditorRef.current?.handleChannelDeleted(channelId);
    deliveriesSectionRef.current?.clearFilterIfMatches(channelId);
  }, []);

  return (
    <div className="space-y-5">
      {isPlatformAdmin ? (
        <WorkspaceSmtpSection
          sectionRef={smtpSectionRef}
          smtpSettings={smtpQuery.data}
          smtpIsLoading={smtpQuery.isLoading}
          smtpIsError={smtpQuery.isError}
          smtpIsSuccess={smtpQuery.isSuccess}
          smtpIsFetching={smtpQuery.isFetching}
          smtpErrorUpdateCount={smtpQuery.errorUpdateCount}
          onRetrySmtp={handleRetrySmtp}
          secrets={secrets}
          keysIsLoading={keysQuery.isLoading}
          keysError={keysQuery.error}
          keysIsFetching={keysQuery.isFetching}
          onRetryKeys={handleRetryKeys}
          canReadKeys={canReadKeys}
          canManageKeys={canManageKeys}
          activeEmailChannelCount={activeEmailChannelCount}
          totalEmailChannelCount={totalEmailChannelCount}
          configureSmtpButtonRef={configureSmtpButtonRef}
          onSmtpSaved={handleSmtpSaved}
        />
      ) : (
        <PermissionNotice title="Platform-managed SMTP relay" badge="Platform admin only">
          Platform administrators manage SMTP relay settings for email delivery. You can still
          create and edit alert channels and review delivery history for this workspace.
        </PermissionNotice>
      )}

      {/* Main 12-column configuration split */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
        <ConfiguredChannelsList
          channels={channels}
          isLoading={channelsQuery.isLoading}
          isError={channelsQuery.isError}
          error={channelsQuery.error}
          isFetching={channelsQuery.isFetching}
          onRetry={handleRetryChannels}
          pipelineNameById={pipelineNameById}
          canReadCatalog={canReadCatalog}
          pipelinesIsSuccess={pipelinesQuery.isSuccess}
          editingChannelId={editingChannelId}
          onAddChannel={handleAddChannel}
          onEditChannel={handleEditChannel}
          onChannelToggled={handleChannelToggled}
          onChannelDeleted={handleChannelDeleted}
        />

        <ChannelEditorForm
          editorRef={channelEditorRef}
          canReadKeys={canReadKeys}
          canManageKeys={canManageKeys}
          canReadCatalog={canReadCatalog}
          secrets={secrets}
          keysIsLoading={keysQuery.isLoading}
          keysError={keysQuery.error}
          keysIsFetching={keysQuery.isFetching}
          onRetryKeys={handleRetryKeys}
          pipelines={pipelines}
          pipelinesIsLoading={pipelinesQuery.isLoading}
          pipelinesError={pipelinesQuery.error}
          pipelinesIsFetching={pipelinesQuery.isFetching}
          pipelinesIsSuccess={pipelinesQuery.isSuccess}
          onRetryPipelines={handleRetryPipelines}
          pipelineNameById={pipelineNameById}
          smtpConfigured={Boolean(smtpQuery.data?.configured)}
          smtpIsSuccess={smtpQuery.isSuccess}
          canConfigureSmtp={isPlatformAdmin}
          configureSmtpButtonRef={configureSmtpButtonRef}
          onOpenSmtpDialog={handleOpenSmtpDialog}
          onEditingChannelIdChange={setEditingChannelId}
          onRegisterDirtyGuard={onRegisterDirtyGuard}
          onRequestNavigation={onRequestNavigation}
        />
      </div>

      <RecentDeliveriesSection
        sectionRef={deliveriesSectionRef}
        channels={channels}
        channelsIsSuccess={channelsQuery.isSuccess}
      />
    </div>
  );
}
