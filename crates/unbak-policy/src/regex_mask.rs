//! Shared stateless validation helpers for `regex_mask` rules.
//!
//! Both `unbak-policy` (`PolicyCompiler`) and `unbak-server` (API policy save, transform presets,
//! and preview validation) delegate regex rule bounds, linear-time `regex` compilation, top-level
//! unnamed capture-group analysis, nesting checks, and `lower-env` PHI/secret guardrails here so
//! there is a single source of truth.

use std::fmt;

use regex::{Regex, RegexBuilder};
use regex_syntax::hir::{Hir, HirKind};

use crate::model::{ClassificationLabel, NoMatchFallback, RegexMaskRule};
use crate::semi_structured::{SemiStructuredLeafAction, is_lower_env_leaf_action_forbidden};

/// Maximum number of ordered regex rules permitted in a single `regex_mask` column rule.
pub const MAX_REGEX_RULES: usize = 32;

/// Maximum byte length of a single `regex_mask` pattern expression.
pub const MAX_REGEX_PATTERN_BYTES: usize = 1024;

/// Maximum compiled NFA/DFA size (bytes) for each `regex_mask` pattern.
pub const MAX_REGEX_COMPILED_SIZE_BYTES: usize = 1 << 20;

/// Maximum number of top-level unnamed capture groups permitted in a single regex pattern.
pub const MAX_REGEX_CAPTURE_GROUPS: usize = 32;

/// Typed validation errors returned by shared `regex_mask` validation helpers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RegexMaskValidationError {
    /// `regex_rules` is empty.
    EmptyRegexRules,
    /// `regex_rules` length exceeds [`MAX_REGEX_RULES`].
    TooManyRegexRules {
        /// Actual number of regex rules supplied.
        count: usize,
        /// Maximum permitted number of regex rules ([`MAX_REGEX_RULES`]).
        max: usize,
    },
    /// A pattern is empty or exceeds [`MAX_REGEX_PATTERN_BYTES`].
    InvalidPatternLength {
        /// Zero-based index into `regex_rules`.
        index: usize,
        /// Human-readable reason.
        reason: String,
    },
    /// A pattern failed linear-time `regex` compilation.
    InvalidRegexSyntax {
        /// Zero-based index into `regex_rules`.
        index: usize,
        /// Compiler error detail.
        reason: String,
    },
    /// A pattern contains a named capture group (`(?P<name>...)` or `(?<name>...)`), which is not
    /// supported for positional group-rule assignment.
    NamedCaptureGroupForbidden {
        /// Zero-based index into `regex_rules`.
        index: usize,
        /// Name of the offending capture group.
        name: String,
    },
    /// A pattern contains zero top-level unnamed capture groups.
    NoCaptureGroups {
        /// Zero-based index into `regex_rules`.
        index: usize,
    },
    /// A pattern contains more than [`MAX_REGEX_CAPTURE_GROUPS`] top-level unnamed capture groups.
    TooManyCaptureGroups {
        /// Zero-based index into `regex_rules`.
        index: usize,
        /// Number of top-level unnamed capture groups detected.
        count: usize,
        /// Maximum allowed capture groups ([`MAX_REGEX_CAPTURE_GROUPS`]).
        max: usize,
    },
    /// The number of `group_rules` does not match the number of top-level unnamed capture groups.
    CaptureGroupCountMismatch {
        /// Zero-based index into `regex_rules`.
        index: usize,
        /// Number of top-level unnamed capture groups in the pattern.
        expected: usize,
        /// Number of `group_rules` provided.
        actual: usize,
    },
    /// A capture-group sub-rule attempted to nest a composite mask (`regex_mask`, `json_mask`, or
    /// `xml_mask`).
    NestedCompositeForbidden {
        /// Zero-based index into `regex_rules`.
        rule_index: usize,
        /// Zero-based index into `group_rules`.
        group_index: usize,
        /// Disallowed composite action name.
        nested_action: &'static str,
    },
    /// `lower-env` forbids the configured `on_no_match` fallback for `label`.
    LowerEnvNoMatchFallbackForbidden {
        /// Sensitive classification label.
        label: ClassificationLabel,
        /// Disallowed no-match fallback.
        fallback: NoMatchFallback,
    },
    /// `lower-env` forbids the leaf sub-rule action (or `redact` `keep_last`) for `label`.
    LowerEnvSubRuleForbidden {
        /// Sensitive classification label.
        label: ClassificationLabel,
        /// Zero-based index into `regex_rules`.
        rule_index: usize,
        /// Zero-based index into `group_rules`.
        group_index: usize,
        /// Disallowed leaf sub-rule action.
        action: SemiStructuredLeafAction,
    },
}

