//! Primary-key generator propagation across physical and virtual foreign keys.
//!
//! Deterministic, key-preserving rules ([`ColumnRule::Tokenize`],
//! [`ColumnRule::CharacterSubstitution`], and self-keyed consistent
//! [`ColumnRule::CharacterScramble`]) configured on a referenced parent column are propagated
//! transitively to referencing child foreign-key columns across all active row-emitting tables
//! ([`TableMode::DeIdentify`] and [`TableMode::Incremental`]), regardless of whether percentage
//! subsetting is configured.
//!
//! [`propagate_fk_diagnostics`] is the single shared propagation engine used by both
//! [`crate::PolicyCompiler`] (via `propagate_fk_rules`, which fails fast on the first conflict)
//! and control-plane privacy reporting (which surfaces all inherited, overridden, and conflicting
//! columns without short-circuiting).

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};

use unbak_core::{TableId, TableMeta};
use unbak_types::LogicalType;

use crate::error::{PolicyError, Result};
use crate::model::{ColumnRule, TableMode, TablePolicy, VirtualForeignKey};

/// Canonical representation of a deterministic, key-preserving column generator eligible for
/// automatic transitive propagation across foreign keys.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PropagatableGenerator {
    /// Deterministic HMAC-SHA256 tokenization (optionally format-preserving).
    ///
    /// `key_ref` may be `None` for unsaved draft policies that have not yet selected a key.
    Tokenize {
        /// Optional logical key identifier.
        key_ref: Option<String>,
        /// Preserve punctuation/length using digit/letter Feistel FPE when `true`.
        format_preserving: bool,
    },
    /// Deterministic, bijective cycle-walking Feistel FPE for integer keys over `[min, max]`.
    ///
    /// `key_ref` may be `None` for unsaved draft policies that have not yet selected a key.
    IntegerKey {
        /// Optional logical key identifier.
        key_ref: Option<String>,
        /// Optional inclusive lower bound (defaults to `1` when omitted).
        min: Option<i64>,
        /// Optional inclusive upper bound (defaults to the column's native integer maximum).
        max: Option<i64>,
    },
    /// Self-keyed deterministic character scramble (`consistent = true`, `consistent_with = None`).
    CharacterScramble {
        /// Preserve uppercase/lowercase letter casing when `true`.
        preserve_case: bool,
        /// Logical key identifier.
        key_ref: String,
    },
    /// Keyed monoalphabetic character substitution.
    CharacterSubstitution {
        /// Preserve uppercase/lowercase letter casing when `true`.
        preserve_case: bool,
        /// Logical key identifier.
        key_ref: String,
    },
}

impl PropagatableGenerator {
    /// Construct a canonical [`PropagatableGenerator::Tokenize`] generator, trimming and
    /// normalizing empty key references to `None`.
    #[must_use]
    pub fn tokenize(key_ref: Option<&str>, format_preserving: bool) -> Self {
        let key_ref = key_ref
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        Self::Tokenize {
            key_ref,
            format_preserving,
        }
    }

    /// Construct a canonical [`PropagatableGenerator::IntegerKey`] generator, trimming and
    /// normalizing empty key references to `None`.
    #[must_use]
    pub fn integer_key(key_ref: Option<&str>, min: Option<i64>, max: Option<i64>) -> Self {
        let key_ref = key_ref
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        Self::IntegerKey { key_ref, min, max }
    }

    /// Construct a canonical [`PropagatableGenerator::CharacterScramble`] generator if and only if
    /// it is self-keyed and consistent (`consistent == true`, non-empty `key_ref`, and empty
    /// `consistent_with`).
    #[must_use]
    pub fn character_scramble(
        preserve_case: bool,
        consistent: bool,
        key_ref: Option<&str>,
        consistent_with: Option<&str>,
    ) -> Option<Self> {
        if !consistent {
            return None;
        }
        let key_ref = key_ref.map(str::trim).filter(|s| !s.is_empty())?;
        let has_consistent_with = consistent_with
            .map(str::trim)
            .is_some_and(|s| !s.is_empty());
        if has_consistent_with {
            return None;
        }
        Some(Self::CharacterScramble {
            preserve_case,
            key_ref: key_ref.to_owned(),
        })
    }

    /// Construct a canonical [`PropagatableGenerator::CharacterSubstitution`] generator if and
    /// only if `key_ref` is non-empty after trimming.
    #[must_use]
    pub fn character_substitution(preserve_case: bool, key_ref: Option<&str>) -> Option<Self> {
        let key_ref = key_ref.map(str::trim).filter(|s| !s.is_empty())?;
        Some(Self::CharacterSubstitution {
            preserve_case,
            key_ref: key_ref.to_owned(),
        })
    }

    /// Extract a canonical [`PropagatableGenerator`] from a [`ColumnRule`] if eligible.
    #[must_use]
    pub fn from_column_rule(rule: &ColumnRule) -> Option<Self> {
        match rule {
            ColumnRule::Tokenize {
                key_ref,
                format_preserving,
            } => Some(Self::tokenize(Some(key_ref.as_str()), *format_preserving)),
            ColumnRule::IntegerKey { key_ref, min, max } => {
                Some(Self::integer_key(Some(key_ref.as_str()), *min, *max))
            }
            ColumnRule::CharacterScramble {
                preserve_case,
                consistent,
                key_ref,
                consistent_with,
            } => Self::character_scramble(
                *preserve_case,
                *consistent,
                key_ref.as_deref(),
                consistent_with.as_deref(),
            ),
            ColumnRule::CharacterSubstitution {
                key_ref,
                preserve_case,
            } => Self::character_substitution(*preserve_case, Some(key_ref.as_str())),
            _ => None,
        }
    }

    /// Convert this generator back into an executable [`ColumnRule`].
    #[must_use]
    pub fn to_column_rule(&self) -> ColumnRule {
        match self {
            Self::Tokenize {
                key_ref,
                format_preserving,
            } => ColumnRule::Tokenize {
                key_ref: key_ref.clone().unwrap_or_default(),
                format_preserving: *format_preserving,
            },
            Self::IntegerKey { key_ref, min, max } => ColumnRule::IntegerKey {
                key_ref: key_ref.clone().unwrap_or_default(),
                min: *min,
                max: *max,
            },
            Self::CharacterScramble {
                preserve_case,
                key_ref,
            } => ColumnRule::CharacterScramble {
                preserve_case: *preserve_case,
                consistent: true,
                key_ref: Some(key_ref.clone()),
                consistent_with: None,
            },
            Self::CharacterSubstitution {
                preserve_case,
                key_ref,
            } => ColumnRule::CharacterSubstitution {
                key_ref: key_ref.clone(),
                preserve_case: *preserve_case,
            },
        }
    }

    /// Logical key identifier configured on this generator, if present.
    #[must_use]
    pub fn key_ref(&self) -> Option<&str> {
        match self {
            Self::Tokenize { key_ref, .. } | Self::IntegerKey { key_ref, .. } => key_ref.as_deref(),
            Self::CharacterScramble { key_ref, .. }
            | Self::CharacterSubstitution { key_ref, .. } => Some(key_ref.as_str()),
        }
    }

    /// Snake-case rule label used in conflict diagnostic messages.
    #[must_use]
    pub const fn rule_label(&self) -> &'static str {
        match self {
            Self::Tokenize { .. } => "tokenize",
            Self::IntegerKey { .. } => "integer_key",
            Self::CharacterScramble { .. } => "character_scramble",
            Self::CharacterSubstitution { .. } => "character_substitution",
        }
    }
}

/// Input classification of a column's explicit rule for foreign-key propagation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FkColumnRuleState {
    /// Column passes values through unchanged (`keep`) and may inherit a parent generator.
    Keep,
    /// Column is dropped (`drop`) and excluded from propagation.
    Drop,
    /// Column has an explicit deterministic, key-preserving generator that propagates to children.
    Propagatable(PropagatableGenerator),
    /// Column has another explicit non-propagatable rule.
    Other {
        /// Snake-case rule label used in conflict diagnostics.
        label: String,
    },
}

impl FkColumnRuleState {
    /// Classify a [`ColumnRule`] into its propagation rule state.
    #[must_use]
    pub fn from_column_rule(rule: &ColumnRule) -> Self {
        match rule {
            ColumnRule::Keep => Self::Keep,
            ColumnRule::Drop => Self::Drop,
            other => PropagatableGenerator::from_column_rule(other).map_or_else(
                || Self::Other {
                    label: rule_kind_label(other).to_owned(),
                },
                Self::Propagatable,
            ),
        }
    }
}

