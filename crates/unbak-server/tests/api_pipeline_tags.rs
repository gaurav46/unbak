//! Integration tests for workspace-managed pipeline tags and tag-based pipeline filtering.

#![forbid(unsafe_code)]
#![expect(clippy::expect_used)]

use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use serde_json::{Value, json};
use tower::ServiceExt;
use unbak_server::models::{
    AuditListResponse, DeletePipelineTagResponse, LoginResponse, Pipeline, PipelineTag,
    PipelineTagColor, Role,
};
use unbak_server::{
    AppState, EventHub, InMemoryStore, MetadataStore, NewUser, build_router, hash_password_async,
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
    password: &str,
    roles: Vec<Role>,
) -> String {
    let hash = hash_password_async(secret_string(password))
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
        Some(json!({ "username": username, "password": password })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let login: LoginResponse = serde_json::from_value(body).expect("login response");
    login.access_token
}

struct TestFixture {
    app: Router,
    operator_tok: String,
    viewer_tok: String,
    admin_tok: String,
    connection_id: Uuid,
    sink_id: Uuid,
    policy_id: Uuid,
}

async fn setup_fixture() -> TestFixture {
    let store = Arc::new(InMemoryStore::new());
    let events = EventHub::new();
    let app = build_router(AppState::new(store.clone()).with_events(events));

    let op_cred = format!("synth-op-{}!Aa1", Uuid::new_v4());
    let approver_cred = format!("synth-ap-{}!Aa1", Uuid::new_v4());
    let viewer_cred = format!("synth-vw-{}!Aa1", Uuid::new_v4());
    let admin_cred = format!("synth-ad-{}!Aa1", Uuid::new_v4());

    let operator_tok = create_and_login(
        &app,
        &store,
        "synth-operator",
        &op_cred,
        vec![Role::Operator, Role::DataSteward],
    )
    .await;
    let approver_tok = create_and_login(
        &app,
        &store,
        "synth-approver",
        &approver_cred,
        vec![Role::Approver],
    )
    .await;
    let viewer_tok = create_and_login(
        &app,
        &store,
        "synth-viewer",
        &viewer_cred,
        vec![Role::Viewer],
    )
    .await;
    let admin_tok =
        create_and_login(&app, &store, "synth-admin", &admin_cred, vec![Role::Admin]).await;

    let (status, conn_body) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&admin_tok),
        Some(json!({
            "name": "synth-bak-source",
            "kind": "mssql_bak",
            "config": { "backup_path": "/tmp/synthetic.bak" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "conn: {conn_body}");
    let connection_id: Uuid =
        serde_json::from_value(conn_body["id"].clone()).expect("connection id");

    let (status, sink_body) = send_json(
        &app,
        Method::POST,
        "/api/sinks",
        Some(&admin_tok),
        Some(json!({
            "name": "synth-ch-sink",
            "kind": "clickhouse",
            "config": { "url": "http://127.0.0.1:8123", "database": "synth_db" }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "sink: {sink_body}");
    let sink_id: Uuid = serde_json::from_value(sink_body["id"].clone()).expect("sink id");

    let (status, pol_body) = send_json(
        &app,
        Method::POST,
        "/api/policies",
        Some(&operator_tok),
        Some(json!({
            "name": "synth-policy",
            "description": "Synthetic policy for pipeline tag tests",
            "connection_id": connection_id,
            "sink_id": sink_id,
            "environment": "lower-env",
            "target_mode": "raw"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "pol: {pol_body}");
    let policy_id: Uuid = serde_json::from_value(pol_body["id"].clone()).expect("policy id");

    let (status, pv_body) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions"),
        Some(&operator_tok),
        Some(json!({
            "definition": {
                "tables": [{
                    "schema_name": "dbo",
                    "table_name": "Patients",
                    "columns": [
                        { "column": "PatientId", "action": "keep", "classification": "public" }
                    ],
                    "row_rules": []
                }]
            }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "pv: {pv_body}");

    let (status, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/submit"),
        Some(&operator_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/policies/{policy_id}/versions/1/approve"),
        Some(&approver_tok),
        Some(json!({ "comment": "approved for tag tests" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    TestFixture {
        app,
        operator_tok,
        viewer_tok,
        admin_tok,
        connection_id,
        sink_id,
        policy_id,
    }
}

async fn create_pipeline_with_tags(
    fx: &TestFixture,
    name: &str,
    schedule_cron: Option<&str>,
    tag_ids: Option<Vec<Uuid>>,
) -> Pipeline {
    let table_prefix = format!("{}_", name.to_ascii_lowercase().replace('-', "_"));
    let mut payload = json!({
        "name": name,
        "connection_id": fx.connection_id,
        "sink_id": fx.sink_id,
        "policy_id": fx.policy_id,
        "policy_version": 1,
        "target_mode": "raw",
        "schedule_cron": schedule_cron,
        "destination_table_prefix": table_prefix
    });
    if let Some(ids) = tag_ids {
        payload["tag_ids"] = json!(ids);
    }
    let (status, body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipelines",
        Some(&fx.operator_tok),
        Some(payload),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "body: {body}");
    serde_json::from_value(body).expect("pipeline")
}

#[tokio::test]
async fn pipeline_tag_crud_rbac_validation_and_audit() {
    let fx = setup_fixture().await;

    // Viewer can list tags (CatalogRead), but cannot create/update/delete (PipelinesManage).
    let (status, body) = send_json(
        &fx.app,
        Method::GET,
        "/api/pipeline-tags",
        Some(&fx.viewer_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let initial: Vec<PipelineTag> = serde_json::from_value(body).expect("tag list");
    assert!(initial.is_empty());

    let (status, _) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipeline-tags",
        Some(&fx.viewer_tok),
        Some(json!({ "name": "clinical", "color": "blue" })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // Create with whitespace trimming succeeds.
    let (status, body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipeline-tags",
        Some(&fx.operator_tok),
        Some(json!({ "name": "  clinical  ", "color": "blue" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let clinical: PipelineTag = serde_json::from_value(body).expect("clinical tag");
    assert_eq!(clinical.name, "clinical");
    assert_eq!(clinical.color, PipelineTagColor::Blue);

    // Case-insensitive duplicate returns 409 Conflict.
    let (status, _) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipeline-tags",
        Some(&fx.operator_tok),
        Some(json!({ "name": "CLINICAL", "color": "rose" })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);

    // Empty name and >40 chars rejected with 422.
    let (status, _) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipeline-tags",
        Some(&fx.operator_tok),
        Some(json!({ "name": "   ", "color": "slate" })),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);

    let too_long = "a".repeat(41);
    let (status, _) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipeline-tags",
        Some(&fx.operator_tok),
        Some(json!({ "name": too_long, "color": "slate" })),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);

    // Exactly 40 chars accepted.
    let max_len = "b".repeat(40);
    let (status, body) = send_json(
        &fx.app,
        Method::POST,
        "/api/pipeline-tags",
        Some(&fx.operator_tok),
        Some(json!({ "name": max_len, "color": "amber" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let max_tag: PipelineTag = serde_json::from_value(body).expect("max tag");

    // Viewer cannot update or delete.
    let (status, _) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipeline-tags/{}", clinical.id),
        Some(&fx.viewer_tok),
        Some(json!({ "name": "clinical-v2" })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let (status, _) = send_json(
        &fx.app,
        Method::DELETE,
        &format!("/api/pipeline-tags/{}", clinical.id),
        Some(&fx.viewer_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // Update name and color.
    let (status, body) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipeline-tags/{}", clinical.id),
        Some(&fx.operator_tok),
        Some(json!({ "name": "clinical-core", "color": "purple" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let updated: PipelineTag = serde_json::from_value(body).expect("updated tag");
    assert_eq!(updated.name, "clinical-core");
    assert_eq!(updated.color, PipelineTagColor::Purple);

    // Delete tag.
    let (status, body) = send_json(
        &fx.app,
        Method::DELETE,
        &format!("/api/pipeline-tags/{}", max_tag.id),
        Some(&fx.operator_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let deleted: DeletePipelineTagResponse = serde_json::from_value(body).expect("delete resp");
    assert_eq!(deleted.tag_id, max_tag.id);
    assert!(deleted.deleted);

    // Verify audit entries exist for create, update, and delete.
    let (status, audit_body) = send_json(
        &fx.app,
        Method::GET,
        "/api/audit?limit=100",
        Some(&fx.admin_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let audit: AuditListResponse = serde_json::from_value(audit_body).expect("audit list");
    let actions: Vec<&str> = audit.entries.iter().map(|e| e.action.as_str()).collect();
    assert!(actions.contains(&"pipeline_tag.create"));
    assert!(actions.contains(&"pipeline_tag.update"));
    assert!(actions.contains(&"pipeline_tag.delete"));
}

#[tokio::test]
async fn pipeline_tag_assignment_propagation_filtering_and_limits() {
    let fx = setup_fixture().await;

    let mut tag_ids = Vec::new();
    for (name, color) in [
        ("clinical", "blue"),
        ("lower-env", "purple"),
        ("claims", "emerald"),
        ("production", "rose"),
    ] {
        let (status, body) = send_json(
            &fx.app,
            Method::POST,
            "/api/pipeline-tags",
            Some(&fx.operator_tok),
            Some(json!({ "name": name, "color": color })),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED);
        let tag: PipelineTag = serde_json::from_value(body).expect("tag");
        tag_ids.push(tag.id);
    }
    let clinical_id = tag_ids[0];
    let lower_env_id = tag_ids[1];
    let claims_id = tag_ids[2];
    let prod_id = tag_ids[3];

    // Create pipelines: one with [clinical, lower-env] (manual), one with [claims, production] (active),
    // and one omitting tag_ids (backward compatibility).
    let p1 = create_pipeline_with_tags(
        &fx,
        "clinical-lowerenv-to-clickhouse",
        None,
        Some(vec![clinical_id, lower_env_id]),
    )
    .await;
    assert_eq!(p1.tags.len(), 2);

    let p2 = create_pipeline_with_tags(
        &fx,
        "claims-to-iceberg-lake",
        Some("0 2 * * *"),
        Some(vec![claims_id, prod_id]),
    )
    .await;
    assert_eq!(p2.tags.len(), 2);

    let p3 = create_pipeline_with_tags(&fx, "legacy-untagged-pipe", None, None).await;
    assert!(p3.tags.is_empty());

    // PATCH omitting tag_ids preserves existing tags.
    let (status, body) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}", p1.id),
        Some(&fx.operator_tok),
        Some(json!({ "name": "clinical-lowerenv-to-clickhouse" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let patched: Pipeline = serde_json::from_value(body).expect("patched");
    assert_eq!(patched.tags.len(), 2);

    // Clone omitting tag_ids inherits source tags.
    let (status, body) = send_json(
        &fx.app,
        Method::POST,
        &format!("/api/pipelines/{}/clone", p1.id),
        Some(&fx.operator_tok),
        Some(json!({
            "name": "clinical-lowerenv-clone",
            "destination_table_prefix": "clinical_clone_"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let cloned: Pipeline = serde_json::from_value(body).expect("cloned");
    assert_eq!(cloned.tags.len(), 2);

    // Filter by multi-value tag_ids (viewer allowed) + compose with q and schedule_status.
    let (status, body) = send_json(
        &fx.app,
        Method::GET,
        &format!("/api/pipelines?tag_ids={clinical_id},{lower_env_id}"),
        Some(&fx.viewer_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let matched: Vec<Pipeline> = serde_json::from_value(body).expect("filtered");
    assert_eq!(matched.len(), 2);
    assert!(matched.iter().any(|p| p.id == p1.id));
    assert!(matched.iter().any(|p| p.id == cloned.id));

    // Compose tag_ids + q.
    let (status, body) = send_json(
        &fx.app,
        Method::GET,
        &format!("/api/pipelines?tag_ids={clinical_id},{lower_env_id}&q=clickhouse"),
        Some(&fx.viewer_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let matched_q: Vec<Pipeline> = serde_json::from_value(body).expect("filtered q");
    assert_eq!(matched_q.len(), 1);
    assert_eq!(matched_q[0].id, p1.id);

    // Compose tag_ids + schedule_status.
    let (status, body) = send_json(
        &fx.app,
        Method::GET,
        &format!("/api/pipelines?tag_ids={claims_id}&schedule_status=active"),
        Some(&fx.viewer_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let matched_sched: Vec<Pipeline> = serde_json::from_value(body).expect("filtered sched");
    assert_eq!(matched_sched.len(), 1);
    assert_eq!(matched_sched[0].id, p2.id);

    // Invalid UUID in tag_ids returns 400 Bad Request.
    let (status, _) = send_json(
        &fx.app,
        Method::GET,
        "/api/pipelines?tag_ids=not-a-uuid",
        Some(&fx.viewer_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // Renaming a tag propagates immediately to all assigned pipelines.
    let (status, _) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipeline-tags/{lower_env_id}"),
        Some(&fx.operator_tok),
        Some(json!({ "name": "staging", "color": "amber" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, body) = send_json(
        &fx.app,
        Method::GET,
        &format!("/api/pipelines?tag_ids={lower_env_id}"),
        Some(&fx.viewer_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let after_rename: Vec<Pipeline> = serde_json::from_value(body).expect("after rename");
    assert_eq!(after_rename.len(), 2);
    for pipe in &after_rename {
        let staging = pipe
            .tags
            .iter()
            .find(|t| t.id == lower_env_id)
            .expect("renamed tag present");
        assert_eq!(staging.name, "staging");
        assert_eq!(staging.color, PipelineTagColor::Amber);
    }

    // Deleting a tag removes it from all assigned pipelines without error.
    let (status, _) = send_json(
        &fx.app,
        Method::DELETE,
        &format!("/api/pipeline-tags/{lower_env_id}"),
        Some(&fx.operator_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, body) = send_json(
        &fx.app,
        Method::GET,
        "/api/pipelines",
        Some(&fx.viewer_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let after_delete: Vec<Pipeline> = serde_json::from_value(body).expect("after delete");
    let p1_after = after_delete.iter().find(|p| p.id == p1.id).expect("p1");
    assert_eq!(p1_after.tags.len(), 1);
    assert_eq!(p1_after.tags[0].id, clinical_id);

    // Enforce max 10 tags per pipeline.
    let mut eleven_ids = vec![clinical_id, claims_id, prod_id];
    for idx in 0..8 {
        let (status, body) = send_json(
            &fx.app,
            Method::POST,
            "/api/pipeline-tags",
            Some(&fx.operator_tok),
            Some(json!({ "name": format!("extra-tag-{idx}"), "color": "slate" })),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED);
        let tag: PipelineTag = serde_json::from_value(body).expect("extra tag");
        eleven_ids.push(tag.id);
    }
    assert_eq!(eleven_ids.len(), 11);

    let (status, _) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}", p3.id),
        Some(&fx.operator_tok),
        Some(json!({ "tag_ids": eleven_ids })),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);

    // Exactly 10 tags succeeds.
    let ten_ids: Vec<Uuid> = eleven_ids.into_iter().take(10).collect();
    let (status, body) = send_json(
        &fx.app,
        Method::PATCH,
        &format!("/api/pipelines/{}", p3.id),
        Some(&fx.operator_tok),
        Some(json!({ "tag_ids": ten_ids })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let p3_ten: Pipeline = serde_json::from_value(body).expect("p3 with 10 tags");
    assert_eq!(p3_ten.tags.len(), 10);
}
