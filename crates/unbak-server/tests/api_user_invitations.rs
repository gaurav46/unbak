//! Integration tests for email-based user invitations (SMTP delivery and manual link
//! fallback), self-service account activation, privilege-escalation prevention,
//! and self-service password reset.

#![expect(clippy::expect_used)]

use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use tower::ServiceExt;
use unbak_keys::encapsulate_seal;
use unbak_server::models::{
    AuditListResponse, AuditVerifyResponse, CreateUserInvitationResponse, InvitationDeliveryStatus,
    InvitationStatus, ListUserInvitationsResponse, LoginResponse, PasswordResetStatusResponse,
    PqcChallengeResponse, PqcPublicKeysResponse, RequestPasswordResetResponse,
    RevokeUserInvitationResponse, Role, UserProfile, ValidateInvitationResponse,
    ValidatePasswordResetResponse,
};
use unbak_server::notifications::NotificationDispatcherConfig;
use unbak_server::{
    AppState, InMemoryStore, MetadataStore, NewUser, ProbePolicy, build_router,
    hash_password_async, secret_string,
};
use uuid::Uuid;

#[derive(Debug, Clone)]
struct CapturedSmtpMessage {
    rcpt_to: Vec<String>,
    data: String,
}

async fn spawn_mock_smtp_server() -> (
    std::net::SocketAddr,
    Arc<tokio::sync::Mutex<Vec<CapturedSmtpMessage>>>,
    tokio::task::JoinHandle<()>,
) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind smtp");
    let addr = listener.local_addr().expect("smtp local addr");
    let captured = Arc::new(tokio::sync::Mutex::new(Vec::new()));
    let captured_clone = Arc::clone(&captured);

    let handle = tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let captured = Arc::clone(&captured_clone);
            tokio::spawn(async move {
                let (reader, mut writer) = stream.into_split();
                let mut lines = BufReader::new(reader).lines();
                let _ = writer
                    .write_all(b"220 mock-smtp.local ESMTP Ready\r\n")
                    .await;

                let mut rcpt_to = Vec::new();
                let mut data_buf = String::new();

                while let Ok(Some(line)) = lines.next_line().await {
                    let upper = line.to_ascii_uppercase();
                    if upper.starts_with("EHLO") || upper.starts_with("HELO") {
                        let _ = writer
                            .write_all(b"250-mock-smtp.local\r\n250 AUTH PLAIN LOGIN\r\n")
                            .await;
                    } else if upper.starts_with("AUTH PLAIN") {
                        let parts: Vec<&str> = line.split_whitespace().collect();
                        if parts.len() >= 3 {
                            let _ = writer
                                .write_all(b"235 2.7.0 Authentication successful\r\n")
                                .await;
                        } else {
                            let _ = writer.write_all(b"334 \r\n").await;
                            let _ = lines.next_line().await;
                            let _ = writer
                                .write_all(b"235 2.7.0 Authentication successful\r\n")
                                .await;
                        }
                    } else if upper.starts_with("MAIL FROM:") {
                        rcpt_to.clear();
                        let _ = writer.write_all(b"250 2.1.0 OK\r\n").await;
                    } else if upper.starts_with("RCPT TO:") {
                        rcpt_to.push(line[8..].trim().to_owned());
                        let _ = writer.write_all(b"250 2.1.5 OK\r\n").await;
                    } else if upper == "RSET" {
                        rcpt_to.clear();
                        let _ = writer.write_all(b"250 2.0.0 OK\r\n").await;
                    } else if upper == "DATA" {
                        let _ = writer
                            .write_all(b"354 End data with <CR><LF>.<CR><LF>\r\n")
                            .await;
                        data_buf.clear();
                        while let Ok(Some(dline)) = lines.next_line().await {
                            if dline == "." {
                                break;
                            }
                            data_buf.push_str(&dline);
                            data_buf.push('\n');
                        }
                        captured.lock().await.push(CapturedSmtpMessage {
                            rcpt_to: rcpt_to.clone(),
                            data: data_buf.clone(),
                        });
                        let _ = writer.write_all(b"250 2.0.0 OK queued\r\n").await;
                    } else if upper == "QUIT" {
                        let _ = writer.write_all(b"221 2.0.0 Bye\r\n").await;
                        break;
                    } else {
                        let _ = writer.write_all(b"250 OK\r\n").await;
                    }
                }
            });
        }
    });

    (addr, captured, handle)
}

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

