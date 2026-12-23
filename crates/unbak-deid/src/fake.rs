//! Deterministic, entity-consistent synthetic fake value generation (plan §3.4).

use std::borrow::Cow;
use std::fmt;
use std::fmt::Write as _;
use std::sync::Arc;

use arrow_array::builder::GenericStringBuilder;
use arrow_array::{Array, ArrayRef, GenericStringArray, OffsetSizeTrait};
use arrow_schema::DataType;
use unbak_core::{SecretBytes, Sensitive};
use unbak_policy::{EntityType, FakeKind};
use zeroize::Zeroizing;

use crate::downcast;
use crate::entity::{
    DOMAIN_FAKE, DOMAIN_FAKE_LINKED, ENTITY_KEY_ABSENT_TAG, ENTITY_KEY_PRESENT_TAG,
    EntityKeyColumn, FramedHmacPrefix, hmac_sha256_framed,
};
use crate::error::{DeidError, Result};

const FIRST_NAMES: [&str; 64] = [
    "Alex", "Jordan", "Morgan", "Taylor", "Casey", "Riley", "Avery", "Quinn", "Skyler", "Cameron",
    "Devon", "Emerson", "Finley", "Harper", "Hayden", "Jamie", "Kendall", "Logan", "Micah", "Noah",
    "Owen", "Parker", "Peyton", "Reagan", "Rowan", "Sage", "Sam", "Sawyer", "Sydney", "Tatum",
    "Elena", "Marcus", "Priya", "Mateo", "Nadia", "Kenji", "Sofia", "Tariq", "Hannah", "Lucas",
    "Amara", "Daniel", "Mei", "Victor", "Clara", "Isaac", "Leila", "Caleb", "Maya", "Adrian",
    "Zara", "Julian", "Nora", "Felix", "Iris", "Roman", "Tessa", "Gavin", "Sienna", "Darius",
    "Freya", "Elliot", "Kira", "Miles",
];

const LAST_NAMES: [&str; 64] = [
    "Rivera",
    "Patel",
    "Chen",
    "Okafor",
    "Novak",
    "Sato",
    "Kowalski",
    "Mercer",
    "Vargas",
    "Haddad",
    "Lindqvist",
    "Bauer",
    "Castillo",
    "Desai",
    "Ferreira",
    "Gallagher",
    "Hayashi",
    "Ibrahim",
    "Jensen",
    "Keller",
    "Laurent",
    "Mendoza",
    "Nakamura",
    "Ortega",
    "Petrov",
    "Quintero",
    "Ramos",
    "Salazar",
    "Takahashi",
    "Usman",
    "Valdez",
    "Walsh",
    "Xu",
    "Yamamoto",
    "Zimmerman",
    "Alvarez",
    "Bennett",
    "Cho",
    "Delgado",
    "Ellis",
    "Foster",
    "Garza",
    "Holloway",
    "Ibarra",
    "Joshi",
    "Kapoor",
    "Lombardi",
    "Malik",
    "Nolan",
    "Olsen",
    "Park",
    "Reeves",
    "Serrano",
    "Tran",
    "Upton",
    "Vance",
    "Whitaker",
    "Yates",
    "Zuniga",
    "Bhatia",
    "Chavez",
    "Diaz",
    "Espinoza",
    "Farrell",
];

const STREET_NAMES: [&str; 32] = [
    "Oakview",
    "Maple",
    "Cedar",
    "Pinecrest",
    "Meadow",
    "Willow",
    "Birch",
    "Sycamore",
    "Highland",
    "Riverbend",
    "Lakeview",
    "Summit",
    "Creekside",
    "Harbor",
    "Parkway",
    "Sunset",
    "Ridgeway",
    "Valley",
    "Forest",
    "Brookside",
    "Clearwater",
    "Fairview",
    "Greenbriar",
    "Hillside",
    "Laurel",
    "Orchard",
    "Prairie",
    "Redwood",
    "Silverleaf",
    "Stonebridge",
    "Timberline",
    "Woodland",
];

const STREET_SUFFIXES: [&str; 8] = ["Ave", "St", "Rd", "Ln", "Dr", "Ct", "Way", "Blvd"];

