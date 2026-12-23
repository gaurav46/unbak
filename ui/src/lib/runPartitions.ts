import type { RunPartition } from '../api/types';

export interface RunPartitionSummary {
  readonly completedCount: number;
  readonly activeCount: number;
  readonly failedCount: number;
  readonly partitionRowsWritten: number;
}

/**
 * Computes partition status counts and written row totals in a single pass.
 * Memoized in `RunDetail` so it only runs when `run.partitions` changes.
 */
export function summarizeRunPartitions(
  partitions: readonly RunPartition[] | undefined,
): RunPartitionSummary {
  if (!partitions || partitions.length === 0) {
    return {
      completedCount: 0,
      activeCount: 0,
      failedCount: 0,
      partitionRowsWritten: 0,
    };
  }

  let completedCount = 0;
  let activeCount = 0;
  let failedCount = 0;
  let partitionRowsWritten = 0;

  for (const partition of partitions) {
    if (partition.status === 'completed') {
      completedCount += 1;
    } else if (partition.status === 'leased' || partition.status === 'pending') {
      activeCount += 1;
    } else if (partition.status === 'failed') {
      failedCount += 1;
    }
    partitionRowsWritten += partition.write_manifest?.rows_out ?? 0;
  }

  return {
    completedCount,
    activeCount,
    failedCount,
    partitionRowsWritten,
  };
}
