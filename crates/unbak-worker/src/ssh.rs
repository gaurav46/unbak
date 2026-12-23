//! Pure-Rust SSH bastion tunnel client for `unbak-worker` (`russh` + `aws-lc-rs`, zero OpenSSL).
//!
//! Provides:
//! - [`SshTunnelCredentials`] wrapping zeroizing PEM private key / passphrase / password buffers.
//! - [`SshTunnelSession`] with strict constant-time SHA-256 bastion host key verification
//!   (no TOFU, no implicit `~/.ssh/known_hosts` trust) and `direct-tcpip` channel opening.
//! - [`SshLoopbackForwarder`] exposing an ephemeral `127.0.0.1:0` listener backed by SSH
//!   `direct-tcpip` channels for HTTP(S) clients such as ClickHouse probes and `ClickHouseSink`,
//!   with automatic teardown on drop or [`CancellationToken`] cancellation.

use std::fmt;
use std::net::{Ipv4Addr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use russh::keys::{HashAlg, PrivateKeyWithHashAlg, PublicKeyOrCertificate, decode_secret_key};
use russh::{ChannelStream, Disconnect};
use subtle::ConstantTimeEq as _;
use tokio::net::{TcpListener, TcpStream};
use tokio_util::sync::CancellationToken;
use unbak_core::SecretBytes;
use unbak_server::store::{ParsedSshTunnelConfig, SshTunnelMethod};
use zeroize::Zeroizing;

/// Inactivity timeout on an established SSH bastion transport.
const SSH_INACTIVITY_TIMEOUT: Duration = Duration::from_secs(30);

/// Keepalive interval for long-lived SSH tunnels (e.g. ClickHouse sink writes).
const SSH_KEEPALIVE_INTERVAL: Duration = Duration::from_secs(15);

/// Maximum unacknowledged keepalives before tearing down the SSH session.
const SSH_KEEPALIVE_MAX: usize = 2;

/// Structured error returned by SSH tunnel connection, authentication, or forwarding operations.
#[derive(Debug, Clone)]
pub struct SshTunnelError {
    /// Sanitized operator-facing error message (never contains secret material).
    pub message: String,
    /// Actionable remediation hint for operators.
    pub hint: String,
}

impl SshTunnelError {
    fn new(message: impl Into<String>, hint: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            hint: hint.into(),
        }
    }
}

impl fmt::Display for SshTunnelError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for SshTunnelError {}

/// Zeroizing SSH bastion credentials unwrapped strictly inside `unbak-worker`.
#[derive(Default)]
pub struct SshTunnelCredentials {
    /// OpenSSH / PKCS#8 PEM-encoded private key (for [`SshTunnelMethod::SshKey`]).
    pub private_key_pem: Option<Zeroizing<String>>,
    /// Optional passphrase for an encrypted private key.
    pub passphrase: Option<Zeroizing<String>>,
    /// Bastion password (for [`SshTunnelMethod::Password`]).
    pub password: Option<Zeroizing<String>>,
}

impl fmt::Debug for SshTunnelCredentials {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SshTunnelCredentials")
            .field("has_private_key_pem", &self.private_key_pem.is_some())
            .field("has_passphrase", &self.passphrase.is_some())
            .field("has_password", &self.password.is_some())
            .finish()
    }
}

#[derive(Default)]
struct ZeroizingOptString(Option<Zeroizing<String>>);

impl<'de> serde::Deserialize<'de> for ZeroizingOptString {
    fn deserialize<D>(deserializer: D) -> std::result::Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        struct OptStringVisitor;

        impl serde::de::Visitor<'_> for OptStringVisitor {
            type Value = ZeroizingOptString;

            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("an optional string value")
            }

            fn visit_str<E: serde::de::Error>(
                self,
                v: &str,
            ) -> std::result::Result<Self::Value, E> {
                Ok(ZeroizingOptString(Some(Zeroizing::new(v.to_owned()))))
            }

            fn visit_string<E: serde::de::Error>(
                self,
                v: String,
            ) -> std::result::Result<Self::Value, E> {
                Ok(ZeroizingOptString(Some(Zeroizing::new(v))))
            }

            fn visit_unit<E: serde::de::Error>(self) -> std::result::Result<Self::Value, E> {
                Ok(ZeroizingOptString(None))
            }

            fn visit_none<E: serde::de::Error>(self) -> std::result::Result<Self::Value, E> {
                Ok(ZeroizingOptString(None))
            }
        }

        deserializer.deserialize_any(OptStringVisitor)
    }
}

