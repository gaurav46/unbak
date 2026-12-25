//! [`DeidTransform`] implementing [`unbak_core::Transform`] over Arrow [`RecordBatch`]es.

use std::collections::btree_map::Entry;
use std::collections::{BTreeMap, HashMap};
use std::fmt;
use std::sync::{Arc, RwLock};

use arrow_array::{Array, ArrayRef, BooleanArray, RecordBatch};
use arrow_schema::{Schema, SchemaRef};
use arrow_select::filter::{filter, filter_record_batch};
use arrow_select::interleave::interleave;
use arrow_select::zip::zip;
use unbak_core::{KeyProvider, SecretBytes, Transform};
use unbak_policy::{
    BoundPredicate, ColumnRule, CompiledColumnPlan, CompiledTablePlan,
    DEFAULT_MAX_CATEGORICAL_DISTINCT, EntityType, RowPredicate, TableMode,
};
use unbak_types::LogicalType;
use zeroize::Zeroizing;

use crate::categorical::{
    CategoricalProfile, CategoricalProfiler, WeightedCategoryTable, categorical_array_with_profile,
    custom_categorical_array_with_table,
};
use crate::character_scramble::character_scramble_array;
use crate::composite_string::CompositeStringExecCtx;
use crate::constant::constant_array;
#[cfg(test)]
use crate::date_shift::DateShiftLookupStats;
use crate::date_shift::{
    DEFAULT_REFERENCE_DATE_DAYS, DateOffsetCacheKey, DateShiftRef, date_shift_array_with_cache,
};
use crate::entity::{EntityKeyColumn, EntityLinkMap};
use crate::error::{DeidError, Result};
#[cfg(test)]
use crate::fake::FakeSeedLookupStats;
use crate::fake::{LinkedFakeSeedCache, LinkedFakeSeedCacheKey, fake_array_with_cache};
use crate::noise::noise_array;
use crate::redact::{cast_array, generalize_array, null_array, redact_array};
use crate::regex_mask::{CompiledRegexMaskPlan, regex_mask_array_compiled};
use crate::semi_structured::{
    CompiledSemiStructuredPlan, SemiStructuredFormat, mask_semi_structured_array_compiled,
};
use crate::tokenize::tokenize_array;

/// Test-only counters verifying per-batch offset caching and masked conditional execution.
#[cfg(test)]
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
struct BatchDeidStats {
    date_shift: DateShiftLookupStats,
    fake_seeds: FakeSeedLookupStats,
    conditional_skipped_zero_match: usize,
    conditional_skipped_base_full_match: usize,
    conditional_sparse_rows_transformed: usize,
    conditional_full_rows_transformed: usize,
    exclusion_skipped_zero_match: usize,
    exclusion_skipped_all_excluded: usize,
    exclusion_filtered_batches: usize,
    exclude_predicate_binds: usize,
    conditional_predicate_binds: usize,
    schema_binds: usize,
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
/// lazy per-row date-shift offsets (`0_i32` sentinel) across date columns sharing the same
/// `(entity_key_column, entity_type, key_ref, max_days)` tuple, and caches zeroized 32-byte
/// linked fake HMAC-SHA256 seeds across columnar and semi-structured rules sharing the same
/// `(entity_key_column, entity_type, key_ref, link_group)` tuple.
struct BatchDeidContext<'a> {
    batch: &'a RecordBatch,
    entity_keys: BTreeMap<&'a str, EntityKeyColumn<'a>>,
    date_offsets: BTreeMap<DateOffsetCacheKey<'a>, Zeroizing<Vec<i32>>>,
    linked_fake_seeds: BTreeMap<LinkedFakeSeedCacheKey<'a>, LinkedFakeSeedCache>,
    #[cfg(test)]
    stats: BatchDeidStats,
}

