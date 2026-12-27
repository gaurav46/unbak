//! Regression tests verifying bounded concurrent key fetching in `DeidTransform::from_plan`.

#![forbid(unsafe_code)]
#![expect(clippy::expect_used)]

use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use arrow_array::{Array as _, RecordBatch, StringArray};
use arrow_schema::{DataType, Field, Schema};
use async_trait::async_trait;
use unbak_core::{
    ColumnMeta, Error as CoreError, KeyProvider, SecretBytes, TableId, TableMeta, Transform,
};
use unbak_deid::{DeidError, DeidTransform};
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

struct CountingLatencyKeyProvider {
    keys: BTreeMap<String, Vec<u8>>,
    delay: Duration,
    get_key_calls: AtomicUsize,
    in_flight: AtomicUsize,
    peak_in_flight: AtomicUsize,
}

impl CountingLatencyKeyProvider {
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
impl KeyProvider for CountingLatencyKeyProvider {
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

fn build_multi_key_plan(
    num_keys: usize,
) -> (CompiledTablePlan, Arc<Schema>, BTreeMap<String, Vec<u8>>) {
    let mut columns = Vec::with_capacity(num_keys);
    let mut fields = Vec::with_capacity(num_keys);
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
        fields.push(Field::new(col_name.clone(), DataType::Utf8, false));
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
        id: "pol-concurrent-keys".to_owned(),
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
        }],
        virtual_foreign_keys: Vec::new(),
    };

    let plan = PolicyCompiler::compile(&spec, &table_meta, &classifications).expect("compile plan");
    assert_eq!(plan.required_key_refs.len(), num_keys);
    (plan, Arc::new(Schema::new(fields)), key_map)
}

#[tokio::test]
async fn from_plan_fetches_16_keys_concurrently_and_reduces_latency() {
    let (plan, input_schema, key_map) = build_multi_key_plan(16);
    let delay = Duration::from_millis(30);
    let provider = CountingLatencyKeyProvider::new(key_map.clone(), delay);

    let start = Instant::now();
    let transform = DeidTransform::from_plan(plan.clone(), &provider)
        .await
        .expect("from_plan");
    let elapsed = start.elapsed();

    assert_eq!(provider.get_calls(), 16);
    assert!(
        provider.peak_in_flight() >= 8 && provider.peak_in_flight() <= 16,
        "expected concurrent fetching up to bound 16, got peak_in_flight={}",
        provider.peak_in_flight()
    );
    // Sequential fetching of 16 keys at 30ms each would take >= 480ms.
    // One parallel wave of 16 takes ~30ms.
    assert!(
        elapsed < Duration::from_millis(200),
        "from_plan took {elapsed:?}; expected one parallel wave well under sequential 480ms"
    );

    // Verify every key was loaded into the exact right BTreeMap entry by running a batch
    // and comparing against a zero-delay reference transform.
    let ref_provider = CountingLatencyKeyProvider::new(key_map, Duration::ZERO);
    let ref_transform = DeidTransform::from_plan(plan, &ref_provider)
        .await
        .expect("ref from_plan");

    let arrays: Vec<Arc<dyn arrow_array::Array>> = (0..16)
        .map(|i| Arc::new(StringArray::from(vec![format!("val-{i}")])) as _)
        .collect();
    let batch = RecordBatch::try_new(input_schema, arrays).expect("batch");

    let out_concurrent = transform.apply(batch.clone()).expect("apply concurrent");
    let out_ref = ref_transform.apply(batch).expect("apply ref");
    assert_eq!(out_concurrent.num_columns(), 16);
    for col_idx in 0..16 {
        let a = out_concurrent
            .column(col_idx)
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("utf8");
        let b = out_ref
            .column(col_idx)
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("utf8");
        assert_eq!(a.value(0), b.value(0));
    }
}

#[tokio::test]
async fn from_plan_respects_concurrency_bound_across_multiple_waves() {
    let (plan, _schema, key_map) = build_multi_key_plan(32);
    let delay = Duration::from_millis(30);
    let provider = CountingLatencyKeyProvider::new(key_map, delay);

    let start = Instant::now();
    let _transform = DeidTransform::from_plan(plan, &provider)
        .await
        .expect("from_plan 32 keys");
    let elapsed = start.elapsed();

    assert_eq!(provider.get_calls(), 32);
    assert!(
        provider.peak_in_flight() <= 16,
        "in-flight key fetches must not exceed concurrency bound 16 (got {})",
        provider.peak_in_flight()
    );
    assert!(
        provider.peak_in_flight() >= 8,
        "expected concurrent waves for 32 keys (got peak_in_flight={})",
        provider.peak_in_flight()
    );
    // Sequential fetching of 32 keys at 30ms each would take >= 960ms.
    // Two parallel waves of 16 take ~60ms.
    assert!(
        elapsed < Duration::from_millis(350),
        "from_plan for 32 keys took {elapsed:?}; expected ~2 waves well under sequential 960ms"
    );
}

#[tokio::test]
async fn from_plan_propagates_missing_key_error_cleanly() {
    let (plan, _schema, mut key_map) = build_multi_key_plan(16);
    key_map.remove("key-07");

    let provider = CountingLatencyKeyProvider::new(key_map, Duration::from_millis(10));
    let err = DeidTransform::from_plan(plan, &provider).await.unwrap_err();
    assert!(
        matches!(
            err,
            DeidError::Core(CoreError::KeyNotFound { ref key_id }) if key_id == "key-07"
        ),
        "unexpected error: {err:?}"
    );
}