#[derive(Default, serde::Deserialize)]
struct SshTunnelSecretJson {
    #[serde(default)]
    private_key: ZeroizingOptString,
    #[serde(default)]
    ssh_key: ZeroizingOptString,
    #[serde(default)]
    pem: ZeroizingOptString,
    #[serde(default)]
    key: ZeroizingOptString,
    #[serde(default)]
    passphrase: ZeroizingOptString,
    #[serde(default)]
    key_passphrase: ZeroizingOptString,
    #[serde(default)]
    password: ZeroizingOptString,
    #[serde(default)]
    pass: ZeroizingOptString,
}

impl SshTunnelCredentials {
    /// Parse zeroizing SSH tunnel credentials from an unwrapped [`SecretBytes`] payload.
    ///
    /// Accepts either:
    /// - Raw multi-line PEM private key text (for [`SshTunnelMethod::SshKey`]) or raw password
    ///   text (for [`SshTunnelMethod::Password`]), or
    /// - A JSON object containing `private_key` / `ssh_key` / `pem`, optional `passphrase`, or
    ///   `password`.
    ///
    /// JSON payloads are deserialized directly into [`Zeroizing<String>`] fields rather than an
    /// intermediate `serde_json::Value` so plaintext secret material is zeroized on drop.
    pub fn from_secret_bytes(
        bytes: &SecretBytes,
        method: SshTunnelMethod,
    ) -> std::result::Result<Self, SshTunnelError> {
        let raw_text = Zeroizing::new(
            std::str::from_utf8(bytes.expose_secret())
                .map_err(|_| {
                    SshTunnelError::new(
                        "Unwrapped SSH tunnel secret payload is not valid UTF-8",
                        "Rotate the `ssh_tunnel_credential` secret with a UTF-8 PEM private key or password.",
                    )
                })?
                .to_owned(),
        );
        let trimmed = raw_text.trim();
        if trimmed.is_empty() {
            return Err(SshTunnelError::new(
                "Unwrapped SSH tunnel secret payload is empty",
                "Rotate the `ssh_tunnel_credential` secret with a valid PEM private key or bastion password.",
            ));
        }

        let mut creds = Self::default();
        if trimmed.starts_with('{')
            && let Ok(mut parsed) = serde_json::from_str::<SshTunnelSecretJson>(trimmed)
        {
            let pick = |candidates: &mut [&mut ZeroizingOptString]| -> Option<Zeroizing<String>> {
                candidates.iter_mut().find_map(|slot| {
                    let non_empty = slot.0.as_deref().is_some_and(|s| !s.trim().is_empty());
                    if non_empty { slot.0.take() } else { None }
                })
            };
            creds.private_key_pem = pick(&mut [
                &mut parsed.private_key,
                &mut parsed.ssh_key,
                &mut parsed.pem,
                &mut parsed.key,
            ]);
            creds.passphrase = pick(&mut [&mut parsed.passphrase, &mut parsed.key_passphrase]);
            creds.password = pick(&mut [&mut parsed.password, &mut parsed.pass]);
        } else {
            match method {
                SshTunnelMethod::SshKey => {
                    creds.private_key_pem = Some(Zeroizing::new(trimmed.to_owned()));
                }
                SshTunnelMethod::Password => {
                    creds.password = Some(Zeroizing::new(
                        raw_text.trim_end_matches(['\r', '\n']).to_owned(),
                    ));
                }
            }
        }

        match method {
            SshTunnelMethod::SshKey if creds.private_key_pem.is_none() => Err(SshTunnelError::new(
                "SSH tunnel secret does not contain a PEM private key",
                "Store a multi-line PEM private key (or JSON `{\"private_key\": \"...\", \"passphrase\": \"...\"}`) in the `ssh_tunnel_credential` secret.",
            )),
            SshTunnelMethod::Password if creds.password.is_none() => Err(SshTunnelError::new(
                "SSH tunnel secret does not contain a bastion password",
                "Store the bastion password (or JSON `{\"password\": \"...\"}`) in the `ssh_tunnel_credential` secret.",
            )),
            _ => Ok(creds),
        }
    }
}

struct PinnedHostKeyHandler {
    expected_sha256: [u8; 32],
    observed_fingerprint: Arc<Mutex<Option<String>>>,
}

impl russh::client::Handler for PinnedHostKeyHandler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        server_public_key: &PublicKeyOrCertificate,
    ) -> std::result::Result<bool, Self::Error> {
        let fp = server_public_key.public_key().fingerprint(HashAlg::Sha256);
        if let Ok(mut guard) = self.observed_fingerprint.lock() {
            *guard = Some(fp.to_string());
        }
        let matched: bool = fp.as_bytes().ct_eq(&self.expected_sha256).into();
        Ok(matched)
    }
}

