//! Compiled single-pass path trie automaton for `JSONPath` and `XPath` masking rules.
//!
//! Partitions ordered rules at compile time into minimal contiguous dependency epochs so every
//! cross-node structural hazard preserves exact sequential rule semantics, then compiles each
//! epoch into a fused trie automaton evaluated in one DOM traversal per epoch using reusable,
//! zeroized scratch buffers on [`crate::composite_string::SemiStructuredScratch`].

use std::collections::HashMap;

use serde_json::Value;
use unbak_policy::{
    JsonPath, JsonPathSegment, XPath, XPathAxis, XPathNodeTest, XPathPredicate, XPathStep,
};
use zeroize::{Zeroize, ZeroizeOnDrop};

use crate::composite_string::RowTransformCtx;
use crate::error::Result;
use crate::semi_structured::{
    CompiledLeafRule, LeafMutation, TraversalBudget, XmlElement, XmlNode,
    element_matches_predicate, mutate_json_leaf, mutate_xml_attributes, mutate_xml_element_leaf,
};

const SMALL_TRANSITION_LIMIT: usize = 8;

/// Adaptive string-keyed transition table: linear scan for small fanout (`<= 8`),
/// hash lookup for larger fanout (up to `MAX_PATH_RULES = 64`).
enum NameTransitions<V> {
    Empty,
    Small(Vec<(String, V)>),
    Map(HashMap<String, V>),
}

impl<V> NameTransitions<V> {
    const fn new() -> Self {
        Self::Empty
    }

    fn is_empty(&self) -> bool {
        match self {
            Self::Empty => true,
            Self::Small(v) => v.is_empty(),
            Self::Map(m) => m.is_empty(),
        }
    }

    fn len(&self) -> usize {
        match self {
            Self::Empty => 0,
            Self::Small(v) => v.len(),
            Self::Map(m) => m.len(),
        }
    }

    fn get(&self, key: &str) -> Option<&V> {
        match self {
            Self::Empty => None,
            Self::Small(entries) => entries.iter().find(|(k, _)| k == key).map(|(_, v)| v),
            Self::Map(map) => map.get(key),
        }
    }

    fn get_with_case(&self, key: &str, case_insensitive: bool) -> Option<&V> {
        if !case_insensitive || !key.bytes().any(|b| b.is_ascii_uppercase()) {
            return self.get(key);
        }
        let lowered = key.to_ascii_lowercase();
        self.get(&lowered)
    }

    fn get_or_insert_with<F: FnOnce() -> V>(&mut self, key: &str, f: F) -> &mut V {
        let should_promote = match self {
            Self::Small(entries) => {
                entries.len() >= SMALL_TRANSITION_LIMIT && !entries.iter().any(|(k, _)| k == key)
            }
            Self::Empty | Self::Map(_) => false,
        };
        if should_promote && let Self::Small(entries) = self {
            let mut map = HashMap::with_capacity(entries.len() + 1);
            for (k, v) in std::mem::take(entries) {
                map.insert(k, v);
            }
            *self = Self::Map(map);
        }

        match self {
            Self::Empty => {
                *self = Self::Small(vec![(key.to_owned(), f())]);
                match self {
                    Self::Small(entries) => &mut entries[0].1,
                    _ => unreachable!(),
                }
            }
            Self::Small(entries) => {
                if let Some(pos) = entries.iter().position(|(k, _)| k == key) {
                    return &mut entries[pos].1;
                }
                entries.push((key.to_owned(), f()));
                let last = entries.len() - 1;
                &mut entries[last].1
            }
            Self::Map(map) => map.entry(key.to_owned()).or_insert_with(f),
        }
    }

