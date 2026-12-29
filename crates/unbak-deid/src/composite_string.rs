//! Shared execution plumbing for composite string-masking rules (`regex_mask`, `json_mask`,
//! `xml_mask`).
//!
//! Centralizes borrowed per-batch execution context, standalone cache/length setup, Arrow
//! `Utf8`/`LargeUtf8` type dispatch, null pass-through, `key_row` lookup, and [`RowTransformCtx`]
//! assembly so composite string masks share one implementation without duplicating driver layers.

use std::collections::BTreeMap;
use std::sync::Arc;

use arrow_array::builder::GenericStringBuilder;
use arrow_array::{Array, ArrayRef, GenericStringArray, OffsetSizeTrait};
use arrow_schema::DataType;
use unbak_core::{ByteBudget, Sensitive};
use zeroize::{Zeroize, ZeroizeOnDrop};

use crate::character_scramble::ScrambleScratch;
use crate::csprng::CsprngStream;
#[cfg(test)]
use crate::date_shift::DateShiftLookupStats;
use crate::date_shift::{DateOffsetCache, DateOffsetCacheKey, DateShiftRef};
use crate::downcast;
use crate::entity::{EntityKeyColumn, EntityLinkMap};
use crate::error::{DeidError, Result};
#[cfg(test)]
use crate::fake::FakeSeedLookupStats;
use crate::fake::{LinkedFakeSeedCache, LinkedFakeSeedCacheKey};
use crate::noise::NoiseScratch;
use crate::path_automaton::PathAutomatonScratch;
use crate::tokenize::FpeScratch;

/// Lifetime-free metadata and value location for a single parsed CSV field.
#[derive(Clone, Copy, Zeroize)]
pub(crate) struct CsvFieldSlot {
    pub(crate) start: usize,
    pub(crate) end: usize,
    pub(crate) in_owned: bool,
    pub(crate) was_quoted: bool,
    pub(crate) dropped: bool,
}

impl CsvFieldSlot {
    pub(crate) const fn borrowed(start: usize, end: usize, was_quoted: bool) -> Self {
        Self {
            start,
            end,
            in_owned: false,
            was_quoted,
            dropped: false,
        }
    }

    pub(crate) const fn owned(start: usize, end: usize, was_quoted: bool) -> Self {
        Self {
            start,
            end,
            in_owned: true,
            was_quoted,
            dropped: false,
        }
    }
}

/// Safely zeroize and truncate a `String` without `unsafe`, preserving its heap allocation.
pub(crate) fn zeroize_truncate(buf: &mut String, new_len: usize) {
    if new_len >= buf.len() {
        return;
    }
    let mut bytes = std::mem::take(buf).into_bytes();
    if let Some(tail) = bytes.get_mut(new_len..) {
        tail.zeroize();
    }
    bytes.truncate(new_len);
    if let Ok(restored) = String::from_utf8(bytes) {
        *buf = restored;
    }
}

/// Lifetime-free per-batch scratch storage for CSV parsing and leaf replacements.
/// Reuses allocation capacity across rows and automatically zeroizes all field spans and
/// owned/unescaped strings on clear and drop.
#[derive(Default, Zeroize, ZeroizeOnDrop)]
pub(crate) struct CsvScratch {
    pub(crate) fields: Vec<CsvFieldSlot>,
    pub(crate) owned_buf: String,
    pub(crate) owned_field_tmp: String,
}

impl CsvScratch {
    pub(crate) fn clear(&mut self) {
        self.fields.clear();
        self.owned_buf.zeroize();
        self.owned_field_tmp.zeroize();
    }

    pub(crate) fn field_str<'a>(&'a self, raw: &'a str, slot: CsvFieldSlot) -> &'a str {
        if slot.in_owned {
            self.owned_buf.get(slot.start..slot.end).unwrap_or("")
        } else {
            raw.get(slot.start..slot.end).unwrap_or("")
        }
    }
}

/// Ephemeral per-batch scratch buffers reused across all rows and leaves of a composite string
/// column transformation. Automatically zeroized on drop.
#[derive(Default, Zeroize, ZeroizeOnDrop)]
pub(crate) struct SemiStructuredScratch {
    pub(crate) fpe: FpeScratch,
    pub(crate) scramble: ScrambleScratch,
    pub(crate) noise: NoiseScratch,
    pub(crate) categorical_rng: CsprngStream,
    pub(crate) out_buf: String,
    pub(crate) serialize_buf: String,
    pub(crate) path_automaton: PathAutomatonScratch,
    pub(crate) csv: CsvScratch,
}

