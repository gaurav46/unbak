//! Two-pass frequency-preserving categorical resampling (`categorical`) and single-pass weighted
//! custom categorical sampling (`custom_categorical`).
//!
//! - [`CategoricalProfiler`] / [`CategoricalProfile`]: profiles distinct string value frequencies
//!   across one or more Arrow batches while enforcing a configurable `max_categories` cardinality
//!   cap (protecting memory on high-cardinality columns such as raw IDs), then resamples rows from
//!   the observed distribution while preserving `NULL` cells verbatim.
//! - [`WeightedCategoryTable`]: compiles an ordered list of [`CustomCategoryValue`] entries with
//!   optional positive integer weights into a cumulative-weight lookup table for O(log K) sampling.
//! - When `consistent == true`, sampling derives unbiased draws from domain-separated HMAC-SHA256
//!   entity seeds ([`DOMAIN_CATEGORICAL`] / [`DOMAIN_CUSTOM_CATEGORICAL`]). When `consistent == false`,
//!   sampling lazily seeds a zeroized counter-mode HMAC-SHA256 CSPRNG stream from OS entropy
//!   (`getrandom::fill`) and draws unbiased values via rejection sampling.

use std::collections::HashMap;
use std::fmt;
use std::sync::Arc;

use arrow_array::builder::GenericStringBuilder;
use arrow_array::{Array, ArrayRef, GenericStringArray, OffsetSizeTrait};
use arrow_schema::DataType;
use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;
use unbak_core::SecretBytes;
use unbak_policy::{CustomCategoryValue, EntityType, validate_custom_categories};
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

use crate::downcast;
use crate::entity::{
    DOMAIN_CATEGORICAL, DOMAIN_CATEGORICAL_REF, DOMAIN_CUSTOM_CATEGORICAL,
    DOMAIN_CUSTOM_CATEGORICAL_REF, ENTITY_KEY_ABSENT_TAG, ENTITY_KEY_PRESENT_TAG, EntityKeyColumn,
    FramedHmacPrefix,
};
use crate::error::{DeidError, Result};

/// Bounded per-column frequency accumulator for Pass 1 of [`unbak_policy::ColumnRule::Categorical`].
///
/// Tracks distinct UTF-8 string counts up to `max_categories` and fails cleanly with
/// [`DeidError::CategoricalCardinalityExceeded`] (without leaking any cell values) if cardinality
/// exceeds the configured cap.
#[derive(Clone)]
pub struct CategoricalProfiler {
    max_categories: usize,
    counts: HashMap<String, u64>,
    null_count: u64,
    total_rows: u64,
}

impl fmt::Debug for CategoricalProfiler {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CategoricalProfiler")
            .field("max_categories", &self.max_categories)
            .field("distinct_count", &self.counts.len())
            .field("null_count", &self.null_count)
            .field("total_rows", &self.total_rows)
            .finish_non_exhaustive()
    }
}

impl CategoricalProfiler {
    /// Create a new profiler enforcing a maximum of `max_categories` distinct non-null values.
    #[must_use]
    pub fn new(max_categories: usize) -> Self {
        Self {
            max_categories,
            counts: HashMap::new(),
            null_count: 0,
            total_rows: 0,
        }
    }

    /// Configured maximum distinct category count.
    #[must_use]
    pub const fn max_categories(&self) -> usize {
        self.max_categories
    }

    /// Number of distinct non-null category values observed so far.
    #[must_use]
    pub fn distinct_count(&self) -> usize {
        self.counts.len()
    }

    /// Observe all rows in an Arrow `Utf8` or `LargeUtf8` array.
    ///
    /// # Errors
    /// Returns [`DeidError::UnsupportedType`] for non-UTF-8 arrays, or
    /// [`DeidError::CategoricalCardinalityExceeded`] when observing a new distinct value would
    /// exceed `max_categories`.
    pub fn observe_array(&mut self, column: &str, array: &dyn Array) -> Result<()> {
        match array.data_type() {
            DataType::Utf8 => {
                let arr = downcast::<GenericStringArray<i32>>(array, column, "categorical")?;
                self.observe_string_array(column, arr)
            }
            DataType::LargeUtf8 => {
                let arr = downcast::<GenericStringArray<i64>>(array, column, "categorical")?;
                self.observe_string_array(column, arr)
            }
            other => Err(DeidError::UnsupportedType {
                column: column.to_owned(),
                operation: "categorical",
                data_type: format!("{other:?}"),
            }),
        }
    }

    fn observe_string_array<O: OffsetSizeTrait>(
        &mut self,
        column: &str,
        arr: &GenericStringArray<O>,
    ) -> Result<()> {
        for i in 0..arr.len() {
            self.total_rows = self.total_rows.saturating_add(1);
            if arr.is_null(i) {
                self.null_count = self.null_count.saturating_add(1);
                continue;
            }
            let val = arr.value(i);
            if let Some(count) = self.counts.get_mut(val) {
                *count = count.saturating_add(1);
            } else {
                if self.counts.len() >= self.max_categories {
                    return Err(DeidError::CategoricalCardinalityExceeded {
                        column: column.to_owned(),
                        max_categories: self.max_categories,
                    });
                }
                self.counts.insert(val.to_owned(), 1);
            }
        }
        Ok(())
    }

