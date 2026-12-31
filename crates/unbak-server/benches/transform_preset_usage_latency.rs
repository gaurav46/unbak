//! `InMemoryStore::list_transform_preset_usage` read latency, payload size, and concurrent
//! writer contention benchmark on a seeded workspace with 512 policies x 12 tables each
//! across sparse and dense preset usage.
//!
//! Run with:
//! `cargo bench --package unbak-server --bench transform_preset_usage_latency`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used, clippy::cast_precision_loss)]

use std::collections::BTreeMap;
use std::hint::black_box;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use serde_json::json;
use unbak_core::ClassificationLabel;
use unbak_server::models::{
    ColumnAction, CreateConnectionRequest, CreatePolicyRequest, CreatePolicyVersionRequest,
    CreateSinkRequest, CreateTransformPresetRequest, PolicyColumnRule, PolicyDefinition,
    PolicyEnvironment, PolicyRowRule, PolicyTableRule, Role, RowColumnOverride,
    RowColumnOverrideSpec, TableMode, TargetMode, TransformParams, UpdatePolicyRequest,
};
use unbak_server::{
    AuthUser, InMemoryStore, MetadataStore, NewUser, TransformPresetUsageParams,
    hash_password_async, secret_string,
};
use uuid::Uuid;

const POLICY_COUNT: usize = 512;
const TABLES_PER_POLICY: usize = 12;
const COLS_PER_TABLE: usize = 10;
const CUSTOM_PRESET_COUNT: usize = 8;

async fn mk_user(store: &InMemoryStore, username: &str, roles: Vec<Role>) -> AuthUser {
    let pw = secret_string("synthetic-pw-123");
    let hash = hash_password_async(pw).await.expect("hash");
    let profile = store
        .create_user(NewUser {
            username: username.to_owned(),
            display_name: username.to_owned(),
            password_hash: hash,
            roles,
        })
        .await
        .expect("create user");
    AuthUser::interactive(profile)
}

fn format_stats(label: &str, samples_ns: &mut [u64], extra: &str) {
    samples_ns.sort_unstable();
    let total = samples_ns.len();
    let p50_us = samples_ns[(total * 50) / 100] as f64 / 1_000.0;
    let p95_us = samples_ns[(total * 95) / 100] as f64 / 1_000.0;
    let max_us = samples_ns[total - 1] as f64 / 1_000.0;
    println!("{label}: ops={total} p50={p50_us:.1}us p95={p95_us:.1}us max={max_us:.1}us {extra}");
}