/// Authenticated SSH bastion session capable of opening `direct-tcpip` channels and ephemeral
/// loopback port forwarders.
pub struct SshTunnelSession {
    handle: Arc<russh::client::Handle<PinnedHostKeyHandler>>,
    bastion_host: String,
    bastion_port: u16,
}

impl fmt::Debug for SshTunnelSession {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SshTunnelSession")
            .field("bastion_host", &self.bastion_host)
            .field("bastion_port", &self.bastion_port)
            .finish_non_exhaustive()
    }
}

impl SshTunnelSession {
    /// Connect to an SSRF-validated `bastion_addr`, verify the bastion's pinned SHA-256 host key
    /// in constant time, and authenticate using the unwrapped [`SshTunnelCredentials`].
    pub async fn connect(
        config: &ParsedSshTunnelConfig,
        bastion_addr: SocketAddr,
        creds: &SshTunnelCredentials,
    ) -> std::result::Result<Self, SshTunnelError> {
        let tcp = TcpStream::connect(bastion_addr).await.map_err(|err| {
            SshTunnelError::new(
                format!(
                    "TCP connection to SSH bastion `{}:{}` failed: {}",
                    config.host,
                    config.port,
                    sanitize_ssh_error(&err.to_string())
                ),
                "Verify the SSH bastion host, port, and firewall rules from the worker network.",
            )
        })?;
        let _ = tcp.set_nodelay(true);

        let observed_fingerprint = Arc::new(Mutex::new(None));
        let handler = PinnedHostKeyHandler {
            expected_sha256: config.host_key_fingerprint_bytes,
            observed_fingerprint: Arc::clone(&observed_fingerprint),
        };
        let mut russh_cfg = russh::client::Config::default();
        russh_cfg.inactivity_timeout = Some(SSH_INACTIVITY_TIMEOUT);
        russh_cfg.keepalive_interval = Some(SSH_KEEPALIVE_INTERVAL);
        russh_cfg.keepalive_max = SSH_KEEPALIVE_MAX;
        let russh_cfg = Arc::new(russh_cfg);

        let mut handle = russh::client::connect_stream(russh_cfg, tcp, handler)
            .await
            .map_err(|err| match err {
                russh::Error::UnknownKey => {
                    let observed = observed_fingerprint
                        .lock()
                        .ok()
                        .and_then(|g| g.clone())
                        .unwrap_or_else(|| "unknown".to_owned());
                    SshTunnelError::new(
                        format!(
                            "SSH bastion `{}:{}` host key fingerprint mismatch (received `{observed}`)",
                            config.host, config.port
                        ),
                        "Verify the bastion host key with `ssh-keyscan` and update Host Key Fingerprint to the pinned `SHA256:<base64>` value.",
                    )
                }
                other => SshTunnelError::new(
                    format!(
                        "SSH handshake with bastion `{}:{}` failed: {}",
                        config.host,
                        config.port,
                        sanitize_ssh_error(&other.to_string())
                    ),
                    "Verify the bastion runs SSHv2 and supports modern key exchange and host key algorithms.",
                ),
            })?;

        match config.method {
            SshTunnelMethod::SshKey => {
                let pem = creds.private_key_pem.as_deref().ok_or_else(|| {
                    SshTunnelError::new(
                        "Missing SSH private key in `ssh_tunnel_credential` secret",
                        "Attach an `ssh_tunnel_credential` secret containing a valid PEM private key.",
                    )
                })?;
                let passphrase = creds.passphrase.as_deref().map(String::as_str);
                let private_key = decode_secret_key(pem.as_str(), passphrase).map_err(|_| {
                    SshTunnelError::new(
                        "Failed to decode SSH private key from `ssh_tunnel_credential` secret",
                        "Verify the PEM private key format (Ed25519, ECDSA, or RSA) and include `passphrase` in JSON if the key is encrypted.",
                    )
                })?;
                let hash_alg = if private_key.algorithm().is_rsa() {
                    handle
                        .best_supported_rsa_hash()
                        .await
                        .ok()
                        .flatten()
                        .flatten()
                } else {
                    None
                };
                let key_with_alg = PrivateKeyWithHashAlg::new(Arc::new(private_key), hash_alg);
                let auth_res = handle
                    .authenticate_publickey(&config.user, key_with_alg)
                    .await
                    .map_err(|err| {
                        SshTunnelError::new(
                            format!(
                                "SSH public-key authentication to `{}:{}` failed: {}",
                                config.host,
                                config.port,
                                sanitize_ssh_error(&err.to_string())
                            ),
                            "Verify Tunnel User and that the public key is authorized on the SSH bastion.",
                        )
                    })?;
                if !auth_res.success() {
                    return Err(SshTunnelError::new(
                        format!(
                            "SSH bastion `{}:{}` rejected public-key authentication for user `{}`",
                            config.host, config.port, config.user
                        ),
                        "Verify Tunnel User and that the corresponding public key is present in the bastion's authorized_keys.",
                    ));
                }
            }
            SshTunnelMethod::Password => {
                let password = creds.password.as_deref().ok_or_else(|| {
                    SshTunnelError::new(
                        "Missing SSH password in `ssh_tunnel_credential` secret",
                        "Attach an `ssh_tunnel_credential` secret containing the bastion password.",
                    )
                })?;
                let auth_res = handle
                    .authenticate_password(&config.user, password.as_str())
                    .await
                    .map_err(|err| {
                        SshTunnelError::new(
                            format!(
                                "SSH password authentication to `{}:{}` failed: {}",
                                config.host,
                                config.port,
                                sanitize_ssh_error(&err.to_string())
                            ),
                            "Verify Tunnel User, bastion password, and that PasswordAuthentication is enabled on the bastion.",
                        )
                    })?;
                if !auth_res.success() {
                    return Err(SshTunnelError::new(
                        format!(
                            "SSH bastion `{}:{}` rejected password authentication for user `{}`",
                            config.host, config.port, config.user
                        ),
                        "Verify Tunnel User and rotate the `ssh_tunnel_credential` password secret.",
                    ));
                }
            }
        }

        Ok(Self {
            handle: Arc::new(handle),
            bastion_host: config.host.clone(),
            bastion_port: config.port,
        })
    }

