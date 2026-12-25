//! Shared stateless validation helpers for `regex_mask` rules.
//!
//! Both `unbak-policy` (`PolicyCompiler`) and `unbak-server` (API policy save, transform presets,
//! and preview validation) delegate regex rule bounds, linear-time `regex` compilation, top-level
//! unnamed capture-group analysis, nesting checks, and `lower-env` PHI/secret guardrails here so
//! there is a single source of truth.

use std::fmt;

use regex::{Regex, RegexBuilder};

use crate::compiler::MAX_LOWER_ENV_PHI_DIRECT_KEEP_LAST;
use crate::model::{ClassificationLabel, NoMatchFallback, RegexMaskRule};
use crate::semi_structured::SemiStructuredLeafAction;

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

    let top_level = find_top_level_capture_group_indices(pattern);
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

/// Linear-time scanner over an already-validated Rust `regex` pattern that returns the 1-based
/// capture-group indices of all top-level capturing groups (`(...)` not nested inside another
/// capturing group).
///
/// Properly handles backslash escapes (`\(`), character classes (`[...]`, including nested POSIX
/// classes and `]` as the first char), non-capturing groups (`(?:...)`), flag groups (`(?i:...)`),
/// and inline flags (`(?i)`).
#[must_use]
pub fn find_top_level_capture_group_indices(pattern: &str) -> Vec<usize> {
    let bytes = pattern.as_bytes();
    let mut i = 0_usize;
    let mut in_char_class = false;
    let mut char_class_depth = 0_usize;
    let mut char_class_start = false;
    // Stack tracking whether each open `(` is a capturing group (`true`) or non-capturing (`false`).
    let mut group_stack: Vec<bool> = Vec::new();
    let mut active_capture_depth = 0_usize;
    let mut next_capture_index = 1_usize;
    let mut top_level = Vec::new();

    while i < bytes.len() {
        let b = bytes[i];
        if b == b'\\' {
            // Skip escaped byte (if any).
            i = i.saturating_add(2);
            char_class_start = false;
            continue;
        }

        if in_char_class {
            if b == b']' && !char_class_start {
                if char_class_depth > 0 {
                    char_class_depth -= 1;
                } else {
                    in_char_class = false;
                }
            } else if b == b'[' {
                // Nested character class (Rust regex supports set intersection/union like `[a-z&&[^c]]`).
                char_class_depth += 1;
                char_class_start = true;
                i += 1;
                continue;
            } else if b == b'^' && char_class_start {
                // Negation `[^]` still allows `]` as the first literal character.
                i += 1;
                continue;
            }
            char_class_start = false;
            i += 1;
            continue;
        }

        match b {
            b'[' => {
                in_char_class = true;
                char_class_depth = 0;
                char_class_start = true;
                i += 1;
            }
            b'(' => {
                let is_capturing = bytes.get(i + 1) != Some(&b'?');
                group_stack.push(is_capturing);
                if is_capturing {
                    let group_idx = next_capture_index;
                    next_capture_index += 1;
                    if active_capture_depth == 0 {
                        top_level.push(group_idx);
                    }
                    active_capture_depth += 1;
                }
                i += 1;
            }
            b')' => {
                if let Some(was_capturing) = group_stack.pop()
                    && was_capturing
                {
                    active_capture_depth = active_capture_depth.saturating_sub(1);
                }
                i += 1;
            }
            _ => {
                i += 1;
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
    let forbidden = match label {
        ClassificationLabel::PhiDirect | ClassificationLabel::FreeTextPossiblePhi => match action {
            SemiStructuredLeafAction::Keep
            | SemiStructuredLeafAction::Cast
            | SemiStructuredLeafAction::Generalize => true,
            SemiStructuredLeafAction::Redact { keep_last } => {
                keep_last > MAX_LOWER_ENV_PHI_DIRECT_KEEP_LAST
            }
            _ => false,
        },
        ClassificationLabel::Secret => matches!(
            action,
            SemiStructuredLeafAction::Keep
                | SemiStructuredLeafAction::Cast
                | SemiStructuredLeafAction::Redact { .. }
                | SemiStructuredLeafAction::Generalize
        ),
        ClassificationLabel::PhiQuasi
        | ClassificationLabel::Pii
        | ClassificationLabel::Confidential
        | ClassificationLabel::Public => false,
    };

    if forbidden {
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
            }],
            subsetting: None,
        };
        let mut classifications = BTreeMap::new();
        classifications.insert(col_name.to_owned(), label);
        PolicyCompiler::compile(&policy, &table, &classifications)
    }

    #[test]
    fn top_level_capture_group_scanner_handles_escapes_classes_and_non_capturing() {
        assert_eq!(
            find_top_level_capture_group_indices(r"^ProductId:([0-9]{3})-BuyerId:([0-9]{3})$"),
            vec![1, 2]
        );
        assert_eq!(
            find_top_level_capture_group_indices(r"(?:ProductId:)([0-9]{3})\((a)\)[()]"),
            vec![1, 2]
        );
        assert_eq!(
            find_top_level_capture_group_indices(r"(([a-z]+)-([0-9]+))-([A-Z]+)"),
            vec![1, 4]
        );
        assert_eq!(
            find_top_level_capture_group_indices(r"(?i:prefix)-([0-9]+)"),
            vec![1]
        );
        assert_eq!(
            find_top_level_capture_group_indices(r"^[a-z]+$"),
            Vec::<usize>::new()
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
            },
        );
        assert!(matches!(non_utf8, Err(PolicyError::InvalidRule { .. })));
    }

    #[test]
    #[allow(clippy::too_many_lines)]
    fn regex_mask_compiles_valid_rules_and_rejects_invalid_and_unsafe_configs() {
        let valid_rule = ColumnRule::RegexMask {
            regex_rules: vec![RegexMaskRule {
                pattern: r"^ProductId:([0-9]{3})-BuyerId:([0-9]{3})$".to_owned(),
                group_rules: vec![
                    ColumnRule::CharacterScramble {
                        preserve_case: true,
                        consistent: false,
                        key_ref: None,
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
}
