//! Deterministic, entity-consistent synthetic fake value generation (plan §3.4).

use std::fmt::Write as _;
use std::sync::Arc;

use arrow_array::builder::{LargeStringBuilder, StringBuilder};
use arrow_array::{Array, ArrayRef, LargeStringArray, StringArray};
use arrow_schema::DataType;
use unbak_core::{SecretBytes, Sensitive};
use unbak_policy::{EntityType, FakeKind};

use crate::entity::{
    DOMAIN_FAKE, ENTITY_KEY_ABSENT_TAG, ENTITY_KEY_PRESENT_TAG, EntityKeyColumn, FramedHmacPrefix,
    hmac_sha256_framed,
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
    generate_fake_opt(kind, entity_type, Some(entity_key), column_name, key)
}

/// Generate a deterministic synthetic fake string for an optional entity key, tagging `None`
/// with [`ENTITY_KEY_ABSENT_TAG`] (`0x00`) and `Some` with [`ENTITY_KEY_PRESENT_TAG`] (`0x01`)
/// so null entities never collide with any literal string key.
#[must_use]
pub fn generate_fake_opt(
    kind: FakeKind,
    entity_type: &EntityType,
    entity_key: Option<&str>,
    column_name: &str,
    key: &SecretBytes,
) -> String {
    let entity_tag = entity_type.domain_tag().as_bytes();
    let seed = match entity_key {
        Some(ekey) => hmac_sha256_framed(
            key,
            DOMAIN_FAKE,
            &[
                entity_tag,
                ENTITY_KEY_PRESENT_TAG,
                ekey.as_bytes(),
                column_name.as_bytes(),
            ],
        ),
        None => hmac_sha256_framed(
            key,
            DOMAIN_FAKE,
            &[entity_tag, ENTITY_KEY_ABSENT_TAG, column_name.as_bytes()],
        ),
    };
    let mut buf = String::new();
    match format_fake_into(kind, &seed, &mut buf) {
        Some(static_val) => static_val.to_owned(),
        None => buf,
    }
}

/// Format a deterministic synthetic fake value from a 32-byte seed.
///
/// Returns `Some(static_str)` directly for static lookup kinds without touching `buf`,
/// or writes the formatted output into `buf` and returns `None`.
fn format_fake_into(kind: FakeKind, seed: &[u8; 32], buf: &mut String) -> Option<&'static str> {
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
        FakeKind::LastName => Some(pick(&LAST_NAMES, a)),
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
    let keys = EntityKeyColumn::from_slice(entity_keys);
    fake_array_with_keys(column, array, kind, entity_type, &keys, None, key)
}

/// Apply entity-consistent fake generation using a borrowed [`EntityKeyColumn`] view and optional
/// sparse `row_indices` mapping each element of `array` to its original row in `entity_keys`.
pub(crate) fn fake_array_with_keys(
    column: &str,
    array: &dyn Array,
    kind: FakeKind,
    entity_type: &EntityType,
    entity_keys: &EntityKeyColumn<'_>,
    row_indices: Option<&[usize]>,
    key: &SecretBytes,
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
    let col_bytes = column.as_bytes();
    let fake_prefix = FramedHmacPrefix::new(key, DOMAIN_FAKE).with_part(entity_tag);
    let present_prefix = fake_prefix.with_part(ENTITY_KEY_PRESENT_TAG);
    let absent_seed = fake_prefix.finalize_with(&[ENTITY_KEY_ABSENT_TAG, col_bytes]);
    let mut absent_buf = String::new();
    let absent_static = format_fake_into(kind, &absent_seed, &mut absent_buf);
    let absent_val = absent_static.unwrap_or(absent_buf.as_str());
    let mut row_buf = String::with_capacity(48);

    match array.data_type() {
        DataType::Utf8 => {
            let typed = downcast::<StringArray>(array, column)?;
            let mut builder = StringBuilder::with_capacity(n, n.saturating_mul(24));
            for i in 0..n {
                if typed.is_null(i) {
                    builder.append_null();
                } else {
                    let key_row = row_indices
                        .and_then(|rows| rows.get(i).copied())
                        .unwrap_or(i);
                    if let Some(ekey) = entity_keys.get(key_row) {
                        let seed = present_prefix.finalize_with(&[ekey.as_bytes(), col_bytes]);
                        let val =
                            format_fake_into(kind, &seed, &mut row_buf).unwrap_or(row_buf.as_str());
                        builder.append_value(val);
                    } else {
                        builder.append_value(absent_val);
                    }
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        DataType::LargeUtf8 => {
            let typed = downcast::<LargeStringArray>(array, column)?;
            let mut builder = LargeStringBuilder::with_capacity(n, n.saturating_mul(24));
            for i in 0..n {
                if typed.is_null(i) {
                    builder.append_null();
                } else {
                    let key_row = row_indices
                        .and_then(|rows| rows.get(i).copied())
                        .unwrap_or(i);
                    if let Some(ekey) = entity_keys.get(key_row) {
                        let seed = present_prefix.finalize_with(&[ekey.as_bytes(), col_bytes]);
                        let val =
                            format_fake_into(kind, &seed, &mut row_buf).unwrap_or(row_buf.as_str());
                        builder.append_value(val);
                    } else {
                        builder.append_value(absent_val);
                    }
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        other => Err(DeidError::UnsupportedType {
            column: column.to_owned(),
            operation: "fake",
            data_type: format!("{other:?}"),
        }),
    }
}

fn pick<'a>(table: &'a [&'a str], val: u64) -> &'a str {
    let len = u64::try_from(table.len()).unwrap_or(1);
    let idx = usize::try_from(val % len).unwrap_or(0);
    table[idx]
}

fn downcast<'a, T: 'static>(arr: &'a dyn Array, column: &str) -> Result<&'a T> {
    arr.as_any()
        .downcast_ref::<T>()
        .ok_or_else(|| DeidError::UnsupportedType {
            column: column.to_owned(),
            operation: "fake",
            data_type: format!("{:?}", arr.data_type()),
        })
}
