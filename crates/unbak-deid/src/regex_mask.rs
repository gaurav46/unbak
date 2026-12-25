//! Ordered capture-group regex masking (`regex_mask`) using the linear-time Rust `regex` crate.
//!
//! Precompiles all ordered regex patterns, top-level unnamed capture-group indices, and leaf
//! sub-generators once per [`crate::DeidTransform`] (or once per batch in the standalone
//! [`regex_mask_array`] helper). For each non-null cell, evaluates patterns in order, applies the
//! first matching pattern (either all non-overlapping matches when `replace_all == true` or the
//! first match when `replace_all == false`), masks each participating top-level capture group with
//! its assigned leaf rule, and applies [`NoMatchFallback`] when no pattern matches.

use std::collections::BTreeMap;
use std::fmt;
use std::sync::Arc;

use arrow_array::builder::GenericStringBuilder;
use arrow_array::{Array, ArrayRef, GenericStringArray, OffsetSizeTrait};
use arrow_schema::DataType;
use regex::{CaptureLocations, Regex, RegexSet, RegexSetBuilder};
use unbak_core::{SecretBytes, Sensitive};
use unbak_policy::{
    EntityType, MAX_REGEX_COMPILED_SIZE_BYTES, NoMatchFallback, PolicyError, RegexMaskRule,
    compile_and_inspect_regex_pattern,
};
use zeroize::{Zeroize, Zeroizing};

#[cfg(test)]
use crate::date_shift::DateShiftLookupStats;
use crate::date_shift::{DateOffsetCacheKey, DateShiftRef};
use crate::downcast;
use crate::entity::{EntityKeyColumn, EntityLinkMap};
use crate::error::{DeidError, Result};
#[cfg(test)]
use crate::fake::FakeSeedLookupStats;
use crate::fake::{LinkedFakeSeedCache, LinkedFakeSeedCacheKey};
use crate::redact::redact_str_into;
use crate::semi_structured::{
    CompiledLeafRule, LeafActionResult, RowTransformCtx, SemiStructuredScratch, apply_leaf_rule,
};

struct CompiledRegexRule {
    regex: Regex,
    /// Ordered pairs of `(1-based capture group index, compiled leaf rule)`.
    groups: Vec<(usize, CompiledLeafRule)>,
}

/// Immutable, `Send + Sync` compiled `regex_mask` plan storing precompiled linear-time regexes
/// paired with pre-keyed [`CompiledLeafRule`] sub-generators.
pub(crate) struct CompiledRegexMaskPlan {
    rules: Vec<CompiledRegexRule>,
    prefilter: Option<RegexSet>,
}

impl fmt::Debug for CompiledRegexMaskPlan {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CompiledRegexMaskPlan")
            .field("rule_count", &self.rules.len())
            .field("has_prefilter", &self.prefilter.is_some())
            .finish_non_exhaustive()
    }
}

impl CompiledRegexMaskPlan {
    pub(crate) fn compile(
        column: &str,
        regex_rules: &[RegexMaskRule],
        entity_type: &EntityType,
        keys: &BTreeMap<String, SecretBytes>,
    ) -> Result<Self> {
        let mut compiled = Vec::with_capacity(regex_rules.len());
        for (rule_idx, rr) in regex_rules.iter().enumerate() {
            let (regex, top_level) = compile_and_inspect_regex_pattern(rule_idx, &rr.pattern)
                .map_err(|err| {
                    DeidError::Policy(PolicyError::InvalidRule {
                        table: "<runtime>".to_owned(),
                        column: column.to_owned(),
                        reason: err.to_string(),
                    })
                })?;
            if rr.group_rules.len() != top_level.len() {
                return Err(DeidError::Policy(PolicyError::InvalidRule {
                    table: "<runtime>".to_owned(),
                    column: column.to_owned(),
                    reason: format!(
                        "regex_rules[{rule_idx}] has {} top-level capture groups, got {} group_rules",
                        top_level.len(),
                        rr.group_rules.len()
                    ),
                }));
            }
            let mut groups = Vec::with_capacity(top_level.len());
            for (group_idx, sub_rule) in top_level.into_iter().zip(rr.group_rules.iter()) {
                let leaf = CompiledLeafRule::compile(column, sub_rule, entity_type, keys)?;
                groups.push((group_idx, leaf));
            }
            compiled.push(CompiledRegexRule { regex, groups });
        }
        let prefilter = if regex_rules.len() > 1 {
            let limit = MAX_REGEX_COMPILED_SIZE_BYTES.saturating_mul(regex_rules.len());
            RegexSetBuilder::new(regex_rules.iter().map(|rr| rr.pattern.as_str()))
                .size_limit(limit)
                .dfa_size_limit(limit)
                .build()
                .ok()
        } else {
            None
        };
        Ok(Self {
            rules: compiled,
            prefilter,
        })
    }
}