    fn for_each(&self, mut f: impl FnMut(&str, &V)) {
        match self {
            Self::Empty => {}
            Self::Small(entries) => {
                for (k, v) in entries {
                    f(k.as_str(), v);
                }
            }
            Self::Map(map) => {
                for (k, v) in map {
                    f(k.as_str(), v);
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Reusable zeroized per-batch scratch buffers
// ---------------------------------------------------------------------------

#[derive(Default, Clone, Copy, Zeroize)]
pub(crate) struct ActiveState {
    pub(crate) state: u32,
    pub(crate) mult: usize,
}

#[derive(Default, Clone, Copy, Zeroize)]
pub(crate) struct MatchedJsonTerminal {
    pub(crate) rule_idx: u32,
    pub(crate) mult: usize,
    pub(crate) leaf_only: bool,
}

#[derive(Default, Clone, Copy, Zeroize)]
pub(crate) struct MatchedXmlTerminal {
    pub(crate) rule_idx: u32,
    pub(crate) mult: usize,
    pub(crate) terminal_idx: u32,
}

/// Reusable scratch buffers for single-pass JSON and XML trie automaton execution.
/// Automatically zeroized on drop as part of [`crate::composite_string::SemiStructuredScratch`].
#[derive(Default, Zeroize, ZeroizeOnDrop)]
pub(crate) struct PathAutomatonScratch {
    pub(crate) active_states: Vec<ActiveState>,
    pub(crate) json_terminals: Vec<MatchedJsonTerminal>,
    pub(crate) xml_terminals: Vec<MatchedXmlTerminal>,
    pub(crate) xml_name_ordinals: Vec<usize>,
    pub(crate) json_removed_keys: Vec<String>,
    pub(crate) json_target_indices: Vec<usize>,
}

fn merge_active_states(states: &mut Vec<ActiveState>, start: usize) {
    let len = states.len().saturating_sub(start);
    if len <= 1 {
        return;
    }
    if len == 2 {
        if states[start].state == states[start + 1].state {
            states[start].mult = states[start].mult.saturating_add(states[start + 1].mult);
            states.pop();
        }
        return;
    }
    states[start..].sort_unstable_by_key(|a| a.state);
    let mut write = start;
    for read in (start + 1)..states.len() {
        if states[read].state == states[write].state {
            states[write].mult = states[write].mult.saturating_add(states[read].mult);
        } else {
            write += 1;
            states[write] = states[read];
        }
    }
    states.truncate(write + 1);
}

fn sum_active_mult(states: &[ActiveState]) -> usize {
    states
        .iter()
        .fold(0_usize, |acc, s| acc.saturating_add(s.mult))
}

// ---------------------------------------------------------------------------
// Compiled JSON path trie automaton
// ---------------------------------------------------------------------------

pub(crate) struct CompiledJsonPlan {
    pub(crate) rules: Vec<CompiledLeafRule>,
    pub(crate) epochs: Vec<CompiledJsonEpoch>,
}

pub(crate) struct CompiledJsonEpoch {
    states: Vec<JsonTrieState>,
}

struct JsonTerminal {
    rule_idx: u32,
    leaf_only: bool,
}

struct JsonTrieState {
    fields: NameTransitions<u32>,
    indices: Vec<(usize, u32)>,
    wildcard: Option<u32>,
    is_self_loop: bool,
    recursive_hub: Option<u32>,
    terminals: Vec<JsonTerminal>,
}

impl JsonTrieState {
    const fn new(is_self_loop: bool) -> Self {
        Self {
            fields: NameTransitions::new(),
            indices: Vec::new(),
            wildcard: None,
            is_self_loop,
            recursive_hub: None,
            terminals: Vec::new(),
        }
    }

    fn has_outgoing(&self) -> bool {
        self.is_self_loop
            || self.wildcard.is_some()
            || !self.fields.is_empty()
            || !self.indices.is_empty()
    }

    fn get_index_target(&self, idx: usize) -> Option<u32> {
        self.indices
            .binary_search_by_key(&idx, |(k, _)| *k)
            .ok()
            .map(|pos| self.indices[pos].1)
    }
}

impl CompiledJsonPlan {
    pub(crate) fn compile(entries: Vec<(JsonPath, CompiledLeafRule)>) -> Self {
        let mut paths = Vec::with_capacity(entries.len());
        let mut rules = Vec::with_capacity(entries.len());
        for (p, r) in entries {
            paths.push(p);
            rules.push(r);
        }
        let ranges = partition_json_epochs(&paths, &rules);
        let epochs = ranges
            .into_iter()
            .map(|(start, end)| compile_json_epoch(&paths, start, end))
            .collect();
        Self { rules, epochs }
    }

    pub(crate) fn rule_count(&self) -> usize {
        self.rules.len()
    }

    #[cfg(test)]
    pub(crate) fn epoch_count(&self) -> usize {
        self.epochs.len()
    }
}

fn json_can_drop_array_element(path: &JsonPath, rule: &CompiledLeafRule) -> bool {
    matches!(rule, CompiledLeafRule::Drop)
        && matches!(
            path.segments().last(),
            Some(
                JsonPathSegment::Index(_)
                    | JsonPathSegment::Wildcard
                    | JsonPathSegment::RecursiveWildcard
            )
        )
}

fn json_has_index_segment(path: &JsonPath) -> bool {
    path.segments()
        .iter()
        .any(|s| matches!(s, JsonPathSegment::Index(_)))
}

fn json_is_container_mutator(path: &JsonPath, rule: &CompiledLeafRule) -> bool {
    matches!(rule, CompiledLeafRule::Drop | CompiledLeafRule::Null)
        && !matches!(
            path.segments().last(),
            Some(JsonPathSegment::RecursiveWildcard)
        )
}

fn json_segments_may_overlap(a: &JsonPathSegment, b: &JsonPathSegment) -> bool {
    match (a, b) {
        (JsonPathSegment::Field(x), JsonPathSegment::Field(y)) => x == y,
        (JsonPathSegment::Index(x), JsonPathSegment::Index(y)) => x == y,
        (JsonPathSegment::Field(_), JsonPathSegment::Index(_))
        | (JsonPathSegment::Index(_), JsonPathSegment::Field(_)) => false,
        _ => true,
    }
}

fn json_path_may_be_strict_ancestor(
    ancestor: &[JsonPathSegment],
    desc: &[JsonPathSegment],
) -> bool {
    if matches!(ancestor.last(), Some(JsonPathSegment::RecursiveWildcard)) {
        return false;
    }
    let anc_has_rec = ancestor.iter().any(|s| {
        matches!(
            s,
            JsonPathSegment::RecursiveField(_) | JsonPathSegment::RecursiveWildcard
        )
    });
    let desc_has_rec = desc.iter().any(|s| {
        matches!(
            s,
            JsonPathSegment::RecursiveField(_) | JsonPathSegment::RecursiveWildcard
        )
    });
    if anc_has_rec || desc_has_rec {
        if !desc_has_rec && let Some(JsonPathSegment::RecursiveField(name)) = ancestor.last() {
            // `ancestor` ends at an object key `name`; `desc` can only be a strict descendant
            // if some non-final segment of `desc` can match key `name`.
            return desc
                .get(..desc.len().saturating_sub(1))
                .is_some_and(|prefix| {
                    prefix.iter().any(|s| {
                        matches!(s, JsonPathSegment::Wildcard)
                            || matches!(s, JsonPathSegment::Field(k) if k == name)
                    })
                });
        }
        return true;
    }
    if ancestor.len() >= desc.len() {
        return false;
    }
    ancestor
        .iter()
        .zip(desc.iter())
        .all(|(a, b)| json_segments_may_overlap(a, b))
}

fn partition_json_epochs(paths: &[JsonPath], rules: &[CompiledLeafRule]) -> Vec<(usize, usize)> {
    if paths.is_empty() {
        return Vec::new();
    }
    let mut epochs = Vec::new();
    let mut epoch_start = 0_usize;

    for idx in 1..paths.len() {
        let cur_path = &paths[idx];
        let cur_rule = &rules[idx];
        let cur_has_index = json_has_index_segment(cur_path);
        let cur_is_container_mut = json_is_container_mutator(cur_path, cur_rule);

        let mut conflict = false;
        for prev in epoch_start..idx {
            let prev_path = &paths[prev];
            let prev_rule = &rules[prev];
            if cur_has_index && json_can_drop_array_element(prev_path, prev_rule) {
                conflict = true;
                break;
            }
            if cur_is_container_mut
                && json_path_may_be_strict_ancestor(cur_path.segments(), prev_path.segments())
            {
                conflict = true;
                break;
            }
            if json_is_container_mutator(prev_path, prev_rule)
                && json_path_may_be_strict_ancestor(prev_path.segments(), cur_path.segments())
            {
                conflict = true;
                break;
            }
        }
        if conflict {
            epochs.push((epoch_start, idx));
            epoch_start = idx;
        }
    }
    epochs.push((epoch_start, paths.len()));
    epochs
}

fn compile_json_epoch(paths: &[JsonPath], start: usize, end: usize) -> CompiledJsonEpoch {
    let mut states = vec![JsonTrieState::new(false)];

    for (rule_idx, path) in paths.iter().enumerate().take(end).skip(start) {
        let mut cur = 0_u32;
        let segs = path.segments();
        let mut last_was_rec_wildcard = false;

        for (seg_idx, seg) in segs.iter().enumerate() {
            let is_last = seg_idx + 1 == segs.len();
            match seg {
                JsonPathSegment::Field(name) => {
                    cur = get_or_add_json_field(&mut states, cur, name);
                }
                JsonPathSegment::Index(index) => {
                    cur = get_or_add_json_index(&mut states, cur, *index);
                }
                JsonPathSegment::Wildcard => {
                    cur = get_or_add_json_wildcard(&mut states, cur);
                }
                JsonPathSegment::RecursiveField(name) => {
                    let hub = get_or_add_json_rec_hub(&mut states, cur);
                    cur = get_or_add_json_field(&mut states, hub, name);
                }
                JsonPathSegment::RecursiveWildcard => {
                    let hub = get_or_add_json_rec_hub(&mut states, cur);
                    cur = get_or_add_json_wildcard(&mut states, hub);
                    if is_last {
                        last_was_rec_wildcard = true;
                    }
                }
            }
        }
        #[expect(clippy::cast_possible_truncation)]
        states[cur as usize].terminals.push(JsonTerminal {
            rule_idx: rule_idx as u32,
            leaf_only: last_was_rec_wildcard,
        });
    }

    CompiledJsonEpoch { states }
}

fn get_or_add_json_rec_hub(states: &mut Vec<JsonTrieState>, cur: u32) -> u32 {
    if let Some(hub) = states[cur as usize].recursive_hub {
        return hub;
    }
    #[expect(clippy::cast_possible_truncation)]
    let hub = states.len() as u32;
    states.push(JsonTrieState::new(true));
    states[cur as usize].recursive_hub = Some(hub);
    hub
}

fn get_or_add_json_field(states: &mut Vec<JsonTrieState>, cur: u32, name: &str) -> u32 {
    if let Some(&next) = states[cur as usize].fields.get(name) {
        return next;
    }
    #[expect(clippy::cast_possible_truncation)]
    let next = states.len() as u32;
    states.push(JsonTrieState::new(false));
    *states[cur as usize]
        .fields
        .get_or_insert_with(name, || next)
}

fn get_or_add_json_index(states: &mut Vec<JsonTrieState>, cur: u32, idx: usize) -> u32 {
    if let Some(next) = states[cur as usize].get_index_target(idx) {
        return next;
    }
    #[expect(clippy::cast_possible_truncation)]
    let next = states.len() as u32;
    states.push(JsonTrieState::new(false));
    let indices = &mut states[cur as usize].indices;
    let pos = indices
        .binary_search_by_key(&idx, |(k, _)| *k)
        .unwrap_or_else(|e| e);
    indices.insert(pos, (idx, next));
    next
}

fn get_or_add_json_wildcard(states: &mut Vec<JsonTrieState>, cur: u32) -> u32 {
    if let Some(next) = states[cur as usize].wildcard {
        return next;
    }
    #[expect(clippy::cast_possible_truncation)]
    let next = states.len() as u32;
    states.push(JsonTrieState::new(false));
    states[cur as usize].wildcard = Some(next);
    next
}

// ---------------------------------------------------------------------------
// Single-pass JSON automaton execution
// ---------------------------------------------------------------------------

/// Apply all compiled JSON epochs to `doc`. Returns `Ok(true)` if any node was mutated,
/// nulled, or removed.
pub(crate) fn apply_json_plan<'a>(
    doc: &mut Value,
    plan: &'a CompiledJsonPlan,
    ctx: &mut RowTransformCtx<'a, '_>,
    budget: &mut TraversalBudget,
) -> Result<bool> {
    let mut modified = false;
    for epoch in &plan.epochs {
        ctx.scratch.path_automaton.active_states.clear();
        ctx.scratch
            .path_automaton
            .active_states
            .push(ActiveState { state: 0, mult: 1 });
        if let Some(hub) = epoch.states[0].recursive_hub {
            ctx.scratch.path_automaton.active_states.push(ActiveState {
                state: hub,
                mult: 1,
            });
        }
        let end = ctx.scratch.path_automaton.active_states.len();
        if visit_json_children(doc, epoch, &plan.rules, 0, end, ctx, budget)? {
            modified = true;
        }
    }
    Ok(modified)
}

fn push_json_next(states: &[JsonTrieState], out: &mut Vec<ActiveState>, next: u32, mult: usize) {
    out.push(ActiveState { state: next, mult });
    if let Some(hub) = states[next as usize].recursive_hub {
        out.push(ActiveState { state: hub, mult });
    }
}

fn visit_json_children<'a>(
    node: &mut Value,
    epoch: &CompiledJsonEpoch,
    rules: &'a [CompiledLeafRule],
    start: usize,
    end: usize,
    ctx: &mut RowTransformCtx<'a, '_>,
    budget: &mut TraversalBudget,
) -> Result<bool> {
    let active_mult = sum_active_mult(&ctx.scratch.path_automaton.active_states[start..end]);
    budget.consume_steps(1_usize.saturating_add(active_mult), ctx.column)?;

    match node {
        Value::Object(map) => visit_json_object(map, epoch, rules, start, end, ctx, budget),
        Value::Array(arr) => visit_json_array(arr, epoch, rules, start, end, ctx, budget),
        _ => Ok(false),
    }
}

fn has_json_wildcard_or_recursive(epoch: &CompiledJsonEpoch, active: &[ActiveState]) -> bool {
    active.iter().any(|a| {
        let st = &epoch.states[a.state as usize];
        st.is_self_loop || st.wildcard.is_some()
    })
}

fn visit_json_object<'a>(
    map: &mut serde_json::Map<String, Value>,
    epoch: &CompiledJsonEpoch,
    rules: &'a [CompiledLeafRule],
    start: usize,
    end: usize,
    ctx: &mut RowTransformCtx<'a, '_>,
    budget: &mut TraversalBudget,
) -> Result<bool> {
    if map.is_empty() {
        return Ok(false);
    }

    let removed_base = ctx.scratch.path_automaton.json_removed_keys.len();

    // Fast path: single active state with only direct `Field` transitions and fewer
    // transitions than object entries -> targeted `map.get_mut` lookups (no full scan).
    if end - start == 1 {
        let active = ctx.scratch.path_automaton.active_states[start];
        let st = &epoch.states[active.state as usize];
        if !st.is_self_loop && st.wildcard.is_none() && st.fields.len() <= map.len() {
            let mut first_err: Option<crate::error::DeidError> = None;
            let mut modified = false;
            st.fields.for_each(|key, &next| {
                if first_err.is_some() {
                    return;
                }
                if let Some(child) = map.get_mut(key) {
                    let child_start = ctx.scratch.path_automaton.active_states.len();
                    push_json_next(
                        &epoch.states,
                        &mut ctx.scratch.path_automaton.active_states,
                        next,
                        active.mult,
                    );
                    match process_json_child(child, epoch, rules, child_start, ctx, budget) {
                        Ok(LeafMutation::Dropped) => {
                            modified = true;
                            ctx.scratch
                                .path_automaton
                                .json_removed_keys
                                .push(key.to_owned());
                        }
                        Ok(LeafMutation::Modified) => modified = true,
                        Ok(LeafMutation::Unmodified) => {}
                        Err(err) => first_err = Some(err),
                    }
                    ctx.scratch
                        .path_automaton
                        .active_states
                        .truncate(child_start);
                }
            });
            while ctx.scratch.path_automaton.json_removed_keys.len() > removed_base {
                if let Some(k) = ctx.scratch.path_automaton.json_removed_keys.pop() {
                    map.remove(&k);
                }
            }
            if let Some(err) = first_err {
                return Err(err);
            }
            return Ok(modified);
        }
    }

    let mut modified = false;
    for (k, child) in map.iter_mut() {
        let child_start = ctx.scratch.path_automaton.active_states.len();
        for idx in start..end {
            let active = ctx.scratch.path_automaton.active_states[idx];
            let st = &epoch.states[active.state as usize];
            if st.is_self_loop {
                ctx.scratch.path_automaton.active_states.push(active);
            }
            if let Some(&next) = st.fields.get(k.as_str()) {
                push_json_next(
                    &epoch.states,
                    &mut ctx.scratch.path_automaton.active_states,
                    next,
                    active.mult,
                );
            }
            if let Some(next) = st.wildcard {
                push_json_next(
                    &epoch.states,
                    &mut ctx.scratch.path_automaton.active_states,
                    next,
                    active.mult,
                );
            }
        }
        if ctx.scratch.path_automaton.active_states.len() > child_start {
            merge_active_states(&mut ctx.scratch.path_automaton.active_states, child_start);
            let outcome = process_json_child(child, epoch, rules, child_start, ctx, budget)?;
            ctx.scratch
                .path_automaton
                .active_states
                .truncate(child_start);
            match outcome {
                LeafMutation::Dropped => {
                    modified = true;
                    ctx.scratch.path_automaton.json_removed_keys.push(k.clone());
                }
                LeafMutation::Modified => modified = true,
                LeafMutation::Unmodified => {}
            }
        }
    }

    while ctx.scratch.path_automaton.json_removed_keys.len() > removed_base {
        if let Some(k) = ctx.scratch.path_automaton.json_removed_keys.pop() {
            map.remove(&k);
        }
    }
    Ok(modified)
}

fn visit_json_array<'a>(
    arr: &mut Vec<Value>,
    epoch: &CompiledJsonEpoch,
    rules: &'a [CompiledLeafRule],
    start: usize,
    end: usize,
    ctx: &mut RowTransformCtx<'a, '_>,
    budget: &mut TraversalBudget,
) -> Result<bool> {
    if arr.is_empty() {
        return Ok(false);
    }

    if !has_json_wildcard_or_recursive(epoch, &ctx.scratch.path_automaton.active_states[start..end])
    {
        return visit_json_array_targeted(arr, epoch, rules, start, end, ctx, budget);
    }

    // Fast path: single active state with only a terminal `Wildcard` transition (`[*]`).
    if end - start == 1 {
        let active = ctx.scratch.path_automaton.active_states[start];
        let st = &epoch.states[active.state as usize];
        if !st.is_self_loop
            && st.indices.is_empty()
            && let Some(next) = st.wildcard
        {
            let next_st = &epoch.states[next as usize];
            if !next_st.has_outgoing() && next_st.recursive_hub.is_none() {
                return apply_json_wildcard_array_leaf(arr, next_st, active.mult, rules, ctx);
            }
        }
    }

    let mut modified = false;
    let mut write_idx = 0_usize;
    let len = arr.len();
    for read_idx in 0..len {
        let child_start = ctx.scratch.path_automaton.active_states.len();
        for idx in start..end {
            let active = ctx.scratch.path_automaton.active_states[idx];
            let st = &epoch.states[active.state as usize];
            if st.is_self_loop {
                ctx.scratch.path_automaton.active_states.push(active);
            }
            if let Some(next) = st.get_index_target(read_idx) {
                push_json_next(
                    &epoch.states,
                    &mut ctx.scratch.path_automaton.active_states,
                    next,
                    active.mult,
                );
            }
            if let Some(next) = st.wildcard {
                push_json_next(
                    &epoch.states,
                    &mut ctx.scratch.path_automaton.active_states,
                    next,
                    active.mult,
                );
            }
        }
        let dropped = if ctx.scratch.path_automaton.active_states.len() > child_start {
            merge_active_states(&mut ctx.scratch.path_automaton.active_states, child_start);
            let res =
                process_json_child(&mut arr[read_idx], epoch, rules, child_start, ctx, budget);
            ctx.scratch
                .path_automaton
                .active_states
                .truncate(child_start);
            match res? {
                LeafMutation::Dropped => {
                    modified = true;
                    true
                }
                LeafMutation::Modified => {
                    modified = true;
                    false
                }
                LeafMutation::Unmodified => false,
            }
        } else {
            false
        };
        if !dropped {
            if write_idx != read_idx {
                arr.swap(write_idx, read_idx);
            }
            write_idx += 1;
        }
    }
    arr.truncate(write_idx);
    Ok(modified)
}

fn visit_json_array_targeted<'a>(
    arr: &mut Vec<Value>,
    epoch: &CompiledJsonEpoch,
    rules: &'a [CompiledLeafRule],
    start: usize,
    end: usize,
    ctx: &mut RowTransformCtx<'a, '_>,
    budget: &mut TraversalBudget,
) -> Result<bool> {
    let idx_base = ctx.scratch.path_automaton.json_target_indices.len();
    let arr_len = arr.len();
    for pos in start..end {
        let st = &epoch.states[ctx.scratch.path_automaton.active_states[pos].state as usize];
        for &(i, _) in &st.indices {
            if i < arr_len {
                ctx.scratch.path_automaton.json_target_indices.push(i);
            }
        }
    }
    if ctx.scratch.path_automaton.json_target_indices.len() == idx_base {
        return Ok(false);
    }
    ctx.scratch.path_automaton.json_target_indices[idx_base..].sort_unstable();
    let mut write = idx_base;
    for read in (idx_base + 1)..ctx.scratch.path_automaton.json_target_indices.len() {
        if ctx.scratch.path_automaton.json_target_indices[read]
            != ctx.scratch.path_automaton.json_target_indices[write]
        {
            write += 1;
            ctx.scratch.path_automaton.json_target_indices[write] =
                ctx.scratch.path_automaton.json_target_indices[read];
        }
    }
    ctx.scratch
        .path_automaton
        .json_target_indices
        .truncate(write + 1);
    let idx_end = ctx.scratch.path_automaton.json_target_indices.len();

    let mut modified = false;
    let mut dropped_any = false;
    let drop_mark_base = idx_end;
    for slot in idx_base..idx_end {
        let target_idx = ctx.scratch.path_automaton.json_target_indices[slot];
        let child_start = ctx.scratch.path_automaton.active_states.len();
        for pos in start..end {
            let active = ctx.scratch.path_automaton.active_states[pos];
            let st = &epoch.states[active.state as usize];
            if let Some(next) = st.get_index_target(target_idx) {
                push_json_next(
                    &epoch.states,
                    &mut ctx.scratch.path_automaton.active_states,
                    next,
                    active.mult,
                );
            }
        }
        if ctx.scratch.path_automaton.active_states.len() > child_start {
            merge_active_states(&mut ctx.scratch.path_automaton.active_states, child_start);
            let res =
                process_json_child(&mut arr[target_idx], epoch, rules, child_start, ctx, budget);
            ctx.scratch
                .path_automaton
                .active_states
                .truncate(child_start);
            match res? {
                LeafMutation::Dropped => {
                    modified = true;
                    dropped_any = true;
                    ctx.scratch
                        .path_automaton
                        .json_target_indices
                        .push(target_idx);
                }
                LeafMutation::Modified => {
                    modified = true;
                }
                LeafMutation::Unmodified => {}
            }
        }
    }

    if dropped_any {
        while ctx.scratch.path_automaton.json_target_indices.len() > drop_mark_base {
            if let Some(drop_idx) = ctx.scratch.path_automaton.json_target_indices.pop() {
                arr.remove(drop_idx);
            }
        }
    }
    ctx.scratch
        .path_automaton
        .json_target_indices
        .truncate(idx_base);
    Ok(modified)
}