async fn seed_workspace(dense: bool) -> (Arc<InMemoryStore>, AuthUser, Vec<Uuid>, Uuid) {
    let store = Arc::new(InMemoryStore::new());
    let steward = mk_user(&store, "bench-steward", vec![Role::DataSteward]).await;
    let op = mk_user(&store, "bench-op", vec![Role::Operator]).await;

    let conn = store
        .create_connection(
            &op,
            CreateConnectionRequest {
                name: "bench-src".to_owned(),
                kind: "mssql-bak".to_owned(),
                config: json!({}),
                secret_id: None,
                ssh_tunnel_secret_id: None,
                worker_zone: None,
            },
        )
        .await
        .expect("conn");
    let sink = store
        .create_sink(
            &op,
            CreateSinkRequest {
                name: "bench-dst".to_owned(),
                kind: "iceberg".to_owned(),
                config: json!({}),
                secret_id: None,
                ssh_tunnel_secret_id: None,
                object_store_url: Some("s3://bucket/preset-usage-bench".to_owned()),
                worker_zone: None,
            },
        )
        .await
        .expect("sink");

    let mut preset_ids = Vec::with_capacity(CUSTOM_PRESET_COUNT);
    for idx in 0..CUSTOM_PRESET_COUNT {
        let preset = store
            .create_transform_preset(
                &steward,
                CreateTransformPresetRequest {
                    name: format!("Custom Preset {idx:02}"),
                    description: format!("Synthetic benchmark preset {idx}"),
                    action: ColumnAction::Redact,
                    key_name: None,
                    transform_params: Some(TransformParams {
                        mask_char: Some("*".to_owned()),
                        keep_last: Some(idx % 5),
                        ..Default::default()
                    }),
                },
            )
            .await
            .expect("create preset");
        preset_ids.push(preset.id);
    }

    let mut target_policy_id = Uuid::nil();
    let referenced_policies = if dense { 256 } else { 10 };

    for p_idx in 0..POLICY_COUNT {
        let policy = store
            .create_policy(
                &steward,
                CreatePolicyRequest {
                    name: format!("Bench-Policy-{p_idx:04}"),
                    description: "preset usage benchmark policy".to_owned(),
                    connection_id: conn.id,
                    sink_id: sink.id,
                    environment: PolicyEnvironment::ProdAnalytics,
                    target_mode: TargetMode::Lake,
                },
            )
            .await
            .expect("create policy");
        if p_idx == 0 {
            target_policy_id = policy.id;
        }

        let uses_preset = p_idx < referenced_policies;
        let preset_idx = p_idx % preset_ids.len();
        let assigned_preset = preset_ids[preset_idx];
        let mut tables = Vec::with_capacity(TABLES_PER_POLICY);
        for t_idx in 0..TABLES_PER_POLICY {
            let mut columns = Vec::with_capacity(COLS_PER_TABLE);
            for c_idx in 0..COLS_PER_TABLE {
                let attach_preset = uses_preset && (c_idx == 1 || (dense && c_idx == 2));
                let is_override = attach_preset && t_idx.is_multiple_of(4);
                columns.push(PolicyColumnRule {
                    column: format!("col_{c_idx:02}"),
                    output_name: None,
                    classification: Some(ClassificationLabel::Public),
                    action: if attach_preset {
                        ColumnAction::Redact
                    } else {
                        ColumnAction::Keep
                    },
                    entity_type: None,
                    key_name: None,
                    transform_params: if attach_preset {
                        Some(TransformParams {
                            mask_char: Some(if is_override {
                                "#".to_owned()
                            } else {
                                "*".to_owned()
                            }),
                            keep_last: Some(preset_idx % 5),
                            ..Default::default()
                        })
                    } else {
                        None
                    },
                    preset_id: attach_preset.then_some(assigned_preset),
                    comment: None,
                    fk_override: false,
                    locked_for_children: false,
                });
            }

            let rows = if uses_preset && t_idx == 0 {
                let mut overrides = BTreeMap::new();
                overrides.insert(
                    "col_03".to_owned(),
                    RowColumnOverride::Detailed(Box::new(RowColumnOverrideSpec {
                        action: ColumnAction::Redact,
                        key_name: None,
                        transform_params: Some(TransformParams {
                            mask_char: Some("*".to_owned()),
                            keep_last: Some(preset_idx % 5),
                            ..Default::default()
                        }),
                        preset_id: Some(assigned_preset),
                    })),
                );
                vec![PolicyRowRule {
                    exclude_when: None,
                    when: Some("region = 'us'".to_owned()),
                    column_overrides: overrides,
                }]
            } else {
                Vec::new()
            };

            tables.push(PolicyTableRule {
                schema_name: "dbo".to_owned(),
                table_name: format!("table_{t_idx:02}"),
                mode: TableMode::DeIdentify,
                incremental: None,
                entity_type: None,
                entity_key_column: None,
                columns,
                rows,
                where_filter: None,
            });
        }

        store
            .create_policy_version(
                &steward,
                policy.id,
                CreatePolicyVersionRequest {
                    definition: PolicyDefinition {
                        tables,
                        subsetting: None,
                        virtual_foreign_keys: Vec::new(),
                    },
                    override_patch: None,
                },
            )
            .await
            .expect("create policy version");
    }

    (store, steward, preset_ids, target_policy_id)
}