    /// Merge another [`CategoricalProfiler`] into `self`, enforcing `self.max_categories`.
    ///
    /// # Errors
    /// Returns [`DeidError::CategoricalCardinalityExceeded`] if the merged distinct count exceeds
    /// `self.max_categories`.
    pub fn merge(&mut self, other: Self, column: &str) -> Result<()> {
        self.null_count = self.null_count.saturating_add(other.null_count);
        self.total_rows = self.total_rows.saturating_add(other.total_rows);
        for (val, count) in other.counts {
            if let Some(existing) = self.counts.get_mut(val.as_str()) {
                *existing = existing.saturating_add(count);
            } else {
                if self.counts.len() >= self.max_categories {
                    return Err(DeidError::CategoricalCardinalityExceeded {
                        column: column.to_owned(),
                        max_categories: self.max_categories,
                    });
                }
                self.counts.insert(val, count);
            }
        }
        Ok(())
    }

    /// Finalize accumulated counts into an immutable [`CategoricalProfile`] for Pass 2 resampling.
    #[must_use]
    pub fn finish(self) -> CategoricalProfile {
        let mut entries: Vec<(String, u64)> = self
            .counts
            .into_iter()
            .filter(|&(_, count)| count > 0)
            .collect();
        entries.sort_unstable_by(|(a, _), (b, _)| a.cmp(b));
        let mut values = Vec::with_capacity(entries.len());
        let mut cumulative_weights = Vec::with_capacity(entries.len());
        let mut running: u64 = 0;
        for (val, count) in entries {
            running = running.saturating_add(count);
            values.push(val);
            cumulative_weights.push(running);
        }
        CategoricalProfile {
            values,
            cumulative_weights,
            total_weight: running,
            null_count: self.null_count,
            total_rows: self.total_rows,
        }
    }
}

/// Immutable frequency distribution profile produced by [`CategoricalProfiler::finish`].
///
/// Entries are canonically ordered by UTF-8 value so identical source distributions always yield
/// identical cumulative-weight lookup tables regardless of batch arrival order.
#[derive(Clone, PartialEq, Eq)]
pub struct CategoricalProfile {
    values: Vec<String>,
    cumulative_weights: Vec<u64>,
    total_weight: u64,
    null_count: u64,
    total_rows: u64,
}

impl fmt::Debug for CategoricalProfile {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CategoricalProfile")
            .field("distinct_count", &self.values.len())
            .field("total_weight", &self.total_weight)
            .field("null_count", &self.null_count)
            .field("total_rows", &self.total_rows)
            .finish_non_exhaustive()
    }
}

impl CategoricalProfile {
    /// Number of distinct non-null categories in the profile.
    #[must_use]
    pub fn distinct_count(&self) -> usize {
        self.values.len()
    }

    /// Total non-null rows profiled.
    #[must_use]
    pub const fn total_weight(&self) -> u64 {
        self.total_weight
    }

    /// Total `NULL` rows profiled.
    #[must_use]
    pub const fn null_count(&self) -> u64 {
        self.null_count
    }

    /// Total rows profiled (`total_weight + null_count`).
    #[must_use]
    pub const fn total_rows(&self) -> u64 {
        self.total_rows
    }

    /// Select a category given an unbiased draw in `0..self.total_weight`.
    #[must_use]
    pub fn pick(&self, draw: u64) -> Option<&str> {
        if self.total_weight == 0 || self.values.is_empty() {
            return None;
        }
        let idx = self.cumulative_weights.partition_point(|&cw| cw <= draw);
        self.values
            .get(idx)
            .or_else(|| self.values.last())
            .map(String::as_str)
    }
}

/// Compiled cumulative-weight lookup table for [`unbak_policy::ColumnRule::CustomCategorical`].
#[derive(Clone, PartialEq, Eq)]
pub struct WeightedCategoryTable {
    values: Vec<String>,
    cumulative_weights: Vec<u64>,
    total_weight: u64,
}

impl fmt::Debug for WeightedCategoryTable {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WeightedCategoryTable")
            .field("category_count", &self.values.len())
            .field("total_weight", &self.total_weight)
            .finish_non_exhaustive()
    }
}

impl WeightedCategoryTable {
    /// Compile an ordered list of [`CustomCategoryValue`] entries into a lookup table.
    ///
    /// # Errors
    /// Returns [`DeidError::Policy`] if the list is empty, exceeds bounds, or contains a zero weight.
    pub fn from_entries(
        table_name: &str,
        column: &str,
        entries: &[CustomCategoryValue],
    ) -> Result<Self> {
        let total_weight = validate_custom_categories(entries).map_err(|reason| {
            unbak_policy::PolicyError::InvalidRule {
                table: table_name.to_owned(),
                column: column.to_owned(),
                reason,
            }
        })?;
        let mut values = Vec::with_capacity(entries.len());
        let mut cumulative_weights = Vec::with_capacity(entries.len());
        let mut running: u64 = 0;
        for entry in entries {
            let w = u64::from(entry.weight.unwrap_or(1));
            running = running.saturating_add(w);
            values.push(entry.value.clone());
            cumulative_weights.push(running);
        }
        Ok(Self {
            values,
            cumulative_weights,
            total_weight,
        })
    }

