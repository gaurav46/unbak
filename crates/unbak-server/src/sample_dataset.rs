//! Deterministic synthetic healthcare sample dataset for one-click onboarding.
//!
//! All records produced here contain purely synthetic values (zero real PHI or PII, zero external
//! credentials, and zero live hosts) and are tagged with `is_sample = true` so they can be
//! distinguished in the Governance Console and removed cleanly without touching user-created
//! resources.

use jiff::Timestamp;
use serde_json::json;
use sha2::{Digest, Sha256};
use unbak_classify::{SampleMasker, recommended_v1_action};
use unbak_core::{Sensitive, Zeroizing};
use unbak_types::LogicalType;
use uuid::Uuid;

use crate::models::{
    CatalogColumnDto, CatalogFkDto, CatalogTableDto, ClassificationLabel, ClassificationSuggestion,
    Connection, DiscoveryJob, DiscoveryJobStatus, SinkRecord, SourceSnapshot, SuggestionStatus,
};
use crate::preview::synthesize_preview_samples;

/// Deterministic ID for the seeded synthetic source connection.
pub const SAMPLE_CONNECTION_ID: Uuid = Uuid::from_u128(0x5a00_0000_0000_4000_8000_0000_0000_0001);

/// Deterministic ID for the seeded synthetic target sink.
pub const SAMPLE_SINK_ID: Uuid = Uuid::from_u128(0x5a00_0000_0000_4000_8000_0000_0000_0002);

/// Deterministic ID for the seeded synthetic source snapshot.
pub const SAMPLE_SNAPSHOT_ID: Uuid = Uuid::from_u128(0x5a00_0000_0000_4000_8000_0000_0000_0003);

/// Deterministic ID for the seeded synthetic completed discovery job.
pub const SAMPLE_DISCOVERY_JOB_ID: Uuid =
    Uuid::from_u128(0x5a00_0000_0000_4000_8000_0000_0000_0004);

/// Human-readable name for the seeded synthetic source connection.
pub const SAMPLE_CONNECTION_NAME: &str = "sample-clinical-bak";

/// Human-readable name for the seeded synthetic target sink.
pub const SAMPLE_SINK_NAME: &str = "sample-clickhouse-sandbox";

/// Snapshot key for the seeded synthetic backup snapshot.
pub const SAMPLE_SNAPSHOT_KEY: &str = "ClinicalDW_full_20261201.bak";

/// Database name for the seeded synthetic backup snapshot.
pub const SAMPLE_DATABASE_NAME: &str = "ClinicalDW";

/// Backup LSN for the seeded synthetic backup snapshot.
pub const SAMPLE_BACKUP_LSN: &str = "42000000012400001";

/// Number of clinical catalog tables included in the sample dataset.
pub const SAMPLE_TABLES_COUNT: u32 = 4;

/// Number of classification suggestions included in the sample dataset.
pub const SAMPLE_SUGGESTIONS_COUNT: u32 = 5;

const fn sample_uuid(kind: u16, index: u32) -> Uuid {
    let base: u128 = 0x5a00_0000_0000_4000_8000_0000_0000_0000;
    Uuid::from_u128(base | ((kind as u128) << 32) | (index as u128))
}

/// Build the synthetic sample source connection record.
#[must_use]
pub fn build_sample_connection(now: Timestamp, actor_id: Option<Uuid>) -> Connection {
    Connection {
        id: SAMPLE_CONNECTION_ID,
        workspace_id: crate::models::DEFAULT_WORKSPACE_ID,
        name: SAMPLE_CONNECTION_NAME.to_owned(),
        kind: "mssql-bak".to_owned(),
        config: json!({
            "path": "/synthetic/ClinicalDW_full_20261201.bak",
            "description": "Synthetic healthcare dataset · 4 tables · 5 classification suggestions"
        }),
        secret_id: None,
        ssh_tunnel_secret_id: None,
        created_by: actor_id,
        created_at: now,
        latest_snapshot_id: Some(SAMPLE_SNAPSHOT_ID),
        is_sample: true,
        worker_zone: None,
    }
}

