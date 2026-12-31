//! Scaling benchmark for `InMemoryStore` SCIM group membership sync:
//! - One-member `scim_patch_group` on a mapped SCIM group
//! - Full-group `update_scim_group_mapping` role remap
//!
//! Compares two scales (100 groups / 500 users vs 400 groups / 2,000 users) to
//! verify linear rather than quadratic-to-cubic write lock scaling.
//!
//! Run with:
//! `cargo bench -p unbak-server --bench scim_group_sync_latency`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used, clippy::cast_precision_loss)]

use std::hint::black_box;
use std::time::Instant;

use unbak_server::models::{
    Role, ScimGroupPatchInput, ScimGroupWriteInput, ScimTokenAuth, UpdateScimGroupMappingRequest,
};
use unbak_server::{AuthUser, InMemoryStore, MetadataStore, NewUser};
use uuid::Uuid;

struct BenchScale {
    label: &'static str,
    num_groups: usize,
    num_users: usize,
    target_members: usize,
}

struct ScaleResult {
    patch_p50_us: f64,
    patch_p95_us: f64,
    remap_p50_us: f64,
    remap_p95_us: f64,
}

fn summarize_us(samples_ns: &mut [u64]) -> (f64, f64) {
    samples_ns.sort_unstable();
    let n = samples_ns.len().max(1);
    let p50_us = samples_ns[(n * 50) / 100] as f64 / 1_000.0;
    let p95_us = samples_ns[(n * 95) / 100] as f64 / 1_000.0;
    (p50_us, p95_us)
}

