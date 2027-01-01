//! [`DeidTransform`] implementing [`unbak_core::Transform`] over Arrow [`RecordBatch`]es.

use std::borrow::Cow;
use std::collections::btree_map::Entry;
use std::collections::{BTreeMap, HashMap};
use std::fmt;
use std::sync::{Arc, RwLock};

use arrow_array::{
    Array, ArrayRef, BooleanArray, ListArray, RecordBatch, UInt32Array, new_empty_array,
    new_null_array,
};
use arrow_schema::{Schema, SchemaRef};
use arrow_select::filter::filter_record_batch;
use arrow_select::interleave::interleave;
use arrow_select::take::take;
#[cfg(test)]
use arrow_select::zip::zip;
use futures::stream::{self, StreamExt as _, TryStreamExt as _};
use unbak_core::{ByteBudget, KeyProvider, SecretBytes, Transform};
use unbak_policy::{
    BoundPredicate, ColumnRule, CompiledAlgebraicExpr, CompiledColumnPlan, CompiledConditionalRule,
    CompiledTablePlan, CompiledTemplate, DEFAULT_CONTINUOUS_EPSILON,
    DEFAULT_CONTINUOUS_MIN_PARTITION_SIZE, DEFAULT_MAX_CATEGORICAL_DISTINCT,
    DEFAULT_MAX_CATEGORICAL_PARTITIONS, EntityType, GeoRole, ParseErrorFallback, ParsedConstant,
    RowPredicate, TableMode,
};
use unbak_types::LogicalType;

use crate::algebraic::{BoundAlgebraicExpr, evaluate_algebraic_array_with_siblings};
use crate::array_map::{
    broadcast_helper_batch, enforce_preserved_null_elements, flatten_list_array, rebuild_list_array,
};

use crate::categorical::{
    CategoricalDpConfig, CategoricalProfile, CategoricalProfiler, CompiledCategoricalPrefixes,
    EncodedPartitionKeys, WeightedCategoryTable, categorical_array_with_profile,
    custom_categorical_array_with_table,
};
use crate::character_scramble::{
    CompiledCharacterScramblePrefixes, ScrambleScratch, character_scramble_array_with_ref,
};
use crate::character_substitution::{
    CompiledCharacterSubstitution, character_substitution_array,
    character_substitution_array_with_compiled,
};
use crate::composite_string::CompositeStringExecCtx;
use crate::constant::{constant_array, constant_array_parsed, parse_constant_for_column};
use crate::continuous::{
    CompiledContinuousPrefixes, ContinuousProfile, ContinuousProfiler, ContinuousProfilerConfig,
    sample_continuous_group_partitioned,
};
use crate::csprng::CsprngStream;
#[cfg(test)]
use crate::date_shift::DateShiftLookupStats;
use crate::date_shift::{
    DEFAULT_REFERENCE_DATE_DAYS, DateOffsetCache, DateOffsetCacheKey, DateShiftPrefixes,
    DateShiftRef, date_shift_array_with_cache,
};
use crate::entity::{EntityKeyColumn, EntityLinkMap};
use crate::error::{DeidError, Result};
use crate::event_timestamps::{
    CompiledEventTimestampsPrefixes, DEFAULT_MAX_EVENT_TIMESTAMP_TOTAL_BINS,
    EventTimestampsProfile, EventTimestampsProfiler, default_profiler_budget,
    event_timestamps_array_with_profile,
};
#[cfg(test)]
use crate::fake::FakeSeedLookupStats;
use crate::fake::{
    CompiledFakePrefixes, LinkedFakeSeedCache, LinkedFakeSeedCacheKey, fake_array_with_cache,
};
use crate::geo::{
    CompiledGeoPrefix, GeoProfile, GeoProfiler, default_geo_profiler_budget,
    geo_pair_arrays_with_context,
};
use crate::noise::{CompiledNoisePrefixes, NoiseScratch, noise_array_with_ref};
use crate::random_boolean::{CompiledRandomBooleanPrefixes, random_boolean_array_with_ref};
use crate::random_number::{RANDOM_NUMBER_DOMAIN, random_number_array_with_ref};
use crate::random_sampler::CompiledRandomPrefixes;
use crate::random_timestamp::{RANDOM_TIMESTAMP_DOMAIN, random_timestamp_array_with_ref};
use crate::redact::{cast_array, generalize_array, null_array, redact_array};
use crate::regex_mask::{CompiledRegexMaskPlan, regex_mask_array_compiled};
use crate::semi_structured::{
    CompiledSemiStructuredPlan, SemiStructuredFormat, mask_semi_structured_array_compiled,
};
use crate::sequential::{
    SequentialCounter, sequential_integer_array, sequential_integer_array_with_counter,
};
use crate::template::{build_placeholder_slots, evaluate_template_array_with_siblings};
use crate::tokenize::{
    CompiledIntegerKeyPlan, CompiledTokenizePlan, integer_key_array, integer_key_array_compiled,
    tokenize_array, tokenize_array_compiled,
};

/// Test-only counters verifying per-batch offset caching and masked conditional execution.
#[cfg(test)]
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
struct BatchDeidStats {
    date_shift: DateShiftLookupStats,
    fake_seeds: FakeSeedLookupStats,
    conditional_skipped_zero_match: usize,
    conditional_skipped_base_full_match: usize,
    conditional_base_rows_transformed: usize,
    conditional_override_rows_transformed: usize,
    conditional_interleave_calls: usize,
    exclusion_skipped_zero_match: usize,
    exclusion_skipped_all_excluded: usize,
    exclusion_filtered_batches: usize,
    exclude_predicate_binds: usize,
    conditional_predicate_binds: usize,
    schema_binds: usize,
    custom_categorical_runtime_compiles: usize,
    constant_runtime_parses: usize,
    tokenize_runtime_compiles: usize,
    column_hmac_runtime_rebuilds: usize,
    categorical_rng_seeds: usize,
    scramble_rng_seeds: usize,
    partition_key_encodes: usize,
}

#[derive(Debug)]
enum CompiledColumnRuleHmac {
    IntegerKey(Box<CompiledIntegerKeyPlan>),
    Fake(CompiledFakePrefixes),
    DateShift(DateShiftPrefixes),
    Noise(CompiledNoisePrefixes),
    Categorical(CompiledCategoricalPrefixes),
    CustomCategorical(CompiledCategoricalPrefixes),
    CharacterScramble(CompiledCharacterScramblePrefixes),
    CharacterSubstitution(CompiledCharacterSubstitution),
    RandomNumber(CompiledRandomPrefixes),
    RandomBoolean(CompiledRandomBooleanPrefixes),
    RandomTimestamp(CompiledRandomPrefixes),
    Continuous(CompiledContinuousPrefixes),
    EventTimestamps(CompiledEventTimestampsPrefixes),
    Geo(CompiledGeoPrefix),
}

struct BoundSchemaCache {
    schema: SchemaRef,
    output_column_indices: Vec<Option<usize>>,
}

struct BoundPredicateCache {
    schema: SchemaRef,
    predicates: Vec<BoundPredicate>,
}

fn bind_predicate_list<'a, I>(
    cache: &RwLock<Option<Arc<BoundPredicateCache>>>,
    schema: &SchemaRef,
    predicates: I,
    #[cfg(test)] bind_counter: &mut usize,
) -> Result<Arc<BoundPredicateCache>>
where
    I: IntoIterator<Item = &'a RowPredicate>,
{
    {
        let guard = cache
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(cached) = guard.as_ref()
            && (Arc::ptr_eq(&cached.schema, schema) || cached.schema.as_ref() == schema.as_ref())
        {
            return Ok(Arc::clone(cached));
        }
    }

    let bound = predicates
        .into_iter()
        .map(|pred| pred.bind(schema.as_ref()))
        .collect::<unbak_policy::Result<Vec<_>>>()?;
    #[cfg(test)]
    {
        *bind_counter += 1;
    }
    let entry = Arc::new(BoundPredicateCache {
        schema: Arc::clone(schema),
        predicates: bound,
    });
    let mut guard = cache
        .write()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    *guard = Some(Arc::clone(&entry));
    Ok(entry)
}

/// Ephemeral, stateless-across-batches context created once per [`DeidTransform::apply`] call.
///
/// Borrows entity-key columns from the filtered batch without per-row heap allocations, caches
/// lazy entity-keyed date-shift offsets across date columns sharing the same
/// `(entity_key_column, entity_type, key_ref, max_days)` tuple, and caches zeroized 32-byte
/// linked fake HMAC-SHA256 seeds by entity key across columnar and semi-structured rules sharing
/// the same `(entity_key_column, entity_type, key_ref, link_group)` tuple.
struct BatchDeidContext<'a> {
    batch: &'a RecordBatch,
    out_slots: Vec<Option<ArrayRef>>,
    entity_keys: BTreeMap<&'a str, EntityKeyColumn<'a>>,
    date_offsets: BTreeMap<DateOffsetCacheKey<'a>, DateOffsetCache>,
    linked_fake_seeds: BTreeMap<LinkedFakeSeedCacheKey<'a>, LinkedFakeSeedCache>,
    partition_keys: BTreeMap<Vec<(&'a str, bool)>, EncodedPartitionKeys>,
    categorical_rng: CsprngStream,
    noise_rng: NoiseScratch,
    scramble_scratch: ScrambleScratch,
    continuous_group_outputs: BTreeMap<String, Vec<ArrayRef>>,
    event_sequence_state: BTreeMap<String, Vec<Option<i128>>>,
    geo_group_outputs: BTreeMap<String, (ArrayRef, ArrayRef)>,
    #[cfg(test)]
    stats: BatchDeidStats,
}

impl<'a> BatchDeidContext<'a> {
    fn new(batch: &'a RecordBatch, output_col_count: usize) -> Self {
        Self {
            batch,
            out_slots: vec![None; output_col_count],
            entity_keys: BTreeMap::new(),
            date_offsets: BTreeMap::new(),
            linked_fake_seeds: BTreeMap::new(),
            partition_keys: BTreeMap::new(),
            categorical_rng: CsprngStream::default(),
            noise_rng: NoiseScratch::default(),
            scramble_scratch: ScrambleScratch::default(),
            continuous_group_outputs: BTreeMap::new(),
            event_sequence_state: BTreeMap::new(),
            geo_group_outputs: BTreeMap::new(),
            #[cfg(test)]
            stats: BatchDeidStats::default(),
        }
    }
}

#[cfg_attr(test, expect(clippy::too_many_arguments))]
fn resolve_encoded_partition_keys<'a, 'b>(
    cache: &'b mut BTreeMap<Vec<(&'a str, bool)>, EncodedPartitionKeys>,
    batch: &RecordBatch,
    output_col_indices: &BTreeMap<String, usize>,
    out_slots: &[Option<ArrayRef>],
    column: &str,
    partition_by: &'a [String],
    use_evaluated: bool,
    #[cfg(test)] encode_counter: &mut usize,
) -> Result<&'b EncodedPartitionKeys> {
    let evaluated_col = |part_col: &str| -> Option<&ArrayRef> {
        if !use_evaluated {
            return None;
        }
        output_col_indices
            .get(part_col)
            .and_then(|&idx| out_slots.get(idx))
            .and_then(Option::as_ref)
    };
    let cache_key: Vec<(&'a str, bool)> = partition_by
        .iter()
        .map(|part_col| {
            (
                part_col.as_str(),
                evaluated_col(part_col.as_str()).is_some(),
            )
        })
        .collect();
    match cache.entry(cache_key) {
        Entry::Occupied(occ) => Ok(occ.into_mut()),
        Entry::Vacant(vac) => {
            let mut partition_arrays: Vec<&dyn Array> = Vec::with_capacity(partition_by.len());
            for part_col in partition_by {
                if let Some(evaluated) = evaluated_col(part_col.as_str()) {
                    partition_arrays.push(evaluated.as_ref());
                } else if let Some(col_arr) = batch.column_by_name(part_col) {
                    partition_arrays.push(col_arr.as_ref());
                } else {
                    return Err(DeidError::MissingColumn {
                        column: part_col.clone(),
                    });
                }
            }
            let encoded =
                EncodedPartitionKeys::encode(column, &partition_arrays, batch.num_rows())?;
            #[cfg(test)]
            {
                *encode_counter += 1;
            }
            Ok(vac.insert(encoded))
        }
    }
}

fn profile_event_timestamps_batch<'a>(
    profilers: &'a mut BTreeMap<String, RegisteredEventTimestampsProfiler>,
    filtered: &RecordBatch,
    filtered_index: &HashMap<&str, usize>,
    encoded_partitions_cache: &mut HashMap<&'a [String], EncodedPartitionKeys>,
    #[cfg(test)] stats: &mut BatchDeidStats,
) -> Result<()> {
    for (profile_key, entry) in profilers {
        let mut stage_arrays: Vec<&dyn Array> = Vec::with_capacity(entry.stage_columns.len());
        for stage_col in &entry.stage_columns {
            let stage_idx = filtered_index
                .get(stage_col.as_str())
                .copied()
                .ok_or_else(|| DeidError::MissingColumn {
                    column: stage_col.clone(),
                })?;
            stage_arrays.push(filtered.column(stage_idx).as_ref());
        }
        let label = entry
            .stage_columns
            .first()
            .map_or(profile_key.as_str(), String::as_str);
        if entry.partition_by.is_empty() {
            entry
                .profiler
                .observe_stage_arrays(label, &stage_arrays, &[])?;
            continue;
        }
        let encoded = match encoded_partitions_cache.entry(entry.partition_by.as_slice()) {
            std::collections::hash_map::Entry::Occupied(occ) => occ.into_mut(),
            std::collections::hash_map::Entry::Vacant(vac) => {
                let mut partition_arrays: Vec<&dyn Array> =
                    Vec::with_capacity(entry.partition_by.len());
                for part_col in &entry.partition_by {
                    let part_idx =
                        filtered_index
                            .get(part_col.as_str())
                            .copied()
                            .ok_or_else(|| DeidError::MissingColumn {
                                column: part_col.clone(),
                            })?;
                    partition_arrays.push(filtered.column(part_idx).as_ref());
                }
                let encoded =
                    EncodedPartitionKeys::encode(label, &partition_arrays, filtered.num_rows())?;
                #[cfg(test)]
                {
                    stats.partition_key_encodes += 1;
                }
                vac.insert(encoded)
            }
        };
        entry
            .profiler
            .observe_stage_arrays_with_encoded_partitions(label, &stage_arrays, encoded)?;
    }
    Ok(())
}

struct RegisteredCategoricalProfiler {
    profiler: CategoricalProfiler,
    partition_by: Vec<String>,
    dp: Option<CategoricalDpConfig>,
    dp_entity_type: EntityType,
    dp_key_ref: Option<String>,
}

struct RegisteredEventTimestampsProfiler {
    profiler: EventTimestampsProfiler,
    stage_columns: Vec<String>,
    partition_by: Vec<String>,
}

struct EventTimestampColumnMeta {
    profile_key: String,
    stage_index: usize,
    stage_columns: Vec<String>,
    partition_by: Vec<String>,
}

#[derive(Clone)]
struct RegisteredContinuousGroup {
    columns: Vec<String>,
    bounds: Vec<(Option<f64>, Option<f64>)>,
    preserve_nulls: Vec<bool>,
    partition_by: Vec<String>,
    max_partitions: usize,
    differential_privacy: bool,
    epsilon: f64,
    min_partition_size: usize,
}

struct RegisteredContinuousProfiler {
    meta: RegisteredContinuousGroup,
    profiler: ContinuousProfiler,
}

struct RegisteredGeoGroup {
    lat_col: String,
    lon_col: String,
}

struct RegisteredGeoProfiler {
    meta: RegisteredGeoGroup,
    profiler: GeoProfiler,
}

struct CompiledTemplatePlan {
    compiled: CompiledTemplate,
    sibling_output_indices: Vec<Option<usize>>,
    placeholder_slots: Vec<usize>,
}

struct CompiledAlgebraicPlan {
    compiled: CompiledAlgebraicExpr,
    bound_expr: BoundAlgebraicExpr,
    sibling_output_indices: Vec<Option<usize>>,
}

/// Arrow-native deterministic de-identification transform executing a compiled
/// [`CompiledTablePlan`].
///
/// Unwraps all required keys from [`KeyProvider`] into zeroizing [`SecretBytes`] buffers at
/// construction time ([`Self::from_plan`]) and executes row exclusions, conditional column rules,
/// all four v1 de-identification techniques, and hidden-column dropping synchronously per batch.
pub struct DeidTransform {
    plan: CompiledTablePlan,
    output_schema: SchemaRef,
    keys: BTreeMap<String, SecretBytes>,
    base_semi_structured: Vec<Option<CompiledSemiStructuredPlan>>,
    conditional_semi_structured: Vec<Option<CompiledSemiStructuredPlan>>,
    base_regex_mask: Vec<Option<CompiledRegexMaskPlan>>,
    conditional_regex_mask: Vec<Option<CompiledRegexMaskPlan>>,
    base_find_and_replace: Vec<Option<crate::find_and_replace::CompiledFindAndReplacePlan>>,
    conditional_find_and_replace: Vec<Option<crate::find_and_replace::CompiledFindAndReplacePlan>>,
    base_custom_categorical: Vec<Option<WeightedCategoryTable>>,
    conditional_custom_categorical: Vec<Option<WeightedCategoryTable>>,
    base_constant: Vec<Option<ParsedConstant>>,
    conditional_constant: Vec<Option<ParsedConstant>>,
    base_tokenize: Vec<Option<CompiledTokenizePlan>>,
    conditional_tokenize: Vec<Option<CompiledTokenizePlan>>,
    base_column_hmac: Vec<Option<CompiledColumnRuleHmac>>,
    conditional_column_hmac: Vec<Option<CompiledColumnRuleHmac>>,
    /// Per-`DeidTransform` (per-partition) monotonic counters for `sequential_integer` rules
    /// (ADR 0010: per-partition monotonic, not globally unique across multi-partition runs or
    /// retries until coordinator-backed range leasing is implemented).
    base_sequential_counters: Vec<Option<SequentialCounter>>,
    conditional_sequential_counters: Vec<Option<SequentialCounter>>,
    base_template: Vec<Option<CompiledTemplatePlan>>,
    conditional_template: Vec<Option<CompiledTemplatePlan>>,
    base_algebraic: Vec<Option<CompiledAlgebraicPlan>>,
    conditional_algebraic: Vec<Option<CompiledAlgebraicPlan>>,
    base_array_map_elem_plans: Vec<Option<CompiledColumnPlan>>,
    conditional_array_map_elem_plans: Vec<Option<CompiledColumnPlan>>,
    output_col_indices: BTreeMap<String, usize>,
    conditional_rules_by_column: Vec<Vec<usize>>,
    bound_schema: RwLock<Option<Arc<BoundSchemaCache>>>,
    bound_where_filter: RwLock<Option<Arc<BoundPredicateCache>>>,
    bound_excludes: RwLock<Option<Arc<BoundPredicateCache>>>,
    bound_conditionals: RwLock<Option<Arc<BoundPredicateCache>>>,
    column_eval_order: Vec<usize>,
    categorical_profilers: BTreeMap<String, RegisteredCategoricalProfiler>,
    categorical_profiles: BTreeMap<String, CategoricalProfile>,
    continuous_profilers: BTreeMap<String, RegisteredContinuousProfiler>,
    continuous_groups: BTreeMap<String, RegisteredContinuousGroup>,
    continuous_profiles: BTreeMap<String, ContinuousProfile>,
    event_timestamp_profilers: BTreeMap<String, RegisteredEventTimestampsProfiler>,
    event_timestamp_profiles: BTreeMap<String, EventTimestampsProfile>,
    event_timestamp_col_meta: BTreeMap<String, EventTimestampColumnMeta>,
    geo_profilers: BTreeMap<String, RegisteredGeoProfiler>,
    geo_groups: BTreeMap<String, RegisteredGeoGroup>,
    geo_profiles: BTreeMap<String, GeoProfile>,
    entity_links: Option<EntityLinkMap>,
    date_ref: DateShiftRef,
    byte_budget: Option<Arc<ByteBudget>>,
}

impl fmt::Debug for DeidTransform {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DeidTransform")
            .field("policy_id", &self.plan.policy_id)
            .field("policy_version", &self.plan.policy_version)
            .field("table", &self.plan.table)
            .field("output_columns", &self.plan.output_columns.len())
            .field("loaded_keys", &self.keys.len())
            .field("has_entity_links", &self.entity_links.is_some())
            .finish_non_exhaustive()
    }
}

const DEFAULT_KEY_FETCH_CONCURRENCY: usize = 16;

impl DeidTransform {
    /// Build a [`DeidTransform`] from a [`CompiledTablePlan`], fetching every required key
    /// referenced by the plan from `key_provider` concurrently (up to a bounded concurrency cap)
    /// into zeroizing [`SecretBytes`] buffers.
    ///
    /// # Errors
    /// Returns [`DeidError`] if schema generation or key retrieval fails.
    #[expect(clippy::too_many_lines)]
    pub async fn from_plan(
        plan: CompiledTablePlan,
        key_provider: &dyn KeyProvider,
    ) -> Result<Self> {
        let output_schema = plan.output_schema()?;
        let keys: BTreeMap<String, SecretBytes> = stream::iter(&plan.required_key_refs)
            .map(|key_ref| async move {
                let secret = key_provider.get_key(key_ref).await?;
                Ok::<(String, SecretBytes), DeidError>((key_ref.clone(), secret))
            })
            .buffer_unordered(DEFAULT_KEY_FETCH_CONCURRENCY)
            .try_collect()
            .await?;
        let table_name = plan.table.to_string();
        let mut categorical_profilers = BTreeMap::new();
        let (
            output_col_indices,
            base_semi_structured,
            base_regex_mask,
            base_find_and_replace,
            base_custom_categorical,
            base_constant,
            base_tokenize,
            base_column_hmac,
            base_sequential_counters,
            base_template,
            base_algebraic,
            base_array_map_elem_plans,
        ) = compile_base_column_plans(&plan, &table_name, &keys, &mut categorical_profilers)?;

        let (
            conditional_rules_by_column,
            conditional_semi_structured,
            conditional_regex_mask,
            conditional_find_and_replace,
            conditional_custom_categorical,
            conditional_constant,
            conditional_tokenize,
            conditional_column_hmac,
            conditional_sequential_counters,
            conditional_template,
            conditional_algebraic,
            conditional_array_map_elem_plans,
        ) = compile_conditional_rules(
            &plan,
            &table_name,
            &output_col_indices,
            &keys,
            &mut categorical_profilers,
        )?;

        let column_eval_order = compute_column_eval_order(&plan, &output_col_indices);
        let (continuous_profilers, continuous_groups) = build_continuous_profilers(&plan);
        let (event_timestamp_profilers, event_timestamp_col_meta) =
            register_event_timestamp_profilers(&plan);
        let (geo_profilers, geo_groups) = register_geo_profilers(&plan);
        let owned_output_col_indices: BTreeMap<String, usize> = output_col_indices
            .into_iter()
            .map(|(k, v)| (k.to_owned(), v))
            .collect();

        Ok(Self {
            plan,
            output_schema,
            keys,
            base_semi_structured,
            conditional_semi_structured,
            base_regex_mask,
            conditional_regex_mask,
            base_find_and_replace,
            conditional_find_and_replace,
            base_custom_categorical,
            conditional_custom_categorical,
            base_constant,
            conditional_constant,
            base_tokenize,
            conditional_tokenize,
            base_column_hmac,
            conditional_column_hmac,
            base_sequential_counters,
            conditional_sequential_counters,
            base_template,
            conditional_template,
            base_algebraic,
            conditional_algebraic,
            base_array_map_elem_plans,
            conditional_array_map_elem_plans,
            output_col_indices: owned_output_col_indices,
            conditional_rules_by_column,
            bound_schema: RwLock::new(None),
            bound_where_filter: RwLock::new(None),
            bound_excludes: RwLock::new(None),
            bound_conditionals: RwLock::new(None),
            column_eval_order,
            categorical_profilers,
            categorical_profiles: BTreeMap::new(),
            continuous_profilers,
            continuous_groups,
            continuous_profiles: BTreeMap::new(),
            event_timestamp_profilers,
            event_timestamp_profiles: BTreeMap::new(),
            event_timestamp_col_meta,
            geo_profilers,
            geo_groups,
            geo_profiles: BTreeMap::new(),
            entity_links: None,
            date_ref: DateShiftRef::from_reference_date_days(DEFAULT_REFERENCE_DATE_DAYS),
            byte_budget: None,
        })
    }

    /// Attach an optional [`ByteBudget`] so per-row semi-structured DOM, CSV field-vector,
    /// template output, and Pass 1 [`GeoProfiler`] allocations are accounted for against the
    /// worker's memory ceiling.
    #[must_use]
    pub fn with_byte_budget(mut self, budget: Arc<ByteBudget>) -> Self {
        for reg in self.geo_profilers.values_mut() {
            reg.profiler.set_budget((*budget).clone());
        }
        self.byte_budget = Some(budget);
        self
    }

    /// Attach an optional `patient ↔ member` [`EntityLinkMap`] so `member` entities inherit their
    /// linked `patient`'s date-shift offset.
    #[must_use]
    pub fn with_entity_links(mut self, links: EntityLinkMap) -> Self {
        self.entity_links = Some(links);
        self
    }

    /// Override the deterministic reference date (days since `1970-01-01`) used for HIPAA Safe
    /// Harbor DOB > 89 age bucketing.
    #[must_use]
    pub fn with_reference_date_days(mut self, days: i32) -> Self {
        self.date_ref = DateShiftRef::from_reference_date_days(days);
        self
    }

    /// Borrow the compiled policy plan executed by this transform.
    #[must_use]
    pub fn plan(&self) -> &CompiledTablePlan {
        &self.plan
    }

    /// Returns `true` when at least one column or conditional rule in the compiled plan uses
    /// two-pass [`ColumnRule::Categorical`], [`ColumnRule::Continuous`],
    /// [`ColumnRule::EventTimestamps`], or [`ColumnRule::Geo`] profiling.
    #[must_use]
    pub fn needs_categorical_profiling(&self) -> bool {
        !self.categorical_profilers.is_empty()
            || !self.continuous_profilers.is_empty()
            || !self.event_timestamp_profilers.is_empty()
            || !self.geo_profilers.is_empty()
    }

    /// Returns `true` when at least one column in the compiled plan uses two-pass
    /// [`ColumnRule::Geo`] spatial density profiling.
    #[cfg(test)]
    #[must_use]
    fn needs_geo_profiling(&self) -> bool {
        !self.geo_profilers.is_empty()
    }

    /// Borrow finalized [`GeoProfile`]s keyed by `geo_group` (populated after
    /// [`Self::finalize_categorical_profiles`]).
    #[cfg(test)]
    #[must_use]
    fn geo_profiles(&self) -> &BTreeMap<String, GeoProfile> {
        &self.geo_profiles
    }

    /// Returns `true` when at least one column or conditional rule in the compiled plan uses
    /// two-pass [`ColumnRule::Continuous`] profiling.
    #[must_use]
    pub fn needs_continuous_profiling(&self) -> bool {
        !self.continuous_profilers.is_empty()
    }

    /// Pass 1 for two-pass generators ([`ColumnRule::Categorical`], [`ColumnRule::Continuous`],
    /// and [`ColumnRule::EventTimestamps`]): observe an input Arrow [`RecordBatch`] (after
    /// applying row exclusion predicates) to accumulate bounded per-column/per-sequence profiles
    /// while enforcing `max_categories` and `max_partitions` limits.
    ///
    /// Call once per batch in a multi-batch stream, then call
    /// [`Self::finalize_categorical_profiles`] (or [`Self::finalize_continuous_profiles`]) before
    /// streaming batches through [`Transform::apply`].
    ///
    /// # Errors
    /// Returns [`DeidError::CategoricalCardinalityExceeded`],
    /// [`DeidError::CategoricalPartitionLimitExceeded`],
    /// [`DeidError::ContinuousPartitionLimitExceeded`], or
    /// [`DeidError::EventTimestampPartitionLimitExceeded`] if cardinality/partition limits are
    /// exceeded, or [`DeidError::MissingColumn`] / [`DeidError::UnsupportedType`] if the batch
    /// schema does not match the compiled plan.
    pub fn profile_batch(&mut self, batch: &RecordBatch) -> Result<()> {
        self.profile_batch_impl(
            batch,
            #[cfg(test)]
            None,
        )
    }

    #[cfg(test)]
    fn profile_batch_with_stats(&mut self, batch: &RecordBatch) -> Result<BatchDeidStats> {
        let mut stats = BatchDeidStats::default();
        self.profile_batch_impl(batch, Some(&mut stats))?;
        Ok(stats)
    }

    fn profile_batch_impl(
        &mut self,
        batch: &RecordBatch,
        #[cfg(test)] stats_out: Option<&mut BatchDeidStats>,
    ) -> Result<()> {
        if self.categorical_profilers.is_empty()
            && self.continuous_profilers.is_empty()
            && self.event_timestamp_profilers.is_empty()
            && self.geo_profilers.is_empty()
        {
            return Ok(());
        }
        let schema_index = index_schema_fields(batch.schema_ref().as_ref());
        self.validate_input_schema_with_index(&schema_index)?;
        if matches!(
            self.plan.mode,
            TableMode::Truncate | TableMode::PreserveDestination
        ) {
            return Ok(());
        }

        #[cfg(test)]
        let mut stats = BatchDeidStats::default();
        let filtered = self.apply_exclusions(
            batch,
            #[cfg(test)]
            &mut stats,
        )?;
        if filtered.num_rows() == 0 {
            #[cfg(test)]
            if let Some(slot) = stats_out {
                *slot = stats;
            }
            return Ok(());
        }

        let filtered_index = index_schema_fields(filtered.schema_ref().as_ref());
        let mut encoded_partitions_cache: HashMap<&[String], EncodedPartitionKeys> = HashMap::new();
        for (col_name, entry) in &mut self.categorical_profilers {
            let col_idx = filtered_index
                .get(col_name.as_str())
                .copied()
                .ok_or_else(|| DeidError::MissingColumn {
                    column: col_name.clone(),
                })?;
            if entry.partition_by.is_empty() {
                entry
                    .profiler
                    .observe_array(col_name, filtered.column(col_idx).as_ref())?;
                continue;
            }
            let encoded = match encoded_partitions_cache.entry(entry.partition_by.as_slice()) {
                std::collections::hash_map::Entry::Occupied(occ) => occ.into_mut(),
                std::collections::hash_map::Entry::Vacant(vac) => {
                    let mut partition_arrays: Vec<&dyn Array> =
                        Vec::with_capacity(entry.partition_by.len());
                    for part_col in &entry.partition_by {
                        let part_idx =
                            filtered_index
                                .get(part_col.as_str())
                                .copied()
                                .ok_or_else(|| DeidError::MissingColumn {
                                    column: part_col.clone(),
                                })?;
                        partition_arrays.push(filtered.column(part_idx).as_ref());
                    }
                    let encoded = EncodedPartitionKeys::encode(
                        col_name,
                        &partition_arrays,
                        filtered.num_rows(),
                    )?;
                    #[cfg(test)]
                    {
                        stats.partition_key_encodes += 1;
                    }
                    vac.insert(encoded)
                }
            };
            entry.profiler.observe_array_with_encoded_partitions(
                col_name,
                filtered.column(col_idx).as_ref(),
                encoded,
            )?;
        }
        Self::profile_continuous_batch(
            &mut self.continuous_profilers,
            &filtered,
            &filtered_index,
            &mut encoded_partitions_cache,
            #[cfg(test)]
            &mut stats,
        )?;
        profile_event_timestamps_batch(
            &mut self.event_timestamp_profilers,
            &filtered,
            &filtered_index,
            &mut encoded_partitions_cache,
            #[cfg(test)]
            &mut stats,
        )?;
        self.profile_geo_batch(&filtered, &filtered_index)?;

        #[cfg(test)]
        if let Some(slot) = stats_out {
            *slot = stats;
        }
        Ok(())
    }

    fn profile_continuous_batch<'a>(
        continuous_profilers: &'a mut BTreeMap<String, RegisteredContinuousProfiler>,
        filtered: &RecordBatch,
        filtered_index: &HashMap<&str, usize>,
        encoded_partitions_cache: &mut HashMap<&'a [String], EncodedPartitionKeys>,
        #[cfg(test)] stats: &mut BatchDeidStats,
    ) -> Result<()> {
        for entry in continuous_profilers.values_mut() {
            let mut target_arrays: Vec<&dyn Array> = Vec::with_capacity(entry.meta.columns.len());
            for col_name in &entry.meta.columns {
                let col_idx = filtered_index
                    .get(col_name.as_str())
                    .copied()
                    .ok_or_else(|| DeidError::MissingColumn {
                        column: col_name.clone(),
                    })?;
                target_arrays.push(filtered.column(col_idx).as_ref());
            }
            if entry.meta.partition_by.is_empty() {
                entry
                    .profiler
                    .observe_arrays_with_partitions(&target_arrays, &[])?;
                continue;
            }
            let encoded = match encoded_partitions_cache.entry(entry.meta.partition_by.as_slice()) {
                std::collections::hash_map::Entry::Occupied(occ) => occ.into_mut(),
                std::collections::hash_map::Entry::Vacant(vac) => {
                    let mut partition_arrays: Vec<&dyn Array> =
                        Vec::with_capacity(entry.meta.partition_by.len());
                    for part_col in &entry.meta.partition_by {
                        let part_idx =
                            filtered_index
                                .get(part_col.as_str())
                                .copied()
                                .ok_or_else(|| DeidError::MissingColumn {
                                    column: part_col.clone(),
                                })?;
                        partition_arrays.push(filtered.column(part_idx).as_ref());
                    }
                    let col_label = entry
                        .meta
                        .columns
                        .first()
                        .map_or("<continuous>", String::as_str);
                    let encoded = EncodedPartitionKeys::encode(
                        col_label,
                        &partition_arrays,
                        filtered.num_rows(),
                    )?;
                    #[cfg(test)]
                    {
                        stats.partition_key_encodes += 1;
                    }
                    vac.insert(encoded)
                }
            };
            entry
                .profiler
                .observe_arrays_with_encoded_partitions(&target_arrays, encoded)?;
        }
        Ok(())
    }

    /// Finalize accumulated Pass 1 frequency, continuous, and event-timestamp profiles into
    /// immutable profiles for Pass 2 synthesis inside [`Transform::apply`].
    ///
    /// # Errors
    /// Returns [`DeidError::MissingKey`] if a keyed DP categorical column's key reference is
    /// missing, [`DeidError::Policy`] or [`DeidError::InvalidDpConfig`] if DP parameters are
    /// invalid, or [`DeidError::RngFailed`] if the OS CSPRNG fails while drawing Laplace noise.
    pub fn finalize_categorical_profiles(&mut self) -> Result<()> {
        self.finalize_continuous_profiles()?;
        let profilers = std::mem::take(&mut self.categorical_profilers);
        for (col_name, entry) in profilers {
            let profile = if let Some(dp) = entry.dp {
                let key = match entry.dp_key_ref.as_deref() {
                    Some(kr) => Some(self.keys.get(kr).ok_or_else(|| DeidError::MissingKey {
                        key_ref: kr.to_owned(),
                    })?),
                    None => None,
                };
                entry
                    .profiler
                    .finish_with_dp(&col_name, dp, Some(&entry.dp_entity_type), key)?
            } else {
                entry.profiler.finish()
            };
            self.categorical_profiles.insert(col_name, profile);
        }
        let ts_profilers = std::mem::take(&mut self.event_timestamp_profilers);
        for (profile_key, entry) in ts_profilers {
            self.event_timestamp_profiles
                .insert(profile_key, entry.profiler.finish());
        }
        let geo_profilers = std::mem::take(&mut self.geo_profilers);
        for (geo_group, entry) in geo_profilers {
            self.geo_profiles.insert(geo_group, entry.profiler.finish());
        }
        Ok(())
    }

    fn profile_geo_batch(
        &mut self,
        filtered: &RecordBatch,
        filtered_index: &HashMap<&str, usize>,
    ) -> Result<()> {
        for entry in self.geo_profilers.values_mut() {
            let lat_idx = filtered_index
                .get(entry.meta.lat_col.as_str())
                .copied()
                .ok_or_else(|| DeidError::MissingColumn {
                    column: entry.meta.lat_col.clone(),
                })?;
            let lon_idx = filtered_index
                .get(entry.meta.lon_col.as_str())
                .copied()
                .ok_or_else(|| DeidError::MissingColumn {
                    column: entry.meta.lon_col.clone(),
                })?;
            entry.profiler.observe_pair_arrays(
                &entry.meta.lat_col,
                filtered.column(lat_idx).as_ref(),
                &entry.meta.lon_col,
                filtered.column(lon_idx).as_ref(),
            )?;
        }
        Ok(())
    }

    /// Finalize accumulated Pass 1 [`ContinuousProfiler`]s into immutable [`ContinuousProfile`]s
    /// (applying optional Differential Privacy perturbation and Cholesky factorization).
    ///
    /// # Errors
    /// Returns [`DeidError::InvalidDpConfig`] if any profiler has invalid DP parameters, or
    /// [`DeidError::RngFailed`] if OS CSPRNG fails while sampling DP noise.
    pub fn finalize_continuous_profiles(&mut self) -> Result<()> {
        for entry in self.continuous_profilers.values() {
            entry.profiler.validate_config()?;
        }
        let profilers = std::mem::take(&mut self.continuous_profilers);
        let mut finalized = Vec::with_capacity(profilers.len());
        for (group_key, entry) in profilers {
            finalized.push((group_key, entry.profiler.finish()?));
        }
        for (group_key, profile) in finalized {
            self.continuous_profiles.insert(group_key, profile);
        }
        Ok(())
    }

    fn apply_inner(&self, batch: &RecordBatch) -> Result<RecordBatch> {
        self.apply_inner_impl(
            batch,
            #[cfg(test)]
            None,
        )
    }

    #[cfg(test)]
    fn apply_inner_with_stats(&self, batch: &RecordBatch) -> Result<(RecordBatch, BatchDeidStats)> {
        let mut stats = BatchDeidStats::default();
        let out = self.apply_inner_impl(batch, Some(&mut stats))?;
        Ok((out, stats))
    }

    fn apply_inner_impl(
        &self,
        batch: &RecordBatch,
        #[cfg(test)] stats_out: Option<&mut BatchDeidStats>,
    ) -> Result<RecordBatch> {
        #[cfg(test)]
        let mut exclusion_stats = BatchDeidStats::default();

        let bound_schema = self.bind_input_schema(
            batch.schema_ref(),
            #[cfg(test)]
            Some(&mut exclusion_stats.schema_binds),
        )?;

        if matches!(
            self.plan.mode,
            TableMode::Truncate | TableMode::PreserveDestination
        ) {
            #[cfg(test)]
            if let Some(slot) = stats_out {
                *slot = exclusion_stats;
            }
            return Ok(RecordBatch::new_empty(Arc::clone(&self.output_schema)));
        }

        // 1. Apply row exclusions (`ExcludeWhen`).
        let filtered = self.apply_exclusions(
            batch,
            #[cfg(test)]
            &mut exclusion_stats,
        )?;
        if filtered.num_rows() == 0 {
            #[cfg(test)]
            if let Some(slot) = stats_out {
                *slot = exclusion_stats;
            }
            return Ok(RecordBatch::new_empty(Arc::clone(&self.output_schema)));
        }

        let n = filtered.num_rows();

        // 2. Per-batch context holding lazily borrowed entity-key columns, date-shift caches,
        //    and pre-allocated output slots for topological template evaluation.
        let mut ctx = BatchDeidContext::new(&filtered, self.plan.output_columns.len());
        #[cfg(test)]
        {
            ctx.stats = exclusion_stats;
        }

        // 3. Evaluate conditional-rule row masks once per rule using schema-bound predicates.
        let mut cond_masks: Vec<BooleanArray> =
            Vec::with_capacity(self.plan.conditional_rules.len());
        if !self.plan.conditional_rules.is_empty() {
            let bound_conditionals = bind_predicate_list(
                &self.bound_conditionals,
                filtered.schema_ref(),
                self.plan.conditional_rules.iter().map(|cond| &cond.when),
                #[cfg(test)]
                &mut ctx.stats.conditional_predicate_binds,
            )?;
            for pred in &bound_conditionals.predicates {
                cond_masks.push(pred.evaluate_mask(&filtered)?);
            }
        }

        // 4. Transform each output column in unified topological order (covering both
        //    partitioned categorical `partition_by` and `Template` sibling references), then
        //    assemble in exact compiled output order (hidden & Drop columns are never emitted).
        let out_arrays =
            self.evaluate_output_columns(&filtered, &bound_schema, &cond_masks, n, &mut ctx)?;

        let out = RecordBatch::try_new(Arc::clone(&self.output_schema), out_arrays)
            .map_err(|err| DeidError::arrow("build_output_batch", &err))?;
        #[cfg(test)]
        if let Some(slot) = stats_out {
            ctx.stats.categorical_rng_seeds = ctx.categorical_rng.seed_count();
            ctx.stats.scramble_rng_seeds = ctx.scramble_scratch.seed_count();
            *slot = ctx.stats;
        }
        Ok(out)
    }

    fn evaluate_output_columns<'a>(
        &'a self,
        filtered: &'a RecordBatch,
        bound_schema: &BoundSchemaCache,
        cond_masks: &[BooleanArray],
        n: usize,
        ctx: &mut BatchDeidContext<'a>,
    ) -> Result<Vec<ArrayRef>> {
        let mut active_overrides = Vec::new();
        let mut winning_slot = Vec::new();
        for &col_idx in &self.column_eval_order {
            let col_plan = &self.plan.output_columns[col_idx];
            let input_idx = bound_schema
                .output_column_indices
                .get(col_idx)
                .copied()
                .flatten()
                .ok_or_else(|| DeidError::MissingColumn {
                    column: col_plan.name.clone(),
                })?;
            let src_arr = filtered.column(input_idx);

            active_overrides.clear();
            if let Some(rule_indices) = self.conditional_rules_by_column.get(col_idx) {
                for &cond_idx in rule_indices {
                    if let (Some(cond), Some(mask)) = (
                        self.plan.conditional_rules.get(cond_idx),
                        cond_masks.get(cond_idx),
                    ) {
                        if mask.true_count() == 0 {
                            #[cfg(test)]
                            {
                                ctx.stats.conditional_skipped_zero_match += 1;
                            }
                            continue;
                        }
                        active_overrides.push((cond_idx, cond, mask));
                    }
                }
            }

            let out_col = self.apply_column_with_overrides(
                col_idx,
                col_plan,
                src_arr,
                &active_overrides,
                &mut winning_slot,
                n,
                ctx,
            )?;
            ctx.out_slots[col_idx] = Some(out_col);
        }

        ctx.out_slots
            .drain(..)
            .enumerate()
            .map(|(col_idx, slot)| {
                slot.ok_or_else(|| DeidError::MissingColumn {
                    column: self.plan.output_columns[col_idx].name.clone(),
                })
            })
            .collect()
    }

    fn apply_column_slot<'a>(
        &'a self,
        col_idx: usize,
        col_plan: &'a CompiledColumnPlan,
        override_rule: Option<(usize, &'a CompiledConditionalRule)>,
        src_arr: &ArrayRef,
        row_indices: Option<&[usize]>,
        ctx: &mut BatchDeidContext<'a>,
    ) -> Result<ArrayRef> {
        if let Some((cond_idx, cond)) = override_rule {
            self.apply_column_rule(
                col_plan,
                src_arr,
                &cond.rule,
                self.conditional_semi_structured
                    .get(cond_idx)
                    .and_then(Option::as_ref),
                self.conditional_regex_mask
                    .get(cond_idx)
                    .and_then(Option::as_ref),
                self.conditional_find_and_replace
                    .get(cond_idx)
                    .and_then(Option::as_ref),
                self.conditional_custom_categorical
                    .get(cond_idx)
                    .and_then(Option::as_ref),
                self.conditional_constant
                    .get(cond_idx)
                    .and_then(Option::as_ref),
                self.conditional_tokenize
                    .get(cond_idx)
                    .and_then(Option::as_ref),
                self.conditional_column_hmac
                    .get(cond_idx)
                    .and_then(Option::as_ref),
                self.conditional_sequential_counters
                    .get(cond_idx)
                    .and_then(Option::as_ref),
                self.conditional_template
                    .get(cond_idx)
                    .and_then(Option::as_ref),
                self.conditional_algebraic
                    .get(cond_idx)
                    .and_then(Option::as_ref),
                self.conditional_array_map_elem_plans
                    .get(cond_idx)
                    .and_then(Option::as_ref),
                cond.entity_type.as_ref().or(col_plan.entity_type.as_ref()),
                cond.entity_key_column
                    .as_deref()
                    .or(col_plan.entity_key_column.as_deref()),
                cond.consistency_key_column.as_deref(),
                row_indices,
                ctx,
            )
        } else {
            self.apply_column_rule(
                col_plan,
                src_arr,
                &col_plan.rule,
                self.base_semi_structured
                    .get(col_idx)
                    .and_then(Option::as_ref),
                self.base_regex_mask.get(col_idx).and_then(Option::as_ref),
                self.base_find_and_replace
                    .get(col_idx)
                    .and_then(Option::as_ref),
                self.base_custom_categorical
                    .get(col_idx)
                    .and_then(Option::as_ref),
                self.base_constant.get(col_idx).and_then(Option::as_ref),
                self.base_tokenize.get(col_idx).and_then(Option::as_ref),
                self.base_column_hmac.get(col_idx).and_then(Option::as_ref),
                self.base_sequential_counters
                    .get(col_idx)
                    .and_then(Option::as_ref),
                self.base_template.get(col_idx).and_then(Option::as_ref),
                self.base_algebraic.get(col_idx).and_then(Option::as_ref),
                self.base_array_map_elem_plans
                    .get(col_idx)
                    .and_then(Option::as_ref),
                col_plan.entity_type.as_ref(),
                col_plan.entity_key_column.as_deref(),
                col_plan.consistency_key_column.as_deref(),
                row_indices,
                ctx,
            )
        }
    }

    /// Apply the base rule and any active `ConditionalColumn` overrides for one output column.
    ///
    /// Resolves the final winning rule per row in reverse declaration order (last-match-wins, with
    /// SQL `NULL` predicate entries treated as non-matching), transforms each winning slot at most
    /// once, and assembles the column with at most one `interleave` call.
    ///
    /// Because shadowed rows overwritten by a later rule are skipped, errors that would have been
    /// raised by an earlier rule on those shadowed rows (for example `FailRun` parse or no-match
    /// errors) are not triggered, matching existing full-match and zero-match skip behavior.
    #[expect(clippy::too_many_arguments)]
    fn apply_column_with_overrides<'a>(
        &'a self,
        col_idx: usize,
        col_plan: &'a CompiledColumnPlan,
        src_arr: &ArrayRef,
        active_overrides: &[(usize, &'a CompiledConditionalRule, &BooleanArray)],
        winning_slot: &mut Vec<usize>,
        n: usize,
        ctx: &mut BatchDeidContext<'a>,
    ) -> Result<ArrayRef> {
        let full_override_pos = active_overrides
            .iter()
            .rposition(|(_, _, mask)| mask.true_count() == n && mask.null_count() == 0);

        let (fallback_override, start_override_idx) = if let Some(pos) = full_override_pos
            && let Some(&(cond_idx, cond, _)) = active_overrides.get(pos)
        {
            #[cfg(test)]
            {
                ctx.stats.conditional_skipped_base_full_match += 1;
            }
            (Some((cond_idx, cond)), pos.saturating_add(1))
        } else {
            (None, 0)
        };

        let remaining = active_overrides.get(start_override_idx..).unwrap_or(&[]);
        if remaining.is_empty() {
            let out =
                self.apply_column_slot(col_idx, col_plan, fallback_override, src_arr, None, ctx)?;
            #[cfg(test)]
            if fallback_override.is_some() {
                ctx.stats.conditional_override_rows_transformed += n;
            }
            return Ok(out);
        }

        // Resolve one winning rule slot per row in reverse declaration order
        // (slot 0 = fallback rule; slots 1..=m = remaining overrides in declaration order).
        let slot_count = remaining.len() + 1;
        winning_slot.clear();
        winning_slot.resize(n, 0_usize);
        let mut slot_counts = vec![0_usize; slot_count];
        let mut assigned = 0_usize;

        for (rev_idx, &(_, _, mask)) in remaining.iter().enumerate().rev() {
            let slot = rev_idx + 1;
            let mut claimed = 0_usize;
            if mask.null_count() == 0 {
                for (row_idx, winner) in winning_slot.iter_mut().enumerate() {
                    if *winner == 0 && mask.value(row_idx) {
                        *winner = slot;
                        claimed += 1;
                    }
                }
            } else {
                for (row_idx, winner) in winning_slot.iter_mut().enumerate() {
                    if *winner == 0 && mask.is_valid(row_idx) && mask.value(row_idx) {
                        *winner = slot;
                        claimed += 1;
                    }
                }
            }
            if let Some(count_slot) = slot_counts.get_mut(slot) {
                *count_slot = claimed;
            }
            assigned += claimed;
            if assigned == n {
                break;
            }
        }
        if let Some(base_count) = slot_counts.first_mut() {
            *base_count = n - assigned;
        }
        if fallback_override.is_none() && assigned == n {
            #[cfg(test)]
            {
                ctx.stats.conditional_skipped_base_full_match += 1;
            }
        }

        // If a single rule slot wins all `n` rows, run directly on `src_arr` without `take` or `interleave`.
        if let Some(single_slot) = slot_counts.iter().position(|&count| count == n) {
            let override_rule = if single_slot == 0 {
                fallback_override
            } else {
                remaining
                    .get(single_slot - 1)
                    .map(|&(cond_idx, cond, _)| (cond_idx, cond))
            };
            let out =
                self.apply_column_slot(col_idx, col_plan, override_rule, src_arr, None, ctx)?;
            #[cfg(test)]
            if single_slot == 0 && fallback_override.is_none() {
                ctx.stats.conditional_base_rows_transformed += n;
            } else {
                ctx.stats.conditional_override_rows_transformed += n;
            }
            return Ok(out);
        }

        self.interleave_winning_slots(
            col_idx,
            col_plan,
            src_arr,
            fallback_override,
            remaining,
            winning_slot,
            &slot_counts,
            n,
            ctx,
        )
    }

    #[expect(clippy::too_many_arguments)]
    fn interleave_winning_slots<'a>(
        &'a self,
        col_idx: usize,
        col_plan: &'a CompiledColumnPlan,
        src_arr: &ArrayRef,
        fallback_override: Option<(usize, &'a CompiledConditionalRule)>,
        remaining: &[(usize, &'a CompiledConditionalRule, &BooleanArray)],
        winning_slot: &[usize],
        slot_counts: &[usize],
        n: usize,
        ctx: &mut BatchDeidContext<'a>,
    ) -> Result<ArrayRef> {
        if u32::try_from(n.saturating_sub(1)).is_err() {
            return Err(DeidError::Arrow {
                context: "conditional_column_take",
                kind: "index_overflow",
            });
        }

        let mut slot_to_array_idx: Vec<Option<usize>> = vec![None; slot_counts.len()];
        let mut active_slots: Vec<usize> = Vec::with_capacity(slot_counts.len());
        let mut slot_rows: Vec<Vec<usize>> = Vec::with_capacity(slot_counts.len());
        let mut slot_take_indices: Vec<Vec<u32>> = Vec::with_capacity(slot_counts.len());
        let mut interleave_indices: Vec<(usize, usize)> = Vec::with_capacity(n);

        for (row_idx, &slot) in winning_slot.iter().enumerate() {
            let row_u32 = u32::try_from(row_idx).map_err(|_| DeidError::Arrow {
                context: "conditional_column_take",
                kind: "index_overflow",
            })?;
            let slot_entry = slot_to_array_idx.get_mut(slot).ok_or(DeidError::Arrow {
                context: "conditional_column_take",
                kind: "invalid_slot",
            })?;
            let array_idx = if let Some(idx) = *slot_entry {
                idx
            } else {
                let idx = active_slots.len();
                *slot_entry = Some(idx);
                let cap = slot_counts.get(slot).copied().unwrap_or(0);
                active_slots.push(slot);
                slot_rows.push(Vec::with_capacity(cap));
                slot_take_indices.push(Vec::with_capacity(cap));
                idx
            };
            let (Some(rows), Some(take_ids)) = (
                slot_rows.get_mut(array_idx),
                slot_take_indices.get_mut(array_idx),
            ) else {
                return Err(DeidError::Arrow {
                    context: "conditional_column_take",
                    kind: "invalid_slot",
                });
            };
            let elem_idx = rows.len();
            rows.push(row_idx);
            take_ids.push(row_u32);
            interleave_indices.push((array_idx, elem_idx));
        }

        let mut slot_outputs: Vec<ArrayRef> = Vec::with_capacity(active_slots.len());
        for ((&slot, rows), take_ids) in active_slots
            .iter()
            .zip(slot_rows.iter())
            .zip(slot_take_indices)
        {
            let indices = UInt32Array::from(take_ids);
            let slot_src = take(src_arr.as_ref(), &indices, None)
                .map_err(|err| DeidError::arrow("conditional_column_take", &err))?;
            let override_rule = if slot == 0 {
                fallback_override
            } else {
                remaining
                    .get(slot - 1)
                    .map(|&(cond_idx, cond, _)| (cond_idx, cond))
            };
            let out = self.apply_column_slot(
                col_idx,
                col_plan,
                override_rule,
                &slot_src,
                Some(rows.as_slice()),
                ctx,
            )?;
            #[cfg(test)]
            if slot == 0 && fallback_override.is_none() {
                ctx.stats.conditional_base_rows_transformed += rows.len();
            } else {
                ctx.stats.conditional_override_rows_transformed += rows.len();
            }
            slot_outputs.push(out);
        }

        let refs: Vec<&dyn Array> = slot_outputs.iter().map(ArrayRef::as_ref).collect();
        #[cfg(test)]
        {
            ctx.stats.conditional_interleave_calls += 1;
        }
        interleave(&refs, &interleave_indices)
            .map_err(|err| DeidError::arrow("conditional_column_interleave", &err))
    }

    fn bind_input_schema(
        &self,
        schema: &SchemaRef,
        #[cfg(test)] bind_counter: Option<&mut usize>,
    ) -> Result<Arc<BoundSchemaCache>> {
        {
            let guard = self
                .bound_schema
                .read()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some(cached) = guard.as_ref()
                && (Arc::ptr_eq(&cached.schema, schema)
                    || cached.schema.as_ref() == schema.as_ref())
            {
                return Ok(Arc::clone(cached));
            }
        }

        let schema_index = index_schema_fields(schema.as_ref());
        self.validate_input_schema_with_index(&schema_index)?;
        let output_column_indices = self
            .plan
            .output_columns
            .iter()
            .map(|col_plan| schema_index.get(col_plan.name.as_str()).copied())
            .collect();
        #[cfg(test)]
        if let Some(counter) = bind_counter {
            *counter += 1;
        }
        let entry = Arc::new(BoundSchemaCache {
            schema: Arc::clone(schema),
            output_column_indices,
        });
        let mut guard = self
            .bound_schema
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        *guard = Some(Arc::clone(&entry));
        Ok(entry)
    }

    fn validate_input_schema(&self, input: &SchemaRef) -> Result<()> {
        let _ = self.bind_input_schema(
            input,
            #[cfg(test)]
            None,
        )?;
        Ok(())
    }

    fn validate_input_schema_with_index(&self, schema_index: &HashMap<&str, usize>) -> Result<()> {
        for col in self.plan.selection.projection.columns() {
            if !schema_index.contains_key(col.as_str()) {
                return Err(DeidError::MissingColumn {
                    column: col.clone(),
                });
            }
        }
        Ok(())
    }

    fn apply_exclusions(
        &self,
        batch: &RecordBatch,
        #[cfg(test)] stats: &mut BatchDeidStats,
    ) -> Result<RecordBatch> {
        if (self.plan.where_filter.is_none() && self.plan.exclude_predicates.is_empty())
            || batch.num_rows() == 0
        {
            return Ok(batch.clone());
        }

        let n = batch.num_rows();
        let mut combined_excluded = None;
        let mut all_excluded = false;

        if self.plan.where_filter.is_some() {
            let bound_where = bind_predicate_list(
                &self.bound_where_filter,
                batch.schema_ref(),
                self.plan.where_filter.iter(),
                #[cfg(test)]
                &mut stats.exclude_predicate_binds,
            )?;
            if let Some(pred) = bound_where.predicates.first() {
                // `evaluate_mask` collapses SQL `NULL` to `false`, so only rows where
                // `where_filter` evaluates to `TRUE` are kept (`FALSE` and `NULL` are dropped).
                let included = pred.evaluate_mask(batch)?;
                let included_count = included.true_count();
                if included_count == 0 {
                    all_excluded = true;
                } else if included_count < n {
                    combined_excluded = Some(!included.values());
                }
            }
        }

        if !self.plan.exclude_predicates.is_empty() && !all_excluded {
            let bound_excludes = bind_predicate_list(
                &self.bound_excludes,
                batch.schema_ref(),
                self.plan.exclude_predicates.iter(),
                #[cfg(test)]
                &mut stats.exclude_predicate_binds,
            )?;

            for pred in &bound_excludes.predicates {
                let excluded = pred.evaluate_mask(batch)?;
                if all_excluded {
                    continue;
                }
                let excluded_count = excluded.true_count();
                if excluded_count == 0 {
                    continue;
                }
                if excluded_count == n {
                    all_excluded = true;
                    combined_excluded = None;
                    continue;
                }

                match combined_excluded.take() {
                    None => {
                        combined_excluded = Some(excluded.values().clone());
                    }
                    Some(prev) => {
                        let merged = &prev | excluded.values();
                        if merged.count_set_bits() == n {
                            all_excluded = true;
                        } else {
                            combined_excluded = Some(merged);
                        }
                    }
                }
            }
        }

        if all_excluded {
            #[cfg(test)]
            {
                stats.exclusion_skipped_all_excluded += 1;
            }
            return Ok(RecordBatch::new_empty(batch.schema()));
        }

        let Some(excluded_buf) = combined_excluded else {
            #[cfg(test)]
            {
                stats.exclusion_skipped_zero_match += 1;
            }
            return Ok(batch.clone());
        };

        #[cfg(test)]
        {
            stats.exclusion_filtered_batches += 1;
        }
        let keep_mask = BooleanArray::new(!&excluded_buf, None);
        filter_record_batch(batch, &keep_mask)
            .map_err(|err| DeidError::arrow("exclude_when_filter", &err))
    }

    #[expect(clippy::too_many_arguments)]
    #[expect(clippy::too_many_lines)]
    fn apply_column_rule<'a>(
        &'a self,
        col_plan: &CompiledColumnPlan,
        src_arr: &ArrayRef,
        rule: &'a ColumnRule,
        compiled_semi: Option<&'a CompiledSemiStructuredPlan>,
        compiled_regex: Option<&'a CompiledRegexMaskPlan>,
        compiled_find_and_replace: Option<&'a crate::find_and_replace::CompiledFindAndReplacePlan>,
        compiled_custom_categorical: Option<&'a WeightedCategoryTable>,
        compiled_constant: Option<&'a ParsedConstant>,
        compiled_tokenize: Option<&'a CompiledTokenizePlan>,
        compiled_column_hmac: Option<&'a CompiledColumnRuleHmac>,
        compiled_sequential_counter: Option<&'a SequentialCounter>,
        compiled_template: Option<&'a CompiledTemplatePlan>,
        compiled_algebraic: Option<&'a CompiledAlgebraicPlan>,
        compiled_array_map_elem_plan: Option<&'a CompiledColumnPlan>,
        entity_type: Option<&'a EntityType>,
        entity_key_column: Option<&'a str>,
        consistency_key_column: Option<&'a str>,
        row_indices: Option<&[usize]>,
        ctx: &mut BatchDeidContext<'a>,
    ) -> Result<ArrayRef> {
        match rule {
            ColumnRule::Keep => Ok(Arc::clone(src_arr)),
            ColumnRule::CrossTableSum { .. } => {
                if src_arr.is_empty() {
                    return Ok(Arc::clone(src_arr));
                }
                let injected = ctx
                    .batch
                    .schema()
                    .field_with_name(&col_plan.name)
                    .is_ok_and(|field| {
                        field
                            .metadata()
                            .get(unbak_policy::AGGREGATE_INJECTED_METADATA_KEY)
                            .map(String::as_str)
                            == Some("true")
                    });
                if !injected {
                    return Err(DeidError::Policy(unbak_policy::PolicyError::InvalidRule {
                        table: "<runtime>".to_owned(),
                        column: col_plan.name.clone(),
                        reason:
                            "`cross_table_sum` requires prior aggregate injection via WorkerRunner"
                                .to_owned(),
                    }));
                }
                Ok(Arc::clone(src_arr))
            }
            ColumnRule::Drop | ColumnRule::Null => Ok(null_array(src_arr.as_ref())),
            ColumnRule::Redact {
                mask_char,
                keep_last,
            } => redact_array(&col_plan.name, src_arr.as_ref(), *mask_char, *keep_last),
            ColumnRule::CharacterScramble {
                preserve_case,
                consistent,
                key_ref,
                ..
            } => {
                let key_ctx = self.resolve_optional_consistent_key_context(
                    *consistent,
                    key_ref.as_deref(),
                    entity_type,
                    None,
                    consistency_key_column,
                    ctx.batch,
                    &mut ctx.entity_keys,
                )?;
                let precompiled = match compiled_column_hmac {
                    Some(CompiledColumnRuleHmac::CharacterScramble(p)) => Some(p),
                    _ => None,
                };
                #[cfg(test)]
                if *consistent && precompiled.is_none() {
                    ctx.stats.column_hmac_runtime_rebuilds += 1;
                }
                character_scramble_array_with_ref(
                    &col_plan.name,
                    src_arr.as_ref(),
                    *preserve_case,
                    key_ctx.entity_type,
                    key_ctx.key,
                    key_ctx.entity_keys,
                    row_indices,
                    precompiled,
                    &mut ctx.scramble_scratch,
                )
            }
            ColumnRule::CharacterSubstitution {
                key_ref,
                preserve_case,
            } => {
                if let Some(CompiledColumnRuleHmac::CharacterSubstitution(compiled)) =
                    compiled_column_hmac
                {
                    character_substitution_array_with_compiled(
                        &col_plan.name,
                        src_arr.as_ref(),
                        compiled,
                    )
                } else {
                    #[cfg(test)]
                    {
                        ctx.stats.column_hmac_runtime_rebuilds += 1;
                    }
                    let key = self.lookup_key(key_ref)?;
                    let et = entity_type.unwrap_or(&EntityType::Patient);
                    character_substitution_array(
                        &col_plan.name,
                        src_arr.as_ref(),
                        *preserve_case,
                        et,
                        key,
                    )
                }
            }
            ColumnRule::Tokenize {
                key_ref,
                format_preserving,
            } => {
                if let Some(compiled) = compiled_tokenize {
                    tokenize_array_compiled(
                        &col_plan.name,
                        src_arr.as_ref(),
                        &col_plan.source_type,
                        compiled,
                    )
                } else {
                    #[cfg(test)]
                    {
                        ctx.stats.tokenize_runtime_compiles += 1;
                    }
                    let key = self.lookup_key(key_ref)?;
                    let ent = entity_type.unwrap_or(&EntityType::Patient);
                    tokenize_array(
                        &col_plan.name,
                        src_arr.as_ref(),
                        &col_plan.source_type,
                        ent,
                        key,
                        *format_preserving,
                    )
                }
            }
            ColumnRule::IntegerKey { key_ref, min, max } => {
                let precompiled = match compiled_column_hmac {
                    Some(CompiledColumnRuleHmac::IntegerKey(p)) => Some(p.as_ref()),
                    _ => None,
                };
                if let Some(compiled) = precompiled {
                    integer_key_array_compiled(&col_plan.name, src_arr.as_ref(), compiled)
                } else {
                    #[cfg(test)]
                    {
                        ctx.stats.column_hmac_runtime_rebuilds += 1;
                    }
                    let key = self.lookup_key(key_ref)?;
                    let ent = entity_type.unwrap_or(&EntityType::Patient);
                    integer_key_array(
                        &col_plan.name,
                        src_arr.as_ref(),
                        &col_plan.source_type,
                        ent,
                        key,
                        *min,
                        *max,
                    )
                }
            }
            ColumnRule::Fake {
                key_ref,
                kind,
                link_group,
                email_domain,
                ..
            } => {
                let effective_key_col = consistency_key_column.or(entity_key_column);
                let (key, ent, key_col, keys) = self.resolve_entity_key_context(
                    &col_plan.name,
                    key_ref,
                    entity_type,
                    effective_key_col,
                    ctx.batch,
                    &mut ctx.entity_keys,
                )?;
                let trimmed_group = link_group.as_deref().map(str::trim);
                let cached_seeds = trimmed_group.map(|group| {
                    let cache_key = LinkedFakeSeedCacheKey {
                        entity_key_column: key_col,
                        entity_type: ent,
                        key_ref: key_ref.as_str(),
                        link_group: group,
                    };
                    ctx.linked_fake_seeds.entry(cache_key).or_default()
                });
                let precompiled = match compiled_column_hmac {
                    Some(CompiledColumnRuleHmac::Fake(p)) => Some(p),
                    _ => None,
                };
                #[cfg(test)]
                if precompiled.is_none() {
                    ctx.stats.column_hmac_runtime_rebuilds += 1;
                }
                fake_array_with_cache(
                    &col_plan.name,
                    src_arr.as_ref(),
                    *kind,
                    ent,
                    keys,
                    row_indices,
                    trimmed_group,
                    email_domain.as_deref(),
                    key,
                    precompiled,
                    cached_seeds,
                    #[cfg(test)]
                    Some(&mut ctx.stats.fake_seeds),
                )
            }
            ColumnRule::DateShift {
                key_ref,
                max_days,
                generalize_over_89,
                ..
            } => {
                let effective_key_col = consistency_key_column.or(entity_key_column);
                let (key, ent, key_col, keys) = self.resolve_entity_key_context(
                    &col_plan.name,
                    key_ref,
                    entity_type,
                    effective_key_col,
                    ctx.batch,
                    &mut ctx.entity_keys,
                )?;
                let cache_key = DateOffsetCacheKey {
                    entity_key_column: key_col,
                    entity_type: ent,
                    key_ref: key_ref.as_str(),
                    max_days: *max_days,
                };
                let cached_offsets = ctx.date_offsets.entry(cache_key).or_default();
                let precompiled = match compiled_column_hmac {
                    Some(CompiledColumnRuleHmac::DateShift(p)) => Some(p),
                    _ => None,
                };
                #[cfg(test)]
                if precompiled.is_none() {
                    ctx.stats.column_hmac_runtime_rebuilds += 1;
                }
                date_shift_array_with_cache(
                    &col_plan.name,
                    src_arr.as_ref(),
                    ent,
                    keys,
                    row_indices,
                    key,
                    *max_days,
                    *generalize_over_89,
                    self.date_ref,
                    self.entity_links.as_ref(),
                    precompiled,
                    Some(cached_offsets),
                    #[cfg(test)]
                    Some(&mut ctx.stats.date_shift),
                )
            }
            ColumnRule::Generalize { mode } => {
                generalize_array(&col_plan.name, src_arr.as_ref(), *mode)
            }
            ColumnRule::Cast(target_type) => cast_column(src_arr, target_type),
            ColumnRule::JsonMask {
                path_rules,
                on_parse_error,
            }
            | ColumnRule::XmlMask {
                path_rules,
                on_parse_error,
            }
            | ColumnRule::HtmlMask {
                path_rules,
                on_parse_error,
            } => {
                let format = match rule {
                    ColumnRule::JsonMask { .. } => SemiStructuredFormat::Json,
                    ColumnRule::XmlMask { .. } => SemiStructuredFormat::Xml,
                    _ => SemiStructuredFormat::Html,
                };
                let ent = entity_type.unwrap_or(&EntityType::Patient);
                self.apply_composite_string(
                    compiled_semi,
                    entity_key_column,
                    row_indices,
                    ctx,
                    || {
                        CompiledSemiStructuredPlan::compile(
                            &col_plan.name,
                            format,
                            path_rules,
                            ent,
                            &self.keys,
                        )
                    },
                    |compiled, exec_ctx| {
                        mask_semi_structured_array_compiled(
                            &col_plan.name,
                            src_arr.as_ref(),
                            compiled,
                            *on_parse_error,
                            exec_ctx,
                        )
                    },
                )
            }
            ColumnRule::CsvMask {
                delimiter,
                quote_char,
                preserve_quotes,
                index_rules,
                default_rule,
                on_parse_error,
            } => {
                let ent = entity_type.unwrap_or(&EntityType::Patient);
                self.apply_composite_string(
                    compiled_semi,
                    entity_key_column,
                    row_indices,
                    ctx,
                    || {
                        CompiledSemiStructuredPlan::compile_csv(
                            &col_plan.name,
                            *delimiter,
                            *quote_char,
                            *preserve_quotes,
                            index_rules,
                            default_rule.as_deref(),
                            ent,
                            &self.keys,
                        )
                    },
                    |compiled, exec_ctx| {
                        mask_semi_structured_array_compiled(
                            &col_plan.name,
                            src_arr.as_ref(),
                            compiled,
                            *on_parse_error,
                            exec_ctx,
                        )
                    },
                )
            }
            ColumnRule::RegexMask {
                regex_rules,
                replace_all,
                on_no_match,
            } => {
                let ent = entity_type.unwrap_or(&EntityType::Patient);
                self.apply_composite_string(
                    compiled_regex,
                    entity_key_column,
                    row_indices,
                    ctx,
                    || CompiledRegexMaskPlan::compile(&col_plan.name, regex_rules, ent, &self.keys),
                    |compiled, exec_ctx| {
                        regex_mask_array_compiled(
                            &col_plan.name,
                            src_arr.as_ref(),
                            compiled,
                            *replace_all,
                            *on_no_match,
                            exec_ctx,
                        )
                    },
                )
            }
            ColumnRule::FindAndReplace {
                find,
                replace,
                use_regex,
            } => {
                if let Some(plan) = compiled_find_and_replace {
                    crate::find_and_replace::find_and_replace_array_compiled(
                        &col_plan.name,
                        src_arr.as_ref(),
                        plan,
                    )
                } else {
                    crate::find_and_replace::find_and_replace_array(
                        &col_plan.name,
                        src_arr.as_ref(),
                        find,
                        replace,
                        *use_regex,
                    )
                }
            }
            ColumnRule::Noise {
                mode,
                scale,
                min,
                max,
                consistent,
                key_ref,
                preserve_nulls,
                ..
            } => {
                let key_ctx = self.resolve_optional_consistent_key_context(
                    *consistent,
                    key_ref.as_deref(),
                    entity_type,
                    None,
                    consistency_key_column,
                    ctx.batch,
                    &mut ctx.entity_keys,
                )?;
                let precompiled = match compiled_column_hmac {
                    Some(CompiledColumnRuleHmac::Noise(p)) => Some(p),
                    _ => None,
                };
                #[cfg(test)]
                if *consistent && precompiled.is_none() {
                    ctx.stats.column_hmac_runtime_rebuilds += 1;
                }
                noise_array_with_ref(
                    &col_plan.name,
                    src_arr.as_ref(),
                    *mode,
                    *scale,
                    *min,
                    *max,
                    *preserve_nulls,
                    key_ctx.entity_type,
                    key_ctx.key,
                    key_ctx.entity_keys,
                    row_indices,
                    precompiled,
                    &mut ctx.noise_rng,
                )
            }
            ColumnRule::Constant {
                value,
                preserve_nulls,
            } => {
                if let Some(parsed) = compiled_constant {
                    constant_array_parsed(
                        &col_plan.name,
                        src_arr.as_ref(),
                        &col_plan.source_type,
                        parsed,
                        *preserve_nulls,
                    )
                } else {
                    #[cfg(test)]
                    {
                        ctx.stats.constant_runtime_parses += 1;
                    }
                    constant_array(
                        &col_plan.name,
                        src_arr.as_ref(),
                        &col_plan.source_type,
                        value,
                        *preserve_nulls,
                    )
                }
            }
            ColumnRule::Categorical {
                consistent,
                key_ref,
                max_categories,
                partition_by,
                max_partitions,
                differential_privacy,
                dp_epsilon,
                dp_min_category_count,
                ..
            } => {
                let key_ctx = self.resolve_optional_consistent_key_context(
                    *consistent,
                    key_ref.as_deref(),
                    entity_type,
                    entity_key_column,
                    consistency_key_column,
                    ctx.batch,
                    &mut ctx.entity_keys,
                )?;
                let owned_profile;
                let profile = if let Some(profile) = self.categorical_profiles.get(&col_plan.name) {
                    profile
                } else {
                    let cap = max_categories.unwrap_or(DEFAULT_MAX_CATEGORICAL_DISTINCT);
                    let max_parts = max_partitions.unwrap_or(DEFAULT_MAX_CATEGORICAL_PARTITIONS);
                    let mut profiler = CategoricalProfiler::new_partitioned(cap, max_parts);
                    if partition_by.is_empty() {
                        profiler.observe_array(&col_plan.name, src_arr.as_ref())?;
                    } else {
                        let encoded_raw = resolve_encoded_partition_keys(
                            &mut ctx.partition_keys,
                            ctx.batch,
                            &self.output_col_indices,
                            &ctx.out_slots,
                            &col_plan.name,
                            partition_by,
                            false,
                            #[cfg(test)]
                            &mut ctx.stats.partition_key_encodes,
                        )?;
                        profiler.observe_array_with_encoded_partitions(
                            &col_plan.name,
                            src_arr.as_ref(),
                            encoded_raw,
                        )?;
                    }
                    owned_profile = if *differential_privacy {
                        let dp = CategoricalDpConfig {
                            epsilon: dp_epsilon.map_or(
                                unbak_policy::DEFAULT_CATEGORICAL_DP_EPSILON,
                                unbak_policy::FiniteF64::get,
                            ),
                            min_category_count: dp_min_category_count
                                .unwrap_or(unbak_policy::DEFAULT_CATEGORICAL_DP_MIN_CATEGORY_COUNT),
                        };
                        let dp_key = if *consistent { key_ctx.key } else { None };
                        profiler.finish_with_dp(
                            &col_plan.name,
                            dp,
                            Some(key_ctx.entity_type),
                            dp_key,
                        )?
                    } else {
                        profiler.finish()
                    };
                    &owned_profile
                };
                let precompiled = match compiled_column_hmac {
                    Some(CompiledColumnRuleHmac::Categorical(p)) => Some(p),
                    _ => None,
                };
                #[cfg(test)]
                if *consistent && precompiled.is_none() {
                    ctx.stats.column_hmac_runtime_rebuilds += 1;
                }
                let encoded_partitions = if partition_by.is_empty() {
                    None
                } else {
                    Some(resolve_encoded_partition_keys(
                        &mut ctx.partition_keys,
                        ctx.batch,
                        &self.output_col_indices,
                        &ctx.out_slots,
                        &col_plan.name,
                        partition_by,
                        true,
                        #[cfg(test)]
                        &mut ctx.stats.partition_key_encodes,
                    )?)
                };
                categorical_array_with_profile(
                    &col_plan.name,
                    src_arr.as_ref(),
                    profile,
                    &[],
                    encoded_partitions,
                    key_ctx.entity_type,
                    key_ctx.entity_keys,
                    row_indices,
                    key_ctx.key,
                    precompiled,
                    &mut ctx.categorical_rng,
                    key_ctx.use_ref_domain,
                )
            }
            ColumnRule::Continuous {
                link_group,
                partition_by,
                max_partitions,
                min,
                max,
                differential_privacy,
                epsilon,
                min_partition_size,
                consistent,
                key_ref,
                preserve_nulls,
                ..
            } => {
                let group_key = continuous_group_key(&col_plan.name, link_group.as_deref());
                let group_meta = self.continuous_groups.get(&group_key);

                if row_indices.is_none()
                    && let Some(meta) = group_meta
                    && let Some(cached) = ctx.continuous_group_outputs.get(&group_key)
                    && let Some(pos) = meta.columns.iter().position(|c| c == &col_plan.name)
                {
                    return Ok(Arc::clone(&cached[pos]));
                }

                let key_ctx = self.resolve_optional_consistent_key_context(
                    *consistent,
                    key_ref.as_deref(),
                    entity_type,
                    entity_key_column,
                    consistency_key_column,
                    ctx.batch,
                    &mut ctx.entity_keys,
                )?;
                let mut partition_arrays: Vec<&dyn Array> = Vec::with_capacity(partition_by.len());
                for part_col in partition_by {
                    if let Some(evaluated) = self
                        .output_col_indices
                        .get(part_col.as_str())
                        .and_then(|&idx| ctx.out_slots.get(idx))
                        .and_then(Option::as_ref)
                    {
                        partition_arrays.push(evaluated.as_ref());
                    } else if let Some(col_arr) = ctx.batch.column_by_name(part_col) {
                        partition_arrays.push(col_arr.as_ref());
                    } else {
                        return Err(DeidError::MissingColumn {
                            column: part_col.clone(),
                        });
                    }
                }

                let precompiled = match compiled_column_hmac {
                    Some(CompiledColumnRuleHmac::Continuous(p)) => Some(p),
                    _ => None,
                };
                #[cfg(test)]
                if *consistent && precompiled.is_none() {
                    ctx.stats.column_hmac_runtime_rebuilds += 1;
                }

                if row_indices.is_none()
                    && let Some(meta) = group_meta
                    && meta.columns.len() > 1
                {
                    let mut group_src_arrays: Vec<&dyn Array> =
                        Vec::with_capacity(meta.columns.len());
                    for member_col in &meta.columns {
                        let arr = ctx.batch.column_by_name(member_col).ok_or_else(|| {
                            DeidError::MissingColumn {
                                column: member_col.clone(),
                            }
                        })?;
                        group_src_arrays.push(arr.as_ref());
                    }
                    let owned_profile;
                    let profile = if let Some(p) = self.continuous_profiles.get(&group_key) {
                        p
                    } else {
                        let mut profiler = ContinuousProfiler::new(ContinuousProfilerConfig {
                            columns: meta.columns.clone(),
                            bounds: meta.bounds.clone(),
                            max_partitions: meta.max_partitions,
                            differential_privacy: meta.differential_privacy,
                            epsilon: meta.epsilon,
                            min_partition_size: meta.min_partition_size,
                        });
                        let mut src_part_arrays: Vec<&dyn Array> =
                            Vec::with_capacity(meta.partition_by.len());
                        for part_col in &meta.partition_by {
                            let arr = ctx.batch.column_by_name(part_col).ok_or_else(|| {
                                DeidError::MissingColumn {
                                    column: part_col.clone(),
                                }
                            })?;
                            src_part_arrays.push(arr.as_ref());
                        }
                        profiler
                            .observe_arrays_with_partitions(&group_src_arrays, &src_part_arrays)?;
                        owned_profile = profiler.finish()?;
                        &owned_profile
                    };
                    let label = link_group.as_deref().unwrap_or(&col_plan.name);
                    let outputs = sample_continuous_group_partitioned(
                        label,
                        &group_src_arrays,
                        profile,
                        &partition_arrays,
                        &meta.bounds,
                        &meta.preserve_nulls,
                        key_ctx.entity_type,
                        key_ctx.entity_keys,
                        key_ctx.key,
                        true,
                        key_ctx.use_ref_domain,
                        None,
                        precompiled,
                        &mut ctx.categorical_rng,
                    )?;
                    let pos = meta
                        .columns
                        .iter()
                        .position(|c| c == &col_plan.name)
                        .unwrap_or(0);
                    let result = Arc::clone(&outputs[pos]);
                    ctx.continuous_group_outputs.insert(group_key, outputs);
                    return Ok(result);
                }

                // Univariate (or conditional subset) path.
                let bounds = [(
                    min.map(unbak_policy::FiniteF64::get),
                    max.map(unbak_policy::FiniteF64::get),
                )];
                let preserve = [*preserve_nulls];
                let owned_profile;
                let profile = if let Some(p) = self.continuous_profiles.get(&group_key)
                    && p.columns().len() == 1
                {
                    p
                } else {
                    let mut profiler =
                        ContinuousProfiler::new(ContinuousProfilerConfig::univariate(
                            col_plan.name.clone(),
                            bounds[0].0,
                            bounds[0].1,
                            *max_partitions,
                            *differential_privacy,
                            epsilon.map(unbak_policy::FiniteF64::get),
                            *min_partition_size,
                        ));
                    let mut src_part_arrays: Vec<&dyn Array> =
                        Vec::with_capacity(partition_by.len());
                    for part_col in partition_by {
                        let arr = ctx.batch.column_by_name(part_col).ok_or_else(|| {
                            DeidError::MissingColumn {
                                column: part_col.clone(),
                            }
                        })?;
                        src_part_arrays.push(arr.as_ref());
                    }
                    profiler
                        .observe_arrays_with_partitions(&[src_arr.as_ref()], &src_part_arrays)?;
                    owned_profile = profiler.finish()?;
                    &owned_profile
                };
                let mut outputs = sample_continuous_group_partitioned(
                    &col_plan.name,
                    &[src_arr.as_ref()],
                    profile,
                    &partition_arrays,
                    &bounds,
                    &preserve,
                    key_ctx.entity_type,
                    key_ctx.entity_keys,
                    key_ctx.key,
                    false,
                    key_ctx.use_ref_domain,
                    row_indices,
                    precompiled,
                    &mut ctx.categorical_rng,
                )?;
                Ok(outputs.swap_remove(0))
            }
            ColumnRule::CustomCategorical {
                values,
                consistent,
                key_ref,
                ..
            } => {
                let key_ctx = self.resolve_optional_consistent_key_context(
                    *consistent,
                    key_ref.as_deref(),
                    entity_type,
                    entity_key_column,
                    consistency_key_column,
                    ctx.batch,
                    &mut ctx.entity_keys,
                )?;
                let owned_table;
                let table = if let Some(table) = compiled_custom_categorical {
                    table
                } else {
                    #[cfg(test)]
                    {
                        ctx.stats.custom_categorical_runtime_compiles += 1;
                    }
                    owned_table = WeightedCategoryTable::from_entries(
                        &self.plan.table.to_string(),
                        &col_plan.name,
                        values,
                    )?;
                    &owned_table
                };
                let precompiled = match compiled_column_hmac {
                    Some(CompiledColumnRuleHmac::CustomCategorical(p)) => Some(p),
                    _ => None,
                };
                #[cfg(test)]
                if *consistent && precompiled.is_none() {
                    ctx.stats.column_hmac_runtime_rebuilds += 1;
                }
                custom_categorical_array_with_table(
                    &col_plan.name,
                    src_arr.as_ref(),
                    table,
                    key_ctx.entity_type,
                    key_ctx.entity_keys,
                    row_indices,
                    key_ctx.key,
                    precompiled,
                    &mut ctx.categorical_rng,
                    key_ctx.use_ref_domain,
                )
            }
            ColumnRule::SequentialInteger {
                start,
                step,
                preserve_nulls,
            } => {
                if let Some(counter) = compiled_sequential_counter {
                    sequential_integer_array_with_counter(
                        &col_plan.name,
                        src_arr.as_ref(),
                        counter,
                        *preserve_nulls,
                    )
                } else {
                    sequential_integer_array(
                        &col_plan.name,
                        src_arr.as_ref(),
                        *start,
                        *step,
                        *preserve_nulls,
                    )
                }
            }
            ColumnRule::RandomNumber {
                min,
                max,
                consistent,
                key_ref,
                preserve_nulls,
                ..
            } => {
                let key_ctx = self.resolve_optional_consistent_key_context(
                    *consistent,
                    key_ref.as_deref(),
                    entity_type,
                    None,
                    consistency_key_column,
                    ctx.batch,
                    &mut ctx.entity_keys,
                )?;
                let precompiled = match compiled_column_hmac {
                    Some(CompiledColumnRuleHmac::RandomNumber(p)) => Some(p),
                    _ => None,
                };
                #[cfg(test)]
                if *consistent && precompiled.is_none() {
                    ctx.stats.column_hmac_runtime_rebuilds += 1;
                }
                random_number_array_with_ref(
                    &col_plan.name,
                    src_arr.as_ref(),
                    *min,
                    *max,
                    *preserve_nulls,
                    key_ctx.entity_type,
                    key_ctx.key,
                    key_ctx.entity_keys,
                    row_indices,
                    precompiled,
                    &mut ctx.categorical_rng,
                )
            }
            ColumnRule::RandomBoolean {
                percent_true,
                consistent,
                key_ref,
                preserve_nulls,
                ..
            } => {
                let key_ctx = self.resolve_optional_consistent_key_context(
                    *consistent,
                    key_ref.as_deref(),
                    entity_type,
                    None,
                    consistency_key_column,
                    ctx.batch,
                    &mut ctx.entity_keys,
                )?;
                let precompiled = match compiled_column_hmac {
                    Some(CompiledColumnRuleHmac::RandomBoolean(p)) => Some(p),
                    _ => None,
                };
                #[cfg(test)]
                if *consistent && precompiled.is_none() {
                    ctx.stats.column_hmac_runtime_rebuilds += 1;
                }
                random_boolean_array_with_ref(
                    &col_plan.name,
                    src_arr.as_ref(),
                    *percent_true,
                    *preserve_nulls,
                    key_ctx.entity_type,
                    key_ctx.key,
                    key_ctx.entity_keys,
                    row_indices,
                    precompiled,
                    &mut ctx.categorical_rng,
                )
            }
            ColumnRule::RandomTimestamp {
                start_timestamp,
                end_timestamp,
                consistent,
                key_ref,
                preserve_nulls,
                ..
            } => {
                let key_ctx = self.resolve_optional_consistent_key_context(
                    *consistent,
                    key_ref.as_deref(),
                    entity_type,
                    None,
                    consistency_key_column,
                    ctx.batch,
                    &mut ctx.entity_keys,
                )?;
                let precompiled = match compiled_column_hmac {
                    Some(CompiledColumnRuleHmac::RandomTimestamp(p)) => Some(p),
                    _ => None,
                };
                #[cfg(test)]
                if *consistent && precompiled.is_none() {
                    ctx.stats.column_hmac_runtime_rebuilds += 1;
                }
                random_timestamp_array_with_ref(
                    &col_plan.name,
                    src_arr.as_ref(),
                    start_timestamp,
                    end_timestamp,
                    *preserve_nulls,
                    key_ctx.entity_type,
                    key_ctx.key,
                    key_ctx.entity_keys,
                    row_indices,
                    precompiled,
                    &mut ctx.categorical_rng,
                )
            }
            ColumnRule::Template {
                template,
                preserve_nulls,
                on_null_reference,
            } => {
                if let Some(tpl_plan) = compiled_template {
                    let ordered = tpl_plan.compiled.referenced_columns_ordered();
                    let mut sibling_arrays: Vec<&ArrayRef> = Vec::with_capacity(ordered.len());
                    for (slot_idx, opt_ref_idx) in
                        tpl_plan.sibling_output_indices.iter().enumerate()
                    {
                        let ref_idx = opt_ref_idx.ok_or_else(|| DeidError::MissingColumn {
                            column: ordered[slot_idx].clone(),
                        })?;
                        let arr = ctx.out_slots[ref_idx].as_ref().ok_or_else(|| {
                            DeidError::MissingColumn {
                                column: ordered[slot_idx].clone(),
                            }
                        })?;
                        sibling_arrays.push(arr);
                    }
                    evaluate_template_array_with_siblings(
                        &col_plan.name,
                        &tpl_plan.compiled,
                        src_arr.as_ref(),
                        &sibling_arrays,
                        Some(&tpl_plan.placeholder_slots),
                        *preserve_nulls,
                        *on_null_reference,
                        row_indices,
                        self.byte_budget.as_deref(),
                    )
                } else {
                    let compiled = CompiledTemplate::parse(template).map_err(|err| {
                        DeidError::Policy(unbak_policy::PolicyError::InvalidRule {
                            table: self.plan.table.to_string(),
                            column: col_plan.name.clone(),
                            reason: format!("invalid `template`: {err}"),
                        })
                    })?;
                    let ordered = compiled.referenced_columns_ordered();
                    let mut sibling_arrays: Vec<&ArrayRef> = Vec::with_capacity(ordered.len());
                    for ref_col in ordered {
                        let ref_idx =
                            *self
                                .output_col_indices
                                .get(ref_col.as_str())
                                .ok_or_else(|| DeidError::MissingColumn {
                                    column: ref_col.clone(),
                                })?;
                        let arr = ctx.out_slots[ref_idx].as_ref().ok_or_else(|| {
                            DeidError::MissingColumn {
                                column: ref_col.clone(),
                            }
                        })?;
                        sibling_arrays.push(arr);
                    }
                    evaluate_template_array_with_siblings(
                        &col_plan.name,
                        &compiled,
                        src_arr.as_ref(),
                        &sibling_arrays,
                        None,
                        *preserve_nulls,
                        *on_null_reference,
                        row_indices,
                        self.byte_budget.as_deref(),
                    )
                }
            }
            ColumnRule::Algebraic {
                expression,
                preserve_nulls,
                on_null_reference,
                on_divide_by_zero,
            } => {
                if let Some(alg_plan) = compiled_algebraic {
                    let ordered = alg_plan.compiled.referenced_columns_ordered();
                    let mut sibling_arrays: Vec<&ArrayRef> = Vec::with_capacity(ordered.len());
                    for (slot_idx, opt_ref_idx) in
                        alg_plan.sibling_output_indices.iter().enumerate()
                    {
                        let ref_idx = opt_ref_idx.ok_or_else(|| DeidError::MissingColumn {
                            column: ordered[slot_idx].clone(),
                        })?;
                        let arr = ctx.out_slots[ref_idx].as_ref().ok_or_else(|| {
                            DeidError::MissingColumn {
                                column: ordered[slot_idx].clone(),
                            }
                        })?;
                        sibling_arrays.push(arr);
                    }
                    evaluate_algebraic_array_with_siblings(
                        &col_plan.name,
                        &alg_plan.compiled,
                        &alg_plan.bound_expr,
                        src_arr.as_ref(),
                        &sibling_arrays,
                        *preserve_nulls,
                        *on_null_reference,
                        *on_divide_by_zero,
                        row_indices,
                    )
                } else {
                    let compiled = CompiledAlgebraicExpr::parse(expression).map_err(|err| {
                        DeidError::Policy(unbak_policy::PolicyError::InvalidRule {
                            table: self.plan.table.to_string(),
                            column: col_plan.name.clone(),
                            reason: format!("invalid `algebraic` expression: {err}"),
                        })
                    })?;
                    let ordered = compiled.referenced_columns_ordered();
                    let mut sibling_arrays: Vec<&ArrayRef> = Vec::with_capacity(ordered.len());
                    for ref_col in ordered {
                        let ref_idx =
                            *self
                                .output_col_indices
                                .get(ref_col.as_str())
                                .ok_or_else(|| DeidError::MissingColumn {
                                    column: ref_col.clone(),
                                })?;
                        let arr = ctx.out_slots[ref_idx].as_ref().ok_or_else(|| {
                            DeidError::MissingColumn {
                                column: ref_col.clone(),
                            }
                        })?;
                        sibling_arrays.push(arr);
                    }
                    let bound_expr = BoundAlgebraicExpr::bind(&compiled);
                    evaluate_algebraic_array_with_siblings(
                        &col_plan.name,
                        &compiled,
                        &bound_expr,
                        src_arr.as_ref(),
                        &sibling_arrays,
                        *preserve_nulls,
                        *on_null_reference,
                        *on_divide_by_zero,
                        row_indices,
                    )
                }
            }
            ColumnRule::EventTimestamps {
                partition_by,
                max_partitions,
                consistent,
                key_ref,
                preserve_nulls,
                ..
            } => {
                let key_ctx = self.resolve_optional_consistent_key_context(
                    *consistent,
                    key_ref.as_deref(),
                    entity_type,
                    entity_key_column,
                    consistency_key_column,
                    ctx.batch,
                    &mut ctx.entity_keys,
                )?;
                let meta = self.event_timestamp_col_meta.get(&col_plan.name);
                let effective_partition_by: &[String] =
                    meta.map_or(partition_by.as_slice(), |m| m.partition_by.as_slice());
                let stage_index = meta.map_or(0, |m| m.stage_index);

                let owned_profile;
                let profile_key = meta.map(|m| m.profile_key.as_str());
                let profile = if let Some(pk) = profile_key
                    && let Some(p) = self.event_timestamp_profiles.get(pk)
                {
                    p
                } else {
                    let max_parts = max_partitions.unwrap_or(DEFAULT_MAX_CATEGORICAL_PARTITIONS);
                    let stage_arrays: Vec<&dyn Array> = if let Some(m) = meta {
                        let mut arrs = Vec::with_capacity(m.stage_columns.len());
                        for sc in &m.stage_columns {
                            let a = ctx
                                .batch
                                .column_by_name(sc)
                                .ok_or_else(|| DeidError::MissingColumn { column: sc.clone() })?;
                            arrs.push(a.as_ref());
                        }
                        arrs
                    } else {
                        vec![src_arr.as_ref()]
                    };
                    let mut profiler = EventTimestampsProfiler::new(stage_arrays.len(), max_parts);
                    if effective_partition_by.is_empty() {
                        profiler.observe_stage_arrays(&col_plan.name, &stage_arrays, &[])?;
                    } else {
                        let encoded_raw = resolve_encoded_partition_keys(
                            &mut ctx.partition_keys,
                            ctx.batch,
                            &self.output_col_indices,
                            &ctx.out_slots,
                            &col_plan.name,
                            effective_partition_by,
                            false,
                            #[cfg(test)]
                            &mut ctx.stats.partition_key_encodes,
                        )?;
                        profiler.observe_stage_arrays_with_encoded_partitions(
                            &col_plan.name,
                            &stage_arrays,
                            encoded_raw,
                        )?;
                    }
                    owned_profile = profiler.finish();
                    &owned_profile
                };

                let precompiled = match compiled_column_hmac {
                    Some(CompiledColumnRuleHmac::EventTimestamps(p)) => Some(p),
                    _ => None,
                };
                #[cfg(test)]
                if *consistent && precompiled.is_none() {
                    ctx.stats.column_hmac_runtime_rebuilds += 1;
                }

                let encoded_partitions = if effective_partition_by.is_empty() {
                    None
                } else {
                    Some(resolve_encoded_partition_keys(
                        &mut ctx.partition_keys,
                        ctx.batch,
                        &self.output_col_indices,
                        &ctx.out_slots,
                        &col_plan.name,
                        effective_partition_by,
                        true,
                        #[cfg(test)]
                        &mut ctx.stats.partition_key_encodes,
                    )?)
                };

                let seq_state = profile_key.map(|pk| {
                    ctx.event_sequence_state
                        .entry(pk.to_owned())
                        .or_insert_with(|| vec![None; ctx.batch.num_rows()])
                        .as_mut_slice()
                });

                event_timestamps_array_with_profile(
                    &col_plan.name,
                    src_arr.as_ref(),
                    stage_index,
                    profile,
                    &[],
                    encoded_partitions,
                    *preserve_nulls,
                    key_ctx.entity_type,
                    key_ctx.entity_keys,
                    key_ctx.key,
                    consistency_key_column.is_some(),
                    precompiled,
                    row_indices,
                    seq_state,
                    &mut ctx.categorical_rng,
                )
            }
            ColumnRule::Geo {
                role,
                geo_group,
                grid_size_km,
                min_cell_count,
                consistent,
                key_ref,
                preserve_nulls,
                ..
            } => {
                if let Some((cached_lat, cached_lon)) = ctx.geo_group_outputs.get(geo_group) {
                    return Ok(match role {
                        GeoRole::Latitude => Arc::clone(cached_lat),
                        GeoRole::Longitude => Arc::clone(cached_lon),
                    });
                }

                let group_meta =
                    self.geo_groups
                        .get(geo_group)
                        .ok_or_else(|| DeidError::MissingColumn {
                            column: col_plan.name.clone(),
                        })?;
                let lat_arr = ctx
                    .batch
                    .column_by_name(&group_meta.lat_col)
                    .ok_or_else(|| DeidError::MissingColumn {
                        column: group_meta.lat_col.clone(),
                    })?;
                let lon_arr = ctx
                    .batch
                    .column_by_name(&group_meta.lon_col)
                    .ok_or_else(|| DeidError::MissingColumn {
                        column: group_meta.lon_col.clone(),
                    })?;

                let owned_profile;
                let profile = if let Some(p) = self.geo_profiles.get(geo_group) {
                    p
                } else {
                    let mut profiler =
                        GeoProfiler::new(geo_group, grid_size_km.get(), *min_cell_count);
                    if let Some(budget) = self.byte_budget.as_ref() {
                        profiler.set_budget((**budget).clone());
                    }
                    profiler.observe_pair_arrays(
                        &group_meta.lat_col,
                        lat_arr.as_ref(),
                        &group_meta.lon_col,
                        lon_arr.as_ref(),
                    )?;
                    owned_profile = profiler.finish();
                    &owned_profile
                };

                let key_ctx = self.resolve_optional_consistent_key_context(
                    *consistent,
                    key_ref.as_deref(),
                    entity_type,
                    entity_key_column,
                    consistency_key_column,
                    ctx.batch,
                    &mut ctx.entity_keys,
                )?;
                let precompiled = match compiled_column_hmac {
                    Some(CompiledColumnRuleHmac::Geo(p)) => Some(p),
                    _ => None,
                };
                let owned_prefix;
                let effective_prefix = if *consistent {
                    if let Some(p) = precompiled {
                        Some(p)
                    } else {
                        let secret = key_ctx.key.ok_or_else(|| DeidError::MissingKey {
                            key_ref: key_ref.clone().unwrap_or_default(),
                        })?;
                        owned_prefix = CompiledGeoPrefix::compile(
                            geo_group,
                            key_ctx.entity_type,
                            secret,
                            consistency_key_column.is_some(),
                        );
                        Some(&owned_prefix)
                    }
                } else {
                    None
                };

                let (out_lat, out_lon) = geo_pair_arrays_with_context(
                    &group_meta.lat_col,
                    lat_arr.as_ref(),
                    &group_meta.lon_col,
                    lon_arr.as_ref(),
                    profile,
                    *preserve_nulls,
                    *consistent,
                    effective_prefix,
                    key_ctx.entity_keys,
                    &mut ctx.categorical_rng,
                )?;
                let selected = match role {
                    GeoRole::Latitude => Arc::clone(&out_lat),
                    GeoRole::Longitude => Arc::clone(&out_lon),
                };
                ctx.geo_group_outputs
                    .insert(geo_group.clone(), (out_lat, out_lon));
                Ok(selected)
            }
            ColumnRule::ArrayMap {
                element_rule,
                preserve_null_elements,
                on_element_error,
            } => {
                let list_array = src_arr
                    .as_any()
                    .downcast_ref::<ListArray>()
                    .ok_or_else(|| DeidError::UnsupportedType {
                        operation: "array_map",
                        column: col_plan.name.clone(),
                        data_type: format!("{}", src_arr.data_type()),
                    })?;
                let LogicalType::List(src_elem_type) = &col_plan.source_type else {
                    return Err(DeidError::UnsupportedType {
                        operation: "array_map",
                        column: col_plan.name.clone(),
                        data_type: col_plan.source_type.to_string(),
                    });
                };
                let LogicalType::List(out_elem_type) = &col_plan.output_type else {
                    return Err(DeidError::UnsupportedType {
                        operation: "array_map",
                        column: col_plan.name.clone(),
                        data_type: col_plan.output_type.to_string(),
                    });
                };

                let mut helper_cols_buf = [""; 2];
                let mut helper_cols_len = 0;
                if let Some(ek) = entity_key_column {
                    helper_cols_buf[helper_cols_len] = ek;
                    helper_cols_len += 1;
                }
                if let Some(ck) = consistency_key_column {
                    helper_cols_buf[helper_cols_len] = ck;
                    helper_cols_len += 1;
                }
                let helper_cols = &helper_cols_buf[..helper_cols_len];
                let need_elem_to_row = !helper_cols.is_empty();

                let flattened = flatten_list_array(
                    list_array,
                    row_indices,
                    need_elem_to_row,
                    &col_plan.name,
                    self.byte_budget.as_deref(),
                )?;

                let out_item_dt =
                    out_elem_type
                        .to_arrow_type()
                        .map_err(|err| DeidError::UnsupportedType {
                            operation: "array_map",
                            column: col_plan.name.clone(),
                            data_type: err.to_string(),
                        })?;

                if flattened.flat_values.is_empty() {
                    let empty_values = new_empty_array(&out_item_dt);
                    return rebuild_list_array(
                        out_elem_type,
                        flattened.normalized_offsets,
                        empty_values,
                        flattened.row_nulls,
                    );
                }

                let helper_batch = broadcast_helper_batch(
                    ctx.batch,
                    helper_cols,
                    flattened.elem_to_row.as_ref(),
                    flattened.flat_values.len(),
                    self.byte_budget.as_deref(),
                )?;

                let elem_col_plan: Cow<'_, CompiledColumnPlan> =
                    if let Some(precompiled) = compiled_array_map_elem_plan {
                        Cow::Borrowed(precompiled)
                    } else {
                        Cow::Owned(CompiledColumnPlan {
                            name: col_plan.name.clone(),
                            output_name: col_plan.output_name.clone(),
                            source_type: (**src_elem_type).clone(),
                            output_type: (**out_elem_type).clone(),
                            nullable: true,
                            classification: col_plan.classification,
                            rule: (**element_rule).clone(),
                            entity_type: col_plan.entity_type.clone(),
                            entity_key_column: col_plan.entity_key_column.clone(),
                            consistency_key_column: col_plan.consistency_key_column.clone(),
                            link_group: col_plan.link_group.clone(),
                        })
                    };

                let mut elem_ctx = BatchDeidContext::new(&helper_batch.batch, 0);
                let raw_transformed = match self.apply_column_rule(
                    elem_col_plan.as_ref(),
                    &flattened.flat_values,
                    element_rule,
                    compiled_semi,
                    compiled_regex,
                    compiled_find_and_replace,
                    compiled_custom_categorical,
                    compiled_constant,
                    compiled_tokenize,
                    compiled_column_hmac,
                    compiled_sequential_counter,
                    compiled_template,
                    compiled_algebraic,
                    None,
                    entity_type,
                    entity_key_column,
                    consistency_key_column,
                    None,
                    &mut elem_ctx,
                ) {
                    Ok(arr) => arr,
                    Err(err) => {
                        if *on_element_error == ParseErrorFallback::FailRun
                            || !is_recoverable_array_element_error(&err)
                        {
                            return Err(err);
                        }
                        // Recover via iterative binary range bisection so contiguous valid spans
                        // still execute vectorized, a single failing element never leaks raw
                        // un-transformed values for other elements/rows, and outputs always match
                        // `out_item_dt`.
                        bisect_array_map_error_recovery(
                            &col_plan.name,
                            &flattened.flat_values,
                            &helper_batch.batch,
                            &out_item_dt,
                            *on_element_error,
                            err,
                            |slice_vals, slice_helper| {
                                let mut slice_ctx = BatchDeidContext::new(slice_helper, 0);
                                self.apply_column_rule(
                                    elem_col_plan.as_ref(),
                                    slice_vals,
                                    element_rule,
                                    compiled_semi,
                                    compiled_regex,
                                    compiled_find_and_replace,
                                    compiled_custom_categorical,
                                    compiled_constant,
                                    compiled_tokenize,
                                    compiled_column_hmac,
                                    compiled_sequential_counter,
                                    compiled_template,
                                    compiled_algebraic,
                                    None,
                                    entity_type,
                                    entity_key_column,
                                    consistency_key_column,
                                    None,
                                    &mut slice_ctx,
                                )
                            },
                        )?
                    }
                };

                let transformed_values = enforce_preserved_null_elements(
                    &flattened.flat_values,
                    raw_transformed,
                    *preserve_null_elements,
                )?;

                rebuild_list_array(
                    out_elem_type,
                    flattened.normalized_offsets,
                    transformed_values,
                    flattened.row_nulls,
                )
            }
        }
    }

    fn apply_composite_string<'a, P, C, E>(
        &'a self,
        compiled: Option<&'a P>,
        entity_key_column: Option<&'a str>,
        row_indices: Option<&[usize]>,
        ctx: &mut BatchDeidContext<'a>,
        compile_fallback: C,
        execute: E,
    ) -> Result<ArrayRef>
    where
        C: FnOnce() -> Result<P>,
        E: for<'p> FnOnce(&'p P, CompositeStringExecCtx<'p, '_>) -> Result<ArrayRef>,
    {
        let entity_keys = if let Some(key_col) = entity_key_column {
            let ek = match ctx.entity_keys.entry(key_col) {
                Entry::Occupied(entry) => entry.into_mut(),
                Entry::Vacant(entry) => entry.insert(EntityKeyColumn::extract(ctx.batch, key_col)?),
            };
            Some(&*ek)
        } else {
            None
        };
        if let Some(compiled) = compiled {
            let exec_ctx = CompositeStringExecCtx {
                entity_key_column,
                entity_keys,
                row_indices,
                date_ref: self.date_ref,
                entity_links: self.entity_links.as_ref(),
                date_offsets: Some(&mut ctx.date_offsets),
                linked_fake_seeds: Some(&mut ctx.linked_fake_seeds),
                byte_budget: self.byte_budget.as_deref(),
                #[cfg(test)]
                date_shift_stats: Some(&mut ctx.stats.date_shift),
                #[cfg(test)]
                fake_seed_stats: Some(&mut ctx.stats.fake_seeds),
            };
            return execute(compiled, exec_ctx);
        }

        // Defensive fallback when a plan was not precompiled by `DeidTransform::from_plan`.
        let compiled = compile_fallback()?;
        let mut local_date_offsets = BTreeMap::new();
        let mut local_linked_fake_seeds = BTreeMap::new();
        let exec_ctx = CompositeStringExecCtx {
            entity_key_column: entity_key_column.map(|_| ""),
            entity_keys,
            row_indices,
            date_ref: self.date_ref,
            entity_links: self.entity_links.as_ref(),
            date_offsets: Some(&mut local_date_offsets),
            linked_fake_seeds: Some(&mut local_linked_fake_seeds),
            byte_budget: self.byte_budget.as_deref(),
            #[cfg(test)]
            date_shift_stats: Some(&mut ctx.stats.date_shift),
            #[cfg(test)]
            fake_seed_stats: Some(&mut ctx.stats.fake_seeds),
        };
        execute(&compiled, exec_ctx)
    }

    #[expect(clippy::too_many_arguments)]
    fn resolve_optional_consistent_key_context<'a, 'b>(
        &'a self,
        consistent: bool,
        key_ref: Option<&str>,
        entity_type: Option<&'a EntityType>,
        entity_key_column: Option<&'a str>,
        consistency_key_column: Option<&'a str>,
        batch: &'a RecordBatch,
        entity_keys: &'b mut BTreeMap<&'a str, EntityKeyColumn<'a>>,
    ) -> Result<OptionalConsistentKeyContext<'a, 'b>> {
        let key = if consistent {
            let kr = key_ref.unwrap_or("");
            Some(self.lookup_key(kr)?)
        } else {
            None
        };
        let entity_type = entity_type.unwrap_or(&EntityType::Patient);
        let use_ref_domain = consistency_key_column.is_some();
        let effective_key_col = consistency_key_column.or(entity_key_column);
        let entity_keys = if consistent && let Some(key_col) = effective_key_col {
            let ek = match entity_keys.entry(key_col) {
                Entry::Occupied(entry) => entry.into_mut(),
                Entry::Vacant(entry) => entry.insert(EntityKeyColumn::extract(batch, key_col)?),
            };
            Some(&*ek)
        } else {
            None
        };
        Ok(OptionalConsistentKeyContext {
            key,
            entity_type,
            use_ref_domain,
            entity_keys,
        })
    }

    fn resolve_entity_key_context<'a, 'b>(
        &'a self,
        column_name: &str,
        key_ref: &str,
        entity_type: Option<&'a EntityType>,
        entity_key_column: Option<&'a str>,
        batch: &'a RecordBatch,
        entity_keys: &'b mut BTreeMap<&'a str, EntityKeyColumn<'a>>,
    ) -> Result<(
        &'a SecretBytes,
        &'a EntityType,
        &'a str,
        &'b EntityKeyColumn<'a>,
    )> {
        let key = self.lookup_key(key_ref)?;
        let ent = entity_type.unwrap_or(&EntityType::Patient);
        let key_col = entity_key_column.ok_or_else(|| DeidError::MissingColumn {
            column: column_name.to_owned(),
        })?;
        let keys: &'b EntityKeyColumn<'a> = match entity_keys.entry(key_col) {
            Entry::Occupied(entry) => entry.into_mut(),
            Entry::Vacant(entry) => entry.insert(EntityKeyColumn::extract(batch, key_col)?),
        };
        Ok((key, ent, key_col, keys))
    }

    fn lookup_key(&self, key_ref: &str) -> Result<&SecretBytes> {
        self.keys.get(key_ref).ok_or_else(|| DeidError::MissingKey {
            key_ref: key_ref.to_owned(),
        })
    }
}

struct OptionalConsistentKeyContext<'a, 'b> {
    key: Option<&'a SecretBytes>,
    entity_type: &'a EntityType,
    use_ref_domain: bool,
    entity_keys: Option<&'b EntityKeyColumn<'a>>,
}

fn index_schema_fields(schema: &Schema) -> HashMap<&str, usize> {
    let mut index = HashMap::with_capacity(schema.fields().len());
    for (idx, field) in schema.fields().iter().enumerate() {
        index.entry(field.name().as_str()).or_insert(idx);
    }
    index
}

fn compile_semi_structured_for_rule(
    column: &str,
    rule: &ColumnRule,
    entity_type: &EntityType,
    keys: &BTreeMap<String, SecretBytes>,
) -> Result<Option<CompiledSemiStructuredPlan>> {
    match rule {
        ColumnRule::JsonMask { path_rules, .. } => CompiledSemiStructuredPlan::compile(
            column,
            SemiStructuredFormat::Json,
            path_rules,
            entity_type,
            keys,
        )
        .map(Some),
        ColumnRule::XmlMask { path_rules, .. } => CompiledSemiStructuredPlan::compile(
            column,
            SemiStructuredFormat::Xml,
            path_rules,
            entity_type,
            keys,
        )
        .map(Some),
        ColumnRule::HtmlMask { path_rules, .. } => CompiledSemiStructuredPlan::compile(
            column,
            SemiStructuredFormat::Html,
            path_rules,
            entity_type,
            keys,
        )
        .map(Some),
        ColumnRule::CsvMask {
            delimiter,
            quote_char,
            preserve_quotes,
            index_rules,
            default_rule,
            ..
        } => CompiledSemiStructuredPlan::compile_csv(
            column,
            *delimiter,
            *quote_char,
            *preserve_quotes,
            index_rules,
            default_rule.as_deref(),
            entity_type,
            keys,
        )
        .map(Some),
        _ => Ok(None),
    }
}

fn compile_regex_mask_for_rule(
    column: &str,
    rule: &ColumnRule,
    entity_type: &EntityType,
    keys: &BTreeMap<String, SecretBytes>,
) -> Result<Option<CompiledRegexMaskPlan>> {
    match rule {
        ColumnRule::RegexMask { regex_rules, .. } => {
            CompiledRegexMaskPlan::compile(column, regex_rules, entity_type, keys).map(Some)
        }
        _ => Ok(None),
    }
}

fn compile_find_and_replace_for_rule(
    column: &str,
    rule: &ColumnRule,
) -> Result<Option<crate::find_and_replace::CompiledFindAndReplacePlan>> {
    match rule {
        ColumnRule::FindAndReplace {
            find,
            replace,
            use_regex,
        } => crate::find_and_replace::CompiledFindAndReplacePlan::compile(
            column, find, replace, *use_regex,
        )
        .map(Some),
        _ => Ok(None),
    }
}

fn compile_custom_categorical_for_rule(
    table_name: &str,
    column: &str,
    rule: &ColumnRule,
) -> Result<Option<WeightedCategoryTable>> {
    match rule {
        ColumnRule::CustomCategorical { values, .. } => {
            WeightedCategoryTable::from_entries(table_name, column, values).map(Some)
        }
        _ => Ok(None),
    }
}

fn compile_constant_for_rule(
    table_name: &str,
    column: &str,
    source_type: &LogicalType,
    rule: &ColumnRule,
) -> Result<Option<ParsedConstant>> {
    match rule {
        ColumnRule::Constant { value, .. } => {
            parse_constant_for_column(table_name, column, source_type, value).map(Some)
        }
        _ => Ok(None),
    }
}

fn compile_tokenize_for_rule(
    rule: &ColumnRule,
    entity_type: &EntityType,
    keys: &BTreeMap<String, SecretBytes>,
) -> Result<Option<CompiledTokenizePlan>> {
    match rule {
        ColumnRule::Tokenize {
            key_ref,
            format_preserving,
        } => {
            let key = keys.get(key_ref).ok_or_else(|| DeidError::MissingKey {
                key_ref: key_ref.clone(),
            })?;
            Ok(Some(CompiledTokenizePlan::compile(
                entity_type,
                key,
                *format_preserving,
            )))
        }
        _ => Ok(None),
    }
}

fn register_categorical_profiler(
    profilers: &mut BTreeMap<String, RegisteredCategoricalProfiler>,
    column: &str,
    rule: &ColumnRule,
    entity_type: &EntityType,
) {
    if let ColumnRule::Categorical {
        consistent,
        key_ref,
        max_categories,
        partition_by,
        max_partitions,
        differential_privacy,
        dp_epsilon,
        dp_min_category_count,
        ..
    } = rule
    {
        let cap = max_categories.unwrap_or(DEFAULT_MAX_CATEGORICAL_DISTINCT);
        let max_parts = max_partitions.unwrap_or(DEFAULT_MAX_CATEGORICAL_PARTITIONS);
        let dp = differential_privacy.then(|| CategoricalDpConfig {
            epsilon: dp_epsilon.map_or(
                unbak_policy::DEFAULT_CATEGORICAL_DP_EPSILON,
                unbak_policy::FiniteF64::get,
            ),
            min_category_count: dp_min_category_count
                .unwrap_or(unbak_policy::DEFAULT_CATEGORICAL_DP_MIN_CATEGORY_COUNT),
        });
        profilers
            .entry(column.to_owned())
            .or_insert_with(|| RegisteredCategoricalProfiler {
                profiler: CategoricalProfiler::new_partitioned(cap, max_parts),
                partition_by: partition_by.clone(),
                dp,
                dp_entity_type: entity_type.clone(),
                dp_key_ref: if *consistent { key_ref.clone() } else { None },
            });
    }
}

fn continuous_group_key(column: &str, link_group: Option<&str>) -> String {
    match link_group.map(str::trim).filter(|g| !g.is_empty()) {
        Some(group) => format!("link:{group}"),
        None => format!("col:{column}"),
    }
}

fn build_continuous_profilers(
    plan: &CompiledTablePlan,
) -> (
    BTreeMap<String, RegisteredContinuousProfiler>,
    BTreeMap<String, RegisteredContinuousGroup>,
) {
    let mut groups: BTreeMap<String, RegisteredContinuousGroup> = BTreeMap::new();
    let mut register = |col_name: &str, rule: &ColumnRule| {
        if let ColumnRule::Continuous {
            link_group,
            partition_by,
            max_partitions,
            min,
            max,
            differential_privacy,
            epsilon,
            min_partition_size,
            preserve_nulls,
            ..
        } = rule
        {
            let key = continuous_group_key(col_name, link_group.as_deref());
            let bounds = (
                min.map(unbak_policy::FiniteF64::get),
                max.map(unbak_policy::FiniteF64::get),
            );
            let entry = groups
                .entry(key)
                .or_insert_with(|| RegisteredContinuousGroup {
                    columns: Vec::new(),
                    bounds: Vec::new(),
                    preserve_nulls: Vec::new(),
                    partition_by: partition_by.clone(),
                    max_partitions: max_partitions
                        .unwrap_or(unbak_policy::DEFAULT_MAX_CATEGORICAL_PARTITIONS),
                    differential_privacy: *differential_privacy,
                    epsilon: epsilon
                        .map_or(DEFAULT_CONTINUOUS_EPSILON, unbak_policy::FiniteF64::get),
                    min_partition_size: min_partition_size
                        .unwrap_or(DEFAULT_CONTINUOUS_MIN_PARTITION_SIZE),
                });
            if !entry.columns.iter().any(|c| c == col_name) {
                entry.columns.push(col_name.to_owned());
                entry.bounds.push(bounds);
                entry.preserve_nulls.push(*preserve_nulls);
            }
        }
    };

    for col_plan in &plan.output_columns {
        register(&col_plan.name, &col_plan.rule);
    }
    for cond in &plan.conditional_rules {
        register(&cond.column, &cond.rule);
    }

    let mut profilers = BTreeMap::new();
    for (key, meta) in &groups {
        let profiler = ContinuousProfiler::new(ContinuousProfilerConfig {
            columns: meta.columns.clone(),
            bounds: meta.bounds.clone(),
            max_partitions: meta.max_partitions,
            differential_privacy: meta.differential_privacy,
            epsilon: meta.epsilon,
            min_partition_size: meta.min_partition_size,
        });
        profilers.insert(
            key.clone(),
            RegisteredContinuousProfiler {
                meta: meta.clone(),
                profiler,
            },
        );
    }

    (profilers, groups)
}

fn register_geo_profilers(
    plan: &CompiledTablePlan,
) -> (
    BTreeMap<String, RegisteredGeoProfiler>,
    BTreeMap<String, RegisteredGeoGroup>,
) {
    let mut partial: BTreeMap<String, (Option<String>, Option<String>, f64, usize)> =
        BTreeMap::new();
    for col in &plan.output_columns {
        if let ColumnRule::Geo {
            role,
            geo_group,
            grid_size_km,
            min_cell_count,
            ..
        } = &col.rule
        {
            let entry = partial
                .entry(geo_group.clone())
                .or_insert_with(|| (None, None, grid_size_km.get(), *min_cell_count));
            match role {
                GeoRole::Latitude => entry.0 = Some(col.name.clone()),
                GeoRole::Longitude => entry.1 = Some(col.name.clone()),
            }
        }
    }

    let mut profilers = BTreeMap::new();
    let mut groups = BTreeMap::new();
    let shared_budget = default_geo_profiler_budget();
    for (geo_group, (lat_opt, lon_opt, grid_size_km, min_cell_count)) in partial {
        let (Some(lat_col), Some(lon_col)) = (lat_opt, lon_opt) else {
            continue;
        };
        let profiler = GeoProfiler::with_budget(
            geo_group.clone(),
            grid_size_km,
            min_cell_count,
            shared_budget.clone(),
        );
        let meta = RegisteredGeoGroup {
            lat_col: lat_col.clone(),
            lon_col: lon_col.clone(),
        };
        profilers.insert(
            geo_group.clone(),
            RegisteredGeoProfiler {
                meta: RegisteredGeoGroup { lat_col, lon_col },
                profiler,
            },
        );
        groups.insert(geo_group, meta);
    }

    (profilers, groups)
}

fn register_event_timestamp_profilers(
    plan: &CompiledTablePlan,
) -> (
    BTreeMap<String, RegisteredEventTimestampsProfiler>,
    BTreeMap<String, EventTimestampColumnMeta>,
) {
    type GroupedStageEntry<'a> = (u16, &'a str, &'a [String], Option<usize>);
    let mut grouped: BTreeMap<String, Vec<GroupedStageEntry<'_>>> = BTreeMap::new();
    let mut standalone: Vec<(&str, &[String], Option<usize>)> = Vec::new();

    for col in &plan.output_columns {
        if let ColumnRule::EventTimestamps {
            sequence_group,
            sequence_order,
            partition_by,
            max_partitions,
            ..
        } = &col.rule
        {
            if let Some(group) = sequence_group.as_deref() {
                grouped.entry(group.to_owned()).or_default().push((
                    sequence_order.unwrap_or(1),
                    col.name.as_str(),
                    partition_by.as_slice(),
                    *max_partitions,
                ));
            } else {
                standalone.push((col.name.as_str(), partition_by.as_slice(), *max_partitions));
            }
        }
    }

    let mut profilers = BTreeMap::new();
    let mut col_meta = BTreeMap::new();
    let shared_budget = default_profiler_budget();
    let make_profiler = |stages: usize, max_parts: usize| {
        EventTimestampsProfiler::with_budget(
            stages,
            max_parts,
            unbak_policy::DEFAULT_EVENT_TIMESTAMP_BINS,
            DEFAULT_MAX_EVENT_TIMESTAMP_TOTAL_BINS,
            shared_budget.clone(),
        )
    };

    for (group, mut members) in grouped {
        members.sort_by_key(|(order, name, _, _)| (*order, *name));
        let stage_columns: Vec<String> =
            members.iter().map(|(_, n, _, _)| (*n).to_owned()).collect();
        let mut partition_by: Vec<String> = Vec::new();
        let mut effective_max_parts: Option<usize> = None;
        for (_, _, parts, mp) in &members {
            for p in *parts {
                if !partition_by.contains(p) {
                    partition_by.push(p.clone());
                }
            }
            if let Some(limit) = *mp {
                effective_max_parts = Some(effective_max_parts.map_or(limit, |cur| cur.min(limit)));
            }
        }
        let max_parts = effective_max_parts.unwrap_or(DEFAULT_MAX_CATEGORICAL_PARTITIONS);
        let profile_key = format!("group:{group}");
        profilers.insert(
            profile_key.clone(),
            RegisteredEventTimestampsProfiler {
                profiler: make_profiler(stage_columns.len(), max_parts),
                stage_columns: stage_columns.clone(),
                partition_by: partition_by.clone(),
            },
        );
        for (stage_index, col_name) in stage_columns.iter().enumerate() {
            col_meta.insert(
                col_name.clone(),
                EventTimestampColumnMeta {
                    profile_key: profile_key.clone(),
                    stage_index,
                    stage_columns: stage_columns.clone(),
                    partition_by: partition_by.clone(),
                },
            );
        }
    }

    for (col_name, parts, max_partitions) in standalone {
        let max_parts = max_partitions.unwrap_or(DEFAULT_MAX_CATEGORICAL_PARTITIONS);
        let profile_key = format!("col:{col_name}");
        let stage_columns = vec![col_name.to_owned()];
        let partition_by = parts.to_vec();
        profilers.insert(
            profile_key.clone(),
            RegisteredEventTimestampsProfiler {
                profiler: make_profiler(1, max_parts),
                stage_columns: stage_columns.clone(),
                partition_by: partition_by.clone(),
            },
        );
        col_meta.insert(
            col_name.to_owned(),
            EventTimestampColumnMeta {
                profile_key,
                stage_index: 0,
                stage_columns,
                partition_by,
            },
        );
    }

    (profilers, col_meta)
}

fn compute_column_eval_order(
    plan: &CompiledTablePlan,
    output_col_indices: &HashMap<&str, usize>,
) -> Vec<usize> {
    fn dfs(idx: usize, deps: &[Vec<usize>], visited: &mut [u8], order: &mut Vec<usize>) {
        if visited[idx] != 0 {
            return;
        }
        visited[idx] = 1;
        for &dep in &deps[idx] {
            dfs(dep, deps, visited, order);
        }
        visited[idx] = 2;
        order.push(idx);
    }

    let n = plan.output_columns.len();
    let mut deps: Vec<Vec<usize>> = vec![Vec::new(); n];
    let mut has_any_dep = false;
    let mut add_deps_for = |idx: usize, rule: &ColumnRule| match rule {
        ColumnRule::Categorical { partition_by, .. }
        | ColumnRule::Continuous { partition_by, .. }
        | ColumnRule::EventTimestamps { partition_by, .. } => {
            for part_col in partition_by {
                if let Some(&dep_idx) = output_col_indices.get(part_col.as_str())
                    && dep_idx != idx
                    && !deps[idx].contains(&dep_idx)
                {
                    deps[idx].push(dep_idx);
                    has_any_dep = true;
                }
            }
        }
        ColumnRule::Template { template, .. } => {
            if let Ok(compiled) = CompiledTemplate::parse(template) {
                for dep_col in compiled.referenced_columns() {
                    if let Some(&dep_idx) = output_col_indices.get(dep_col.as_str())
                        && dep_idx != idx
                        && !deps[idx].contains(&dep_idx)
                    {
                        deps[idx].push(dep_idx);
                        has_any_dep = true;
                    }
                }
            }
        }
        ColumnRule::Algebraic { expression, .. } => {
            if let Ok(compiled) = CompiledAlgebraicExpr::parse(expression) {
                for dep_col in compiled.referenced_columns_ordered() {
                    if let Some(&dep_idx) = output_col_indices.get(dep_col.as_str())
                        && dep_idx != idx
                        && !deps[idx].contains(&dep_idx)
                    {
                        deps[idx].push(dep_idx);
                        has_any_dep = true;
                    }
                }
            }
        }
        _ => {}
    };
    let mut seq_groups: BTreeMap<&str, Vec<(u16, usize)>> = BTreeMap::new();
    for (idx, col_plan) in plan.output_columns.iter().enumerate() {
        add_deps_for(idx, &col_plan.rule);
        if let ColumnRule::EventTimestamps {
            sequence_group: Some(group),
            sequence_order,
            ..
        } = &col_plan.rule
        {
            seq_groups
                .entry(group.as_str())
                .or_default()
                .push((sequence_order.unwrap_or(1), idx));
        }
    }
    for cond in &plan.conditional_rules {
        if let Some(&idx) = output_col_indices.get(cond.column.as_str()) {
            add_deps_for(idx, &cond.rule);
        }
    }
    for mut stages in seq_groups.into_values() {
        stages.sort_by_key(|&(order, idx)| (order, idx));
        for pair in stages.windows(2) {
            let prev_idx = pair[0].1;
            let next_idx = pair[1].1;
            if prev_idx != next_idx && !deps[next_idx].contains(&prev_idx) {
                deps[next_idx].push(prev_idx);
                has_any_dep = true;
            }
        }
    }
    if !has_any_dep {
        return (0..n).collect();
    }
    let mut visited = vec![0u8; n]; // 0 = unvisited, 1 = visiting, 2 = visited
    let mut order = Vec::with_capacity(n);
    for idx in 0..n {
        dfs(idx, &deps, &mut visited, &mut order);
    }
    order
}

#[expect(clippy::too_many_lines)]
fn compile_column_rule_hmac(
    column: &str,
    source_type: Option<&LogicalType>,
    rule: &ColumnRule,
    entity_type: &EntityType,
    consistency_key_column: Option<&str>,
    keys: &BTreeMap<String, SecretBytes>,
) -> Option<CompiledColumnRuleHmac> {
    let cross_column = consistency_key_column.is_some();
    match rule {
        ColumnRule::IntegerKey { key_ref, min, max } => {
            let key = keys.get(key_ref)?;
            let logical_type = source_type?;
            CompiledIntegerKeyPlan::compile(column, entity_type, key, logical_type, *min, *max)
                .ok()
                .map(|plan| CompiledColumnRuleHmac::IntegerKey(Box::new(plan)))
        }
        ColumnRule::Fake {
            key_ref,
            kind,
            link_group,
            email_domain,
            ..
        } => {
            let key = keys.get(key_ref)?;
            let trimmed_group = link_group.as_deref().map(str::trim);
            Some(CompiledColumnRuleHmac::Fake(CompiledFakePrefixes::compile(
                column,
                *kind,
                entity_type,
                trimmed_group,
                email_domain.as_deref(),
                key,
            )))
        }
        ColumnRule::DateShift {
            key_ref, max_days, ..
        } => {
            let key = keys.get(key_ref)?;
            Some(CompiledColumnRuleHmac::DateShift(DateShiftPrefixes::new(
                key,
                entity_type,
                *max_days,
            )))
        }
        ColumnRule::Noise {
            consistent: true,
            key_ref,
            ..
        } => {
            let key = keys.get(key_ref.as_deref().unwrap_or(""))?;
            Some(CompiledColumnRuleHmac::Noise(
                CompiledNoisePrefixes::compile(column, entity_type, key, cross_column),
            ))
        }
        ColumnRule::Categorical {
            consistent: true,
            key_ref,
            ..
        } => {
            let key = keys.get(key_ref.as_deref().unwrap_or(""))?;
            Some(CompiledColumnRuleHmac::Categorical(
                CompiledCategoricalPrefixes::compile_categorical(
                    column,
                    entity_type,
                    key,
                    cross_column,
                ),
            ))
        }
        ColumnRule::Continuous {
            consistent: true,
            key_ref,
            link_group,
            ..
        } => {
            let key = keys.get(key_ref.as_deref().unwrap_or(""))?;
            let linked = link_group.is_some();
            let label = link_group.as_deref().unwrap_or(column);
            Some(CompiledColumnRuleHmac::Continuous(
                CompiledContinuousPrefixes::compile(label, entity_type, key, linked, cross_column),
            ))
        }
        ColumnRule::CustomCategorical {
            consistent: true,
            key_ref,
            ..
        } => {
            let key = keys.get(key_ref.as_deref().unwrap_or(""))?;
            Some(CompiledColumnRuleHmac::CustomCategorical(
                CompiledCategoricalPrefixes::compile_custom_categorical(
                    column,
                    entity_type,
                    key,
                    cross_column,
                ),
            ))
        }
        ColumnRule::CharacterScramble {
            consistent: true,
            key_ref,
            ..
        } => {
            let key = keys.get(key_ref.as_deref().unwrap_or(""))?;
            Some(CompiledColumnRuleHmac::CharacterScramble(
                CompiledCharacterScramblePrefixes::compile(column, entity_type, key, cross_column),
            ))
        }
        ColumnRule::CharacterSubstitution {
            key_ref,
            preserve_case,
        } => {
            let key = keys.get(key_ref.as_str())?;
            Some(CompiledColumnRuleHmac::CharacterSubstitution(
                CompiledCharacterSubstitution::compile(entity_type, key, *preserve_case),
            ))
        }
        ColumnRule::RandomNumber {
            consistent: true,
            key_ref,
            ..
        } => {
            let key = keys.get(key_ref.as_deref().unwrap_or(""))?;
            Some(CompiledColumnRuleHmac::RandomNumber(
                CompiledRandomPrefixes::compile(
                    column,
                    entity_type,
                    key,
                    cross_column,
                    RANDOM_NUMBER_DOMAIN,
                ),
            ))
        }
        ColumnRule::RandomBoolean {
            consistent: true,
            key_ref,
            ..
        } => {
            let key = keys.get(key_ref.as_deref().unwrap_or(""))?;
            Some(CompiledColumnRuleHmac::RandomBoolean(
                CompiledRandomBooleanPrefixes::compile(column, entity_type, key, cross_column),
            ))
        }
        ColumnRule::RandomTimestamp {
            consistent: true,
            key_ref,
            ..
        } => {
            let key = keys.get(key_ref.as_deref().unwrap_or(""))?;
            Some(CompiledColumnRuleHmac::RandomTimestamp(
                CompiledRandomPrefixes::compile(
                    column,
                    entity_type,
                    key,
                    cross_column,
                    RANDOM_TIMESTAMP_DOMAIN,
                ),
            ))
        }
        ColumnRule::EventTimestamps {
            consistent: true,
            key_ref,
            ..
        } => {
            let key = keys.get(key_ref.as_deref().unwrap_or(""))?;
            Some(CompiledColumnRuleHmac::EventTimestamps(
                CompiledEventTimestampsPrefixes::compile(column, entity_type, key, cross_column),
            ))
        }
        ColumnRule::Geo {
            geo_group,
            consistent: true,
            key_ref,
            ..
        } => {
            let key = keys.get(key_ref.as_deref().unwrap_or(""))?;
            Some(CompiledColumnRuleHmac::Geo(CompiledGeoPrefix::compile(
                geo_group,
                entity_type,
                key,
                cross_column,
            )))
        }
        _ => None,
    }
}

fn compile_sequential_counter_for_rule(
    column: &str,
    rule: &ColumnRule,
) -> Result<Option<SequentialCounter>> {
    match rule {
        ColumnRule::SequentialInteger { start, step, .. } => {
            SequentialCounter::new(column, *start, *step).map(Some)
        }
        _ => Ok(None),
    }
}

fn compile_template_for_rule(
    table_name: &str,
    column: &str,
    rule: &ColumnRule,
    output_col_indices: &HashMap<&str, usize>,
) -> Result<Option<CompiledTemplatePlan>> {
    let ColumnRule::Template { template, .. } = rule else {
        return Ok(None);
    };
    let compiled = CompiledTemplate::parse(template).map_err(|err| {
        DeidError::Policy(unbak_policy::PolicyError::InvalidRule {
            table: table_name.to_owned(),
            column: column.to_owned(),
            reason: format!("invalid `template`: {err}"),
        })
    })?;
    let sibling_output_indices = compiled
        .referenced_columns_ordered()
        .iter()
        .map(|ref_col| output_col_indices.get(ref_col.as_str()).copied())
        .collect();
    let placeholder_slots = build_placeholder_slots(&compiled);
    Ok(Some(CompiledTemplatePlan {
        compiled,
        sibling_output_indices,
        placeholder_slots,
    }))
}

fn compile_algebraic_for_rule(
    table_name: &str,
    column: &str,
    rule: &ColumnRule,
    output_col_indices: &HashMap<&str, usize>,
) -> Result<Option<CompiledAlgebraicPlan>> {
    let ColumnRule::Algebraic { expression, .. } = rule else {
        return Ok(None);
    };
    let compiled = CompiledAlgebraicExpr::parse(expression).map_err(|err| {
        DeidError::Policy(unbak_policy::PolicyError::InvalidRule {
            table: table_name.to_owned(),
            column: column.to_owned(),
            reason: format!("invalid `algebraic` expression: {err}"),
        })
    })?;
    let sibling_output_indices = compiled
        .referenced_columns_ordered()
        .iter()
        .map(|ref_col| output_col_indices.get(ref_col.as_str()).copied())
        .collect();
    let bound_expr = BoundAlgebraicExpr::bind(&compiled);
    Ok(Some(CompiledAlgebraicPlan {
        compiled,
        bound_expr,
        sibling_output_indices,
    }))
}

fn compile_array_map_elem_plan(
    col_plan: &CompiledColumnPlan,
    rule: &ColumnRule,
) -> Option<CompiledColumnPlan> {
    let ColumnRule::ArrayMap { element_rule, .. } = rule else {
        return None;
    };
    let LogicalType::List(src_elem_type) = &col_plan.source_type else {
        return None;
    };
    let LogicalType::List(out_elem_type) = &col_plan.output_type else {
        return None;
    };
    Some(CompiledColumnPlan {
        name: col_plan.name.clone(),
        output_name: col_plan.output_name.clone(),
        source_type: (**src_elem_type).clone(),
        output_type: (**out_elem_type).clone(),
        nullable: true,
        classification: col_plan.classification,
        rule: (**element_rule).clone(),
        entity_type: col_plan.entity_type.clone(),
        entity_key_column: col_plan.entity_key_column.clone(),
        consistency_key_column: col_plan.consistency_key_column.clone(),
        link_group: col_plan.link_group.clone(),
    })
}

type CompiledBasePlans<'a> = (
    HashMap<&'a str, usize>,
    Vec<Option<CompiledSemiStructuredPlan>>,
    Vec<Option<CompiledRegexMaskPlan>>,
    Vec<Option<crate::find_and_replace::CompiledFindAndReplacePlan>>,
    Vec<Option<WeightedCategoryTable>>,
    Vec<Option<ParsedConstant>>,
    Vec<Option<CompiledTokenizePlan>>,
    Vec<Option<CompiledColumnRuleHmac>>,
    Vec<Option<SequentialCounter>>,
    Vec<Option<CompiledTemplatePlan>>,
    Vec<Option<CompiledAlgebraicPlan>>,
    Vec<Option<CompiledColumnPlan>>,
);

#[expect(clippy::too_many_lines)]
fn compile_base_column_plans<'a>(
    plan: &'a CompiledTablePlan,
    table_name: &str,
    keys: &BTreeMap<String, SecretBytes>,
    categorical_profilers: &mut BTreeMap<String, RegisteredCategoricalProfiler>,
) -> Result<CompiledBasePlans<'a>> {
    let mut output_col_indices: HashMap<&'a str, usize> =
        HashMap::with_capacity(plan.output_columns.len());
    for (col_idx, col_plan) in plan.output_columns.iter().enumerate() {
        output_col_indices
            .entry(col_plan.name.as_str())
            .or_insert(col_idx);
    }
    let mut base_semi_structured = Vec::with_capacity(plan.output_columns.len());
    let mut base_regex_mask = Vec::with_capacity(plan.output_columns.len());
    let mut base_find_and_replace = Vec::with_capacity(plan.output_columns.len());
    let mut base_custom_categorical = Vec::with_capacity(plan.output_columns.len());
    let mut base_constant = Vec::with_capacity(plan.output_columns.len());
    let mut base_tokenize = Vec::with_capacity(plan.output_columns.len());
    let mut base_column_hmac = Vec::with_capacity(plan.output_columns.len());
    let mut base_sequential_counters = Vec::with_capacity(plan.output_columns.len());
    let mut base_template = Vec::with_capacity(plan.output_columns.len());
    let mut base_algebraic = Vec::with_capacity(plan.output_columns.len());
    let mut base_array_map_elem_plans = Vec::with_capacity(plan.output_columns.len());

    for col_plan in &plan.output_columns {
        let ent = col_plan
            .entity_type
            .as_ref()
            .unwrap_or(&EntityType::Patient);
        let (effective_rule, effective_source_type) = match (&col_plan.rule, &col_plan.source_type)
        {
            (ColumnRule::ArrayMap { element_rule, .. }, LogicalType::List(elem_ty)) => {
                (element_rule.as_ref(), elem_ty.as_ref())
            }
            (ColumnRule::ArrayMap { element_rule, .. }, other_ty) => {
                (element_rule.as_ref(), other_ty)
            }
            (other_rule, other_ty) => (other_rule, other_ty),
        };
        base_semi_structured.push(compile_semi_structured_for_rule(
            &col_plan.name,
            effective_rule,
            ent,
            keys,
        )?);
        base_regex_mask.push(compile_regex_mask_for_rule(
            &col_plan.name,
            effective_rule,
            ent,
            keys,
        )?);
        base_find_and_replace.push(compile_find_and_replace_for_rule(
            &col_plan.name,
            effective_rule,
        )?);
        base_custom_categorical.push(compile_custom_categorical_for_rule(
            table_name,
            &col_plan.name,
            effective_rule,
        )?);
        base_constant.push(compile_constant_for_rule(
            table_name,
            &col_plan.name,
            effective_source_type,
            effective_rule,
        )?);
        base_tokenize.push(compile_tokenize_for_rule(effective_rule, ent, keys)?);
        base_column_hmac.push(compile_column_rule_hmac(
            &col_plan.name,
            Some(effective_source_type),
            effective_rule,
            ent,
            col_plan.consistency_key_column.as_deref(),
            keys,
        ));
        base_sequential_counters.push(compile_sequential_counter_for_rule(
            &col_plan.name,
            effective_rule,
        )?);
        base_template.push(compile_template_for_rule(
            table_name,
            &col_plan.name,
            effective_rule,
            &output_col_indices,
        )?);
        base_algebraic.push(compile_algebraic_for_rule(
            table_name,
            &col_plan.name,
            effective_rule,
            &output_col_indices,
        )?);
        base_array_map_elem_plans.push(compile_array_map_elem_plan(col_plan, &col_plan.rule));
        register_categorical_profiler(categorical_profilers, &col_plan.name, &col_plan.rule, ent);
    }

    Ok((
        output_col_indices,
        base_semi_structured,
        base_regex_mask,
        base_find_and_replace,
        base_custom_categorical,
        base_constant,
        base_tokenize,
        base_column_hmac,
        base_sequential_counters,
        base_template,
        base_algebraic,
        base_array_map_elem_plans,
    ))
}

type CompiledConditionalPlans = (
    Vec<Vec<usize>>,
    Vec<Option<CompiledSemiStructuredPlan>>,
    Vec<Option<CompiledRegexMaskPlan>>,
    Vec<Option<crate::find_and_replace::CompiledFindAndReplacePlan>>,
    Vec<Option<WeightedCategoryTable>>,
    Vec<Option<ParsedConstant>>,
    Vec<Option<CompiledTokenizePlan>>,
    Vec<Option<CompiledColumnRuleHmac>>,
    Vec<Option<SequentialCounter>>,
    Vec<Option<CompiledTemplatePlan>>,
    Vec<Option<CompiledAlgebraicPlan>>,
    Vec<Option<CompiledColumnPlan>>,
);

#[expect(clippy::too_many_lines)]
fn compile_conditional_rules(
    plan: &CompiledTablePlan,
    table_name: &str,
    output_col_indices: &HashMap<&str, usize>,
    keys: &BTreeMap<String, SecretBytes>,
    categorical_profilers: &mut BTreeMap<String, RegisteredCategoricalProfiler>,
) -> Result<CompiledConditionalPlans> {
    let mut conditional_rules_by_column: Vec<Vec<usize>> =
        vec![Vec::new(); plan.output_columns.len()];
    let mut conditional_semi_structured = Vec::with_capacity(plan.conditional_rules.len());
    let mut conditional_regex_mask = Vec::with_capacity(plan.conditional_rules.len());
    let mut conditional_find_and_replace = Vec::with_capacity(plan.conditional_rules.len());
    let mut conditional_custom_categorical = Vec::with_capacity(plan.conditional_rules.len());
    let mut conditional_constant = Vec::with_capacity(plan.conditional_rules.len());
    let mut conditional_tokenize = Vec::with_capacity(plan.conditional_rules.len());
    let mut conditional_column_hmac = Vec::with_capacity(plan.conditional_rules.len());
    let mut conditional_sequential_counters = Vec::with_capacity(plan.conditional_rules.len());
    let mut conditional_template = Vec::with_capacity(plan.conditional_rules.len());
    let mut conditional_algebraic = Vec::with_capacity(plan.conditional_rules.len());
    let mut conditional_array_map_elem_plans = Vec::with_capacity(plan.conditional_rules.len());

    for (cond_idx, cond) in plan.conditional_rules.iter().enumerate() {
        let base_col = output_col_indices
            .get(cond.column.as_str())
            .copied()
            .and_then(|col_idx| {
                if let Some(rules) = conditional_rules_by_column.get_mut(col_idx) {
                    rules.push(cond_idx);
                }
                plan.output_columns.get(col_idx)
            });
        let base_ent = base_col.and_then(|c| c.entity_type.as_ref());
        let ent = cond
            .entity_type
            .as_ref()
            .or(base_ent)
            .unwrap_or(&EntityType::Patient);
        let effective_rule = match &cond.rule {
            ColumnRule::ArrayMap { element_rule, .. } => element_rule.as_ref(),
            other => other,
        };
        conditional_semi_structured.push(compile_semi_structured_for_rule(
            &cond.column,
            effective_rule,
            ent,
            keys,
        )?);
        conditional_regex_mask.push(compile_regex_mask_for_rule(
            &cond.column,
            effective_rule,
            ent,
            keys,
        )?);
        conditional_find_and_replace.push(compile_find_and_replace_for_rule(
            &cond.column,
            effective_rule,
        )?);
        conditional_custom_categorical.push(compile_custom_categorical_for_rule(
            table_name,
            &cond.column,
            effective_rule,
        )?);
        let compiled_const = base_col
            .map(|c| {
                let effective_src = match (&cond.rule, &c.source_type) {
                    (ColumnRule::ArrayMap { .. }, LogicalType::List(inner)) => inner.as_ref(),
                    (_, other) => other,
                };
                compile_constant_for_rule(table_name, &cond.column, effective_src, effective_rule)
            })
            .transpose()?
            .flatten();
        conditional_constant.push(compiled_const);
        conditional_tokenize.push(compile_tokenize_for_rule(effective_rule, ent, keys)?);
        let cond_source_type = plan
            .output_columns
            .iter()
            .find(|c| c.name == cond.column)
            .map(|c| match (&cond.rule, &c.source_type) {
                (ColumnRule::ArrayMap { .. }, LogicalType::List(inner)) => inner.as_ref(),
                (_, other) => other,
            });
        conditional_column_hmac.push(compile_column_rule_hmac(
            &cond.column,
            cond_source_type,
            effective_rule,
            ent,
            cond.consistency_key_column.as_deref(),
            keys,
        ));
        conditional_sequential_counters.push(compile_sequential_counter_for_rule(
            &cond.column,
            effective_rule,
        )?);
        conditional_template.push(compile_template_for_rule(
            table_name,
            &cond.column,
            effective_rule,
            output_col_indices,
        )?);
        conditional_algebraic.push(compile_algebraic_for_rule(
            table_name,
            &cond.column,
            effective_rule,
            output_col_indices,
        )?);
        conditional_array_map_elem_plans
            .push(base_col.and_then(|c| compile_array_map_elem_plan(c, &cond.rule)));
        register_categorical_profiler(categorical_profilers, &cond.column, &cond.rule, ent);
    }

    Ok((
        conditional_rules_by_column,
        conditional_semi_structured,
        conditional_regex_mask,
        conditional_find_and_replace,
        conditional_custom_categorical,
        conditional_constant,
        conditional_tokenize,
        conditional_column_hmac,
        conditional_sequential_counters,
        conditional_template,
        conditional_algebraic,
        conditional_array_map_elem_plans,
    ))
}

fn fallback_single_array_element(
    col_name: &str,
    single_val: ArrayRef,
    out_item_dt: &arrow_schema::DataType,
    on_element_error: ParseErrorFallback,
    err: DeidError,
) -> Result<ArrayRef> {
    match on_element_error {
        ParseErrorFallback::FailRun => Err(err),
        ParseErrorFallback::Null => Ok(new_null_array(out_item_dt, 1)),
        ParseErrorFallback::Keep => {
            if single_val.data_type() == out_item_dt {
                Ok(single_val)
            } else {
                Ok(new_null_array(out_item_dt, 1))
            }
        }
        ParseErrorFallback::Redact => match redact_array(col_name, single_val.as_ref(), '*', 0) {
            Ok(redacted) if redacted.data_type() == out_item_dt => Ok(redacted),
            _ => Ok(new_null_array(out_item_dt, 1)),
        },
    }
}

/// Isolates failing flattened `ArrayMap` elements using iterative binary range bisection.
///
/// Assumes the caller already executed the rule across `0..flat_values.len()` and received
/// `initial_err`, which is recoverable under `on_element_error` (`Null`, `Keep`, or `Redact`).
/// Contiguous valid spans execute vectorized; only failing single elements receive fallback
/// values. Any non-recoverable error in a subrange aborts recovery immediately.
fn bisect_array_map_error_recovery<F>(
    col_name: &str,
    flat_values: &ArrayRef,
    helper_batch: &RecordBatch,
    out_item_dt: &arrow_schema::DataType,
    on_element_error: ParseErrorFallback,
    initial_err: DeidError,
    mut apply_slice: F,
) -> Result<ArrayRef>
where
    F: FnMut(&ArrayRef, &RecordBatch) -> Result<ArrayRef>,
{
    let total_elems = flat_values.len();
    if total_elems == 0 {
        return Ok(new_empty_array(out_item_dt));
    }
    if total_elems == 1 {
        return fallback_single_array_element(
            col_name,
            Arc::clone(flat_values),
            out_item_dt,
            on_element_error,
            initial_err,
        );
    }

    let mut stack: Vec<(usize, usize)> = Vec::new();
    let mid = total_elems / 2;
    // Push right half before left half so popped spans are visited strictly left-to-right.
    stack.push((mid, total_elems));
    stack.push((0, mid));

    let mut chunks: Vec<ArrayRef> = Vec::new();
    while let Some((start, end)) = stack.pop() {
        let len = end - start;
        let slice_vals = flat_values.slice(start, len);
        let slice_helper = helper_batch.slice(start, len);
        match apply_slice(&slice_vals, &slice_helper) {
            Ok(arr) => chunks.push(arr),
            Err(err) => {
                if !is_recoverable_array_element_error(&err) {
                    return Err(err);
                }
                if len == 1 {
                    chunks.push(fallback_single_array_element(
                        col_name,
                        slice_vals,
                        out_item_dt,
                        on_element_error,
                        err,
                    )?);
                } else {
                    let sub_mid = start + len / 2;
                    stack.push((sub_mid, end));
                    stack.push((start, sub_mid));
                }
            }
        }
    }

    if chunks.len() == 1 {
        return Ok(chunks.swap_remove(0));
    }
    let refs: Vec<&dyn Array> = chunks.iter().map(ArrayRef::as_ref).collect();
    arrow_select::concat::concat(&refs)
        .map_err(|e| DeidError::arrow("array_map_error_recovery", &e))
}

/// Returns `true` when an inner `ArrayMap` error represents a per-element data error that may be
/// handled by `on_element_error` (`Null` / `Keep` / `Redact`), as opposed to a fatal system,
/// key-material, schema, or `ByteBudget` error that must always fail the batch.
fn is_recoverable_array_element_error(err: &DeidError) -> bool {
    matches!(
        err,
        DeidError::ParseError { .. }
            | DeidError::RegexNoMatch { .. }
            | DeidError::DateOverflow { .. }
            | DeidError::IntegerOverflow { .. }
            | DeidError::DivisionByZero { .. }
            | DeidError::TraversalBudgetExceeded { .. }
            | DeidError::UnsupportedType { .. }
            | DeidError::Arrow {
                context: "cast_column",
                ..
            }
    )
}

fn cast_column(src_arr: &ArrayRef, target_type: &LogicalType) -> Result<ArrayRef> {
    cast_array(src_arr.as_ref(), target_type)
}

impl DeidTransform {
    /// Return `(source_column, output_column)` lineage pairs for every emitted output column.
    #[must_use]
    pub fn column_lineage_mapping(&self) -> Vec<(String, String)> {
        self.plan
            .output_columns
            .iter()
            .map(|col| (col.name.clone(), col.output_name.clone()))
            .collect()
    }
}

impl Transform for DeidTransform {
    fn name(&self) -> &'static str {
        "deid"
    }

    fn output_schema(&self, input: &SchemaRef) -> unbak_core::Result<SchemaRef> {
        self.validate_input_schema(input)
            .map_err(unbak_core::Error::from)?;
        Ok(Arc::clone(&self.output_schema))
    }

    fn apply(&self, batch: RecordBatch) -> unbak_core::Result<RecordBatch> {
        self.apply_inner(&batch).map_err(unbak_core::Error::from)
    }
}

#[cfg(test)]
mod tests {
    use arrow_array::{Date32Array, Int64Array, StringArray};
    use arrow_schema::{DataType, Field, Schema};
    use unbak_core::{ColumnMeta, TableId, TableMeta};
    use unbak_keys::{EnvelopeKeyProvider, FileKekProvider};
    use unbak_policy::{
        ClassificationLabel, ColumnPolicy, EntityBinding, EnvironmentTag, FakeKind, PolicyCompiler,
        PolicySpec, PolicyState, RowPredicate, RowRule, TablePolicy,
    };
    use unbak_types::NativeType;

    use super::*;
    use crate::date_shift::date_shift_array;
    use crate::entity::extract_entity_keys;
    use crate::fake::fake_array_with_link_group;

    fn col_meta(ordinal: u32, name: &str, logical_type: LogicalType, nullable: bool) -> ColumnMeta {
        ColumnMeta {
            name: name.to_owned(),
            ordinal,
            native_type: NativeType::new(logical_type.to_string()),
            logical_type,
            nullable,
            is_primary_key: ordinal == 0,
        }
    }

    async fn test_keys() -> EnvelopeKeyProvider {
        let mut keks = BTreeMap::new();
        keks.insert("kek-unit".to_owned(), vec![0x44_u8; 32]);
        let kek = Arc::new(FileKekProvider::from_map("kek-unit", keks).expect("kek"));
        let store = EnvelopeKeyProvider::new(kek);
        store
            .wrap_and_store("k-shift", "date-shift", &[0x11_u8; 32])
            .await
            .expect("shift key");
        store
            .wrap_and_store("k-fake", "fake", &[0x22_u8; 32])
            .await
            .expect("fake key");
        store
    }

    #[tokio::test]
    #[expect(clippy::too_many_lines)]
    async fn multi_date_column_batch_reuses_cached_offsets_including_nulls_and_over_89() {
        let table_id = TableId::new("dbo", "visits");
        let meta = TableMeta {
            id: table_id.clone(),
            columns: vec![
                col_meta(0, "patient_id", LogicalType::Int64, false),
                col_meta(1, "dob", LogicalType::Date32, true),
                col_meta(2, "admit_date", LogicalType::Date32, false),
                col_meta(3, "discharge_date", LogicalType::Date32, false),
            ],
            primary_key: vec!["patient_id".to_owned()],
            foreign_keys: vec![],
            estimated_rows: None,
            estimated_bytes: None,
        };

        let policy = PolicySpec {
            subsetting: None,
            id: "pol-multi-date".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![TablePolicy {
                mode: unbak_policy::TableMode::DeIdentify,
                table: table_id.clone(),
                columns: vec![
                    ColumnPolicy::new("patient_id", ColumnRule::Drop),
                    ColumnPolicy::new(
                        "dob",
                        ColumnRule::DateShift {
                            key_ref: "k-shift".to_owned(),
                            max_days: 180,
                            entity_type: None,
                            generalize_over_89: true,
                            consistent_with: None,
                        },
                    ),
                    ColumnPolicy::new(
                        "admit_date",
                        ColumnRule::DateShift {
                            key_ref: "k-shift".to_owned(),
                            max_days: 180,
                            entity_type: None,
                            generalize_over_89: false,
                            consistent_with: None,
                        },
                    ),
                    ColumnPolicy::new(
                        "discharge_date",
                        ColumnRule::DateShift {
                            key_ref: "k-shift".to_owned(),
                            max_days: 180,
                            entity_type: None,
                            generalize_over_89: false,
                            consistent_with: None,
                        },
                    ),
                ],
                row_rules: vec![],
                entity_binding: Some(EntityBinding {
                    table: table_id,
                    primary_entity: EntityType::Patient,
                    key_column: "patient_id".to_owned(),
                    link_entity: None,
                }),
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            }],
            virtual_foreign_keys: Vec::new(),
        };

        let classifications = BTreeMap::from([
            ("patient_id".to_owned(), ClassificationLabel::PhiDirect),
            ("dob".to_owned(), ClassificationLabel::PhiQuasi),
            ("admit_date".to_owned(), ClassificationLabel::PhiQuasi),
            ("discharge_date".to_owned(), ClassificationLabel::PhiQuasi),
        ]);
        let plan = PolicyCompiler::compile(&policy, &meta, &classifications).expect("compile");
        let keys = test_keys().await;
        let xform = DeidTransform::from_plan(plan, &keys).await.expect("xform");

        let rows = 40_usize;
        let ids: Vec<i64> = (0..rows)
            .map(|i| i64::try_from(1000 + i).expect("i64"))
            .collect();
        // Row 0 is NULL, Row 1 is > 89 years old, Rows 2..40 are normal DOBs.
        let dobs: Vec<Option<i32>> = (0..rows)
            .map(|i| match i {
                0 => None,
                1 => Some(-15_000),
                _ => Some(5_000 + i32::try_from(i).expect("i32")),
            })
            .collect();
        let admits: Vec<i32> = (0..rows)
            .map(|i| 19_000 + i32::try_from(i).expect("i32"))
            .collect();
        let discharges: Vec<i32> = admits.iter().map(|d| d + 5).collect();

        let schema = Arc::new(Schema::new(vec![
            Field::new("patient_id", DataType::Int64, false),
            Field::new("dob", DataType::Date32, true),
            Field::new("admit_date", DataType::Date32, false),
            Field::new("discharge_date", DataType::Date32, false),
        ]));
        let batch = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(Int64Array::from(ids)),
                Arc::new(Date32Array::from(dobs)),
                Arc::new(Date32Array::from(admits)),
                Arc::new(Date32Array::from(discharges)),
            ],
        )
        .expect("batch");

        let (out, stats) = xform.apply_inner_with_stats(&batch).expect("apply");
        // Every row's offset is computed at most once across all 3 date columns:
        // - dob computes 38 offsets (skips row 0 NULL and row 1 over-89).
        // - admit_date hits cache for 38 rows, lazily computes the remaining 2 (rows 0 & 1).
        // - discharge_date hits cache for all 40 rows.
        assert_eq!(stats.date_shift.computations, rows);
        assert_eq!(stats.date_shift.cache_hits, 38 + 40);

        // Verify exact bit-for-bit parity with standalone `date_shift_array`.
        let shift_key = keys.get_key("k-shift").await.expect("shift key");
        let extracted = extract_entity_keys(&batch, "patient_id").expect("keys");
        for (col_idx, (col_name, over_89)) in [
            ("dob", true),
            ("admit_date", false),
            ("discharge_date", false),
        ]
        .iter()
        .enumerate()
        {
            let expected = date_shift_array(
                col_name,
                batch.column(col_idx + 1).as_ref(),
                &EntityType::Patient,
                &extracted,
                &shift_key,
                180,
                *over_89,
                DEFAULT_REFERENCE_DATE_DAYS,
                None,
            )
            .expect("ref shift");
            assert_eq!(out.column(col_idx).as_ref(), expected.as_ref());
        }
    }

    #[tokio::test]
    #[expect(clippy::too_many_lines)]
    async fn conditional_column_skips_zero_match_full_match_base_and_unmatched_sparse_rows() {
        let table_id = TableId::new("dbo", "cond_test");
        let meta = TableMeta {
            id: table_id.clone(),
            columns: vec![
                col_meta(0, "patient_id", LogicalType::Utf8, false),
                col_meta(1, "tag", LogicalType::Utf8, true),
                col_meta(2, "name", LogicalType::Utf8, false),
                col_meta(3, "ssn", LogicalType::Utf8, false),
                col_meta(4, "visit_date", LogicalType::Date32, false),
            ],
            primary_key: vec!["patient_id".to_owned()],
            foreign_keys: vec![],
            estimated_rows: None,
            estimated_bytes: None,
        };

        let policy = PolicySpec {
            subsetting: None,
            id: "pol-cond-opt".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![TablePolicy {
                mode: unbak_policy::TableMode::DeIdentify,
                table: table_id.clone(),
                columns: vec![
                    ColumnPolicy::new("patient_id", ColumnRule::Drop),
                    ColumnPolicy::new("tag", ColumnRule::Keep),
                    ColumnPolicy::new(
                        "name",
                        ColumnRule::Fake {
                            key_ref: "k-fake".to_owned(),
                            kind: FakeKind::FirstName,
                            link_group: None,
                            consistent_with: None,
                            email_domain: None,
                        },
                    ),
                    ColumnPolicy::new(
                        "ssn",
                        ColumnRule::Redact {
                            mask_char: '*',
                            keep_last: 4,
                        },
                    ),
                    ColumnPolicy::new(
                        "visit_date",
                        ColumnRule::DateShift {
                            key_ref: "k-shift".to_owned(),
                            max_days: 90,
                            entity_type: None,
                            generalize_over_89: false,
                            consistent_with: None,
                        },
                    ),
                ],
                row_rules: vec![
                    // Zero-match override on `name`: must be skipped completely.
                    RowRule::ConditionalColumn {
                        when: RowPredicate::parse("tag = 'NEVER'").expect("never"),
                        column: "name".to_owned(),
                        rule: ColumnRule::Fake {
                            key_ref: "k-fake".to_owned(),
                            kind: FakeKind::FullName,
                            link_group: None,
                            consistent_with: None,
                            email_domain: None,
                        },
                    },
                    // Sparse override (3/30 rows, with NULLs in `tag`) on `name` using Fake.
                    RowRule::ConditionalColumn {
                        when: RowPredicate::parse("tag = 'VIP'").expect("vip"),
                        column: "name".to_owned(),
                        rule: ColumnRule::Fake {
                            key_ref: "k-fake".to_owned(),
                            kind: FakeKind::LastName,
                            link_group: None,
                            consistent_with: None,
                            email_domain: None,
                        },
                    },
                    // Full-match single override on `ssn` (matches all 30 rows via != 'NOPE' on non-null col?
                    // Use `visit_date >= 0` or `ssn != 'NOPE'` where ssn is non-null).
                    RowRule::ConditionalColumn {
                        when: RowPredicate::parse("ssn != 'NOPE'").expect("all"),
                        column: "ssn".to_owned(),
                        rule: ColumnRule::Redact {
                            mask_char: '#',
                            keep_last: 2,
                        },
                    },
                    // Sparse DateShift override on `visit_date` (3/30 rows, different max_days).
                    RowRule::ConditionalColumn {
                        when: RowPredicate::parse("tag = 'VIP'").expect("vip2"),
                        column: "visit_date".to_owned(),
                        rule: ColumnRule::DateShift {
                            key_ref: "k-shift".to_owned(),
                            max_days: 30,
                            entity_type: None,
                            generalize_over_89: false,
                            consistent_with: None,
                        },
                    },
                ],
                entity_binding: Some(EntityBinding {
                    table: table_id,
                    primary_entity: EntityType::Patient,
                    key_column: "patient_id".to_owned(),
                    link_entity: None,
                }),
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            }],
            virtual_foreign_keys: Vec::new(),
        };

        let classifications = BTreeMap::from([
            ("patient_id".to_owned(), ClassificationLabel::PhiDirect),
            ("tag".to_owned(), ClassificationLabel::Public),
            ("name".to_owned(), ClassificationLabel::PhiDirect),
            ("ssn".to_owned(), ClassificationLabel::PhiDirect),
            ("visit_date".to_owned(), ClassificationLabel::PhiQuasi),
        ]);
        let plan = PolicyCompiler::compile(&policy, &meta, &classifications).expect("compile");
        let keys = test_keys().await;
        let xform = DeidTransform::from_plan(plan, &keys).await.expect("xform");

        let rows = 30_usize;
        let ids: Vec<String> = (0..rows).map(|i| format!("P-{i:04}")).collect();
        // Rows 0, 10, 20 are "VIP" (3 rows); rows 1, 11, 21 are NULL; rest are "STD".
        let tags: Vec<Option<&str>> = (0..rows)
            .map(|i| match i % 10 {
                0 => Some("VIP"),
                1 => None,
                _ => Some("STD"),
            })
            .collect();
        let names: Vec<String> = (0..rows).map(|i| format!("RawName{i}")).collect();
        let ssns: Vec<String> = (0..rows).map(|i| format!("900-00-{i:04}")).collect();
        let dates: Vec<i32> = (0..rows)
            .map(|i| 19_000 + i32::try_from(i).expect("i32"))
            .collect();

        let schema = Arc::new(Schema::new(vec![
            Field::new("patient_id", DataType::Utf8, false),
            Field::new("tag", DataType::Utf8, true),
            Field::new("name", DataType::Utf8, false),
            Field::new("ssn", DataType::Utf8, false),
            Field::new("visit_date", DataType::Date32, false),
        ]));
        let batch = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(StringArray::from(ids)),
                Arc::new(StringArray::from(tags)),
                Arc::new(StringArray::from(names)),
                Arc::new(StringArray::from(ssns)),
                Arc::new(Date32Array::from(dates)),
            ],
        )
        .expect("batch");

        let (out, stats) = xform.apply_inner_with_stats(&batch).expect("apply");
        assert_eq!(stats.conditional_skipped_zero_match, 1);
        assert_eq!(stats.conditional_skipped_base_full_match, 1);
        // `name`: 27 base + 3 override = 30; `ssn`: 0 base + 30 full override = 30 (0 interleaves);
        // `visit_date`: 27 base + 3 override = 30. Total transformed = 90 across 3 columns.
        assert_eq!(stats.conditional_base_rows_transformed, 54);
        assert_eq!(stats.conditional_override_rows_transformed, 36);
        assert_eq!(stats.conditional_interleave_calls, 2);

        // Verify byte-for-byte parity on `name`, `ssn`, and `visit_date`.
        let fake_key = keys.get_key("k-fake").await.expect("fake key");
        let shift_key = keys.get_key("k-shift").await.expect("shift key");
        let extracted = extract_entity_keys(&batch, "patient_id").expect("keys");

        let base_names = fake_array_with_link_group(
            "name",
            batch.column(2).as_ref(),
            FakeKind::FirstName,
            &EntityType::Patient,
            &extracted,
            None,
            &fake_key,
        )
        .expect("base names");
        let vip_names = fake_array_with_link_group(
            "name",
            batch.column(2).as_ref(),
            FakeKind::LastName,
            &EntityType::Patient,
            &extracted,
            None,
            &fake_key,
        )
        .expect("vip names");
        let vip_mask = RowPredicate::parse("tag = 'VIP'")
            .expect("pred")
            .evaluate_mask(&batch)
            .expect("mask");
        let expected_names = zip(&vip_mask, &vip_names, &base_names).expect("zip names");
        assert_eq!(out.column(1).as_ref(), expected_names.as_ref());

        let expected_ssns = redact_array("ssn", batch.column(3).as_ref(), '#', 2).expect("ssn");
        assert_eq!(out.column(2).as_ref(), expected_ssns.as_ref());

        let base_dates = date_shift_array(
            "visit_date",
            batch.column(4).as_ref(),
            &EntityType::Patient,
            &extracted,
            &shift_key,
            90,
            false,
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect("base dates");
        let vip_dates = date_shift_array(
            "visit_date",
            batch.column(4).as_ref(),
            &EntityType::Patient,
            &extracted,
            &shift_key,
            30,
            false,
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect("vip dates");
        let expected_dates = zip(&vip_mask, &vip_dates, &base_dates).expect("zip dates");
        assert_eq!(out.column(3).as_ref(), expected_dates.as_ref());
    }

    #[tokio::test]
    #[expect(clippy::too_many_lines)]
    async fn semi_structured_compiles_once_reuses_date_offsets_and_supports_conditional_overrides()
    {
        use unbak_policy::{ParseErrorFallback, PathMaskRule};

        use crate::semi_structured::{compile_count_for_test, reset_compile_count_for_test};

        let table_id = TableId::new("dbo", "semi_cache_test");
        let meta = TableMeta {
            id: table_id.clone(),
            columns: vec![
                col_meta(0, "patient_id", LogicalType::Utf8, false),
                col_meta(1, "tag", LogicalType::Utf8, false),
                col_meta(2, "admit_date", LogicalType::Date32, false),
                col_meta(3, "payload_json", LogicalType::Utf8, false),
                col_meta(4, "payload_xml", LogicalType::Utf8, false),
            ],
            primary_key: vec!["patient_id".to_owned()],
            foreign_keys: vec![],
            estimated_rows: None,
            estimated_bytes: None,
        };

        let policy = PolicySpec {
            subsetting: None,
            id: "pol-semi-cache".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![TablePolicy {
                mode: unbak_policy::TableMode::DeIdentify,
                table: table_id.clone(),
                columns: vec![
                    ColumnPolicy::new("patient_id", ColumnRule::Drop),
                    ColumnPolicy::new("tag", ColumnRule::Keep),
                    ColumnPolicy::new(
                        "admit_date",
                        ColumnRule::DateShift {
                            key_ref: "k-shift".to_owned(),
                            max_days: 180,
                            entity_type: None,
                            generalize_over_89: false,
                            consistent_with: None,
                        },
                    ),
                    ColumnPolicy::new(
                        "payload_json",
                        ColumnRule::JsonMask {
                            path_rules: vec![
                                PathMaskRule {
                                    path: "$.dob".to_owned(),
                                    rule: Box::new(ColumnRule::DateShift {
                                        key_ref: "k-shift".to_owned(),
                                        max_days: 180,
                                        entity_type: None,
                                        generalize_over_89: false,
                                        consistent_with: None,
                                    }),
                                },
                                PathMaskRule {
                                    path: "$.admit".to_owned(),
                                    rule: Box::new(ColumnRule::DateShift {
                                        key_ref: "k-shift".to_owned(),
                                        max_days: 180,
                                        entity_type: None,
                                        generalize_over_89: false,
                                        consistent_with: None,
                                    }),
                                },
                            ],
                            on_parse_error: ParseErrorFallback::FailRun,
                        },
                    ),
                    ColumnPolicy::new(
                        "payload_xml",
                        ColumnRule::XmlMask {
                            path_rules: vec![
                                PathMaskRule {
                                    path: "//dob".to_owned(),
                                    rule: Box::new(ColumnRule::DateShift {
                                        key_ref: "k-shift".to_owned(),
                                        max_days: 180,
                                        entity_type: None,
                                        generalize_over_89: false,
                                        consistent_with: None,
                                    }),
                                },
                                PathMaskRule {
                                    path: "//discharge".to_owned(),
                                    rule: Box::new(ColumnRule::DateShift {
                                        key_ref: "k-shift".to_owned(),
                                        max_days: 180,
                                        entity_type: None,
                                        generalize_over_89: false,
                                        consistent_with: None,
                                    }),
                                },
                            ],
                            on_parse_error: ParseErrorFallback::FailRun,
                        },
                    ),
                ],
                row_rules: vec![RowRule::ConditionalColumn {
                    when: RowPredicate::parse("tag = 'VIP'").expect("vip"),
                    column: "payload_json".to_owned(),
                    rule: ColumnRule::JsonMask {
                        path_rules: vec![
                            PathMaskRule {
                                path: "$.dob".to_owned(),
                                rule: Box::new(ColumnRule::DateShift {
                                    key_ref: "k-shift".to_owned(),
                                    max_days: 180,
                                    entity_type: None,
                                    generalize_over_89: false,
                                    consistent_with: None,
                                }),
                            },
                            PathMaskRule {
                                path: "$.admit".to_owned(),
                                rule: Box::new(ColumnRule::Null),
                            },
                        ],
                        on_parse_error: ParseErrorFallback::FailRun,
                    },
                }],
                entity_binding: Some(EntityBinding {
                    table: table_id,
                    primary_entity: EntityType::Patient,
                    key_column: "patient_id".to_owned(),
                    link_entity: None,
                }),
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            }],
            virtual_foreign_keys: Vec::new(),
        };

        let classifications = BTreeMap::from([
            ("patient_id".to_owned(), ClassificationLabel::PhiDirect),
            ("tag".to_owned(), ClassificationLabel::Public),
            ("admit_date".to_owned(), ClassificationLabel::PhiQuasi),
            ("payload_json".to_owned(), ClassificationLabel::PhiDirect),
            ("payload_xml".to_owned(), ClassificationLabel::PhiDirect),
        ]);
        let plan = PolicyCompiler::compile(&policy, &meta, &classifications).expect("compile");
        let keys = test_keys().await;

        reset_compile_count_for_test();
        let xform = DeidTransform::from_plan(plan, &keys).await.expect("xform");
        // Compiled once for base payload_json, once for base payload_xml, once for conditional payload_json.
        assert_eq!(compile_count_for_test(), 3);

        let rows = 10_usize;
        let ids: Vec<String> = (0..rows).map(|i| format!("PAT-{i:04}")).collect();
        // Rows 0 and 5 are VIP (2 sparse rows).
        let tags: Vec<&str> = (0..rows)
            .map(|i| if i.is_multiple_of(5) { "VIP" } else { "STD" })
            .collect();
        let admits: Vec<i32> = (0..rows)
            .map(|i| 19_500 + i32::try_from(i).expect("i32"))
            .collect();
        let json_docs: Vec<&str> = vec![r#"{"dob":"1985-05-10","admit":"2024-01-15"}"#; rows];
        let xml_docs: Vec<&str> =
            vec!["<visit><dob>1985-05-10</dob><discharge>2024-01-20</discharge></visit>"; rows];

        let schema = Arc::new(Schema::new(vec![
            Field::new("patient_id", DataType::Utf8, false),
            Field::new("tag", DataType::Utf8, false),
            Field::new("admit_date", DataType::Date32, false),
            Field::new("payload_json", DataType::Utf8, false),
            Field::new("payload_xml", DataType::Utf8, false),
        ]));
        let batch = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(StringArray::from(ids)),
                Arc::new(StringArray::from(tags)),
                Arc::new(Date32Array::from(admits)),
                Arc::new(StringArray::from(json_docs)),
                Arc::new(StringArray::from(xml_docs)),
            ],
        )
        .expect("batch");

        // Run 3 batches and verify 0 additional semi-structured compilations occur.
        for _ in 0..3 {
            let (out, stats) = xform.apply_inner_with_stats(&batch).expect("apply");
            assert_eq!(compile_count_for_test(), 3);
            // Offset is computed once per row by columnar `admit_date` (10 computations),
            // then reused across:
            // - base payload_json: 2 dates * 8 non-VIP rows = 16 hits (2 VIP rows shadowed by override)
            // - sparse conditional payload_json: 1 date * 2 VIP rows = 2 hits
            // - base payload_xml: 2 dates * 10 rows = 20 hits
            assert_eq!(stats.date_shift.computations, rows);
            assert_eq!(stats.date_shift.cache_hits, 16 + 2 + 20);

            // Verify VIP rows received conditional Null on `$.admit` while STD rows kept shifted date.
            let out_json = out
                .column(2)
                .as_any()
                .downcast_ref::<StringArray>()
                .expect("json utf8");
            let v0: serde_json::Value = serde_json::from_str(out_json.value(0)).expect("v0");
            assert!(v0["admit"].is_null());
            let v1: serde_json::Value = serde_json::from_str(out_json.value(1)).expect("v1");
            assert!(v1["admit"].is_string());
            assert_ne!(v1["admit"], "2024-01-15");
        }
    }

    #[tokio::test]
    #[expect(clippy::too_many_lines)]
    async fn semi_structured_with_entity_links_inherits_patient_offset_for_cached_member_rules() {
        use unbak_policy::{ParseErrorFallback, PathMaskRule};

        use crate::date_shift::{civil_from_days, compute_entity_day_offset_opt, days_from_civil};

        let table_id = TableId::new("dbo", "member_claims");
        let meta = TableMeta {
            id: table_id.clone(),
            columns: vec![
                col_meta(0, "member_id", LogicalType::Utf8, false),
                col_meta(1, "claim_json", LogicalType::Utf8, false),
                col_meta(2, "claim_xml", LogicalType::Utf8, false),
            ],
            primary_key: vec!["member_id".to_owned()],
            foreign_keys: vec![],
            estimated_rows: None,
            estimated_bytes: None,
        };

        let policy = PolicySpec {
            subsetting: None,
            id: "pol-member-links".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![TablePolicy {
                mode: unbak_policy::TableMode::DeIdentify,
                table: table_id.clone(),
                columns: vec![
                    ColumnPolicy::new("member_id", ColumnRule::Drop),
                    ColumnPolicy::new(
                        "claim_json",
                        ColumnRule::JsonMask {
                            path_rules: vec![PathMaskRule {
                                path: "$.service_date".to_owned(),
                                rule: Box::new(ColumnRule::DateShift {
                                    key_ref: "k-shift".to_owned(),
                                    max_days: 180,
                                    entity_type: None,
                                    generalize_over_89: false,
                                    consistent_with: None,
                                }),
                            }],
                            on_parse_error: ParseErrorFallback::FailRun,
                        },
                    ),
                    ColumnPolicy::new(
                        "claim_xml",
                        ColumnRule::XmlMask {
                            path_rules: vec![PathMaskRule {
                                path: "//service_date".to_owned(),
                                rule: Box::new(ColumnRule::DateShift {
                                    key_ref: "k-shift".to_owned(),
                                    max_days: 180,
                                    entity_type: None,
                                    generalize_over_89: false,
                                    consistent_with: None,
                                }),
                            }],
                            on_parse_error: ParseErrorFallback::FailRun,
                        },
                    ),
                ],
                row_rules: vec![],
                entity_binding: Some(EntityBinding {
                    table: table_id,
                    primary_entity: EntityType::Member,
                    key_column: "member_id".to_owned(),
                    link_entity: None,
                }),
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            }],
            virtual_foreign_keys: Vec::new(),
        };

        let classifications = BTreeMap::from([
            ("member_id".to_owned(), ClassificationLabel::PhiDirect),
            ("claim_json".to_owned(), ClassificationLabel::PhiDirect),
            ("claim_xml".to_owned(), ClassificationLabel::PhiDirect),
        ]);
        let plan = PolicyCompiler::compile(&policy, &meta, &classifications).expect("compile");
        let keys = test_keys().await;

        let mut links = EntityLinkMap::new();
        links.insert_member_to_patient("MEM-1", "PAT-99");

        // Attach entity links AFTER `from_plan` to confirm cached prefixes are never invalidated.
        let xform = DeidTransform::from_plan(plan, &keys)
            .await
            .expect("xform")
            .with_entity_links(links.clone());

        let schema = Arc::new(Schema::new(vec![
            Field::new("member_id", DataType::Utf8, false),
            Field::new("claim_json", DataType::Utf8, false),
            Field::new("claim_xml", DataType::Utf8, false),
        ]));
        let batch = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(StringArray::from(vec!["MEM-1", "MEM-UNLINKED"])),
                Arc::new(StringArray::from(vec![
                    r#"{"service_date":"2024-05-01"}"#,
                    r#"{"service_date":"2024-05-01"}"#,
                ])),
                Arc::new(StringArray::from(vec![
                    "<claim><service_date>2024-05-01</service_date></claim>",
                    "<claim><service_date>2024-05-01</service_date></claim>",
                ])),
            ],
        )
        .expect("batch");

        let (out, stats) = xform.apply_inner_with_stats(&batch).expect("apply");
        // 2 rows computed in claim_json, 2 cache hits in claim_xml.
        assert_eq!(stats.date_shift.computations, 2);
        assert_eq!(stats.date_shift.cache_hits, 2);

        let shift_key = keys.get_key("k-shift").await.expect("shift key");
        let base_day = days_from_civil(2024, 5, 1);
        let linked_off = compute_entity_day_offset_opt(
            &EntityType::Member,
            Some("MEM-1"),
            &shift_key,
            180,
            Some(&links),
        );
        let patient_off = compute_entity_day_offset_opt(
            &EntityType::Patient,
            Some("PAT-99"),
            &shift_key,
            180,
            None,
        );
        assert_eq!(linked_off, patient_off);
        let unlinked_off = compute_entity_day_offset_opt(
            &EntityType::Member,
            Some("MEM-UNLINKED"),
            &shift_key,
            180,
            Some(&links),
        );

        let fmt_days = |days: i32| -> String {
            let (y, m, d) = civil_from_days(days);
            format!("{y:04}-{m:02}-{d:02}")
        };
        let exp_linked = fmt_days(base_day + linked_off);
        let exp_unlinked = fmt_days(base_day + unlinked_off);

        let out_json = out
            .column(0)
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("json");
        let out_xml = out
            .column(1)
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("xml");

        let j0: serde_json::Value = serde_json::from_str(out_json.value(0)).expect("j0");
        let j1: serde_json::Value = serde_json::from_str(out_json.value(1)).expect("j1");
        assert_eq!(j0["service_date"], exp_linked);
        assert_eq!(j1["service_date"], exp_unlinked);
        assert_eq!(
            out_xml.value(0),
            format!("<claim><service_date>{exp_linked}</service_date></claim>")
        );
        assert_eq!(
            out_xml.value(1),
            format!("<claim><service_date>{exp_unlinked}</service_date></claim>")
        );
    }

    #[tokio::test]
    async fn from_plan_fails_fast_on_invalid_semi_structured_path_or_missing_leaf_key() {
        use std::collections::BTreeSet;

        use unbak_core::{Projection, Selection};
        use unbak_policy::{CompiledConditionalRule, ParseErrorFallback, PathMaskRule};

        let keys = test_keys().await;
        let table = TableId::new("dbo", "bad_semi");

        let make_plan =
            |base_rule: ColumnRule, cond_rules: Vec<CompiledConditionalRule>| CompiledTablePlan {
                policy_id: "pol-bad".to_owned(),
                policy_version: 1,
                environment: EnvironmentTag::LowerEnv,
                table: table.clone(),
                mode: TableMode::DeIdentify,
                primary_key: vec![],
                incremental: None,
                watermark_column_type: None,
                selection: Selection {
                    table: table.clone(),
                    projection: Projection::new(vec!["doc".to_owned()]).expect("projection"),
                    row_predicate: None,
                },
                output_columns: vec![CompiledColumnPlan {
                    name: "doc".to_owned(),
                    output_name: "doc".to_owned(),
                    source_type: LogicalType::Utf8,
                    output_type: LogicalType::Utf8,
                    nullable: true,
                    classification: ClassificationLabel::PhiDirect,
                    rule: base_rule,
                    entity_type: Some(EntityType::Patient),
                    entity_key_column: None,
                    consistency_key_column: None,
                    link_group: None,
                }],
                hidden_columns: vec![],
                exclude_predicates: vec![],
                conditional_rules: cond_rules,
                entity_binding: None,
                required_key_refs: BTreeSet::new(),
                evaluation_order: vec![0],
                where_filter: None,
            };

        // 1. Invalid JSONPath syntax in base column fails fast in `from_plan`.
        let bad_json_plan = make_plan(
            ColumnRule::JsonMask {
                path_rules: vec![PathMaskRule {
                    path: "not_a_valid_jsonpath".to_owned(),
                    rule: Box::new(ColumnRule::Null),
                }],
                on_parse_error: ParseErrorFallback::Null,
            },
            vec![],
        );
        assert!(matches!(
            DeidTransform::from_plan(bad_json_plan, &keys).await,
            Err(DeidError::Policy(_))
        ));

        // 2. Missing leaf key reference in base column fails fast in `from_plan`.
        let missing_key_plan = make_plan(
            ColumnRule::JsonMask {
                path_rules: vec![PathMaskRule {
                    path: "$.mrn".to_owned(),
                    rule: Box::new(ColumnRule::Tokenize {
                        key_ref: "missing-key".to_owned(),
                        format_preserving: false,
                    }),
                }],
                on_parse_error: ParseErrorFallback::Null,
            },
            vec![],
        );
        assert!(matches!(
            DeidTransform::from_plan(missing_key_plan, &keys).await,
            Err(DeidError::MissingKey { ref key_ref }) if key_ref == "missing-key"
        ));

        // 3. Invalid XPath syntax in conditional override fails fast in `from_plan`.
        let bad_cond_plan = make_plan(
            ColumnRule::Keep,
            vec![CompiledConditionalRule {
                when: RowPredicate::parse("doc != ''").expect("pred"),
                column: "doc".to_owned(),
                rule: ColumnRule::XmlMask {
                    path_rules: vec![PathMaskRule {
                        path: "///invalid[".to_owned(),
                        rule: Box::new(ColumnRule::Null),
                    }],
                    on_parse_error: ParseErrorFallback::Null,
                },
                entity_type: None,
                entity_key_column: None,
                consistency_key_column: None,
            }],
        );
        assert!(matches!(
            DeidTransform::from_plan(bad_cond_plan, &keys).await,
            Err(DeidError::Policy(_))
        ));
    }

    #[test]
    fn linked_fake_seed_cache_handles_all_zero_digest_without_false_miss() {
        let mut cache = LinkedFakeSeedCache::new();
        assert_eq!(cache.get("PAT-0"), None);
        assert_eq!(cache.get("PAT-1"), None);
        assert_eq!(cache.get(""), None);

        let zero_seed = [0_u8; 32];
        cache.insert("PAT-1", zero_seed);
        assert_eq!(cache.get("PAT-0"), None);
        assert_eq!(cache.get("PAT-1"), Some(zero_seed));
        assert_eq!(cache.get(""), None);

        cache.insert("", [1_u8; 32]);
        assert_eq!(cache.get(""), Some([1_u8; 32]));
        assert_eq!(cache.get("PAT-1"), Some(zero_seed));
        assert_eq!(cache.get("PAT-99"), None);
    }

    #[test]
    fn date_offset_cache_indexes_by_entity_key_and_redacts_debug() {
        let mut cache = DateOffsetCache::new();
        assert_eq!(cache.get("PAT-1"), None);
        assert_eq!(cache.get(""), None);

        cache.insert("PAT-1", -42);
        cache.insert("", 17);
        assert_eq!(cache.get("PAT-1"), Some(-42));
        assert_eq!(cache.get(""), Some(17));
        assert_eq!(cache.get("PAT-2"), None);

        let dbg = format!("{cache:?}");
        assert!(dbg.contains("DateOffsetCache"));
        assert!(dbg.contains("entry_count: 2"));
        assert!(!dbg.contains("PAT-1"));
        assert!(!dbg.contains("-42"));
    }

    #[tokio::test]
    #[expect(clippy::too_many_lines)]
    async fn repeated_entity_keys_compute_once_per_distinct_key_across_date_shift_fakes_and_semi_structured()
     {
        use unbak_policy::{ParseErrorFallback, PathMaskRule};

        use crate::date_shift::{civil_from_days, compute_entity_day_offset_opt, days_from_civil};
        use crate::fake::generate_fake_opt;

        let table_id = TableId::new("dbo", "fact_encounters");
        let meta = TableMeta {
            id: table_id.clone(),
            columns: vec![
                col_meta(0, "patient_id", LogicalType::Utf8, true),
                col_meta(1, "dob", LogicalType::Date32, false),
                col_meta(2, "admit_date", LogicalType::Date32, false),
                col_meta(3, "first_name", LogicalType::Utf8, false),
                col_meta(4, "last_name", LogicalType::Utf8, false),
                col_meta(5, "unlinked_email", LogicalType::Utf8, false),
                col_meta(6, "payload_json", LogicalType::Utf8, false),
                col_meta(7, "payload_xml", LogicalType::Utf8, false),
            ],
            primary_key: vec!["patient_id".to_owned()],
            foreign_keys: vec![],
            estimated_rows: None,
            estimated_bytes: None,
        };

        let policy = PolicySpec {
            subsetting: None,
            id: "pol-repeated-keys-cache".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![TablePolicy {
                mode: unbak_policy::TableMode::DeIdentify,
                table: table_id.clone(),
                columns: vec![
                    ColumnPolicy::new("patient_id", ColumnRule::Drop),
                    ColumnPolicy::new(
                        "dob",
                        ColumnRule::DateShift {
                            key_ref: "k-shift".to_owned(),
                            max_days: 180,
                            entity_type: None,
                            generalize_over_89: false,
                            consistent_with: None,
                        },
                    ),
                    ColumnPolicy::new(
                        "admit_date",
                        ColumnRule::DateShift {
                            key_ref: "k-shift".to_owned(),
                            max_days: 180,
                            entity_type: None,
                            generalize_over_89: false,
                            consistent_with: None,
                        },
                    ),
                    ColumnPolicy::new(
                        "first_name",
                        ColumnRule::Fake {
                            key_ref: "k-fake".to_owned(),
                            kind: FakeKind::FirstName,
                            link_group: Some("person".to_owned()),
                            consistent_with: None,
                            email_domain: None,
                        },
                    ),
                    ColumnPolicy::new(
                        "last_name",
                        ColumnRule::Fake {
                            key_ref: "k-fake".to_owned(),
                            kind: FakeKind::LastName,
                            link_group: Some("person".to_owned()),
                            consistent_with: None,
                            email_domain: None,
                        },
                    ),
                    ColumnPolicy::new(
                        "unlinked_email",
                        ColumnRule::Fake {
                            key_ref: "k-fake".to_owned(),
                            kind: FakeKind::Email,
                            link_group: None,
                            consistent_with: None,
                            email_domain: None,
                        },
                    ),
                    ColumnPolicy::new(
                        "payload_json",
                        ColumnRule::JsonMask {
                            path_rules: vec![
                                PathMaskRule {
                                    path: "$.visit_date".to_owned(),
                                    rule: Box::new(ColumnRule::DateShift {
                                        key_ref: "k-shift".to_owned(),
                                        max_days: 180,
                                        entity_type: None,
                                        generalize_over_89: false,
                                        consistent_with: None,
                                    }),
                                },
                                PathMaskRule {
                                    path: "$.full_name".to_owned(),
                                    rule: Box::new(ColumnRule::Fake {
                                        key_ref: "k-fake".to_owned(),
                                        kind: FakeKind::FullName,
                                        link_group: Some("person".to_owned()),
                                        consistent_with: None,
                                        email_domain: None,
                                    }),
                                },
                            ],
                            on_parse_error: ParseErrorFallback::FailRun,
                        },
                    ),
                    ColumnPolicy::new(
                        "payload_xml",
                        ColumnRule::XmlMask {
                            path_rules: vec![
                                PathMaskRule {
                                    path: "//event_date".to_owned(),
                                    rule: Box::new(ColumnRule::DateShift {
                                        key_ref: "k-shift".to_owned(),
                                        max_days: 180,
                                        entity_type: None,
                                        generalize_over_89: false,
                                        consistent_with: None,
                                    }),
                                },
                                PathMaskRule {
                                    path: "//email".to_owned(),
                                    rule: Box::new(ColumnRule::Fake {
                                        key_ref: "k-fake".to_owned(),
                                        kind: FakeKind::Email,
                                        link_group: Some("person".to_owned()),
                                        consistent_with: None,
                                        email_domain: None,
                                    }),
                                },
                            ],
                            on_parse_error: ParseErrorFallback::FailRun,
                        },
                    ),
                ],
                row_rules: vec![],
                entity_binding: Some(EntityBinding {
                    table: table_id,
                    primary_entity: EntityType::Patient,
                    key_column: "patient_id".to_owned(),
                    link_entity: None,
                }),
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            }],
            virtual_foreign_keys: Vec::new(),
        };

        let classifications = BTreeMap::from([
            ("patient_id".to_owned(), ClassificationLabel::PhiDirect),
            ("dob".to_owned(), ClassificationLabel::PhiQuasi),
            ("admit_date".to_owned(), ClassificationLabel::PhiQuasi),
            ("first_name".to_owned(), ClassificationLabel::PhiDirect),
            ("last_name".to_owned(), ClassificationLabel::PhiDirect),
            ("unlinked_email".to_owned(), ClassificationLabel::PhiDirect),
            ("payload_json".to_owned(), ClassificationLabel::PhiDirect),
            ("payload_xml".to_owned(), ClassificationLabel::PhiDirect),
        ]);
        let plan = PolicyCompiler::compile(&policy, &meta, &classifications).expect("compile");
        let keys = test_keys().await;
        let shift_key = keys.get_key("k-shift").await.expect("shift key");
        let fake_key = keys.get_key("k-fake").await.expect("fake key");
        let xform = DeidTransform::from_plan(plan, &keys).await.expect("xform");

        // 12 rows, 3 distinct present keys ("PAT-A", "PAT-B", "") across 10 present rows + 2 None rows.
        let patient_ids: Vec<Option<&str>> = vec![
            Some("PAT-A"),
            Some("PAT-B"),
            Some("PAT-A"),
            Some(""),
            None,
            Some("PAT-B"),
            Some("PAT-A"),
            Some(""),
            None,
            Some("PAT-A"),
            Some("PAT-B"),
            Some("PAT-A"),
        ];
        let rows = patient_ids.len();
        let dobs: Vec<i32> = (0..rows)
            .map(|i| 10_000 + i32::try_from(i).expect("i32"))
            .collect();
        let admits: Vec<i32> = (0..rows)
            .map(|i| 19_500 + i32::try_from(i).expect("i32"))
            .collect();
        let raw_strs = vec!["raw"; rows];
        let json_docs = vec![r#"{"visit_date":"2024-06-15","full_name":"Orig Name"}"#; rows];
        let xml_docs = vec![
            "<enc><event_date>2024-06-20</event_date><email>orig@example.com</email></enc>";
            rows
        ];

        let schema = Arc::new(Schema::new(vec![
            Field::new("patient_id", DataType::Utf8, true),
            Field::new("dob", DataType::Date32, false),
            Field::new("admit_date", DataType::Date32, false),
            Field::new("first_name", DataType::Utf8, false),
            Field::new("last_name", DataType::Utf8, false),
            Field::new("unlinked_email", DataType::Utf8, false),
            Field::new("payload_json", DataType::Utf8, false),
            Field::new("payload_xml", DataType::Utf8, false),
        ]));
        let batch = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(StringArray::from(patient_ids.clone())),
                Arc::new(Date32Array::from(dobs.clone())),
                Arc::new(Date32Array::from(admits.clone())),
                Arc::new(StringArray::from(raw_strs.clone())),
                Arc::new(StringArray::from(raw_strs.clone())),
                Arc::new(StringArray::from(raw_strs)),
                Arc::new(StringArray::from(json_docs)),
                Arc::new(StringArray::from(xml_docs)),
            ],
        )
        .expect("batch");

        let (out, stats) = xform.apply_inner_with_stats(&batch).expect("apply");

        let distinct_present = 3_usize;
        let present_rows = 10_usize;
        // 4 date-shift rules (dob, admit_date, json $.visit_date, xml //event_date):
        // computed once per distinct present entity key (3), hit on all remaining 37 lookups.
        assert_eq!(stats.date_shift.computations, distinct_present);
        assert_eq!(
            stats.date_shift.cache_hits,
            present_rows * 4 - distinct_present
        );

        // Linked "person" group (first_name, last_name, json $.full_name, xml //email): 3 computations, 37 hits.
        // Unlinked unlinked_email: 3 computations, 7 hits.
        assert_eq!(stats.fake_seeds.computations, distinct_present * 2);
        assert_eq!(
            stats.fake_seeds.cache_hits,
            (present_rows * 4 - distinct_present) + (present_rows - distinct_present)
        );

        let out_dob = out
            .column(0)
            .as_any()
            .downcast_ref::<Date32Array>()
            .expect("dob");
        let out_admit = out
            .column(1)
            .as_any()
            .downcast_ref::<Date32Array>()
            .expect("admit");
        let out_first = out
            .column(2)
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("first_name");
        let out_unlinked = out
            .column(4)
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("unlinked_email");
        let out_json = out
            .column(5)
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("payload_json");

        let base_json_day = days_from_civil(2024, 6, 15);
        for (row, ekey) in patient_ids.iter().enumerate() {
            let expected_offset =
                compute_entity_day_offset_opt(&EntityType::Patient, *ekey, &shift_key, 180, None);
            assert_eq!(out_dob.value(row), dobs[row] + expected_offset);
            assert_eq!(out_admit.value(row), admits[row] + expected_offset);

            assert_eq!(
                out_first.value(row),
                generate_fake_opt(
                    FakeKind::FirstName,
                    &EntityType::Patient,
                    *ekey,
                    "first_name",
                    Some("person"),
                    &fake_key,
                )
            );
            assert_eq!(
                out_unlinked.value(row),
                generate_fake_opt(
                    FakeKind::Email,
                    &EntityType::Patient,
                    *ekey,
                    "unlinked_email",
                    None,
                    &fake_key,
                )
            );

            let (sy, sm, sd) = civil_from_days(base_json_day + expected_offset);
            let expected_date_str = format!("{sy:04}-{sm:02}-{sd:02}");
            let v: serde_json::Value = serde_json::from_str(out_json.value(row)).expect("json");
            assert_eq!(v["visit_date"], expected_date_str);
        }
        // Empty string key (row 3) and NULL key (row 4) must not collide.
        assert_ne!(out_dob.value(3) - dobs[3], out_dob.value(4) - dobs[4]);
        assert_ne!(out_unlinked.value(3), out_unlinked.value(4));
    }

    #[tokio::test]
    #[expect(clippy::too_many_lines)]
    async fn repeated_member_keys_with_entity_links_compute_date_shift_once_per_distinct_member() {
        use crate::date_shift::compute_entity_day_offset_opt;

        let table_id = TableId::new("dbo", "member_claims_repeated");
        let meta = TableMeta {
            id: table_id.clone(),
            columns: vec![
                col_meta(0, "member_id", LogicalType::Utf8, false),
                col_meta(1, "service_date", LogicalType::Date32, false),
                col_meta(2, "paid_date", LogicalType::Date32, false),
            ],
            primary_key: vec!["member_id".to_owned()],
            foreign_keys: vec![],
            estimated_rows: None,
            estimated_bytes: None,
        };
        let policy = PolicySpec {
            subsetting: None,
            id: "pol-member-repeated".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![TablePolicy {
                mode: unbak_policy::TableMode::DeIdentify,
                table: table_id.clone(),
                columns: vec![
                    ColumnPolicy::new("member_id", ColumnRule::Drop),
                    ColumnPolicy::new(
                        "service_date",
                        ColumnRule::DateShift {
                            key_ref: "k-shift".to_owned(),
                            max_days: 180,
                            entity_type: None,
                            generalize_over_89: false,
                            consistent_with: None,
                        },
                    ),
                    ColumnPolicy::new(
                        "paid_date",
                        ColumnRule::DateShift {
                            key_ref: "k-shift".to_owned(),
                            max_days: 180,
                            entity_type: None,
                            generalize_over_89: false,
                            consistent_with: None,
                        },
                    ),
                ],
                row_rules: vec![],
                entity_binding: Some(EntityBinding {
                    table: table_id,
                    primary_entity: EntityType::Member,
                    key_column: "member_id".to_owned(),
                    link_entity: None,
                }),
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            }],
            virtual_foreign_keys: Vec::new(),
        };
        let classifications = BTreeMap::from([
            ("member_id".to_owned(), ClassificationLabel::PhiDirect),
            ("service_date".to_owned(), ClassificationLabel::PhiQuasi),
            ("paid_date".to_owned(), ClassificationLabel::PhiQuasi),
        ]);
        let plan = PolicyCompiler::compile(&policy, &meta, &classifications).expect("compile");
        let keys = test_keys().await;
        let shift_key = keys.get_key("k-shift").await.expect("shift key");

        let mut links = EntityLinkMap::new();
        links.insert_member_to_patient("MEM-1", "PAT-99");

        let xform = DeidTransform::from_plan(plan, &keys)
            .await
            .expect("xform")
            .with_entity_links(links.clone());

        let member_ids = vec!["MEM-1", "MEM-2", "MEM-1", "MEM-2", "MEM-1", "MEM-2"];
        let service_dates = vec![19_000, 19_010, 19_020, 19_030, 19_040, 19_050];
        let paid_dates = vec![19_005, 19_015, 19_025, 19_035, 19_045, 19_055];
        let schema = Arc::new(Schema::new(vec![
            Field::new("member_id", DataType::Utf8, false),
            Field::new("service_date", DataType::Date32, false),
            Field::new("paid_date", DataType::Date32, false),
        ]));
        let batch = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(StringArray::from(member_ids.clone())),
                Arc::new(Date32Array::from(service_dates.clone())),
                Arc::new(Date32Array::from(paid_dates.clone())),
            ],
        )
        .expect("batch");

        let (out, stats) = xform.apply_inner_with_stats(&batch).expect("apply");
        assert_eq!(stats.date_shift.computations, 2);
        assert_eq!(stats.date_shift.cache_hits, 10);

        let out_service = out
            .column(0)
            .as_any()
            .downcast_ref::<Date32Array>()
            .expect("service_date");
        let patient_off = compute_entity_day_offset_opt(
            &EntityType::Patient,
            Some("PAT-99"),
            &shift_key,
            180,
            None,
        );
        let unlinked_off = compute_entity_day_offset_opt(
            &EntityType::Member,
            Some("MEM-2"),
            &shift_key,
            180,
            Some(&links),
        );
        for (i, mid) in member_ids.iter().enumerate() {
            let expected_off = if *mid == "MEM-1" {
                patient_off
            } else {
                unlinked_off
            };
            assert_eq!(out_service.value(i), service_dates[i] + expected_off);
        }
    }

    #[tokio::test]
    #[expect(clippy::too_many_lines)]
    async fn linked_fake_seed_cache_shares_seeds_across_columnar_json_xml_and_sparse_conditional() {
        use unbak_policy::{ParseErrorFallback, PathMaskRule};

        use crate::fake::generate_fake_opt;

        let table_id = TableId::new("dbo", "patient_identity");
        let meta = TableMeta {
            id: table_id.clone(),
            columns: vec![
                col_meta(0, "patient_id", LogicalType::Utf8, true),
                col_meta(1, "tag", LogicalType::Utf8, false),
                col_meta(2, "first_name", LogicalType::Utf8, true),
                col_meta(3, "last_name", LogicalType::Utf8, true),
                col_meta(4, "email", LogicalType::Utf8, true),
                col_meta(5, "payload_json", LogicalType::Utf8, true),
                col_meta(6, "payload_xml", LogicalType::Utf8, true),
            ],
            primary_key: vec!["patient_id".to_owned()],
            foreign_keys: vec![],
            estimated_rows: None,
            estimated_bytes: None,
        };

        let policy = PolicySpec {
            subsetting: None,
            id: "pol-linked-fake-cache".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![TablePolicy {
                mode: unbak_policy::TableMode::DeIdentify,
                table: table_id.clone(),
                columns: vec![
                    ColumnPolicy::new("patient_id", ColumnRule::Drop),
                    ColumnPolicy::new("tag", ColumnRule::Keep),
                    ColumnPolicy::new(
                        "first_name",
                        ColumnRule::Fake {
                            key_ref: "k-fake".to_owned(),
                            kind: FakeKind::FirstName,
                            // Intentional surrounding spaces to verify trimmed cache-key matching.
                            link_group: Some(" person_group ".to_owned()),
                            consistent_with: None,
                            email_domain: None,
                        },
                    ),
                    ColumnPolicy::new(
                        "last_name",
                        ColumnRule::Fake {
                            key_ref: "k-fake".to_owned(),
                            kind: FakeKind::LastName,
                            link_group: Some("person_group".to_owned()),
                            consistent_with: None,
                            email_domain: None,
                        },
                    ),
                    ColumnPolicy::new(
                        "email",
                        ColumnRule::Fake {
                            key_ref: "k-fake".to_owned(),
                            kind: FakeKind::Email,
                            link_group: Some("person_group".to_owned()),
                            consistent_with: None,
                            email_domain: None,
                        },
                    ),
                    ColumnPolicy::new(
                        "payload_json",
                        ColumnRule::JsonMask {
                            path_rules: vec![
                                PathMaskRule {
                                    path: "$.first_name".to_owned(),
                                    rule: Box::new(ColumnRule::Fake {
                                        key_ref: "k-fake".to_owned(),
                                        kind: FakeKind::FirstName,
                                        link_group: Some("person_group".to_owned()),
                                        consistent_with: None,
                                        email_domain: None,
                                    }),
                                },
                                PathMaskRule {
                                    path: "$.last_name".to_owned(),
                                    rule: Box::new(ColumnRule::Fake {
                                        key_ref: "k-fake".to_owned(),
                                        kind: FakeKind::LastName,
                                        link_group: Some(" person_group ".to_owned()),
                                        consistent_with: None,
                                        email_domain: None,
                                    }),
                                },
                                PathMaskRule {
                                    path: "$.email".to_owned(),
                                    rule: Box::new(ColumnRule::Fake {
                                        key_ref: "k-fake".to_owned(),
                                        kind: FakeKind::Email,
                                        link_group: Some("person_group".to_owned()),
                                        consistent_with: None,
                                        email_domain: None,
                                    }),
                                },
                            ],
                            on_parse_error: ParseErrorFallback::FailRun,
                        },
                    ),
                    ColumnPolicy::new(
                        "payload_xml",
                        ColumnRule::XmlMask {
                            path_rules: vec![PathMaskRule {
                                path: "//full_name".to_owned(),
                                rule: Box::new(ColumnRule::Fake {
                                    key_ref: "k-fake".to_owned(),
                                    kind: FakeKind::FullName,
                                    link_group: Some("person_group".to_owned()),
                                    consistent_with: None,
                                    email_domain: None,
                                }),
                            }],
                            on_parse_error: ParseErrorFallback::FailRun,
                        },
                    ),
                ],
                row_rules: vec![
                    RowRule::ConditionalColumn {
                        when: RowPredicate::parse("tag = 'VIP'").expect("vip pred"),
                        column: "email".to_owned(),
                        rule: ColumnRule::Fake {
                            key_ref: "k-fake".to_owned(),
                            kind: FakeKind::FullName,
                            link_group: Some("person_group".to_owned()),
                            consistent_with: None,
                            email_domain: None,
                        },
                    },
                    RowRule::ConditionalColumn {
                        when: RowPredicate::parse("tag = 'VIP'").expect("vip json pred"),
                        column: "payload_json".to_owned(),
                        rule: ColumnRule::JsonMask {
                            path_rules: vec![
                                PathMaskRule {
                                    path: "$.first_name".to_owned(),
                                    rule: Box::new(ColumnRule::Fake {
                                        key_ref: "k-fake".to_owned(),
                                        kind: FakeKind::FullName,
                                        link_group: Some("person_group".to_owned()),
                                        consistent_with: None,
                                        email_domain: None,
                                    }),
                                },
                                PathMaskRule {
                                    path: "$.email".to_owned(),
                                    rule: Box::new(ColumnRule::Null),
                                },
                            ],
                            on_parse_error: ParseErrorFallback::FailRun,
                        },
                    },
                ],
                entity_binding: Some(EntityBinding {
                    table: table_id,
                    primary_entity: EntityType::Patient,
                    key_column: "patient_id".to_owned(),
                    link_entity: None,
                }),
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            }],
            virtual_foreign_keys: Vec::new(),
        };

        let classifications = BTreeMap::from([
            ("patient_id".to_owned(), ClassificationLabel::PhiDirect),
            ("tag".to_owned(), ClassificationLabel::Public),
            ("first_name".to_owned(), ClassificationLabel::PhiDirect),
            ("last_name".to_owned(), ClassificationLabel::PhiDirect),
            ("email".to_owned(), ClassificationLabel::PhiDirect),
            ("payload_json".to_owned(), ClassificationLabel::PhiDirect),
            ("payload_xml".to_owned(), ClassificationLabel::PhiDirect),
        ]);
        let plan = PolicyCompiler::compile(&policy, &meta, &classifications).expect("compile");
        let keys = test_keys().await;
        let fake_key = keys.get_key("k-fake").await.expect("fake key");
        let xform = DeidTransform::from_plan(plan, &keys).await.expect("xform");

        // 8 rows:
        // - row 0, 5: VIP (triggers sparse conditional overrides on email + payload_json)
        // - row 2: NULL first_name (cache populated later by last_name, then reused)
        // - row 4: NULL payload_json and NULL payload_xml
        // - row 7: NULL patient_id (absent entity key; returns absent_val without caching)
        let patient_ids: Vec<Option<&str>> = vec![
            Some("PAT-00"),
            Some("PAT-01"),
            Some("PAT-02"),
            Some("PAT-03"),
            Some("PAT-04"),
            Some("PAT-05"),
            Some("PAT-06"),
            None,
        ];
        let tags: Vec<&str> = vec!["VIP", "STD", "STD", "STD", "STD", "VIP", "STD", "STD"];
        let first_names: Vec<Option<&str>> = vec![
            Some("A"),
            Some("B"),
            None,
            Some("D"),
            Some("E"),
            Some("F"),
            Some("G"),
            Some("H"),
        ];
        let last_names: Vec<Option<&str>> = vec![
            Some("L0"),
            Some("L1"),
            Some("L2"),
            Some("L3"),
            Some("L4"),
            Some("L5"),
            Some("L6"),
            Some("L7"),
        ];
        let emails: Vec<Option<&str>> = vec![
            Some("e0@example.com"),
            Some("e1@example.com"),
            Some("e2@example.com"),
            Some("e3@example.com"),
            Some("e4@example.com"),
            Some("e5@example.com"),
            Some("e6@example.com"),
            Some("e7@example.com"),
        ];
        let json_doc =
            r#"{"first_name":"OrigFirst","last_name":"OrigLast","email":"orig@example.com"}"#;
        let json_docs: Vec<Option<&str>> = vec![
            Some(json_doc),
            Some(json_doc),
            Some(json_doc),
            Some(json_doc),
            None,
            Some(json_doc),
            Some(json_doc),
            Some(json_doc),
        ];
        let xml_doc = "<person><full_name>Orig Person</full_name></person>";
        let xml_docs: Vec<Option<&str>> = vec![
            Some(xml_doc),
            Some(xml_doc),
            Some(xml_doc),
            Some(xml_doc),
            None,
            Some(xml_doc),
            Some(xml_doc),
            Some(xml_doc),
        ];

        let schema = Arc::new(Schema::new(vec![
            Field::new("patient_id", DataType::Utf8, true),
            Field::new("tag", DataType::Utf8, false),
            Field::new("first_name", DataType::Utf8, true),
            Field::new("last_name", DataType::Utf8, true),
            Field::new("email", DataType::Utf8, true),
            Field::new("payload_json", DataType::Utf8, true),
            Field::new("payload_xml", DataType::Utf8, true),
        ]));
        let batch = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(StringArray::from(patient_ids.clone())),
                Arc::new(StringArray::from(tags.clone())),
                Arc::new(StringArray::from(first_names.clone())),
                Arc::new(StringArray::from(last_names.clone())),
                Arc::new(StringArray::from(emails.clone())),
                Arc::new(StringArray::from(json_docs.clone())),
                Arc::new(StringArray::from(xml_docs.clone())),
            ],
        )
        .expect("batch");

        let (out, stats) = xform.apply_inner_with_stats(&batch).expect("apply");

        // Present-key rows are rows 0..=6 (7 rows). Each is computed exactly once:
        // - first_name: 6 computations (row 2 is null, row 7 has absent key)
        // - last_name: 1 computation (row 2) + 6 hits (rows 0,1,3,4,5,6)
        // - email base (rows 1,2,3,4,6; VIP rows 0,5 shadowed by override): 5 hits
        // - email sparse VIP override (rows 0, 5): 2 hits
        // - payload_json base (rows 1,2,3,6; row 4 is null, VIP rows 0,5 shadowed): 4 * 3 = 12 hits
        // - payload_json sparse VIP override (rows 0, 5; 1 fake leaf each): 2 hits
        // - payload_xml (rows 0,1,2,3,5,6; row 4 is null): 6 hits
        assert_eq!(stats.fake_seeds.computations, 7);
        assert_eq!(stats.fake_seeds.cache_hits, 6 + 5 + 2 + 12 + 2 + 6);

        let out_first = out
            .column(1)
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("first_name");
        let out_last = out
            .column(2)
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("last_name");
        let out_email = out
            .column(3)
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("email");
        let out_json = out
            .column(4)
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("payload_json");
        let out_xml = out
            .column(5)
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("payload_xml");

        for row in 0..patient_ids.len() {
            let ekey = patient_ids[row];
            let exp_first = generate_fake_opt(
                FakeKind::FirstName,
                &EntityType::Patient,
                ekey,
                "first_name",
                Some("person_group"),
                &fake_key,
            );
            let exp_last = generate_fake_opt(
                FakeKind::LastName,
                &EntityType::Patient,
                ekey,
                "last_name",
                Some("person_group"),
                &fake_key,
            );
            let exp_full = generate_fake_opt(
                FakeKind::FullName,
                &EntityType::Patient,
                ekey,
                "full_name",
                Some("person_group"),
                &fake_key,
            );
            let exp_email = generate_fake_opt(
                FakeKind::Email,
                &EntityType::Patient,
                ekey,
                "email",
                Some("person_group"),
                &fake_key,
            );

            if first_names[row].is_none() {
                assert!(out_first.is_null(row));
            } else {
                assert_eq!(out_first.value(row), exp_first);
            }
            assert_eq!(out_last.value(row), exp_last);

            if tags[row] == "VIP" {
                assert_eq!(out_email.value(row), exp_full);
            } else {
                assert_eq!(out_email.value(row), exp_email);
            }

            if json_docs[row].is_none() {
                assert!(out_json.is_null(row));
            } else {
                let parsed: serde_json::Value =
                    serde_json::from_str(out_json.value(row)).expect("json");
                if tags[row] == "VIP" {
                    assert_eq!(parsed["first_name"], exp_full);
                    assert_eq!(parsed["last_name"], "OrigLast");
                    assert!(parsed["email"].is_null());
                } else {
                    assert_eq!(parsed["first_name"], exp_first);
                    assert_eq!(parsed["last_name"], exp_last);
                    assert_eq!(parsed["email"], exp_email);
                }
            }

            if xml_docs[row].is_none() {
                assert!(out_xml.is_null(row));
            } else {
                assert_eq!(
                    out_xml.value(row),
                    format!("<person><full_name>{exp_full}</full_name></person>")
                );
            }
        }
    }

    #[tokio::test]
    #[expect(clippy::too_many_lines)]
    async fn linked_fake_seed_cache_isolates_groups_keys_entities_and_unlinked_rules() {
        use std::collections::BTreeSet;

        use unbak_core::{Projection, Selection};

        use crate::fake::generate_fake_opt;

        let keys = test_keys().await;
        let key_fake = keys.get_key("k-fake").await.expect("k-fake");
        let key_alt = keys.get_key("k-shift").await.expect("k-shift");
        let table = TableId::new("dbo", "isolation_test");

        let make_col = |name: &str,
                        rule: ColumnRule,
                        entity_type: EntityType,
                        entity_key_column: &str,
                        link_group: Option<&str>| CompiledColumnPlan {
            name: name.to_owned(),
            output_name: name.to_owned(),
            source_type: LogicalType::Utf8,
            output_type: LogicalType::Utf8,
            nullable: false,
            classification: ClassificationLabel::PhiDirect,
            rule,
            entity_type: Some(entity_type),
            entity_key_column: Some(entity_key_column.to_owned()),
            consistency_key_column: None,
            link_group: link_group.map(str::to_owned),
        };

        let plan = CompiledTablePlan {
            policy_id: "pol-isolation".to_owned(),
            policy_version: 1,
            environment: EnvironmentTag::LowerEnv,
            table: table.clone(),
            mode: TableMode::DeIdentify,
            primary_key: vec![],
            incremental: None,
            watermark_column_type: None,
            selection: Selection {
                table: table.clone(),
                projection: Projection::new(vec![
                    "patient_id".to_owned(),
                    "member_id".to_owned(),
                    "group_a_first".to_owned(),
                    "group_a_last".to_owned(),
                    "group_b_first".to_owned(),
                    "alt_key_first".to_owned(),
                    "member_entity_first".to_owned(),
                    "member_key_col_first".to_owned(),
                    "unlinked_first".to_owned(),
                ])
                .expect("projection"),
                row_predicate: None,
            },
            output_columns: vec![
                make_col(
                    "group_a_first",
                    ColumnRule::Fake {
                        key_ref: "k-fake".to_owned(),
                        kind: FakeKind::FirstName,
                        link_group: Some("group_a".to_owned()),
                        consistent_with: None,
                        email_domain: None,
                    },
                    EntityType::Patient,
                    "patient_id",
                    Some("group_a"),
                ),
                make_col(
                    "group_a_last",
                    ColumnRule::Fake {
                        key_ref: "k-fake".to_owned(),
                        kind: FakeKind::LastName,
                        link_group: Some("group_a".to_owned()),
                        consistent_with: None,
                        email_domain: None,
                    },
                    EntityType::Patient,
                    "patient_id",
                    Some("group_a"),
                ),
                make_col(
                    "group_b_first",
                    ColumnRule::Fake {
                        key_ref: "k-fake".to_owned(),
                        kind: FakeKind::FirstName,
                        link_group: Some("group_b".to_owned()),
                        consistent_with: None,
                        email_domain: None,
                    },
                    EntityType::Patient,
                    "patient_id",
                    Some("group_b"),
                ),
                make_col(
                    "alt_key_first",
                    ColumnRule::Fake {
                        key_ref: "k-shift".to_owned(),
                        kind: FakeKind::FirstName,
                        link_group: Some("group_a".to_owned()),
                        consistent_with: None,
                        email_domain: None,
                    },
                    EntityType::Patient,
                    "patient_id",
                    Some("group_a"),
                ),
                make_col(
                    "member_entity_first",
                    ColumnRule::Fake {
                        key_ref: "k-fake".to_owned(),
                        kind: FakeKind::FirstName,
                        link_group: Some("group_a".to_owned()),
                        consistent_with: None,
                        email_domain: None,
                    },
                    EntityType::Member,
                    "patient_id",
                    Some("group_a"),
                ),
                make_col(
                    "member_key_col_first",
                    ColumnRule::Fake {
                        key_ref: "k-fake".to_owned(),
                        kind: FakeKind::FirstName,
                        link_group: Some("group_a".to_owned()),
                        consistent_with: None,
                        email_domain: None,
                    },
                    EntityType::Patient,
                    "member_id",
                    Some("group_a"),
                ),
                make_col(
                    "unlinked_first",
                    ColumnRule::Fake {
                        key_ref: "k-fake".to_owned(),
                        kind: FakeKind::FirstName,
                        link_group: None,
                        consistent_with: None,
                        email_domain: None,
                    },
                    EntityType::Patient,
                    "patient_id",
                    None,
                ),
            ],
            hidden_columns: vec!["patient_id".to_owned(), "member_id".to_owned()],
            exclude_predicates: vec![],
            conditional_rules: vec![],
            entity_binding: None,
            required_key_refs: BTreeSet::from(["k-fake".to_owned(), "k-shift".to_owned()]),
            evaluation_order: (0..7).collect(),
            where_filter: None,
        };

        let xform = DeidTransform::from_plan(plan, &keys).await.expect("xform");
        let rows = 4_usize;
        let patient_ids = vec!["PAT-0", "PAT-1", "PAT-2", "PAT-3"];
        let member_ids = vec!["MEM-0", "MEM-1", "MEM-2", "MEM-3"];
        let placeholder = vec!["x"; rows];

        let schema = Arc::new(Schema::new(vec![
            Field::new("patient_id", DataType::Utf8, false),
            Field::new("member_id", DataType::Utf8, false),
            Field::new("group_a_first", DataType::Utf8, false),
            Field::new("group_a_last", DataType::Utf8, false),
            Field::new("group_b_first", DataType::Utf8, false),
            Field::new("alt_key_first", DataType::Utf8, false),
            Field::new("member_entity_first", DataType::Utf8, false),
            Field::new("member_key_col_first", DataType::Utf8, false),
            Field::new("unlinked_first", DataType::Utf8, false),
        ]));
        let batch = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(StringArray::from(patient_ids.clone())),
                Arc::new(StringArray::from(member_ids.clone())),
                Arc::new(StringArray::from(placeholder.clone())),
                Arc::new(StringArray::from(placeholder.clone())),
                Arc::new(StringArray::from(placeholder.clone())),
                Arc::new(StringArray::from(placeholder.clone())),
                Arc::new(StringArray::from(placeholder.clone())),
                Arc::new(StringArray::from(placeholder.clone())),
                Arc::new(StringArray::from(placeholder)),
            ],
        )
        .expect("batch");

        let (out, stats) = xform.apply_inner_with_stats(&batch).expect("apply");

        // 5 distinct linked cache keys * 4 rows = 20 linked computations +
        // 1 unlinked column * 4 unique keys = 4 local computations (24 total);
        // only group_a_last hits group_a_first = 4 cache hits;
        // unlinked_first uses its own local entity-key cache (isolated from linked groups).
        assert_eq!(stats.fake_seeds.computations, 6 * rows);
        assert_eq!(stats.fake_seeds.cache_hits, rows);

        let col_str = |idx: usize| -> &StringArray {
            out.column(idx)
                .as_any()
                .downcast_ref::<StringArray>()
                .expect("utf8")
        };

        for row in 0..rows {
            let pid = Some(patient_ids[row]);
            let mid = Some(member_ids[row]);
            assert_eq!(
                col_str(0).value(row),
                generate_fake_opt(
                    FakeKind::FirstName,
                    &EntityType::Patient,
                    pid,
                    "group_a_first",
                    Some("group_a"),
                    &key_fake,
                )
            );
            assert_eq!(
                col_str(1).value(row),
                generate_fake_opt(
                    FakeKind::LastName,
                    &EntityType::Patient,
                    pid,
                    "group_a_last",
                    Some("group_a"),
                    &key_fake,
                )
            );
            assert_eq!(
                col_str(2).value(row),
                generate_fake_opt(
                    FakeKind::FirstName,
                    &EntityType::Patient,
                    pid,
                    "group_b_first",
                    Some("group_b"),
                    &key_fake,
                )
            );
            assert_eq!(
                col_str(3).value(row),
                generate_fake_opt(
                    FakeKind::FirstName,
                    &EntityType::Patient,
                    pid,
                    "alt_key_first",
                    Some("group_a"),
                    &key_alt,
                )
            );
            assert_eq!(
                col_str(4).value(row),
                generate_fake_opt(
                    FakeKind::FirstName,
                    &EntityType::Member,
                    pid,
                    "member_entity_first",
                    Some("group_a"),
                    &key_fake,
                )
            );
            assert_eq!(
                col_str(5).value(row),
                generate_fake_opt(
                    FakeKind::FirstName,
                    &EntityType::Patient,
                    mid,
                    "member_key_col_first",
                    Some("group_a"),
                    &key_fake,
                )
            );
            assert_eq!(
                col_str(6).value(row),
                generate_fake_opt(
                    FakeKind::FirstName,
                    &EntityType::Patient,
                    pid,
                    "unlinked_first",
                    None,
                    &key_fake,
                )
            );
        }
    }

    #[tokio::test]
    #[expect(clippy::too_many_lines)]
    async fn reordered_wide_schema_with_extra_columns_preserves_output_order() {
        let keys = test_keys().await;
        let table_id = TableId::new("dbo", "wide_reordered");
        let col_count = 32_usize;

        let mut meta_cols = Vec::with_capacity(col_count);
        let mut policy_cols = Vec::with_capacity(col_count);
        let mut classifications = BTreeMap::new();
        for idx in 0..col_count {
            let name = format!("col_{idx:02}");
            meta_cols.push(col_meta(
                u32::try_from(idx).expect("u32"),
                &name,
                LogicalType::Utf8,
                false,
            ));
            let rule = if idx.is_multiple_of(5) {
                ColumnRule::Redact {
                    mask_char: '*',
                    keep_last: 2,
                }
            } else {
                ColumnRule::Keep
            };
            policy_cols.push(ColumnPolicy::new(&name, rule));
            classifications.insert(name, ClassificationLabel::Public);
        }

        let meta = TableMeta {
            id: table_id.clone(),
            columns: meta_cols,
            primary_key: vec!["col_00".to_owned()],
            foreign_keys: vec![],
            estimated_rows: None,
            estimated_bytes: None,
        };
        let policy = PolicySpec {
            subsetting: None,
            id: "pol-wide-reordered".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![TablePolicy {
                mode: TableMode::DeIdentify,
                table: table_id,
                columns: policy_cols,
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            }],
            virtual_foreign_keys: Vec::new(),
        };

        let plan = PolicyCompiler::compile(&policy, &meta, &classifications).expect("compile");
        let xform = DeidTransform::from_plan(plan, &keys).await.expect("xform");

        // Batch 1: reversed column order with an extra unprojected column inserted at front and end.
        let mut fields_rev = vec![Field::new("extra_front", DataType::Utf8, false)];
        let mut arrays_rev: Vec<ArrayRef> = vec![Arc::new(StringArray::from(vec!["X0", "X1"]))];
        for idx in (0..col_count).rev() {
            let name = format!("col_{idx:02}");
            fields_rev.push(Field::new(name, DataType::Utf8, false));
            arrays_rev.push(Arc::new(StringArray::from(vec![
                format!("r0_{idx:02}"),
                format!("r1_{idx:02}"),
            ])));
        }
        fields_rev.push(Field::new("extra_back", DataType::Utf8, false));
        arrays_rev.push(Arc::new(StringArray::from(vec!["Y0", "Y1"])));

        let batch_rev =
            RecordBatch::try_new(Arc::new(Schema::new(fields_rev)), arrays_rev).expect("batch_rev");
        let out_rev = xform.apply(batch_rev).expect("apply rev");

        // Batch 2: rotated column order (proves schema index is computed per batch, not cached).
        let mut fields_rot = Vec::with_capacity(col_count);
        let mut arrays_rot: Vec<ArrayRef> = Vec::with_capacity(col_count);
        for offset in 0..col_count {
            let idx = (offset + 7) % col_count;
            let name = format!("col_{idx:02}");
            fields_rot.push(Field::new(name, DataType::Utf8, false));
            arrays_rot.push(Arc::new(StringArray::from(vec![
                format!("r0_{idx:02}"),
                format!("r1_{idx:02}"),
            ])));
        }
        let batch_rot =
            RecordBatch::try_new(Arc::new(Schema::new(fields_rot)), arrays_rot).expect("batch_rot");
        let out_rot = xform.apply(batch_rot).expect("apply rot");

        assert_eq!(out_rev.num_columns(), col_count);
        assert_eq!(out_rot.num_columns(), col_count);
        for idx in 0..col_count {
            let expected_name = format!("col_{idx:02}");
            assert_eq!(out_rev.schema().field(idx).name(), &expected_name);
            assert_eq!(out_rot.schema().field(idx).name(), &expected_name);
            let col_rev = out_rev
                .column(idx)
                .as_any()
                .downcast_ref::<StringArray>()
                .expect("utf8");
            let col_rot = out_rot
                .column(idx)
                .as_any()
                .downcast_ref::<StringArray>()
                .expect("utf8");
            let expected_r0 = if idx.is_multiple_of(5) {
                format!("**_{idx:02}")
            } else {
                format!("r0_{idx:02}")
            };
            let expected_r1 = if idx.is_multiple_of(5) {
                format!("**_{idx:02}")
            } else {
                format!("r1_{idx:02}")
            };
            assert_eq!(col_rev.value(0), expected_r0);
            assert_eq!(col_rev.value(1), expected_r1);
            assert_eq!(col_rot.value(0), expected_r0);
            assert_eq!(col_rot.value(1), expected_r1);
        }
    }

    #[tokio::test]
    #[expect(clippy::too_many_lines)]
    async fn multiple_conditional_rules_per_column_preserve_order_and_stats() {
        let keys = test_keys().await;
        let table_id = TableId::new("dbo", "multi_cond");
        let meta = TableMeta {
            id: table_id.clone(),
            columns: vec![
                col_meta(0, "id", LogicalType::Int64, false),
                col_meta(1, "tier", LogicalType::Utf8, false),
                col_meta(2, "col_a", LogicalType::Utf8, true),
                col_meta(3, "col_b", LogicalType::Utf8, true),
            ],
            primary_key: vec!["id".to_owned()],
            foreign_keys: vec![],
            estimated_rows: None,
            estimated_bytes: None,
        };

        let policy = PolicySpec {
            subsetting: None,
            id: "pol-multi-cond".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![TablePolicy {
                mode: TableMode::DeIdentify,
                table: table_id,
                columns: vec![
                    ColumnPolicy::new("id", ColumnRule::Keep),
                    ColumnPolicy::new("tier", ColumnRule::Keep),
                    ColumnPolicy::new("col_a", ColumnRule::Keep),
                    ColumnPolicy::new("col_b", ColumnRule::Keep),
                ],
                row_rules: vec![
                    // col_a rule 0: zero-match
                    RowRule::ConditionalColumn {
                        when: RowPredicate::parse("tier = 'NONE'").expect("pred"),
                        column: "col_a".to_owned(),
                        rule: ColumnRule::Null,
                    },
                    // col_a rule 1: dense partial match (3 of 4 rows -> full path + zip)
                    RowRule::ConditionalColumn {
                        when: RowPredicate::parse("tier != 'LOW'").expect("pred"),
                        column: "col_a".to_owned(),
                        rule: ColumnRule::Redact {
                            mask_char: '#',
                            keep_last: 2,
                        },
                    },
                    // col_a rule 2: sparse partial match (1 of 4 rows -> sparse path + interleave),
                    // overrides rule 1 on row 0 because it appears later in rule order.
                    RowRule::ConditionalColumn {
                        when: RowPredicate::parse("tier = 'VIP'").expect("pred"),
                        column: "col_a".to_owned(),
                        rule: ColumnRule::Null,
                    },
                    // col_b rule 3: full match (4 of 4 rows -> skips base rule)
                    RowRule::ConditionalColumn {
                        when: RowPredicate::parse("id >= 1").expect("pred"),
                        column: "col_b".to_owned(),
                        rule: ColumnRule::Redact {
                            mask_char: '*',
                            keep_last: 1,
                        },
                    },
                    // col_b rule 4: sparse partial match after full match (1 of 4 rows)
                    RowRule::ConditionalColumn {
                        when: RowPredicate::parse("tier = 'VIP'").expect("pred"),
                        column: "col_b".to_owned(),
                        rule: ColumnRule::Null,
                    },
                    // col_b rule 5: zero-match
                    RowRule::ConditionalColumn {
                        when: RowPredicate::parse("tier = 'ABSENT'").expect("pred"),
                        column: "col_b".to_owned(),
                        rule: ColumnRule::Null,
                    },
                ],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            }],
            virtual_foreign_keys: Vec::new(),
        };

        let classifications = BTreeMap::from([
            ("id".to_owned(), ClassificationLabel::Public),
            ("tier".to_owned(), ClassificationLabel::Public),
            ("col_a".to_owned(), ClassificationLabel::Public),
            ("col_b".to_owned(), ClassificationLabel::Public),
        ]);

        let plan = PolicyCompiler::compile(&policy, &meta, &classifications).expect("compile");
        let xform = DeidTransform::from_plan(plan, &keys).await.expect("xform");

        let schema = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, false),
            Field::new("tier", DataType::Utf8, false),
            Field::new("col_a", DataType::Utf8, true),
            Field::new("col_b", DataType::Utf8, true),
        ]));
        let batch = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(Int64Array::from(vec![1, 2, 3, 4])),
                Arc::new(StringArray::from(vec!["VIP", "MID", "MID", "LOW"])),
                Arc::new(StringArray::from(vec!["AAAA1", "BBBB2", "CCCC3", "DDDD4"])),
                Arc::new(StringArray::from(vec!["WXYZ1", "WXYZ2", "WXYZ3", "WXYZ4"])),
            ],
        )
        .expect("batch");

        let (out, stats) = xform.apply_inner_with_stats(&batch).expect("apply");

        assert_eq!(stats.conditional_skipped_zero_match, 2);
        assert_eq!(stats.conditional_skipped_base_full_match, 1);
        // col_a (4 rows): base wins 1 row, rule 1 wins 2 rows, rule 2 wins 1 row -> 1 interleave.
        // col_b (4 rows): base skipped, full rule 3 wins 3 rows, rule 4 wins 1 row -> 1 interleave.
        assert_eq!(stats.conditional_base_rows_transformed, 1);
        assert_eq!(stats.conditional_override_rows_transformed, 7);
        assert_eq!(stats.conditional_interleave_calls, 2);

        let out_a = out
            .column(2)
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("col_a");
        assert!(out_a.is_null(0));
        assert_eq!(out_a.value(1), "###B2");
        assert_eq!(out_a.value(2), "###C3");
        assert_eq!(out_a.value(3), "DDDD4");

        let out_b = out
            .column(3)
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("col_b");
        assert!(out_b.is_null(0));
        assert_eq!(out_b.value(1), "****2");
        assert_eq!(out_b.value(2), "****3");
        assert_eq!(out_b.value(3), "****4");
    }

    #[tokio::test]
    async fn duplicate_schema_field_names_preserve_first_match_semantics() {
        let keys = test_keys().await;
        let table_id = TableId::new("dbo", "dup_fields");
        let meta = TableMeta {
            id: table_id.clone(),
            columns: vec![
                col_meta(0, "id", LogicalType::Int64, false),
                col_meta(1, "note", LogicalType::Utf8, false),
            ],
            primary_key: vec!["id".to_owned()],
            foreign_keys: vec![],
            estimated_rows: None,
            estimated_bytes: None,
        };
        let policy = PolicySpec {
            subsetting: None,
            id: "pol-dup-fields".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![TablePolicy {
                mode: TableMode::DeIdentify,
                table: table_id,
                columns: vec![
                    ColumnPolicy::new("id", ColumnRule::Keep),
                    ColumnPolicy::new("note", ColumnRule::Keep),
                ],
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            }],
            virtual_foreign_keys: Vec::new(),
        };
        let classifications = BTreeMap::from([
            ("id".to_owned(), ClassificationLabel::Public),
            ("note".to_owned(), ClassificationLabel::Public),
        ]);

        let plan = PolicyCompiler::compile(&policy, &meta, &classifications).expect("compile");
        let xform = DeidTransform::from_plan(plan, &keys).await.expect("xform");

        let schema = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, false),
            Field::new("note", DataType::Utf8, false),
            Field::new("note", DataType::Utf8, false),
        ]));
        assert_eq!(schema.index_of("note").expect("first match"), 1);

        let batch = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(Int64Array::from(vec![10, 20])),
                Arc::new(StringArray::from(vec!["first_0", "first_1"])),
                Arc::new(StringArray::from(vec!["second_0", "second_1"])),
            ],
        )
        .expect("batch");

        let out = xform.apply(batch).expect("apply");
        let out_note = out
            .column(1)
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("note");
        assert_eq!(out_note.value(0), "first_0");
        assert_eq!(out_note.value(1), "first_1");
    }

    #[tokio::test]
    async fn missing_projected_column_errors_in_output_schema_empty_and_truncate_batches() {
        let keys = test_keys().await;
        let table_id = TableId::new("dbo", "missing_col");
        let meta = TableMeta {
            id: table_id.clone(),
            columns: vec![
                col_meta(0, "id", LogicalType::Int64, false),
                col_meta(1, "required_col", LogicalType::Utf8, false),
            ],
            primary_key: vec!["id".to_owned()],
            foreign_keys: vec![],
            estimated_rows: None,
            estimated_bytes: None,
        };
        let classifications = BTreeMap::from([
            ("id".to_owned(), ClassificationLabel::Public),
            ("required_col".to_owned(), ClassificationLabel::Public),
        ]);

        let make_policy = |mode: TableMode| PolicySpec {
            subsetting: None,
            id: "pol-missing-col".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![TablePolicy {
                mode,
                table: table_id.clone(),
                columns: vec![
                    ColumnPolicy::new("id", ColumnRule::Keep),
                    ColumnPolicy::new("required_col", ColumnRule::Keep),
                ],
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            }],
            virtual_foreign_keys: Vec::new(),
        };

        let deid_plan =
            PolicyCompiler::compile(&make_policy(TableMode::DeIdentify), &meta, &classifications)
                .expect("compile deid");
        let deid_xform = DeidTransform::from_plan(deid_plan, &keys)
            .await
            .expect("deid xform");

        let trunc_plan =
            PolicyCompiler::compile(&make_policy(TableMode::Truncate), &meta, &classifications)
                .expect("compile trunc");
        let trunc_xform = DeidTransform::from_plan(trunc_plan, &keys)
            .await
            .expect("trunc xform");

        let bad_schema = Arc::new(Schema::new(vec![Field::new("id", DataType::Int64, false)]));

        // 1. Transform::output_schema rejects missing projected column.
        let schema_err = deid_xform
            .output_schema(&bad_schema)
            .expect_err("output_schema should fail");
        assert!(schema_err.to_string().contains("required_col"));

        // 2. Non-empty batch missing projected column returns DeidError::MissingColumn.
        let non_empty_bad = RecordBatch::try_new(
            Arc::clone(&bad_schema),
            vec![Arc::new(Int64Array::from(vec![1]))],
        )
        .expect("non-empty bad batch");
        assert!(matches!(
            deid_xform.apply_inner(&non_empty_bad),
            Err(DeidError::MissingColumn { ref column }) if column == "required_col"
        ));

        // 3. Empty batch still validates schema before early return.
        let empty_bad = RecordBatch::new_empty(Arc::clone(&bad_schema));
        assert!(matches!(
            deid_xform.apply_inner(&empty_bad),
            Err(DeidError::MissingColumn { ref column }) if column == "required_col"
        ));

        // 4. TableMode::Truncate still validates schema before early return.
        assert!(matches!(
            trunc_xform.apply_inner(&non_empty_bad),
            Err(DeidError::MissingColumn { ref column }) if column == "required_col"
        ));
    }

    #[tokio::test]
    async fn preserve_destination_mode_returns_empty_batch() {
        use std::collections::BTreeSet;
        use unbak_core::{Projection, Selection};

        let keys = test_keys().await;
        let table = TableId::new("dbo", "billing_archive");
        let plan = CompiledTablePlan {
            policy_id: "pol-preserve".to_owned(),
            policy_version: 1,
            environment: EnvironmentTag::LowerEnv,
            table: table.clone(),
            mode: TableMode::PreserveDestination,
            primary_key: vec![],
            incremental: None,
            watermark_column_type: None,
            selection: Selection {
                table,
                projection: Projection::new(vec!["invoice_id".to_owned()]).expect("projection"),
                row_predicate: None,
            },
            output_columns: vec![CompiledColumnPlan {
                name: "invoice_id".to_owned(),
                output_name: "invoice_id".to_owned(),
                source_type: LogicalType::Utf8,
                output_type: LogicalType::Utf8,
                nullable: false,
                classification: ClassificationLabel::Public,
                rule: ColumnRule::Keep,
                entity_type: None,
                entity_key_column: None,
                consistency_key_column: None,
                link_group: None,
            }],
            hidden_columns: vec![],
            exclude_predicates: vec![],
            conditional_rules: vec![],
            entity_binding: None,
            required_key_refs: BTreeSet::new(),
            evaluation_order: vec![0],
            where_filter: None,
        };

        let transform = DeidTransform::from_plan(plan, &keys)
            .await
            .expect("from_plan");
        let schema = Arc::new(Schema::new(vec![Field::new(
            "invoice_id",
            DataType::Utf8,
            false,
        )]));
        let input = RecordBatch::try_new(
            schema,
            vec![Arc::new(StringArray::from(vec!["inv-1", "inv-2"]))],
        )
        .expect("input batch");

        let out = transform.apply_inner(&input).expect("apply_inner");
        assert_eq!(out.num_rows(), 0);
        assert_eq!(out.num_columns(), 1);
        assert_eq!(out.schema().field(0).name(), "invoice_id");
    }

    async fn build_exclusion_transform(predicates: Vec<&str>) -> DeidTransform {
        let keys = test_keys().await;
        let table_id = TableId::new("dbo", "exclusion_fast_path");
        let meta = TableMeta {
            id: table_id.clone(),
            columns: vec![
                col_meta(0, "id", LogicalType::Int64, false),
                col_meta(1, "status", LogicalType::Utf8, true),
                col_meta(2, "region", LogicalType::Utf8, true),
            ],
            primary_key: vec!["id".to_owned()],
            foreign_keys: vec![],
            estimated_rows: None,
            estimated_bytes: None,
        };
        let policy = PolicySpec {
            subsetting: None,
            id: "pol-exclusion-fast-path".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![TablePolicy {
                mode: TableMode::DeIdentify,
                table: table_id,
                columns: vec![
                    ColumnPolicy::new("id", ColumnRule::Keep),
                    ColumnPolicy::new("status", ColumnRule::Keep),
                    ColumnPolicy::new("region", ColumnRule::Keep),
                ],
                row_rules: predicates
                    .into_iter()
                    .map(|p| RowRule::ExcludeWhen(RowPredicate::parse(p).expect("parse pred")))
                    .collect(),
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            }],
            virtual_foreign_keys: Vec::new(),
        };
        let classifications = BTreeMap::from([
            ("id".to_owned(), ClassificationLabel::Public),
            ("status".to_owned(), ClassificationLabel::Public),
            ("region".to_owned(), ClassificationLabel::Public),
        ]);
        let plan = PolicyCompiler::compile(&policy, &meta, &classifications).expect("compile");
        DeidTransform::from_plan(plan, &keys).await.expect("xform")
    }

    fn exclusion_test_batch() -> RecordBatch {
        let schema = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, false),
            Field::new("status", DataType::Utf8, true),
            Field::new("region", DataType::Utf8, true),
        ]));
        RecordBatch::try_new(
            schema,
            vec![
                Arc::new(Int64Array::from(vec![1, 2, 3, 4])),
                Arc::new(StringArray::from(vec![
                    Some("active"),
                    Some("deleted"),
                    None,
                    Some("active"),
                ])),
                Arc::new(StringArray::from(vec![
                    Some("us"),
                    Some("eu"),
                    Some("us"),
                    Some("eu"),
                ])),
            ],
        )
        .expect("batch")
    }

    #[tokio::test]
    async fn exclusion_fast_path_skips_filter_on_zero_match_and_all_excluded() {
        let batch = exclusion_test_batch();

        // Zero-match single predicate skips mask allocation and filter_record_batch.
        let xform_zero = build_exclusion_transform(vec!["status = 'archived'"]).await;
        let (out_zero, stats_zero) = xform_zero.apply_inner_with_stats(&batch).expect("zero");
        assert_eq!(out_zero.num_rows(), 4);
        assert_eq!(stats_zero.exclusion_skipped_zero_match, 1);
        assert_eq!(stats_zero.exclusion_skipped_all_excluded, 0);
        assert_eq!(stats_zero.exclusion_filtered_batches, 0);

        // All-excluded single predicate skips filter_record_batch and returns empty output batch.
        let xform_all = build_exclusion_transform(vec!["id >= 1"]).await;
        let (out_all, stats_all) = xform_all.apply_inner_with_stats(&batch).expect("all");
        assert_eq!(out_all.num_rows(), 0);
        assert_eq!(out_all.schema().fields().len(), 3);
        assert_eq!(stats_all.exclusion_skipped_zero_match, 0);
        assert_eq!(stats_all.exclusion_skipped_all_excluded, 1);
        assert_eq!(stats_all.exclusion_filtered_batches, 0);

        // Empty input batch returns early without filtering.
        let empty = RecordBatch::new_empty(batch.schema());
        let (out_empty, stats_empty) = xform_all.apply_inner_with_stats(&empty).expect("empty");
        assert_eq!(out_empty.num_rows(), 0);
        assert_eq!(stats_empty.exclusion_skipped_zero_match, 0);
        assert_eq!(stats_empty.exclusion_skipped_all_excluded, 0);
        assert_eq!(stats_empty.exclusion_filtered_batches, 0);
    }

    #[tokio::test]
    async fn exclusion_partial_match_and_multi_predicate_behavior() {
        let batch = exclusion_test_batch();

        // Partial match: row 1 (`status = 'deleted'`) is excluded; row 2 (`status IS NULL`) is kept.
        let xform_partial = build_exclusion_transform(vec!["status = 'deleted'"]).await;
        let (out_partial, stats_partial) = xform_partial
            .apply_inner_with_stats(&batch)
            .expect("partial");
        assert_eq!(stats_partial.exclusion_skipped_zero_match, 0);
        assert_eq!(stats_partial.exclusion_skipped_all_excluded, 0);
        assert_eq!(stats_partial.exclusion_filtered_batches, 1);
        let ids = out_partial
            .column(0)
            .as_any()
            .downcast_ref::<Int64Array>()
            .expect("id col");
        assert_eq!(ids.values(), &[1, 3, 4]);

        // Multi-predicate partial + partial covering every row skips filter_record_batch.
        let xform_multi_all =
            build_exclusion_transform(vec!["region = 'us'", "region = 'eu'"]).await;
        let (out_multi_all, stats_multi_all) = xform_multi_all
            .apply_inner_with_stats(&batch)
            .expect("multi all");
        assert_eq!(out_multi_all.num_rows(), 0);
        assert_eq!(stats_multi_all.exclusion_skipped_zero_match, 0);
        assert_eq!(stats_multi_all.exclusion_skipped_all_excluded, 1);
        assert_eq!(stats_multi_all.exclusion_filtered_batches, 0);

        // Multi-predicate zero-match + partial-match filters only matching rows.
        let xform_zero_then_partial =
            build_exclusion_transform(vec!["status = 'never'", "region = 'eu'"]).await;
        let (out_zp, stats_zp) = xform_zero_then_partial
            .apply_inner_with_stats(&batch)
            .expect("zero then partial");
        assert_eq!(stats_zp.exclusion_skipped_zero_match, 0);
        assert_eq!(stats_zp.exclusion_skipped_all_excluded, 0);
        assert_eq!(stats_zp.exclusion_filtered_batches, 1);
        let zp_ids = out_zp
            .column(0)
            .as_any()
            .downcast_ref::<Int64Array>()
            .expect("id col");
        assert_eq!(zp_ids.values(), &[1, 3]);

        // Multi-predicate error preservation: even when predicate 1 excludes all rows,
        // predicate 2's type mismatch error still surfaces identically.
        let xform_err = build_exclusion_transform(vec!["id >= 1", "id = 'not_an_int'"]).await;
        let err = xform_err
            .apply_inner_with_stats(&batch)
            .expect_err("second predicate type error must still surface");
        assert!(
            matches!(err, DeidError::Policy(_)),
            "expected Policy predicate evaluation error, got {err:?}"
        );
    }

    #[expect(
        clippy::too_many_lines,
        reason = "end-to-end batch predicate binding regression test"
    )]
    #[tokio::test]
    async fn deid_transform_binds_predicates_once_per_schema_across_batches() {
        let col = |name: &str, ordinal: u32, logical_type: LogicalType, pk: bool| ColumnMeta {
            name: name.to_owned(),
            ordinal,
            native_type: unbak_types::NativeType::new(if pk { "bigint" } else { "varchar" }),
            logical_type,
            nullable: !pk,
            is_primary_key: pk,
        };
        let meta = TableMeta {
            id: TableId::new("dbo", "bind_once_test"),
            columns: vec![
                col("id", 0, LogicalType::Int64, true),
                col("status", 1, LogicalType::Utf8, false),
                col("region", 2, LogicalType::Utf8, false),
            ],
            primary_key: vec!["id".to_owned()],
            foreign_keys: vec![],
            estimated_rows: None,
            estimated_bytes: None,
        };
        let policy = PolicySpec {
            subsetting: None,
            id: "pol-bind-once".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![TablePolicy {
                mode: TableMode::DeIdentify,
                table: meta.id.clone(),
                columns: ["id", "status", "region"]
                    .into_iter()
                    .map(|c| ColumnPolicy::new(c, ColumnRule::Keep))
                    .collect(),
                row_rules: vec![
                    RowRule::ExcludeWhen(
                        RowPredicate::parse("status = 'deleted'").expect("excl pred"),
                    ),
                    RowRule::ConditionalColumn {
                        when: RowPredicate::parse("region = 'eu'").expect("cond pred"),
                        column: "region".to_owned(),
                        rule: ColumnRule::Redact {
                            mask_char: '*',
                            keep_last: 1,
                        },
                    },
                ],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            }],
            virtual_foreign_keys: Vec::new(),
        };
        let classifications = ["id", "status", "region"]
            .into_iter()
            .map(|c| (c.to_owned(), ClassificationLabel::Public))
            .collect();
        let plan = PolicyCompiler::compile(&policy, &meta, &classifications).expect("compile");
        let keys = test_keys().await;
        let xform = DeidTransform::from_plan(plan, &keys).await.expect("xform");

        let batch1 = exclusion_test_batch();
        let (out1, stats1) = xform.apply_inner_with_stats(&batch1).expect("batch 1");
        assert_eq!(out1.num_rows(), 3);
        assert_eq!(stats1.schema_binds, 1);
        assert_eq!(stats1.exclude_predicate_binds, 1);
        assert_eq!(stats1.conditional_predicate_binds, 1);

        // Steady-state batch sharing the same SchemaRef must perform zero re-binds.
        let batch2 = RecordBatch::try_new(
            batch1.schema(),
            vec![
                Arc::new(Int64Array::from(vec![10, 20])),
                Arc::new(StringArray::from(vec![Some("active"), Some("active")])),
                Arc::new(StringArray::from(vec![Some("us"), Some("eu")])),
            ],
        )
        .expect("batch 2");
        let (out2, stats2) = xform.apply_inner_with_stats(&batch2).expect("batch 2");
        assert_eq!(out2.num_rows(), 2);
        assert_eq!(stats2.schema_binds, 0);
        assert_eq!(stats2.exclude_predicate_binds, 0);
        assert_eq!(stats2.conditional_predicate_binds, 0);

        // Reordered schema triggers a fresh bind once, then stays cached.
        let reordered_schema = Arc::new(Schema::new(vec![
            Field::new("region", DataType::Utf8, true),
            Field::new("id", DataType::Int64, false),
            Field::new("status", DataType::Utf8, true),
        ]));
        let batch3 = RecordBatch::try_new(
            Arc::clone(&reordered_schema),
            vec![
                Arc::new(StringArray::from(vec![Some("eu")])),
                Arc::new(Int64Array::from(vec![30])),
                Arc::new(StringArray::from(vec![Some("active")])),
            ],
        )
        .expect("batch 3");
        let (out3, stats3) = xform.apply_inner_with_stats(&batch3).expect("batch 3");
        assert_eq!(out3.num_rows(), 1);
        assert_eq!(stats3.schema_binds, 1);
        assert_eq!(stats3.exclude_predicate_binds, 1);
        assert_eq!(stats3.conditional_predicate_binds, 1);

        let (_out4, stats4) = xform.apply_inner_with_stats(&batch3).expect("batch 4");
        assert_eq!(stats4.schema_binds, 0);
        assert_eq!(stats4.exclude_predicate_binds, 0);
        assert_eq!(stats4.conditional_predicate_binds, 0);
    }

    #[tokio::test]
    async fn output_schema_warms_schema_cache_and_rejects_invalid_schema_without_caching() {
        let batch = exclusion_test_batch();
        let xform = build_exclusion_transform(vec!["status = 'deleted'"]).await;

        let invalid_schema = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, false),
            Field::new("status", DataType::Utf8, true),
        ]));
        assert!(
            xform.output_schema(&invalid_schema).is_err(),
            "missing projected column must fail validation"
        );

        // Warming via Transform::output_schema populates bound_schema for subsequent batches.
        let out_schema = xform
            .output_schema(batch.schema_ref())
            .expect("valid schema");
        assert_eq!(out_schema.fields().len(), 3);

        let (out1, stats1) = xform.apply_inner_with_stats(&batch).expect("batch 1");
        assert_eq!(out1.num_rows(), 3);
        assert_eq!(stats1.schema_binds, 0);

        // A later invalid schema must fail and leave the valid cached entry intact.
        assert!(xform.output_schema(&invalid_schema).is_err());
        let (_out2, stats2) = xform.apply_inner_with_stats(&batch).expect("batch 2");
        assert_eq!(stats2.schema_binds, 0);
    }

    fn sequential_oracle_column(
        xform: &DeidTransform,
        batch: &RecordBatch,
        output_col_idx: usize,
        input_col_idx: usize,
    ) -> ArrayRef {
        let col_plan = &xform.plan.output_columns[output_col_idx];
        let src_arr = batch.column(input_col_idx);
        let mut ctx = BatchDeidContext::new(batch, xform.plan.output_columns.len());
        let mut current = xform
            .apply_column_slot(output_col_idx, col_plan, None, src_arr, None, &mut ctx)
            .expect("oracle base");
        for &cond_idx in &xform.conditional_rules_by_column[output_col_idx] {
            let cond = &xform.plan.conditional_rules[cond_idx];
            let mask = cond
                .when
                .bind(batch.schema_ref().as_ref())
                .expect("bind")
                .evaluate_mask(batch)
                .expect("mask");
            let override_arr = xform
                .apply_column_slot(
                    output_col_idx,
                    col_plan,
                    Some((cond_idx, cond)),
                    src_arr,
                    None,
                    &mut ctx,
                )
                .expect("oracle override");
            current = zip(&mask, &override_arr, &current).expect("oracle zip");
        }
        current
    }

    fn make_multi_override_meta(table_name: &str) -> TableMeta {
        TableMeta {
            id: TableId::new("dbo", table_name),
            columns: vec![
                col_meta(0, "patient_id", LogicalType::Utf8, false),
                col_meta(1, "bucket", LogicalType::Int64, true),
                col_meta(2, "val", LogicalType::Utf8, true),
                col_meta(3, "visit_date", LogicalType::Date32, true),
            ],
            primary_key: vec!["patient_id".to_owned()],
            foreign_keys: vec![],
            estimated_rows: None,
            estimated_bytes: None,
        }
    }

    async fn compile_multi_override_transform(
        meta: &TableMeta,
        columns: Vec<ColumnPolicy>,
        row_rules: Vec<RowRule>,
        keys: &EnvelopeKeyProvider,
    ) -> DeidTransform {
        let policy = PolicySpec {
            subsetting: None,
            id: format!("pol-{}", meta.id.name),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![TablePolicy {
                mode: TableMode::DeIdentify,
                table: meta.id.clone(),
                columns,
                row_rules,
                entity_binding: Some(EntityBinding {
                    table: meta.id.clone(),
                    primary_entity: EntityType::Patient,
                    key_column: "patient_id".to_owned(),
                    link_entity: None,
                }),
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            }],
            virtual_foreign_keys: Vec::new(),
        };
        let classifications = BTreeMap::from([
            ("patient_id".to_owned(), ClassificationLabel::PhiDirect),
            ("bucket".to_owned(), ClassificationLabel::Public),
            ("val".to_owned(), ClassificationLabel::PhiDirect),
            ("visit_date".to_owned(), ClassificationLabel::PhiQuasi),
        ]);
        let plan = PolicyCompiler::compile(&policy, meta, &classifications).expect("compile");
        DeidTransform::from_plan(plan, keys).await.expect("xform")
    }

    fn make_multi_override_batch(rows: usize) -> RecordBatch {
        let schema = Arc::new(Schema::new(vec![
            Field::new("patient_id", DataType::Utf8, false),
            Field::new("bucket", DataType::Int64, true),
            Field::new("val", DataType::Utf8, true),
            Field::new("visit_date", DataType::Date32, true),
        ]));
        let ids: Vec<String> = (0..rows).map(|i| format!("PAT-{i:04}")).collect();
        // Mix of buckets 0..5 plus NULL predicates every 6th row.
        let buckets: Vec<Option<i64>> = (0..rows)
            .map(|i| {
                if i.is_multiple_of(6) {
                    None
                } else {
                    Some(i64::try_from(i % 6).expect("i64"))
                }
            })
            .collect();
        let vals: Vec<Option<String>> = (0..rows)
            .map(|i| {
                if i.is_multiple_of(7) {
                    None
                } else {
                    Some(format!("VAL-{i:04}-XYZ"))
                }
            })
            .collect();
        let dates: Vec<Option<i32>> = (0..rows)
            .map(|i| {
                if i.is_multiple_of(9) {
                    None
                } else {
                    Some(19_000 + i32::try_from(i).expect("i32"))
                }
            })
            .collect();
        RecordBatch::try_new(
            schema,
            vec![
                Arc::new(StringArray::from(ids)),
                Arc::new(Int64Array::from(buckets)),
                Arc::new(StringArray::from(vals)),
                Arc::new(Date32Array::from(dates)),
            ],
        )
        .expect("batch")
    }

    #[tokio::test]
    async fn single_winner_parity_disjoint_overlapping_and_nullable_predicates() {
        let keys = test_keys().await;
        let meta = make_multi_override_meta("parity_disjoint_overlap");
        let n = 48_usize;
        let batch = make_multi_override_batch(n);
        let redact = |mask_char: char, keep_last: usize| ColumnRule::Redact {
            mask_char,
            keep_last,
        };
        let row_rules = vec![
            // Disjoint sparse rules on `val` (bucket = 1, bucket = 2)
            RowRule::ConditionalColumn {
                when: RowPredicate::parse("bucket = 1").expect("p1"),
                column: "val".to_owned(),
                rule: redact('#', 2),
            },
            RowRule::ConditionalColumn {
                when: RowPredicate::parse("bucket = 2").expect("p2"),
                column: "val".to_owned(),
                rule: redact('@', 3),
            },
            // Overlapping dense rules on `val` (bucket >= 2, bucket >= 4) overriding earlier rules
            RowRule::ConditionalColumn {
                when: RowPredicate::parse("bucket >= 2").expect("p3"),
                column: "val".to_owned(),
                rule: redact('X', 4),
            },
            RowRule::ConditionalColumn {
                when: RowPredicate::parse("bucket >= 4").expect("p4"),
                column: "val".to_owned(),
                rule: ColumnRule::Null,
            },
            // Zero-match rule on `val`
            RowRule::ConditionalColumn {
                when: RowPredicate::parse("bucket = 99").expect("p5"),
                column: "val".to_owned(),
                rule: redact('!', 1),
            },
        ];
        let cols = vec![
            ColumnPolicy::new("patient_id", ColumnRule::Drop),
            ColumnPolicy::new("bucket", ColumnRule::Keep),
            ColumnPolicy::new("val", redact('*', 4)),
            ColumnPolicy::new("visit_date", ColumnRule::Keep),
        ];
        let xform = compile_multi_override_transform(&meta, cols, row_rules, &keys).await;

        let (out, stats) = xform.apply_inner_with_stats(&batch).expect("apply");
        let expected_val = sequential_oracle_column(&xform, &batch, 1, 2);
        assert_eq!(out.column(1).as_ref(), expected_val.as_ref());
        assert_eq!(out.column(1).nulls(), expected_val.nulls());

        assert_eq!(stats.conditional_skipped_zero_match, 1);
        assert_eq!(stats.conditional_skipped_base_full_match, 0);
        assert_eq!(
            stats.conditional_base_rows_transformed + stats.conditional_override_rows_transformed,
            n
        );
        assert_eq!(stats.conditional_interleave_calls, 1);
    }

    #[tokio::test]
    async fn single_winner_union_full_coverage_skips_base_rule() {
        let keys = test_keys().await;
        let meta = make_multi_override_meta("union_full_coverage");
        let n = 36_usize;
        let schema = Arc::new(Schema::new(vec![
            Field::new("patient_id", DataType::Utf8, false),
            Field::new("bucket", DataType::Int64, false),
            Field::new("val", DataType::Utf8, true),
            Field::new("visit_date", DataType::Date32, true),
        ]));
        let ids: Vec<String> = (0..n).map(|i| format!("PAT-{i:04}")).collect();
        let buckets: Vec<i64> = (0..n).map(|i| i64::try_from(i % 3).expect("i64")).collect();
        let vals: Vec<String> = (0..n).map(|i| format!("SECRET-{i:04}")).collect();
        let dates: Vec<i32> = (0..n)
            .map(|i| 19_000 + i32::try_from(i).expect("i32"))
            .collect();
        let batch = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(StringArray::from(ids)),
                Arc::new(Int64Array::from(buckets)),
                Arc::new(StringArray::from(vals)),
                Arc::new(Date32Array::from(dates)),
            ],
        )
        .expect("batch");

        // Three partial rules whose union covers 100% of rows; no single rule matches all `n` rows.
        let row_rules = vec![
            RowRule::ConditionalColumn {
                when: RowPredicate::parse("bucket = 0").expect("p0"),
                column: "val".to_owned(),
                rule: ColumnRule::Redact {
                    mask_char: '#',
                    keep_last: 2,
                },
            },
            RowRule::ConditionalColumn {
                when: RowPredicate::parse("bucket = 1").expect("p1"),
                column: "val".to_owned(),
                rule: ColumnRule::Redact {
                    mask_char: '@',
                    keep_last: 3,
                },
            },
            RowRule::ConditionalColumn {
                when: RowPredicate::parse("bucket = 2").expect("p2"),
                column: "val".to_owned(),
                rule: ColumnRule::Null,
            },
        ];
        let cols = vec![
            ColumnPolicy::new("patient_id", ColumnRule::Drop),
            ColumnPolicy::new("bucket", ColumnRule::Keep),
            ColumnPolicy::new(
                "val",
                ColumnRule::Redact {
                    mask_char: '*',
                    keep_last: 4,
                },
            ),
            ColumnPolicy::new("visit_date", ColumnRule::Keep),
        ];
        let xform = compile_multi_override_transform(&meta, cols, row_rules, &keys).await;

        let (out, stats) = xform.apply_inner_with_stats(&batch).expect("apply");
        let expected_val = sequential_oracle_column(&xform, &batch, 1, 2);
        assert_eq!(out.column(1).as_ref(), expected_val.as_ref());
        assert_eq!(out.column(1).nulls(), expected_val.nulls());

        assert_eq!(stats.conditional_skipped_base_full_match, 1);
        assert_eq!(stats.conditional_base_rows_transformed, 0);
        assert_eq!(stats.conditional_override_rows_transformed, n);
        assert_eq!(stats.conditional_interleave_calls, 1);
    }

    #[tokio::test]
    async fn single_winner_parity_entity_keyed_fake_and_date_shift() {
        let keys = test_keys().await;
        let meta = make_multi_override_meta("entity_keyed_parity");
        let n = 42_usize;
        let batch = make_multi_override_batch(n);

        let row_rules = vec![
            RowRule::ConditionalColumn {
                when: RowPredicate::parse("bucket >= 1").expect("f1"),
                column: "val".to_owned(),
                rule: ColumnRule::Fake {
                    key_ref: "k-fake".to_owned(),
                    kind: FakeKind::LastName,
                    link_group: Some("grp".to_owned()),
                    consistent_with: None,
                    email_domain: None,
                },
            },
            RowRule::ConditionalColumn {
                when: RowPredicate::parse("bucket >= 3").expect("f2"),
                column: "val".to_owned(),
                rule: ColumnRule::Fake {
                    key_ref: "k-fake".to_owned(),
                    kind: FakeKind::FullName,
                    link_group: Some("grp".to_owned()),
                    consistent_with: None,
                    email_domain: None,
                },
            },
            RowRule::ConditionalColumn {
                when: RowPredicate::parse("bucket >= 2").expect("d1"),
                column: "visit_date".to_owned(),
                rule: ColumnRule::DateShift {
                    key_ref: "k-shift".to_owned(),
                    max_days: 60,
                    entity_type: None,
                    generalize_over_89: false,
                    consistent_with: None,
                },
            },
            RowRule::ConditionalColumn {
                when: RowPredicate::parse("bucket = 5").expect("d2"),
                column: "visit_date".to_owned(),
                rule: ColumnRule::DateShift {
                    key_ref: "k-shift".to_owned(),
                    max_days: 15,
                    entity_type: None,
                    generalize_over_89: true,
                    consistent_with: None,
                },
            },
        ];
        let cols = vec![
            ColumnPolicy::new("patient_id", ColumnRule::Drop),
            ColumnPolicy::new("bucket", ColumnRule::Keep),
            ColumnPolicy::new(
                "val",
                ColumnRule::Fake {
                    key_ref: "k-fake".to_owned(),
                    kind: FakeKind::FirstName,
                    link_group: Some("grp".to_owned()),
                    consistent_with: None,
                    email_domain: None,
                },
            ),
            ColumnPolicy::new(
                "visit_date",
                ColumnRule::DateShift {
                    key_ref: "k-shift".to_owned(),
                    max_days: 120,
                    entity_type: None,
                    generalize_over_89: false,
                    consistent_with: None,
                },
            ),
        ];
        let xform = compile_multi_override_transform(&meta, cols, row_rules, &keys).await;

        let (out, stats) = xform.apply_inner_with_stats(&batch).expect("apply");
        let expected_val = sequential_oracle_column(&xform, &batch, 1, 2);
        let expected_date = sequential_oracle_column(&xform, &batch, 2, 3);
        assert_eq!(out.column(1).as_ref(), expected_val.as_ref());
        assert_eq!(out.column(2).as_ref(), expected_date.as_ref());

        // 2 columns with active overrides, each transforming at most `n` rows with 1 interleave.
        assert_eq!(
            stats.conditional_base_rows_transformed + stats.conditional_override_rows_transformed,
            2 * n
        );
        assert_eq!(stats.conditional_interleave_calls, 2);
    }

    #[tokio::test]
    async fn single_winner_skips_errors_on_shadowed_rows_and_fails_on_unshadowed_rows() {
        use unbak_policy::{ParseErrorFallback, PathMaskRule};

        let keys = test_keys().await;
        let meta = make_multi_override_meta("shadowed_error_semantics");
        let strict_json = ColumnRule::JsonMask {
            path_rules: vec![PathMaskRule {
                path: "$.name".to_owned(),
                rule: Box::new(ColumnRule::Null),
            }],
            on_parse_error: ParseErrorFallback::FailRun,
        };
        let row_rules = vec![
            // Earlier override also fails on invalid JSON for bucket >= 1.
            RowRule::ConditionalColumn {
                when: RowPredicate::parse("bucket >= 1").expect("p1"),
                column: "val".to_owned(),
                rule: strict_json.clone(),
            },
            // Later override shadows bucket = 2 with Null, so invalid JSON on bucket = 2 is skipped.
            RowRule::ConditionalColumn {
                when: RowPredicate::parse("bucket = 2").expect("p2"),
                column: "val".to_owned(),
                rule: ColumnRule::Null,
            },
        ];
        let cols = vec![
            ColumnPolicy::new("patient_id", ColumnRule::Drop),
            ColumnPolicy::new("bucket", ColumnRule::Keep),
            ColumnPolicy::new("val", strict_json),
            ColumnPolicy::new("visit_date", ColumnRule::Keep),
        ];
        let xform = compile_multi_override_transform(&meta, cols, row_rules, &keys).await;

        let schema = Arc::new(Schema::new(vec![
            Field::new("patient_id", DataType::Utf8, false),
            Field::new("bucket", DataType::Int64, false),
            Field::new("val", DataType::Utf8, true),
            Field::new("visit_date", DataType::Date32, true),
        ]));

        // Row 0 has invalid JSON but bucket = 2 (shadowed by Null override) -> succeeds.
        let shadowed_batch = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![
                Arc::new(StringArray::from(vec!["P-0", "P-1"])),
                Arc::new(Int64Array::from(vec![2, 1])),
                Arc::new(StringArray::from(vec!["{not-json", r#"{"name":"Alice"}"#])),
                Arc::new(Date32Array::from(vec![19_000, 19_001])),
            ],
        )
        .expect("shadowed batch");
        let out = xform
            .apply_inner(&shadowed_batch)
            .expect("shadowed invalid row must be skipped");
        let out_val = out
            .column(1)
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("val");
        assert!(out_val.is_null(0));
        assert_eq!(out_val.value(1), r#"{"name":null}"#);

        // Row 1 has invalid JSON and bucket = 1 (NOT shadowed) -> fails with ParseError on `val`.
        let unshadowed_batch = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(StringArray::from(vec!["P-0", "P-1"])),
                Arc::new(Int64Array::from(vec![2, 1])),
                Arc::new(StringArray::from(vec!["{not-json", "{still-not-json"])),
                Arc::new(Date32Array::from(vec![19_000, 19_001])),
            ],
        )
        .expect("unshadowed batch");
        assert!(matches!(
            xform.apply_inner(&unshadowed_batch),
            Err(DeidError::ParseError { ref column, .. }) if column == "val"
        ));
    }

    #[tokio::test]
    async fn custom_categorical_precompiled_once_for_base_and_conditional_and_fails_fast_on_invalid()
     {
        use unbak_policy::CustomCategoryValue;

        let keys = test_keys().await;
        let meta = make_multi_override_meta("custom_cat_precompile");
        let base_values = vec![
            CustomCategoryValue {
                value: "Gold".to_owned(),
                weight: Some(7),
            },
            CustomCategoryValue {
                value: "Silver".to_owned(),
                weight: Some(3),
            },
        ];
        let override_values = vec![
            CustomCategoryValue {
                value: "VIP-A".to_owned(),
                weight: Some(5),
            },
            CustomCategoryValue {
                value: "VIP-B".to_owned(),
                weight: Some(5),
            },
        ];
        let row_rules = vec![RowRule::ConditionalColumn {
            when: RowPredicate::parse("bucket = 1").expect("pred"),
            column: "val".to_owned(),
            rule: ColumnRule::CustomCategorical {
                values: override_values,
                consistent: false,
                key_ref: None,
                consistent_with: None,
            },
        }];
        let cols = vec![
            ColumnPolicy::new("patient_id", ColumnRule::Drop),
            ColumnPolicy::new("bucket", ColumnRule::Keep),
            ColumnPolicy::new(
                "val",
                ColumnRule::CustomCategorical {
                    values: base_values,
                    consistent: false,
                    key_ref: None,
                    consistent_with: None,
                },
            ),
            ColumnPolicy::new("visit_date", ColumnRule::Keep),
        ];
        let xform = compile_multi_override_transform(&meta, cols, row_rules, &keys).await;

        assert!(xform.base_custom_categorical[1].is_some());
        assert!(xform.conditional_custom_categorical[0].is_some());

        let batch = make_multi_override_batch(64);
        for _ in 0..3 {
            let (out, stats) = xform.apply_inner_with_stats(&batch).expect("apply");
            assert_eq!(stats.custom_categorical_runtime_compiles, 0);
            assert_eq!(stats.categorical_rng_seeds, 1);
            let out_val = out
                .column(1)
                .as_any()
                .downcast_ref::<StringArray>()
                .expect("val");
            let buckets = out
                .column(0)
                .as_any()
                .downcast_ref::<Int64Array>()
                .expect("bucket");
            for i in 0..out.num_rows() {
                if !out_val.is_null(i) {
                    if !buckets.is_null(i) && buckets.value(i) == 1 {
                        assert!(matches!(out_val.value(i), "VIP-A" | "VIP-B"));
                    } else {
                        assert!(matches!(out_val.value(i), "Gold" | "Silver"));
                    }
                }
            }
        }

        // Invalid CustomCategorical entries in a CompiledTablePlan must fail fast during from_plan.
        let mut invalid_plan = xform.plan().clone();
        invalid_plan.output_columns[1].rule = ColumnRule::CustomCategorical {
            values: vec![CustomCategoryValue {
                value: "Broken".to_owned(),
                weight: Some(0),
            }],
            consistent: false,
            key_ref: None,
            consistent_with: None,
        };
        let err = DeidTransform::from_plan(invalid_plan, &keys)
            .await
            .expect_err("invalid CustomCategorical must fail fast in from_plan");
        assert!(matches!(err, DeidError::Policy(_)));
    }

    #[tokio::test]
    #[expect(clippy::too_many_lines)]
    async fn unkeyed_categorical_and_custom_categorical_share_single_batch_csprng_seed() {
        use unbak_policy::CustomCategoryValue;

        let keys = test_keys().await;
        let table_id = TableId::new("dbo", "cat_batch_rng_reuse");
        let meta = TableMeta {
            id: table_id.clone(),
            columns: vec![
                col_meta(0, "id", LogicalType::Int64, false),
                col_meta(1, "cat_col", LogicalType::Utf8, true),
                col_meta(2, "custom_col", LogicalType::Utf8, true),
            ],
            primary_key: vec!["id".to_owned()],
            foreign_keys: vec![],
            estimated_rows: None,
            estimated_bytes: None,
        };
        let policy = PolicySpec {
            subsetting: None,
            id: "pol-cat-rng-reuse".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![TablePolicy {
                mode: TableMode::DeIdentify,
                table: table_id,
                columns: vec![
                    ColumnPolicy::new("id", ColumnRule::Keep),
                    ColumnPolicy::new(
                        "cat_col",
                        ColumnRule::Categorical {
                            consistent: false,
                            key_ref: None,
                            consistent_with: None,
                            max_categories: Some(16),
                            partition_by: Vec::new(),
                            max_partitions: None,
                            differential_privacy: false,
                            dp_epsilon: None,
                            dp_min_category_count: None,
                        },
                    ),
                    ColumnPolicy::new(
                        "custom_col",
                        ColumnRule::CustomCategorical {
                            values: vec![
                                CustomCategoryValue {
                                    value: "X".to_owned(),
                                    weight: Some(2),
                                },
                                CustomCategoryValue {
                                    value: "Y".to_owned(),
                                    weight: Some(3),
                                },
                            ],
                            consistent: false,
                            key_ref: None,
                            consistent_with: None,
                        },
                    ),
                ],
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            }],
            virtual_foreign_keys: Vec::new(),
        };
        let classifications = BTreeMap::from([
            ("id".to_owned(), ClassificationLabel::Public),
            ("cat_col".to_owned(), ClassificationLabel::PhiQuasi),
            ("custom_col".to_owned(), ClassificationLabel::PhiQuasi),
        ]);
        let plan = PolicyCompiler::compile(&policy, &meta, &classifications).expect("compile");
        let mut xform = DeidTransform::from_plan(plan, &keys)
            .await
            .expect("from_plan");

        let schema = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, false),
            Field::new("cat_col", DataType::Utf8, true),
            Field::new("custom_col", DataType::Utf8, true),
        ]));
        let batch = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(Int64Array::from((0..128_i64).collect::<Vec<_>>())),
                Arc::new(StringArray::from(
                    (0..128)
                        .map(|i| Some(if i % 2 == 0 { "A" } else { "B" }))
                        .collect::<Vec<_>>(),
                )),
                Arc::new(StringArray::from(
                    (0..128).map(|_| Some("orig")).collect::<Vec<_>>(),
                )),
            ],
        )
        .expect("batch");

        xform.profile_batch(&batch).expect("profile");
        xform
            .finalize_categorical_profiles()
            .expect("finalize categorical profiles");
        let (_out, stats) = xform.apply_inner_with_stats(&batch).expect("apply");
        assert_eq!(stats.custom_categorical_runtime_compiles, 0);
        assert_eq!(
            stats.categorical_rng_seeds, 1,
            "categorical and custom_categorical columns in the same batch must share one OS RNG seed"
        );

        // Single-weight CustomCategorical (total_weight == 1) must skip OS RNG seeding.
        let mut single_weight_plan = xform.plan().clone();
        single_weight_plan.output_columns[1].rule = ColumnRule::Keep;
        single_weight_plan.output_columns[2].rule = ColumnRule::CustomCategorical {
            values: vec![CustomCategoryValue {
                value: "ONLY".to_owned(),
                weight: Some(1),
            }],
            consistent: false,
            key_ref: None,
            consistent_with: None,
        };
        let single_xform = DeidTransform::from_plan(single_weight_plan, &keys)
            .await
            .expect("single weight from_plan");
        let (_out, single_stats) = single_xform
            .apply_inner_with_stats(&batch)
            .expect("apply single weight");
        assert_eq!(single_stats.categorical_rng_seeds, 0);
    }

    #[tokio::test]
    #[expect(clippy::too_many_lines)]
    async fn consistent_with_is_deterministic_across_batches_domain_separated_and_hides_ref_col() {
        use arrow_array::Float64Array;
        use unbak_policy::{CustomCategoryValue, FiniteF64, NoiseMode};

        let keys = test_keys().await;
        keys.wrap_and_store("k-tok", "tokenize", &[0x33_u8; 32])
            .await
            .expect("tok key");
        let table = TableId::new("dbo", "invoices");
        let meta = TableMeta {
            id: table.clone(),
            columns: vec![
                col_meta(0, "account_id", LogicalType::Utf8, true),
                col_meta(1, "billing_amount", LogicalType::Float64, true),
                col_meta(2, "claim_code", LogicalType::Utf8, true),
                col_meta(3, "plan_tier", LogicalType::Utf8, true),
                col_meta(4, "region", LogicalType::Utf8, true),
                col_meta(5, "service_date", LogicalType::Date32, true),
                col_meta(6, "contact_name", LogicalType::Utf8, true),
            ],
            primary_key: vec![],
            foreign_keys: vec![],
            estimated_rows: Some(10),
            estimated_bytes: None,
        };

        let spec = PolicySpec {
            id: "pol-cw-e2e".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![TablePolicy {
                table: table.clone(),
                mode: TableMode::DeIdentify,
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                columns: vec![
                    ColumnPolicy::new(
                        "billing_amount",
                        ColumnRule::Noise {
                            mode: NoiseMode::Multiplicative,
                            scale: FiniteF64::new(0.05).unwrap(),
                            min: Some(FiniteF64::new(0.0).unwrap()),
                            max: Some(FiniteF64::new(50_000.0).unwrap()),
                            consistent: true,
                            key_ref: Some("k-tok".to_owned()),
                            consistent_with: Some("account_id".to_owned()),
                            preserve_nulls: true,
                        },
                    ),
                    ColumnPolicy::new(
                        "claim_code",
                        ColumnRule::CharacterScramble {
                            preserve_case: true,
                            consistent: true,
                            key_ref: Some("k-tok".to_owned()),
                            consistent_with: Some("account_id".to_owned()),
                        },
                    ),
                    ColumnPolicy::new(
                        "plan_tier",
                        ColumnRule::CustomCategorical {
                            values: vec![
                                CustomCategoryValue {
                                    value: "Gold".to_owned(),
                                    weight: Some(50),
                                },
                                CustomCategoryValue {
                                    value: "Silver".to_owned(),
                                    weight: Some(30),
                                },
                                CustomCategoryValue {
                                    value: "Bronze".to_owned(),
                                    weight: Some(20),
                                },
                            ],
                            consistent: true,
                            key_ref: Some("k-tok".to_owned()),
                            consistent_with: Some("account_id".to_owned()),
                        },
                    ),
                    ColumnPolicy::new(
                        "region",
                        ColumnRule::Categorical {
                            consistent: true,
                            key_ref: Some("k-tok".to_owned()),
                            consistent_with: Some("account_id".to_owned()),
                            max_categories: None,
                            partition_by: Vec::new(),
                            max_partitions: None,
                            differential_privacy: false,
                            dp_epsilon: None,
                            dp_min_category_count: None,
                        },
                    ),
                    ColumnPolicy::new(
                        "service_date",
                        ColumnRule::DateShift {
                            key_ref: "k-shift".to_owned(),
                            max_days: 90,
                            entity_type: None,
                            generalize_over_89: false,
                            consistent_with: Some("account_id".to_owned()),
                        },
                    ),
                    ColumnPolicy::new(
                        "contact_name",
                        ColumnRule::Fake {
                            key_ref: "k-fake".to_owned(),
                            kind: FakeKind::FullName,
                            link_group: None,
                            consistent_with: Some("account_id".to_owned()),
                            email_domain: None,
                        },
                    ),
                ],
                row_rules: vec![],
                incremental: None,
                where_filter: None,
            }],
            subsetting: None,
            virtual_foreign_keys: Vec::new(),
        };

        let classifications = BTreeMap::from([
            ("billing_amount".to_owned(), ClassificationLabel::PhiQuasi),
            ("claim_code".to_owned(), ClassificationLabel::PhiDirect),
            ("plan_tier".to_owned(), ClassificationLabel::PhiQuasi),
            ("region".to_owned(), ClassificationLabel::PhiQuasi),
            ("service_date".to_owned(), ClassificationLabel::PhiQuasi),
            ("contact_name".to_owned(), ClassificationLabel::PhiDirect),
        ]);

        let compiled = PolicyCompiler::compile(&spec, &meta, &classifications).expect("compile");
        let mut xform = DeidTransform::from_plan(compiled, &keys)
            .await
            .expect("from_plan");

        let schema = Arc::new(Schema::new(vec![
            Field::new("account_id", DataType::Utf8, true),
            Field::new("billing_amount", DataType::Float64, true),
            Field::new("claim_code", DataType::Utf8, true),
            Field::new("plan_tier", DataType::Utf8, true),
            Field::new("region", DataType::Utf8, true),
            Field::new("service_date", DataType::Date32, true),
            Field::new("contact_name", DataType::Utf8, true),
        ]));

        // Row 0 & Row 2 share account_id = "ACC-1"; Row 1 has NULL target cells;
        // Row 3 has NULL account_id; Row 4 has empty-string "" account_id (must not collide with NULL!).
        let batch1 = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![
                Arc::new(StringArray::from(vec![
                    Some("ACC-1"),
                    Some("ACC-1"),
                    Some("ACC-1"),
                    None,
                    Some(""),
                ])),
                Arc::new(Float64Array::from(vec![
                    Some(1000.0),
                    None,
                    Some(1000.0),
                    Some(500.0),
                    Some(500.0),
                ])),
                Arc::new(StringArray::from(vec![
                    Some("CLM-1234"),
                    None,
                    Some("CLM-9876"),
                    Some("CLM-5555"),
                    Some("CLM-5555"),
                ])),
                Arc::new(StringArray::from(vec![
                    Some("Gold"),
                    None,
                    Some("Bronze"),
                    Some("Silver"),
                    Some("Silver"),
                ])),
                Arc::new(StringArray::from(vec![
                    Some("US-East"),
                    None,
                    Some("US-West"),
                    Some("EU-Central"),
                    Some("EU-Central"),
                ])),
                Arc::new(Date32Array::from(vec![
                    Some(19_000),
                    None,
                    Some(19_000),
                    Some(19_100),
                    Some(19_100),
                ])),
                Arc::new(StringArray::from(vec![
                    Some("Alice"),
                    None,
                    Some("Bob"),
                    Some("Carol"),
                    Some("Carol"),
                ])),
            ],
        )
        .expect("batch1");

        // Second independent batch with the same account_id = "ACC-1" at row 0.
        let batch2 = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(StringArray::from(vec![Some("ACC-1")])),
                Arc::new(Float64Array::from(vec![Some(1000.0)])),
                Arc::new(StringArray::from(vec![Some("CLM-1234")])),
                Arc::new(StringArray::from(vec![Some("Silver")])),
                Arc::new(StringArray::from(vec![Some("EU-Central")])),
                Arc::new(Date32Array::from(vec![Some(19_000)])),
                Arc::new(StringArray::from(vec![Some("Dave")])),
            ],
        )
        .expect("batch2");

        xform.profile_batch(&batch1).expect("profile batch1");
        xform.profile_batch(&batch2).expect("profile batch2");
        xform
            .finalize_categorical_profiles()
            .expect("finalize categorical profiles");

        let out1 = xform.apply(batch1).expect("apply batch1");
        let out2 = xform.apply(batch2).expect("apply batch2");

        // Deny-by-default: hidden `account_id` must NOT appear in output batch.
        assert!(out1.schema().index_of("account_id").is_err());
        assert_eq!(out1.num_columns(), 6);

        let b1_amt = out1
            .column(0)
            .as_any()
            .downcast_ref::<Float64Array>()
            .unwrap();
        let b2_amt = out2
            .column(0)
            .as_any()
            .downcast_ref::<Float64Array>()
            .unwrap();
        let b1_clm = out1
            .column(1)
            .as_any()
            .downcast_ref::<StringArray>()
            .unwrap();
        let b2_clm = out2
            .column(1)
            .as_any()
            .downcast_ref::<StringArray>()
            .unwrap();
        let b1_tier = out1
            .column(2)
            .as_any()
            .downcast_ref::<StringArray>()
            .unwrap();
        let b2_tier = out2
            .column(2)
            .as_any()
            .downcast_ref::<StringArray>()
            .unwrap();
        let b1_reg = out1
            .column(3)
            .as_any()
            .downcast_ref::<StringArray>()
            .unwrap();
        let b2_reg = out2
            .column(3)
            .as_any()
            .downcast_ref::<StringArray>()
            .unwrap();
        let b1_date = out1
            .column(4)
            .as_any()
            .downcast_ref::<Date32Array>()
            .unwrap();
        let b2_date = out2
            .column(4)
            .as_any()
            .downcast_ref::<Date32Array>()
            .unwrap();
        let b1_name = out1
            .column(5)
            .as_any()
            .downcast_ref::<StringArray>()
            .unwrap();
        let b2_name = out2
            .column(5)
            .as_any()
            .downcast_ref::<StringArray>()
            .unwrap();

        // NULL targets preserved as NULL across all 6 generators.
        assert!(b1_amt.is_null(1));
        assert!(b1_clm.is_null(1));
        assert!(b1_tier.is_null(1));
        assert!(b1_reg.is_null(1));
        assert!(b1_date.is_null(1));
        assert!(b1_name.is_null(1));

        // Cross-batch determinism for identical `account_id = "ACC-1"`.
        assert_eq!(b1_amt.value(0), b1_amt.value(2));
        assert_eq!(b1_amt.value(0), b2_amt.value(0));
        assert_eq!(b1_clm.value(0), b2_clm.value(0));
        // Even with different input values in row 0 vs row 2, same account_id produces identical
        // scrambled output for same character shape ("CLM-1234" vs "CLM-9876")!
        assert_eq!(b1_clm.value(0), b1_clm.value(2));
        assert_eq!(b1_tier.value(0), b1_tier.value(2));
        assert_eq!(b1_tier.value(0), b2_tier.value(0));
        assert_eq!(b1_reg.value(0), b1_reg.value(2));
        assert_eq!(b1_reg.value(0), b2_reg.value(0));
        assert_eq!(b1_date.value(0), b1_date.value(2));
        assert_eq!(b1_date.value(0), b2_date.value(0));
        assert_eq!(b1_name.value(0), b1_name.value(2));
        assert_eq!(b1_name.value(0), b2_name.value(0));

        // NULL reference key (row 3) vs empty-string "" reference key (row 4) must NOT collide.
        assert_ne!(b1_amt.value(3), b1_amt.value(4));
        assert_ne!(b1_clm.value(3), b1_clm.value(4));
        assert_ne!(b1_date.value(3), b1_date.value(4));
        assert_ne!(b1_name.value(3), b1_name.value(4));

        // Domain separation: self-consistent scramble/noise on identical input ("ACC-1" / 1000.0)
        // must differ from cross-column consistent_with output.
        let self_spec = PolicySpec {
            id: "pol-self".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![TablePolicy {
                table,
                mode: TableMode::DeIdentify,
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                columns: vec![
                    ColumnPolicy::new(
                        "billing_amount",
                        ColumnRule::Noise {
                            mode: NoiseMode::Multiplicative,
                            scale: FiniteF64::new(0.05).unwrap(),
                            min: Some(FiniteF64::new(0.0).unwrap()),
                            max: Some(FiniteF64::new(50_000.0).unwrap()),
                            consistent: true,
                            key_ref: Some("k-tok".to_owned()),
                            consistent_with: None,
                            preserve_nulls: true,
                        },
                    ),
                    ColumnPolicy::new(
                        "claim_code",
                        ColumnRule::CharacterScramble {
                            preserve_case: true,
                            consistent: true,
                            key_ref: Some("k-tok".to_owned()),
                            consistent_with: None,
                        },
                    ),
                ],
                row_rules: vec![],
                incremental: None,
                where_filter: None,
            }],
            subsetting: None,
            virtual_foreign_keys: Vec::new(),
        };
        let self_compiled =
            PolicyCompiler::compile(&self_spec, &meta, &classifications).expect("self compile");
        let self_xform = DeidTransform::from_plan(self_compiled, &keys)
            .await
            .expect("self from_plan");
        let self_schema = Arc::new(Schema::new(vec![
            Field::new("billing_amount", DataType::Float64, true),
            Field::new("claim_code", DataType::Utf8, true),
        ]));
        let self_batch = RecordBatch::try_new(
            self_schema,
            vec![
                Arc::new(Float64Array::from(vec![Some(1000.0)])),
                Arc::new(StringArray::from(vec![Some("ACC-1")])),
            ],
        )
        .expect("self batch");
        let self_out = self_xform.apply(self_batch).expect("self apply");
        let self_amt = self_out
            .column(0)
            .as_any()
            .downcast_ref::<Float64Array>()
            .unwrap();
        let self_clm = self_out
            .column(1)
            .as_any()
            .downcast_ref::<StringArray>()
            .unwrap();
        assert_ne!(self_amt.value(0), b1_amt.value(0));
        assert_ne!(self_clm.value(0), b1_clm.value(0));
    }

    fn build_constant_precompile_plan() -> CompiledTablePlan {
        let table = TableId::new("dbo", "const_precompile");
        let dec_ty = LogicalType::decimal(10, 2).unwrap();
        let meta = TableMeta {
            id: table.clone(),
            columns: vec![
                col_meta(0, "flag", LogicalType::Utf8, false),
                col_meta(1, "amount", dec_ty, true),
                col_meta(2, "external_id", LogicalType::Uuid, true),
            ],
            primary_key: vec!["flag".to_owned()],
            foreign_keys: vec![],
            estimated_rows: None,
            estimated_bytes: None,
        };
        let spec = PolicySpec {
            subsetting: None,
            id: "pol-const-precompile".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![TablePolicy {
                mode: TableMode::DeIdentify,
                table,
                columns: vec![
                    ColumnPolicy::new("flag", ColumnRule::Keep),
                    ColumnPolicy::new(
                        "amount",
                        ColumnRule::Constant {
                            value: "12.50".to_owned(),
                            preserve_nulls: true,
                        },
                    ),
                    ColumnPolicy::new(
                        "external_id",
                        ColumnRule::Constant {
                            value: "00112233-4455-6677-8899-aabbccddeeff".to_owned(),
                            preserve_nulls: false,
                        },
                    ),
                ],
                row_rules: vec![RowRule::ConditionalColumn {
                    when: RowPredicate::parse("flag = 'VIP'").unwrap(),
                    column: "amount".to_owned(),
                    rule: ColumnRule::Constant {
                        value: "99.95".to_owned(),
                        preserve_nulls: false,
                    },
                }],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            }],
            virtual_foreign_keys: Vec::new(),
        };
        let cls = BTreeMap::from([
            ("flag".to_owned(), ClassificationLabel::Public),
            ("amount".to_owned(), ClassificationLabel::PhiQuasi),
            ("external_id".to_owned(), ClassificationLabel::PhiDirect),
        ]);
        PolicyCompiler::compile(&spec, &meta, &cls).unwrap()
    }

    #[tokio::test]
    async fn constant_base_and_conditional_rules_precompile_without_runtime_parses() {
        use arrow_array::{Decimal128Array, FixedSizeBinaryArray};

        let compiled = build_constant_precompile_plan();
        let keys = test_keys().await;
        let transform = DeidTransform::from_plan(compiled, &keys).await.unwrap();

        let schema = Arc::new(Schema::new(vec![
            Field::new("flag", DataType::Utf8, false),
            Field::new("amount", DataType::Decimal128(10, 2), true),
            Field::new("external_id", DataType::FixedSizeBinary(16), true),
        ]));
        let uuids = FixedSizeBinaryArray::try_from_sparse_iter_with_size(
            vec![Some([1_u8; 16]), None, Some([2_u8; 16])].into_iter(),
            16,
        )
        .unwrap();
        let batch = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(StringArray::from(vec!["STD", "STD", "VIP"])),
                Arc::new(
                    Decimal128Array::from(vec![Some(100), None, None])
                        .with_data_type(DataType::Decimal128(10, 2)),
                ),
                Arc::new(uuids),
            ],
        )
        .unwrap();

        let (out, stats) = transform.apply_inner_with_stats(&batch).unwrap();
        assert_eq!(stats.constant_runtime_parses, 0);

        let amt = out
            .column(1)
            .as_any()
            .downcast_ref::<Decimal128Array>()
            .unwrap();
        assert_eq!(amt.data_type(), &DataType::Decimal128(10, 2));
        assert_eq!(amt.value(0), 1250);
        assert!(amt.is_null(1));
        assert_eq!(amt.value(2), 9995);

        let ext = out
            .column(2)
            .as_any()
            .downcast_ref::<FixedSizeBinaryArray>()
            .unwrap();
        let expected_uuid: [u8; 16] = [
            0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xaa, 0xbb, 0xcc, 0xdd,
            0xee, 0xff,
        ];
        assert_eq!(ext.value(0), &expected_uuid);
        assert_eq!(ext.value(1), &expected_uuid);
        assert_eq!(ext.value(2), &expected_uuid);
    }

    #[tokio::test]
    async fn from_plan_rejects_invalid_constant_literal() {
        let table = TableId::new("dbo", "bad_const");
        let meta = TableMeta {
            id: table.clone(),
            columns: vec![col_meta(0, "count", LogicalType::Int32, true)],
            primary_key: vec!["count".to_owned()],
            foreign_keys: vec![],
            estimated_rows: None,
            estimated_bytes: None,
        };
        let spec = PolicySpec {
            subsetting: None,
            id: "pol-bad-const".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![TablePolicy {
                mode: TableMode::DeIdentify,
                table,
                columns: vec![ColumnPolicy::new("count", ColumnRule::Keep)],
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            }],
            virtual_foreign_keys: Vec::new(),
        };
        let classifications = BTreeMap::from([("count".to_owned(), ClassificationLabel::Public)]);
        let mut plan = PolicyCompiler::compile(&spec, &meta, &classifications).unwrap();
        plan.output_columns[0].rule = ColumnRule::Constant {
            value: "not_an_int".to_owned(),
            preserve_nulls: true,
        };
        let keys = test_keys().await;
        let err = DeidTransform::from_plan(plan, &keys)
            .await
            .expect_err("invalid constant literal should fail in from_plan");
        assert!(matches!(
            err,
            DeidError::Policy(unbak_policy::PolicyError::InvalidRule { ref column, .. })
                if column == "count"
        ));
    }

    fn build_tokenize_precompile_plan() -> CompiledTablePlan {
        let table = TableId::new("dbo", "tok_precompile");
        let meta = TableMeta {
            id: table.clone(),
            columns: vec![
                col_meta(0, "flag", LogicalType::Utf8, false),
                col_meta(1, "code_fpe", LogicalType::Utf8, true),
                col_meta(2, "code_std", LogicalType::Utf8, true),
            ],
            primary_key: vec!["flag".to_owned()],
            foreign_keys: vec![],
            estimated_rows: None,
            estimated_bytes: None,
        };
        let spec = PolicySpec {
            subsetting: None,
            id: "pol-tok-precompile".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![TablePolicy {
                mode: TableMode::DeIdentify,
                table,
                columns: vec![
                    ColumnPolicy::new("flag", ColumnRule::Keep),
                    ColumnPolicy::new(
                        "code_fpe",
                        ColumnRule::Tokenize {
                            key_ref: "k-shift".to_owned(),
                            format_preserving: true,
                        },
                    )
                    .with_entity(EntityType::Patient),
                    ColumnPolicy::new(
                        "code_std",
                        ColumnRule::Tokenize {
                            key_ref: "k-shift".to_owned(),
                            format_preserving: false,
                        },
                    )
                    .with_entity(EntityType::Patient),
                ],
                row_rules: vec![RowRule::ConditionalColumn {
                    when: RowPredicate::parse("flag = 'VIP'").unwrap(),
                    column: "code_fpe".to_owned(),
                    rule: ColumnRule::Tokenize {
                        key_ref: "k-fake".to_owned(),
                        format_preserving: true,
                    },
                }],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            }],
            virtual_foreign_keys: Vec::new(),
        };
        let cls = BTreeMap::from([
            ("flag".to_owned(), ClassificationLabel::Public),
            ("code_fpe".to_owned(), ClassificationLabel::PhiDirect),
            ("code_std".to_owned(), ClassificationLabel::PhiDirect),
        ]);
        PolicyCompiler::compile(&spec, &meta, &cls).unwrap()
    }

    #[tokio::test]
    async fn tokenize_base_and_conditional_rules_precompile_without_runtime_compiles() {
        use crate::tokenize::tokenize_str;

        let compiled = build_tokenize_precompile_plan();
        let keys = test_keys().await;
        let tok_key = keys.get_key("k-shift").await.unwrap();
        let alt_key = keys.get_key("k-fake").await.unwrap();
        let transform = DeidTransform::from_plan(compiled, &keys).await.unwrap();

        let schema = Arc::new(Schema::new(vec![
            Field::new("flag", DataType::Utf8, false),
            Field::new("code_fpe", DataType::Utf8, true),
            Field::new("code_std", DataType::Utf8, true),
        ]));

        for batch_idx in 0..3 {
            let batch = RecordBatch::try_new(
                Arc::clone(&schema),
                vec![
                    Arc::new(StringArray::from(vec!["STD", "VIP", "STD"])),
                    Arc::new(StringArray::from(vec![
                        Some(format!("MRN-10000{batch_idx}")),
                        Some(format!("MRN-20000{batch_idx}")),
                        None,
                    ])),
                    Arc::new(StringArray::from(vec![
                        Some(format!("ACC-{batch_idx}")),
                        None,
                        Some(format!("ACC-9{batch_idx}")),
                    ])),
                ],
            )
            .unwrap();

            let (out, stats) = transform.apply_inner_with_stats(&batch).unwrap();
            assert_eq!(stats.tokenize_runtime_compiles, 0);

            let fpe_col = out
                .column(1)
                .as_any()
                .downcast_ref::<StringArray>()
                .unwrap();
            let std_col = out
                .column(2)
                .as_any()
                .downcast_ref::<StringArray>()
                .unwrap();

            assert_eq!(
                fpe_col.value(0),
                tokenize_str(
                    &format!("MRN-10000{batch_idx}"),
                    &EntityType::Patient,
                    &tok_key,
                    true,
                )
            );
            assert_eq!(
                fpe_col.value(1),
                tokenize_str(
                    &format!("MRN-20000{batch_idx}"),
                    &EntityType::Patient,
                    &alt_key,
                    true,
                )
            );
            assert!(fpe_col.is_null(2));

            assert_eq!(
                std_col.value(0),
                tokenize_str(
                    &format!("ACC-{batch_idx}"),
                    &EntityType::Patient,
                    &tok_key,
                    false,
                )
            );
            assert!(std_col.is_null(1));
            assert_eq!(
                std_col.value(2),
                tokenize_str(
                    &format!("ACC-9{batch_idx}"),
                    &EntityType::Patient,
                    &tok_key,
                    false,
                )
            );
        }
    }

    #[tokio::test]
    async fn semi_structured_multi_fpe_leaf_rules_preserve_exact_parity() {
        use unbak_policy::{ParseErrorFallback, PathMaskRule};

        use crate::tokenize::tokenize_str;

        let table = TableId::new("dbo", "semi_fpe_isolation");
        let meta = TableMeta {
            id: table.clone(),
            columns: vec![col_meta(0, "payload", LogicalType::Utf8, false)],
            primary_key: vec!["payload".to_owned()],
            foreign_keys: vec![],
            estimated_rows: None,
            estimated_bytes: None,
        };
        let spec = PolicySpec {
            subsetting: None,
            id: "pol-semi-fpe".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![TablePolicy {
                mode: TableMode::DeIdentify,
                table,
                columns: vec![
                    ColumnPolicy::new(
                        "payload",
                        ColumnRule::JsonMask {
                            path_rules: vec![
                                PathMaskRule {
                                    path: "$.primary".to_owned(),
                                    rule: Box::new(ColumnRule::Tokenize {
                                        key_ref: "k-shift".to_owned(),
                                        format_preserving: true,
                                    }),
                                },
                                PathMaskRule {
                                    path: "$.secondary".to_owned(),
                                    rule: Box::new(ColumnRule::Tokenize {
                                        key_ref: "k-fake".to_owned(),
                                        format_preserving: true,
                                    }),
                                },
                            ],
                            on_parse_error: ParseErrorFallback::FailRun,
                        },
                    )
                    .with_entity(EntityType::Patient),
                ],
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            }],
            virtual_foreign_keys: Vec::new(),
        };
        let cls = BTreeMap::from([("payload".to_owned(), ClassificationLabel::PhiDirect)]);
        let compiled = PolicyCompiler::compile(&spec, &meta, &cls).unwrap();
        let keys = test_keys().await;
        let key_primary = keys.get_key("k-shift").await.unwrap();
        let key_secondary = keys.get_key("k-fake").await.unwrap();
        let transform = DeidTransform::from_plan(compiled, &keys).await.unwrap();

        let schema = Arc::new(Schema::new(vec![Field::new(
            "payload",
            DataType::Utf8,
            false,
        )]));
        // Both fields share the exact same skeleton ("UUU-DDDDDD") across multiple rows.
        let batch = RecordBatch::try_new(
            schema,
            vec![Arc::new(StringArray::from(vec![
                r#"{"primary":"MRN-123456","secondary":"ACC-123456"}"#,
                r#"{"primary":"MRN-654321","secondary":"ACC-654321"}"#,
            ]))],
        )
        .unwrap();

        let out = transform.apply(batch).unwrap();
        let col = out
            .column(0)
            .as_any()
            .downcast_ref::<StringArray>()
            .unwrap();

        for (row_idx, (p_raw, s_raw)) in
            [("MRN-123456", "ACC-123456"), ("MRN-654321", "ACC-654321")]
                .into_iter()
                .enumerate()
        {
            let doc: serde_json::Value = serde_json::from_str(col.value(row_idx)).unwrap();
            assert_eq!(
                doc["primary"].as_str().unwrap(),
                tokenize_str(p_raw, &EntityType::Patient, &key_primary, true)
            );
            assert_eq!(
                doc["secondary"].as_str().unwrap(),
                tokenize_str(s_raw, &EntityType::Patient, &key_secondary, true)
            );
        }
    }

    #[tokio::test]
    async fn compiled_column_hmac_prefixes_debug_is_redacted() {
        let keys = test_keys().await;
        let key = keys.get_key("k-fake").await.unwrap();

        let fake_p = CompiledFakePrefixes::compile(
            "first_name",
            FakeKind::FirstName,
            &EntityType::Patient,
            None,
            None,
            &key,
        );
        assert_eq!(format!("{fake_p:?}"), "CompiledFakePrefixes(<redacted>)");

        let ds_p = DateShiftPrefixes::new(&key, &EntityType::Member, 90);
        let ds_dbg = format!("{ds_p:?}");
        assert!(ds_dbg.contains("DateShiftPrefixes"));
        assert!(ds_dbg.contains("has_patient_present: true"));

        let noise_self =
            CompiledNoisePrefixes::compile("amount", &EntityType::Patient, &key, false);
        assert_eq!(
            format!("{noise_self:?}"),
            "CompiledNoisePrefixes::SelfConsistent(<redacted>)"
        );
        let noise_ref = CompiledNoisePrefixes::compile("amount", &EntityType::Patient, &key, true);
        assert_eq!(
            format!("{noise_ref:?}"),
            "CompiledNoisePrefixes::CrossColumn(<redacted>)"
        );

        let cat_p = CompiledCategoricalPrefixes::compile_categorical(
            "tier",
            &EntityType::Patient,
            &key,
            false,
        );
        assert_eq!(
            format!("{cat_p:?}"),
            "CompiledCategoricalPrefixes(<redacted>)"
        );

        let scr_self =
            CompiledCharacterScramblePrefixes::compile("code", &EntityType::Patient, &key, false);
        assert_eq!(
            format!("{scr_self:?}"),
            "CompiledCharacterScramblePrefixes::SelfConsistent(<redacted>)"
        );
        let scr_ref =
            CompiledCharacterScramblePrefixes::compile("code", &EntityType::Patient, &key, true);
        assert_eq!(
            format!("{scr_ref:?}"),
            "CompiledCharacterScramblePrefixes::CrossColumn(<redacted>)"
        );
    }

    fn build_keyed_hmac_base_columns(
        custom_vals: &[unbak_policy::CustomCategoryValue],
        noise_scale: unbak_policy::FiniteF64,
    ) -> Vec<ColumnPolicy> {
        use unbak_policy::NoiseMode;

        vec![
            ColumnPolicy::new("flag", ColumnRule::Keep),
            ColumnPolicy::new(
                "first_name",
                ColumnRule::Fake {
                    key_ref: "k-fake".to_owned(),
                    kind: FakeKind::FirstName,
                    link_group: Some("person".to_owned()),
                    consistent_with: None,
                    email_domain: None,
                },
            ),
            ColumnPolicy::new(
                "admit_date",
                ColumnRule::DateShift {
                    entity_type: Some(EntityType::Member),
                    key_ref: "k-shift".to_owned(),
                    max_days: 90,
                    generalize_over_89: false,
                    consistent_with: None,
                },
            ),
            ColumnPolicy::new(
                "score",
                ColumnRule::Noise {
                    mode: NoiseMode::Additive,
                    scale: noise_scale,
                    min: None,
                    max: None,
                    consistent: true,
                    key_ref: Some("k-shift".to_owned()),
                    preserve_nulls: true,
                    consistent_with: Some("ref_key".to_owned()),
                },
            ),
            ColumnPolicy::new(
                "tier",
                ColumnRule::Categorical {
                    consistent: true,
                    key_ref: Some("k-fake".to_owned()),
                    max_categories: Some(16),
                    consistent_with: None,
                    partition_by: Vec::new(),
                    max_partitions: None,
                    differential_privacy: false,
                    dp_epsilon: None,
                    dp_min_category_count: None,
                },
            ),
            ColumnPolicy::new(
                "plan_code",
                ColumnRule::CustomCategorical {
                    values: custom_vals.to_vec(),
                    consistent: true,
                    key_ref: Some("k-fake".to_owned()),
                    consistent_with: Some("ref_key".to_owned()),
                },
            ),
            ColumnPolicy::new(
                "mrn_code",
                ColumnRule::CharacterScramble {
                    preserve_case: true,
                    consistent: true,
                    key_ref: Some("k-shift".to_owned()),
                    consistent_with: Some("ref_key".to_owned()),
                },
            ),
        ]
    }

    fn build_keyed_hmac_precompile_plan() -> (
        CompiledTablePlan,
        Vec<unbak_policy::CustomCategoryValue>,
        unbak_policy::FiniteF64,
    ) {
        use unbak_policy::{CustomCategoryValue, FiniteF64};

        let table = TableId::new("dbo", "keyed_hmac_precompile");
        let meta = TableMeta {
            id: table.clone(),
            columns: vec![
                col_meta(0, "member_id", LogicalType::Utf8, true),
                col_meta(1, "ref_key", LogicalType::Utf8, true),
                col_meta(2, "flag", LogicalType::Utf8, false),
                col_meta(3, "first_name", LogicalType::Utf8, true),
                col_meta(4, "admit_date", LogicalType::Date32, true),
                col_meta(5, "score", LogicalType::Float64, true),
                col_meta(6, "tier", LogicalType::Utf8, true),
                col_meta(7, "plan_code", LogicalType::Utf8, true),
                col_meta(8, "mrn_code", LogicalType::Utf8, true),
            ],
            primary_key: vec!["flag".to_owned()],
            foreign_keys: vec![],
            estimated_rows: None,
            estimated_bytes: None,
        };
        let custom_vals = vec![
            CustomCategoryValue {
                value: "Alpha".into(),
                weight: Some(3),
            },
            CustomCategoryValue {
                value: "Beta".into(),
                weight: Some(7),
            },
        ];
        let noise_scale = FiniteF64::new(5.0).unwrap();
        let spec = PolicySpec {
            subsetting: None,
            id: "pol-keyed-hmac-precompile".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![TablePolicy {
                mode: TableMode::DeIdentify,
                table: table.clone(),
                columns: build_keyed_hmac_base_columns(&custom_vals, noise_scale),
                row_rules: build_keyed_hmac_conditional_rules(&custom_vals, noise_scale),
                entity_binding: Some(EntityBinding {
                    table,
                    primary_entity: EntityType::Member,
                    key_column: "member_id".to_owned(),
                    link_entity: None,
                }),
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            }],
            virtual_foreign_keys: Vec::new(),
        };
        let cls = BTreeMap::from([
            ("member_id".to_owned(), ClassificationLabel::PhiDirect),
            ("ref_key".to_owned(), ClassificationLabel::Public),
            ("flag".to_owned(), ClassificationLabel::Public),
            ("first_name".to_owned(), ClassificationLabel::PhiDirect),
            ("admit_date".to_owned(), ClassificationLabel::PhiQuasi),
            ("score".to_owned(), ClassificationLabel::Public),
            ("tier".to_owned(), ClassificationLabel::Public),
            ("plan_code".to_owned(), ClassificationLabel::Public),
            ("mrn_code".to_owned(), ClassificationLabel::PhiDirect),
        ]);
        (
            PolicyCompiler::compile(&spec, &meta, &cls).unwrap(),
            custom_vals,
            noise_scale,
        )
    }

    fn build_keyed_hmac_conditional_rules(
        custom_vals: &[unbak_policy::CustomCategoryValue],
        noise_scale: unbak_policy::FiniteF64,
    ) -> Vec<RowRule> {
        use unbak_policy::NoiseMode;

        vec![
            // Conditional override on `mrn_code` deliberately omits `consistent_with`
            // to verify conditional rules do NOT inherit base `consistency_key_column`.
            RowRule::ConditionalColumn {
                when: RowPredicate::parse("flag = 'VIP'").unwrap(),
                column: "mrn_code".to_owned(),
                rule: ColumnRule::CharacterScramble {
                    preserve_case: true,
                    consistent: true,
                    key_ref: Some("k-fake".to_owned()),
                    consistent_with: None,
                },
            },
            RowRule::ConditionalColumn {
                when: RowPredicate::parse("flag = 'VIP'").unwrap(),
                column: "score".to_owned(),
                rule: ColumnRule::Noise {
                    mode: NoiseMode::Additive,
                    scale: noise_scale,
                    min: None,
                    max: None,
                    consistent: true,
                    key_ref: Some("k-fake".to_owned()),
                    preserve_nulls: true,
                    consistent_with: None,
                },
            },
            RowRule::ConditionalColumn {
                when: RowPredicate::parse("flag = 'VIP'").unwrap(),
                column: "first_name".to_owned(),
                rule: ColumnRule::Fake {
                    key_ref: "k-shift".to_owned(),
                    kind: FakeKind::FirstName,
                    link_group: None,
                    consistent_with: None,
                    email_domain: None,
                },
            },
            RowRule::ConditionalColumn {
                when: RowPredicate::parse("flag = 'VIP'").unwrap(),
                column: "admit_date".to_owned(),
                rule: ColumnRule::DateShift {
                    entity_type: None,
                    key_ref: "k-fake".to_owned(),
                    max_days: 45,
                    generalize_over_89: false,
                    consistent_with: None,
                },
            },
            RowRule::ConditionalColumn {
                when: RowPredicate::parse("flag = 'VIP'").unwrap(),
                column: "plan_code".to_owned(),
                rule: ColumnRule::CustomCategorical {
                    values: custom_vals.to_vec(),
                    consistent: true,
                    key_ref: Some("k-shift".to_owned()),
                    consistent_with: None,
                },
            },
        ]
    }

    fn make_keyed_hmac_batch(schema: &SchemaRef, b: i32) -> RecordBatch {
        use arrow_array::Float64Array;

        RecordBatch::try_new(
            Arc::clone(schema),
            vec![
                Arc::new(StringArray::from(vec![
                    Some("MEM-1"),
                    Some("MEM-2"),
                    None,
                    Some("MEM-1"),
                ])),
                Arc::new(StringArray::from(vec![
                    Some("REF-A"),
                    Some("REF-B"),
                    None,
                    Some("REF-C"),
                ])),
                Arc::new(StringArray::from(vec!["STD", "VIP", "STD", "STD"])),
                Arc::new(StringArray::from(vec![
                    Some("Jane"),
                    Some("John"),
                    Some("NoKey"),
                    None,
                ])),
                Arc::new(Date32Array::from(vec![
                    Some(19_000 + b),
                    Some(19_100 + b),
                    Some(19_200 + b),
                    None,
                ])),
                Arc::new(Float64Array::from(vec![
                    Some(100.0 + f64::from(b)),
                    Some(200.0 + f64::from(b)),
                    Some(300.0 + f64::from(b)),
                    None,
                ])),
                Arc::new(StringArray::from(vec![
                    Some("Gold"),
                    Some("Silver"),
                    Some("Bronze"),
                    None,
                ])),
                Arc::new(StringArray::from(vec![
                    Some("P1"),
                    Some("P2"),
                    Some("P3"),
                    None,
                ])),
                Arc::new(StringArray::from(vec![
                    Some("AB-1234"),
                    Some("CD-5678"),
                    Some("EF-9012"),
                    None,
                ])),
            ],
        )
        .unwrap()
    }

    fn assert_keyed_hmac_fake_and_date_parity(
        batch: &RecordBatch,
        out: &RecordBatch,
        mem_keys: &[Option<unbak_core::Sensitive<String>>],
        k_fake: &SecretBytes,
        k_shift: &SecretBytes,
        links: &EntityLinkMap,
    ) {
        let out_fn = out
            .column(1)
            .as_any()
            .downcast_ref::<StringArray>()
            .unwrap();
        let exp_fn_base = fake_array_with_link_group(
            "first_name",
            batch.column(3).as_ref(),
            FakeKind::FirstName,
            &EntityType::Member,
            mem_keys,
            Some("person"),
            k_fake,
        )
        .unwrap();
        let exp_fn_base = exp_fn_base.as_any().downcast_ref::<StringArray>().unwrap();
        let exp_fn_cond = fake_array_with_link_group(
            "first_name",
            batch.column(3).as_ref(),
            FakeKind::FirstName,
            &EntityType::Member,
            mem_keys,
            None,
            k_shift,
        )
        .unwrap();
        let exp_fn_cond = exp_fn_cond.as_any().downcast_ref::<StringArray>().unwrap();
        assert_eq!(out_fn.value(0), exp_fn_base.value(0));
        assert_eq!(out_fn.value(1), exp_fn_cond.value(1));
        assert_eq!(out_fn.value(2), exp_fn_base.value(2));
        assert!(out_fn.is_null(3));

        let out_dt = out
            .column(2)
            .as_any()
            .downcast_ref::<Date32Array>()
            .unwrap();
        let exp_dt_base = date_shift_array(
            "admit_date",
            batch.column(4).as_ref(),
            &EntityType::Member,
            mem_keys,
            k_shift,
            90,
            false,
            DEFAULT_REFERENCE_DATE_DAYS,
            Some(links),
        )
        .unwrap();
        let exp_dt_base = exp_dt_base.as_any().downcast_ref::<Date32Array>().unwrap();
        let exp_dt_cond = date_shift_array(
            "admit_date",
            batch.column(4).as_ref(),
            &EntityType::Member,
            mem_keys,
            k_fake,
            45,
            false,
            DEFAULT_REFERENCE_DATE_DAYS,
            Some(links),
        )
        .unwrap();
        let exp_dt_cond = exp_dt_cond.as_any().downcast_ref::<Date32Array>().unwrap();
        assert_eq!(out_dt.value(0), exp_dt_base.value(0));
        assert_eq!(out_dt.value(1), exp_dt_cond.value(1));
        assert_eq!(out_dt.value(2), exp_dt_base.value(2));
        assert!(out_dt.is_null(3));
    }

    fn assert_keyed_hmac_noise_and_scramble_parity(
        batch: &RecordBatch,
        out: &RecordBatch,
        ref_keys: &[Option<unbak_core::Sensitive<String>>],
        k_fake: &SecretBytes,
        k_shift: &SecretBytes,
        noise_scale: unbak_policy::FiniteF64,
    ) {
        use arrow_array::Float64Array;
        use unbak_policy::NoiseMode;

        use crate::character_scramble::character_scramble_array;
        use crate::noise::noise_array;

        let out_score = out
            .column(3)
            .as_any()
            .downcast_ref::<Float64Array>()
            .unwrap();
        let exp_score_base = noise_array(
            "score",
            batch.column(5).as_ref(),
            NoiseMode::Additive,
            noise_scale,
            None,
            None,
            true,
            &EntityType::Member,
            Some(k_shift),
            Some(ref_keys),
        )
        .unwrap();
        let exp_score_base = exp_score_base
            .as_any()
            .downcast_ref::<Float64Array>()
            .unwrap();
        let exp_score_cond = noise_array(
            "score",
            batch.column(5).as_ref(),
            NoiseMode::Additive,
            noise_scale,
            None,
            None,
            true,
            &EntityType::Member,
            Some(k_fake),
            None,
        )
        .unwrap();
        let exp_score_cond = exp_score_cond
            .as_any()
            .downcast_ref::<Float64Array>()
            .unwrap();
        assert_eq!(
            out_score.value(0).to_bits(),
            exp_score_base.value(0).to_bits()
        );
        assert_eq!(
            out_score.value(1).to_bits(),
            exp_score_cond.value(1).to_bits()
        );
        assert_eq!(
            out_score.value(2).to_bits(),
            exp_score_base.value(2).to_bits()
        );
        assert!(out_score.is_null(3));

        let out_mrn = out
            .column(6)
            .as_any()
            .downcast_ref::<StringArray>()
            .unwrap();
        let exp_mrn_base = character_scramble_array(
            "mrn_code",
            batch.column(8).as_ref(),
            true,
            &EntityType::Member,
            Some(k_shift),
            Some(ref_keys),
        )
        .unwrap();
        let exp_mrn_base = exp_mrn_base.as_any().downcast_ref::<StringArray>().unwrap();
        let exp_mrn_cond = character_scramble_array(
            "mrn_code",
            batch.column(8).as_ref(),
            true,
            &EntityType::Member,
            Some(k_fake),
            None,
        )
        .unwrap();
        let exp_mrn_cond = exp_mrn_cond.as_any().downcast_ref::<StringArray>().unwrap();
        assert_eq!(out_mrn.value(0), exp_mrn_base.value(0));
        assert_eq!(out_mrn.value(1), exp_mrn_cond.value(1));
        assert_eq!(out_mrn.value(2), exp_mrn_base.value(2));
        assert!(out_mrn.is_null(3));
    }

    fn assert_keyed_hmac_categorical_parity(
        batch: &RecordBatch,
        out: &RecordBatch,
        mem_keys: &[Option<unbak_core::Sensitive<String>>],
        k_fake: &SecretBytes,
        k_shift: &SecretBytes,
        expected_profile: &CategoricalProfile,
        custom_vals: &[unbak_policy::CustomCategoryValue],
    ) {
        use crate::categorical::{categorical_array, custom_categorical_array};

        let out_tier = out
            .column(4)
            .as_any()
            .downcast_ref::<StringArray>()
            .unwrap();
        let exp_tier = categorical_array(
            "tier",
            batch.column(6).as_ref(),
            expected_profile,
            &EntityType::Member,
            Some(mem_keys),
            Some(k_fake),
        )
        .unwrap();
        let exp_tier = exp_tier.as_any().downcast_ref::<StringArray>().unwrap();
        assert_eq!(out_tier, exp_tier);

        let out_plan = out
            .column(5)
            .as_any()
            .downcast_ref::<StringArray>()
            .unwrap();
        let exp_plan_cond = custom_categorical_array(
            "plan_code",
            batch.column(7).as_ref(),
            custom_vals,
            &EntityType::Member,
            Some(mem_keys),
            Some(k_shift),
        )
        .unwrap();
        let exp_plan_cond = exp_plan_cond
            .as_any()
            .downcast_ref::<StringArray>()
            .unwrap();
        assert_eq!(out_plan.value(1), exp_plan_cond.value(1));
        assert!(out_plan.is_null(3));
    }

    #[tokio::test]
    async fn keyed_column_rules_precompile_hmac_prefixes_with_zero_runtime_rebuilds_and_exact_parity()
     {
        let (compiled, custom_vals, noise_scale) = build_keyed_hmac_precompile_plan();
        let keys = test_keys().await;
        let k_fake = keys.get_key("k-fake").await.unwrap();
        let k_shift = keys.get_key("k-shift").await.unwrap();

        let mut links = EntityLinkMap::new();
        links.insert_member_to_patient("MEM-1", "PAT-1");

        let mut transform = DeidTransform::from_plan(compiled, &keys)
            .await
            .unwrap()
            .with_entity_links(links.clone());

        let schema = Arc::new(Schema::new(vec![
            Field::new("member_id", DataType::Utf8, true),
            Field::new("ref_key", DataType::Utf8, true),
            Field::new("flag", DataType::Utf8, false),
            Field::new("first_name", DataType::Utf8, true),
            Field::new("admit_date", DataType::Date32, true),
            Field::new("score", DataType::Float64, true),
            Field::new("tier", DataType::Utf8, true),
            Field::new("plan_code", DataType::Utf8, true),
            Field::new("mrn_code", DataType::Utf8, true),
        ]));

        let b0 = make_keyed_hmac_batch(&schema, 0);
        transform.profile_batch(&b0).unwrap();
        transform
            .finalize_categorical_profiles()
            .expect("finalize categorical profiles");

        let mut profiler = CategoricalProfiler::new(16);
        profiler
            .observe_array("tier", b0.column(6).as_ref())
            .unwrap();
        let expected_profile = profiler.finish();

        for batch_idx in 0..3 {
            let batch = make_keyed_hmac_batch(&schema, batch_idx);
            let (out, stats) = transform.apply_inner_with_stats(&batch).unwrap();
            assert_eq!(
                stats.column_hmac_runtime_rebuilds, 0,
                "batch {batch_idx} must not rebuild columnar HMAC prefixes at runtime"
            );
            assert_eq!(
                stats.scramble_rng_seeds, 0,
                "keyed CharacterScramble must never seed OS CSPRNG"
            );
            let mem_keys = extract_entity_keys(&batch, "member_id").unwrap();
            let ref_keys = extract_entity_keys(&batch, "ref_key").unwrap();
            assert_keyed_hmac_fake_and_date_parity(
                &batch, &out, &mem_keys, &k_fake, &k_shift, &links,
            );
            assert_keyed_hmac_noise_and_scramble_parity(
                &batch,
                &out,
                &ref_keys,
                &k_fake,
                &k_shift,
                noise_scale,
            );
            assert_keyed_hmac_categorical_parity(
                &batch,
                &out,
                &mem_keys,
                &k_fake,
                &k_shift,
                &expected_profile,
                &custom_vals,
            );
        }
    }

    fn build_unkeyed_scramble_plan() -> CompiledTablePlan {
        let table = TableId::new("dbo", "unkeyed_scramble_share");
        let meta = TableMeta {
            id: table.clone(),
            columns: vec![
                col_meta(0, "flag", LogicalType::Utf8, false),
                col_meta(1, "s1", LogicalType::Utf8, true),
                col_meta(2, "s2", LogicalType::Utf8, true),
                col_meta(3, "s3", LogicalType::Utf8, true),
            ],
            primary_key: vec!["flag".to_owned()],
            foreign_keys: vec![],
            estimated_rows: None,
            estimated_bytes: None,
        };
        let unkeyed_rule = ColumnRule::CharacterScramble {
            preserve_case: true,
            consistent: false,
            key_ref: None,
            consistent_with: None,
        };
        let spec = PolicySpec {
            subsetting: None,
            id: "pol-unkeyed-scramble".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![TablePolicy {
                mode: TableMode::DeIdentify,
                table,
                columns: vec![
                    ColumnPolicy::new("flag", ColumnRule::Keep),
                    ColumnPolicy::new("s1", unkeyed_rule.clone()),
                    ColumnPolicy::new("s2", unkeyed_rule.clone()),
                    ColumnPolicy::new("s3", unkeyed_rule),
                ],
                row_rules: vec![RowRule::ConditionalColumn {
                    when: RowPredicate::parse("flag = 'VIP'").unwrap(),
                    column: "s3".to_owned(),
                    rule: ColumnRule::CharacterScramble {
                        preserve_case: false,
                        consistent: false,
                        key_ref: None,
                        consistent_with: None,
                    },
                }],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            }],
            virtual_foreign_keys: Vec::new(),
        };
        let cls = BTreeMap::from([
            ("flag".to_owned(), ClassificationLabel::Public),
            ("s1".to_owned(), ClassificationLabel::PhiDirect),
            ("s2".to_owned(), ClassificationLabel::PhiDirect),
            ("s3".to_owned(), ClassificationLabel::PhiDirect),
        ]);
        PolicyCompiler::compile(&spec, &meta, &cls).unwrap()
    }

    #[tokio::test]
    async fn unkeyed_character_scramble_columns_share_single_batch_csprng_seed() {
        let compiled = build_unkeyed_scramble_plan();
        let keys = test_keys().await;
        let transform = DeidTransform::from_plan(compiled, &keys).await.unwrap();

        let schema = Arc::new(Schema::new(vec![
            Field::new("flag", DataType::Utf8, false),
            Field::new("s1", DataType::Utf8, true),
            Field::new("s2", DataType::Utf8, true),
            Field::new("s3", DataType::Utf8, true),
        ]));

        // Non-empty batch across 3 base columns + 1 conditional override must seed CSPRNG once.
        let batch = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![
                Arc::new(StringArray::from(vec!["STD", "VIP", "STD"])),
                Arc::new(StringArray::from(vec![Some("ABC-123"), Some("XY-9"), None])),
                Arc::new(StringArray::from(vec![
                    Some("Hello World 42"),
                    None,
                    Some("Z9"),
                ])),
                Arc::new(StringArray::from(vec![
                    Some("Test-01"),
                    Some("Vip-999"),
                    Some("End-7"),
                ])),
            ],
        )
        .unwrap();

        for _ in 0..3 {
            let (out, stats) = transform.apply_inner_with_stats(&batch).unwrap();
            assert_eq!(
                stats.scramble_rng_seeds, 1,
                "multiple unkeyed CharacterScramble columns must share one CSPRNG seed per batch"
            );
            assert_eq!(stats.column_hmac_runtime_rebuilds, 0);

            // Verify scratch buffer cleared cleanly between rows and columns (exact lengths).
            let s1 = out
                .column(1)
                .as_any()
                .downcast_ref::<StringArray>()
                .unwrap();
            let s2 = out
                .column(2)
                .as_any()
                .downcast_ref::<StringArray>()
                .unwrap();
            let s3 = out
                .column(3)
                .as_any()
                .downcast_ref::<StringArray>()
                .unwrap();
            assert_eq!(s1.value(0).len(), "ABC-123".len());
            assert_eq!(s1.value(1).len(), "XY-9".len());
            assert!(s1.is_null(2));
            assert_eq!(s2.value(0).len(), "Hello World 42".len());
            assert!(s2.is_null(1));
            assert_eq!(s2.value(2).len(), "Z9".len());
            assert_eq!(s3.value(0).len(), "Test-01".len());
            assert_eq!(s3.value(1).len(), "Vip-999".len());
            assert_eq!(s3.value(2).len(), "End-7".len());
        }

        // All-null batch must not seed the scramble CSPRNG at all.
        let all_null_batch = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(StringArray::from(vec!["STD", "VIP"])),
                Arc::new(StringArray::from(vec![None::<&str>, None])),
                Arc::new(StringArray::from(vec![None::<&str>, None])),
                Arc::new(StringArray::from(vec![None::<&str>, None])),
            ],
        )
        .unwrap();
        let (_out, null_stats) = transform.apply_inner_with_stats(&all_null_batch).unwrap();
        assert_eq!(null_stats.scramble_rng_seeds, 0);
    }

    #[tokio::test]
    #[expect(clippy::too_many_lines)]
    async fn sequential_integer_persists_counter_across_batches_and_fails_closed_on_overflow() {
        let table = TableId::new("dbo", "Encounters");
        let meta = TableMeta {
            id: table.clone(),
            columns: vec![
                col_meta(0, "encounter_id", LogicalType::Int64, true),
                col_meta(1, "fill_id", LogicalType::Int32, true),
            ],
            primary_key: vec![],
            foreign_keys: vec![],
            estimated_rows: None,
            estimated_bytes: None,
        };
        let spec = PolicySpec {
            subsetting: None,
            virtual_foreign_keys: Vec::new(),
            id: "pol-seq".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![TablePolicy {
                mode: TableMode::DeIdentify,
                incremental: None,
                table,
                columns: vec![
                    ColumnPolicy::new(
                        "encounter_id",
                        ColumnRule::SequentialInteger {
                            start: 1000,
                            step: 5,
                            preserve_nulls: true,
                        },
                    ),
                    ColumnPolicy::new(
                        "fill_id",
                        ColumnRule::SequentialInteger {
                            start: 1,
                            step: 1,
                            preserve_nulls: false,
                        },
                    ),
                ],
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                where_filter: None,
            }],
        };
        let cls = BTreeMap::from([
            ("encounter_id".to_owned(), ClassificationLabel::PhiDirect),
            ("fill_id".to_owned(), ClassificationLabel::Secret),
        ]);
        let compiled = PolicyCompiler::compile(&spec, &meta, &cls).unwrap();
        let keys = test_keys().await;
        let transform = DeidTransform::from_plan(compiled, &keys).await.unwrap();

        let schema = Arc::new(Schema::new(vec![
            Field::new("encounter_id", DataType::Int64, true),
            Field::new("fill_id", DataType::Int32, true),
        ]));

        let batch1 = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![
                Arc::new(Int64Array::from(vec![Some(1), None, Some(3)])),
                Arc::new(arrow_array::Int32Array::from(vec![
                    Some(10),
                    None,
                    Some(30),
                ])),
            ],
        )
        .unwrap();
        let batch2 = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![
                Arc::new(Int64Array::from(vec![Some(4), Some(5)])),
                Arc::new(arrow_array::Int32Array::from(vec![None, Some(50)])),
            ],
        )
        .unwrap();

        let out1 = transform.apply(batch1).unwrap();
        let out2 = transform.apply(batch2).unwrap();

        let enc1 = out1
            .column(0)
            .as_any()
            .downcast_ref::<Int64Array>()
            .unwrap();
        let enc2 = out2
            .column(0)
            .as_any()
            .downcast_ref::<Int64Array>()
            .unwrap();
        assert_eq!(enc1.value(0), 1000);
        assert!(enc1.is_null(1));
        assert_eq!(enc1.value(2), 1005);
        assert_eq!(enc2.value(0), 1010);
        assert_eq!(enc2.value(1), 1015);

        let fill1 = out1
            .column(1)
            .as_any()
            .downcast_ref::<arrow_array::Int32Array>()
            .unwrap();
        let fill2 = out2
            .column(1)
            .as_any()
            .downcast_ref::<arrow_array::Int32Array>()
            .unwrap();
        assert_eq!(
            (0..fill1.len()).map(|i| fill1.value(i)).collect::<Vec<_>>(),
            vec![1, 2, 3]
        );
        assert_eq!(
            (0..fill2.len()).map(|i| fill2.value(i)).collect::<Vec<_>>(),
            vec![4, 5]
        );

        // Overflow must fail closed with DeidError::IntegerOverflow.
        let ov_table = TableId::new("dbo", "Overflow");
        let ov_meta = TableMeta {
            id: ov_table.clone(),
            columns: vec![col_meta(0, "tiny", LogicalType::Int8, false)],
            primary_key: vec![],
            foreign_keys: vec![],
            estimated_rows: None,
            estimated_bytes: None,
        };
        let ov_spec = PolicySpec {
            subsetting: None,
            virtual_foreign_keys: Vec::new(),
            id: "pol-seq-ov".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![TablePolicy {
                mode: TableMode::DeIdentify,
                incremental: None,
                table: ov_table,
                columns: vec![ColumnPolicy::new(
                    "tiny",
                    ColumnRule::SequentialInteger {
                        start: 126,
                        step: 2,
                        preserve_nulls: true,
                    },
                )],
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                where_filter: None,
            }],
        };
        let ov_cls = BTreeMap::from([("tiny".to_owned(), ClassificationLabel::Public)]);
        let ov_compiled = PolicyCompiler::compile(&ov_spec, &ov_meta, &ov_cls).unwrap();
        let overflow_transform = DeidTransform::from_plan(ov_compiled, &keys).await.unwrap();
        let overflow_schema =
            Arc::new(Schema::new(vec![Field::new("tiny", DataType::Int8, false)]));
        let overflow_batch = RecordBatch::try_new(
            overflow_schema,
            vec![Arc::new(arrow_array::Int8Array::from(vec![1i8, 2]))],
        )
        .unwrap();
        let err = overflow_transform
            .apply(overflow_batch)
            .expect_err("Int8 overflow must fail closed");
        assert!(
            err.to_string().contains("overflow"),
            "expected integer overflow error, got: {err}"
        );
    }

    #[tokio::test]
    #[expect(clippy::too_many_lines)]
    async fn random_number_adapts_types_and_supports_keyed_consistency() {
        let table = TableId::new("dbo", "Scores");
        let meta = TableMeta {
            id: table.clone(),
            columns: vec![
                col_meta(0, "patient_key", LogicalType::Utf8, true),
                col_meta(1, "risk_score", LogicalType::Float64, true),
                col_meta(
                    2,
                    "billing_amount",
                    LogicalType::Decimal {
                        precision: 10,
                        scale: 2,
                    },
                    true,
                ),
            ],
            primary_key: vec![],
            foreign_keys: vec![],
            estimated_rows: None,
            estimated_bytes: None,
        };
        let spec = PolicySpec {
            subsetting: None,
            virtual_foreign_keys: Vec::new(),
            id: "pol-rand".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![TablePolicy {
                mode: TableMode::DeIdentify,
                incremental: None,
                table,
                columns: vec![
                    ColumnPolicy::new("patient_key", ColumnRule::Keep),
                    ColumnPolicy::new(
                        "risk_score",
                        ColumnRule::RandomNumber {
                            min: unbak_policy::FiniteF64::new(0.0).unwrap(),
                            max: unbak_policy::FiniteF64::new(100.0).unwrap(),
                            consistent: true,
                            key_ref: Some("k-fake".to_owned()),
                            consistent_with: Some("patient_key".to_owned()),
                            preserve_nulls: true,
                        },
                    ),
                    ColumnPolicy::new(
                        "billing_amount",
                        ColumnRule::RandomNumber {
                            min: unbak_policy::FiniteF64::new(10.0).unwrap(),
                            max: unbak_policy::FiniteF64::new(50.0).unwrap(),
                            consistent: false,
                            key_ref: None,
                            consistent_with: None,
                            preserve_nulls: false,
                        },
                    ),
                ],
                row_rules: vec![],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                where_filter: None,
            }],
        };
        let cls = BTreeMap::from([
            ("patient_key".to_owned(), ClassificationLabel::Public),
            ("risk_score".to_owned(), ClassificationLabel::PhiDirect),
            ("billing_amount".to_owned(), ClassificationLabel::Secret),
        ]);
        let compiled = PolicyCompiler::compile(&spec, &meta, &cls).unwrap();
        let keys = test_keys().await;
        let transform = DeidTransform::from_plan(compiled, &keys).await.unwrap();

        let schema = Arc::new(Schema::new(vec![
            Field::new("patient_key", DataType::Utf8, true),
            Field::new("risk_score", DataType::Float64, true),
            Field::new("billing_amount", DataType::Decimal128(10, 2), true),
        ]));
        let dec = arrow_array::Decimal128Array::from(vec![Some(1000i128), None, Some(2500)])
            .with_precision_and_scale(10, 2)
            .unwrap();
        let batch = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(StringArray::from(vec![Some("P1"), Some("P2"), Some("P1")])),
                Arc::new(arrow_array::Float64Array::from(vec![
                    Some(87.42),
                    None,
                    Some(12.05),
                ])),
                Arc::new(dec),
            ],
        )
        .unwrap();

        let out = transform.apply(batch).unwrap();
        let scores = out
            .column(1)
            .as_any()
            .downcast_ref::<arrow_array::Float64Array>()
            .unwrap();
        assert!((0.0..100.0).contains(&scores.value(0)));
        assert!(scores.is_null(1));
        assert_eq!(
            scores.value(0),
            scores.value(2),
            "consistent_with patient_key must produce identical random_number for matching entity"
        );

        let billing = out
            .column(2)
            .as_any()
            .downcast_ref::<arrow_array::Decimal128Array>()
            .unwrap();
        assert_eq!(
            billing.null_count(),
            0,
            "preserve_nulls=false must fill NULLs"
        );
        for i in 0..billing.len() {
            let v = billing.value(i);
            assert!(
                (1000..5000).contains(&v),
                "Decimal128 scaled value {v} must be in [1000, 5000)"
            );
        }
    }

    #[tokio::test]
    #[expect(clippy::too_many_lines)]
    async fn partitioned_categorical_two_pass_hidden_col_consistent_and_chained() {
        // Table has:
        // - `hidden_band`: omitted from policy (hidden source column, projected as helper)
        // - `department`: Categorical partitioned by `hidden_band` (consistent: true)
        // - `diagnosis_code`: Categorical partitioned by `department` (chained!)
        //   declared BEFORE `department` to prove topological evaluation order in Pass 2.
        let table = TableId::new("dbo", "Encounters");
        let meta = TableMeta {
            id: table.clone(),
            columns: vec![
                col_meta(0, "hidden_band", LogicalType::Utf8, true),
                col_meta(1, "department", LogicalType::Utf8, true),
                col_meta(2, "diagnosis_code", LogicalType::Utf8, true),
            ],
            primary_key: Vec::new(),
            foreign_keys: Vec::new(),
            estimated_rows: None,
            estimated_bytes: None,
        };
        let spec = PolicySpec {
            subsetting: None,
            virtual_foreign_keys: Vec::new(),
            id: "partitioned-categorical".into(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![TablePolicy {
                mode: TableMode::DeIdentify,
                table,
                columns: vec![
                    ColumnPolicy::new(
                        "diagnosis_code",
                        ColumnRule::Categorical {
                            max_categories: Some(64),
                            consistent: true,
                            key_ref: Some("k-fake".into()),
                            consistent_with: None,
                            partition_by: vec!["department".into()],
                            max_partitions: Some(16),
                            differential_privacy: false,
                            dp_epsilon: None,
                            dp_min_category_count: None,
                        },
                    ),
                    ColumnPolicy::new(
                        "department",
                        ColumnRule::Categorical {
                            max_categories: Some(64),
                            consistent: true,
                            key_ref: Some("k-fake".into()),
                            consistent_with: None,
                            partition_by: vec!["hidden_band".into()],
                            max_partitions: Some(16),
                            differential_privacy: false,
                            dp_epsilon: None,
                            dp_min_category_count: None,
                        },
                    ),
                ],
                row_rules: Vec::new(),
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            }],
        };

        let cls = BTreeMap::from([
            ("hidden_band".to_owned(), ClassificationLabel::PhiQuasi),
            ("department".to_owned(), ClassificationLabel::PhiQuasi),
            ("diagnosis_code".to_owned(), ClassificationLabel::PhiQuasi),
        ]);
        let table_plan = PolicyCompiler::compile(&spec, &meta, &cls).expect("compile");
        assert!(
            table_plan.hidden_columns.iter().any(|c| c == "hidden_band"),
            "hidden_band must be a hidden helper column"
        );

        let keys = test_keys().await;
        let mut transform = DeidTransform::from_plan(table_plan, &keys).await.unwrap();
        assert!(transform.needs_categorical_profiling());

        let input_schema = Arc::new(Schema::new(vec![
            Field::new("hidden_band", DataType::Utf8, true),
            Field::new("department", DataType::Utf8, true),
            Field::new("diagnosis_code", DataType::Utf8, true),
        ]));

        // Two batches for Pass 1 profiling.
        let batch1 = RecordBatch::try_new(
            Arc::clone(&input_schema),
            vec![
                Arc::new(StringArray::from(vec![
                    Some("peds"),
                    Some("peds"),
                    Some("adult"),
                    Some("adult"),
                ])),
                Arc::new(StringArray::from(vec![
                    Some("PedsCardio"),
                    Some("PedsCardio"),
                    Some("AdultOnc"),
                    Some("AdultOnc"),
                ])),
                Arc::new(StringArray::from(vec![
                    Some("Q21"),
                    None,
                    Some("C50"),
                    Some("C51"),
                ])),
            ],
        )
        .unwrap();
        let batch2 = RecordBatch::try_new(
            Arc::clone(&input_schema),
            vec![
                Arc::new(StringArray::from(vec![Some("peds"), Some("adult")])),
                Arc::new(StringArray::from(vec![
                    Some("PedsCardio"),
                    Some("AdultOnc"),
                ])),
                Arc::new(StringArray::from(vec![Some("Q22"), Some("C50")])),
            ],
        )
        .unwrap();

        transform.profile_batch(&batch1).unwrap();
        transform.profile_batch(&batch2).unwrap();
        transform
            .finalize_categorical_profiles()
            .expect("finalize categorical profiles");

        // Pass 2: output schema must drop `hidden_band`.
        let out1 = transform.apply(batch1.clone()).unwrap();
        let out2 = transform.apply(batch1).unwrap();
        assert_eq!(out1.num_columns(), 2);
        assert!(out1.schema().index_of("hidden_band").is_err());

        let dept_idx = out1.schema().index_of("department").unwrap();
        let diag_idx = out1.schema().index_of("diagnosis_code").unwrap();
        let dept1 = out1
            .column(dept_idx)
            .as_any()
            .downcast_ref::<StringArray>()
            .unwrap();
        let diag1 = out1
            .column(diag_idx)
            .as_any()
            .downcast_ref::<StringArray>()
            .unwrap();
        let diag2 = out2
            .column(diag_idx)
            .as_any()
            .downcast_ref::<StringArray>()
            .unwrap();

        // Consistent mode must be deterministic across repeated applies.
        assert_eq!(diag1, diag2);
        // NULL diagnosis remains NULL.
        assert!(diag1.is_null(1));
        // Chained partition consistency: PedsCardio rows get Q21/Q22, AdultOnc rows get C50/C51.
        assert_eq!(dept1.value(0), "PedsCardio");
        assert!(diag1.value(0) == "Q21" || diag1.value(0) == "Q22");
        assert_eq!(dept1.value(2), "AdultOnc");
        assert!(diag1.value(2) == "C50" || diag1.value(2) == "C51");
        assert_eq!(dept1.value(3), "AdultOnc");
        assert!(diag1.value(3) == "C50" || diag1.value(3) == "C51");
    }

    #[tokio::test]
    async fn partitioned_categorical_profile_batch_enforces_max_partitions() {
        let table = TableId::new("dbo", "Encounters");
        let meta = TableMeta {
            id: table.clone(),
            columns: vec![
                col_meta(0, "department", LogicalType::Utf8, false),
                col_meta(1, "diagnosis_code", LogicalType::Utf8, false),
            ],
            primary_key: Vec::new(),
            foreign_keys: Vec::new(),
            estimated_rows: None,
            estimated_bytes: None,
        };
        let spec = PolicySpec {
            subsetting: None,
            virtual_foreign_keys: Vec::new(),
            id: "partitioned-cap".into(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![TablePolicy {
                mode: TableMode::DeIdentify,
                table,
                columns: vec![
                    ColumnPolicy::new("department", ColumnRule::Keep),
                    ColumnPolicy::new(
                        "diagnosis_code",
                        ColumnRule::Categorical {
                            max_categories: Some(64),
                            consistent: false,
                            key_ref: None,
                            consistent_with: None,
                            partition_by: vec!["department".into()],
                            max_partitions: Some(2),
                            differential_privacy: false,
                            dp_epsilon: None,
                            dp_min_category_count: None,
                        },
                    ),
                ],
                row_rules: Vec::new(),
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            }],
        };
        let cls = BTreeMap::from([
            ("department".to_owned(), ClassificationLabel::Public),
            ("diagnosis_code".to_owned(), ClassificationLabel::PhiQuasi),
        ]);
        let table_plan = PolicyCompiler::compile(&spec, &meta, &cls).expect("compile");
        let keys = test_keys().await;
        let mut transform = DeidTransform::from_plan(table_plan, &keys).await.unwrap();

        let schema = Arc::new(Schema::new(vec![
            Field::new("department", DataType::Utf8, false),
            Field::new("diagnosis_code", DataType::Utf8, false),
        ]));
        let batch = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(StringArray::from(vec!["DEPT_1", "DEPT_2", "DEPT_3"])),
                Arc::new(StringArray::from(vec!["DX_1", "DX_2", "DX_3"])),
            ],
        )
        .unwrap();

        let err = transform
            .profile_batch(&batch)
            .expect_err("3 partitions must fail when max_partitions = 2");
        assert!(
            matches!(
                err,
                DeidError::CategoricalPartitionLimitExceeded {
                    ref column,
                    max_partitions: 2,
                } if column == "diagnosis_code"
            ),
            "unexpected error: {err:?}"
        );
        let msg = err.to_string();
        assert!(msg.contains("diagnosis_code"));
        assert!(!msg.contains("DEPT_1"));
        assert!(!msg.contains("DX_1"));
    }

    #[tokio::test]
    #[expect(clippy::too_many_lines)]
    async fn dag_template_evaluates_siblings_before_dependents_and_preserves_column_order() {
        use unbak_policy::NullReferenceBehavior;

        let keys = test_keys().await;
        let table = TableId::new("dbo", "employees");
        // Schema intentionally places `work_email` and `summary` BEFORE `first_name` and `last_name`.
        let meta = TableMeta {
            id: table.clone(),
            columns: vec![
                col_meta(0, "employee_id", LogicalType::Int64, false),
                col_meta(1, "work_email", LogicalType::Utf8, true),
                col_meta(2, "summary", LogicalType::Utf8, true),
                col_meta(3, "first_name", LogicalType::Utf8, true),
                col_meta(4, "last_name", LogicalType::Utf8, true),
            ],
            primary_key: vec!["employee_id".to_owned()],
            foreign_keys: vec![],
            estimated_rows: None,
            estimated_bytes: None,
        };

        let policy = PolicySpec {
            subsetting: None,
            virtual_foreign_keys: Vec::new(),
            id: "pol-template-dag".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![TablePolicy {
                mode: unbak_policy::TableMode::DeIdentify,
                incremental: None,
                table: table.clone(),
                columns: vec![
                    ColumnPolicy::new("employee_id", ColumnRule::Drop),
                    ColumnPolicy::new(
                        "work_email",
                        ColumnRule::Template {
                            template: "{{ first_name | downcase }}.{{ last_name | downcase }}@example.test"
                                .to_owned(),
                            preserve_nulls: true,
                            on_null_reference: NullReferenceBehavior::Empty,
                        },
                    ),
                    ColumnPolicy::new(
                        "summary",
                        ColumnRule::Template {
                            template: "{{ first_name | slice: 0, 1 | upcase }}. {{ last_name }} <{{ work_email }}>".to_owned(),
                            preserve_nulls: true,
                            on_null_reference: NullReferenceBehavior::PropagateNull,
                        },
                    ),
                    ColumnPolicy::new(
                        "first_name",
                        ColumnRule::Fake {
                            key_ref: "k-fake".to_owned(),
                            kind: FakeKind::FirstName,
                            link_group: None,
                            consistent_with: None,
email_domain: None,
                        },
                    ),
                    ColumnPolicy::new(
                        "last_name",
                        ColumnRule::Fake {
                            key_ref: "k-fake".to_owned(),
                            kind: FakeKind::LastName,
                            link_group: None,
                            consistent_with: None,
email_domain: None,
                        },
                    ),
                ],
                row_rules: vec![],
                entity_binding: Some(EntityBinding {
                    table: table.clone(),
                    primary_entity: EntityType::Patient,
                    key_column: "employee_id".to_owned(),
                    link_entity: None,
                }),
                extra_entity_keys: BTreeMap::new(),
                where_filter: None,
            }],
        };

        let classifications = BTreeMap::from([
            ("employee_id".to_owned(), ClassificationLabel::PhiDirect),
            ("work_email".to_owned(), ClassificationLabel::PhiDirect),
            ("summary".to_owned(), ClassificationLabel::PhiDirect),
            ("first_name".to_owned(), ClassificationLabel::PhiDirect),
            ("last_name".to_owned(), ClassificationLabel::PhiDirect),
        ]);
        let plan = PolicyCompiler::compile(&policy, &meta, &classifications).expect("compile");
        // Verify original output column order is preserved.
        let out_names: Vec<&str> = plan
            .output_columns
            .iter()
            .map(|c| c.name.as_str())
            .collect();
        assert_eq!(
            out_names,
            vec!["work_email", "summary", "first_name", "last_name"]
        );
        // Verify evaluation_order evaluates first_name (2) and last_name (3) before work_email (0),
        // and work_email (0) before summary (1).
        let pos = |idx: usize| {
            plan.evaluation_order
                .iter()
                .position(|&v| v == idx)
                .unwrap()
        };
        assert!(pos(2) < pos(0));
        assert!(pos(3) < pos(0));
        assert!(pos(0) < pos(1));

        let transform = DeidTransform::from_plan(plan, &keys)
            .await
            .expect("from_plan");
        let schema = Arc::new(Schema::new(vec![
            Field::new("work_email", DataType::Utf8, true),
            Field::new("summary", DataType::Utf8, true),
            Field::new("first_name", DataType::Utf8, true),
            Field::new("last_name", DataType::Utf8, true),
            Field::new("employee_id", DataType::Int64, false),
        ]));
        let batch = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(StringArray::from(vec![
                    Some("orig1@real.invalid"),
                    None,
                    Some("orig3@real.invalid"),
                ])),
                Arc::new(StringArray::from(vec![Some("s1"), Some("s2"), Some("s3")])),
                Arc::new(StringArray::from(vec![Some("Alice"), Some("Bob"), None])),
                Arc::new(StringArray::from(vec![
                    Some("Smith"),
                    Some("Jones"),
                    Some("Taylor"),
                ])),
                Arc::new(Int64Array::from(vec![100_i64, 101, 102])),
            ],
        )
        .unwrap();

        let out = transform.apply_inner(&batch).expect("apply");
        assert_eq!(out.num_columns(), 4);
        assert_eq!(out.schema().field(0).name(), "work_email");
        assert_eq!(out.schema().field(1).name(), "summary");
        assert_eq!(out.schema().field(2).name(), "first_name");
        assert_eq!(out.schema().field(3).name(), "last_name");

        let emails = out
            .column(0)
            .as_any()
            .downcast_ref::<StringArray>()
            .unwrap();
        let summaries = out
            .column(1)
            .as_any()
            .downcast_ref::<StringArray>()
            .unwrap();
        let firsts = out
            .column(2)
            .as_any()
            .downcast_ref::<StringArray>()
            .unwrap();
        let lasts = out
            .column(3)
            .as_any()
            .downcast_ref::<StringArray>()
            .unwrap();

        // Row 0: work_email uses transformed first_name + last_name; summary uses transformed work_email.
        let expected_email_0 = format!(
            "{}.{}@example.test",
            firsts.value(0).to_lowercase(),
            lasts.value(0).to_lowercase()
        );
        assert_eq!(emails.value(0), expected_email_0);
        assert_ne!(emails.value(0), "alice.smith@example.test");
        let expected_summary_0 = format!(
            "{}. {} <{}>",
            firsts.value(0).chars().next().unwrap().to_uppercase(),
            lasts.value(0),
            expected_email_0
        );
        assert_eq!(summaries.value(0), expected_summary_0);

        // Row 1: work_email preserves NULL; summary has on_null_reference=PropagateNull so NULL propagates!
        assert!(emails.is_null(1));
        assert!(summaries.is_null(1));

        // Row 2: first_name is NULL; work_email has on_null_reference=Empty, summary has PropagateNull.
        assert!(firsts.is_null(2));
        assert_eq!(
            emails.value(2),
            format!(".{}@example.test", lasts.value(2).to_lowercase())
        );
        assert!(summaries.is_null(2));
    }

    #[tokio::test]
    #[expect(
        clippy::too_many_lines,
        clippy::cast_possible_wrap,
        clippy::cast_precision_loss,
        clippy::cast_possible_truncation
    )]
    async fn continuous_two_pass_linked_partitioned_and_consistent_end_to_end() {
        let keys = test_keys().await;
        let table = TableId::new("hr", "employees");
        let meta = TableMeta {
            id: table.clone(),
            columns: vec![
                col_meta(0, "emp_id", LogicalType::Int64, false),
                col_meta(1, "department", LogicalType::Utf8, false),
                col_meta(2, "salary", LogicalType::Float64, true),
                col_meta(
                    3,
                    "bonus",
                    LogicalType::Decimal {
                        precision: 10,
                        scale: 2,
                    },
                    true,
                ),
            ],
            primary_key: vec!["emp_id".to_owned()],
            foreign_keys: vec![],
            estimated_rows: None,
            estimated_bytes: None,
        };
        let policy = PolicySpec {
            id: "pol-cont-e2e".into(),
            virtual_foreign_keys: vec![],
            version: 1,
            environment: EnvironmentTag::LowerEnv,
            state: PolicyState::Approved,
            subsetting: None,
            tables: vec![TablePolicy {
                table: table.clone(),
                mode: unbak_policy::TableMode::DeIdentify,
                incremental: None,
                columns: vec![
                    ColumnPolicy::new("emp_id", ColumnRule::Keep),
                    ColumnPolicy::new("department", ColumnRule::Keep),
                    ColumnPolicy::new(
                        "salary",
                        ColumnRule::Continuous {
                            link_group: Some("comp_pair".into()),
                            partition_by: vec!["department".into()],
                            max_partitions: Some(64),
                            min: Some(unbak_policy::FiniteF64::new(30_000.0).unwrap()),
                            max: Some(unbak_policy::FiniteF64::new(300_000.0).unwrap()),
                            differential_privacy: false,
                            epsilon: None,
                            min_partition_size: None,
                            consistent: true,
                            key_ref: Some("k-fake".into()),
                            consistent_with: None,
                            preserve_nulls: true,
                        },
                    ),
                    ColumnPolicy::new(
                        "bonus",
                        ColumnRule::Continuous {
                            link_group: Some("comp_pair".into()),
                            partition_by: vec!["department".into()],
                            max_partitions: Some(64),
                            min: Some(unbak_policy::FiniteF64::new(0.0).unwrap()),
                            max: Some(unbak_policy::FiniteF64::new(80_000.0).unwrap()),
                            differential_privacy: false,
                            epsilon: None,
                            min_partition_size: None,
                            consistent: true,
                            key_ref: Some("k-fake".into()),
                            consistent_with: None,
                            preserve_nulls: true,
                        },
                    ),
                ],
                row_rules: vec![],
                entity_binding: Some(EntityBinding {
                    table: table.clone(),
                    primary_entity: EntityType::custom("employee").unwrap(),
                    key_column: "emp_id".into(),
                    link_entity: None,
                }),
                extra_entity_keys: BTreeMap::new(),
                where_filter: None,
            }],
        };
        let classifications = BTreeMap::from([
            ("emp_id".to_owned(), ClassificationLabel::Public),
            ("department".to_owned(), ClassificationLabel::Public),
            ("salary".to_owned(), ClassificationLabel::PhiQuasi),
            ("bonus".to_owned(), ClassificationLabel::PhiQuasi),
        ]);
        let plan = PolicyCompiler::compile(&policy, &meta, &classifications).expect("compile");
        let mut transform = DeidTransform::from_plan(plan, &keys)
            .await
            .expect("from_plan");
        assert!(transform.needs_continuous_profiling());
        assert!(transform.needs_categorical_profiling());

        let schema = Arc::new(Schema::new(vec![
            Field::new("emp_id", DataType::Int64, false),
            Field::new("department", DataType::Utf8, false),
            Field::new("salary", DataType::Float64, true),
            Field::new("bonus", DataType::Decimal128(10, 2), true),
        ]));

        let build_batch = |offset: i64, n: usize| -> RecordBatch {
            let mut emp_ids = Vec::with_capacity(n);
            let mut depts = Vec::with_capacity(n);
            let mut salaries = Vec::with_capacity(n);
            let mut bonuses = Vec::with_capacity(n);
            for i in 0..n {
                emp_ids.push(offset + i as i64);
                let is_eng = i.is_multiple_of(2);
                depts.push(if is_eng { "Engineering" } else { "Support" });
                if i.is_multiple_of(25) {
                    salaries.push(None);
                    bonuses.push(None);
                } else {
                    let t = (i % 40) as f64 - 20.0;
                    let base = if is_eng { 150_000.0 } else { 70_000.0 };
                    let sal = base + t * 1_200.0;
                    let bon = if is_eng { 20_000.0 } else { 6_000.0 } + t * 250.0;
                    salaries.push(Some(sal));
                    bonuses.push(Some((bon * 100.0).round() as i128));
                }
            }
            let bonus_arr = arrow_array::Decimal128Array::from(bonuses)
                .with_precision_and_scale(10, 2)
                .unwrap();
            RecordBatch::try_new(
                Arc::clone(&schema),
                vec![
                    Arc::new(Int64Array::from(emp_ids)),
                    Arc::new(StringArray::from(depts)),
                    Arc::new(arrow_array::Float64Array::from(salaries)),
                    Arc::new(bonus_arr),
                ],
            )
            .unwrap()
        };

        let b1 = build_batch(0, 400);
        let b2 = build_batch(400, 400);
        transform.profile_batch(&b1).expect("profile b1");
        transform.profile_batch(&b2).expect("profile b2");
        transform.finalize_continuous_profiles().expect("finalize");

        let out1 = transform.apply_inner(&b1).expect("apply b1");
        let out1_repeat = transform.apply_inner(&b1).expect("apply b1 repeat");

        let s1 = out1
            .column(2)
            .as_any()
            .downcast_ref::<arrow_array::Float64Array>()
            .unwrap();
        let s1_rep = out1_repeat
            .column(2)
            .as_any()
            .downcast_ref::<arrow_array::Float64Array>()
            .unwrap();
        let b_out = out1
            .column(3)
            .as_any()
            .downcast_ref::<arrow_array::Decimal128Array>()
            .unwrap();
        assert_eq!(b_out.data_type(), &DataType::Decimal128(10, 2));

        // Consistent determinism & null preservation + bounds + correlation check.
        let mut eng_s = Vec::new();
        let mut eng_b = Vec::new();
        let mut sup_s = Vec::new();
        for i in 0..400usize {
            if i.is_multiple_of(25) {
                assert!(s1.is_null(i));
                assert!(b_out.is_null(i));
                continue;
            }
            assert!(!s1.is_null(i));
            assert!(!b_out.is_null(i));
            assert_eq!(s1.value(i).to_bits(), s1_rep.value(i).to_bits());
            let sv = s1.value(i);
            let bv = b_out.value(i) as f64 / 100.0;
            assert!((30_000.0..=300_000.0).contains(&sv));
            assert!((0.0..=80_000.0).contains(&bv));
            if i.is_multiple_of(2) {
                eng_s.push(sv);
                eng_b.push(bv);
            } else {
                sup_s.push(sv);
            }
        }
        let mean_eng: f64 = eng_s.iter().sum::<f64>() / eng_s.len() as f64;
        let mean_sup: f64 = sup_s.iter().sum::<f64>() / sup_s.len() as f64;
        assert!(
            mean_eng > mean_sup + 40_000.0,
            "expected Engineering mean ({mean_eng}) >> Support mean ({mean_sup})"
        );
        // Check positive correlation in Engineering partition.
        let mb = eng_b.iter().sum::<f64>() / eng_b.len() as f64;
        let mut cov = 0.0;
        let mut vs = 0.0;
        let mut vb = 0.0;
        for (&x, &y) in eng_s.iter().zip(&eng_b) {
            cov += (x - mean_eng) * (y - mb);
            vs += (x - mean_eng).powi(2);
            vb += (y - mb).powi(2);
        }
        let r = cov / (vs * vb).sqrt();
        assert!(r > 0.7, "expected strong positive correlation, got r={r}");
    }

    #[tokio::test]
    #[expect(clippy::too_many_lines)]
    async fn partitioned_categorical_reuses_encoded_keys_across_columns_and_conditionals() {
        let table = TableId::new("dbo", "SharedPartitionEncounters");
        let meta = TableMeta {
            id: table.clone(),
            columns: vec![
                col_meta(0, "region", LogicalType::Utf8, false),
                col_meta(1, "dept", LogicalType::Utf8, false),
                col_meta(2, "flag", LogicalType::Utf8, false),
                col_meta(3, "cat_a", LogicalType::Utf8, true),
                col_meta(4, "cat_b", LogicalType::Utf8, true),
                col_meta(5, "cat_c", LogicalType::Utf8, true),
                col_meta(6, "cat_region_only", LogicalType::Utf8, true),
            ],
            primary_key: Vec::new(),
            foreign_keys: Vec::new(),
            estimated_rows: None,
            estimated_bytes: None,
        };
        let shared_rule = || ColumnRule::Categorical {
            max_categories: Some(64),
            consistent: true,
            key_ref: Some("k-fake".into()),
            consistent_with: None,
            partition_by: vec!["region".into(), "dept".into()],
            max_partitions: Some(32),
            differential_privacy: false,
            dp_epsilon: None,
            dp_min_category_count: None,
        };
        let spec = PolicySpec {
            subsetting: None,
            virtual_foreign_keys: Vec::new(),
            id: "shared-partition-cache".into(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![TablePolicy {
                mode: TableMode::DeIdentify,
                table,
                columns: vec![
                    ColumnPolicy::new("region", ColumnRule::Keep),
                    ColumnPolicy::new("dept", ColumnRule::Keep),
                    ColumnPolicy::new("flag", ColumnRule::Keep),
                    ColumnPolicy::new("cat_a", shared_rule()),
                    ColumnPolicy::new("cat_b", shared_rule()),
                    ColumnPolicy::new("cat_c", shared_rule()),
                    ColumnPolicy::new(
                        "cat_region_only",
                        ColumnRule::Categorical {
                            max_categories: Some(64),
                            consistent: true,
                            key_ref: Some("k-fake".into()),
                            consistent_with: None,
                            partition_by: vec!["region".into()],
                            max_partitions: Some(32),
                            differential_privacy: false,
                            dp_epsilon: None,
                            dp_min_category_count: None,
                        },
                    ),
                ],
                row_rules: vec![RowRule::ConditionalColumn {
                    when: RowPredicate::parse("flag = 'special'").expect("pred"),
                    column: "cat_a".into(),
                    rule: ColumnRule::Categorical {
                        max_categories: Some(64),
                        consistent: false,
                        key_ref: None,
                        consistent_with: None,
                        partition_by: vec!["region".into(), "dept".into()],
                        max_partitions: Some(32),
                        differential_privacy: false,
                        dp_epsilon: None,
                        dp_min_category_count: None,
                    },
                }],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            }],
        };

        let cls = BTreeMap::from([
            ("region".to_owned(), ClassificationLabel::Public),
            ("dept".to_owned(), ClassificationLabel::Public),
            ("flag".to_owned(), ClassificationLabel::Public),
            ("cat_a".to_owned(), ClassificationLabel::PhiQuasi),
            ("cat_b".to_owned(), ClassificationLabel::PhiQuasi),
            ("cat_c".to_owned(), ClassificationLabel::PhiQuasi),
            ("cat_region_only".to_owned(), ClassificationLabel::PhiQuasi),
        ]);
        let table_plan = PolicyCompiler::compile(&spec, &meta, &cls).expect("compile");
        let keys = test_keys().await;
        let mut transform = DeidTransform::from_plan(table_plan, &keys).await.unwrap();

        let schema = Arc::new(Schema::new(vec![
            Field::new("region", DataType::Utf8, false),
            Field::new("dept", DataType::Utf8, false),
            Field::new("flag", DataType::Utf8, false),
            Field::new("cat_a", DataType::Utf8, true),
            Field::new("cat_b", DataType::Utf8, true),
            Field::new("cat_c", DataType::Utf8, true),
            Field::new("cat_region_only", DataType::Utf8, true),
        ]));
        let batch = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(StringArray::from(vec!["East", "East", "West", "West"])),
                Arc::new(StringArray::from(vec!["Cardio", "Cardio", "Onc", "Onc"])),
                Arc::new(StringArray::from(vec![
                    "normal", "special", "normal", "special",
                ])),
                Arc::new(StringArray::from(vec![
                    Some("A1"),
                    Some("A2"),
                    Some("A3"),
                    None,
                ])),
                Arc::new(StringArray::from(vec![
                    Some("B1"),
                    None,
                    Some("B2"),
                    Some("B3"),
                ])),
                Arc::new(StringArray::from(vec![
                    Some("C1"),
                    Some("C2"),
                    Some("C3"),
                    Some("C4"),
                ])),
                Arc::new(StringArray::from(vec![
                    Some("R1"),
                    Some("R2"),
                    Some("R3"),
                    Some("R4"),
                ])),
            ],
        )
        .unwrap();

        let pass1_stats = transform.profile_batch_with_stats(&batch).expect("profile");
        assert_eq!(
            pass1_stats.partition_key_encodes, 2,
            "Pass 1 must encode once per unique partition_by tuple (2 groups across 4 columns)"
        );
        transform.finalize_categorical_profiles().expect("finalize");

        let (out, pass2_stats) = transform.apply_inner_with_stats(&batch).expect("apply");
        assert_eq!(
            pass2_stats.partition_key_encodes, 2,
            "Pass 2 must encode once per unique partition_by tuple across all columns and conditional slices"
        );
        assert_eq!(out.num_rows(), 4);
        assert!(out.column(3).is_null(3));
        assert!(out.column(4).is_null(1));
    }

    #[tokio::test]
    #[expect(clippy::too_many_lines)]
    async fn event_timestamps_reuses_shared_encoded_partition_keys_across_pass1_and_pass2() {
        let table = TableId::new("dbo", "SharedEventTsPartitionCache");
        let meta = TableMeta {
            id: table.clone(),
            columns: vec![
                col_meta(0, "region", LogicalType::Utf8, false),
                col_meta(1, "dept", LogicalType::Utf8, false),
                col_meta(2, "diagnosis", LogicalType::Utf8, true),
                col_meta(3, "admitted_at", LogicalType::TimestampMicrosecond, true),
                col_meta(4, "triage_at", LogicalType::TimestampMicrosecond, true),
                col_meta(5, "discharged_at", LogicalType::TimestampMicrosecond, true),
                col_meta(6, "audit_at", LogicalType::TimestampMicrosecond, true),
            ],
            primary_key: Vec::new(),
            foreign_keys: Vec::new(),
            estimated_rows: None,
            estimated_bytes: None,
        };
        let shared_part = vec!["region".to_owned(), "dept".to_owned()];
        let spec = PolicySpec {
            subsetting: None,
            virtual_foreign_keys: Vec::new(),
            id: "shared-event-ts-partition-cache".into(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![TablePolicy {
                mode: TableMode::DeIdentify,
                table,
                columns: vec![
                    ColumnPolicy::new("region", ColumnRule::Keep),
                    ColumnPolicy::new("dept", ColumnRule::Keep),
                    ColumnPolicy::new(
                        "diagnosis",
                        ColumnRule::Categorical {
                            max_categories: Some(64),
                            consistent: false,
                            key_ref: None,
                            consistent_with: None,
                            partition_by: shared_part.clone(),
                            max_partitions: Some(32),
                            differential_privacy: false,
                            dp_epsilon: None,
                            dp_min_category_count: None,
                        },
                    ),
                    ColumnPolicy::new(
                        "admitted_at",
                        ColumnRule::EventTimestamps {
                            sequence_group: Some("encounter".into()),
                            sequence_order: Some(1),
                            partition_by: shared_part.clone(),
                            max_partitions: Some(32),
                            consistent: false,
                            key_ref: None,
                            consistent_with: None,
                            preserve_nulls: true,
                        },
                    ),
                    ColumnPolicy::new(
                        "triage_at",
                        ColumnRule::EventTimestamps {
                            sequence_group: Some("encounter".into()),
                            sequence_order: Some(2),
                            partition_by: shared_part.clone(),
                            max_partitions: Some(32),
                            consistent: false,
                            key_ref: None,
                            consistent_with: None,
                            preserve_nulls: true,
                        },
                    ),
                    ColumnPolicy::new(
                        "discharged_at",
                        ColumnRule::EventTimestamps {
                            sequence_group: Some("encounter".into()),
                            sequence_order: Some(3),
                            partition_by: shared_part,
                            max_partitions: Some(32),
                            consistent: false,
                            key_ref: None,
                            consistent_with: None,
                            preserve_nulls: true,
                        },
                    ),
                    ColumnPolicy::new(
                        "audit_at",
                        ColumnRule::EventTimestamps {
                            sequence_group: None,
                            sequence_order: None,
                            partition_by: vec!["region".into()],
                            max_partitions: Some(32),
                            consistent: false,
                            key_ref: None,
                            consistent_with: None,
                            preserve_nulls: true,
                        },
                    ),
                ],
                row_rules: Vec::new(),
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            }],
        };

        let cls = BTreeMap::from([
            ("region".to_owned(), ClassificationLabel::Public),
            ("dept".to_owned(), ClassificationLabel::Public),
            ("diagnosis".to_owned(), ClassificationLabel::PhiQuasi),
            ("admitted_at".to_owned(), ClassificationLabel::PhiQuasi),
            ("triage_at".to_owned(), ClassificationLabel::PhiQuasi),
            ("discharged_at".to_owned(), ClassificationLabel::PhiQuasi),
            ("audit_at".to_owned(), ClassificationLabel::PhiQuasi),
        ]);
        let table_plan = PolicyCompiler::compile(&spec, &meta, &cls).expect("compile");
        let keys = test_keys().await;
        let mut transform = DeidTransform::from_plan(table_plan, &keys).await.unwrap();

        let ts_type = DataType::Timestamp(arrow_schema::TimeUnit::Microsecond, None);
        let schema = Arc::new(Schema::new(vec![
            Field::new("region", DataType::Utf8, false),
            Field::new("dept", DataType::Utf8, false),
            Field::new("diagnosis", DataType::Utf8, true),
            Field::new("admitted_at", ts_type.clone(), true),
            Field::new("triage_at", ts_type.clone(), true),
            Field::new("discharged_at", ts_type.clone(), true),
            Field::new("audit_at", ts_type, true),
        ]));
        let base: i64 = 1_735_689_600_000_000;
        let batch = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(StringArray::from(vec!["East", "East", "West", "West"])),
                Arc::new(StringArray::from(vec!["ED", "ED", "ICU", "ICU"])),
                Arc::new(StringArray::from(vec![
                    Some("D1"),
                    Some("D2"),
                    Some("D3"),
                    Some("D4"),
                ])),
                Arc::new(arrow_array::TimestampMicrosecondArray::from(vec![
                    Some(base),
                    Some(base + 3_600_000_000),
                    Some(base + 7_200_000_000),
                    None,
                ])),
                Arc::new(arrow_array::TimestampMicrosecondArray::from(vec![
                    Some(base + 600_000_000),
                    Some(base + 4_200_000_000),
                    Some(base + 7_800_000_000),
                    None,
                ])),
                Arc::new(arrow_array::TimestampMicrosecondArray::from(vec![
                    Some(base + 1_800_000_000),
                    Some(base + 5_400_000_000),
                    Some(base + 9_000_000_000),
                    None,
                ])),
                Arc::new(arrow_array::TimestampMicrosecondArray::from(vec![
                    Some(base + 100_000_000),
                    Some(base + 200_000_000),
                    Some(base + 300_000_000),
                    Some(base + 400_000_000),
                ])),
            ],
        )
        .unwrap();

        let pass1_stats = transform.profile_batch_with_stats(&batch).expect("profile");
        assert_eq!(
            pass1_stats.partition_key_encodes, 2,
            "Pass 1 must reuse encoded_partitions_cache across categorical and event_timestamps (2 unique partition_by tuples)"
        );
        transform.finalize_categorical_profiles().expect("finalize");

        let (out, pass2_stats) = transform.apply_inner_with_stats(&batch).expect("apply");
        assert_eq!(
            pass2_stats.partition_key_encodes, 2,
            "Pass 2 must share encoded partition keys across categorical and all 3 event_timestamps stages"
        );
        assert_eq!(out.num_rows(), 4);
        assert!(out.column(3).is_null(3));
        assert!(out.column(4).is_null(3));
        assert!(out.column(5).is_null(3));
        let a0 = out
            .column(3)
            .as_any()
            .downcast_ref::<arrow_array::TimestampMicrosecondArray>()
            .unwrap();
        let a1 = out
            .column(4)
            .as_any()
            .downcast_ref::<arrow_array::TimestampMicrosecondArray>()
            .unwrap();
        let a2 = out
            .column(5)
            .as_any()
            .downcast_ref::<arrow_array::TimestampMicrosecondArray>()
            .unwrap();
        for row in 0..3 {
            assert!(a0.value(row) <= a1.value(row));
            assert!(a1.value(row) <= a2.value(row));
        }
    }

    #[tokio::test]
    async fn partitioned_categorical_single_pass_fallback_separates_raw_and_evaluated_keys() {
        let table = TableId::new("dbo", "FallbackPartitionEncounters");
        let meta = TableMeta {
            id: table.clone(),
            columns: vec![
                col_meta(0, "dept", LogicalType::Utf8, false),
                col_meta(1, "diag", LogicalType::Utf8, true),
            ],
            primary_key: Vec::new(),
            foreign_keys: Vec::new(),
            estimated_rows: None,
            estimated_bytes: None,
        };
        let spec = PolicySpec {
            subsetting: None,
            virtual_foreign_keys: Vec::new(),
            id: "fallback-partition-separation".into(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![TablePolicy {
                mode: TableMode::DeIdentify,
                table,
                columns: vec![
                    ColumnPolicy::new(
                        "dept",
                        ColumnRule::Categorical {
                            max_categories: Some(64),
                            consistent: true,
                            key_ref: Some("k-fake".into()),
                            consistent_with: None,
                            partition_by: Vec::new(),
                            max_partitions: None,
                            differential_privacy: false,
                            dp_epsilon: None,
                            dp_min_category_count: None,
                        },
                    ),
                    ColumnPolicy::new(
                        "diag",
                        ColumnRule::Categorical {
                            max_categories: Some(64),
                            consistent: true,
                            key_ref: Some("k-fake".into()),
                            consistent_with: None,
                            partition_by: vec!["dept".into()],
                            max_partitions: Some(16),
                            differential_privacy: false,
                            dp_epsilon: None,
                            dp_min_category_count: None,
                        },
                    ),
                ],
                row_rules: Vec::new(),
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            }],
        };
        let cls = BTreeMap::from([
            ("dept".to_owned(), ClassificationLabel::PhiQuasi),
            ("diag".to_owned(), ClassificationLabel::PhiQuasi),
        ]);
        let table_plan = PolicyCompiler::compile(&spec, &meta, &cls).expect("compile");
        let keys = test_keys().await;
        // Intentionally skip profile_batch / finalize_categorical_profiles to exercise single-pass fallback.
        let transform = DeidTransform::from_plan(table_plan, &keys).await.unwrap();

        let schema = Arc::new(Schema::new(vec![
            Field::new("dept", DataType::Utf8, false),
            Field::new("diag", DataType::Utf8, true),
        ]));
        let batch = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(StringArray::from(vec!["Cardio", "Onc"])),
                Arc::new(StringArray::from(vec![Some("I10"), Some("C50")])),
            ],
        )
        .unwrap();

        let (out, stats) = transform.apply_inner_with_stats(&batch).expect("apply");
        // Single-pass fallback encodes raw ("dept", false) for profiling and evaluated ("dept", true) for resampling.
        assert_eq!(stats.partition_key_encodes, 2);
        let out_dept = out
            .column(0)
            .as_any()
            .downcast_ref::<StringArray>()
            .unwrap();
        let out_diag = out
            .column(1)
            .as_any()
            .downcast_ref::<StringArray>()
            .unwrap();
        // Each row's diagnosis must come from the partition bucket matching its evaluated department.
        for row in 0..out.num_rows() {
            match out_dept.value(row) {
                "Cardio" => assert_eq!(out_diag.value(row), "I10"),
                "Onc" => assert_eq!(out_diag.value(row), "C50"),
                other => panic!("unexpected evaluated dept {other}"),
            }
        }
    }

    #[tokio::test]
    #[expect(clippy::too_many_lines)]
    async fn partitioned_categorical_resolves_evaluated_output_and_hidden_input_partition_by() {
        let table = TableId::new("dbo", "MixedPartitionEncounters");
        let meta = TableMeta {
            id: table.clone(),
            columns: vec![
                col_meta(0, "hidden_band", LogicalType::Utf8, false),
                col_meta(1, "dept", LogicalType::Utf8, false),
                col_meta(2, "diag", LogicalType::Utf8, true),
            ],
            primary_key: Vec::new(),
            foreign_keys: Vec::new(),
            estimated_rows: None,
            estimated_bytes: None,
        };
        let spec = PolicySpec {
            subsetting: None,
            virtual_foreign_keys: Vec::new(),
            id: "mixed-partition-by".into(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![TablePolicy {
                mode: TableMode::DeIdentify,
                table,
                columns: vec![
                    ColumnPolicy::new(
                        "dept",
                        ColumnRule::Categorical {
                            max_categories: Some(64),
                            consistent: true,
                            key_ref: Some("k-fake".into()),
                            consistent_with: None,
                            partition_by: Vec::new(),
                            max_partitions: None,
                            differential_privacy: false,
                            dp_epsilon: None,
                            dp_min_category_count: None,
                        },
                    ),
                    ColumnPolicy::new(
                        "diag",
                        ColumnRule::Categorical {
                            max_categories: Some(64),
                            consistent: true,
                            key_ref: Some("k-fake".into()),
                            consistent_with: None,
                            partition_by: vec!["dept".into(), "hidden_band".into()],
                            max_partitions: Some(16),
                            differential_privacy: false,
                            dp_epsilon: None,
                            dp_min_category_count: None,
                        },
                    ),
                ],
                row_rules: Vec::new(),
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            }],
        };
        let cls = BTreeMap::from([
            ("hidden_band".to_owned(), ClassificationLabel::PhiQuasi),
            ("dept".to_owned(), ClassificationLabel::PhiQuasi),
            ("diag".to_owned(), ClassificationLabel::PhiQuasi),
        ]);
        let table_plan = PolicyCompiler::compile(&spec, &meta, &cls).expect("compile");
        assert!(table_plan.hidden_columns.iter().any(|c| c == "hidden_band"));
        let transform = DeidTransform::from_plan(table_plan, &test_keys().await)
            .await
            .unwrap();

        let raw_bands = ["A", "A", "B", "B"];
        let batch = RecordBatch::try_new(
            Arc::new(Schema::new(vec![
                Field::new("hidden_band", DataType::Utf8, false),
                Field::new("dept", DataType::Utf8, false),
                Field::new("diag", DataType::Utf8, true),
            ])),
            vec![
                Arc::new(StringArray::from(raw_bands.to_vec())),
                Arc::new(StringArray::from(vec!["Cardio", "Onc", "Cardio", "Onc"])),
                Arc::new(StringArray::from(vec![
                    "A-Cardio", "A-Onc", "B-Cardio", "B-Onc",
                ])),
            ],
        )
        .unwrap();

        let (out, stats) = transform.apply_inner_with_stats(&batch).expect("apply");
        assert_eq!(out.num_columns(), 2);
        assert!(out.schema().index_of("hidden_band").is_err());
        assert_eq!(stats.partition_key_encodes, 2);

        let col_str = |idx| {
            out.column(idx)
                .as_any()
                .downcast_ref::<StringArray>()
                .unwrap()
        };
        let (out_dept, out_diag) = (col_str(0), col_str(1));
        for (row, band) in raw_bands.iter().enumerate() {
            assert_eq!(
                out_diag.value(row),
                format!("{band}-{}", out_dept.value(row))
            );
        }
    }

    #[tokio::test]
    #[expect(clippy::too_many_lines)]
    async fn output_name_renames_output_batch_schema_and_reports_lineage_mapping() {
        let meta = TableMeta {
            id: TableId::new("dbo", "Patients"),
            columns: vec![
                col_meta(0, "PatID", LogicalType::Int64, false),
                col_meta(1, "DOB_Dt", LogicalType::Date32, true),
                col_meta(2, "Status", LogicalType::Utf8, true),
            ],
            primary_key: vec!["PatID".to_owned()],
            foreign_keys: Vec::new(),
            estimated_rows: Some(2),
            estimated_bytes: None,
        };
        let spec = PolicySpec {
            id: "pol-deid-alias".to_owned(),
            version: 1,
            environment: EnvironmentTag::LowerEnv,
            state: PolicyState::Approved,
            subsetting: None,
            virtual_foreign_keys: Vec::new(),
            tables: vec![TablePolicy {
                table: meta.id.clone(),
                mode: unbak_policy::TableMode::DeIdentify,
                columns: vec![
                    ColumnPolicy::new("PatID", ColumnRule::Keep).with_output_name("patient_id"),
                    ColumnPolicy::new(
                        "DOB_Dt",
                        ColumnRule::DateShift {
                            key_ref: "k-shift".to_owned(),
                            max_days: 30,
                            generalize_over_89: false,
                            entity_type: None,
                            consistent_with: None,
                        },
                    )
                    .with_output_name("birth_date"),
                ],
                row_rules: vec![RowRule::ExcludeWhen(
                    RowPredicate::parse("Status = 'deleted'").expect("predicate"),
                )],
                entity_binding: Some(EntityBinding {
                    table: meta.id.clone(),
                    primary_entity: EntityType::Patient,
                    key_column: "PatID".to_owned(),
                    link_entity: None,
                }),
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            }],
        };
        let cls = BTreeMap::from([
            ("PatID".to_owned(), ClassificationLabel::Public),
            ("DOB_Dt".to_owned(), ClassificationLabel::PhiQuasi),
        ]);
        let plan = PolicyCompiler::compile(&spec, &meta, &cls).expect("compile");
        assert_eq!(plan.hidden_columns, vec!["Status".to_owned()]);

        let transform = DeidTransform::from_plan(plan, &test_keys().await)
            .await
            .expect("transform");

        // Lineage mapping emits only non-hidden output columns with their aliases.
        assert_eq!(
            transform.column_lineage_mapping(),
            vec![
                ("PatID".to_owned(), "patient_id".to_owned()),
                ("DOB_Dt".to_owned(), "birth_date".to_owned()),
            ]
        );

        let batch = RecordBatch::try_new(
            Arc::new(Schema::new(vec![
                Field::new("PatID", DataType::Int64, false),
                Field::new("DOB_Dt", DataType::Date32, true),
                Field::new("Status", DataType::Utf8, true),
            ])),
            vec![
                Arc::new(Int64Array::from(vec![101, 102])),
                Arc::new(Date32Array::from(vec![Some(10_000), Some(10_500)])),
                Arc::new(StringArray::from(vec![Some("active"), Some("deleted")])),
            ],
        )
        .expect("batch");

        let out = transform.apply(batch).expect("apply");
        assert_eq!(out.num_rows(), 1);
        let out_schema = out.schema();
        let out_fields: Vec<&str> = out_schema
            .fields()
            .iter()
            .map(|f| f.name().as_str())
            .collect();
        assert_eq!(out_fields, vec!["patient_id", "birth_date"]);
        assert_eq!(
            out_schema
                .field(0)
                .metadata()
                .get(unbak_types::SOURCE_COLUMN_METADATA_KEY)
                .map(String::as_str),
            Some("PatID")
        );
        assert_eq!(
            out_schema
                .field(1)
                .metadata()
                .get(unbak_types::SOURCE_COLUMN_METADATA_KEY)
                .map(String::as_str),
            Some("DOB_Dt")
        );
    }

    #[tokio::test]
    #[expect(clippy::too_many_lines)]
    async fn partitioned_continuous_and_categorical_share_encoded_partitions_cache() {
        use arrow_array::Float64Array;
        use unbak_policy::FiniteF64;

        let table = TableId::new("dbo", "SharedPartitionCache");
        let meta = TableMeta {
            id: table.clone(),
            columns: vec![
                col_meta(0, "region", LogicalType::Utf8, false),
                col_meta(1, "dept", LogicalType::Utf8, false),
                col_meta(2, "cat_a", LogicalType::Utf8, true),
                col_meta(3, "salary", LogicalType::Float64, true),
                col_meta(4, "bonus", LogicalType::Float64, true),
                col_meta(5, "age", LogicalType::Int64, true),
                col_meta(6, "score", LogicalType::Float64, true),
            ],
            primary_key: Vec::new(),
            foreign_keys: Vec::new(),
            estimated_rows: None,
            estimated_bytes: None,
        };
        let spec = PolicySpec {
            subsetting: None,
            virtual_foreign_keys: Vec::new(),
            id: "shared-continuous-categorical-cache".into(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![TablePolicy {
                mode: TableMode::DeIdentify,
                table,
                columns: vec![
                    ColumnPolicy::new("region", ColumnRule::Keep),
                    ColumnPolicy::new("dept", ColumnRule::Keep),
                    ColumnPolicy::new(
                        "cat_a",
                        ColumnRule::Categorical {
                            max_categories: Some(64),
                            consistent: false,
                            key_ref: None,
                            consistent_with: None,
                            partition_by: vec!["region".into(), "dept".into()],
                            max_partitions: Some(32),
                            differential_privacy: false,
                            dp_epsilon: None,
                            dp_min_category_count: None,
                        },
                    ),
                    ColumnPolicy::new(
                        "salary",
                        ColumnRule::Continuous {
                            link_group: Some("comp".into()),
                            partition_by: vec!["region".into(), "dept".into()],
                            max_partitions: Some(32),
                            min: Some(FiniteF64::new(0.0).unwrap()),
                            max: Some(FiniteF64::new(500_000.0).unwrap()),
                            differential_privacy: false,
                            epsilon: None,
                            min_partition_size: None,
                            consistent: false,
                            key_ref: None,
                            consistent_with: None,
                            preserve_nulls: true,
                        },
                    ),
                    ColumnPolicy::new(
                        "bonus",
                        ColumnRule::Continuous {
                            link_group: Some("comp".into()),
                            partition_by: vec!["region".into(), "dept".into()],
                            max_partitions: Some(32),
                            min: Some(FiniteF64::new(0.0).unwrap()),
                            max: Some(FiniteF64::new(100_000.0).unwrap()),
                            differential_privacy: false,
                            epsilon: None,
                            min_partition_size: None,
                            consistent: false,
                            key_ref: None,
                            consistent_with: None,
                            preserve_nulls: true,
                        },
                    ),
                    ColumnPolicy::new(
                        "age",
                        ColumnRule::Continuous {
                            link_group: None,
                            partition_by: vec!["region".into(), "dept".into()],
                            max_partitions: Some(32),
                            min: Some(FiniteF64::new(18.0).unwrap()),
                            max: Some(FiniteF64::new(100.0).unwrap()),
                            differential_privacy: false,
                            epsilon: None,
                            min_partition_size: None,
                            consistent: false,
                            key_ref: None,
                            consistent_with: None,
                            preserve_nulls: true,
                        },
                    ),
                    ColumnPolicy::new(
                        "score",
                        ColumnRule::Continuous {
                            link_group: None,
                            partition_by: vec!["region".into()],
                            max_partitions: Some(32),
                            min: Some(FiniteF64::new(0.0).unwrap()),
                            max: Some(FiniteF64::new(100.0).unwrap()),
                            differential_privacy: false,
                            epsilon: None,
                            min_partition_size: None,
                            consistent: false,
                            key_ref: None,
                            consistent_with: None,
                            preserve_nulls: true,
                        },
                    ),
                ],
                row_rules: Vec::new(),
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            }],
        };

        let cls = BTreeMap::from([
            ("region".to_owned(), ClassificationLabel::Public),
            ("dept".to_owned(), ClassificationLabel::Public),
            ("cat_a".to_owned(), ClassificationLabel::PhiQuasi),
            ("salary".to_owned(), ClassificationLabel::PhiQuasi),
            ("bonus".to_owned(), ClassificationLabel::PhiQuasi),
            ("age".to_owned(), ClassificationLabel::PhiQuasi),
            ("score".to_owned(), ClassificationLabel::PhiQuasi),
        ]);
        let table_plan = PolicyCompiler::compile(&spec, &meta, &cls).expect("compile");
        let keys = test_keys().await;
        let mut transform = DeidTransform::from_plan(table_plan, &keys).await.unwrap();

        let batch = RecordBatch::try_new(
            Arc::new(Schema::new(vec![
                Field::new("region", DataType::Utf8, false),
                Field::new("dept", DataType::Utf8, false),
                Field::new("cat_a", DataType::Utf8, true),
                Field::new("salary", DataType::Float64, true),
                Field::new("bonus", DataType::Float64, true),
                Field::new("age", DataType::Int64, true),
                Field::new("score", DataType::Float64, true),
            ])),
            vec![
                Arc::new(StringArray::from(vec!["East", "East", "West", "West"])),
                Arc::new(StringArray::from(vec!["Cardio", "Cardio", "Onc", "Onc"])),
                Arc::new(StringArray::from(vec![
                    Some("A1"),
                    Some("A2"),
                    Some("A3"),
                    None,
                ])),
                Arc::new(Float64Array::from(vec![
                    Some(100_000.0),
                    Some(120_000.0),
                    Some(90_000.0),
                    None,
                ])),
                Arc::new(Float64Array::from(vec![
                    Some(10_000.0),
                    Some(12_000.0),
                    Some(9_000.0),
                    None,
                ])),
                Arc::new(Int64Array::from(vec![Some(30), Some(40), None, Some(50)])),
                Arc::new(Float64Array::from(vec![
                    Some(80.0),
                    Some(90.0),
                    Some(70.0),
                    Some(60.0),
                ])),
            ],
        )
        .unwrap();

        let pass1_stats = transform.profile_batch_with_stats(&batch).expect("profile");
        assert_eq!(
            pass1_stats.partition_key_encodes, 2,
            "Pass 1 must encode once per unique partition_by tuple across both categorical and continuous profilers"
        );
        transform.finalize_continuous_profiles().expect("finalize");

        let out = transform.apply(batch).expect("apply");
        assert_eq!(out.num_rows(), 4);
        assert!(out.column(3).is_null(3));
        assert!(out.column(4).is_null(3));
        assert!(out.column(5).is_null(2));
    }

    #[tokio::test]
    #[expect(clippy::too_many_lines)]
    async fn geo_two_pass_transform_resamples_paired_columns_consistently() {
        use arrow_array::Float64Array;

        let table = TableId::new("public", "patients");
        let meta = TableMeta {
            id: table.clone(),
            columns: vec![
                col_meta(0, "patient_id", LogicalType::Utf8, false),
                col_meta(1, "home_lat", LogicalType::Float64, true),
                col_meta(2, "home_lon", LogicalType::Float64, true),
            ],
            primary_key: vec!["patient_id".into()],
            foreign_keys: Vec::new(),
            estimated_rows: Some(25),
            estimated_bytes: None,
        };
        let spec = PolicySpec {
            subsetting: None,
            virtual_foreign_keys: Vec::new(),
            id: "geo-transform-test".into(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![TablePolicy {
                table: table.clone(),
                mode: TableMode::DeIdentify,
                columns: vec![
                    ColumnPolicy::new("patient_id", ColumnRule::Keep),
                    ColumnPolicy::new(
                        "home_lat",
                        ColumnRule::Geo {
                            role: GeoRole::Latitude,
                            geo_group: "patient_home".into(),
                            grid_size_km: unbak_policy::FiniteF64::new(4.9).unwrap(),
                            min_cell_count: 15,
                            consistent: true,
                            key_ref: Some("k-fake".into()),
                            consistent_with: None,
                            preserve_nulls: true,
                        },
                    ),
                    ColumnPolicy::new(
                        "home_lon",
                        ColumnRule::Geo {
                            role: GeoRole::Longitude,
                            geo_group: "patient_home".into(),
                            grid_size_km: unbak_policy::FiniteF64::new(4.9).unwrap(),
                            min_cell_count: 15,
                            consistent: true,
                            key_ref: Some("k-fake".into()),
                            consistent_with: None,
                            preserve_nulls: true,
                        },
                    ),
                ],
                row_rules: Vec::new(),
                entity_binding: Some(EntityBinding {
                    table,
                    primary_entity: EntityType::Patient,
                    key_column: "patient_id".into(),
                    link_entity: None,
                }),
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: None,
            }],
        };
        let cls = BTreeMap::from([
            ("patient_id".to_owned(), ClassificationLabel::Public),
            ("home_lat".to_owned(), ClassificationLabel::PhiDirect),
            ("home_lon".to_owned(), ClassificationLabel::PhiDirect),
        ]);
        let table_plan = PolicyCompiler::compile(&spec, &meta, &cls).expect("compile");
        let mut transform = DeidTransform::from_plan(table_plan, &test_keys().await)
            .await
            .unwrap();
        assert!(transform.needs_categorical_profiling());
        assert!(transform.needs_geo_profiling());

        let mut ids = Vec::new();
        let mut lats = Vec::new();
        let mut lons = Vec::new();
        for i in 0..18 {
            ids.push(format!("p-{i}"));
            lats.push(Some(37.7749 + f64::from(i) * 0.0001));
            lons.push(Some(-122.4194 + f64::from(i) * 0.0001));
        }
        // Sparse rural outlier
        ids.push("p-sparse".into());
        lats.push(Some(37.6500));
        lons.push(Some(-122.4700));
        // Paired NULL (lat is null, lon is non-null -> both must become NULL)
        ids.push("p-null".into());
        lats.push(None);
        lons.push(Some(-122.4194));

        let batch = RecordBatch::try_new(
            Arc::new(Schema::new(vec![
                Field::new("patient_id", DataType::Utf8, false),
                Field::new("home_lat", DataType::Float64, true),
                Field::new("home_lon", DataType::Float64, true),
            ])),
            vec![
                Arc::new(StringArray::from(ids)),
                Arc::new(Float64Array::from(lats)),
                Arc::new(Float64Array::from(lons)),
            ],
        )
        .unwrap();

        transform.profile_batch(&batch).expect("profile");
        transform.finalize_categorical_profiles().expect("finalize");
        assert_eq!(transform.geo_profiles().len(), 1);
        assert_eq!(
            transform
                .geo_profiles()
                .get("patient_home")
                .unwrap()
                .qualifying_cell_count(),
            1
        );

        let out1 = transform.apply(batch.clone()).expect("apply 1");
        let out2 = transform.apply(batch).expect("apply 2");
        assert_eq!(out1, out2);

        let out_lats = out1
            .column(1)
            .as_any()
            .downcast_ref::<Float64Array>()
            .unwrap();
        let out_lons = out1
            .column(2)
            .as_any()
            .downcast_ref::<Float64Array>()
            .unwrap();
        assert!(out_lats.is_null(19));
        assert!(out_lons.is_null(19));
        // Sparse row (index 18) must be resampled inside the dense SF cell bounds.
        let dense_bounds = transform
            .geo_profiles()
            .get("patient_home")
            .unwrap()
            .resolve_point(37.7749, -122.4194)
            .unwrap()
            .target_bounds;
        assert!(out_lats.value(18) >= dense_bounds.lat_min);
        assert!(out_lats.value(18) <= dense_bounds.lat_max);
        assert!(out_lons.value(18) >= dense_bounds.lon_min);
        assert!(out_lons.value(18) <= dense_bounds.lon_max);
    }

    #[test]
    fn bisect_array_map_skips_reexecution_for_single_element() {
        let flat: ArrayRef = Arc::new(StringArray::from(vec!["bad"]));
        let helper = RecordBatch::try_new(
            Arc::new(Schema::new(vec![Field::new("id", DataType::Int64, false)])),
            vec![Arc::new(Int64Array::from(vec![1_i64]))],
        )
        .unwrap();
        let mut calls = 0_usize;
        let out = bisect_array_map_error_recovery(
            "tags",
            &flat,
            &helper,
            &DataType::Utf8,
            ParseErrorFallback::Redact,
            DeidError::ParseError {
                column: "tags".to_owned(),
                format: "json",
                row_index: 0,
            },
            |_vals, _helper| {
                calls += 1;
                Ok(Arc::clone(&flat))
            },
        )
        .expect("single-element fallback");
        assert_eq!(calls, 0, "single element must not be re-executed");
        let arr = out.as_any().downcast_ref::<StringArray>().unwrap();
        assert_eq!(arr.value(0), "***");
    }

    #[test]
    fn bisect_array_map_isolates_single_error_logarithmically_and_bounds_all_failing() {
        let n = 64_usize;
        let vals: Vec<String> = (0..n)
            .map(|i| {
                if i == 41 {
                    "BAD".to_owned()
                } else {
                    format!("ok-{i}")
                }
            })
            .collect();
        let flat: ArrayRef = Arc::new(StringArray::from(vals));
        let helper = RecordBatch::try_new(
            Arc::new(Schema::new(vec![Field::new("id", DataType::Int64, false)])),
            vec![Arc::new(Int64Array::from(
                (0..i64::try_from(n).unwrap()).collect::<Vec<_>>(),
            ))],
        )
        .unwrap();

        let mut calls = 0_usize;
        let out = bisect_array_map_error_recovery(
            "tags",
            &flat,
            &helper,
            &DataType::Utf8,
            ParseErrorFallback::Null,
            DeidError::ParseError {
                column: "tags".to_owned(),
                format: "json",
                row_index: 41,
            },
            |slice_vals, _slice_helper| {
                calls += 1;
                let s = slice_vals.as_any().downcast_ref::<StringArray>().unwrap();
                if let Some(pos) = (0..s.len()).position(|i| s.value(i) == "BAD") {
                    return Err(DeidError::ParseError {
                        column: "tags".to_owned(),
                        format: "json",
                        row_index: pos,
                    });
                }
                Ok(Arc::clone(slice_vals))
            },
        )
        .expect("single-error bisection");
        assert_eq!(
            calls, 12,
            "64 elements with 1 error visits 2*log2(64)=12 subranges"
        );
        let arr = out.as_any().downcast_ref::<StringArray>().unwrap();
        assert_eq!(arr.len(), n);
        for i in 0..n {
            if i == 41 {
                assert!(arr.is_null(i));
            } else {
                assert_eq!(arr.value(i), format!("ok-{i}"));
            }
        }

        // All-failing elements: visits exactly 2*M - 2 subranges.
        let m = 16_usize;
        let all_bad: ArrayRef = Arc::new(StringArray::from(vec!["BAD"; m]));
        let helper_m = RecordBatch::try_new(
            Arc::new(Schema::new(vec![Field::new("id", DataType::Int64, false)])),
            vec![Arc::new(Int64Array::from(
                (0..i64::try_from(m).unwrap()).collect::<Vec<_>>(),
            ))],
        )
        .unwrap();
        let mut bad_calls = 0_usize;
        let all_out = bisect_array_map_error_recovery(
            "tags",
            &all_bad,
            &helper_m,
            &DataType::Utf8,
            ParseErrorFallback::Null,
            DeidError::ParseError {
                column: "tags".to_owned(),
                format: "json",
                row_index: 0,
            },
            |_slice_vals, _slice_helper| {
                bad_calls += 1;
                Err(DeidError::ParseError {
                    column: "tags".to_owned(),
                    format: "json",
                    row_index: 0,
                })
            },
        )
        .expect("all-failing bisection");
        assert_eq!(bad_calls, 2 * m - 2);
        assert_eq!(all_out.len(), m);
        assert_eq!(all_out.null_count(), m);
    }

    #[test]
    fn bisect_array_map_propagates_fatal_error_in_subrange() {
        let flat: ArrayRef = Arc::new(StringArray::from(vec!["ok-0", "ok-1", "FATAL", "ok-3"]));
        let helper = RecordBatch::try_new(
            Arc::new(Schema::new(vec![Field::new("id", DataType::Int64, false)])),
            vec![Arc::new(Int64Array::from(vec![0_i64, 1, 2, 3]))],
        )
        .unwrap();

        let err = bisect_array_map_error_recovery(
            "tags",
            &flat,
            &helper,
            &DataType::Utf8,
            ParseErrorFallback::Null,
            DeidError::ParseError {
                column: "tags".to_owned(),
                format: "json",
                row_index: 2,
            },
            |slice_vals, _slice_helper| {
                let s = slice_vals.as_any().downcast_ref::<StringArray>().unwrap();
                if (0..s.len()).any(|i| s.value(i) == "FATAL") {
                    return Err(DeidError::Core(unbak_core::Error::BudgetExceeded {
                        requested: 1024,
                        capacity: 512,
                    }));
                }
                Ok(Arc::clone(slice_vals))
            },
        )
        .expect_err("fatal BudgetExceeded must abort bisection");
        assert!(
            matches!(
                err,
                DeidError::Core(unbak_core::Error::BudgetExceeded { .. })
            ),
            "expected BudgetExceeded, got {err:?}"
        );
    }

    #[tokio::test]
    async fn where_filter_fallback_evaluates_with_null_semantics_and_exclude_when() {
        let table = TableId::new("public", "orders");
        let meta = TableMeta {
            id: table.clone(),
            columns: vec![
                ColumnMeta {
                    name: "order_id".to_owned(),
                    logical_type: LogicalType::Int64,
                    native_type: NativeType::new("bigint"),
                    nullable: false,
                    is_primary_key: true,
                    ordinal: 0,
                },
                ColumnMeta {
                    name: "status".to_owned(),
                    logical_type: LogicalType::Utf8,
                    native_type: NativeType::new("text"),
                    nullable: true,
                    is_primary_key: false,
                    ordinal: 1,
                },
                ColumnMeta {
                    name: "is_internal".to_owned(),
                    logical_type: LogicalType::Boolean,
                    native_type: NativeType::new("boolean"),
                    nullable: true,
                    is_primary_key: false,
                    ordinal: 2,
                },
            ],
            primary_key: vec!["order_id".to_owned()],
            foreign_keys: Vec::new(),
            estimated_rows: None,
            estimated_bytes: None,
        };
        let spec = PolicySpec {
            id: "pol-wf-fallback".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::ProdAnalytics,
            tables: vec![TablePolicy {
                table,
                mode: TableMode::DeIdentify,
                columns: vec![ColumnPolicy::new("order_id", ColumnRule::Keep)],
                row_rules: vec![RowRule::ExcludeWhen(
                    RowPredicate::parse("is_internal = true").unwrap(),
                )],
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                incremental: None,
                where_filter: Some("status = 'active'".to_owned()),
            }],
            subsetting: None,
            virtual_foreign_keys: Vec::new(),
        };
        let cls = BTreeMap::from([
            ("order_id".to_owned(), ClassificationLabel::Public),
            ("status".to_owned(), ClassificationLabel::Public),
            ("is_internal".to_owned(), ClassificationLabel::Public),
        ]);
        let compiled = PolicyCompiler::compile(&spec, &meta, &cls).unwrap();
        let keys = test_keys().await;
        let transform = DeidTransform::from_plan(compiled, &keys).await.unwrap();

        // Row 0: status='active', is_internal=false -> KEEP
        // Row 1: status='active', is_internal=NULL  -> KEEP (exclude NULL is not excluded)
        // Row 2: status=NULL,     is_internal=false -> DROP (where_filter NULL -> dropped)
        // Row 3: status='closed', is_internal=false -> DROP (where_filter FALSE -> dropped)
        // Row 4: status='active', is_internal=true  -> DROP (ExcludeWhen TRUE -> dropped)
        let input_schema = Arc::new(Schema::new(vec![
            Field::new("order_id", DataType::Int64, false),
            Field::new("is_internal", DataType::Boolean, true),
            Field::new("status", DataType::Utf8, true),
        ]));
        let batch = RecordBatch::try_new(
            input_schema,
            vec![
                Arc::new(Int64Array::from(vec![10_i64, 20, 30, 40, 50])),
                Arc::new(BooleanArray::from(vec![
                    Some(false),
                    None,
                    Some(false),
                    Some(false),
                    Some(true),
                ])),
                Arc::new(StringArray::from(vec![
                    Some("active"),
                    Some("active"),
                    None,
                    Some("closed"),
                    Some("active"),
                ])),
            ],
        )
        .unwrap();

        let out = transform.apply(batch).unwrap();
        assert_eq!(
            out.num_columns(),
            1,
            "hidden filter columns must be stripped"
        );
        assert_eq!(out.num_rows(), 2);
        let ids = out.column(0).as_any().downcast_ref::<Int64Array>().unwrap();
        assert_eq!(ids.values(), &[10_i64, 20]);
    }
}