fn apply_json_wildcard_array_leaf<'a>(
    arr: &mut Vec<Value>,
    next_st: &JsonTrieState,
    mult: usize,
    rules: &'a [CompiledLeafRule],
    ctx: &mut RowTransformCtx<'a, '_>,
) -> Result<bool> {
    let mut modified = false;
    let mut write_idx = 0_usize;
    let len = arr.len();
    for read_idx in 0..len {
        let dropped = match apply_json_single_state_terminals(
            &mut arr[read_idx],
            &next_st.terminals,
            mult,
            rules,
            ctx,
        )? {
            LeafMutation::Dropped => {
                modified = true;
                true
            }
            LeafMutation::Modified => {
                modified = true;
                false
            }
            LeafMutation::Unmodified => false,
        };
        if !dropped {
            if write_idx != read_idx {
                arr.swap(write_idx, read_idx);
            }
            write_idx += 1;
        }
    }
    arr.truncate(write_idx);
    Ok(modified)
}

fn apply_json_single_state_terminals<'a>(
    val: &mut Value,
    terminals: &[JsonTerminal],
    mult: usize,
    rules: &'a [CompiledLeafRule],
    ctx: &mut RowTransformCtx<'a, '_>,
) -> Result<LeafMutation> {
    let is_container = matches!(val, Value::Object(_) | Value::Array(_));
    let mut modified = false;
    for term in terminals {
        if term.leaf_only && is_container {
            continue;
        }
        let rule = &rules[term.rule_idx as usize];
        match rule {
            CompiledLeafRule::Keep => {}
            CompiledLeafRule::Drop => return Ok(LeafMutation::Dropped),
            CompiledLeafRule::Null => {
                *val = Value::Null;
                modified = true;
            }
            _ => {
                for _ in 0..mult {
                    match mutate_json_leaf(val, rule, ctx)? {
                        LeafMutation::Dropped => return Ok(LeafMutation::Dropped),
                        LeafMutation::Modified => modified = true,
                        LeafMutation::Unmodified => {}
                    }
                }
            }
        }
    }
    Ok(if modified {
        LeafMutation::Modified
    } else {
        LeafMutation::Unmodified
    })
}

