//! [`DeidTransform`] implementing [`unbak_core::Transform`] over Arrow [`RecordBatch`]es.

use std::collections::BTreeMap;
use std::collections::btree_map::Entry;
use std::fmt;
use std::sync::Arc;

use arrow_array::builder::BooleanBuilder;
use arrow_array::{Array, ArrayRef, BooleanArray, RecordBatch};
use arrow_schema::SchemaRef;
use arrow_select::filter::{filter, filter_record_batch};
use arrow_select::interleave::interleave;
use arrow_select::zip::zip;
use unbak_core::{ByteBudget, KeyProvider, SecretBytes, Transform};
use unbak_policy::{ColumnRule, CompiledColumnPlan, CompiledTablePlan, EntityType, TableMode};
use unbak_types::LogicalType;
use zeroize::Zeroizing;

#[cfg(test)]
use crate::date_shift::DateShiftLookupStats;
use crate::date_shift::{DEFAULT_REFERENCE_DATE_DAYS, DateShiftRef, date_shift_array_with_cache};
use crate::entity::{EntityKeyColumn, EntityLinkMap};
use crate::error::{DeidError, Result};
use crate::fake::fake_array_with_keys;
use crate::redact::{cast_array, generalize_array, null_array, redact_array};
use crate::semi_structured::{SemiStructuredFormat, mask_semi_structured_array_with_keys};
use crate::tokenize::tokenize_array;

/// Cache key for per-batch date-shift offset vectors shared across date columns.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
struct DateOffsetCacheKey<'a> {
    entity_key_column: &'a str,
    entity_type: &'a EntityType,
    key_ref: &'a str,
    max_days: u16,
}

/// Test-only counters verifying per-batch offset caching and masked conditional execution.
#[cfg(test)]
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
struct BatchDeidStats {
    date_shift: DateShiftLookupStats,
    conditional_skipped_zero_match: usize,
    conditional_skipped_base_full_match: usize,
    conditional_sparse_rows_transformed: usize,
    conditional_full_rows_transformed: usize,
}

/// Ephemeral, stateless-across-batches context created once per [`DeidTransform::apply`] call.
///
/// Borrows entity-key columns from the filtered batch without per-row heap allocations and caches
/// lazy per-row date-shift offsets (`0_i32` sentinel) across date columns sharing the same
/// `(entity_key_column, entity_type, key_ref, max_days)` tuple.
struct BatchDeidContext<'a> {
    batch: &'a RecordBatch,
    entity_keys: BTreeMap<&'a str, EntityKeyColumn<'a>>,
    date_offsets: BTreeMap<DateOffsetCacheKey<'a>, Zeroizing<Vec<i32>>>,
    #[cfg(test)]
    stats: BatchDeidStats,
}