/// Borrowed per-row transformation context passed to leaf scalar masking helpers inside composite
/// string rules (`regex_mask`, `json_mask`, `xml_mask`).
pub(crate) struct RowTransformCtx<'a, 'b> {
    pub(crate) column: &'b str,
    pub(crate) entity_key_column: Option<&'a str>,
    pub(crate) key_row: usize,
    pub(crate) entity_key: Option<&'b str>,
    pub(crate) date_ref: DateShiftRef,
    pub(crate) entity_links: Option<&'b EntityLinkMap>,
    pub(crate) date_offsets: Option<&'b mut BTreeMap<DateOffsetCacheKey<'a>, DateOffsetCache>>,
    pub(crate) linked_fake_seeds:
        Option<&'b mut BTreeMap<LinkedFakeSeedCacheKey<'a>, LinkedFakeSeedCache>>,
    pub(crate) scratch: &'b mut SemiStructuredScratch,
    #[cfg(test)]
    pub(crate) date_shift_stats: Option<&'b mut DateShiftLookupStats>,
    #[cfg(test)]
    pub(crate) fake_seed_stats: Option<&'b mut FakeSeedLookupStats>,
}

/// Borrowed per-batch execution context shared across composite string-masking drivers.
pub(crate) struct CompositeStringExecCtx<'a, 'b> {
    pub(crate) entity_key_column: Option<&'a str>,
    pub(crate) entity_keys: Option<&'b EntityKeyColumn<'b>>,
    pub(crate) row_indices: Option<&'b [usize]>,
    pub(crate) date_ref: DateShiftRef,
    pub(crate) entity_links: Option<&'b EntityLinkMap>,
    pub(crate) date_offsets: Option<&'b mut BTreeMap<DateOffsetCacheKey<'a>, DateOffsetCache>>,
    pub(crate) linked_fake_seeds:
        Option<&'b mut BTreeMap<LinkedFakeSeedCacheKey<'a>, LinkedFakeSeedCache>>,
    pub(crate) byte_budget: Option<&'b ByteBudget>,
    #[cfg(test)]
    pub(crate) date_shift_stats: Option<&'b mut DateShiftLookupStats>,
    #[cfg(test)]
    pub(crate) fake_seed_stats: Option<&'b mut FakeSeedLookupStats>,
}

/// Type-erased row output sink backed by an Arrow [`GenericStringBuilder`].
pub(crate) trait StringRowSink {
    fn append_null(&mut self);
    fn append_value(&mut self, value: &str);
}

impl<O: OffsetSizeTrait> StringRowSink for GenericStringBuilder<O> {
    fn append_null(&mut self) {
        Self::append_null(self);
    }

    fn append_value(&mut self, value: &str) {
        Self::append_value(self, value);
    }
}

/// Validate standalone `entity_keys` length, compile the rule plan, initialize local per-batch
/// caches, and execute a compiled composite string-masking driver.
pub(crate) fn run_standalone_composite_string<P, C, E>(
    column: &str,
    array: &dyn Array,
    entity_keys: Option<&[Option<Sensitive<String>>]>,
    date_ref: i32,
    entity_links: Option<&EntityLinkMap>,
    compile: C,
    execute: E,
) -> Result<ArrayRef>
where
    C: FnOnce() -> Result<P>,
    E: for<'a> FnOnce(&'a P, CompositeStringExecCtx<'a, '_>) -> Result<ArrayRef>,
{
    run_standalone_composite_string_with_budget(
        column,
        array,
        entity_keys,
        date_ref,
        entity_links,
        None,
        compile,
        execute,
    )
}

