//! Deterministic, entity-consistent synthetic fake value generation (plan §3.4).

use std::borrow::Cow;
use std::collections::HashMap;
use std::fmt;
use std::fmt::Write as _;
use std::sync::Arc;

use arrow_array::builder::GenericStringBuilder;
use arrow_array::{Array, ArrayRef, GenericStringArray, OffsetSizeTrait};
use arrow_schema::DataType;
use unbak_core::{SecretBytes, Sensitive};
use unbak_policy::{DEFAULT_FAKE_EMAIL_DOMAIN, EntityType, FakeKind};
use zeroize::Zeroizing;

use crate::downcast;
#[cfg(any(test, feature = "test-support"))]
use crate::entity::hmac_sha256_framed;
use crate::entity::{
    DOMAIN_FAKE, DOMAIN_FAKE_LINKED, ENTITY_KEY_ABSENT_TAG, ENTITY_KEY_PRESENT_TAG,
    EntityKeyColumn, FramedHmacPrefix, ZeroizingKey,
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

const US_STATES: [&str; 50] = [
    "AL", "AK", "AZ", "AR", "CA", "CO", "CT", "DE", "FL", "GA", "HI", "ID", "IL", "IN", "IA", "KS",
    "KY", "LA", "ME", "MD", "MA", "MI", "MN", "MS", "MO", "MT", "NE", "NV", "NH", "NJ", "NM", "NY",
    "NC", "ND", "OH", "OK", "OR", "PA", "RI", "SC", "SD", "TN", "TX", "UT", "VT", "VA", "WA", "WV",
    "WI", "WY",
];

const COUNTRIES: [&str; 32] = [
    "United States",
    "Canada",
    "United Kingdom",
    "Germany",
    "France",
    "Japan",
    "Australia",
    "Brazil",
    "India",
    "Mexico",
    "Spain",
    "Italy",
    "Netherlands",
    "Sweden",
    "Norway",
    "Switzerland",
    "Singapore",
    "South Korea",
    "Ireland",
    "New Zealand",
    "Belgium",
    "Austria",
    "Denmark",
    "Finland",
    "Portugal",
    "Poland",
    "Czechia",
    "Argentina",
    "Chile",
    "Colombia",
    "South Africa",
    "Thailand",
];

/// RFC 5737 documentation/test IPv4 /24 prefixes (TEST-NET-1, TEST-NET-2, TEST-NET-3).
const RFC5737_PREFIXES: [&str; 3] = ["192.0.2", "198.51.100", "203.0.113"];

/// Generic RFC 2606 `.example` host label prefixes.
const HOST_PREFIXES: [&str; 16] = [
    "app", "api", "auth", "cdn", "db", "edge", "gw", "host", "mail", "node", "portal", "proxy",
    "relay", "svc", "web", "worker",
];

/// Generic URL path prefixes for RFC 2606 `.example` synthetic URLs.
const URL_PATH_SEGMENTS: [&str; 16] = [
    "api", "assets", "audit", "docs", "events", "files", "hooks", "items", "logs", "metrics",
    "portal", "records", "reports", "status", "users", "webhooks",
];

/// Valid Service Canada leading digits for Canadian Social Insurance Numbers
/// (Service Canada does not issue `0` or `8` prefixes to individuals).
const VALID_SIN_PREFIXES: [u8; 8] = [1, 2, 3, 4, 5, 6, 7, 9];

/// ISO 13616 country specification for synthetic IBAN generation.
struct Iso13616Spec {
    country: &'static str,
    prefix: &'static str,
    body_digits: usize,
}

/// Curated European ISO 13616 IBAN specifications (exact official total lengths:
/// DE=22, AT=20, CH=21, DK=18, LU=20, SE=24, GB=22, NL=18).
const ISO13616_SPECS: [Iso13616Spec; 8] = [
    Iso13616Spec {
        country: "DE",
        prefix: "",
        body_digits: 18,
    },
    Iso13616Spec {
        country: "AT",
        prefix: "",
        body_digits: 16,
    },
    Iso13616Spec {
        country: "CH",
        prefix: "",
        body_digits: 17,
    },
    Iso13616Spec {
        country: "DK",
        prefix: "",
        body_digits: 14,
    },
    Iso13616Spec {
        country: "LU",
        prefix: "",
        body_digits: 16,
    },
    Iso13616Spec {
        country: "SE",
        prefix: "",
        body_digits: 20,
    },
    Iso13616Spec {
        country: "GB",
        prefix: "UNBK",
        body_digits: 14,
    },
    Iso13616Spec {
        country: "NL",
        prefix: "UNBK",
        body_digits: 10,
    },
];

/// Compute the ISO 7064 Mod-97-10 remainder for an uppercase ASCII alphanumeric segment.
fn iso7064_mod97(bytes: &[u8]) -> u32 {
    let mut rem: u32 = 0;
    for &byte in bytes {
        if byte.is_ascii_digit() {
            rem = (rem * 10 + u32::from(byte - b'0')) % 97;
        } else if byte.is_ascii_uppercase() {
            let val = u32::from(byte - b'A') + 10;
            rem = (rem * 100 + val) % 97;
        }
    }
    rem
}

/// Compute the 2-digit ISO 13616 / ISO 7064 Mod-97-10 check digits (`02..=98`) for a
/// 2-letter uppercase country code and BBAN body.
fn iso7064_check_digits(country: &[u8], body: &[u8]) -> u8 {
    let mut rem = iso7064_mod97(body);
    for &byte in country {
        let val = u32::from(byte - b'A') + 10;
        rem = (rem * 100 + val) % 97;
    }
    rem = (rem * 100) % 97;
    u8::try_from(98 - rem).unwrap_or(2)
}

/// Compute the Luhn check digit (`0..=9`) for a payload digit slice so appending the check digit
/// passes standard Luhn validation.
fn luhn_check_digit(digits: &[u8]) -> u8 {
    let mut sum: u32 = 0;
    for (rev_idx, &d) in digits.iter().rev().enumerate() {
        let mut val = u32::from(d);
        // Walking right-to-left from the payload digit immediately preceding the check digit,
        // even reverse indices (0, 2, 4, ...) are doubled.
        if rev_idx.is_multiple_of(2) {
            val *= 2;
            if val > 9 {
                val -= 9;
            }
        }
        sum += val;
    }
    u8::try_from((10 - (sum % 10)) % 10).unwrap_or(0)
}

/// Generate a deterministic synthetic fake string seeded by length-prefixed, domain-separated
/// `HMAC-SHA256(key, DOMAIN_FAKE, [entity_type, 0x01, entity_key, column_name])`.
#[cfg(any(test, feature = "test-support"))]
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
#[cfg(any(test, feature = "test-support"))]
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
    match format_fake_into(kind, &seed, linked, None, &mut buf) {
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
/// and [`FakeKind::Email`], and [`FakeKind::Hostname`] and [`FakeKind::Url`] share word `a` for
/// the host label; when `linked` is `false`, existing unlinked indexing is preserved.
///
/// When `email_domain` is `Some(domain)`, [`FakeKind::Email`] and [`FakeKind::UniqueEmail`] emit
/// `@{domain}` instead of `@synthetic.invalid`.
#[expect(clippy::too_many_lines)]
pub(crate) fn format_fake_into(
    kind: FakeKind,
    seed: &[u8; 32],
    linked: bool,
    email_domain: Option<&str>,
    buf: &mut String,
) -> Option<&'static str> {
    let (chunks, _) = seed.as_chunks::<8>();
    let a = u64::from_be_bytes(chunks[0]);
    let b = u64::from_be_bytes(chunks[1]);
    let c = u64::from_be_bytes(chunks[2]);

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
            let domain = email_domain.unwrap_or(DEFAULT_FAKE_EMAIL_DOMAIN);
            let _ = write!(buf, ".{tag:04x}@{domain}");
            None
        }
        FakeKind::UniqueEmail => {
            buf.clear();
            write_uuid_v4(buf, seed);
            buf.push('@');
            buf.push_str(email_domain.unwrap_or(DEFAULT_FAKE_EMAIL_DOMAIN));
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
        FakeKind::Ssn => {
            // Strictly within the SSA never-issued 900..=999 area range, group 01..=99, serial 0001..=9999.
            buf.clear();
            let area = 900 + (a % 100);
            let group = 1 + (b % 99);
            let serial = 1 + (c % 9999);
            let _ = write!(buf, "{area:03}-{group:02}-{serial:04}");
            None
        }
        FakeKind::CreditCard => {
            // 16-digit Luhn-valid synthetic test card starting with non-issued Visa test BIN 400000.
            buf.clear();
            let mut digits = [0_u8; 15];
            digits[0] = 4;
            let body = a % 1_000_000_000;
            let mut rem = body;
            for idx in (6..15).rev() {
                digits[idx] = u8::try_from(rem % 10).unwrap_or(0);
                rem /= 10;
            }
            let check = luhn_check_digit(&digits);
            for d in digits {
                buf.push(char::from(b'0' + d));
            }
            buf.push(char::from(b'0' + check));
            None
        }
        FakeKind::IpAddress => {
            // RFC 5737 documentation IPv4 address (TEST-NET-1 / 2 / 3), host octet 1..=254.
            buf.clear();
            let prefix = pick(&RFC5737_PREFIXES, a);
            let host = 1 + (b % 254);
            let _ = write!(buf, "{prefix}.{host}");
            None
        }
        FakeKind::Url => {
            // RFC 2606 `.example` HTTPS URL; shares host label word `a` with `Hostname` when linked.
            buf.clear();
            let host_word = if linked { a } else { a ^ b };
            let host_prefix = pick(&HOST_PREFIXES, host_word);
            let host_tag = u16::try_from((host_word >> 16) & 0xFFFF).unwrap_or(0);
            let path_segment = pick(&URL_PATH_SEGMENTS, b);
            let path_slug = u16::try_from(c & 0xFFFF).unwrap_or(0);
            let _ = write!(
                buf,
                "https://{host_prefix}-{host_tag:04x}.example/{path_segment}/{path_slug:04x}"
            );
            None
        }
        FakeKind::Hostname => {
            // RFC 2606 `.example` hostname derived from word `a`.
            buf.clear();
            let host_prefix = pick(&HOST_PREFIXES, a);
            let host_tag = u16::try_from((a >> 16) & 0xFFFF).unwrap_or(0);
            let _ = write!(buf, "{host_prefix}-{host_tag:04x}.example");
            None
        }
        FakeKind::MacAddress => {
            // Locally administered unicast IEEE 802 MAC-48 address (U/L=1, I/G=0).
            buf.clear();
            let b0 = (seed[0] & 0xFE) | 0x02;
            let _ = write!(
                buf,
                "{b0:02x}:{:02x}:{:02x}:{:02x}:{:02x}:{:02x}",
                seed[1], seed[2], seed[3], seed[4], seed[5],
            );
            None
        }
        FakeKind::Uuid => {
            // RFC 4122 version 4 UUID derived deterministically from seed[0..16].
            buf.clear();
            write_uuid_v4(buf, seed);
            None
        }
        FakeKind::State => Some(pick(&US_STATES, a)),
        FakeKind::Zip => {
            // Valid 5-digit US ZIP code format (10001..=99900).
            buf.clear();
            let zip = 10_001 + (a % 89_900);
            let _ = write!(buf, "{zip:05}");
            None
        }
        FakeKind::Country => Some(pick(&COUNTRIES, a)),
        FakeKind::Iban => {
            // ISO 13616 IBAN with valid ISO 7064 Mod-97-10 check digits.
            buf.clear();
            let spec = &ISO13616_SPECS[usize::try_from(a % 8).unwrap_or(0)];
            let mut body = [0_u8; 24];
            let mut len = 0_usize;
            for &byte in spec.prefix.as_bytes() {
                body[len] = byte;
                len += 1;
            }
            let mut low = b % 10_000_000_000;
            let mut high = c % 10_000_000_000;
            for i in 0..spec.body_digits {
                let digit = if i < 10 {
                    let d = u8::try_from(low % 10).unwrap_or(0);
                    low /= 10;
                    d
                } else {
                    let d = u8::try_from(high % 10).unwrap_or(0);
                    high /= 10;
                    d
                };
                body[len] = b'0' + digit;
                len += 1;
            }
            let check = iso7064_check_digits(spec.country.as_bytes(), &body[..len]);
            let _ = write!(buf, "{}{check:02}", spec.country);
            for &byte in &body[..len] {
                buf.push(char::from(byte));
            }
            None
        }
        FakeKind::Sin => {
            // 9-digit Luhn-valid Canadian SIN (`NNN-NNN-NNN`) avoiding non-issued prefixes 0 and 8.
            buf.clear();
            let mut digits = [0_u8; 8];
            digits[0] = VALID_SIN_PREFIXES[usize::try_from(a % 8).unwrap_or(0)];
            let mut rem = b % 10_000_000;
            for idx in (1..8).rev() {
                digits[idx] = u8::try_from(rem % 10).unwrap_or(0);
                rem /= 10;
            }
            let check = luhn_check_digit(&digits);
            let _ = write!(
                buf,
                "{}{}{}-{}{}{}-{}{}{}",
                digits[0],
                digits[1],
                digits[2],
                digits[3],
                digits[4],
                digits[5],
                digits[6],
                digits[7],
                check,
            );
            None
        }
    }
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
    fake_array_with_options(
        column,
        array,
        kind,
        entity_type,
        entity_keys,
        link_group,
        None,
        key,
    )
}