impl<'a> BatchDeidContext<'a> {
    fn new(batch: &'a RecordBatch) -> Self {
        Self {
            batch,
            entity_keys: BTreeMap::new(),
            date_offsets: BTreeMap::new(),
            linked_fake_seeds: BTreeMap::new(),
            #[cfg(test)]
            stats: BatchDeidStats::default(),
        }
    }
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
    conditional_rules_by_column: Vec<Vec<usize>>,
    bound_schema: RwLock<Option<Arc<BoundSchemaCache>>>,
    bound_excludes: RwLock<Option<Arc<BoundPredicateCache>>>,
    bound_conditionals: RwLock<Option<Arc<BoundPredicateCache>>>,
    categorical_profilers: BTreeMap<String, CategoricalProfiler>,
    categorical_profiles: BTreeMap<String, CategoricalProfile>,
    entity_links: Option<EntityLinkMap>,
    date_ref: DateShiftRef,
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

impl DeidTransform {
    /// Build a [`DeidTransform`] from a [`CompiledTablePlan`], fetching every required key
    /// referenced by the plan from `key_provider` into zeroizing [`SecretBytes`] buffers.
    ///
    /// # Errors
    /// Returns [`DeidError`] if schema generation or key retrieval fails.
    pub async fn from_plan(
        plan: CompiledTablePlan,
        key_provider: &dyn KeyProvider,
    ) -> Result<Self> {
        let output_schema = plan.output_schema()?;
        let mut keys = BTreeMap::new();
        for key_ref in &plan.required_key_refs {
            let secret = key_provider.get_key(key_ref).await?;
            keys.insert(key_ref.clone(), secret);
        }
        let mut output_col_indices: HashMap<&str, usize> =
            HashMap::with_capacity(plan.output_columns.len());
        let mut base_semi_structured = Vec::with_capacity(plan.output_columns.len());
        let mut base_regex_mask = Vec::with_capacity(plan.output_columns.len());
        let mut categorical_profilers = BTreeMap::new();
        for (col_idx, col_plan) in plan.output_columns.iter().enumerate() {
            output_col_indices
                .entry(col_plan.name.as_str())
                .or_insert(col_idx);
            let ent = col_plan
                .entity_type
                .as_ref()
                .unwrap_or(&EntityType::Patient);
            let compiled =
                compile_semi_structured_for_rule(&col_plan.name, &col_plan.rule, ent, &keys)?;
            base_semi_structured.push(compiled);
            let compiled_regex =
                compile_regex_mask_for_rule(&col_plan.name, &col_plan.rule, ent, &keys)?;
            base_regex_mask.push(compiled_regex);
            if let ColumnRule::Categorical { max_categories, .. } = &col_plan.rule {
                let cap = max_categories.unwrap_or(DEFAULT_MAX_CATEGORICAL_DISTINCT);
                categorical_profilers
                    .entry(col_plan.name.clone())
                    .or_insert_with(|| CategoricalProfiler::new(cap));
            }
        }

        let mut conditional_rules_by_column: Vec<Vec<usize>> =
            vec![Vec::new(); plan.output_columns.len()];
        let mut conditional_semi_structured = Vec::with_capacity(plan.conditional_rules.len());
        let mut conditional_regex_mask = Vec::with_capacity(plan.conditional_rules.len());
        for (cond_idx, cond) in plan.conditional_rules.iter().enumerate() {
            let base_ent = output_col_indices
                .get(cond.column.as_str())
                .copied()
                .and_then(|col_idx| {
                    if let Some(rules) = conditional_rules_by_column.get_mut(col_idx) {
                        rules.push(cond_idx);
                    }
                    plan.output_columns
                        .get(col_idx)
                        .and_then(|c| c.entity_type.as_ref())
                });
            let ent = cond
                .entity_type
                .as_ref()
                .or(base_ent)
                .unwrap_or(&EntityType::Patient);
            let compiled = compile_semi_structured_for_rule(&cond.column, &cond.rule, ent, &keys)?;
            conditional_semi_structured.push(compiled);
            let compiled_regex = compile_regex_mask_for_rule(&cond.column, &cond.rule, ent, &keys)?;
            conditional_regex_mask.push(compiled_regex);
            if let ColumnRule::Categorical { max_categories, .. } = &cond.rule {
                let cap = max_categories.unwrap_or(DEFAULT_MAX_CATEGORICAL_DISTINCT);
                categorical_profilers
                    .entry(cond.column.clone())
                    .or_insert_with(|| CategoricalProfiler::new(cap));
            }
        }

        Ok(Self {
            plan,
            output_schema,
            keys,
            base_semi_structured,
            conditional_semi_structured,
            base_regex_mask,
            conditional_regex_mask,
            conditional_rules_by_column,
            bound_schema: RwLock::new(None),
            bound_excludes: RwLock::new(None),
            bound_conditionals: RwLock::new(None),
            categorical_profilers,
            categorical_profiles: BTreeMap::new(),
            entity_links: None,
            date_ref: DateShiftRef::from_reference_date_days(DEFAULT_REFERENCE_DATE_DAYS),
        })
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
    /// two-pass [`ColumnRule::Categorical`] profiling.
    #[must_use]
    pub fn needs_categorical_profiling(&self) -> bool {
        !self.categorical_profilers.is_empty()
    }

    /// Pass 1 for [`ColumnRule::Categorical`]: observe an input Arrow [`RecordBatch`] (after
    /// applying row exclusion predicates) to accumulate per-column category frequencies while
    /// enforcing each column's `max_categories` limit.
    ///
    /// Call once per batch in a multi-batch stream, then call
    /// [`Self::finalize_categorical_profiles`] before streaming batches through
    /// [`Transform::apply`].
    ///
    /// # Errors
    /// Returns [`DeidError::CategoricalCardinalityExceeded`] if any categorical column exceeds its
    /// distinct value limit, or [`DeidError::MissingColumn`] / [`DeidError::UnsupportedType`] if
    /// the batch schema does not match the compiled plan.
    pub fn profile_batch(&mut self, batch: &RecordBatch) -> Result<()> {
        if self.categorical_profilers.is_empty() {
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
        let mut exclusion_stats = BatchDeidStats::default();
        let filtered = self.apply_exclusions(
            batch,
            #[cfg(test)]
            &mut exclusion_stats,
        )?;
        if filtered.num_rows() == 0 {
            return Ok(());
        }

        let filtered_index = index_schema_fields(filtered.schema_ref().as_ref());
        for (col_name, profiler) in &mut self.categorical_profilers {
            let col_idx = filtered_index
                .get(col_name.as_str())
                .copied()
                .ok_or_else(|| DeidError::MissingColumn {
                    column: col_name.clone(),
                })?;
            profiler.observe_array(col_name, filtered.column(col_idx).as_ref())?;
        }
        Ok(())
    }

    /// Finalize accumulated Pass 1 frequency profiles into immutable [`CategoricalProfile`]s for
    /// Pass 2 deterministic resampling inside [`Transform::apply`].
    pub fn finalize_categorical_profiles(&mut self) {
        let profilers = std::mem::take(&mut self.categorical_profilers);
        for (col_name, profiler) in profilers {
            self.categorical_profiles
                .insert(col_name, profiler.finish());
        }
    }

    /// Attach pre-built [`CategoricalProfile`]s (for example merged across parallel worker
    /// partitions) for Pass 2 resampling inside [`Transform::apply`].
    #[must_use]
    pub fn with_categorical_profiles(
        mut self,
        profiles: BTreeMap<String, CategoricalProfile>,
    ) -> Self {
        self.categorical_profiles = profiles;
        self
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

    #[expect(clippy::too_many_lines)]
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

        // 2. Per-batch context holding lazily borrowed entity-key columns and date-shift caches.
        let mut ctx = BatchDeidContext::new(&filtered);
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

        // 4. Transform each output column in exact compiled output order (hidden & Drop columns
        //    are never emitted).
        let mut out_arrays: Vec<ArrayRef> = Vec::with_capacity(self.plan.output_columns.len());
        let mut active_overrides = Vec::new();
        for (col_idx, col_plan) in self.plan.output_columns.iter().enumerate() {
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

            let full_override_pos = active_overrides
                .iter()
                .rposition(|(_, _, mask)| mask.true_count() == n && mask.null_count() == 0);

            let (mut current, start_override_idx) = if let Some(pos) = full_override_pos
                && let Some(&(cond_idx, cond, _)) = active_overrides.get(pos)
            {
                #[cfg(test)]
                {
                    ctx.stats.conditional_skipped_base_full_match += 1;
                }
                let arr = self.apply_column_rule(
                    col_plan,
                    src_arr,
                    &cond.rule,
                    self.conditional_semi_structured
                        .get(cond_idx)
                        .and_then(Option::as_ref),
                    self.conditional_regex_mask
                        .get(cond_idx)
                        .and_then(Option::as_ref),
                    cond.entity_type.as_ref().or(col_plan.entity_type.as_ref()),
                    cond.entity_key_column
                        .as_deref()
                        .or(col_plan.entity_key_column.as_deref()),
                    None,
                    &mut ctx,
                )?;
                (arr, pos.saturating_add(1))
            } else {
                let arr = self.apply_column_rule(
                    col_plan,
                    src_arr,
                    &col_plan.rule,
                    self.base_semi_structured
                        .get(col_idx)
                        .and_then(Option::as_ref),
                    self.base_regex_mask.get(col_idx).and_then(Option::as_ref),
                    col_plan.entity_type.as_ref(),
                    col_plan.entity_key_column.as_deref(),
                    None,
                    &mut ctx,
                )?;
                (arr, 0)
            };

            // Apply remaining active ConditionalColumn overrides targeting this column in order.
            if let Some(remaining) = active_overrides.get(start_override_idx..) {
                for &(cond_idx, cond, mask) in remaining {
                    let true_count = mask.true_count();
                    let ent = cond.entity_type.as_ref().or(col_plan.entity_type.as_ref());
                    let key_col = cond
                        .entity_key_column
                        .as_deref()
                        .or(col_plan.entity_key_column.as_deref());
                    let compiled_semi = self
                        .conditional_semi_structured
                        .get(cond_idx)
                        .and_then(Option::as_ref);
                    let compiled_regex = self
                        .conditional_regex_mask
                        .get(cond_idx)
                        .and_then(Option::as_ref);

                    if true_count.saturating_mul(2) <= n {
                        let sparse_src = filter(src_arr.as_ref(), mask)
                            .map_err(|err| DeidError::arrow("conditional_column_filter", &err))?;
                        let mut matching_rows = Vec::with_capacity(true_count);
                        for row_idx in 0..n {
                            if mask.is_valid(row_idx) && mask.value(row_idx) {
                                matching_rows.push(row_idx);
                            }
                        }
                        let sparse_override = self.apply_column_rule(
                            col_plan,
                            &sparse_src,
                            &cond.rule,
                            compiled_semi,
                            compiled_regex,
                            ent,
                            key_col,
                            Some(matching_rows.as_slice()),
                            &mut ctx,
                        )?;
                        #[cfg(test)]
                        {
                            ctx.stats.conditional_sparse_rows_transformed += matching_rows.len();
                        }
                        let mut interleave_indices = Vec::with_capacity(n);
                        let mut sparse_idx = 0_usize;
                        for row_idx in 0..n {
                            if mask.is_valid(row_idx) && mask.value(row_idx) {
                                interleave_indices.push((1_usize, sparse_idx));
                                sparse_idx += 1;
                            } else {
                                interleave_indices.push((0_usize, row_idx));
                            }
                        }
                        current = interleave(
                            &[current.as_ref(), sparse_override.as_ref()],
                            &interleave_indices,
                        )
                        .map_err(|err| DeidError::arrow("conditional_column_interleave", &err))?;
                    } else {
                        let override_arr = self.apply_column_rule(
                            col_plan,
                            src_arr,
                            &cond.rule,
                            compiled_semi,
                            compiled_regex,
                            ent,
                            key_col,
                            None,
                            &mut ctx,
                        )?;
                        #[cfg(test)]
                        {
                            ctx.stats.conditional_full_rows_transformed += n;
                        }
                        current = zip(mask, &override_arr, &current)
                            .map_err(|err| DeidError::arrow("conditional_column_zip", &err))?;
                    }
                }
            }

            out_arrays.push(current);
        }

        let out = RecordBatch::try_new(Arc::clone(&self.output_schema), out_arrays)
            .map_err(|err| DeidError::arrow("build_output_batch", &err))?;
        #[cfg(test)]
        if let Some(slot) = stats_out {
            *slot = ctx.stats;
        }
        Ok(out)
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
        if self.plan.exclude_predicates.is_empty() || batch.num_rows() == 0 {
            return Ok(batch.clone());
        }

        let bound_excludes = bind_predicate_list(
            &self.bound_excludes,
            batch.schema_ref(),
            self.plan.exclude_predicates.iter(),
            #[cfg(test)]
            &mut stats.exclude_predicate_binds,
        )?;
        let n = batch.num_rows();
        let mut combined_excluded = None;
        let mut all_excluded = false;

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
        entity_type: Option<&'a EntityType>,
        entity_key_column: Option<&'a str>,
        row_indices: Option<&[usize]>,
        ctx: &mut BatchDeidContext<'a>,
    ) -> Result<ArrayRef> {
        match rule {
            ColumnRule::Keep => Ok(Arc::clone(src_arr)),
            ColumnRule::Drop | ColumnRule::Null => Ok(null_array(src_arr.as_ref())),
            ColumnRule::Redact {
                mask_char,
                keep_last,
            } => redact_array(&col_plan.name, src_arr.as_ref(), *mask_char, *keep_last),
            ColumnRule::CharacterScramble {
                preserve_case,
                consistent,
                key_ref,
            } => {
                let key = if *consistent {
                    let kr = key_ref.as_deref().unwrap_or("");
                    Some(self.lookup_key(kr)?)
                } else {
                    None
                };
                let ent = entity_type.unwrap_or(&EntityType::Patient);
                character_scramble_array(&col_plan.name, src_arr.as_ref(), *preserve_case, ent, key)
            }
            ColumnRule::Tokenize {
                key_ref,
                format_preserving,
            } => {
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
            ColumnRule::Fake {
                key_ref,
                kind,
                link_group,
            } => {
                let (key, ent, key_col, keys) = self.resolve_entity_key_context(
                    &col_plan.name,
                    key_ref,
                    entity_type,
                    entity_key_column,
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
                    let batch_rows = ctx.batch.num_rows();
                    ctx.linked_fake_seeds
                        .entry(cache_key)
                        .or_insert_with(|| LinkedFakeSeedCache::new(batch_rows))
                });
                fake_array_with_cache(
                    &col_plan.name,
                    src_arr.as_ref(),
                    *kind,
                    ent,
                    keys,
                    row_indices,
                    trimmed_group,
                    key,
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
                let (key, ent, key_col, keys) = self.resolve_entity_key_context(
                    &col_plan.name,
                    key_ref,
                    entity_type,
                    entity_key_column,
                    ctx.batch,
                    &mut ctx.entity_keys,
                )?;
                let cache_key = DateOffsetCacheKey {
                    entity_key_column: key_col,
                    entity_type: ent,
                    key_ref: key_ref.as_str(),
                    max_days: *max_days,
                };
                let batch_rows = ctx.batch.num_rows();
                let cached_offsets = ctx
                    .date_offsets
                    .entry(cache_key)
                    .or_insert_with(|| Zeroizing::new(vec![0_i32; batch_rows]));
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
                    Some(cached_offsets.as_mut_slice()),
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
            } => {
                let format = if matches!(rule, ColumnRule::JsonMask { .. }) {
                    SemiStructuredFormat::Json
                } else {
                    SemiStructuredFormat::Xml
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
            ColumnRule::Noise {
                mode,
                scale,
                min,
                max,
                consistent,
                key_ref,
                preserve_nulls,
            } => {
                let key = if *consistent {
                    let kr = key_ref.as_deref().unwrap_or("");
                    Some(self.lookup_key(kr)?)
                } else {
                    None
                };
                let ent = entity_type.unwrap_or(&EntityType::Patient);
                noise_array(
                    &col_plan.name,
                    src_arr.as_ref(),
                    *mode,
                    *scale,
                    *min,
                    *max,
                    *preserve_nulls,
                    ent,
                    key,
                )
            }
            ColumnRule::Constant {
                value,
                preserve_nulls,
            } => constant_array(
                &col_plan.name,
                src_arr.as_ref(),
                &col_plan.source_type,
                value,
                *preserve_nulls,
            ),
            ColumnRule::Categorical {
                consistent,
                key_ref,
                max_categories,
            } => {
                let key = if *consistent {
                    let kr = key_ref.as_deref().unwrap_or("");
                    Some(self.lookup_key(kr)?)
                } else {
                    None
                };
                let ent = entity_type.unwrap_or(&EntityType::Patient);
                let entity_keys = if *consistent && let Some(key_col) = entity_key_column {
                    let ek = match ctx.entity_keys.entry(key_col) {
                        Entry::Occupied(entry) => entry.into_mut(),
                        Entry::Vacant(entry) => {
                            entry.insert(EntityKeyColumn::extract(ctx.batch, key_col)?)
                        }
                    };
                    Some(&*ek)
                } else {
                    None
                };
                if let Some(profile) = self.categorical_profiles.get(&col_plan.name) {
                    categorical_array_with_profile(
                        &col_plan.name,
                        src_arr.as_ref(),
                        profile,
                        ent,
                        entity_keys,
                        row_indices,
                        key,
                    )
                } else {
                    let cap = max_categories.unwrap_or(DEFAULT_MAX_CATEGORICAL_DISTINCT);
                    let mut profiler = CategoricalProfiler::new(cap);
                    profiler.observe_array(&col_plan.name, src_arr.as_ref())?;
                    let profile = profiler.finish();
                    categorical_array_with_profile(
                        &col_plan.name,
                        src_arr.as_ref(),
                        &profile,
                        ent,
                        entity_keys,
                        row_indices,
                        key,
                    )
                }
            }
            ColumnRule::CustomCategorical {
                values,
                consistent,
                key_ref,
            } => {
                let table = WeightedCategoryTable::from_entries(
                    &self.plan.table.to_string(),
                    &col_plan.name,
                    values,
                )?;
                let key = if *consistent {
                    let kr = key_ref.as_deref().unwrap_or("");
                    Some(self.lookup_key(kr)?)
                } else {
                    None
                };
                let ent = entity_type.unwrap_or(&EntityType::Patient);
                let entity_keys = if *consistent && let Some(key_col) = entity_key_column {
                    let ek = match ctx.entity_keys.entry(key_col) {
                        Entry::Occupied(entry) => entry.into_mut(),
                        Entry::Vacant(entry) => {
                            entry.insert(EntityKeyColumn::extract(ctx.batch, key_col)?)
                        }
                    };
                    Some(&*ek)
                } else {
                    None
                };
                custom_categorical_array_with_table(
                    &col_plan.name,
                    src_arr.as_ref(),
                    &table,
                    ent,
                    entity_keys,
                    row_indices,
                    key,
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
        let batch_rows = ctx.batch.num_rows();
        if let Some(compiled) = compiled {
            let exec_ctx = CompositeStringExecCtx {
                entity_key_column,
                entity_keys,
                row_indices,
                batch_rows,
                date_ref: self.date_ref,
                entity_links: self.entity_links.as_ref(),
                date_offsets: Some(&mut ctx.date_offsets),
                linked_fake_seeds: Some(&mut ctx.linked_fake_seeds),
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
            batch_rows,
            date_ref: self.date_ref,
            entity_links: self.entity_links.as_ref(),
            date_offsets: Some(&mut local_date_offsets),
            linked_fake_seeds: Some(&mut local_linked_fake_seeds),
            #[cfg(test)]
            date_shift_stats: Some(&mut ctx.stats.date_shift),
            #[cfg(test)]
            fake_seed_stats: Some(&mut ctx.stats.fake_seeds),
        };
        execute(&compiled, exec_ctx)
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

fn cast_column(src_arr: &ArrayRef, target_type: &LogicalType) -> Result<ArrayRef> {
    cast_array(src_arr.as_ref(), target_type)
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
                        },
                    ),
                    ColumnPolicy::new(
                        "admit_date",
                        ColumnRule::DateShift {
                            key_ref: "k-shift".to_owned(),
                            max_days: 180,
                            entity_type: None,
                            generalize_over_89: false,
                        },
                    ),
                    ColumnPolicy::new(
                        "discharge_date",
                        ColumnRule::DateShift {
                            key_ref: "k-shift".to_owned(),
                            max_days: 180,
                            entity_type: None,
                            generalize_over_89: false,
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
            }],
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
            }],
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
        // 3 sparse rows for `name` + 3 sparse rows for `visit_date` = 6 total (not 60!).
        assert_eq!(stats.conditional_sparse_rows_transformed, 6);
        assert_eq!(stats.conditional_full_rows_transformed, 0);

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
                                    }),
                                },
                                PathMaskRule {
                                    path: "$.admit".to_owned(),
                                    rule: Box::new(ColumnRule::DateShift {
                                        key_ref: "k-shift".to_owned(),
                                        max_days: 180,
                                        entity_type: None,
                                        generalize_over_89: false,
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
                                    }),
                                },
                                PathMaskRule {
                                    path: "//discharge".to_owned(),
                                    rule: Box::new(ColumnRule::DateShift {
                                        key_ref: "k-shift".to_owned(),
                                        max_days: 180,
                                        entity_type: None,
                                        generalize_over_89: false,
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
            }],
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
            .map(|i| if i % 5 == 0 { "VIP" } else { "STD" })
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
            // - base payload_json: 2 dates * 10 rows = 20 hits
            // - sparse conditional payload_json: 1 date * 2 VIP rows = 2 hits
            // - base payload_xml: 2 dates * 10 rows = 20 hits
            assert_eq!(stats.date_shift.computations, rows);
            assert_eq!(stats.date_shift.cache_hits, 20 + 2 + 20);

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
            }],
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
                selection: Selection {
                    table: table.clone(),
                    projection: Projection::new(vec!["doc".to_owned()]).expect("projection"),
                    row_predicate: None,
                },
                output_columns: vec![CompiledColumnPlan {
                    name: "doc".to_owned(),
                    source_type: LogicalType::Utf8,
                    output_type: LogicalType::Utf8,
                    nullable: true,
                    classification: ClassificationLabel::PhiDirect,
                    rule: base_rule,
                    entity_type: Some(EntityType::Patient),
                    entity_key_column: None,
                    link_group: None,
                }],
                hidden_columns: vec![],
                exclude_predicates: vec![],
                conditional_rules: cond_rules,
                entity_binding: None,
                required_key_refs: BTreeSet::new(),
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
            }],
        );
        assert!(matches!(
            DeidTransform::from_plan(bad_cond_plan, &keys).await,
            Err(DeidError::Policy(_))
        ));
    }

