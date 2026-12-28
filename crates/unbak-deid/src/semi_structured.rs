//! Path-targeted semi-structured masking for JSON (`json_mask`) and XML (`xml_mask`) columns.
//!
//! Parses each non-null string cell as JSON (via `serde_json`) or XML (via a clean-room bounded
//! DOM parser), evaluates ordered [`PathMaskRule`] entries, delegates matched leaf values to
//! existing deterministic `unbak-deid` scalar primitives (preserving `EntityBinding` consistency
//! for `tokenize`, `fake`, and `date_shift`), and serializes the result back to valid JSON or XML.
//!
//! Malformed rows never panic or leak raw cell bytes in error messages; they are handled strictly
//! according to [`ParseErrorFallback`].

use std::borrow::Cow;
#[cfg(test)]
use std::cell::Cell;
use std::collections::BTreeMap;
use std::fmt;
use std::fmt::Write as _;

use arrow_array::{Array, ArrayRef};
use serde_json::Value;
use unbak_core::{BudgetPermit, ByteBudget, SecretBytes, Sensitive};
use unbak_policy::{
    ColumnRule, CsvIndexMaskRule, EntityType, FakeKind, GeneralizeMode, JsonPath,
    MAX_CSV_FIELD_INDEX, MAX_CSV_INDEX_RULES, NoiseMode, ParseErrorFallback, PathMaskRule, XPath,
    XPathPredicate, validate_csv_mask_config,
};
#[cfg(test)]
use unbak_policy::{JsonPathSegment, XPathAxis, XPathNodeTest, XPathStep};
use unbak_types::LogicalType;
use zeroize::{Zeroize, Zeroizing};

use crate::categorical::{WeightedCategoryTable, sample_custom_categorical_leaf};
use crate::character_scramble::character_scramble_str_into;
#[cfg(test)]
use crate::composite_string::SemiStructuredScratch;
#[cfg(test)]
use crate::composite_string::run_standalone_composite_string_with_budget;
use crate::composite_string::{
    CompositeStringExecCtx, CsvFieldSlot, CsvScratch, RowTransformCtx, run_composite_string_array,
    run_standalone_composite_string,
};
#[cfg(test)]
use crate::date_shift::DateShiftRef;
use crate::date_shift::{DateOffsetCacheKey, DateShiftPrefixes, civil_from_days, days_from_civil};
use crate::entity::{
    DOMAIN_CHAR_SCRAMBLE, DOMAIN_CUSTOM_CATEGORICAL, DOMAIN_FAKE, DOMAIN_FAKE_LINKED, DOMAIN_FPE,
    DOMAIN_NOISE, DOMAIN_RANDOM_NUMBER, DOMAIN_TOKENIZE, ENTITY_KEY_ABSENT_TAG,
    ENTITY_KEY_PRESENT_TAG, EntityLinkMap, FramedHmacPrefix,
};
use crate::error::{DeidError, Result};
use crate::fake::{LinkedFakeSeedCacheKey, format_fake_into};
use crate::noise::noise_scalar_f64;
use crate::path_automaton::{
    CompiledJsonPlan, CompiledXmlPlan, XmlPlanOutcome, apply_json_plan, apply_xml_plan,
};
use crate::random_number::random_number_scalar_f64;
use crate::redact::{generalize_zip3_bytes, redact_str, redact_str_into};
use crate::sequential::SequentialCounter;
use crate::tokenize::{fpe_tokenize_str_into, tokenize_str_into};

/// Maximum XML/HTML element nesting depth permitted by the clean-room DOM parser.
const MAX_XML_NESTING_DEPTH: usize = 128;

/// Maximum number of delimited fields permitted in a single CSV cell before treating the row as a
/// parse error.
pub const MAX_CSV_FIELDS_PER_CELL: usize = 1_024;

/// Maximum number of recursive path-traversal steps permitted per JSON or XML document across all
/// configured path rules before aborting with [`DeidError::TraversalBudgetExceeded`].
pub const MAX_PATH_TRAVERSAL_STEPS: usize = 100_000;

pub(crate) struct TraversalBudget {
    remaining: usize,
    max_steps: usize,
    format: SemiStructuredFormat,
    row_index: usize,
}

impl TraversalBudget {
    const fn new(max_steps: usize, format: SemiStructuredFormat, row_index: usize) -> Self {
        Self {
            remaining: max_steps,
            max_steps,
            format,
            row_index,
        }
    }

    pub(crate) fn consume_step(&mut self, column: &str) -> Result<()> {
        self.consume_steps(1, column)
    }

    pub(crate) fn consume_steps(&mut self, steps: usize, column: &str) -> Result<()> {
        if steps > self.remaining {
            self.remaining = 0;
            return Err(DeidError::TraversalBudgetExceeded {
                column: column.to_owned(),
                format: self.format.as_str(),
                row_index: self.row_index,
                max_steps: self.max_steps,
            });
        }
        self.remaining -= steps;
        Ok(())
    }
}

/// Pending-byte flush threshold for [`RowByteTracker`] so per-field and per-node reservations
/// coalesce into chunked [`ByteBudget::try_acquire`] calls while still bounding bursts.
const ROW_BYTE_TRACKER_FLUSH_THRESHOLD: usize = 4_096;

/// Accumulates per-row [`BudgetPermit`] reservations against an optional [`ByteBudget`] so DOM
/// and CSV field-vector allocations stay bounded and are released when the parsed row is dropped.
struct RowByteTracker<'a> {
    budget: Option<&'a ByteBudget>,
    permit: Option<BudgetPermit>,
    used_bytes: usize,
    pending_bytes: usize,
}

impl<'a> RowByteTracker<'a> {
    const fn new(budget: Option<&'a ByteBudget>) -> Self {
        Self {
            budget,
            permit: None,
            used_bytes: 0,
            pending_bytes: 0,
        }
    }

    fn reserve(&mut self, bytes: usize) -> Result<()> {
        let Some(b) = self.budget else {
            return Ok(());
        };
        if bytes == 0 {
            return Ok(());
        }
        let new_pending = self.pending_bytes.saturating_add(bytes);
        let total = self.used_bytes.saturating_add(new_pending);
        if total > b.capacity() {
            return Err(unbak_core::Error::BudgetExceeded {
                requested: total,
                capacity: b.capacity(),
            }
            .into());
        }
        self.pending_bytes = new_pending;
        if self.pending_bytes >= ROW_BYTE_TRACKER_FLUSH_THRESHOLD {
            self.flush()?;
        }
        Ok(())
    }

    fn flush(&mut self) -> Result<()> {
        let Some(b) = self.budget else {
            return Ok(());
        };
        let bytes = self.pending_bytes;
        if bytes == 0 {
            return Ok(());
        }
        self.pending_bytes = 0;
        let total = self.used_bytes.saturating_add(bytes);
        let permit = b
            .try_acquire(bytes)?
            .ok_or_else(|| unbak_core::Error::BudgetExceeded {
                requested: total,
                capacity: b.capacity(),
            })?;
        if let Some(existing) = self.permit.as_mut() {
            existing.merge(permit)?;
        } else {
            self.permit = Some(permit);
        }
        self.used_bytes = total;
        Ok(())
    }

    fn into_permit(mut self) -> Result<Option<BudgetPermit>> {
        self.flush()?;
        Ok(self.permit)
    }
}

struct CsvByteTracker<'a> {
    row: RowByteTracker<'a>,
    owned_buf_charged: usize,
    owned_field_tmp_charged: usize,
}

impl<'a> CsvByteTracker<'a> {
    const fn new(budget: Option<&'a ByteBudget>) -> Self {
        Self {
            row: RowByteTracker::new(budget),
            owned_buf_charged: 0,
            owned_field_tmp_charged: 0,
        }
    }

    fn reserve(&mut self, bytes: usize) -> Result<()> {
        self.row.reserve(bytes)
    }

    fn sync_scratch_capacities(&mut self, csv: &CsvScratch) -> Result<()> {
        Self::sync_buf_capacity(&mut self.row, &csv.owned_buf, &mut self.owned_buf_charged)?;
        Self::sync_buf_capacity(
            &mut self.row,
            &csv.owned_field_tmp,
            &mut self.owned_field_tmp_charged,
        )
    }

    fn sync_buf_capacity(
        row: &mut RowByteTracker<'_>,
        buf: &String,
        charged: &mut usize,
    ) -> Result<()> {
        let cap = buf.capacity();
        if cap > *charged {
            row.reserve(cap.saturating_sub(*charged))?;
            *charged = cap;
        }
        Ok(())
    }

    fn push_owned_str(&mut self, owned_buf: &mut String, s: &str) -> Result<()> {
        Self::push_str_budgeted(&mut self.row, owned_buf, &mut self.owned_buf_charged, s)
    }

    fn push_owned_char(&mut self, owned_buf: &mut String, ch: char) -> Result<()> {
        Self::push_char_budgeted(&mut self.row, owned_buf, &mut self.owned_buf_charged, ch)
    }

    fn push_tmp_str(&mut self, tmp: &mut String, s: &str) -> Result<()> {
        Self::push_str_budgeted(&mut self.row, tmp, &mut self.owned_field_tmp_charged, s)
    }

    fn push_str_budgeted(
        row: &mut RowByteTracker<'_>,
        buf: &mut String,
        charged: &mut usize,
        s: &str,
    ) -> Result<()> {
        let needed = buf.len().saturating_add(s.len());
        if needed > *charged {
            row.reserve(needed.saturating_sub(*charged))?;
            *charged = needed;
        }
        buf.push_str(s);
        Self::sync_buf_capacity(row, buf, charged)
    }

    fn push_char_budgeted(
        row: &mut RowByteTracker<'_>,
        buf: &mut String,
        charged: &mut usize,
        ch: char,
    ) -> Result<()> {
        let needed = buf.len().saturating_add(ch.len_utf8());
        if needed > *charged {
            row.reserve(needed.saturating_sub(*charged))?;
            *charged = needed;
        }
        buf.push(ch);
        Self::sync_buf_capacity(row, buf, charged)
    }

    fn into_permit(self) -> Result<Option<BudgetPermit>> {
        self.row.into_permit()
    }
}

/// Semi-structured document format targeted by [`mask_semi_structured_array`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SemiStructuredFormat {
    /// JSON document masked using `JSONPath` rules.
    Json,
    /// XML document masked using `XPath` rules.
    Xml,
    /// HTML5 fragment/document masked using `XPath` rules.
    Html,
    /// Delimited-text (RFC 4180 CSV) cell masked by zero-based field index.
    Csv,
}

impl SemiStructuredFormat {
    /// Static format label used in value-free diagnostics.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Json => "json",
            Self::Xml => "xml",
            Self::Html => "html",
            Self::Csv => "csv",
        }
    }
}

#[cfg(test)]
thread_local! {
    static SEMI_STRUCTURED_COMPILE_COUNT: Cell<usize> = const { Cell::new(0) };
}

#[cfg(test)]
pub(crate) fn reset_compile_count_for_test() {
    SEMI_STRUCTURED_COMPILE_COUNT.with(|c| c.set(0));
}

#[cfg(test)]
pub(crate) fn compile_count_for_test() -> usize {
    SEMI_STRUCTURED_COMPILE_COUNT.with(Cell::get)
}

/// Immutable, `Send + Sync` compiled semi-structured masking plan storing parsed `JsonPath` or
/// `XPath` ASTs paired with pre-resolved, pre-keyed [`CompiledLeafRule`] state.
pub(crate) struct CompiledSemiStructuredPlan {
    rules: CompiledPathRules,
}

enum CompiledPathRules {
    Json(CompiledJsonPlan),
    Xml(CompiledXmlPlan),
    Html(CompiledXmlPlan),
    Csv(Box<CompiledCsvPlan>),
}

pub(crate) struct CompiledCsvPlan {
    delimiter: char,
    quote_char: Option<char>,
    preserve_quotes: bool,
    /// Contiguous compiled leaf rules grouped by `target_idx`, preserving declaration order
    /// within each field index.
    rules: Vec<CompiledLeafRule>,
    /// Direct `O(1)` lookup table indexed by `field_idx`, storing `(start, len)` spans into
    /// [`Self::rules`].
    index_spans: Vec<(u16, u16)>,
    default_rule: Option<CompiledLeafRule>,
}

impl CompiledCsvPlan {
    fn rules_for_field(&self, field_idx: usize) -> &[CompiledLeafRule] {
        let Some(&(start, len)) = self.index_spans.get(field_idx) else {
            return &[];
        };
        if len == 0 {
            return &[];
        }
        let start = usize::from(start);
        let end = start.saturating_add(usize::from(len));
        self.rules.get(start..end).unwrap_or(&[])
    }
}

impl fmt::Debug for CompiledSemiStructuredPlan {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let (format, rule_count) = match &self.rules {
            CompiledPathRules::Json(plan) => (SemiStructuredFormat::Json, plan.rule_count()),
            CompiledPathRules::Xml(plan) => (SemiStructuredFormat::Xml, plan.rule_count()),
            CompiledPathRules::Html(plan) => (SemiStructuredFormat::Html, plan.rule_count()),
            CompiledPathRules::Csv(plan) => (SemiStructuredFormat::Csv, plan.rules.len()),
        };
        f.debug_struct("CompiledSemiStructuredPlan")
            .field("format", &format)
            .field("rule_count", &rule_count)
            .finish_non_exhaustive()
    }
}

pub(crate) enum CompiledLeafRule {
    Keep,
    Drop,
    Null,
    Redact {
        mask_char: char,
        keep_last: usize,
    },
    CharacterScramble {
        preserve_case: bool,
        consistent_prefix: Option<FramedHmacPrefix>,
    },
    Tokenize {
        tok_prefix: FramedHmacPrefix,
        fpe_prefix: Option<FramedHmacPrefix>,
    },
    Fake {
        kind: FakeKind,
        present_prefix: FramedHmacPrefix,
        absent_val: String,
        scope_bytes: Vec<u8>,
        entity_type: EntityType,
        key_ref: String,
        link_group: Option<String>,
    },
    DateShift {
        prefixes: DateShiftPrefixes,
        entity_type: EntityType,
        key_ref: String,
        max_days: u16,
        generalize_over_89: bool,
    },
    Generalize {
        mode: GeneralizeMode,
    },
    Cast(LogicalType),
    Noise {
        mode: NoiseMode,
        scale: f64,
        min: Option<f64>,
        max: Option<f64>,
        consistent_prefix: Option<FramedHmacPrefix>,
        preserve_nulls: bool,
    },
    Constant {
        value: String,
        preserve_nulls: bool,
    },
    FindAndReplace(crate::find_and_replace::CompiledFindAndReplacePlan),
    CustomCategorical {
        table: WeightedCategoryTable,
        consistent_prefix: Option<FramedHmacPrefix>,
        scope_bytes: Vec<u8>,
    },
    SequentialInteger {
        counter: SequentialCounter,
        preserve_nulls: bool,
    },
    RandomNumber {
        min: f64,
        max: f64,
        consistent_prefix: Option<FramedHmacPrefix>,
        preserve_nulls: bool,
    },
}

impl CompiledLeafRule {
    #[expect(clippy::too_many_lines)]
    pub(crate) fn compile(
        column: &str,
        rule: &ColumnRule,
        column_entity_type: &EntityType,
        keys: &BTreeMap<String, SecretBytes>,
    ) -> Result<Self> {
        match rule {
            ColumnRule::Keep => Ok(Self::Keep),
            ColumnRule::Drop => Ok(Self::Drop),
            ColumnRule::Null => Ok(Self::Null),
            ColumnRule::Redact {
                mask_char,
                keep_last,
            } => Ok(Self::Redact {
                mask_char: *mask_char,
                keep_last: *keep_last,
            }),
            ColumnRule::CharacterScramble {
                preserve_case,
                consistent,
                key_ref,
                ..
            } => {
                let consistent_prefix = if *consistent {
                    let kr = key_ref.as_deref().unwrap_or("");
                    let key = lookup_key(keys, kr)?;
                    let entity_tag = column_entity_type.domain_tag().as_bytes();
                    Some(FramedHmacPrefix::new(key, DOMAIN_CHAR_SCRAMBLE).with_part(entity_tag))
                } else {
                    None
                };
                Ok(Self::CharacterScramble {
                    preserve_case: *preserve_case,
                    consistent_prefix,
                })
            }
            ColumnRule::Tokenize {
                key_ref,
                format_preserving,
            } => {
                let key = lookup_key(keys, key_ref)?;
                let entity_tag = column_entity_type.domain_tag().as_bytes();
                let tok_prefix = FramedHmacPrefix::new(key, DOMAIN_TOKENIZE).with_part(entity_tag);
                let fpe_prefix = format_preserving
                    .then(|| FramedHmacPrefix::new(key, DOMAIN_FPE).with_part(entity_tag));
                Ok(Self::Tokenize {
                    tok_prefix,
                    fpe_prefix,
                })
            }
            ColumnRule::Fake {
                key_ref,
                kind,
                link_group,
                ..
            } => Self::compile_fake(
                column,
                key_ref,
                *kind,
                link_group.as_deref(),
                column_entity_type,
                keys,
            ),
            ColumnRule::DateShift {
                key_ref,
                max_days,
                entity_type,
                generalize_over_89,
                ..
            } => {
                let key = lookup_key(keys, key_ref)?;
                let eff_entity = entity_type.as_ref().unwrap_or(column_entity_type).clone();
                let prefixes = DateShiftPrefixes::new(key, &eff_entity, *max_days);
                Ok(Self::DateShift {
                    prefixes,
                    entity_type: eff_entity,
                    key_ref: key_ref.clone(),
                    max_days: *max_days,
                    generalize_over_89: *generalize_over_89,
                })
            }
            ColumnRule::Generalize { mode } => Ok(Self::Generalize { mode: *mode }),
            ColumnRule::Cast(target) => Ok(Self::Cast(target.clone())),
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
                let consistent_prefix = if *consistent {
                    let kr = key_ref.as_deref().unwrap_or("");
                    let key = lookup_key(keys, kr)?;
                    let entity_tag = column_entity_type.domain_tag().as_bytes();
                    Some(
                        FramedHmacPrefix::new(key, DOMAIN_NOISE)
                            .with_part(entity_tag)
                            .with_part(column.as_bytes()),
                    )
                } else {
                    None
                };
                Ok(Self::Noise {
                    mode: *mode,
                    scale: scale.get(),
                    min: min.map(unbak_policy::FiniteF64::get),
                    max: max.map(unbak_policy::FiniteF64::get),
                    consistent_prefix,
                    preserve_nulls: *preserve_nulls,
                })
            }
            ColumnRule::Constant {
                value,
                preserve_nulls,
            } => Ok(Self::Constant {
                value: value.clone(),
                preserve_nulls: *preserve_nulls,
            }),
            ColumnRule::FindAndReplace {
                find,
                replace,
                use_regex,
            } => Ok(Self::FindAndReplace(
                crate::find_and_replace::CompiledFindAndReplacePlan::compile(
                    column, find, replace, *use_regex,
                )?,
            )),
            ColumnRule::JsonMask { .. }
            | ColumnRule::XmlMask { .. }
            | ColumnRule::HtmlMask { .. }
            | ColumnRule::CsvMask { .. }
            | ColumnRule::RegexMask { .. }
            | ColumnRule::Categorical { .. }
            | ColumnRule::Continuous { .. } => {
                Err(DeidError::Policy(unbak_policy::PolicyError::InvalidRule {
                    table: "<runtime>".to_owned(),
                    column: column.to_owned(),
                    reason: "nested composite/two-pass masks (`json_mask`/`xml_mask`/`html_mask`/`csv_mask`/`regex_mask`/`categorical`/`continuous`) are forbidden"
                        .to_owned(),
                }))
            }
            ColumnRule::CustomCategorical {
                values,
                consistent,
                key_ref,
                ..
            } => {
                let table = WeightedCategoryTable::from_entries("<runtime>", column, values)?;
                let consistent_prefix = if *consistent {
                    let kr = key_ref.as_deref().unwrap_or("");
                    let key = lookup_key(keys, kr)?;
                    let entity_tag = column_entity_type.domain_tag().as_bytes();
                    Some(
                        FramedHmacPrefix::new(key, DOMAIN_CUSTOM_CATEGORICAL).with_part(entity_tag),
                    )
                } else {
                    None
                };
                Ok(Self::CustomCategorical {
                    table,
                    consistent_prefix,
                    scope_bytes: column.as_bytes().to_vec(),
                })
            }
            ColumnRule::SequentialInteger {
                start,
                step,
                preserve_nulls,
            } => Ok(Self::SequentialInteger {
                counter: SequentialCounter::new(column, *start, *step)?,
                preserve_nulls: *preserve_nulls,
            }),
            ColumnRule::RandomNumber {
                min,
                max,
                consistent,
                key_ref,
                preserve_nulls,
                ..
            } => {
                let consistent_prefix = if *consistent {
                    let kr = key_ref.as_deref().unwrap_or("");
                    let key = lookup_key(keys, kr)?;
                    let entity_tag = column_entity_type.domain_tag().as_bytes();
                    Some(
                        FramedHmacPrefix::new(key, DOMAIN_RANDOM_NUMBER)
                            .with_part(entity_tag)
                            .with_part(column.as_bytes()),
                    )
                } else {
                    None
                };
                Ok(Self::RandomNumber {
                    min: min.get(),
                    max: max.get(),
                    consistent_prefix,
                    preserve_nulls: *preserve_nulls,
                })
            }
            ColumnRule::Template { .. }
            | ColumnRule::Algebraic { .. }
            | ColumnRule::CrossTableSum { .. } => {
                let kind = match rule {
                    ColumnRule::Template { .. } => "template",
                    ColumnRule::Algebraic { .. } => "algebraic",
                    ColumnRule::CrossTableSum { .. } => "cross_table_sum",
                    _ => "rule",
                };
                Err(DeidError::Policy(unbak_policy::PolicyError::InvalidRule {
                    table: "<runtime>".to_owned(),
                    column: column.to_owned(),
                    reason: format!(
                        "`{kind}` cannot be nested inside semi-structured or regex masks"
                    ),
                }))
            }
            ColumnRule::EventTimestamps { .. } => Err(DeidError::Policy(
                unbak_policy::PolicyError::InvalidRule {
                    table: "<runtime>".to_owned(),
                    column: column.to_owned(),
                    reason:
                        "`event_timestamps` cannot be nested inside semi-structured or regex masks"
                            .to_owned(),
                },
            )),
        }
    }

    fn compile_fake(
        column: &str,
        key_ref: &str,
        kind: FakeKind,
        link_group: Option<&str>,
        column_entity_type: &EntityType,
        keys: &BTreeMap<String, SecretBytes>,
    ) -> Result<Self> {
        let key = lookup_key(keys, key_ref)?;
        let entity_tag = column_entity_type.domain_tag().as_bytes();
        let trimmed_group = link_group.map(|g| g.trim().to_owned());
        let (domain, scope_bytes, linked) = match trimmed_group.as_deref() {
            Some(group) => (DOMAIN_FAKE_LINKED, group.as_bytes().to_vec(), true),
            None => (DOMAIN_FAKE, column.as_bytes().to_vec(), false),
        };
        let fake_prefix = FramedHmacPrefix::new(key, domain).with_part(entity_tag);
        let present_prefix = fake_prefix.with_part(ENTITY_KEY_PRESENT_TAG);
        let absent_seed = fake_prefix.finalize_with(&[ENTITY_KEY_ABSENT_TAG, &scope_bytes]);
        let mut absent_buf = String::new();
        let absent_val = format_fake_into(kind, &absent_seed, linked, &mut absent_buf)
            .map_or(absent_buf, str::to_owned);
        Ok(Self::Fake {
            kind,
            present_prefix,
            absent_val,
            scope_bytes,
            entity_type: column_entity_type.clone(),
            key_ref: key_ref.to_owned(),
            link_group: trimmed_group,
        })
    }
}

impl CompiledSemiStructuredPlan {
    /// Parse all `JsonPath`/`XPath` rules and precompute all leaf key/HMAC state once.
    pub(crate) fn compile(
        column: &str,
        format: SemiStructuredFormat,
        path_rules: &[PathMaskRule],
        entity_type: &EntityType,
        keys: &BTreeMap<String, SecretBytes>,
    ) -> Result<Self> {
        #[cfg(test)]
        SEMI_STRUCTURED_COMPILE_COUNT.with(|c| c.set(c.get() + 1));

        match format {
            SemiStructuredFormat::Json => {
                let mut compiled = Vec::with_capacity(path_rules.len());
                for pr in path_rules {
                    let parsed = JsonPath::parse(&pr.path).map_err(|reason| {
                        unbak_policy::PolicyError::InvalidRule {
                            table: "<runtime>".to_owned(),
                            column: column.to_owned(),
                            reason,
                        }
                    })?;
                    let leaf =
                        CompiledLeafRule::compile(column, pr.rule.as_ref(), entity_type, keys)?;
                    compiled.push((parsed, leaf));
                }
                Ok(Self {
                    rules: CompiledPathRules::Json(CompiledJsonPlan::compile(compiled)),
                })
            }
            SemiStructuredFormat::Xml | SemiStructuredFormat::Html => {
                let mut compiled = Vec::with_capacity(path_rules.len());
                for pr in path_rules {
                    let parsed = XPath::parse(&pr.path).map_err(|reason| {
                        unbak_policy::PolicyError::InvalidRule {
                            table: "<runtime>".to_owned(),
                            column: column.to_owned(),
                            reason,
                        }
                    })?;
                    let leaf =
                        CompiledLeafRule::compile(column, pr.rule.as_ref(), entity_type, keys)?;
                    compiled.push((parsed, leaf));
                }
                let rules = if matches!(format, SemiStructuredFormat::Html) {
                    CompiledPathRules::Html(CompiledXmlPlan::compile_html(compiled))
                } else {
                    CompiledPathRules::Xml(CompiledXmlPlan::compile(compiled))
                };
                Ok(Self { rules })
            }
            SemiStructuredFormat::Csv => {
                Err(DeidError::Policy(unbak_policy::PolicyError::InvalidRule {
                    table: "<runtime>".to_owned(),
                    column: column.to_owned(),
                    reason: "`csv_mask` must be compiled via `compile_csv`".to_owned(),
                }))
            }
        }
    }

    #[expect(clippy::too_many_arguments)]
    pub(crate) fn compile_csv(
        column: &str,
        delimiter: char,
        quote_char: Option<char>,
        preserve_quotes: bool,
        index_rules: &[CsvIndexMaskRule],
        default_rule: Option<&ColumnRule>,
        entity_type: &EntityType,
        keys: &BTreeMap<String, SecretBytes>,
    ) -> Result<Self> {
        #[cfg(test)]
        SEMI_STRUCTURED_COMPILE_COUNT.with(|c| c.set(c.get() + 1));

        validate_csv_mask_config(delimiter, quote_char).map_err(|err| {
            DeidError::Policy(unbak_policy::PolicyError::InvalidRule {
                table: "<runtime>".to_owned(),
                column: column.to_owned(),
                reason: err.to_string(),
            })
        })?;
        if index_rules.len() > MAX_CSV_INDEX_RULES {
            return Err(DeidError::Policy(unbak_policy::PolicyError::InvalidRule {
                table: "<runtime>".to_owned(),
                column: column.to_owned(),
                reason: format!("`csv_mask` exceeds maximum of {MAX_CSV_INDEX_RULES} index rules"),
            }));
        }
        let mut grouped: BTreeMap<usize, Vec<CompiledLeafRule>> = BTreeMap::new();
        for ir in index_rules {
            if ir.index >= MAX_CSV_FIELD_INDEX {
                return Err(DeidError::Policy(unbak_policy::PolicyError::InvalidRule {
                    table: "<runtime>".to_owned(),
                    column: column.to_owned(),
                    reason: format!(
                        "`csv_mask` field index {} must be < {MAX_CSV_FIELD_INDEX}",
                        ir.index
                    ),
                }));
            }
            let leaf = CompiledLeafRule::compile(column, ir.rule.as_ref(), entity_type, keys)?;
            grouped.entry(ir.index).or_default().push(leaf);
        }
        let mut rules = Vec::with_capacity(index_rules.len());
        let mut index_spans = match grouped.keys().next_back().copied() {
            Some(max_index) => vec![(0_u16, 0_u16); max_index.saturating_add(1)],
            None => Vec::new(),
        };
        for (idx, group) in grouped {
            let start = u16::try_from(rules.len()).unwrap_or(u16::MAX);
            let len = u16::try_from(group.len()).unwrap_or(u16::MAX);
            rules.extend(group);
            if let Some(span) = index_spans.get_mut(idx) {
                *span = (start, len);
            }
        }
        let compiled_default = match default_rule {
            Some(rule) => Some(CompiledLeafRule::compile(column, rule, entity_type, keys)?),
            None => None,
        };
        Ok(Self {
            rules: CompiledPathRules::Csv(Box::new(CompiledCsvPlan {
                delimiter,
                quote_char,
                preserve_quotes,
                rules,
                index_spans,
                default_rule: compiled_default,
            })),
        })
    }

    const fn format(&self) -> SemiStructuredFormat {
        match self.rules {
            CompiledPathRules::Json(_) => SemiStructuredFormat::Json,
            CompiledPathRules::Xml(_) => SemiStructuredFormat::Xml,
            CompiledPathRules::Html(_) => SemiStructuredFormat::Html,
            CompiledPathRules::Csv(_) => SemiStructuredFormat::Csv,
        }
    }
}

/// Apply RFC 4180 CSV field-index masking to an Arrow `Utf8` or `LargeUtf8` array.
///
/// # Errors
/// Returns [`DeidError`] if the array type is not `Utf8`/`LargeUtf8`, if a referenced key is
/// missing, if the CSV configuration is invalid, if `entity_keys` length mismatches, or if a row
/// fails to parse with `on_parse_error == ParseErrorFallback::FailRun`.
#[expect(clippy::too_many_arguments)]
pub fn mask_csv_array(
    column: &str,
    array: &dyn Array,
    delimiter: char,
    quote_char: Option<char>,
    preserve_quotes: bool,
    index_rules: &[CsvIndexMaskRule],
    default_rule: Option<&ColumnRule>,
    on_parse_error: ParseErrorFallback,
    entity_type: &EntityType,
    entity_keys: Option<&[Option<Sensitive<String>>]>,
    keys: &BTreeMap<String, SecretBytes>,
    date_ref: i32,
    entity_links: Option<&EntityLinkMap>,
) -> Result<ArrayRef> {
    run_standalone_composite_string(
        column,
        array,
        entity_keys,
        date_ref,
        entity_links,
        || {
            CompiledSemiStructuredPlan::compile_csv(
                column,
                delimiter,
                quote_char,
                preserve_quotes,
                index_rules,
                default_rule,
                entity_type,
                keys,
            )
        },
        |compiled, exec_ctx| {
            mask_semi_structured_array_compiled(column, array, compiled, on_parse_error, exec_ctx)
        },
    )
}

/// Apply path-targeted JSON or XML masking to an Arrow `Utf8` or `LargeUtf8` array.
///
/// # Errors
/// Returns [`DeidError`] if the array type is not `Utf8`/`LargeUtf8`, if a referenced key is
/// missing, if a path expression is invalid, if `entity_keys` length mismatches, or if a row
/// fails to parse with `on_parse_error == ParseErrorFallback::FailRun`.
#[expect(clippy::too_many_arguments)]
pub fn mask_semi_structured_array(
    column: &str,
    array: &dyn Array,
    format: SemiStructuredFormat,
    path_rules: &[PathMaskRule],
    on_parse_error: ParseErrorFallback,
    entity_type: &EntityType,
    entity_keys: Option<&[Option<Sensitive<String>>]>,
    keys: &BTreeMap<String, SecretBytes>,
    date_ref: i32,
    entity_links: Option<&EntityLinkMap>,
) -> Result<ArrayRef> {
    run_standalone_composite_string(
        column,
        array,
        entity_keys,
        date_ref,
        entity_links,
        || CompiledSemiStructuredPlan::compile(column, format, path_rules, entity_type, keys),
        |compiled, exec_ctx| {
            mask_semi_structured_array_compiled(column, array, compiled, on_parse_error, exec_ctx)
        },
    )
}

enum DocumentMaskOutcome {
    Masked,
    Unmodified,
    Dropped,
    ParseError,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LeafMutation {
    Unmodified,
    Modified,
    Dropped,
}

pub(crate) fn mask_semi_structured_array_compiled<'a>(
    column: &str,
    array: &dyn Array,
    compiled: &'a CompiledSemiStructuredPlan,
    on_parse_error: ParseErrorFallback,
    exec_ctx: CompositeStringExecCtx<'a, '_>,
) -> Result<ArrayRef> {
    let format = compiled.format();
    let op = match format {
        SemiStructuredFormat::Json => "json_mask",
        SemiStructuredFormat::Xml => "xml_mask",
        SemiStructuredFormat::Html => "html_mask",
        SemiStructuredFormat::Csv => "csv_mask",
    };

    let byte_budget = exec_ctx.byte_budget;
    run_composite_string_array(
        column,
        array,
        op,
        64,
        exec_ctx,
        |row_idx, raw, row_ctx, sink| {
            let mut budget = TraversalBudget::new(MAX_PATH_TRAVERSAL_STEPS, format, row_idx);
            let masked = match &compiled.rules {
                CompiledPathRules::Json(plan) => {
                    mask_json_document(raw, plan, row_ctx, &mut budget)
                }
                CompiledPathRules::Xml(plan) => mask_xml_document(raw, plan, row_ctx, &mut budget),
                CompiledPathRules::Html(plan) => {
                    mask_html_document(raw, plan, row_ctx, &mut budget, byte_budget)
                }
                CompiledPathRules::Csv(plan) => {
                    mask_csv_cell(raw, plan, row_ctx, &mut budget, byte_budget)
                }
            };

            match masked {
                Ok(DocumentMaskOutcome::Masked) => {
                    sink.append_value(&row_ctx.scratch.serialize_buf);
                }
                Ok(DocumentMaskOutcome::Unmodified) => {
                    sink.append_value(raw);
                }
                Ok(DocumentMaskOutcome::Dropped) => sink.append_null(),
                Ok(DocumentMaskOutcome::ParseError) => match on_parse_error {
                    ParseErrorFallback::Null => sink.append_null(),
                    ParseErrorFallback::Redact => sink.append_value(&redact_str(raw, '*', 0)),
                    ParseErrorFallback::FailRun => {
                        return Err(DeidError::ParseError {
                            column: column.to_owned(),
                            format: format.as_str(),
                            row_index: row_idx,
                        });
                    }
                    ParseErrorFallback::Keep => sink.append_value(raw),
                },
                Err(deid_err) => return Err(deid_err),
            }
            Ok(())
        },
    )
}