impl fmt::Display for RegexMaskValidationError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::EmptyRegexRules => f.write_str("`regex_mask` requires at least one regex rule"),
            Self::TooManyRegexRules { count, max } => {
                write!(
                    f,
                    "`regex_mask` exceeds maximum of {max} regex rules (got {count})"
                )
            }
            Self::InvalidPatternLength { index, reason } => {
                write!(f, "invalid regex pattern at regex_rules[{index}]: {reason}")
            }
            Self::InvalidRegexSyntax { index, reason } => {
                write!(f, "invalid regex syntax at regex_rules[{index}]: {reason}")
            }
            Self::NamedCaptureGroupForbidden { index, name } => {
                write!(
                    f,
                    "regex_rules[{index}] uses named capture group `{name}`; use unnamed capture groups `(...)`"
                )
            }
            Self::NoCaptureGroups { index } => {
                write!(
                    f,
                    "regex_rules[{index}] must contain at least one top-level unnamed capture group `(...)`"
                )
            }
            Self::TooManyCaptureGroups { index, count, max } => {
                write!(
                    f,
                    "regex_rules[{index}] exceeds maximum of {max} capture groups (got {count})"
                )
            }
            Self::CaptureGroupCountMismatch {
                index,
                expected,
                actual,
            } => {
                write!(
                    f,
                    "regex_rules[{index}] has {expected} top-level capture {}, but {actual} group_rules were provided",
                    if *expected == 1 { "group" } else { "groups" }
                )
            }
            Self::NestedCompositeForbidden {
                rule_index,
                group_index,
                nested_action,
            } => {
                write!(
                    f,
                    "cannot nest `{nested_action}` inside `regex_mask` at regex_rules[{rule_index}].group_rules[{group_index}]"
                )
            }
            Self::LowerEnvNoMatchFallbackForbidden { label, fallback } => {
                write!(
                    f,
                    "lower-env policy forbids `on_no_match: {}` on `{}`",
                    fallback.as_str(),
                    label.as_str()
                )
            }
            Self::LowerEnvSubRuleForbidden {
                label,
                rule_index,
                group_index,
                action,
            } => {
                write!(
                    f,
                    "lower-env policy forbids `{}` sub-rule at regex_rules[{rule_index}].group_rules[{group_index}] on `{}`",
                    action.as_str(),
                    label.as_str()
                )
            }
        }
    }
}

impl std::error::Error for RegexMaskValidationError {}

/// Validate that `regex_rules` specifies between 1 and [`MAX_REGEX_RULES`] rules.
///
/// # Errors
/// Returns [`RegexMaskValidationError::EmptyRegexRules`] or
/// [`RegexMaskValidationError::TooManyRegexRules`].
pub const fn validate_regex_rules_bounds(
    count: usize,
) -> std::result::Result<(), RegexMaskValidationError> {
    if count == 0 {
        return Err(RegexMaskValidationError::EmptyRegexRules);
    }
    if count > MAX_REGEX_RULES {
        return Err(RegexMaskValidationError::TooManyRegexRules {
            count,
            max: MAX_REGEX_RULES,
        });
    }
    Ok(())
}

/// Compile a `regex_mask` pattern using the linear-time Rust `regex` engine with bounded NFA/DFA
/// size limits and return `(compiled_regex, top_level_capture_group_indices)`.
///
/// Each index in the returned `Vec<usize>` is a 1-based capture group index suitable for
/// `regex::Captures::get(idx)`.
///
/// # Errors
/// Returns [`RegexMaskValidationError`] if the pattern is empty, too long, fails compilation,
/// contains named capture groups, has zero top-level unnamed capture groups, or exceeds
/// [`MAX_REGEX_CAPTURE_GROUPS`].
pub fn compile_and_inspect_regex_pattern(
    index: usize,
    pattern: &str,
) -> std::result::Result<(Regex, Vec<usize>), RegexMaskValidationError> {
    if pattern.is_empty() {
        return Err(RegexMaskValidationError::InvalidPatternLength {
            index,
            reason: "pattern must be non-empty".to_owned(),
        });
    }
    if pattern.len() > MAX_REGEX_PATTERN_BYTES {
        return Err(RegexMaskValidationError::InvalidPatternLength {
            index,
            reason: format!("pattern exceeds maximum of {MAX_REGEX_PATTERN_BYTES} bytes"),
        });
    }

    let compiled = RegexBuilder::new(pattern)
        .size_limit(MAX_REGEX_COMPILED_SIZE_BYTES)
        .dfa_size_limit(MAX_REGEX_COMPILED_SIZE_BYTES)
        .build()
        .map_err(|err| RegexMaskValidationError::InvalidRegexSyntax {
            index,
            reason: err.to_string(),
        })?;

    if let Some(name) = compiled.capture_names().flatten().next() {
        return Err(RegexMaskValidationError::NamedCaptureGroupForbidden {
            index,
            name: name.to_owned(),
        });
    }

    let hir = regex_syntax::Parser::new().parse(pattern).map_err(|err| {
        RegexMaskValidationError::InvalidRegexSyntax {
            index,
            reason: err.to_string(),
        }
    })?;

    let top_level = collect_top_level_capture_group_indices(&hir);
    let compiled_captures = compiled.captures_len();
    let expected_captures = hir.properties().explicit_captures_len().checked_add(1);
    let max_idx_valid = top_level
        .iter()
        .all(|&group_idx| group_idx > 0 && group_idx < compiled_captures);
    let count_valid = top_level.len() <= compiled_captures.saturating_sub(1);
    if expected_captures != Some(compiled_captures) || !max_idx_valid || !count_valid {
        return Err(RegexMaskValidationError::InvalidRegexSyntax {
            index,
            reason: "capture group metadata inconsistent with compiled regex".to_owned(),
        });
    }

    if top_level.is_empty() {
        return Err(RegexMaskValidationError::NoCaptureGroups { index });
    }
    if top_level.len() > MAX_REGEX_CAPTURE_GROUPS {
        return Err(RegexMaskValidationError::TooManyCaptureGroups {
            index,
            count: top_level.len(),
            max: MAX_REGEX_CAPTURE_GROUPS,
        });
    }

    Ok((compiled, top_level))
}