impl<'a> BatchDeidContext<'a> {
    fn new(batch: &'a RecordBatch) -> Self {
        Self {
            batch,
            entity_keys: BTreeMap::new(),
            date_offsets: BTreeMap::new(),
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
    entity_links: Option<EntityLinkMap>,
    date_ref: DateShiftRef,
    budget: Option<Arc<ByteBudget>>,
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
        Ok(Self {
            plan,
            output_schema,
            keys,
            entity_links: None,
            date_ref: DateShiftRef::from_reference_date_days(DEFAULT_REFERENCE_DATE_DAYS),
            budget: None,
        })
    }

    /// Attach an optional [`ByteBudget`] used to bound transient DOM allocations during
    /// semi-structured (`json_mask` / `xml_mask`) cell masking.
    #[must_use]
    pub fn with_budget(mut self, budget: Arc<ByteBudget>) -> Self {
        self.budget = Some(budget);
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

    #[allow(clippy::too_many_lines)]
    fn apply_inner_impl(
        &self,
        batch: &RecordBatch,
        #[cfg(test)] stats_out: Option<&mut BatchDeidStats>,
    ) -> Result<RecordBatch> {
        self.validate_input_schema(&batch.schema())?;

        if self.plan.mode == TableMode::Truncate {
            return Ok(RecordBatch::new_empty(Arc::clone(&self.output_schema)));
        }

        // 1. Apply row exclusions (`ExcludeWhen`).
        let filtered = self.apply_exclusions(batch)?;
        if filtered.num_rows() == 0 {
            return Ok(RecordBatch::new_empty(Arc::clone(&self.output_schema)));
        }

        let n = filtered.num_rows();

        // 2. Per-batch context holding lazily borrowed entity-key columns and date-shift caches.
        let mut ctx = BatchDeidContext::new(&filtered);

        // 3. Evaluate conditional-rule row masks once per rule.
        let mut cond_masks: Vec<BooleanArray> =
            Vec::with_capacity(self.plan.conditional_rules.len());
        for cond in &self.plan.conditional_rules {
            cond_masks.push(cond.when.evaluate_mask(&filtered)?);
        }

        // 4. Transform each output column in exact compiled output order (hidden & Drop columns
        //    are never emitted).
        let mut out_arrays: Vec<ArrayRef> = Vec::with_capacity(self.plan.output_columns.len());
        for col_plan in &self.plan.output_columns {
            let input_idx = filtered.schema().index_of(&col_plan.name).map_err(|_| {
                DeidError::MissingColumn {
                    column: col_plan.name.clone(),
                }
            })?;
            let src_arr = filtered.column(input_idx);

            let mut active_overrides = Vec::new();
            for (cond, mask) in self.plan.conditional_rules.iter().zip(cond_masks.iter()) {
                if cond.column == col_plan.name {
                    if mask.true_count() == 0 {
                        #[cfg(test)]
                        {
                            ctx.stats.conditional_skipped_zero_match += 1;
                        }
                        continue;
                    }
                    active_overrides.push((cond, mask));
                }
            }

            let full_override_pos = active_overrides
                .iter()
                .rposition(|(_, mask)| mask.true_count() == n && mask.null_count() == 0);

            let (mut current, start_override_idx) = if let Some(pos) = full_override_pos
                && let Some(&(cond, _)) = active_overrides.get(pos)
            {
                #[cfg(test)]
                {
                    ctx.stats.conditional_skipped_base_full_match += 1;
                }
                let arr = self.apply_column_rule(
                    col_plan,
                    src_arr,
                    &cond.rule,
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
                    col_plan.entity_type.as_ref(),
                    col_plan.entity_key_column.as_deref(),
                    None,
                    &mut ctx,
                )?;
                (arr, 0)
            };

            // Apply remaining active ConditionalColumn overrides targeting this column in order.
            if let Some(remaining) = active_overrides.get(start_override_idx..) {
                for &(cond, mask) in remaining {
                    let true_count = mask.true_count();
                    let ent = cond.entity_type.as_ref().or(col_plan.entity_type.as_ref());
                    let key_col = cond
                        .entity_key_column
                        .as_deref()
                        .or(col_plan.entity_key_column.as_deref());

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
                            col_plan, src_arr, &cond.rule, ent, key_col, None, &mut ctx,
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

    fn validate_input_schema(&self, input: &SchemaRef) -> Result<()> {
        for col in self.plan.selection.projection.columns() {
            if input.index_of(col).is_err() {
                return Err(DeidError::MissingColumn {
                    column: col.clone(),
                });
            }
        }
        Ok(())
    }

    fn apply_exclusions(&self, batch: &RecordBatch) -> Result<RecordBatch> {
        if self.plan.exclude_predicates.is_empty() || batch.num_rows() == 0 {
            return Ok(batch.clone());
        }

        let n = batch.num_rows();
        let mut keep = vec![true; n];
        for pred in &self.plan.exclude_predicates {
            let excluded = pred.evaluate_mask(batch)?;
            for (row_idx, slot) in keep.iter_mut().enumerate() {
                if excluded.value(row_idx) {
                    *slot = false;
                }
            }
        }

        let mut builder = BooleanBuilder::with_capacity(n);
        for k in keep {
            builder.append_value(k);
        }
        let keep_mask = builder.finish();
        filter_record_batch(batch, &keep_mask)
            .map_err(|err| DeidError::arrow("exclude_when_filter", &err))
    }

    #[allow(clippy::too_many_arguments)]
    #[allow(clippy::too_many_lines)]
    fn apply_column_rule<'a>(
        &'a self,
        col_plan: &CompiledColumnPlan,
        src_arr: &ArrayRef,
        rule: &'a ColumnRule,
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
            ColumnRule::Fake { key_ref, kind } => {
                let (key, ent, _key_col, keys) = self.resolve_entity_key_context(
                    &col_plan.name,
                    key_ref,
                    entity_type,
                    entity_key_column,
                    ctx.batch,
                    &mut ctx.entity_keys,
                )?;
                fake_array_with_keys(
                    &col_plan.name,
                    src_arr.as_ref(),
                    *kind,
                    ent,
                    keys,
                    row_indices,
                    key,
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
            } => self.apply_semi_structured(
                col_plan,
                src_arr,
                SemiStructuredFormat::Json,
                path_rules,
                *on_parse_error,
                entity_type,
                entity_key_column,
                row_indices,
                ctx,
            ),
            ColumnRule::XmlMask {
                path_rules,
                on_parse_error,
            } => self.apply_semi_structured(
                col_plan,
                src_arr,
                SemiStructuredFormat::Xml,
                path_rules,
                *on_parse_error,
                entity_type,
                entity_key_column,
                row_indices,
                ctx,
            ),
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn apply_semi_structured<'a>(
        &'a self,
        col_plan: &CompiledColumnPlan,
        src_arr: &ArrayRef,
        format: SemiStructuredFormat,
        path_rules: &[unbak_policy::PathMaskRule],
        on_parse_error: unbak_policy::ParseErrorFallback,
        entity_type: Option<&'a EntityType>,
        entity_key_column: Option<&'a str>,
        row_indices: Option<&[usize]>,
        ctx: &mut BatchDeidContext<'a>,
    ) -> Result<ArrayRef> {
        let ent = entity_type.unwrap_or(&EntityType::Patient);
        let entity_keys = if let Some(key_col) = entity_key_column {
            let ek = match ctx.entity_keys.entry(key_col) {
                Entry::Occupied(entry) => entry.into_mut(),
                Entry::Vacant(entry) => entry.insert(EntityKeyColumn::extract(ctx.batch, key_col)?),
            };
            Some(&*ek)
        } else {
            None
        };
        let date_ref_days = crate::date_shift::days_from_civil(
            self.date_ref.ref_civil.0,
            self.date_ref.ref_civil.1,
            self.date_ref.ref_civil.2,
        );
        mask_semi_structured_array_with_keys(
            &col_plan.name,
            src_arr.as_ref(),
            format,
            path_rules,
            on_parse_error,
            ent,
            entity_keys,
            row_indices,
            &self.keys,
            date_ref_days,
            self.entity_links.as_ref(),
            self.budget.as_deref(),
        )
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
    use crate::fake::fake_array;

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
    #[allow(clippy::too_many_lines)]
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
    #[allow(clippy::too_many_lines)]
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
                        },
                    },
                    // Sparse override (3/30 rows, with NULLs in `tag`) on `name` using Fake.
                    RowRule::ConditionalColumn {
                        when: RowPredicate::parse("tag = 'VIP'").expect("vip"),
                        column: "name".to_owned(),
                        rule: ColumnRule::Fake {
                            key_ref: "k-fake".to_owned(),
                            kind: FakeKind::LastName,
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

        let base_names = fake_array(
            "name",
            batch.column(2).as_ref(),
            FakeKind::FirstName,
            &EntityType::Patient,
            &extracted,
            &fake_key,
        )
        .expect("base names");
        let vip_names = fake_array(
            "name",
            batch.column(2).as_ref(),
            FakeKind::LastName,
            &EntityType::Patient,
            &extracted,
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
}