    /// Total sum of weights across all custom categories (guaranteed `>= 1`).
    #[must_use]
    pub const fn total_weight(&self) -> u64 {
        self.total_weight
    }

    /// Select a category given an unbiased draw in `0..self.total_weight`.
    #[must_use]
    pub fn pick(&self, draw: u64) -> &str {
        let idx = self.cumulative_weights.partition_point(|&cw| cw <= draw);
        self.values
            .get(idx)
            .or_else(|| self.values.last())
            .map_or("", String::as_str)
    }
}

/// Lazily seeded, automatically zeroized counter-mode `HMAC-SHA256` CSPRNG stream for unkeyed
/// categorical sampling.
pub(crate) struct CategoricalCsprngStream {
    mac: Option<Hmac<Sha256>>,
    counter: u64,
    rng_buf: [u8; 32],
    rng_pos: usize,
    #[cfg(test)]
    seed_count: usize,
}

impl Default for CategoricalCsprngStream {
    fn default() -> Self {
        Self {
            mac: None,
            counter: 0,
            rng_buf: [0_u8; 32],
            rng_pos: 32,
            #[cfg(test)]
            seed_count: 0,
        }
    }
}

impl fmt::Debug for CategoricalCsprngStream {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("CategoricalCsprngStream(<redacted>)")
    }
}

impl Zeroize for CategoricalCsprngStream {
    fn zeroize(&mut self) {
        self.mac = None;
        self.counter.zeroize();
        self.rng_buf.zeroize();
        self.rng_pos = self.rng_buf.len();
    }
}

impl Drop for CategoricalCsprngStream {
    fn drop(&mut self) {
        self.zeroize();
    }
}

impl ZeroizeOnDrop for CategoricalCsprngStream {}

impl CategoricalCsprngStream {
    #[cfg(test)]
    pub(crate) const fn seed_count(&self) -> usize {
        self.seed_count
    }

    fn seed_mac(column: &str, operation: &'static str) -> Result<Hmac<Sha256>> {
        let mut seed = Zeroizing::new([0_u8; 32]);
        getrandom::fill(&mut seed[..]).map_err(|_| DeidError::RngFailed {
            column: column.to_owned(),
            operation,
        })?;
        // HMAC-SHA256 accepts keys of any length (RFC 2104); `new_from_slice` is infallible for HMAC.
        #[expect(clippy::expect_used)]
        Ok(Hmac::<Sha256>::new_from_slice(&seed[..]).expect("HMAC-SHA256 accepts any key size"))
    }

    fn refill(&mut self, column: &str, operation: &'static str) -> Result<()> {
        if self.counter == u64::MAX {
            self.mac = None;
            self.counter = 0;
        }
        let base_mac = if let Some(mac) = self.mac.as_ref() {
            mac
        } else {
            let mac = Self::seed_mac(column, operation)?;
            #[cfg(test)]
            {
                self.seed_count += 1;
            }
            self.counter = 0;
            self.mac.insert(mac)
        };
        let mut block_mac = base_mac.clone();
        block_mac.update(&self.counter.to_be_bytes());
        let digest = block_mac.finalize().into_bytes();
        self.rng_buf.copy_from_slice(&digest);
        self.counter += 1;
        self.rng_pos = 0;
        Ok(())
    }

    fn next_u64(&mut self, column: &str, operation: &'static str) -> Result<u64> {
        if self.rng_pos + 8 > self.rng_buf.len() {
            self.refill(column, operation)?;
        }
        let chunk: [u8; 8] = [
            self.rng_buf[self.rng_pos],
            self.rng_buf[self.rng_pos + 1],
            self.rng_buf[self.rng_pos + 2],
            self.rng_buf[self.rng_pos + 3],
            self.rng_buf[self.rng_pos + 4],
            self.rng_buf[self.rng_pos + 5],
            self.rng_buf[self.rng_pos + 6],
            self.rng_buf[self.rng_pos + 7],
        ];
        self.rng_pos += 8;
        Ok(u64::from_be_bytes(chunk))
    }

    fn sample_uniform_u64(
        &mut self,
        total_weight: u64,
        column: &str,
        operation: &'static str,
    ) -> Result<u64> {
        if total_weight <= 1 {
            return Ok(0);
        }
        let limit = u64::MAX - (u64::MAX % total_weight);
        loop {
            let v = self.next_u64(column, operation)?;
            if v < limit {
                return Ok(v % total_weight);
            }
        }
    }
}

/// Derive an unbiased draw in `0..total_weight` from a 32-byte HMAC-SHA256 digest.
#[must_use]
fn uniform_u64_from_seed(seed: &[u8; 32], total_weight: u64) -> u64 {
    if total_weight <= 1 {
        return 0;
    }
    let limit = u64::MAX - (u64::MAX % total_weight);
    for chunk in seed.as_chunks::<8>().0 {
        let v = u64::from_be_bytes(*chunk);
        if v < limit {
            return v % total_weight;
        }
    }
    let fallback = u64::from_be_bytes([
        seed[0], seed[1], seed[2], seed[3], seed[4], seed[5], seed[6], seed[7],
    ]);
    fallback % total_weight
}

