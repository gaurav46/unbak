//! End-to-end OIDC SSO integration tests with a local mock OIDC identity provider.

#![forbid(unsafe_code)]
#![expect(clippy::expect_used)]

use std::collections::HashMap;
use std::ffi::OsString;
use std::sync::{Arc, Mutex};

use aws_lc_rs::rand::SystemRandom;
use aws_lc_rs::signature::{ECDSA_P256_SHA256_FIXED_SIGNING, EcdsaKeyPair, KeyPair};
use axum::extract::{Query, State};
use axum::http::{HeaderValue, Request, StatusCode, header};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use jiff::Timestamp;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::net::TcpListener;
use tower::ServiceExt as _;
use unbak_server::models::{
    AuthSource, CreateUserInvitationResponse, InvitationStatus, LoginResponse,
    OidcAdminConfigResponse, OidcStatusResponse, PasswordResetStatusResponse,
    RevokeUserInvitationResponse, Role, UpdateUserRequest, UserProfile,
};
use unbak_server::{
    AppState, AuthUser, InMemoryStore, MetadataStore, NewUser, OIDC_TX_COOKIE_NAME, OidcConfig,
    OidcEnvInput, OidcRuntime, PQC_TOKEN_PREFIX, build_router, hash_password_async, secret_string,
};

struct MockAuthCode {
    code_challenge: String,
    nonce: String,
    sub: String,
    email: String,
    name: String,
    groups: Vec<String>,
    override_nonce: Option<String>,
    tamper_signature: bool,
    wrong_aud: bool,
}

#[derive(Clone)]
struct MockIdpState {
    issuer: String,
    client_id: String,
    client_secret: String,
    keypair: Arc<EcdsaKeyPair>,
    kid: String,
    jwk_x: String,
    jwk_y: String,
    codes: Arc<Mutex<HashMap<String, MockAuthCode>>>,
    next_groups: Arc<Mutex<Vec<String>>>,
    next_override_nonce: Arc<Mutex<Option<String>>>,
    next_tamper_signature: Arc<Mutex<bool>>,
    next_wrong_aud: Arc<Mutex<bool>>,
    reject_pkce: Arc<Mutex<bool>>,
}

impl MockIdpState {
    fn new(issuer: String, client_id: String, client_secret: String) -> Self {
        let rng = SystemRandom::new();
        let pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng)
            .expect("generate P-256 keypair");
        let keypair = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, pkcs8.as_ref())
            .expect("load P-256 keypair");
        let pub_bytes = keypair.public_key().as_ref();
        assert_eq!(pub_bytes.len(), 65);
        assert_eq!(pub_bytes[0], 0x04);
        let jwk_x = URL_SAFE_NO_PAD.encode(&pub_bytes[1..33]);
        let jwk_y = URL_SAFE_NO_PAD.encode(&pub_bytes[33..65]);
        Self {
            issuer,
            client_id,
            client_secret,
            keypair: Arc::new(keypair),
            kid: "test-es256-key-1".to_owned(),
            jwk_x,
            jwk_y,
            codes: Arc::new(Mutex::new(HashMap::new())),
            next_groups: Arc::new(Mutex::new(vec!["corp-admins".to_owned()])),
            next_override_nonce: Arc::new(Mutex::new(None)),
            next_tamper_signature: Arc::new(Mutex::new(false)),
            next_wrong_aud: Arc::new(Mutex::new(false)),
            reject_pkce: Arc::new(Mutex::new(false)),
        }
    }

    fn sign_id_token(&self, claims: &Value, tamper_signature: bool) -> String {
        let header = json!({
            "alg": "ES256",
            "typ": "JWT",
            "kid": self.kid,
        });
        let header_b64 = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&header).expect("header json"));
        let payload_b64 = URL_SAFE_NO_PAD.encode(serde_json::to_vec(claims).expect("payload json"));
        let signing_input = format!("{header_b64}.{payload_b64}");
        let rng = SystemRandom::new();
        let sig = self
            .keypair
            .sign(&rng, signing_input.as_bytes())
            .expect("sign JWT");
        let mut sig_bytes = sig.as_ref().to_vec();
        if tamper_signature {
            sig_bytes[0] ^= 0xff;
        }
        let sig_b64 = URL_SAFE_NO_PAD.encode(&sig_bytes);
        format!("{signing_input}.{sig_b64}")
    }
}

async fn idp_discovery(State(state): State<MockIdpState>) -> Json<Value> {
    Json(json!({
        "issuer": state.issuer,
        "authorization_endpoint": format!("{}/authorize", state.issuer),
        "token_endpoint": format!("{}/token", state.issuer),
        "jwks_uri": format!("{}/jwks", state.issuer),
    }))
}

async fn idp_jwks(State(state): State<MockIdpState>) -> Json<Value> {
    Json(json!({
        "keys": [{
            "kty": "EC",
            "crv": "P-256",
            "use": "sig",
            "alg": "ES256",
            "kid": state.kid,
            "x": state.jwk_x,
            "y": state.jwk_y,
        }]
    }))
}

#[derive(Deserialize)]
struct MockTokenBody {
    grant_type: String,
    code: String,
    client_id: String,
    client_secret: String,
    code_verifier: String,
}

async fn idp_token(State(state): State<MockIdpState>, body: String) -> (StatusCode, Json<Value>) {
    let parsed: HashMap<String, String> = reqwest::Url::parse(&format!("https://x.invalid?{body}"))
        .expect("parse form body")
        .query_pairs()
        .into_owned()
        .collect();
    let req = MockTokenBody {
        grant_type: parsed.get("grant_type").cloned().unwrap_or_default(),
        code: parsed.get("code").cloned().unwrap_or_default(),
        client_id: parsed.get("client_id").cloned().unwrap_or_default(),
        client_secret: parsed.get("client_secret").cloned().unwrap_or_default(),
        code_verifier: parsed.get("code_verifier").cloned().unwrap_or_default(),
    };
    if req.grant_type != "authorization_code"
        || req.client_id != state.client_id
        || req.client_secret != state.client_secret
    {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "invalid_client" })),
        );
    }

    let auth_code = state.codes.lock().expect("lock codes").remove(&req.code);
    let Some(entry) = auth_code else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid_grant" })),
        );
    };

    let computed_challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(req.code_verifier.as_bytes()));
    let force_reject_pkce = *state.reject_pkce.lock().expect("lock reject_pkce");
    if force_reject_pkce || computed_challenge != entry.code_challenge {
        return (
            StatusCode::BAD_REQUEST,
            Json(
                json!({ "error": "invalid_grant", "error_description": "PKCE verification failed" }),
            ),
        );
    }

    let now = Timestamp::now().as_second();
    let aud = if entry.wrong_aud {
        "different-client-id"
    } else {
        state.client_id.as_str()
    };
    let nonce = entry.override_nonce.unwrap_or(entry.nonce);
    let claims = json!({
        "iss": state.issuer,
        "sub": entry.sub,
        "aud": aud,
        "exp": now + 300,
        "iat": now,
        "nonce": nonce,
        "email": entry.email,
        "name": entry.name,
        "preferred_username": "alice.corp",
        "groups": entry.groups,
    });
    let id_token = state.sign_id_token(&claims, entry.tamper_signature);
    (
        StatusCode::OK,
        Json(json!({
            "access_token": "idp-access-token",
            "token_type": "Bearer",
            "id_token": id_token,
        })),
    )
}

#[derive(Deserialize)]
struct MockAuthorizeQuery {
    state: String,
    nonce: String,
    code_challenge: String,
    code_challenge_method: String,
}

async fn idp_authorize(
    State(state): State<MockIdpState>,
    Query(q): Query<MockAuthorizeQuery>,
) -> Json<Value> {
    assert_eq!(q.code_challenge_method, "S256");
    let code = format!("authcode-{}", uuid::Uuid::new_v4().simple());
    let groups = state.next_groups.lock().expect("lock groups").clone();
    let override_nonce = state
        .next_override_nonce
        .lock()
        .expect("lock nonce")
        .clone();
    let tamper_signature = *state.next_tamper_signature.lock().expect("lock tamper");
    let wrong_aud = *state.next_wrong_aud.lock().expect("lock aud");
    state.codes.lock().expect("lock codes").insert(
        code.clone(),
        MockAuthCode {
            code_challenge: q.code_challenge,
            nonce: q.nonce,
            sub: "idp-user-42".to_owned(),
            email: "alice@example.com".to_owned(),
            name: "Alice Example".to_owned(),
            groups,
            override_nonce,
            tamper_signature,
            wrong_aud,
        },
    );
    Json(json!({ "code": code, "state": q.state }))
}

async fn spawn_mock_idp() -> (String, MockIdpState) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind idp");
    let addr = listener.local_addr().expect("local addr");
    let issuer = format!("http://{addr}");
    let idp_state = MockIdpState::new(
        issuer.clone(),
        "unbak-test-client".to_owned(),
        "super-secret-oidc-client-secret".to_owned(),
    );
    let router = Router::new()
        .route("/.well-known/openid-configuration", get(idp_discovery))
        .route("/jwks", get(idp_jwks))
        .route("/authorize", get(idp_authorize))
        .route("/token", post(idp_token))
        .with_state(idp_state.clone());
    tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });
    (issuer, idp_state)
}

fn build_oidc_runtime(issuer: &str, require_sso_auth: bool) -> Arc<OidcRuntime> {
    let env = OidcEnvInput {
        enabled: Some(OsString::from("true")),
        issuer_url: Some(OsString::from(issuer)),
        client_id: Some(OsString::from("unbak-test-client")),
        client_secret: Some(OsString::from("super-secret-oidc-client-secret")),
        redirect_url: Some(OsString::from(
            "http://127.0.0.1:8080/api/auth/oidc/callback",
        )),
        scopes: Some(OsString::from("openid profile email groups")),
        groups_claim: Some(OsString::from("groups")),
        role_mapping_json: Some(OsString::from(
            r#"{"viewer":["corp-viewers"],"steward":["corp-stewards"],"admin":["corp-admins"]}"#,
        )),
        cookie_secure: Some(OsString::from("false")),
        legacy_cookie_secure: None,
        session_ttl_hours: Some(OsString::from("8")),
        legacy_session_ttl_hours: None,
        require_sso_auth: Some(OsString::from(if require_sso_auth {
            "true"
        } else {
            "false"
        })),
    };
    let config = OidcConfig::from_env_input(&env)
        .expect("valid oidc config")
        .expect("oidc enabled");
    Arc::new(OidcRuntime::new(config).expect("oidc runtime"))
}

fn extract_cookie_pair(resp: &axum::http::Response<axum::body::Body>) -> String {
    let set_cookie = resp
        .headers()
        .get(header::SET_COOKIE)
        .expect("Set-Cookie header")
        .to_str()
        .expect("utf8 cookie");
    let first = set_cookie.split(';').next().expect("cookie pair");
    assert!(first.starts_with(&format!("{OIDC_TX_COOKIE_NAME}=")));
    first.to_owned()
}

