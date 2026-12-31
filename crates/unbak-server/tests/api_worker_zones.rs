//! Worker zone tagging and strict pipeline/discovery/probe zone routing integration tests.

#![expect(clippy::expect_used)]

use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use jiff::Timestamp;
use serde_json::{Value, json};
use tower::ServiceExt;
use unbak_server::models::{
    LoginResponse, ProbeJobTargetKind, ProbeJobTargetSpec, Role, WorkerStatus,
    normalize_optional_worker_zone, normalize_worker_zone,
};
use unbak_server::{
    AppState, AuthUser, InMemoryStore, MetadataStore, NewUser, build_router, hash_password_async,
    secret_string,
};
use uuid::Uuid;

async fn send_json(
    app: &Router,
    method: Method,
    uri: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder().method(method).uri(uri);
    if let Some(tok) = token {
        builder = builder.header(header::AUTHORIZATION, format!("Bearer {tok}"));
    }
    let req = match body {
        Some(val) => builder
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(val.to_string()))
            .expect("request"),
        None => builder.body(Body::empty()).expect("request"),
    };

    let resp = app.clone().oneshot(req).await.expect("oneshot");
    let status = resp.status();
    let bytes = axum::body::to_bytes(resp.into_body(), 4 * 1024 * 1024)
        .await
        .expect("read body");
    let json_val = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes)
            .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into_owned()))
    };
    (status, json_val)
}

