import { useEffect, useMemo } from 'react';
import { latestSnapshot, useConnections, useSnapshots } from '../api/hooks';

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

  return (
    <div className="flex flex-wrap items-center gap-2.5 sm:gap-3 max-w-full min-w-0">
      <div className="flex flex-wrap items-center gap-2 max-w-full min-w-0 w-full sm:w-auto">
        <label htmlFor={`${idPrefix}-connection`} className="text-xs font-semibold text-slate-700">
          Connection
        </label>
        <select
          id={`${idPrefix}-connection`}
          value={connectionId ?? ''}
          onChange={(e) => onChange({ connectionId: e.target.value || null, snapshotId: null })}
          className="max-w-full min-w-0 flex-1 sm:flex-none rounded-md border border-slate-300 bg-white px-3 py-2 sm:py-1.5 text-sm"
        >
          {connections.length === 0 && <option value="">No connections</option>}
          {connections.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
      </div>

      <div className="flex flex-wrap items-center gap-2 max-w-full min-w-0 w-full sm:w-auto">
        <label htmlFor={`${idPrefix}-snapshot`} className="text-xs font-semibold text-slate-700">
          Snapshot
        </label>
        <select
          id={`${idPrefix}-snapshot`}
          value={value.snapshotId ?? ''}
          disabled={snapshots.length === 0}
          onChange={(e) => onChange({ connectionId, snapshotId: e.target.value || null })}
          className="max-w-full min-w-0 flex-1 sm:flex-none rounded-md border border-slate-300 bg-white px-3 py-2 sm:py-1.5 text-sm disabled:bg-slate-100"
        >
          {snapshots.length === 0 && (
            <option value="">
              {snapshotsQuery.isLoading ? 'Loading…' : 'No snapshots discovered'}
            </option>
          )}
          {snapshots.map((s) => (
            <option key={s.id} value={s.id}>
              {s.database_name ? `${s.database_name} · ` : ''}
              {s.snapshot_key}
            </option>
          ))}
        </select>
      </div>
    </div>
  );
}
