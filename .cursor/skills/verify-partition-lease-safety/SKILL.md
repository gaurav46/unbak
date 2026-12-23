---
name: verify-partition-lease-safety
description: Model-check unbak's in-memory partition lease queue, complete/fail/heartbeat, abort, and commit-once rules. Use when a change touches InMemoryStore leasing, run commit/abort, or worker complete-after-lease-loss, or when two workers might own or finish the same partition.
---

# Verify partition lease safety

A test checks the lease sequences someone wrote down. This check asks TLC for every interleaving of a small queue: two workers, two partitions, lease expiry, retry, abort, and commit.

**Property.** A partition is completed only by the worker that currently holds its lease, a run commits only after every partition is completed, and a run commits at most once.

**Harm.** If two workers can finish the same partition, or a run commits while a partition is unfinished, the published dataset can double-count rows or omit a partition.

## When this change is in scope

Read the diff. Recheck if it touches any of:

- `crates/unbak-server/src/store_memory.rs`: `is_run_active`, `lease_next_partition`, `lease_next_partition_locked`, `heartbeat_partition`, `complete_partition`, `complete_partition_at`, `fail_partition_at`, `commit_run`, `abort_run`, `deactivate_run_indexes`
- `crates/unbak-server/src/store.rs`: `MetadataStore::fail_partition` (default wrapper that calls `fail_partition_at` at `Timestamp::now()`)
- `crates/unbak-server/src/sql.rs`: `LEASE_NEXT_PARTITION_SQL` (the documented Postgres lease; this model follows the in-memory store the server actually runs)
- `crates/unbak-worker/src/runner.rs`: heartbeat lease-loss handling that skips `complete_partition`

If none of those moved, this check is not required for the change.

## Coverage record

Sync commit: `d5a316cfd54d8274c4c723e3ba6682b07335e1046b0764ed0bd3e7443e9db067`

| Model action | Code |
|---|---|
| `Lease(w)` | `lease_next_partition` → `lease_next_partition_locked` under the store write lock. Picks the earliest leaseable partition: pending with no future `next_attempt_at`, a due delayed retry, or a leased row whose `lease_expires_at <= now` and `attempts < max_attempts`. Sets `Leased`, owner, expiry `now+TTL`, increments `attempts`. First lease moves the run from `Planned` to `Running`. |
| `Heartbeat(w,p)` | `heartbeat_partition`. Requires `status == Leased` and matching `lease_owner`. Does **not** require an unexpired lease. |
| `Complete(w,p)` | `complete_partition_at`. Requires `Leased` and matching owner. Does **not** require an unexpired lease. Late complete of an unreclaimed expired lease succeeds (see the store test `late complete on un-reclaimed expired lease must succeed`). |
| `FailRetry(w,p)` | `fail_partition` → `fail_partition_at` when `retryable && attempts < max_attempts`. Requires `Leased` and matching owner. Does **not** require an active run. Status returns to `Pending` with `next_attempt_at`. Delayed-retry indexes are updated only while the run is active, so a failed run cannot lease the partition again (see the store test `late retryable fail on failed run`). |
| `FailTerminal(w,p)` | `fail_partition` → `fail_partition_at` otherwise. Partition `Failed`, run `Failed`, leasing indexes deactivated. |
| `Commit` | `commit_run`. Every partition must be `Completed`. Rejects `Committed` or `Aborted`. |
| `Abort` | `abort_run`. Run `Aborted`. Clears `lease_owner` / `lease_expires_at` on non-completed partitions and leaves partition status as it was. |
| `Tick` | Clock advance. Expiry is `lease_expires_at <= now`. |

Each action is one `InMemoryStore` write-lock critical section. The read-lock fast path in `lease_next_partition` is not a separate step: the write lock rechecks leaseability.

Move the sync commit forward only after you confirm that this table and `model/PartitionLeases.tla` still describe the code at the new commit.

## Bounds and assumptions