/// Apply ordered capture-group regex masking to an Arrow `Utf8` or `LargeUtf8` array.
///
/// # Errors
/// Returns [`DeidError`] if the array type is not `Utf8`/`LargeUtf8`, if any regex pattern or
/// capture-group rule is invalid, if a referenced key is missing, if `entity_keys` length
/// mismatches, or if an unmatched cell triggers `NoMatchFallback::FailRun`.
#[allow(clippy::too_many_arguments)]
pub fn regex_mask_array(
    column: &str,
    array: &dyn Array,
    regex_rules: &[RegexMaskRule],
    replace_all: bool,
    on_no_match: NoMatchFallback,
    entity_type: &EntityType,
    entity_keys: Option<&[Option<Sensitive<String>>]>,
    keys: &BTreeMap<String, SecretBytes>,
    date_ref: i32,
    entity_links: Option<&EntityLinkMap>,
) -> Result<ArrayRef> {
    let n = array.len();
    let key_col = entity_keys.map(EntityKeyColumn::from_slice);
    if let Some(ref ek) = key_col
        && ek.len() != n
    {
        return Err(DeidError::LengthMismatch {
            column: column.to_owned(),
            expected: n,
            actual: ek.len(),
        });
    }

    let compiled = CompiledRegexMaskPlan::compile(column, regex_rules, entity_type, keys)?;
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
    regex_mask_array_compiled(
        column,
        array,
        &compiled,
        replace_all,
        on_no_match,
        ek_col_name,
        key_col.as_ref(),
        None,
        n,
        date_shift_ref,
        entity_links,
        date_offsets_opt,
        linked_fake_seeds_opt,
        #[cfg(test)]
        None,
        #[cfg(test)]
        None,
    )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn regex_mask_array_compiled<'a>(
    column: &str,
    array: &dyn Array,
    compiled: &'a CompiledRegexMaskPlan,
    replace_all: bool,
    on_no_match: NoMatchFallback,
    entity_key_column: Option<&'a str>,
    entity_keys: Option<&EntityKeyColumn<'_>>,
    row_indices: Option<&[usize]>,
    batch_rows: usize,
    date_ref: DateShiftRef,
    entity_links: Option<&EntityLinkMap>,
    date_offsets: Option<&mut BTreeMap<DateOffsetCacheKey<'a>, Zeroizing<Vec<i32>>>>,
    linked_fake_seeds: Option<&mut BTreeMap<LinkedFakeSeedCacheKey<'a>, LinkedFakeSeedCache>>,
    #[cfg(test)] date_shift_stats: Option<&mut DateShiftLookupStats>,
    #[cfg(test)] fake_seed_stats: Option<&mut FakeSeedLookupStats>,
) -> Result<ArrayRef> {
    let n = array.len();
    if let Some(ek) = entity_keys {
        let actual = row_indices.map_or_else(|| ek.len(), <[usize]>::len);
        if actual != n {
            return Err(DeidError::LengthMismatch {
                column: column.to_owned(),
                expected: n,
                actual,
            });
        }
    }

    match array.data_type() {
        DataType::Utf8 => regex_mask_string_array::<i32>(
            column,
            array,
            compiled,
            replace_all,
            on_no_match,
            entity_key_column,
            entity_keys,
            row_indices,
            batch_rows,
            date_ref,
            entity_links,
            date_offsets,
            linked_fake_seeds,
            #[cfg(test)]
            date_shift_stats,
            #[cfg(test)]
            fake_seed_stats,
        ),
        DataType::LargeUtf8 => regex_mask_string_array::<i64>(
            column,
            array,
            compiled,
            replace_all,
            on_no_match,
            entity_key_column,
            entity_keys,
            row_indices,
            batch_rows,
            date_ref,
            entity_links,
            date_offsets,
            linked_fake_seeds,
            #[cfg(test)]
            date_shift_stats,
            #[cfg(test)]
            fake_seed_stats,
        ),
        other => Err(DeidError::UnsupportedType {
            column: column.to_owned(),
            operation: "regex_mask",
            data_type: format!("{other:?}"),
        }),
    }
}