const CITIES: [&str; 32] = [
    "Northbridge",
    "Oakridge",
    "Fairhaven",
    "Westbrook",
    "Clearview",
    "Riverdale",
    "Pinehurst",
    "Lakewood",
    "Millbrook",
    "Crestview",
    "Greenfield",
    "Stonehaven",
    "Brookhaven",
    "Mapleton",
    "Cedarville",
    "Sunridge",
    "Bayview",
    "Ashford",
    "Springdale",
    "Hillcrest",
    "Meadowbrook",
    "Silverton",
    "Woodridge",
    "Harborview",
    "Glenwood",
    "Rockford",
    "Briarwood",
    "Highpoint",
    "Parkside",
    "Ridgefield",
    "Southgate",
    "Eastwood",
];

const COMPANIES: [&str; 16] = [
    "Northwind Health",
    "Cascade Clinical",
    "Summit Care Systems",
    "Harborview Medical",
    "Clearwater Diagnostics",
    "Pinecrest Labs",
    "Evergreen Wellness",
    "Meadowbrook Clinics",
    "Redwood Health Group",
    "Silverleaf Partners",
    "Brookside Care",
    "Highland Bio",
    "Crestview Solutions",
    "Oakridge Analytics",
    "Lakeview Services",
    "Timberline Networks",
];

/// Generate a deterministic synthetic fake string seeded by length-prefixed, domain-separated
/// `HMAC-SHA256(key, DOMAIN_FAKE, [entity_type, 0x01, entity_key, column_name])`.
#[must_use]
pub fn generate_fake(
    kind: FakeKind,
    entity_type: &EntityType,
    entity_key: &str,
    column_name: &str,
    key: &SecretBytes,
) -> String {
    generate_fake_opt(kind, entity_type, Some(entity_key), column_name, None, key)
}

/// Generate a deterministic synthetic fake string for an optional entity key, tagging `None`
/// with [`ENTITY_KEY_ABSENT_TAG`] (`0x00`) and `Some` with [`ENTITY_KEY_PRESENT_TAG`] (`0x01`)
/// so null entities never collide with any literal string key.
///
/// When `link_group` is `Some(group)`, derives the HMAC-SHA256 seed using [`DOMAIN_FAKE_LINKED`]
/// and the trimmed group name instead of `column_name`, and aligns `FakeKind::LastName` with
/// `FakeKind::FullName` / `FakeKind::Email` so linked columns describe the same synthetic person.
#[must_use]
pub fn generate_fake_opt(
    kind: FakeKind,
    entity_type: &EntityType,
    entity_key: Option<&str>,
    column_name: &str,
    link_group: Option<&str>,
    key: &SecretBytes,
) -> String {
    let entity_tag = entity_type.domain_tag().as_bytes();
    let (domain, scope, linked) = match link_group {
        Some(group) => (DOMAIN_FAKE_LINKED, group.trim().as_bytes(), true),
        None => (DOMAIN_FAKE, column_name.as_bytes(), false),
    };
    let seed = match entity_key {
        Some(ekey) => hmac_sha256_framed(
            key,
            domain,
            &[entity_tag, ENTITY_KEY_PRESENT_TAG, ekey.as_bytes(), scope],
        ),
        None => hmac_sha256_framed(key, domain, &[entity_tag, ENTITY_KEY_ABSENT_TAG, scope]),
    };
    let mut buf = String::new();
    match format_fake_into(kind, &seed, linked, &mut buf) {
        Some(static_val) => static_val.to_owned(),
        None => buf,
    }
}