async fn run_scale(scale: &BenchScale) -> ScaleResult {
    let store = InMemoryStore::new();
    let admin_profile = store
        .create_user(NewUser {
            username: "scim-bench-admin".to_owned(),
            display_name: "SCIM Bench Admin".to_owned(),
            password_hash: "$argon2id$synthetic-placeholder".to_owned(),
            roles: vec![Role::Admin],
        })
        .await
        .expect("create admin");
    let admin = AuthUser::interactive(admin_profile);
    let scim_caller = ScimTokenAuth {
        token_id: Uuid::new_v4(),
        token_name: "bench-idp".to_owned(),
        token_prefix: "unbak_scim_bench".to_owned(),
    };

    let mut user_ids = Vec::with_capacity(scale.num_users);
    for u in 0..scale.num_users {
        let created = store
            .create_user(NewUser {
                username: format!("scim-bench-user-{u:05}"),
                display_name: format!("SCIM Bench User {u:05}"),
                password_hash: "$argon2id$synthetic-placeholder".to_owned(),
                roles: vec![Role::Viewer],
            })
            .await
            .expect("create bench user");
        user_ids.push(created.id);
    }

    // Create background SCIM groups so any linear scan over `scim_groups` is exercised.
    for g in 0..scale.num_groups.saturating_sub(1) {
        let start = (g * 3) % scale.num_users;
        let members = vec![
            user_ids[start],
            user_ids[(start + 1) % scale.num_users],
            user_ids[(start + 2) % scale.num_users],
        ];
        store
            .scim_create_group(
                &scim_caller,
                ScimGroupWriteInput {
                    display_name: format!("bg-group-{g:04}"),
                    external_id: Some(format!("ext-bg-{g:04}")),
                    member_ids: members,
                },
            )
            .await
            .expect("create background SCIM group");
    }

    // Create the large target group and map it to `operator`.
    let target_group = store
        .scim_create_group(
            &scim_caller,
            ScimGroupWriteInput {
                display_name: "target-large-group".to_owned(),
                external_id: Some("ext-target-large".to_owned()),
                member_ids: user_ids[..scale.target_members].to_vec(),
            },
        )
        .await
        .expect("create target SCIM group");
    let group_id = target_group.group.id;

    store
        .update_scim_group_mapping(
            &admin,
            group_id,
            UpdateScimGroupMappingRequest {
                mapped_role: Some(Role::Operator.as_str().to_owned()),
            },
        )
        .await
        .expect("map target SCIM group");

    let toggle_user = user_ids[scale.target_members];
    const PATCH_ITERS: usize = 10;
    let mut patch_ns = Vec::with_capacity(PATCH_ITERS * 2);
    for _ in 0..PATCH_ITERS {
        let t_add = Instant::now();
        let added = store
            .scim_patch_group(
                &scim_caller,
                group_id,
                ScimGroupPatchInput {
                    add_members: vec![toggle_user],
                    ..Default::default()
                },
            )
            .await
            .expect("patch add single member");
        patch_ns.push(u64::try_from(t_add.elapsed().as_nanos()).unwrap_or(u64::MAX));
        assert_eq!(added.affected_user_ids, vec![toggle_user]);
        black_box(added);

        let t_rem = Instant::now();
        let removed = store
            .scim_patch_group(
                &scim_caller,
                group_id,
                ScimGroupPatchInput {
                    remove_members: vec![toggle_user],
                    ..Default::default()
                },
            )
            .await
            .expect("patch remove single member");
        patch_ns.push(u64::try_from(t_rem.elapsed().as_nanos()).unwrap_or(u64::MAX));
        assert_eq!(removed.affected_user_ids, vec![toggle_user]);
        black_box(removed);
    }

    const REMAP_ITERS: usize = 4;
    let mut remap_ns = Vec::with_capacity(REMAP_ITERS * 2);
    for _ in 0..REMAP_ITERS {
        let t0 = Instant::now();
        let (summary, affected) = store
            .update_scim_group_mapping(
                &admin,
                group_id,
                UpdateScimGroupMappingRequest {
                    mapped_role: Some(Role::Viewer.as_str().to_owned()),
                },
            )
            .await
            .expect("remap to viewer");
        remap_ns.push(u64::try_from(t0.elapsed().as_nanos()).unwrap_or(u64::MAX));
        assert_eq!(affected.len(), scale.target_members);
        black_box(summary);

        let t1 = Instant::now();
        let (summary, affected) = store
            .update_scim_group_mapping(
                &admin,
                group_id,
                UpdateScimGroupMappingRequest {
                    mapped_role: Some(Role::Operator.as_str().to_owned()),
                },
            )
            .await
            .expect("remap to operator");
        remap_ns.push(u64::try_from(t1.elapsed().as_nanos()).unwrap_or(u64::MAX));
        assert_eq!(affected.len(), scale.target_members);
        black_box(summary);
    }

    let (patch_p50_us, patch_p95_us) = summarize_us(&mut patch_ns);
    let (remap_p50_us, remap_p95_us) = summarize_us(&mut remap_ns);
    println!(
        "scim_group_sync_latency::{} ({} groups, {} users, {} target members): \
         patch_1_member p50={patch_p50_us:.1}us p95={patch_p95_us:.1}us | \
         update_mapping p50={remap_p50_us:.1}us p95={remap_p95_us:.1}us",
        scale.label, scale.num_groups, scale.num_users, scale.target_members
    );

    ScaleResult {
        patch_p50_us,
        patch_p95_us,
        remap_p50_us,
        remap_p95_us,
    }
}

fn main() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .enable_all()
        .build()
        .expect("build tokio runtime");
    rt.block_on(async {
        let small = run_scale(&BenchScale {
            label: "small",
            num_groups: 100,
            num_users: 500,
            target_members: 250,
        })
        .await;
        let large = run_scale(&BenchScale {
            label: "large",
            num_groups: 400,
            num_users: 2_000,
            target_members: 1_000,
        })
        .await;

        let patch_ratio = large.patch_p50_us / small.patch_p50_us.max(1.0);
        let remap_ratio = large.remap_p50_us / small.remap_p50_us.max(1.0);
        println!(
            "scim_group_sync_latency::scaling_ratio (4x groups/users/members): \
             patch_1_member={patch_ratio:.2}x (p95 {:.1}us -> {:.1}us) | \
             update_mapping={remap_ratio:.2}x (p95 {:.1}us -> {:.1}us)",
            small.patch_p95_us, large.patch_p95_us, small.remap_p95_us, large.remap_p95_us
        );

        // At 4x scale, quadratic O(M * (G + U)) scaling would be ~16x.
        // Linear/incremental scaling stays well below 10x.
        assert!(
            patch_ratio < 10.0,
            "one-member SCIM PATCH scaled super-linearly: {patch_ratio:.2}x"
        );
        assert!(
            remap_ratio < 10.0,
            "update_scim_group_mapping scaled super-linearly: {remap_ratio:.2}x"
        );
    });
}