fn process_json_child<'a>(
    val: &mut Value,
    epoch: &CompiledJsonEpoch,
    rules: &'a [CompiledLeafRule],
    child_start: usize,
    ctx: &mut RowTransformCtx<'a, '_>,
    budget: &mut TraversalBudget,
) -> Result<LeafMutation> {
    let child_end = ctx.scratch.path_automaton.active_states.len();

    if child_end - child_start == 1 {
        let active = ctx.scratch.path_automaton.active_states[child_start];
        let st = &epoch.states[active.state as usize];
        let has_terms = !st.terminals.is_empty();
        let mut modified = false;
        if has_terms {
            match apply_json_single_state_terminals(val, &st.terminals, active.mult, rules, ctx)? {
                LeafMutation::Dropped => return Ok(LeafMutation::Dropped),
                LeafMutation::Modified => modified = true,
                LeafMutation::Unmodified => {}
            }
        }
        if st.has_outgoing() && matches!(val, Value::Object(_) | Value::Array(_)) {
            if visit_json_children(val, epoch, rules, child_start, child_end, ctx, budget)? {
                modified = true;
            }
        } else if !has_terms {
            budget.consume_steps(active.mult, ctx.column)?;
        }
        return Ok(if modified {
            LeafMutation::Modified
        } else {
            LeafMutation::Unmodified
        });
    }

    let is_container = matches!(val, Value::Object(_) | Value::Array(_));

    ctx.scratch.path_automaton.json_terminals.clear();
    let mut needs_recurse = false;
    for pos in child_start..child_end {
        let active = ctx.scratch.path_automaton.active_states[pos];
        let st = &epoch.states[active.state as usize];
        if st.has_outgoing() {
            needs_recurse = true;
        }
        for term in &st.terminals {
            if !(term.leaf_only && is_container) {
                ctx.scratch
                    .path_automaton
                    .json_terminals
                    .push(MatchedJsonTerminal {
                        rule_idx: term.rule_idx,
                        mult: active.mult,
                        leaf_only: term.leaf_only,
                    });
            }
        }
    }

    let term_count = ctx.scratch.path_automaton.json_terminals.len();
    if term_count > 1 {
        ctx.scratch
            .path_automaton
            .json_terminals
            .sort_unstable_by_key(|t| t.rule_idx);
    }

    let mut modified = false;
    for i in 0..term_count {
        let term = ctx.scratch.path_automaton.json_terminals[i];
        let rule = &rules[term.rule_idx as usize];
        match rule {
            CompiledLeafRule::Keep => {}
            CompiledLeafRule::Drop => return Ok(LeafMutation::Dropped),
            CompiledLeafRule::Null => {
                *val = Value::Null;
                modified = true;
            }
            _ => {
                for _ in 0..term.mult {
                    match mutate_json_leaf(val, rule, ctx)? {
                        LeafMutation::Dropped => return Ok(LeafMutation::Dropped),
                        LeafMutation::Modified => modified = true,
                        LeafMutation::Unmodified => {}
                    }
                }
            }
        }
    }

    if needs_recurse && matches!(val, Value::Object(_) | Value::Array(_)) {
        if visit_json_children(val, epoch, rules, child_start, child_end, ctx, budget)? {
            modified = true;
        }
    } else if term_count == 0 {
        let active_mult =
            sum_active_mult(&ctx.scratch.path_automaton.active_states[child_start..child_end]);
        budget.consume_steps(active_mult, ctx.column)?;
    }

    Ok(if modified {
        LeafMutation::Modified
    } else {
        LeafMutation::Unmodified
    })
}

