---- MODULE PartitionLeases ----
\* Bounded model of InMemoryStore partition leasing, complete/fail/heartbeat,
\* abort_run, and commit_run. Each action is one write-lock critical section
\* in crates/unbak-server/src/store_memory.rs.
EXTENDS Integers, FiniteSets, TLC

CONSTANTS
    W1, W2,      \* worker_id values
    P0, P1,      \* partition_id values; P0 is leased before P1
    TTL,         \* lease TTL in clock ticks (code: clamp_lease_ttl, seconds)
    MaxAttempts, \* run_partitions.max_attempts
    MaxTime,     \* clock bound so TLC terminates
    RetryDelay,  \* abstract of retry_initial_delay_secs (code default 10s)
    NoOwner,
    NoPart,
    NoTime

Workers == {W1, W2}
Parts == {P0, P1}

Rank(p) == IF p = P0 THEN 1 ELSE 2

VARIABLES
    clock,
    runStatus,   \* planned | running | failed | committed | aborted
    status,      \* pending | leased | completed | failed
    owner,       \* lease_owner
    expires,     \* lease_expires_at, or NoTime
    attempts,
    nextAt,      \* next_attempt_at, or NoTime
    commitCount,
    granted,     \* workers granted the current lease generation
    completer    \* worker whose complete_partition succeeded

vars == <<clock, runStatus, status, owner, expires, attempts, nextAt,
          commitCount, granted, completer>>

Active == runStatus \in {"planned", "running"}

Leaseable(p) ==
    /\ Active
    /\ attempts[p] < MaxAttempts
    /\ \/ /\ status[p] = "pending"
          /\ \/ nextAt[p] = NoTime
             \/ nextAt[p] <= clock
       \/ /\ status[p] = "leased"
          /\ expires[p] /= NoTime
          /\ expires[p] <= clock

Best ==
    IF \A p \in Parts : ~Leaseable(p)
    THEN NoPart
    ELSE CHOOSE p \in Parts :
            /\ Leaseable(p)
            /\ \A q \in Parts : Leaseable(q) => Rank(p) <= Rank(q)

Init ==
    /\ clock = 0
    /\ runStatus = "planned"
    /\ status = [p \in Parts |-> "pending"]
    /\ owner = [p \in Parts |-> NoOwner]
    /\ expires = [p \in Parts |-> NoTime]
    /\ attempts = [p \in Parts |-> 0]
    /\ nextAt = [p \in Parts |-> NoTime]
    /\ commitCount = 0
    /\ granted = [p \in Parts |-> {}]
    /\ completer = [p \in Parts |-> NoOwner]

\* InMemoryStore::lease_next_partition -> lease_next_partition_locked
Lease(w) ==
    /\ w \in Workers
    /\ Best /= NoPart
    /\ LET p == Best
           newAttempts == attempts[p] + 1
       IN /\ status' = [status EXCEPT ![p] = "leased"]
          /\ owner' = [owner EXCEPT ![p] = w]
          /\ expires' = [expires EXCEPT ![p] = clock + TTL]
          /\ nextAt' = [nextAt EXCEPT ![p] = NoTime]
          /\ attempts' = [attempts EXCEPT ![p] = newAttempts]
          /\ granted' = [granted EXCEPT ![p] = {w}]
          /\ runStatus' = IF runStatus = "planned" THEN "running" ELSE runStatus
          /\ UNCHANGED <<clock, commitCount, completer>>

\* InMemoryStore::heartbeat_partition. Owner match is required; expiry is not.
Heartbeat(w, p) ==
    /\ w \in Workers
    /\ p \in Parts
    /\ status[p] = "leased"
    /\ owner[p] = w
    /\ expires' = [expires EXCEPT ![p] = clock + TTL]
    /\ UNCHANGED <<clock, runStatus, status, owner, attempts, nextAt,
                   commitCount, granted, completer>>

\* InMemoryStore::complete_partition_at. Owner match is required; expiry is not
\* (late complete of an unreclaimed expired lease succeeds).
Complete(w, p) ==
    /\ w \in Workers
    /\ p \in Parts
    /\ status[p] = "leased"
    /\ owner[p] = w
    /\ status' = [status EXCEPT ![p] = "completed"]
    /\ owner' = [owner EXCEPT ![p] = NoOwner]
    /\ expires' = [expires EXCEPT ![p] = NoTime]
    /\ completer' = [completer EXCEPT ![p] = w]
    /\ UNCHANGED <<clock, runStatus, attempts, nextAt, commitCount, granted>>