async fn send_json_with_origin(
    app: &Router,
    method: Method,
    uri: &str,
    token: Option<&str>,
    origin: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder()
        .method(method)
        .uri(uri)
        .header(header::ORIGIN, origin);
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

async fn fetch_pqc_keys(app: &Router) -> PqcPublicKeysResponse {
    let (status, body) = send_json(app, Method::GET, "/api/crypto/pqc-keys", None, None).await;
    assert_eq!(status, StatusCode::OK, "pqc-keys failed: {body}");
    serde_json::from_value(body).expect("parse PqcPublicKeysResponse")
}

async fn fetch_pqc_challenge(app: &Router) -> PqcChallengeResponse {
    let (status, body) =
        send_json(app, Method::POST, "/api/crypto/pqc-challenge", None, None).await;
    assert_eq!(status, StatusCode::OK, "pqc-challenge failed: {body}");
    serde_json::from_value(body).expect("parse PqcChallengeResponse")
}

async fn seal_password_pqc(
    app: &Router,
    keys: &PqcPublicKeysResponse,
    aad_prefix: &str,
    password: &str,
) -> Value {
    let challenge = fetch_pqc_challenge(app).await;
    let ek_bytes = STANDARD
        .decode(&keys.credential_kem.public_key_b64)
        .expect("decode EK");
    let aad = format!("{aad_prefix}:{}", challenge.challenge);
    let mut env = encapsulate_seal(
        &ek_bytes,
        &keys.credential_kem.key_id,
        aad.as_bytes(),
        password.as_bytes(),
    )
    .expect("encapsulate_seal");
    env.challenge = Some(challenge.challenge);
    serde_json::to_value(&env).expect("serialize envelope")
}

async fn bootstrap_admin(store: &InMemoryStore, username: &str, password: &str) -> UserProfile {
    let hash = hash_password_async(secret_string(password))
        .await
        .expect("hash");
    store
        .create_user(NewUser {
            username: username.to_owned(),
            display_name: format!("Admin {username}"),
            password_hash: hash,
            roles: vec![Role::Admin],
        })
        .await
        .expect("create admin")
}

async fn login_user(
    app: &Router,
    keys: &PqcPublicKeysResponse,
    username: &str,
    password: &str,
) -> LoginResponse {
    let env = seal_password_pqc(app, keys, &format!("auth.login:{username}"), password).await;
    let (status, body) = send_json(
        app,
        Method::POST,
        "/api/auth/login",
        None,
        Some(json!({
            "username": username,
            "pqc_encrypted_password": env
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "login failed: {body}");
    serde_json::from_value(body).expect("parse LoginResponse")
}

async fn configure_mock_smtp(app: &Router, admin_token: &str, port: u16) {
    let (status, body) = send_json(
        app,
        Method::PUT,
        "/api/notifications/smtp",
        Some(admin_token),
        Some(json!({
            "host": "127.0.0.1",
            "port": port,
            "tls_mode": "starttls",
            "from_address": "noreply@unbak.local"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "configure smtp failed: {body}");
}

fn unfold_quoted_printable(raw_email: &str) -> String {
    raw_email.replace("=\r\n", "").replace("=\n", "")
}

fn extract_token_from_email(raw_email: &str, prefix: &str) -> String {
    // Normalize quoted-printable soft line breaks if present in the MIME body.
    let unfolded = unfold_quoted_printable(raw_email);
    let start = unfolded
        .find(prefix)
        .expect("expected token prefix in email body");
    let rest = &unfolded[start + prefix.len()..];
    rest.chars()
        .take_while(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
        .collect()
}

#[tokio::test]
async fn invite_manual_link_fallback_and_pqc_activation_flow() {
    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(store.clone()));
    let admin_pw = format!("pw-{}", Uuid::new_v4());
    bootstrap_admin(&store, "casey.admin", &admin_pw).await;

    let keys = fetch_pqc_keys(&app).await;
    let admin_login = login_user(&app, &keys, "casey.admin", &admin_pw).await;

    // 1. Invite a user while SMTP is unconfigured -> manual_link fallback with one-time invite_path.
    let (status, body) = send_json(
        &app,
        Method::POST,
        "/api/users/invitations",
        Some(&admin_login.access_token),
        Some(json!({
            "email": "elena.rostova@acme.io",
            "display_name": "Elena Rostova",
            "username": "elena.rostova",
            "roles": ["operator"],
            "expires_in_hours": 48
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "invite create failed: {body}");
    let created: CreateUserInvitationResponse =
        serde_json::from_value(body).expect("parse CreateUserInvitationResponse");
    assert_eq!(created.invitation.email, "elena.rostova@acme.io");
    assert_eq!(created.invitation.username, "elena.rostova");
    assert_eq!(created.invitation.status, InvitationStatus::Pending);
    assert_eq!(
        created.invitation.delivery_status,
        InvitationDeliveryStatus::ManualLink
    );
    let invite_path = created.invite_path.as_str();
    assert!(invite_path.starts_with("/invite/unbak_inv_"));
    let raw_token = invite_path.strip_prefix("/invite/").expect("strip prefix");

    // 2. Listing invitations never leaks raw token or invite_path.
    let (status, list_val) = send_json(
        &app,
        Method::GET,
        "/api/users/invitations",
        Some(&admin_login.access_token),
        None,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "list invitations failed: {list_val}"
    );
    let list_json_str = list_val.to_string();
    assert!(
        !list_json_str.contains(raw_token),
        "raw token must never appear in list response"
    );
    let list_resp: ListUserInvitationsResponse =
        serde_json::from_value(list_val).expect("parse ListUserInvitationsResponse");
    assert!(!list_resp.smtp_configured);
    assert_eq!(list_resp.invitations.len(), 1);
    assert_eq!(list_resp.invitations[0].id, created.invitation.id);

    // 3. Public validation returns invite metadata.
    let (status, val_body) = send_json(
        &app,
        Method::GET,
        &format!("/api/invitations/{raw_token}"),
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "validate invite failed: {val_body}");
    let validated: ValidateInvitationResponse =
        serde_json::from_value(val_body).expect("parse ValidateInvitationResponse");
    assert_eq!(validated.invitation_id, created.invitation.id);
    assert_eq!(validated.email, "elena.rostova@acme.io");
    assert_eq!(validated.username, "elena.rostova");

    // 4. Redeem via PQC ML-KEM-768 envelope -> returns LoginResponse directly.
    let pqc_env = seal_password_pqc(
        &app,
        &keys,
        &format!("auth.invite.accept:{}", validated.invitation_id),
        &format!("pw-{}", Uuid::new_v4()),
    )
    .await;
    let (status, accept_body) = send_json(
        &app,
        Method::POST,
        &format!("/api/invitations/{raw_token}/accept"),
        None,
        Some(json!({
            "pqc_encrypted_password": pqc_env
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "accept invite failed: {accept_body}"
    );
    let login_resp: LoginResponse =
        serde_json::from_value(accept_body).expect("parse LoginResponse");
    assert_eq!(login_resp.user.username, "elena.rostova");
    assert_eq!(login_resp.user.display_name, "Elena Rostova");
    assert_eq!(
        login_resp.user.email.as_deref(),
        Some("elena.rostova@acme.io")
    );
    assert!(login_resp.user.roles.contains(&"operator".to_owned()));

    // 5. Returned access token works immediately.
    let (status, me_body) = send_json(
        &app,
        Method::GET,
        "/api/auth/me",
        Some(&login_resp.access_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "/api/auth/me failed: {me_body}");
    let me: UserProfile = serde_json::from_value(me_body).expect("parse UserProfile");
    assert_eq!(me.email.as_deref(), Some("elena.rostova@acme.io"));

    // 6. Single-use: redeeming the same token a second time fails.
    let pqc_env2 = seal_password_pqc(
        &app,
        &keys,
        &format!("auth.invite.accept:{}", validated.invitation_id),
        &format!("pw-{}", Uuid::new_v4()),
    )
    .await;
    let (status, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/invitations/{raw_token}/accept"),
        None,
        Some(json!({ "pqc_encrypted_password": pqc_env2 })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CONFLICT,
        "reused invite token must be rejected"
    );

    // 7. Audit log records create + redeem and chain verifies.
    let (status, audit_body) = send_json(
        &app,
        Method::GET,
        "/api/audit?limit=50",
        Some(&admin_login.access_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let audit: AuditListResponse = serde_json::from_value(audit_body).expect("audit list");
    assert!(
        audit
            .entries
            .iter()
            .any(|e| e.action == "user.invitation.create")
    );
    assert!(
        audit
            .entries
            .iter()
            .any(|e| e.action == "user.invitation.redeem")
    );

    let (status, verify_body) = send_json(
        &app,
        Method::GET,
        "/api/audit/verify",
        Some(&admin_login.access_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let verify: AuditVerifyResponse = serde_json::from_value(verify_body).expect("audit verify");
    assert!(verify.chain_valid);
    assert!(verify.pqc_signatures_valid);
}

#[tokio::test]
async fn invite_smtp_delivery_resend_revoke_and_expiry() {
    let (smtp_addr, captured, smtp_handle) = spawn_mock_smtp_server().await;
    let store = Arc::new(InMemoryStore::new());
    let mut notif_cfg =
        NotificationDispatcherConfig::production(ProbePolicy::allow_loopback_for_tests());
    notif_cfg.allow_insecure_smtp_tls_for_tests = true;
    let app = build_router(
        AppState::new(store.clone())
            .with_allowed_origins(["https://console.acme.io".to_owned()])
            .with_notification_config(notif_cfg),
    );
    let admin_pw = format!("pw-{}", Uuid::new_v4());
    bootstrap_admin(&store, "casey.admin", &admin_pw).await;

    let keys = fetch_pqc_keys(&app).await;
    let admin_login = login_user(&app, &keys, "casey.admin", &admin_pw).await;
    configure_mock_smtp(&app, &admin_login.access_token, smtp_addr.port()).await;

    // 1. Invite with SMTP active -> email_sent and email contains /invite/unbak_inv_ link.
    let (status, body) = send_json_with_origin(
        &app,
        Method::POST,
        "/api/users/invitations",
        Some(&admin_login.access_token),
        "https://console.acme.io",
        Some(json!({
            "email": "marcus.chen@acme.io",
            "display_name": "Marcus Chen",
            "username": "marcus.chen",
            "roles": ["approver"]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "smtp invite failed: {body}");
    let created: CreateUserInvitationResponse =
        serde_json::from_value(body).expect("parse create resp");
    assert_eq!(
        created.invitation.delivery_status,
        InvitationDeliveryStatus::EmailSent
    );
    assert!(
        created.invite_path.starts_with("/invite/unbak_inv_"),
        "one-time invite_path is returned on creation for optional copy-link"
    );

    let first_token = {
        let msgs = captured.lock().await;
        assert_eq!(msgs.len(), 1, "expected 1 SMTP email");
        assert!(
            msgs[0]
                .rcpt_to
                .iter()
                .any(|r| r.contains("marcus.chen@acme.io"))
        );
        assert!(msgs[0].data.contains("https://console.acme.io/invite/"));
        extract_token_from_email(&msgs[0].data, "/invite/")
    };
    assert!(first_token.starts_with("unbak_inv_"));

    // 2. Resend rotates token (invalidating first_token) and delivers second email.
    let (status, resend_body) = send_json_with_origin(
        &app,
        Method::POST,
        &format!("/api/users/invitations/{}/resend", created.invitation.id),
        Some(&admin_login.access_token),
        "https://console.acme.io",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "resend failed: {resend_body}");
    let resent: CreateUserInvitationResponse =
        serde_json::from_value(resend_body).expect("parse resend resp");
    assert_eq!(
        resent.invitation.delivery_status,
        InvitationDeliveryStatus::EmailSent
    );

    let second_token = {
        let msgs = captured.lock().await;
        assert_eq!(msgs.len(), 2, "expected 2 SMTP emails after resend");
        extract_token_from_email(&msgs[1].data, "/invite/")
    };
    assert_ne!(first_token, second_token, "resend must rotate the token");

    // Old token is now rejected, new token validates cleanly.
    let (old_status, _) = send_json(
        &app,
        Method::GET,
        &format!("/api/invitations/{first_token}"),
        None,
        None,
    )
    .await;
    assert_eq!(old_status, StatusCode::NOT_FOUND);

    let (new_status, _) = send_json(
        &app,
        Method::GET,
        &format!("/api/invitations/{second_token}"),
        None,
        None,
    )
    .await;
    assert_eq!(new_status, StatusCode::OK);

    // 3. Revoke invalidates the invitation.
    let (status, revoke_body) = send_json(
        &app,
        Method::POST,
        &format!("/api/users/invitations/{}/revoke", created.invitation.id),
        Some(&admin_login.access_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "revoke failed: {revoke_body}");
    let revoked: RevokeUserInvitationResponse =
        serde_json::from_value(revoke_body).expect("parse revoke resp");
    assert_eq!(revoked.invitation.status, InvitationStatus::Revoked);

    let (revoked_status, _) = send_json(
        &app,
        Method::GET,
        &format!("/api/invitations/{second_token}"),
        None,
        None,
    )
    .await;
    assert_eq!(revoked_status, StatusCode::CONFLICT);

    // 4. Expiry prevents redemption without wall-clock sleep.
    let (status, exp_body) = send_json(
        &app,
        Method::POST,
        "/api/users/invitations",
        Some(&admin_login.access_token),
        Some(json!({
            "email": "priya.nair@acme.io",
            "display_name": "Priya Nair",
            "username": "priya.nair",
            "roles": ["viewer"]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let exp_created: CreateUserInvitationResponse =
        serde_json::from_value(exp_body).expect("parse exp create");
    let exp_token = {
        let msgs = captured.lock().await;
        extract_token_from_email(&msgs.last().expect("last email").data, "/invite/")
    };
    store
        .expire_invitation_for_test(exp_created.invitation.id)
        .expect("expire invitation");
    let (exp_status, _) = send_json(
        &app,
        Method::GET,
        &format!("/api/invitations/{exp_token}"),
        None,
        None,
    )
    .await;
    assert_eq!(exp_status, StatusCode::CONFLICT);

    smtp_handle.abort();
}

#[tokio::test]
async fn invite_prevents_privilege_escalation_and_validates_email() {
    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(store.clone()));
    let admin_pw = format!("pw-{}", Uuid::new_v4());
    bootstrap_admin(&store, "casey.admin", &admin_pw).await;

    let keys = fetch_pqc_keys(&app).await;
    let admin_login = login_user(&app, &keys, "casey.admin", &admin_pw).await;

    // Create a delegated user-manager role with ONLY users:manage + catalog:read.
    let (status, role_body) = send_json(
        &app,
        Method::POST,
        "/api/roles",
        Some(&admin_login.access_token),
        Some(json!({
            "name": "delegated_user_mgr",
            "display_name": "Delegated User Manager",
            "description": "Can invite viewers only",
            "permissions": ["users:manage", "catalog:read"]
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "create role failed: {role_body}"
    );

    // Create a user with that role and an optional email address.
    let dana_pw = format!("pw-{}", Uuid::new_v4());
    let (status, user_body) = send_json(
        &app,
        Method::POST,
        "/api/users",
        Some(&admin_login.access_token),
        Some(json!({
            "username": "dana.mgr",
            "display_name": "Dana Manager",
            "email": "dana.mgr@acme.io",
            "password": dana_pw,
            "roles": ["delegated_user_mgr"]
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "create user failed: {user_body}"
    );
    let dana: UserProfile = serde_json::from_value(user_body).expect("parse dana");
    assert_eq!(dana.email.as_deref(), Some("dana.mgr@acme.io"));

    let dana_login = login_user(&app, &keys, "dana.mgr", &dana_pw).await;

    // Escalation attempt: inviting an admin must return 403 Forbidden.
    let (status, err_body) = send_json(
        &app,
        Method::POST,
        "/api/users/invitations",
        Some(&dana_login.access_token),
        Some(json!({
            "email": "shadow.admin@acme.io",
            "display_name": "Shadow Admin",
            "username": "shadow.admin",
            "roles": ["admin"]
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::FORBIDDEN,
        "privilege escalation must be blocked: {err_body}"
    );

    // Valid delegation: inviting a user with a permission subset (catalog:read via delegated-user-mgr or viewer)
    // Note: viewer has audit:read/runs:read which dana does not hold, so invite with delegated-user-mgr.
    let (status, ok_body) = send_json(
        &app,
        Method::POST,
        "/api/users/invitations",
        Some(&dana_login.access_token),
        Some(json!({
            "email": "peer.mgr@acme.io",
            "display_name": "Peer Manager",
            "username": "peer.mgr",
            "roles": ["delegated_user_mgr"]
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "subset delegation should succeed: {ok_body}"
    );

    // Invalid email rejected with 422.
    let (status, _) = send_json(
        &app,
        Method::POST,
        "/api/users/invitations",
        Some(&admin_login.access_token),
        Some(json!({
            "email": "not-an-email",
            "display_name": "Bad Email",
            "username": "bad.email",
            "roles": ["viewer"]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);

    // Updating and clearing user email via PATCH /api/users/{id}.
    let (status, patched_body) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/users/{}", dana.id),
        Some(&admin_login.access_token),
        Some(json!({ "email": "dana.new@acme.io" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "patch email failed: {patched_body}");
    let patched: UserProfile = serde_json::from_value(patched_body).expect("parse patched");
    assert_eq!(patched.email.as_deref(), Some("dana.new@acme.io"));

    let (status, cleared_body) = send_json(
        &app,
        Method::PATCH,
        &format!("/api/users/{}", dana.id),
        Some(&admin_login.access_token),
        Some(json!({ "email": "" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let cleared: UserProfile = serde_json::from_value(cleared_body).expect("parse cleared");
    assert_eq!(cleared.email, None);
}

#[tokio::test]
async fn self_service_password_reset_smtp_and_pqc_confirm() {
    let (smtp_addr, captured, smtp_handle) = spawn_mock_smtp_server().await;
    let store = Arc::new(InMemoryStore::new());
    let mut notif_cfg =
        NotificationDispatcherConfig::production(ProbePolicy::allow_loopback_for_tests());
    notif_cfg.allow_insecure_smtp_tls_for_tests = true;
    let app = build_router(
        AppState::new(store.clone())
            .with_allowed_origins(["https://console.acme.io".to_owned()])
            .with_notification_config(notif_cfg),
    );
    let admin_pw = format!("pw-{}", Uuid::new_v4());
    bootstrap_admin(&store, "casey.admin", &admin_pw).await;

    let keys = fetch_pqc_keys(&app).await;
    let admin_login = login_user(&app, &keys, "casey.admin", &admin_pw).await;

    // 1. Before SMTP is configured, status reports enabled=false.
    let (status, st_body) = send_json(
        &app,
        Method::GET,
        "/api/auth/password-reset/status",
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let st: PasswordResetStatusResponse = serde_json::from_value(st_body).expect("status");
    assert!(!st.smtp_configured);

    let (status, req_body) = send_json(
        &app,
        Method::POST,
        "/api/auth/password-reset/request",
        None,
        Some(json!({ "identifier": "casey.admin" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let req_resp: RequestPasswordResetResponse = serde_json::from_value(req_body).expect("req");
    assert!(!req_resp.smtp_configured);

    // 2. Create a user with an email and enable SMTP.
    let sam_old_pw = format!("pw-{}", Uuid::new_v4());
    let sam_new_pw = format!("pw-{}", Uuid::new_v4());
    let sam_third_pw = format!("pw-{}", Uuid::new_v4());
    let (status, _) = send_json(
        &app,
        Method::POST,
        "/api/users",
        Some(&admin_login.access_token),
        Some(json!({
            "username": "sam.operator",
            "display_name": "Sam Operator",
            "email": "sam.operator@acme.io",
            "password": sam_old_pw,
            "roles": ["operator"]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);

    let sam_old_session = login_user(&app, &keys, "sam.operator", &sam_old_pw).await;
    configure_mock_smtp(&app, &admin_login.access_token, smtp_addr.port()).await;

    let (status, st_body) = send_json(
        &app,
        Method::GET,
        "/api/auth/password-reset/status",
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let st: PasswordResetStatusResponse = serde_json::from_value(st_body).expect("status");
    assert!(st.smtp_configured);

    // 3. Unknown identifier returns generic 200 OK without sending email (anti-enumeration).
    let (status, unknown_body) = send_json(
        &app,
        Method::POST,
        "/api/auth/password-reset/request",
        None,
        Some(json!({ "identifier": "nobody@acme.io" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let unknown_resp: RequestPasswordResetResponse =
        serde_json::from_value(unknown_body).expect("unknown resp");
    assert!(unknown_resp.smtp_configured);
    assert!(captured.lock().await.is_empty());

    // 4. Request reset for Sam -> sends email with /reset-password/unbak_rst_ link.
    let (status, req_body) = send_json_with_origin(
        &app,
        Method::POST,
        "/api/auth/password-reset/request",
        None,
        "https://console.acme.io",
        Some(json!({ "identifier": "sam.operator@acme.io" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "reset request failed: {req_body}");
    let reset_token = {
        let msgs = captured.lock().await;
        assert_eq!(msgs.len(), 1, "expected 1 reset email");
        assert!(
            msgs[0]
                .data
                .contains("https://console.acme.io/reset-password/")
        );
        extract_token_from_email(&msgs[0].data, "/reset-password/")
    };
    assert!(reset_token.starts_with("unbak_rst_"));

    // 5. Validate token.
    let (status, val_body) = send_json(
        &app,
        Method::GET,
        &format!("/api/auth/password-reset/{reset_token}"),
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "validate reset failed: {val_body}");
    let validated: ValidatePasswordResetResponse =
        serde_json::from_value(val_body).expect("parse validate reset");
    assert_eq!(validated.username, "sam.operator");

    // 6. Confirm password reset via PQC envelope -> revokes existing sessions.
    let pqc_env = seal_password_pqc(
        &app,
        &keys,
        &format!("auth.password-reset.confirm:{}", validated.reset_id),
        &sam_new_pw,
    )
    .await;
    let (status, confirm_body) = send_json(
        &app,
        Method::POST,
        &format!("/api/auth/password-reset/{reset_token}/confirm"),
        None,
        Some(json!({ "pqc_encrypted_password": pqc_env })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "confirm reset failed: {confirm_body}"
    );

    // Old session token is revoked.
    let (old_me_status, _) = send_json(
        &app,
        Method::GET,
        "/api/auth/me",
        Some(&sam_old_session.access_token),
        None,
    )
    .await;
    assert_eq!(old_me_status, StatusCode::UNAUTHORIZED);

    // New password logs in cleanly.
    let new_login = login_user(&app, &keys, "sam.operator", &sam_new_pw).await;
    assert_eq!(new_login.user.username, "sam.operator");

    // Single-use: confirming again fails.
    let pqc_env2 = seal_password_pqc(
        &app,
        &keys,
        &format!("auth.password-reset.confirm:{}", validated.reset_id),
        &sam_third_pw,
    )
    .await;
    let (reuse_status, _) = send_json(
        &app,
        Method::POST,
        &format!("/api/auth/password-reset/{reset_token}/confirm"),
        None,
        Some(json!({ "pqc_encrypted_password": pqc_env2 })),
    )
    .await;
    assert_eq!(reuse_status, StatusCode::CONFLICT);

    // 7. Request another reset, expire it deterministically, and confirm rejection.
    let (status, _) = send_json(
        &app,
        Method::POST,
        "/api/auth/password-reset/request",
        None,
        Some(json!({ "identifier": "sam.operator" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let exp_token = {
        let msgs = captured.lock().await;
        assert_eq!(msgs.len(), 2);
        extract_token_from_email(&msgs[1].data, "/reset-password/")
    };
    let (status, val2_body) = send_json(
        &app,
        Method::GET,
        &format!("/api/auth/password-reset/{exp_token}"),
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let val2: ValidatePasswordResetResponse = serde_json::from_value(val2_body).expect("val2");
    store
        .expire_password_reset_for_test(val2.reset_id)
        .expect("expire password reset");

    let (exp_status, _) = send_json(
        &app,
        Method::GET,
        &format!("/api/auth/password-reset/{exp_token}"),
        None,
        None,
    )
    .await;
    assert_eq!(exp_status, StatusCode::CONFLICT);

    // Verify audit events for password reset.
    let (status, audit_body) = send_json(
        &app,
        Method::GET,
        "/api/audit?limit=50",
        Some(&admin_login.access_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let audit: AuditListResponse = serde_json::from_value(audit_body).expect("audit");
    assert!(
        audit
            .entries
            .iter()
            .any(|e| e.action == "auth.password_reset.request")
    );
    assert!(
        audit
            .entries
            .iter()
            .any(|e| e.action == "auth.password_reset.confirm")
    );

    smtp_handle.abort();
}

#[tokio::test]
async fn public_url_generates_absolute_links_and_html_cta_without_origin_and_overrides_spoofed_origin()
 {
    let (smtp_addr, captured, smtp_handle) = spawn_mock_smtp_server().await;

    let store = Arc::new(InMemoryStore::new());
    let mut notif_cfg =
        NotificationDispatcherConfig::production(ProbePolicy::allow_loopback_for_tests());
    notif_cfg.allow_insecure_smtp_tls_for_tests = true;
    let app = build_router(
        AppState::new(store.clone())
            .with_notification_config(notif_cfg)
            .with_public_url("https://console.acme.io"),
    );
    let admin_pw = format!("pw-{}", Uuid::new_v4());
    bootstrap_admin(&store, "casey.admin", &admin_pw).await;

    let keys = fetch_pqc_keys(&app).await;
    let admin_login = login_user(&app, &keys, "casey.admin", &admin_pw).await;
    configure_mock_smtp(&app, &admin_login.access_token, smtp_addr.port()).await;

    // 1. Create invitation without Origin header -> absolute invite_url and Activate account CTA.
    let (status, body) = send_json(
        &app,
        Method::POST,
        "/api/users/invitations",
        Some(&admin_login.access_token),
        Some(json!({
            "email": "nina.patel@acme.io",
            "display_name": "Nina Patel",
            "username": "nina.patel",
            "roles": ["approver"]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "invite failed: {body}");
    let created: CreateUserInvitationResponse =
        serde_json::from_value(body).expect("parse create resp");
    assert_eq!(
        created.invitation.delivery_status,
        InvitationDeliveryStatus::EmailSent
    );
    let expected_invite_url = format!("https://console.acme.io{}", created.invite_path);
    assert_eq!(
        created.invite_url.as_deref(),
        Some(expected_invite_url.as_str())
    );
    {
        let msgs = captured.lock().await;
        assert_eq!(msgs.len(), 1);
        let unfolded = unfold_quoted_printable(&msgs[0].data);
        assert!(unfolded.contains(&expected_invite_url));
        assert!(
            unfolded.contains(">Activate account</a>"),
            "expected HTML Activate account CTA button in invitation email:\n{unfolded}"
        );
    }

    // 2. Resend invitation without Origin header -> absolute invite_url and Activate account CTA.
    let (status, resend_body) = send_json(
        &app,
        Method::POST,
        &format!("/api/users/invitations/{}/resend", created.invitation.id),
        Some(&admin_login.access_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "resend failed: {resend_body}");
    let resent: CreateUserInvitationResponse =
        serde_json::from_value(resend_body).expect("parse resend resp");
    let expected_resend_url = format!("https://console.acme.io{}", resent.invite_path);
    assert_eq!(
        resent.invite_url.as_deref(),
        Some(expected_resend_url.as_str())
    );
    let active_invite_token = {
        let msgs = captured.lock().await;
        assert_eq!(msgs.len(), 2);
        let unfolded = unfold_quoted_printable(&msgs[1].data);
        assert!(unfolded.contains(&expected_resend_url));
        assert!(
            unfolded.contains(">Activate account</a>"),
            "expected HTML Activate account CTA button in resent invitation email:\n{unfolded}"
        );
        extract_token_from_email(&msgs[1].data, "/invite/")
    };

    // Activate Nina so we can test password reset emails without Origin.
    let (status, val_body) = send_json(
        &app,
        Method::GET,
        &format!("/api/invitations/{active_invite_token}"),
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "validate invite failed: {val_body}");
    let validated: ValidateInvitationResponse =
        serde_json::from_value(val_body).expect("parse validate invite");
    let nina_pw = format!("NinaPass-{}!", Uuid::new_v4());
    let pqc_env = seal_password_pqc(
        &app,
        &keys,
        &format!("auth.invite.accept:{}", validated.invitation_id),
        &nina_pw,
    )
    .await;
    let (status, accept_body) = send_json(
        &app,
        Method::POST,
        &format!("/api/invitations/{active_invite_token}/accept"),
        None,
        Some(json!({ "pqc_encrypted_password": pqc_env })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "accept invite failed: {accept_body}"
    );

    // 3. Password reset without Origin header -> absolute reset link and Reset password CTA.
    let (status, reset_body) = send_json(
        &app,
        Method::POST,
        "/api/auth/password-reset/request",
        None,
        Some(json!({ "identifier": "nina.patel@acme.io" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "reset request failed: {reset_body}");
    {
        let msgs = captured.lock().await;
        assert_eq!(msgs.len(), 3);
        let unfolded = unfold_quoted_printable(&msgs[2].data);
        assert!(unfolded.contains("https://console.acme.io/reset-password/unbak_rst_"));
        assert!(
            unfolded.contains(">Reset password</a>"),
            "expected HTML Reset password CTA button in password reset email:\n{unfolded}"
        );
    }

    // 4. Configured public_url must override a spoofed Origin header on all three endpoints.
    let (status, spoof_invite_body) = send_json_with_origin(
        &app,
        Method::POST,
        "/api/users/invitations",
        Some(&admin_login.access_token),
        "https://evil.example.net",
        Some(json!({
            "email": "omar.lin@acme.io",
            "display_name": "Omar Lin",
            "username": "omar.lin",
            "roles": ["viewer"]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let spoof_invite: CreateUserInvitationResponse =
        serde_json::from_value(spoof_invite_body).expect("parse spoof invite");
    assert_eq!(
        spoof_invite.invite_url.as_deref(),
        Some(format!("https://console.acme.io{}", spoof_invite.invite_path).as_str())
    );

    let (status, spoof_resend_body) = send_json_with_origin(
        &app,
        Method::POST,
        &format!(
            "/api/users/invitations/{}/resend",
            spoof_invite.invitation.id
        ),
        Some(&admin_login.access_token),
        "https://evil.example.net",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let spoof_resend: CreateUserInvitationResponse =
        serde_json::from_value(spoof_resend_body).expect("parse spoof resend");
    assert_eq!(
        spoof_resend.invite_url.as_deref(),
        Some(format!("https://console.acme.io{}", spoof_resend.invite_path).as_str())
    );

    let (status, _) = send_json_with_origin(
        &app,
        Method::POST,
        "/api/auth/password-reset/request",
        None,
        "https://evil.example.net",
        Some(json!({ "identifier": "nina.patel@acme.io" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    {
        let msgs = captured.lock().await;
        assert_eq!(msgs.len(), 6);
        for msg in &msgs[3..6] {
            let unfolded = unfold_quoted_printable(&msg.data);
            assert!(
                !unfolded.contains("evil.example.net"),
                "configured public_url must override spoofed Origin header:\n{unfolded}"
            );
            assert!(
                unfolded.contains("https://console.acme.io/"),
                "expected configured public_url in email:\n{unfolded}"
            );
        }
    }

    smtp_handle.abort();
}

#[tokio::test]
async fn unset_public_url_falls_back_to_origin_and_never_uses_proxy_headers() {
    let (smtp_addr, captured, smtp_handle) = spawn_mock_smtp_server().await;

    let store = Arc::new(InMemoryStore::new());
    let mut notif_cfg =
        NotificationDispatcherConfig::production(ProbePolicy::allow_loopback_for_tests());
    notif_cfg.allow_insecure_smtp_tls_for_tests = true;
    let app = build_router(
        AppState::new(store.clone())
            .with_allowed_origins(["https://origin.acme.io".to_owned()])
            .with_notification_config(notif_cfg),
    );
    let admin_pw = format!("pw-{}", Uuid::new_v4());
    bootstrap_admin(&store, "casey.admin", &admin_pw).await;

    let keys = fetch_pqc_keys(&app).await;
    let admin_login = login_user(&app, &keys, "casey.admin", &admin_pw).await;
    configure_mock_smtp(&app, &admin_login.access_token, smtp_addr.port()).await;

    // With Origin present and public_url unset -> falls back to Origin header.
    let (status, origin_body) = send_json_with_origin(
        &app,
        Method::POST,
        "/api/users/invitations",
        Some(&admin_login.access_token),
        "https://origin.acme.io",
        Some(json!({
            "email": "origin.user@acme.io",
            "display_name": "Origin User",
            "username": "origin.user",
            "roles": ["viewer"]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let origin_resp: CreateUserInvitationResponse =
        serde_json::from_value(origin_body).expect("parse origin invite");
    assert_eq!(
        origin_resp.invite_url.as_deref(),
        Some(format!("https://origin.acme.io{}", origin_resp.invite_path).as_str())
    );

    // Without Origin (even with X-Forwarded-Host / X-Forwarded-Proto / Host) -> invite_url is None.
    let req = Request::builder()
        .method(Method::POST)
        .uri("/api/users/invitations")
        .header(
            header::AUTHORIZATION,
            format!("Bearer {}", admin_login.access_token),
        )
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::HOST, "spoofed-host.example.net")
        .header("x-forwarded-host", "spoofed-proxy.example.net")
        .header("x-forwarded-proto", "https")
        .body(Body::from(
            json!({
                "email": "no-origin.user@acme.io",
                "display_name": "No Origin User",
                "username": "no-origin.user",
                "roles": ["viewer"]
            })
            .to_string(),
        ))
        .expect("build request");
    let resp = app.clone().oneshot(req).await.expect("oneshot");
    assert_eq!(resp.status(), StatusCode::CREATED);
    let bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
        .await
        .expect("read body");
    let no_origin_resp: CreateUserInvitationResponse =
        serde_json::from_slice(&bytes).expect("parse no-origin invite");
    assert!(no_origin_resp.invite_url.is_none());

    {
        let msgs = captured.lock().await;
        assert_eq!(msgs.len(), 2);
        assert!(msgs[0].data.contains(">Activate account</a>"));
        assert!(!msgs[1].data.contains("spoofed-host.example.net"));
        assert!(!msgs[1].data.contains("spoofed-proxy.example.net"));
        assert!(!msgs[1].data.contains(">Activate account</a>"));
    }

    smtp_handle.abort();
}

async fn send_json_with_headers(
    app: &Router,
    method: Method,
    uri: &str,
    token: Option<&str>,
    extra_headers: &[(&str, &str)],
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder().method(method).uri(uri);
    for (name, value) in extra_headers {
        builder = builder.header(*name, *value);
    }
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

#[tokio::test]
async fn console_origin_validation_blocks_unlisted_and_duplicate_origins() {
    let (smtp_addr, captured, smtp_handle) = spawn_mock_smtp_server().await;
    let store = Arc::new(InMemoryStore::new());
    let mut notif_cfg =
        NotificationDispatcherConfig::production(ProbePolicy::allow_loopback_for_tests());
    notif_cfg.allow_insecure_smtp_tls_for_tests = true;
    let app = build_router(
        AppState::new(store.clone())
            .with_allowed_origins(["https://console.acme.example".to_owned()])
            .with_notification_config(notif_cfg),
    );
    let admin_pw = format!("pw-{}", Uuid::new_v4());
    bootstrap_admin(&store, "casey.admin", &admin_pw).await;

    let keys = fetch_pqc_keys(&app).await;
    let admin_login = login_user(&app, &keys, "casey.admin", &admin_pw).await;
    configure_mock_smtp(&app, &admin_login.access_token, smtp_addr.port()).await;

    let target_pw = format!("pw-{}", Uuid::new_v4());
    let (status, _) = send_json(
        &app,
        Method::POST,
        "/api/users",
        Some(&admin_login.access_token),
        Some(json!({
            "username": "nina.viewer",
            "display_name": "Nina Viewer",
            "email": "nina.viewer@acme.example",
            "password": target_pw,
            "roles": ["viewer"]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);

    // 1. Unlisted Origin is ignored on POST /api/users/invitations (invite_url is None, relative email link).
    let (status, body) = send_json_with_headers(
        &app,
        Method::POST,
        "/api/users/invitations",
        Some(&admin_login.access_token),
        &[
            ("origin", "https://untrusted-origin-marker.example"),
            ("host", "spoofed-host.example"),
            ("x-forwarded-host", "spoofed-xfh.example"),
        ],
        Some(json!({
            "email": "alice.invitee@acme.example",
            "display_name": "Alice Invitee",
            "username": "alice.invitee",
            "roles": ["viewer"]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "invite failed: {body}");
    let created: CreateUserInvitationResponse =
        serde_json::from_value(body).expect("parse create resp");
    assert_eq!(
        created.invite_url, None,
        "unlisted Origin must not produce an absolute invite_url"
    );
    {
        let msgs = captured.lock().await;
        assert_eq!(msgs.len(), 1);
        assert!(
            !msgs[0].data.contains("untrusted-origin-marker.example")
                && !msgs[0].data.contains("spoofed-host.example")
                && !msgs[0].data.contains("spoofed-xfh.example"),
            "invitation email must not contain untrusted origin or spoofed hosts: {}",
            msgs[0].data
        );
        assert!(msgs[0].data.contains("/invite/unbak_inv_"));
    }

    // 2. Unlisted Origin is ignored on POST /api/users/invitations/{id}/resend.
    let (status, resend_body) = send_json_with_origin(
        &app,
        Method::POST,
        &format!("/api/users/invitations/{}/resend", created.invitation.id),
        Some(&admin_login.access_token),
        "https://untrusted-origin-marker.example",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "resend failed: {resend_body}");
    let resent: CreateUserInvitationResponse =
        serde_json::from_value(resend_body).expect("parse resend resp");
    assert_eq!(
        resent.invite_url, None,
        "unlisted Origin must not produce an absolute invite_url on resend"
    );
    {
        let msgs = captured.lock().await;
        assert_eq!(msgs.len(), 2);
        assert!(!msgs[1].data.contains("untrusted-origin-marker.example"));
        assert!(msgs[1].data.contains("/invite/unbak_inv_"));
    }

    // 3. Unlisted Origin is ignored on unauthenticated POST /api/auth/password-reset/request.
    let (status, reset_body) = send_json_with_headers(
        &app,
        Method::POST,
        "/api/auth/password-reset/request",
        None,
        &[
            ("origin", "https://untrusted-origin-marker.example"),
            ("host", "spoofed-host.example"),
            ("x-forwarded-host", "spoofed-xfh.example"),
        ],
        Some(json!({ "identifier": "nina.viewer@acme.example" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "reset request failed: {reset_body}");
    {
        let msgs = captured.lock().await;
        assert_eq!(msgs.len(), 3);
        assert!(
            !msgs[2].data.contains("untrusted-origin-marker.example")
                && !msgs[2].data.contains("spoofed-host.example")
                && !msgs[2].data.contains("spoofed-xfh.example"),
            "password reset email must not contain untrusted origin or spoofed hosts: {}",
            msgs[2].data
        );
        assert!(msgs[2].data.contains("/reset-password/unbak_rst_"));
    }

    // 4. Duplicate Origin headers are rejected even when one matches allowed_origins.
    let (status, dup_body) = send_json_with_headers(
        &app,
        Method::POST,
        &format!("/api/users/invitations/{}/resend", created.invitation.id),
        Some(&admin_login.access_token),
        &[
            ("origin", "https://console.acme.example"),
            ("origin", "https://untrusted-origin-marker.example"),
        ],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "dup resend failed: {dup_body}");
    let dup_resent: CreateUserInvitationResponse =
        serde_json::from_value(dup_body).expect("parse dup resend");
    assert_eq!(
        dup_resent.invite_url, None,
        "duplicate Origin headers must be rejected"
    );

    // 5. Allowlisted Origin with mixed case and default port normalizes cleanly to absolute URL.
    let (status, ok_body) = send_json_with_origin(
        &app,
        Method::POST,
        &format!("/api/users/invitations/{}/resend", created.invitation.id),
        Some(&admin_login.access_token),
        "HTTPS://CONSOLE.ACME.EXAMPLE:443",
        None,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "allowlisted resend failed: {ok_body}"
    );
    let ok_resent: CreateUserInvitationResponse =
        serde_json::from_value(ok_body).expect("parse allowlisted resend");
    assert_eq!(
        ok_resent.invite_url.as_deref(),
        Some(format!("https://console.acme.example{}", ok_resent.invite_path).as_str()),
        "allowlisted Origin should produce a normalized absolute invite_url"
    );

    smtp_handle.abort();
}

#[tokio::test]
async fn public_url_takes_precedence_over_request_origin_headers() {
    let (smtp_addr, captured, smtp_handle) = spawn_mock_smtp_server().await;
    let store = Arc::new(InMemoryStore::new());
    let mut notif_cfg =
        NotificationDispatcherConfig::production(ProbePolicy::allow_loopback_for_tests());
    notif_cfg.allow_insecure_smtp_tls_for_tests = true;
    let app = build_router(
        AppState::new(store.clone())
            .with_allowed_origins(["https://cors-only.acme.example".to_owned()])
            .with_public_url("HTTPS://Console.Canonical.Example:443")
            .with_notification_config(notif_cfg),
    );
    let admin_pw = format!("pw-{}", Uuid::new_v4());
    bootstrap_admin(&store, "casey.admin", &admin_pw).await;

    let keys = fetch_pqc_keys(&app).await;
    let admin_login = login_user(&app, &keys, "casey.admin", &admin_pw).await;
    configure_mock_smtp(&app, &admin_login.access_token, smtp_addr.port()).await;

    let target_pw = format!("pw-{}", Uuid::new_v4());
    let (status, _) = send_json(
        &app,
        Method::POST,
        "/api/users",
        Some(&admin_login.access_token),
        Some(json!({
            "username": "omar.viewer",
            "display_name": "Omar Viewer",
            "email": "omar.viewer@acme.example",
            "password": target_pw,
            "roles": ["viewer"]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);

    // 1. Invite with untrusted Origin -> uses normalized public_url.
    let (status, body) = send_json_with_origin(
        &app,
        Method::POST,
        "/api/users/invitations",
        Some(&admin_login.access_token),
        "https://untrusted-origin-marker.example",
        Some(json!({
            "email": "bob.invitee@acme.example",
            "display_name": "Bob Invitee",
            "username": "bob.invitee",
            "roles": ["viewer"]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "invite failed: {body}");
    let created: CreateUserInvitationResponse =
        serde_json::from_value(body).expect("parse create resp");
    assert_eq!(
        created.invite_url.as_deref(),
        Some(format!("https://console.canonical.example{}", created.invite_path).as_str()),
    );

    // 2. Resend with allowlisted CORS Origin -> still prefers public_url.
    let (status, resend_body) = send_json_with_origin(
        &app,
        Method::POST,
        &format!("/api/users/invitations/{}/resend", created.invitation.id),
        Some(&admin_login.access_token),
        "https://cors-only.acme.example",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "resend failed: {resend_body}");
    let resent: CreateUserInvitationResponse =
        serde_json::from_value(resend_body).expect("parse resend resp");
    assert_eq!(
        resent.invite_url.as_deref(),
        Some(format!("https://console.canonical.example{}", resent.invite_path).as_str()),
    );

    // 3. Password reset without any Origin header -> still uses public_url.
    let (status, reset_body) = send_json(
        &app,
        Method::POST,
        "/api/auth/password-reset/request",
        None,
        Some(json!({ "identifier": "omar.viewer@acme.example" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "reset failed: {reset_body}");
    {
        let msgs = captured.lock().await;
        assert_eq!(msgs.len(), 3);
        let unfolded = msgs[2].data.replace("=\r\n", "").replace("=\n", "");
        assert!(
            unfolded.contains("https://console.canonical.example/reset-password/unbak_rst_"),
            "password reset email should use configured public_url: {unfolded}",
        );
    }

    smtp_handle.abort();
}
