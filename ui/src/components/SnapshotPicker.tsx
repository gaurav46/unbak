import { useEffect, useMemo } from 'react';
import { AlertCircle, RefreshCw } from 'lucide-react';
import { errorMessage } from '../api/client';
import { latestSnapshot, useConnections, useSnapshots } from '../api/hooks';
import { OutlinedButton, Select } from './FormControls';

export interface SnapshotSelection {
  connectionId: string | null;
  snapshotId: string | null;
}

interface SnapshotPickerProps {
  idPrefix: string;
  value: SnapshotSelection;
  onChange: (next: SnapshotSelection) => void;
}

/**
 * Connection → snapshot selector. The server lists snapshots per connection, so the user picks
 * a connection first. Defaults to the first connection and its most recent snapshot.
 */
export function SnapshotPicker({ idPrefix, value, onChange }: SnapshotPickerProps) {
  const connectionsQuery = useConnections();
  const connections = connectionsQuery.data ?? [];
  const connectionId = value.connectionId ?? connections[0]?.id ?? null;
  const snapshotsQuery = useSnapshots(connectionId);
  const snapshots = useMemo(() => snapshotsQuery.data ?? [], [snapshotsQuery.data]);

  useEffect(() => {
    if (!connectionId) return;
    if (value.connectionId !== connectionId) {
      onChange({ connectionId, snapshotId: null });
      return;
    }
    if (!snapshotsQuery.isSuccess || snapshots.some((s) => s.id === value.snapshotId)) return;
    const latest = latestSnapshot(snapshots)?.id ?? null;
    if (latest !== value.snapshotId) onChange({ connectionId, snapshotId: latest });
  }, [connectionId, snapshots, snapshotsQuery.isSuccess, value, onChange]);

  const pickerError = connectionsQuery.error
    ? {
        label: 'Unable to load connections:',
        detail: errorMessage(connectionsQuery.error, 'Could not fetch source connections.'),
        isRetrying: connectionsQuery.isFetching,
        onRetry: () => void connectionsQuery.refetch(),
      }
    : snapshotsQuery.error
      ? {
          label: 'Unable to load snapshots:',
          detail: errorMessage(snapshotsQuery.error, 'Could not fetch snapshots for this source.'),
          isRetrying: snapshotsQuery.isFetching,
          onRetry: () => void snapshotsQuery.refetch(),
        }
      : null;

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
            id={`${idPrefix}-connection`}
            value={connectionId ?? ''}
            disabled={
              connectionsQuery.isLoading ||
              (connections.length === 0 && Boolean(connectionsQuery.error))
            }
            onChange={(e) => onChange({ connectionId: e.target.value || null, snapshotId: null })}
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
            value={value.snapshotId ?? ''}
            disabled={
              connectionsQuery.isLoading || snapshotsQuery.isLoading || snapshots.length === 0
            }
            onChange={(e) => onChange({ connectionId, snapshotId: e.target.value || null })}
            className="max-w-full min-w-0 flex-1 sm:flex-none rounded-md px-3 py-2 sm:py-1.5 text-sm"
          >
            {snapshots.length === 0 && (
              <option value="">
                {connectionsQuery.isLoading || snapshotsQuery.isLoading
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
      </div>

      {pickerError && (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800"
        >
          <AlertCircle className="h-3.5 w-3.5 text-rose-600 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1 break-words">
            <strong className="font-semibold text-rose-900">{pickerError.label}</strong>{' '}
            {pickerError.detail}
          </span>
          <OutlinedButton
            tone="danger"
            disabled={pickerError.isRetrying}
            onClick={pickerError.onRetry}
            className="inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium shrink-0"
          >
            <RefreshCw
              className={`h-3 w-3 ${pickerError.isRetrying ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            <span>{pickerError.isRetrying ? 'Retrying…' : 'Retry'}</span>
          </OutlinedButton>
        </div>
      )}
    </div>
  );
}