// ---------------------------------------------------------------------------
// Leaf scalar delegation
// ---------------------------------------------------------------------------

pub(crate) enum LeafActionResult<'a> {
    Keep,
    Remove,
    Null,
    ReplaceOutBuf,
    ReplaceFpeBuf,
    ReplaceScrambleBuf,
    ReplaceStr(&'a str),
}

#[expect(clippy::too_many_lines)]
pub(crate) fn apply_leaf_rule<'a>(
    raw_value: &str,
    rule: &'a CompiledLeafRule,
    ctx: &mut RowTransformCtx<'a, '_>,
) -> Result<LeafActionResult<'a>> {
    match rule {
        CompiledLeafRule::Keep => Ok(LeafActionResult::Keep),
        CompiledLeafRule::Drop => Ok(LeafActionResult::Remove),
        CompiledLeafRule::Null => Ok(LeafActionResult::Null),
        CompiledLeafRule::Redact {
            mask_char,
            keep_last,
        } => {
            redact_str_into(raw_value, *mask_char, *keep_last, &mut ctx.scratch.out_buf);
            Ok(LeafActionResult::ReplaceOutBuf)
        }
        CompiledLeafRule::CharacterScramble {
            preserve_case,
            consistent_prefix,
        } => {
            character_scramble_str_into(
                ctx.column,
                raw_value,
                *preserve_case,
                consistent_prefix.as_ref(),
                &mut ctx.scratch.scramble,
            )?;
            Ok(LeafActionResult::ReplaceScrambleBuf)
        }
        CompiledLeafRule::Tokenize {
            tok_prefix,
            fpe_prefix,
        } => {
            if let Some(fpe) = fpe_prefix {
                fpe_tokenize_str_into(raw_value, tok_prefix, fpe, &mut ctx.scratch.fpe);
                Ok(LeafActionResult::ReplaceFpeBuf)
            } else {
                tokenize_str_into(raw_value, tok_prefix, &mut ctx.scratch.out_buf);
                Ok(LeafActionResult::ReplaceOutBuf)
            }
        }
        CompiledLeafRule::Fake {
            kind,
            present_prefix,
            absent_val,
            scope_bytes,
            entity_type,
            key_ref,
            link_group,
        } => {
            let Some(ekey) = ctx.entity_key else {
                return Ok(LeafActionResult::ReplaceStr(absent_val.as_str()));
            };
            let linked = link_group.is_some();
            let seed = if let Some(group) = link_group.as_deref() {
                resolve_cached_linked_fake_seed(
                    present_prefix,
                    ekey,
                    scope_bytes,
                    entity_type,
                    key_ref.as_str(),
                    group,
                    ctx,
                )
            } else {
                present_prefix.finalize_with(&[ekey.as_bytes(), scope_bytes])
            };
            if let Some(static_val) =
                format_fake_into(*kind, &seed, linked, &mut ctx.scratch.out_buf)
            {
                Ok(LeafActionResult::ReplaceStr(static_val))
            } else {
                Ok(LeafActionResult::ReplaceOutBuf)
            }
        }
        CompiledLeafRule::DateShift {
            prefixes,
            entity_type,
            key_ref,
            max_days,
            generalize_over_89,
        } => shift_iso_date_into(
            raw_value,
            prefixes,
            entity_type,
            key_ref.as_str(),
            *max_days,
            *generalize_over_89,
            ctx,
        ),
        CompiledLeafRule::Generalize { mode } => {
            generalize_leaf_into(raw_value, *mode, &mut ctx.scratch.out_buf);
            Ok(LeafActionResult::ReplaceOutBuf)
        }
        CompiledLeafRule::Cast(target) => {
            Ok(cast_leaf_into(raw_value, target, &mut ctx.scratch.out_buf))
        }
        CompiledLeafRule::Noise {
            mode,
            scale,
            min,
            max,
            consistent_prefix,
            ..
        } => {
            let trimmed = raw_value.trim();
            if let Ok(parsed) = trimmed.parse::<f64>() {
                let perturbed = noise_scalar_f64(
                    ctx.column,
                    parsed,
                    *mode,
                    *scale,
                    *min,
                    *max,
                    consistent_prefix.as_ref(),
                    &mut ctx.scratch.noise,
                )?;
                ctx.scratch.out_buf.clear();
                if !trimmed.contains('.')
                    && !trimmed.contains('e')
                    && !trimmed.contains('E')
                    && trimmed.parse::<i64>().is_ok()
                {
                    #[expect(clippy::cast_possible_truncation, clippy::cast_precision_loss)]
                    let rounded = if perturbed >= (i64::MAX as f64) {
                        i64::MAX
                    } else if perturbed <= (i64::MIN as f64) {
                        i64::MIN
                    } else {
                        perturbed.round() as i64
                    };
                    let _ = write!(&mut ctx.scratch.out_buf, "{rounded}");
                } else {
                    let _ = write!(&mut ctx.scratch.out_buf, "{perturbed}");
                }
                Ok(LeafActionResult::ReplaceOutBuf)
            } else {
                Ok(LeafActionResult::Keep)
            }
        }
        CompiledLeafRule::Constant { value, .. } => {
            Ok(LeafActionResult::ReplaceStr(value.as_str()))
        }
        CompiledLeafRule::FindAndReplace(plan) => {
            if plan.try_apply_into(ctx.column, 0, raw_value, &mut ctx.scratch.out_buf)? {
                Ok(LeafActionResult::ReplaceOutBuf)
            } else {
                Ok(LeafActionResult::Keep)
            }
        }
        CompiledLeafRule::CustomCategorical {
            table,
            consistent_prefix,
            scope_bytes,
        } => {
            let picked = sample_custom_categorical_leaf(
                ctx.column,
                raw_value,
                table,
                consistent_prefix.as_ref(),
                ctx.entity_key,
                scope_bytes,
                &mut ctx.scratch.categorical_rng,
            )?;
            Ok(LeafActionResult::ReplaceStr(picked))
        }
        CompiledLeafRule::SequentialInteger { counter, .. } => {
            let next_val = counter.next_i64(ctx.column)?;
            ctx.scratch.out_buf.clear();
            let _ = write!(&mut ctx.scratch.out_buf, "{next_val}");
            Ok(LeafActionResult::ReplaceOutBuf)
        }
        CompiledLeafRule::RandomNumber {
            min,
            max,
            consistent_prefix,
            ..
        } => {
            let trimmed = raw_value.trim();
            let sample = random_number_scalar_f64(
                ctx.column,
                trimmed.as_bytes(),
                *min,
                *max,
                consistent_prefix.as_ref(),
                &mut ctx.scratch.categorical_rng,
            )?;
            ctx.scratch.out_buf.clear();
            if !trimmed.contains('.')
                && !trimmed.contains('e')
                && !trimmed.contains('E')
                && trimmed.parse::<i64>().is_ok()
            {
                #[expect(clippy::cast_possible_truncation, clippy::cast_precision_loss)]
                let floored = if sample >= (i64::MAX as f64) {
                    i64::MAX
                } else if sample <= (i64::MIN as f64) {
                    i64::MIN
                } else {
                    sample.floor() as i64
                };
                let _ = write!(&mut ctx.scratch.out_buf, "{floored}");
            } else {
                let _ = write!(&mut ctx.scratch.out_buf, "{sample}");
            }
            Ok(LeafActionResult::ReplaceOutBuf)
        }
    }
}

fn lookup_key<'a>(
    keys: &'a BTreeMap<String, SecretBytes>,
    key_ref: &str,
) -> Result<&'a SecretBytes> {
    keys.get(key_ref).ok_or_else(|| DeidError::MissingKey {
        key_ref: key_ref.to_owned(),
    })
}

fn shift_iso_date_into<'a>(
    raw: &str,
    prefixes: &DateShiftPrefixes,
    entity_type: &'a EntityType,
    key_ref: &'a str,
    max_days: u16,
    generalize_over_89: bool,
    ctx: &mut RowTransformCtx<'a, '_>,
) -> Result<LeafActionResult<'a>> {
    let trimmed = raw.trim();
    let Some((date_part, suffix)) = split_iso_date_prefix(trimmed) else {
        redact_str_into(raw, '*', 0, &mut ctx.scratch.out_buf);
        return Ok(LeafActionResult::ReplaceOutBuf);
    };
    let Some((year, month, day)) = parse_yyyy_mm_dd(date_part) else {
        redact_str_into(raw, '*', 0, &mut ctx.scratch.out_buf);
        return Ok(LeafActionResult::ReplaceOutBuf);
    };
    let days = days_from_civil(year, month, day);
    let shifted_days = if generalize_over_89 && ctx.date_ref.is_age_over_89(days) {
        ctx.date_ref.top_code_days
    } else {
        let offset = resolve_cached_date_offset(prefixes, entity_type, key_ref, max_days, ctx);
        days.checked_add(offset)
            .ok_or_else(|| DeidError::DateOverflow {
                column: ctx.column.to_owned(),
            })?
    };
    let (sy, sm, sd) = civil_from_days(shifted_days);
    ctx.scratch.out_buf.clear();
    ctx.scratch.out_buf.reserve(10 + suffix.len());
    let _ = write!(ctx.scratch.out_buf, "{sy:04}-{sm:02}-{sd:02}{suffix}");
    Ok(LeafActionResult::ReplaceOutBuf)
}

fn resolve_cached_linked_fake_seed<'a>(
    present_prefix: &FramedHmacPrefix,
    entity_key: &str,
    scope_bytes: &[u8],
    entity_type: &'a EntityType,
    key_ref: &'a str,
    link_group: &'a str,
    ctx: &mut RowTransformCtx<'a, '_>,
) -> [u8; 32] {
    if let (Some(key_col), Some(cache_map)) =
        (ctx.entity_key_column, ctx.linked_fake_seeds.as_deref_mut())
    {
        let cache_key = LinkedFakeSeedCacheKey {
            entity_key_column: key_col,
            entity_type,
            key_ref,
            link_group,
        };
        let cache = cache_map.entry(cache_key).or_default();
        if let Some(seed) = cache.get(entity_key) {
            #[cfg(test)]
            if let Some(stats) = ctx.fake_seed_stats.as_deref_mut() {
                stats.cache_hits += 1;
            }
            return seed;
        }
        let seed = present_prefix.finalize_with(&[entity_key.as_bytes(), scope_bytes]);
        cache.insert(entity_key, seed);
        #[cfg(test)]
        if let Some(stats) = ctx.fake_seed_stats.as_deref_mut() {
            stats.computations += 1;
        }
        return seed;
    }
    #[cfg(test)]
    if let Some(stats) = ctx.fake_seed_stats.as_deref_mut() {
        stats.computations += 1;
    }
    present_prefix.finalize_with(&[entity_key.as_bytes(), scope_bytes])
}

fn resolve_cached_date_offset<'a>(
    prefixes: &DateShiftPrefixes,
    entity_type: &'a EntityType,
    key_ref: &'a str,
    max_days: u16,
    ctx: &mut RowTransformCtx<'a, '_>,
) -> i32 {
    let Some(ekey) = ctx.entity_key else {
        return prefixes.absent_offset();
    };
    if let (Some(key_col), Some(cache_map)) =
        (ctx.entity_key_column, ctx.date_offsets.as_deref_mut())
    {
        let cache_key = DateOffsetCacheKey {
            entity_key_column: key_col,
            entity_type,
            key_ref,
            max_days,
        };
        let cache = cache_map.entry(cache_key).or_default();
        if let Some(offset) = cache.get(ekey) {
            #[cfg(test)]
            if let Some(stats) = ctx.date_shift_stats.as_deref_mut() {
                stats.cache_hits += 1;
            }
            return offset;
        }
        let offset = prefixes.offset_for_present(entity_type, ekey, ctx.entity_links);
        cache.insert(ekey, offset);
        #[cfg(test)]
        if let Some(stats) = ctx.date_shift_stats.as_deref_mut() {
            stats.computations += 1;
        }
        return offset;
    }
    #[cfg(test)]
    if let Some(stats) = ctx.date_shift_stats.as_deref_mut() {
        stats.computations += 1;
    }
    prefixes.offset_for_present(entity_type, ekey, ctx.entity_links)
}

fn split_iso_date_prefix(s: &str) -> Option<(&str, &str)> {
    if s.len() < 10 {
        return None;
    }
    let prefix = s.get(..10)?;
    let rest = s.get(10..)?;
    if rest.is_empty() || rest.starts_with('T') || rest.starts_with(' ') {
        Some((prefix, rest))
    } else {
        None
    }
}

fn parse_yyyy_mm_dd(s: &str) -> Option<(i32, u32, u32)> {
    let bytes = s.as_bytes();
    if bytes.len() != 10 || bytes.get(4) != Some(&b'-') || bytes.get(7) != Some(&b'-') {
        return None;
    }
    let y: i32 = s.get(0..4)?.parse().ok()?;
    let m: u32 = s.get(5..7)?.parse().ok()?;
    let d: u32 = s.get(8..10)?.parse().ok()?;
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return None;
    }
    Some((y, m, d))
}

fn parse_iso_time_suffix(rest: &str) -> Option<(char, u32, u32, u32, &str)> {
    let mut chars = rest.chars();
    let sep = chars.next()?;
    if sep != 'T' && sep != ' ' {
        return None;
    }
    let after_sep = chars.as_str();
    let bytes = after_sep.as_bytes();
    if bytes.len() < 5 || bytes.get(2) != Some(&b':') {
        return None;
    }
    let hour: u32 = after_sep.get(0..2)?.parse().ok()?;
    let minute: u32 = after_sep.get(3..5)?.parse().ok()?;
    if hour >= 24 || minute >= 60 {
        return None;
    }
    let mut idx = 5;
    let second = if bytes.get(idx) == Some(&b':') {
        if bytes.len() < idx + 3 {
            return None;
        }
        let sec: u32 = after_sep.get(idx + 1..idx + 3)?.parse().ok()?;
        if sec >= 60 {
            return None;
        }
        idx += 3;
        sec
    } else {
        0
    };
    if bytes.get(idx) == Some(&b'.') {
        idx += 1;
        let frac_start = idx;
        while idx < bytes.len() && bytes[idx].is_ascii_digit() {
            idx += 1;
        }
        if idx == frac_start {
            return None;
        }
    }
    let tz = after_sep.get(idx..)?;
    if !(tz.is_empty() || tz == "Z" || tz.starts_with('+') || tz.starts_with('-')) {
        return None;
    }
    Some((sep, hour, minute, second, tz))
}

fn generalize_leaf_into(raw: &str, mode: GeneralizeMode, out: &mut String) {
    match mode {
        GeneralizeMode::Zip3SafeHarbor => {
            let zip3 = generalize_zip3_bytes(raw);
            out.clear();
            out.push_str(std::str::from_utf8(&zip3).unwrap_or("000"));
        }
        GeneralizeMode::YearOnly | GeneralizeMode::MonthOnly | GeneralizeMode::DayOnly => {
            if let Some((date_part, _)) = split_iso_date_prefix(raw.trim())
                && let Some((year, month, day)) = parse_yyyy_mm_dd(date_part)
            {
                out.clear();
                match mode {
                    GeneralizeMode::YearOnly => {
                        let _ = write!(out, "{year:04}-01-01");
                    }
                    GeneralizeMode::MonthOnly => {
                        let _ = write!(out, "{year:04}-{month:02}-01");
                    }
                    GeneralizeMode::DayOnly => {
                        let _ = write!(out, "{year:04}-{month:02}-{day:02}");
                    }
                    _ => unreachable!(),
                }
            } else {
                redact_str_into(raw, '*', 0, out);
            }
        }
        GeneralizeMode::HourOnly | GeneralizeMode::MinuteOnly | GeneralizeMode::SecondOnly => {
            if let Some((date_part, rest)) = split_iso_date_prefix(raw.trim())
                && let Some((year, month, day)) = parse_yyyy_mm_dd(date_part)
                && let Some((sep, hour, minute, second, tz)) = parse_iso_time_suffix(rest)
            {
                out.clear();
                match mode {
                    GeneralizeMode::HourOnly => {
                        let _ =
                            write!(out, "{year:04}-{month:02}-{day:02}{sep}{hour:02}:00:00{tz}");
                    }
                    GeneralizeMode::MinuteOnly => {
                        let _ = write!(
                            out,
                            "{year:04}-{month:02}-{day:02}{sep}{hour:02}:{minute:02}:00{tz}"
                        );
                    }
                    GeneralizeMode::SecondOnly => {
                        let _ = write!(
                            out,
                            "{year:04}-{month:02}-{day:02}{sep}{hour:02}:{minute:02}:{second:02}{tz}"
                        );
                    }
                    _ => unreachable!(),
                }
            } else {
                redact_str_into(raw, '*', 0, out);
            }
        }
        GeneralizeMode::Bucket(width) => {
            let trimmed = raw.trim();
            if let Ok(v) = trimmed.parse::<i64>() {
                out.clear();
                let _ = write!(out, "{}", v.div_euclid(width).saturating_mul(width));
            } else if let Ok(f) = trimmed.parse::<f64>() {
                if f.is_finite() {
                    #[expect(clippy::cast_precision_loss)]
                    let w = width as f64;
                    out.clear();
                    let _ = write!(out, "{}", (f / w).floor() * w);
                } else {
                    redact_str_into(raw, '*', 0, out);
                }
            } else {
                redact_str_into(raw, '*', 0, out);
            }
        }
    }
}

fn cast_leaf_into<'a>(raw: &str, target: &LogicalType, out: &mut String) -> LeafActionResult<'a> {
    let trimmed = raw.trim();
    match target {
        LogicalType::Boolean => {
            if trimmed.eq_ignore_ascii_case("true")
                || trimmed == "1"
                || trimmed.eq_ignore_ascii_case("yes")
            {
                LeafActionResult::ReplaceStr("true")
            } else if trimmed.eq_ignore_ascii_case("false")
                || trimmed == "0"
                || trimmed.eq_ignore_ascii_case("no")
            {
                LeafActionResult::ReplaceStr("false")
            } else {
                out.clear();
                out.push_str(raw);
                LeafActionResult::ReplaceOutBuf
            }
        }
        LogicalType::Int8
        | LogicalType::Int16
        | LogicalType::Int32
        | LogicalType::Int64
        | LogicalType::UInt8 => {
            out.clear();
            if let Ok(v) = trimmed.parse::<i64>() {
                let _ = write!(out, "{v}");
            } else {
                out.push_str(raw);
            }
            LeafActionResult::ReplaceOutBuf
        }
        LogicalType::Float32 | LogicalType::Float64 => {
            out.clear();
            if let Ok(v) = trimmed.parse::<f64>() {
                let _ = write!(out, "{v}");
            } else {
                out.push_str(raw);
            }
            LeafActionResult::ReplaceOutBuf
        }
        _ => {
            out.clear();
            out.push_str(raw);
            LeafActionResult::ReplaceOutBuf
        }
    }
}

// ---------------------------------------------------------------------------
// JSON masking
// ---------------------------------------------------------------------------

/// Mask a JSON document string, writing the serialized JSON into `ctx.scratch.serialize_buf`.
/// `Err` is a fatal de-id error (e.g. missing key or traversal budget exceeded);
/// `Ok(DocumentMaskOutcome::ParseError)` indicates malformed JSON triggering `on_parse_error`.
fn mask_json_document<'a>(
    raw: &str,
    plan: &'a CompiledJsonPlan,
    ctx: &mut RowTransformCtx<'a, '_>,
    budget: &mut TraversalBudget,
) -> Result<DocumentMaskOutcome> {
    let Ok(mut doc) = serde_json::from_str::<Value>(raw) else {
        return Ok(DocumentMaskOutcome::ParseError);
    };

    if !apply_json_plan(&mut doc, plan, ctx, budget)? {
        return Ok(DocumentMaskOutcome::Unmodified);
    }

    let mut bytes = std::mem::take(&mut ctx.scratch.serialize_buf).into_bytes();
    bytes.clear();
    bytes.reserve(raw.len());
    if serde_json::to_writer(&mut bytes, &doc).is_err() {
        bytes.zeroize();
        bytes.clear();
        if let Ok(empty) = String::from_utf8(bytes) {
            ctx.scratch.serialize_buf = empty;
        }
        return Ok(DocumentMaskOutcome::ParseError);
    }
    match String::from_utf8(bytes) {
        Ok(serialized) => {
            ctx.scratch.serialize_buf = serialized;
            Ok(DocumentMaskOutcome::Masked)
        }
        Err(err) => {
            let mut bytes = err.into_bytes();
            bytes.zeroize();
            bytes.clear();
            if let Ok(empty) = String::from_utf8(bytes) {
                ctx.scratch.serialize_buf = empty;
            }
            Ok(DocumentMaskOutcome::ParseError)
        }
    }
}

#[cfg(test)]
fn apply_json_segments<'a>(
    node: &mut Value,
    segments: &[JsonPathSegment],
    rule: &'a CompiledLeafRule,
    ctx: &mut RowTransformCtx<'a, '_>,
    budget: &mut TraversalBudget,
) -> Result<()> {
    budget.consume_step(ctx.column)?;

    let Some((first, rest)) = segments.split_first() else {
        return Ok(());
    };

    if rest.is_empty() {
        return apply_json_terminal(node, first, rule, ctx, budget);
    }

    match first {
        JsonPathSegment::Field(name) => {
            if let Value::Object(map) = node
                && let Some(child) = map.get_mut(name)
            {
                apply_json_segments(child, rest, rule, ctx, budget)?;
            }
        }
        JsonPathSegment::Index(idx) => {
            if let Value::Array(arr) = node
                && let Some(child) = arr.get_mut(*idx)
            {
                apply_json_segments(child, rest, rule, ctx, budget)?;
            }
        }
        JsonPathSegment::Wildcard => match node {
            Value::Object(map) => {
                for child in map.values_mut() {
                    apply_json_segments(child, rest, rule, ctx, budget)?;
                }
            }
            Value::Array(arr) => {
                for child in arr.iter_mut() {
                    apply_json_segments(child, rest, rule, ctx, budget)?;
                }
            }
            _ => {}
        },
        JsonPathSegment::RecursiveField(name) => match node {
            Value::Object(map) => {
                for (k, child) in map.iter_mut() {
                    if k == name {
                        apply_json_segments(child, rest, rule, ctx, budget)?;
                    }
                    apply_json_segments(child, segments, rule, ctx, budget)?;
                }
            }
            Value::Array(arr) => {
                for child in arr.iter_mut() {
                    apply_json_segments(child, segments, rule, ctx, budget)?;
                }
            }
            _ => {}
        },
        JsonPathSegment::RecursiveWildcard => match node {
            Value::Object(map) => {
                for child in map.values_mut() {
                    apply_json_segments(child, rest, rule, ctx, budget)?;
                    apply_json_segments(child, segments, rule, ctx, budget)?;
                }
            }
            Value::Array(arr) => {
                for child in arr.iter_mut() {
                    apply_json_segments(child, rest, rule, ctx, budget)?;
                    apply_json_segments(child, segments, rule, ctx, budget)?;
                }
            }
            _ => {}
        },
    }
    Ok(())
}

#[cfg(test)]
fn apply_json_terminal<'a>(
    node: &mut Value,
    segment: &JsonPathSegment,
    rule: &'a CompiledLeafRule,
    ctx: &mut RowTransformCtx<'a, '_>,
    budget: &mut TraversalBudget,
) -> Result<()> {
    budget.consume_step(ctx.column)?;

    match segment {
        JsonPathSegment::Field(name) => {
            if let Value::Object(map) = node
                && let Some(target) = map.get_mut(name)
                && mutate_json_leaf(target, rule, ctx)? == LeafMutation::Dropped
            {
                map.remove(name);
            }
        }
        JsonPathSegment::Index(idx) => {
            if let Value::Array(arr) = node
                && let Some(target) = arr.get_mut(*idx)
                && mutate_json_leaf(target, rule, ctx)? == LeafMutation::Dropped
            {
                arr.remove(*idx);
            }
        }
        JsonPathSegment::Wildcard => match node {
            Value::Object(map) => {
                let mut to_remove = Vec::new();
                for (k, v) in map.iter_mut() {
                    if mutate_json_leaf(v, rule, ctx)? == LeafMutation::Dropped {
                        to_remove.push(k.clone());
                    }
                }
                for k in to_remove {
                    map.remove(&k);
                }
            }
            Value::Array(arr) => {
                if matches!(rule, CompiledLeafRule::Drop) {
                    arr.clear();
                } else {
                    for item in arr.iter_mut() {
                        let _ = mutate_json_leaf(item, rule, ctx)?;
                    }
                }
            }
            _ => {}
        },
        JsonPathSegment::RecursiveField(name) => match node {
            Value::Object(map) => {
                let mut to_remove = Vec::new();
                for (k, v) in map.iter_mut() {
                    if k == name && mutate_json_leaf(v, rule, ctx)? == LeafMutation::Dropped {
                        to_remove.push(k.clone());
                        continue;
                    }
                    apply_json_terminal(v, segment, rule, ctx, budget)?;
                }
                for k in to_remove {
                    map.remove(&k);
                }
            }
            Value::Array(arr) => {
                for item in arr.iter_mut() {
                    apply_json_terminal(item, segment, rule, ctx, budget)?;
                }
            }
            _ => {}
        },
        JsonPathSegment::RecursiveWildcard => match node {
            Value::Object(map) => {
                let mut to_remove = Vec::new();
                for (k, v) in map.iter_mut() {
                    if matches!(v, Value::Object(_) | Value::Array(_)) {
                        apply_json_terminal(v, segment, rule, ctx, budget)?;
                    } else if mutate_json_leaf(v, rule, ctx)? == LeafMutation::Dropped {
                        to_remove.push(k.clone());
                    }
                }
                for k in to_remove {
                    map.remove(&k);
                }
            }
            Value::Array(arr) => {
                apply_json_recursive_wildcard_array(arr, segment, rule, ctx, budget)?;
            }
            _ => {}
        },
    }
    Ok(())
}

#[cfg(test)]
fn apply_json_recursive_wildcard_array<'a>(
    arr: &mut Vec<Value>,
    segment: &JsonPathSegment,
    rule: &'a CompiledLeafRule,
    ctx: &mut RowTransformCtx<'a, '_>,
    budget: &mut TraversalBudget,
) -> Result<()> {
    if matches!(rule, CompiledLeafRule::Drop) {
        let mut first_err: Option<DeidError> = None;
        arr.retain_mut(|item| {
            if first_err.is_some() {
                return true;
            }
            if matches!(item, Value::Object(_) | Value::Array(_)) {
                if let Err(err) = apply_json_terminal(item, segment, rule, ctx, budget) {
                    first_err = Some(err);
                }
                true
            } else {
                false
            }
        });
        if let Some(err) = first_err {
            return Err(err);
        }
    } else {
        for item in arr.iter_mut() {
            if matches!(item, Value::Object(_) | Value::Array(_)) {
                apply_json_terminal(item, segment, rule, ctx, budget)?;
            } else {
                let _ = mutate_json_leaf(item, rule, ctx)?;
            }
        }
    }
    Ok(())
}

/// Mutate a JSON leaf value in place, reporting whether it was unmodified, modified, or dropped.
#[expect(clippy::too_many_lines)]
pub(crate) fn mutate_json_leaf<'a>(
    val: &mut Value,
    rule: &'a CompiledLeafRule,
    ctx: &mut RowTransformCtx<'a, '_>,
) -> Result<LeafMutation> {
    if matches!(rule, CompiledLeafRule::Drop) {
        return Ok(LeafMutation::Dropped);
    }
    if matches!(rule, CompiledLeafRule::Null) {
        *val = Value::Null;
        return Ok(LeafMutation::Modified);
    }

    if let CompiledLeafRule::Constant {
        value,
        preserve_nulls,
    } = rule
    {
        if matches!(val, Value::Null) && *preserve_nulls {
            return Ok(LeafMutation::Unmodified);
        }
        if matches!(val, Value::Array(_) | Value::Object(_)) {
            return Ok(LeafMutation::Unmodified);
        }
        *val = match val {
            Value::Number(_) => {
                if let Ok(i) = value.trim().parse::<i64>() {
                    Value::Number(i.into())
                } else if let Ok(f) = value.trim().parse::<f64>()
                    && let Some(num) = serde_json::Number::from_f64(f)
                {
                    Value::Number(num)
                } else {
                    Value::String(value.clone())
                }
            }
            Value::Bool(_) => {
                if value.trim().eq_ignore_ascii_case("true") {
                    Value::Bool(true)
                } else if value.trim().eq_ignore_ascii_case("false") {
                    Value::Bool(false)
                } else {
                    Value::String(value.clone())
                }
            }
            _ => Value::String(value.clone()),
        };
        return Ok(LeafMutation::Modified);
    }

    if let CompiledLeafRule::Noise {
        mode,
        scale,
        min,
        max,
        consistent_prefix,
        preserve_nulls,
    } = rule
        && matches!(val, Value::Null)
    {
        if *preserve_nulls {
            return Ok(LeafMutation::Unmodified);
        }
        let perturbed = noise_scalar_f64(
            ctx.column,
            0.0,
            *mode,
            *scale,
            *min,
            *max,
            consistent_prefix.as_ref(),
            &mut ctx.scratch.noise,
        )?;
        if let Some(num) = serde_json::Number::from_f64(perturbed) {
            *val = Value::Number(num);
            return Ok(LeafMutation::Modified);
        }
        return Ok(LeafMutation::Unmodified);
    }

    if let CompiledLeafRule::SequentialInteger {
        counter,
        preserve_nulls,
    } = rule
        && matches!(val, Value::Null)
    {
        if *preserve_nulls {
            return Ok(LeafMutation::Unmodified);
        }
        let next_val = counter.next_i64(ctx.column)?;
        *val = Value::Number(next_val.into());
        return Ok(LeafMutation::Modified);
    }

    if let CompiledLeafRule::RandomNumber {
        min,
        max,
        consistent_prefix,
        preserve_nulls,
    } = rule
        && matches!(val, Value::Null)
    {
        if *preserve_nulls {
            return Ok(LeafMutation::Unmodified);
        }
        let sample = random_number_scalar_f64(
            ctx.column,
            ENTITY_KEY_ABSENT_TAG,
            *min,
            *max,
            consistent_prefix.as_ref(),
            &mut ctx.scratch.categorical_rng,
        )?;
        if let Some(num) = serde_json::Number::from_f64(sample) {
            *val = Value::Number(num);
            return Ok(LeafMutation::Modified);
        }
        return Ok(LeafMutation::Unmodified);
    }

    let action = match val {
        Value::String(s) => apply_leaf_rule(s.as_str(), rule, ctx)?,
        Value::Bool(b) => {
            let raw_str = if *b { "true" } else { "false" };
            apply_leaf_rule(raw_str, rule, ctx)?
        }
        Value::Number(n) => {
            let raw_str = n.to_string();
            apply_leaf_rule(&raw_str, rule, ctx)?
        }
        Value::Null | Value::Array(_) | Value::Object(_) => return Ok(LeafMutation::Unmodified),
    };

    let replacement = match &action {
        LeafActionResult::Keep => return Ok(LeafMutation::Unmodified),
        LeafActionResult::Remove => return Ok(LeafMutation::Dropped),
        LeafActionResult::Null => {
            *val = Value::Null;
            return Ok(LeafMutation::Modified);
        }
        LeafActionResult::ReplaceOutBuf => ctx.scratch.out_buf.as_str(),
        LeafActionResult::ReplaceFpeBuf => ctx.scratch.fpe.out.as_str(),
        LeafActionResult::ReplaceScrambleBuf => ctx.scratch.scramble.as_str(),
        LeafActionResult::ReplaceStr(s) => *s,
    };

    if matches!(
        rule,
        CompiledLeafRule::Noise { .. }
            | CompiledLeafRule::SequentialInteger { .. }
            | CompiledLeafRule::RandomNumber { .. }
    ) && matches!(val, Value::Number(_))
    {
        if let Ok(n) = replacement.parse::<i64>() {
            *val = Value::Number(n.into());
            return Ok(LeafMutation::Modified);
        }
        if let Ok(f) = replacement.parse::<f64>()
            && let Some(num) = serde_json::Number::from_f64(f)
        {
            *val = Value::Number(num);
            return Ok(LeafMutation::Modified);
        }
    }

    if let CompiledLeafRule::Generalize {
        mode: GeneralizeMode::Bucket(_),
    } = rule
        && matches!(val, Value::Number(_))
        && let Ok(n) = replacement.parse::<i64>()
    {
        *val = Value::Number(n.into());
        return Ok(LeafMutation::Modified);
    }

    if let Value::String(existing) = val {
        existing.clear();
        existing.push_str(replacement);
    } else {
        *val = Value::String(replacement.to_owned());
    }
    if matches!(action, LeafActionResult::ReplaceScrambleBuf) {
        ctx.scratch.scramble.clear_output_and_zeroize();
    }
    Ok(LeafMutation::Modified)
}

// ---------------------------------------------------------------------------
// Clean-room bounded XML DOM parser, XPath evaluator, and serializer
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct XmlDocument<'a> {
    prolog: Vec<XmlPrologItem<'a>>,
    root: XmlElement<'a>,
}

#[derive(Debug, Clone)]
enum XmlPrologItem<'a> {
    ProcessingInstruction(&'a str),
    Comment(&'a str),
}

#[derive(Debug, Clone)]
pub(crate) struct XmlElement<'a> {
    pub(crate) name: &'a str,
    pub(crate) attrs: Vec<(&'a str, Cow<'a, str>)>,
    pub(crate) children: Vec<XmlNode<'a>>,
    pub(crate) self_closing: bool,
    pub(crate) void_element: bool,
    pub(crate) boolean_attrs: Vec<bool>,
}