/// Resample an Arrow `Utf8` or `LargeUtf8` array from a finalized [`CategoricalProfile`],
/// preserving `NULL` cells verbatim.
///
/// # Errors
/// Returns [`DeidError::UnsupportedType`] for non-UTF-8 columns, [`DeidError::LengthMismatch`] if
/// `entity_keys` length mismatches `array.len()`, or [`DeidError::RngFailed`] if the OS CSPRNG
/// fails in unkeyed mode.
#[expect(clippy::too_many_arguments)]
pub(crate) fn categorical_array_with_profile(
    column: &str,
    array: &dyn Array,
    profile: &CategoricalProfile,
    entity_type: &EntityType,
    entity_keys: Option<&EntityKeyColumn<'_>>,
    row_indices: Option<&[usize]>,
    key: Option<&SecretBytes>,
    use_ref_domain: bool,
    rng: &mut CategoricalCsprngStream,
) -> Result<ArrayRef> {
    if let Some(keys) = entity_keys {
        let expected_len = row_indices.map_or(array.len(), <[usize]>::len);
        if row_indices.is_none() && keys.len() != expected_len {
            return Err(DeidError::LengthMismatch {
                column: column.to_owned(),
                expected: expected_len,
                actual: keys.len(),
            });
        }
    }
    let domain = if use_ref_domain {
        DOMAIN_CATEGORICAL_REF
    } else {
        DOMAIN_CATEGORICAL
    };
    match array.data_type() {
        DataType::Utf8 => {
            let arr = downcast::<GenericStringArray<i32>>(array, column, "categorical")?;
            let out = resample_string_array::<i32, _>(
                column,
                "categorical",
                domain,
                arr,
                profile.total_weight(),
                |draw| profile.pick(draw).unwrap_or(""),
                entity_type,
                entity_keys,
                row_indices,
                key,
                rng,
            )?;
            Ok(Arc::new(out))
        }
        DataType::LargeUtf8 => {
            let arr = downcast::<GenericStringArray<i64>>(array, column, "categorical")?;
            let out = resample_string_array::<i64, _>(
                column,
                "categorical",
                domain,
                arr,
                profile.total_weight(),
                |draw| profile.pick(draw).unwrap_or(""),
                entity_type,
                entity_keys,
                row_indices,
                key,
                rng,
            )?;
            Ok(Arc::new(out))
        }
        other => Err(DeidError::UnsupportedType {
            column: column.to_owned(),
            operation: "categorical",
            data_type: format!("{other:?}"),
        }),
    }
}

/// Apply single-pass weighted sampling from a [`WeightedCategoryTable`] to an Arrow `Utf8` or
/// `LargeUtf8` array, preserving `NULL` cells verbatim.
///
/// # Errors
/// Returns [`DeidError::UnsupportedType`] for non-UTF-8 columns, [`DeidError::LengthMismatch`] if
/// `entity_keys` length mismatches `array.len()`, or [`DeidError::RngFailed`] if the OS CSPRNG
/// fails in unkeyed mode.
#[expect(clippy::too_many_arguments)]
pub(crate) fn custom_categorical_array_with_table(
    column: &str,
    array: &dyn Array,
    table: &WeightedCategoryTable,
    entity_type: &EntityType,
    entity_keys: Option<&EntityKeyColumn<'_>>,
    row_indices: Option<&[usize]>,
    key: Option<&SecretBytes>,
    use_ref_domain: bool,
    rng: &mut CategoricalCsprngStream,
) -> Result<ArrayRef> {
    if let Some(keys) = entity_keys {
        let expected_len = row_indices.map_or(array.len(), <[usize]>::len);
        if row_indices.is_none() && keys.len() != expected_len {
            return Err(DeidError::LengthMismatch {
                column: column.to_owned(),
                expected: expected_len,
                actual: keys.len(),
            });
        }
    }
    let domain = if use_ref_domain {
        DOMAIN_CUSTOM_CATEGORICAL_REF
    } else {
        DOMAIN_CUSTOM_CATEGORICAL
    };
    match array.data_type() {
        DataType::Utf8 => {
            let arr = downcast::<GenericStringArray<i32>>(array, column, "custom_categorical")?;
            let out = resample_string_array::<i32, _>(
                column,
                "custom_categorical",
                domain,
                arr,
                table.total_weight(),
                |draw| table.pick(draw),
                entity_type,
                entity_keys,
                row_indices,
                key,
                rng,
            )?;
            Ok(Arc::new(out))
        }
        DataType::LargeUtf8 => {
            let arr = downcast::<GenericStringArray<i64>>(array, column, "custom_categorical")?;
            let out = resample_string_array::<i64, _>(
                column,
                "custom_categorical",
                domain,
                arr,
                table.total_weight(),
                |draw| table.pick(draw),
                entity_type,
                entity_keys,
                row_indices,
                key,
                rng,
            )?;
            Ok(Arc::new(out))
        }
        other => Err(DeidError::UnsupportedType {
            column: column.to_owned(),
            operation: "custom_categorical",
            data_type: format!("{other:?}"),
        }),
    }
}