    /// Bastion host configured for this session.
    #[must_use]
    pub fn bastion_host(&self) -> &str {
        &self.bastion_host
    }

    /// Bastion port configured for this session.
    #[must_use]
    pub const fn bastion_port(&self) -> u16 {
        self.bastion_port
    }

    /// Open a `direct-tcpip` stream to `(target_host, target_port)` over the authenticated SSH
    /// session.
    pub async fn open_direct_tcpip(
        &self,
        target_host: &str,
        target_port: u16,
    ) -> std::result::Result<ChannelStream<russh::client::Msg>, SshTunnelError> {
        let channel = self
            .handle
            .channel_open_direct_tcpip(target_host, u32::from(target_port), "127.0.0.1", 0)
            .await
            .map_err(|err| {
                SshTunnelError::new(
                    format!(
                        "SSH bastion `{}:{}` failed to open `direct-tcpip` channel to `{target_host}:{target_port}`: {}",
                        self.bastion_host,
                        self.bastion_port,
                        sanitize_ssh_error(&err.to_string())
                    ),
                    "Verify `AllowTcpForwarding yes` on the SSH bastion and network reachability from the bastion to the target database.",
                )
            })?;
        Ok(channel.into_stream())
    }

    /// Start an ephemeral `127.0.0.1:0` loopback TCP forwarder that tunnels every accepted local
    /// connection through a fresh `direct-tcpip` channel to `(target_host, target_port)`.
    ///
    /// Dropping the returned [`SshLoopbackForwarder`] or cancelling `cancel` immediately stops
    /// accepting new connections and closes all active forwarded channels.
    pub async fn start_loopback_forwarder(
        &self,
        target_host: String,
        target_port: u16,
        cancel: CancellationToken,
    ) -> std::result::Result<SshLoopbackForwarder, SshTunnelError> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .await
            .map_err(|err| {
                SshTunnelError::new(
                    format!(
                        "Failed to bind ephemeral loopback forwarder for SSH tunnel: {}",
                        sanitize_ssh_error(&err.to_string())
                    ),
                    "Check worker local loopback port availability.",
                )
            })?;
        let local_addr = listener.local_addr().map_err(|err| {
            SshTunnelError::new(
                format!(
                    "Failed to query loopback forwarder address: {}",
                    sanitize_ssh_error(&err.to_string())
                ),
                "Retry the operation.",
            )
        })?;