/// Column entry supplied to [`propagate_fk_diagnostics`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FkPropagationColumn {
    /// Column name within its table.
    pub name: String,
    /// Explicit rule state for propagation.
    pub rule: FkColumnRuleState,
    /// When `true`, explicitly detaches this child column from parent FK propagation.
    pub fk_override: bool,
}

/// Table entry supplied to [`propagate_fk_diagnostics`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FkPropagationTable {
    /// Qualified table identifier.
    pub table: TableId,
    /// Table processing mode; only row-emitting tables ([`TableMode::DeIdentify`] and
    /// [`TableMode::Incremental`]) participate in propagation.
    pub mode: TableMode,
    /// Explicitly allow-listed columns on this table (deny-by-default).
    pub columns: Vec<FkPropagationColumn>,
}

/// Directed foreign-key edge from a referencing child table to a referenced parent table.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FkPropagationEdge {
    /// Referencing child table.
    pub child_table: TableId,
    /// Referenced parent table.
    pub parent_table: TableId,
    /// Foreign-key (or virtual foreign-key) constraint name.
    pub constraint_name: String,
    /// `true` for policy-scoped virtual foreign keys; `false` for catalog physical foreign keys.
    pub is_virtual: bool,
    /// Positional `(child_column, parent_column)` pairs.
    pub column_pairs: Vec<(String, String)>,
}

/// Input-neutral policy graph supplied to [`propagate_fk_diagnostics`].
#[derive(Debug, Clone, Default)]
pub struct FkPropagationInput {
    /// All tables configured in the policy (filtered to row-emitting tables via
    /// [`TableMode::emits_source_rows`] internally).
    pub tables: Vec<FkPropagationTable>,
    /// Candidate physical and virtual foreign-key edges (filtered to active tables and minus
    /// `cycle_break_edges` internally).
    pub edges: Vec<FkPropagationEdge>,
    /// Cycle-break `(child_table, constraint_name)` pairs excluded from propagation.
    pub cycle_break_edges: BTreeSet<(TableId, String)>,
}

/// Specific reason a foreign-key propagation conflict was detected.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FkPropagationConflict {
    /// Multiple foreign-key paths supplied incompatible generators for the same child column.
    Diamond {
        /// First parent table that supplied a generator.
        first_parent_table: TableId,
        /// First parent column that supplied a generator.
        first_parent_column: String,
        /// Second parent table that supplied a conflicting generator.
        second_parent_table: TableId,
        /// Second parent column that supplied a conflicting generator.
        second_parent_column: String,
    },
    /// An unflagged child column declared an explicit rule incompatible with its parent generator.
    ExplicitRule {
        /// Label of the child column's explicit rule (for example `"null"` or `"tokenize"`).
        child_rule_label: String,
        /// Label of the propagated parent generator (for example `"tokenize"`).
        parent_rule_label: String,
    },
}

/// Diagnostic status for a child column touched by foreign-key propagation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FkPropagationStatus {
    /// Child column inherits the parent's deterministic generator (from `Keep` or an identical
    /// explicit rule).
    Inherited,
    /// Child column explicitly opted out via `fk_override = true`.
    Overridden,
    /// Child column encountered a diamond or explicit child-rule conflict.
    Conflict(FkPropagationConflict),
}

/// Diagnostic outcome recorded for a referencing child column during FK propagation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FkPropagationOutcome {
    /// Resolution status (`Inherited`, `Overridden`, or `Conflict`).
    pub status: FkPropagationStatus,
    /// Root parent table where the propagated generator originates.
    pub source_table: TableId,
    /// Root parent column where the propagated generator originates.
    pub source_column: String,
    /// Foreign-key (or virtual foreign-key) constraint name along which the rule arrived.
    pub constraint_name: String,
    /// Whether the direct incoming foreign-key edge is a policy-scoped virtual foreign key.
    pub is_virtual: bool,
    /// Deterministic generator from the root parent column.
    pub generator: PropagatableGenerator,
}

/// Complete non-short-circuiting diagnostic output of [`propagate_fk_diagnostics`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct FkPropagationDiagnostics {
    /// Per-column diagnostic outcomes keyed by `(child_table, child_column)`.
    pub outcomes: BTreeMap<(TableId, String), FkPropagationOutcome>,
    /// Keys of conflicting columns in first-detection order.
    pub conflict_order: Vec<(TableId, String)>,
}

/// Resolved foreign-key inheritance provenance recorded for a child column during compilation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedFkInheritance {
    /// Root parent table where the propagated generator originates.
    pub source_table: TableId,
    /// Root parent column where the propagated generator originates.
    pub source_column: String,
    /// Foreign-key constraint (or virtual foreign-key) name along which the rule arrived.
    pub constraint_name: String,
    /// Whether the direct incoming foreign-key edge is a policy-scoped virtual foreign key.
    pub is_virtual: bool,
    /// Effective deterministic rule propagated to the child column.
    pub rule: ColumnRule,
}

/// Output of the multi-table foreign-key propagation pass.
#[derive(Debug, Clone)]
pub(crate) struct FkPropagationResult {
    /// Effective table policies with propagated rules applied to inherited child columns.
    pub effective_tables: BTreeMap<TableId, TablePolicy>,
    /// Resolved inheritance provenance keyed by `(child_table, child_column)`.
    pub inheritance: BTreeMap<(TableId, String), ResolvedFkInheritance>,
}

struct ColumnNode<'a> {
    table: &'a TableId,
    column: &'a str,
    col: &'a FkPropagationColumn,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct PropagatedOriginRef<'a> {
    source_node: usize,
    generator: &'a PropagatableGenerator,
}

struct OutgoingEdge<'a> {
    child_node: usize,
    edge: &'a FkPropagationEdge,
}

enum NodeStatus<'a> {
    Inherited,
    Overridden,
    DiamondConflict {
        first_source_node: usize,
        second_source_node: usize,
    },
    ExplicitRuleConflict {
        child_rule_label: &'a str,
        parent_rule_label: &'static str,
    },
}

struct NodeOutcome<'a> {
    status: NodeStatus<'a>,
    source_node: usize,
    edge: &'a FkPropagationEdge,
    generator: &'a PropagatableGenerator,
}

struct PropagationState<'a> {
    nodes: Vec<ColumnNode<'a>>,
    active_origin: Vec<Option<PropagatedOriginRef<'a>>>,
    resolved_gen: Vec<Option<&'a PropagatableGenerator>>,
    outcomes: Vec<Option<NodeOutcome<'a>>>,
    conflict_order_nodes: Vec<usize>,
    worklist: VecDeque<usize>,
    in_queue: Vec<bool>,
}