/// Transform a `Utf8` or `LargeUtf8` array using a pre-computed [`CategoricalProfile`].
///
/// # Errors
/// Returns [`DeidError::UnsupportedType`] or [`DeidError::RngFailed`].
pub fn categorical_array(
    column: &str,
    array: &dyn Array,
    profile: &CategoricalProfile,
    entity_type: &EntityType,
    entity_keys: Option<&[Option<unbak_core::Sensitive<String>>]>,
    key: Option<&SecretBytes>,
) -> Result<ArrayRef> {
    let ek_col = entity_keys.map(EntityKeyColumn::from_slice);
    let mut rng = CategoricalCsprngStream::default();
    categorical_array_with_profile(
        column,
        array,
        profile,
        entity_type,
        ek_col.as_ref(),
        None,
        key,
        false,
        &mut rng,
    )
}

/// Apply single-pass weighted sampling from `entries` to an Arrow `Utf8` or `LargeUtf8` array.
///
/// # Errors
/// Returns [`DeidError::Policy`] for invalid category entries, [`DeidError::UnsupportedType`] for
/// non-UTF-8 columns, or [`DeidError::RngFailed`] if the OS CSPRNG fails in unkeyed mode.
pub fn custom_categorical_array(
    column: &str,
    array: &dyn Array,
    entries: &[CustomCategoryValue],
    entity_type: &EntityType,
    entity_keys: Option<&[Option<unbak_core::Sensitive<String>>]>,
    key: Option<&SecretBytes>,
) -> Result<ArrayRef> {
    let table = WeightedCategoryTable::from_entries("<standalone>", column, entries)?;
    let ek_col = entity_keys.map(EntityKeyColumn::from_slice);
    let mut rng = CategoricalCsprngStream::default();
    custom_categorical_array_with_table(
        column,
        array,
        &table,
        entity_type,
        ek_col.as_ref(),
        None,
        key,
        false,
        &mut rng,
    )
}

#[expect(clippy::too_many_arguments)]
fn resample_string_array<'a, O, F>(
    column: &str,
    operation: &'static str,
    domain: &[u8],
    arr: &GenericStringArray<O>,
    total_weight: u64,
    pick_fn: F,
    entity_type: &EntityType,
    entity_keys: Option<&EntityKeyColumn<'_>>,
    row_indices: Option<&[usize]>,
    key: Option<&SecretBytes>,
    rng: &mut CategoricalCsprngStream,
) -> Result<GenericStringArray<O>>
where
    O: OffsetSizeTrait,
    F: Fn(u64) -> &'a str,
{
    let len = arr.len();
    let mut builder = GenericStringBuilder::<O>::with_capacity(len, arr.value_data().len());

    if total_weight == 0 {
        for _ in 0..len {
            builder.append_null();
        }
        return Ok(builder.finish());
    }

    if let Some(secret) = key {
        let entity_tag = entity_type.domain_tag().as_bytes();
        let col_bytes = column.as_bytes();
        let prefix = FramedHmacPrefix::new(secret, domain).with_part(entity_tag);
        let present_prefix = prefix.with_part(ENTITY_KEY_PRESENT_TAG);
        let absent_seed = prefix.finalize_with(&[ENTITY_KEY_ABSENT_TAG, col_bytes]);

        for i in 0..len {
            if arr.is_null(i) {
                builder.append_null();
                continue;
            }
            let seed = if let Some(keys) = entity_keys {
                let row_idx = row_indices.map_or(i, |idxs| idxs[i]);
                match keys.get(row_idx) {
                    Some(ekey) => present_prefix.finalize_with(&[ekey.as_bytes(), col_bytes]),
                    None => absent_seed,
                }
            } else {
                present_prefix.finalize_with(&[arr.value(i).as_bytes(), col_bytes])
            };
            let draw = uniform_u64_from_seed(&seed, total_weight);
            builder.append_value(pick_fn(draw));
        }
    } else {
        for i in 0..len {
            if arr.is_null(i) {
                builder.append_null();
                continue;
            }
            let draw = rng.sample_uniform_u64(total_weight, column, operation)?;
            builder.append_value(pick_fn(draw));
        }
    }

    Ok(builder.finish())
}

/// Sample a single custom categorical string for a leaf sub-rule (`json_mask`, `xml_mask`, or
/// `regex_mask`).
///
/// # Errors
/// Returns [`DeidError::RngFailed`] if the OS CSPRNG fails in unkeyed mode.
pub(crate) fn sample_custom_categorical_leaf<'a>(
    column: &str,
    raw_value: &str,
    table: &'a WeightedCategoryTable,
    consistent_prefix: Option<&FramedHmacPrefix>,
    entity_key: Option<&str>,
    scope_bytes: &[u8],
    rng: &mut CategoricalCsprngStream,
) -> Result<&'a str> {
    let draw = if let Some(prefix) = consistent_prefix {
        let seed = match entity_key {
            Some(ekey) => {
                prefix.finalize_with(&[ENTITY_KEY_PRESENT_TAG, ekey.as_bytes(), scope_bytes])
            }
            None => {
                prefix.finalize_with(&[ENTITY_KEY_PRESENT_TAG, raw_value.as_bytes(), scope_bytes])
            }
        };
        uniform_u64_from_seed(&seed, table.total_weight())
    } else {
        rng.sample_uniform_u64(table.total_weight(), column, "custom_categorical")?
    };
    Ok(table.pick(draw))
}