/// Apply entity-consistent fake generation with optional `link_group` and `email_domain` to an
/// Arrow `Utf8` or `LargeUtf8` array.
///
/// Preserves `NULL` cells.
///
/// # Errors
/// Returns [`DeidError::LengthMismatch`] if `entity_keys.len() != array.len()`, or
/// [`DeidError::UnsupportedType`] for non-UTF-8 columns.
#[expect(clippy::too_many_arguments)]
pub fn fake_array_with_options(
    column: &str,
    array: &dyn Array,
    kind: FakeKind,
    entity_type: &EntityType,
    entity_keys: &[Option<Sensitive<String>>],
    link_group: Option<&str>,
    email_domain: Option<&str>,
    key: &SecretBytes,
) -> Result<ArrayRef> {
    let keys = EntityKeyColumn::from_slice(entity_keys);
    fake_array_with_cache(
        column,
        array,
        kind,
        entity_type,
        &keys,
        None,
        link_group,
        email_domain,
        key,
        None,
        None,
        #[cfg(test)]
        None,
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

/// Zeroizing per-batch 32-byte seed cache for a single fake rule or [`LinkedFakeSeedCacheKey`],
/// indexed by entity key string.
///
/// Tracks entry presence via [`HashMap`] membership rather than an all-zero sentinel so a genuine
/// all-zero digest can never trigger a false cache miss.
#[derive(Default)]
pub(crate) struct LinkedFakeSeedCache {
    seeds: HashMap<ZeroizingKey, Box<Zeroizing<[u8; 32]>>>,
}

impl fmt::Debug for LinkedFakeSeedCache {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LinkedFakeSeedCache")
            .field("entry_count", &self.seeds.len())
            .finish_non_exhaustive()
    }
}

impl LinkedFakeSeedCache {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    pub(crate) fn get(&self, entity_key: &str) -> Option<[u8; 32]> {
        self.seeds.get(entity_key).map(|seed| ***seed)
    }

    pub(crate) fn insert(&mut self, entity_key: &str, seed: [u8; 32]) {
        self.seeds.insert(
            ZeroizingKey::new(entity_key),
            Box::new(Zeroizing::new(seed)),
        );
    }
}

/// Test-only counters verifying per-batch linked fake seed caching.
#[cfg(test)]
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub(crate) struct FakeSeedLookupStats {
    pub(crate) computations: usize,
    pub(crate) cache_hits: usize,
}

/// Precompiled HMAC-SHA256 prefix and preformatted absent-key value for a `ColumnRule::Fake` rule.
///
/// Built once per column/conditional rule in `DeidTransform::from_plan` and reused across all
/// streaming Arrow batches, avoiding repeated `HmacSha256::new_from_slice` key-schedule setup
/// and absent-key formatting. Underlying HMAC state zeroizes on drop via `hmac/zeroize`, and
/// `Debug` is redacted.
pub(crate) struct CompiledFakePrefixes {
    present_prefix: FramedHmacPrefix,
    absent_val: Cow<'static, str>,
}

impl fmt::Debug for CompiledFakePrefixes {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("CompiledFakePrefixes(<redacted>)")
    }
}