/// Format a deterministic synthetic fake value from a 32-byte seed.
///
/// Returns `Some(static_str)` directly for static lookup kinds without touching `buf`,
/// or writes the formatted output into `buf` and returns `None`.
///
/// When `linked` is `true`, [`FakeKind::LastName`] reads word `b` to match [`FakeKind::FullName`]
/// and [`FakeKind::Email`]; when `linked` is `false`, existing unlinked indexing is preserved.
pub(crate) fn format_fake_into(
    kind: FakeKind,
    seed: &[u8; 32],
    linked: bool,
    buf: &mut String,
) -> Option<&'static str> {
    let a = u64::from_be_bytes([
        seed[0], seed[1], seed[2], seed[3], seed[4], seed[5], seed[6], seed[7],
    ]);
    let b = u64::from_be_bytes([
        seed[8], seed[9], seed[10], seed[11], seed[12], seed[13], seed[14], seed[15],
    ]);
    let c = u64::from_be_bytes([
        seed[16], seed[17], seed[18], seed[19], seed[20], seed[21], seed[22], seed[23],
    ]);

    match kind {
        FakeKind::FirstName => Some(pick(&FIRST_NAMES, a)),
        FakeKind::LastName => Some(pick(&LAST_NAMES, if linked { b } else { a })),
        FakeKind::FullName => {
            buf.clear();
            buf.push_str(pick(&FIRST_NAMES, a));
            buf.push(' ');
            buf.push_str(pick(&LAST_NAMES, b));
            None
        }
        FakeKind::Email => {
            buf.clear();
            for byte in pick(&FIRST_NAMES, a).bytes() {
                buf.push(char::from(byte.to_ascii_lowercase()));
            }
            buf.push('.');
            for byte in pick(&LAST_NAMES, b).bytes() {
                buf.push(char::from(byte.to_ascii_lowercase()));
            }
            let tag = u16::try_from(c & 0xFFFF).unwrap_or(0);
            let _ = write!(buf, ".{tag:04x}@synthetic.invalid");
            None
        }
        FakeKind::Phone => {
            // Strictly within the NANP fictional 555-0100..555-0199 range.
            buf.clear();
            let line = 100 + (a % 100);
            let area = 200 + (b % 700);
            let _ = write!(buf, "({area:03}) 555-{line:04}");
            None
        }
        FakeKind::Address => {
            buf.clear();
            let number = 100 + (a % 9900);
            let street = pick(&STREET_NAMES, b);
            let suffix = pick(&STREET_SUFFIXES, c);
            let _ = write!(buf, "{number} {street} {suffix}");
            None
        }
        FakeKind::Mrn => {
            buf.clear();
            let num = a % 100_000_000;
            let _ = write!(buf, "SYN-MRN-{num:08}");
            None
        }
        FakeKind::City => Some(pick(&CITIES, a)),
        FakeKind::Company => Some(pick(&COMPANIES, a)),
    }
}

/// Apply entity-consistent fake generation to an Arrow `Utf8` or `LargeUtf8` array.
///
/// Preserves `NULL` cells.
///
/// # Errors
/// Returns [`DeidError::LengthMismatch`] if `entity_keys.len() != array.len()`, or
/// [`DeidError::UnsupportedType`] for non-UTF-8 columns.
pub fn fake_array(
    column: &str,
    array: &dyn Array,
    kind: FakeKind,
    entity_type: &EntityType,
    entity_keys: &[Option<Sensitive<String>>],
    key: &SecretBytes,
) -> Result<ArrayRef> {
    fake_array_with_link_group(column, array, kind, entity_type, entity_keys, None, key)
}

/// Apply entity-consistent fake generation with an optional `link_group` to an Arrow `Utf8` or
/// `LargeUtf8` array.
///
/// When `link_group` is `Some(group)`, columns in the same group share a linked entity seed so
/// `FirstName`, `LastName`, `FullName`, and `Email` emit coherent values on every row.
/// Preserves `NULL` cells.
///
/// # Errors
/// Returns [`DeidError::LengthMismatch`] if `entity_keys.len() != array.len()`, or
/// [`DeidError::UnsupportedType`] for non-UTF-8 columns.
pub fn fake_array_with_link_group(
    column: &str,
    array: &dyn Array,
    kind: FakeKind,
    entity_type: &EntityType,
    entity_keys: &[Option<Sensitive<String>>],
    link_group: Option<&str>,
    key: &SecretBytes,
) -> Result<ArrayRef> {
    let keys = EntityKeyColumn::from_slice(entity_keys);
    fake_array_with_keys(
        column,
        array,
        kind,
        entity_type,
        &keys,
        None,
        link_group,
        key,
    )
}

/// Cache key for per-batch linked fake HMAC-SHA256 seed caches shared across columnar and
/// semi-structured fake rules.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct LinkedFakeSeedCacheKey<'a> {
    pub(crate) entity_key_column: &'a str,
    pub(crate) entity_type: &'a EntityType,
    pub(crate) key_ref: &'a str,
    pub(crate) link_group: &'a str,
}

/// Zeroizing per-batch 32-byte seed cache for a single [`LinkedFakeSeedCacheKey`].
///
/// Uses an explicit presence bitmap (`populated`) rather than an all-zero sentinel so a genuine
/// all-zero digest can never trigger a false cache miss.
pub(crate) struct LinkedFakeSeedCache {
    seeds: Zeroizing<Vec<[u8; 32]>>,
    populated: Vec<bool>,
}