async fn create_and_login(
    app: &Router,
    store: &InMemoryStore,
    username: &str,
    roles: Vec<Role>,
) -> String {
    let raw_pw = format!("Unbak-Zone-{}-Aa1!", Uuid::new_v4());
    let hash = hash_password_async(secret_string(&raw_pw))
        .await
        .expect("hash password");
    store
        .create_user(NewUser {
            username: username.to_owned(),
            display_name: format!("Synthetic {username}"),
            password_hash: hash,
            roles,
        })
        .await
        .expect("create user");

    let (status, body) = send_json(
        app,
        Method::POST,
        "/api/auth/login",
        None,
        Some(json!({ "username": username, "password": raw_pw })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let login: LoginResponse = serde_json::from_value(body).expect("login response");
    login.access_token
}

#[test]
fn worker_zone_normalization_enforces_dns_label_rules() {
    assert_eq!(
        normalize_worker_zone("  US-East-VPC-1 ").expect("valid zone"),
        Some("us-east-vpc-1".to_owned())
    );
    assert_eq!(
        normalize_worker_zone("a").expect("single char"),
        Some("a".to_owned())
    );
    assert_eq!(
        normalize_optional_worker_zone(Some("   ")).expect("blank clears"),
        None
    );
    assert_eq!(normalize_optional_worker_zone(None).expect("none"), None);
    assert_eq!(normalize_worker_zone("").expect("empty clears"), None);
    assert!(normalize_worker_zone("-leading").is_err());
    assert!(normalize_worker_zone("trailing-").is_err());
    assert!(normalize_worker_zone("bad_underscore").is_err());
    assert!(normalize_worker_zone("has space").is_err());
    assert!(normalize_worker_zone(&"a".repeat(64)).is_err());
    assert_eq!(
        normalize_worker_zone(&"a".repeat(63)).expect("63 chars"),
        Some("a".repeat(63))
    );
}

#[tokio::test]
async fn worker_heartbeats_record_zones_and_strict_zone_routing_isolates_all_queues() {
    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(Arc::clone(&store) as Arc<dyn MetadataStore>));

    let admin_tok = create_and_login(&app, &store, "admin.zone", vec![Role::Admin]).await;
    let approver_tok = create_and_login(&app, &store, "approver.zone", vec![Role::Approver]).await;

    // 1. Workers polling /api/worker/work/lease register their zone in GET /api/system/workers.
    let (st, body) = send_json(
        &app,
        Method::POST,
        "/api/worker/work/lease",
        Some(&admin_tok),
        Some(json!({ "worker_id": "worker-us-1", "zone": "US-East-VPC" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(body["kind"], "none");

    let (st, body) = send_json(
        &app,
        Method::POST,
        "/api/worker/work/lease",
        Some(&admin_tok),
        Some(json!({ "worker_id": "worker-default-1" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(body["kind"], "none");

    // Invalid zone is rejected with 422 Unprocessable Entity.
    let (st, _) = send_json(
        &app,
        Method::POST,
        "/api/worker/work/lease",
        Some(&admin_tok),
        Some(json!({ "worker_id": "worker-bad", "zone": "bad_zone!" })),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);

    let (st, workers_val) = send_json(
        &app,
        Method::GET,
        "/api/system/workers",
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let workers: Vec<WorkerStatus> = serde_json::from_value(workers_val).expect("workers");
    let us_worker = workers
        .iter()
        .find(|w| w.worker_id == "worker-us-1")
        .expect("worker-us-1");
    assert_eq!(us_worker.zone.as_deref(), Some("us-east-vpc"));
    let default_worker = workers
        .iter()
        .find(|w| w.worker_id == "worker-default-1")
        .expect("worker-default-1");
    assert_eq!(default_worker.zone, None);

    // 2. Create zoned and unzoned connections & sinks and verify persistence + updates.
    let (st, zoned_conn) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&admin_tok),
        Some(json!({
            "name": "us-east-source",
            "kind": "mssql-bak",
            "config": { "bucket": "s3://synthetic-us-east" },
            "worker_zone": "US-East-VPC"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "zoned_conn: {zoned_conn}");
    assert_eq!(zoned_conn["worker_zone"], "us-east-vpc");
    let zoned_conn_id = Uuid::parse_str(zoned_conn["id"].as_str().expect("id")).expect("uuid");

    let (st, unzoned_conn) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&admin_tok),
        Some(json!({
            "name": "default-source",
            "kind": "mssql-bak",
            "config": { "bucket": "s3://synthetic-default" }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "unzoned_conn: {unzoned_conn}");
    assert!(unzoned_conn["worker_zone"].is_null());
    let unzoned_conn_id = Uuid::parse_str(unzoned_conn["id"].as_str().expect("id")).expect("uuid");

    let (st, zoned_sink) = send_json(
        &app,
        Method::POST,
        "/api/sinks",
        Some(&admin_tok),
        Some(json!({
            "name": "eu-sink",
            "kind": "clickhouse",
            "config": { "endpoint": "http://clickhouse.eu.example:8123", "database": "eu_db" },
            "worker_zone": "eu-central"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    assert_eq!(zoned_sink["worker_zone"], "eu-central");
    let zoned_sink_id = Uuid::parse_str(zoned_sink["id"].as_str().expect("id")).expect("uuid");

    // 3. Discovery jobs inherit connection worker_zone and enforce strict zone isolation.
    let (st, disc_zoned) = send_json(
        &app,
        Method::POST,
        &format!("/api/connections/{zoned_conn_id}/discover"),
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::ACCEPTED);
    assert_eq!(disc_zoned["worker_zone"], "us-east-vpc");
    let disc_zoned_id = disc_zoned["id"].as_str().expect("disc id").to_owned();

    // Unzoned worker MUST NOT lease us-east-vpc discovery job.
    let (st, lease_default) = send_json(
        &app,
        Method::POST,
        "/api/worker/discovery/lease",
        Some(&admin_tok),
        Some(json!({ "worker_id": "worker-default-1" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(lease_default["lease"].is_null());

    // eu-central worker MUST NOT lease us-east-vpc discovery job.
    let (st, lease_eu) = send_json(
        &app,
        Method::POST,
        "/api/worker/discovery/lease",
        Some(&admin_tok),
        Some(json!({ "worker_id": "worker-eu-1", "zone": "eu-central" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(lease_eu["lease"].is_null());

    // us-east-vpc worker DOES lease the us-east-vpc discovery job.
    let (st, lease_us) = send_json(
        &app,
        Method::POST,
        "/api/worker/discovery/lease",
        Some(&admin_tok),
        Some(json!({ "worker_id": "worker-us-1", "zone": "us-east-vpc" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(lease_us["lease"]["job"]["id"], disc_zoned_id);
    assert_eq!(lease_us["lease"]["job"]["worker_zone"], "us-east-vpc");

    // 4. Enqueue an unzoned discovery job: zoned worker MUST NOT lease it, unzoned worker DOES.
    let (st, disc_default) = send_json(
        &app,
        Method::POST,
        &format!("/api/connections/{unzoned_conn_id}/discover"),
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::ACCEPTED);
    assert!(disc_default["worker_zone"].is_null());
    let disc_default_id = disc_default["id"].as_str().expect("disc id").to_owned();

    let (st, lease_us_none) = send_json(
        &app,
        Method::POST,
        "/api/worker/discovery/lease",
        Some(&admin_tok),
        Some(json!({ "worker_id": "worker-us-1", "zone": "us-east-vpc" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(lease_us_none["lease"].is_null());

    let (st, lease_default_hit) = send_json(
        &app,
        Method::POST,
        "/api/worker/discovery/lease",
        Some(&admin_tok),
        Some(json!({ "worker_id": "worker-default-1" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(lease_default_hit["lease"]["job"]["id"], disc_default_id);

    // 5. Probe jobs respect strict zone routing (including draft/direct probe job specs).
    let admin_profile = store
        .list_users()
        .await
        .expect("list users")
        .into_iter()
        .find(|u| u.username == "admin.zone")
        .expect("admin user");
    let actor = AuthUser::interactive(admin_profile);
    let probe_job = store
        .enqueue_probe_job(
            &actor,
            ProbeJobTargetSpec {
                target_kind: ProbeJobTargetKind::Sink,
                target_id: Some(zoned_sink_id),
                connector_kind: "clickhouse".to_owned(),
                config: json!({ "endpoint": "http://clickhouse.eu.example:8123", "database": "eu_db" }),
                object_store_url: None,
                secret_id: None,
                ssh_tunnel_secret_id: None,
                worker_zone: Some("eu-central".to_owned()),
            },
            vec![],
        )
        .await
        .expect("enqueue probe");
    assert_eq!(probe_job.worker_zone.as_deref(), Some("eu-central"));

    // Unzoned and us-east-vpc workers cannot lease eu-central probe job via unified /work/lease.
    let (st, w_default) = send_json(
        &app,
        Method::POST,
        "/api/worker/work/lease",
        Some(&admin_tok),
        Some(json!({ "worker_id": "worker-default-1" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(w_default["kind"], "none");

    let (st, w_us) = send_json(
        &app,
        Method::POST,
        "/api/worker/work/lease",
        Some(&admin_tok),
        Some(json!({ "worker_id": "worker-us-1", "zone": "us-east-vpc" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(w_us["kind"], "none");

    // eu-central worker leases the probe job.
    let (st, w_eu) = send_json(
        &app,
        Method::POST,
        "/api/worker/work/lease",
        Some(&admin_tok),
        Some(json!({ "worker_id": "worker-eu-1", "zone": "eu-central" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(w_eu["kind"], "probe");
    assert_eq!(w_eu["lease"]["job"]["id"], probe_job.id.to_string());

    // 6. Pipeline worker_zone routes run partitions strictly to matching workers.
    let table: unbak_server::models::CatalogTableDto = serde_json::from_value(json!({
        "id": Uuid::new_v4(),
        "schema_name": "dbo",
        "table_name": "patients",
        "approx_rows": 100,
        "primary_key": ["id"],
        "foreign_keys": [],
        "columns": [{
            "id": Uuid::new_v4(),
            "ordinal": 1,
            "name": "id",
            "native_type": "int",
            "logical_type": "int64",
            "nullable": false,
            "is_primary_key": true
        }]
    }))
    .expect("catalog table dto");
    let snap = store
        .register_snapshot(
            zoned_conn_id,
            "snap-zone-1".to_owned(),
            Some("zone_db".to_owned()),
            None,
            vec![table],
        )
        .await
        .expect("register snapshot");

    let (st, policy) = send_json(
        &app,
        Method::POST,
        "/api/policies",
        Some(&admin_tok),
        Some(json!({
            "name": "zone-policy",
            "description": "Zone routing policy",
            "connection_id": zoned_conn_id,
            "sink_id": zoned_sink_id,
            "environment": "lower-env",
            "target_mode": "raw"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let policy_id = policy["id"].as_str().expect("policy id");

    let (st, pv_body) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions"),
        Some(&admin_tok),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "dbo",
                    "table_name": "patients",
                    "columns": [{ "column": "id", "action": "keep", "classification": "public" }],
                    "row_rules": []
                }]
            }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "pv_body: {pv_body}");

    let (st, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/submit"),
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/approve"),
        Some(&approver_tok),
        Some(json!({ "comment": "Approved for zone test" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, pipeline) = send_json(
        &app,
        Method::POST,
        "/api/pipelines",
        Some(&admin_tok),
        Some(json!({
            "name": "us-east-pipeline",
            "connection_id": zoned_conn_id,
            "sink_id": zoned_sink_id,
            "policy_id": policy_id,
            "policy_version": 1,
            "target_mode": "raw",
            "worker_zone": "us-east-vpc"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    assert_eq!(pipeline["worker_zone"], "us-east-vpc");
    let pipeline_id = pipeline["id"].as_str().expect("pipeline id");

    let (st, run) = send_json(
        &app,
        Method::POST,
        &format!("/api/pipelines/{pipeline_id}/runs"),
        Some(&admin_tok),
        Some(json!({ "snapshot_id": snap.id, "partition_count": 1 })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    assert_eq!(run["worker_zone"], "us-east-vpc");

    // Unzoned worker and eu-central worker cannot lease us-east-vpc partition.
    let (st, p_default) = send_json(
        &app,
        Method::POST,
        "/api/worker/lease",
        Some(&admin_tok),
        Some(json!({ "worker_id": "worker-default-1" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(p_default["partition"].is_null());

    let (st, p_eu) = send_json(
        &app,
        Method::POST,
        "/api/worker/lease",
        Some(&admin_tok),
        Some(json!({ "worker_id": "worker-eu-1", "zone": "eu-central" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(p_eu["partition"].is_null());

    // us-east-vpc worker leases the partition via unified /api/worker/work/lease.
    let (st, p_us) = send_json(
        &app,
        Method::POST,
        "/api/worker/work/lease",
        Some(&admin_tok),
        Some(json!({ "worker_id": "worker-us-1", "zone": "us-east-vpc" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(p_us["kind"], "partition");
    assert_eq!(p_us["partition"]["run_id"], run["id"]);

    // Verify pipeline export/import preserves, validates, and enforces worker_zone.
    verify_pipeline_export_import_worker_zone(&app, &admin_tok, pipeline_id, snap.id).await;

    // Verify clearing worker_zone via PATCH sets it to null.
    let (st, patched_conn) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/connections/{zoned_conn_id}"),
        Some(&admin_tok),
        Some(json!({ "worker_zone": null })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(patched_conn["worker_zone"].is_null());

    // Sanity check Timestamp import is used if needed.
    let _ = Timestamp::now();
}

async fn verify_pipeline_export_import_worker_zone(
    app: &Router,
    admin_tok: &str,
    pipeline_id: &str,
    snapshot_id: Uuid,
) {
    let export_uri = format!("/api/pipelines/{pipeline_id}/export");
    let (st, exported) = send_json(app, Method::GET, &export_uri, Some(admin_tok), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(exported["pipeline"]["worker_zone"], "us-east-vpc");

    // Create-mode import preserves worker_zone and isolates runs from unzoned workers.
    let mut create_export = exported.clone();
    create_export["pipeline"]["destination_table_prefix"] = json!("imported_");
    let create_req = json!({
        "mode": "create",
        "export": create_export,
        "overrides": { "name": "us-east-pipeline-imported" }
    });
    let (st, imported) = send_json(
        app,
        Method::POST,
        "/api/pipelines/import",
        Some(admin_tok),
        Some(create_req),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "imported: {imported}");
    assert_eq!(imported["worker_zone"], "us-east-vpc");
    let imported_id = imported["id"].as_str().expect("imported pipeline id");

    let run_uri = format!("/api/pipelines/{imported_id}/runs");
    let run_req = json!({ "snapshot_id": snapshot_id, "partition_count": 1 });
    let (st, imported_run) =
        send_json(app, Method::POST, &run_uri, Some(admin_tok), Some(run_req)).await;
    assert_eq!(st, StatusCode::CREATED);
    assert_eq!(imported_run["worker_zone"], "us-east-vpc");

    let lease_req = json!({ "worker_id": "worker-default-import" });
    let (st, default_lease) = send_json(
        app,
        Method::POST,
        "/api/worker/lease",
        Some(admin_tok),
        Some(lease_req),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(default_lease["partition"].is_null());

    // Invalid worker_zone in import bundle fails closed with 422.
    let mut bad_export = exported.clone();
    bad_export["pipeline"]["worker_zone"] = json!("INVALID ZONE!");
    let bad_req = json!({
        "mode": "create",
        "export": bad_export,
        "overrides": { "name": "bad-zone-import" }
    });
    let (st, _) = send_json(
        app,
        Method::POST,
        "/api/pipelines/import",
        Some(admin_tok),
        Some(bad_req),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);

    // Update-mode import updates worker_zone on an idle pipeline.
    let mut eu_export = exported;
    eu_export["pipeline"]["worker_zone"] = json!("EU-Central");
    eu_export["pipeline"]["destination_table_prefix"] = json!("eu_imported_");
    let eu_create = json!({
        "mode": "create",
        "export": eu_export,
        "overrides": { "name": "eu-central-pipeline-imported" }
    });
    let (st, idle) = send_json(
        app,
        Method::POST,
        "/api/pipelines/import",
        Some(admin_tok),
        Some(eu_create),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "idle: {idle}");
    assert_eq!(idle["worker_zone"], "eu-central");

    eu_export["pipeline"]["worker_zone"] = json!("us-west-vpc");
    let update_req = json!({
        "mode": "update",
        "target_pipeline_id": idle["id"].as_str().expect("idle pipeline id"),
        "export": eu_export,
        "overrides": { "name": "eu-central-pipeline-imported" }
    });
    let (st, updated) = send_json(
        app,
        Method::POST,
        "/api/pipelines/import",
        Some(admin_tok),
        Some(update_req),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "updated: {updated}");
    assert_eq!(updated["worker_zone"], "us-west-vpc");
}