/// Compile a `find_and_replace` regular expression pattern enforcing non-emptiness,
/// [`MAX_REGEX_PATTERN_BYTES`], and [`MAX_REGEX_COMPILED_SIZE_BYTES`].
///
/// # Errors
/// Returns a value-free error string if `pattern` is empty, exceeds [`MAX_REGEX_PATTERN_BYTES`],
/// fails linear-time `regex` compilation, or exceeds [`MAX_REGEX_COMPILED_SIZE_BYTES`].
pub fn compile_find_and_replace_regex(pattern: &str) -> std::result::Result<Regex, String> {
    if pattern.is_empty() {
        return Err("`find_and_replace` `find` must be non-empty".to_owned());
    }
    if pattern.len() > MAX_REGEX_PATTERN_BYTES {
        return Err(format!(
            "`find_and_replace` regex pattern exceeds maximum of {MAX_REGEX_PATTERN_BYTES} bytes"
        ));
    }
    RegexBuilder::new(pattern)
        .size_limit(MAX_REGEX_COMPILED_SIZE_BYTES)
        .dfa_size_limit(MAX_REGEX_COMPILED_SIZE_BYTES)
        .build()
        .map_err(|err| format!("invalid `find_and_replace` regex pattern: {err}"))
}

/// Validate `find_and_replace` parameters (`find` must be non-empty; when `use_regex` is `true`,
/// `find` must also satisfy [`MAX_REGEX_PATTERN_BYTES`] and compile within
/// [`MAX_REGEX_COMPILED_SIZE_BYTES`]).
///
/// # Errors
/// Returns a value-free error string on validation failure.
/// Maximum UTF-8 byte length for a literal `find_and_replace` search string.
pub const MAX_FIND_REPLACE_LITERAL_BYTES: usize = 4096;

/// Maximum UTF-8 byte length for a `find_and_replace` replacement string.
pub const MAX_FIND_REPLACE_REPLACEMENT_BYTES: usize = 4096;

/// Validate `find_and_replace` parameters (`find` must be non-empty and bounded; `replace` must
/// not exceed [`MAX_FIND_REPLACE_REPLACEMENT_BYTES`]; when `use_regex` is `true`, `find` must
/// also satisfy [`MAX_REGEX_PATTERN_BYTES`] and compile within [`MAX_REGEX_COMPILED_SIZE_BYTES`]).
///
/// # Errors
/// Returns a value-free error string on validation failure.
pub fn validate_find_and_replace_params(
    find: &str,
    replace: &str,
    use_regex: bool,
) -> std::result::Result<(), String> {
    if find.is_empty() {
        return Err("`find_and_replace` `find` must be non-empty".to_owned());
    }
    if replace.len() > MAX_FIND_REPLACE_REPLACEMENT_BYTES {
        return Err(format!(
            "`find_and_replace` `replace` exceeds maximum of {MAX_FIND_REPLACE_REPLACEMENT_BYTES} bytes"
        ));
    }
    if use_regex {
        let _compiled = compile_find_and_replace_regex(find)?;
    } else if find.len() > MAX_FIND_REPLACE_LITERAL_BYTES {
        return Err(format!(
            "`find_and_replace` literal `find` exceeds maximum of {MAX_FIND_REPLACE_LITERAL_BYTES} bytes"
        ));
    }
    Ok(())
}

/// Iteratively walk a parsed `regex-syntax` [`Hir`] tree and return the 1-based capture-group
/// indices of all top-level capturing groups (`HirKind::Capture` nodes not nested inside another
/// `HirKind::Capture`).
fn collect_top_level_capture_group_indices(hir: &Hir) -> Vec<usize> {
    let mut top_level = Vec::new();
    let mut stack = vec![hir];

    while let Some(node) = stack.pop() {
        match node.kind() {
            HirKind::Empty | HirKind::Literal(_) | HirKind::Class(_) | HirKind::Look(_) => {}
            HirKind::Capture(capture) => {
                if let Ok(group_idx) = usize::try_from(capture.index) {
                    top_level.push(group_idx);
                }
            }
            HirKind::Repetition(rep) => {
                stack.push(&rep.sub);
            }
            HirKind::Concat(subs) | HirKind::Alternation(subs) => {
                stack.extend(subs.iter().rev());
            }
        }
    }

    top_level
}