async fn bench_scenario(label: &str, dense: bool) {
    let (store, steward, preset_ids, target_policy_id) = seed_workspace(dense).await;
    let target_preset_id = preset_ids[0];

    // Warmup
    let warm = store
        .list_transform_preset_usage(
            unbak_server::models::DEFAULT_WORKSPACE_ID,
            TransformPresetUsageParams::default(),
        )
        .await
        .expect("warmup");
    assert!(!warm.is_empty());
    let full_payload_bytes = serde_json::to_vec(&warm).expect("serialize full").len();

    let warm_summary = store
        .list_transform_preset_usage(
            unbak_server::models::DEFAULT_WORKSPACE_ID,
            TransformPresetUsageParams {
                include_occurrences: Some(false),
                preset_id: None,
            },
        )
        .await
        .expect("warmup summary");
    assert_eq!(warm_summary.len(), warm.len());
    assert!(warm_summary.iter().all(|u| u.occurrences.is_empty()));
    let summary_payload_bytes = serde_json::to_vec(&warm_summary)
        .expect("serialize summary")
        .len();

    let warm_detail = store
        .list_transform_preset_usage(
            unbak_server::models::DEFAULT_WORKSPACE_ID,
            TransformPresetUsageParams {
                include_occurrences: Some(true),
                preset_id: Some(target_preset_id),
            },
        )
        .await
        .expect("warmup detail");
    assert_eq!(warm_detail.len(), 1);
    let detail_payload_bytes = serde_json::to_vec(&warm_detail)
        .expect("serialize detail")
        .len();

    let iterations = 40usize;
    let mut full_samples = Vec::with_capacity(iterations);
    for _ in 0..iterations {
        let t = Instant::now();
        let res = black_box(
            store
                .list_transform_preset_usage(
                    unbak_server::models::DEFAULT_WORKSPACE_ID,
                    TransformPresetUsageParams::default(),
                )
                .await
                .expect("full"),
        );
        assert_eq!(res.len(), warm.len());
        full_samples.push(u64::try_from(t.elapsed().as_nanos()).unwrap_or(u64::MAX));
    }
    format_stats(
        &format!("{label} [full]"),
        &mut full_samples,
        &format!("payload={full_payload_bytes}B"),
    );

    let mut summary_samples = Vec::with_capacity(iterations);
    for _ in 0..iterations {
        let t = Instant::now();
        let res = black_box(
            store
                .list_transform_preset_usage(
                    unbak_server::models::DEFAULT_WORKSPACE_ID,
                    TransformPresetUsageParams {
                        include_occurrences: Some(false),
                        preset_id: None,
                    },
                )
                .await
                .expect("summary"),
        );
        assert_eq!(res.len(), warm.len());
        summary_samples.push(u64::try_from(t.elapsed().as_nanos()).unwrap_or(u64::MAX));
    }
    let summary_reduction =
        (1.0 - (summary_payload_bytes as f64 / full_payload_bytes as f64)) * 100.0;
    format_stats(
        &format!("{label} [summary include_occurrences=false]"),
        &mut summary_samples,
        &format!("payload={summary_payload_bytes}B (-{summary_reduction:.1}%)"),
    );

    let mut detail_samples = Vec::with_capacity(iterations);
    for _ in 0..iterations {
        let t = Instant::now();
        let res = black_box(
            store
                .list_transform_preset_usage(
                    unbak_server::models::DEFAULT_WORKSPACE_ID,
                    TransformPresetUsageParams {
                        include_occurrences: Some(true),
                        preset_id: Some(target_preset_id),
                    },
                )
                .await
                .expect("detail"),
        );
        assert_eq!(res.len(), 1);
        detail_samples.push(u64::try_from(t.elapsed().as_nanos()).unwrap_or(u64::MAX));
    }
    let detail_reduction =
        (1.0 - (detail_payload_bytes as f64 / full_payload_bytes as f64)) * 100.0;
    format_stats(
        &format!("{label} [detail preset_id=<uuid>]"),
        &mut detail_samples,
        &format!("payload={detail_payload_bytes}B (-{detail_reduction:.1}%)"),
    );

    // Concurrent writer latency while 4 readers call full list_transform_preset_usage
    let stop = Arc::new(AtomicBool::new(false));
    let mut readers = Vec::new();
    for _ in 0..4 {
        let st = Arc::clone(&store);
        let flag = Arc::clone(&stop);
        readers.push(tokio::spawn(async move {
            while !flag.load(Ordering::Relaxed) {
                let _ = black_box(
                    st.list_transform_preset_usage(
                        unbak_server::models::DEFAULT_WORKSPACE_ID,
                        TransformPresetUsageParams::default(),
                    )
                    .await
                    .expect("read"),
                );
                tokio::task::yield_now().await;
            }
        }));
    }

    tokio::time::sleep(Duration::from_millis(20)).await;
    let mut writer_full_samples = Vec::with_capacity(50);
    for i in 0..50usize {
        let t = Instant::now();
        store
            .update_policy(
                &steward,
                target_policy_id,
                UpdatePolicyRequest {
                    name: Some(format!("Bench-Policy-0000-wf{i}")),
                    description: None,
                    connection_id: None,
                    sink_id: None,
                    environment: None,
                    target_mode: None,
                },
            )
            .await
            .expect("update_policy");
        writer_full_samples.push(u64::try_from(t.elapsed().as_nanos()).unwrap_or(u64::MAX));
    }
    stop.store(true, Ordering::Relaxed);
    for h in readers {
        h.await.expect("reader join");
    }
    format_stats(
        &format!("{label} [concurrent writer under full readers]"),
        &mut writer_full_samples,
        "",
    );

    // Concurrent writer latency while 4 readers call summary (include_occurrences=false)
    let stop_summary = Arc::new(AtomicBool::new(false));
    let mut summary_readers = Vec::new();
    for _ in 0..4 {
        let st = Arc::clone(&store);
        let flag = Arc::clone(&stop_summary);
        summary_readers.push(tokio::spawn(async move {
            while !flag.load(Ordering::Relaxed) {
                let _ = black_box(
                    st.list_transform_preset_usage(
                        unbak_server::models::DEFAULT_WORKSPACE_ID,
                        TransformPresetUsageParams {
                            include_occurrences: Some(false),
                            preset_id: None,
                        },
                    )
                    .await
                    .expect("read summary"),
                );
                tokio::task::yield_now().await;
            }
        }));
    }

    tokio::time::sleep(Duration::from_millis(20)).await;
    let mut writer_summary_samples = Vec::with_capacity(50);
    for i in 0..50usize {
        let t = Instant::now();
        store
            .update_policy(
                &steward,
                target_policy_id,
                UpdatePolicyRequest {
                    name: Some(format!("Bench-Policy-0000-ws{i}")),
                    description: None,
                    connection_id: None,
                    sink_id: None,
                    environment: None,
                    target_mode: None,
                },
            )
            .await
            .expect("update_policy");
        writer_summary_samples.push(u64::try_from(t.elapsed().as_nanos()).unwrap_or(u64::MAX));
    }
    stop_summary.store(true, Ordering::Relaxed);
    for h in summary_readers {
        h.await.expect("reader join");
    }
    format_stats(
        &format!("{label} [concurrent writer under summary readers]"),
        &mut writer_summary_samples,
        "",
    );
}

fn main() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .enable_all()
        .build()
        .expect("tokio runtime");
    rt.block_on(async {
        bench_scenario("sparse (10/512 policies)", false).await;
        bench_scenario("dense (256/512 policies)", true).await;
    });
}
