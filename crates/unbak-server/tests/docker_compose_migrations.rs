//! Integration test verifying that `deploy/docker-compose.yml` mounts every
//! `migrations/*.up.sql` file into PostgreSQL initdb in lexical order as read-only
//! bind mounts and never mounts `*.down.sql` rollback scripts.

#![forbid(unsafe_code)]

#[test]
fn docker_compose_mounts_all_up_migrations_in_lexical_order() {
    let repo_root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let migrations_dir = repo_root.join("migrations");

    let mut expected_up_migrations = Vec::new();
    for entry in std::fs::read_dir(&migrations_dir).expect("read migrations directory") {
        let entry = entry.expect("read migration dir entry");
        let file_name = entry.file_name().to_string_lossy().into_owned();
        if file_name.ends_with(".up.sql") {
            expected_up_migrations.push(file_name);
        }
    }
    expected_up_migrations.sort();
    assert!(
        !expected_up_migrations.is_empty(),
        "expected at least one migrations/*.up.sql file"
    );

    let compose_path = repo_root.join("deploy/docker-compose.yml");
    let compose = std::fs::read_to_string(&compose_path).expect("read deploy/docker-compose.yml");

    assert!(
        !compose.contains(".down.sql"),
        "deploy/docker-compose.yml must never mount *.down.sql rollback scripts"
    );

    let mut in_services = false;
    let mut postgres_indent: Option<usize> = None;
    let mut volumes_indent: Option<usize> = None;
    let mut mounted_migrations = Vec::new();

    for raw_line in compose.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let indent = raw_line.len() - raw_line.trim_start_matches(' ').len();

        if !in_services {
            if indent == 0 && trimmed == "services:" {
                in_services = true;
            }
            continue;
        }

        if indent == 0 {
            break;
        }

        if postgres_indent.is_none() {
            if trimmed == "postgres:" {
                postgres_indent = Some(indent);
            }
            continue;
        }

        let pg_indent = postgres_indent.expect("postgres indent set");
        if indent <= pg_indent {
            break;
        }

        if volumes_indent.is_none() {
            if trimmed == "volumes:" {
                volumes_indent = Some(indent);
            }
            continue;
        }

        let vol_indent = volumes_indent.expect("volumes indent set");
        if indent <= vol_indent {
            break;
        }

        let Some(item) = trimmed.strip_prefix('-') else {
            continue;
        };
        let mount = item.trim().trim_matches('"').trim_matches('\'');

        assert!(
            !mount.contains(".down.sql"),
            "postgres volumes must not mount rollback script: {mount}"
        );

        let parts: Vec<&str> = mount.split(':').collect();
        let Some(&source) = parts.first() else {
            continue;
        };
        let Some(&target) = parts.get(1) else {
            continue;
        };

        if source.trim_end_matches('/') == "../migrations"
            || target.trim_end_matches('/') == "/docker-entrypoint-initdb.d"
        {
            panic!(
                "postgres volumes must mount individual *.up.sql files, not the whole migrations directory: {mount}"
            );
        }

        if let Some(target_file) = target.strip_prefix("/docker-entrypoint-initdb.d/") {
            let source_file = source
                .strip_prefix("../migrations/")
                .unwrap_or_else(|| panic!("unexpected migration source path in mount: {mount}"));
            assert_eq!(
                source_file, target_file,
                "migration source and initdb target filenames must match: {mount}"
            );
            assert!(
                source_file.ends_with(".up.sql"),
                "only *.up.sql migrations may be mounted into initdb: {mount}"
            );
            assert_eq!(
                parts.get(2).copied(),
                Some("ro"),
                "migration bind mount must be read-only (:ro): {mount}"
            );
            mounted_migrations.push(target_file.to_owned());
        }
    }

    assert_eq!(
        mounted_migrations, expected_up_migrations,
        "deploy/docker-compose.yml postgres volumes must mount every migrations/*.up.sql file in lexical order"
    );
}
