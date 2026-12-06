//! CLI `--json` output contract tests for goal G9 (`unbak catalog`, `plan`, `run`, `verify`,
//! `openapi`, `lake views`).

#![allow(clippy::expect_used, clippy::unwrap_used)]

use clap::Parser;
use serde_json::{Value, json};
use unbak_cli::{Cli, execute};
use unbak_server::audit::{AuditEvent, GENESIS_PREV_HASH, build_entry};
use uuid::Uuid;

async fn run_json(args: &[&str]) -> Value {
    let mut argv = vec!["unbak", "--json"];
    argv.extend_from_slice(args);
    let cli = Cli::parse_from(argv);
    let out = execute(cli).await.expect("cli command should succeed");
    serde_json::to_value(&out).expect("serialize CliOutput")
}

#[tokio::test]
async fn catalog_plan_run_openapi_and_lake_views_json_contracts() {
    // 1. unbak --json catalog
    let cat = run_json(&["catalog", "--source", "mssql-bak", "--database", "SynthDb"]).await;
    assert_eq!(cat["schema_version"], "1");
    assert_eq!(cat["command"], "catalog");
    assert_eq!(cat["data"]["source_kind"], "mssql-bak");
    assert_eq!(cat["data"]["tables"][0]["name"], "patients");

    // 2. unbak --json plan (deterministic across invocations)
    let plan_a = run_json(&[
        "plan",
        "--source",
        "mssql-bak",
        "--table",
        "dbo.patients",
        "--columns",
        "patient_id,status",
        "--partitions",
        "4",
    ])
    .await;
    let plan_b = run_json(&[
        "plan",
        "--source",
        "mssql-bak",
        "--table",
        "dbo.patients",
        "--columns",
        "patient_id,status",
        "--partitions",
        "4",
    ])
    .await;
    assert_eq!(
        plan_a, plan_b,
        "plan JSON output must be 100% deterministic"
    );
    assert_eq!(plan_a["command"], "plan");
    assert_eq!(plan_a["data"]["partition_count"], 4);

    // 3. unbak --json run (1 worker vs 4 workers produce identical partition IDs & row counts)
    let run_1 = run_json(&[
        "run",
        "--table",
        "dbo.patients",
        "--columns",
        "patient_id,status",
        "--workers",
        "1",
        "--partitions",
        "4",
    ])
    .await;
    let run_4 = run_json(&[
        "run",
        "--table",
        "dbo.patients",
        "--columns",
        "patient_id,status",
        "--workers",
        "4",
        "--partitions",
        "4",
    ])
    .await;
    assert_eq!(run_1["data"]["status"], "committed");
    assert_eq!(run_1["data"]["rows_written"], 200);
    assert_eq!(run_1["data"]["rows_written"], run_4["data"]["rows_written"]);
    assert_eq!(
        run_1["data"]["partition_ids"],
        run_4["data"]["partition_ids"]
    );

    // 4. unbak --json openapi
    let oapi = run_json(&["openapi"]).await;
    assert_eq!(oapi["command"], "openapi");
    assert_eq!(oapi["data"]["openapi"], "3.1.0");
    assert!(oapi["data"]["paths"]["/api/worker/lease"].is_object());

    // 5. unbak --json lake views
    let views = run_json(&[
        "lake",
        "views",
        "--sink",
        "lake-dev",
        "--warehouse-url",
        "s3://synthetic-lake/warehouse",
        "--tables",
        "dbo.patients,dbo.claims",
    ])
    .await;
    assert_eq!(views["command"], "lake.views");
    assert_eq!(views["data"]["views"].as_array().expect("views").len(), 2);
    let sql = views["data"]["sql"].as_str().expect("sql");
    assert!(sql.contains("CREATE OR REPLACE VIEW \"dbo_patients\" AS"));
    assert!(sql.contains("CREATE OR REPLACE VIEW \"dbo_claims\" AS"));
    assert!(sql.contains(
        "iceberg_scan('s3://synthetic-lake/warehouse/dbo_patients/metadata/v1.metadata.json')"
    ));

    // Rejects SQL injection in table identifier or warehouse URL.
    let sqli_table = Cli::parse_from([
        "unbak",
        "--json",
        "lake",
        "views",
        "--tables",
        "dbo.patients; DROP TABLE x",
    ]);
    assert!(execute(sqli_table).await.is_err());

    let sqli_url = Cli::parse_from([
        "unbak",
        "--json",
        "lake",
        "views",
        "--warehouse-url",
        "s3://bucket/wh; DROP TABLE x",
    ]);
    assert!(execute(sqli_url).await.is_err());
}

#[tokio::test]
async fn verify_validates_audit_chain_and_rejects_bad_lower_env_policy() {
    let tmp = std::env::temp_dir().join(format!("unbak-cli-verify-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&tmp).expect("mkdir");

    // Write valid hash-chained audit file.
    let e1 = build_entry(
        1,
        GENESIS_PREV_HASH,
        AuditEvent {
            actor_id: Some(Uuid::new_v4()),
            actor_role: "admin".to_owned(),
            action: "key.create".to_owned(),
            resource_kind: "secret".to_owned(),
            resource_id: "k1".to_owned(),
            metadata: json!({"version": 1}),
        },
    )
    .expect("e1");
    let e2 = build_entry(
        2,
        &e1.entry_hash,
        AuditEvent {
            actor_id: Some(Uuid::new_v4()),
            actor_role: "approver".to_owned(),
            action: "policy.version.approve".to_owned(),
            resource_kind: "policy_version".to_owned(),
            resource_id: "pv1".to_owned(),
            metadata: json!({"version": 1}),
        },
    )
    .expect("e2");
    let audit_path = tmp.join("audit.json");
    std::fs::write(
        &audit_path,
        serde_json::to_string(&vec![e1, e2]).expect("json"),
    )
    .expect("write audit");

    // Write valid lower-env policy file.
    let valid_policy_path = tmp.join("policy_valid.json");
    std::fs::write(
        &valid_policy_path,
        json!({
            "tables": [{
                "schema_name": "dbo",
                "table_name": "patients",
                "columns": [
                    { "column": "ssn", "classification": "phi.direct", "action": "tokenize" },
                    { "column": "status", "classification": "public", "action": "keep" }
                ]
            }]
        })
        .to_string(),
    )
    .expect("write valid policy");

    let ok = run_json(&[
        "verify",
        "--audit-file",
        audit_path.to_str().expect("str"),
        "--policy-file",
        valid_policy_path.to_str().expect("str"),
        "--environment",
        "lower-env",
    ])
    .await;
    assert_eq!(ok["data"]["verified"], true);
    assert_eq!(ok["data"]["checks"]["audit_chain"]["valid"], true);
    assert_eq!(ok["data"]["checks"]["policy"]["valid"], true);

    // Invalid lower-env policy keeping phi.direct MUST fail!
    let bad_policy_path = tmp.join("policy_bad.json");
    std::fs::write(
        &bad_policy_path,
        json!({
            "tables": [{
                "schema_name": "dbo",
                "table_name": "patients",
                "columns": [
                    { "column": "ssn", "classification": "phi.direct", "action": "keep" }
                ]
            }]
        })
        .to_string(),
    )
    .expect("write bad policy");

    let cli = Cli::parse_from([
        "unbak",
        "--json",
        "verify",
        "--policy-file",
        bad_policy_path.to_str().expect("str"),
        "--environment",
        "lower-env",
    ]);
    assert!(
        execute(cli).await.is_err(),
        "lower-env policy keeping phi.direct must fail verify"
    );

    let _ = std::fs::remove_dir_all(&tmp);
}