#[derive(Debug, Clone)]
pub(crate) enum XmlNode<'a> {
    Element(XmlElement<'a>),
    Text(Cow<'a, str>),
    RawText(&'a str),
    CData(&'a str),
    Comment(&'a str),
}

fn mask_xml_document<'a>(
    raw: &str,
    plan: &'a CompiledXmlPlan,
    ctx: &mut RowTransformCtx<'a, '_>,
    budget: &mut TraversalBudget,
) -> Result<DocumentMaskOutcome> {
    let Ok(mut doc) = parse_xml_document(raw) else {
        return Ok(DocumentMaskOutcome::ParseError);
    };

    match apply_xml_plan(&mut doc.root, plan, ctx, budget)? {
        XmlPlanOutcome::Unmodified => return Ok(DocumentMaskOutcome::Unmodified),
        XmlPlanOutcome::RootDropped => return Ok(DocumentMaskOutcome::Dropped),
        XmlPlanOutcome::Modified => {}
    }

    serialize_xml_document_into(&doc, &mut ctx.scratch.serialize_buf, raw.len());
    Ok(DocumentMaskOutcome::Masked)
}

struct XmlParser<'a> {
    input: &'a str,
    pos: usize,
}

impl<'a> XmlParser<'a> {
    const fn new(input: &'a str) -> Self {
        Self { input, pos: 0 }
    }

    fn rest(&self) -> &'a str {
        self.input.get(self.pos..).unwrap_or("")
    }

    fn skip_ws(&mut self) {
        while let Some(b) = self.input.as_bytes().get(self.pos).copied() {
            if matches!(b, b' ' | b'\t' | b'\r' | b'\n') {
                self.pos += 1;
            } else {
                break;
            }
        }
    }

    fn starts_with(&self, prefix: &str) -> bool {
        self.rest().starts_with(prefix)
    }

    fn consume_literal(&mut self, lit: &str) -> bool {
        if self.starts_with(lit) {
            self.pos += lit.len();
            true
        } else {
            false
        }
    }

    fn parse_name_str(&mut self) -> std::result::Result<&'a str, ()> {
        let bytes = self.input.as_bytes();
        let first = bytes.get(self.pos).copied().ok_or(())?;
        if !(first.is_ascii_alphabetic() || first == b'_') {
            return Err(());
        }
        let start = self.pos;
        self.pos += 1;
        while let Some(b) = bytes.get(self.pos).copied() {
            if b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b':') {
                self.pos += 1;
            } else {
                break;
            }
        }
        self.input.get(start..self.pos).ok_or(())
    }

    fn parse_until(&mut self, delim: &str) -> std::result::Result<&'a str, ()> {
        let idx = self.rest().find(delim).ok_or(())?;
        let content = self.rest().get(..idx).ok_or(())?;
        self.pos += idx + delim.len();
        Ok(content)
    }

    fn parse_attr_value(&mut self) -> std::result::Result<Cow<'a, str>, ()> {
        let quote = self.input.as_bytes().get(self.pos).copied().ok_or(())?;
        if quote != b'"' && quote != b'\'' {
            return Err(());
        }
        self.pos += 1;
        let quote_ch = quote as char;
        let idx = self.rest().find(quote_ch).ok_or(())?;
        let raw_val = self.rest().get(..idx).ok_or(())?;
        if raw_val.contains('<') {
            return Err(());
        }
        let decoded = decode_xml_entities(raw_val)?;
        self.pos += idx + 1;
        Ok(decoded)
    }

    fn parse_element(&mut self, depth: usize) -> std::result::Result<XmlElement<'a>, ()> {
        if depth > MAX_XML_NESTING_DEPTH {
            return Err(());
        }
        if !self.consume_literal("<") {
            return Err(());
        }
        let name = self.parse_name_str()?;
        let mut attrs = Vec::new();
        loop {
            let before_ws = self.pos;
            self.skip_ws();
            if self.consume_literal("/>") {
                return Ok(XmlElement {
                    name,
                    attrs,
                    children: Vec::new(),
                    self_closing: true,
                    void_element: false,
                    boolean_attrs: Vec::new(),
                });
            }
            if self.consume_literal(">") {
                break;
            }
            if self.pos == before_ws {
                return Err(());
            }
            let attr_name = self.parse_name_str()?;
            self.skip_ws();
            if !self.consume_literal("=") {
                return Err(());
            }
            self.skip_ws();
            let attr_val = self.parse_attr_value()?;
            attrs.push((attr_name, attr_val));
        }

        let mut children = Vec::new();
        loop {
            if self.rest().is_empty() {
                return Err(());
            }
            if self.consume_literal("</") {
                let close_name = self.parse_name_str()?;
                self.skip_ws();
                if close_name != name || !self.consume_literal(">") {
                    return Err(());
                }
                return Ok(XmlElement {
                    name,
                    attrs,
                    children,
                    self_closing: false,
                    void_element: false,
                    boolean_attrs: Vec::new(),
                });
            }
            if self.consume_literal("<!--") {
                let comment = self.parse_until("-->")?;
                children.push(XmlNode::Comment(comment));
            } else if self.consume_literal("<![CDATA[") {
                let cdata = self.parse_until("]]>")?;
                children.push(XmlNode::CData(cdata));
            } else if self.starts_with("<") {
                let child = self.parse_element(depth + 1)?;
                children.push(XmlNode::Element(child));
            } else {
                let next_lt = self.rest().find('<').ok_or(())?;
                let raw_text = self.rest().get(..next_lt).ok_or(())?;
                let decoded = decode_xml_entities(raw_text)?;
                self.pos += next_lt;
                children.push(XmlNode::Text(decoded));
            }
        }
    }
}

fn parse_xml_document(raw: &str) -> std::result::Result<XmlDocument<'_>, ()> {
    let mut parser = XmlParser::new(raw);
    let mut prolog = Vec::new();

    loop {
        parser.skip_ws();
        if parser.consume_literal("<?") {
            let pi = parser.parse_until("?>")?;
            prolog.push(XmlPrologItem::ProcessingInstruction(pi));
        } else if parser.consume_literal("<!--") {
            let comment = parser.parse_until("-->")?;
            prolog.push(XmlPrologItem::Comment(comment));
        } else {
            break;
        }
    }

    let root = parser.parse_element(0)?;
    loop {
        parser.skip_ws();
        if parser.consume_literal("<!--") {
            let _ = parser.parse_until("-->")?;
        } else {
            break;
        }
    }
    if !parser.rest().is_empty() {
        return Err(());
    }
    Ok(XmlDocument { prolog, root })
}

fn decode_xml_entities(raw: &str) -> std::result::Result<Cow<'_, str>, ()> {
    if !raw.contains('&') {
        return Ok(Cow::Borrowed(raw));
    }
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some((before_amp, after_amp)) = rest.split_once('&') {
        out.push_str(before_amp);
        let (entity, after_semi) = after_amp.split_once(';').ok_or(())?;
        match entity {
            "amp" => out.push('&'),
            "lt" => out.push('<'),
            "gt" => out.push('>'),
            "quot" => out.push('"'),
            "apos" => out.push('\''),
            num if num.starts_with("#x") || num.starts_with("#X") => {
                let hex_part = num.get(2..).ok_or(())?;
                let code = u32::from_str_radix(hex_part, 16).map_err(|_| ())?;
                let ch = char::from_u32(code).ok_or(())?;
                out.push(ch);
            }
            num if num.starts_with('#') => {
                let dec_part = num.get(1..).ok_or(())?;
                let code = dec_part.parse::<u32>().map_err(|_| ())?;
                let ch = char::from_u32(code).ok_or(())?;
                out.push(ch);
            }
            _ => return Err(()),
        }
        rest = after_semi;
    }
    out.push_str(rest);
    Ok(Cow::Owned(out))
}

fn escape_xml_text(raw: &str, out: &mut String) {
    for ch in raw.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            other => out.push(other),
        }
    }
}

fn escape_xml_attr(raw: &str, out: &mut String) {
    for ch in raw.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            other => out.push(other),
        }
    }
}

fn serialize_xml_document_into(doc: &XmlDocument<'_>, out: &mut String, capacity_hint: usize) {
    out.clear();
    out.reserve(capacity_hint);
    for item in &doc.prolog {
        match item {
            XmlPrologItem::ProcessingInstruction(pi) => {
                out.push_str("<?");
                out.push_str(pi);
                out.push_str("?>");
            }
            XmlPrologItem::Comment(c) => {
                out.push_str("<!--");
                out.push_str(c);
                out.push_str("-->");
            }
        }
    }
    serialize_xml_element(&doc.root, out);
}

fn serialize_xml_element(elem: &XmlElement<'_>, out: &mut String) {
    out.push('<');
    out.push_str(elem.name);
    for (k, v) in &elem.attrs {
        out.push(' ');
        out.push_str(k);
        out.push_str("=\"");
        escape_xml_attr(v, out);
        out.push('"');
    }
    if elem.self_closing && elem.children.is_empty() {
        out.push_str("/>");
        return;
    }
    out.push('>');
    for child in &elem.children {
        match child {
            XmlNode::Element(e) => serialize_xml_element(e, out),
            XmlNode::Text(t) => escape_xml_text(t, out),
            XmlNode::RawText(r) => out.push_str(r),
            XmlNode::CData(c) => {
                out.push_str("<![CDATA[");
                out.push_str(c);
                out.push_str("]]>");
            }
            XmlNode::Comment(c) => {
                out.push_str("<!--");
                out.push_str(c);
                out.push_str("-->");
            }
        }
    }
    out.push_str("</");
    out.push_str(elem.name);
    out.push('>');
}

#[cfg(test)]
fn element_matches_test(elem: &XmlElement<'_>, test: &XPathNodeTest) -> bool {
    match test {
        XPathNodeTest::Element(name) => elem.name == name.as_str(),
        XPathNodeTest::AnyElement => true,
        _ => false,
    }
}

pub(crate) fn element_matches_predicate(
    elem: &XmlElement<'_>,
    pred: Option<&XPathPredicate>,
    match_ordinal_1based: usize,
    case_insensitive: bool,
) -> bool {
    match pred {
        None => true,
        Some(XPathPredicate::Position(pos)) => match_ordinal_1based == *pos,
        Some(XPathPredicate::AttrEquals { name, value }) => elem.attrs.iter().any(|(k, v)| {
            let name_matches = if case_insensitive {
                k.eq_ignore_ascii_case(name.as_str())
            } else {
                *k == name.as_str()
            };
            name_matches && v.as_ref() == value.as_str()
        }),
    }
}

/// Apply an `XPath` rule starting at the XML document root. Returns `true` if the root element
/// itself should be dropped (emitting SQL `NULL` for the document).
#[cfg(test)]
fn apply_xpath_to_root<'a>(
    root: &mut XmlElement<'_>,
    steps: &[XPathStep],
    rule: &'a CompiledLeafRule,
    ctx: &mut RowTransformCtx<'a, '_>,
    budget: &mut TraversalBudget,
) -> Result<bool> {
    budget.consume_step(ctx.column)?;

    let Some((first, rest)) = steps.split_first() else {
        return Ok(false);
    };

    match first.axis {
        XPathAxis::Child => {
            if element_matches_test(root, &first.test)
                && element_matches_predicate(root, first.predicate.as_ref(), 1, false)
            {
                if rest.is_empty() {
                    return Ok(mutate_xml_element_leaf(root, rule, ctx)? == LeafMutation::Dropped);
                }
                apply_xpath_children(root, rest, rule, ctx, budget)?;
            }
        }
        XPathAxis::Descendant => {
            if element_matches_test(root, &first.test)
                && element_matches_predicate(root, first.predicate.as_ref(), 1, false)
            {
                if rest.is_empty() {
                    if mutate_xml_element_leaf(root, rule, ctx)? == LeafMutation::Dropped {
                        return Ok(true);
                    }
                } else {
                    apply_xpath_children(root, rest, rule, ctx, budget)?;
                }
            }
            apply_xpath_descendants(root, steps, rule, ctx, budget)?;
        }
    }
    Ok(false)
}

#[cfg(test)]
fn apply_xpath_children<'a>(
    parent: &mut XmlElement<'_>,
    steps: &[XPathStep],
    rule: &'a CompiledLeafRule,
    ctx: &mut RowTransformCtx<'a, '_>,
    budget: &mut TraversalBudget,
) -> Result<()> {
    budget.consume_step(ctx.column)?;

    let Some((first, rest)) = steps.split_first() else {
        return Ok(());
    };

    match &first.test {
        XPathNodeTest::Attribute(attr_name) => {
            mutate_xml_attributes(parent, Some(attr_name.as_str()), false, rule, ctx)?;
            if first.axis == XPathAxis::Descendant {
                for child in &mut parent.children {
                    if let XmlNode::Element(elem) = child {
                        apply_xpath_children(elem, steps, rule, ctx, budget)?;
                    }
                }
            }
            return Ok(());
        }
        XPathNodeTest::AnyAttribute => {
            mutate_xml_attributes(parent, None, false, rule, ctx)?;
            if first.axis == XPathAxis::Descendant {
                for child in &mut parent.children {
                    if let XmlNode::Element(elem) = child {
                        apply_xpath_children(elem, steps, rule, ctx, budget)?;
                    }
                }
            }
            return Ok(());
        }
        XPathNodeTest::Text => {
            if mutate_xml_element_leaf(parent, rule, ctx)? == LeafMutation::Dropped {
                parent.children.retain(|c| {
                    !matches!(
                        c,
                        XmlNode::Text(_) | XmlNode::CData(_) | XmlNode::RawText(_)
                    )
                });
            }
            if first.axis == XPathAxis::Descendant {
                for child in &mut parent.children {
                    if let XmlNode::Element(elem) = child {
                        apply_xpath_children(elem, steps, rule, ctx, budget)?;
                    }
                }
            }
            return Ok(());
        }
        XPathNodeTest::Element(_) | XPathNodeTest::AnyElement => {}
    }

    match first.axis {
        XPathAxis::Child => {
            let mut ordinal = 0_usize;
            if rest.is_empty() && matches!(rule, CompiledLeafRule::Drop) {
                parent.children.retain_mut(|child| {
                    if let XmlNode::Element(elem) = child
                        && element_matches_test(elem, &first.test)
                    {
                        ordinal += 1;
                        if element_matches_predicate(elem, first.predicate.as_ref(), ordinal, false)
                        {
                            return false;
                        }
                    }
                    true
                });
            } else {
                for child in &mut parent.children {
                    if let XmlNode::Element(elem) = child
                        && element_matches_test(elem, &first.test)
                    {
                        ordinal += 1;
                        if element_matches_predicate(elem, first.predicate.as_ref(), ordinal, false)
                        {
                            if rest.is_empty() {
                                let _ = mutate_xml_element_leaf(elem, rule, ctx)?;
                            } else {
                                apply_xpath_children(elem, rest, rule, ctx, budget)?;
                            }
                        }
                    }
                }
            }
        }
        XPathAxis::Descendant => {
            apply_xpath_descendants(parent, steps, rule, ctx, budget)?;
        }
    }
    Ok(())
}

#[cfg(test)]
fn apply_xpath_descendants<'a>(
    parent: &mut XmlElement<'_>,
    steps: &[XPathStep],
    rule: &'a CompiledLeafRule,
    ctx: &mut RowTransformCtx<'a, '_>,
    budget: &mut TraversalBudget,
) -> Result<()> {
    budget.consume_step(ctx.column)?;

    let Some((first, rest)) = steps.split_first() else {
        return Ok(());
    };

    let mut ordinal = 0_usize;
    if rest.is_empty() && matches!(rule, CompiledLeafRule::Drop) {
        let mut first_err: Option<DeidError> = None;
        parent.children.retain_mut(|child| {
            if first_err.is_some() {
                return true;
            }
            if let XmlNode::Element(elem) = child {
                if element_matches_test(elem, &first.test) {
                    ordinal += 1;
                    if element_matches_predicate(elem, first.predicate.as_ref(), ordinal, false) {
                        return false;
                    }
                }
                if let Err(err) = apply_xpath_descendants(elem, steps, rule, ctx, budget) {
                    first_err = Some(err);
                }
            }
            true
        });
        if let Some(err) = first_err {
            return Err(err);
        }
    } else {
        for child in &mut parent.children {
            if let XmlNode::Element(elem) = child {
                if element_matches_test(elem, &first.test) {
                    ordinal += 1;
                    if element_matches_predicate(elem, first.predicate.as_ref(), ordinal, false) {
                        if rest.is_empty() {
                            let _ = mutate_xml_element_leaf(elem, rule, ctx)?;
                        } else {
                            apply_xpath_children(elem, rest, rule, ctx, budget)?;
                        }
                    }
                }
                apply_xpath_descendants(elem, steps, rule, ctx, budget)?;
            }
        }
    }
    Ok(())
}

fn replace_cow_str(slot: &mut Cow<'_, str>, replacement: &str) {
    match slot {
        Cow::Owned(buf) => {
            buf.clear();
            buf.push_str(replacement);
        }
        Cow::Borrowed(_) => {
            *slot = Cow::Owned(replacement.to_owned());
        }
    }
}

pub(crate) fn mutate_xml_attributes<'a>(
    elem: &mut XmlElement<'_>,
    target_attr: Option<&str>,
    case_insensitive: bool,
    rule: &'a CompiledLeafRule,
    ctx: &mut RowTransformCtx<'a, '_>,
) -> Result<bool> {
    let matches_name = |k: &str, target: Option<&str>| -> bool {
        target.is_none_or(|t| {
            if case_insensitive {
                k.eq_ignore_ascii_case(t)
            } else {
                k == t
            }
        })
    };
    if matches!(rule, CompiledLeafRule::Drop | CompiledLeafRule::Null) {
        let before_len = elem.attrs.len();
        let has_bools = elem.boolean_attrs.len() == before_len;
        let mut write_idx = 0_usize;
        for read_idx in 0..before_len {
            let keep = target_attr.is_some() && !matches_name(elem.attrs[read_idx].0, target_attr);
            if keep {
                if write_idx != read_idx {
                    elem.attrs.swap(write_idx, read_idx);
                    if has_bools {
                        elem.boolean_attrs.swap(write_idx, read_idx);
                    }
                }
                write_idx += 1;
            }
        }
        elem.attrs.truncate(write_idx);
        if has_bools {
            elem.boolean_attrs.truncate(write_idx);
        }
        return Ok(elem.attrs.len() != before_len);
    }
    let mut modified = false;
    let has_bools = elem.boolean_attrs.len() == elem.attrs.len();
    for (idx, (k, v)) in elem.attrs.iter_mut().enumerate() {
        if matches_name(k, target_attr) {
            let replaced = match apply_leaf_rule(v, rule, ctx)? {
                LeafActionResult::Keep | LeafActionResult::Remove | LeafActionResult::Null => false,
                LeafActionResult::ReplaceOutBuf => {
                    replace_cow_str(v, &ctx.scratch.out_buf);
                    true
                }
                LeafActionResult::ReplaceFpeBuf => {
                    replace_cow_str(v, &ctx.scratch.fpe.out);
                    true
                }
                LeafActionResult::ReplaceScrambleBuf => {
                    replace_cow_str(v, ctx.scratch.scramble.as_str());
                    ctx.scratch.scramble.clear_output_and_zeroize();
                    true
                }
                LeafActionResult::ReplaceStr(s) => {
                    replace_cow_str(v, s);
                    true
                }
            };
            if replaced {
                if has_bools {
                    elem.boolean_attrs[idx] = false;
                }
                modified = true;
            }
        }
    }
    Ok(modified)
}

fn strip_xml_text_children(elem: &mut XmlElement<'_>) -> LeafMutation {
    let before_len = elem.children.len();
    elem.children.retain(|c| {
        !matches!(
            c,
            XmlNode::Text(_) | XmlNode::CData(_) | XmlNode::RawText(_)
        )
    });
    if elem.children.len() == before_len {
        LeafMutation::Unmodified
    } else {
        LeafMutation::Modified
    }
}

/// Mutate an XML/HTML element's leaf text content, reporting whether it was unmodified, modified,
/// or dropped. Handles `XmlNode::Text`, `XmlNode::CData`, and `XmlNode::RawText` (`<script>` /
/// `<style>` raw text) so sensitive raw text is never emitted unmasked.
pub(crate) fn mutate_xml_element_leaf<'a>(
    elem: &mut XmlElement<'_>,
    rule: &'a CompiledLeafRule,
    ctx: &mut RowTransformCtx<'a, '_>,
) -> Result<LeafMutation> {
    if matches!(rule, CompiledLeafRule::Drop) {
        return Ok(LeafMutation::Dropped);
    }
    if matches!(rule, CompiledLeafRule::Null) {
        return Ok(strip_xml_text_children(elem));
    }

    let mut text_count = 0_usize;
    let mut single_text_idx = 0_usize;
    for (idx, child) in elem.children.iter().enumerate() {
        if matches!(
            child,
            XmlNode::Text(_) | XmlNode::CData(_) | XmlNode::RawText(_)
        ) {
            text_count += 1;
            single_text_idx = idx;
        }
    }
    if text_count == 0 {
        return Ok(LeafMutation::Unmodified);
    }

    let action = if text_count == 1 {
        let raw_text = match elem.children.get(single_text_idx) {
            Some(XmlNode::Text(t)) => t.as_ref(),
            Some(XmlNode::CData(c) | XmlNode::RawText(c)) => c,
            _ => "",
        };
        if raw_text.is_empty() {
            return Ok(LeafMutation::Unmodified);
        }
        apply_leaf_rule(raw_text, rule, ctx)?
    } else {
        let mut text = String::new();
        for child in &elem.children {
            match child {
                XmlNode::Text(t) => text.push_str(t),
                XmlNode::CData(c) | XmlNode::RawText(c) => text.push_str(c),
                _ => {}
            }
        }
        if text.is_empty() {
            return Ok(LeafMutation::Unmodified);
        }
        apply_leaf_rule(&text, rule, ctx)?
    };

    match &action {
        LeafActionResult::Keep => return Ok(LeafMutation::Unmodified),
        LeafActionResult::Remove => return Ok(LeafMutation::Dropped),
        LeafActionResult::Null => return Ok(strip_xml_text_children(elem)),
        LeafActionResult::ReplaceOutBuf
        | LeafActionResult::ReplaceFpeBuf
        | LeafActionResult::ReplaceScrambleBuf
        | LeafActionResult::ReplaceStr(_) => {}
    }

    if text_count == 1
        && elem.children.len() == 1
        && let Some(XmlNode::Text(existing)) = elem.children.get_mut(single_text_idx)
    {
        match action {
            LeafActionResult::ReplaceOutBuf => replace_cow_str(existing, &ctx.scratch.out_buf),
            LeafActionResult::ReplaceFpeBuf => replace_cow_str(existing, &ctx.scratch.fpe.out),
            LeafActionResult::ReplaceScrambleBuf => {
                replace_cow_str(existing, ctx.scratch.scramble.as_str());
                ctx.scratch.scramble.clear_output_and_zeroize();
            }
            LeafActionResult::ReplaceStr(s) => replace_cow_str(existing, s),
            LeafActionResult::Keep | LeafActionResult::Remove | LeafActionResult::Null => {}
        }
        elem.self_closing = false;
        return Ok(LeafMutation::Modified);
    }

    let owned = match action {
        LeafActionResult::ReplaceOutBuf => ctx.scratch.out_buf.clone(),
        LeafActionResult::ReplaceFpeBuf => ctx.scratch.fpe.out.clone(),
        LeafActionResult::ReplaceScrambleBuf => {
            let owned = ctx.scratch.scramble.as_str().to_owned();
            ctx.scratch.scramble.clear_output_and_zeroize();
            owned
        }
        LeafActionResult::ReplaceStr(s) => s.to_owned(),
        LeafActionResult::Keep | LeafActionResult::Remove | LeafActionResult::Null => {
            return Ok(LeafMutation::Unmodified);
        }
    };
    elem.children.retain(|c| {
        !matches!(
            c,
            XmlNode::Text(_) | XmlNode::CData(_) | XmlNode::RawText(_)
        )
    });
    elem.children.push(XmlNode::Text(Cow::Owned(owned)));
    elem.self_closing = false;
    Ok(LeafMutation::Modified)
}

// ---------------------------------------------------------------------------
// Clean-room RFC 4180 CSV cell parser, evaluator, and serializer
// ---------------------------------------------------------------------------

fn push_csv_field(
    csv: &mut CsvScratch,
    slot: CsvFieldSlot,
    tracker: &mut CsvByteTracker<'_>,
) -> Result<()> {
    tracker.reserve(std::mem::size_of::<CsvFieldSlot>())?;
    csv.fields.push(slot);
    Ok(())
}

fn push_trailing_empty_csv_field(
    csv: &mut CsvScratch,
    column: &str,
    budget: &mut TraversalBudget,
    tracker: &mut CsvByteTracker<'_>,
) -> Result<bool> {
    if csv.fields.len() >= MAX_CSV_FIELDS_PER_CELL {
        return Ok(false);
    }
    budget.consume_step(column)?;
    push_csv_field(csv, CsvFieldSlot::borrowed(0, 0, false), tracker)?;
    Ok(true)
}

fn parse_csv_cell(
    raw: &str,
    delimiter: char,
    quote_char: Option<char>,
    column: &str,
    budget: &mut TraversalBudget,
    tracker: &mut CsvByteTracker<'_>,
    csv: &mut CsvScratch,
) -> Result<bool> {
    csv.clear();
    tracker.sync_scratch_capacities(csv)?;
    let mut pos = 0_usize;
    let len = raw.len();
    let ascii_delim = delimiter.is_ascii().then_some(delimiter as u8);
    let ascii_quote = match quote_char {
        Some(q) if q.is_ascii() => Some(Some(q as u8)),
        Some(_) => None,
        None => Some(None),
    };
    let ascii_fast = ascii_delim.zip(ascii_quote);

    loop {
        if csv.fields.len() >= MAX_CSV_FIELDS_PER_CELL {
            csv.clear();
            return Ok(false);
        }
        budget.consume_step(column)?;

        let rest = raw.get(pos..).unwrap_or("");
        if let Some(q) = quote_char
            && rest.starts_with(q)
        {
            pos = pos.saturating_add(q.len_utf8());
            let Some((slot, next_pos, had_delim)) =
                parse_csv_quoted_field(raw, pos, delimiter, q, &mut csv.owned_buf, tracker)?
            else {
                csv.clear();
                return Ok(false);
            };
            push_csv_field(csv, slot, tracker)?;
            pos = next_pos;
            if !had_delim {
                break;
            }
            if pos == len {
                if !push_trailing_empty_csv_field(csv, column, budget, tracker)? {
                    csv.clear();
                    return Ok(false);
                }
                break;
            }
            continue;
        }

        let start = pos;
        let mut found_delim = false;
        if let Some((delim_byte, quote_byte)) = ascii_fast {
            // Single-byte ASCII delimiters/quotes never appear inside multi-byte UTF-8 sequences,
            // so scanning raw bytes directly is UTF-8 boundary safe.
            for (rel, &b) in rest.as_bytes().iter().enumerate() {
                if b == delim_byte {
                    let end = start.saturating_add(rel);
                    push_csv_field(csv, CsvFieldSlot::borrowed(start, end, false), tracker)?;
                    pos = end.saturating_add(1);
                    found_delim = true;
                    break;
                }
                if quote_byte == Some(b) {
                    // Bare quote inside an unquoted field violates RFC 4180.
                    csv.clear();
                    return Ok(false);
                }
            }
        } else {
            for (rel, ch) in rest.char_indices() {
                if ch == delimiter {
                    let end = start.saturating_add(rel);
                    push_csv_field(csv, CsvFieldSlot::borrowed(start, end, false), tracker)?;
                    pos = end.saturating_add(ch.len_utf8());
                    found_delim = true;
                    break;
                }
                if quote_char == Some(ch) {
                    // Bare quote inside an unquoted field violates RFC 4180.
                    csv.clear();
                    return Ok(false);
                }
            }
        }
        if !found_delim {
            push_csv_field(csv, CsvFieldSlot::borrowed(start, len, false), tracker)?;
            break;
        }
        if pos == len {
            if !push_trailing_empty_csv_field(csv, column, budget, tracker)? {
                csv.clear();
                return Ok(false);
            }
            break;
        }
    }

    Ok(true)
}

fn parse_csv_quoted_field(
    raw: &str,
    start_after_open: usize,
    delimiter: char,
    quote: char,
    owned_buf: &mut String,
    tracker: &mut CsvByteTracker<'_>,
) -> Result<Option<(CsvFieldSlot, usize, bool)>> {
    let Some(rest) = raw.get(start_after_open..) else {
        return Ok(None);
    };
    if delimiter.is_ascii() && quote.is_ascii() {
        parse_csv_quoted_field_ascii(
            raw,
            rest,
            start_after_open,
            delimiter as u8,
            quote,
            owned_buf,
            tracker,
        )
    } else {
        parse_csv_quoted_field_utf8(
            raw,
            rest,
            start_after_open,
            delimiter,
            quote,
            owned_buf,
            tracker,
        )
    }
}

fn parse_csv_quoted_field_ascii(
    raw: &str,
    rest: &str,
    start_after_open: usize,
    delim_byte: u8,
    quote: char,
    owned_buf: &mut String,
    tracker: &mut CsvByteTracker<'_>,
) -> Result<Option<(CsvFieldSlot, usize, bool)>> {
    let quote_byte = quote as u8;
    let bytes = rest.as_bytes();
    let mut owned_start = 0_usize;
    let mut has_escaped_quote = false;
    let mut seg_start = 0_usize;
    let mut rel = 0_usize;

    while rel < bytes.len() {
        if bytes[rel] == quote_byte {
            match bytes.get(rel.saturating_add(1)).copied() {
                Some(next_b) if next_b == quote_byte => {
                    if !has_escaped_quote {
                        owned_start = owned_buf.len();
                        has_escaped_quote = true;
                    }
                    let Some(seg) = rest.get(seg_start..rel) else {
                        return Ok(None);
                    };
                    tracker.push_owned_str(owned_buf, seg)?;
                    tracker.push_owned_char(owned_buf, quote)?;
                    rel = rel.saturating_add(2);
                    seg_start = rel;
                    continue;
                }
                Some(next_b) if next_b == delim_byte => {
                    let slot = if has_escaped_quote {
                        let Some(seg) = rest.get(seg_start..rel) else {
                            return Ok(None);
                        };
                        tracker.push_owned_str(owned_buf, seg)?;
                        let owned_end = owned_buf.len();
                        CsvFieldSlot::owned(owned_start, owned_end, true)
                    } else {
                        CsvFieldSlot::borrowed(
                            start_after_open,
                            start_after_open.saturating_add(rel),
                            true,
                        )
                    };
                    let after_delim = start_after_open.saturating_add(rel).saturating_add(2);
                    return Ok(Some((slot, after_delim, true)));
                }
                Some(_) => {
                    // Unexpected character after closing quote before delimiter.
                    return Ok(None);
                }
                None => {
                    // Closing quote at end of cell.
                    let slot = if has_escaped_quote {
                        let Some(seg) = rest.get(seg_start..rel) else {
                            return Ok(None);
                        };
                        tracker.push_owned_str(owned_buf, seg)?;
                        let owned_end = owned_buf.len();
                        CsvFieldSlot::owned(owned_start, owned_end, true)
                    } else {
                        CsvFieldSlot::borrowed(
                            start_after_open,
                            start_after_open.saturating_add(rel),
                            true,
                        )
                    };
                    return Ok(Some((slot, raw.len(), false)));
                }
            }
        }
        rel = rel.saturating_add(1);
    }
    Ok(None)
}

fn parse_csv_quoted_field_utf8(
    raw: &str,
    rest: &str,
    start_after_open: usize,
    delimiter: char,
    quote: char,
    owned_buf: &mut String,
    tracker: &mut CsvByteTracker<'_>,
) -> Result<Option<(CsvFieldSlot, usize, bool)>> {
    let mut owned_start = 0_usize;
    let mut has_escaped_quote = false;
    let mut chars = rest.char_indices().peekable();

    while let Some((rel, ch)) = chars.next() {
        if ch == quote {
            if let Some(&(_, next_ch)) = chars.peek() {
                if next_ch == quote {
                    if !has_escaped_quote {
                        owned_start = owned_buf.len();
                        let Some(prefix) = rest.get(..rel) else {
                            return Ok(None);
                        };
                        tracker.push_owned_str(owned_buf, prefix)?;
                        has_escaped_quote = true;
                    }
                    tracker.push_owned_char(owned_buf, quote)?;
                    let _ = chars.next();
                    continue;
                }
                if next_ch == delimiter {
                    let slot = if has_escaped_quote {
                        let owned_end = owned_buf.len();
                        CsvFieldSlot::owned(owned_start, owned_end, true)
                    } else {
                        CsvFieldSlot::borrowed(
                            start_after_open,
                            start_after_open.saturating_add(rel),
                            true,
                        )
                    };
                    let after_delim =
                        start_after_open + rel + quote.len_utf8() + delimiter.len_utf8();
                    return Ok(Some((slot, after_delim, true)));
                }
                // Unexpected character after closing quote before delimiter.
                return Ok(None);
            }
            // Closing quote at end of cell.
            let slot = if has_escaped_quote {
                let owned_end = owned_buf.len();
                CsvFieldSlot::owned(owned_start, owned_end, true)
            } else {
                CsvFieldSlot::borrowed(start_after_open, start_after_open.saturating_add(rel), true)
            };
            return Ok(Some((slot, raw.len(), false)));
        }
        if has_escaped_quote {
            tracker.push_owned_char(owned_buf, ch)?;
        }
    }
    // Unterminated quoted field.
    Ok(None)
}

fn apply_csv_leaf_to_field<'a>(
    raw: &str,
    field_idx: usize,
    rule: &'a CompiledLeafRule,
    ctx: &mut RowTransformCtx<'a, '_>,
    tracker: &mut CsvByteTracker<'_>,
) -> Result<bool> {
    let slot = ctx.scratch.csv.fields[field_idx];
    let action = if slot.in_owned {
        let mut tmp = Zeroizing::new(std::mem::take(&mut ctx.scratch.csv.owned_field_tmp));
        tmp.zeroize();
        let val = ctx
            .scratch
            .csv
            .owned_buf
            .get(slot.start..slot.end)
            .unwrap_or("");
        let copy_res = tracker.push_tmp_str(&mut tmp, val);
        if let Err(err) = copy_res {
            tmp.zeroize();
            ctx.scratch.csv.owned_field_tmp = std::mem::take(&mut *tmp);
            return Err(err);
        }
        let res = apply_leaf_rule(tmp.as_str(), rule, ctx);
        tmp.zeroize();
        ctx.scratch.csv.owned_field_tmp = std::mem::take(&mut *tmp);
        res?
    } else {
        let value = raw.get(slot.start..slot.end).unwrap_or("");
        apply_leaf_rule(value, rule, ctx)?
    };
    match action {
        LeafActionResult::Keep => Ok(false),
        LeafActionResult::Remove => {
            ctx.scratch.csv.fields[field_idx].dropped = true;
            Ok(true)
        }
        LeafActionResult::Null => {
            let slot = &mut ctx.scratch.csv.fields[field_idx];
            slot.start = 0;
            slot.end = 0;
            slot.in_owned = false;
            slot.was_quoted = false;
            Ok(true)
        }
        LeafActionResult::ReplaceOutBuf => {
            let start = ctx.scratch.csv.owned_buf.len();
            tracker.push_owned_str(&mut ctx.scratch.csv.owned_buf, &ctx.scratch.out_buf)?;
            let end = ctx.scratch.csv.owned_buf.len();
            let slot = &mut ctx.scratch.csv.fields[field_idx];
            slot.start = start;
            slot.end = end;
            slot.in_owned = true;
            Ok(true)
        }
        LeafActionResult::ReplaceFpeBuf => {
            let start = ctx.scratch.csv.owned_buf.len();
            tracker.push_owned_str(&mut ctx.scratch.csv.owned_buf, &ctx.scratch.fpe.out)?;
            let end = ctx.scratch.csv.owned_buf.len();
            let slot = &mut ctx.scratch.csv.fields[field_idx];
            slot.start = start;
            slot.end = end;
            slot.in_owned = true;
            Ok(true)
        }
        LeafActionResult::ReplaceScrambleBuf => {
            let start = ctx.scratch.csv.owned_buf.len();
            let push_res = tracker.push_owned_str(
                &mut ctx.scratch.csv.owned_buf,
                ctx.scratch.scramble.as_str(),
            );
            ctx.scratch.scramble.clear_output_and_zeroize();
            push_res?;
            let end = ctx.scratch.csv.owned_buf.len();
            let slot = &mut ctx.scratch.csv.fields[field_idx];
            slot.start = start;
            slot.end = end;
            slot.in_owned = true;
            Ok(true)
        }
        LeafActionResult::ReplaceStr(s) => {
            let start = ctx.scratch.csv.owned_buf.len();
            tracker.push_owned_str(&mut ctx.scratch.csv.owned_buf, s)?;
            let end = ctx.scratch.csv.owned_buf.len();
            let slot = &mut ctx.scratch.csv.fields[field_idx];
            slot.start = start;
            slot.end = end;
            slot.in_owned = true;
            Ok(true)
        }
    }
}