#[cfg(test)]
mod tests {
    use super::*;
    use arrow_array::{Array, Int64Array, LargeStringArray, RecordBatch, StringArray};
    use arrow_schema::{DataType, Field, Schema};
    use std::collections::{BTreeMap, HashMap};
    use std::sync::Arc;
    use unbak_core::{ColumnMeta, SecretBytes, Sensitive, TableId, TableMeta, Transform};
    use unbak_keys::{EnvelopeKeyProvider, FileKekProvider};
    use unbak_policy::{
        ClassificationLabel, ColumnPolicy, ColumnRule, CustomCategoryValue, EntityBinding,
        EntityType, EnvironmentTag, PolicyCompiler, PolicySpec, PolicyState, TableMode,
        TablePolicy,
    };
    use unbak_types::{LogicalType, NativeType};

    use crate::DeidTransform;

    fn test_secret() -> SecretBytes {
        SecretBytes::new(vec![0x5a; 32])
    }

    fn make_batch(ids: &[i64], vals: &[Option<&str>]) -> RecordBatch {
        let schema = Arc::new(Schema::new(vec![
            Field::new("patient_id", DataType::Int64, false),
            Field::new("plan_tier", DataType::Utf8, true),
        ]));
        RecordBatch::try_new(
            schema,
            vec![
                Arc::new(Int64Array::from(ids.to_vec())),
                Arc::new(StringArray::from(vals.to_vec())),
            ],
        )
        .expect("record batch")
    }

