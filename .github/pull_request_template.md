## What and why

<!-- What does this change do, and why? Link the issue: "Closes #123". -->

## How it was tested

<!-- Commands run, new tests, oracle/fuzz cases added. -->

## Checklist

- [ ] PR title follows Conventional Commits (`feat(scope): …`, `fix(scope): …`)
- [ ] Every commit is signed off (`git commit -s`)
- [ ] `cargo fmt`, `clippy -D warnings`, tests and `cargo deny check` pass locally (or not applicable)
- [ ] Docs updated (crate README, `docs/plan`, `docs/formats`, or an ADR for contract/security changes)

### Data safety

- [ ] No real data, backups, schemas, credentials, or internal names anywhere in the diff, tests or this description
- [ ] No sensitive value can reach logs, errors, metrics, snapshots or the UI unmasked
- [ ] Deny-by-default still holds: unselected columns/rows are not decoded or emitted
- [ ] Untrusted input is length-checked and budgeted (decoder changes)

### AI assistance

- [ ] A substantial part of this PR was AI-generated (I have reviewed and understand all of it)