impl fmt::Debug for LinkedFakeSeedCache {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LinkedFakeSeedCache")
            .field("capacity", &self.populated.len())
            .finish_non_exhaustive()
    }
}

impl LinkedFakeSeedCache {
    pub(crate) fn new(batch_rows: usize) -> Self {
        Self {
            seeds: Zeroizing::new(vec![[0_u8; 32]; batch_rows]),
            populated: vec![false; batch_rows],
        }
    }

    pub(crate) fn get(&self, row: usize) -> Option<[u8; 32]> {
        if self.populated.get(row).copied().unwrap_or(false) {
            self.seeds.get(row).copied()
        } else {
            None
        }
    }

    pub(crate) fn insert(&mut self, row: usize, seed: [u8; 32]) {
        if let (Some(slot), Some(flag)) = (self.seeds.get_mut(row), self.populated.get_mut(row)) {
            *slot = seed;
            *flag = true;
        }
    }
}

/// Test-only counters verifying per-batch linked fake seed caching.
#[cfg(test)]
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub(crate) struct FakeSeedLookupStats {
    pub(crate) computations: usize,
    pub(crate) cache_hits: usize,
}

struct FakeSeedLookup<'a> {
    key: &'a SecretBytes,
    domain: &'static [u8],
    entity_tag: &'a [u8],
    scope_bytes: &'a [u8],
    linked: bool,
    kind: FakeKind,
    fake_prefix: Option<FramedHmacPrefix>,
    present_prefix: Option<FramedHmacPrefix>,
    absent_val: Option<Cow<'static, str>>,
    cached_seeds: Option<&'a mut LinkedFakeSeedCache>,
    #[cfg(test)]
    stats: Option<&'a mut FakeSeedLookupStats>,
}

impl FakeSeedLookup<'_> {
    fn seed_for_present(&mut self, key_row: usize, ekey: &str) -> [u8; 32] {
        if self.linked {
            if let Some(cache) = self.cached_seeds.as_deref_mut() {
                if let Some(seed) = cache.get(key_row) {
                    #[cfg(test)]
                    if let Some(stats) = self.stats.as_deref_mut() {
                        stats.cache_hits += 1;
                    }
                    return seed;
                }
                let present_prefix = self.present_prefix.get_or_insert_with(|| {
                    let fake_prefix = self.fake_prefix.get_or_insert_with(|| {
                        FramedHmacPrefix::new(self.key, self.domain).with_part(self.entity_tag)
                    });
                    fake_prefix.with_part(ENTITY_KEY_PRESENT_TAG)
                });
                let seed = present_prefix.finalize_with(&[ekey.as_bytes(), self.scope_bytes]);
                cache.insert(key_row, seed);
                #[cfg(test)]
                if let Some(stats) = self.stats.as_deref_mut() {
                    stats.computations += 1;
                }
                return seed;
            }
            #[cfg(test)]
            if let Some(stats) = self.stats.as_deref_mut() {
                stats.computations += 1;
            }
        }
        let present_prefix = self.present_prefix.get_or_insert_with(|| {
            let fake_prefix = self.fake_prefix.get_or_insert_with(|| {
                FramedHmacPrefix::new(self.key, self.domain).with_part(self.entity_tag)
            });
            fake_prefix.with_part(ENTITY_KEY_PRESENT_TAG)
        });
        present_prefix.finalize_with(&[ekey.as_bytes(), self.scope_bytes])
    }

    fn absent_value(&mut self) -> &str {
        if self.absent_val.is_none() {
            let fake_prefix = self.fake_prefix.get_or_insert_with(|| {
                FramedHmacPrefix::new(self.key, self.domain).with_part(self.entity_tag)
            });
            let absent_seed = fake_prefix.finalize_with(&[ENTITY_KEY_ABSENT_TAG, self.scope_bytes]);
            let mut buf = String::new();
            let val = match format_fake_into(self.kind, &absent_seed, self.linked, &mut buf) {
                Some(static_val) => Cow::Borrowed(static_val),
                None => Cow::Owned(buf),
            };
            self.absent_val = Some(val);
        }
        self.absent_val.as_deref().unwrap_or("")
    }
}