impl CompiledFakePrefixes {
    #[must_use]
    pub(crate) fn compile(
        column: &str,
        kind: FakeKind,
        entity_type: &EntityType,
        link_group: Option<&str>,
        email_domain: Option<&str>,
        key: &SecretBytes,
    ) -> Self {
        let entity_tag = entity_type.domain_tag().as_bytes();
        let (domain, scope_bytes, linked) = match link_group {
            Some(group) => (DOMAIN_FAKE_LINKED, group.trim().as_bytes(), true),
            None => (DOMAIN_FAKE, column.as_bytes(), false),
        };
        let fake_prefix = FramedHmacPrefix::new(key, domain).with_part(entity_tag);
        let present_prefix = fake_prefix.with_part(ENTITY_KEY_PRESENT_TAG);
        let absent_seed =
            Zeroizing::new(fake_prefix.finalize_with(&[ENTITY_KEY_ABSENT_TAG, scope_bytes]));
        let mut buf = String::new();
        let absent_val = match format_fake_into(kind, &absent_seed, linked, email_domain, &mut buf)
        {
            Some(static_val) => Cow::Borrowed(static_val),
            None => Cow::Owned(buf),
        };
        Self {
            present_prefix,
            absent_val,
        }
    }
}

struct FakeSeedLookup<'a> {
    key: &'a SecretBytes,
    domain: &'static [u8],
    entity_tag: &'a [u8],
    scope_bytes: &'a [u8],
    linked: bool,
    kind: FakeKind,
    email_domain: Option<&'a str>,
    precompiled: Option<&'a CompiledFakePrefixes>,
    fake_prefix: Option<FramedHmacPrefix>,
    present_prefix: Option<FramedHmacPrefix>,
    absent_val: Option<Cow<'static, str>>,
    cached_seeds: &'a mut LinkedFakeSeedCache,
    #[cfg(test)]
    stats: Option<&'a mut FakeSeedLookupStats>,
}

