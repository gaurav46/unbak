//! Integration tests for custom sensitivity classification rule pack CRUD, RBAC enforcement
//! (`classifications:rules_manage`), bounded regex validation (`RulePack::compile`), built-in pack
//! immutability, discovery lease dispatch, and tamper-evident audit logging.

#![forbid(unsafe_code)]
#![expect(clippy::expect_used)]

use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use serde_json::{Value, json};
use tower::ServiceExt;
use unbak_server::models::{
    AuditListResponse, AuditVerifyResponse, ClassificationRulePackRecord,
    DeleteClassificationRulePackResponse, LeaseDiscoveryJobResponse, LoginResponse, Role,
};
use unbak_server::store::{
    BUILTIN_RULE_PACK_HIPAA18_ID, BUILTIN_RULE_PACK_SECRETS_ID, MAX_CUSTOM_RULE_PACKS,
};
use unbak_server::{
    AppState, InMemoryStore, MetadataStore, NewUser, build_router, hash_password_async,
    secret_string,
};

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
    let is_worker = roles.contains(&Role::Operator);
    let user = store
        .create_user(NewUser {
            username: username.to_owned(),
            display_name: username.to_owned(),
            password_hash: hash,
            roles,
        })
        .await
        .expect("create user");
    if is_worker {
        store
            .mark_service_account(user.id)
            .await
            .expect("mark worker service account");
    }

    let (status, body) = send_json(
        app,
        Method::POST,
        "/api/auth/login",
        None,
        Some(json!({ "username": username, "password": password })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "login failed: {body}");
    let resp: LoginResponse = serde_json::from_value(body).expect("login response");
    resp.access_token
}

fn sample_custom_pack_payload(name: &str, enabled: bool) -> Value {
    json!({
        "name": name,
        "version": "1.0.0",
        "description": "Custom patient and chart identifiers used across clinical backups",
        "enabled": enabled,
        "rules": [
            {
                "id": "custom.member_mrn_ext",
                "description": "External member MRN or clinic chart code",
                "label": "phi.direct",
                "name_pattern": "(?:^|_)(?:member_mrn_ext|clinic_chart_code)(?:$|_)",
                "preferred_types": ["string"],
                "required_types": [],
                "base_score": 0.90,
                "type_match_bonus": 0.04
            }
        ]
    })
}

