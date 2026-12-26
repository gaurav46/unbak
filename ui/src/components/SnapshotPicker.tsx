import { useEffect, useMemo, useRef } from 'react';
import { AlertCircle, RefreshCw } from 'lucide-react';
import { errorMessage } from '../api/client';
import { latestSnapshot, useCatalog, useConnections, useSnapshots } from '../api/hooks';
import { useOptionalSession } from '../context/SessionContext';
import { useDismissFocusRestore } from '../lib/useDismissFocusRestore';
import { ActionButton, OutlinedButton, Select } from './FormControls';
import { SampleBadge } from './StatusBadge';

export interface SnapshotSelection {
  connectionId: string | null;
  snapshotId: string | null;
}

export interface SnapshotChangeOptions {
  replace?: boolean;
}

interface SnapshotPickerProps {
  idPrefix: string;
  value: SnapshotSelection;
  onChange: (next: SnapshotSelection, options?: SnapshotChangeOptions) => void;
}

/**
 * Connection → snapshot selector. The server lists snapshots per connection, so the user picks
 * a connection first. Defaults to the first connection and its most recent snapshot, resolves
 * snapshot-only deep links via `GET /api/snapshots/{id}/catalog`, and recovers stale connection
 * IDs cleanly.
 */
export function SnapshotPicker({ idPrefix, value, onChange }: SnapshotPickerProps) {
  const session = useOptionalSession();
  const canReadCatalog = session ? session.hasPermission('catalog:read') : true;
  const connectionsQuery = useConnections({ enabled: canReadCatalog });
  const connections = useMemo(() => connectionsQuery.data ?? [], [connectionsQuery.data]);
  const hasLoadedConnections = connectionsQuery.isSuccess;
  const valueConnectionValid =
    value.connectionId !== null && connections.some((c) => c.id === value.connectionId);

  const needsSnapshotOwner = Boolean(
    canReadCatalog &&
    value.snapshotId &&
    (!value.connectionId || (hasLoadedConnections && !valueConnectionValid)),
  );
  const snapshotCatalogQuery = useCatalog(needsSnapshotOwner ? value.snapshotId : null);
  const resolvedOwnerConnectionId = snapshotCatalogQuery.data?.snapshot.connection_id ?? null;
  const resolvedOwnerValid =
    resolvedOwnerConnectionId !== null &&
    connections.some((c) => c.id === resolvedOwnerConnectionId);

  const connectionId = !hasLoadedConnections
    ? null
    : needsSnapshotOwner && (snapshotCatalogQuery.isLoading || snapshotCatalogQuery.isError)
      ? null
      : valueConnectionValid
        ? value.connectionId
        : needsSnapshotOwner && resolvedOwnerValid
          ? resolvedOwnerConnectionId
          : (connections[0]?.id ?? null);

  const snapshotsQuery = useSnapshots(canReadCatalog ? connectionId : null);
  const snapshots = useMemo(() => snapshotsQuery.data ?? [], [snapshotsQuery.data]);
  const autoSelectedRef = useRef<{ connectionId: string; snapshotId: string } | null>(null);
  const connectionSelectRef = useRef<HTMLSelectElement>(null);

  useEffect(() => {
    if (!canReadCatalog || !hasLoadedConnections) return;

    if (needsSnapshotOwner) {
      if (snapshotCatalogQuery.isLoading || snapshotCatalogQuery.isError) return;
      if (resolvedOwnerValid && resolvedOwnerConnectionId) {
        autoSelectedRef.current = null;
        if (value.connectionId !== resolvedOwnerConnectionId) {
          onChange(
            { connectionId: resolvedOwnerConnectionId, snapshotId: value.snapshotId },
            { replace: true },
          );
        }
        return;
      }
      const fallbackConnection = connections[0] ?? null;
      const fallbackConnectionId = fallbackConnection?.id ?? null;
      const fallbackSnapshotId = fallbackConnection?.latest_snapshot_id ?? null;
      if (value.connectionId !== fallbackConnectionId || value.snapshotId !== fallbackSnapshotId) {
        autoSelectedRef.current =
          fallbackConnectionId && fallbackSnapshotId
            ? { connectionId: fallbackConnectionId, snapshotId: fallbackSnapshotId }
            : null;
        onChange(
          { connectionId: fallbackConnectionId, snapshotId: fallbackSnapshotId },
          { replace: true },
        );
      }
      return;
    }

    if (!valueConnectionValid) {
      const fallbackConnection = connections[0] ?? null;
      const fallbackConnectionId = fallbackConnection?.id ?? null;
      const fallbackSnapshotId = fallbackConnection?.latest_snapshot_id ?? null;
      if (value.connectionId !== fallbackConnectionId || value.snapshotId !== fallbackSnapshotId) {
        autoSelectedRef.current =
          fallbackConnectionId && fallbackSnapshotId
            ? { connectionId: fallbackConnectionId, snapshotId: fallbackSnapshotId }
            : null;
        onChange(
          { connectionId: fallbackConnectionId, snapshotId: fallbackSnapshotId },
          { replace: true },
        );
      }
      return;
    }

    if (value.snapshotId === null && !snapshotsQuery.isSuccess) {
      const selectedConnection = connections.find((c) => c.id === value.connectionId);
      const cachedLatest = selectedConnection?.latest_snapshot_id ?? null;
      if (cachedLatest && selectedConnection) {
        autoSelectedRef.current = {
          connectionId: selectedConnection.id,
          snapshotId: cachedLatest,
        };
        onChange(
          { connectionId: selectedConnection.id, snapshotId: cachedLatest },
          { replace: true },
        );
      }
      return;
    }

    if (!snapshotsQuery.isSuccess) return;
    const latest = latestSnapshot(snapshots)?.id ?? null;
    const isAutoSelected =
      autoSelectedRef.current !== null &&
      autoSelectedRef.current.connectionId === value.connectionId &&
      autoSelectedRef.current.snapshotId === value.snapshotId;
    const snapshotInList = snapshots.some((s) => s.id === value.snapshotId);
    if (snapshotInList && (!isAutoSelected || latest === value.snapshotId)) {
      if (isAutoSelected) autoSelectedRef.current = null;
      return;
    }
    autoSelectedRef.current = null;
    if (latest !== value.snapshotId) {
      onChange({ connectionId: value.connectionId, snapshotId: latest }, { replace: true });
    }
  }, [
    canReadCatalog,
    hasLoadedConnections,
    needsSnapshotOwner,
    snapshotCatalogQuery.isLoading,
    snapshotCatalogQuery.isError,
    resolvedOwnerValid,
    resolvedOwnerConnectionId,
    connections,
    valueConnectionValid,
    value.connectionId,
    value.snapshotId,
    snapshotsQuery.isSuccess,
    snapshots,
    onChange,
  ]);

  const pickerError = connectionsQuery.error
    ? {
        label: 'Unable to load connections:',
        detail: errorMessage(connectionsQuery.error, 'Could not fetch source connections.'),
        isRetrying: connectionsQuery.isFetching,
        onRetry: () => void connectionsQuery.refetch(),
        canSwitchConnection: false,
      }
    : needsSnapshotOwner && snapshotCatalogQuery.error
      ? {
          label: 'Unable to load deep-linked snapshot:',
          detail: errorMessage(
            snapshotCatalogQuery.error,
            'Could not resolve the connection for this snapshot.',
          ),
          isRetrying: snapshotCatalogQuery.isFetching,
          onRetry: () => void snapshotCatalogQuery.refetch(),
          canSwitchConnection: connections.length > 0,
        }
      : snapshotsQuery.error
        ? {
            label: 'Unable to load snapshots:',
            detail: errorMessage(
              snapshotsQuery.error,
              'Could not fetch snapshots for this source.',
            ),
            isRetrying: snapshotsQuery.isFetching,
            onRetry: () => void snapshotsQuery.refetch(),
            canSwitchConnection: false,
          }
        : null;

  const armRetryFocusRestore = useDismissFocusRestore({
    isVisible: Boolean(pickerError),
    returnFocusRef: connectionSelectRef,
  });
  const armSwitchConnectionFocusRestore = useDismissFocusRestore({
    isVisible: Boolean(pickerError?.canSwitchConnection),
    returnFocusRef: connectionSelectRef,
  });

  const handleSwitchToFirstConnection = () => {
    const firstConnection = connections[0];
    if (!firstConnection) return;
    armSwitchConnectionFocusRestore();
    const nextSnapshotId = firstConnection.latest_snapshot_id ?? null;
    autoSelectedRef.current = nextSnapshotId
      ? { connectionId: firstConnection.id, snapshotId: nextSnapshotId }
      : null;
    onChange({ connectionId: firstConnection.id, snapshotId: nextSnapshotId });
  };

  const selectedConnection = connections.find((c) => c.id === connectionId);
  const selectedSnapshot = snapshots.find((s) => s.id === value.snapshotId);
  const isSampleSelection = Boolean(selectedConnection?.is_sample || selectedSnapshot?.is_sample);

  return (
    <div className="space-y-2 max-w-full min-w-0">
      <div className="flex flex-wrap items-center gap-2.5 sm:gap-3 max-w-full min-w-0">
        <div className="flex flex-wrap items-center gap-2 max-w-full min-w-0 w-full sm:w-auto">
          <label
            htmlFor={`${idPrefix}-connection`}
            className="text-xs font-semibold text-slate-700"
          >
            Connection
          </label>
          <Select
            ref={connectionSelectRef}
            id={`${idPrefix}-connection`}
            value={connectionId ?? ''}
            disabled={
              connectionsQuery.isLoading ||
              (connections.length === 0 && Boolean(connectionsQuery.error))
            }
            onChange={(e) => {
              const nextConnectionId = e.target.value || null;
              const nextConnection = nextConnectionId
                ? connections.find((c) => c.id === nextConnectionId)
                : undefined;
              const nextSnapshotId = nextConnection?.latest_snapshot_id ?? null;
              autoSelectedRef.current =
                nextConnectionId && nextSnapshotId
                  ? { connectionId: nextConnectionId, snapshotId: nextSnapshotId }
                  : null;
              onChange({ connectionId: nextConnectionId, snapshotId: nextSnapshotId });
            }}
            className="max-w-full min-w-0 flex-1 sm:flex-none rounded-md px-3 py-2 sm:py-1.5 text-sm"
          >
            {connections.length === 0 && (
              <option value="">
                {connectionsQuery.isLoading
                  ? 'Loading…'
                  : connectionsQuery.error
                    ? 'Unable to load connections'
                    : 'No connections'}
              </option>
            )}
            {connections.length > 0 && connectionId === null && (
              <option value="" disabled>
                Select a connection…
              </option>
            )}
            {connections.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </Select>
        </div>

        <div className="flex flex-wrap items-center gap-2 max-w-full min-w-0 w-full sm:w-auto">
          <label htmlFor={`${idPrefix}-snapshot`} className="text-xs font-semibold text-slate-700">
            Snapshot
          </label>
          <Select
            id={`${idPrefix}-snapshot`}
            value={snapshots.length === 0 ? '' : (value.snapshotId ?? '')}
            disabled={
              connectionsQuery.isLoading ||
              (needsSnapshotOwner && snapshotCatalogQuery.isLoading) ||
              snapshotsQuery.isLoading ||
              snapshots.length === 0
            }
            onChange={(e) => {
              autoSelectedRef.current = null;
              onChange({ connectionId, snapshotId: e.target.value || null });
            }}
            className="max-w-full min-w-0 flex-1 sm:flex-none rounded-md px-3 py-2 sm:py-1.5 text-sm"
          >
            {snapshots.length === 0 && (
              <option value="">
                {needsSnapshotOwner && snapshotCatalogQuery.isLoading
                  ? 'Resolving snapshot…'
                  : needsSnapshotOwner && snapshotCatalogQuery.isError
                    ? 'Unable to resolve snapshot'
                    : connectionsQuery.isLoading || snapshotsQuery.isLoading
                      ? 'Loading…'
                      : snapshotsQuery.error
                        ? 'Unable to load snapshots'
                        : 'No snapshots discovered'}
              </option>
            )}
            {snapshots.map((s) => (
              <option key={s.id} value={s.id}>
                {s.database_name ? `${s.database_name} · ` : ''}
                {s.snapshot_key}
              </option>
            ))}
          </Select>
        </div>
        {isSampleSelection && <SampleBadge />}
      </div>

      {pickerError && (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800"
        >
          <AlertCircle className="h-3.5 w-3.5 text-rose-600 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1 wrap-break-word">
            <strong className="font-semibold text-rose-900">{pickerError.label}</strong>{' '}
            {pickerError.detail}
          </span>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <ActionButton
              tone="outlined-danger"
              pending={pickerError.isRetrying}
              pendingLabel="Retrying…"
              icon={<RefreshCw className="h-3 w-3" aria-hidden="true" />}
              onClick={() => {
                armRetryFocusRestore();
                pickerError.onRetry();
              }}
              className="gap-1 rounded-md px-2.5 py-1 text-xs font-medium shrink-0"
            >
              Retry
            </ActionButton>
            {pickerError.canSwitchConnection && (
              <OutlinedButton
                tone="neutral"
                onClick={handleSwitchToFirstConnection}
                className="inline-flex items-center rounded-md px-2.5 py-1 text-xs font-medium shrink-0"
              >
                Switch Connection
              </OutlinedButton>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
