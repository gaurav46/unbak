//! Process-level integration tests verifying that `unbak-server` fails closed on startup when
//! `UNBAK_KEK_FILE` is configured with invalid permissions, a missing path, or malformed content.

#![forbid(unsafe_code)]

use std::fs;
use std::process::Command;

use unbak_keys::{KEK_LEN, UNBAK_KEK_FILE_ENV};
use uuid::Uuid;

fn server_bin() -> &'static str {
    env!("CARGO_BIN_EXE_unbak-server")
}

#[test]
fn server_exits_nonzero_when_kek_file_is_missing_malformed_or_world_readable() {
    let tmp = std::env::temp_dir().join(format!("unbak-server-kek-bin-{}", Uuid::new_v4()));
    fs::create_dir_all(&tmp).expect("mkdir");

    let missing_pw = tmp.join("missing-admin.pw");

    // 1. Missing UNBAK_KEK_FILE fails closed before bootstrap password checks or listener bind.
    let missing_kek = tmp.join("does-not-exist.kek");
    let out = Command::new(server_bin())
        .args([
            "--bind",
            "127.0.0.1:0",
            "--bootstrap-admin-user",
            "admin",
            "--bootstrap-admin-password-file",
            missing_pw.to_str().expect("str"),
        ])
        .env(UNBAK_KEK_FILE_ENV, &missing_kek)
        .output()
        .expect("run unbak-server with missing KEK file");
    assert!(
        !out.status.success(),
        "server must exit non-zero for missing UNBAK_KEK_FILE"
    );
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(
        stderr.contains("UNBAK_KEK_FILE"),
        "stderr should report UNBAK_KEK_FILE failure, got:\n{stderr}"
    );

    // 2. Malformed 0600 UNBAK_KEK_FILE fails closed.
    let malformed_kek = tmp.join("malformed.kek");
    fs::write(&malformed_kek, "not-a-valid-kek").expect("write malformed");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        fs::set_permissions(&malformed_kek, fs::Permissions::from_mode(0o600)).expect("chmod 0600");
    }
    let out = Command::new(server_bin())
        .args([
            "--bind",
            "127.0.0.1:0",
            "--bootstrap-admin-user",
            "admin",
            "--bootstrap-admin-password-file",
            missing_pw.to_str().expect("str"),
        ])
        .env(UNBAK_KEK_FILE_ENV, &malformed_kek)
        .output()
        .expect("run unbak-server with malformed KEK file");
    assert!(
        !out.status.success(),
        "server must exit non-zero for malformed UNBAK_KEK_FILE"
    );
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(
        stderr.contains("UNBAK_KEK_FILE"),
        "stderr should report UNBAK_KEK_FILE failure, got:\n{stderr}"
    );

    // 3. Mode 0644 UNBAK_KEK_FILE fails closed on Unix without leaking key bytes.
    let valid_kek = tmp.join("valid.kek");
    let synthetic_key_hex = "9c".repeat(KEK_LEN);
    fs::write(
        &valid_kek,
        format!("{{\"active_kek_id\":\"kek-v1\",\"keys\":{{\"kek-v1\":\"{synthetic_key_hex}\"}}}}"),
    )
    .expect("write valid kek");

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        fs::set_permissions(&valid_kek, fs::Permissions::from_mode(0o644)).expect("chmod 0644");
        let out = Command::new(server_bin())
            .args([
                "--bind",
                "127.0.0.1:0",
                "--bootstrap-admin-user",
                "admin",
                "--bootstrap-admin-password-file",
                missing_pw.to_str().expect("str"),
            ])
            .env(UNBAK_KEK_FILE_ENV, &valid_kek)
            .output()
            .expect("run unbak-server with 0644 KEK file");
        assert!(
            !out.status.success(),
            "server must exit non-zero for 0644 UNBAK_KEK_FILE"
        );
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert!(
            stderr.contains("UNBAK_KEK_FILE") && stderr.contains("0644"),
            "stderr should report UNBAK_KEK_FILE and mode 0644, got:\n{stderr}"
        );
        assert!(
            !stderr.contains(&synthetic_key_hex),
            "stderr must never leak KEK material"
        );

        // Tighten permissions to 0600 and confirm startup proceeds past KEK loading to the
        // missing bootstrap password file error.
        fs::set_permissions(&valid_kek, fs::Permissions::from_mode(0o600)).expect("chmod 0600");
        let out = Command::new(server_bin())
            .args([
                "--bind",
                "127.0.0.1:0",
                "--bootstrap-admin-user",
                "admin",
                "--bootstrap-admin-password-file",
                missing_pw.to_str().expect("str"),
            ])
            .env(UNBAK_KEK_FILE_ENV, &valid_kek)
            .output()
            .expect("run unbak-server with 0600 KEK file");
        assert!(!out.status.success());
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert!(
            stderr.contains("failed to read bootstrap password file"),
            "0600 KEK file should pass KEK validation and reach bootstrap password check, got:\n{stderr}"
        );
    }

    // 4. Empty or whitespace-only UNBAK_KEK_FILE falls back to ephemeral KEK provider and
    //    proceeds past KEK validation to the bootstrap password check.
    for empty_val in ["", "   "] {
        let out = Command::new(server_bin())
            .args([
                "--bind",
                "127.0.0.1:0",
                "--bootstrap-admin-user",
                "admin",
                "--bootstrap-admin-password-file",
                missing_pw.to_str().expect("str"),
            ])
            .env(UNBAK_KEK_FILE_ENV, empty_val)
            .output()
            .expect("run unbak-server with empty UNBAK_KEK_FILE");
        assert!(!out.status.success());
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert!(
            stderr.contains("failed to read bootstrap password file"),
            "empty UNBAK_KEK_FILE should fall back to ephemeral KEK, got:\n{stderr}"
        );
    }

    let _ = fs::remove_dir_all(&tmp);
}