/// Build the synthetic sample target sink record.
#[must_use]
pub fn build_sample_sink(now: Timestamp, actor_id: Option<Uuid>) -> SinkRecord {
    SinkRecord {
        id: SAMPLE_SINK_ID,
        workspace_id: crate::models::DEFAULT_WORKSPACE_ID,
        name: SAMPLE_SINK_NAME.to_owned(),
        kind: "clickhouse".to_owned(),
        object_store_url: None,
        config: json!({
            "endpoint": "http://clickhouse.synthetic.example:8123",
            "database": "clinical_sandbox"
        }),
        secret_id: None,
        ssh_tunnel_secret_id: None,
        created_by: actor_id,
        created_at: now,
        is_sample: true,
        worker_zone: None,
    }
}

/// Build the synthetic sample source snapshot record.
#[must_use]
pub fn build_sample_snapshot(now: Timestamp) -> SourceSnapshot {
    let mut hasher = Sha256::new();
    hasher.update(SAMPLE_CONNECTION_ID.as_bytes());
    hasher.update(SAMPLE_SNAPSHOT_KEY.as_bytes());
    let content_hash = hex::encode(hasher.finalize());

    SourceSnapshot {
        id: SAMPLE_SNAPSHOT_ID,
        connection_id: SAMPLE_CONNECTION_ID,
        snapshot_key: SAMPLE_SNAPSHOT_KEY.to_owned(),
        database_name: Some(SAMPLE_DATABASE_NAME.to_owned()),
        backup_lsn: Some(SAMPLE_BACKUP_LSN.to_owned()),
        content_hash: Some(content_hash),
        discovered_at: now,
        is_sample: true,
    }
}

/// Build the completed synthetic discovery job associated with the sample snapshot.
#[must_use]
pub fn build_sample_discovery_job(now: Timestamp, actor_id: Option<Uuid>) -> DiscoveryJob {
    DiscoveryJob {
        id: SAMPLE_DISCOVERY_JOB_ID,
        connection_id: SAMPLE_CONNECTION_ID,
        status: DiscoveryJobStatus::Completed,
        requested_by: actor_id,
        lease_owner: Some("sample-seeder".to_owned()),
        lease_expires_at: None,
        snapshot_id: Some(SAMPLE_SNAPSHOT_ID),
        tables_discovered: SAMPLE_TABLES_COUNT,
        suggestions_registered: SAMPLE_SUGGESTIONS_COUNT,
        error_detail: None,
        trigger_source: crate::models::DiscoveryJobTrigger::Manual,
        created_at: now,
        started_at: Some(now),
        finished_at: Some(now),
        worker_zone: None,
    }
}

#[expect(clippy::too_many_arguments)]
fn col(
    index: u32,
    ordinal: u32,
    name: &str,
    native_type: &str,
    logical_type: &str,
    nullable: bool,
    is_primary_key: bool,
    description: &str,
) -> CatalogColumnDto {
    CatalogColumnDto {
        id: sample_uuid(0x0002, index),
        ordinal,
        name: name.to_owned(),
        native_type: native_type.to_owned(),
        logical_type: logical_type.to_owned(),
        nullable,
        is_primary_key,
        unsupported_reason: None,
        classification_label: None,
        description: Some(description.to_owned()),
    }
}