/// Same as [`run_standalone_composite_string`], additionally charging per-row parse allocations
/// against `byte_budget` when `Some`.
#[expect(clippy::too_many_arguments)]
pub(crate) fn run_standalone_composite_string_with_budget<P, C, E>(
    column: &str,
    array: &dyn Array,
    entity_keys: Option<&[Option<Sensitive<String>>]>,
    date_ref: i32,
    entity_links: Option<&EntityLinkMap>,
    byte_budget: Option<&ByteBudget>,
    compile: C,
    execute: E,
) -> Result<ArrayRef>
where
    C: FnOnce() -> Result<P>,
    E: for<'a> FnOnce(&'a P, CompositeStringExecCtx<'a, '_>) -> Result<ArrayRef>,
{
    let n = array.len();
    let key_col = entity_keys.map(EntityKeyColumn::from_slice);
    if let Some(ref ek) = key_col {
        ek.validate_len(column, n, None)?;
    }

    let compiled = compile()?;
    let date_shift_ref = DateShiftRef::from_reference_date_days(date_ref);
    let mut local_date_offsets = BTreeMap::new();
    let mut local_linked_fake_seeds = BTreeMap::new();
    let (ek_col_name, date_offsets_opt, linked_fake_seeds_opt) = if key_col.is_some() {
        (
            Some(""),
            Some(&mut local_date_offsets),
            Some(&mut local_linked_fake_seeds),
        )
    } else {
        (None, None, None)
    };
    let exec_ctx = CompositeStringExecCtx {
        entity_key_column: ek_col_name,
        entity_keys: key_col.as_ref(),
        row_indices: None,
        date_ref: date_shift_ref,
        entity_links,
        date_offsets: date_offsets_opt,
        linked_fake_seeds: linked_fake_seeds_opt,
        byte_budget,
        #[cfg(test)]
        date_shift_stats: None,
        #[cfg(test)]
        fake_seed_stats: None,
    };
    execute(&compiled, exec_ctx)
}

/// Validate `entity_keys`/`row_indices` lengths, dispatch Arrow `Utf8` and `LargeUtf8` arrays,
/// pass through nulls, assemble [`RowTransformCtx`], and invoke `mask_row` for each non-null cell.
pub(crate) fn run_composite_string_array<'a, F>(
    column: &str,
    array: &dyn Array,
    operation: &'static str,
    bytes_per_row_hint: usize,
    exec_ctx: CompositeStringExecCtx<'a, '_>,
    mask_row: F,
) -> Result<ArrayRef>
where
    F: FnMut(usize, &str, &mut RowTransformCtx<'a, '_>, &mut dyn StringRowSink) -> Result<()>,
{
    if let Some(ek) = exec_ctx.entity_keys {
        ek.validate_len(column, array.len(), exec_ctx.row_indices)?;
    }

    match array.data_type() {
        DataType::Utf8 => run_composite_string_array_typed::<i32, _>(
            column,
            array,
            operation,
            bytes_per_row_hint,
            exec_ctx,
            mask_row,
        ),
        DataType::LargeUtf8 => run_composite_string_array_typed::<i64, _>(
            column,
            array,
            operation,
            bytes_per_row_hint,
            exec_ctx,
            mask_row,
        ),
        other => Err(DeidError::UnsupportedType {
            column: column.to_owned(),
            operation,
            data_type: format!("{other:?}"),
        }),
    }
}

fn run_composite_string_array_typed<'a, O, F>(
    column: &str,
    array: &dyn Array,
    operation: &'static str,
    bytes_per_row_hint: usize,
    mut exec_ctx: CompositeStringExecCtx<'a, '_>,
    mut mask_row: F,
) -> Result<ArrayRef>
where
    O: OffsetSizeTrait,
    F: FnMut(usize, &str, &mut RowTransformCtx<'a, '_>, &mut dyn StringRowSink) -> Result<()>,
{
    let typed = downcast::<GenericStringArray<O>>(array, column, operation)?;
    let n = typed.len();
    let mut builder =
        GenericStringBuilder::<O>::with_capacity(n, n.saturating_mul(bytes_per_row_hint));
    let mut scratch = SemiStructuredScratch::default();

    for i in 0..n {
        if typed.is_null(i) {
            builder.append_null();
            continue;
        }

        let key_row = exec_ctx
            .row_indices
            .and_then(|rows| rows.get(i).copied())
            .unwrap_or(i);
        let entity_key = exec_ctx.entity_keys.and_then(|ek| ek.get(key_row));
        let val = Sensitive::new(typed.value(i));
        let raw = val.expose_secret();

        let mut row_ctx = RowTransformCtx {
            column,
            entity_key_column: exec_ctx.entity_key_column,
            key_row,
            entity_key,
            date_ref: exec_ctx.date_ref,
            entity_links: exec_ctx.entity_links,
            date_offsets: exec_ctx.date_offsets.as_deref_mut(),
            linked_fake_seeds: exec_ctx.linked_fake_seeds.as_deref_mut(),
            scratch: &mut scratch,
            #[cfg(test)]
            date_shift_stats: exec_ctx.date_shift_stats.as_deref_mut(),
            #[cfg(test)]
            fake_seed_stats: exec_ctx.fake_seed_stats.as_deref_mut(),
        };

        mask_row(i, raw, &mut row_ctx, &mut builder)?;
    }

    Ok(Arc::new(builder.finish()))
}