/// Validate that a capture-group leaf action is not a nested composite mask (`regex_mask`,
/// `json_mask`, or `xml_mask`).
///
/// # Errors
/// Returns [`RegexMaskValidationError::NestedCompositeForbidden`] for composite actions.
pub const fn validate_regex_group_leaf_action(
    rule_index: usize,
    group_index: usize,
    action: SemiStructuredLeafAction,
) -> std::result::Result<(), RegexMaskValidationError> {
    match action {
        SemiStructuredLeafAction::JsonMask => {
            Err(RegexMaskValidationError::NestedCompositeForbidden {
                rule_index,
                group_index,
                nested_action: "json_mask",
            })
        }
        SemiStructuredLeafAction::XmlMask => {
            Err(RegexMaskValidationError::NestedCompositeForbidden {
                rule_index,
                group_index,
                nested_action: "xml_mask",
            })
        }
        SemiStructuredLeafAction::HtmlMask => {
            Err(RegexMaskValidationError::NestedCompositeForbidden {
                rule_index,
                group_index,
                nested_action: "html_mask",
            })
        }
        SemiStructuredLeafAction::CsvMask => {
            Err(RegexMaskValidationError::NestedCompositeForbidden {
                rule_index,
                group_index,
                nested_action: "csv_mask",
            })
        }
        SemiStructuredLeafAction::RegexMask => {
            Err(RegexMaskValidationError::NestedCompositeForbidden {
                rule_index,
                group_index,
                nested_action: "regex_mask",
            })
        }
        SemiStructuredLeafAction::Categorical => {
            Err(RegexMaskValidationError::NestedCompositeForbidden {
                rule_index,
                group_index,
                nested_action: "categorical",
            })
        }
        SemiStructuredLeafAction::Continuous => {
            Err(RegexMaskValidationError::NestedCompositeForbidden {
                rule_index,
                group_index,
                nested_action: "continuous",
            })
        }
        SemiStructuredLeafAction::Template => {
            Err(RegexMaskValidationError::NestedCompositeForbidden {
                rule_index,
                group_index,
                nested_action: "template",
            })
        }
        SemiStructuredLeafAction::Algebraic => {
            Err(RegexMaskValidationError::NestedCompositeForbidden {
                rule_index,
                group_index,
                nested_action: "algebraic",
            })
        }
        SemiStructuredLeafAction::CrossTableSum => {
            Err(RegexMaskValidationError::NestedCompositeForbidden {
                rule_index,
                group_index,
                nested_action: "cross_table_sum",
            })
        }
        SemiStructuredLeafAction::EventTimestamps => {
            Err(RegexMaskValidationError::NestedCompositeForbidden {
                rule_index,
                group_index,
                nested_action: "event_timestamps",
            })
        }
        SemiStructuredLeafAction::Geo => Err(RegexMaskValidationError::NestedCompositeForbidden {
            rule_index,
            group_index,
            nested_action: "geo",
        }),
        SemiStructuredLeafAction::ArrayMap => {
            Err(RegexMaskValidationError::NestedCompositeForbidden {
                rule_index,
                group_index,
                nested_action: "array_map",
            })
        }
        SemiStructuredLeafAction::IntegerKey => {
            Err(RegexMaskValidationError::NestedCompositeForbidden {
                rule_index,
                group_index,
                nested_action: "integer_key",
            })
        }
        _ => Ok(()),
    }
}

/// Validate `on_no_match` against `lower-env` sensitivity guardrails.
///
/// - `phi.direct` and `free_text_possible_phi` forbid [`NoMatchFallback::Keep`].
/// - `secret` forbids [`NoMatchFallback::Keep`] and [`NoMatchFallback::Redact`].
/// - All other classifications allow every [`NoMatchFallback`] variant.
///
/// # Errors
/// Returns [`RegexMaskValidationError::LowerEnvNoMatchFallbackForbidden`] when `on_no_match`
/// violates the `lower-env` guardrail for `label`.
pub const fn validate_lower_env_no_match_fallback(
    label: ClassificationLabel,
    on_no_match: NoMatchFallback,
) -> std::result::Result<(), RegexMaskValidationError> {
    let forbidden = match label {
        ClassificationLabel::PhiDirect | ClassificationLabel::FreeTextPossiblePhi => {
            matches!(on_no_match, NoMatchFallback::Keep)
        }
        ClassificationLabel::Secret => {
            matches!(on_no_match, NoMatchFallback::Keep | NoMatchFallback::Redact)
        }
        ClassificationLabel::PhiQuasi
        | ClassificationLabel::Pii
        | ClassificationLabel::Confidential
        | ClassificationLabel::Public => false,
    };

    if forbidden {
        return Err(RegexMaskValidationError::LowerEnvNoMatchFallbackForbidden {
            label,
            fallback: on_no_match,
        });
    }
    Ok(())
}