/// Build the four synthetic clinical catalog tables (`dbo.patients`, `dbo.encounters`,
/// `dbo.lab_results`, and `dbo.claims`).
#[must_use]
pub fn build_sample_catalog_tables() -> Vec<CatalogTableDto> {
    let patients = CatalogTableDto {
        id: sample_uuid(0x0001, 1),
        schema_name: "dbo".to_owned(),
        table_name: "patients".to_owned(),
        primary_key: vec!["patient_id".to_owned()],
        estimated_rows: Some(125_000),
        estimated_bytes: Some(48_200_000),
        description: Some("Synthetic clinical patient master registry".to_owned()),
        columns: vec![
            col(
                1,
                0,
                "patient_id",
                "BIGINT",
                "Int64",
                false,
                true,
                "Surrogate patient primary key",
            ),
            col(
                2,
                1,
                "mrn",
                "VARCHAR(32)",
                "Utf8",
                false,
                false,
                "Synthetic medical record number",
            ),
            col(
                3,
                2,
                "full_name",
                "NVARCHAR(128)",
                "Utf8",
                false,
                false,
                "Synthetic patient full name",
            ),
            col(
                4,
                3,
                "ssn",
                "CHAR(11)",
                "Utf8",
                true,
                false,
                "Synthetic Social Security Number",
            ),
            col(
                5,
                4,
                "date_of_birth",
                "DATE",
                "Date32",
                false,
                false,
                "Synthetic patient date of birth",
            ),
            col(
                6,
                5,
                "email",
                "NVARCHAR(256)",
                "Utf8",
                true,
                false,
                "Synthetic patient contact email",
            ),
            col(
                7,
                6,
                "zip_code",
                "VARCHAR(10)",
                "Utf8",
                true,
                false,
                "Synthetic patient postal ZIP code",
            ),
            col(
                8,
                7,
                "created_at",
                "DATETIME2",
                "TimestampMicrosecond",
                false,
                false,
                "Record creation timestamp (UTC)",
            ),
        ],
        foreign_keys: Vec::new(),
    };

    let encounters = CatalogTableDto {
        id: sample_uuid(0x0001, 2),
        schema_name: "dbo".to_owned(),
        table_name: "encounters".to_owned(),
        primary_key: vec!["encounter_id".to_owned()],
        estimated_rows: Some(340_000),
        estimated_bytes: Some(192_000_000),
        description: Some("Synthetic inpatient and outpatient clinical encounters".to_owned()),
        columns: vec![
            col(
                9,
                0,
                "encounter_id",
                "BIGINT",
                "Int64",
                false,
                true,
                "Surrogate encounter primary key",
            ),
            col(
                10,
                1,
                "patient_id",
                "BIGINT",
                "Int64",
                false,
                false,
                "Foreign key referencing dbo.patients.patient_id",
            ),
            col(
                11,
                2,
                "admit_date",
                "DATE",
                "Date32",
                false,
                false,
                "Encounter admission date",
            ),
            col(
                12,
                3,
                "discharge_date",
                "DATE",
                "Date32",
                true,
                false,
                "Encounter discharge date",
            ),
            col(
                13,
                4,
                "department",
                "VARCHAR(64)",
                "Utf8",
                false,
                false,
                "Clinical service department",
            ),
            col(
                14,
                5,
                "clinical_notes",
                "NVARCHAR(MAX)",
                "Utf8",
                true,
                false,
                "Unstructured synthetic clinical progress notes",
            ),
        ],
        foreign_keys: vec![CatalogFkDto {
            constraint_name: "fk_encounters_patients".to_owned(),
            columns: vec!["patient_id".to_owned()],
            referenced_schema: "dbo".to_owned(),
            referenced_table: "patients".to_owned(),
            referenced_columns: vec!["patient_id".to_owned()],
        }],
    };

    let lab_results = CatalogTableDto {
        id: sample_uuid(0x0001, 3),
        schema_name: "dbo".to_owned(),
        table_name: "lab_results".to_owned(),
        primary_key: vec!["lab_result_id".to_owned()],
        estimated_rows: Some(890_000),
        estimated_bytes: Some(215_000_000),
        description: Some("Synthetic diagnostic laboratory panel results".to_owned()),
        columns: vec![
            col(
                15,
                0,
                "lab_result_id",
                "BIGINT",
                "Int64",
                false,
                true,
                "Surrogate lab result primary key",
            ),
            col(
                16,
                1,
                "encounter_id",
                "BIGINT",
                "Int64",
                false,
                false,
                "Foreign key referencing dbo.encounters.encounter_id",
            ),
            col(
                17,
                2,
                "patient_id",
                "BIGINT",
                "Int64",
                false,
                false,
                "Foreign key referencing dbo.patients.patient_id",
            ),
            col(
                18,
                3,
                "test_code",
                "VARCHAR(32)",
                "Utf8",
                false,
                false,
                "LOINC-style synthetic diagnostic test code",
            ),
            col(
                19,
                4,
                "result_value",
                "FLOAT",
                "Float64",
                true,
                false,
                "Numeric laboratory measurement",
            ),
            col(
                20,
                5,
                "units",
                "VARCHAR(24)",
                "Utf8",
                true,
                false,
                "Measurement unit string",
            ),
            col(
                21,
                6,
                "collected_at",
                "DATETIME2",
                "TimestampMicrosecond",
                false,
                false,
                "Specimen collection timestamp (UTC)",
            ),
        ],
        foreign_keys: vec![
            CatalogFkDto {
                constraint_name: "fk_lab_results_encounters".to_owned(),
                columns: vec!["encounter_id".to_owned()],
                referenced_schema: "dbo".to_owned(),
                referenced_table: "encounters".to_owned(),
                referenced_columns: vec!["encounter_id".to_owned()],
            },
            CatalogFkDto {
                constraint_name: "fk_lab_results_patients".to_owned(),
                columns: vec!["patient_id".to_owned()],
                referenced_schema: "dbo".to_owned(),
                referenced_table: "patients".to_owned(),
                referenced_columns: vec!["patient_id".to_owned()],
            },
        ],
    };

    let claims = CatalogTableDto {
        id: sample_uuid(0x0001, 4),
        schema_name: "dbo".to_owned(),
        table_name: "claims".to_owned(),
        primary_key: vec!["claim_id".to_owned()],
        estimated_rows: Some(410_000),
        estimated_bytes: Some(118_000_000),
        description: Some("Synthetic healthcare billing claims ledger".to_owned()),
        columns: vec![
            col(
                22,
                0,
                "claim_id",
                "BIGINT",
                "Int64",
                false,
                true,
                "Surrogate claim primary key",
            ),
            col(
                23,
                1,
                "encounter_id",
                "BIGINT",
                "Int64",
                false,
                false,
                "Foreign key referencing dbo.encounters.encounter_id",
            ),
            col(
                24,
                2,
                "patient_id",
                "BIGINT",
                "Int64",
                false,
                false,
                "Foreign key referencing dbo.patients.patient_id",
            ),
            col(
                25,
                3,
                "payer_code",
                "VARCHAR(32)",
                "Utf8",
                false,
                false,
                "Synthetic payer plan identifier",
            ),
            col(
                26,
                4,
                "billed_amount_cents",
                "BIGINT",
                "Int64",
                false,
                false,
                "Total billed amount in minor currency units",
            ),
            col(
                27,
                5,
                "claim_status",
                "VARCHAR(24)",
                "Utf8",
                false,
                false,
                "Claim adjudication status",
            ),
            col(
                28,
                6,
                "submitted_at",
                "DATETIME2",
                "TimestampMicrosecond",
                false,
                false,
                "Claim submission timestamp (UTC)",
            ),
        ],
        foreign_keys: vec![
            CatalogFkDto {
                constraint_name: "fk_claims_encounters".to_owned(),
                columns: vec!["encounter_id".to_owned()],
                referenced_schema: "dbo".to_owned(),
                referenced_table: "encounters".to_owned(),
                referenced_columns: vec!["encounter_id".to_owned()],
            },
            CatalogFkDto {
                constraint_name: "fk_claims_patients".to_owned(),
                columns: vec!["patient_id".to_owned()],
                referenced_schema: "dbo".to_owned(),
                referenced_table: "patients".to_owned(),
                referenced_columns: vec!["patient_id".to_owned()],
            },
        ],
    };

    vec![patients, encounters, lab_results, claims]
}