impl FakeSeedLookup<'_> {
    fn finalize_present_seed(&mut self, ekey: &str) -> [u8; 32] {
        if let Some(compiled) = self.precompiled {
            return compiled
                .present_prefix
                .finalize_with(&[ekey.as_bytes(), self.scope_bytes]);
        }
        let present_prefix = self.present_prefix.get_or_insert_with(|| {
            let fake_prefix = self.fake_prefix.get_or_insert_with(|| {
                FramedHmacPrefix::new(self.key, self.domain).with_part(self.entity_tag)
            });
            fake_prefix.with_part(ENTITY_KEY_PRESENT_TAG)
        });
        present_prefix.finalize_with(&[ekey.as_bytes(), self.scope_bytes])
    }

    fn seed_for_present(&mut self, ekey: &str) -> [u8; 32] {
        if let Some(seed) = self.cached_seeds.get(ekey) {
            #[cfg(test)]
            if let Some(stats) = self.stats.as_deref_mut() {
                stats.cache_hits += 1;
            }
            return seed;
        }
        let seed = self.finalize_present_seed(ekey);
        self.cached_seeds.insert(ekey, seed);
        #[cfg(test)]
        if let Some(stats) = self.stats.as_deref_mut() {
            stats.computations += 1;
        }
        seed
    }

    fn absent_value(&mut self) -> &str {
        if let Some(compiled) = self.precompiled {
            return compiled.absent_val.as_ref();
        }
        if self.absent_val.is_none() {
            let fake_prefix = self.fake_prefix.get_or_insert_with(|| {
                FramedHmacPrefix::new(self.key, self.domain).with_part(self.entity_tag)
            });
            let absent_seed = Zeroizing::new(
                fake_prefix.finalize_with(&[ENTITY_KEY_ABSENT_TAG, self.scope_bytes]),
            );
            let mut buf = String::new();
            let val = match format_fake_into(
                self.kind,
                &absent_seed,
                self.linked,
                self.email_domain,
                &mut buf,
            ) {
                Some(static_val) => Cow::Borrowed(static_val),
                None => Cow::Owned(buf),
            };
            self.absent_val = Some(val);
        }
        self.absent_val.as_deref().unwrap_or("")
    }
}