// ---------------------------------------------------------------------------
// Compiled XML path trie automaton
// ---------------------------------------------------------------------------

pub(crate) struct CompiledXmlPlan {
    pub(crate) rules: Vec<CompiledLeafRule>,
    pub(crate) epochs: Vec<CompiledXmlEpoch>,
    pub(crate) case_insensitive: bool,
}

pub(crate) struct CompiledXmlEpoch {
    states: Vec<XmlTrieState>,
    terminal_pool: Vec<XmlTerminal>,
    root_desc_hub: Option<u32>,
    pos_name_map: NameTransitions<usize>,
    pos_name_count: usize,
}

enum XmlTerminalTarget {
    Element,
    Text,
    Attr(String),
    AnyAttr,
}

struct XmlTerminal {
    rule_idx: u32,
    target: XmlTerminalTarget,
}

struct XmlElemEdge {
    predicate: Option<XPathPredicate>,
    target: u32,
}

struct XmlTrieState {
    by_name: NameTransitions<Vec<XmlElemEdge>>,
    any_elem: Vec<XmlElemEdge>,
    is_self_loop: bool,
    descendant_elem_hub: Option<u32>,
    descendant_leaf_hub: Option<u32>,
    terminals: Vec<u32>,
}

impl XmlTrieState {
    const fn new(is_self_loop: bool) -> Self {
        Self {
            by_name: NameTransitions::new(),
            any_elem: Vec::new(),
            is_self_loop,
            descendant_elem_hub: None,
            descendant_leaf_hub: None,
            terminals: Vec::new(),
        }
    }

    fn has_child_work(&self) -> bool {
        self.is_self_loop || !self.by_name.is_empty() || !self.any_elem.is_empty()
    }
}

impl CompiledXmlPlan {
    pub(crate) fn compile(entries: Vec<(XPath, CompiledLeafRule)>) -> Self {
        Self::compile_with_case_sensitivity(entries, false)
    }

    pub(crate) fn compile_html(entries: Vec<(XPath, CompiledLeafRule)>) -> Self {
        Self::compile_with_case_sensitivity(entries, true)
    }

    fn compile_with_case_sensitivity(
        entries: Vec<(XPath, CompiledLeafRule)>,
        case_insensitive: bool,
    ) -> Self {
        let mut paths = Vec::with_capacity(entries.len());
        let mut rules = Vec::with_capacity(entries.len());
        for (p, r) in entries {
            paths.push(p);
            rules.push(r);
        }
        let ranges = partition_xml_epochs(&paths, &rules);
        let epochs = ranges
            .into_iter()
            .map(|(start, end)| compile_xml_epoch(&paths, start, end, case_insensitive))
            .collect();
        Self {
            rules,
            epochs,
            case_insensitive,
        }
    }

    pub(crate) fn rule_count(&self) -> usize {
        self.rules.len()
    }

    #[cfg(test)]
    pub(crate) fn epoch_count(&self) -> usize {
        self.epochs.len()
    }
}

fn xml_is_element_drop(path: &XPath, rule: &CompiledLeafRule) -> bool {
    matches!(rule, CompiledLeafRule::Drop)
        && matches!(
            path.steps().last().map(|s| &s.test),
            Some(XPathNodeTest::Element(_) | XPathNodeTest::AnyElement)
        )
}

fn xml_can_drop_root(path: &XPath, rule: &CompiledLeafRule) -> bool {
    path.steps().len() == 1 && xml_is_element_drop(path, rule)
}

fn xml_has_position_predicate(path: &XPath) -> bool {
    path.steps()
        .iter()
        .any(|s| matches!(s.predicate, Some(XPathPredicate::Position(_))))
}

enum XmlMutatedAttr<'a> {
    None,
    Named(&'a str),
    Any,
}

fn xml_mutated_attr<'a>(path: &'a XPath, rule: &CompiledLeafRule) -> XmlMutatedAttr<'a> {
    if matches!(rule, CompiledLeafRule::Keep) {
        return XmlMutatedAttr::None;
    }
    match path.steps().last().map(|s| &s.test) {
        Some(XPathNodeTest::Attribute(name)) => XmlMutatedAttr::Named(name.as_str()),
        Some(XPathNodeTest::AnyAttribute) => XmlMutatedAttr::Any,
        _ => XmlMutatedAttr::None,
    }
}

fn xml_has_attr_equals_for(path: &XPath, mutated_attr: &XmlMutatedAttr<'_>) -> bool {
    let target = match mutated_attr {
        XmlMutatedAttr::None => return false,
        XmlMutatedAttr::Named(name) => Some(*name),
        XmlMutatedAttr::Any => None,
    };
    path.steps().iter().any(|s| {
        matches!(
            &s.predicate,
            Some(XPathPredicate::AttrEquals { name, .. })
                if target.is_none_or(|a| a == name.as_str())
        )
    })
}

fn xml_step_element_count(steps: &[XPathStep]) -> usize {
    steps
        .iter()
        .take_while(|s| {
            matches!(
                s.test,
                XPathNodeTest::Element(_) | XPathNodeTest::AnyElement
            )
        })
        .count()
}

fn xml_elem_tests_may_overlap(a: &XPathNodeTest, b: &XPathNodeTest) -> bool {
    match (a, b) {
        (XPathNodeTest::Element(x), XPathNodeTest::Element(y)) => x == y,
        (XPathNodeTest::AnyElement, XPathNodeTest::Element(_) | XPathNodeTest::AnyElement)
        | (XPathNodeTest::Element(_), XPathNodeTest::AnyElement) => true,
        _ => false,
    }
}