- 2 workers (`w1`,`w2`), 2 partitions (`p0` before `p1`), TTL 2 ticks, `max_attempts` 2, retry delay 1 tick, clock `0..4`.
- One run. Discovery-job and probe-job queues are out of scope.
- `retry_failed_partitions`, post-job scripts, leak-scan rejection, and ClickHouse/Iceberg swap are out of scope. `start_run_post_job` and `record_run_post_job_result` also set `data_committed` and can put the run in `PostJob`; those commit-like paths are not in the model.
- Postgres `FOR UPDATE SKIP LOCKED` is not executed. The live server uses `InMemoryStore`.
- Workers are the environment: they may call lease, heartbeat, complete, or fail whenever the store would accept the call. The worker rule "after lease loss, skip completion" is **not** assumed; the store must still reject a stale complete.
- Retry backoff is a fixed 1-tick delay, not the jittered `compute_retry_backoff_secs` formula.
- Real TTL values are clamped to 5..=3600 seconds; the model uses ticks.

A pass covers this bound, not every production cluster size.

## Run the check

From the repository root:

```bash
.cursor/skills/verify-partition-lease-safety/scripts/check.sh
```

The script needs `java` and `curl`. It downloads TLA+ tools v1.7.4 (`tla2tools.jar`, SHA-256 `936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88`) into `${TMPDIR:-/tmp}/unbak-tla-cache` and runs TLC with one worker.

Success ends with `Model checking completed. No error has been found.` The current bound explores 2,958 distinct states, which is above `/statechart`'s 500-state chart budget, so a pass writes `report.md` without `chart.mmd`. A failing run still gets a shortest bug path.

If TLC reports an invariant violation, deadlock, or a spec error, read the result with the pstack `/statechart` skill. It turns each violation into the shortest path in plain words. When the check passes, `/statechart` draws how the queue moves. Do not copy `/statechart` command lines into this skill; invoke that skill.

Work in a scratch folder outside the repo when you run `/statechart`. Point it at `model/PartitionLeases.tla`, `model/PartitionLeases.cfg`, and `model/PartitionLeases.view.mjs`.

## Read a failure

1. Take the `/statechart` path (or TLC's counterexample) and rewrite each action in store words: which worker called `lease_next_partition`, `heartbeat_partition`, `complete_partition`, `fail_partition`, `commit_run`, or `abort_run`, and whether the clock moved.
2. Replay that sequence against `InMemoryStore` with the same `now` ticks the model used. Drive the public store methods the unit tests in `store_memory.rs` already use. Use synthetic ids only.
3. If the real store follows the path and breaks the property, that is a **code bug**. Report the path. Do not weaken the invariant or the model to make TLC pass. Do not change product code unless the user asked.
4. If the real store refuses a step the model took, the **model is wrong**. Fix the model so the action matches the code, then rerun. Do not "fix" a modeling error by relaxing the property.
5. If `/statechart` or TLC cannot run, the check is blocked. Say why. Do not treat a blocked run as a pass.

## Update the verification after an intended change

If the covered functions changed on purpose:

1. Edit `model/PartitionLeases.tla` from the new code, not from the TLC result. Keep one write-lock section as one action. Keep the names in the coverage table.
2. Change an invariant only when the code's promise changed on purpose, and cite the test, comment, or ADR that says so. Late complete of an unreclaimed expired lease is currently promised; requiring an unexpired lease would be a promise change.
3. Keep the bounds unless the change makes them wrong. If you must shrink a bound, write that down here.
4. Rerun `scripts/check.sh`, then `/statechart`.
5. Update the coverage table and move the sync commit only after the model matches the code at that commit.

## What this does not cover

- Worker sink writes that land after lease expiry but before the next heartbeat. Dedup tokens and Iceberg file names are a separate sink property.
- `ByteBudget`, policy deny-by-default, key unwrap, and `.bak` parsers.
- Multi-run fairness, `lease_next_work` priority across probe/discovery/partition queues, and discovery/probe leases.
- Liveness: a crashed worker after `attempts == max_attempts` can leave a partition `Leased` until someone completes or fails it.
- `start_run_post_job` and `record_run_post_job_result`, which set `data_committed` without going through `commit_run`. `commit_run` itself rejects only `Committed` and `Aborted`, so a later `commit_run` after those paths is also outside this check.
- Idempotent `complete_partition_at` replay when the partition is already `Completed` with the same write manifest.