    #[tokio::test]
    #[expect(clippy::too_many_lines)]
    async fn two_pass_categorical_preserves_frequencies_nulls_and_consistency() {
        let table_id = TableId::new("dbo", "Patients");
        let meta = TableMeta {
            id: table_id.clone(),
            columns: vec![
                ColumnMeta {
                    name: "patient_id".into(),
                    ordinal: 0,
                    native_type: NativeType::new("bigint"),
                    logical_type: LogicalType::Int64,
                    nullable: false,
                    is_primary_key: true,
                },
                ColumnMeta {
                    name: "plan_tier".into(),
                    ordinal: 1,
                    native_type: NativeType::new("nvarchar"),
                    logical_type: LogicalType::Utf8,
                    nullable: true,
                    is_primary_key: false,
                },
            ],
            primary_key: vec!["patient_id".into()],
            foreign_keys: vec![],
            estimated_rows: None,
            estimated_bytes: None,
        };
        let policy = PolicySpec {
            subsetting: None,
            id: "cat-test".into(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![TablePolicy {
                table: table_id.clone(),
                mode: TableMode::default(),
                columns: vec![
                    ColumnPolicy::new("patient_id", ColumnRule::Keep),
                    ColumnPolicy::new(
                        "plan_tier",
                        ColumnRule::Categorical {
                            consistent: true,
                            key_ref: Some("cat_key".into()),
                            max_categories: None,
                            consistent_with: None,
                        },
                    ),
                ],
                row_rules: vec![],
                entity_binding: Some(EntityBinding {
                    table: table_id,
                    primary_entity: EntityType::Patient,
                    key_column: "patient_id".into(),
                    link_entity: None,
                }),
                extra_entity_keys: BTreeMap::new(),
            }],
        };
        let classifications = BTreeMap::from([
            ("patient_id".to_owned(), ClassificationLabel::Public),
            ("plan_tier".to_owned(), ClassificationLabel::PhiQuasi),
        ]);

        let compiled = PolicyCompiler::compile(&policy, &meta, &classifications).expect("compile");
        let mut keks = BTreeMap::new();
        keks.insert("kek-unit".to_owned(), vec![0x44_u8; 32]);
        let kek = Arc::new(FileKekProvider::from_map("kek-unit", keks).expect("kek"));
        let key_store = EnvelopeKeyProvider::new(kek);
        key_store
            .wrap_and_store("cat_key", "categorical", &[0x33_u8; 32])
            .await
            .expect("wrap key");

        let mut xform = DeidTransform::from_plan(compiled, &key_store)
            .await
            .expect("from_plan");
        assert!(xform.needs_categorical_profiling());

        // Build 2 batches of 500 rows each: 70% Gold, 20% Silver, 10% Bronze, plus 100 NULLs.
        let mut ids1 = Vec::new();
        let mut vals1 = Vec::new();
        let mut ids2 = Vec::new();
        let mut vals2 = Vec::new();
        for i in 0..500_i64 {
            ids1.push(i);
            vals1.push(if i % 10 == 0 {
                None
            } else if i % 10 < 7 {
                Some("Gold")
            } else if i % 10 < 9 {
                Some("Silver")
            } else {
                Some("Bronze")
            });
            // Repeat some patient_ids in batch 2 to verify entity consistency across batches.
            ids2.push(if i < 50 { i } else { i + 500 });
            vals2.push(if i % 10 == 0 {
                None
            } else if i % 10 < 7 {
                Some("Gold")
            } else if i % 10 < 9 {
                Some("Silver")
            } else {
                Some("Bronze")
            });
        }
        let b1 = make_batch(&ids1, &vals1);
        let b2 = make_batch(&ids2, &vals2);

        // Pass 1: profile both batches.
        xform.profile_batch(&b1).expect("profile b1");
        xform.profile_batch(&b2).expect("profile b2");
        xform.finalize_categorical_profiles();

        // Pass 2: transform both batches.
        let out1 = xform.apply(b1).expect("apply b1");
        let out2 = xform.apply(b2).expect("apply b2");

        let col1 = out1
            .column(1)
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("utf8");
        let col2 = out2
            .column(1)
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("utf8");

        let mut counts: HashMap<&str, usize> = HashMap::new();
        let mut nulls = 0_usize;
        for col in [col1, col2] {
            for i in 0..col.len() {
                if col.is_null(i) {
                    nulls += 1;
                } else {
                    *counts.entry(col.value(i)).or_default() += 1;
                }
            }
        }
        assert_eq!(nulls, 100, "exact NULL count must be preserved");
        let gold = *counts.get("Gold").unwrap_or(&0);
        let silver = *counts.get("Silver").unwrap_or(&0);
        let bronze = *counts.get("Bronze").unwrap_or(&0);
        assert_eq!(gold + silver + bronze, 900);
        assert!(gold > silver && silver > bronze, "counts={counts:?}");

        // Entity consistency: rows 1..50 (non-null) have identical patient_id in b1 and b2.
        for i in 1..50 {
            if !col1.is_null(i) && !col2.is_null(i) {
                assert_eq!(col1.value(i), col2.value(i));
            }
        }
    }

    #[test]
    fn categorical_profiler_enforces_max_categories_without_leaking_values() {
        let mut profiler = CategoricalProfiler::new(2);
        let arr = StringArray::from(vec![
            Some("SECRET_CANARY_ALPHA"),
            Some("SECRET_CANARY_BETA"),
            Some("SECRET_CANARY_GAMMA"),
        ]);
        let err = profiler
            .observe_array("plan_tier", &arr)
            .expect_err("must exceed max_categories");
        assert!(matches!(
            err,
            DeidError::CategoricalCardinalityExceeded {
                max_categories: 2,
                ..
            }
        ));
        let msg = err.to_string();
        assert!(
            !msg.contains("SECRET_CANARY"),
            "error leaked cell value: {msg}"
        );
    }

    #[test]
    fn custom_categorical_weighted_sampling_and_consistency() {
        let values = vec![
            CustomCategoryValue {
                value: "Gold".into(),
                weight: Some(70),
            },
            CustomCategoryValue {
                value: "Silver".into(),
                weight: Some(20),
            },
            CustomCategoryValue {
                value: "Bronze".into(),
                weight: Some(10),
            },
        ];
        let table = WeightedCategoryTable::from_entries("dbo.Patients", "plan_tier", &values)
            .expect("table");
        let key = test_secret();

        let input: Vec<Option<&str>> = (0..1000)
            .map(|i| if i % 20 == 0 { None } else { Some("orig") })
            .collect();
        let arr: ArrayRef = Arc::new(LargeStringArray::from(input));
        let ekeys: Vec<Option<Sensitive<String>>> = (0..1000)
            .map(|i| Some(Sensitive::new(format!("E{}", i % 250))))
            .collect();

        let mut rng = CategoricalCsprngStream::default();
        let out = custom_categorical_array_with_table(
            "plan_tier",
            &arr,
            &table,
            &EntityType::Patient,
            Some(&EntityKeyColumn::from_slice(&ekeys)),
            None,
            Some(&key),
            false,
            &mut rng,
        )
        .expect("custom categorical");

        let out_arr = out
            .as_any()
            .downcast_ref::<LargeStringArray>()
            .expect("LargeUtf8 preserved");

        let mut counts: HashMap<&str, usize> = HashMap::new();
        let mut nulls = 0_usize;
        for i in 0..out_arr.len() {
            if out_arr.is_null(i) {
                nulls += 1;
            } else {
                *counts.entry(out_arr.value(i)).or_default() += 1;
            }
        }
        assert_eq!(nulls, 50);
        let gold = *counts.get("Gold").unwrap_or(&0);
        let silver = *counts.get("Silver").unwrap_or(&0);
        let bronze = *counts.get("Bronze").unwrap_or(&0);
        assert_eq!(gold + silver + bronze, 950);
        assert!(gold > silver && silver > bronze, "counts={counts:?}");

        // Entity E1 appears at row 1 and row 251 -> must produce identical output.
        assert_eq!(out_arr.value(1), out_arr.value(251));
    }

    #[test]
    fn categorical_profiler_finish_canonical_utf8_order_regardless_of_arrival_or_merge_order() {
        let mut p1 = CategoricalProfiler::new(16);
        p1.observe_array(
            "tier",
            &StringArray::from(vec![
                Some("Zulu"),
                Some("Alpha"),
                None,
                Some("Mike"),
                Some("Alpha"),
                Some("Bravo"),
                Some("Zulu"),
                Some("Zulu"),
            ]),
        )
        .expect("observe p1");

        let mut p2a = CategoricalProfiler::new(16);
        p2a.observe_array(
            "tier",
            &StringArray::from(vec![Some("Bravo"), Some("Zulu"), None, Some("Alpha")]),
        )
        .expect("observe p2a");
        let mut p2b = CategoricalProfiler::new(16);
        p2b.observe_array(
            "tier",
            &StringArray::from(vec![
                Some("Zulu"),
                Some("Mike"),
                Some("Alpha"),
                Some("Zulu"),
            ]),
        )
        .expect("observe p2b");
        p2a.merge(p2b, "tier").expect("merge");

        let prof1 = p1.finish();
        let prof2 = p2a.finish();
        assert_eq!(prof1, prof2);
        assert_eq!(prof1.values, vec!["Alpha", "Bravo", "Mike", "Zulu"]);
        assert_eq!(prof1.cumulative_weights, vec![2, 3, 4, 7]);
        assert_eq!(prof1.total_weight(), 7);
        assert_eq!(prof1.null_count(), 1);
        assert_eq!(prof1.total_rows(), 8);
    }

    #[test]
    fn categorical_csprng_stream_lazy_seeding_single_seed_reseed_and_zeroize() {
        let mut stream = CategoricalCsprngStream::default();
        assert!(stream.mac.is_none());
        assert_eq!(stream.seed_count(), 0);

        // `total_weight <= 1` skips OS RNG seeding.
        assert_eq!(
            stream
                .sample_uniform_u64(0, "tier", "categorical")
                .expect("weight 0"),
            0
        );
        assert_eq!(
            stream
                .sample_uniform_u64(1, "tier", "categorical")
                .expect("weight 1"),
            0
        );
        assert!(stream.mac.is_none());
        assert_eq!(stream.seed_count(), 0);

        // 500 draws should seed once and advance counter across many 32-byte blocks.
        for _ in 0..500 {
            let draw = stream
                .sample_uniform_u64(100, "tier", "categorical")
                .expect("draw");
            assert!(draw < 100);
        }
        assert!(stream.mac.is_some());
        assert_eq!(stream.seed_count(), 1);
        assert!(stream.counter >= 125);

        // Force counter to u64::MAX and exhaust current block; next draw must reseed and reset counter.
        stream.counter = u64::MAX;
        stream.rng_pos = stream.rng_buf.len();
        let _ = stream
            .sample_uniform_u64(100, "tier", "categorical")
            .expect("reseed at u64::MAX");
        assert!(stream.mac.is_some());
        assert_eq!(stream.seed_count(), 2);
        assert_eq!(stream.counter, 1);

        // Zeroize clears HMAC state and buffer; subsequent draw lazily reseeds.
        stream.zeroize();
        assert!(stream.mac.is_none());
        assert_eq!(stream.counter, 0);
        assert_eq!(stream.rng_buf, [0_u8; 32]);
        assert_eq!(stream.rng_pos, 32);

        let _ = stream
            .sample_uniform_u64(10, "tier", "categorical")
            .expect("reseed after zeroize");
        assert!(stream.mac.is_some());
        assert_eq!(stream.seed_count(), 3);
        assert_eq!(stream.counter, 1);
    }

    #[test]
    fn unkeyed_columnar_categorical_and_custom_categorical_reuse_single_seed() {
        let input: Vec<Option<&str>> = (0..256)
            .map(|i| if i % 16 == 0 { None } else { Some("orig") })
            .collect();
        let arr: ArrayRef = Arc::new(StringArray::from(input));

        let mut profiler = CategoricalProfiler::new(8);
        profiler
            .observe_array(
                "tier",
                &StringArray::from(vec![Some("Gold"), Some("Silver"), Some("Bronze")]),
            )
            .expect("observe");
        let profile = profiler.finish();

        let table = WeightedCategoryTable::from_entries(
            "dbo.Patients",
            "tier",
            &[
                CustomCategoryValue {
                    value: "A".into(),
                    weight: Some(3),
                },
                CustomCategoryValue {
                    value: "B".into(),
                    weight: Some(7),
                },
            ],
        )
        .expect("table");

        let mut rng = CategoricalCsprngStream::default();
        let _ = categorical_array_with_profile(
            "tier",
            &arr,
            &profile,
            &EntityType::Patient,
            None,
            None,
            None,
            false,
            &mut rng,
        )
        .expect("unkeyed categorical");
        assert_eq!(rng.seed_count(), 1);

        let _ = custom_categorical_array_with_table(
            "tier",
            &arr,
            &table,
            &EntityType::Patient,
            None,
            None,
            None,
            false,
            &mut rng,
        )
        .expect("unkeyed custom_categorical");
        assert_eq!(
            rng.seed_count(),
            1,
            "reusing one stream across both columns must only seed once"
        );
    }
}