#[allow(clippy::too_many_arguments)]
fn regex_mask_string_array<'a, O: OffsetSizeTrait>(
    column: &str,
    array: &dyn Array,
    compiled: &'a CompiledRegexMaskPlan,
    replace_all: bool,
    on_no_match: NoMatchFallback,
    entity_key_column: Option<&'a str>,
    entity_keys: Option<&EntityKeyColumn<'_>>,
    row_indices: Option<&[usize]>,
    batch_rows: usize,
    date_ref: DateShiftRef,
    entity_links: Option<&EntityLinkMap>,
    mut date_offsets: Option<&mut BTreeMap<DateOffsetCacheKey<'a>, Zeroizing<Vec<i32>>>>,
    mut linked_fake_seeds: Option<&mut BTreeMap<LinkedFakeSeedCacheKey<'a>, LinkedFakeSeedCache>>,
    #[cfg(test)] mut date_shift_stats: Option<&mut DateShiftLookupStats>,
    #[cfg(test)] mut fake_seed_stats: Option<&mut FakeSeedLookupStats>,
) -> Result<ArrayRef> {
    let n = array.len();
    let typed = downcast::<GenericStringArray<O>>(array, column, "regex_mask")?;
    let mut builder = GenericStringBuilder::<O>::with_capacity(n, n.saturating_mul(24));
    let mut scratch = SemiStructuredScratch::default();
    let mut row_out = Zeroizing::new(String::with_capacity(64));
    let mut capture_locs: Vec<CaptureLocations> = compiled
        .rules
        .iter()
        .map(|rule| rule.regex.capture_locations())
        .collect();

    for i in 0..n {
        if typed.is_null(i) {
            builder.append_null();
            continue;
        }

        let key_row = row_indices
            .and_then(|rows| rows.get(i).copied())
            .unwrap_or(i);
        let entity_key = entity_keys.and_then(|ek| ek.get(key_row));
        let val = Sensitive::new(typed.value(i));
        let raw = val.expose_secret();

        let mut ctx = RowTransformCtx {
            column,
            entity_key_column,
            key_row,
            batch_rows,
            entity_key,
            date_ref,
            entity_links,
            date_offsets: date_offsets.as_deref_mut(),
            linked_fake_seeds: linked_fake_seeds.as_deref_mut(),
            scratch: &mut scratch,
            #[cfg(test)]
            date_shift_stats: date_shift_stats.as_deref_mut(),
            #[cfg(test)]
            fake_seed_stats: fake_seed_stats.as_deref_mut(),
        };

        row_out.clear();
        let matched = apply_ordered_regex_rules(
            raw,
            compiled,
            replace_all,
            &mut capture_locs,
            &mut ctx,
            &mut row_out,
        )?;
        if matched {
            builder.append_value(row_out.as_str());
        } else {
            match on_no_match {
                NoMatchFallback::Null => builder.append_null(),
                NoMatchFallback::Keep => builder.append_value(raw),
                NoMatchFallback::Redact => {
                    redact_str_into(raw, '*', 0, &mut row_out);
                    builder.append_value(row_out.as_str());
                }
                NoMatchFallback::FailRun => {
                    row_out.zeroize();
                    return Err(DeidError::RegexNoMatch {
                        column: column.to_owned(),
                        row_index: key_row,
                    });
                }
            }
        }
        row_out.zeroize();
    }

    Ok(Arc::new(builder.finish()))
}

fn apply_ordered_regex_rules<'a>(
    raw: &str,
    compiled: &'a CompiledRegexMaskPlan,
    replace_all: bool,
    capture_locs: &mut [CaptureLocations],
    ctx: &mut RowTransformCtx<'a, '_>,
    out: &mut String,
) -> Result<bool> {
    if let Some(prefilter) = &compiled.prefilter {
        let Some(idx) = prefilter.matches(raw).iter().next() else {
            return Ok(false);
        };
        let (Some(rule), Some(locs)) = (compiled.rules.get(idx), capture_locs.get_mut(idx)) else {
            return Ok(false);
        };
        return apply_single_regex_rule(raw, rule, replace_all, locs, ctx, out);
    }

    for (rule, locs) in compiled.rules.iter().zip(capture_locs.iter_mut()) {
        if apply_single_regex_rule(raw, rule, replace_all, locs, ctx, out)? {
            return Ok(true);
        }
    }

    Ok(false)
}