/// Run the shared linear worklist foreign-key propagation engine without short-circuiting.
///
/// Filters `input.tables` to active row-emitting tables ([`TableMode::emits_source_rows`]),
/// filters `input.edges` to edges between active tables minus `input.cycle_break_edges`, indexes
/// outgoing edges by parent column in input order, seeds propagatable generators in `BTreeMap`
/// order, and drains a deterministic FIFO worklist in linear time while recording every
/// `Inherited`, `Overridden`, and `Conflict` outcome.
#[must_use]
pub fn propagate_fk_diagnostics(input: &FkPropagationInput) -> FkPropagationDiagnostics {
    let mut active_tables: BTreeMap<&TableId, BTreeMap<&str, &FkPropagationColumn>> =
        BTreeMap::new();
    for table in &input.tables {
        if !table.mode.emits_source_rows() {
            continue;
        }
        let cols = table.columns.iter().map(|c| (c.name.as_str(), c)).collect();
        active_tables.insert(&table.table, cols);
    }

    let cycle_break_refs: HashSet<(&TableId, &str)> = input
        .cycle_break_edges
        .iter()
        .map(|(table, constraint)| (table, constraint.as_str()))
        .collect();

    let total_cols: usize = active_tables.values().map(BTreeMap::len).sum();
    let mut nodes = Vec::with_capacity(total_cols);
    let mut node_index: HashMap<(&TableId, &str), usize> = HashMap::with_capacity(total_cols);
    for (table, cols) in &active_tables {
        for (column, col) in cols {
            let idx = nodes.len();
            nodes.push(ColumnNode { table, column, col });
            node_index.insert((table, column), idx);
        }
    }

    let num_nodes = nodes.len();
    let mut adjacency: Vec<Vec<OutgoingEdge<'_>>> = (0..num_nodes).map(|_| Vec::new()).collect();
    let mut has_active_edge = false;
    for edge in &input.edges {
        if !active_tables.contains_key(&edge.child_table)
            || !active_tables.contains_key(&edge.parent_table)
            || cycle_break_refs.contains(&(&edge.child_table, edge.constraint_name.as_str()))
        {
            continue;
        }
        has_active_edge = true;
        for (child_col, parent_col) in &edge.column_pairs {
            let Some(&parent_node) = node_index.get(&(&edge.parent_table, parent_col.as_str()))
            else {
                continue;
            };
            let Some(&child_node) = node_index.get(&(&edge.child_table, child_col.as_str())) else {
                // Deny-by-default (ADR 0006): never auto-add unlisted columns.
                continue;
            };
            if matches!(nodes[child_node].col.rule, FkColumnRuleState::Drop) {
                continue;
            }
            adjacency[parent_node].push(OutgoingEdge { child_node, edge });
        }
    }

    if !has_active_edge {
        return FkPropagationDiagnostics::default();
    }

    let mut state = PropagationState {
        nodes,
        active_origin: vec![None; num_nodes],
        resolved_gen: vec![None; num_nodes],
        outcomes: (0..num_nodes).map(|_| None).collect(),
        conflict_order_nodes: Vec::new(),
        worklist: VecDeque::new(),
        in_queue: vec![false; num_nodes],
    };

    for node_id in 0..num_nodes {
        if let FkColumnRuleState::Propagatable(generator) = &state.nodes[node_id].col.rule {
            state.active_origin[node_id] = Some(PropagatedOriginRef {
                source_node: node_id,
                generator,
            });
            state.worklist.push_back(node_id);
            state.in_queue[node_id] = true;
        }
    }

    while let Some(parent_node) = state.worklist.pop_front() {
        state.in_queue[parent_node] = false;
        let Some(parent_origin) = state.active_origin[parent_node] else {
            continue;
        };
        for outgoing in &adjacency[parent_node] {
            apply_diagnostic_edge(outgoing, parent_origin, &mut state);
        }
    }

    materialize_diagnostics(&state)
}

fn apply_diagnostic_edge<'a>(
    outgoing: &OutgoingEdge<'a>,
    parent_origin: PropagatedOriginRef<'a>,
    state: &mut PropagationState<'a>,
) {
    let child_node = outgoing.child_node;
    let child_col_entry = state.nodes[child_node].col;
    if matches!(child_col_entry.rule, FkColumnRuleState::Drop) {
        return;
    }

    if child_col_entry.fk_override {
        if state.outcomes[child_node].is_none() {
            state.outcomes[child_node] = Some(NodeOutcome {
                status: NodeStatus::Overridden,
                source_node: parent_origin.source_node,
                edge: outgoing.edge,
                generator: parent_origin.generator,
            });
        }
        return;
    }

    if let Some(prev_gen) = state.resolved_gen[child_node] {
        if prev_gen != parent_origin.generator
            && let Some(entry) = state.outcomes[child_node].as_mut()
            && !matches!(
                entry.status,
                NodeStatus::DiamondConflict { .. } | NodeStatus::ExplicitRuleConflict { .. }
            )
        {
            entry.status = NodeStatus::DiamondConflict {
                first_source_node: entry.source_node,
                second_source_node: parent_origin.source_node,
            };
            state.conflict_order_nodes.push(child_node);
        }
        return;
    }

    let status = match &child_col_entry.rule {
        FkColumnRuleState::Keep => NodeStatus::Inherited,
        FkColumnRuleState::Propagatable(child_gen) if child_gen == parent_origin.generator => {
            NodeStatus::Inherited
        }
        FkColumnRuleState::Propagatable(child_gen) => NodeStatus::ExplicitRuleConflict {
            child_rule_label: child_gen.rule_label(),
            parent_rule_label: parent_origin.generator.rule_label(),
        },
        FkColumnRuleState::Other { label } => NodeStatus::ExplicitRuleConflict {
            child_rule_label: label.as_str(),
            parent_rule_label: parent_origin.generator.rule_label(),
        },
        FkColumnRuleState::Drop => return,
    };

    if matches!(status, NodeStatus::Inherited) {
        let origin_changed = state.active_origin[child_node] != Some(parent_origin);
        state.active_origin[child_node] = Some(parent_origin);
        if origin_changed && !state.in_queue[child_node] {
            state.worklist.push_back(child_node);
            state.in_queue[child_node] = true;
        }
    } else {
        state.conflict_order_nodes.push(child_node);
    }
    state.resolved_gen[child_node] = Some(parent_origin.generator);
    state.outcomes[child_node] = Some(NodeOutcome {
        status,
        source_node: parent_origin.source_node,
        edge: outgoing.edge,
        generator: parent_origin.generator,
    });
}

fn materialize_diagnostics(state: &PropagationState<'_>) -> FkPropagationDiagnostics {
    let mut outcomes = BTreeMap::new();
    for (node_id, maybe_outcome) in state.outcomes.iter().enumerate() {
        let Some(outcome) = maybe_outcome else {
            continue;
        };
        let node = &state.nodes[node_id];
        let source = &state.nodes[outcome.source_node];
        let status = match outcome.status {
            NodeStatus::Inherited => FkPropagationStatus::Inherited,
            NodeStatus::Overridden => FkPropagationStatus::Overridden,
            NodeStatus::DiamondConflict {
                first_source_node,
                second_source_node,
            } => {
                let first = &state.nodes[first_source_node];
                let second = &state.nodes[second_source_node];
                FkPropagationStatus::Conflict(FkPropagationConflict::Diamond {
                    first_parent_table: first.table.clone(),
                    first_parent_column: first.column.to_owned(),
                    second_parent_table: second.table.clone(),
                    second_parent_column: second.column.to_owned(),
                })
            }
            NodeStatus::ExplicitRuleConflict {
                child_rule_label,
                parent_rule_label,
            } => FkPropagationStatus::Conflict(FkPropagationConflict::ExplicitRule {
                child_rule_label: child_rule_label.to_owned(),
                parent_rule_label: parent_rule_label.to_owned(),
            }),
        };
        outcomes.insert(
            (node.table.clone(), node.column.to_owned()),
            FkPropagationOutcome {
                status,
                source_table: source.table.clone(),
                source_column: source.column.to_owned(),
                constraint_name: outcome.edge.constraint_name.clone(),
                is_virtual: outcome.edge.is_virtual,
                generator: outcome.generator.clone(),
            },
        );
    }

    let conflict_order = state
        .conflict_order_nodes
        .iter()
        .map(|&node_id| {
            let node = &state.nodes[node_id];
            (node.table.clone(), node.column.to_owned())
        })
        .collect();

    FkPropagationDiagnostics {
        outcomes,
        conflict_order,
    }
}

/// Resolve the native inclusive integer maximum for a [`LogicalType`] supported by
/// [`ColumnRule::IntegerKey`].
#[must_use]
fn integer_key_native_max(logical_type: &LogicalType) -> Option<i64> {
    match logical_type {
        LogicalType::Int8 => Some(i64::from(i8::MAX)),
        LogicalType::Int16 => Some(i64::from(i16::MAX)),
        LogicalType::Int32 => Some(i64::from(i32::MAX)),
        LogicalType::Int64 => Some(i64::MAX),
        LogicalType::UInt8 => Some(i64::from(u8::MAX)),
        _ => None,
    }
}

/// Classify a [`ColumnRule`] into its propagation rule state, materializing effective
/// `[min, max]` bounds for [`ColumnRule::IntegerKey`] from the catalog column's native integer
/// width so cross-width FKs (e.g. `Int32` PK with omitted `max` -> `Int64` FK) either inherit
/// the parent's explicit upper bound or report a conflict instead of silently diverging at runtime.
fn column_rule_state_with_catalog(
    rule: &ColumnRule,
    catalog_table: Option<&TableMeta>,
    column_name: &str,
) -> FkColumnRuleState {
    if let ColumnRule::IntegerKey { key_ref, min, max } = rule {
        let type_max = catalog_table
            .and_then(|meta| meta.columns.iter().find(|c| c.name == column_name))
            .and_then(|col| integer_key_native_max(&col.logical_type));
        let eff_min = Some(min.unwrap_or(1));
        let eff_max = max.or(type_max);
        return FkColumnRuleState::Propagatable(PropagatableGenerator::integer_key(
            Some(key_ref.as_str()),
            eff_min,
            eff_max,
        ));
    }
    FkColumnRuleState::from_column_rule(rule)
}