/// Validate a single capture-group leaf sub-rule against `lower-env` sensitivity guardrails.
///
/// # Errors
/// Returns [`RegexMaskValidationError::LowerEnvSubRuleForbidden`] when `action` violates the
/// `lower-env` guardrail for `label`.
pub const fn validate_lower_env_regex_sub_rule(
    label: ClassificationLabel,
    rule_index: usize,
    group_index: usize,
    action: SemiStructuredLeafAction,
) -> std::result::Result<(), RegexMaskValidationError> {
    if is_lower_env_leaf_action_forbidden(label, action) {
        return Err(RegexMaskValidationError::LowerEnvSubRuleForbidden {
            label,
            rule_index,
            group_index,
            action,
        });
    }
    Ok(())
}

/// Validate an entire `regex_mask` rule (`on_no_match` + all capture-group leaf sub-rules)
/// against `lower-env` sensitivity guardrails.
///
/// # Errors
/// Returns [`RegexMaskValidationError`] on the first `lower-env` violation.
pub fn validate_lower_env_regex_mask_rule(
    label: ClassificationLabel,
    regex_rules: &[RegexMaskRule],
    on_no_match: NoMatchFallback,
) -> std::result::Result<(), RegexMaskValidationError> {
    validate_lower_env_no_match_fallback(label, on_no_match)?;
    for (rule_index, rule) in regex_rules.iter().enumerate() {
        for (group_index, sub) in rule.group_rules.iter().enumerate() {
            validate_lower_env_regex_sub_rule(
                label,
                rule_index,
                group_index,
                SemiStructuredLeafAction::from(sub),
            )?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use unbak_core::{ColumnMeta, TableId, TableMeta};
    use unbak_types::{LogicalType, NativeType};

    use super::*;
    use crate::compiler::PolicyCompiler;
    use crate::error::PolicyError;
    use crate::model::{
        ColumnPolicy, ColumnRule, EnvironmentTag, ParseErrorFallback, PathMaskRule, PolicySpec,
        PolicyState, TableMode, TablePolicy,
    };

    fn sample_table() -> TableMeta {
        TableMeta {
            id: TableId::new("sales", "orders"),
            columns: vec![
                ColumnMeta {
                    name: "order_reference".to_owned(),
                    logical_type: LogicalType::Utf8,
                    native_type: NativeType::new("nvarchar"),
                    nullable: false,
                    is_primary_key: false,
                    ordinal: 0,
                },
                ColumnMeta {
                    name: "total_amount".to_owned(),
                    logical_type: LogicalType::Int64,
                    native_type: NativeType::new("bigint"),
                    nullable: false,
                    is_primary_key: false,
                    ordinal: 1,
                },
            ],
            estimated_rows: Some(10),
            estimated_bytes: None,
            primary_key: vec![],
            foreign_keys: vec![],
        }
    }

    fn compile_single(
        env: EnvironmentTag,
        label: ClassificationLabel,
        col_name: &str,
        rule: ColumnRule,
    ) -> crate::error::Result<crate::compiler::CompiledTablePlan> {
        let table = sample_table();
        let policy = PolicySpec {
            id: "pol-1".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: env,
            tables: vec![TablePolicy {
                table: table.id.clone(),
                mode: TableMode::DeIdentify,
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                columns: vec![ColumnPolicy::new(col_name, rule)],
                row_rules: vec![],
                incremental: None,
                where_filter: None,
            }],
            subsetting: None,
            virtual_foreign_keys: Vec::new(),
        };
        let mut classifications = BTreeMap::new();
        classifications.insert(col_name.to_owned(), label);
        PolicyCompiler::compile(&policy, &table, &classifications)
    }

    fn parse_top_level_capture_group_indices(pattern: &str) -> Vec<usize> {
        let hir = regex_syntax::Parser::new()
            .parse(pattern)
            .expect("test pattern parses into HIR");
        collect_top_level_capture_group_indices(&hir)
    }

    #[test]
    fn top_level_capture_group_scanner_handles_escapes_classes_and_non_capturing() {
        assert_eq!(
            parse_top_level_capture_group_indices(r"^ProductId:([0-9]{3})-BuyerId:([0-9]{3})$"),
            vec![1, 2]
        );
        assert_eq!(
            parse_top_level_capture_group_indices(r"(?:ProductId:)([0-9]{3})\((a)\)[()]"),
            vec![1, 2]
        );
        assert_eq!(
            parse_top_level_capture_group_indices(r"(([a-z]+)-([0-9]+))-([A-Z]+)"),
            vec![1, 4]
        );
        assert_eq!(
            parse_top_level_capture_group_indices(r"(?i:prefix)-([0-9]+)"),
            vec![1]
        );
        assert_eq!(
            parse_top_level_capture_group_indices(r"^[a-z]+$"),
            Vec::<usize>::new()
        );
    }

    #[test]
    fn top_level_capture_group_hir_handles_extended_mode_comments_flags_and_classes() {
        // Brackets and parentheses inside `(?x)` comments must not desync capture detection.
        assert_eq!(
            parse_top_level_capture_group_indices("(?x)\n(\\d)\n# [\n(\\d{3}$)"),
            vec![1, 2]
        );
        assert_eq!(
            parse_top_level_capture_group_indices("(?x)\n# ( [ ] )\n([a-z]+)\n# (((\n([0-9]+)"),
            vec![1, 2]
        );
        // Scoped `(?x:...)` and `(?-x)` flag toggles.
        assert_eq!(
            parse_top_level_capture_group_indices("(?x:\n# [\n(\\d+)\n)#not-comment-([a-z]+)"),
            vec![1, 2]
        );
        assert_eq!(
            parse_top_level_capture_group_indices("(?x)(\\d+)\n# [\n(?-x)#([a-z]+)"),
            vec![1, 2]
        );
        // In Rust regex `(?x)` mode, `#` starts a comment even inside `[...]`; literal `#` must
        // be escaped as `[\#]`, while an unescaped `#` comments until newline inside the class.
        assert_eq!(
            parse_top_level_capture_group_indices("(?x)[\\#](\\d+) # [comment]\n([a-z]+)"),
            vec![1, 2]
        );
        assert_eq!(
            parse_top_level_capture_group_indices("(?x)[a # ([\n](\\d+)([a-z]+)"),
            vec![1, 2]
        );
        assert!(
            compile_and_inspect_regex_pattern(0, "(?x)[#](\\d+)").is_err(),
            "unescaped `#` inside `[...]` in `(?x)` mode comments out `]` and is invalid"
        );
        // Nested capture groups inside alternations and repetitions.
        assert_eq!(
            parse_top_level_capture_group_indices(r"(?:(([a-z]+)|([0-9]+))|([A-Z]+))+"),
            vec![1, 4]
        );
    }

    #[test]
    fn regex_mask_rejects_extended_mode_comment_bracket_group_count_mismatch() {
        let pattern = "(?x)\n(\\d)\n# [\n(\\d{3}$)";
        let (_compiled, top_level) =
            compile_and_inspect_regex_pattern(0, pattern).expect("extended pattern compiles");
        assert_eq!(top_level, vec![1, 2]);

        let mismatch = compile_single(
            EnvironmentTag::LowerEnv,
            ClassificationLabel::PhiDirect,
            "order_reference",
            ColumnRule::RegexMask {
                regex_rules: vec![RegexMaskRule {
                    pattern: pattern.to_owned(),
                    group_rules: vec![ColumnRule::Redact {
                        mask_char: 'X',
                        keep_last: 0,
                    }],
                }],
                replace_all: true,
                on_no_match: NoMatchFallback::Null,
            },
        );
        assert!(
            matches!(
                mismatch,
                Err(PolicyError::InvalidRule { ref reason, .. })
                    if reason.contains("has 2 top-level capture groups, but 1 group_rules were provided")
            ),
            "expected CaptureGroupCountMismatch (expected 2, actual 1), got {mismatch:?}"
        );
    }

    #[test]
    fn character_scramble_compiles_unkeyed_and_keyed_and_validates_key_rules() {
        let plan = compile_single(
            EnvironmentTag::LowerEnv,
            ClassificationLabel::PhiDirect,
            "order_reference",
            ColumnRule::CharacterScramble {
                preserve_case: true,
                consistent: false,
                key_ref: None,
                consistent_with: None,
            },
        )
        .expect("unkeyed character_scramble compiles in lower-env");
        assert!(plan.required_key_refs.is_empty());

        let keyed = compile_single(
            EnvironmentTag::LowerEnv,
            ClassificationLabel::PhiDirect,
            "order_reference",
            ColumnRule::CharacterScramble {
                preserve_case: false,
                consistent: true,
                key_ref: Some("scramble-key".to_owned()),
                consistent_with: None,
            },
        )
        .expect("keyed consistent character_scramble compiles");
        assert!(keyed.required_key_refs.contains("scramble-key"));

        let missing_key = compile_single(
            EnvironmentTag::LowerEnv,
            ClassificationLabel::PhiDirect,
            "order_reference",
            ColumnRule::CharacterScramble {
                preserve_case: true,
                consistent: true,
                key_ref: None,
                consistent_with: None,
            },
        );
        assert!(matches!(missing_key, Err(PolicyError::InvalidRule { .. })));

        let extra_key = compile_single(
            EnvironmentTag::LowerEnv,
            ClassificationLabel::PhiDirect,
            "order_reference",
            ColumnRule::CharacterScramble {
                preserve_case: true,
                consistent: false,
                key_ref: Some("unused-key".to_owned()),
                consistent_with: None,
            },
        );
        assert!(matches!(extra_key, Err(PolicyError::InvalidRule { .. })));

        let non_utf8 = compile_single(
            EnvironmentTag::ProdAnalytics,
            ClassificationLabel::Public,
            "total_amount",
            ColumnRule::CharacterScramble {
                preserve_case: true,
                consistent: false,
                key_ref: None,
                consistent_with: None,
            },
        );
        assert!(matches!(non_utf8, Err(PolicyError::InvalidRule { .. })));
    }

    #[test]
    #[expect(clippy::too_many_lines)]
    fn regex_mask_compiles_valid_rules_and_rejects_invalid_and_unsafe_configs() {
        let valid_rule = ColumnRule::RegexMask {
            regex_rules: vec![RegexMaskRule {
                pattern: r"^ProductId:([0-9]{3})-BuyerId:([0-9]{3})$".to_owned(),
                group_rules: vec![
                    ColumnRule::CharacterScramble {
                        preserve_case: true,
                        consistent: false,
                        key_ref: None,
                        consistent_with: None,
                    },
                    ColumnRule::Redact {
                        mask_char: '*',
                        keep_last: 0,
                    },
                ],
            }],
            replace_all: true,
            on_no_match: NoMatchFallback::Null,
        };
        let plan = compile_single(
            EnvironmentTag::LowerEnv,
            ClassificationLabel::PhiDirect,
            "order_reference",
            valid_rule,
        )
        .expect("valid regex_mask compiles in lower-env");
        assert!(plan.output_columns[0].nullable);

        // Invalid regex syntax
        let bad_syntax = compile_single(
            EnvironmentTag::ProdAnalytics,
            ClassificationLabel::Public,
            "order_reference",
            ColumnRule::RegexMask {
                regex_rules: vec![RegexMaskRule {
                    pattern: r"([0-9+".to_owned(),
                    group_rules: vec![ColumnRule::Null],
                }],
                replace_all: true,
                on_no_match: NoMatchFallback::Null,
            },
        );
        assert!(matches!(bad_syntax, Err(PolicyError::InvalidRule { .. })));

        // Named capture group rejected
        let named = compile_single(
            EnvironmentTag::ProdAnalytics,
            ClassificationLabel::Public,
            "order_reference",
            ColumnRule::RegexMask {
                regex_rules: vec![RegexMaskRule {
                    pattern: r"ProductId:(?P<id>[0-9]{3})".to_owned(),
                    group_rules: vec![ColumnRule::Null],
                }],
                replace_all: true,
                on_no_match: NoMatchFallback::Null,
            },
        );
        assert!(matches!(named, Err(PolicyError::InvalidRule { .. })));

        // Capture group count mismatch
        let mismatch = compile_single(
            EnvironmentTag::ProdAnalytics,
            ClassificationLabel::Public,
            "order_reference",
            ColumnRule::RegexMask {
                regex_rules: vec![RegexMaskRule {
                    pattern: r"^ProductId:([0-9]{3})-BuyerId:([0-9]{3})$".to_owned(),
                    group_rules: vec![ColumnRule::Null],
                }],
                replace_all: true,
                on_no_match: NoMatchFallback::Null,
            },
        );
        assert!(matches!(mismatch, Err(PolicyError::InvalidRule { .. })));

        // Nested json_mask rejected
        let nested_json = compile_single(
            EnvironmentTag::ProdAnalytics,
            ClassificationLabel::Public,
            "order_reference",
            ColumnRule::RegexMask {
                regex_rules: vec![RegexMaskRule {
                    pattern: r"([0-9]+)".to_owned(),
                    group_rules: vec![ColumnRule::JsonMask {
                        path_rules: vec![PathMaskRule {
                            path: "$.a".to_owned(),
                            rule: Box::new(ColumnRule::Null),
                        }],
                        on_parse_error: ParseErrorFallback::Null,
                    }],
                }],
                replace_all: true,
                on_no_match: NoMatchFallback::Null,
            },
        );
        assert!(matches!(nested_json, Err(PolicyError::InvalidRule { .. })));

        // Lower-env blocks on_no_match: Keep for phi.direct, free_text_possible_phi, secret
        for label in [
            ClassificationLabel::PhiDirect,
            ClassificationLabel::FreeTextPossiblePhi,
            ClassificationLabel::Secret,
        ] {
            let unsafe_keep = compile_single(
                EnvironmentTag::LowerEnv,
                label,
                "order_reference",
                ColumnRule::RegexMask {
                    regex_rules: vec![RegexMaskRule {
                        pattern: r"([0-9]+)".to_owned(),
                        group_rules: vec![ColumnRule::CharacterScramble {
                            preserve_case: true,
                            consistent: false,
                            key_ref: None,
                            consistent_with: None,
                        }],
                    }],
                    replace_all: true,
                    on_no_match: NoMatchFallback::Keep,
                },
            );
            assert!(
                matches!(unsafe_keep, Err(PolicyError::LowerEnvKeepForbidden { .. })),
                "expected lower-env to block on_no_match: keep for {label:?}"
            );
        }
    }

    #[test]
    fn lower_env_regex_mask_forbids_noise_on_sensitive_labels() {
        let small_noise = ColumnRule::Noise {
            mode: crate::model::NoiseMode::Multiplicative,
            scale: crate::model::FiniteF64::new(1e-20).expect("finite"),
            min: None,
            max: None,
            consistent: false,
            key_ref: None,
            preserve_nulls: true,
            consistent_with: None,
        };
        let rules = vec![RegexMaskRule {
            pattern: r"([0-9]+)".to_owned(),
            group_rules: vec![small_noise],
        }];

        for label in [
            ClassificationLabel::PhiDirect,
            ClassificationLabel::FreeTextPossiblePhi,
            ClassificationLabel::Secret,
        ] {
            assert_eq!(
                validate_lower_env_regex_sub_rule(label, 0, 0, SemiStructuredLeafAction::Noise),
                Err(RegexMaskValidationError::LowerEnvSubRuleForbidden {
                    label,
                    rule_index: 0,
                    group_index: 0,
                    action: SemiStructuredLeafAction::Noise,
                })
            );
            assert_eq!(
                validate_lower_env_regex_mask_rule(label, &rules, NoMatchFallback::Null),
                Err(RegexMaskValidationError::LowerEnvSubRuleForbidden {
                    label,
                    rule_index: 0,
                    group_index: 0,
                    action: SemiStructuredLeafAction::Noise,
                })
            );
        }

        for label in [
            ClassificationLabel::PhiQuasi,
            ClassificationLabel::Pii,
            ClassificationLabel::Confidential,
            ClassificationLabel::Public,
        ] {
            assert_eq!(
                validate_lower_env_regex_sub_rule(label, 0, 0, SemiStructuredLeafAction::Noise),
                Ok(())
            );
            assert_eq!(
                validate_lower_env_regex_mask_rule(label, &rules, NoMatchFallback::Null),
                Ok(())
            );
        }
    }

    #[test]
    fn find_and_replace_compiles_valid_rules_and_enforces_bounds_and_lower_env_guardrails() {
        // Valid literal rule on confidential column in lower-env
        let ok_literal = compile_single(
            EnvironmentTag::LowerEnv,
            ClassificationLabel::Confidential,
            "order_reference",
            ColumnRule::FindAndReplace {
                find: "prod.example.test".to_owned(),
                replace: "staging.example.test".to_owned(),
                use_regex: false,
            },
        );
        assert!(
            ok_literal.is_ok(),
            "literal find_and_replace should compile"
        );

        // Valid empty replace (deletion) and regex mode
        let ok_regex = compile_single(
            EnvironmentTag::LowerEnv,
            ClassificationLabel::Public,
            "order_reference",
            ColumnRule::FindAndReplace {
                find: r"order-\d+".to_owned(),
                replace: String::new(),
                use_regex: true,
            },
        );
        assert!(ok_regex.is_ok(), "regex find_and_replace should compile");

        // Empty find rejected
        let empty_find = compile_single(
            EnvironmentTag::ProdAnalytics,
            ClassificationLabel::Public,
            "order_reference",
            ColumnRule::FindAndReplace {
                find: String::new(),
                replace: "x".to_owned(),
                use_regex: false,
            },
        );
        assert!(matches!(empty_find, Err(PolicyError::InvalidRule { .. })));

        // Oversized regex pattern rejected
        let oversized = compile_single(
            EnvironmentTag::ProdAnalytics,
            ClassificationLabel::Public,
            "order_reference",
            ColumnRule::FindAndReplace {
                find: "a".repeat(MAX_REGEX_PATTERN_BYTES + 1),
                replace: "b".to_owned(),
                use_regex: true,
            },
        );
        assert!(matches!(oversized, Err(PolicyError::InvalidRule { .. })));

        // Non-UTF-8 column rejected
        let non_utf8 = compile_single(
            EnvironmentTag::ProdAnalytics,
            ClassificationLabel::Public,
            "total_amount",
            ColumnRule::FindAndReplace {
                find: "1".to_owned(),
                replace: "2".to_owned(),
                use_regex: false,
            },
        );
        assert!(matches!(non_utf8, Err(PolicyError::InvalidRule { .. })));

        // Lower-env blocks find_and_replace on phi.direct, free_text_possible_phi, and secret
        for label in [
            ClassificationLabel::PhiDirect,
            ClassificationLabel::FreeTextPossiblePhi,
            ClassificationLabel::Secret,
        ] {
            let blocked = compile_single(
                EnvironmentTag::LowerEnv,
                label,
                "order_reference",
                ColumnRule::FindAndReplace {
                    find: "prod".to_owned(),
                    replace: "stage".to_owned(),
                    use_regex: false,
                },
            );
            assert!(
                matches!(blocked, Err(PolicyError::LowerEnvKeepForbidden { .. })),
                "expected lower-env to forbid find_and_replace on {label:?}"
            );
        }
    }

    #[test]
    fn regex_group_leaf_rejects_integer_key() {
        assert_eq!(
            validate_regex_group_leaf_action(0, 1, SemiStructuredLeafAction::IntegerKey),
            Err(RegexMaskValidationError::NestedCompositeForbidden {
                rule_index: 0,
                group_index: 1,
                nested_action: "integer_key",
            })
        );
    }
}