fn xml_path_may_be_strict_ancestor(ancestor: &[XPathStep], desc: &[XPathStep]) -> bool {
    let anc_elems = xml_step_element_count(ancestor);
    let desc_elems = xml_step_element_count(desc);
    if anc_elems == 0 || desc_elems == 0 {
        return false;
    }
    let anc_has_desc = ancestor[..anc_elems]
        .iter()
        .any(|s| s.axis == XPathAxis::Descendant);
    let desc_has_desc = desc[..desc_elems]
        .iter()
        .any(|s| s.axis == XPathAxis::Descendant);
    if anc_has_desc || desc_has_desc {
        return true;
    }
    if anc_elems >= desc_elems {
        return false;
    }
    ancestor[..anc_elems]
        .iter()
        .zip(desc[..anc_elems].iter())
        .all(|(a, b)| xml_elem_tests_may_overlap(&a.test, &b.test))
}

fn partition_xml_epochs(paths: &[XPath], rules: &[CompiledLeafRule]) -> Vec<(usize, usize)> {
    if paths.is_empty() {
        return Vec::new();
    }
    let mut epochs = Vec::new();
    let mut epoch_start = 0_usize;

    for idx in 1..paths.len() {
        let cur_path = &paths[idx];
        let cur_rule = &rules[idx];
        let prev_is_root_drop = xml_can_drop_root(&paths[idx - 1], &rules[idx - 1]);
        let cur_is_root_drop = xml_can_drop_root(cur_path, cur_rule);
        let cur_has_pos = xml_has_position_predicate(cur_path);
        let cur_is_elem_drop = xml_is_element_drop(cur_path, cur_rule);

        let mut conflict = prev_is_root_drop || cur_is_root_drop;
        if !conflict {
            for prev in epoch_start..idx {
                let prev_path = &paths[prev];
                let prev_rule = &rules[prev];
                if cur_has_pos && xml_is_element_drop(prev_path, prev_rule) {
                    conflict = true;
                    break;
                }
                let mutated_attr = xml_mutated_attr(prev_path, prev_rule);
                if xml_has_attr_equals_for(cur_path, &mutated_attr) {
                    conflict = true;
                    break;
                }
                if cur_is_elem_drop
                    && xml_path_may_be_strict_ancestor(cur_path.steps(), prev_path.steps())
                {
                    conflict = true;
                    break;
                }
            }
        }
        if conflict {
            epochs.push((epoch_start, idx));
            epoch_start = idx;
        }
    }
    epochs.push((epoch_start, paths.len()));
    epochs
}

struct XmlEpochBuilder {
    states: Vec<XmlTrieState>,
    terminal_pool: Vec<XmlTerminal>,
    root_desc_hub: Option<u32>,
    pos_name_map: NameTransitions<usize>,
    pos_name_count: usize,
}

impl XmlEpochBuilder {
    fn new() -> Self {
        Self {
            states: vec![XmlTrieState::new(false)],
            terminal_pool: Vec::new(),
            root_desc_hub: None,
            pos_name_map: NameTransitions::new(),
            pos_name_count: 0,
        }
    }

    fn insert_rule(&mut self, rule_idx: usize, path: &XPath, case_insensitive: bool) {
        let steps = path.steps();
        let Some(first) = steps.first() else {
            return;
        };
        if !matches!(
            first.test,
            XPathNodeTest::Element(_) | XPathNodeTest::AnyElement
        ) {
            // Matches sequential evaluator: step-0 `@attr`/`text()` matches nothing.
            return;
        }

        let mut cur = match first.axis {
            XPathAxis::Child => 0_u32,
            XPathAxis::Descendant => *self.root_desc_hub.get_or_insert_with(|| {
                #[expect(clippy::cast_possible_truncation)]
                let id = self.states.len() as u32;
                self.states.push(XmlTrieState::new(true));
                id
            }),
        };

        let mut finished_with_leaf_step = false;
        for (step_idx, step) in steps.iter().enumerate() {
            match &step.test {
                XPathNodeTest::Element(name) => {
                    if step_idx > 0 && step.axis == XPathAxis::Descendant {
                        cur = get_or_add_xml_desc_elem_hub(&mut self.states, cur);
                    }
                    let lowered_name;
                    let key_name = if case_insensitive {
                        lowered_name = name.to_ascii_lowercase();
                        lowered_name.as_str()
                    } else {
                        name.as_str()
                    };
                    if matches!(step.predicate, Some(XPathPredicate::Position(_)))
                        && self.pos_name_map.get(key_name).is_none()
                    {
                        let id = self.pos_name_count;
                        self.pos_name_count += 1;
                        self.pos_name_map.get_or_insert_with(key_name, || id);
                    }
                    cur = get_or_add_xml_named_edge(
                        &mut self.states,
                        cur,
                        key_name,
                        step.predicate.as_ref(),
                    );
                }
                XPathNodeTest::AnyElement => {
                    if step_idx > 0 && step.axis == XPathAxis::Descendant {
                        cur = get_or_add_xml_desc_elem_hub(&mut self.states, cur);
                    }
                    cur = get_or_add_xml_any_edge(&mut self.states, cur, step.predicate.as_ref());
                }
                XPathNodeTest::Attribute(attr) => {
                    let target_attr = if case_insensitive {
                        attr.to_ascii_lowercase()
                    } else {
                        attr.clone()
                    };
                    self.add_leaf_terminal(
                        cur,
                        step.axis,
                        rule_idx,
                        XmlTerminalTarget::Attr(target_attr),
                    );
                    finished_with_leaf_step = true;
                }
                XPathNodeTest::AnyAttribute => {
                    self.add_leaf_terminal(cur, step.axis, rule_idx, XmlTerminalTarget::AnyAttr);
                    finished_with_leaf_step = true;
                }
                XPathNodeTest::Text => {
                    self.add_leaf_terminal(cur, step.axis, rule_idx, XmlTerminalTarget::Text);
                    finished_with_leaf_step = true;
                }
            }
        }

        if !finished_with_leaf_step {
            push_xml_terminal(
                &mut self.states,
                &mut self.terminal_pool,
                cur,
                rule_idx,
                XmlTerminalTarget::Element,
            );
        }
    }

    fn add_leaf_terminal(
        &mut self,
        cur: u32,
        axis: XPathAxis,
        rule_idx: usize,
        target: XmlTerminalTarget,
    ) {
        let target_state = if axis == XPathAxis::Descendant {
            get_or_add_xml_desc_leaf_hub(&mut self.states, cur)
        } else {
            cur
        };
        push_xml_terminal(
            &mut self.states,
            &mut self.terminal_pool,
            target_state,
            rule_idx,
            target,
        );
    }

    fn finish(self) -> CompiledXmlEpoch {
        CompiledXmlEpoch {
            states: self.states,
            terminal_pool: self.terminal_pool,
            root_desc_hub: self.root_desc_hub,
            pos_name_map: self.pos_name_map,
            pos_name_count: self.pos_name_count,
        }
    }
}

fn compile_xml_epoch(
    paths: &[XPath],
    start: usize,
    end: usize,
    case_insensitive: bool,
) -> CompiledXmlEpoch {
    let mut builder = XmlEpochBuilder::new();
    for (rule_idx, path) in paths.iter().enumerate().take(end).skip(start) {
        builder.insert_rule(rule_idx, path, case_insensitive);
    }
    builder.finish()
}

fn push_xml_terminal(
    states: &mut [XmlTrieState],
    terminal_pool: &mut Vec<XmlTerminal>,
    state_id: u32,
    rule_idx: usize,
    target: XmlTerminalTarget,
) {
    #[expect(clippy::cast_possible_truncation)]
    let term_idx = terminal_pool.len() as u32;
    #[expect(clippy::cast_possible_truncation)]
    terminal_pool.push(XmlTerminal {
        rule_idx: rule_idx as u32,
        target,
    });
    states[state_id as usize].terminals.push(term_idx);
}