/// Serialize CSV fields back into an RFC 4180 delimited cell.
///
/// Intentionally performs strict RFC 4180 quoting without spreadsheet formula-injection
/// neutralization (`=`, `+`, `-`, `@` prefixing) so non-spreadsheet CSV consumers preserve exact
/// RFC 4180 round-trip fidelity on unmasked and masked fields.
fn serialize_csv_fields_into(
    raw: &str,
    csv: &CsvScratch,
    delimiter: char,
    quote_char: Option<char>,
    preserve_quotes: bool,
    out: &mut String,
    capacity_hint: usize,
) {
    out.clear();
    out.reserve(capacity_hint);
    let ascii_quote_check = quote_char
        .and_then(|q| (delimiter.is_ascii() && q.is_ascii()).then_some((delimiter as u8, q as u8)));
    let mut emitted_any = false;
    for &field in &csv.fields {
        if field.dropped {
            continue;
        }
        if emitted_any {
            out.push(delimiter);
        }
        emitted_any = true;
        let value = csv.field_str(raw, field);
        if let Some(q) = quote_char {
            let needs_quote = (preserve_quotes && field.was_quoted)
                || match ascii_quote_check {
                    Some((delim_byte, quote_byte)) => value
                        .as_bytes()
                        .iter()
                        .any(|&b| b == delim_byte || b == quote_byte || b == b'\r' || b == b'\n'),
                    None => value
                        .chars()
                        .any(|c| c == delimiter || c == q || c == '\r' || c == '\n'),
                };
            if needs_quote {
                out.push(q);
                for ch in value.chars() {
                    if ch == q {
                        out.push(q);
                    }
                    out.push(ch);
                }
                out.push(q);
            } else {
                out.push_str(value);
            }
        } else {
            out.push_str(value);
        }
    }
}

fn mask_csv_cell<'a>(
    raw: &str,
    plan: &'a CompiledCsvPlan,
    ctx: &mut RowTransformCtx<'a, '_>,
    budget: &mut TraversalBudget,
    byte_budget: Option<&ByteBudget>,
) -> Result<DocumentMaskOutcome> {
    let mut tracker = CsvByteTracker::new(byte_budget);
    if !parse_csv_cell(
        raw,
        plan.delimiter,
        plan.quote_char,
        ctx.column,
        budget,
        &mut tracker,
        &mut ctx.scratch.csv,
    )? {
        let _permit = tracker.into_permit()?;
        return Ok(DocumentMaskOutcome::ParseError);
    }

    let mut modified = false;
    let field_count = ctx.scratch.csv.fields.len();
    for field_idx in 0..field_count {
        let matched_rules = plan.rules_for_field(field_idx);
        if !matched_rules.is_empty() {
            for leaf in matched_rules {
                budget.consume_step(ctx.column)?;
                if apply_csv_leaf_to_field(raw, field_idx, leaf, ctx, &mut tracker)? {
                    modified = true;
                }
                if ctx.scratch.csv.fields[field_idx].dropped {
                    break;
                }
            }
        } else if let Some(default_leaf) = &plan.default_rule {
            budget.consume_step(ctx.column)?;
            if apply_csv_leaf_to_field(raw, field_idx, default_leaf, ctx, &mut tracker)? {
                modified = true;
            }
        }
    }

    let _permit = tracker.into_permit()?;

    if !modified {
        return Ok(DocumentMaskOutcome::Unmodified);
    }

    if ctx.scratch.csv.fields.iter().all(|f| f.dropped) {
        return Ok(DocumentMaskOutcome::Dropped);
    }

    serialize_csv_fields_into(
        raw,
        &ctx.scratch.csv,
        plan.delimiter,
        plan.quote_char,
        plan.preserve_quotes,
        &mut ctx.scratch.serialize_buf,
        raw.len(),
    );
    Ok(DocumentMaskOutcome::Masked)
}

// ---------------------------------------------------------------------------
// Clean-room lenient HTML5 tokenizer, tree builder, and serializer
// ---------------------------------------------------------------------------

struct HtmlDocument<'a> {
    doctype: Option<&'a str>,
    nodes: Vec<XmlNode<'a>>,
    _permit: Option<BudgetPermit>,
}

fn is_html_void_element(name: &str) -> bool {
    name.eq_ignore_ascii_case("area")
        || name.eq_ignore_ascii_case("base")
        || name.eq_ignore_ascii_case("br")
        || name.eq_ignore_ascii_case("col")
        || name.eq_ignore_ascii_case("embed")
        || name.eq_ignore_ascii_case("hr")
        || name.eq_ignore_ascii_case("img")
        || name.eq_ignore_ascii_case("input")
        || name.eq_ignore_ascii_case("link")
        || name.eq_ignore_ascii_case("meta")
        || name.eq_ignore_ascii_case("param")
        || name.eq_ignore_ascii_case("source")
        || name.eq_ignore_ascii_case("track")
        || name.eq_ignore_ascii_case("wbr")
}

fn is_html_raw_text_element(name: &str) -> bool {
    name.eq_ignore_ascii_case("script") || name.eq_ignore_ascii_case("style")
}

fn is_html_rcdata_element(name: &str) -> bool {
    name.eq_ignore_ascii_case("title") || name.eq_ignore_ascii_case("textarea")
}

struct HtmlParser<'a> {
    input: &'a str,
    pos: usize,
}

impl<'a> HtmlParser<'a> {
    const fn new(input: &'a str) -> Self {
        Self { input, pos: 0 }
    }

    fn rest(&self) -> &'a str {
        self.input.get(self.pos..).unwrap_or("")
    }

    fn skip_ws(&mut self) {
        while let Some(b) = self.input.as_bytes().get(self.pos).copied() {
            if matches!(b, b' ' | b'\t' | b'\r' | b'\n' | 0x0C) {
                self.pos += 1;
            } else {
                break;
            }
        }
    }

    fn starts_with(&self, prefix: &str) -> bool {
        self.rest().starts_with(prefix)
    }

    fn starts_with_ignore_ascii_case(&self, prefix: &str) -> bool {
        self.rest()
            .get(..prefix.len())
            .is_some_and(|s| s.eq_ignore_ascii_case(prefix))
    }

    fn parse_tag_name(&mut self) -> std::result::Result<&'a str, ()> {
        let bytes = self.input.as_bytes();
        let first = bytes.get(self.pos).copied().ok_or(())?;
        if !first.is_ascii_alphabetic() {
            return Err(());
        }
        let start = self.pos;
        self.pos += 1;
        while let Some(b) = bytes.get(self.pos).copied() {
            if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b':' | b'.') {
                self.pos += 1;
            } else {
                break;
            }
        }
        self.input.get(start..self.pos).ok_or(())
    }

    fn parse_attr_name(&mut self) -> std::result::Result<&'a str, ()> {
        let bytes = self.input.as_bytes();
        let start = self.pos;
        while let Some(b) = bytes.get(self.pos).copied() {
            if matches!(
                b,
                b' ' | b'\t' | b'\r' | b'\n' | 0x0C | b'/' | b'>' | b'=' | b'<' | b'"' | b'\''
            ) {
                break;
            }
            self.pos += 1;
        }
        if self.pos == start {
            return Err(());
        }
        self.input.get(start..self.pos).ok_or(())
    }

    fn parse_html_attr_value(
        &mut self,
        tracker: &mut RowByteTracker<'_>,
    ) -> Result<Option<Cow<'a, str>>> {
        let Some(quote) = self.input.as_bytes().get(self.pos).copied() else {
            return Ok(None);
        };
        if quote == b'"' || quote == b'\'' {
            self.pos = self.pos.saturating_add(1);
            let quote_ch = quote as char;
            let Some(idx) = self.rest().find(quote_ch) else {
                return Ok(None);
            };
            let Some(raw_val) = self.rest().get(..idx) else {
                return Ok(None);
            };
            self.pos = self.pos.saturating_add(idx).saturating_add(1);
            return Ok(Some(decode_html_entities_budgeted(raw_val, tracker)?));
        }
        let start = self.pos;
        let bytes = self.input.as_bytes();
        while let Some(b) = bytes.get(self.pos).copied() {
            if matches!(b, b' ' | b'\t' | b'\r' | b'\n' | 0x0C | b'>') {
                break;
            }
            if b == b'/' && bytes.get(self.pos.saturating_add(1)).copied() == Some(b'>') {
                break;
            }
            self.pos = self.pos.saturating_add(1);
        }
        let Some(raw_val) = self.input.get(start..self.pos) else {
            return Ok(None);
        };
        Ok(Some(decode_html_entities_budgeted(raw_val, tracker)?))
    }

    fn parse_start_tag(
        &mut self,
        column: &str,
        budget: &mut TraversalBudget,
        tracker: &mut RowByteTracker<'_>,
    ) -> Result<Option<XmlElement<'a>>> {
        self.pos = self.pos.saturating_add(1); // consume '<'
        let Ok(name) = self.parse_tag_name() else {
            return Ok(None);
        };
        let mut attrs = Vec::new();
        let mut boolean_attrs = Vec::new();
        let mut self_closing = false;

        loop {
            self.skip_ws();
            if self.rest().is_empty() {
                return Ok(None);
            }
            if self.starts_with("/>") {
                self.pos = self.pos.saturating_add(2);
                self_closing = true;
                break;
            }
            if self.starts_with(">") {
                self.pos = self.pos.saturating_add(1);
                break;
            }
            budget.consume_step(column)?;
            let Ok(attr_name) = self.parse_attr_name() else {
                return Ok(None);
            };
            self.skip_ws();
            let (attr_val, is_bool) = if self.starts_with("=") {
                self.pos = self.pos.saturating_add(1);
                self.skip_ws();
                let Some(val) = self.parse_html_attr_value(tracker)? else {
                    return Ok(None);
                };
                (val, false)
            } else {
                (Cow::Borrowed(""), true)
            };
            tracker.reserve(
                std::mem::size_of::<(&str, Cow<'_, str>)>()
                    .saturating_add(std::mem::size_of::<bool>()),
            )?;
            attrs.push((attr_name, attr_val));
            boolean_attrs.push(is_bool);
        }

        let void_element = is_html_void_element(name);
        Ok(Some(XmlElement {
            name,
            attrs,
            children: Vec::new(),
            self_closing: self_closing && !void_element,
            void_element,
            boolean_attrs,
        }))
    }

    fn parse_raw_text_until_close(&mut self, tag_name: &str) -> &'a str {
        let start = self.pos;
        let rest = self.rest();
        let bytes = rest.as_bytes();
        let Some(close_prefix_len) = tag_name.len().checked_add(2) else {
            self.pos = self.input.len();
            return self.input.get(start..).unwrap_or("");
        };
        let mut i = 0_usize;
        while let Some(tag_end) = i.checked_add(close_prefix_len) {
            if tag_end >= bytes.len() {
                break;
            }
            let Some(tag_start) = i.checked_add(2) else {
                break;
            };
            if bytes[i] == b'<'
                && bytes.get(i.saturating_add(1)).copied() == Some(b'/')
                && rest
                    .get(tag_start..tag_end)
                    .is_some_and(|s| s.eq_ignore_ascii_case(tag_name))
            {
                let after = bytes.get(tag_end).copied();
                if matches!(after, Some(b'>' | b' ' | b'\t' | b'\r' | b'\n' | 0x0C)) {
                    let content = rest.get(..i).unwrap_or("");
                    self.pos = start.saturating_add(i);
                    return content;
                }
            }
            i = i.saturating_add(1);
        }
        self.pos = self.input.len();
        self.input.get(start..).unwrap_or("")
    }

    fn consume_optional_close_tag(&mut self) {
        if self.starts_with("</") {
            self.pos = self.pos.saturating_add(2);
            let _ = self.parse_tag_name();
            if let Some(end) = self.rest().find('>') {
                self.pos = self.pos.saturating_add(end).saturating_add(1);
            }
        }
    }
}

fn push_html_node<'a>(
    stack: &mut [XmlElement<'a>],
    roots: &mut Vec<XmlNode<'a>>,
    node: XmlNode<'a>,
) {
    if let Some(parent) = stack.last_mut() {
        parent.children.push(node);
    } else {
        roots.push(node);
    }
}

fn consume_html_raw_or_rcdata<'a>(
    parser: &mut HtmlParser<'a>,
    elem: &mut XmlElement<'a>,
    column: &str,
    budget: &mut TraversalBudget,
    tracker: &mut RowByteTracker<'_>,
) -> Result<()> {
    let is_rcdata = is_html_rcdata_element(elem.name);
    let raw_text = parser.parse_raw_text_until_close(elem.name);
    if !raw_text.is_empty() {
        budget.consume_step(column)?;
        tracker.reserve(std::mem::size_of::<XmlNode<'_>>())?;
        if is_rcdata {
            let decoded = decode_html_entities_budgeted(raw_text, tracker)?;
            elem.children.push(XmlNode::Text(decoded));
        } else {
            elem.children.push(XmlNode::RawText(raw_text));
        }
    }
    parser.consume_optional_close_tag();
    Ok(())
}

fn parse_html_document<'a>(
    raw: &'a str,
    column: &str,
    budget: &mut TraversalBudget,
    byte_budget: Option<&ByteBudget>,
) -> Result<Option<HtmlDocument<'a>>> {
    let mut parser = HtmlParser::new(raw);
    let mut tracker = RowByteTracker::new(byte_budget);
    let mut doctype: Option<&str> = None;
    let mut roots: Vec<XmlNode<'_>> = Vec::new();
    let mut stack: Vec<XmlElement<'_>> = Vec::new();

    while !parser.rest().is_empty() {
        budget.consume_step(column)?;
        if parser.starts_with("<!--") {
            parser.pos = parser.pos.saturating_add(4);
            let Some(end) = parser.rest().find("-->") else {
                return Ok(None);
            };
            let Some(comment) = parser.rest().get(..end) else {
                return Ok(None);
            };
            parser.pos = parser.pos.saturating_add(end).saturating_add(3);
            tracker.reserve(std::mem::size_of::<XmlNode<'_>>())?;
            push_html_node(&mut stack, &mut roots, XmlNode::Comment(comment));
            continue;
        }
        if parser.starts_with_ignore_ascii_case("<!doctype") {
            let Some(end) = parser.rest().find('>') else {
                return Ok(None);
            };
            let Some(dt) = parser.rest().get(..=end) else {
                return Ok(None);
            };
            parser.pos = parser.pos.saturating_add(end).saturating_add(1);
            if doctype.is_none() && roots.is_empty() && stack.is_empty() {
                doctype = Some(dt);
            }
            continue;
        }
        if parser.starts_with("</") {
            parser.pos = parser.pos.saturating_add(2);
            let Ok(close_name) = parser.parse_tag_name() else {
                return Ok(None);
            };
            let Some(end) = parser.rest().find('>') else {
                return Ok(None);
            };
            parser.pos = parser.pos.saturating_add(end).saturating_add(1);
            if let Some(match_pos) = stack
                .iter()
                .rposition(|e| e.name.eq_ignore_ascii_case(close_name))
            {
                while stack.len() > match_pos {
                    if let Some(closed) = stack.pop() {
                        push_html_node(&mut stack, &mut roots, XmlNode::Element(closed));
                    }
                }
            }
            continue;
        }
        if parser.starts_with("<") {
            let Some(mut elem) = parser.parse_start_tag(column, budget, &mut tracker)? else {
                return Ok(None);
            };
            tracker.reserve(std::mem::size_of::<XmlNode<'_>>())?;
            if elem.void_element || elem.self_closing {
                push_html_node(&mut stack, &mut roots, XmlNode::Element(elem));
                continue;
            }
            if is_html_raw_text_element(elem.name) || is_html_rcdata_element(elem.name) {
                consume_html_raw_or_rcdata(&mut parser, &mut elem, column, budget, &mut tracker)?;
                push_html_node(&mut stack, &mut roots, XmlNode::Element(elem));
                continue;
            }
            if stack.len() >= MAX_XML_NESTING_DEPTH {
                return Ok(None);
            }
            stack.push(elem);
            continue;
        }

        let next_lt = parser.rest().find('<').unwrap_or(parser.rest().len());
        let Some(raw_text) = parser.rest().get(..next_lt) else {
            return Ok(None);
        };
        parser.pos = parser.pos.saturating_add(next_lt);
        tracker.reserve(std::mem::size_of::<XmlNode<'_>>())?;
        let decoded = decode_html_entities_budgeted(raw_text, &mut tracker)?;
        push_html_node(&mut stack, &mut roots, XmlNode::Text(decoded));
    }

    while let Some(unclosed) = stack.pop() {
        push_html_node(&mut stack, &mut roots, XmlNode::Element(unclosed));
    }

    Ok(Some(HtmlDocument {
        doctype,
        nodes: roots,
        _permit: tracker.into_permit()?,
    }))
}

fn decode_html_entities_budgeted<'a>(
    raw: &'a str,
    tracker: &mut RowByteTracker<'_>,
) -> Result<Cow<'a, str>> {
    if !raw.contains('&') {
        return Ok(Cow::Borrowed(raw));
    }
    tracker.reserve(raw.len())?;
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some((before_amp, after_amp)) = rest.split_once('&') {
        out.push_str(before_amp);
        if let Some((entity, after_semi)) = after_amp.split_once(';')
            && let Some(decoded) = decode_single_html_entity(entity)
        {
            out.push(decoded);
            rest = after_semi;
            continue;
        }
        out.push('&');
        rest = after_amp;
    }
    out.push_str(rest);
    Ok(Cow::Owned(out))
}

fn decode_single_html_entity(entity: &str) -> Option<char> {
    match entity {
        "amp" => Some('&'),
        "lt" => Some('<'),
        "gt" => Some('>'),
        "quot" => Some('"'),
        "apos" => Some('\''),
        "nbsp" => Some('\u{00A0}'),
        num if num.starts_with("#x") || num.starts_with("#X") => {
            let code = u32::from_str_radix(num.get(2..)?, 16).ok()?;
            char::from_u32(code)
        }
        num if num.starts_with('#') => {
            let code = num.get(1..)?.parse::<u32>().ok()?;
            char::from_u32(code)
        }
        _ => None,
    }
}

fn serialize_html_document_into(doc: &HtmlDocument<'_>, out: &mut String, capacity_hint: usize) {
    out.clear();
    out.reserve(capacity_hint);
    if let Some(dt) = doc.doctype {
        out.push_str(dt);
    }
    for node in &doc.nodes {
        serialize_html_node(node, out);
    }
}

fn serialize_html_node(node: &XmlNode<'_>, out: &mut String) {
    match node {
        XmlNode::Element(e) => serialize_html_element(e, out),
        XmlNode::Text(t) => escape_xml_text(t, out),
        XmlNode::RawText(r) => out.push_str(r),
        XmlNode::CData(c) => {
            out.push_str("<![CDATA[");
            out.push_str(c);
            out.push_str("]]>");
        }
        XmlNode::Comment(c) => {
            out.push_str("<!--");
            out.push_str(c);
            out.push_str("-->");
        }
    }
}

fn serialize_html_element(elem: &XmlElement<'_>, out: &mut String) {
    out.push('<');
    out.push_str(elem.name);
    for (idx, (k, v)) in elem.attrs.iter().enumerate() {
        out.push(' ');
        out.push_str(k);
        let is_bool = elem.boolean_attrs.get(idx).copied().unwrap_or(false);
        if !is_bool {
            out.push_str("=\"");
            escape_xml_attr(v, out);
            out.push('"');
        }
    }
    if elem.void_element {
        out.push('>');
        return;
    }
    if elem.self_closing && elem.children.is_empty() {
        out.push_str("/>");
        return;
    }
    out.push('>');
    for child in &elem.children {
        serialize_html_node(child, out);
    }
    out.push_str("</");
    out.push_str(elem.name);
    out.push('>');
}

fn mask_html_document<'a>(
    raw: &str,
    plan: &'a CompiledXmlPlan,
    ctx: &mut RowTransformCtx<'a, '_>,
    budget: &mut TraversalBudget,
    byte_budget: Option<&ByteBudget>,
) -> Result<DocumentMaskOutcome> {
    let Some(mut doc) = parse_html_document(raw, ctx.column, budget, byte_budget)? else {
        return Ok(DocumentMaskOutcome::ParseError);
    };

    let mut modified = false;
    let mut had_elements = false;
    let mut dropped_count = 0_usize;
    let mut write_idx = 0_usize;
    let len = doc.nodes.len();

    for read_idx in 0..len {
        let dropped = if let XmlNode::Element(elem) = &mut doc.nodes[read_idx] {
            had_elements = true;
            match apply_xml_plan(elem, plan, ctx, budget)? {
                XmlPlanOutcome::Unmodified => false,
                XmlPlanOutcome::Modified => {
                    modified = true;
                    false
                }
                XmlPlanOutcome::RootDropped => {
                    modified = true;
                    dropped_count += 1;
                    true
                }
            }
        } else {
            false
        };
        if !dropped {
            if write_idx != read_idx {
                doc.nodes.swap(write_idx, read_idx);
            }
            write_idx += 1;
        }
    }
    doc.nodes.truncate(write_idx);

    if !modified {
        return Ok(DocumentMaskOutcome::Unmodified);
    }
    if had_elements && doc.nodes.is_empty() && doc.doctype.is_none() && dropped_count > 0 {
        return Ok(DocumentMaskOutcome::Dropped);
    }

    serialize_html_document_into(&doc, &mut ctx.scratch.serialize_buf, raw.len());
    Ok(DocumentMaskOutcome::Masked)
}

#[cfg(test)]
mod tests {
    use arrow_array::StringArray;
    use unbak_policy::FakeKind;

    use super::*;
    use crate::date_shift::DEFAULT_REFERENCE_DATE_DAYS;

    fn test_keys() -> BTreeMap<String, SecretBytes> {
        let mut map = BTreeMap::new();
        map.insert("k-tok".to_owned(), SecretBytes::new([0x11_u8; 32]));
        map.insert("k-fake".to_owned(), SecretBytes::new([0x22_u8; 32]));
        map.insert("k-shift".to_owned(), SecretBytes::new([0x33_u8; 32]));
        map
    }