/// Apply entity-consistent fake generation with an optional per-batch [`LinkedFakeSeedCache`].
#[expect(clippy::too_many_arguments)]
pub(crate) fn fake_array_with_cache(
    column: &str,
    array: &dyn Array,
    kind: FakeKind,
    entity_type: &EntityType,
    entity_keys: &EntityKeyColumn<'_>,
    row_indices: Option<&[usize]>,
    link_group: Option<&str>,
    email_domain: Option<&str>,
    key: &SecretBytes,
    precompiled: Option<&CompiledFakePrefixes>,
    cached_seeds: Option<&mut LinkedFakeSeedCache>,
    #[cfg(test)] stats: Option<&mut FakeSeedLookupStats>,
) -> Result<ArrayRef> {
    entity_keys.validate_len(column, array.len(), row_indices)?;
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
    let mut local_cache = LinkedFakeSeedCache::new();
    let cached_seeds = cached_seeds.unwrap_or(&mut local_cache);
    let mut lookup = FakeSeedLookup {
        key,
        domain,
        entity_tag,
        scope_bytes,
        linked,
        kind,
        email_domain,
        precompiled,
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
    let email_domain = lookup.email_domain;
    for i in 0..n {
        if typed.is_null(i) {
            builder.append_null();
        } else {
            let key_row = row_indices
                .and_then(|rows| rows.get(i).copied())
                .unwrap_or(i);
            if let Some(ekey) = entity_keys.get(key_row) {
                let seed = lookup.seed_for_present(ekey);
                let val = format_fake_into(kind, &seed, linked, email_domain, &mut row_buf)
                    .unwrap_or(row_buf.as_str());
                builder.append_value(val);
            } else {
                builder.append_value(lookup.absent_value());
            }
        }
    }
    Ok(Arc::new(builder.finish()))
}

fn write_uuid_v4(buf: &mut String, seed: &[u8; 32]) {
    let mut bytes = [0_u8; 16];
    bytes.copy_from_slice(&seed[..16]);
    bytes[6] = (bytes[6] & 0x0F) | 0x40;
    bytes[8] = (bytes[8] & 0x3F) | 0x80;
    let _ = write!(
        buf,
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        bytes[0],
        bytes[1],
        bytes[2],
        bytes[3],
        bytes[4],
        bytes[5],
        bytes[6],
        bytes[7],
        bytes[8],
        bytes[9],
        bytes[10],
        bytes[11],
        bytes[12],
        bytes[13],
        bytes[14],
        bytes[15],
    );
}

fn pick<'a>(table: &'a [&'a str], val: u64) -> &'a str {
    let len = u64::try_from(table.len()).unwrap_or(1);
    let idx = usize::try_from(val % len).unwrap_or(0);
    table[idx]
}

#[cfg(test)]
mod new_fake_kind_tests {
    use super::*;
    use std::net::Ipv4Addr;

    fn luhn_valid(digits: &str) -> bool {
        let mut sum = 0_u32;
        let mut double = false;
        for ch in digits.chars().rev() {
            let Some(mut d) = ch.to_digit(10) else {
                return false;
            };
            if double {
                d *= 2;
                if d > 9 {
                    d -= 9;
                }
            }
            sum += d;
            double = !double;
        }
        sum.is_multiple_of(10)
    }

    fn render(kind: FakeKind, seed: &[u8; 32]) -> String {
        let mut buf = String::new();
        match format_fake_into(kind, seed, false, None, &mut buf) {
            Some(static_val) => static_val.to_owned(),
            None => buf,
        }
    }

    #[test]
    fn new_fake_kinds_are_format_valid_and_deterministic() {
        let key = SecretBytes::new(vec![0x42; 32]);
        let prefix = FramedHmacPrefix::new(&key, DOMAIN_FAKE)
            .with_part(EntityType::Patient.domain_tag().as_bytes())
            .with_part(ENTITY_KEY_PRESENT_TAG);
        for i in 0..200_u32 {
            let entity = format!("patient-{i}");
            let seed = prefix.finalize_with(&[entity.as_bytes(), b"col"]);
            let seed2 = prefix.finalize_with(&[entity.as_bytes(), b"col"]);
            assert_eq!(seed, seed2);

            // SSN: 900..=999-01..=99-0001..=9999
            let fake_tax_id = render(FakeKind::Ssn, &seed);
            let parts: Vec<&str> = fake_tax_id.split('-').collect();
            assert_eq!(parts.len(), 3, "fake_tax_id={fake_tax_id}");
            let area: u32 = parts[0].parse().expect("area");
            let group: u32 = parts[1].parse().expect("group");
            let serial: u32 = parts[2].parse().expect("serial");
            assert!((900..=999).contains(&area), "fake_tax_id={fake_tax_id}");
            assert!((1..=99).contains(&group), "fake_tax_id={fake_tax_id}");
            assert!((1..=9999).contains(&serial), "fake_tax_id={fake_tax_id}");

            // CreditCard: 16 digits starting with 400000 and Luhn-valid
            let fake_pan = render(FakeKind::CreditCard, &seed);
            assert_eq!(fake_pan.len(), 16, "fake_pan={fake_pan}");
            assert!(fake_pan.starts_with("400000"), "fake_pan={fake_pan}");
            assert!(luhn_valid(&fake_pan), "fake_pan={fake_pan} failed Luhn");

            // IpAddress: RFC 5737 TEST-NET-1/2/3
            let ip_str = render(FakeKind::IpAddress, &seed);
            let ip: Ipv4Addr = ip_str.parse().expect("valid IPv4");
            let octets = ip.octets();
            assert!(
                matches!(
                    (octets[0], octets[1], octets[2]),
                    (192, 0, 2) | (198, 51, 100) | (203, 0, 113)
                ),
                "ip={ip_str} not in RFC 5737 ranges"
            );
            assert!((1..=254).contains(&octets[3]), "ip={ip_str}");

            // Uuid: RFC 4122 v4
            let id_val = render(FakeKind::Uuid, &seed);
            assert_eq!(id_val.len(), 36, "id_val={id_val}");
            let bytes = id_val.as_bytes();
            assert_eq!(bytes[8], b'-');
            assert_eq!(bytes[13], b'-');
            assert_eq!(bytes[18], b'-');
            assert_eq!(bytes[23], b'-');
            assert_eq!(bytes[14], b'4', "v4 nibble: {id_val}");
            assert!(
                matches!(bytes[19], b'8' | b'9' | b'a' | b'b'),
                "v4 variant nibble: {id_val}"
            );

            // State: 2-letter US state code
            let state = render(FakeKind::State, &seed);
            assert_eq!(state.len(), 2, "state={state}");
            assert!(US_STATES.contains(&state.as_str()), "state={state}");

            // Zip: 5 ASCII digits
            let zip = render(FakeKind::Zip, &seed);
            assert_eq!(zip.len(), 5, "zip={zip}");
            assert!(zip.bytes().all(|b| b.is_ascii_digit()), "zip={zip}");

            // Country: ISO country name from table
            let country = render(FakeKind::Country, &seed);
            assert!(COUNTRIES.contains(&country.as_str()), "country={country}");
        }
    }

    fn iso13616_valid(value: &str) -> bool {
        if value.len() < 8 || !value.is_ascii() {
            return false;
        }
        let bytes = value.as_bytes();
        if !bytes[0].is_ascii_uppercase()
            || !bytes[1].is_ascii_uppercase()
            || !bytes[2].is_ascii_digit()
            || !bytes[3].is_ascii_digit()
        {
            return false;
        }
        let mut rearranged = Vec::with_capacity(bytes.len());
        rearranged.extend_from_slice(&bytes[4..]);
        rearranged.extend_from_slice(&bytes[..4]);
        iso7064_mod97(&rearranged) == 1
    }

    #[test]
    fn iban_and_sin_fake_kinds_are_format_valid_and_deterministic() {
        let key = SecretBytes::new(vec![0x42; 32]);
        let prefix = FramedHmacPrefix::new(&key, DOMAIN_FAKE)
            .with_part(EntityType::Patient.domain_tag().as_bytes())
            .with_part(ENTITY_KEY_PRESENT_TAG);
        for i in 0..200_u32 {
            let entity = format!("acct-{i}");
            let seed = prefix.finalize_with(&[entity.as_bytes(), b"col"]);

            // IBAN: ISO 13616 country length and mod-97 check digits
            let fake_code = render(FakeKind::Iban, &seed);
            assert_eq!(fake_code, render(FakeKind::Iban, &seed));
            assert!(
                iso13616_valid(&fake_code),
                "fake_code={fake_code} failed ISO 13616 mod-97"
            );
            let expected_len = match &fake_code[..2] {
                "DE" | "GB" => 22,
                "AT" | "LU" => 20,
                "CH" => 21,
                "DK" | "NL" => 18,
                "SE" => 24,
                other => panic!("unexpected ISO 13616 country code: {other}"),
            };
            assert_eq!(fake_code.len(), expected_len, "fake_code={fake_code}");

            // SIN: NNN-NNN-NNN, leading digit not 0 or 8, Luhn-valid
            let fake_num = render(FakeKind::Sin, &seed);
            assert_eq!(fake_num, render(FakeKind::Sin, &seed));
            assert_eq!(fake_num.len(), 11, "fake_num={fake_num}");
            let parts: Vec<&str> = fake_num.split('-').collect();
            assert_eq!(parts.len(), 3, "fake_num={fake_num}");
            assert!(
                parts
                    .iter()
                    .all(|p| p.len() == 3 && p.bytes().all(|b| b.is_ascii_digit())),
                "fake_num={fake_num}"
            );
            let first = fake_num.as_bytes()[0];
            assert!(
                first != b'0' && first != b'8',
                "SIN prefix must avoid 0 and 8: fake_num={fake_num}"
            );
            let digits_only: String = fake_num.chars().filter(char::is_ascii_digit).collect();
            assert_eq!(digits_only.len(), 9, "fake_num={fake_num}");
            assert!(luhn_valid(&digits_only), "fake_num={fake_num} failed Luhn");
        }
    }

    #[test]
    fn network_fake_kinds_are_format_valid_and_deterministic() {
        let key = SecretBytes::new(vec![0x42; 32]);
        let prefix = FramedHmacPrefix::new(&key, DOMAIN_FAKE)
            .with_part(EntityType::Patient.domain_tag().as_bytes())
            .with_part(ENTITY_KEY_PRESENT_TAG);
        for i in 0..200_u32 {
            let entity = format!("device-{i}");
            let seed = prefix.finalize_with(&[entity.as_bytes(), b"col"]);

            // Hostname: RFC 2606 `.example` hostname
            let host = render(FakeKind::Hostname, &seed);
            assert_eq!(host, render(FakeKind::Hostname, &seed));
            assert!(host.ends_with(".example"), "host={host}");
            let label = host.strip_suffix(".example").expect("example suffix");
            let (host_prefix, host_hex) = label.split_once('-').expect("host prefix-hex");
            assert!(HOST_PREFIXES.contains(&host_prefix), "host={host}");
            assert_eq!(host_hex.len(), 4, "host={host}");
            assert!(
                host_hex
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()),
                "host={host}"
            );

            // Url: RFC 2606 `.example` HTTPS URL
            let url = render(FakeKind::Url, &seed);
            assert_eq!(url, render(FakeKind::Url, &seed));
            let without_scheme = url.strip_prefix("https://").expect("https scheme");
            let (url_host, url_path) = without_scheme.split_once('/').expect("url host/path");
            assert!(url_host.ends_with(".example"), "url={url}");
            let (segment, slug) = url_path.split_once('/').expect("url path segment/slug");
            assert!(URL_PATH_SEGMENTS.contains(&segment), "url={url}");
            assert_eq!(slug.len(), 4, "url={url}");
            assert!(
                slug.bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()),
                "url={url}"
            );

            // MacAddress: locally administered unicast lowercase colon-separated hex
            let mac = render(FakeKind::MacAddress, &seed);
            assert_eq!(mac, render(FakeKind::MacAddress, &seed));
            assert_eq!(mac.len(), 17, "mac={mac}");
            let octets: Vec<&str> = mac.split(':').collect();
            assert_eq!(octets.len(), 6, "mac={mac}");
            for octet in &octets {
                assert_eq!(octet.len(), 2, "mac={mac}");
                assert!(
                    octet
                        .bytes()
                        .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()),
                    "mac={mac}"
                );
            }
            let first_octet = u8::from_str_radix(octets[0], 16).expect("first octet hex");
            assert_eq!(first_octet & 0x01, 0, "mac must be unicast: {mac}");
            assert_eq!(
                first_octet & 0x02,
                0x02,
                "mac must be locally administered: {mac}"
            );
        }
    }

    #[test]
    fn linked_hostname_and_url_share_host_label() {
        let key = SecretBytes::new(vec![0x73; 32]);
        for i in 0..50_u32 {
            let entity = format!("device-{i}");
            let linked_host = generate_fake_opt(
                FakeKind::Hostname,
                &EntityType::Patient,
                Some(&entity),
                "hostname",
                Some("device_identity"),
                &key,
            );
            let linked_url = generate_fake_opt(
                FakeKind::Url,
                &EntityType::Patient,
                Some(&entity),
                "webhook_url",
                Some("device_identity"),
                &key,
            );
            let expected_prefix = format!("https://{linked_host}/");
            assert!(
                linked_url.starts_with(&expected_prefix),
                "linked url {linked_url} should share host {linked_host}"
            );
        }
    }

    #[test]
    fn standalone_fake_array_with_cache_reuses_seeds_for_unlinked_and_linked_repeated_keys() {
        use arrow_array::StringArray;

        let key = SecretBytes::new((1_u8..=32).collect::<Vec<_>>());
        let entity_keys: Vec<Option<Sensitive<String>>> = vec![
            Some(Sensitive::new("PAT-A".to_owned())),
            Some(Sensitive::new("PAT-B".to_owned())),
            Some(Sensitive::new("PAT-A".to_owned())),
            Some(Sensitive::new(String::new())),
            None,
            Some(Sensitive::new("PAT-B".to_owned())),
            Some(Sensitive::new(String::new())),
            None,
            Some(Sensitive::new("PAT-A".to_owned())),
            Some(Sensitive::new("PAT-B".to_owned())),
        ];
        let input = StringArray::from(vec!["raw"; entity_keys.len()]);
        let key_col = EntityKeyColumn::from_slice(&entity_keys);

        for link_group in [None, Some("person_grp")] {
            let mut stats = FakeSeedLookupStats::default();
            let out = fake_array_with_cache(
                "email",
                &input,
                FakeKind::Email,
                &EntityType::Patient,
                &key_col,
                None,
                link_group,
                None,
                &key,
                None,
                None,
                Some(&mut stats),
            )
            .expect("fake array");
            let out = out
                .as_any()
                .downcast_ref::<StringArray>()
                .expect("StringArray");

            // 3 distinct present keys ("PAT-A", "PAT-B", ""); 8 present rows => 3 computations + 5 hits.
            // The 2 None rows use absent_val without touching the cache.
            assert_eq!(stats.computations, 3);
            assert_eq!(stats.cache_hits, 5);

            for (i, ekey) in entity_keys.iter().enumerate() {
                let expected = generate_fake_opt(
                    FakeKind::Email,
                    &EntityType::Patient,
                    ekey.as_ref().map(|s| s.expose_secret().as_str()),
                    "email",
                    link_group,
                    &key,
                );
                assert_eq!(out.value(i), expected);
            }
            // Empty string key and NULL key must not collide.
            assert_ne!(out.value(3), out.value(4));
        }
    }

    #[test]
    fn unique_email_is_deterministic_unique_and_supports_custom_domain() {
        use arrow_array::StringArray;
        use std::collections::BTreeSet;

        let key = SecretBytes::new((1_u8..=32).collect::<Vec<_>>());
        let entity_keys: Vec<Option<Sensitive<String>>> = (0..128)
            .map(|i| Some(Sensitive::new(format!("USR-{i:04}"))))
            .chain([None, Some(Sensitive::new("USR-0000".to_owned()))])
            .collect();
        let mut inputs: Vec<Option<&str>> = vec![Some("orig@example.org"); entity_keys.len()];
        inputs[5] = None; // NULL cell must be preserved
        let input = StringArray::from(inputs);

        // Default domain (@synthetic.invalid)
        let out_default = fake_array_with_options(
            "email",
            &input,
            FakeKind::UniqueEmail,
            &EntityType::Patient,
            &entity_keys,
            None,
            None,
            &key,
        )
        .expect("unique_email default domain");
        let out_default = out_default
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("StringArray");

        // Custom domain (@qa.example.test)
        let out_custom = fake_array_with_options(
            "email",
            &input,
            FakeKind::UniqueEmail,
            &EntityType::Patient,
            &entity_keys,
            None,
            Some("qa.example.test"),
            &key,
        )
        .expect("unique_email custom domain");
        let out_custom = out_custom
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("StringArray");

        assert!(out_default.is_null(5));
        assert!(out_custom.is_null(5));

        let mut seen = BTreeSet::new();
        for i in 0..128 {
            if i == 5 {
                continue;
            }
            let def_val = out_default.value(i);
            let cust_val = out_custom.value(i);
            let (def_local, def_dom) = def_val.split_once('@').expect("at sign");
            let (cust_local, cust_dom) = cust_val.split_once('@').expect("at sign");
            assert_eq!(def_dom, "synthetic.invalid");
            assert_eq!(cust_dom, "qa.example.test");
            assert_eq!(def_local, cust_local, "UUID local part must match");
            // RFC 4122 v4 UUID format check (8-4-4-4-12 with version 4 & variant 8/9/a/b)
            assert_eq!(def_local.len(), 36);
            assert_eq!(def_local.as_bytes()[14], b'4');
            assert!(matches!(
                def_local.as_bytes()[19],
                b'8' | b'9' | b'a' | b'b'
            ));
            assert!(seen.insert(def_local.to_owned()), "duplicate UUID at {i}");
        }

        // Absent entity key fallback uses custom domain and differs from present keys
        let absent_custom = out_custom.value(128);
        assert!(absent_custom.ends_with("@qa.example.test"));
        assert!(!seen.contains(absent_custom.split_once('@').expect("at").0));

        // Determinism: repeated entity key USR-0000 at index 129 matches index 0
        assert_eq!(out_default.value(0), out_default.value(129));
        assert_eq!(out_custom.value(0), out_custom.value(129));
    }

    #[test]
    fn email_fake_kind_supports_custom_email_domain() {
        use arrow_array::StringArray;

        let key = SecretBytes::new((1_u8..=32).collect::<Vec<_>>());
        let entity_keys = vec![Some(Sensitive::new("USR-0000".to_owned()))];
        let input = StringArray::from(vec![Some("orig@example.org")]);

        // FakeKind::Email with custom domain preserves local part and replaces domain
        let email_default = fake_array_with_options(
            "email",
            &input,
            FakeKind::Email,
            &EntityType::Patient,
            &entity_keys,
            None,
            None,
            &key,
        )
        .expect("email default");
        let email_custom = fake_array_with_options(
            "email",
            &input,
            FakeKind::Email,
            &EntityType::Patient,
            &entity_keys,
            None,
            Some("qa.example.test"),
            &key,
        )
        .expect("email custom");
        let email_default = email_default
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("StringArray");
        let email_custom = email_custom
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("StringArray");
        let (l1, d1) = email_default.value(0).split_once('@').expect("at");
        let (l2, d2) = email_custom.value(0).split_once('@').expect("at");
        assert_eq!(l1, l2);
        assert_eq!(d1, "synthetic.invalid");
        assert_eq!(d2, "qa.example.test");
    }
}