fn get_or_add_xml_desc_elem_hub(states: &mut Vec<XmlTrieState>, cur: u32) -> u32 {
    if let Some(hub) = states[cur as usize].descendant_elem_hub {
        return hub;
    }
    #[expect(clippy::cast_possible_truncation)]
    let hub = states.len() as u32;
    states.push(XmlTrieState::new(true));
    states[cur as usize].descendant_elem_hub = Some(hub);
    hub
}

fn get_or_add_xml_desc_leaf_hub(states: &mut Vec<XmlTrieState>, cur: u32) -> u32 {
    if let Some(hub) = states[cur as usize].descendant_leaf_hub {
        return hub;
    }
    #[expect(clippy::cast_possible_truncation)]
    let hub = states.len() as u32;
    states.push(XmlTrieState::new(true));
    states[cur as usize].descendant_leaf_hub = Some(hub);
    hub
}

fn get_or_add_xml_named_edge(
    states: &mut Vec<XmlTrieState>,
    cur: u32,
    name: &str,
    predicate: Option<&XPathPredicate>,
) -> u32 {
    if let Some(edges) = states[cur as usize].by_name.get(name)
        && let Some(edge) = edges.iter().find(|e| e.predicate.as_ref() == predicate)
    {
        return edge.target;
    }
    #[expect(clippy::cast_possible_truncation)]
    let next = states.len() as u32;
    states.push(XmlTrieState::new(false));
    let edges = states[cur as usize]
        .by_name
        .get_or_insert_with(name, Vec::new);
    edges.push(XmlElemEdge {
        predicate: predicate.cloned(),
        target: next,
    });
    next
}

fn get_or_add_xml_any_edge(
    states: &mut Vec<XmlTrieState>,
    cur: u32,
    predicate: Option<&XPathPredicate>,
) -> u32 {
    if let Some(edge) = states[cur as usize]
        .any_elem
        .iter()
        .find(|e| e.predicate.as_ref() == predicate)
    {
        return edge.target;
    }
    #[expect(clippy::cast_possible_truncation)]
    let next = states.len() as u32;
    states.push(XmlTrieState::new(false));
    states[cur as usize].any_elem.push(XmlElemEdge {
        predicate: predicate.cloned(),
        target: next,
    });
    next
}

// ---------------------------------------------------------------------------
// Single-pass XML automaton execution
// ---------------------------------------------------------------------------

/// Outcome of applying a compiled XML path plan to a document root.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum XmlPlanOutcome {
    Unmodified,
    Modified,
    RootDropped,
}

/// Apply all compiled XML epochs to `root`.
pub(crate) fn apply_xml_plan<'a>(
    root: &mut XmlElement<'_>,
    plan: &'a CompiledXmlPlan,
    ctx: &mut RowTransformCtx<'a, '_>,
    budget: &mut TraversalBudget,
) -> Result<XmlPlanOutcome> {
    let mut modified = false;
    for epoch in &plan.epochs {
        ctx.scratch.path_automaton.active_states.clear();
        ctx.scratch.path_automaton.xml_name_ordinals.clear();

        // Transition root against state 0 (Child `/...`) and optional `root_desc_hub` (Descendant `//...`).
        let states = &epoch.states;
        let out = &mut ctx.scratch.path_automaton.active_states;
        transition_xml_elem(root, states, 0, 1, 1, 1, plan.case_insensitive, out);
        if let Some(desc_hub) = epoch.root_desc_hub {
            out.push(ActiveState {
                state: desc_hub,
                mult: 1,
            });
            transition_xml_elem(root, states, desc_hub, 1, 1, 1, plan.case_insensitive, out);
        }
        if out.is_empty() {
            budget.consume_step(ctx.column)?;
            continue;
        }
        merge_active_states(out, 0);
        match visit_xml_element(
            root,
            epoch,
            &plan.rules,
            0,
            plan.case_insensitive,
            ctx,
            budget,
        )? {
            LeafMutation::Dropped => return Ok(XmlPlanOutcome::RootDropped),
            LeafMutation::Modified => modified = true,
            LeafMutation::Unmodified => {}
        }
    }
    Ok(if modified {
        XmlPlanOutcome::Modified
    } else {
        XmlPlanOutcome::Unmodified
    })
}

fn push_xml_matched_target(
    states: &[XmlTrieState],
    out: &mut Vec<ActiveState>,
    target: u32,
    mult: usize,
) {
    out.push(ActiveState {
        state: target,
        mult,
    });
    if let Some(lhub) = states[target as usize].descendant_leaf_hub {
        out.push(ActiveState { state: lhub, mult });
    }
    if let Some(ehub) = states[target as usize].descendant_elem_hub {
        out.push(ActiveState { state: ehub, mult });
    }
}

#[expect(clippy::too_many_arguments)]
fn transition_xml_elem(
    elem: &XmlElement<'_>,
    states: &[XmlTrieState],
    from_state: u32,
    mult: usize,
    name_ordinal: usize,
    any_ordinal: usize,
    case_insensitive: bool,
    out: &mut Vec<ActiveState>,
) {
    let st = &states[from_state as usize];
    if let Some(edges) = st.by_name.get_with_case(elem.name, case_insensitive) {
        for edge in edges {
            if element_matches_predicate(
                elem,
                edge.predicate.as_ref(),
                name_ordinal,
                case_insensitive,
            ) {
                push_xml_matched_target(states, out, edge.target, mult);
            }
        }
    }
    for edge in &st.any_elem {
        if element_matches_predicate(elem, edge.predicate.as_ref(), any_ordinal, case_insensitive) {
            push_xml_matched_target(states, out, edge.target, mult);
        }
    }
}

#[expect(
    clippy::too_many_lines,
    reason = "XML/HTML element automaton traversal handles case-insensitive predicates and attributes"
)]
fn visit_xml_element<'a>(
    elem: &mut XmlElement<'_>,
    epoch: &CompiledXmlEpoch,
    rules: &'a [CompiledLeafRule],
    start: usize,
    case_insensitive: bool,
    ctx: &mut RowTransformCtx<'a, '_>,
    budget: &mut TraversalBudget,
) -> Result<LeafMutation> {
    let end = ctx.scratch.path_automaton.active_states.len();
    let active_mult = sum_active_mult(&ctx.scratch.path_automaton.active_states[start..end]);
    budget.consume_steps(1_usize.saturating_add(active_mult), ctx.column)?;

    if end - start == 1 {
        let active = ctx.scratch.path_automaton.active_states[start];
        let st = &epoch.states[active.state as usize];
        let mut modified = false;
        for &term_idx in &st.terminals {
            let term = &epoch.terminal_pool[term_idx as usize];
            let rule = &rules[term.rule_idx as usize];
            match apply_xml_terminal_on_elem(elem, term, rule, active.mult, case_insensitive, ctx)?
            {
                LeafMutation::Dropped => return Ok(LeafMutation::Dropped),
                LeafMutation::Modified => modified = true,
                LeafMutation::Unmodified => {}
            }
        }
        if !st.has_child_work() || elem.children.is_empty() {
            return Ok(if modified {
                LeafMutation::Modified
            } else {
                LeafMutation::Unmodified
            });
        }
        if visit_xml_children(
            elem,
            epoch,
            rules,
            start,
            end,
            case_insensitive,
            ctx,
            budget,
        )? {
            modified = true;
        }
        return Ok(if modified {
            LeafMutation::Modified
        } else {
            LeafMutation::Unmodified
        });
    }

    ctx.scratch.path_automaton.xml_terminals.clear();
    let mut needs_children = false;
    for pos in start..end {
        let active = ctx.scratch.path_automaton.active_states[pos];
        let st = &epoch.states[active.state as usize];
        if st.has_child_work() {
            needs_children = true;
        }
        for &term_idx in &st.terminals {
            ctx.scratch
                .path_automaton
                .xml_terminals
                .push(MatchedXmlTerminal {
                    rule_idx: epoch.terminal_pool[term_idx as usize].rule_idx,
                    mult: active.mult,
                    terminal_idx: term_idx,
                });
        }
    }

    let term_count = ctx.scratch.path_automaton.xml_terminals.len();
    if term_count > 1 {
        ctx.scratch
            .path_automaton
            .xml_terminals
            .sort_unstable_by_key(|t| t.rule_idx);
    }

    let mut modified = false;
    for i in 0..term_count {
        let matched = ctx.scratch.path_automaton.xml_terminals[i];
        let term = &epoch.terminal_pool[matched.terminal_idx as usize];
        let rule = &rules[matched.rule_idx as usize];
        match apply_xml_terminal_on_elem(elem, term, rule, matched.mult, case_insensitive, ctx)? {
            LeafMutation::Dropped => return Ok(LeafMutation::Dropped),
            LeafMutation::Modified => modified = true,
            LeafMutation::Unmodified => {}
        }
    }

    if !needs_children || elem.children.is_empty() {
        return Ok(if modified {
            LeafMutation::Modified
        } else {
            LeafMutation::Unmodified
        });
    }

    if visit_xml_children(
        elem,
        epoch,
        rules,
        start,
        end,
        case_insensitive,
        ctx,
        budget,
    )? {
        modified = true;
    }
    Ok(if modified {
        LeafMutation::Modified
    } else {
        LeafMutation::Unmodified
    })
}