struct SampleSuggestionSpec<'a> {
    index: u32,
    table_ref: &'a str,
    column_name: &'a str,
    logical_type: LogicalType,
    label: ClassificationLabel,
    detector: &'a str,
    score: f64,
    match_rate: f64,
}

/// Build the five synthetic classification suggestions paired with their synthetic unmasked
/// samples. All preview strings are generated deterministically via
/// [`synthesize_preview_samples`] and masked with [`SampleMasker`].
#[must_use]
pub fn build_sample_suggestions(
    tables: &[CatalogTableDto],
) -> Vec<(ClassificationSuggestion, Sensitive<Zeroizing<Vec<String>>>)> {
    let specs = [
        SampleSuggestionSpec {
            index: 1,
            table_ref: "dbo.patients",
            column_name: "ssn",
            logical_type: LogicalType::Utf8,
            label: ClassificationLabel::PhiDirect,
            detector: "hipaa18.ssn",
            score: 0.99,
            match_rate: 0.98,
        },
        SampleSuggestionSpec {
            index: 2,
            table_ref: "dbo.patients",
            column_name: "email",
            logical_type: LogicalType::Utf8,
            label: ClassificationLabel::Pii,
            detector: "hipaa18.email",
            score: 0.96,
            match_rate: 0.95,
        },
        SampleSuggestionSpec {
            index: 3,
            table_ref: "dbo.patients",
            column_name: "date_of_birth",
            logical_type: LogicalType::Date32,
            label: ClassificationLabel::PhiQuasi,
            detector: "hipaa18.dob",
            score: 0.94,
            match_rate: 1.0,
        },
        SampleSuggestionSpec {
            index: 4,
            table_ref: "dbo.patients",
            column_name: "zip_code",
            logical_type: LogicalType::Utf8,
            label: ClassificationLabel::PhiQuasi,
            detector: "hipaa18.zip",
            score: 0.91,
            match_rate: 0.97,
        },
        SampleSuggestionSpec {
            index: 5,
            table_ref: "dbo.encounters",
            column_name: "clinical_notes",
            logical_type: LogicalType::Utf8,
            label: ClassificationLabel::FreeTextPossiblePhi,
            detector: "hipaa18.free_text",
            score: 0.87,
            match_rate: 0.42,
        },
    ];

    let masker = SampleMasker::new();
    let mut results = Vec::with_capacity(specs.len());

    for spec in specs {
        let Some(column_id) = tables.iter().find_map(|tbl| {
            if format!("{}.{}", tbl.schema_name, tbl.table_name) == spec.table_ref {
                tbl.columns
                    .iter()
                    .find(|c| c.name == spec.column_name)
                    .map(|c| c.id)
            } else {
                None
            }
        }) else {
            continue;
        };

        let raw_samples =
            synthesize_preview_samples(spec.column_name, &spec.logical_type, Some(spec.label));
        let masked_samples: Vec<String> = raw_samples
            .iter()
            .map(|raw| masker.mask_value(&Sensitive::new(raw.as_str()), spec.label))
            .collect();

        let mut hasher = Sha256::new();
        hasher.update(SAMPLE_SNAPSHOT_ID.as_bytes());
        hasher.update(spec.table_ref.as_bytes());
        hasher.update(spec.column_name.as_bytes());
        hasher.update(spec.detector.as_bytes());
        let evidence_hash = hex::encode(hasher.finalize());

        let suggestion = ClassificationSuggestion {
            id: sample_uuid(0x0003, spec.index),
            snapshot_id: SAMPLE_SNAPSHOT_ID,
            column_id,
            table_ref: spec.table_ref.to_owned(),
            column_name: spec.column_name.to_owned(),
            suggested_label: spec.label,
            recommended_action: recommended_v1_action(spec.label).to_owned(),
            detector: spec.detector.to_owned(),
            score: spec.score,
            match_rate: Some(spec.match_rate),
            evidence_hash,
            masked_samples,
            status: SuggestionStatus::Pending,
            approved_classification: None,
        };

        results.push((suggestion, Sensitive::new(Zeroizing::new(raw_samples))));
    }

    results
}