/// Propagate deterministic primary-key generators across all active row-emitting tables
/// ([`TableMode::DeIdentify`] and [`TableMode::Incremental`]).
///
/// # Errors
/// Returns [`PolicyError::DiamondForeignKeyConflict`] if multiple FK paths supply conflicting
/// generators for the same unflagged child column, or [`PolicyError::ForeignKeyRuleConflict`] if
/// an unflagged child column declares an explicit rule incompatible with its parent generator.
pub(crate) fn propagate_fk_rules(
    policy_tables: &BTreeMap<TableId, &TablePolicy>,
    catalog_map: &BTreeMap<TableId, &TableMeta>,
    virtual_foreign_keys: &[&VirtualForeignKey],
    cycle_break_set: &BTreeSet<(&TableId, &str)>,
) -> Result<FkPropagationResult> {
    let tables = policy_tables
        .iter()
        .map(|(table_id, tp)| {
            let catalog_table = catalog_map.get(table_id).copied();
            FkPropagationTable {
                table: table_id.clone(),
                mode: tp.mode,
                columns: tp
                    .columns
                    .iter()
                    .map(|col| FkPropagationColumn {
                        name: col.name.clone(),
                        rule: column_rule_state_with_catalog(&col.rule, catalog_table, &col.name),
                        fk_override: col.fk_override,
                    })
                    .collect(),
            }
        })
        .collect();

    let mut edges = Vec::new();
    for meta in catalog_map.values() {
        for fk in &meta.foreign_keys {
            edges.push(FkPropagationEdge {
                child_table: meta.id.clone(),
                parent_table: fk.referenced_table.clone(),
                constraint_name: fk.name.clone(),
                is_virtual: false,
                column_pairs: fk
                    .columns
                    .iter()
                    .zip(&fk.referenced_columns)
                    .map(|(c, p)| (c.clone(), p.clone()))
                    .collect(),
            });
        }
    }
    for vfk in virtual_foreign_keys {
        edges.push(FkPropagationEdge {
            child_table: vfk.child_table.clone(),
            parent_table: vfk.parent_table.clone(),
            constraint_name: vfk.name.clone(),
            is_virtual: true,
            column_pairs: vfk
                .child_columns
                .iter()
                .zip(&vfk.parent_columns)
                .map(|(c, p)| (c.clone(), p.clone()))
                .collect(),
        });
    }

    let cycle_break_edges = cycle_break_set
        .iter()
        .map(|(table_id, name)| ((*table_id).clone(), (*name).to_owned()))
        .collect();

    let diagnostics = propagate_fk_diagnostics(&FkPropagationInput {
        tables,
        edges,
        cycle_break_edges,
    });

    if let Some(first_key) = diagnostics.conflict_order.first()
        && let Some(outcome) = diagnostics.outcomes.get(first_key)
        && let FkPropagationStatus::Conflict(conflict) = &outcome.status
    {
        return Err(conflict_to_policy_error(
            &first_key.0,
            &first_key.1,
            outcome,
            conflict,
        ));
    }

    let mut effective_tables: BTreeMap<TableId, TablePolicy> = policy_tables
        .iter()
        .map(|(id, tp)| (id.clone(), (*tp).clone()))
        .collect();
    let inheritance =
        apply_inherited_outcomes(diagnostics.outcomes, policy_tables, &mut effective_tables);

    Ok(FkPropagationResult {
        effective_tables,
        inheritance,
    })
}

fn apply_inherited_outcomes(
    outcomes: BTreeMap<(TableId, String), FkPropagationOutcome>,
    policy_tables: &BTreeMap<TableId, &TablePolicy>,
    effective_tables: &mut BTreeMap<TableId, TablePolicy>,
) -> BTreeMap<(TableId, String), ResolvedFkInheritance> {
    let mut inheritance: BTreeMap<(TableId, String), ResolvedFkInheritance> = BTreeMap::new();
    let mut current_table: Option<TableId> = None;
    let mut current_col_indices: HashMap<&str, usize> = HashMap::new();

    for ((child_table, child_col), outcome) in outcomes {
        if outcome.status != FkPropagationStatus::Inherited {
            continue;
        }
        let rule = outcome.generator.to_column_rule();
        if current_table.as_ref() != Some(&child_table) {
            current_col_indices.clear();
            if let Some(orig_tp) = policy_tables.get(&child_table) {
                current_col_indices.reserve(orig_tp.columns.len());
                for (idx, col) in orig_tp.columns.iter().enumerate() {
                    current_col_indices.entry(col.name.as_str()).or_insert(idx);
                }
            }
            current_table = Some(child_table.clone());
        }
        if let Some(&col_idx) = current_col_indices.get(child_col.as_str())
            && let Some(tp) = effective_tables.get_mut(&child_table)
            && let Some(col_policy) = tp.columns.get_mut(col_idx)
            && col_policy.rule == ColumnRule::Keep
        {
            col_policy.rule = rule.clone();
        }
        inheritance.insert(
            (child_table, child_col),
            ResolvedFkInheritance {
                source_table: outcome.source_table,
                source_column: outcome.source_column,
                constraint_name: outcome.constraint_name,
                is_virtual: outcome.is_virtual,
                rule,
            },
        );
    }

    inheritance
}

fn conflict_to_policy_error(
    child_table: &TableId,
    child_column: &str,
    outcome: &FkPropagationOutcome,
    conflict: &FkPropagationConflict,
) -> PolicyError {
    match conflict {
        FkPropagationConflict::Diamond {
            first_parent_table,
            first_parent_column,
            second_parent_table,
            second_parent_column,
        } => PolicyError::DiamondForeignKeyConflict {
            child_table: child_table.to_string().into_boxed_str(),
            child_column: child_column.into(),
            first_parent_table: first_parent_table.to_string().into_boxed_str(),
            first_parent_column: first_parent_column.clone().into_boxed_str(),
            second_parent_table: second_parent_table.to_string().into_boxed_str(),
            second_parent_column: second_parent_column.clone().into_boxed_str(),
        },
        FkPropagationConflict::ExplicitRule {
            child_rule_label,
            parent_rule_label,
        } => PolicyError::ForeignKeyRuleConflict {
            parent_table: outcome.source_table.to_string().into_boxed_str(),
            parent_column: outcome.source_column.clone().into_boxed_str(),
            child_table: child_table.to_string().into_boxed_str(),
            child_column: child_column.into(),
            constraint_name: outcome.constraint_name.clone().into_boxed_str(),
            reason: format!(
                "child rule `{child_rule_label}` does not match propagated parent rule `{parent_rule_label}`",
            )
            .into_boxed_str(),
        },
    }
}

