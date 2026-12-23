---
name: verify-policy-deny-by-default
description: Exhaustively check unbak policy deny-by-default on a bounded catalog. Use when a change touches PolicyCompiler projection/output/hidden columns, DeidTransform emit or ExcludeWhen, or when an unlisted or dropped column might be decoded or exported.
---

# Verify policy deny-by-default

A unit test checks the allow-lists someone wrote down. This check enumerates every omit/keep/drop/null listing of a four-column synthetic catalog, compiles each approved policy with the real `PolicyCompiler`, and runs every key-free plan through the real `DeidTransform`.

**Property.** A successful `PolicyCompiler::compile` puts a column in `output_columns` only when the approved table policy lists that column with a non-`Drop` rule. `selection.projection` may also include a helper the policy named for an `ExcludeWhen`, `ConditionalColumn`, or entity key, and `DeidTransform` must drop every helper and every row an `ExcludeWhen` matches.

**Harm.** If an unlisted or dropped PHI column is projected and then emitted, or an excluded row survives, the published dataset leaks identifiers the approved policy did not authorize.

## When this change is in scope

Read the diff. Recheck if it touches any of:

- `crates/unbak-policy/src/compiler.rs`: `PolicyCompiler::compile`, `compile_inner`, hidden-helper projection
- `crates/unbak-policy/src/model.rs`: `ColumnRule::Drop`, `RowRule`, `TablePolicy.columns`
- `crates/unbak-core/src/plan.rs`: `Projection` (non-empty allow-list)
- `crates/unbak-deid/src/transform.rs`: `apply_inner_impl`, `apply_exclusions`, output built only from `output_columns`

If none of those moved, this check is not required for the change.

## Coverage record

Sync commit: `d5a316cfd54d8274c4c723e3ba6682b07335e1046b0764ed0bd3e7443e9db067`

| Check step | Code |
|---|---|
| Draft rejected | `PolicyCompiler::compile` returns `PolicyNotApproved` unless `policy.state == Approved`. |
| Unlisted table rejected | `compile_inner` returns `TableNotInPolicy` when `catalog_table.id` is absent from `policy.tables`. |
| Allow-listed emit set | `compile_inner` skips `ColumnRule::Drop` and never walks catalog columns that the table policy omitted. `output_columns` is exactly the listed non-`Drop` columns. |
| Helper projection | Row-rule referenced columns and `DateShift`/`Fake` entity keys join `helper_cols`. Helpers that are not output columns are appended to `selection.projection` and listed in `hidden_columns`. |
| Truncate | `TableMode::Truncate` projects only output columns and leaves `hidden_columns` empty, even if a row rule names another column. |
| Transform emit | `DeidTransform::apply_inner_impl` builds the output batch only from `plan.output_columns`, so hidden helpers are not emitted. |
| Row exclusion | `apply_exclusions` drops rows matching any `exclude_predicates` entry. The fixture has two matching rows and one non-matching row, so the original plan must emit exactly one row. When a `Keep` column is present, that row must be the non-matching fixture row (`id = 3`). |
| Lower-env keep | `enforce_lower_env_rule` rejects `Keep` on `PhiDirect` `ssn`, including a `ConditionalColumn` override. |

Move the sync commit forward only after you confirm that this table and `src/main.rs` still describe the code at the new commit.

## Bounds and assumptions

- Catalog `dbo.patients` with columns `id` (`Int32`), `ssn` (`Utf8`, `PhiDirect`), `status` (`Utf8`), `notes` (`Utf8`).
- Every listing of those four columns as omit / `Keep` / `Drop` / `Null` (256 listings) × three row-rule shapes: none, `ExcludeWhen status = 'dropme'`, `ExcludeWhen ssn = 'SYN-SSN-AAA'`. That is 768 compiles: 720 succeed and 48 fail because every column is omitted or `Drop`.
- Environment `prod-analytics` for the enumeration so `Keep` on `ssn` is legal. Separate cases cover `lower-env` `Keep` on `ssn` and a `ConditionalColumn` `Keep` on `ssn`.
- Dedicated cases: `DateShift` on `dob` with unlisted `patient_id` helper and unlisted `ssn`; `Truncate`; `ConditionalColumn` that reads unlisted `ssn` to null `status`.
- Synthetic values only (`SYN-SSN-AAA` / `SYN-SSN-BBB`). Transform inputs contain only the compiled projection. Exclusion cases use three rows: two matching rows (`status = dropme` / `ssn = SYN-SSN-AAA`) and one surviving row (`id = 3`). An inverted predicate would leave two rows, including when every emitted column is `Null`.
- A helper named by a row rule or entity binding is an authorized **read**. The property forbids emitting it unless it is also an allow-listed non-`Drop` output column.
- `compile_preview`, `compile_policy` FK subsetting extras, JSON/XML path masks, and source decoders are out of scope.