fn apply_single_regex_rule<'a>(
    raw: &str,
    rule: &'a CompiledRegexRule,
    replace_all: bool,
    locs: &mut CaptureLocations,
    ctx: &mut RowTransformCtx<'a, '_>,
    out: &mut String,
) -> Result<bool> {
    let Some(mut full_match) = rule.regex.captures_read_at(locs, raw, 0) else {
        return Ok(false);
    };
    out.reserve(raw.len());
    let mut cursor = 0_usize;
    loop {
        if full_match.start() >= cursor {
            if let Some(prefix) = raw.get(cursor..full_match.start()) {
                out.push_str(prefix);
            }

            let mut inner_cursor = full_match.start();
            for (group_idx, leaf_rule) in &rule.groups {
                let Some((start, end)) = locs.get(*group_idx) else {
                    continue;
                };
                if start < inner_cursor {
                    continue;
                }
                let Some(captured) = raw.get(start..end) else {
                    continue;
                };
                if let Some(gap) = raw.get(inner_cursor..start) {
                    out.push_str(gap);
                }
                match apply_leaf_rule(captured, leaf_rule, ctx)? {
                    LeafActionResult::Keep => out.push_str(captured),
                    LeafActionResult::Remove | LeafActionResult::Null => {}
                    LeafActionResult::ReplaceOutBuf => {
                        out.push_str(ctx.scratch.out_buf.as_str());
                        ctx.scratch.out_buf.zeroize();
                    }
                    LeafActionResult::ReplaceFpeBuf => {
                        out.push_str(ctx.scratch.fpe.out.as_str());
                    }
                    LeafActionResult::ReplaceScrambleBuf => {
                        out.push_str(ctx.scratch.scramble.as_str());
                        ctx.scratch.scramble.clear_output_and_zeroize();
                    }
                    LeafActionResult::ReplaceStr(s) => out.push_str(s),
                }
                inner_cursor = end;
            }

            if let Some(tail_in_match) = raw.get(inner_cursor..full_match.end()) {
                out.push_str(tail_in_match);
            }
            cursor = full_match.end();
        }

        if !replace_all {
            break;
        }

        let prev_end = full_match.end();
        let prev_was_non_empty = full_match.start() < full_match.end();
        let mut next_start = if prev_was_non_empty {
            prev_end
        } else {
            let Some(rest) = raw.get(prev_end..) else {
                break;
            };
            let Some(ch) = rest.chars().next() else {
                break;
            };
            prev_end + ch.len_utf8()
        };

        let next_match = loop {
            if next_start > raw.len() {
                break None;
            }
            let Some(m) = rule.regex.captures_read_at(locs, raw, next_start) else {
                break None;
            };
            if prev_was_non_empty && m.start() == m.end() && m.end() == prev_end {
                let Some(rest) = raw.get(m.end()..) else {
                    break None;
                };
                let Some(ch) = rest.chars().next() else {
                    break None;
                };
                next_start = m.end() + ch.len_utf8();
                continue;
            }
            break Some(m);
        };
        let Some(next_match) = next_match else {
            break;
        };
        full_match = next_match;
    }
    if let Some(rest) = raw.get(cursor..) {
        out.push_str(rest);
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use arrow_array::{LargeStringArray, StringArray};
    use unbak_policy::ColumnRule;

    use super::*;
    use crate::date_shift::DEFAULT_REFERENCE_DATE_DAYS;

    fn random_test_key() -> SecretBytes {
        let mut raw = Zeroizing::new([0_u8; 32]);
        getrandom::fill(&mut raw[..]).expect("getrandom");
        SecretBytes::new(&raw[..])
    }

    #[test]
    fn regex_mask_masks_composite_id_capture_groups_and_preserves_prefixes() {
        let mut keys = BTreeMap::new();
        keys.insert("k1".to_owned(), random_test_key());

        let rules = vec![RegexMaskRule {
            pattern: r"^ProductId:([0-9]{3})-BuyerId:([0-9]{3})$".to_owned(),
            group_rules: vec![
                ColumnRule::CharacterScramble {
                    preserve_case: true,
                    consistent: true,
                    key_ref: Some("k1".to_owned()),
                },
                ColumnRule::Redact {
                    mask_char: '*',
                    keep_last: 0,
                },
            ],
        }];

        let values = vec![
            Some("ProductId:123-BuyerId:234"),
            Some("ProductId:123-BuyerId:234"),
            Some("unmatched-row"),
            None,
        ];
        let arr = StringArray::from(values.clone());
        let out = regex_mask_array(
            "order_reference",
            &arr,
            &rules,
            true,
            NoMatchFallback::Null,
            &EntityType::Patient,
            None,
            &keys,
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect("regex_mask utf8");
        let out = out.as_any().downcast_ref::<StringArray>().expect("utf8");

        assert!(out.value(0).starts_with("ProductId:"));
        assert!(out.value(0).ends_with("-BuyerId:***"));
        assert_eq!(out.value(0), out.value(1));
        assert!(out.is_null(2));
        assert!(out.is_null(3));

        // LargeUtf8 produces identical results.
        let large = LargeStringArray::from(values);
        let large_out = regex_mask_array(
            "order_reference",
            &large,
            &rules,
            true,
            NoMatchFallback::Null,
            &EntityType::Patient,
            None,
            &keys,
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect("regex_mask large utf8");
        let large_out = large_out
            .as_any()
            .downcast_ref::<LargeStringArray>()
            .expect("large utf8");
        assert_eq!(large_out.value(0), out.value(0));
        assert!(large_out.is_null(2));
        assert!(large_out.is_null(3));
    }

    #[test]
    fn regex_mask_respects_replace_all_ordered_rules_and_no_match_fallbacks() {
        let keys = BTreeMap::new();
        let rules = vec![
            RegexMaskRule {
                pattern: r"ID:([0-9]{3})".to_owned(),
                group_rules: vec![ColumnRule::Redact {
                    mask_char: '#',
                    keep_last: 0,
                }],
            },
            RegexMaskRule {
                pattern: r"ALT-([A-Z]{2})".to_owned(),
                group_rules: vec![ColumnRule::Redact {
                    mask_char: 'X',
                    keep_last: 0,
                }],
            },
        ];

        let arr = StringArray::from(vec![
            Some("ID:111 and ID:222"),
            Some("ALT-AB"),
            Some("no-match-99"),
        ]);

        // replace_all = true
        let all = regex_mask_array(
            "ref",
            &arr,
            &rules,
            true,
            NoMatchFallback::Redact,
            &EntityType::Patient,
            None,
            &keys,
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect("replace_all true");
        let all = all.as_any().downcast_ref::<StringArray>().expect("utf8");
        assert_eq!(all.value(0), "ID:### and ID:###");
        assert_eq!(all.value(1), "ALT-XX");
        assert_eq!(all.value(2), "**-*****-**");

        // replace_all = false
        let first_only = regex_mask_array(
            "ref",
            &arr,
            &rules,
            false,
            NoMatchFallback::Keep,
            &EntityType::Patient,
            None,
            &keys,
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect("replace_all false");
        let first_only = first_only
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("utf8");
        assert_eq!(first_only.value(0), "ID:### and ID:222");
        assert_eq!(first_only.value(1), "ALT-XX");
        assert_eq!(first_only.value(2), "no-match-99");

        // on_no_match = FailRun
        let err = regex_mask_array(
            "ref",
            &arr,
            &rules,
            true,
            NoMatchFallback::FailRun,
            &EntityType::Patient,
            None,
            &keys,
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        );
        assert!(matches!(
            err,
            Err(DeidError::RegexNoMatch { row_index: 2, .. })
        ));
    }

    #[test]
    fn regex_mask_handles_optional_capture_groups_and_multibyte_utf8() {
        let keys = BTreeMap::new();
        let rules = vec![RegexMaskRule {
            pattern: r"ID:([0-9]{3})(?:-EXT:([0-9]{2}))?".to_owned(),
            group_rules: vec![
                ColumnRule::Redact {
                    mask_char: '#',
                    keep_last: 0,
                },
                ColumnRule::Redact {
                    mask_char: 'X',
                    keep_last: 0,
                },
            ],
        }];

        let values = vec![
            Some("café ID:123 日本語 ID:456-EXT:78 résumé"),
            Some("ID:999-EXT:11 and ID:000"),
            Some("無一致-café-42"),
            Some(""),
            None,
        ];

        // replace_all = true with NoMatchFallback::Redact across Utf8 and LargeUtf8.
        let utf8 = StringArray::from(values.clone());
        let out = regex_mask_array(
            "notes",
            &utf8,
            &rules,
            true,
            NoMatchFallback::Redact,
            &EntityType::Patient,
            None,
            &keys,
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect("utf8 optional groups");
        let out = out.as_any().downcast_ref::<StringArray>().expect("utf8");

        assert_eq!(out.value(0), "café ID:### 日本語 ID:###-EXT:XX résumé");
        assert_eq!(out.value(1), "ID:###-EXT:XX and ID:###");
        assert_eq!(out.value(2), "***-****-**");
        assert_eq!(out.value(3), "");
        assert!(out.is_null(4));

        let large = LargeStringArray::from(values.clone());
        let large_out = regex_mask_array(
            "notes",
            &large,
            &rules,
            true,
            NoMatchFallback::Redact,
            &EntityType::Patient,
            None,
            &keys,
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect("large utf8 optional groups");
        let large_out = large_out
            .as_any()
            .downcast_ref::<LargeStringArray>()
            .expect("large utf8");
        for i in 0..4 {
            assert_eq!(large_out.value(i), out.value(i));
        }
        assert!(large_out.is_null(4));

        // replace_all = false masks only the first match.
        let first_only = regex_mask_array(
            "notes",
            &utf8,
            &rules,
            false,
            NoMatchFallback::Redact,
            &EntityType::Patient,
            None,
            &keys,
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect("utf8 first match only");
        let first_only = first_only
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("utf8");
        assert_eq!(
            first_only.value(0),
            "café ID:### 日本語 ID:456-EXT:78 résumé"
        );
        assert_eq!(first_only.value(1), "ID:###-EXT:XX and ID:000");
        assert_eq!(first_only.value(2), "***-****-**");
        assert_eq!(first_only.value(3), "");
        assert!(first_only.is_null(4));
    }

    #[test]
    fn regex_mask_handles_zero_length_matches_and_empty_rules() {
        let mut keys = BTreeMap::new();
        keys.insert("k1".to_owned(), random_test_key());

        let rules = vec![RegexMaskRule {
            pattern: r"([0-9]*)".to_owned(),
            group_rules: vec![ColumnRule::Tokenize {
                key_ref: "k1".to_owned(),
                format_preserving: false,
            }],
        }];

        let inputs = vec![Some("1a2"), Some("123"), Some("ab"), Some("1é2"), Some("")];
        let arr = StringArray::from(inputs.clone());
        let re = Regex::new(r"([0-9]*)").expect("compile regex");
        let compiled = CompiledRegexMaskPlan::compile("zlen", &rules, &EntityType::Patient, &keys)
            .expect("compile plan");
        let leaf_rule = &compiled.rules[0].groups[0].1;

        for replace_all in [true, false] {
            let actual = regex_mask_array(
                "zlen",
                &arr,
                &rules,
                replace_all,
                NoMatchFallback::Keep,
                &EntityType::Patient,
                None,
                &keys,
                DEFAULT_REFERENCE_DATE_DAYS,
                None,
            )
            .expect("zero-length regex_mask");
            let actual = actual.as_any().downcast_ref::<StringArray>().expect("utf8");

            // Verify match-span equivalence against regex::Regex::captures_iter.
            let mut scratch = SemiStructuredScratch::default();

            for (idx, raw_opt) in inputs.iter().enumerate() {
                let raw = raw_opt.expect("non-null");
                let mut expected = String::new();
                let mut cursor = 0_usize;
                let mut ctx = RowTransformCtx {
                    column: "zlen",
                    entity_key_column: None,
                    key_row: idx,
                    batch_rows: inputs.len(),
                    entity_key: None,
                    date_ref: DateShiftRef::from_reference_date_days(DEFAULT_REFERENCE_DATE_DAYS),
                    entity_links: None,
                    date_offsets: None,
                    linked_fake_seeds: None,
                    scratch: &mut scratch,
                    date_shift_stats: None,
                    fake_seed_stats: None,
                };
                for caps in re.captures_iter(raw) {
                    let full = caps.get(0).expect("group 0");
                    if full.start() < cursor {
                        continue;
                    }
                    expected.push_str(&raw[cursor..full.start()]);
                    let g1 = caps.get(1).expect("group 1");
                    let res = apply_leaf_rule(g1.as_str(), leaf_rule, &mut ctx).expect("leaf");
                    assert!(matches!(res, LeafActionResult::ReplaceOutBuf));
                    expected.push_str(ctx.scratch.out_buf.as_str());
                    ctx.scratch.out_buf.zeroize();
                    cursor = full.end();
                    if !replace_all {
                        break;
                    }
                }
                expected.push_str(&raw[cursor..]);
                assert_eq!(
                    actual.value(idx),
                    expected,
                    "mismatch for input {raw:?} (replace_all={replace_all})"
                );
            }
        }

        // Empty rules list returns Ok(false) and applies on_no_match cleanly.
        let empty_rules: Vec<RegexMaskRule> = vec![];
        let redacted = regex_mask_array(
            "zlen",
            &arr,
            &empty_rules,
            true,
            NoMatchFallback::Redact,
            &EntityType::Patient,
            None,
            &keys,
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect("empty rules redact");
        let redacted = redacted
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("utf8");
        assert_eq!(redacted.value(0), "***");
        assert_eq!(redacted.value(3), "***");
        assert_eq!(redacted.value(4), "");
    }

    #[test]
    fn regex_mask_leaf_rules_reuse_scratch_and_zeroize_buffers() {
        let mut keys = BTreeMap::new();
        keys.insert("k1".to_owned(), random_test_key());
        keys.insert("k-shift".to_owned(), random_test_key());

        let rules = vec![RegexMaskRule {
            pattern:
                r"^SSN=([0-9-]+);ZIP=([0-9]{5});FLAG=([A-Za-z]+);CODE=([A-Z0-9-]+);DT=([^;]+)$"
                    .to_owned(),
            group_rules: vec![
                ColumnRule::Redact {
                    mask_char: '*',
                    keep_last: 4,
                },
                ColumnRule::Generalize {
                    mode: unbak_policy::GeneralizeMode::Zip3SafeHarbor,
                },
                ColumnRule::Cast(unbak_types::LogicalType::Boolean),
                ColumnRule::CharacterScramble {
                    preserve_case: true,
                    consistent: true,
                    key_ref: Some("k1".to_owned()),
                },
                ColumnRule::DateShift {
                    key_ref: "k-shift".to_owned(),
                    max_days: 30,
                    entity_type: None,
                    generalize_over_89: false,
                },
            ],
        }];

        let compiled = CompiledRegexMaskPlan::compile("ref", &rules, &EntityType::Patient, &keys)
            .expect("compile plan");
        let mut capture_locs: Vec<CaptureLocations> = compiled
            .rules
            .iter()
            .map(|rule| rule.regex.capture_locations())
            .collect();
        let mut scratch = SemiStructuredScratch::default();
        scratch.out_buf.reserve(64);
        let initial_cap = scratch.out_buf.capacity();
        let initial_ptr = scratch.out_buf.as_ptr();

        let mut ctx = RowTransformCtx {
            column: "ref",
            entity_key_column: None,
            key_row: 0,
            batch_rows: 2,
            entity_key: Some("PAT-1"),
            date_ref: crate::date_shift::DateShiftRef::from_reference_date_days(
                DEFAULT_REFERENCE_DATE_DAYS,
            ),
            entity_links: None,
            date_offsets: None,
            linked_fake_seeds: None,
            scratch: &mut scratch,
            date_shift_stats: None,
            fake_seed_stats: None,
        };

        let mut out1 = String::new();
        let matched1 = apply_ordered_regex_rules(
            "SSN=900-00-1234;ZIP=03601;FLAG=YeS;CODE=REF-1234;DT=not-a-date",
            &compiled,
            false,
            &mut capture_locs,
            &mut ctx,
            &mut out1,
        )
        .expect("apply row 1");
        assert!(matched1);
        assert!(out1.starts_with("SSN=***-**-1234;ZIP=000;FLAG=true;CODE="));
        assert!(out1.ends_with(";DT=***-*-****"));
        assert_eq!(ctx.scratch.out_buf, "");
        assert_eq!(ctx.scratch.scramble.as_str(), "");

        let mut out2 = String::new();
        let matched2 = apply_ordered_regex_rules(
            "SSN=900-00-5678;ZIP=90210;FLAG=maybe;CODE=REF-1234;DT=2024-99-99",
            &compiled,
            false,
            &mut capture_locs,
            &mut ctx,
            &mut out2,
        )
        .expect("apply row 2");
        assert!(matched2);
        assert!(out2.starts_with("SSN=***-**-5678;ZIP=902;FLAG=maybe;CODE="));
        assert!(out2.ends_with(";DT=****-**-**"));
        assert_eq!(ctx.scratch.out_buf, "");
        assert_eq!(ctx.scratch.scramble.as_str(), "");

        // Consistent scramble produces the same CODE across both rows.
        let code1 = out1
            .split(";CODE=")
            .nth(1)
            .and_then(|s| s.split(';').next())
            .expect("code1");
        let code2 = out2
            .split(";CODE=")
            .nth(1)
            .and_then(|s| s.split(';').next())
            .expect("code2");
        assert_eq!(code1, code2);
        assert_eq!(code1.len(), "REF-1234".len());

        // out_buf capacity and allocation pointer remained unchanged across repeated calls.
        assert_eq!(ctx.scratch.out_buf.capacity(), initial_cap);
        assert_eq!(ctx.scratch.out_buf.as_ptr(), initial_ptr);
    }

    #[test]
    fn regex_mask_single_and_empty_plans_skip_prefilter() {
        let keys = BTreeMap::new();

        let empty_plan = CompiledRegexMaskPlan::compile("notes", &[], &EntityType::Patient, &keys)
            .expect("compile empty plan");
        assert!(empty_plan.prefilter.is_none());

        let single_rules = vec![RegexMaskRule {
            pattern: r"ID:([0-9]{4})".to_owned(),
            group_rules: vec![ColumnRule::Redact {
                mask_char: '#',
                keep_last: 0,
            }],
        }];
        let single_plan =
            CompiledRegexMaskPlan::compile("notes", &single_rules, &EntityType::Patient, &keys)
                .expect("compile single plan");
        assert!(single_plan.prefilter.is_none());

        let single_arr = StringArray::from(vec![Some("ID:1234"), Some("plain")]);
        let single_out = regex_mask_array(
            "notes",
            &single_arr,
            &single_rules,
            true,
            NoMatchFallback::Keep,
            &EntityType::Patient,
            None,
            &keys,
            DEFAULT_REFERENCE_DATE_DAYS,
            None,
        )
        .expect("single-rule mask");
        let single_out = single_out
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("utf8");
        assert_eq!(single_out.value(0), "ID:####");
        assert_eq!(single_out.value(1), "plain");
    }

    #[test]
    fn regex_mask_multi_rule_prefilter_priority_late_match_and_fallbacks() {
        let keys = BTreeMap::new();
        let redact = |mask_char, keep_last| {
            vec![ColumnRule::Redact {
                mask_char,
                keep_last,
            }]
        };
        let rules = vec![
            RegexMaskRule {
                pattern: r"MRN:([0-9]{4})".to_owned(),
                group_rules: redact('M', 0),
            },
            RegexMaskRule {
                pattern: r"SSN:([0-9]{3}-[0-9]{2}-[0-9]{4})".to_owned(),
                group_rules: redact('S', 4),
            },
            RegexMaskRule {
                pattern: r"([A-Z]{3}:[0-9]{4})".to_owned(),
                group_rules: redact('G', 0),
            },
            RegexMaskRule {
                pattern: r"TAIL-([a-z]{4})".to_owned(),
                group_rules: redact('T', 0),
            },
        ];
        let multi_plan =
            CompiledRegexMaskPlan::compile("notes", &rules, &EntityType::Patient, &keys)
                .expect("compile multi plan");
        assert!(multi_plan.prefilter.is_some());

        let arr = StringArray::from(vec![
            // Matches rule 0 AND rule 2 (overlapping) AND rule 3; rule 0 must win.
            Some("MRN:1234 MRN:5678 TAIL-abcd"),
            // Matches only the last rule (index 3).
            Some("note TAIL-wxyz and TAIL-qrst"),
            // Matches no rule.
            Some("unmatched-text-99"),
            None,
        ]);

        let run = |replace_all, fallback| {
            regex_mask_array(
                "notes",
                &arr,
                &rules,
                replace_all,
                fallback,
                &EntityType::Patient,
                None,
                &keys,
                DEFAULT_REFERENCE_DATE_DAYS,
                None,
            )
        };

        let all_null = run(true, NoMatchFallback::Null).expect("replace_all true");
        let all_null = all_null
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("utf8");
        assert_eq!(all_null.value(0), "MRN:MMMM MRN:MMMM TAIL-abcd");
        assert_eq!(all_null.value(1), "note TAIL-TTTT and TAIL-TTTT");
        assert!(all_null.is_null(2));
        assert!(all_null.is_null(3));

        let first_keep = run(false, NoMatchFallback::Keep).expect("replace_all false");
        let first_keep = first_keep
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("utf8");
        assert_eq!(first_keep.value(0), "MRN:MMMM MRN:5678 TAIL-abcd");
        assert_eq!(first_keep.value(1), "note TAIL-TTTT and TAIL-qrst");
        assert_eq!(first_keep.value(2), "unmatched-text-99");
        assert!(first_keep.is_null(3));

        let all_redact = run(true, NoMatchFallback::Redact).expect("redact fallback");
        let all_redact = all_redact
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("utf8");
        assert_eq!(all_redact.value(2), "*********-****-**");

        let fail_err = run(true, NoMatchFallback::FailRun);
        assert!(matches!(
            fail_err,
            Err(DeidError::RegexNoMatch { row_index: 2, .. })
        ));
    }

    #[test]
    fn regex_mask_prefilter_matches_sequential_fallback_identically() {
        let mut keys = BTreeMap::new();
        keys.insert("k1".to_owned(), random_test_key());

        let rules = vec![
            RegexMaskRule {
                pattern: r"SSN:([0-9]{3}-[0-9]{2}-[0-9]{4})".to_owned(),
                group_rules: vec![ColumnRule::Redact {
                    mask_char: '*',
                    keep_last: 4,
                }],
            },
            RegexMaskRule {
                pattern: r"ID:([0-9]{3})(?:-EXT:([0-9]{2}))?".to_owned(),
                group_rules: vec![
                    ColumnRule::Tokenize {
                        key_ref: "k1".to_owned(),
                        format_preserving: false,
                    },
                    ColumnRule::Redact {
                        mask_char: '#',
                        keep_last: 0,
                    },
                ],
            },
            RegexMaskRule {
                pattern: r"([A-Z]{2,3}:[0-9]{3})".to_owned(),
                group_rules: vec![ColumnRule::Redact {
                    mask_char: 'X',
                    keep_last: 0,
                }],
            },
            RegexMaskRule {
                pattern: r"NOTE-([a-z0-9]{4})".to_owned(),
                group_rules: vec![ColumnRule::CharacterScramble {
                    preserve_case: true,
                    consistent: true,
                    key_ref: Some("k1".to_owned()),
                }],
            },
        ];

        let with_prefilter =
            CompiledRegexMaskPlan::compile("notes", &rules, &EntityType::Patient, &keys)
                .expect("compile plan with prefilter");
        assert!(with_prefilter.prefilter.is_some());

        let mut without_prefilter =
            CompiledRegexMaskPlan::compile("notes", &rules, &EntityType::Patient, &keys)
                .expect("compile plan without prefilter");
        without_prefilter.prefilter = None;

        let values = vec![
            Some("SSN:123-45-6789 and ID:999-EXT:12"),
            Some("café ID:123 日本語 ID:456-EXT:78"),
            Some("AB:999 overlaps generic rule 2"),
            Some("late match NOTE-a1b2 and NOTE-c3d4"),
            Some("no match at all — résumé 2025"),
            Some(""),
            None,
        ];
        let utf8 = StringArray::from(values.clone());
        let large = LargeStringArray::from(values);
        let date_ref = DateShiftRef::from_reference_date_days(DEFAULT_REFERENCE_DATE_DAYS);

        let run_compiled = |arr: &dyn Array, plan, replace_all, fallback| {
            regex_mask_array_compiled(
                "notes",
                arr,
                plan,
                replace_all,
                fallback,
                None,
                None,
                None,
                arr.len(),
                date_ref,
                None,
                None,
                None,
                None,
                None,
            )
            .expect("regex_mask_array_compiled")
        };

        for replace_all in [true, false] {
            for fallback in [
                NoMatchFallback::Null,
                NoMatchFallback::Keep,
                NoMatchFallback::Redact,
            ] {
                let out_pre = run_compiled(&utf8, &with_prefilter, replace_all, fallback);
                let out_seq = run_compiled(&utf8, &without_prefilter, replace_all, fallback);
                assert_eq!(out_pre.as_ref(), out_seq.as_ref());

                let large_pre = run_compiled(&large, &with_prefilter, replace_all, fallback);
                let large_seq = run_compiled(&large, &without_prefilter, replace_all, fallback);
                assert_eq!(large_pre.as_ref(), large_seq.as_ref());
            }
        }
    }
}