fn apply_xml_terminal_on_elem<'a>(
    elem: &mut XmlElement<'_>,
    term: &XmlTerminal,
    rule: &'a CompiledLeafRule,
    mult: usize,
    case_insensitive: bool,
    ctx: &mut RowTransformCtx<'a, '_>,
) -> Result<LeafMutation> {
    let mut modified = false;
    match &term.target {
        XmlTerminalTarget::Element => match rule {
            CompiledLeafRule::Keep => {}
            CompiledLeafRule::Drop => return Ok(LeafMutation::Dropped),
            CompiledLeafRule::Null => {
                let before_len = elem.children.len();
                elem.children
                    .retain(|c| !matches!(c, XmlNode::Text(_) | XmlNode::CData(_)));
                if elem.children.len() != before_len {
                    modified = true;
                }
            }
            _ => {
                for _ in 0..mult {
                    match mutate_xml_element_leaf(elem, rule, ctx)? {
                        LeafMutation::Dropped => return Ok(LeafMutation::Dropped),
                        LeafMutation::Modified => modified = true,
                        LeafMutation::Unmodified => {}
                    }
                }
            }
        },
        XmlTerminalTarget::Text => match rule {
            CompiledLeafRule::Keep => {}
            CompiledLeafRule::Drop | CompiledLeafRule::Null => {
                let before_len = elem.children.len();
                elem.children
                    .retain(|c| !matches!(c, XmlNode::Text(_) | XmlNode::CData(_)));
                if elem.children.len() != before_len {
                    modified = true;
                }
            }
            _ => {
                for _ in 0..mult {
                    match mutate_xml_element_leaf(elem, rule, ctx)? {
                        LeafMutation::Dropped => {
                            let before_len = elem.children.len();
                            elem.children
                                .retain(|c| !matches!(c, XmlNode::Text(_) | XmlNode::CData(_)));
                            if elem.children.len() != before_len {
                                modified = true;
                            }
                            break;
                        }
                        LeafMutation::Modified => modified = true,
                        LeafMutation::Unmodified => {}
                    }
                }
            }
        },
        XmlTerminalTarget::Attr(attr_name) => {
            if !matches!(rule, CompiledLeafRule::Keep) {
                let reps = if matches!(rule, CompiledLeafRule::Drop | CompiledLeafRule::Null) {
                    1
                } else {
                    mult
                };
                for _ in 0..reps {
                    if mutate_xml_attributes(
                        elem,
                        Some(attr_name.as_str()),
                        case_insensitive,
                        rule,
                        ctx,
                    )? {
                        modified = true;
                    }
                }
            }
        }
        XmlTerminalTarget::AnyAttr => {
            if !matches!(rule, CompiledLeafRule::Keep) {
                let reps = if matches!(rule, CompiledLeafRule::Drop | CompiledLeafRule::Null) {
                    1
                } else {
                    mult
                };
                for _ in 0..reps {
                    if mutate_xml_attributes(elem, None, case_insensitive, rule, ctx)? {
                        modified = true;
                    }
                }
            }
        }
    }
    Ok(if modified {
        LeafMutation::Modified
    } else {
        LeafMutation::Unmodified
    })
}

#[expect(clippy::too_many_arguments)]
fn visit_xml_children<'a>(
    parent: &mut XmlElement<'_>,
    epoch: &CompiledXmlEpoch,
    rules: &'a [CompiledLeafRule],
    start: usize,
    end: usize,
    case_insensitive: bool,
    ctx: &mut RowTransformCtx<'a, '_>,
    budget: &mut TraversalBudget,
) -> Result<bool> {
    let ord_base = ctx.scratch.path_automaton.xml_name_ordinals.len();
    if epoch.pos_name_count > 0 {
        ctx.scratch
            .path_automaton
            .xml_name_ordinals
            .resize(ord_base + epoch.pos_name_count, 0);
    }

    let mut modified = false;
    let mut any_ordinal = 0_usize;
    let mut write_idx = 0_usize;
    let len = parent.children.len();

    for read_idx in 0..len {
        let dropped = if let XmlNode::Element(child_elem) = &mut parent.children[read_idx] {
            any_ordinal += 1;
            let name_ordinal = if epoch.pos_name_count > 0
                && let Some(&name_id) = epoch
                    .pos_name_map
                    .get_with_case(child_elem.name, case_insensitive)
            {
                let slot = &mut ctx.scratch.path_automaton.xml_name_ordinals[ord_base + name_id];
                *slot += 1;
                *slot
            } else {
                1
            };

            let child_start = ctx.scratch.path_automaton.active_states.len();
            for pos in start..end {
                let active = ctx.scratch.path_automaton.active_states[pos];
                let st = &epoch.states[active.state as usize];
                if st.is_self_loop {
                    ctx.scratch.path_automaton.active_states.push(active);
                }
                transition_xml_elem(
                    child_elem,
                    &epoch.states,
                    active.state,
                    active.mult,
                    name_ordinal,
                    any_ordinal,
                    case_insensitive,
                    &mut ctx.scratch.path_automaton.active_states,
                );
            }

            if ctx.scratch.path_automaton.active_states.len() > child_start {
                merge_active_states(&mut ctx.scratch.path_automaton.active_states, child_start);
                let res = visit_xml_element(
                    child_elem,
                    epoch,
                    rules,
                    child_start,
                    case_insensitive,
                    ctx,
                    budget,
                );
                ctx.scratch
                    .path_automaton
                    .active_states
                    .truncate(child_start);
                match res {
                    Ok(LeafMutation::Dropped) => {
                        modified = true;
                        true
                    }
                    Ok(LeafMutation::Modified) => {
                        modified = true;
                        false
                    }
                    Ok(LeafMutation::Unmodified) => false,
                    Err(err) => {
                        ctx.scratch
                            .path_automaton
                            .xml_name_ordinals
                            .truncate(ord_base);
                        return Err(err);
                    }
                }
            } else {
                false
            }
        } else {
            false
        };

        if !dropped {
            if write_idx != read_idx {
                parent.children.swap(write_idx, read_idx);
            }
            write_idx += 1;
        }
    }
    parent.children.truncate(write_idx);
    ctx.scratch
        .path_automaton
        .xml_name_ordinals
        .truncate(ord_base);
    Ok(modified)
}