        let forwarder_cancel = cancel.child_token();
        let task_cancel = forwarder_cancel.clone();
        let handle = Arc::clone(&self.handle);
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    biased;
                    () = task_cancel.cancelled() => break,
                    accepted = listener.accept() => {
                        let Ok((mut inbound, _peer)) = accepted else {
                            break;
                        };
                        let _ = inbound.set_nodelay(true);
                        let conn_handle = Arc::clone(&handle);
                        let conn_host = target_host.clone();
                        let conn_cancel = task_cancel.clone();
                        tokio::spawn(async move {
                            let channel_fut = conn_handle.channel_open_direct_tcpip(
                                conn_host,
                                u32::from(target_port),
                                "127.0.0.1",
                                0,
                            );
                            let channel = tokio::select! {
                                biased;
                                () = conn_cancel.cancelled() => return,
                                res = channel_fut => match res {
                                    Ok(ch) => ch,
                                    Err(_) => return,
                                },
                            };
                            let mut remote = channel.into_stream();
                            tokio::select! {
                                biased;
                                () = conn_cancel.cancelled() => {}
                                _ = tokio::io::copy_bidirectional(&mut inbound, &mut remote) => {}
                            }
                        });
                    }
                }
            }
        });

        Ok(SshLoopbackForwarder {
            local_addr,
            cancel: forwarder_cancel,
            _handle: Arc::clone(&self.handle),
        })
    }

    /// Gracefully disconnect the SSH session.
    pub async fn close(&self) {
        let _ = self
            .handle
            .disconnect(Disconnect::ByApplication, "", "en")
            .await;
    }
}

/// Active ephemeral `127.0.0.1:<port>` loopback forwarder backed by an [`SshTunnelSession`].
///
/// Automatically cancels its accept loop and closes all forwarded channels when dropped.
pub struct SshLoopbackForwarder {
    local_addr: SocketAddr,
    cancel: CancellationToken,
    _handle: Arc<russh::client::Handle<PinnedHostKeyHandler>>,
}

impl fmt::Debug for SshLoopbackForwarder {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SshLoopbackForwarder")
            .field("local_addr", &self.local_addr)
            .finish_non_exhaustive()
    }
}

impl SshLoopbackForwarder {
    /// Ephemeral loopback address (`127.0.0.1:<port>`) accepting local connections to forward.
    #[must_use]
    pub const fn local_addr(&self) -> SocketAddr {
        self.local_addr
    }
}

impl Drop for SshLoopbackForwarder {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}

fn sanitize_ssh_error(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let trimmed = cleaned.trim();
    const MAX_LEN: usize = 200;
    if trimmed.chars().count() <= MAX_LEN {
        trimmed.to_owned()
    } else {
        let mut out: String = trimmed.chars().take(MAX_LEN).collect();
        out.push_str("...");
        out
    }
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use serde_json::json;
    use uuid::Uuid;

    use super::*;

    #[test]
    fn from_secret_bytes_parses_json_key_and_passphrase_aliases() {
        let key_body = format!(
            "-----BEGIN OPENSSH PRIVATE KEY-----\n{}\n-----END OPENSSH PRIVATE KEY-----",
            Uuid::new_v4()
        );
        let passphrase = Uuid::new_v4().to_string();
        let payload = json!({
            "ssh_key": key_body,
            "key_passphrase": passphrase,
            "extra_number": 42,
        })
        .to_string();

        let creds = SshTunnelCredentials::from_secret_bytes(
            &SecretBytes::new(payload.into_bytes()),
            SshTunnelMethod::SshKey,
        )
        .expect("parse ssh key json");

        assert_eq!(
            creds.private_key_pem.as_deref().map(String::as_str),
            Some(key_body.as_str())
        );
        assert_eq!(
            creds.passphrase.as_deref().map(String::as_str),
            Some(passphrase.as_str())
        );
        assert!(creds.password.is_none());
    }

    #[test]
    fn from_secret_bytes_parses_json_password_and_rejects_missing_password() {
        let pw = Uuid::new_v4().to_string();
        let payload = json!({
            "password": null,
            "pass": pw,
        })
        .to_string();

        let creds = SshTunnelCredentials::from_secret_bytes(
            &SecretBytes::new(payload.into_bytes()),
            SshTunnelMethod::Password,
        )
        .expect("parse ssh password json");
        assert_eq!(
            creds.password.as_deref().map(String::as_str),
            Some(pw.as_str())
        );

        let missing = json!({ "password": "   " }).to_string();
        let err = SshTunnelCredentials::from_secret_bytes(
            &SecretBytes::new(missing.into_bytes()),
            SshTunnelMethod::Password,
        )
        .expect_err("whitespace-only password should fail");
        assert!(err.message.contains("bastion password"));
    }
}
