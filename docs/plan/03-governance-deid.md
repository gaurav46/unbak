# 3 · Governance, de-identification, documentation

## 3.1 Workflow

```
discover ─▶ classify (suggest) ─▶ steward review ─▶ document ─▶ draft policy ─▶ approve (4-eyes)
   │                                                                               │
   └── new snapshot? diff schema ─▶ new/changed columns default to EXCLUDED + flagged ◀┘
                                                                                   ▼
                                                    dry run (plan + masked preview) ─▶ run ─▶ compliance report
```

## 3.2 Sensitive-data detection: rules plus sampling, with human approval

| Layer | Examples | Notes |
|---|---|---|
| Name and type rules | `ssn`, `dob`, `birth`, `mrn`, `first_name`, `phone`, `email`, `addr*`, `zip`, `npi`, `password`, `secret`, `token`, `api_key` | Configurable rule packs (HIPAA-18 pack, secrets pack). Scored, not binary. |
| Value profilers | Regex plus validators: SSN area rules, Luhn (cards), NPI check digit, email/phone/ZIP formats, date ranges plausible for a DOB, high-entropy strings (secrets), JWT/PEM shapes | Run on a bounded **sample**, taken by a worker job (default 10k rows per table, stratified). |
| Free-text heuristic | Long varchar/nvarchar/ntext with name-like tokens | Flagged `free_text_possible_phi`. v1 policy default: **drop**, because redacting inside free text is out of scope. |
| Steward review | The UI shows each suggestion with its evidence: the rule hit and the match rate, never raw values unless an approver unmasks them | Approval writes a `classification` row. Every unmask is audited. |

Labels: `phi.direct` (the 18 Safe Harbor identifiers), `phi.quasi` (ZIP, dates, age), `pii`,
`secret`, `confidential`, `public`. Every column needs a label before any policy that includes it can
be approved.

## 3.3 Policies

A policy version is immutable once approved. It holds:

- **Table and column selection.** An allow-list. Anything not listed is excluded.
- **Column rules**: `keep | drop | null | redact(mask) | tokenize | fake | date_shift | generalize | cast`.
- **Row rules**: an exclusion predicate, or a conditional column rule. Example for a feature-key table:

```yaml
# illustrative shape (stored as rows; YAML is the export/import format)
table: dbo.FeatureKeys
rows:
  - exclude_when: "key_name RLIKE '(?i)(secret|password|token|api[_-]?key|conn(ection)?str)'"
  - when: "category = 'integration'"
    columns: { key_value: redact }        # keep the row, mask the value
columns:
  key_name:  keep
  key_value: { tokenize: { key: lowerenv-2026, format: preserve_length } }
```

- **Entity keys**: which column identifies the patient or member (or other subject) in each table,
  directly or through a declared FK path. Consistent fakes and date shifts are keyed on it.
- **Target**: sink, database/namespace, RAW or LAKE type mode, environment tag (`prod-analytics`,
  `lower-env`). Lower-env policies must not contain `keep` on any `phi.direct` column. That is a
  validation error, not a warning.

## 3.4 De-identification techniques (all four in v1)

| Technique | How | Keeps |
|---|---|---|
| Deterministic tokenize | HMAC-SHA256(key, normalized value), encoded to the column's type and length. For format-preserving values (SSN, MRN, phone) the option is FF3-1 FPE over the digit alphabet, with fixed check digits | Joins and FKs across tables and runs, uniqueness, length/format |
| Realistic fake | A seeded generator. The seed is HMAC(key, entity key, column). Locale-aware fake names, addresses, phone numbers and emails that still pass validators | Consistency per entity (the same patient gets the same fake name everywhere), plausible UI data |
| Date shift | Offset = HMAC(key, entity key) mod ±N days (default ±180), applied to all date/datetime columns tagged for the entity. Optional generalize-to-year for DOB, and ages over 89 bucketed | Intervals within an entity, day-of-week optional |
| Null / redact / generalize | Null, constant, partial mask (`***-**-1234`), ZIP→3 digits (with the Safe Harbor low-population ZIP3 list → `000`), numeric bucketing, truncate timestamps | Schema shape |

Key management: a `KeyProvider` trait with implementations for Azure Key Vault and HashiCorp Vault,
plus a dev-only file provider. Keys are referenced by `key_ref` and version, and each run records the
versions it used. Production and lower-env keys are separate. Rotating a tokenization key breaks join
continuity with earlier loads, and the UI warns about that.

Open design point (P1 spike): an **entity key reachable only through a join**, for example a child
table without `patient_id`. Options: (a) require the entity key column to be selected and
present; (b) materialize a small entity map first (`child_pk → entity_key`) and look it up within the
byte budget; (c) fall back to per-row keys and lose cross-table consistency. Default is (a), with (b)
as an opt-in.

## 3.5 Documentation, lineage, compliance

- **Data dictionary**: descriptions, owners, tags and glossary terms per table and column, with full-text
  search. Descriptions are inherited across snapshots when a column is unchanged.
- **Lineage**: `source column → rule (policy version) → sink column` edges recorded per run, and
  browsable as a graph per pipeline.
- **Docs export**: static Markdown or HTML of the catalog with classifications and lineage. An
  OpenMetadata/DataHub push connector comes in P3.
- **Compliance report** (per run, PDF/HTML/JSON): source snapshot and hash, policy version and
  approvers, key versions (ids only), each column's classification and applied rule, row-rule hit
  counts, the leak-scan result, fuzzy-page measurement, and row counts in and out. It is stored
  immutably and linked from the run.

## 3.6 UI surfaces (React)

1. **Connections & snapshots**: register backup locations (blob or file share) and sinks, and list backup sets (full + diff chains).
2. **Catalog explorer**: a tree of schemas and tables, and a virtualized column grid (TanStack Table) with types, size, classification, docs, and "unsupported" flags.
3. **Classification review queue**: suggestions with evidence, bulk accept/reject, and a masked sample peek.
4. **Policy editor**: select tables and columns, choose a rule per column, a row-rule builder with expression validation, an entity-key picker, and a **masked preview** of N rows run through the policy on a worker.
5. **Approvals**: a diff between policy versions, an approve/reject decision with a comment, and four-eyes enforcement.
6. **Pipelines & runs**: dry-run plan (read mode, bytes to read, estimated time, warnings), run progress (byte budget, queue depth, rows/s), history, and the compliance report.
7. **Docs & lineage**: the dictionary, a lineage graph, and export.
8. **Admin**: users, roles, keys (refs only), retention.
