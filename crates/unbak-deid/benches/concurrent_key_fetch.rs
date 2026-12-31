//! Release benchmark for bounded concurrent key fetching in `DeidTransform::from_plan`.
//!
//! Run with:
//! `cargo bench -p unbak-deid --bench concurrent_key_fetch`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used, clippy::cast_precision_loss)]

use std::collections::BTreeMap;
use std::hint::black_box;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use unbak_core::{ColumnMeta, Error as CoreError, KeyProvider, SecretBytes, TableId, TableMeta};
use unbak_deid::DeidTransform;
use unbak_policy::{
    ClassificationLabel, ColumnPolicy, ColumnRule, CompiledTablePlan, EnvironmentTag,
    PolicyCompiler, PolicySpec, PolicyState, TableMode, TablePolicy,
};
use unbak_types::{LogicalType, NativeType};

struct InFlightGuard<'a>(&'a AtomicUsize);

impl Drop for InFlightGuard<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

struct LatencyKeyProvider {
    keys: BTreeMap<String, Vec<u8>>,
    delay: Duration,
    get_key_calls: AtomicUsize,
    in_flight: AtomicUsize,
    peak_in_flight: AtomicUsize,
}

impl LatencyKeyProvider {
    fn new(keys: BTreeMap<String, Vec<u8>>, delay: Duration) -> Self {
        Self {
            keys,
            delay,
            get_key_calls: AtomicUsize::new(0),
            in_flight: AtomicUsize::new(0),
            peak_in_flight: AtomicUsize::new(0),
        }
    }

    fn get_calls(&self) -> usize {
        self.get_key_calls.load(Ordering::SeqCst)
    }

    fn peak_in_flight(&self) -> usize {
        self.peak_in_flight.load(Ordering::SeqCst)
    }
}

#[async_trait]
impl KeyProvider for LatencyKeyProvider {
    async fn get_key(&self, key_id: &str) -> unbak_core::Result<SecretBytes> {
        self.get_key_calls.fetch_add(1, Ordering::SeqCst);
        let current = self.in_flight.fetch_add(1, Ordering::SeqCst) + 1;
        let _guard = InFlightGuard(&self.in_flight);
        self.peak_in_flight.fetch_max(current, Ordering::SeqCst);

        if !self.delay.is_zero() {
            tokio::time::sleep(self.delay).await;
        }

        let bytes = self
            .keys
            .get(key_id)
            .ok_or_else(|| CoreError::KeyNotFound {
                key_id: key_id.to_owned(),
            })?;
        Ok(SecretBytes::new(bytes.clone()))
    }
}

fn build_multi_key_plan(num_keys: usize) -> (CompiledTablePlan, BTreeMap<String, Vec<u8>>) {
    let mut columns = Vec::with_capacity(num_keys);
    let mut col_policies = Vec::with_capacity(num_keys);
    let mut classifications = BTreeMap::new();
    let mut key_map = BTreeMap::new();

    for idx in 0..num_keys {
        let col_name = format!("col_{idx:02}");
        let key_ref = format!("key-{idx:02}");
        columns.push(ColumnMeta {
            name: col_name.clone(),
            ordinal: u32::try_from(idx).expect("ordinal fits in u32"),
            native_type: NativeType::new("NVARCHAR(64)"),
            logical_type: LogicalType::Utf8,
            nullable: false,
            is_primary_key: idx == 0,
        });
        classifications.insert(col_name.clone(), ClassificationLabel::PhiDirect);
        col_policies.push(ColumnPolicy::new(
            col_name,
            ColumnRule::Tokenize {
                key_ref: key_ref.clone(),
                format_preserving: false,
            },
        ));
        let raw_key: Vec<u8> = (0..32_u8)
            .map(|b| b.wrapping_add((idx as u8).wrapping_mul(7)))
            .collect();
        key_map.insert(key_ref, raw_key);
    }

    let table_id = TableId::new("dbo", "multi_key_table");
    let table_meta = TableMeta {
        id: table_id.clone(),
        columns,
        primary_key: vec!["col_00".to_owned()],
        foreign_keys: Vec::new(),
        estimated_rows: Some(10),
        estimated_bytes: None,
    };
    let spec = PolicySpec {
        subsetting: None,
        id: "pol-concurrent-keys-bench".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            mode: TableMode::DeIdentify,
            table: table_id,
            columns: col_policies,
            row_rules: Vec::new(),
            entity_binding: None,
            extra_entity_keys: BTreeMap::new(),
            incremental: None,
            where_filter: None,
        }],
        virtual_foreign_keys: Vec::new(),
    };

    let plan = PolicyCompiler::compile(&spec, &table_meta, &classifications).expect("compile plan");
    (plan, key_map)
}

async fn bench_wave(num_keys: usize, delay: Duration) {
    let (plan, key_map) = build_multi_key_plan(num_keys);
    let provider = LatencyKeyProvider::new(key_map, delay);
    let start = Instant::now();
    let transform = DeidTransform::from_plan(plan, &provider)
        .await
        .expect("from_plan");
    let elapsed = start.elapsed();
    let _ = black_box(transform);
    let sequential_ms = (num_keys as f64) * delay.as_secs_f64() * 1_000.0;
    let actual_ms = elapsed.as_secs_f64() * 1_000.0;
    println!(
        "concurrent_key_fetch: keys={num_keys} delay_ms={} calls={} peak_in_flight={} elapsed_ms={actual_ms:.2} sequential_baseline_ms={sequential_ms:.2} speedup={:.1}x",
        delay.as_millis(),
        provider.get_calls(),
        provider.peak_in_flight(),
        sequential_ms / actual_ms.max(1e-6),
    );
}

fn main() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .enable_all()
        .build()
        .expect("build tokio runtime");
    rt.block_on(async {
        bench_wave(16, Duration::from_millis(30)).await;
        bench_wave(32, Duration::from_millis(30)).await;
    });
}
