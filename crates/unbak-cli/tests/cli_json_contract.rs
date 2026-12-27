//! CLI `--json` output contract tests for goal G9 (`unbak catalog`, `plan`, `run`, `verify`,
//! `openapi`, `lake views`).

#![expect(clippy::expect_used)]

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
    // 1. unbak --json catalog --demo
    let cat = run_json(&[
        "catalog",
        "--demo",
        "--source",
        "mssql-bak",
        "--database",
        "SynthDb",
    ])
    .await;
    assert_eq!(cat["schema_version"], "1");
    assert_eq!(cat["command"], "catalog");
    assert_eq!(cat["data"]["mode"], "synthetic");
    assert_eq!(cat["data"]["synthetic"], true);
    assert_eq!(cat["data"]["source_kind"], "mssql-bak");
    assert_eq!(cat["data"]["tables"][0]["name"], "patients");

    // 2. unbak --json plan --demo (deterministic across invocations)
    let plan_a = run_json(&[
        "plan",
        "--demo",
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
        "--demo",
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
    assert_eq!(plan_a["schema_version"], "1");
    assert_eq!(plan_a["command"], "plan");
    assert_eq!(plan_a["data"]["mode"], "synthetic");
    assert_eq!(plan_a["data"]["synthetic"], true);
    assert_eq!(plan_a["data"]["partition_count"], 4);
    let warnings = plan_a["data"]["warnings"]
        .as_array()
        .expect("plan warnings array");
    assert!(
        warnings.iter().any(|w| {
            w.as_str()
                .is_some_and(|s| s.contains("synthetic") && s.contains("--demo"))
        }),
        "plan warnings must disclose --demo synthetic mode: {warnings:?}"
    );

    // 3. unbak --json run --demo (1 worker vs 4 workers produce identical partition IDs & row counts)
    let run_1 = run_json(&[
        "run",
        "--demo",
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
        "--demo",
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
    assert_eq!(run_1["schema_version"], "1");
    assert_eq!(run_1["data"]["mode"], "synthetic");
    assert_eq!(run_1["data"]["synthetic"], true);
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
            ..Default::default()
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
            ..Default::default()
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

    // 1. Verify with AuditListResponse wrapper object (`{"entries": [...]}`) and prod-analytics env.
    let wrapped_audit_path = tmp.join("audit_wrapped.json");
    let raw_entries: Value =
        serde_json::from_str(&std::fs::read_to_string(&audit_path).expect("read")).expect("json");
    std::fs::write(
        &wrapped_audit_path,
        json!({ "chain_valid": true, "entries": raw_entries }).to_string(),
    )
    .expect("write wrapped audit");

    let prod_ok = run_json(&[
        "verify",
        "--audit-file",
        wrapped_audit_path.to_str().expect("str"),
        "--policy-file",
        bad_policy_path.to_str().expect("str"),
        "--environment",
        "prod-analytics",
    ])
    .await;
    assert_eq!(prod_ok["data"]["verified"], true);
    assert_eq!(prod_ok["data"]["checks"]["audit_chain"]["entry_count"], 2);
    assert_eq!(
        prod_ok["data"]["checks"]["policy"]["environment"],
        "prod-analytics"
    );

    // 2. Verify error paths: neither flag, bad audit JSON shape, missing files, unsupported env.
    assert!(execute(Cli::parse_from(["unbak", "verify"])).await.is_err());
    let bad_audit_shape = tmp.join("audit_bad.json");
    std::fs::write(&bad_audit_shape, r#"{"unexpected": 1}"#).expect("write");
    assert!(
        execute(Cli::parse_from([
            "unbak",
            "verify",
            "--audit-file",
            bad_audit_shape.to_str().expect("str"),
        ]))
        .await
        .is_err()
    );
    assert!(
        execute(Cli::parse_from([
            "unbak",
            "verify",
            "--audit-file",
            tmp.join("does_not_exist.json").to_str().expect("str"),
        ]))
        .await
        .is_err()
    );
    assert!(
        execute(Cli::parse_from([
            "unbak",
            "verify",
            "--policy-file",
            tmp.join("does_not_exist_policy.json")
                .to_str()
                .expect("str"),
        ]))
        .await
        .is_err()
    );
    assert!(
        execute(Cli::parse_from([
            "unbak",
            "verify",
            "--policy-file",
            valid_policy_path.to_str().expect("str"),
            "--environment",
            "staging",
        ]))
        .await
        .is_err()
    );

    let _ = std::fs::remove_dir_all(&tmp);
}

#[tokio::test]
async fn openapi_output_file_error_arguments_and_binary_invocation() {
    let tmp = std::env::temp_dir().join(format!("unbak-cli-out-{}", Uuid::new_v4()));
    let nested_out = tmp.join("nested").join("openapi.json");

    // OpenAPI export to file creates parent directories and writes valid JSON.
    let out = run_json(&["openapi", "--output", nested_out.to_str().expect("str")]).await;
    assert_eq!(out["command"], "openapi");
    assert_eq!(out["data"]["openapi"], "3.1.0");
    assert!(nested_out.is_file());
    let written = std::fs::read_to_string(&nested_out).expect("read openapi");
    assert!(written.contains("\"3.1.0\""));

    // Invalid plan & run argument paths (with --demo enabled).
    assert!(
        execute(Cli::parse_from([
            "unbak",
            "plan",
            "--demo",
            "--partitions",
            "0"
        ]))
        .await
        .is_err()
    );
    assert!(
        execute(Cli::parse_from([
            "unbak",
            "run",
            "--demo",
            "--workers",
            "0"
        ]))
        .await
        .is_err()
    );
    assert!(
        execute(Cli::parse_from([
            "unbak",
            "run",
            "--demo",
            "--partitions",
            "0"
        ]))
        .await
        .is_err()
    );

    // Bare table name in plan & lake views defaults schema to `dbo`.
    let bare_plan = run_json(&["plan", "--demo", "--table", "patients", "--partitions", "2"]).await;
    assert_eq!(bare_plan["data"]["table"], "dbo.patients");

    // Exercise real `unbak` binary in both human and `--json` modes.
    let bin = env!("CARGO_BIN_EXE_unbak");
    let json_run = std::process::Command::new(bin)
        .args(["--json", "catalog", "--demo", "--database", "BinSynthDb"])
        .output()
        .expect("run unbak --json catalog --demo");
    assert!(json_run.status.success());
    let parsed: Value = serde_json::from_slice(&json_run.stdout).expect("valid json stdout");
    assert_eq!(parsed["schema_version"], "1");
    assert_eq!(parsed["command"], "catalog");
    assert_eq!(parsed["data"]["mode"], "synthetic");
    assert_eq!(parsed["data"]["synthetic"], true);
    assert_eq!(parsed["data"]["database_name"], "BinSynthDb");

    let human_run = std::process::Command::new(bin)
        .args(["catalog", "--demo", "--database", "BinSynthDb"])
        .output()
        .expect("run unbak catalog --demo");
    assert!(human_run.status.success());
    let stdout = String::from_utf8(human_run.stdout).expect("utf8");
    assert!(stdout.starts_with("[DEMO / SYNTHETIC]"));
    assert!(stdout.contains("no real source files were read"));
    assert!(stdout.contains("Catalog BinSynthDb"));

    let plan_human = std::process::Command::new(bin)
        .args(["plan", "--demo"])
        .output()
        .expect("run unbak plan --demo");
    assert!(plan_human.status.success());
    let plan_stdout = String::from_utf8(plan_human.stdout).expect("utf8");
    assert!(plan_stdout.starts_with("[DEMO / SYNTHETIC]"));
    assert!(plan_stdout.contains("Plan table=dbo.patients"));

    let run_human = std::process::Command::new(bin)
        .args(["run", "--demo", "--workers", "2", "--partitions", "4"])
        .output()
        .expect("run unbak run --demo");
    assert!(run_human.status.success());
    let run_stdout = String::from_utf8(run_human.stdout).expect("utf8");
    assert!(run_stdout.starts_with("[DEMO / SYNTHETIC]"));
    assert!(run_stdout.contains("Committed commit-cli-stage-cli-local-run"));

    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn demo_mode_and_source_kind_fail_closed_in_binary() {
    let bin = env!("CARGO_BIN_EXE_unbak");

    // Missing --demo must exit 1 with remediation text for catalog, plan, and run.
    for cmd in ["catalog", "plan", "run"] {
        let out = std::process::Command::new(bin)
            .args([cmd])
            .output()
            .expect("run unbak without --demo");
        assert_eq!(
            out.status.code(),
            Some(1),
            "`unbak {cmd}` without --demo must exit with code 1"
        );
        let stderr = String::from_utf8(out.stderr).expect("utf8 stderr");
        assert!(
            stderr.contains("--demo"),
            "stderr for `unbak {cmd}` must mention --demo: {stderr}"
        );
        assert!(
            stderr.contains("docs/DEVELOPMENT.md"),
            "stderr for `unbak {cmd}` must mention docs/DEVELOPMENT.md: {stderr}"
        );
    }

    // Invalid --source (such as a file path) must exit 1 even when --demo is passed.
    for cmd in ["catalog", "plan", "run"] {
        let out = std::process::Command::new(bin)
            .args([cmd, "--demo", "--source", "/nonexistent/prod.bak"])
            .output()
            .expect("run unbak with invalid source");
        assert_eq!(
            out.status.code(),
            Some(1),
            "`unbak {cmd} --demo --source /nonexistent/prod.bak` must exit with code 1"
        );
        let stderr = String::from_utf8(out.stderr).expect("utf8 stderr");
        assert!(
            stderr.contains("/nonexistent/prod.bak"),
            "stderr must mention rejected source: {stderr}"
        );
        assert!(
            stderr.contains("mssql-bak") && stderr.contains("postgres"),
            "stderr must list supported connector kinds: {stderr}"
        );
    }

    // Valid `--json run --demo --workers 2 --partitions 4` exits 0 with additive synthetic metadata.
    let run_json_out = std::process::Command::new(bin)
        .args([
            "--json",
            "run",
            "--demo",
            "--workers",
            "2",
            "--partitions",
            "4",
        ])
        .output()
        .expect("run unbak --json run --demo");
    assert!(run_json_out.status.success());
    let parsed: Value = serde_json::from_slice(&run_json_out.stdout).expect("valid json stdout");
    assert_eq!(parsed["schema_version"], "1");
    assert_eq!(parsed["command"], "run");
    assert_eq!(parsed["data"]["mode"], "synthetic");
    assert_eq!(parsed["data"]["synthetic"], true);
    assert_eq!(parsed["data"]["status"], "committed");
    assert_eq!(parsed["data"]["workers"], 2);
    assert_eq!(parsed["data"]["partitions_committed"], 4);
    assert_eq!(parsed["data"]["rows_written"], 200);
}