    #[test]
    fn json_mask_transforms_nested_leaves_and_preserves_untargeted_fields() {
        let payload = r#"{"patient":{"mrn":"84920194","full_name":"Elena Rostova","dob":"1984-03-19"},"diagnosis_code":"J06.9"}"#;
        let arr = StringArray::from(vec![Some(payload), Some(payload), None]);
        let entity_keys = vec![
            Some(Sensitive::new("P-100".to_owned())),
            Some(Sensitive::new("P-100".to_owned())),
            None,
        ];
        let rules = vec![
            PathMaskRule {
                path: "$.patient.mrn".to_owned(),
                rule: Box::new(ColumnRule::Tokenize {
                    key_ref: "k-tok".to_owned(),
                    format_preserving: true,
                }),
            },
            PathMaskRule {
                path: "$.patient.full_name".to_owned(),
                rule: Box::new(ColumnRule::Fake {
                    key_ref: "k-fake".to_owned(),
                    kind: FakeKind::FullName,
                    link_group: None,
                    consistent_with: None,
                }),
            },
            PathMaskRule {
                path: "$.patient.dob".to_owned(),
                rule: Box::new(ColumnRule::DateShift {
                    key_ref: "k-shift".to_owned(),
                    max_days: 180,
                    entity_type: None,
                    generalize_over_89: false,
                    consistent_with: None,
                }),
            },
        ];

        let out = mask_semi_structured_array(
            "payload_json",
            &arr,
            SemiStructuredFormat::Json,
            &rules,
            ParseErrorFallback::Null,
            &EntityType::Patient,
            Some(&entity_keys),
            &test_keys(),
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect("json mask succeeds");

        let out_str = out.as_any().downcast_ref::<StringArray>().expect("utf8");
        assert!(out_str.is_null(2));
        // Deterministic entity-key consistency across rows.
        assert_eq!(out_str.value(0), out_str.value(1));

        let parsed: Value = serde_json::from_str(out_str.value(0)).expect("valid json output");
        assert_eq!(parsed["diagnosis_code"], "J06.9");
        assert_ne!(parsed["patient"]["mrn"], "84920194");
        assert_eq!(parsed["patient"]["mrn"].as_str().expect("str").len(), 8);
        assert_ne!(parsed["patient"]["full_name"], "Elena Rostova");
        assert_ne!(parsed["patient"]["dob"], "1984-03-19");
    }

    #[test]
    fn xml_mask_transforms_elements_and_attributes_and_preserves_structure() {
        let xml = r#"<?xml version="1.0"?><encounter><patient mrn="84920194"><full_name>Elena Rostova</full_name><ssn>123-45-6789</ssn></patient><diagnosis_code>J06.9</diagnosis_code></encounter>"#;
        let arr = StringArray::from(vec![Some(xml)]);
        let entity_keys = vec![Some(Sensitive::new("P-100".to_owned()))];
        let rules = vec![
            PathMaskRule {
                path: "//patient/@mrn".to_owned(),
                rule: Box::new(ColumnRule::Tokenize {
                    key_ref: "k-tok".to_owned(),
                    format_preserving: true,
                }),
            },
            PathMaskRule {
                path: "//patient/full_name".to_owned(),
                rule: Box::new(ColumnRule::Fake {
                    key_ref: "k-fake".to_owned(),
                    kind: FakeKind::FullName,
                    link_group: None,
                    consistent_with: None,
                }),
            },
            PathMaskRule {
                path: "//patient/ssn".to_owned(),
                rule: Box::new(ColumnRule::Redact {
                    mask_char: '*',
                    keep_last: 4,
                }),
            },
        ];

        let out = mask_semi_structured_array(
            "clinical_xml",
            &arr,
            SemiStructuredFormat::Xml,
            &rules,
            ParseErrorFallback::Null,
            &EntityType::Patient,
            Some(&entity_keys),
            &test_keys(),
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect("xml mask succeeds");

        let out_str = out.as_any().downcast_ref::<StringArray>().expect("utf8");
        let rendered = out_str.value(0);
        assert!(rendered.starts_with(r#"<?xml version="1.0"?>"#));
        assert!(rendered.contains("<diagnosis_code>J06.9</diagnosis_code>"));
        assert!(rendered.contains("<ssn>***-**-6789</ssn>"));
        assert!(!rendered.contains("84920194"));
        assert!(!rendered.contains("Elena Rostova"));
        // Output must re-parse cleanly as valid XML.
        assert!(parse_xml_document(rendered).is_ok());
    }

    #[test]
    fn malformed_payloads_honor_null_redact_and_fail_run_fallbacks() {
        let malformed_json = "{not valid json";
        let malformed_xml = "<patient><mrn>84920194</wrong></patient>";
        let rules_json = vec![PathMaskRule {
            path: "$.mrn".to_owned(),
            rule: Box::new(ColumnRule::Null),
        }];
        let rules_xml = vec![PathMaskRule {
            path: "//mrn".to_owned(),
            rule: Box::new(ColumnRule::Null),
        }];

        // Null fallback
        let arr_j = StringArray::from(vec![Some(malformed_json)]);
        let out_null = mask_semi_structured_array(
            "payload_json",
            &arr_j,
            SemiStructuredFormat::Json,
            &rules_json,
            ParseErrorFallback::Null,
            &EntityType::Patient,
            None,
            &test_keys(),
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect("null fallback");
        assert!(out_null.is_null(0));

        // Redact fallback
        let arr_x = StringArray::from(vec![Some(malformed_xml)]);
        let out_redact = mask_semi_structured_array(
            "clinical_xml",
            &arr_x,
            SemiStructuredFormat::Xml,
            &rules_xml,
            ParseErrorFallback::Redact,
            &EntityType::Patient,
            None,
            &test_keys(),
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect("redact fallback");
        let redacted = out_redact
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("utf8")
            .value(0);
        assert!(!redacted.contains("84920194"));
        assert!(!redacted.chars().any(char::is_alphanumeric));

        // FailRun fallback (must not leak raw payload in error message)
        let err = mask_semi_structured_array(
            "clinical_xml",
            &arr_x,
            SemiStructuredFormat::Xml,
            &rules_xml,
            ParseErrorFallback::FailRun,
            &EntityType::Patient,
            None,
            &test_keys(),
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect_err("fail_run must error");
        let msg = err.to_string();
        assert!(msg.contains("clinical_xml"));
        assert!(!msg.contains("84920194"));
    }

    #[test]
    fn xml_mask_drop_on_child_and_descendant_axes_and_positional_predicates() {
        let xml = concat!(
            "<encounter>",
            "<items>",
            "<!-- keep comment -->",
            "<item>first</item>",
            "<item>second</item>",
            "<item>third-secret</item>",
            "</items>",
            "<section>",
            "<note>drop-me-1</note>",
            "<nested><note>drop-me-2</note><tag>t1</tag><tag>t2</tag><tag>t3</tag></nested>",
            "<keep>safe</keep>",
            "</section>",
            "</encounter>"
        );
        let arr = StringArray::from(vec![Some(xml)]);
        let rules = vec![
            // Positional predicate with in-place mutation before dropping earlier sibling.
            PathMaskRule {
                path: "/encounter/items/item[3]".to_owned(),
                rule: Box::new(ColumnRule::Redact {
                    mask_char: '*',
                    keep_last: 0,
                }),
            },
            // Child-axis positional drop.
            PathMaskRule {
                path: "/encounter/items/item[2]".to_owned(),
                rule: Box::new(ColumnRule::Drop),
            },
            // Descendant-axis drop across multiple depths.
            PathMaskRule {
                path: "//note".to_owned(),
                rule: Box::new(ColumnRule::Drop),
            },
            // Descendant-axis positional drop.
            PathMaskRule {
                path: "//tag[2]".to_owned(),
                rule: Box::new(ColumnRule::Drop),
            },
        ];

        let out = mask_semi_structured_array(
            "clinical_xml",
            &arr,
            SemiStructuredFormat::Xml,
            &rules,
            ParseErrorFallback::FailRun,
            &EntityType::Patient,
            None,
            &test_keys(),
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect("xml drop and positional mask succeeds");

        let rendered = out
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("utf8")
            .value(0);
        assert_eq!(
            rendered,
            concat!(
                "<encounter>",
                "<items>",
                "<!-- keep comment -->",
                "<item>first</item>",
                "<item>*****-******</item>",
                "</items>",
                "<section>",
                "<nested><tag>t1</tag><tag>t3</tag></nested>",
                "<keep>safe</keep>",
                "</section>",
                "</encounter>"
            )
        );
    }

    #[test]
    fn xml_mask_attribute_null_drop_and_in_place_updates() {
        let xml = concat!(
            "<encounter>",
            r#"<patient id="1" mrn="84920194" ssn="123-45-6789" phone="555-0199" region="west">"#,
            r#"<secret a="x" b="y">ok</secret>"#,
            "</patient>",
            "</encounter>"
        );
        let arr = StringArray::from(vec![Some(xml)]);
        let rules = vec![
            PathMaskRule {
                path: "//patient/@mrn".to_owned(),
                rule: Box::new(ColumnRule::Drop),
            },
            PathMaskRule {
                path: "//patient/@ssn".to_owned(),
                rule: Box::new(ColumnRule::Null),
            },
            PathMaskRule {
                path: "//patient/@phone".to_owned(),
                rule: Box::new(ColumnRule::Redact {
                    mask_char: '*',
                    keep_last: 4,
                }),
            },
            PathMaskRule {
                path: "//patient/@region".to_owned(),
                rule: Box::new(ColumnRule::Keep),
            },
            PathMaskRule {
                path: "//secret/@*".to_owned(),
                rule: Box::new(ColumnRule::Drop),
            },
        ];

        let out = mask_semi_structured_array(
            "clinical_xml",
            &arr,
            SemiStructuredFormat::Xml,
            &rules,
            ParseErrorFallback::FailRun,
            &EntityType::Patient,
            None,
            &test_keys(),
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect("xml attribute mask succeeds");

        let rendered = out
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("utf8")
            .value(0);
        assert_eq!(
            rendered,
            concat!(
                "<encounter>",
                r#"<patient id="1" phone="***-0199" region="west">"#,
                "<secret>ok</secret>",
                "</patient>",
                "</encounter>"
            )
        );
    }

    #[test]
    fn xml_parser_validates_closing_tags_without_allocating() {
        assert!(parse_xml_document("<patient><mrn>123</mrn ></patient>").is_ok());
        assert!(parse_xml_document("<patient><mrn>123</wrong></patient>").is_err());
        assert!(parse_xml_document("<patient><mrn>123</></patient>").is_err());
        assert!(parse_xml_document("<patient><mrn>123</mrn></patient").is_err());
    }

    #[test]
    fn xml_mask_propagates_missing_key_error_on_elements_and_attributes() {
        let xml =
            r#"<encounter><patient mrn="84920194"><ssn>123-45-6789</ssn></patient></encounter>"#;
        let arr = StringArray::from(vec![Some(xml)]);

        for path in ["/encounter/patient/ssn", "//ssn", "//patient/@mrn"] {
            let rules = vec![PathMaskRule {
                path: path.to_owned(),
                rule: Box::new(ColumnRule::Tokenize {
                    key_ref: "missing-key".to_owned(),
                    format_preserving: true,
                }),
            }];
            let err = mask_semi_structured_array(
                "clinical_xml",
                &arr,
                SemiStructuredFormat::Xml,
                &rules,
                ParseErrorFallback::Null,
                &EntityType::Patient,
                None,
                &test_keys(),
                DEFAULT_REFERENCE_DATE_DAYS,
                None,
            )
            .expect_err("missing key must propagate immediately");
            assert!(
                matches!(err, DeidError::MissingKey { ref key_ref } if key_ref == "missing-key"),
                "expected MissingKey for path {path}, got {err:?}"
            );
        }
    }

    #[test]
    fn legitimate_recursive_descent_masks_json_and_xml() {
        let json_payload = r#"{"outer":{"inner":{"ssn":"123-45-6789"}},"other":"keep"}"#;
        let arr_j = StringArray::from(vec![Some(json_payload)]);
        let rules_j = vec![PathMaskRule {
            path: "$..ssn".to_owned(),
            rule: Box::new(ColumnRule::Redact {
                mask_char: '*',
                keep_last: 4,
            }),
        }];
        let out_j = mask_semi_structured_array(
            "payload_json",
            &arr_j,
            SemiStructuredFormat::Json,
            &rules_j,
            ParseErrorFallback::FailRun,
            &EntityType::Patient,
            None,
            &test_keys(),
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect("legitimate $..ssn must succeed");
        let rendered_j = out_j
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("utf8")
            .value(0);
        assert!(rendered_j.contains("***-**-6789"));
        assert!(!rendered_j.contains("123-45-6789"));

        let xml_payload = "<root><patient><nested><mrn>84920194</mrn></nested></patient></root>";
        let arr_x = StringArray::from(vec![Some(xml_payload)]);
        let rules_x = vec![PathMaskRule {
            path: "//patient//mrn".to_owned(),
            rule: Box::new(ColumnRule::Redact {
                mask_char: '*',
                keep_last: 4,
            }),
        }];
        let out_x = mask_semi_structured_array(
            "clinical_xml",
            &arr_x,
            SemiStructuredFormat::Xml,
            &rules_x,
            ParseErrorFallback::FailRun,
            &EntityType::Patient,
            None,
            &test_keys(),
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect("legitimate //patient//mrn must succeed");
        let rendered_x = out_x
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("utf8")
            .value(0);
        assert!(rendered_x.contains("<mrn>****0194</mrn>"));
        assert!(!rendered_x.contains("84920194"));
    }

    #[test]
    fn repeated_recursive_paths_rejected_before_evaluation() {
        let nested_json = format!(r#"{}"SECRET_MARKER"{}"#, "[".repeat(26), "]".repeat(26));
        let arr_j = StringArray::from(vec![Some(nested_json.as_str())]);
        for bad_path in [format!("${}", "..*".repeat(14)), "$..a..b..c..d".to_owned()] {
            let rules = vec![PathMaskRule {
                path: bad_path,
                rule: Box::new(ColumnRule::Redact {
                    mask_char: '*',
                    keep_last: 0,
                }),
            }];
            let err = mask_semi_structured_array(
                "payload_json",
                &arr_j,
                SemiStructuredFormat::Json,
                &rules,
                ParseErrorFallback::Null,
                &EntityType::Patient,
                None,
                &test_keys(),
                DEFAULT_REFERENCE_DATE_DAYS,
                None,
            )
            .expect_err("pathological JSONPath must be rejected");
            let msg = err.to_string();
            assert!(!msg.contains("SECRET_MARKER"));
        }

        let nested_xml = format!("{}SECRET_MARKER{}", "<a>".repeat(24), "</a>".repeat(24));
        let arr_x = StringArray::from(vec![Some(nested_xml.as_str())]);
        for bad_path in ["//*".repeat(13), "//a//b//c//d".to_owned()] {
            let rules = vec![PathMaskRule {
                path: bad_path,
                rule: Box::new(ColumnRule::Redact {
                    mask_char: '*',
                    keep_last: 0,
                }),
            }];
            let err = mask_semi_structured_array(
                "clinical_xml",
                &arr_x,
                SemiStructuredFormat::Xml,
                &rules,
                ParseErrorFallback::Null,
                &EntityType::Patient,
                None,
                &test_keys(),
                DEFAULT_REFERENCE_DATE_DAYS,
                None,
            )
            .expect_err("pathological XPath must be rejected");
            let msg = err.to_string();
            assert!(!msg.contains("SECRET_MARKER"));
        }
    }

    #[test]
    fn traversal_budget_exhaustion_returns_value_free_error_for_json_and_xml() {
        // Depth-90 nested JSON with 3 recursive descent segments (valid at parse time,
        // C(90, 3) = 117,480 > MAX_PATH_TRAVERSAL_STEPS = 100,000).
        let depth = 90;
        let nested_json = format!(
            r#"{}"SECRET_JSON_VALUE"{}"#,
            r#"{"a":"#.repeat(depth),
            "}".repeat(depth)
        );
        let arr_j = StringArray::from(vec![Some(nested_json.as_str())]);
        let rules_j = vec![PathMaskRule {
            path: "$..a..a..a".to_owned(),
            rule: Box::new(ColumnRule::Redact {
                mask_char: '*',
                keep_last: 0,
            }),
        }];
        let err_j = mask_semi_structured_array(
            "payload_json",
            &arr_j,
            SemiStructuredFormat::Json,
            &rules_j,
            ParseErrorFallback::Null,
            &EntityType::Patient,
            None,
            &test_keys(),
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect_err("deep JSON traversal must hit step budget");
        assert!(
            matches!(
                err_j,
                DeidError::TraversalBudgetExceeded {
                    format: "json",
                    row_index: 0,
                    max_steps: MAX_PATH_TRAVERSAL_STEPS,
                    ..
                }
            ),
            "expected TraversalBudgetExceeded, got {err_j:?}"
        );
        let msg_j = err_j.to_string();
        assert!(msg_j.contains("payload_json"));
        assert!(!msg_j.contains("SECRET_JSON_VALUE"));

        // Depth-90 nested XML with 3 descendant steps (valid at parse time,
        // exceeds MAX_PATH_TRAVERSAL_STEPS = 100,000).
        let nested_xml = format!(
            "{}SECRET_XML_VALUE{}",
            "<a>".repeat(depth),
            "</a>".repeat(depth)
        );
        let arr_x = StringArray::from(vec![Some(nested_xml.as_str())]);
        let rules_x = vec![PathMaskRule {
            path: "//a//a//a".to_owned(),
            rule: Box::new(ColumnRule::Redact {
                mask_char: '*',
                keep_last: 0,
            }),
        }];
        let err_x = mask_semi_structured_array(
            "clinical_xml",
            &arr_x,
            SemiStructuredFormat::Xml,
            &rules_x,
            ParseErrorFallback::Null,
            &EntityType::Patient,
            None,
            &test_keys(),
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect_err("deep XML traversal must hit step budget");
        assert!(
            matches!(
                err_x,
                DeidError::TraversalBudgetExceeded {
                    format: "xml",
                    row_index: 0,
                    max_steps: MAX_PATH_TRAVERSAL_STEPS,
                    ..
                }
            ),
            "expected TraversalBudgetExceeded, got {err_x:?}"
        );
        let msg_x = err_x.to_string();
        assert!(msg_x.contains("clinical_xml"));
        assert!(!msg_x.contains("SECRET_XML_VALUE"));
    }

    fn mask_xml_single(
        xml: &str,
        rules: &[PathMaskRule],
        fallback: ParseErrorFallback,
    ) -> Option<String> {
        let arr = StringArray::from(vec![Some(xml)]);
        let out = mask_semi_structured_array(
            "clinical_xml",
            &arr,
            SemiStructuredFormat::Xml,
            rules,
            fallback,
            &EntityType::Patient,
            None,
            &test_keys(),
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect("xml_mask succeeds");
        let out_str = out.as_any().downcast_ref::<StringArray>().expect("utf8");
        (!out_str.is_null(0)).then(|| out_str.value(0).to_owned())
    }

    #[test]
    fn xml_mask_drop_text_paths_removes_text_and_cdata_preserving_siblings() {
        let xml = r#"<record><patient id="42"><ssn type="us">123-45-6789</ssn><note kind="mixed">secret-prefix<tag>keep</tag>secret-suffix</note></patient><diagnosis>J06.9</diagnosis></record>"#;

        // Direct child text() path
        let direct_rules = vec![PathMaskRule {
            path: "/record/patient/ssn/text()".to_owned(),
            rule: Box::new(ColumnRule::Drop),
        }];
        let rendered_direct = mask_xml_single(xml, &direct_rules, ParseErrorFallback::Null)
            .expect("direct text() drop produces xml");
        assert!(!rendered_direct.contains("123-45-6789"));
        assert!(rendered_direct.contains(r#"<ssn type="us"></ssn>"#));
        assert!(rendered_direct.contains("<diagnosis>J06.9</diagnosis>"));
        assert!(parse_xml_document(&rendered_direct).is_ok());

        // Descendant //ssn/text() path
        let desc_rules = vec![PathMaskRule {
            path: "//ssn/text()".to_owned(),
            rule: Box::new(ColumnRule::Drop),
        }];
        let rendered_desc = mask_xml_single(xml, &desc_rules, ParseErrorFallback::Null)
            .expect("descendant text() drop produces xml");
        assert!(!rendered_desc.contains("123-45-6789"));
        assert!(rendered_desc.contains(r#"<ssn type="us"></ssn>"#));
        assert!(parse_xml_document(&rendered_desc).is_ok());

        // Mixed-content element: drop text() removes leaf text while preserving attributes and child elements
        let mixed_rules = vec![PathMaskRule {
            path: "/record/patient/note/text()".to_owned(),
            rule: Box::new(ColumnRule::Drop),
        }];
        let rendered_mixed = mask_xml_single(xml, &mixed_rules, ParseErrorFallback::Null)
            .expect("mixed content text() drop produces xml");
        assert!(!rendered_mixed.contains("secret-prefix"));
        assert!(!rendered_mixed.contains("secret-suffix"));
        assert!(rendered_mixed.contains(r#"<note kind="mixed"><tag>keep</tag></note>"#));
        assert!(parse_xml_document(&rendered_mixed).is_ok());

        // CDATA-wrapped text must also be dropped by text() drop rules
        let cdata_xml = "<record><patient><ssn><![CDATA[123-45-6789]]></ssn></patient></record>";
        let rendered_cdata = mask_xml_single(cdata_xml, &direct_rules, ParseErrorFallback::Null)
            .expect("CDATA text() drop produces xml");
        assert!(!rendered_cdata.contains("123-45-6789"));
        assert!(!rendered_cdata.contains("CDATA"));
        assert!(rendered_cdata.contains("<ssn></ssn>"));
        assert!(parse_xml_document(&rendered_cdata).is_ok());
    }

    #[test]
    fn xml_mask_drop_root_path_emits_null_and_short_circuits() {
        let xml = "<record><patient><ssn>123-45-6789</ssn></patient></record>";

        // Direct child root drop: /record short-circuits subsequent valid rules.
        let root_rules = vec![
            PathMaskRule {
                path: "/record".to_owned(),
                rule: Box::new(ColumnRule::Drop),
            },
            PathMaskRule {
                path: "/record/patient/ssn".to_owned(),
                rule: Box::new(ColumnRule::Redact {
                    mask_char: '*',
                    keep_last: 0,
                }),
            },
        ];
        assert!(mask_xml_single(xml, &root_rules, ParseErrorFallback::FailRun).is_none());

        // Eager plan compilation (#574) still fails fast on missing leaf keys even after a root drop.
        let missing_key_rules = vec![
            PathMaskRule {
                path: "/record".to_owned(),
                rule: Box::new(ColumnRule::Drop),
            },
            PathMaskRule {
                path: "/record/patient/ssn".to_owned(),
                rule: Box::new(ColumnRule::Tokenize {
                    key_ref: "missing-key".to_owned(),
                    format_preserving: false,
                }),
            },
        ];
        let err = mask_semi_structured_array(
            "clinical_xml",
            &StringArray::from(vec![Some(xml)]),
            SemiStructuredFormat::Xml,
            &missing_key_rules,
            ParseErrorFallback::FailRun,
            &EntityType::Patient,
            None,
            &test_keys(),
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect_err("missing key must fail fast during plan compilation");
        assert!(matches!(err, DeidError::MissingKey { ref key_ref } if key_ref == "missing-key"));

        // Descendant root drop: //record
        let desc_root_rules = vec![PathMaskRule {
            path: "//record".to_owned(),
            rule: Box::new(ColumnRule::Drop),
        }];
        assert!(mask_xml_single(xml, &desc_root_rules, ParseErrorFallback::Null).is_none());

        // Non-matching root drop leaves document intact
        let non_matching_rules = vec![PathMaskRule {
            path: "/other".to_owned(),
            rule: Box::new(ColumnRule::Drop),
        }];
        let rendered = mask_xml_single(xml, &non_matching_rules, ParseErrorFallback::Null)
            .expect("non-matching root drop preserves xml");
        assert_eq!(rendered, xml);
    }

    #[test]
    fn compiled_plan_is_send_sync_and_redacts_debug() {
        fn assert_send_sync<T: Send + Sync>() {}
        assert_send_sync::<CompiledSemiStructuredPlan>();

        let rules = vec![
            PathMaskRule {
                path: "$.mrn".to_owned(),
                rule: Box::new(ColumnRule::Tokenize {
                    key_ref: "k-tok".to_owned(),
                    format_preserving: true,
                }),
            },
            PathMaskRule {
                path: "$.dob".to_owned(),
                rule: Box::new(ColumnRule::DateShift {
                    key_ref: "k-shift".to_owned(),
                    max_days: 180,
                    entity_type: Some(EntityType::Member),
                    generalize_over_89: true,
                    consistent_with: None,
                }),
            },
        ];
        let plan = CompiledSemiStructuredPlan::compile(
            "payload_json",
            SemiStructuredFormat::Json,
            &rules,
            &EntityType::Patient,
            &test_keys(),
        )
        .expect("compile plan");
        let dbg = format!("{plan:?}");
        assert!(dbg.contains("CompiledSemiStructuredPlan"));
        assert!(dbg.contains("rule_count: 2"));
    }

    #[test]
    #[expect(clippy::too_many_lines)]
    fn cached_semi_structured_matches_scalar_helpers_bit_for_bit() {
        use crate::date_shift::{compute_entity_day_offset_opt, safe_harbor_over_89_bucket_day};
        use crate::fake::generate_fake_opt;
        use crate::tokenize::tokenize_str;

        let keys = test_keys();
        let tok_key = &keys["k-tok"];
        let fake_key = &keys["k-fake"];
        let shift_key = &keys["k-shift"];

        // Row 0: normal ASCII + present entity key + non-over-89 DOB + timestamp suffix.
        // Row 1: non-ASCII FPE fallback + absent (None) entity key + over-89 DOB.
        let json_rows = vec![
            Some(
                r#"{"mrn":"MRN-123456","acct":"ACC-9999","name":"Elena","first":"Elena","last":"Rostova","dob":"1984-03-19","visit":"2024-06-15T10:30:00Z"}"#,
            ),
            Some(
                r#"{"mrn":"MÜN-123456","acct":"ACC-8888","name":"José","first":"José","last":"García","dob":"1930-01-15","visit":"2024-07-01"}"#,
            ),
        ];
        let xml_rows = vec![
            Some(
                r#"<rec mrn="MRN-123456" acct="ACC-9999"><name>Elena</name><first>Elena</first><last>Rostova</last><dob>1984-03-19</dob><visit>2024-06-15T10:30:00Z</visit></rec>"#,
            ),
            Some(
                r#"<rec mrn="MÜN-123456" acct="ACC-8888"><name>José</name><first>José</first><last>García</last><dob>1930-01-15</dob><visit>2024-07-01</visit></rec>"#,
            ),
        ];
        let entity_keys = vec![Some(Sensitive::new("P-42".to_owned())), None];

        let json_rules = vec![
            PathMaskRule {
                path: "$.mrn".to_owned(),
                rule: Box::new(ColumnRule::Tokenize {
                    key_ref: "k-tok".to_owned(),
                    format_preserving: true,
                }),
            },
            PathMaskRule {
                path: "$.acct".to_owned(),
                rule: Box::new(ColumnRule::Tokenize {
                    key_ref: "k-tok".to_owned(),
                    format_preserving: false,
                }),
            },
            PathMaskRule {
                path: "$.name".to_owned(),
                rule: Box::new(ColumnRule::Fake {
                    key_ref: "k-fake".to_owned(),
                    kind: FakeKind::FullName,
                    link_group: None,
                    consistent_with: None,
                }),
            },
            PathMaskRule {
                path: "$.first".to_owned(),
                rule: Box::new(ColumnRule::Fake {
                    key_ref: "k-fake".to_owned(),
                    kind: FakeKind::FirstName,
                    link_group: Some("person".to_owned()),
                    consistent_with: None,
                }),
            },
            PathMaskRule {
                path: "$.last".to_owned(),
                rule: Box::new(ColumnRule::Fake {
                    key_ref: "k-fake".to_owned(),
                    kind: FakeKind::LastName,
                    link_group: Some("person".to_owned()),
                    consistent_with: None,
                }),
            },
            PathMaskRule {
                path: "$.dob".to_owned(),
                rule: Box::new(ColumnRule::DateShift {
                    key_ref: "k-shift".to_owned(),
                    max_days: 180,
                    entity_type: None,
                    generalize_over_89: true,
                    consistent_with: None,
                }),
            },
            PathMaskRule {
                path: "$.visit".to_owned(),
                rule: Box::new(ColumnRule::DateShift {
                    key_ref: "k-shift".to_owned(),
                    max_days: 180,
                    entity_type: None,
                    generalize_over_89: false,
                    consistent_with: None,
                }),
            },
        ];

        let xml_rules = vec![
            PathMaskRule {
                path: "/rec/@mrn".to_owned(),
                rule: json_rules[0].rule.clone(),
            },
            PathMaskRule {
                path: "/rec/@acct".to_owned(),
                rule: json_rules[1].rule.clone(),
            },
            PathMaskRule {
                path: "/rec/name".to_owned(),
                rule: json_rules[2].rule.clone(),
            },
            PathMaskRule {
                path: "/rec/first".to_owned(),
                rule: json_rules[3].rule.clone(),
            },
            PathMaskRule {
                path: "/rec/last".to_owned(),
                rule: json_rules[4].rule.clone(),
            },
            PathMaskRule {
                path: "/rec/dob".to_owned(),
                rule: json_rules[5].rule.clone(),
            },
            PathMaskRule {
                path: "/rec/visit".to_owned(),
                rule: json_rules[6].rule.clone(),
            },
        ];

        let json_out = mask_semi_structured_array(
            "doc_col",
            &StringArray::from(json_rows),
            SemiStructuredFormat::Json,
            &json_rules,
            ParseErrorFallback::FailRun,
            &EntityType::Patient,
            Some(&entity_keys),
            &keys,
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect("json mask");
        let xml_out = mask_semi_structured_array(
            "doc_col",
            &StringArray::from(xml_rows),
            SemiStructuredFormat::Xml,
            &xml_rules,
            ParseErrorFallback::FailRun,
            &EntityType::Patient,
            Some(&entity_keys),
            &keys,
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect("xml mask");

        let json_arr = json_out
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("json utf8");
        let xml_arr = xml_out
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("xml utf8");

        let fmt_days = |days: i32| -> String {
            let (y, m, d) = civil_from_days(days);
            format!("{y:04}-{m:02}-{d:02}")
        };

        // Row 0 expected values from scalar helpers.
        let exp_mrn_0 = tokenize_str("MRN-123456", &EntityType::Patient, tok_key, true);
        let exp_acct_0 = tokenize_str("ACC-9999", &EntityType::Patient, tok_key, false);
        let exp_name_0 = generate_fake_opt(
            FakeKind::FullName,
            &EntityType::Patient,
            Some("P-42"),
            "doc_col",
            None,
            fake_key,
        );
        let exp_first_0 = generate_fake_opt(
            FakeKind::FirstName,
            &EntityType::Patient,
            Some("P-42"),
            "doc_col",
            Some("person"),
            fake_key,
        );
        let exp_last_0 = generate_fake_opt(
            FakeKind::LastName,
            &EntityType::Patient,
            Some("P-42"),
            "doc_col",
            Some("person"),
            fake_key,
        );
        let off_0 =
            compute_entity_day_offset_opt(&EntityType::Patient, Some("P-42"), shift_key, 180, None);
        let exp_dob_0 = fmt_days(days_from_civil(1984, 3, 19) + off_0);
        let exp_visit_0 = format!(
            "{}T10:30:00Z",
            fmt_days(days_from_civil(2024, 6, 15) + off_0)
        );

        let j0: Value = serde_json::from_str(json_arr.value(0)).expect("j0");
        assert_eq!(j0["mrn"], exp_mrn_0);
        assert_eq!(j0["acct"], exp_acct_0);
        assert_eq!(j0["name"], exp_name_0);
        assert_eq!(j0["first"], exp_first_0);
        assert_eq!(j0["last"], exp_last_0);
        assert_eq!(j0["dob"], exp_dob_0);
        assert_eq!(j0["visit"], exp_visit_0);

        let x0 = xml_arr.value(0);
        assert!(x0.contains(&format!(r#"mrn="{exp_mrn_0}""#)));
        assert!(x0.contains(&format!(r#"acct="{exp_acct_0}""#)));
        assert!(x0.contains(&format!("<name>{exp_name_0}</name>")));
        assert!(x0.contains(&format!("<first>{exp_first_0}</first>")));
        assert!(x0.contains(&format!("<last>{exp_last_0}</last>")));
        assert!(x0.contains(&format!("<dob>{exp_dob_0}</dob>")));
        assert!(x0.contains(&format!("<visit>{exp_visit_0}</visit>")));

        // Row 1 expected values: non-ASCII FPE fallback, absent entity key, over-89 DOB bucket.
        let exp_mrn_1 = tokenize_str("MÜN-123456", &EntityType::Patient, tok_key, true);
        assert!(exp_mrn_1.starts_with("tok_"));
        let exp_acct_1 = tokenize_str("ACC-8888", &EntityType::Patient, tok_key, false);
        let exp_name_1 = generate_fake_opt(
            FakeKind::FullName,
            &EntityType::Patient,
            None,
            "doc_col",
            None,
            fake_key,
        );
        let exp_first_1 = generate_fake_opt(
            FakeKind::FirstName,
            &EntityType::Patient,
            None,
            "doc_col",
            Some("person"),
            fake_key,
        );
        let exp_last_1 = generate_fake_opt(
            FakeKind::LastName,
            &EntityType::Patient,
            None,
            "doc_col",
            Some("person"),
            fake_key,
        );
        let off_1 = compute_entity_day_offset_opt(&EntityType::Patient, None, shift_key, 180, None);
        let exp_dob_1 = fmt_days(safe_harbor_over_89_bucket_day(DEFAULT_REFERENCE_DATE_DAYS));
        let exp_visit_1 = fmt_days(days_from_civil(2024, 7, 1) + off_1);

        let j1: Value = serde_json::from_str(json_arr.value(1)).expect("j1");
        assert_eq!(j1["mrn"], exp_mrn_1);
        assert_eq!(j1["acct"], exp_acct_1);
        assert_eq!(j1["name"], exp_name_1);
        assert_eq!(j1["first"], exp_first_1);
        assert_eq!(j1["last"], exp_last_1);
        assert_eq!(j1["dob"], exp_dob_1);
        assert_eq!(j1["visit"], exp_visit_1);

        let x1 = xml_arr.value(1);
        assert!(x1.contains(&format!(r#"mrn="{exp_mrn_1}""#)));
        assert!(x1.contains(&format!(r#"acct="{exp_acct_1}""#)));
        assert!(x1.contains(&format!("<name>{exp_name_1}</name>")));
        assert!(x1.contains(&format!("<first>{exp_first_1}</first>")));
        assert!(x1.contains(&format!("<last>{exp_last_1}</last>")));
        assert!(x1.contains(&format!("<dob>{exp_dob_1}</dob>")));
        assert!(x1.contains(&format!("<visit>{exp_visit_1}</visit>")));
    }

    #[test]
    fn decode_xml_entities_borrows_without_entities_and_owns_with_entities() {
        let plain = "plain-text-123";
        let borrowed = decode_xml_entities(plain).expect("plain text");
        assert!(matches!(borrowed, Cow::Borrowed(s) if std::ptr::eq(s, plain)));

        let encoded = "A &amp; B &lt;3&gt; &quot;q&quot; &apos;a&apos; &#65; &#x42;";
        let owned = decode_xml_entities(encoded).expect("encoded entities");
        assert!(matches!(owned, Cow::Owned(ref s) if s == "A & B <3> \"q\" 'a' A B"));

        assert!(decode_xml_entities("broken &unknown;").is_err());
    }

    #[test]
    fn xml_dom_borrows_unescaped_nodes_and_preserves_mixed_content_masking() {
        let raw = concat!(
            r#"<?xml version="1.0"?><!--hdr-->"#,
            r#"<patient mrn="MRN-100" label="A &amp; B" keep="plain">"#,
            r#"<plain>Elena</plain>"#,
            r#"<escaped>Jane &amp; Doe</escaped>"#,
            r#"<mixed>prefix <![CDATA[& raw]]> suffix<!--note--></mixed>"#,
            r#"</patient><!--trailing-->"#,
        );
        let doc = parse_xml_document(raw).expect("parse xml");
        assert_eq!(doc.prolog.len(), 2);
        assert_eq!(doc.root.name, "patient");
        assert!(matches!(doc.root.attrs[0].1, Cow::Borrowed("MRN-100")));
        assert!(matches!(doc.root.attrs[1].1, Cow::Owned(ref s) if s == "A & B"));
        assert!(matches!(doc.root.attrs[2].1, Cow::Borrowed("plain")));

        if let XmlNode::Element(ref plain_el) = doc.root.children[0] {
            assert!(matches!(
                plain_el.children[0],
                XmlNode::Text(Cow::Borrowed("Elena"))
            ));
        } else {
            panic!("expected <plain> element");
        }
        if let XmlNode::Element(ref escaped_el) = doc.root.children[1] {
            assert!(
                matches!(escaped_el.children[0], XmlNode::Text(Cow::Owned(ref s)) if s == "Jane & Doe")
            );
        } else {
            panic!("expected <escaped> element");
        }

        let rules = vec![
            PathMaskRule {
                path: "/patient/@mrn".to_owned(),
                rule: Box::new(ColumnRule::Redact {
                    mask_char: '*',
                    keep_last: 3,
                }),
            },
            PathMaskRule {
                path: "/patient/@label".to_owned(),
                rule: Box::new(ColumnRule::Redact {
                    mask_char: '*',
                    keep_last: 3,
                }),
            },
            PathMaskRule {
                path: "/patient/plain".to_owned(),
                rule: Box::new(ColumnRule::Redact {
                    mask_char: '#',
                    keep_last: 2,
                }),
            },
            PathMaskRule {
                path: "/patient/mixed".to_owned(),
                rule: Box::new(ColumnRule::Redact {
                    mask_char: 'X',
                    keep_last: 6,
                }),
            },
        ];

        let out = mask_semi_structured_array(
            "payload_xml",
            &StringArray::from(vec![Some(raw)]),
            SemiStructuredFormat::Xml,
            &rules,
            ParseErrorFallback::FailRun,
            &EntityType::Patient,
            None,
            &test_keys(),
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect("mask xml");
        let arr = out
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("utf8 output");
        let rendered = arr.value(0);
        assert_eq!(
            rendered,
            concat!(
                r#"<?xml version="1.0"?><!--hdr-->"#,
                r#"<patient mrn="***-100" label="* &amp; B" keep="plain">"#,
                r#"<plain>###na</plain>"#,
                r#"<escaped>Jane &amp; Doe</escaped>"#,
                r#"<mixed><!--note-->XXXXXX &amp; XXX suffix</mixed>"#,
                r#"</patient>"#,
            )
        );

        let mut borrowed_slot: Cow<'_, str> = Cow::Borrowed("original");
        replace_cow_str(&mut borrowed_slot, "masked");
        assert!(matches!(borrowed_slot, Cow::Owned(ref s) if s == "masked"));

        let mut owned_slot: Cow<'_, str> = Cow::Owned(String::with_capacity(64));
        let orig_ptr = match &owned_slot {
            Cow::Owned(buf) => buf.as_ptr(),
            Cow::Borrowed(_) => unreachable!(),
        };
        replace_cow_str(&mut owned_slot, "reused");
        assert!(matches!(owned_slot, Cow::Owned(ref s) if s == "reused" && s.as_ptr() == orig_ptr));
    }

    fn test_mask_json_row(
        raw: &str,
        idx: usize,
        _batch_rows: usize,
        compiled_rules: &CompiledJsonPlan,
        scratch: &mut SemiStructuredScratch,
    ) -> DocumentMaskOutcome {
        let mut ctx = RowTransformCtx {
            column: "payload_json",
            entity_key_column: None,
            key_row: idx,
            entity_key: None,
            date_ref: DateShiftRef::from_reference_date_days(DEFAULT_REFERENCE_DATE_DAYS),
            entity_links: None,
            date_offsets: None,
            linked_fake_seeds: None,
            scratch,
            date_shift_stats: None,
            fake_seed_stats: None,
        };
        let mut budget =
            TraversalBudget::new(MAX_PATH_TRAVERSAL_STEPS, SemiStructuredFormat::Json, idx);
        mask_json_document(raw, compiled_rules, &mut ctx, &mut budget).expect("mask row")
    }

    #[test]
    fn mask_json_document_reuses_serialize_buf_across_rows() {
        let keys = test_keys();
        let rules = vec![
            PathMaskRule {
                path: "$.patient.name".to_owned(),
                rule: Box::new(ColumnRule::Redact {
                    mask_char: '*',
                    keep_last: 2,
                }),
            },
            PathMaskRule {
                path: "$.secret".to_owned(),
                rule: Box::new(ColumnRule::Drop),
            },
            PathMaskRule {
                path: "$.metrics.age".to_owned(),
                rule: Box::new(ColumnRule::Generalize {
                    mode: GeneralizeMode::Bucket(10),
                }),
            },
        ];
        let plan = CompiledSemiStructuredPlan::compile(
            "payload_json",
            SemiStructuredFormat::Json,
            &rules,
            &EntityType::Patient,
            &keys,
        )
        .expect("compile plan");
        let CompiledPathRules::Json(compiled_rules) = &plan.rules else {
            panic!("expected compiled JSON rules");
        };

        let mut scratch = SemiStructuredScratch::default();
        let rows = [
            // Row 0 establishes initial buffer capacity; covers nested objects, Unicode, escapes, numbers, dropped key.
            (
                r#"{"patient":{"name":"José \"El\" Niño","note":"line1\nline2\\path\t🚀"},"metrics":{"age":47,"score":98.5,"active":true},"secret":"drop-me","extra":null,"pad":"0123456789abcdef0123456789abcdef"}"#,
                r#"{"extra":null,"metrics":{"active":true,"age":40,"score":98.5},"pad":"0123456789abcdef0123456789abcdef","patient":{"name":"**** \"**\" **ño","note":"line1\nline2\\path\t🚀"}}"#,
            ),
            (
                r#"{"patient":{"name":"Elena","note":"café & \"quotes\""},"metrics":{"age":33,"score":-1.25,"active":false},"secret":"gone"}"#,
                r#"{"metrics":{"active":false,"age":30,"score":-1.25},"patient":{"name":"***na","note":"café & \"quotes\""}}"#,
            ),
            (
                r#"{"patient":{"name":"東京太郎","note":"\\u0008\b\f\r"},"metrics":{"age":82},"secret":12345}"#,
                r#"{"metrics":{"age":80},"patient":{"name":"**太郎","note":"\\u0008\b\f\r"}}"#,
            ),
            (
                r#"{"patient":{"name":"Al"},"metrics":{"age":5}}"#,
                r#"{"metrics":{"age":0},"patient":{"name":"**"}}"#,
            ),
        ];

        let buf_state =
            |s: &SemiStructuredScratch| (s.serialize_buf.as_ptr(), s.serialize_buf.capacity());

        let mut stable = None;
        for (idx, (raw, expected_json)) in rows.iter().enumerate() {
            let expected_val: Value = serde_json::from_str(expected_json).expect("expected json");
            let expected_bytes = serde_json::to_string(&expected_val).expect("canonical json");
            let outcome = test_mask_json_row(raw, idx, rows.len(), compiled_rules, &mut scratch);
            assert!(matches!(outcome, DocumentMaskOutcome::Masked));
            assert_eq!(scratch.serialize_buf.as_bytes(), expected_bytes.as_bytes());

            let cur = buf_state(&scratch);
            assert_eq!(cur, *stable.get_or_insert(cur), "reallocated on row {idx}");
        }

        // Malformed row returns ParseError without touching serialize_buf allocation.
        let before_err = buf_state(&scratch);
        let err_outcome = test_mask_json_row(
            "{not valid json",
            rows.len(),
            rows.len() + 1,
            compiled_rules,
            &mut scratch,
        );
        assert!(matches!(err_outcome, DocumentMaskOutcome::ParseError));
        assert_eq!(buf_state(&scratch), before_err);

        // Larger row grows capacity once and retains it for later rows.
        let large_pad = "x".repeat(1024);
        let large_raw = format!(
            r#"{{"patient":{{"name":"Alice"}},"metrics":{{"age":25}},"pad":"{large_pad}"}}"#
        );
        assert!(matches!(
            test_mask_json_row(&large_raw, 0, 2, compiled_rules, &mut scratch),
            DocumentMaskOutcome::Masked
        ));
        assert!(scratch.serialize_buf.capacity() >= large_raw.len());
        let after_grow = buf_state(&scratch);
        assert!(matches!(
            test_mask_json_row(rows[1].0, 1, 2, compiled_rules, &mut scratch),
            DocumentMaskOutcome::Masked
        ));
        assert_eq!(buf_state(&scratch), after_grow);
    }

    #[test]
    fn json_parse_error_fallbacks_preserve_equivalence_with_reused_buffer() {
        let keys = test_keys();
        let rules = vec![
            PathMaskRule {
                path: "$.user.name".to_owned(),
                rule: Box::new(ColumnRule::Redact {
                    mask_char: '*',
                    keep_last: 2,
                }),
            },
            PathMaskRule {
                path: "$.drop_me".to_owned(),
                rule: Box::new(ColumnRule::Drop),
            },
        ];
        let input = StringArray::from(vec![
            Some(r#"{"user":{"name":"Aña"},"drop_me":"x","n":42}"#),
            Some("{broken"),
            None,
            Some(r#"{"user":{"name":"Bob \"B\""},"n":7}"#),
        ]);

        let expected_row0 =
            serde_json::to_string(&serde_json::json!({"n": 42, "user": {"name": "*ña"}}))
                .expect("row0");
        let expected_row3 =
            serde_json::to_string(&serde_json::json!({"n": 7, "user": {"name": "*** \"B\""}}))
                .expect("row3");

        for fallback in [
            ParseErrorFallback::Null,
            ParseErrorFallback::Redact,
            ParseErrorFallback::Keep,
            ParseErrorFallback::FailRun,
        ] {
            let res = mask_semi_structured_array(
                "payload_json",
                &input,
                SemiStructuredFormat::Json,
                &rules,
                fallback,
                &EntityType::Patient,
                None,
                &keys,
                DEFAULT_REFERENCE_DATE_DAYS,
                None,
            );
            if fallback == ParseErrorFallback::FailRun {
                assert!(matches!(
                    res,
                    Err(DeidError::ParseError { row_index: 1, .. })
                ));
            } else {
                let out = res.expect("mask array");
                let arr = out
                    .as_any()
                    .downcast_ref::<StringArray>()
                    .expect("utf8 output");
                assert_eq!(arr.value(0), expected_row0);
                assert!(arr.is_null(2));
                assert_eq!(arr.value(3), expected_row3);
                match fallback {
                    ParseErrorFallback::Null => assert!(arr.is_null(1)),
                    ParseErrorFallback::Redact => {
                        assert_eq!(arr.value(1), redact_str("{broken", '*', 0));
                    }
                    ParseErrorFallback::Keep => assert_eq!(arr.value(1), "{broken"),
                    ParseErrorFallback::FailRun => unreachable!(),
                }
            }
        }
    }

    #[test]
    fn json_wildcard_array_rules_mutate_in_place_and_preserve_semantics() {
        let keys = test_keys();
        let raw = r#"{"items":["secret-1",42,true,null,{"nested":"keep"},["inner"]]}"#;

        let cases = [
            (ColumnRule::Drop, serde_json::json!({"items": []})),
            (
                ColumnRule::Redact {
                    mask_char: '*',
                    keep_last: 2,
                },
                serde_json::json!({
                    "items": ["******-1", "**", "**ue", null, {"nested": "keep"}, ["inner"]]
                }),
            ),
            (
                ColumnRule::Null,
                serde_json::json!({
                    "items": [null, null, null, null, null, null]
                }),
            ),
            (
                ColumnRule::Keep,
                serde_json::json!({
                    "items": ["secret-1", 42, true, null, {"nested": "keep"}, ["inner"]]
                }),
            ),
        ];

        for (rule, expected) in cases {
            let path_rules = vec![PathMaskRule {
                path: "$.items[*]".to_owned(),
                rule: Box::new(rule.clone()),
            }];
            let out = mask_semi_structured_array(
                "payload_json",
                &StringArray::from(vec![Some(raw)]),
                SemiStructuredFormat::Json,
                &path_rules,
                ParseErrorFallback::FailRun,
                &EntityType::Patient,
                None,
                &keys,
                DEFAULT_REFERENCE_DATE_DAYS,
                None,
            )
            .expect("mask wildcard array");
            let arr = out
                .as_any()
                .downcast_ref::<StringArray>()
                .expect("utf8 output");
            let parsed: Value = serde_json::from_str(arr.value(0)).expect("valid json");
            assert_eq!(parsed, expected, "unexpected output for rule {rule:?}");
        }

        // Verify in-place mutation does not reallocate the Vec buffer for non-Drop rules.
        let non_drop_rules = [
            CompiledLeafRule::Redact {
                mask_char: '*',
                keep_last: 2,
            },
            CompiledLeafRule::Null,
            CompiledLeafRule::Keep,
        ];
        let mut scratch = SemiStructuredScratch::default();
        for compiled in &non_drop_rules {
            let mut val = serde_json::json!(["alpha", "beta", 123, true, null]);
            let (orig_ptr, orig_cap) = match &val {
                Value::Array(v) => (v.as_ptr(), v.capacity()),
                _ => unreachable!(),
            };
            let mut ctx = RowTransformCtx {
                column: "payload_json",
                entity_key_column: None,
                key_row: 0,
                entity_key: None,
                date_ref: DateShiftRef::from_reference_date_days(DEFAULT_REFERENCE_DATE_DAYS),
                entity_links: None,
                date_offsets: None,
                linked_fake_seeds: None,
                scratch: &mut scratch,
                date_shift_stats: None,
                fake_seed_stats: None,
            };
            let mut budget =
                TraversalBudget::new(MAX_PATH_TRAVERSAL_STEPS, SemiStructuredFormat::Json, 0);
            apply_json_terminal(
                &mut val,
                &JsonPathSegment::Wildcard,
                compiled,
                &mut ctx,
                &mut budget,
            )
            .expect("apply wildcard");
            let Value::Array(after) = &val else {
                panic!("expected array");
            };
            assert_eq!(after.as_ptr(), orig_ptr);
            assert_eq!(after.capacity(), orig_cap);
        }
    }

    #[test]
    fn json_recursive_wildcard_array_rules_mutate_in_place_and_preserve_containers() {
        let keys = test_keys();
        let raw = r#"{"items":["alpha",12,true,null,["beta",34,{"k":"secret","n":56}],{"arr":["gamma",false],"nested":{"x":"delta"}}]}"#;

        let cases = [
            (
                ColumnRule::Drop,
                serde_json::json!({
                    "items": [[{}], {"arr": [], "nested": {}}]
                }),
            ),
            (
                ColumnRule::Redact {
                    mask_char: '*',
                    keep_last: 2,
                },
                serde_json::json!({
                    "items": [
                        "***ha",
                        "**",
                        "**ue",
                        null,
                        ["**ta", "**", {"k": "****et", "n": "**"}],
                        {"arr": ["***ma", "***se"], "nested": {"x": "***ta"}}
                    ]
                }),
            ),
            (
                ColumnRule::Null,
                serde_json::json!({
                    "items": [
                        null,
                        null,
                        null,
                        null,
                        [null, null, {"k": null, "n": null}],
                        {"arr": [null, null], "nested": {"x": null}}
                    ]
                }),
            ),
            (
                ColumnRule::Keep,
                serde_json::json!({
                    "items": [
                        "alpha",
                        12,
                        true,
                        null,
                        ["beta", 34, {"k": "secret", "n": 56}],
                        {"arr": ["gamma", false], "nested": {"x": "delta"}}
                    ]
                }),
            ),
        ];

        for (rule, expected) in cases {
            let path_rules = vec![PathMaskRule {
                path: "$.items..*".to_owned(),
                rule: Box::new(rule.clone()),
            }];
            let out = mask_semi_structured_array(
                "payload_json",
                &StringArray::from(vec![Some(raw)]),
                SemiStructuredFormat::Json,
                &path_rules,
                ParseErrorFallback::FailRun,
                &EntityType::Patient,
                None,
                &keys,
                DEFAULT_REFERENCE_DATE_DAYS,
                None,
            )
            .expect("mask recursive wildcard array");
            let arr = out
                .as_any()
                .downcast_ref::<StringArray>()
                .expect("utf8 output");
            let parsed: Value = serde_json::from_str(arr.value(0)).expect("valid json");
            assert_eq!(parsed, expected, "unexpected output for rule {rule:?}");
        }
    }

    #[test]
    fn json_recursive_wildcard_array_mutates_buffers_in_place_for_non_drop() {
        let mut scratch = SemiStructuredScratch::default();
        let mut val = serde_json::json!(["alpha", ["beta", "gamma"]]);
        let outer_ptr = val.as_array().expect("outer").as_ptr();
        let inner_ptr = val[1].as_array().expect("inner").as_ptr();
        let redact = CompiledLeafRule::Redact {
            mask_char: '*',
            keep_last: 2,
        };
        let mut ctx = RowTransformCtx {
            column: "payload_json",
            entity_key_column: None,
            key_row: 0,
            entity_key: None,
            date_ref: DateShiftRef::from_reference_date_days(DEFAULT_REFERENCE_DATE_DAYS),
            entity_links: None,
            date_offsets: None,
            linked_fake_seeds: None,
            scratch: &mut scratch,
            date_shift_stats: None,
            fake_seed_stats: None,
        };
        let mut budget =
            TraversalBudget::new(MAX_PATH_TRAVERSAL_STEPS, SemiStructuredFormat::Json, 0);
        apply_json_terminal(
            &mut val,
            &JsonPathSegment::RecursiveWildcard,
            &redact,
            &mut ctx,
            &mut budget,
        )
        .expect("apply recursive wildcard");
        assert_eq!(val.as_array().expect("outer").as_ptr(), outer_ptr);
        assert_eq!(val[1].as_array().expect("inner").as_ptr(), inner_ptr);
        assert_eq!(val, serde_json::json!(["***ha", ["**ta", "***ma"]]));
    }

    #[test]
    fn json_recursive_wildcard_array_traversal_budget_exhaustion_short_circuits() {
        let mut scratch = SemiStructuredScratch::default();
        let rules = [
            CompiledLeafRule::Drop,
            CompiledLeafRule::Redact {
                mask_char: '*',
                keep_last: 2,
            },
        ];

        for rule in &rules {
            // Outer array consumes 1 step, first nested array consumes 1 step, second nested array
            // exhausts a budget of 2 steps; the third nested array must never be traversed.
            let mut val = serde_json::json!([["a"], ["b"], ["untouched"]]);
            let mut ctx = RowTransformCtx {
                column: "payload_json",
                entity_key_column: None,
                key_row: 7,
                entity_key: None,
                date_ref: DateShiftRef::from_reference_date_days(DEFAULT_REFERENCE_DATE_DAYS),
                entity_links: None,
                date_offsets: None,
                linked_fake_seeds: None,
                scratch: &mut scratch,
                date_shift_stats: None,
                fake_seed_stats: None,
            };
            let mut budget = TraversalBudget::new(2, SemiStructuredFormat::Json, 7);
            let err = apply_json_terminal(
                &mut val,
                &JsonPathSegment::RecursiveWildcard,
                rule,
                &mut ctx,
                &mut budget,
            )
            .expect_err("budget should be exhausted");
            assert!(matches!(
                err,
                DeidError::TraversalBudgetExceeded {
                    ref column,
                    format: "json",
                    row_index: 7,
                    max_steps: 2,
                } if column == "payload_json"
            ));
            assert_eq!(budget.remaining, 0);
            assert_eq!(val[2], serde_json::json!(["untouched"]));
        }
    }

    #[test]
    fn leaf_rules_reuse_scratch_out_buf_without_reallocation() {
        let keys = test_keys();
        let mut scratch = SemiStructuredScratch::default();
        scratch.out_buf.reserve(64);
        let initial_cap = scratch.out_buf.capacity();
        let initial_ptr = scratch.out_buf.as_ptr();

        let redact = CompiledLeafRule::Redact {
            mask_char: '*',
            keep_last: 4,
        };
        let zip_gen = CompiledLeafRule::Generalize {
            mode: GeneralizeMode::Zip3SafeHarbor,
        };
        let year_gen = CompiledLeafRule::Generalize {
            mode: GeneralizeMode::YearOnly,
        };
        let bucket_gen = CompiledLeafRule::Generalize {
            mode: GeneralizeMode::Bucket(10),
        };
        let cast_bool = CompiledLeafRule::Cast(LogicalType::Boolean);
        let cast_int = CompiledLeafRule::Cast(LogicalType::Int64);
        let cast_float = CompiledLeafRule::Cast(LogicalType::Float64);
        let cast_utf8 = CompiledLeafRule::Cast(LogicalType::Utf8);
        let date_shift = CompiledLeafRule::compile(
            "payload",
            &ColumnRule::DateShift {
                key_ref: "k-shift".to_owned(),
                max_days: 30,
                entity_type: None,
                generalize_over_89: false,
                consistent_with: None,
            },
            &EntityType::Patient,
            &keys,
        )
        .expect("compile date_shift");

        let mut ctx = RowTransformCtx {
            column: "payload",
            entity_key_column: None,
            key_row: 0,
            entity_key: Some("PAT-1"),
            date_ref: DateShiftRef::from_reference_date_days(DEFAULT_REFERENCE_DATE_DAYS),
            entity_links: None,
            date_offsets: None,
            linked_fake_seeds: None,
            scratch: &mut scratch,
            date_shift_stats: None,
            fake_seed_stats: None,
        };

        let out_buf_cases: [(&str, &CompiledLeafRule, &str); 14] = [
            ("900-00-1234", &redact, "***-**-1234"),
            ("12345-6789", &zip_gen, "123"),
            ("03601", &zip_gen, "000"),
            ("1984-07-19T10:00:00Z", &year_gen, "1984-01-01"),
            ("not-a-date", &year_gen, "***-*-****"),
            (" 47 ", &bucket_gen, "40"),
            ("47.8", &bucket_gen, "40"),
            ("NaN", &bucket_gen, "***"),
            ("abc", &bucket_gen, "***"),
            ("maybe", &cast_bool, "maybe"),
            (" 42 ", &cast_int, "42"),
            ("3.5", &cast_float, "3.5"),
            ("keep-raw", &cast_utf8, "keep-raw"),
            ("2024-99-99", &date_shift, "****-**-**"),
        ];
        for (input, rule, expected) in out_buf_cases {
            assert!(matches!(
                apply_leaf_rule(input, rule, &mut ctx).expect("apply leaf rule"),
                LeafActionResult::ReplaceOutBuf
            ));
            assert_eq!(ctx.scratch.out_buf, expected);
        }
        assert!(matches!(
            apply_leaf_rule("short", &date_shift, &mut ctx).expect("date fallback short"),
            LeafActionResult::ReplaceOutBuf
        ));
        assert_eq!(ctx.scratch.out_buf, "*****");

        assert!(matches!(
            apply_leaf_rule("  YeS ", &cast_bool, &mut ctx).expect("cast bool yes"),
            LeafActionResult::ReplaceStr("true")
        ));
        assert!(matches!(
            apply_leaf_rule("FALSE", &cast_bool, &mut ctx).expect("cast bool false"),
            LeafActionResult::ReplaceStr("false")
        ));

        // Verify out_buf was reused in place without reallocation across all calls.
        assert_eq!(ctx.scratch.out_buf.capacity(), initial_cap);
        assert_eq!(ctx.scratch.out_buf.as_ptr(), initial_ptr);
    }

    #[test]
    fn leaf_rule_callers_zeroize_scramble_and_preserve_json_cast_fallbacks() {
        let keys = test_keys();
        let mut scratch = SemiStructuredScratch::default();
        let scramble = CompiledLeafRule::compile(
            "payload",
            &ColumnRule::CharacterScramble {
                preserve_case: true,
                consistent: true,
                key_ref: Some("k-tok".to_owned()),
                consistent_with: None,
            },
            &EntityType::Patient,
            &keys,
        )
        .expect("compile scramble");
        let cast_bool = CompiledLeafRule::Cast(LogicalType::Boolean);
        let cast_int = CompiledLeafRule::Cast(LogicalType::Int64);

        let mut ctx = RowTransformCtx {
            column: "payload",
            entity_key_column: None,
            key_row: 0,
            entity_key: Some("PAT-1"),
            date_ref: DateShiftRef::from_reference_date_days(DEFAULT_REFERENCE_DATE_DAYS),
            entity_links: None,
            date_offsets: None,
            linked_fake_seeds: None,
            scratch: &mut scratch,
            date_shift_stats: None,
            fake_seed_stats: None,
        };

        // CharacterScramble returns ReplaceScrambleBuf without overwriting out_buf.
        ctx.scratch.out_buf.push_str("sentinel");
        assert!(matches!(
            apply_leaf_rule("REF-1234", &scramble, &mut ctx).expect("scramble"),
            LeafActionResult::ReplaceScrambleBuf
        ));
        assert_eq!(ctx.scratch.out_buf, "sentinel");
        let expected_scrambled = ctx.scratch.scramble.as_str().to_owned();
        assert_eq!(expected_scrambled.len(), "REF-1234".len());
        assert_eq!(expected_scrambled.get(3..4), Some("-"));
        ctx.scratch.scramble.clear_output_and_zeroize();

        // JSON caller: CharacterScramble copies and zeroizes scramble buffer.
        let mut json_val = serde_json::json!("REF-1234");
        assert_eq!(
            mutate_json_leaf(&mut json_val, &scramble, &mut ctx).expect("json scramble"),
            LeafMutation::Modified
        );
        assert_eq!(json_val, serde_json::json!(expected_scrambled));
        assert_eq!(ctx.scratch.scramble.as_str(), "");

        // JSON caller edge case: non-string leaf hitting Cast fallback converts to Value::String(raw).
        let mut num_val = serde_json::json!(42);
        assert_eq!(
            mutate_json_leaf(&mut num_val, &cast_bool, &mut ctx).expect("json num cast"),
            LeafMutation::Modified
        );
        assert_eq!(num_val, serde_json::json!("42"));

        let mut bool_val = serde_json::json!(true);
        assert_eq!(
            mutate_json_leaf(&mut bool_val, &cast_int, &mut ctx).expect("json bool cast"),
            LeafMutation::Modified
        );
        assert_eq!(bool_val, serde_json::json!("true"));

        // XML attribute and element callers: CharacterScramble copies and zeroizes scramble buffer.
        let mut xml_elem = XmlElement {
            name: "item",
            attrs: vec![("code", Cow::Borrowed("REF-1234"))],
            children: vec![XmlNode::Text(Cow::Borrowed("REF-1234"))],
            self_closing: false,
            void_element: false,
            boolean_attrs: Vec::new(),
        };
        assert!(
            mutate_xml_attributes(&mut xml_elem, Some("code"), false, &scramble, &mut ctx)
                .expect("xml attr scramble")
        );
        assert_eq!(xml_elem.attrs[0].1.as_ref(), expected_scrambled);
        assert_eq!(ctx.scratch.scramble.as_str(), "");

        assert_eq!(
            mutate_xml_element_leaf(&mut xml_elem, &scramble, &mut ctx).expect("xml elem"),
            LeafMutation::Modified
        );
        match &xml_elem.children[0] {
            XmlNode::Text(t) => assert_eq!(t.as_ref(), expected_scrambled),
            other => panic!("expected XmlNode::Text, got {other:?}"),
        }
        assert_eq!(ctx.scratch.scramble.as_str(), "");

        // XML multi-text fallback path also zeroizes scramble buffer.
        let mut multi_elem = XmlElement {
            name: "item",
            attrs: vec![],
            boolean_attrs: vec![],
            children: vec![XmlNode::Text(Cow::Borrowed("REF-")), XmlNode::CData("1234")],
            self_closing: false,
            void_element: false,
        };
        assert_eq!(
            mutate_xml_element_leaf(&mut multi_elem, &scramble, &mut ctx).expect("xml multi elem"),
            LeafMutation::Modified
        );
        match &multi_elem.children[0] {
            XmlNode::Text(t) => assert_eq!(t.as_ref(), expected_scrambled),
            other => panic!("expected XmlNode::Text, got {other:?}"),
        }
        assert_eq!(ctx.scratch.scramble.as_str(), "");
    }

    fn eval_json_sequential_ref(
        raw: &str,
        rules: &[PathMaskRule],
        entity_key: Option<&str>,
        keys: &BTreeMap<String, SecretBytes>,
    ) -> (Value, usize) {
        let compiled: Vec<(JsonPath, CompiledLeafRule)> = rules
            .iter()
            .map(|pr| {
                let path = JsonPath::parse(&pr.path).expect("parse jsonpath");
                let leaf = CompiledLeafRule::compile(
                    "payload_json",
                    pr.rule.as_ref(),
                    &EntityType::Patient,
                    keys,
                )
                .expect("compile leaf");
                (path, leaf)
            })
            .collect();
        let mut doc: Value = serde_json::from_str(raw).expect("parse json");
        let mut scratch = SemiStructuredScratch::default();
        let mut ctx = RowTransformCtx {
            column: "payload_json",
            entity_key_column: None,
            key_row: 0,
            entity_key,
            date_ref: DateShiftRef::from_reference_date_days(DEFAULT_REFERENCE_DATE_DAYS),
            entity_links: None,
            date_offsets: None,
            linked_fake_seeds: None,
            scratch: &mut scratch,
            date_shift_stats: None,
            fake_seed_stats: None,
        };
        let mut budget =
            TraversalBudget::new(MAX_PATH_TRAVERSAL_STEPS, SemiStructuredFormat::Json, 0);
        for (path, rule) in &compiled {
            apply_json_segments(&mut doc, path.segments(), rule, &mut ctx, &mut budget)
                .expect("sequential json");
        }
        (doc, MAX_PATH_TRAVERSAL_STEPS - budget.remaining)
    }

    fn eval_json_automaton_with_steps(
        raw: &str,
        rules: &[PathMaskRule],
        entity_key: Option<&str>,
        keys: &BTreeMap<String, SecretBytes>,
    ) -> (Value, usize, usize) {
        let plan = CompiledSemiStructuredPlan::compile(
            "payload_json",
            SemiStructuredFormat::Json,
            rules,
            &EntityType::Patient,
            keys,
        )
        .expect("compile json plan");
        let CompiledPathRules::Json(json_plan) = &plan.rules else {
            panic!("expected json plan");
        };
        let mut scratch = SemiStructuredScratch::default();
        let mut ctx = RowTransformCtx {
            column: "payload_json",
            entity_key_column: None,
            key_row: 0,
            entity_key,
            date_ref: DateShiftRef::from_reference_date_days(DEFAULT_REFERENCE_DATE_DAYS),
            entity_links: None,
            date_offsets: None,
            linked_fake_seeds: None,
            scratch: &mut scratch,
            date_shift_stats: None,
            fake_seed_stats: None,
        };
        let mut budget =
            TraversalBudget::new(MAX_PATH_TRAVERSAL_STEPS, SemiStructuredFormat::Json, 0);
        let outcome =
            mask_json_document(raw, json_plan, &mut ctx, &mut budget).expect("automaton json");
        let serialized = match outcome {
            DocumentMaskOutcome::Masked => scratch.serialize_buf.as_str(),
            DocumentMaskOutcome::Unmodified => raw,
            DocumentMaskOutcome::Dropped | DocumentMaskOutcome::ParseError => {
                panic!("unexpected json outcome")
            }
        };
        let doc: Value = serde_json::from_str(serialized).expect("parse masked json");
        (
            doc,
            MAX_PATH_TRAVERSAL_STEPS - budget.remaining,
            json_plan.epoch_count(),
        )
    }

    fn eval_xml_sequential_ref(
        raw: &str,
        rules: &[PathMaskRule],
        entity_key: Option<&str>,
        keys: &BTreeMap<String, SecretBytes>,
    ) -> (Option<String>, usize) {
        let compiled: Vec<(XPath, CompiledLeafRule)> = rules
            .iter()
            .map(|pr| {
                let path = XPath::parse(&pr.path).expect("parse xpath");
                let leaf = CompiledLeafRule::compile(
                    "payload_xml",
                    pr.rule.as_ref(),
                    &EntityType::Patient,
                    keys,
                )
                .expect("compile leaf");
                (path, leaf)
            })
            .collect();
        let mut doc = parse_xml_document(raw).expect("parse xml");
        let mut scratch = SemiStructuredScratch::default();
        let mut ctx = RowTransformCtx {
            column: "payload_xml",
            entity_key_column: None,
            key_row: 0,
            entity_key,
            date_ref: DateShiftRef::from_reference_date_days(DEFAULT_REFERENCE_DATE_DAYS),
            entity_links: None,
            date_offsets: None,
            linked_fake_seeds: None,
            scratch: &mut scratch,
            date_shift_stats: None,
            fake_seed_stats: None,
        };
        let mut budget =
            TraversalBudget::new(MAX_PATH_TRAVERSAL_STEPS, SemiStructuredFormat::Xml, 0);
        for (xpath, rule) in &compiled {
            if apply_xpath_to_root(&mut doc.root, xpath.steps(), rule, &mut ctx, &mut budget)
                .expect("sequential xml")
            {
                return (None, MAX_PATH_TRAVERSAL_STEPS - budget.remaining);
            }
        }
        serialize_xml_document_into(&doc, &mut scratch.serialize_buf, raw.len());
        (
            Some(scratch.serialize_buf.clone()),
            MAX_PATH_TRAVERSAL_STEPS - budget.remaining,
        )
    }

    fn eval_xml_automaton_with_steps(
        raw: &str,
        rules: &[PathMaskRule],
        entity_key: Option<&str>,
        keys: &BTreeMap<String, SecretBytes>,
    ) -> (Option<String>, usize, usize) {
        let plan = CompiledSemiStructuredPlan::compile(
            "payload_xml",
            SemiStructuredFormat::Xml,
            rules,
            &EntityType::Patient,
            keys,
        )
        .expect("compile xml plan");
        let CompiledPathRules::Xml(xml_plan) = &plan.rules else {
            panic!("expected xml plan");
        };
        let mut scratch = SemiStructuredScratch::default();
        let mut ctx = RowTransformCtx {
            column: "payload_xml",
            entity_key_column: None,
            key_row: 0,
            entity_key,
            date_ref: DateShiftRef::from_reference_date_days(DEFAULT_REFERENCE_DATE_DAYS),
            entity_links: None,
            date_offsets: None,
            linked_fake_seeds: None,
            scratch: &mut scratch,
            date_shift_stats: None,
            fake_seed_stats: None,
        };
        let mut budget =
            TraversalBudget::new(MAX_PATH_TRAVERSAL_STEPS, SemiStructuredFormat::Xml, 0);
        let outcome =
            mask_xml_document(raw, xml_plan, &mut ctx, &mut budget).expect("automaton xml");
        let out = match outcome {
            DocumentMaskOutcome::Masked => Some(scratch.serialize_buf.clone()),
            DocumentMaskOutcome::Unmodified => Some(raw.to_owned()),
            DocumentMaskOutcome::Dropped => None,
            DocumentMaskOutcome::ParseError => panic!("unexpected parse error"),
        };
        (
            out,
            MAX_PATH_TRAVERSAL_STEPS - budget.remaining,
            xml_plan.epoch_count(),
        )
    }

    fn pmr(path: &str, rule: ColumnRule) -> PathMaskRule {
        PathMaskRule {
            path: path.to_owned(),
            rule: Box::new(rule),
        }
    }

    #[test]
    fn json_automaton_matches_sequential_across_hazards_and_cascades() {
        let keys = test_keys();
        let redact = || ColumnRule::Redact {
            mask_char: '*',
            keep_last: 4,
        };
        let tok = || ColumnRule::Tokenize {
            key_ref: "k-tok".to_owned(),
            format_preserving: false,
        };
        let shift = || ColumnRule::DateShift {
            key_ref: "k-shift".to_owned(),
            max_days: 30,
            entity_type: None,
            generalize_over_89: false,
            consistent_with: None,
        };

        let cases: Vec<(&str, &str, Vec<PathMaskRule>)> = vec![
            (
                "overlapping_cascading_redact_then_tokenize",
                r#"{"patient":{"ssn":"900-12-3456","mrn":"12345678"},"extra":{"ssn":"900-99-8888"}}"#,
                vec![
                    pmr("$.patient.ssn", redact()),
                    pmr("$..ssn", tok()),
                    pmr("$.patient.*", redact()),
                ],
            ),
            (
                "array_index_drop_shifts_subsequent_index",
                r#"{"items":["zero","one","two","three"],"nested":[{"id":"a"},{"id":"b"},{"id":"c"}]}"#,
                vec![
                    pmr("$.items[0]", ColumnRule::Drop),
                    pmr("$.items[1]", tok()),
                    pmr("$.nested[0]", ColumnRule::Drop),
                    pmr("$.nested[0].id", redact()),
                ],
            ),
            (
                "container_drop_before_and_after_nested_rules",
                r#"{"a":{"b":"secret","c":"keep"},"x":{"y":"val","z":"other"}}"#,
                vec![
                    pmr("$.a", ColumnRule::Drop),
                    pmr("$.a.b", tok()),
                    pmr("$.x.y", redact()),
                    pmr("$.x", ColumnRule::Drop),
                ],
            ),
            (
                "container_null_then_recursive_wildcard_drop",
                r#"{"a":{"b":"secret"},"c":{"d":"val","e":[1,2,{"f":"leaf"}]}}"#,
                vec![
                    pmr("$.a", ColumnRule::Null),
                    pmr("$.a..*", ColumnRule::Drop),
                    pmr("$.c..*", ColumnRule::Drop),
                ],
            ),
            (
                "non_idempotent_recursive_multiplicity",
                r#"{"a":{"a":{"a":"2020-06-15"}}}"#,
                vec![pmr("$..a..a", shift()), pmr("$..a", tok())],
            ),
            (
                "wildcard_and_recursive_drop_on_nested_same_key",
                r#"{"a":{"a":"inner","b":"sib"},"k":"v"}"#,
                vec![pmr("$..a", ColumnRule::Drop), pmr("$.*", redact())],
            ),
        ];

        for (label, raw, rules) in cases {
            let (expected, _) = eval_json_sequential_ref(raw, &rules, Some("PAT-1"), &keys);
            let (actual, _, _) = eval_json_automaton_with_steps(raw, &rules, Some("PAT-1"), &keys);
            assert_eq!(actual, expected, "JSON mismatch for case `{label}`");
        }
    }

    #[test]
    fn xml_automaton_matches_sequential_across_hazards_and_cascades() {
        let keys = test_keys();
        let redact = || ColumnRule::Redact {
            mask_char: '*',
            keep_last: 4,
        };
        let tok = || ColumnRule::Tokenize {
            key_ref: "k-tok".to_owned(),
            format_preserving: false,
        };
        let shift = || ColumnRule::DateShift {
            key_ref: "k-shift".to_owned(),
            max_days: 30,
            entity_type: None,
            generalize_over_89: false,
            consistent_with: None,
        };

        let cases: Vec<(&str, &str, Vec<PathMaskRule>)> = vec![
            (
                "overlapping_cascading_element_and_attr",
                r#"<doc><patient mrn="12345678" ssn="900-12-3456"><ssn>900-12-3456</ssn></patient></doc>"#,
                vec![
                    pmr("//patient/@ssn", redact()),
                    pmr("//patient/@*", tok()),
                    pmr("//ssn", redact()),
                    pmr("/doc/patient/ssn/text()", tok()),
                ],
            ),
            (
                "positional_predicate_after_sibling_drop",
                "<doc><item>first</item><item>second</item><item>third</item></doc>",
                vec![
                    pmr("/doc/item[1]", ColumnRule::Drop),
                    pmr("/doc/item[1]", redact()),
                    pmr("/doc/*[2]", tok()),
                ],
            ),
            (
                "attr_equals_after_attr_mutation_and_drop",
                r#"<doc><entry kind="secret" code="A1">alpha</entry><entry kind="public" code="B2">beta</entry></doc>"#,
                vec![
                    pmr("//entry/@kind", redact()),
                    pmr("//entry[@kind='secret']", tok()),
                    pmr("//entry[@kind='public']", redact()),
                ],
            ),
            (
                "descendant_attr_and_text_with_drop",
                r#"<doc id="1"><a id="2">hello<b>world</b></a></doc>"#,
                vec![
                    pmr("/doc//@id", tok()),
                    pmr("/doc//text()", redact()),
                    pmr("//b/text()", ColumnRule::Drop),
                ],
            ),
            (
                "non_idempotent_recursive_multiplicity",
                "<a><a><a>2020-06-15</a></a></a>",
                vec![pmr("//a//a", shift()), pmr("//a", tok())],
            ),
            (
                "root_drop_short_circuits",
                "<doc><patient><ssn>900-12-3456</ssn></patient></doc>",
                vec![
                    pmr("//ssn", redact()),
                    pmr("/doc", ColumnRule::Drop),
                    pmr("//patient", tok()),
                ],
            ),
            (
                "child_rule_before_parent_drop",
                "<doc><patient><ssn>900-12-3456</ssn></patient><keep>ok</keep></doc>",
                vec![
                    pmr("/doc/patient/ssn", tok()),
                    pmr("/doc/patient", ColumnRule::Drop),
                    pmr("/doc/keep", redact()),
                ],
            ),
        ];

        for (label, raw, rules) in cases {
            let (expected, _) = eval_xml_sequential_ref(raw, &rules, Some("PAT-1"), &keys);
            let (actual, _, _) = eval_xml_automaton_with_steps(raw, &rules, Some("PAT-1"), &keys);
            assert_eq!(actual, expected, "XML mismatch for case `{label}`");
        }
    }

    #[test]
    fn epoch_partitioning_fuses_independent_rules_and_splits_hazards() {
        let keys = test_keys();
        let redact = || ColumnRule::Redact {
            mask_char: '*',
            keep_last: 4,
        };

        // 32 independent recursive/direct/wildcard JSON rules fuse into 1 epoch.
        let json_32: Vec<PathMaskRule> = (0..32)
            .map(|i| pmr(&format!("$..field_{i}"), redact()))
            .collect();
        let (_, _, json_epochs) =
            eval_json_automaton_with_steps(r#"{"a":1}"#, &json_32, None, &keys);
        assert_eq!(json_epochs, 1);

        // Array Drop before Index splits into 2 epochs.
        let json_hazard = vec![pmr("$.a[0]", ColumnRule::Drop), pmr("$.a[1]", redact())];
        let (_, _, hazard_epochs) =
            eval_json_automaton_with_steps(r#"{"a":["x","y","z"]}"#, &json_hazard, None, &keys);
        assert_eq!(hazard_epochs, 2);

        // 32 independent XML rules fuse into 1 epoch.
        let xml_32: Vec<PathMaskRule> = (0..32)
            .map(|i| pmr(&format!("//field_{i}"), redact()))
            .collect();
        let (_, _, xml_epochs) = eval_xml_automaton_with_steps("<doc/>", &xml_32, None, &keys);
        assert_eq!(xml_epochs, 1);

        // Element Drop before Position splits into 2 epochs.
        let xml_pos_hazard = vec![
            pmr("/doc/item[1]", ColumnRule::Drop),
            pmr("/doc/item[1]", redact()),
        ];
        let (_, _, xml_pos_epochs) = eval_xml_automaton_with_steps(
            "<doc><item>a</item><item>b</item></doc>",
            &xml_pos_hazard,
            None,
            &keys,
        );
        assert_eq!(xml_pos_epochs, 2);

        // Attr mutation before AttrEquals splits into 2 epochs.
        let xml_attr_hazard = vec![
            pmr("//item/@kind", redact()),
            pmr("//item[@kind='x']", redact()),
        ];
        let (_, _, xml_attr_epochs) = eval_xml_automaton_with_steps(
            r#"<doc><item kind="x">v</item></doc>"#,
            &xml_attr_hazard,
            None,
            &keys,
        );
        assert_eq!(xml_attr_epochs, 2);
    }

    #[test]
    fn thirty_two_recursive_rules_stay_well_below_traversal_budget_while_pathological_aborts() {
        let keys = test_keys();
        let redact = || ColumnRule::Redact {
            mask_char: '*',
            keep_last: 4,
        };

        // Build a ~250-node nested JSON document and 32 recursive rules.
        let items: Vec<String> = (0..40)
            .map(|i| {
                format!(
                    r#"{{"ssn":"900-12-{i:04}","mrn":"M{i:06}","note":"ok","k1":"a","k2":"b"}}"#
                )
            })
            .collect();
        let nested_json = format!(r#"{{"records":[{}]}}"#, items.join(","));
        let json_rules: Vec<PathMaskRule> = (0..32)
            .map(|i| {
                let path = match i {
                    0 => "$..ssn".to_owned(),
                    1 => "$..mrn".to_owned(),
                    _ => format!("$..missing_field_{i}"),
                };
                pmr(&path, redact())
            })
            .collect();
        let (seq_json, seq_json_steps) =
            eval_json_sequential_ref(&nested_json, &json_rules, None, &keys);
        let (auto_json, auto_json_steps, json_epochs) =
            eval_json_automaton_with_steps(&nested_json, &json_rules, None, &keys);
        assert_eq!(auto_json, seq_json);
        assert_eq!(json_epochs, 1);
        assert!(
            auto_json_steps < 2_000,
            "expected 32-rule JSON automaton steps ({auto_json_steps}) well below MAX_PATH_TRAVERSAL_STEPS"
        );
        assert!(
            auto_json_steps * 8 < seq_json_steps,
            "expected automaton ({auto_json_steps}) << sequential ({seq_json_steps})"
        );

        // Same for a ~250-node nested XML document with 32 recursive rules.
        let mut nested_xml = String::from("<root>");
        for i in 0..40 {
            let _ = write!(
                nested_xml,
                "<rec><ssn>900-12-{i:04}</ssn><mrn>M{i:06}</mrn><note>ok</note></rec>"
            );
        }
        nested_xml.push_str("</root>");
        let xml_rules: Vec<PathMaskRule> = (0..32)
            .map(|i| {
                let path = match i {
                    0 => "//ssn".to_owned(),
                    1 => "//mrn".to_owned(),
                    _ => format!("//missing_elem_{i}"),
                };
                pmr(&path, redact())
            })
            .collect();
        let (seq_xml, seq_xml_steps) =
            eval_xml_sequential_ref(&nested_xml, &xml_rules, None, &keys);
        let (auto_xml, auto_xml_steps, xml_epochs) =
            eval_xml_automaton_with_steps(&nested_xml, &xml_rules, None, &keys);
        assert_eq!(auto_xml, seq_xml);
        assert_eq!(xml_epochs, 1);
        assert!(
            auto_xml_steps < 2_000,
            "expected 32-rule XML automaton steps ({auto_xml_steps}) well below MAX_PATH_TRAVERSAL_STEPS"
        );
        assert!(
            auto_xml_steps * 8 < seq_xml_steps,
            "expected XML automaton ({auto_xml_steps}) << sequential ({seq_xml_steps})"
        );
    }

    #[test]
    fn oversized_flat_json_and_xml_still_exceed_traversal_budget() {
        let keys = test_keys();
        let redact = || ColumnRule::Redact {
            mask_char: '*',
            keep_last: 4,
        };

        // Oversized flat JSON document (> MAX_PATH_TRAVERSAL_STEPS) still aborts with TraversalBudgetExceeded.
        let huge_elems = (0..105_000).map(|_| "1").collect::<Vec<_>>().join(",");
        let huge_json = format!(r#"{{"arr":[{huge_elems}]}}"#);
        let err = mask_semi_structured_array(
            "payload_json",
            &StringArray::from(vec![Some(huge_json.as_str())]),
            SemiStructuredFormat::Json,
            &[pmr("$..ssn", redact())],
            ParseErrorFallback::FailRun,
            &EntityType::Patient,
            None,
            &keys,
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect_err("oversized JSON must exceed traversal budget");
        assert!(matches!(
            err,
            DeidError::TraversalBudgetExceeded {
                format: "json",
                max_steps: MAX_PATH_TRAVERSAL_STEPS,
                ..
            }
        ));

        // Oversized flat XML document (> MAX_PATH_TRAVERSAL_STEPS) still aborts with TraversalBudgetExceeded.
        let huge_xml = format!("<root>{}</root>", "<a/>".repeat(55_000));
        let err_xml = mask_semi_structured_array(
            "payload_xml",
            &StringArray::from(vec![Some(huge_xml.as_str())]),
            SemiStructuredFormat::Xml,
            &[pmr("//ssn", redact())],
            ParseErrorFallback::FailRun,
            &EntityType::Patient,
            None,
            &keys,
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect_err("oversized XML must exceed traversal budget");
        assert!(matches!(
            err_xml,
            DeidError::TraversalBudgetExceeded {
                format: "xml",
                max_steps: MAX_PATH_TRAVERSAL_STEPS,
                ..
            }
        ));
    }

    #[test]
    fn automaton_reuses_scratch_buffers_across_rows_without_reallocation() {
        let keys = test_keys();
        let rules = vec![
            pmr(
                "$..ssn",
                ColumnRule::Redact {
                    mask_char: '*',
                    keep_last: 4,
                },
            ),
            pmr(
                "$.patient.mrn",
                ColumnRule::Tokenize {
                    key_ref: "k-tok".to_owned(),
                    format_preserving: false,
                },
            ),
        ];
        let plan = CompiledSemiStructuredPlan::compile(
            "payload_json",
            SemiStructuredFormat::Json,
            &rules,
            &EntityType::Patient,
            &keys,
        )
        .expect("compile plan");
        let CompiledPathRules::Json(json_plan) = &plan.rules else {
            panic!("expected json plan");
        };

        let mut scratch = SemiStructuredScratch::default();
        let row =
            r#"{"patient":{"mrn":"12345678","ssn":"900-12-3456","nested":{"ssn":"900-99-0000"}}}"#;
        // Warm up on row 0.
        assert!(matches!(
            test_mask_json_row(row, 0, 4, json_plan, &mut scratch),
            DocumentMaskOutcome::Masked
        ));
        let active_ptr = scratch.path_automaton.active_states.as_ptr();
        let active_cap = scratch.path_automaton.active_states.capacity();

        for idx in 1..4 {
            assert!(matches!(
                test_mask_json_row(row, idx, 4, json_plan, &mut scratch),
                DocumentMaskOutcome::Masked
            ));
            assert_eq!(scratch.path_automaton.active_states.as_ptr(), active_ptr);
            assert_eq!(scratch.path_automaton.active_states.capacity(), active_cap);
        }
    }

    #[test]
    fn unkeyed_custom_categorical_leaves_reuse_single_scratch_csprng_seed() {
        let keys = test_keys();
        let leaf_rule = ColumnRule::CustomCategorical {
            values: vec![
                unbak_policy::CustomCategoryValue {
                    value: "TierA".to_owned(),
                    weight: Some(3),
                },
                unbak_policy::CustomCategoryValue {
                    value: "TierB".to_owned(),
                    weight: Some(7),
                },
            ],
            consistent: false,
            key_ref: None,
            consistent_with: None,
        };
        let rules = vec![
            pmr("$.a", leaf_rule.clone()),
            pmr("$.b", leaf_rule.clone()),
            pmr("$.c", leaf_rule),
        ];
        let plan = CompiledSemiStructuredPlan::compile(
            "payload_json",
            SemiStructuredFormat::Json,
            &rules,
            &EntityType::Patient,
            &keys,
        )
        .expect("compile plan");
        let CompiledPathRules::Json(json_plan) = &plan.rules else {
            panic!("expected json plan");
        };

        let mut scratch = SemiStructuredScratch::default();
        assert_eq!(scratch.categorical_rng.seed_count(), 0);
        let row = r#"{"a":"x","b":"y","c":"z"}"#;
        for idx in 0..32 {
            assert!(matches!(
                test_mask_json_row(row, idx, 32, json_plan, &mut scratch),
                DocumentMaskOutcome::Masked
            ));
        }
        assert_eq!(
            scratch.categorical_rng.seed_count(),
            1,
            "96 unkeyed custom_categorical leaf matches across 32 rows must seed OS RNG once"
        );

        // Single-weight custom_categorical leaf (total_weight == 1) skips OS RNG seeding.
        let single_rule = vec![pmr(
            "$.a",
            ColumnRule::CustomCategorical {
                values: vec![unbak_policy::CustomCategoryValue {
                    value: "Only".to_owned(),
                    weight: Some(1),
                }],
                consistent: false,
                key_ref: None,
                consistent_with: None,
            },
        )];
        let single_plan = CompiledSemiStructuredPlan::compile(
            "payload_json",
            SemiStructuredFormat::Json,
            &single_rule,
            &EntityType::Patient,
            &keys,
        )
        .expect("compile single plan");
        let CompiledPathRules::Json(single_json_plan) = &single_plan.rules else {
            panic!("expected json plan");
        };
        let mut single_scratch = SemiStructuredScratch::default();
        assert!(matches!(
            test_mask_json_row(row, 0, 1, single_json_plan, &mut single_scratch),
            DocumentMaskOutcome::Masked
        ));
        assert_eq!(single_scratch.categorical_rng.seed_count(), 0);
    }

    fn proptest_leaf_rule(kind: u8) -> ColumnRule {
        match kind % 5 {
            0 => ColumnRule::Redact {
                mask_char: '*',
                keep_last: 2,
            },
            1 => ColumnRule::Tokenize {
                key_ref: "k-tok".to_owned(),
                format_preserving: false,
            },
            2 => ColumnRule::Null,
            3 => ColumnRule::Drop,
            _ => ColumnRule::Keep,
        }
    }

    proptest::proptest! {
        #![proptest_config(proptest::prelude::ProptestConfig::with_cases(64))]

        #[test]
        fn prop_json_automaton_matches_sequential(
            rule_specs in proptest::collection::vec((0_usize..12, 0_u8..5), 1..=8),
        ) {
            let paths = [
                "$.a.b",
                "$.a",
                "$.a.*",
                "$..b",
                "$..*",
                "$.arr[0]",
                "$.arr[1]",
                "$.arr[*]",
                "$.arr[*].b",
                "$.arr[0].b",
                "$..a..b",
                "$.other",
            ];
            let raw = r#"{"a":{"b":"val1","c":"val2","a":{"b":"val3"}},"arr":[{"b":"x0","k":1},{"b":"x1","k":2},{"b":"x2","k":3}],"other":"keep"}"#;
            let keys = test_keys();
            let rules: Vec<PathMaskRule> = rule_specs
                .into_iter()
                .map(|(p_idx, r_kind)| pmr(paths[p_idx], proptest_leaf_rule(r_kind)))
                .collect();
            let (expected, _) = eval_json_sequential_ref(raw, &rules, Some("PAT-1"), &keys);
            let (actual, _, _) = eval_json_automaton_with_steps(raw, &rules, Some("PAT-1"), &keys);
            proptest::prop_assert_eq!(actual, expected);
        }

        #[test]
        fn prop_xml_automaton_matches_sequential(
            rule_specs in proptest::collection::vec((0_usize..12, 0_u8..5), 1..=8),
        ) {
            let paths = [
                "/doc",
                "/doc/item[1]",
                "/doc/item[2]",
                "/doc/*[2]",
                "//item[@kind='secret']",
                "//item/@kind",
                "//item/@*",
                "/doc//@id",
                "//sub",
                "//item/text()",
                "/doc//text()",
                "//a//a",
            ];
            let raw = r#"<doc id="0"><item id="1" kind="secret">one<sub>s1</sub></item><item id="2" kind="public">two<sub>s2</sub></item><a id="3"><a id="4">deep</a></a></doc>"#;
            let keys = test_keys();
            let rules: Vec<PathMaskRule> = rule_specs
                .into_iter()
                .map(|(p_idx, r_kind)| pmr(paths[p_idx], proptest_leaf_rule(r_kind)))
                .collect();
            let (expected, _) = eval_xml_sequential_ref(raw, &rules, Some("PAT-1"), &keys);
            let (actual, _, _) = eval_xml_automaton_with_steps(raw, &rules, Some("PAT-1"), &keys);
            proptest::prop_assert_eq!(actual, expected);
        }
    }

    fn test_mask_xml_row(
        raw: &str,
        idx: usize,
        _batch_rows: usize,
        compiled_rules: &CompiledXmlPlan,
        scratch: &mut SemiStructuredScratch,
    ) -> DocumentMaskOutcome {
        let mut ctx = RowTransformCtx {
            column: "payload_xml",
            entity_key_column: None,
            key_row: idx,
            entity_key: Some("P-100"),
            date_ref: DateShiftRef::from_reference_date_days(DEFAULT_REFERENCE_DATE_DAYS),
            entity_links: None,
            date_offsets: None,
            linked_fake_seeds: None,
            scratch,
            date_shift_stats: None,
            fake_seed_stats: None,
        };
        let mut budget =
            TraversalBudget::new(MAX_PATH_TRAVERSAL_STEPS, SemiStructuredFormat::Xml, idx);
        mask_xml_document(raw, compiled_rules, &mut ctx, &mut budget).expect("mask xml row")
    }

    #[test]
    #[expect(clippy::too_many_lines)]
    fn unmodified_json_skips_serialization_and_preserves_exact_formatting() {
        let keys = test_keys();
        // Deliberately non-canonical whitespace and reverse key ordering.
        let raw = "{\n  \"z_last\" : 42 ,\n  \"a_first\" : \"hello\",\n  \"empty_null\" : null,\n  \"nested\" : { \"inner\" : \"stay\" },\n  \"not_a_number\" : \"abc\"\n}";

        let noop_rule_sets: Vec<(&str, Vec<PathMaskRule>)> = vec![
            (
                "missing path",
                vec![pmr(
                    "$.does_not_exist",
                    ColumnRule::Redact {
                        mask_char: '*',
                        keep_last: 2,
                    },
                )],
            ),
            ("keep rule", vec![pmr("$.a_first", ColumnRule::Keep)]),
            (
                "constant preserve_nulls",
                vec![pmr(
                    "$.empty_null",
                    ColumnRule::Constant {
                        value: "X".to_owned(),
                        preserve_nulls: true,
                    },
                )],
            ),
            (
                "noise preserve_nulls",
                vec![pmr(
                    "$.empty_null",
                    ColumnRule::Noise {
                        mode: unbak_policy::NoiseMode::Additive,
                        scale: unbak_policy::FiniteF64::new(1.0).expect("finite"),
                        min: None,
                        max: None,
                        consistent: true,
                        key_ref: Some("k-tok".to_owned()),
                        preserve_nulls: true,
                        consistent_with: None,
                    },
                )],
            ),
            (
                "noise on non-numeric string",
                vec![pmr(
                    "$.not_a_number",
                    ColumnRule::Noise {
                        mode: unbak_policy::NoiseMode::Additive,
                        scale: unbak_policy::FiniteF64::new(1.0).expect("finite"),
                        min: None,
                        max: None,
                        consistent: true,
                        key_ref: Some("k-tok".to_owned()),
                        preserve_nulls: false,
                        consistent_with: None,
                    },
                )],
            ),
            (
                "redact on container",
                vec![pmr(
                    "$.nested",
                    ColumnRule::Redact {
                        mask_char: '*',
                        keep_last: 0,
                    },
                )],
            ),
            (
                "redact on null",
                vec![pmr(
                    "$.empty_null",
                    ColumnRule::Redact {
                        mask_char: '*',
                        keep_last: 0,
                    },
                )],
            ),
        ];

        for (label, rules) in noop_rule_sets {
            let plan = CompiledSemiStructuredPlan::compile(
                "payload_json",
                SemiStructuredFormat::Json,
                &rules,
                &EntityType::Patient,
                &keys,
            )
            .expect("compile json plan");
            let CompiledPathRules::Json(json_plan) = &plan.rules else {
                panic!("expected json plan");
            };

            let mut scratch = SemiStructuredScratch::default();
            scratch.serialize_buf.push_str("SENTINEL_UNTOUCHED");
            let outcome = test_mask_json_row(raw, 0, 1, json_plan, &mut scratch);
            assert!(
                matches!(outcome, DocumentMaskOutcome::Unmodified),
                "expected Unmodified for JSON case '{label}'"
            );
            assert_eq!(
                scratch.serialize_buf, "SENTINEL_UNTOUCHED",
                "serialize_buf must not be overwritten for JSON case '{label}'"
            );

            // End-to-end array call must emit the original raw bytes verbatim.
            let arr = StringArray::from(vec![Some(raw)]);
            let out = mask_semi_structured_array(
                "payload_json",
                &arr,
                SemiStructuredFormat::Json,
                &rules,
                ParseErrorFallback::FailRun,
                &EntityType::Patient,
                None,
                &keys,
                DEFAULT_REFERENCE_DATE_DAYS,
                None,
            )
            .expect("mask json array");
            let out_str = out
                .as_any()
                .downcast_ref::<StringArray>()
                .expect("utf8 output");
            assert_eq!(
                out_str.value(0),
                raw,
                "expected verbatim input for JSON case '{label}'"
            );
        }
    }

    #[test]
    fn unmodified_xml_skips_serialization_and_preserves_exact_formatting() {
        let keys = test_keys();
        // Deliberately non-canonical whitespace, single-quoted attributes, and self-closing tag.
        let raw = "<?xml version='1.0'?>\n<doc   id='42'  >\n  <keep>value</keep>\n  <empty />\n  <no_attrs><nested>ok</nested></no_attrs>\n</doc>";

        let noop_rule_sets: Vec<(&str, Vec<PathMaskRule>)> = vec![
            (
                "missing path",
                vec![pmr(
                    "/doc/missing",
                    ColumnRule::Redact {
                        mask_char: '*',
                        keep_last: 2,
                    },
                )],
            ),
            ("keep rule", vec![pmr("/doc/keep", ColumnRule::Keep)]),
            (
                "absent attribute redact",
                vec![pmr(
                    "/doc/@missing",
                    ColumnRule::Redact {
                        mask_char: '*',
                        keep_last: 0,
                    },
                )],
            ),
            (
                "absent attribute drop",
                vec![pmr("/doc/@missing", ColumnRule::Drop)],
            ),
            (
                "absent any attribute drop",
                vec![pmr("/doc/no_attrs/@*", ColumnRule::Drop)],
            ),
            (
                "absent text child redact",
                vec![pmr(
                    "/doc/empty",
                    ColumnRule::Redact {
                        mask_char: '*',
                        keep_last: 0,
                    },
                )],
            ),
            (
                "absent text child null",
                vec![pmr("/doc/empty", ColumnRule::Null)],
            ),
            (
                "absent text() drop",
                vec![pmr("/doc/empty/text()", ColumnRule::Drop)],
            ),
        ];

        for (label, rules) in noop_rule_sets {
            let plan = CompiledSemiStructuredPlan::compile(
                "payload_xml",
                SemiStructuredFormat::Xml,
                &rules,
                &EntityType::Patient,
                &keys,
            )
            .expect("compile xml plan");
            let CompiledPathRules::Xml(xml_plan) = &plan.rules else {
                panic!("expected xml plan");
            };

            let mut scratch = SemiStructuredScratch::default();
            scratch.serialize_buf.push_str("SENTINEL_UNTOUCHED");
            let outcome = test_mask_xml_row(raw, 0, 1, xml_plan, &mut scratch);
            assert!(
                matches!(outcome, DocumentMaskOutcome::Unmodified),
                "expected Unmodified for XML case '{label}'"
            );
            assert_eq!(
                scratch.serialize_buf, "SENTINEL_UNTOUCHED",
                "serialize_buf must not be overwritten for XML case '{label}'"
            );

            // End-to-end array call must emit the original raw bytes verbatim.
            let arr = StringArray::from(vec![Some(raw)]);
            let out = mask_semi_structured_array(
                "payload_xml",
                &arr,
                SemiStructuredFormat::Xml,
                &rules,
                ParseErrorFallback::FailRun,
                &EntityType::Patient,
                None,
                &keys,
                DEFAULT_REFERENCE_DATE_DAYS,
                None,
            )
            .expect("mask xml array");
            let out_str = out
                .as_any()
                .downcast_ref::<StringArray>()
                .expect("utf8 output");
            assert_eq!(
                out_str.value(0),
                raw,
                "expected verbatim input for XML case '{label}'"
            );
        }
    }

    #[test]
    #[expect(clippy::too_many_lines)]
    fn every_mutating_json_action_marks_document_modified_and_serializes() {
        let keys = test_keys();
        let raw = r#"{"s":"secret-1234","n":47,"null_field":null}"#;

        let cases: Vec<(&str, PathMaskRule)> = vec![
            ("drop", pmr("$.s", ColumnRule::Drop)),
            ("null", pmr("$.s", ColumnRule::Null)),
            (
                "constant",
                pmr(
                    "$.s",
                    ColumnRule::Constant {
                        value: "CONST".to_owned(),
                        preserve_nulls: true,
                    },
                ),
            ),
            (
                "constant_on_null",
                pmr(
                    "$.null_field",
                    ColumnRule::Constant {
                        value: "FILLED".to_owned(),
                        preserve_nulls: false,
                    },
                ),
            ),
            (
                "redact",
                pmr(
                    "$.s",
                    ColumnRule::Redact {
                        mask_char: '*',
                        keep_last: 2,
                    },
                ),
            ),
            (
                "tokenize",
                pmr(
                    "$.s",
                    ColumnRule::Tokenize {
                        key_ref: "k-tok".to_owned(),
                        format_preserving: false,
                    },
                ),
            ),
            (
                "noise_num",
                pmr(
                    "$.n",
                    ColumnRule::Noise {
                        mode: unbak_policy::NoiseMode::Additive,
                        scale: unbak_policy::FiniteF64::new(2.0).expect("finite"),
                        min: None,
                        max: None,
                        consistent: true,
                        key_ref: Some("k-tok".to_owned()),
                        preserve_nulls: true,
                        consistent_with: None,
                    },
                ),
            ),
            (
                "noise_null",
                pmr(
                    "$.null_field",
                    ColumnRule::Noise {
                        mode: unbak_policy::NoiseMode::Additive,
                        scale: unbak_policy::FiniteF64::new(2.0).expect("finite"),
                        min: None,
                        max: None,
                        consistent: true,
                        key_ref: Some("k-tok".to_owned()),
                        preserve_nulls: false,
                        consistent_with: None,
                    },
                ),
            ),
            (
                "generalize",
                pmr(
                    "$.n",
                    ColumnRule::Generalize {
                        mode: GeneralizeMode::Bucket(10),
                    },
                ),
            ),
            (
                "character_scramble",
                pmr(
                    "$.s",
                    ColumnRule::CharacterScramble {
                        preserve_case: true,
                        consistent: true,
                        key_ref: Some("k-tok".to_owned()),
                        consistent_with: None,
                    },
                ),
            ),
        ];

        for (label, rule) in cases {
            let plan = CompiledSemiStructuredPlan::compile(
                "payload_json",
                SemiStructuredFormat::Json,
                &[rule],
                &EntityType::Patient,
                &keys,
            )
            .expect("compile json plan");
            let CompiledPathRules::Json(json_plan) = &plan.rules else {
                panic!("expected json plan");
            };
            let mut scratch = SemiStructuredScratch::default();
            let outcome = test_mask_json_row(raw, 0, 1, json_plan, &mut scratch);
            assert!(
                matches!(outcome, DocumentMaskOutcome::Masked),
                "expected Masked for JSON action '{label}'"
            );
            assert!(
                !scratch.serialize_buf.is_empty(),
                "expected serialized JSON output for action '{label}'"
            );
            let parsed: Value = serde_json::from_str(&scratch.serialize_buf)
                .expect("serialized JSON must be valid");
            assert!(parsed.is_object());
        }
    }

    #[test]
    #[expect(clippy::too_many_lines)]
    fn every_mutating_xml_action_marks_document_modified_or_dropped_and_serializes() {
        let keys = test_keys();
        let raw = r#"<doc attr="secret-1234"><s code="A1">secret-1234</s><n>47</n></doc>"#;

        let masked_cases: Vec<(&str, PathMaskRule)> = vec![
            ("drop_child", pmr("/doc/s", ColumnRule::Drop)),
            ("null_elem", pmr("/doc/s", ColumnRule::Null)),
            (
                "constant",
                pmr(
                    "/doc/s",
                    ColumnRule::Constant {
                        value: "CONST".to_owned(),
                        preserve_nulls: true,
                    },
                ),
            ),
            (
                "redact",
                pmr(
                    "/doc/s",
                    ColumnRule::Redact {
                        mask_char: '*',
                        keep_last: 2,
                    },
                ),
            ),
            (
                "tokenize",
                pmr(
                    "/doc/s",
                    ColumnRule::Tokenize {
                        key_ref: "k-tok".to_owned(),
                        format_preserving: false,
                    },
                ),
            ),
            (
                "noise",
                pmr(
                    "/doc/n",
                    ColumnRule::Noise {
                        mode: unbak_policy::NoiseMode::Additive,
                        scale: unbak_policy::FiniteF64::new(2.0).expect("finite"),
                        min: None,
                        max: None,
                        consistent: true,
                        key_ref: Some("k-tok".to_owned()),
                        preserve_nulls: true,
                        consistent_with: None,
                    },
                ),
            ),
            (
                "generalize",
                pmr(
                    "/doc/n",
                    ColumnRule::Generalize {
                        mode: GeneralizeMode::Bucket(10),
                    },
                ),
            ),
            (
                "character_scramble",
                pmr(
                    "/doc/s",
                    ColumnRule::CharacterScramble {
                        preserve_case: true,
                        consistent: true,
                        key_ref: Some("k-tok".to_owned()),
                        consistent_with: None,
                    },
                ),
            ),
            (
                "attr_redact",
                pmr(
                    "/doc/@attr",
                    ColumnRule::Redact {
                        mask_char: '*',
                        keep_last: 2,
                    },
                ),
            ),
            ("attr_drop", pmr("/doc/@attr", ColumnRule::Drop)),
            ("any_attr_drop", pmr("/doc/s/@*", ColumnRule::Drop)),
            (
                "text_redact",
                pmr(
                    "/doc/s/text()",
                    ColumnRule::Redact {
                        mask_char: '*',
                        keep_last: 2,
                    },
                ),
            ),
            ("text_drop", pmr("/doc/s/text()", ColumnRule::Drop)),
        ];

        for (label, rule) in masked_cases {
            let plan = CompiledSemiStructuredPlan::compile(
                "payload_xml",
                SemiStructuredFormat::Xml,
                &[rule],
                &EntityType::Patient,
                &keys,
            )
            .expect("compile xml plan");
            let CompiledPathRules::Xml(xml_plan) = &plan.rules else {
                panic!("expected xml plan");
            };
            let mut scratch = SemiStructuredScratch::default();
            let outcome = test_mask_xml_row(raw, 0, 1, xml_plan, &mut scratch);
            assert!(
                matches!(outcome, DocumentMaskOutcome::Masked),
                "expected Masked for XML action '{label}'"
            );
            assert!(
                !scratch.serialize_buf.is_empty(),
                "expected serialized XML output for action '{label}'"
            );
            assert!(
                parse_xml_document(&scratch.serialize_buf).is_ok(),
                "serialized XML must be valid for action '{label}'"
            );
        }

        // Root drop returns DocumentMaskOutcome::Dropped without serializing.
        let drop_root_plan = CompiledSemiStructuredPlan::compile(
            "payload_xml",
            SemiStructuredFormat::Xml,
            &[pmr("/doc", ColumnRule::Drop)],
            &EntityType::Patient,
            &keys,
        )
        .expect("compile xml root drop plan");
        let CompiledPathRules::Xml(xml_plan) = &drop_root_plan.rules else {
            panic!("expected xml plan");
        };
        let mut scratch = SemiStructuredScratch::default();
        scratch.serialize_buf.push_str("SENTINEL_DROP");
        let outcome = test_mask_xml_row(raw, 0, 1, xml_plan, &mut scratch);
        assert!(matches!(outcome, DocumentMaskOutcome::Dropped));
        assert_eq!(scratch.serialize_buf, "SENTINEL_DROP");
    }

    #[test]
    fn sparse_batch_preserves_unmodified_formatting_and_parse_error_fallbacks() {
        let keys = test_keys();
        let json_rules = vec![pmr(
            "$.secret",
            ColumnRule::Redact {
                mask_char: '*',
                keep_last: 2,
            },
        )];
        let unmodified_json = "{ \"b\" : 2 , \"a\" : 1 }";
        let modified_json = "{ \"secret\" : \"abcd\", \"a\" : 1 }";
        let malformed_json = "{broken";
        let arr = StringArray::from(vec![
            Some(unmodified_json),
            Some(modified_json),
            None,
            Some(malformed_json),
        ]);

        let out_null = mask_semi_structured_array(
            "payload_json",
            &arr,
            SemiStructuredFormat::Json,
            &json_rules,
            ParseErrorFallback::Null,
            &EntityType::Patient,
            None,
            &keys,
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect("sparse json null fallback");
        let out_null = out_null
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("utf8");
        assert_eq!(out_null.value(0), unmodified_json);
        assert_eq!(out_null.value(1), r#"{"a":1,"secret":"**cd"}"#);
        assert!(out_null.is_null(2));
        assert!(out_null.is_null(3));

        let err = mask_semi_structured_array(
            "payload_json",
            &arr,
            SemiStructuredFormat::Json,
            &json_rules,
            ParseErrorFallback::FailRun,
            &EntityType::Patient,
            None,
            &keys,
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        );
        assert!(matches!(
            err,
            Err(DeidError::ParseError {
                row_index: 3,
                format: "json",
                ..
            })
        ));
    }

    struct ReparsedCsvField {
        value: Cow<'static, str>,
        was_quoted: bool,
    }

    fn reparse_csv(raw: &str) -> Vec<ReparsedCsvField> {
        let mut budget =
            TraversalBudget::new(MAX_PATH_TRAVERSAL_STEPS, SemiStructuredFormat::Csv, 0);
        let mut scratch = CsvScratch::default();
        let mut tracker = CsvByteTracker::new(None);
        assert!(
            parse_csv_cell(
                raw,
                ',',
                Some('"'),
                "billing_csv",
                &mut budget,
                &mut tracker,
                &mut scratch,
            )
            .expect("budget"),
            "valid csv"
        );
        scratch
            .fields
            .iter()
            .map(|&slot| ReparsedCsvField {
                value: Cow::Owned(scratch.field_str(raw, slot).to_owned()),
                was_quoted: slot.was_quoted,
            })
            .collect()
    }

    #[test]
    fn csv_mask_rfc4180_quoting_escaping_and_preserve_quotes() {
        let cell =
            r#"INV-1042,"Elena Rostova","84920194","Note with ""quotes"", comma",2026-03-19,"#;
        let arr = StringArray::from(vec![Some(cell), Some(cell), None]);
        let entity_keys = vec![
            Some(Sensitive::new("P-100".to_owned())),
            Some(Sensitive::new("P-100".to_owned())),
            None,
        ];
        let rules = vec![
            unbak_policy::CsvIndexMaskRule {
                index: 1,
                rule: Box::new(ColumnRule::Fake {
                    key_ref: "k-fake".to_owned(),
                    kind: FakeKind::FullName,
                    link_group: None,
                    consistent_with: None,
                }),
            },
            unbak_policy::CsvIndexMaskRule {
                index: 2,
                rule: Box::new(ColumnRule::Tokenize {
                    key_ref: "k-tok".to_owned(),
                    format_preserving: true,
                }),
            },
        ];

        // preserve_quotes = true keeps original quotes on masked fields.
        let out_preserve = mask_csv_array(
            "billing_csv",
            &arr,
            ',',
            Some('"'),
            true,
            &rules,
            None,
            ParseErrorFallback::Null,
            &EntityType::Patient,
            Some(&entity_keys),
            &test_keys(),
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect("csv mask preserve_quotes=true");
        let out_p = out_preserve
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("utf8");
        assert!(out_p.is_null(2));
        assert_eq!(out_p.value(0), out_p.value(1));
        assert!(out_p.value(0).starts_with("INV-1042,\""));
        assert!(!out_p.value(0).contains("Elena Rostova"));
        assert!(!out_p.value(0).contains("84920194"));
        assert!(out_p.value(0).contains(r#""Note with ""quotes"", comma""#));
        // Trailing empty field preserved.
        assert!(out_p.value(0).ends_with(",2026-03-19,"));

        // Re-parsing the masked output must yield the exact same 6 fields.
        let reparsed = reparse_csv(out_p.value(0));
        assert_eq!(reparsed.len(), 6);
        assert_eq!(reparsed[0].value.as_ref(), "INV-1042");
        assert!(reparsed[1].was_quoted);
        assert!(reparsed[2].was_quoted);
        assert_eq!(reparsed[2].value.len(), 8);
        assert_eq!(reparsed[3].value.as_ref(), r#"Note with "quotes", comma"#);
        assert_eq!(reparsed[4].value.as_ref(), "2026-03-19");
        assert_eq!(reparsed[5].value.as_ref(), "");

        // preserve_quotes = false omits unnecessary quotes on fields without special chars.
        let out_minimal = mask_csv_array(
            "billing_csv",
            &arr,
            ',',
            Some('"'),
            false,
            &rules,
            None,
            ParseErrorFallback::Null,
            &EntityType::Patient,
            Some(&entity_keys),
            &test_keys(),
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect("csv mask preserve_quotes=false");
        let out_m = out_minimal
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("utf8");
        let reparsed_m = reparse_csv(out_m.value(0));
        assert_eq!(reparsed_m.len(), 6);
        // Field 2 (8-digit FPE token) has no comma/quote so it is unquoted when preserve_quotes=false.
        assert!(!reparsed_m[2].was_quoted);
        // Field 3 still has comma and quotes, so RFC 4180 forces quoting.
        assert!(reparsed_m[3].was_quoted);
    }

    #[test]
    fn csv_mask_custom_delimiters_default_rule_and_drop_null() {
        let cell = "A100|Elena Rostova|84920194|secret-tail";
        let arr = StringArray::from(vec![Some(cell)]);
        let rules = vec![
            unbak_policy::CsvIndexMaskRule {
                index: 1,
                rule: Box::new(ColumnRule::Drop),
            },
            unbak_policy::CsvIndexMaskRule {
                index: 2,
                rule: Box::new(ColumnRule::Null),
            },
        ];
        let default_rule = ColumnRule::Redact {
            mask_char: '*',
            keep_last: 2,
        };
        let out = mask_csv_array(
            "pipe_csv",
            &arr,
            '|',
            None,
            false,
            &rules,
            Some(&default_rule),
            ParseErrorFallback::Null,
            &EntityType::Patient,
            None,
            &test_keys(),
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect("pipe csv mask");
        let out_str = out.as_any().downcast_ref::<StringArray>().expect("utf8");
        // index 0 redacted with keep_last=2 -> "**00"
        // index 1 dropped -> omitted
        // index 2 nulled -> ""
        // index 3 redacted with keep_last=2 -> "******-**il"
        assert_eq!(out_str.value(0), "**00||******-**il");
    }

    #[test]
    fn csv_mask_parse_errors_and_field_count_budget() {
        let unterminated = "a,\"unterminated";
        let bare_quote = "a,bad\"quote,c";
        let too_many_fields = ",".repeat(MAX_CSV_FIELDS_PER_CELL + 2);
        let arr = StringArray::from(vec![
            Some(unterminated),
            Some(bare_quote),
            Some(too_many_fields.as_str()),
        ]);
        let rules = vec![unbak_policy::CsvIndexMaskRule {
            index: 0,
            rule: Box::new(ColumnRule::Null),
        }];

        let out_null = mask_csv_array(
            "bad_csv",
            &arr,
            ',',
            Some('"'),
            true,
            &rules,
            None,
            ParseErrorFallback::Null,
            &EntityType::Patient,
            None,
            &test_keys(),
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect("null fallback");
        assert!(out_null.is_null(0));
        assert!(out_null.is_null(1));
        assert!(out_null.is_null(2));

        let err = mask_csv_array(
            "bad_csv",
            &arr,
            ',',
            Some('"'),
            true,
            &rules,
            None,
            ParseErrorFallback::FailRun,
            &EntityType::Patient,
            None,
            &test_keys(),
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect_err("fail_run must error");
        let msg = err.to_string();
        assert!(msg.contains("bad_csv"));
        assert!(!msg.contains("unterminated"));
    }

    #[test]
    fn html_mask_void_elements_boolean_unquoted_attrs_and_case_insensitive() {
        let html = concat!(
            "<!DOCTYPE html>",
            "<DIV class=card>",
            "<IMG src=avatar.png alt=\"Elena Rostova\">",
            "<BR>",
            "<SPAN data-mrn=84920194>Elena Rostova</SPAN>",
            "<INPUT type=text disabled value=\"123-45-6789\">",
            "<script>if (a < b && c > d) { log(\"ok\"); }</script>",
            "</DIV>"
        );
        let arr = StringArray::from(vec![Some(html)]);
        let entity_keys = vec![Some(Sensitive::new("P-100".to_owned()))];
        let rules = vec![
            PathMaskRule {
                path: "//span/@data-mrn".to_owned(),
                rule: Box::new(ColumnRule::Tokenize {
                    key_ref: "k-tok".to_owned(),
                    format_preserving: true,
                }),
            },
            PathMaskRule {
                path: "//span".to_owned(),
                rule: Box::new(ColumnRule::Fake {
                    key_ref: "k-fake".to_owned(),
                    kind: FakeKind::FullName,
                    link_group: None,
                    consistent_with: None,
                }),
            },
            PathMaskRule {
                path: "//img/@alt".to_owned(),
                rule: Box::new(ColumnRule::Null),
            },
            PathMaskRule {
                path: "//input/@value".to_owned(),
                rule: Box::new(ColumnRule::Redact {
                    mask_char: '*',
                    keep_last: 4,
                }),
            },
        ];

        let out = mask_semi_structured_array(
            "portal_html",
            &arr,
            SemiStructuredFormat::Html,
            &rules,
            ParseErrorFallback::FailRun,
            &EntityType::Patient,
            Some(&entity_keys),
            &test_keys(),
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect("html mask succeeds");
        let rendered = out
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("utf8")
            .value(0);
        assert!(rendered.starts_with("<!DOCTYPE html>"));
        assert!(rendered.contains("<BR>"));
        assert!(rendered.contains("disabled"));
        assert!(rendered.contains("value=\"***-**-6789\""));
        assert!(rendered.contains("<script>if (a < b && c > d) { log(\"ok\"); }</script>"));
        assert!(!rendered.contains("Elena Rostova"));
        assert!(!rendered.contains("84920194"));
        assert!(!rendered.contains("123-45-6789"));
    }

    #[test]
    fn html_mask_multi_root_fragment_and_strict_xml_unchanged() {
        let fragment =
            "<p>Patient: <b>Elena Rostova</b><br>Status: Active</p><p>Ref: <b>84920194</b></p>";
        let arr = StringArray::from(vec![Some(fragment)]);
        let rules = vec![PathMaskRule {
            path: "//b".to_owned(),
            rule: Box::new(ColumnRule::Redact {
                mask_char: '*',
                keep_last: 0,
            }),
        }];

        let html_out = mask_semi_structured_array(
            "notes_html",
            &arr,
            SemiStructuredFormat::Html,
            &rules,
            ParseErrorFallback::FailRun,
            &EntityType::Patient,
            None,
            &test_keys(),
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect("html fragment succeeds");
        let rendered = html_out
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("utf8")
            .value(0);
        assert!(!rendered.contains("Elena Rostova"));
        assert!(!rendered.contains("84920194"));
        assert!(rendered.contains("<br>"));
        assert!(rendered.contains("Status: Active"));

        // Strict XML must still fail on unclosed <br> / multi-root fragment.
        let xml_err = mask_semi_structured_array(
            "notes_xml",
            &arr,
            SemiStructuredFormat::Xml,
            &rules,
            ParseErrorFallback::FailRun,
            &EntityType::Patient,
            None,
            &test_keys(),
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        );
        assert!(xml_err.is_err());
    }

    #[test]
    fn html_mask_script_and_style_raw_text_all_actions() {
        let html = concat!(
            "<div>",
            "<script>const p = \"Elena Rostova\";</script>",
            "<style>.patient-card::after { content: \"84920194\"; }</style>",
            "<p>ok</p>",
            "</div>"
        );
        let arr = StringArray::from(vec![Some(html)]);
        let keys = test_keys();
        let actions: Vec<(&str, ColumnRule)> = vec![
            ("null", ColumnRule::Null),
            (
                "redact",
                ColumnRule::Redact {
                    mask_char: '*',
                    keep_last: 0,
                },
            ),
            (
                "fake",
                ColumnRule::Fake {
                    key_ref: "k-fake".to_owned(),
                    kind: FakeKind::FullName,
                    link_group: None,
                    consistent_with: None,
                },
            ),
            (
                "tokenize",
                ColumnRule::Tokenize {
                    key_ref: "k-tok".to_owned(),
                    format_preserving: false,
                },
            ),
            (
                "constant",
                ColumnRule::Constant {
                    value: "REMOVED".to_owned(),
                    preserve_nulls: true,
                },
            ),
            ("drop", ColumnRule::Drop),
        ];

        for (label, rule) in actions {
            let rules = vec![
                PathMaskRule {
                    path: "//script".to_owned(),
                    rule: Box::new(rule.clone()),
                },
                PathMaskRule {
                    path: "//style".to_owned(),
                    rule: Box::new(rule),
                },
            ];
            let out = mask_semi_structured_array(
                "page_html",
                &arr,
                SemiStructuredFormat::Html,
                &rules,
                ParseErrorFallback::FailRun,
                &EntityType::Patient,
                None,
                &keys,
                DEFAULT_REFERENCE_DATE_DAYS,
                None,
            )
            .expect("html raw text mask");
            let rendered = out
                .as_any()
                .downcast_ref::<StringArray>()
                .expect("utf8")
                .value(0);
            assert!(
                !rendered.contains("Elena Rostova"),
                "action {label} leaked script raw text"
            );
            assert!(
                !rendered.contains("84920194"),
                "action {label} leaked style raw text"
            );
            assert!(
                rendered.contains("<p>ok</p>"),
                "action {label} broke sibling"
            );
            match label {
                "null" => {
                    assert!(rendered.contains("<script></script>"));
                    assert!(rendered.contains("<style></style>"));
                }
                "constant" => {
                    assert!(rendered.contains("<script>REMOVED</script>"));
                    assert!(rendered.contains("<style>REMOVED</style>"));
                }
                "drop" => {
                    assert!(!rendered.contains("<script>"));
                    assert!(!rendered.contains("<style>"));
                }
                _ => {}
            }
        }
    }

    #[test]
    fn html_mask_rcdata_title_and_textarea() {
        let html = concat!(
            "<head><title>Chart for &lt;Elena&gt; &amp; Co</title></head>",
            "<body><textarea><b>Note: Elena Rostova</b> &amp; MRN 84920194</textarea></body>"
        );
        let arr = StringArray::from(vec![Some(html)]);
        let rules = vec![
            PathMaskRule {
                path: "//title".to_owned(),
                rule: Box::new(ColumnRule::Constant {
                    value: "Chart".to_owned(),
                    preserve_nulls: true,
                }),
            },
            PathMaskRule {
                path: "//textarea".to_owned(),
                rule: Box::new(ColumnRule::Redact {
                    mask_char: '*',
                    keep_last: 0,
                }),
            },
        ];
        let out = mask_semi_structured_array(
            "rcdata_html",
            &arr,
            SemiStructuredFormat::Html,
            &rules,
            ParseErrorFallback::FailRun,
            &EntityType::Patient,
            None,
            &test_keys(),
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect("html rcdata mask");
        let rendered = out
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("utf8")
            .value(0);
        assert!(rendered.contains("<title>Chart</title>"));
        assert!(!rendered.contains("Elena"));
        assert!(!rendered.contains("84920194"));
        // Inner `<b>` inside `<textarea>` must be treated as RCDATA text, not a child element.
        assert!(!rendered.contains("<b>"));
    }

    #[test]
    fn html_mask_enforces_traversal_and_byte_budgets() {
        // 1. Flat HTML document exceeding MAX_PATH_TRAVERSAL_STEPS aborts during parse.
        let mut flat_html = String::from("<div>");
        for _ in 0..=MAX_PATH_TRAVERSAL_STEPS {
            flat_html.push_str("<br>");
        }
        flat_html.push_str("</div>");
        let flat_arr = StringArray::from(vec![Some(flat_html.as_str())]);
        let html_rules = vec![PathMaskRule {
            path: "//span".to_owned(),
            rule: Box::new(ColumnRule::Null),
        }];
        let err = mask_semi_structured_array(
            "dos_html",
            &flat_arr,
            SemiStructuredFormat::Html,
            &html_rules,
            ParseErrorFallback::Keep,
            &EntityType::Patient,
            None,
            &test_keys(),
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect_err("flat html DoS must abort with TraversalBudgetExceeded");
        assert!(matches!(
            err,
            DeidError::TraversalBudgetExceeded {
                format: "html",
                row_index: 0,
                ..
            }
        ));

        // 2. ByteBudget enforcement on html_mask (tight fails, generous charges & releases).
        let sample_html =
            StringArray::from(vec![Some("<div><span>Elena &amp; Rostova</span></div>")]);
        let tight = ByteBudget::new(16).expect("tight budget");
        let keys = test_keys();
        let tight_err = run_standalone_composite_string_with_budget(
            "budget_html",
            &sample_html,
            None,
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
            Some(&tight),
            || {
                CompiledSemiStructuredPlan::compile(
                    "budget_html",
                    SemiStructuredFormat::Html,
                    &html_rules,
                    &EntityType::Patient,
                    &keys,
                )
            },
            |plan, exec_ctx| {
                mask_semi_structured_array_compiled(
                    "budget_html",
                    &sample_html,
                    plan,
                    ParseErrorFallback::Keep,
                    exec_ctx,
                )
            },
        )
        .expect_err("tight budget must fail html_mask");
        assert!(matches!(
            tight_err,
            DeidError::Core(unbak_core::Error::BudgetExceeded { .. })
        ));

        let generous = ByteBudget::new(1024 * 1024).expect("generous budget");
        run_standalone_composite_string_with_budget(
            "budget_html",
            &sample_html,
            None,
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
            Some(&generous),
            || {
                CompiledSemiStructuredPlan::compile(
                    "budget_html",
                    SemiStructuredFormat::Html,
                    &html_rules,
                    &EntityType::Patient,
                    &keys,
                )
            },
            |plan, exec_ctx| {
                mask_semi_structured_array_compiled(
                    "budget_html",
                    &sample_html,
                    plan,
                    ParseErrorFallback::Null,
                    exec_ctx,
                )
            },
        )
        .expect("generous budget succeeds html_mask");
        let html_stats = generous.stats();
        assert!(html_stats.peak_in_use > 0);
        assert_eq!(html_stats.in_use, 0);
    }

    #[test]
    fn csv_mask_enforces_byte_budget() {
        let sample_csv = StringArray::from(vec![Some("a,b,c,d")]);
        let csv_rules = vec![CsvIndexMaskRule {
            index: 1,
            rule: Box::new(ColumnRule::Null),
        }];
        let keys = test_keys();
        let tight = ByteBudget::new(16).expect("tight budget");
        let csv_tight_err = run_standalone_composite_string_with_budget(
            "budget_csv",
            &sample_csv,
            None,
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
            Some(&tight),
            || {
                CompiledSemiStructuredPlan::compile_csv(
                    "budget_csv",
                    ',',
                    Some('"'),
                    true,
                    &csv_rules,
                    None,
                    &EntityType::Patient,
                    &keys,
                )
            },
            |plan, exec_ctx| {
                mask_semi_structured_array_compiled(
                    "budget_csv",
                    &sample_csv,
                    plan,
                    ParseErrorFallback::Keep,
                    exec_ctx,
                )
            },
        )
        .expect_err("tight budget must fail csv_mask");
        assert!(matches!(
            csv_tight_err,
            DeidError::Core(unbak_core::Error::BudgetExceeded { .. })
        ));

        let csv_generous = ByteBudget::new(1024 * 1024).expect("generous csv budget");
        run_standalone_composite_string_with_budget(
            "budget_csv",
            &sample_csv,
            None,
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
            Some(&csv_generous),
            || {
                CompiledSemiStructuredPlan::compile_csv(
                    "budget_csv",
                    ',',
                    Some('"'),
                    true,
                    &csv_rules,
                    None,
                    &EntityType::Patient,
                    &keys,
                )
            },
            |plan, exec_ctx| {
                mask_semi_structured_array_compiled(
                    "budget_csv",
                    &sample_csv,
                    plan,
                    ParseErrorFallback::Null,
                    exec_ctx,
                )
            },
        )
        .expect("generous budget succeeds csv_mask");
        let csv_stats = csv_generous.stats();
        assert!(csv_stats.peak_in_use > 0);
        assert_eq!(csv_stats.in_use, 0);
    }

    #[test]
    fn csv_mask_duplicate_index_rules_order_drop_and_default_suppression() {
        // Interleaved index declarations (2, 0, 1, 0, 1) verify grouping preserves declaration
        // order per index, Drop stops further rules on the same index, Keep suppresses
        // default_rule, and fields beyond the max index still fall back to default_rule.
        let cell = "12345678,drop_me,keep_me,fallback_tail,extra_tail";
        let arr = StringArray::from(vec![Some(cell)]);
        let rules = vec![
            CsvIndexMaskRule {
                index: 2,
                rule: Box::new(ColumnRule::Keep),
            },
            CsvIndexMaskRule {
                index: 0,
                rule: Box::new(ColumnRule::Redact {
                    mask_char: '*',
                    keep_last: 4,
                }),
            },
            CsvIndexMaskRule {
                index: 1,
                rule: Box::new(ColumnRule::Drop),
            },
            CsvIndexMaskRule {
                index: 0,
                rule: Box::new(ColumnRule::FindAndReplace {
                    find: "5678".to_owned(),
                    replace: "XXXX".to_owned(),
                    use_regex: false,
                }),
            },
            CsvIndexMaskRule {
                index: 1,
                rule: Box::new(ColumnRule::Null),
            },
        ];
        let default_rule = ColumnRule::Redact {
            mask_char: '#',
            keep_last: 2,
        };

        let out = mask_csv_array(
            "dup_csv",
            &arr,
            ',',
            Some('"'),
            true,
            &rules,
            Some(&default_rule),
            ParseErrorFallback::FailRun,
            &EntityType::Patient,
            None,
            &test_keys(),
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect("duplicate index rules succeed");
        let rendered = out
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("utf8")
            .value(0);
        // field 0: "12345678" -> "****5678" -> "****XXXX"
        // field 1: dropped (subsequent Null rule must not undo Drop)
        // field 2: kept (default_rule must not run because index rule matched)
        // field 3: default_rule -> "######_###il" (keep_last=2 alnum, punctuation preserved)
        // field 4: default_rule -> "#####_##il"
        assert_eq!(rendered, "****XXXX,keep_me,########_##il,#####_##il");
    }

    #[test]
    fn csv_mask_multibyte_utf8_delimiters_and_utf8_content() {
        // Multi-byte UTF-8 delimiter '§' and multi-byte UTF-8 quote '«'.
        let cell = "alpha§«Elena ««R««§note«§123456§";
        let arr = StringArray::from(vec![Some(cell), Some("bad«quote§ok")]);
        let rules = vec![
            CsvIndexMaskRule {
                index: 1,
                rule: Box::new(ColumnRule::Redact {
                    mask_char: '*',
                    keep_last: 0,
                }),
            },
            CsvIndexMaskRule {
                index: 2,
                rule: Box::new(ColumnRule::Redact {
                    mask_char: '*',
                    keep_last: 2,
                }),
            },
        ];
        let out = mask_csv_array(
            "utf8_delim_csv",
            &arr,
            '§',
            Some('«'),
            true,
            &rules,
            None,
            ParseErrorFallback::Null,
            &EntityType::Patient,
            None,
            &test_keys(),
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect("utf8 delimiter csv mask");
        let out_arr = out.as_any().downcast_ref::<StringArray>().expect("utf8");
        assert!(out_arr.is_null(1), "bare multi-byte quote must fail parse");
        // Reparse row 0 using multi-byte delimiter/quote.
        let mut budget =
            TraversalBudget::new(MAX_PATH_TRAVERSAL_STEPS, SemiStructuredFormat::Csv, 0);
        let mut scratch = CsvScratch::default();
        let mut tracker = CsvByteTracker::new(None);
        assert!(
            parse_csv_cell(
                out_arr.value(0),
                '§',
                Some('«'),
                "utf8_delim_csv",
                &mut budget,
                &mut tracker,
                &mut scratch,
            )
            .expect("budget"),
            "valid utf8 csv"
        );
        assert_eq!(scratch.fields.len(), 4);
        assert_eq!(
            scratch.field_str(out_arr.value(0), scratch.fields[0]),
            "alpha"
        );
        assert!(scratch.fields[1].was_quoted);
        assert!(
            !scratch
                .field_str(out_arr.value(0), scratch.fields[1])
                .contains("Elena")
        );
        assert_eq!(
            scratch.field_str(out_arr.value(0), scratch.fields[2]),
            "****56"
        );
        assert_eq!(scratch.field_str(out_arr.value(0), scratch.fields[3]), "");

        // ASCII delimiter/quote fast path with multi-byte UTF-8 payloads and escaped quotes.
        let ascii_utf8_cell = "日本語,\"café, naïve\",\"🚀\"\"emoji\"\"\",keep";
        let ascii_arr = StringArray::from(vec![Some(ascii_utf8_cell)]);
        let ascii_rules = vec![CsvIndexMaskRule {
            index: 1,
            rule: Box::new(ColumnRule::Null),
        }];
        let ascii_out = mask_csv_array(
            "ascii_utf8_csv",
            &ascii_arr,
            ',',
            Some('"'),
            true,
            &ascii_rules,
            None,
            ParseErrorFallback::FailRun,
            &EntityType::Patient,
            None,
            &test_keys(),
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect("ascii fast path with utf8 content");
        let ascii_rendered = ascii_out
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("utf8")
            .value(0);
        assert_eq!(ascii_rendered, "日本語,,\"🚀\"\"emoji\"\"\",keep");
    }

    #[test]
    fn csv_mask_max_fields_per_cell_exact_boundary() {
        let exact_fields = vec!["v"; MAX_CSV_FIELDS_PER_CELL].join(",");
        let over_fields = vec!["v"; MAX_CSV_FIELDS_PER_CELL + 1].join(",");
        let arr = StringArray::from(vec![
            Some(exact_fields.as_str()),
            Some(over_fields.as_str()),
        ]);
        let rules = vec![CsvIndexMaskRule {
            index: MAX_CSV_FIELDS_PER_CELL - 1,
            rule: Box::new(ColumnRule::Redact {
                mask_char: '*',
                keep_last: 0,
            }),
        }];

        let out = mask_csv_array(
            "max_fields_csv",
            &arr,
            ',',
            Some('"'),
            true,
            &rules,
            None,
            ParseErrorFallback::Null,
            &EntityType::Patient,
            None,
            &test_keys(),
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect("boundary batch succeeds with Null fallback");
        let out_arr = out.as_any().downcast_ref::<StringArray>().expect("utf8");
        assert!(!out_arr.is_null(0));
        assert!(out_arr.value(0).ends_with(",*"));
        assert!(
            out_arr.is_null(1),
            "MAX_CSV_FIELDS_PER_CELL + 1 must fail parse"
        );
    }

    #[test]
    fn csv_mask_coalesced_byte_budget_contended_and_multi_row_reuse() {
        let keys = test_keys();
        let rules = vec![CsvIndexMaskRule {
            index: 1,
            rule: Box::new(ColumnRule::Redact {
                mask_char: '*',
                keep_last: 2,
            }),
        }];

        // Contended budget: capacity (4096) exceeds row requirement, but an active permit holds
        // 4064 bytes leaving only 32 bytes free. flush() at row end must reject with BudgetExceeded.
        let contended = ByteBudget::new(4096).expect("contended budget");
        let held = contended
            .try_acquire(4064)
            .expect("acquire")
            .expect("permit available");
        let one_row = StringArray::from(vec![Some("a,secret12,c,d")]);
        let err = run_standalone_composite_string_with_budget(
            "contended_csv",
            &one_row,
            None,
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
            Some(&contended),
            || {
                CompiledSemiStructuredPlan::compile_csv(
                    "contended_csv",
                    ',',
                    Some('"'),
                    true,
                    &rules,
                    None,
                    &EntityType::Patient,
                    &keys,
                )
            },
            |plan, exec_ctx| {
                mask_semi_structured_array_compiled(
                    "contended_csv",
                    &one_row,
                    plan,
                    ParseErrorFallback::Keep,
                    exec_ctx,
                )
            },
        )
        .expect_err("contended budget must fail on flush");
        assert!(matches!(
            err,
            DeidError::Core(unbak_core::Error::BudgetExceeded { .. })
        ));
        drop(held);
        assert_eq!(contended.stats().in_use, 0);

        // Multi-row batch crossing the chunk flush threshold (256 fields/row > 4096 bytes)
        // verifies chunked permits, scratch reuse without cross-row leakage, and clean release.
        let wide_row_0 = (0..256)
            .map(|i| format!("r0f{i}"))
            .collect::<Vec<_>>()
            .join(",");
        let wide_row_1 = "short,\"escaped \"\"q\"\"\",tail";
        let wide_row_2 = "only_one_field";
        let multi = StringArray::from(vec![
            Some(wide_row_0.as_str()),
            Some(wide_row_1),
            Some(wide_row_2),
        ]);
        let generous = ByteBudget::new(64 * 1024).expect("generous budget");
        let out = run_standalone_composite_string_with_budget(
            "multi_csv",
            &multi,
            None,
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
            Some(&generous),
            || {
                CompiledSemiStructuredPlan::compile_csv(
                    "multi_csv",
                    ',',
                    Some('"'),
                    true,
                    &rules,
                    None,
                    &EntityType::Patient,
                    &keys,
                )
            },
            |plan, exec_ctx| {
                mask_semi_structured_array_compiled(
                    "multi_csv",
                    &multi,
                    plan,
                    ParseErrorFallback::FailRun,
                    exec_ctx,
                )
            },
        )
        .expect("multi-row budgeted csv succeeds");
        let out_arr = out.as_any().downcast_ref::<StringArray>().expect("utf8");
        assert!(out_arr.value(0).starts_with("r0f0,**f1,r0f2,"));
        assert_eq!(out_arr.value(1), "short,\"******* \"\"q\"\"\",tail");
        assert_eq!(out_arr.value(2), "only_one_field");
        let stats = generous.stats();
        assert!(stats.peak_in_use >= 256 * std::mem::size_of::<CsvFieldSlot>());
        assert_eq!(stats.in_use, 0);
    }

    #[test]
    fn csv_mask_owned_buf_budget_enforced_for_multi_rule_replacements() {
        let keys = test_keys();

        // Multiple Replace* rules targeting the same field accumulate in `owned_buf` and must
        // be bounded by `ByteBudget` (and `owned_field_tmp` is reused on `CsvScratch`).
        let multi_rules: Vec<CsvIndexMaskRule> = (0..20)
            .map(|_| CsvIndexMaskRule {
                index: 0,
                rule: Box::new(ColumnRule::Redact {
                    mask_char: '*',
                    keep_last: 4,
                }),
            })
            .collect();
        let wide_field = "x".repeat(256);
        let arr = StringArray::from(vec![Some(wide_field.as_str())]);
        let tight = ByteBudget::new(1024).expect("tight budget");
        let err = run_standalone_composite_string_with_budget(
            "multi_replace_csv",
            &arr,
            None,
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
            Some(&tight),
            || {
                CompiledSemiStructuredPlan::compile_csv(
                    "multi_replace_csv",
                    ',',
                    Some('"'),
                    true,
                    &multi_rules,
                    None,
                    &EntityType::Patient,
                    &keys,
                )
            },
            |plan, exec_ctx| {
                mask_semi_structured_array_compiled(
                    "multi_replace_csv",
                    &arr,
                    plan,
                    ParseErrorFallback::FailRun,
                    exec_ctx,
                )
            },
        )
        .expect_err("accumulated Replace* outputs must exceed tight ByteBudget");
        assert!(matches!(
            err,
            DeidError::Core(unbak_core::Error::BudgetExceeded { .. })
        ));
        assert_eq!(tight.stats().in_use, 0);

        let generous = ByteBudget::new(64 * 1024).expect("generous budget");
        let out = run_standalone_composite_string_with_budget(
            "multi_replace_csv",
            &arr,
            None,
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
            Some(&generous),
            || {
                CompiledSemiStructuredPlan::compile_csv(
                    "multi_replace_csv",
                    ',',
                    Some('"'),
                    true,
                    &multi_rules,
                    None,
                    &EntityType::Patient,
                    &keys,
                )
            },
            |plan, exec_ctx| {
                mask_semi_structured_array_compiled(
                    "multi_replace_csv",
                    &arr,
                    plan,
                    ParseErrorFallback::FailRun,
                    exec_ctx,
                )
            },
        )
        .expect("generous budget succeeds");
        let out_arr = out.as_any().downcast_ref::<StringArray>().expect("utf8");
        assert_eq!(out_arr.value(0).len(), 256);
        assert!(generous.stats().peak_in_use >= 20 * 256);
        assert_eq!(generous.stats().in_use, 0);
    }

    #[test]
    fn csv_mask_quoted_parse_error_and_flush_budget_accounting() {
        let keys = test_keys();

        // 1. Unterminated quoted field with escaped quotes must reserve BEFORE growing `owned_buf`
        //    and fail with `BudgetExceeded` (not `ParseError` after unbounded allocation).
        let mut malformed = String::from("\"");
        malformed.push_str(&"a".repeat(2048));
        malformed.push_str("\"\"");
        malformed.push_str(&"b".repeat(2048));
        // Deliberately missing closing quote.
        let mut scratch = CsvScratch::default();
        let mut traversal =
            TraversalBudget::new(MAX_PATH_TRAVERSAL_STEPS, SemiStructuredFormat::Csv, 0);
        let parse_tight = ByteBudget::new(512).expect("parse tight budget");
        let mut tracker = CsvByteTracker::new(Some(&parse_tight));
        let parse_err = parse_csv_cell(
            &malformed,
            ',',
            Some('"'),
            "malformed_csv",
            &mut traversal,
            &mut tracker,
            &mut scratch,
        )
        .expect_err("quoted field growth beyond budget must fail before allocating");
        assert!(matches!(
            parse_err,
            DeidError::Core(unbak_core::Error::BudgetExceeded { .. })
        ));
        assert!(
            scratch.owned_buf.capacity() <= 512,
            "owned_buf must not allocate past tight budget (cap={})",
            scratch.owned_buf.capacity()
        );
        drop(tracker);
        assert_eq!(parse_tight.stats().in_use, 0);

        // 3. Contended budget on a malformed quoted field that fits under capacity (4096) but
        //    exceeds available free bytes (128) must fail on flush even when parse returns error.
        let contended = ByteBudget::new(4096).expect("contended budget");
        let held = contended
            .try_acquire(3968)
            .expect("acquire")
            .expect("permit");
        let short_malformed = format!("\"{}\"\"unterminated", "z".repeat(256));
        let bad_arr = StringArray::from(vec![Some(short_malformed.as_str())]);
        let simple_rules = vec![CsvIndexMaskRule {
            index: 0,
            rule: Box::new(ColumnRule::Null),
        }];
        let contended_err = run_standalone_composite_string_with_budget(
            "contended_parse_err",
            &bad_arr,
            None,
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
            Some(&contended),
            || {
                CompiledSemiStructuredPlan::compile_csv(
                    "contended_parse_err",
                    ',',
                    Some('"'),
                    true,
                    &simple_rules,
                    None,
                    &EntityType::Patient,
                    &keys,
                )
            },
            |plan, exec_ctx| {
                mask_semi_structured_array_compiled(
                    "contended_parse_err",
                    &bad_arr,
                    plan,
                    ParseErrorFallback::Null,
                    exec_ctx,
                )
            },
        )
        .expect_err("contended budget must reject retained owned_buf capacity even on parse error");
        assert!(matches!(
            contended_err,
            DeidError::Core(unbak_core::Error::BudgetExceeded { .. })
        ));
        drop(held);
        assert_eq!(contended.stats().in_use, 0);
    }

    #[test]
    fn row_byte_tracker_flush_error_reports_cumulative_requested_bytes() {
        let flush_budget = ByteBudget::new(8192).expect("flush budget");
        let mut flush_tracker = RowByteTracker::new(Some(&flush_budget));
        flush_tracker
            .reserve(ROW_BYTE_TRACKER_FLUSH_THRESHOLD)
            .expect("first chunk flushes cleanly");
        let held_rest = flush_budget
            .try_acquire(4000)
            .expect("acquire")
            .expect("permit");
        flush_tracker
            .reserve(256)
            .expect("fits capacity, pending flush");
        let flush_err = flush_tracker
            .into_permit()
            .expect_err("second flush must fail on contended budget");
        assert!(matches!(
            flush_err,
            DeidError::Core(unbak_core::Error::BudgetExceeded {
                requested: 4352,
                capacity: 8192,
            })
        ));
        drop(held_rest);
        assert_eq!(flush_budget.stats().in_use, 0);
    }

    #[test]
    fn csv_scratch_clear_resets_lengths_and_preserves_capacity() {
        let mut scratch = CsvScratch::default();
        scratch.fields.push(CsvFieldSlot::owned(0, 16, true));
        scratch.owned_buf.push_str("synthetic-secret-value");
        scratch.owned_field_tmp.push_str("synthetic-tmp-value");
        let fields_cap = scratch.fields.capacity();
        let owned_cap = scratch.owned_buf.capacity();
        let tmp_cap = scratch.owned_field_tmp.capacity();
        assert!(fields_cap > 0 && owned_cap > 0 && tmp_cap > 0);

        scratch.clear();
        assert!(scratch.fields.is_empty());
        assert_eq!(scratch.owned_buf, "");
        assert_eq!(scratch.owned_field_tmp, "");
        assert_eq!(scratch.fields.capacity(), fields_cap);
        assert_eq!(scratch.owned_buf.capacity(), owned_cap);
        assert_eq!(scratch.owned_field_tmp.capacity(), tmp_cap);
    }

    proptest::proptest! {
        #[test]
        fn prop_csv_mask_roundtrips_arbitrary_rfc4180_cells(
            fields in proptest::collection::vec("[a-zA-Z0-9 ,\"'-]{0,16}", 1..8)
        ) {
            let mut raw = String::new();
            for (idx, field) in fields.iter().enumerate() {
                if idx > 0 {
                    raw.push(',');
                }
                if field.contains(',') || field.contains('"') {
                    raw.push('"');
                    for ch in field.chars() {
                        if ch == '"' {
                            raw.push('"');
                        }
                        raw.push(ch);
                    }
                    raw.push('"');
                } else {
                    raw.push_str(field);
                }
            }
            let arr = StringArray::from(vec![Some(raw.as_str())]);
            let rules = vec![unbak_policy::CsvIndexMaskRule {
                index: 0,
                rule: Box::new(ColumnRule::Redact {
                    mask_char: '*',
                    keep_last: 0,
                }),
            }];
            let out = mask_csv_array(
                "prop_csv",
                &arr,
                ',',
                Some('"'),
                true,
                &rules,
                None,
                ParseErrorFallback::FailRun,
                &EntityType::Patient,
                None,
                &test_keys(),
                DEFAULT_REFERENCE_DATE_DAYS,
                None,
            )
            .expect("valid rfc4180 cell always parses");
            let rendered = out
                .as_any()
                .downcast_ref::<StringArray>()
                .expect("utf8")
                .value(0);
            let mut budget = TraversalBudget::new(MAX_PATH_TRAVERSAL_STEPS, SemiStructuredFormat::Csv, 0);
            let mut scratch = CsvScratch::default();
            let mut tracker = CsvByteTracker::new(None);
            proptest::prop_assert!(
                parse_csv_cell(
                    rendered,
                    ',',
                    Some('"'),
                    "prop_csv",
                    &mut budget,
                    &mut tracker,
                    &mut scratch,
                )
                .expect("budget")
            );
            proptest::prop_assert_eq!(scratch.fields.len(), fields.len());
            for (idx, expected) in fields.iter().enumerate().skip(1) {
                let actual = scratch.field_str(rendered, scratch.fields[idx]);
                proptest::prop_assert_eq!(actual, expected.as_str());
            }
        }
    }
}
