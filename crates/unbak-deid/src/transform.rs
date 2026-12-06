//! [`DeidTransform`] implementing [`unbak_core::Transform`] over Arrow [`RecordBatch`]es.

use std::collections::BTreeMap;
use std::fmt;
use std::sync::Arc;

use arrow_array::builder::BooleanBuilder;
use arrow_array::{ArrayRef, BooleanArray, RecordBatch};
use arrow_schema::SchemaRef;
use arrow_select::filter::filter_record_batch;
use arrow_select::zip::zip;
use unbak_core::{KeyProvider, SecretBytes, Sensitive, Transform};
use unbak_policy::{ColumnRule, CompiledColumnPlan, CompiledTablePlan, EntityType};
use unbak_types::LogicalType;

use crate::date_shift::{DEFAULT_REFERENCE_DATE_DAYS, date_shift_array};
use crate::entity::{EntityLinkMap, extract_entity_keys};
use crate::error::{DeidError, Result};
use crate::fake::fake_array;
use crate::redact::{cast_array, generalize_array, null_array, redact_array};
use crate::tokenize::tokenize_array;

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
    reference_date_days: i32,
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
            reference_date_days: DEFAULT_REFERENCE_DATE_DAYS,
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
        self.reference_date_days = days;
        self
    }

    /// Borrow the compiled policy plan executed by this transform.
    #[must_use]
    pub fn plan(&self) -> &CompiledTablePlan {
        &self.plan
    }

    fn apply_inner(&self, batch: &RecordBatch) -> Result<RecordBatch> {
        self.validate_input_schema(&batch.schema())?;

        // 1. Apply row exclusions (`ExcludeWhen`).
        let filtered = self.apply_exclusions(batch)?;
        if filtered.num_rows() == 0 {
            return Ok(RecordBatch::new_empty(Arc::clone(&self.output_schema)));
        }

        // 2. Cache extracted entity-key columns (wrapped in Sensitive<String>).
        let mut entity_key_cache: BTreeMap<String, Vec<Option<Sensitive<String>>>> =
            BTreeMap::new();
        for col in &self.plan.output_columns {
            if let Some(ref key_col) = col.entity_key_column
                && !entity_key_cache.contains_key(key_col)
            {
                entity_key_cache.insert(key_col.clone(), extract_entity_keys(&filtered, key_col)?);
            }
        }
        for cond in &self.plan.conditional_rules {
            if let Some(ref key_col) = cond.entity_key_column
                && !entity_key_cache.contains_key(key_col)
            {
                entity_key_cache.insert(key_col.clone(), extract_entity_keys(&filtered, key_col)?);
            }
        }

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

            let mut current = self.apply_column_rule(
                col_plan,
                src_arr,
                &col_plan.rule,
                col_plan.entity_type.as_ref(),
                col_plan.entity_key_column.as_deref(),
                &entity_key_cache,
            )?;

            // Apply any ConditionalColumn overrides targeting this column in policy order.
            for (cond, mask) in self.plan.conditional_rules.iter().zip(cond_masks.iter()) {
                if cond.column == col_plan.name {
                    let override_arr = self.apply_column_rule(
                        col_plan,
                        src_arr,
                        &cond.rule,
                        cond.entity_type.as_ref().or(col_plan.entity_type.as_ref()),
                        cond.entity_key_column
                            .as_deref()
                            .or(col_plan.entity_key_column.as_deref()),
                        &entity_key_cache,
                    )?;
                    current = zip(mask, &override_arr, &current)
                        .map_err(|err| DeidError::arrow("conditional_column_zip", &err))?;
                }
            }

            out_arrays.push(current);
        }

        RecordBatch::try_new(Arc::clone(&self.output_schema), out_arrays)
            .map_err(|err| DeidError::arrow("build_output_batch", &err))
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

    fn apply_column_rule(
        &self,
        col_plan: &CompiledColumnPlan,
        src_arr: &ArrayRef,
        rule: &ColumnRule,
        entity_type: Option<&EntityType>,
        entity_key_column: Option<&str>,
        entity_key_cache: &BTreeMap<String, Vec<Option<Sensitive<String>>>>,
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
                let key = self.lookup_key(key_ref)?;
                let ent = entity_type.unwrap_or(&EntityType::Patient);
                let key_col = entity_key_column.ok_or_else(|| DeidError::MissingColumn {
                    column: col_plan.name.clone(),
                })?;
                let keys =
                    entity_key_cache
                        .get(key_col)
                        .ok_or_else(|| DeidError::MissingColumn {
                            column: key_col.to_owned(),
                        })?;
                fake_array(&col_plan.name, src_arr.as_ref(), *kind, ent, keys, key)
            }
            ColumnRule::DateShift {
                key_ref,
                max_days,
                generalize_over_89,
                ..
            } => {
                let key = self.lookup_key(key_ref)?;
                let ent = entity_type.unwrap_or(&EntityType::Patient);
                let key_col = entity_key_column.ok_or_else(|| DeidError::MissingColumn {
                    column: col_plan.name.clone(),
                })?;
                let keys =
                    entity_key_cache
                        .get(key_col)
                        .ok_or_else(|| DeidError::MissingColumn {
                            column: key_col.to_owned(),
                        })?;
                date_shift_array(
                    &col_plan.name,
                    src_arr.as_ref(),
                    ent,
                    keys,
                    key,
                    *max_days,
                    *generalize_over_89,
                    self.reference_date_days,
                    self.entity_links.as_ref(),
                )
            }
            ColumnRule::Generalize { mode } => {
                generalize_array(&col_plan.name, src_arr.as_ref(), *mode)
            }
            ColumnRule::Cast(target_type) => cast_column(src_arr, target_type),
        }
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