/// Row-aligned synthetic sample table payload: `(table_ref, columns, masked_rows, unmasked_rows)`.
pub type SampleTableRowsEntry = (
    String,
    Vec<String>,
    Vec<Vec<Option<String>>>,
    Sensitive<Zeroizing<Vec<Vec<Option<String>>>>>,
);

/// Build up to [`crate::models::MAX_PREVIEW_ROWS`] (25) deterministic, row-aligned synthetic
/// sample tuples (both masked and unmasked) for each seeded sample catalog table.
#[must_use]
pub fn build_sample_table_rows(tables: &[CatalogTableDto]) -> Vec<SampleTableRowsEntry> {
    use crate::models::MAX_PREVIEW_ROWS;

    let masker = SampleMasker::new();
    let mut entries = Vec::with_capacity(tables.len());

    let first_names = [
        "Elena", "Marcus", "Priya", "David", "Sofia", "Liam", "Hannah", "Omar", "Chloe", "Mateo",
        "Nadia", "Ethan", "Zara", "Lucas", "Maya", "Noah", "Amara", "Leo", "Tessa", "Caleb",
        "Avery", "Julian", "Mei", "Sam", "Iris",
    ];
    let last_names = [
        "Vargas", "Chen", "Nair", "Kowalski", "Alvarez", "OConnor", "Brooks", "Hassan", "Patel",
        "Morales", "Kim", "Rivera", "Singh", "Foster", "Bennett", "Cruz", "Diaz", "Price", "Reed",
        "Ward", "Bell", "Gomez", "Ross", "Wood", "Cole",
    ];
    let zips = [
        "94107", "90210", "10016", "60611", "98101", "02115", "78701", "30308", "80202", "85004",
    ];

    for table in tables {
        let table_ref = format!("{}.{}", table.schema_name, table.table_name);
        let col_names: Vec<String> = table.columns.iter().map(|c| c.name.clone()).collect();
        let mut unmasked_rows: Vec<Vec<Option<String>>> = Vec::with_capacity(MAX_PREVIEW_ROWS);
        let mut masked_rows: Vec<Vec<Option<String>>> = Vec::with_capacity(MAX_PREVIEW_ROWS);

        for row_idx in 0..MAX_PREVIEW_ROWS {
            let mut raw_row = Vec::with_capacity(table.columns.len());
            let mut mask_row = Vec::with_capacity(table.columns.len());
            let fname = first_names[row_idx % first_names.len()];
            let lname = last_names[row_idx % last_names.len()];

            for col in &table.columns {
                let lower = col.name.to_ascii_lowercase();
                let (raw_val, mask_label): (Option<String>, Option<ClassificationLabel>) =
                    match lower.as_str() {
                        "patient_id" => (Some((10_421 + row_idx).to_string()), None),
                        "encounter_id" => (Some((50_100 + row_idx).to_string()), None),
                        "lab_result_id" => (Some((80_200 + row_idx).to_string()), None),
                        "claim_id" => (Some((90_300 + row_idx).to_string()), None),
                        "mrn" => (
                            Some(format!(
                                "MRN-{:04}-{:04}",
                                4100 + row_idx * 17,
                                1000 + row_idx * 37
                            )),
                            Some(ClassificationLabel::PhiDirect),
                        ),
                        "full_name" => (
                            Some(format!("{fname} {lname}")),
                            Some(ClassificationLabel::PhiDirect),
                        ),
                        "first_name" => {
                            (Some(fname.to_owned()), Some(ClassificationLabel::PhiDirect))
                        }
                        "last_name" => {
                            (Some(lname.to_owned()), Some(ClassificationLabel::PhiDirect))
                        }
                        "ssn" => (
                            Some(format!(
                                "{:03}-{:02}-{:04}",
                                100 + (row_idx * 13) % 800,
                                10 + (row_idx * 7) % 89,
                                1000 + (row_idx * 173) % 8999
                            )),
                            Some(ClassificationLabel::PhiDirect),
                        ),
                        "date_of_birth" | "dob" => {
                            let year = 1955 + (row_idx * 3) % 45;
                            let month = 1 + (row_idx * 5) % 12;
                            let day = 1 + (row_idx * 7) % 28;
                            (
                                Some(format!("{year:04}-{month:02}-{day:02}")),
                                Some(ClassificationLabel::PhiQuasi),
                            )
                        }
                        "email" => (
                            Some(format!(
                                "{}.{}@example.org",
                                fname.to_ascii_lowercase(),
                                lname.to_ascii_lowercase()
                            )),
                            Some(ClassificationLabel::Pii),
                        ),
                        "zip_code" => (
                            Some(zips[row_idx % zips.len()].to_owned()),
                            Some(ClassificationLabel::PhiQuasi),
                        ),
                        "clinical_notes" => (
                            Some(format!(
                                "Follow-up visit #{} for patient {} {}",
                                row_idx + 1,
                                fname,
                                lname
                            )),
                            Some(ClassificationLabel::FreeTextPossiblePhi),
                        ),
                        _ if col.logical_type == "TimestampMicrosecond" => {
                            let day = 1 + (row_idx % 28);
                            (
                                Some(format!("2026-01-{day:02}T09:{:02}:00Z", row_idx % 60)),
                                None,
                            )
                        }
                        _ if col.logical_type == "Date32" => {
                            let day = 1 + (row_idx % 28);
                            (Some(format!("2026-01-{day:02}")), None)
                        }
                        _ if col.logical_type == "Int64" || col.logical_type == "Int32" => {
                            (Some((1000 + row_idx * 10).to_string()), None)
                        }
                        _ if col.logical_type == "Float64" || col.logical_type == "Float32" => (
                            Some(format!("{:.2}", 120.5 + (row_idx as f64) * 14.25)),
                            None,
                        ),
                        _ => (Some(format!("{}_{}", col.name, row_idx + 1)), None),
                    };

                let masked_val = match (&raw_val, mask_label) {
                    (Some(v), Some(label)) => {
                        Some(masker.mask_value(&Sensitive::new(v.as_str()), label))
                    }
                    (Some(v), None) => Some(v.clone()),
                    (None, _) => None,
                };
                raw_row.push(raw_val);
                mask_row.push(masked_val);
            }
            unmasked_rows.push(raw_row);
            masked_rows.push(mask_row);
        }

        entries.push((
            table_ref,
            col_names,
            masked_rows,
            Sensitive::new(Zeroizing::new(unmasked_rows)),
        ));
    }

    entries
}