/// Apply entity-consistent fake generation using a borrowed [`EntityKeyColumn`] view and optional
/// sparse `row_indices` mapping each element of `array` to its original row in `entity_keys`.
#[allow(clippy::too_many_arguments)]
pub(crate) fn fake_array_with_keys(
    column: &str,
    array: &dyn Array,
    kind: FakeKind,
    entity_type: &EntityType,
    entity_keys: &EntityKeyColumn<'_>,
    row_indices: Option<&[usize]>,
    link_group: Option<&str>,
    key: &SecretBytes,
) -> Result<ArrayRef> {
    fake_array_with_cache(
        column,
        array,
        kind,
        entity_type,
        entity_keys,
        row_indices,
        link_group,
        key,
        None,
        #[cfg(test)]
        None,
    )
}

/// Apply entity-consistent fake generation with an optional per-batch [`LinkedFakeSeedCache`].
#[allow(clippy::too_many_arguments)]
pub(crate) fn fake_array_with_cache(
    column: &str,
    array: &dyn Array,
    kind: FakeKind,
    entity_type: &EntityType,
    entity_keys: &EntityKeyColumn<'_>,
    row_indices: Option<&[usize]>,
    link_group: Option<&str>,
    key: &SecretBytes,
    cached_seeds: Option<&mut LinkedFakeSeedCache>,
    #[cfg(test)] stats: Option<&mut FakeSeedLookupStats>,
) -> Result<ArrayRef> {
    let n = array.len();
    let actual_key_len = row_indices.map_or_else(|| entity_keys.len(), <[usize]>::len);
    if actual_key_len != n {
        return Err(DeidError::LengthMismatch {
            column: column.to_owned(),
            expected: n,
            actual: actual_key_len,
        });
    }
    if !matches!(array.data_type(), DataType::Utf8 | DataType::LargeUtf8) {
        return Err(DeidError::UnsupportedType {
            column: column.to_owned(),
            operation: "fake",
            data_type: format!("{:?}", array.data_type()),
        });
    }

    let entity_tag = entity_type.domain_tag().as_bytes();
    let (domain, scope_bytes, linked) = match link_group {
        Some(group) => (DOMAIN_FAKE_LINKED, group.trim().as_bytes(), true),
        None => (DOMAIN_FAKE, column.as_bytes(), false),
    };
    let mut lookup = FakeSeedLookup {
        key,
        domain,
        entity_tag,
        scope_bytes,
        linked,
        kind,
        fake_prefix: None,
        present_prefix: None,
        absent_val: None,
        cached_seeds,
        #[cfg(test)]
        stats,
    };

    match array.data_type() {
        DataType::Utf8 => {
            fake_utf8_array::<i32>(column, array, kind, entity_keys, row_indices, &mut lookup)
        }
        DataType::LargeUtf8 => {
            fake_utf8_array::<i64>(column, array, kind, entity_keys, row_indices, &mut lookup)
        }
        other => Err(DeidError::UnsupportedType {
            column: column.to_owned(),
            operation: "fake",
            data_type: format!("{other:?}"),
        }),
    }
}

fn fake_utf8_array<O: OffsetSizeTrait>(
    column: &str,
    array: &dyn Array,
    kind: FakeKind,
    entity_keys: &EntityKeyColumn<'_>,
    row_indices: Option<&[usize]>,
    lookup: &mut FakeSeedLookup<'_>,
) -> Result<ArrayRef> {
    let n = array.len();
    let typed = downcast::<GenericStringArray<O>>(array, column, "fake")?;
    let mut builder = GenericStringBuilder::<O>::with_capacity(n, n.saturating_mul(24));
    let mut row_buf = String::with_capacity(48);
    let linked = lookup.linked;
    for i in 0..n {
        if typed.is_null(i) {
            builder.append_null();
        } else {
            let key_row = row_indices
                .and_then(|rows| rows.get(i).copied())
                .unwrap_or(i);
            if let Some(ekey) = entity_keys.get(key_row) {
                let seed = lookup.seed_for_present(key_row, ekey);
                let val =
                    format_fake_into(kind, &seed, linked, &mut row_buf).unwrap_or(row_buf.as_str());
                builder.append_value(val);
            } else {
                builder.append_value(lookup.absent_value());
            }
        }
    }
    Ok(Arc::new(builder.finish()))
}

fn pick<'a>(table: &'a [&'a str], val: u64) -> &'a str {
    let len = u64::try_from(table.len()).unwrap_or(1);
    let idx = usize::try_from(val % len).unwrap_or(0);
    table[idx]
}