#[tokio::test]
async fn custom_rule_pack_crud_rbac_validation_lease_and_audit() {
    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(store.clone()));

    let steward_tok = create_and_login(
        &app,
        &store,
        "steward-rules",
        "StewardRulesPass#1234",
        vec![Role::DataSteward],
    )
    .await;
    let viewer_tok = create_and_login(
        &app,
        &store,
        "viewer-rules",
        "ViewerRulesPass#1234",
        vec![Role::Viewer],
    )
    .await;
    let approver_tok = create_and_login(
        &app,
        &store,
        "approver-rules",
        "ApproverRulesPass#1234",
        vec![Role::Approver],
    )
    .await;
    let operator_tok = create_and_login(
        &app,
        &store,
        "operator-rules",
        "OperatorRulesPass#1234",
        vec![Role::Operator],
    )
    .await;
    let admin_tok = create_and_login(
        &app,
        &store,
        "admin-rules",
        "AdminRulesPass#1234",
        vec![Role::Admin],
    )
    .await;

    // 1. Built-in packs are always listed read-only for any user with `catalog:read`.
    let (status, body) = send_json(
        &app,
        Method::GET,
        "/api/classification-rules",
        Some(&viewer_tok),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "list rules: {body}");
    let initial: Vec<ClassificationRulePackRecord> =
        serde_json::from_value(body).expect("parse initial packs");
    assert_eq!(initial.len(), 2);
    assert_eq!(initial[0].name, "hipaa-18");
    assert!(initial[0].built_in);
    assert!(initial[0].enabled);
    assert_eq!(initial[1].name, "secrets");
    assert!(initial[1].built_in);
    assert!(initial[1].enabled);

    // 2. Users without `classifications:rules_manage` receive 403 Forbidden on write requests.
    for tok in [&viewer_tok, &approver_tok, &operator_tok] {
        let (st, _) = send_json(
            &app,
            Method::POST,
            "/api/classification-rules",
            Some(tok),
            Some(sample_custom_pack_payload("unauthorized-pack", true)),
        )
        .await;
        assert_eq!(st, StatusCode::FORBIDDEN);
    }

    // 3. Malformed regex and >64 KiB NFA regex return 400 Bad Request naming the failing rule ID
    //    and persist no partial record.
    let (st_bad_regex, body_bad_regex) = send_json(
        &app,
        Method::POST,
        "/api/classification-rules",
        Some(&steward_tok),
        Some(json!({
            "name": "bad-regex-pack",
            "version": "1.0.0",
            "description": "Malformed regex test",
            "rules": [{
                "id": "custom.broken_pattern",
                "description": "Broken",
                "label": "phi.direct",
                "name_pattern": "(?:unclosed_group",
                "preferred_types": ["string"],
                "required_types": [],
                "base_score": 0.85,
                "type_match_bonus": 0.05
            }]
        })),
    )
    .await;
    assert_eq!(st_bad_regex, StatusCode::BAD_REQUEST, "{body_bad_regex}");
    let err_msg = body_bad_regex["error"]["message"].as_str().unwrap_or("");
    assert!(
        err_msg.contains("custom.broken_pattern"),
        "expected failing rule id in error message, got: {err_msg}"
    );

    let (st_oversized, body_oversized) = send_json(
        &app,
        Method::POST,
        "/api/classification-rules",
        Some(&steward_tok),
        Some(json!({
            "name": "oversized-regex-pack",
            "version": "1.0.0",
            "description": "Oversized regex test",
            "rules": [{
                "id": "custom.huge_repeat",
                "description": "Oversized NFA",
                "label": "phi.direct",
                "name_pattern": "a{10000}",
                "preferred_types": ["string"],
                "required_types": [],
                "base_score": 0.85,
                "type_match_bonus": 0.05
            }]
        })),
    )
    .await;
    assert_eq!(st_oversized, StatusCode::BAD_REQUEST, "{body_oversized}");
    assert!(
        body_oversized["error"]["message"]
            .as_str()
            .unwrap_or("")
            .contains("custom.huge_repeat")
    );

    let (st_bad_score, body_bad_score) = send_json(
        &app,
        Method::POST,
        "/api/classification-rules",
        Some(&steward_tok),
        Some(json!({
            "name": "bad-score-pack",
            "version": "1.0.0",
            "description": "Out-of-range score",
            "rules": [{
                "id": "custom.high_score",
                "description": "Invalid score",
                "label": "phi.direct",
                "name_pattern": "member_id",
                "preferred_types": [],
                "required_types": [],
                "base_score": 1.2,
                "type_match_bonus": 0.05
            }]
        })),
    )
    .await;
    assert_eq!(st_bad_score, StatusCode::BAD_REQUEST, "{body_bad_score}");
    assert!(
        body_bad_score["error"]["message"]
            .as_str()
            .unwrap_or("")
            .contains("custom.high_score")
    );

    // Built-in names cannot be overwritten, nor built-in IDs modified or deleted.
    let (st_builtin_name, _) = send_json(
        &app,
        Method::POST,
        "/api/classification-rules",
        Some(&steward_tok),
        Some(sample_custom_pack_payload("HIPAA-18", true)),
    )
    .await;
    assert_eq!(st_builtin_name, StatusCode::CONFLICT);

    let (st_patch_builtin, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/classification-rules/{BUILTIN_RULE_PACK_HIPAA18_ID}"),
        Some(&admin_tok),
        Some(json!({ "enabled": false })),
    )
    .await;
    assert_eq!(st_patch_builtin, StatusCode::FORBIDDEN);

    let (st_del_builtin, _) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/classification-rules/{BUILTIN_RULE_PACK_SECRETS_ID}"),
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(st_del_builtin, StatusCode::FORBIDDEN);

    // Verify no partial custom packs were persisted from failed requests.
    let (_, after_errors_body) = send_json(
        &app,
        Method::GET,
        "/api/classification-rules",
        Some(&steward_tok),
        None,
    )
    .await;
    let after_errors: Vec<ClassificationRulePackRecord> =
        serde_json::from_value(after_errors_body).expect("list after errors");
    assert_eq!(after_errors.len(), 2);

    // 4. Data Steward creates an enabled pack and a disabled pack.
    let (st_create_1, body_create_1) = send_json(
        &app,
        Method::POST,
        "/api/classification-rules",
        Some(&steward_tok),
        Some(sample_custom_pack_payload("clinical-custom-ids", true)),
    )
    .await;
    assert_eq!(st_create_1, StatusCode::CREATED, "{body_create_1}");
    let pack1: ClassificationRulePackRecord =
        serde_json::from_value(body_create_1).expect("parse pack1");
    assert!(!pack1.built_in);
    assert!(pack1.enabled);
    assert_eq!(pack1.rules.len(), 1);

    let (st_create_2, body_create_2) = send_json(
        &app,
        Method::POST,
        "/api/classification-rules",
        Some(&steward_tok),
        Some(sample_custom_pack_payload("regional-billing-codes", false)),
    )
    .await;
    assert_eq!(st_create_2, StatusCode::CREATED, "{body_create_2}");
    let pack2: ClassificationRulePackRecord =
        serde_json::from_value(body_create_2).expect("parse pack2");
    assert!(!pack2.enabled);

    // 5. Enqueue and lease a discovery job; verify only enabled custom pack is dispatched.
    let (st_conn, body_conn) = send_json(
        &app,
        Method::POST,
        "/api/connections",
        Some(&operator_tok),
        Some(json!({
            "name": "clinic-source",
            "kind": "postgres",
            "config": { "host": "db.example.com", "port": 5432, "database": "clinic" }
        })),
    )
    .await;
    assert_eq!(st_conn, StatusCode::CREATED, "{body_conn}");
    let conn_id = body_conn["id"].as_str().expect("conn id");

    let (st_enq, body_enq) = send_json(
        &app,
        Method::POST,
        &format!("/api/connections/{conn_id}/discover"),
        Some(&operator_tok),
        None,
    )
    .await;
    assert_eq!(st_enq, StatusCode::ACCEPTED, "{body_enq}");

    let (st_lease, body_lease) = send_json(
        &app,
        Method::POST,
        "/api/worker/discovery/lease",
        Some(&operator_tok),
        Some(json!({ "worker_id": "worker-rules-1", "lease_ttl_secs": 60 })),
    )
    .await;
    assert_eq!(st_lease, StatusCode::OK, "{body_lease}");
    let lease_resp: LeaseDiscoveryJobResponse =
        serde_json::from_value(body_lease).expect("lease resp");
    let leased = lease_resp.lease.expect("expected leased job");
    assert_eq!(leased.custom_rule_packs.len(), 1);
    assert_eq!(leased.custom_rule_packs[0].name, "clinical-custom-ids");

    // 6. Toggle enabled via PATCH, verify unauthorized PATCH/DELETE returns 403, then delete.
    let (st_forbid_patch, _) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/classification-rules/{}", pack1.id),
        Some(&viewer_tok),
        Some(json!({ "enabled": false })),
    )
    .await;
    assert_eq!(st_forbid_patch, StatusCode::FORBIDDEN);

    let (st_patch, body_patch) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/classification-rules/{}", pack1.id),
        Some(&steward_tok),
        Some(json!({ "enabled": false, "version": "1.1.0" })),
    )
    .await;
    assert_eq!(st_patch, StatusCode::OK, "{body_patch}");
    let updated: ClassificationRulePackRecord =
        serde_json::from_value(body_patch).expect("updated pack");
    assert!(!updated.enabled);
    assert_eq!(updated.version, "1.1.0");

    let (st_forbid_del, _) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/classification-rules/{}", pack2.id),
        Some(&operator_tok),
        None,
    )
    .await;
    assert_eq!(st_forbid_del, StatusCode::FORBIDDEN);

    let (st_del, body_del) = send_json(
        &app,
        Method::DELETE,
        &format!("/api/classification-rules/{}", pack2.id),
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(st_del, StatusCode::OK, "{body_del}");
    let del_resp: DeleteClassificationRulePackResponse =
        serde_json::from_value(body_del).expect("delete resp");
    assert!(del_resp.deleted);
    assert_eq!(del_resp.id, pack2.id);

    // 7. Verify all create, update, and delete actions appear in the audit log and pass verification.
    let (st_audit, body_audit) = send_json(
        &app,
        Method::GET,
        "/api/audit?resource_kind=classification_rule_pack",
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(st_audit, StatusCode::OK, "{body_audit}");
    let audit_list: AuditListResponse = serde_json::from_value(body_audit).expect("audit list");
    let actions: Vec<&str> = audit_list
        .entries
        .iter()
        .map(|e| e.action.as_str())
        .collect();
    assert!(actions.contains(&"classification_rule_pack.create"));
    assert!(actions.contains(&"classification_rule_pack.update"));
    assert!(actions.contains(&"classification_rule_pack.delete"));

    let (st_verify, body_verify) = send_json(
        &app,
        Method::GET,
        "/api/audit/verify",
        Some(&admin_tok),
        None,
    )
    .await;
    assert_eq!(st_verify, StatusCode::OK, "{body_verify}");
    let verify: AuditVerifyResponse = serde_json::from_value(body_verify).expect("verify resp");
    assert!(verify.chain_valid, "audit hash chain must remain valid");
    assert!(
        verify.pqc_signatures_valid,
        "audit PQC signatures must remain valid"
    );
}

#[tokio::test]
async fn custom_rule_packs_enforce_pattern_length_utf8_and_pack_count_bounds() {
    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(store.clone()));
    let steward_tok = create_and_login(
        &app,
        &store,
        "steward.bounds",
        "BoundsPass!1234",
        vec![Role::DataSteward],
    )
    .await;

    // Oversized pattern (> 2048 bytes) rejected with 400.
    let long_pattern = "a".repeat(2049);
    let (st, _) = send_json(
        &app,
        Method::POST,
        "/api/classification-rules",
        Some(&steward_tok),
        Some(json!({
            "name": "long-pattern-pack",
            "version": "1.0.0",
            "description": "oversized pattern",
            "rules": [{
                "id": "custom.long_pattern",
                "description": "too long",
                "label": "phi.direct",
                "name_pattern": long_pattern,
                "base_score": 0.9
            }]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // Oversized multi-byte UTF-8 name (> 128 bytes) rejected cleanly with 400 (no UTF-8 slicing panic).
    let utf8_name = "é".repeat(65);
    let (st, _) = send_json(
        &app,
        Method::POST,
        "/api/classification-rules",
        Some(&steward_tok),
        Some(sample_custom_pack_payload(&utf8_name, true)),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // Oversized description (> 2048 bytes) rejected with 400.
    let (st, _) = send_json(
        &app,
        Method::POST,
        "/api/classification-rules",
        Some(&steward_tok),
        Some(json!({
            "name": "long-desc-pack",
            "version": "1.0.0",
            "description": "d".repeat(2049),
            "rules": [{
                "id": "custom.valid",
                "description": "ok",
                "label": "phi.direct",
                "name_pattern": "^custom_id$",
                "base_score": 0.9
            }]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // Oversized rule id (> 128 bytes) rejected with 400.
    let (st, _) = send_json(
        &app,
        Method::POST,
        "/api/classification-rules",
        Some(&steward_tok),
        Some(json!({
            "name": "long-rule-id-pack",
            "version": "1.0.0",
            "description": "ok",
            "rules": [{
                "id": "r".repeat(129),
                "description": "ok",
                "label": "phi.direct",
                "name_pattern": "^custom_id$",
                "base_score": 0.9
            }]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // Whitespace-padded rule id / description (> raw byte cap) must also be rejected with 400.
    let (st, _) = send_json(
        &app,
        Method::POST,
        "/api/classification-rules",
        Some(&steward_tok),
        Some(json!({
            "name": "padded-rule-fields-pack",
            "version": "1.0.0",
            "description": "ok",
            "rules": [{
                "id": format!("{}custom.id", " ".repeat(128)),
                "description": "ok",
                "label": "phi.direct",
                "name_pattern": "^custom_id$",
                "base_score": 0.9
            }]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    let (st, _) = send_json(
        &app,
        Method::POST,
        "/api/classification-rules",
        Some(&steward_tok),
        Some(json!({
            "name": "padded-rule-desc-pack",
            "version": "1.0.0",
            "description": "ok",
            "rules": [{
                "id": "custom.padded_desc",
                "description": format!("{}ok", " ".repeat(1024)),
                "label": "phi.direct",
                "name_pattern": "^custom_id$",
                "base_score": 0.9
            }]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // Enforce global MAX_CUSTOM_RULE_PACKS cap cleanly with 409 Conflict.
    for idx in 0..MAX_CUSTOM_RULE_PACKS {
        let (st, body) = send_json(
            &app,
            Method::POST,
            "/api/classification-rules",
            Some(&steward_tok),
            Some(sample_custom_pack_payload(
                &format!("cap-pack-{idx:03}"),
                false,
            )),
        )
        .await;
        assert_eq!(st, StatusCode::CREATED, "pack {idx}: {body}");
    }

    let (st_over, body_over) = send_json(
        &app,
        Method::POST,
        "/api/classification-rules",
        Some(&steward_tok),
        Some(sample_custom_pack_payload("cap-pack-overflow", false)),
    )
    .await;
    assert_eq!(
        st_over,
        StatusCode::CONFLICT,
        "pack above MAX_CUSTOM_RULE_PACKS must fail with 409: {body_over}"
    );
}