async fn run_authorize_and_idp(app: &Router, return_to: Option<&str>) -> (String, String, String) {
    let uri = match return_to {
        Some(path) => format!("/api/auth/oidc/authorize?return_to={path}"),
        None => "/api/auth/oidc/authorize".to_owned(),
    };
    let resp = app
        .clone()
        .oneshot(
            Request::get(&uri)
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("authorize resp");
    assert_eq!(resp.status(), StatusCode::FOUND);
    let cookie = extract_cookie_pair(&resp);
    let location = resp
        .headers()
        .get(header::LOCATION)
        .expect("location")
        .to_str()
        .expect("utf8")
        .to_owned();

    // Simulate browser visiting the IdP authorization endpoint.
    let idp_json: Value = reqwest::get(&location)
        .await
        .expect("call mock idp authorize")
        .json()
        .await
        .expect("idp authorize json");
    let code = idp_json["code"].as_str().expect("code").to_owned();
    let state = idp_json["state"].as_str().expect("state").to_owned();
    (code, state, cookie)
}

#[tokio::test]
async fn oidc_full_pkce_login_syncs_roles_issues_pqc_token_and_writes_audit() {
    let (issuer, idp) = spawn_mock_idp().await;
    let store = Arc::new(InMemoryStore::new());
    let oidc = build_oidc_runtime(&issuer, false);
    let app = build_router(AppState::new(store.clone()).with_oidc(oidc));

    // 1. Public status endpoint reports enabled=true.
    let status_resp = app
        .clone()
        .oneshot(
            Request::get("/api/auth/oidc/status")
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("status");
    assert_eq!(status_resp.status(), StatusCode::OK);
    let status_bytes = axum::body::to_bytes(status_resp.into_body(), usize::MAX)
        .await
        .expect("bytes");
    let status: OidcStatusResponse = serde_json::from_slice(&status_bytes).expect("status json");
    assert!(status.enabled);
    assert!(!status.require_sso_auth);

    // 2. Authorize + callback + one-time exchange provisions user with mapped `admin` role.
    let (code, state, cookie) = run_authorize_and_idp(&app, Some("/pipelines")).await;
    let cb_resp = app
        .clone()
        .oneshot(
            Request::get(format!("/api/auth/oidc/callback?code={code}&state={state}"))
                .header(header::COOKIE, &cookie)
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("callback");
    assert_eq!(cb_resp.status(), StatusCode::FOUND);
    let cb_location = cb_resp
        .headers()
        .get(header::LOCATION)
        .expect("callback location")
        .to_str()
        .expect("utf8");
    // Raw bearer token must NEVER appear in the redirect URL.
    assert!(!cb_location.contains(PQC_TOKEN_PREFIX));
    assert!(cb_location.starts_with("/auth/oidc/callback?"));
    let parsed_cb = reqwest::Url::parse(&format!("https://console.invalid{cb_location}"))
        .expect("parse callback url");
    let cb_params: HashMap<String, String> = parsed_cb.query_pairs().into_owned().collect();
    let exchange_code = cb_params.get("code").expect("exchange code");
    assert_eq!(
        cb_params.get("return_to").map(String::as_str),
        Some("/pipelines")
    );

    // 3. Exchange one-time code for LoginResponse with ML-DSA-65 token.
    let ex_resp = app
        .clone()
        .oneshot(
            Request::post("/api/auth/oidc/exchange")
                .header(header::CONTENT_TYPE, "application/json")
                .body(axum::body::Body::from(
                    serde_json::to_vec(&json!({ "code": exchange_code })).expect("json"),
                ))
                .expect("req"),
        )
        .await
        .expect("exchange");
    assert_eq!(ex_resp.status(), StatusCode::OK);
    let ex_bytes = axum::body::to_bytes(ex_resp.into_body(), usize::MAX)
        .await
        .expect("bytes");
    let login_resp: LoginResponse = serde_json::from_slice(&ex_bytes).expect("login resp");
    assert!(login_resp.access_token.starts_with(PQC_TOKEN_PREFIX));
    assert_eq!(login_resp.user.roles, vec!["admin".to_owned()]);
    assert_eq!(login_resp.user.email.as_deref(), Some("alice@example.com"));

    // Reusing the single-use exchange code must return 401.
    let replay_resp = app
        .clone()
        .oneshot(
            Request::post("/api/auth/oidc/exchange")
                .header(header::CONTENT_TYPE, "application/json")
                .body(axum::body::Body::from(
                    serde_json::to_vec(&json!({ "code": exchange_code })).expect("json"),
                ))
                .expect("req"),
        )
        .await
        .expect("replay");
    assert_eq!(replay_resp.status(), StatusCode::UNAUTHORIZED);

    // 4. Admin read-only config endpoint returns issuer/mappings without exposing client_secret.
    let cfg_resp = app
        .clone()
        .oneshot(
            Request::get("/api/auth/oidc/config")
                .header(
                    header::AUTHORIZATION,
                    HeaderValue::from_str(&format!("Bearer {}", login_resp.access_token))
                        .expect("auth header"),
                )
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("config");
    assert_eq!(cfg_resp.status(), StatusCode::OK);
    let cfg_bytes = axum::body::to_bytes(cfg_resp.into_body(), usize::MAX)
        .await
        .expect("bytes");
    let cfg_text = String::from_utf8(cfg_bytes.to_vec()).expect("utf8");
    assert!(!cfg_text.contains("super-secret-oidc-client-secret"));
    let cfg: OidcAdminConfigResponse = serde_json::from_slice(&cfg_bytes).expect("cfg json");
    assert!(cfg.enabled);
    assert_eq!(cfg.issuer_url.as_deref(), Some(issuer.as_str()));
    assert_eq!(
        cfg.role_mapping.get("data_steward"),
        Some(&vec!["corp-stewards".to_owned()])
    );

    // 5. Subsequent login with updated IdP groups syncs roles on the same user ID.
    *idp.next_groups.lock().expect("lock groups") =
        vec!["corp-viewers".to_owned(), "corp-stewards".to_owned()];
    let (code2, state2, cookie2) = run_authorize_and_idp(&app, None).await;
    let cb2 = app
        .clone()
        .oneshot(
            Request::get(format!(
                "/api/auth/oidc/callback?code={code2}&state={state2}"
            ))
            .header(header::COOKIE, &cookie2)
            .body(axum::body::Body::empty())
            .expect("req"),
        )
        .await
        .expect("cb2");
    assert_eq!(cb2.status(), StatusCode::FOUND);
    let cb2_loc = cb2
        .headers()
        .get(header::LOCATION)
        .expect("loc2")
        .to_str()
        .expect("utf8");
    let parsed_cb2 =
        reqwest::Url::parse(&format!("https://console.invalid{cb2_loc}")).expect("parse cb2");
    let code2_ex = parsed_cb2
        .query_pairs()
        .find(|(k, _)| k == "code")
        .expect("ex2")
        .1
        .into_owned();
    let ex2 = app
        .clone()
        .oneshot(
            Request::post("/api/auth/oidc/exchange")
                .header(header::CONTENT_TYPE, "application/json")
                .body(axum::body::Body::from(
                    serde_json::to_vec(&json!({ "code": code2_ex })).expect("json"),
                ))
                .expect("req"),
        )
        .await
        .expect("ex2");
    assert_eq!(ex2.status(), StatusCode::OK);
    let ex2_bytes = axum::body::to_bytes(ex2.into_body(), usize::MAX)
        .await
        .expect("bytes");
    let login2: LoginResponse = serde_json::from_slice(&ex2_bytes).expect("login2");
    assert_eq!(login2.user.id, login_resp.user.id);
    assert_eq!(
        login2.user.roles,
        vec!["viewer".to_owned(), "data_steward".to_owned()]
    );

    // 6. Verify hash-chained audit log recorded `auth.oidc.login` success events.
    let audit = store.list_audit(Default::default()).await.expect("audit");
    let oidc_events: Vec<_> = audit
        .entries
        .iter()
        .filter(|e| e.action == "auth.oidc.login")
        .collect();
    assert_eq!(oidc_events.len(), 2);
    assert!(
        oidc_events
            .iter()
            .all(|e| e.metadata["outcome"] == "success")
    );
}

fn assert_oidc_error_redirect(
    resp: &axum::response::Response,
    expected_code: &str,
    expected_return_to: Option<&str>,
    expect_clear_cookie: bool,
) {
    assert_eq!(resp.status(), StatusCode::FOUND);
    assert_eq!(
        resp.headers()
            .get(header::CACHE_CONTROL)
            .and_then(|v| v.to_str().ok()),
        Some("no-store")
    );
    let location = resp
        .headers()
        .get(header::LOCATION)
        .expect("redirect location")
        .to_str()
        .expect("utf8 location");
    assert!(
        location.starts_with("/auth/oidc/callback?"),
        "unexpected redirect location: {location}"
    );
    let parsed = reqwest::Url::parse(&format!("https://placeholder.invalid{location}"))
        .expect("parse redirect location");
    let query_map: HashMap<String, String> = parsed.query_pairs().into_owned().collect();
    assert_eq!(
        query_map.get("error_code").map(String::as_str),
        Some(expected_code)
    );
    assert_eq!(
        query_map.get("return_to").map(String::as_str),
        expected_return_to
    );
    assert!(!query_map.contains_key("error"));
    assert!(!query_map.contains_key("error_description"));

    let set_cookie = resp
        .headers()
        .get(header::SET_COOKIE)
        .and_then(|v| v.to_str().ok());
    if expect_clear_cookie {
        let cookie_str = set_cookie.expect("expected Set-Cookie clearing tx cookie");
        assert!(cookie_str.starts_with(&format!("{OIDC_TX_COOKIE_NAME}=;")));
        assert!(cookie_str.contains("Max-Age=0"));
    } else {
        assert!(set_cookie.is_none());
    }
}

#[tokio::test]
async fn oidc_rejects_invalid_state_nonce_pkce_and_signature_with_error_redirect_and_audit() {
    let (issuer, idp) = spawn_mock_idp().await;
    let store = Arc::new(InMemoryStore::new());
    let oidc = build_oidc_runtime(&issuer, false);
    let app = build_router(AppState::new(store.clone()).with_oidc(oidc));

    // 1. Invalid state redirects with session_expired and clears tx cookie.
    let bad_state = app
        .clone()
        .oneshot(
            Request::get("/api/auth/oidc/callback?code=abc&state=bogus-state")
                .header(header::COOKIE, format!("{OIDC_TX_COOKIE_NAME}=bogus"))
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("bad state");
    assert_oidc_error_redirect(&bad_state, "session_expired", None, true);

    // 2. Invalid nonce redirects with provider_error, preserves return_to, and clears tx cookie.
    *idp.next_override_nonce.lock().expect("lock") = Some("wrong-nonce".to_owned());
    let (code, state, cookie) = run_authorize_and_idp(&app, Some("/pipelines")).await;
    let bad_nonce = app
        .clone()
        .oneshot(
            Request::get(format!("/api/auth/oidc/callback?code={code}&state={state}"))
                .header(header::COOKIE, &cookie)
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("bad nonce");
    assert_oidc_error_redirect(&bad_nonce, "provider_error", Some("/pipelines"), true);
    *idp.next_override_nonce.lock().expect("lock") = None;

    // 3. Invalid ID token signature redirects with provider_error.
    *idp.next_tamper_signature.lock().expect("lock") = true;
    let (code, state, cookie) = run_authorize_and_idp(&app, None).await;
    let bad_sig = app
        .clone()
        .oneshot(
            Request::get(format!("/api/auth/oidc/callback?code={code}&state={state}"))
                .header(header::COOKIE, &cookie)
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("bad sig");
    assert_oidc_error_redirect(&bad_sig, "provider_error", None, true);
    *idp.next_tamper_signature.lock().expect("lock") = false;

    // 4. PKCE verifier rejection at token endpoint redirects with provider_error.
    *idp.reject_pkce.lock().expect("lock") = true;
    let (code, state, cookie) = run_authorize_and_idp(&app, None).await;
    let bad_pkce = app
        .clone()
        .oneshot(
            Request::get(format!("/api/auth/oidc/callback?code={code}&state={state}"))
                .header(header::COOKIE, &cookie)
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("bad pkce");
    assert_oidc_error_redirect(&bad_pkce, "provider_error", None, true);

    // All 4 rejections must be recorded in the hash-chained audit log as `auth.oidc.login` rejected.
    let audit = store.list_audit(Default::default()).await.expect("audit");
    let rejected: Vec<_> = audit
        .entries
        .iter()
        .filter(|e| e.action == "auth.oidc.login" && e.metadata["outcome"] == "rejected")
        .collect();
    assert_eq!(rejected.len(), 4);
}

#[tokio::test]
async fn oidc_authorize_redirects_on_disabled_and_discovery_failure() {
    // 1. OIDC disabled on authorize and callback redirects with sso_disabled.
    let store = Arc::new(InMemoryStore::new());
    let disabled_app = build_router(AppState::new(store.clone()));

    let auth_disabled = disabled_app
        .clone()
        .oneshot(
            Request::get("/api/auth/oidc/authorize?return_to=%2Fpolicies")
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("authorize disabled");
    assert_oidc_error_redirect(&auth_disabled, "sso_disabled", Some("/policies"), false);

    // Open redirect and /auth/ return_to values are dropped on error redirects.
    let open_redirect = disabled_app
        .clone()
        .oneshot(
            Request::get("/api/auth/oidc/authorize?return_to=//evil.example")
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("open redirect");
    assert_oidc_error_redirect(&open_redirect, "sso_disabled", None, false);

    let auth_prefix_redirect = disabled_app
        .clone()
        .oneshot(
            Request::get("/api/auth/oidc/authorize?return_to=%2Fauth%2Foidc%2Fcallback")
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("auth prefix redirect");
    assert_oidc_error_redirect(&auth_prefix_redirect, "sso_disabled", None, false);

    let cb_disabled = disabled_app
        .clone()
        .oneshot(
            Request::get("/api/auth/oidc/callback?code=x&state=y")
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("callback disabled");
    assert_oidc_error_redirect(&cb_disabled, "sso_disabled", None, true);
    let default_clear_cookie = cb_disabled
        .headers()
        .get(header::SET_COOKIE)
        .and_then(|v| v.to_str().ok())
        .expect("clear cookie");
    assert!(
        default_clear_cookie.contains("; Secure"),
        "disabled OIDC callback should default to Secure cookie clearing: {default_clear_cookie}"
    );

    // Explicit HTTP proxy or HTTP public_url omits `; Secure`, while HTTPS public_url emits it.
    let cb_disabled_http_proxy = disabled_app
        .clone()
        .oneshot(
            Request::get("/api/auth/oidc/callback?code=x&state=y")
                .header("x-forwarded-proto", "http")
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("callback disabled http proxy");
    assert_oidc_error_redirect(&cb_disabled_http_proxy, "sso_disabled", None, true);
    let http_proxy_clear_cookie = cb_disabled_http_proxy
        .headers()
        .get(header::SET_COOKIE)
        .and_then(|v| v.to_str().ok())
        .expect("clear cookie");
    assert!(!http_proxy_clear_cookie.contains("; Secure"));

    let https_disabled_app =
        build_router(AppState::new(store.clone()).with_public_url("https://console.example.com"));
    let cb_disabled_https = https_disabled_app
        .oneshot(
            Request::get("/api/auth/oidc/callback?code=x&state=y")
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("callback disabled https");
    assert_eq!(cb_disabled_https.status(), StatusCode::FOUND);
    let https_clear_cookie = cb_disabled_https
        .headers()
        .get(header::SET_COOKIE)
        .and_then(|v| v.to_str().ok())
        .expect("clear cookie");
    assert!(https_clear_cookie.contains("; Secure"));

    // 2. Discovery failure on authorize redirects with provider_error and writes rejected audit.
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let dead_port = listener.local_addr().expect("addr").port();
    drop(listener);
    let broken_oidc = build_oidc_runtime(&format!("http://127.0.0.1:{dead_port}"), false);
    let broken_app = build_router(AppState::new(store.clone()).with_oidc(broken_oidc));

    let discovery_fail = broken_app
        .oneshot(
            Request::get("/api/auth/oidc/authorize?return_to=%2Fusers")
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("discovery fail");
    assert_oidc_error_redirect(&discovery_fail, "provider_error", Some("/users"), false);

    let audit = store.list_audit(Default::default()).await.expect("audit");
    assert!(
        audit
            .entries
            .iter()
            .any(|e| e.action == "auth.oidc.login" && e.metadata["outcome"] == "rejected")
    );
}

#[tokio::test]
async fn oidc_callback_maps_consent_cookie_role_and_deactivated_errors() {
    let (issuer, idp) = spawn_mock_idp().await;
    let store = Arc::new(InMemoryStore::new());
    let oidc = build_oidc_runtime(&issuer, false);
    let app = build_router(AppState::new(store.clone()).with_oidc(oidc));

    // 1. IdP error=access_denied -> consent_canceled, return_to preserved, tx cookie cleared.
    let (_code, state, cookie) = run_authorize_and_idp(&app, Some("/catalog")).await;
    let denied = app
        .clone()
        .oneshot(
            Request::get(format!(
                "/api/auth/oidc/callback?error=access_denied&error_description=user+clicked+cancel&state={state}"
            ))
            .header(header::COOKIE, &cookie)
            .body(axum::body::Body::empty())
            .expect("req"),
        )
        .await
        .expect("denied");
    assert_oidc_error_redirect(&denied, "consent_canceled", Some("/catalog"), true);

    // 2. Missing transaction cookie -> session_expired, tx cookie cleared.
    let (code, state, _cookie) = run_authorize_and_idp(&app, Some("/catalog")).await;
    let missing_cookie = app
        .clone()
        .oneshot(
            Request::get(format!("/api/auth/oidc/callback?code={code}&state={state}"))
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("missing cookie");
    assert_oidc_error_redirect(&missing_cookie, "session_expired", None, true);

    // 3. Unmapped IdP groups -> role_mapping_missing, return_to preserved, tx cookie cleared.
    *idp.next_groups.lock().expect("lock") = vec!["unmapped-team".to_owned()];
    let (code, state, cookie) = run_authorize_and_idp(&app, Some("/policies")).await;
    let no_role = app
        .clone()
        .oneshot(
            Request::get(format!("/api/auth/oidc/callback?code={code}&state={state}"))
                .header(header::COOKIE, &cookie)
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("no role");
    assert_oidc_error_redirect(&no_role, "role_mapping_missing", Some("/policies"), true);
    *idp.next_groups.lock().expect("lock") = vec!["corp-admins".to_owned()];

    // 4. Deactivated OIDC user -> account_disabled, return_to preserved, tx cookie cleared.
    let (code, state, cookie) = run_authorize_and_idp(&app, None).await;
    let ok_cb = app
        .clone()
        .oneshot(
            Request::get(format!("/api/auth/oidc/callback?code={code}&state={state}"))
                .header(header::COOKIE, &cookie)
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("first login");
    assert_eq!(ok_cb.status(), StatusCode::FOUND);
    let users = store.list_users().await.expect("list users");
    let oidc_user = users.into_iter().next().expect("provisioned oidc user");
    let admin_hash = hash_password_async(secret_string("admin-pass-12345"))
        .await
        .expect("hash");
    let admin = store
        .create_user(NewUser {
            username: "local-admin".to_owned(),
            display_name: "Local Admin".to_owned(),
            password_hash: admin_hash,
            roles: vec![Role::Admin],
        })
        .await
        .expect("create admin");
    store
        .update_user(
            &AuthUser::interactive(admin),
            oidc_user.id,
            UpdateUserRequest {
                display_name: None,
                email: None,
                active: Some(false),
                roles: None,
                permission_overrides: None,
            },
        )
        .await
        .expect("deactivate oidc user");

    let (code, state, cookie) = run_authorize_and_idp(&app, Some("/users")).await;
    let disabled_user_cb = app
        .clone()
        .oneshot(
            Request::get(format!("/api/auth/oidc/callback?code={code}&state={state}"))
                .header(header::COOKIE, &cookie)
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("disabled user cb");
    assert_oidc_error_redirect(&disabled_user_cb, "account_disabled", Some("/users"), true);

    // 5. POST /api/auth/oidc/exchange continues to return structured JSON 401 on invalid code.
    let bad_exchange = app
        .oneshot(
            Request::post("/api/auth/oidc/exchange")
                .header(header::CONTENT_TYPE, "application/json")
                .body(axum::body::Body::from(
                    r#"{"code":"invalid-exchange-code"}"#,
                ))
                .expect("req"),
        )
        .await
        .expect("bad exchange");
    assert_eq!(bad_exchange.status(), StatusCode::UNAUTHORIZED);
    let body_bytes = axum::body::to_bytes(bad_exchange.into_body(), 16_384)
        .await
        .expect("body");
    let body_json: Value = serde_json::from_slice(&body_bytes).expect("json error envelope");
    assert_eq!(body_json["error"]["code"], "unauthorized");

    // All 4 callback rejections must be audited.
    let audit = store.list_audit(Default::default()).await.expect("audit");
    let rejected_count = audit
        .entries
        .iter()
        .filter(|e| e.action == "auth.oidc.login" && e.metadata["outcome"] == "rejected")
        .count();
    assert_eq!(rejected_count, 4);
}

#[tokio::test]
async fn oidc_callback_revokes_minted_session_when_exchange_code_storage_fails() {
    let (issuer, _idp) = spawn_mock_idp().await;
    let store = Arc::new(InMemoryStore::new());
    let oidc = Arc::new(build_oidc_runtime(&issuer, false));
    let app = build_router(AppState::new(store.clone()).with_oidc(Arc::clone(&oidc)));

    // Complete authorization before saturating the exchange-code table.
    let (code, state, cookie) = run_authorize_and_idp(&app, Some("/pipelines")).await;

    let filler_hash = hash_password_async(secret_string("filler-pass-12345"))
        .await
        .expect("hash");
    let filler_user = store
        .create_user(NewUser {
            username: "exchange-filler".to_owned(),
            display_name: "Exchange Filler".to_owned(),
            password_hash: filler_hash,
            roles: vec![Role::Viewer],
        })
        .await
        .expect("create filler user");
    loop {
        let filler = LoginResponse {
            access_token: "filler-placeholder".to_owned(),
            token_type: "Bearer".to_owned(),
            expires_at: Timestamp::now(),
            pqc_transport: "oidc-pkce-s256".to_owned(),
            token_signature_algorithm: "ML-DSA-65".to_owned(),
            user: filler_user.clone(),
        };
        if oidc.store_exchange_code(filler).is_err() {
            break;
        }
    }

    let resp = app
        .oneshot(
            Request::get(format!("/api/auth/oidc/callback?code={code}&state={state}"))
                .header(header::COOKIE, &cookie)
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("callback");
    assert_oidc_error_redirect(&resp, "rate_limited", Some("/pipelines"), true);

    let oidc_user = store
        .list_users()
        .await
        .expect("list users")
        .into_iter()
        .find(|u| u.id != filler_user.id)
        .expect("provisioned oidc user");
    let probe_hash: [u8; 32] = Sha256::digest(b"oidc-rollback-session-probe").into();
    let active_sessions = store
        .list_user_sessions(oidc_user.id, &probe_hash)
        .await
        .expect("list user sessions");
    assert!(
        active_sessions.is_empty(),
        "newly minted session must be revoked when store_exchange_code fails"
    );
}

#[tokio::test]
async fn require_sso_auth_blocks_human_password_login_but_allows_worker_service_account() {
    let (issuer, _idp) = spawn_mock_idp().await;
    let store = Arc::new(InMemoryStore::new());

    let admin_hash = hash_password_async(secret_string("admin-pass-12345"))
        .await
        .expect("hash");
    store
        .create_user(NewUser {
            username: "admin".to_owned(),
            display_name: "Admin".to_owned(),
            password_hash: admin_hash,
            roles: vec![Role::Admin],
        })
        .await
        .expect("create admin");

    let worker_hash = hash_password_async(secret_string("worker-pass-12345"))
        .await
        .expect("hash");
    let worker = store
        .create_user(NewUser {
            username: "worker".to_owned(),
            display_name: "Worker".to_owned(),
            password_hash: worker_hash,
            roles: vec![Role::Operator],
        })
        .await
        .expect("create worker");
    store
        .mark_service_account(worker.id)
        .await
        .expect("mark worker");

    let oidc = build_oidc_runtime(&issuer, true);
    let app = build_router(AppState::new(store).with_oidc(oidc));

    // Human local password login is blocked with 403 Forbidden.
    let human_resp = app
        .clone()
        .oneshot(
            Request::post("/api/auth/login")
                .header(header::CONTENT_TYPE, "application/json")
                .body(axum::body::Body::from(
                    serde_json::to_vec(&json!({
                        "username": "admin",
                        "password": "admin-pass-12345"
                    }))
                    .expect("json"),
                ))
                .expect("req"),
        )
        .await
        .expect("human login");
    assert_eq!(human_resp.status(), StatusCode::FORBIDDEN);

    // Worker service account continues to authenticate cleanly.
    let worker_resp = app
        .clone()
        .oneshot(
            Request::post("/api/auth/login")
                .header(header::CONTENT_TYPE, "application/json")
                .body(axum::body::Body::from(
                    serde_json::to_vec(&json!({
                        "username": "worker",
                        "password": "worker-pass-12345"
                    }))
                    .expect("json"),
                ))
                .expect("req"),
        )
        .await
        .expect("worker login");
    assert_eq!(worker_resp.status(), StatusCode::OK);
}

#[tokio::test]
async fn oidc_provisioned_user_cannot_bypass_sso_via_password_reset_or_local_login() {
    let (issuer, _idp) = spawn_mock_idp().await;
    let store = Arc::new(InMemoryStore::new());

    // Seed a local admin account to exercise admin password reset and SMTP configuration.
    let admin_hash = hash_password_async(secret_string("AdminPass!20260101"))
        .await
        .expect("hash admin");
    store
        .create_user(NewUser {
            username: "local.admin".to_owned(),
            display_name: "Local Admin".to_owned(),
            password_hash: admin_hash,
            roles: vec![Role::Admin],
        })
        .await
        .expect("create admin");

    // Default mode: UNBAK_OIDC_REQUIRE_SSO_AUTH=false.
    let oidc = build_oidc_runtime(&issuer, false);
    let app = build_router(AppState::new(store.clone()).with_oidc(oidc));

    // 1. Provision an OIDC user via authorize + callback + exchange.
    let (code, state, cookie) = run_authorize_and_idp(&app, None).await;
    let cb_resp = app
        .clone()
        .oneshot(
            Request::get(format!("/api/auth/oidc/callback?code={code}&state={state}"))
                .header(header::COOKIE, &cookie)
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("callback");
    assert_eq!(cb_resp.status(), StatusCode::FOUND);
    let cb_location = cb_resp
        .headers()
        .get(header::LOCATION)
        .expect("location")
        .to_str()
        .expect("utf8");
    let parsed_cb = reqwest::Url::parse(&format!("https://console.invalid{cb_location}"))
        .expect("parse callback url");
    let cb_params: HashMap<String, String> = parsed_cb.query_pairs().into_owned().collect();
    let exchange_code = cb_params.get("code").expect("exchange code");

    let ex_resp = app
        .clone()
        .oneshot(
            Request::post("/api/auth/oidc/exchange")
                .header(header::CONTENT_TYPE, "application/json")
                .body(axum::body::Body::from(
                    serde_json::to_vec(&json!({ "code": exchange_code })).expect("json"),
                ))
                .expect("req"),
        )
        .await
        .expect("exchange");
    assert_eq!(ex_resp.status(), StatusCode::OK);
    let ex_bytes = axum::body::to_bytes(ex_resp.into_body(), usize::MAX)
        .await
        .expect("bytes");
    let oidc_login: LoginResponse = serde_json::from_slice(&ex_bytes).expect("login json");
    let oidc_user_id = oidc_login.user.id;
    let oidc_username = oidc_login.user.username.clone();
    let oidc_email = oidc_login
        .user
        .email
        .clone()
        .expect("OIDC user should have email");

    // Log in as local admin (local accounts still work when require_sso_auth=false).
    let admin_login_resp = app
        .clone()
        .oneshot(
            Request::post("/api/auth/login")
                .header(header::CONTENT_TYPE, "application/json")
                .body(axum::body::Body::from(
                    serde_json::to_vec(&json!({
                        "username": "local.admin",
                        "password": "AdminPass!20260101"
                    }))
                    .expect("json"),
                ))
                .expect("req"),
        )
        .await
        .expect("admin login");
    assert_eq!(admin_login_resp.status(), StatusCode::OK);
    let admin_login_bytes = axum::body::to_bytes(admin_login_resp.into_body(), usize::MAX)
        .await
        .expect("bytes");
    let admin_login: LoginResponse =
        serde_json::from_slice(&admin_login_bytes).expect("admin login json");

    // Verify auth provenance on login responses, GET /api/auth/me, and GET /api/users.
    assert_eq!(oidc_login.user.auth_source, AuthSource::Oidc);
    assert_eq!(oidc_login.user.sso_issuer.as_deref(), Some(issuer.as_str()));
    assert_eq!(admin_login.user.auth_source, AuthSource::Local);
    assert_eq!(admin_login.user.sso_issuer, None);

    let oidc_me_resp = app
        .clone()
        .oneshot(
            Request::get("/api/auth/me")
                .header(
                    header::AUTHORIZATION,
                    format!("Bearer {}", oidc_login.access_token),
                )
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("oidc /api/auth/me");
    assert_eq!(oidc_me_resp.status(), StatusCode::OK);
    let oidc_me_bytes = axum::body::to_bytes(oidc_me_resp.into_body(), usize::MAX)
        .await
        .expect("bytes");
    let oidc_me_raw = String::from_utf8(oidc_me_bytes.to_vec()).expect("utf8");
    assert!(
        !oidc_me_raw.contains("idp-sub-"),
        "raw OIDC subject identifier must never be exposed on UserProfile"
    );
    let oidc_me: UserProfile = serde_json::from_str(&oidc_me_raw).expect("parse oidc me");
    assert_eq!(oidc_me.auth_source, AuthSource::Oidc);
    assert_eq!(oidc_me.sso_issuer.as_deref(), Some(issuer.as_str()));

    let local_me_resp = app
        .clone()
        .oneshot(
            Request::get("/api/auth/me")
                .header(
                    header::AUTHORIZATION,
                    format!("Bearer {}", admin_login.access_token),
                )
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("local /api/auth/me");
    assert_eq!(local_me_resp.status(), StatusCode::OK);
    let local_me_bytes = axum::body::to_bytes(local_me_resp.into_body(), usize::MAX)
        .await
        .expect("bytes");
    let local_me_val: Value = serde_json::from_slice(&local_me_bytes).expect("parse local me val");
    assert_eq!(local_me_val["auth_source"], "local");
    assert!(local_me_val.get("sso_issuer").is_none());

    let users_resp = app
        .clone()
        .oneshot(
            Request::get("/api/users")
                .header(
                    header::AUTHORIZATION,
                    format!("Bearer {}", admin_login.access_token),
                )
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("GET /api/users");
    assert_eq!(users_resp.status(), StatusCode::OK);
    let users_bytes = axum::body::to_bytes(users_resp.into_body(), usize::MAX)
        .await
        .expect("bytes");
    let users_list: Vec<UserProfile> = serde_json::from_slice(&users_bytes).expect("parse users");
    let listed_oidc = users_list
        .iter()
        .find(|u| u.id == oidc_user_id)
        .expect("OIDC user present in GET /api/users");
    assert_eq!(listed_oidc.auth_source, AuthSource::Oidc);
    assert_eq!(listed_oidc.sso_issuer.as_deref(), Some(issuer.as_str()));
    let listed_local = users_list
        .iter()
        .find(|u| u.id == admin_login.user.id)
        .expect("local admin present in GET /api/users");
    assert_eq!(listed_local.auth_source, AuthSource::Local);
    assert_eq!(listed_local.sso_issuer, None);

    // Configure SMTP so POST /api/auth/password-reset/request runs its user lookup path.
    let smtp_resp = app
        .clone()
        .oneshot(
            Request::put("/api/notifications/smtp")
                .header(header::CONTENT_TYPE, "application/json")
                .header(
                    header::AUTHORIZATION,
                    format!("Bearer {}", admin_login.access_token),
                )
                .body(axum::body::Body::from(
                    serde_json::to_vec(&json!({
                        "host": "127.0.0.1",
                        "port": 2525,
                        "tls_mode": "starttls",
                        "from_address": "noreply@unbak.local"
                    }))
                    .expect("json"),
                ))
                .expect("req"),
        )
        .await
        .expect("configure smtp");
    assert_eq!(smtp_resp.status(), StatusCode::OK);

    // 2. Request self-service password reset for the OIDC account (by email and by username):
    //    returns uniform 200 anti-enumeration response, but creates 0 audit entries.
    for identifier in [&oidc_email, &oidc_username] {
        let reset_req_resp = app
            .clone()
            .oneshot(
                Request::post("/api/auth/password-reset/request")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(axum::body::Body::from(
                        serde_json::to_vec(&json!({ "identifier": identifier })).expect("json"),
                    ))
                    .expect("req"),
            )
            .await
            .expect("password reset request");
        assert_eq!(reset_req_resp.status(), StatusCode::OK);
    }
    let audit = store.list_audit(Default::default()).await.expect("audit");
    let reset_req_events: Vec<_> = audit
        .entries
        .iter()
        .filter(|e| e.action == "auth.password_reset.request")
        .collect();
    assert!(
        reset_req_events.is_empty(),
        "expected 0 auth.password_reset.request audit entries for OIDC user, found {}",
        reset_req_events.len()
    );

    // 3. Admin password reset against the OIDC user fails with 403 Forbidden.
    let admin_reset_resp = app
        .clone()
        .oneshot(
            Request::post(format!("/api/users/{oidc_user_id}/reset-password"))
                .header(header::CONTENT_TYPE, "application/json")
                .header(
                    header::AUTHORIZATION,
                    format!("Bearer {}", admin_login.access_token),
                )
                .body(axum::body::Body::from(
                    serde_json::to_vec(&json!({
                        "password": "InertTestPassword!2026"
                    }))
                    .expect("json"),
                ))
                .expect("req"),
        )
        .await
        .expect("admin reset password");
    assert_eq!(admin_reset_resp.status(), StatusCode::FORBIDDEN);

    // 4. Local password login for the OIDC user fails with 401 Unauthorized.
    let oidc_local_login_resp = app
        .clone()
        .oneshot(
            Request::post("/api/auth/login")
                .header(header::CONTENT_TYPE, "application/json")
                .body(axum::body::Body::from(
                    serde_json::to_vec(&json!({
                        "username": oidc_username,
                        "password": "InertTestPassword!2026"
                    }))
                    .expect("json"),
                ))
                .expect("req"),
        )
        .await
        .expect("oidc local login");
    assert_eq!(oidc_local_login_resp.status(), StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn require_sso_auth_blocks_human_password_change_but_allows_service_account_and_non_sso_mode()
{
    let (issuer, _idp) = spawn_mock_idp().await;
    let store = Arc::new(InMemoryStore::new());

    let human_initial_pw = "HumanPass!20260101";
    let human_rotated_pw = "HumanRotated!20260102";
    let worker_initial_pw = "WorkerPass!20260101";
    let worker_rotated_pw = "WorkerRotated!20260102";

    let human = store
        .create_user(NewUser {
            username: "local.human".to_owned(),
            display_name: "Local Human".to_owned(),
            password_hash: hash_password_async(secret_string(human_initial_pw))
                .await
                .expect("hash human"),
            roles: vec![Role::Admin],
        })
        .await
        .expect("create human");

    let worker = store
        .create_user(NewUser {
            username: "worker.svc".to_owned(),
            display_name: "Worker Service".to_owned(),
            password_hash: hash_password_async(secret_string(worker_initial_pw))
                .await
                .expect("hash worker"),
            roles: vec![Role::Operator],
        })
        .await
        .expect("create worker");
    store
        .mark_service_account(worker.id)
        .await
        .expect("mark worker");

    // Pre-existing interactive session for the local human account before SSO-only mode is enabled.
    let expires_at =
        Timestamp::from_second(Timestamp::now().as_second() + 3600).expect("valid expires_at");
    let human_session = store
        .mint_pqc_session_token_with_metadata(
            human.id,
            "session",
            expires_at,
            unbak_server::store::SessionClientMetadata::default(),
        )
        .await
        .expect("mint human session");

    let store_dyn: Arc<dyn MetadataStore> = store.clone();
    let app_sso_only =
        build_router(AppState::new(store_dyn.clone()).with_oidc(build_oidc_runtime(&issuer, true)));

    // 1. With UNBAK_OIDC_REQUIRE_SSO_AUTH=true, local human password change is rejected with 403.
    let human_change_sso_resp = app_sso_only
        .clone()
        .oneshot(
            Request::post("/api/auth/change-password")
                .header(header::CONTENT_TYPE, "application/json")
                .header(
                    header::AUTHORIZATION,
                    format!("Bearer {}", human_session.expose_secret().as_str()),
                )
                .body(axum::body::Body::from(
                    serde_json::to_vec(&json!({
                        "current_password": human_initial_pw,
                        "new_password": human_rotated_pw,
                        "revoke_api_tokens": false,
                    }))
                    .expect("json"),
                ))
                .expect("req"),
        )
        .await
        .expect("human change password under sso-only");
    assert_eq!(human_change_sso_resp.status(), StatusCode::FORBIDDEN);

    // Human password must remain unchanged.
    store
        .authenticate_password("local.human", secret_string(human_initial_pw))
        .await
        .expect("human initial password must still be valid");

    // 2. Service account can still sign in and rotate its password under UNBAK_OIDC_REQUIRE_SSO_AUTH=true.
    let worker_login_resp = app_sso_only
        .clone()
        .oneshot(
            Request::post("/api/auth/login")
                .header(header::CONTENT_TYPE, "application/json")
                .body(axum::body::Body::from(
                    serde_json::to_vec(&json!({
                        "username": "worker.svc",
                        "password": worker_initial_pw,
                    }))
                    .expect("json"),
                ))
                .expect("req"),
        )
        .await
        .expect("worker login");
    assert_eq!(worker_login_resp.status(), StatusCode::OK);
    let worker_login_bytes = axum::body::to_bytes(worker_login_resp.into_body(), usize::MAX)
        .await
        .expect("bytes");
    let worker_login: LoginResponse =
        serde_json::from_slice(&worker_login_bytes).expect("worker login json");

    let worker_change_resp = app_sso_only
        .clone()
        .oneshot(
            Request::post("/api/auth/change-password")
                .header(header::CONTENT_TYPE, "application/json")
                .header(
                    header::AUTHORIZATION,
                    format!("Bearer {}", worker_login.access_token),
                )
                .body(axum::body::Body::from(
                    serde_json::to_vec(&json!({
                        "current_password": worker_initial_pw,
                        "new_password": worker_rotated_pw,
                        "revoke_api_tokens": false,
                    }))
                    .expect("json"),
                ))
                .expect("req"),
        )
        .await
        .expect("worker change password");
    assert_eq!(worker_change_resp.status(), StatusCode::OK);

    // 3. When UNBAK_OIDC_REQUIRE_SSO_AUTH=false, local human interactive session can change password.
    let app_sso_optional =
        build_router(AppState::new(store_dyn).with_oidc(build_oidc_runtime(&issuer, false)));
    let human_change_ok_resp = app_sso_optional
        .clone()
        .oneshot(
            Request::post("/api/auth/change-password")
                .header(header::CONTENT_TYPE, "application/json")
                .header(
                    header::AUTHORIZATION,
                    format!("Bearer {}", human_session.expose_secret().as_str()),
                )
                .body(axum::body::Body::from(
                    serde_json::to_vec(&json!({
                        "current_password": human_initial_pw,
                        "new_password": human_rotated_pw,
                        "revoke_api_tokens": false,
                    }))
                    .expect("json"),
                ))
                .expect("req"),
        )
        .await
        .expect("human change password when sso-only disabled");
    assert_eq!(human_change_ok_resp.status(), StatusCode::OK);
}

#[tokio::test]
async fn require_sso_auth_blocks_invite_create_resend_validate_accept_but_allows_revoke() {
    let (issuer, _idp) = spawn_mock_idp().await;
    let store = Arc::new(InMemoryStore::new());

    // Seed a local admin to create a legacy pending invitation before SSO-only mode is enabled.
    let admin_hash = hash_password_async(secret_string("AdminPass!20260101"))
        .await
        .expect("hash admin");
    store
        .create_user(NewUser {
            username: "local.admin".to_owned(),
            display_name: "Local Admin".to_owned(),
            password_hash: admin_hash,
            roles: vec![Role::Admin],
        })
        .await
        .expect("create admin");

    // 1. With require_sso_auth=false, invite create, resend, and validate all succeed.
    let non_sso_app =
        build_router(AppState::new(store.clone()).with_oidc(build_oidc_runtime(&issuer, false)));
    let admin_login_resp = non_sso_app
        .clone()
        .oneshot(
            Request::post("/api/auth/login")
                .header(header::CONTENT_TYPE, "application/json")
                .body(axum::body::Body::from(
                    serde_json::to_vec(&json!({
                        "username": "local.admin",
                        "password": "AdminPass!20260101"
                    }))
                    .expect("json"),
                ))
                .expect("req"),
        )
        .await
        .expect("admin login");
    assert_eq!(admin_login_resp.status(), StatusCode::OK);
    let admin_login: LoginResponse = serde_json::from_slice(
        &axum::body::to_bytes(admin_login_resp.into_body(), usize::MAX)
            .await
            .expect("bytes"),
    )
    .expect("admin login json");

    let create_resp = non_sso_app
        .clone()
        .oneshot(
            Request::post("/api/users/invitations")
                .header(header::CONTENT_TYPE, "application/json")
                .header(
                    header::AUTHORIZATION,
                    format!("Bearer {}", admin_login.access_token),
                )
                .body(axum::body::Body::from(
                    serde_json::to_vec(&json!({
                        "email": "legacy.invitee@acme.io",
                        "display_name": "Legacy Invitee",
                        "username": "legacy.invitee",
                        "roles": ["viewer"]
                    }))
                    .expect("json"),
                ))
                .expect("req"),
        )
        .await
        .expect("create invitation");
    assert_eq!(create_resp.status(), StatusCode::CREATED);
    let created: CreateUserInvitationResponse = serde_json::from_slice(
        &axum::body::to_bytes(create_resp.into_body(), usize::MAX)
            .await
            .expect("bytes"),
    )
    .expect("create invitation json");
    let legacy_id = created.invitation.id;

    let resend_resp = non_sso_app
        .clone()
        .oneshot(
            Request::post(format!("/api/users/invitations/{legacy_id}/resend"))
                .header(
                    header::AUTHORIZATION,
                    format!("Bearer {}", admin_login.access_token),
                )
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("resend invitation");
    assert_eq!(resend_resp.status(), StatusCode::OK);
    let resent: CreateUserInvitationResponse = serde_json::from_slice(
        &axum::body::to_bytes(resend_resp.into_body(), usize::MAX)
            .await
            .expect("bytes"),
    )
    .expect("resent invitation json");
    let raw_token = resent
        .invite_path
        .strip_prefix("/invite/")
        .expect("invite path prefix")
        .to_owned();

    let validate_ok = non_sso_app
        .clone()
        .oneshot(
            Request::get(format!("/api/invitations/{raw_token}"))
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("validate invitation");
    assert_eq!(validate_ok.status(), StatusCode::OK);

    // 2. Switch to require_sso_auth=true sharing the same store and authenticate an admin via OIDC.
    let sso_app =
        build_router(AppState::new(store.clone()).with_oidc(build_oidc_runtime(&issuer, true)));
    let (code, state, cookie) = run_authorize_and_idp(&sso_app, None).await;
    let cb_resp = sso_app
        .clone()
        .oneshot(
            Request::get(format!("/api/auth/oidc/callback?code={code}&state={state}"))
                .header(header::COOKIE, &cookie)
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("callback");
    assert_eq!(cb_resp.status(), StatusCode::FOUND);
    let cb_location = cb_resp
        .headers()
        .get(header::LOCATION)
        .expect("location")
        .to_str()
        .expect("utf8");
    let parsed_cb = reqwest::Url::parse(&format!("https://console.invalid{cb_location}"))
        .expect("parse callback url");
    let cb_params: HashMap<String, String> = parsed_cb.query_pairs().into_owned().collect();
    let exchange_code = cb_params.get("code").expect("exchange code");
    let ex_resp = sso_app
        .clone()
        .oneshot(
            Request::post("/api/auth/oidc/exchange")
                .header(header::CONTENT_TYPE, "application/json")
                .body(axum::body::Body::from(
                    serde_json::to_vec(&json!({ "code": exchange_code })).expect("json"),
                ))
                .expect("req"),
        )
        .await
        .expect("exchange");
    assert_eq!(ex_resp.status(), StatusCode::OK);
    let sso_admin: LoginResponse = serde_json::from_slice(
        &axum::body::to_bytes(ex_resp.into_body(), usize::MAX)
            .await
            .expect("bytes"),
    )
    .expect("sso admin json");

    // 2a. POST /api/users/invitations returns 403 Forbidden.
    let blocked_create = sso_app
        .clone()
        .oneshot(
            Request::post("/api/users/invitations")
                .header(header::CONTENT_TYPE, "application/json")
                .header(
                    header::AUTHORIZATION,
                    format!("Bearer {}", sso_admin.access_token),
                )
                .body(axum::body::Body::from(
                    serde_json::to_vec(&json!({
                        "email": "new.invitee@acme.io",
                        "display_name": "New Invitee",
                        "username": "new.invitee",
                        "roles": ["viewer"]
                    }))
                    .expect("json"),
                ))
                .expect("req"),
        )
        .await
        .expect("blocked create");
    assert_eq!(blocked_create.status(), StatusCode::FORBIDDEN);
    let blocked_create_body: Value = serde_json::from_slice(
        &axum::body::to_bytes(blocked_create.into_body(), usize::MAX)
            .await
            .expect("bytes"),
    )
    .expect("error json");
    assert!(
        blocked_create_body["error"]["message"]
            .as_str()
            .expect("message")
            .contains("SSO authentication is required")
    );

    // 2b. POST /api/users/invitations/{id}/resend returns 403 Forbidden.
    let blocked_resend = sso_app
        .clone()
        .oneshot(
            Request::post(format!("/api/users/invitations/{legacy_id}/resend"))
                .header(
                    header::AUTHORIZATION,
                    format!("Bearer {}", sso_admin.access_token),
                )
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("blocked resend");
    assert_eq!(blocked_resend.status(), StatusCode::FORBIDDEN);
    let blocked_resend_body: Value = serde_json::from_slice(
        &axum::body::to_bytes(blocked_resend.into_body(), usize::MAX)
            .await
            .expect("bytes"),
    )
    .expect("error json");
    assert!(
        blocked_resend_body["error"]["message"]
            .as_str()
            .expect("message")
            .contains("SSO authentication is required")
    );

    // 2c. GET /api/invitations/{token} returns 403 Forbidden.
    let blocked_validate = sso_app
        .clone()
        .oneshot(
            Request::get(format!("/api/invitations/{raw_token}"))
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("blocked validate");
    assert_eq!(blocked_validate.status(), StatusCode::FORBIDDEN);
    let blocked_validate_body: Value = serde_json::from_slice(
        &axum::body::to_bytes(blocked_validate.into_body(), usize::MAX)
            .await
            .expect("bytes"),
    )
    .expect("error json");
    assert!(
        blocked_validate_body["error"]["message"]
            .as_str()
            .expect("message")
            .contains("SSO authentication is required")
    );

    // 2d. POST /api/invitations/{token}/accept remains 403 Forbidden (defense in depth).
    let blocked_accept = sso_app
        .clone()
        .oneshot(
            Request::post(format!("/api/invitations/{raw_token}/accept"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(axum::body::Body::from(
                    serde_json::to_vec(&json!({
                        "password": "StrongInvitePass!2026"
                    }))
                    .expect("json"),
                ))
                .expect("req"),
        )
        .await
        .expect("blocked accept");
    assert_eq!(blocked_accept.status(), StatusCode::FORBIDDEN);

    // 2e. POST /api/users/invitations/{id}/revoke still succeeds under require_sso_auth=true.
    let revoke_resp = sso_app
        .clone()
        .oneshot(
            Request::post(format!("/api/users/invitations/{legacy_id}/revoke"))
                .header(
                    header::AUTHORIZATION,
                    format!("Bearer {}", sso_admin.access_token),
                )
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("revoke invitation");
    assert_eq!(revoke_resp.status(), StatusCode::OK);
    let revoked: RevokeUserInvitationResponse = serde_json::from_slice(
        &axum::body::to_bytes(revoke_resp.into_body(), usize::MAX)
            .await
            .expect("bytes"),
    )
    .expect("revoke json");
    assert_eq!(revoked.invitation.status, InvitationStatus::Revoked);
}

#[tokio::test]
async fn require_sso_auth_blocks_password_reset_status_request_validate_and_confirm() {
    let (issuer, _idp) = spawn_mock_idp().await;
    let store = Arc::new(InMemoryStore::new());

    let admin_hash = hash_password_async(secret_string("AdminPass!20260101"))
        .await
        .expect("hash admin");
    store
        .create_user(NewUser {
            username: "local.admin".to_owned(),
            display_name: "Local Admin".to_owned(),
            password_hash: admin_hash,
            roles: vec![Role::Admin],
        })
        .await
        .expect("create admin");

    let non_sso_app =
        build_router(AppState::new(store.clone()).with_oidc(build_oidc_runtime(&issuer, false)));
    let admin_login_resp = non_sso_app
        .clone()
        .oneshot(
            Request::post("/api/auth/login")
                .header(header::CONTENT_TYPE, "application/json")
                .body(axum::body::Body::from(
                    serde_json::to_vec(&json!({
                        "username": "local.admin",
                        "password": "AdminPass!20260101"
                    }))
                    .expect("json"),
                ))
                .expect("req"),
        )
        .await
        .expect("admin login");
    assert_eq!(admin_login_resp.status(), StatusCode::OK);
    let admin_login: LoginResponse = serde_json::from_slice(
        &axum::body::to_bytes(admin_login_resp.into_body(), usize::MAX)
            .await
            .expect("bytes"),
    )
    .expect("admin login json");

    // Create a local user with email and configure SMTP while require_sso_auth=false.
    let create_user_resp = non_sso_app
        .clone()
        .oneshot(
            Request::post("/api/users")
                .header(header::CONTENT_TYPE, "application/json")
                .header(
                    header::AUTHORIZATION,
                    format!("Bearer {}", admin_login.access_token),
                )
                .body(axum::body::Body::from(
                    serde_json::to_vec(&json!({
                        "username": "sam.operator",
                        "display_name": "Sam Operator",
                        "email": "sam.operator@acme.io",
                        "password": "InitialPass!20260101",
                        "roles": ["operator"]
                    }))
                    .expect("json"),
                ))
                .expect("req"),
        )
        .await
        .expect("create user");
    assert_eq!(create_user_resp.status(), StatusCode::CREATED);

    let smtp_resp = non_sso_app
        .clone()
        .oneshot(
            Request::put("/api/notifications/smtp")
                .header(header::CONTENT_TYPE, "application/json")
                .header(
                    header::AUTHORIZATION,
                    format!("Bearer {}", admin_login.access_token),
                )
                .body(axum::body::Body::from(
                    serde_json::to_vec(&json!({
                        "host": "127.0.0.1",
                        "port": 2525,
                        "tls_mode": "starttls",
                        "from_address": "noreply@unbak.local"
                    }))
                    .expect("json"),
                ))
                .expect("req"),
        )
        .await
        .expect("configure smtp");
    assert_eq!(smtp_resp.status(), StatusCode::OK);

    // 1. With require_sso_auth=false, status reports smtp_configured=true and token validation succeeds.
    let non_sso_status_resp = non_sso_app
        .clone()
        .oneshot(
            Request::get("/api/auth/password-reset/status")
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("status");
    assert_eq!(non_sso_status_resp.status(), StatusCode::OK);
    let non_sso_status: PasswordResetStatusResponse = serde_json::from_slice(
        &axum::body::to_bytes(non_sso_status_resp.into_body(), usize::MAX)
            .await
            .expect("bytes"),
    )
    .expect("status json");
    assert!(non_sso_status.smtp_configured);

    let created_reset = store
        .create_password_reset_for_identifier("sam.operator@acme.io")
        .await
        .expect("create reset")
        .expect("reset created");
    let raw_reset_token = created_reset.raw_token.expose_secret().as_str().to_owned();

    let non_sso_validate = non_sso_app
        .clone()
        .oneshot(
            Request::get(format!("/api/auth/password-reset/{raw_reset_token}"))
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("validate reset");
    assert_eq!(non_sso_validate.status(), StatusCode::OK);

    // 2. With require_sso_auth=true, status reports smtp_configured=false and all reset endpoints return 403.
    let sso_app =
        build_router(AppState::new(store.clone()).with_oidc(build_oidc_runtime(&issuer, true)));

    let sso_status_resp = sso_app
        .clone()
        .oneshot(
            Request::get("/api/auth/password-reset/status")
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("sso status");
    assert_eq!(sso_status_resp.status(), StatusCode::OK);
    let sso_status: PasswordResetStatusResponse = serde_json::from_slice(
        &axum::body::to_bytes(sso_status_resp.into_body(), usize::MAX)
            .await
            .expect("bytes"),
    )
    .expect("sso status json");
    assert!(!sso_status.smtp_configured);

    let audit_before = store.list_audit(Default::default()).await.expect("audit");
    let reset_events_before = audit_before
        .entries
        .iter()
        .filter(|e| e.action == "auth.password_reset.request")
        .count();

    let blocked_req = sso_app
        .clone()
        .oneshot(
            Request::post("/api/auth/password-reset/request")
                .header(header::CONTENT_TYPE, "application/json")
                .body(axum::body::Body::from(
                    serde_json::to_vec(&json!({ "identifier": "sam.operator@acme.io" }))
                        .expect("json"),
                ))
                .expect("req"),
        )
        .await
        .expect("blocked reset request");
    assert_eq!(blocked_req.status(), StatusCode::FORBIDDEN);
    let blocked_req_body: Value = serde_json::from_slice(
        &axum::body::to_bytes(blocked_req.into_body(), usize::MAX)
            .await
            .expect("bytes"),
    )
    .expect("error json");
    assert!(
        blocked_req_body["error"]["message"]
            .as_str()
            .expect("message")
            .contains("SSO authentication is required")
    );

    let audit_after = store.list_audit(Default::default()).await.expect("audit");
    let reset_events_after = audit_after
        .entries
        .iter()
        .filter(|e| e.action == "auth.password_reset.request")
        .count();
    assert_eq!(
        reset_events_before, reset_events_after,
        "SSO-only password reset request must not issue reset tokens or audit entries"
    );

    let blocked_validate = sso_app
        .clone()
        .oneshot(
            Request::get(format!("/api/auth/password-reset/{raw_reset_token}"))
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("blocked validate reset");
    assert_eq!(blocked_validate.status(), StatusCode::FORBIDDEN);

    let blocked_confirm = sso_app
        .clone()
        .oneshot(
            Request::post(format!(
                "/api/auth/password-reset/{raw_reset_token}/confirm"
            ))
            .header(header::CONTENT_TYPE, "application/json")
            .body(axum::body::Body::from(
                serde_json::to_vec(&json!({
                    "password": "UpdatedPass!20260101"
                }))
                .expect("json"),
            ))
            .expect("req"),
        )
        .await
        .expect("blocked confirm reset");
    assert_eq!(blocked_confirm.status(), StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn oidc_login_reconciles_local_group_external_claims_alongside_legacy_role_mapping() {
    let (issuer, idp) = spawn_mock_idp().await;
    let store = Arc::new(InMemoryStore::new());
    let oidc = build_oidc_runtime(&issuer, false);
    let app = build_router(AppState::new(store.clone()).with_oidc(oidc));

    // Seed a local admin and create a local user group mapped to IdP claim "idp-clinical-ops".
    let hash = hash_password_async(secret_string("admin-pass-123"))
        .await
        .expect("hash");
    store
        .create_user(NewUser {
            username: "local-admin".to_owned(),
            display_name: "Local Admin".to_owned(),
            password_hash: hash,
            roles: vec![Role::Admin],
        })
        .await
        .expect("create admin");
    let login_resp = app
        .clone()
        .oneshot(
            Request::post("/api/auth/login")
                .header(header::CONTENT_TYPE, "application/json")
                .body(axum::body::Body::from(
                    serde_json::to_vec(&json!({
                        "username": "local-admin",
                        "password": "admin-pass-123"
                    }))
                    .expect("json"),
                ))
                .expect("req"),
        )
        .await
        .expect("admin login");
    let admin_bytes = axum::body::to_bytes(login_resp.into_body(), 1024 * 1024)
        .await
        .expect("bytes");
    let admin_login: LoginResponse = serde_json::from_slice(&admin_bytes).expect("parse login");

    let create_group_resp = app
        .clone()
        .oneshot(
            Request::post("/api/groups")
                .header(header::CONTENT_TYPE, "application/json")
                .header(
                    header::AUTHORIZATION,
                    format!("Bearer {}", admin_login.access_token),
                )
                .body(axum::body::Body::from(
                    serde_json::to_vec(&json!({
                        "slug": "clinical-ops",
                        "display_name": "Clinical Operations",
                        "external_claim": "idp-clinical-ops",
                        "roles": ["operator"]
                    }))
                    .expect("json"),
                ))
                .expect("req"),
        )
        .await
        .expect("create group");
    assert_eq!(create_group_resp.status(), StatusCode::CREATED);

    // 1. Login with ONLY "idp-clinical-ops" (not in legacy UNBAK_OIDC_ROLE_MAPPING_JSON).
    *idp.next_groups.lock().expect("lock") = vec!["idp-clinical-ops".to_owned()];
    let (code, state, cookie) = run_authorize_and_idp(&app, None).await;
    let cb_resp = app
        .clone()
        .oneshot(
            Request::get(format!("/api/auth/oidc/callback?code={code}&state={state}"))
                .header(header::COOKIE, cookie)
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("callback");
    assert_eq!(cb_resp.status(), StatusCode::FOUND);
    let loc = cb_resp
        .headers()
        .get(header::LOCATION)
        .expect("loc")
        .to_str()
        .expect("str");
    let parsed_cb = reqwest::Url::parse(&format!("https://console.invalid{loc}")).expect("url");
    let cb_params: HashMap<String, String> = parsed_cb.query_pairs().into_owned().collect();
    let handoff = cb_params.get("code").expect("handoff code");
    let ex_resp = app
        .clone()
        .oneshot(
            Request::post("/api/auth/oidc/exchange")
                .header(header::CONTENT_TYPE, "application/json")
                .body(axum::body::Body::from(
                    serde_json::to_vec(&json!({ "code": handoff })).expect("json"),
                ))
                .expect("req"),
        )
        .await
        .expect("exchange");
    assert_eq!(ex_resp.status(), StatusCode::OK);
    let ex_bytes = axum::body::to_bytes(ex_resp.into_body(), 1024 * 1024)
        .await
        .expect("bytes");
    let oidc_login: LoginResponse = serde_json::from_slice(&ex_bytes).expect("parse oidc login");

    // User has no direct legacy roles, is a member of clinical-ops, and inherits operator perms.
    assert!(oidc_login.user.roles.is_empty());
    assert_eq!(oidc_login.user.groups.len(), 1);
    assert_eq!(oidc_login.user.groups[0].slug, "clinical-ops");
    assert!(
        oidc_login
            .user
            .permissions
            .iter()
            .any(|p| p.as_str() == "runs:execute")
    );

    // 2. Subsequent login drops "idp-clinical-ops" and adds legacy "corp-viewers".
    *idp.next_groups.lock().expect("lock") = vec!["corp-viewers".to_owned()];
    let (code2, state2, cookie2) = run_authorize_and_idp(&app, None).await;
    let cb_resp2 = app
        .clone()
        .oneshot(
            Request::get(format!(
                "/api/auth/oidc/callback?code={code2}&state={state2}"
            ))
            .header(header::COOKIE, cookie2)
            .body(axum::body::Body::empty())
            .expect("req"),
        )
        .await
        .expect("callback2");
    assert_eq!(cb_resp2.status(), StatusCode::FOUND);
    let loc2 = cb_resp2
        .headers()
        .get(header::LOCATION)
        .expect("loc2")
        .to_str()
        .expect("str");
    let parsed_cb2 = reqwest::Url::parse(&format!("https://console.invalid{loc2}")).expect("url2");
    let cb_params2: HashMap<String, String> = parsed_cb2.query_pairs().into_owned().collect();
    let handoff2 = cb_params2.get("code").expect("handoff2");
    let ex_resp2 = app
        .clone()
        .oneshot(
            Request::post("/api/auth/oidc/exchange")
                .header(header::CONTENT_TYPE, "application/json")
                .body(axum::body::Body::from(
                    serde_json::to_vec(&json!({ "code": handoff2 })).expect("json"),
                ))
                .expect("req"),
        )
        .await
        .expect("exchange2");
    assert_eq!(ex_resp2.status(), StatusCode::OK);
    let ex_bytes2 = axum::body::to_bytes(ex_resp2.into_body(), 1024 * 1024)
        .await
        .expect("bytes2");
    let oidc_login2: LoginResponse = serde_json::from_slice(&ex_bytes2).expect("parse oidc login2");
    assert_eq!(oidc_login2.user.roles, vec!["viewer".to_owned()]);
    assert!(oidc_login2.user.groups.is_empty());
    assert!(
        !oidc_login2
            .user
            .permissions
            .iter()
            .any(|p| p.as_str() == "runs:execute")
    );
}

#[tokio::test]
async fn oidc_zero_match_login_and_external_claim_change_clear_memberships_and_revoke_sessions() {
    let (issuer, idp) = spawn_mock_idp().await;
    let store = Arc::new(InMemoryStore::new());
    let oidc = build_oidc_runtime(&issuer, false);
    let app = build_router(AppState::new(store.clone()).with_oidc(oidc));

    let hash = hash_password_async(secret_string("admin-pass-123"))
        .await
        .expect("hash");
    store
        .create_user(NewUser {
            username: "local-admin".to_owned(),
            display_name: "Local Admin".to_owned(),
            password_hash: hash,
            roles: vec![Role::Admin],
        })
        .await
        .expect("create admin");
    let login_resp = app
        .clone()
        .oneshot(
            Request::post("/api/auth/login")
                .header(header::CONTENT_TYPE, "application/json")
                .body(axum::body::Body::from(
                    serde_json::to_vec(&json!({
                        "username": "local-admin",
                        "password": "admin-pass-123"
                    }))
                    .expect("json"),
                ))
                .expect("req"),
        )
        .await
        .expect("admin login");
    let admin_bytes = axum::body::to_bytes(login_resp.into_body(), 1024 * 1024)
        .await
        .expect("bytes");
    let admin_login: LoginResponse = serde_json::from_slice(&admin_bytes).expect("parse login");

    let create_group_resp = app
        .clone()
        .oneshot(
            Request::post("/api/groups")
                .header(header::CONTENT_TYPE, "application/json")
                .header(
                    header::AUTHORIZATION,
                    format!("Bearer {}", admin_login.access_token),
                )
                .body(axum::body::Body::from(
                    serde_json::to_vec(&json!({
                        "slug": "clinical-ops",
                        "display_name": "Clinical Operations",
                        "external_claim": "idp-clinical-ops",
                        "roles": ["operator"]
                    }))
                    .expect("json"),
                ))
                .expect("req"),
        )
        .await
        .expect("create group");
    assert_eq!(create_group_resp.status(), StatusCode::CREATED);
    let created_group_bytes = axum::body::to_bytes(create_group_resp.into_body(), 1024 * 1024)
        .await
        .expect("bytes");
    let created_group: serde_json::Value =
        serde_json::from_slice(&created_group_bytes).expect("parse group");
    let group_id = created_group["id"].as_str().expect("group id").to_owned();

    // 1. OIDC login with matching group claim issues a valid bearer token.
    *idp.next_groups.lock().expect("lock") = vec!["idp-clinical-ops".to_owned()];
    let (code, state, cookie) = run_authorize_and_idp(&app, None).await;
    let cb_resp = app
        .clone()
        .oneshot(
            Request::get(format!("/api/auth/oidc/callback?code={code}&state={state}"))
                .header(header::COOKIE, cookie)
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("callback");
    assert_eq!(cb_resp.status(), StatusCode::FOUND);
    let loc = cb_resp
        .headers()
        .get(header::LOCATION)
        .expect("loc")
        .to_str()
        .expect("str");
    let parsed_cb = reqwest::Url::parse(&format!("https://console.invalid{loc}")).expect("url");
    let cb_params: HashMap<String, String> = parsed_cb.query_pairs().into_owned().collect();
    let handoff = cb_params.get("code").expect("handoff");
    let ex_resp = app
        .clone()
        .oneshot(
            Request::post("/api/auth/oidc/exchange")
                .header(header::CONTENT_TYPE, "application/json")
                .body(axum::body::Body::from(
                    serde_json::to_vec(&json!({ "code": handoff })).expect("json"),
                ))
                .expect("req"),
        )
        .await
        .expect("exchange");
    assert_eq!(ex_resp.status(), StatusCode::OK);
    let ex_bytes = axum::body::to_bytes(ex_resp.into_body(), 1024 * 1024)
        .await
        .expect("bytes");
    let oidc_login1: LoginResponse = serde_json::from_slice(&ex_bytes).expect("parse login1");

    // Verify token works before revocation.
    let me_ok = app
        .clone()
        .oneshot(
            Request::get("/api/auth/me")
                .header(
                    header::AUTHORIZATION,
                    format!("Bearer {}", oidc_login1.access_token),
                )
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("me");
    assert_eq!(me_ok.status(), StatusCode::OK);

    // 2. IdP revokes all groups -> OIDC callback redirects with role_mapping_missing AND clears OIDC membership + revokes token.
    *idp.next_groups.lock().expect("lock") = vec![];
    let (code0, state0, cookie0) = run_authorize_and_idp(&app, None).await;
    let cb_zero = app
        .clone()
        .oneshot(
            Request::get(format!(
                "/api/auth/oidc/callback?code={code0}&state={state0}"
            ))
            .header(header::COOKIE, cookie0)
            .body(axum::body::Body::empty())
            .expect("req"),
        )
        .await
        .expect("callback0");
    assert_eq!(cb_zero.status(), StatusCode::FOUND);
    let loc0 = cb_zero
        .headers()
        .get(header::LOCATION)
        .expect("loc0")
        .to_str()
        .expect("str");
    assert!(
        loc0.contains("error_code=role_mapping_missing"),
        "expected role_mapping_missing redirect, got {loc0}"
    );

    let me_revoked = app
        .clone()
        .oneshot(
            Request::get("/api/auth/me")
                .header(
                    header::AUTHORIZATION,
                    format!("Bearer {}", oidc_login1.access_token),
                )
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("me revoked");
    assert_eq!(
        me_revoked.status(),
        StatusCode::UNAUTHORIZED,
        "existing OIDC session must be revoked on 0-match login"
    );
    let user_after_zero = store.get_user(oidc_login1.user.id).await.expect("get user");
    assert!(
        user_after_zero.groups.is_empty(),
        "OIDC group memberships must be cleared on 0-match login"
    );

    // 3. Re-login with "idp-clinical-ops", then clear external_claim on the group -> clears OIDC member & revokes token.
    *idp.next_groups.lock().expect("lock") = vec!["idp-clinical-ops".to_owned()];
    let (code2, state2, cookie2) = run_authorize_and_idp(&app, None).await;
    let cb_resp2 = app
        .clone()
        .oneshot(
            Request::get(format!(
                "/api/auth/oidc/callback?code={code2}&state={state2}"
            ))
            .header(header::COOKIE, cookie2)
            .body(axum::body::Body::empty())
            .expect("req"),
        )
        .await
        .expect("callback2");
    assert_eq!(cb_resp2.status(), StatusCode::FOUND);
    let loc2 = cb_resp2
        .headers()
        .get(header::LOCATION)
        .expect("loc2")
        .to_str()
        .expect("str");
    let parsed_cb2 = reqwest::Url::parse(&format!("https://console.invalid{loc2}")).expect("url2");
    let cb_params2: HashMap<String, String> = parsed_cb2.query_pairs().into_owned().collect();
    let handoff2 = cb_params2.get("code").expect("handoff2");
    let ex_resp2 = app
        .clone()
        .oneshot(
            Request::post("/api/auth/oidc/exchange")
                .header(header::CONTENT_TYPE, "application/json")
                .body(axum::body::Body::from(
                    serde_json::to_vec(&json!({ "code": handoff2 })).expect("json"),
                ))
                .expect("req"),
        )
        .await
        .expect("exchange2");
    assert_eq!(ex_resp2.status(), StatusCode::OK);
    let ex_bytes2 = axum::body::to_bytes(ex_resp2.into_body(), 1024 * 1024)
        .await
        .expect("bytes2");
    let oidc_login2: LoginResponse = serde_json::from_slice(&ex_bytes2).expect("parse login2");

    let patch_resp = app
        .clone()
        .oneshot(
            Request::patch(format!("/api/groups/{group_id}"))
                .header(header::CONTENT_TYPE, "application/json")
                .header(
                    header::AUTHORIZATION,
                    format!("Bearer {}", admin_login.access_token),
                )
                .body(axum::body::Body::from(
                    serde_json::to_vec(&json!({ "external_claim": "" })).expect("json"),
                ))
                .expect("req"),
        )
        .await
        .expect("patch group");
    assert_eq!(patch_resp.status(), StatusCode::OK);

    let me_revoked2 = app
        .clone()
        .oneshot(
            Request::get("/api/auth/me")
                .header(
                    header::AUTHORIZATION,
                    format!("Bearer {}", oidc_login2.access_token),
                )
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("me revoked2");
    assert_eq!(
        me_revoked2.status(),
        StatusCode::UNAUTHORIZED,
        "clearing external_claim must revoke OIDC-synced member sessions"
    );
    let user_after_clear = store
        .get_user(oidc_login2.user.id)
        .await
        .expect("get user2");
    assert!(
        user_after_clear.groups.is_empty(),
        "clearing external_claim must remove source:Oidc group memberships"
    );
}

async fn login_local_admin(app: &Router, store: &InMemoryStore) -> String {
    let hash = hash_password_async(secret_string("admin-pass-123"))
        .await
        .expect("hash");
    store
        .create_user(NewUser {
            username: "local-admin".to_owned(),
            display_name: "Local Admin".to_owned(),
            password_hash: hash,
            roles: vec![Role::Admin],
        })
        .await
        .expect("create admin");
    let login_resp = app
        .clone()
        .oneshot(
            Request::post("/api/auth/login")
                .header(header::CONTENT_TYPE, "application/json")
                .body(axum::body::Body::from(
                    serde_json::to_vec(&json!({
                        "username": "local-admin",
                        "password": "admin-pass-123"
                    }))
                    .expect("json"),
                ))
                .expect("req"),
        )
        .await
        .expect("admin login");
    assert_eq!(login_resp.status(), StatusCode::OK);
    let admin_bytes = axum::body::to_bytes(login_resp.into_body(), 1024 * 1024)
        .await
        .expect("bytes");
    let admin_login: LoginResponse = serde_json::from_slice(&admin_bytes).expect("parse login");
    admin_login.access_token
}

async fn set_live_public_url(app: &Router, admin_token: &str, value: &str) {
    let resp = app
        .clone()
        .oneshot(
            Request::put("/api/system/settings/public_url")
                .header(header::CONTENT_TYPE, "application/json")
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .body(axum::body::Body::from(
                    serde_json::to_vec(&json!({ "value": value })).expect("json"),
                ))
                .expect("req"),
        )
        .await
        .expect("put public_url");
    assert_eq!(resp.status(), StatusCode::OK);
}

async fn clear_live_public_url(app: &Router, admin_token: &str) {
    let resp = app
        .clone()
        .oneshot(
            Request::delete("/api/system/settings/public_url")
                .header(header::AUTHORIZATION, format!("Bearer {admin_token}"))
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("delete public_url");
    assert_eq!(resp.status(), StatusCode::OK);
}

fn redirect_location(resp: &axum::response::Response) -> String {
    assert_eq!(resp.status(), StatusCode::FOUND);
    resp.headers()
        .get(header::LOCATION)
        .expect("Location header")
        .to_str()
        .expect("utf8 Location")
        .to_owned()
}

fn clear_cookie_header(resp: &axum::response::Response) -> String {
    resp.headers()
        .get(header::SET_COOKIE)
        .expect("Set-Cookie header")
        .to_str()
        .expect("utf8 Set-Cookie")
        .to_owned()
}

#[tokio::test]
async fn oidc_redirects_honor_live_public_url_override_and_reset_to_startup_origin() {
    let (issuer, _idp) = spawn_mock_idp().await;
    let store = Arc::new(InMemoryStore::new());
    let oidc = build_oidc_runtime(&issuer, false);
    let app = build_router(
        AppState::new(store.clone())
            .with_public_url("https://startup.example.com")
            .with_oidc(oidc),
    );
    let admin_token = login_local_admin(&app, &store).await;

    // 1. Before any runtime override, OIDC callback errors and successes use startup public_url.
    let initial_err = app
        .clone()
        .oneshot(
            Request::get("/api/auth/oidc/callback?code=abc&state=bogus")
                .header(header::COOKIE, format!("{OIDC_TX_COOKIE_NAME}=bogus"))
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("initial err");
    assert_eq!(
        redirect_location(&initial_err),
        "https://startup.example.com/auth/oidc/callback?error_code=session_expired"
    );
    assert!(
        clear_cookie_header(&initial_err).contains("; Secure"),
        "HTTPS startup public_url should clear tx cookie with Secure"
    );

    // 2. Updating public_url at runtime updates both error and success callback redirects.
    set_live_public_url(&app, &admin_token, "https://live.example.com").await;

    let live_err = app
        .clone()
        .oneshot(
            Request::get("/api/auth/oidc/callback?code=abc&state=bogus")
                .header(header::COOKIE, format!("{OIDC_TX_COOKIE_NAME}=bogus"))
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("live err");
    assert_eq!(
        redirect_location(&live_err),
        "https://live.example.com/auth/oidc/callback?error_code=session_expired"
    );
    assert!(
        clear_cookie_header(&live_err).contains("; Secure"),
        "HTTPS live public_url should clear tx cookie with Secure"
    );

    let (code, state, cookie) = run_authorize_and_idp(&app, Some("/pipelines")).await;
    let live_ok = app
        .clone()
        .oneshot(
            Request::get(format!("/api/auth/oidc/callback?code={code}&state={state}"))
                .header(header::COOKIE, &cookie)
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("live ok");
    let live_ok_loc = redirect_location(&live_ok);
    assert!(
        live_ok_loc.starts_with("https://live.example.com/auth/oidc/callback?code="),
        "expected live public_url on success callback redirect, got {live_ok_loc}"
    );
    assert!(live_ok_loc.contains("return_to=%2Fpipelines"));
    assert!(
        clear_cookie_header(&live_ok).contains("; Secure"),
        "HTTPS live public_url should clear tx cookie with Secure on success"
    );

    // 3. Switching public_url to HTTP at runtime updates redirects and omits `; Secure` on tx cookie clearing.
    set_live_public_url(&app, &admin_token, "http://live.example.com").await;

    let live_http_err = app
        .clone()
        .oneshot(
            Request::get("/api/auth/oidc/callback?code=abc&state=bogus")
                .header(header::COOKIE, format!("{OIDC_TX_COOKIE_NAME}=bogus"))
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("live http err");
    assert_eq!(
        redirect_location(&live_http_err),
        "http://live.example.com/auth/oidc/callback?error_code=session_expired"
    );
    assert!(
        !clear_cookie_header(&live_http_err).contains("; Secure"),
        "HTTP live public_url should omit Secure when clearing tx cookie"
    );

    // 4. Clearing the override reverts both error and success callback redirects (and Secure flag) to startup public_url.
    clear_live_public_url(&app, &admin_token).await;

    let reverted_err = app
        .clone()
        .oneshot(
            Request::get("/api/auth/oidc/callback?code=abc&state=bogus")
                .header(header::COOKIE, format!("{OIDC_TX_COOKIE_NAME}=bogus"))
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("reverted err");
    assert_eq!(
        redirect_location(&reverted_err),
        "https://startup.example.com/auth/oidc/callback?error_code=session_expired"
    );
    assert!(
        clear_cookie_header(&reverted_err).contains("; Secure"),
        "reverting to HTTPS startup public_url should restore Secure when clearing tx cookie"
    );

    let (code2, state2, cookie2) = run_authorize_and_idp(&app, Some("/policies")).await;
    let reverted_ok = app
        .clone()
        .oneshot(
            Request::get(format!(
                "/api/auth/oidc/callback?code={code2}&state={state2}"
            ))
            .header(header::COOKIE, &cookie2)
            .body(axum::body::Body::empty())
            .expect("req"),
        )
        .await
        .expect("reverted ok");
    let reverted_ok_loc = redirect_location(&reverted_ok);
    assert!(
        reverted_ok_loc.starts_with("https://startup.example.com/auth/oidc/callback?code="),
        "expected startup public_url after clearing override, got {reverted_ok_loc}"
    );
    assert!(reverted_ok_loc.contains("return_to=%2Fpolicies"));
    assert!(
        clear_cookie_header(&reverted_ok).contains("; Secure"),
        "reverting to HTTPS startup public_url should restore Secure on success"
    );
}

#[tokio::test]
async fn oidc_authorize_and_disabled_callback_honor_live_public_url_and_reset_to_relative() {
    // 1. OIDC disabled with no startup public_url: starts relative, switches to live origin, resets to relative.
    let disabled_store = Arc::new(InMemoryStore::new());
    let disabled_app = build_router(AppState::new(disabled_store.clone()));
    let disabled_admin = login_local_admin(&disabled_app, &disabled_store).await;

    let auth_initial = disabled_app
        .clone()
        .oneshot(
            Request::get("/api/auth/oidc/authorize?return_to=%2Fpolicies")
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("auth initial");
    assert_eq!(
        redirect_location(&auth_initial),
        "/auth/oidc/callback?error_code=sso_disabled&return_to=%2Fpolicies"
    );

    let cb_initial = disabled_app
        .clone()
        .oneshot(
            Request::get("/api/auth/oidc/callback?code=x&state=y")
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("cb initial");
    assert_eq!(
        redirect_location(&cb_initial),
        "/auth/oidc/callback?error_code=sso_disabled"
    );

    set_live_public_url(&disabled_app, &disabled_admin, "https://live.example.com").await;

    let auth_live = disabled_app
        .clone()
        .oneshot(
            Request::get("/api/auth/oidc/authorize?return_to=%2Fpolicies")
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("auth live");
    assert_eq!(
        redirect_location(&auth_live),
        "https://live.example.com/auth/oidc/callback?error_code=sso_disabled&return_to=%2Fpolicies"
    );

    let cb_live = disabled_app
        .clone()
        .oneshot(
            Request::get("/api/auth/oidc/callback?code=x&state=y")
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("cb live");
    assert_eq!(
        redirect_location(&cb_live),
        "https://live.example.com/auth/oidc/callback?error_code=sso_disabled"
    );

    clear_live_public_url(&disabled_app, &disabled_admin).await;

    let auth_reverted = disabled_app
        .clone()
        .oneshot(
            Request::get("/api/auth/oidc/authorize?return_to=%2Fpolicies")
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("auth reverted");
    assert_eq!(
        redirect_location(&auth_reverted),
        "/auth/oidc/callback?error_code=sso_disabled&return_to=%2Fpolicies"
    );

    let cb_reverted = disabled_app
        .clone()
        .oneshot(
            Request::get("/api/auth/oidc/callback?code=x&state=y")
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("cb reverted");
    assert_eq!(
        redirect_location(&cb_reverted),
        "/auth/oidc/callback?error_code=sso_disabled"
    );

    // 2. OIDC authorize discovery failure also honors live public_url and resets to relative.
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let dead_port = listener.local_addr().expect("addr").port();
    drop(listener);
    let broken_store = Arc::new(InMemoryStore::new());
    let broken_oidc = build_oidc_runtime(&format!("http://127.0.0.1:{dead_port}"), false);
    let broken_app = build_router(AppState::new(broken_store.clone()).with_oidc(broken_oidc));
    let broken_admin = login_local_admin(&broken_app, &broken_store).await;

    set_live_public_url(&broken_app, &broken_admin, "https://live.example.com").await;

    let discovery_live = broken_app
        .clone()
        .oneshot(
            Request::get("/api/auth/oidc/authorize?return_to=%2Fusers")
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("discovery live");
    assert_eq!(
        redirect_location(&discovery_live),
        "https://live.example.com/auth/oidc/callback?error_code=provider_error&return_to=%2Fusers"
    );

    clear_live_public_url(&broken_app, &broken_admin).await;

    let discovery_reverted = broken_app
        .clone()
        .oneshot(
            Request::get("/api/auth/oidc/authorize?return_to=%2Fusers")
                .body(axum::body::Body::empty())
                .expect("req"),
        )
        .await
        .expect("discovery reverted");
    assert_eq!(
        redirect_location(&discovery_reverted),
        "/auth/oidc/callback?error_code=provider_error&return_to=%2Fusers"
    );
}