A pass covers this bound, not every production catalog.

## Run the check

From the repository root:

```bash
.cursor/skills/verify-policy-deny-by-default/scripts/check.sh
```

The script needs the repo Rust toolchain (`rust-toolchain.toml`) and `cargo`. It builds the skill-local crate, which path-depends on `unbak-policy`, `unbak-deid`, `unbak-core`, and `unbak-types`, and runs the enumerator. No Java, no model checker, no Kani.

Success ends with:

```text
deny-by-default check passed: compiled_ok=720 rejected=48 transformed=720
```

A `FINDING:` line on stderr and exit code 2 is a failed check.

## Read a failure

1. Read the `FINDING:` line. Enumeration cases are labeled `n=<0..255> ri=<0|1|2> choices=[...]`. Decode `n` as base-4 digits for `id`, `ssn`, `status`, `notes` with `0=Omit`, `1=Keep`, `2=Drop`, `3=Null`. `ri=0` has no row rule, `ri=1` excludes `status = 'dropme'`, `ri=2` excludes `ssn = 'SYN-SSN-AAA'`.
2. Rebuild that `PolicySpec` and call `PolicyCompiler::compile` with the same synthetic catalog and classifications from `src/main.rs`. Use synthetic ids and values only.
3. If `compile` or `DeidTransform::apply` follows the finding, that is a **code bug**. Report the listing, projection, hidden columns, and emitted schema. Do not weaken the property or drop cases to make the checker pass. Do not change product code unless the user asked.
4. If the real compiler rejects a listing the checker treated as legal, or emits a helper the checker treated as unauthorized when the policy named that helper, the **checker is wrong**. Fix `src/main.rs` so the expected sets match the code's documented promise, then rerun. Do not "fix" a checker error by relaxing deny-by-default.
5. If `cargo` cannot build or run, the check is blocked. Say why. Do not treat a blocked run as a pass.

## Update the verification after an intended change

If the covered functions changed on purpose:

1. Edit `src/main.rs` from the new code, not from a failing run. Keep calling the real `PolicyCompiler` and `DeidTransform`. Keep the names in the coverage table.
2. Change an invariant only when the code's promise changed on purpose, and cite the test, comment, or ADR that says so. Helper reads named by a row rule are currently promised; treating them as leaks would be a promise change.
3. Keep the bounds unless the change makes them wrong. If you must shrink a bound, write that down here.
4. Rerun `scripts/check.sh`. After changing `Cargo.toml` dependencies, refresh `Cargo.lock` with `cargo generate-lockfile --manifest-path .cursor/skills/verify-policy-deny-by-default/Cargo.toml` and keep `--locked` in the script.
5. Update the coverage table and move the sync commit only after the checker matches the code at that commit.

## What this does not cover

- SQL Server and Postgres sources honoring `ReadPlan::projection` (I/O pushdown). A correct compiler still leaks if a source ignores the projection.
- Control-plane `plan_deterministic_partitions` and `validate_policy_definition`, which build run projections from the stored policy definition and do not add compiler helpers.
- `compile_policy` multi-table FK subsetting helper columns, `compile_policy_inner` extra helpers, and `WorkerRunner::run_policy_plan` hidden-column stripping.
- Tokenize, Fake, FPE, date-shift offset correctness, JSON/XML mask leaves, and key unwrap.
- Four-eyes approval, schema-drift default-exclude, unmask sample RBAC, and log redaction.
- The live `unbak-worker` lease executor, which currently completes partitions without running this compile/transform path.
