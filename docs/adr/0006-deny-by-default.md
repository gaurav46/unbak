# ADR 0006 · Deny by default, enforced at the I/O layer

- Status: accepted (2026-12-06)

## Decision
A column or row is exported only if an **approved** policy version allows it. The policy compiler
produces the minimal projection, and sources must not decode unselected columns. Columns that are new
or changed in a snapshot default to excluded and are flagged. Lower-env policies cannot `keep` a
`phi.direct` column. A policy author cannot approve their own policy.

## Consequences
- Schema drift never leaks new sensitive columns.
- It is also the biggest performance lever, because unselected LOBs are never resolved.