const fn rule_kind_label(rule: &ColumnRule) -> &'static str {
    match rule {
        ColumnRule::Keep => "keep",
        ColumnRule::Drop => "drop",
        ColumnRule::Null => "null",
        ColumnRule::Redact { .. } => "redact",
        ColumnRule::CharacterScramble { .. } => "character_scramble",
        ColumnRule::CharacterSubstitution { .. } => "character_substitution",
        ColumnRule::Tokenize { .. } => "tokenize",
        ColumnRule::IntegerKey { .. } => "integer_key",
        ColumnRule::Fake { .. } => "fake",
        ColumnRule::DateShift { .. } => "date_shift",
        ColumnRule::Generalize { .. } => "generalize",
        ColumnRule::Cast(_) => "cast",
        ColumnRule::JsonMask { .. } => "json_mask",
        ColumnRule::XmlMask { .. } => "xml_mask",
        ColumnRule::HtmlMask { .. } => "html_mask",
        ColumnRule::CsvMask { .. } => "csv_mask",
        ColumnRule::RegexMask { .. } => "regex_mask",
        ColumnRule::FindAndReplace { .. } => "find_and_replace",
        ColumnRule::Noise { .. } => "noise",
        ColumnRule::Constant { .. } => "constant",
        ColumnRule::Categorical { .. } => "categorical",
        ColumnRule::CustomCategorical { .. } => "custom_categorical",
        ColumnRule::SequentialInteger { .. } => "sequential_integer",
        ColumnRule::RandomNumber { .. } => "random_number",
        ColumnRule::RandomBoolean { .. } => "random_boolean",
        ColumnRule::RandomTimestamp { .. } => "random_timestamp",
        ColumnRule::Continuous { .. } => "continuous",
        ColumnRule::Template { .. } => "template",
        ColumnRule::Algebraic { .. } => "algebraic",
        ColumnRule::CrossTableSum { .. } => "cross_table_sum",
        ColumnRule::EventTimestamps { .. } => "event_timestamps",
        ColumnRule::Geo { .. } => "geo",
        ColumnRule::ArrayMap { .. } => "array_map",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn col(name: &str, rule: FkColumnRuleState, fk_override: bool) -> FkPropagationColumn {
        FkPropagationColumn {
            name: name.to_owned(),
            rule,
            fk_override,
        }
    }

    fn edge(
        child_table: &TableId,
        parent_table: &TableId,
        constraint_name: &str,
        is_virtual: bool,
        pairs: &[(&str, &str)],
    ) -> FkPropagationEdge {
        FkPropagationEdge {
            child_table: child_table.clone(),
            parent_table: parent_table.clone(),
            constraint_name: constraint_name.to_owned(),
            is_virtual,
            column_pairs: pairs
                .iter()
                .map(|(c, p)| ((*c).to_owned(), (*p).to_owned()))
                .collect(),
        }
    }

    fn table(
        id: &TableId,
        mode: TableMode,
        columns: Vec<FkPropagationColumn>,
    ) -> FkPropagationTable {
        FkPropagationTable {
            table: id.clone(),
            mode,
            columns,
        }
    }

    fn diagnostic_fixture_tables(
        gen_a: &PropagatableGenerator,
        gen_b: &PropagatableGenerator,
    ) -> Vec<FkPropagationTable> {
        let parent_a = TableId::new("dbo", "parent_a");
        let parent_b = TableId::new("dbo", "parent_b");
        let child = TableId::new("dbo", "child");
        let grandchild = TableId::new("dbo", "grandchild");
        let truncated = TableId::new("dbo", "truncated");

        vec![
            table(
                &parent_a,
                TableMode::DeIdentify,
                vec![col(
                    "id",
                    FkColumnRuleState::Propagatable(gen_a.clone()),
                    false,
                )],
            ),
            table(
                &parent_b,
                TableMode::DeIdentify,
                vec![col(
                    "id",
                    FkColumnRuleState::Propagatable(gen_b.clone()),
                    false,
                )],
            ),
            table(
                &child,
                TableMode::DeIdentify,
                vec![
                    col("inherited_id", FkColumnRuleState::Keep, false),
                    col(
                        "overridden_id",
                        FkColumnRuleState::Other {
                            label: "null".to_owned(),
                        },
                        true,
                    ),
                    col(
                        "explicit_conflict_id",
                        FkColumnRuleState::Other {
                            label: "redact".to_owned(),
                        },
                        false,
                    ),
                    col("diamond_id", FkColumnRuleState::Keep, false),
                    col("dropped_id", FkColumnRuleState::Drop, false),
                    col("broken_cycle_id", FkColumnRuleState::Keep, false),
                ],
            ),
            table(
                &grandchild,
                TableMode::DeIdentify,
                vec![col("gc_inherited_id", FkColumnRuleState::Keep, false)],
            ),
            table(
                &truncated,
                TableMode::Truncate,
                vec![col("parent_a_id", FkColumnRuleState::Keep, false)],
            ),
        ]
    }

    fn diagnostic_fixture_edges() -> Vec<FkPropagationEdge> {
        let parent_a = TableId::new("dbo", "parent_a");
        let parent_b = TableId::new("dbo", "parent_b");
        let child = TableId::new("dbo", "child");
        let grandchild = TableId::new("dbo", "grandchild");
        let truncated = TableId::new("dbo", "truncated");

        vec![
            edge(
                &child,
                &parent_a,
                "fk_child_inherited",
                false,
                &[
                    ("inherited_id", "id"),
                    ("dropped_id", "id"),
                    ("unlisted_id", "id"),
                ],
            ),
            edge(
                &child,
                &parent_a,
                "vfk_child_overridden",
                true,
                &[("overridden_id", "id")],
            ),
            edge(
                &child,
                &parent_a,
                "fk_child_explicit_conflict",
                false,
                &[("explicit_conflict_id", "id")],
            ),
            edge(
                &child,
                &parent_a,
                "fk_diamond_a",
                false,
                &[("diamond_id", "id")],
            ),
            edge(
                &child,
                &parent_b,
                "fk_diamond_b",
                false,
                &[("diamond_id", "id")],
            ),
            edge(
                &child,
                &parent_a,
                "fk_cycle_break",
                false,
                &[("broken_cycle_id", "id")],
            ),
            edge(
                &grandchild,
                &child,
                "fk_grandchild_child",
                false,
                &[("gc_inherited_id", "inherited_id")],
            ),
            edge(
                &truncated,
                &parent_a,
                "fk_truncated_parent",
                false,
                &[("parent_a_id", "id")],
            ),
        ]
    }

    fn diagnostic_fixture_input(
        gen_a: &PropagatableGenerator,
        gen_b: &PropagatableGenerator,
    ) -> FkPropagationInput {
        let child = TableId::new("dbo", "child");
        FkPropagationInput {
            tables: diagnostic_fixture_tables(gen_a, gen_b),
            edges: diagnostic_fixture_edges(),
            cycle_break_edges: BTreeSet::from([(child, "fk_cycle_break".to_owned())]),
        }
    }

    #[test]
    fn diagnostics_collects_all_outcomes_without_short_circuiting() {
        let parent_a = TableId::new("dbo", "parent_a");
        let parent_b = TableId::new("dbo", "parent_b");
        let child = TableId::new("dbo", "child");
        let grandchild = TableId::new("dbo", "grandchild");
        let truncated = TableId::new("dbo", "truncated");

        let gen_a = PropagatableGenerator::tokenize(Some("key_a"), true);
        let gen_b = PropagatableGenerator::character_scramble(false, true, Some("key_b"), None)
            .expect("self-keyed consistent scramble");

        let diag = propagate_fk_diagnostics(&diagnostic_fixture_input(&gen_a, &gen_b));

        let inherited = &diag.outcomes[&(child.clone(), "inherited_id".to_owned())];
        assert_eq!(inherited.status, FkPropagationStatus::Inherited);
        assert_eq!(inherited.source_table, parent_a);
        assert_eq!(inherited.generator, gen_a);

        let transitive = &diag.outcomes[&(grandchild, "gc_inherited_id".to_owned())];
        assert_eq!(transitive.status, FkPropagationStatus::Inherited);
        assert_eq!(transitive.source_table, parent_a);
        assert_eq!(transitive.source_column, "id");
        assert_eq!(transitive.generator, gen_a);

        let overridden = &diag.outcomes[&(child.clone(), "overridden_id".to_owned())];
        assert_eq!(overridden.status, FkPropagationStatus::Overridden);
        assert!(overridden.is_virtual);

        let explicit = &diag.outcomes[&(child.clone(), "explicit_conflict_id".to_owned())];
        assert_eq!(
            explicit.status,
            FkPropagationStatus::Conflict(FkPropagationConflict::ExplicitRule {
                child_rule_label: "redact".to_owned(),
                parent_rule_label: "tokenize".to_owned(),
            })
        );

        let diamond = &diag.outcomes[&(child.clone(), "diamond_id".to_owned())];
        assert_eq!(
            diamond.status,
            FkPropagationStatus::Conflict(FkPropagationConflict::Diamond {
                first_parent_table: parent_a,
                first_parent_column: "id".to_owned(),
                second_parent_table: parent_b,
                second_parent_column: "id".to_owned(),
            })
        );

        assert_eq!(
            diag.conflict_order,
            vec![
                (child.clone(), "explicit_conflict_id".to_owned()),
                (child.clone(), "diamond_id".to_owned()),
            ]
        );

        assert!(
            !diag
                .outcomes
                .contains_key(&(child.clone(), "dropped_id".to_owned()))
        );
        assert!(
            !diag
                .outcomes
                .contains_key(&(child.clone(), "unlisted_id".to_owned()))
        );
        assert!(
            !diag
                .outcomes
                .contains_key(&(child, "broken_cycle_id".to_owned()))
        );
        assert!(
            !diag
                .outcomes
                .contains_key(&(truncated, "parent_a_id".to_owned()))
        );
    }

    #[test]
    fn draft_tokenize_without_key_propagates_and_non_self_keyed_scramble_is_ineligible() {
        let parent = TableId::new("dbo", "parent");
        let child = TableId::new("dbo", "child");

        assert!(
            PropagatableGenerator::character_scramble(true, true, Some("k"), Some("other_col"))
                .is_none()
        );
        assert!(PropagatableGenerator::character_scramble(true, false, Some("k"), None).is_none());
        assert!(PropagatableGenerator::character_scramble(true, true, Some("  "), None).is_none());

        let draft_tok = PropagatableGenerator::tokenize(Some("  "), false);
        assert_eq!(draft_tok.key_ref(), None);

        let input = FkPropagationInput {
            tables: vec![
                FkPropagationTable {
                    table: parent.clone(),
                    mode: TableMode::DeIdentify,
                    columns: vec![col(
                        "id",
                        FkColumnRuleState::Propagatable(draft_tok.clone()),
                        false,
                    )],
                },
                FkPropagationTable {
                    table: child.clone(),
                    mode: TableMode::DeIdentify,
                    columns: vec![col("parent_id", FkColumnRuleState::Keep, false)],
                },
            ],
            edges: vec![FkPropagationEdge {
                child_table: child.clone(),
                parent_table: parent,
                constraint_name: "fk_child_parent".to_owned(),
                is_virtual: false,
                column_pairs: vec![("parent_id".to_owned(), "id".to_owned())],
            }],
            cycle_break_edges: BTreeSet::new(),
        };

        let diag = propagate_fk_diagnostics(&input);
        let outcome = &diag.outcomes[&(child, "parent_id".to_owned())];
        assert_eq!(outcome.status, FkPropagationStatus::Inherited);
        assert_eq!(outcome.generator, draft_tok);
    }

    #[test]
    fn incremental_tables_participate_in_diagnostics_and_non_emitting_modes_remain_excluded() {
        let parent = TableId::new("dbo", "patients");
        let child = TableId::new("dbo", "encounters");
        let preserved = TableId::new("dbo", "audit_archive");
        let generator = PropagatableGenerator::tokenize(Some("patient_key"), true);

        let input = FkPropagationInput {
            tables: vec![
                table(
                    &parent,
                    TableMode::Incremental,
                    vec![col(
                        "patient_id",
                        FkColumnRuleState::Propagatable(generator.clone()),
                        false,
                    )],
                ),
                table(
                    &child,
                    TableMode::Incremental,
                    vec![col("patient_id", FkColumnRuleState::Keep, false)],
                ),
                table(
                    &preserved,
                    TableMode::PreserveDestination,
                    vec![col("patient_id", FkColumnRuleState::Keep, false)],
                ),
            ],
            edges: vec![
                edge(
                    &child,
                    &parent,
                    "fk_encounters_patients",
                    false,
                    &[("patient_id", "patient_id")],
                ),
                edge(
                    &preserved,
                    &parent,
                    "fk_archive_patients",
                    false,
                    &[("patient_id", "patient_id")],
                ),
            ],
            cycle_break_edges: BTreeSet::new(),
        };

        let diag = propagate_fk_diagnostics(&input);
        let outcome = &diag.outcomes[&(child, "patient_id".to_owned())];
        assert_eq!(outcome.status, FkPropagationStatus::Inherited);
        assert_eq!(outcome.source_table, parent);
        assert_eq!(outcome.generator, generator);
        assert!(
            !diag
                .outcomes
                .contains_key(&(preserved, "patient_id".to_owned()))
        );
    }

    #[test]
    fn propagatable_generator_from_column_rule_handles_whitespace() {
        let blank_key = ColumnRule::CharacterScramble {
            preserve_case: true,
            consistent: true,
            key_ref: Some("   ".to_owned()),
            consistent_with: None,
        };
        assert!(PropagatableGenerator::from_column_rule(&blank_key).is_none());

        let blank_consistent_with = ColumnRule::CharacterScramble {
            preserve_case: true,
            consistent: true,
            key_ref: Some("k1".to_owned()),
            consistent_with: Some("   ".to_owned()),
        };
        assert!(PropagatableGenerator::from_column_rule(&blank_consistent_with).is_some());
    }

    #[test]
    fn deep_reverse_ordered_chain_propagates_root_origin_transitively() {
        let depth = 250;
        let generator = PropagatableGenerator::tokenize(Some("root_key"), true);
        let mut tables = Vec::with_capacity(depth);
        for idx in 0..depth {
            let rule = if idx == 0 {
                FkColumnRuleState::Propagatable(generator.clone())
            } else {
                FkColumnRuleState::Keep
            };
            tables.push(table(
                &TableId::new("dbo", format!("t_{idx:03}")),
                TableMode::DeIdentify,
                vec![col("id", rule, false)],
            ));
        }

        // Reverse edge order: worst-case for naive fixed-point loops.
        let mut edges = Vec::with_capacity(depth - 1);
        for idx in (1..depth).rev() {
            edges.push(edge(
                &TableId::new("dbo", format!("t_{idx:03}")),
                &TableId::new("dbo", format!("t_{:03}", idx - 1)),
                &format!("fk_{idx:03}"),
                false,
                &[("id", "id")],
            ));
        }

        let diag = propagate_fk_diagnostics(&FkPropagationInput {
            tables,
            edges,
            cycle_break_edges: BTreeSet::new(),
        });

        assert_eq!(diag.outcomes.len(), depth - 1);
        assert_eq!(diag.conflict_order, Vec::new());
        let root = TableId::new("dbo", "t_000");
        for idx in 1..depth {
            let key = (TableId::new("dbo", format!("t_{idx:03}")), "id".to_owned());
            let outcome = &diag.outcomes[&key];
            assert_eq!(outcome.status, FkPropagationStatus::Inherited);
            assert_eq!(outcome.source_table, root);
            assert_eq!(outcome.source_column, "id");
            assert_eq!(outcome.generator, generator);
        }
    }

    #[test]
    fn unbroken_cycles_and_self_loops_terminate_cleanly() {
        let a = TableId::new("dbo", "cycle_a");
        let b = TableId::new("dbo", "cycle_b");
        let c = TableId::new("dbo", "cycle_c");
        let generator = PropagatableGenerator::tokenize(Some("cycle_key"), false);

        let input = FkPropagationInput {
            tables: vec![
                table(
                    &a,
                    TableMode::DeIdentify,
                    vec![col(
                        "id",
                        FkColumnRuleState::Propagatable(generator.clone()),
                        false,
                    )],
                ),
                table(
                    &b,
                    TableMode::DeIdentify,
                    vec![col("id", FkColumnRuleState::Keep, false)],
                ),
                table(
                    &c,
                    TableMode::DeIdentify,
                    vec![col("id", FkColumnRuleState::Keep, false)],
                ),
            ],
            edges: vec![
                edge(&b, &a, "fk_b_a", false, &[("id", "id")]),
                edge(&c, &b, "fk_c_b", false, &[("id", "id")]),
                edge(&a, &c, "fk_a_c", false, &[("id", "id")]),
                edge(&a, &a, "fk_a_self", false, &[("id", "id")]),
            ],
            cycle_break_edges: BTreeSet::new(),
        };

        let diag = propagate_fk_diagnostics(&input);
        assert_eq!(diag.conflict_order, Vec::new());
        for tbl in [&a, &b, &c] {
            let outcome = &diag.outcomes[&(tbl.clone(), "id".to_owned())];
            assert_eq!(outcome.status, FkPropagationStatus::Inherited);
            assert_eq!(outcome.source_table, a);
            assert_eq!(outcome.source_column, "id");
            assert_eq!(outcome.generator, generator);
        }
    }

    #[test]
    fn diamond_conflicts_preserve_deterministic_first_parent_attribution_and_order() {
        let p1 = TableId::new("dbo", "alpha_parent");
        let p2 = TableId::new("dbo", "beta_parent");
        let child = TableId::new("dbo", "child");
        let gen1 = PropagatableGenerator::tokenize(Some("key_alpha"), false);
        let gen2 = PropagatableGenerator::tokenize(Some("key_beta"), false);

        let input = FkPropagationInput {
            tables: vec![
                table(
                    &p2,
                    TableMode::DeIdentify,
                    vec![col(
                        "id",
                        FkColumnRuleState::Propagatable(gen2.clone()),
                        false,
                    )],
                ),
                table(
                    &p1,
                    TableMode::DeIdentify,
                    vec![col(
                        "id",
                        FkColumnRuleState::Propagatable(gen1.clone()),
                        false,
                    )],
                ),
                table(
                    &child,
                    TableMode::DeIdentify,
                    vec![
                        col("col_first", FkColumnRuleState::Keep, false),
                        col("col_second", FkColumnRuleState::Keep, false),
                    ],
                ),
            ],
            edges: vec![
                edge(
                    &child,
                    &p1,
                    "fk_p1",
                    false,
                    &[("col_first", "id"), ("col_second", "id")],
                ),
                edge(
                    &child,
                    &p2,
                    "fk_p2",
                    false,
                    &[("col_first", "id"), ("col_second", "id")],
                ),
            ],
            cycle_break_edges: BTreeSet::new(),
        };

        let diag = propagate_fk_diagnostics(&input);
        assert_eq!(
            diag.conflict_order,
            vec![
                (child.clone(), "col_first".to_owned()),
                (child.clone(), "col_second".to_owned()),
            ]
        );
        for col_name in ["col_first", "col_second"] {
            let outcome = &diag.outcomes[&(child.clone(), col_name.to_owned())];
            assert_eq!(outcome.source_table, p1);
            assert_eq!(outcome.generator, gen1);
            assert_eq!(
                outcome.status,
                FkPropagationStatus::Conflict(FkPropagationConflict::Diamond {
                    first_parent_table: p1.clone(),
                    first_parent_column: "id".to_owned(),
                    second_parent_table: p2.clone(),
                    second_parent_column: "id".to_owned(),
                })
            );
        }
    }

    fn build_wide_table_fixture(
        parent_id: &TableId,
        child_id: &TableId,
        filler_count: usize,
        fk_count: usize,
        parent_rule: &ColumnRule,
    ) -> (TablePolicy, TablePolicy, TableMeta, TableMeta) {
        use crate::model::ColumnPolicy;
        use unbak_core::{ColumnMeta, ForeignKeyMeta};
        use unbak_types::{LogicalType, NativeType};

        let make_col_policy = |name: String, rule: ColumnRule| ColumnPolicy {
            name,
            output_name: None,
            rule,
            fk_override: false,
            entity_override: None,
            comment: None,
        };
        let make_col_meta = |name: String, ordinal: usize, is_primary_key: bool| ColumnMeta {
            name,
            ordinal: u32::try_from(ordinal).expect("ordinal fits u32"),
            native_type: NativeType::new("bigint"),
            logical_type: LogicalType::Int64,
            nullable: false,
            is_primary_key,
        };

        let mut parent_cols = Vec::with_capacity(fk_count);
        let mut parent_meta_cols = Vec::with_capacity(fk_count);
        let mut child_cols = Vec::with_capacity(filler_count + fk_count);
        let mut child_meta_cols = Vec::with_capacity(filler_count + fk_count);
        let mut fk_child_cols = Vec::with_capacity(fk_count);
        let mut fk_parent_cols = Vec::with_capacity(fk_count);

        for idx in 0..filler_count {
            let name = format!("attr_{idx:03}");
            child_cols.push(make_col_policy(name.clone(), ColumnRule::Keep));
            child_meta_cols.push(make_col_meta(name, idx, false));
        }

        for idx in 0..fk_count {
            let p_name = format!("pk_{idx:02}");
            let c_name = format!("fk_{idx:02}");
            parent_cols.push(make_col_policy(p_name.clone(), parent_rule.clone()));
            parent_meta_cols.push(make_col_meta(p_name.clone(), idx, idx == 0));
            child_cols.push(make_col_policy(c_name.clone(), ColumnRule::Keep));
            child_meta_cols.push(make_col_meta(c_name.clone(), filler_count + idx, false));
            fk_child_cols.push(c_name);
            fk_parent_cols.push(p_name);
        }

        let make_table_policy = |table: &TableId, columns| TablePolicy {
            table: table.clone(),
            mode: TableMode::DeIdentify,
            incremental: None,
            entity_binding: None,
            extra_entity_keys: BTreeMap::new(),
            columns,
            row_rules: vec![],
            where_filter: None,
        };

        let parent_tp = make_table_policy(parent_id, parent_cols);
        let child_tp = make_table_policy(child_id, child_cols);
        let parent_meta = TableMeta {
            id: parent_id.clone(),
            columns: parent_meta_cols,
            primary_key: vec!["pk_00".to_owned()],
            foreign_keys: vec![],
            estimated_rows: None,
            estimated_bytes: None,
        };
        let child_meta = TableMeta {
            id: child_id.clone(),
            columns: child_meta_cols,
            primary_key: vec![],
            foreign_keys: vec![ForeignKeyMeta {
                name: "fk_child_wide_parent".to_owned(),
                columns: fk_child_cols,
                referenced_table: parent_id.clone(),
                referenced_columns: fk_parent_cols,
            }],
            estimated_rows: None,
            estimated_bytes: None,
        };
        (parent_tp, child_tp, parent_meta, child_meta)
    }

    #[test]
    fn wide_table_propagate_fk_rules_updates_all_inherited_columns_via_index_map() {
        let parent_id = TableId::new("dbo", "parent_wide");
        let child_id = TableId::new("dbo", "child_wide");
        let fk_count = 64usize;
        let filler_count = 200usize;
        let parent_rule = ColumnRule::Tokenize {
            key_ref: "wide_key".to_owned(),
            format_preserving: true,
        };

        let (parent_tp, child_tp, parent_meta, child_meta) =
            build_wide_table_fixture(&parent_id, &child_id, filler_count, fk_count, &parent_rule);

        let policy_tables = BTreeMap::from([
            (parent_id.clone(), &parent_tp),
            (child_id.clone(), &child_tp),
        ]);
        let catalog_map = BTreeMap::from([
            (parent_id.clone(), &parent_meta),
            (child_id.clone(), &child_meta),
        ]);

        let res = propagate_fk_rules(&policy_tables, &catalog_map, &[], &BTreeSet::new())
            .expect("wide table propagation should succeed");

        assert_eq!(res.inheritance.len(), fk_count);
        let eff_child = &res.effective_tables[&child_id];
        for col in eff_child.columns.iter().take(filler_count) {
            assert_eq!(col.rule, ColumnRule::Keep);
        }
        for col in eff_child.columns.iter().skip(filler_count) {
            assert_eq!(col.rule, parent_rule);
        }
    }

    #[test]
    fn integer_key_propagates_transitively_with_bounds() {
        let patients = TableId::new("public", "patients");
        let encounters = TableId::new("public", "encounters");
        let claims = TableId::new("public", "claims");

        let parent_gen = PropagatableGenerator::integer_key(
            Some("patient-pk-key-v1"),
            Some(100_000),
            Some(999_999),
        );

        let diag = propagate_fk_diagnostics(&FkPropagationInput {
            tables: vec![
                FkPropagationTable {
                    table: patients.clone(),
                    mode: TableMode::DeIdentify,
                    columns: vec![col(
                        "patient_id",
                        FkColumnRuleState::Propagatable(parent_gen.clone()),
                        false,
                    )],
                },
                FkPropagationTable {
                    table: encounters.clone(),
                    mode: TableMode::DeIdentify,
                    columns: vec![col("patient_id", FkColumnRuleState::Keep, false)],
                },
                FkPropagationTable {
                    table: claims.clone(),
                    mode: TableMode::DeIdentify,
                    columns: vec![col("patient_id", FkColumnRuleState::Keep, false)],
                },
            ],
            edges: vec![
                edge(
                    &encounters,
                    &patients,
                    "fk_encounters_patient",
                    false,
                    &[("patient_id", "patient_id")],
                ),
                edge(
                    &claims,
                    &encounters,
                    "fk_claims_encounter_patient",
                    true,
                    &[("patient_id", "patient_id")],
                ),
            ],
            cycle_break_edges: BTreeSet::new(),
        });

        assert_eq!(diag.conflict_order.len(), 0);
        assert_eq!(diag.outcomes.len(), 2);
        for target in [&encounters, &claims] {
            let outcome = diag
                .outcomes
                .get(&(target.clone(), "patient_id".to_owned()))
                .expect("transitive integer_key outcome");
            assert_eq!(outcome.status, FkPropagationStatus::Inherited);
            assert_eq!(outcome.generator, parent_gen);
            assert_eq!(outcome.source_table, patients);
            assert_eq!(outcome.source_column, "patient_id");
            assert_eq!(
                outcome.generator.to_column_rule(),
                ColumnRule::IntegerKey {
                    key_ref: "patient-pk-key-v1".to_owned(),
                    min: Some(100_000),
                    max: Some(999_999),
                }
            );
        }
    }

    #[test]
    fn integer_key_detects_bound_conflicts() {
        let patients = TableId::new("public", "patients");
        let encounters = TableId::new("public", "encounters");

        let parent_gen = PropagatableGenerator::integer_key(
            Some("patient-pk-key-v1"),
            Some(100_000),
            Some(999_999),
        );
        // Mismatched bounds on child without fk_override must report a conflict.
        let conflicting_gen = PropagatableGenerator::integer_key(
            Some("patient-pk-key-v1"),
            Some(100_000),
            Some(500_000),
        );
        let conflict_diag = propagate_fk_diagnostics(&FkPropagationInput {
            tables: vec![
                FkPropagationTable {
                    table: patients.clone(),
                    mode: TableMode::DeIdentify,
                    columns: vec![col(
                        "patient_id",
                        FkColumnRuleState::Propagatable(parent_gen),
                        false,
                    )],
                },
                FkPropagationTable {
                    table: encounters.clone(),
                    mode: TableMode::DeIdentify,
                    columns: vec![col(
                        "patient_id",
                        FkColumnRuleState::Propagatable(conflicting_gen),
                        false,
                    )],
                },
            ],
            edges: vec![edge(
                &encounters,
                &patients,
                "fk_encounters_patient",
                false,
                &[("patient_id", "patient_id")],
            )],
            cycle_break_edges: BTreeSet::new(),
        });

        assert_eq!(conflict_diag.conflict_order.len(), 1);
        let conflict_outcome = conflict_diag
            .outcomes
            .get(&(encounters, "patient_id".to_owned()))
            .expect("conflict outcome");
        assert_eq!(
            conflict_outcome.status,
            FkPropagationStatus::Conflict(FkPropagationConflict::ExplicitRule {
                child_rule_label: "integer_key".to_owned(),
                parent_rule_label: "integer_key".to_owned(),
            })
        );
    }

    #[test]
    fn integer_key_cross_width_fk_materializes_parent_bounds_and_catches_mismatch() {
        use unbak_core::{ColumnMeta, ForeignKeyMeta};
        use unbak_types::NativeType;

        use crate::model::ColumnPolicy;

        let patients = TableId::new("public", "patients");
        let orders = TableId::new("public", "orders");
        let make_tp = |table: &TableId, col_name: &str, rule: ColumnRule| TablePolicy {
            table: table.clone(),
            mode: TableMode::DeIdentify,
            incremental: None,
            entity_binding: None,
            extra_entity_keys: BTreeMap::new(),
            columns: vec![ColumnPolicy {
                name: col_name.to_owned(),
                output_name: None,
                rule,
                fk_override: false,
                entity_override: None,
                comment: None,
            }],
            row_rules: vec![],
            where_filter: None,
        };
        let make_col = |name: &str, native: &str, logical_type, is_primary_key| ColumnMeta {
            name: name.to_owned(),
            ordinal: 0,
            native_type: NativeType::new(native),
            logical_type,
            nullable: false,
            is_primary_key,
        };
        let parent_meta = TableMeta {
            id: patients.clone(),
            columns: vec![make_col("id", "int4", LogicalType::Int32, true)],
            primary_key: vec!["id".to_owned()],
            foreign_keys: vec![],
            estimated_rows: None,
            estimated_bytes: None,
        };
        let child_meta = TableMeta {
            id: orders.clone(),
            columns: vec![make_col("patient_id", "int8", LogicalType::Int64, false)],
            primary_key: vec![],
            foreign_keys: vec![ForeignKeyMeta {
                name: "fk_orders_patient".to_owned(),
                columns: vec!["patient_id".to_owned()],
                referenced_table: patients.clone(),
                referenced_columns: vec!["id".to_owned()],
            }],
            estimated_rows: None,
            estimated_bytes: None,
        };
        let catalog_map = BTreeMap::from([
            (patients.clone(), &parent_meta),
            (orders.clone(), &child_meta),
        ]);
        let parent_tp = make_tp(
            &patients,
            "id",
            ColumnRule::IntegerKey {
                key_ref: "k1".to_owned(),
                min: None,
                max: None,
            },
        );
        let run = |child_rule| {
            let child_tp = make_tp(&orders, "patient_id", child_rule);
            let policy_tables =
                BTreeMap::from([(patients.clone(), &parent_tp), (orders.clone(), &child_tp)]);
            propagate_fk_rules(&policy_tables, &catalog_map, &[], &BTreeSet::new())
        };

        // 1. Int32 PK (max: None) -> Int64 FK (Keep): inherits materialized max = i32::MAX.
        let res = run(ColumnRule::Keep).expect("cross-width Keep inheritance succeeds");
        assert_eq!(
            res.effective_tables[&orders].columns[0].rule,
            ColumnRule::IntegerKey {
                key_ref: "k1".to_owned(),
                min: Some(1),
                max: Some(i64::from(i32::MAX)),
            }
        );

        // 2. Int32 PK (max: None) -> Int64 FK (explicit max: None): effective max differs -> conflict.
        assert!(matches!(
            run(ColumnRule::IntegerKey {
                key_ref: "k1".to_owned(),
                min: None,
                max: None,
            }),
            Err(PolicyError::ForeignKeyRuleConflict { .. })
        ));

        // 3. Int32 PK (max: None) -> Int64 FK (explicit min: 1, max: i32::MAX): matching bounds pass.
        assert!(
            run(ColumnRule::IntegerKey {
                key_ref: "k1".to_owned(),
                min: Some(1),
                max: Some(i64::from(i32::MAX)),
            })
            .is_ok()
        );
    }

    #[test]
    fn character_substitution_propagates_from_parent_pk_to_child_fk() {
        let parent_id = TableId::new("dbo", "customers");
        let child_id = TableId::new("dbo", "orders");
        let parent_rule = ColumnRule::CharacterSubstitution {
            key_ref: "customer-id-key".to_owned(),
            preserve_case: true,
        };

        let (parent_tp, child_tp, parent_meta, child_meta) =
            build_wide_table_fixture(&parent_id, &child_id, 1, 1, &parent_rule);

        let policy_tables = BTreeMap::from([
            (parent_id.clone(), &parent_tp),
            (child_id.clone(), &child_tp),
        ]);
        let catalog_map = BTreeMap::from([
            (parent_id.clone(), &parent_meta),
            (child_id.clone(), &child_meta),
        ]);

        let res = propagate_fk_rules(&policy_tables, &catalog_map, &[], &BTreeSet::new())
            .expect("character_substitution FK propagation should succeed");

        assert_eq!(res.inheritance.len(), 1);
        let inherited = &res.inheritance[&(child_id.clone(), "fk_00".to_owned())];
        assert_eq!(inherited.source_table, parent_id);
        assert_eq!(inherited.source_column, "pk_00");
        assert_eq!(inherited.rule, parent_rule);
        let eff_child = &res.effective_tables[&child_id];
        assert_eq!(eff_child.columns[1].rule, parent_rule);
    }

    #[test]
    fn character_substitution_blank_key_is_not_propagatable() {
        let blank_key = ColumnRule::CharacterSubstitution {
            key_ref: "   ".to_owned(),
            preserve_case: true,
        };
        assert_eq!(PropagatableGenerator::from_column_rule(&blank_key), None);

        let valid = ColumnRule::CharacterSubstitution {
            key_ref: "customer-id-key".to_owned(),
            preserve_case: false,
        };
        let generator = PropagatableGenerator::from_column_rule(&valid)
            .expect("non-empty key_ref should be propagatable");
        assert_eq!(generator.rule_label(), "character_substitution");
        assert_eq!(generator.key_ref(), Some("customer-id-key"));
        assert_eq!(generator.to_column_rule(), valid);
    }
}