\* fail_partition_at with retryable=true and attempts < max_attempts.
\* Owner match is required. The run need not still be Active: a late retryable
\* fail after another partition failed the run still returns this partition to
\* Pending (see the store test "late retryable fail on failed run"). Leaseable
\* still requires Active, so a failed run cannot lease that partition again.
FailRetry(w, p) ==
    /\ w \in Workers
    /\ p \in Parts
    /\ status[p] = "leased"
    /\ owner[p] = w
    /\ attempts[p] < MaxAttempts
    /\ status' = [status EXCEPT ![p] = "pending"]
    /\ owner' = [owner EXCEPT ![p] = NoOwner]
    /\ expires' = [expires EXCEPT ![p] = NoTime]
    /\ nextAt' = [nextAt EXCEPT ![p] = clock + RetryDelay]
    /\ granted' = [granted EXCEPT ![p] = {}]
    /\ UNCHANGED <<clock, runStatus, attempts, commitCount, completer>>

\* fail_partition_at terminal path: sets run Failed and deactivates leasing
FailTerminal(w, p) ==
    /\ w \in Workers
    /\ p \in Parts
    /\ status[p] = "leased"
    /\ owner[p] = w
    /\ status' = [status EXCEPT ![p] = "failed"]
    /\ owner' = [owner EXCEPT ![p] = NoOwner]
    /\ expires' = [expires EXCEPT ![p] = NoTime]
    /\ nextAt' = [nextAt EXCEPT ![p] = NoTime]
    /\ granted' = [granted EXCEPT ![p] = {}]
    /\ runStatus' = "failed"
    /\ UNCHANGED <<clock, attempts, commitCount, completer>>

\* InMemoryStore::commit_run: every partition Completed; reject Committed/Aborted
Commit ==
    /\ \A p \in Parts : status[p] = "completed"
    /\ runStatus \notin {"committed", "aborted"}
    /\ runStatus' = "committed"
    /\ commitCount' = commitCount + 1
    /\ UNCHANGED <<clock, status, owner, expires, attempts, nextAt, granted, completer>>

\* InMemoryStore::abort_run: clears lease_owner on non-completed partitions;
\* leaves partition status unchanged.
Abort ==
    /\ runStatus \notin {"committed", "aborted"}
    /\ runStatus' = "aborted"
    /\ owner' = [p \in Parts |-> IF status[p] = "completed" THEN owner[p] ELSE NoOwner]
    /\ expires' = [p \in Parts |-> IF status[p] = "completed" THEN expires[p] ELSE NoTime]
    /\ UNCHANGED <<clock, status, attempts, nextAt, commitCount, granted, completer>>

Tick ==
    /\ clock < MaxTime
    /\ clock' = clock + 1
    /\ UNCHANGED <<runStatus, status, owner, expires, attempts, nextAt,
                   commitCount, granted, completer>>

Done ==
    /\ \/ runStatus \in {"committed", "aborted"}
       \/ clock = MaxTime
    /\ UNCHANGED vars

Next ==
    \/ \E w \in Workers : Lease(w)
    \/ \E w \in Workers, p \in Parts : Heartbeat(w, p)
    \/ \E w \in Workers, p \in Parts : Complete(w, p)
    \/ \E w \in Workers, p \in Parts : FailRetry(w, p)
    \/ \E w \in Workers, p \in Parts : FailTerminal(w, p)
    \/ Commit
    \/ Abort
    \/ Tick
    \/ Done

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ clock \in 0..MaxTime
    /\ runStatus \in {"planned", "running", "failed", "committed", "aborted"}
    /\ status \in [Parts -> {"pending", "leased", "completed", "failed"}]
    /\ owner \in [Parts -> (Workers \cup {NoOwner})]
    /\ attempts \in [Parts -> 0..MaxAttempts]
    /\ expires \in [Parts -> 0..(MaxTime + TTL + RetryDelay) \cup {NoTime}]
    /\ nextAt \in [Parts -> 0..(MaxTime + RetryDelay) \cup {NoTime}]
    /\ commitCount \in 0..2
    /\ granted \in [Parts -> SUBSET Workers]
    /\ completer \in [Parts -> (Workers \cup {NoOwner})]

\* At most one live owner, and a leased partition on an active run has that owner.
ExclusiveLease ==
    \A p \in Parts :
        /\ (owner[p] /= NoOwner) => (owner[p] \in Workers /\ status[p] = "leased")
        /\ (status[p] = "leased" /\ Active) => owner[p] \in Workers

AttemptsBound ==
    \A p \in Parts : attempts[p] <= MaxAttempts

\* Completer must be the worker granted the lease generation that completed.
CompleterHeldCurrentLease ==
    \A p \in Parts :
        (status[p] = "completed") =>
            /\ completer[p] \in Workers
            /\ completer[p] \in granted[p]

CommitRequiresAllCompleted ==
    (runStatus = "committed") => (\A p \in Parts : status[p] = "completed")

CommitOnce ==
    commitCount <= 1

NoCommitAfterAbort ==
    ~(/\ runStatus = "aborted" /\ commitCount > 0)

====