    #[test]
    fn linked_fake_seed_cache_handles_all_zero_digest_without_false_miss() {
        let mut cache = LinkedFakeSeedCache::new(3);
        assert_eq!(cache.get(0), None);
        assert_eq!(cache.get(1), None);
        assert_eq!(cache.get(2), None);

        cache.insert(1, [0_u8; 32]);
        assert_eq!(cache.get(0), None);
        assert_eq!(cache.get(1), Some([0_u8; 32]));
        assert_eq!(cache.get(2), None);
        // Out-of-bounds access is safely ignored.
        assert_eq!(cache.get(99), None);
        cache.insert(99, [1_u8; 32]);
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
                        },
                    ),
                    ColumnPolicy::new(
                        "last_name",
                        ColumnRule::Fake {
                            key_ref: "k-fake".to_owned(),
                            kind: FakeKind::LastName,
                            link_group: Some("person_group".to_owned()),
                        },
                    ),
                    ColumnPolicy::new(
                        "email",
                        ColumnRule::Fake {
                            key_ref: "k-fake".to_owned(),
                            kind: FakeKind::Email,
                            link_group: Some("person_group".to_owned()),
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
                                    }),
                                },
                                PathMaskRule {
                                    path: "$.last_name".to_owned(),
                                    rule: Box::new(ColumnRule::Fake {
                                        key_ref: "k-fake".to_owned(),
                                        kind: FakeKind::LastName,
                                        link_group: Some(" person_group ".to_owned()),
                                    }),
                                },
                                PathMaskRule {
                                    path: "$.email".to_owned(),
                                    rule: Box::new(ColumnRule::Fake {
                                        key_ref: "k-fake".to_owned(),
                                        kind: FakeKind::Email,
                                        link_group: Some("person_group".to_owned()),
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
            }],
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
        // - email base: 7 hits
        // - email sparse VIP override (rows 0, 5): 2 hits
        // - payload_json base (rows 0,1,2,3,5,6; row 4 is null): 6 * 3 = 18 hits
        // - payload_json sparse VIP override (rows 0, 5; 1 fake leaf each): 2 hits
        // - payload_xml (rows 0,1,2,3,5,6; row 4 is null): 6 hits
        assert_eq!(stats.fake_seeds.computations, 7);
        assert_eq!(stats.fake_seeds.cache_hits, 6 + 7 + 2 + 18 + 2 + 6);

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
            source_type: LogicalType::Utf8,
            output_type: LogicalType::Utf8,
            nullable: false,
            classification: ClassificationLabel::PhiDirect,
            rule,
            entity_type: Some(entity_type),
            entity_key_column: Some(entity_key_column.to_owned()),
            link_group: link_group.map(str::to_owned),
        };

        let plan = CompiledTablePlan {
            policy_id: "pol-isolation".to_owned(),
            policy_version: 1,
            environment: EnvironmentTag::LowerEnv,
            table: table.clone(),
            mode: TableMode::DeIdentify,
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

        // 5 distinct linked cache keys * 4 rows = 20 computations;
        // only group_a_last hits group_a_first = 4 cache hits;
        // unlinked_first stays uncached (0 hits, 0 linked computations).
        assert_eq!(stats.fake_seeds.computations, 5 * rows);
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
            let rule = if idx % 5 == 0 {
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
            }],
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
            let expected_r0 = if idx % 5 == 0 {
                format!("**_{idx:02}")
            } else {
                format!("r0_{idx:02}")
            };
            let expected_r1 = if idx % 5 == 0 {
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
            }],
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
        assert_eq!(stats.conditional_sparse_rows_transformed, 2);
        assert_eq!(stats.conditional_full_rows_transformed, 4);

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
            }],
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
            }],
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
            selection: Selection {
                table,
                projection: Projection::new(vec!["invoice_id".to_owned()]).expect("projection"),
                row_predicate: None,
            },
            output_columns: vec![CompiledColumnPlan {
                name: "invoice_id".to_owned(),
                source_type: LogicalType::Utf8,
                output_type: LogicalType::Utf8,
                nullable: false,
                classification: ClassificationLabel::Public,
                rule: ColumnRule::Keep,
                entity_type: None,
                entity_key_column: None,
                link_group: None,
            }],
            hidden_columns: vec![],
            exclude_predicates: vec![],
            conditional_rules: vec![],
            entity_binding: None,
            required_key_refs: BTreeSet::new(),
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
            }],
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
            }],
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
}
