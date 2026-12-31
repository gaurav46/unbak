//! Comprehensive unit & integration tests for `record`, `page`, `record_cd`, and
//! `page_compression`.
//!
//! Exercises all record/page type variants, CD wire-value decoders, PAGE compression `CI`
//! parsing, dictionary & prefix expansion, and bounds/bomb-protection error branches.

#![forbid(unsafe_code)]
#![expect(clippy::expect_used)]

use source_mssql_bak::error::BakError;
use source_mssql_bak::page::{PAGE_HEADER_SIZE, PAGE_SIZE, Page, PageType};
use source_mssql_bak::page_compression::{
    CI_FLAG_HAS_ANCHOR, CI_FLAG_HAS_DICTIONARY, CI_HEADER_SIZE, CI_TAG, MAX_PAGE_DICT_ENTRIES,
    PAGE_FLAG_HAS_CI, PAGE_SYM_ANCHOR_PREFIX, PAGE_SYM_COMPACT_DICT_BIT, PAGE_SYM_DICT_LITERAL,
    PAGE_SYM_DICT_PREFIX, PageCompressionInfoRef, PageDictionary, ResolvedPageColumn,
    build_ci_bytes, resolve_page_cd_column_ref,
};
use source_mssql_bak::record::{RecordType, parse_record};
use source_mssql_bak::record_cd::{
    CD_FLAG_HAS_LONG_DATA, CD_TAG_PRIMARY, CdColumnValue, CdRecordScratch, decode_cd_bigint,
    decode_cd_char_into, decode_cd_date, decode_cd_datetime_us, decode_cd_datetime2_ns,
    decode_cd_datetime2_us, decode_cd_decimal, decode_cd_fixed_binary, decode_cd_float,
    decode_cd_int, decode_cd_money, decode_cd_nchar_into, decode_cd_real,
    decode_cd_smalldatetime_us, decode_cd_smallint, decode_cd_smallmoney, decode_cd_time_ns,
    decode_cd_tinyint, decode_cd_uniqueidentifier, parse_cd_record_into, parse_cd_record_page_into,
};

fn build_cd(descriptors: &[u8], short_region: &[u8], long_entries: &[(&[u8], bool)]) -> Vec<u8> {
    let mut rec = Vec::new();
    rec.push(
        CD_TAG_PRIMARY
            | if long_entries.is_empty() {
                0
            } else {
                CD_FLAG_HAS_LONG_DATA
            },
    );
    let count = descriptors.len();
    if count < 0x80 {
        rec.push(u8::try_from(count).expect("u8"));
    } else {
        rec.push(u8::try_from((count >> 8) & 0x7F).expect("hi") | 0x80);
        rec.push(u8::try_from(count & 0xFF).expect("lo"));
    }
    let mut i = 0;
    while i < descriptors.len() {
        let lo = descriptors[i] & 0x0F;
        let hi = if i + 1 < descriptors.len() {
            descriptors[i + 1] & 0x0F
        } else {
            0
        };
        rec.push(lo | (hi << 4));
        i += 2;
    }
    rec.extend_from_slice(short_region);
    if !long_entries.is_empty() {
        rec.extend_from_slice(
            &u16::try_from(long_entries.len())
                .expect("u16")
                .to_le_bytes(),
        );
        let data_start = rec.len() + long_entries.len() * 2;
        let mut cursor = data_start;
        for (payload, is_complex) in long_entries {
            cursor += payload.len();
            let mut end_u16 = u16::try_from(cursor).expect("end u16");
            if *is_complex {
                end_u16 |= 0x8000;
            }
            rec.extend_from_slice(&end_u16.to_le_bytes());
        }
        for (payload, _) in long_entries {
            rec.extend_from_slice(payload);
        }
    }
    rec
}

#[test]
fn record_parses_all_record_types_accessors_and_error_paths() {
    let expected = [
        (0u8, RecordType::Primary),
        (1, RecordType::Forwarded),
        (2, RecordType::ForwardingStub),
        (3, RecordType::Index),
        (4, RecordType::BlobFragment),
        (5, RecordType::GhostIndex),
        (6, RecordType::GhostData),
        (7, RecordType::GhostVersion),
    ];

    for (bits, rtype) in expected {
        let status_a = (bits << 1) | 0x10; // NULL bitmap present
        let raw = [status_a, 0xAB, 0x04, 0x00, 0x01, 0x00, 0x00];
        let parsed = parse_record(&raw, 1, 10, 0).expect("record");
        assert_eq!(parsed.record_type(), rtype);
        assert_eq!(parsed.status_a(), status_a);
        assert_eq!(parsed.status_b(), 0xAB);
        // A stub holds only the address of the moved row.
        let columns = u16::from(rtype != RecordType::ForwardingStub);
        assert_eq!(parsed.num_columns(), columns);
        assert_eq!(parsed.var_col_count(), 0);
        assert!(!parsed.is_null(0));
    }

    // Record without NULL bitmap (bit 4 clear)
    let no_nb = [0x00u8, 0x00, 0x04, 0x00];
    let parsed_no_nb = parse_record(&no_nb, 1, 10, 0).expect("no nb");
    assert!(!parsed_no_nb.is_null(1));

    // fixed_len < 4
    assert!(matches!(
        parse_record(&[0x00, 0x00, 0x02, 0x00], 1, 10, 0),
        Err(BakError::InvalidRecord { .. })
    ));
    // fixed_len > record_bytes.len()
    assert!(matches!(
        parse_record(&[0x00, 0x00, 0x20, 0x00], 1, 10, 0),
        Err(BakError::InvalidRecord { .. })
    ));

    // num_columns > MAX_RECORD_COLUMNS (4096)
    let mut too_many_cols = vec![0x10, 0x00, 0x04, 0x00];
    too_many_cols.extend_from_slice(&5000u16.to_le_bytes());
    assert!(matches!(
        parse_record(&too_many_cols, 1, 10, 0),
        Err(BakError::InvalidRecord { .. })
    ));

    // var_col_count > MAX_RECORD_COLUMNS (4096)
    let mut too_many_vars = vec![0x30, 0x00, 0x04, 0x00, 0x01, 0x00, 0x00];
    too_many_vars.extend_from_slice(&5000u16.to_le_bytes());
    assert!(matches!(
        parse_record(&too_many_vars, 1, 10, 0),
        Err(BakError::InvalidRecord { .. })
    ));
}

#[test]
fn page_parses_all_page_types_and_slot_edge_cases() {
    let type_cases = [
        (1u8, PageType::Data),
        (2, PageType::Index),
        (3, PageType::TextMix),
        (4, PageType::TextTree),
        (7, PageType::Sort),
        (8, PageType::Gam),
        (9, PageType::Sgam),
        (10, PageType::Iam),
        (11, PageType::Pfs),
        (13, PageType::Boot),
        (15, PageType::FileHeader),
        (16, PageType::DiffMap),
        (17, PageType::MlMap),
        (250, PageType::Unknown(250)),
    ];

    for (raw_ty, expected) in type_cases {
        let mut buf = [0u8; PAGE_SIZE];
        buf[0] = 1;
        buf[1] = raw_ty;
        let page = Page::parse(&buf).expect("parse page");
        assert_eq!(page.header().page_type, expected);
        assert_eq!(page.raw().len(), PAGE_SIZE);
    }

    // Slot array overlapping 96-byte header: slot_count = 4096 -> 4096 * 2 = 8192 -> start = 0 < 96
    let mut overlap = [0u8; PAGE_SIZE];
    overlap[0] = 1;
    overlap[1] = 1;
    overlap[22..24].copy_from_slice(&4096u16.to_le_bytes());
    assert!(matches!(
        Page::parse(&overlap),
        Err(BakError::InvalidPage { .. })
    ));

    // Page with 1 slot whose offset is 0 (empty slot) and out-of-bounds slot lookup
    let mut one_slot = [0u8; PAGE_SIZE];
    one_slot[0] = 1;
    one_slot[1] = 1;
    one_slot[22..24].copy_from_slice(&1u16.to_le_bytes());
    let page = Page::parse(&one_slot).expect("page");
    assert_eq!(page.slot_offset(0).expect("slot 0"), None);
    assert_eq!(page.record_slice(0).expect("slice 0"), None);
    assert!(matches!(
        page.slot_offset(1),
        Err(BakError::InvalidPage { .. })
    ));
}

#[test]
fn record_cd_parser_edge_cases_and_all_cd_value_decoders() {
    let no_bits = &[false; 4];
    let one_bit = &[true];
    let mut cd_scratch = CdRecordScratch::new();

    // Wrong CD format tag
    assert!(matches!(
        parse_cd_record_into(&[0x10, 0x01, 0x00], no_bits, 1, 1, 0, None, &mut cd_scratch),
        Err(BakError::InvalidRecord { .. })
    ));
    // Unrecognized 4-bit CD descriptor nibble (0xC..=0xF)
    assert!(matches!(
        parse_cd_record_into(
            &[CD_TAG_PRIMARY, 0x01, 0x0C],
            no_bits,
            1,
            1,
            0,
            None,
            &mut cd_scratch
        ),
        Err(BakError::InvalidRecord { .. })
    ));
    // Column count > MAX_CD_COLUMNS (4096): 2-byte big-endian with 0x80 high bit -> 0x9F, 0xFF = 8191
    assert!(matches!(
        parse_cd_record_into(
            &[CD_TAG_PRIMARY, 0x9F, 0xFF],
            no_bits,
            1,
            1,
            0,
            None,
            &mut cd_scratch
        ),
        Err(BakError::InvalidRecord { .. })
    ));
    // Short data region extends past record bounds (1 col claiming 4 bytes, only 1 present)
    assert!(matches!(
        parse_cd_record_into(
            &[CD_TAG_PRIMARY, 0x01, 0x05, 0xAA],
            no_bits,
            1,
            1,
            0,
            None,
            &mut cd_scratch
        ),
        Err(BakError::InvalidRecord { .. })
    ));
    // Long col count > MAX_CD_COLUMNS (5000)
    let mut bad_lc = vec![CD_TAG_PRIMARY | CD_FLAG_HAS_LONG_DATA, 0x01, 0x0A];
    bad_lc.extend_from_slice(&5000u16.to_le_bytes());
    assert!(matches!(
        parse_cd_record_into(&bad_lc, no_bits, 1, 1, 0, None, &mut cd_scratch),
        Err(BakError::InvalidRecord { .. })
    ));
    // Long col count smaller than number of 0xA descriptors (1 descriptor, long_col_count = 0)
    let mut small_lc = vec![CD_TAG_PRIMARY | CD_FLAG_HAS_LONG_DATA, 0x01, 0x0A];
    small_lc.extend_from_slice(&0u16.to_le_bytes());
    assert!(matches!(
        parse_cd_record_into(&small_lc, no_bits, 1, 1, 0, None, &mut cd_scratch),
        Err(BakError::InvalidRecord { .. })
    ));
    // 0xB PageSymbol disallowed in parse_cd_record_into
    let page_sym_rec = build_cd(&[0xB], &[], &[(&[0x80], false)]);
    assert!(matches!(
        parse_cd_record_into(&page_sym_rec, no_bits, 1, 1, 0, None, &mut cd_scratch),
        Err(BakError::UnsupportedFeature { .. })
    ));
    // 0xB PageSymbol carrying complex flag is rejected on column_value
    let page_sym_cplx = build_cd(&[0xB], &[], &[(&[0x80], true)]);
    let parsed_cplx_sym =
        parse_cd_record_page_into(&page_sym_cplx, no_bits, 1, 1, 0, None, &mut cd_scratch)
            .expect("parse header");
    assert_eq!(
        parsed_cplx_sym.header(),
        CD_TAG_PRIMARY | CD_FLAG_HAS_LONG_DATA
    );
    assert!(matches!(
        parsed_cplx_sym.column_value(0),
        Err(BakError::InvalidRecord { .. })
    ));
    // col_idx >= num_columns returns Null
    assert_eq!(
        parsed_cplx_sym.column_value(5).expect("oob null"),
        CdColumnValue::Null
    );
    // Invalid descriptor nibble (0x3 = ShortLen(2)) for bit column
    let bad_bit_cd = build_cd(&[0x3], &[], &[]);
    let parsed_bad_bit =
        parse_cd_record_into(&bad_bit_cd, one_bit, 1, 1, 0, None, &mut cd_scratch).expect("hdr");
    assert!(matches!(
        parsed_bad_bit.column_value(0),
        Err(BakError::InvalidRecord { .. })
    ));
    // Invalid long column offset (end < start)
    let mut bad_long_off = vec![CD_TAG_PRIMARY | CD_FLAG_HAS_LONG_DATA, 0x01, 0x0A];
    bad_long_off.extend_from_slice(&1u16.to_le_bytes()); // long_col_count = 1
    bad_long_off.extend_from_slice(&2u16.to_le_bytes()); // end = 2 < long_data_start (7)
    let parsed_bad_off =
        parse_cd_record_into(&bad_long_off, no_bits, 1, 1, 0, None, &mut cd_scratch).expect("hdr");
    assert!(matches!(
        parsed_bad_off.column_value(0),
        Err(BakError::InvalidRecord { .. })
    ));

    // Direct CD value decoders: valid + empty + error cases
    assert_eq!(decode_cd_tinyint(&[], "t").expect("empty"), 0);
    assert_eq!(decode_cd_tinyint(&[42], "t").expect("val"), 42);
    assert!(decode_cd_tinyint(&[1, 2], "t").is_err());

    assert_eq!(decode_cd_smallint(&[], "s").expect("empty"), 0);
    assert_eq!(decode_cd_smallint(&[0x85], "s").expect("+5"), 5);
    assert_eq!(decode_cd_smallint(&[0x7F], "s").expect("-1"), -1);
    assert!(decode_cd_smallint(&[0, 0, 0], "s").is_err());

    assert!(decode_cd_int(&[0; 5], "i").is_err());
    assert!(decode_cd_bigint(&[0; 9], "b").is_err());

    assert_eq!(decode_cd_money(&[], "m").expect("empty"), 0);
    assert!(decode_cd_money(&[0; 9], "m").is_err());
    assert_eq!(decode_cd_smallmoney(&[], "sm").expect("empty"), 0);
    assert_eq!(decode_cd_smallmoney(&[0x81], "sm").expect("+1"), 1);
    assert!(decode_cd_smallmoney(&[0; 5], "sm").is_err());

    assert!((decode_cd_real(&[], "r").expect("empty")).abs() < f32::EPSILON);
    assert!(decode_cd_real(&[0; 5], "r").is_err());
    assert!((decode_cd_float(&[], "f").expect("empty")).abs() < f64::EPSILON);
    assert!(decode_cd_float(&[0; 9], "f").is_err());

    assert_eq!(decode_cd_decimal(&[], "d", "decimal").expect("empty"), 0);
    assert_eq!(
        decode_cd_decimal(&[0, 0], "d", "decimal").expect("neg zero"),
        0
    );
    let mut neg_max_dec = [0u8; 17];
    neg_max_dec[0] = 0;
    neg_max_dec[1..17].copy_from_slice(&(i128::MAX as u128).to_le_bytes());
    assert_eq!(
        decode_cd_decimal(&neg_max_dec, "d", "decimal").expect("-i128::MAX"),
        -i128::MAX
    );
    assert!(decode_cd_decimal(&[1], "d", "decimal").is_err());
    assert!(decode_cd_decimal(&[1; 18], "d", "decimal").is_err());
    assert!(decode_cd_decimal(&[2, 1], "d", "decimal").is_err());
    let mut ovf_dec = [0xFFu8; 17];
    ovf_dec[0] = 1;
    assert!(decode_cd_decimal(&ovf_dec, "d", "decimal").is_err());
    ovf_dec[0] = 0;
    assert!(decode_cd_decimal(&ovf_dec, "d", "decimal").is_err());

    let mut scratch = String::new();
    // Non-ASCII CP1252 with fixed_char_len padding
    assert_eq!(
        decode_cd_char_into(&[0x80, b'a'], Some(4), &mut scratch),
        "€a  "
    );
    assert_eq!(decode_cd_char_into(&[0x80], None, &mut scratch), "€");
    // NChar padding
    let utf16_a: Vec<u8> = "A".encode_utf16().flat_map(u16::to_le_bytes).collect();
    assert_eq!(
        decode_cd_nchar_into(&utf16_a, Some(3), &mut scratch, "nc", "nchar").expect("nc"),
        "A  "
    );

    let mut bin_out = Vec::new();
    assert_eq!(
        decode_cd_fixed_binary(&[0xAA], 3, &mut bin_out, "fb").expect("fb"),
        &[0xAA, 0, 0]
    );
    assert!(decode_cd_fixed_binary(&[1, 2, 3, 4], 3, &mut bin_out, "fb").is_err());

    assert_eq!(
        decode_cd_uniqueidentifier(&[], "u").expect("empty uuid"),
        [0u8; 16]
    );
    assert!(decode_cd_uniqueidentifier(&[1, 2], "u").is_err());

    assert_eq!(decode_cd_date(&[], "d").expect("empty date"), -719_162);
    assert!(decode_cd_date(&[0; 4], "d").is_err());

    assert_eq!(decode_cd_time_ns(&[], 0, "t").expect("t0"), 0);
    assert_eq!(decode_cd_time_ns(&[1], 3, "t").expect("t3"), 1_000_000);
    assert_eq!(decode_cd_time_ns(&[1], 7, "t").expect("t7"), 100);
    assert!(decode_cd_time_ns(&[], 8, "t").is_err());
    assert!(decode_cd_time_ns(&[0; 4], 0, "t").is_err());

    assert_eq!(
        decode_cd_smalldatetime_us(&[], "sdt").expect("empty sdt"),
        -25_567 * 86_400_000_000
    );
    assert!(decode_cd_smalldatetime_us(&[0; 5], "sdt").is_err());

    assert_eq!(
        decode_cd_datetime_us(&[], "dt").expect("empty dt"),
        -25_567 * 86_400_000_000
    );
    assert!(decode_cd_datetime_us(&[0; 9], "dt").is_err());

    assert!(decode_cd_datetime2_us(&[], 0, "dt2").is_ok());
    assert!(decode_cd_datetime2_us(&[], 3, "dt2").is_ok());
    assert!(decode_cd_datetime2_us(&[], 6, "dt2").is_ok());
    assert!(decode_cd_datetime2_us(&[], 7, "dt2").is_err());
    assert!(decode_cd_datetime2_us(&[0; 7], 0, "dt2").is_err());

    assert!(decode_cd_datetime2_ns(&[0; 9], "dt27").is_err());
    let mut dt2_7 = [0u8; 8];
    dt2_7[5..8].copy_from_slice(&719_162u32.to_le_bytes()[..3]);
    assert_eq!(decode_cd_datetime2_ns(&dt2_7, "dt27").expect("1970"), 0);
}

#[test]
fn page_compression_dictionary_ci_and_symbol_error_paths() {
    let bits = &[false, true, false];

    // PageDictionary: entry_count > MAX_PAGE_DICT_ENTRIES
    let too_many = u16::try_from(MAX_PAGE_DICT_ENTRIES + 1).expect("u16");
    assert!(matches!(
        PageDictionary::parse(&too_many.to_le_bytes(), 1, 1),
        Err(BakError::InvalidPage { .. })
    ));
    // Empty dictionary is_empty()
    let empty_dict_bytes = 0u16.to_le_bytes();
    let empty_dict = PageDictionary::parse(&empty_dict_bytes, 1, 1).expect("empty dict");
    assert!(empty_dict.is_empty());

    let mut anchor_scratch = CdRecordScratch::new();
    let mut row_scratch = CdRecordScratch::new();

    // PageCompressionInfoRef::parse_into on non-PAGE-compressed page
    let mut non_ci_page = [0u8; PAGE_SIZE];
    non_ci_page[0] = 1;
    non_ci_page[1] = 1;
    let parsed_non_ci = Page::parse(&non_ci_page).expect("page");
    assert!(matches!(
        PageCompressionInfoRef::parse_into(&parsed_non_ci, bits, None, &mut anchor_scratch),
        Err(BakError::InvalidPage { .. })
    ));

    // PageCompressionInfoRef::parse_into on PAGE-compressed page with slot_count == 0
    let mut zero_slot_ci = [0u8; PAGE_SIZE];
    zero_slot_ci[0] = 1;
    zero_slot_ci[1] = 1;
    zero_slot_ci[4..6].copy_from_slice(&PAGE_FLAG_HAS_CI.to_le_bytes());
    let parsed_zero_slot = Page::parse(&zero_slot_ci).expect("page");
    assert!(matches!(
        PageCompressionInfoRef::parse_into(&parsed_zero_slot, bits, None, &mut anchor_scratch),
        Err(BakError::InvalidPage { .. })
    ));

    // Slot with offset == 0 returns Ok(None)
    let mut empty_slot_page = [0u8; PAGE_SIZE];
    empty_slot_page[0] = 1;
    empty_slot_page[1] = 1;
    empty_slot_page[22..24].copy_from_slice(&1u16.to_le_bytes());
    let parsed_empty_slot = Page::parse(&empty_slot_page).expect("page");
    assert!(
        parsed_empty_slot
            .record_slice(0)
            .expect("empty slot")
            .is_none()
    );

    // CI declared length out of bounds (ci_len < CI_HEADER_SIZE)
    let mut bad_ci = vec![0u8; CI_HEADER_SIZE];
    bad_ci[0] = CI_TAG;
    bad_ci[1..3].copy_from_slice(&5u16.to_le_bytes());
    assert!(matches!(
        PageCompressionInfoRef::parse_ci_bytes_into(&bad_ci, bits, 1, 1, None, &mut anchor_scratch),
        Err(BakError::InvalidPage { .. })
    ));

    // Anchor flag set with anchor_offset < CI_HEADER_SIZE
    let mut bad_anchor_ci = vec![0u8; CI_HEADER_SIZE + 4];
    bad_anchor_ci[0] = CI_TAG | CI_FLAG_HAS_ANCHOR;
    bad_anchor_ci[1..3]
        .copy_from_slice(&(u16::try_from(CI_HEADER_SIZE + 4).expect("u16")).to_le_bytes());
    bad_anchor_ci[5..7].copy_from_slice(&4u16.to_le_bytes());
    bad_anchor_ci[7..9].copy_from_slice(&2u16.to_le_bytes());
    assert!(matches!(
        PageCompressionInfoRef::parse_ci_bytes_into(
            &bad_anchor_ci,
            bits,
            1,
            1,
            None,
            &mut anchor_scratch
        ),
        Err(BakError::InvalidPage { .. })
    ));

    // Dict flag set with dict_len == 0
    let mut bad_dict_ci = vec![0u8; CI_HEADER_SIZE + 4];
    bad_dict_ci[0] = CI_TAG | CI_FLAG_HAS_DICTIONARY;
    bad_dict_ci[1..3]
        .copy_from_slice(&(u16::try_from(CI_HEADER_SIZE + 4).expect("u16")).to_le_bytes());
    bad_dict_ci[9..11]
        .copy_from_slice(&(u16::try_from(CI_HEADER_SIZE).expect("u16")).to_le_bytes());
    bad_dict_ci[11..13].copy_from_slice(&0u16.to_le_bytes());
    assert!(matches!(
        PageCompressionInfoRef::parse_ci_bytes_into(
            &bad_dict_ci,
            bits,
            1,
            1,
            None,
            &mut anchor_scratch
        ),
        Err(BakError::InvalidPage { .. })
    ));

    // build_ci_bytes with anchor = None and dict_entries = &[]
    let bare_ci_bytes = build_ci_bytes(None, &[], 7).expect("bare ci");
    let bare_ci = PageCompressionInfoRef::parse_ci_bytes_into(
        &bare_ci_bytes,
        bits,
        1,
        1,
        None,
        &mut anchor_scratch,
    )
    .expect("parse bare");
    assert!(bare_ci.anchor().is_none());

    // build_ci_bytes overflow (> u16::MAX)
    let huge = vec![0u8; 70_000];
    assert!(matches!(
        build_ci_bytes(Some(&huge), &[], 0),
        Err(BakError::Overflow { .. })
    ));

    // Anchor with col 0 = ZeroOrEmpty, col 1 = Bit(true), col 2 = Short("PREFIX")
    let anchor_cd = build_cd(&[0x1, 0x2, 0x7], b"PREFIX", &[]);
    let dict_payload = b"DICTVAL";
    let ci_bytes = build_ci_bytes(Some(&anchor_cd), &[dict_payload], 1).expect("ci");
    let ci = PageCompressionInfoRef::parse_ci_bytes_into(
        &ci_bytes,
        bits,
        1,
        1,
        None,
        &mut anchor_scratch,
    )
    .expect("parse ci");
    assert!(ci.anchor().is_some());

    let mut scratch = Vec::new();
    // Anchor prefix from ZeroOrEmpty col 0 with prefix_len = 0 -> suffix only
    let sym_zero_prefix = [PAGE_SYM_ANCHOR_PREFIX, 0, 0, b'X', b'Y'];
    let expanded = ci
        .resolve_symbol(0, &sym_zero_prefix, &mut scratch)
        .expect("zero prefix");
    assert_eq!(expanded, b"XY");

    // Anchor prefix from Bit col 1 -> error
    assert!(matches!(
        ci.resolve_symbol(1, &sym_zero_prefix, &mut scratch),
        Err(BakError::InvalidPage { .. })
    ));

    // Compact 1-byte dict symbol with trailing byte -> error
    assert!(matches!(
        ci.resolve_symbol(0, &[PAGE_SYM_COMPACT_DICT_BIT, 0x00], &mut scratch),
        Err(BakError::InvalidPage { .. })
    ));

    // Extended dict literal with wrong length (!= 3) -> error
    assert!(matches!(
        ci.resolve_symbol(0, &[PAGE_SYM_DICT_LITERAL, 0x00], &mut scratch),
        Err(BakError::InvalidPage { .. })
    ));

    // Dict prefix with wrong length (!= 3) -> error
    assert!(matches!(
        ci.resolve_symbol(0, &[PAGE_SYM_DICT_PREFIX, 0x00], &mut scratch),
        Err(BakError::InvalidPage { .. })
    ));

    // Unrecognized 0xB symbol token tag -> error
    assert!(matches!(
        ci.resolve_symbol(0, &[0x04, 0x00, 0x00], &mut scratch),
        Err(BakError::InvalidPage { .. })
    ));

    // DecompressionBomb: anchor prefix (6 bytes) + suffix (8190 bytes) > 8192 bytes
    let mut bomb_sym = vec![PAGE_SYM_ANCHOR_PREFIX, 6, 0];
    bomb_sym.resize(3 + PAGE_SIZE, b'A');
    assert!(matches!(
        ci.resolve_symbol(2, &bomb_sym, &mut scratch),
        Err(BakError::DecompressionBomb { .. })
    ));

    // resolve_page_cd_column_ref: ZeroOrEmpty, Bit, Long non-complex, Long complex
    let long_plain = b"plain-long-value";
    let long_cplx = b"complex-ptr-bytes";
    let data_cd = build_cd(
        &[0x1, 0x2, 0xA, 0xA],
        &[],
        &[(long_plain, false), (long_cplx, true)],
    );
    let parsed_data = parse_cd_record_page_into(&data_cd, bits, 1, 1, 1, None, &mut row_scratch)
        .expect("data cd");
    assert!(matches!(
        resolve_page_cd_column_ref(parsed_data, ci, 0, &mut scratch).expect("c0"),
        ResolvedPageColumn::ZeroOrEmpty
    ));
    assert!(matches!(
        resolve_page_cd_column_ref(parsed_data, ci, 1, &mut scratch).expect("c1"),
        ResolvedPageColumn::Bit(true)
    ));
    assert!(matches!(
        resolve_page_cd_column_ref(parsed_data, ci, 2, &mut scratch).expect("c2"),
        ResolvedPageColumn::Bytes(b) if b == long_plain
    ));
    assert!(matches!(
        resolve_page_cd_column_ref(parsed_data, ci, 3, &mut scratch).expect("c3"),
        ResolvedPageColumn::Complex(v) if v.is_complex && v.bytes == long_cplx
    ));

    // Page header constant sanity
    assert_eq!(PAGE_HEADER_SIZE, 96);
}

#[test]
#[expect(clippy::too_many_lines)]
fn wide_4096_column_row_and_page_records_out_of_order_and_truncated() {
    use source_mssql_bak::record_cd::MAX_CD_COLUMNS;

    // 1) 4096-column PAGE-compressed Anchor Record + Data Record with mixed Null, ShortZero,
    //    Bit, Short, Long, and PageSymbol (anchor prefix + compact dict) columns.
    //    Anchor record stays under PAGE_SIZE - PAGE_HEADER_SIZE (8096 bytes):
    //    13 (CI hdr) + 3 + 2048 (CD nibbles) + 512*4 (short anchor prefixes) = 4112 bytes.
    let mut bit_cols = vec![false; MAX_CD_COLUMNS];
    let mut anchor_desc = Vec::with_capacity(MAX_CD_COLUMNS);
    let mut anchor_short = Vec::new();
    let mut data_desc = Vec::with_capacity(MAX_CD_COLUMNS);
    let mut data_short = Vec::new();
    let mut data_longs: Vec<(Vec<u8>, bool)> = Vec::new();

    for (col, is_bit) in bit_cols.iter_mut().enumerate() {
        match col % 8 {
            0 => {
                // Anchor has 4-byte short prefix; data row uses 0xB anchor-prefix symbol.
                anchor_desc.push(0x5); // ShortLen(4)
                anchor_short.extend_from_slice(&(u32::try_from(col).expect("u32")).to_le_bytes());
                data_desc.push(0xB);
                data_longs.push((vec![PAGE_SYM_ANCHOR_PREFIX, 4, 0, b'S', b'F'], false));
            }
            1 => {
                anchor_desc.push(0x0);
                data_desc.push(0x0); // Null
            }
            2 => {
                anchor_desc.push(0x1);
                data_desc.push(0x1); // ShortZero
            }
            3 => {
                *is_bit = true;
                anchor_desc.push(0x1);
                data_desc.push(0x2); // Bit(true)
            }
            4 => {
                *is_bit = true;
                anchor_desc.push(0x2);
                data_desc.push(0x1); // Bit(false)
            }
            5 => {
                anchor_desc.push(0x0);
                data_desc.push(0x3); // ShortLen(2)
                data_short.extend_from_slice(&(u16::try_from(col).expect("u16")).to_le_bytes());
            }
            6 => {
                anchor_desc.push(0x0);
                data_desc.push(0xB); // Compact dict entry 0
                data_longs.push((vec![PAGE_SYM_COMPACT_DICT_BIT], false));
            }
            _ => {
                anchor_desc.push(0x0);
                data_desc.push(0xA); // Long
                let mut payload = [b'X'; 10];
                payload[..2].copy_from_slice(&(u16::try_from(col).expect("u16")).to_le_bytes());
                data_longs.push((payload.to_vec(), false));
            }
        }
    }

    let anchor_cd = build_cd(&anchor_desc, &anchor_short, &[]);
    let ci_bytes = build_ci_bytes(Some(&anchor_cd), &[b"DICT_WIDE"], 3).expect("wide CI");
    let mut anchor_scratch = CdRecordScratch::new();
    let ci = PageCompressionInfoRef::parse_ci_bytes_into(
        &ci_bytes,
        &bit_cols,
        1,
        77,
        None,
        &mut anchor_scratch,
    )
    .expect("parse CI");
    assert_eq!(ci.anchor().expect("anchor").num_columns(), 4096);

    let long_refs: Vec<(&[u8], bool)> =
        data_longs.iter().map(|(b, c)| (b.as_slice(), *c)).collect();
    let data_cd = build_cd(&data_desc, &data_short, &long_refs);
    let mut row_scratch = CdRecordScratch::new();
    let parsed_page =
        parse_cd_record_page_into(&data_cd, &bit_cols, 1, 77, 1, None, &mut row_scratch)
            .expect("wide page cd");

    // Out-of-order / reverse projection across all 4096 columns.
    let mut scratch = Vec::new();
    for col in (0..MAX_CD_COLUMNS).rev() {
        let resolved =
            resolve_page_cd_column_ref(parsed_page, ci, col, &mut scratch).expect("resolve col");
        match col % 8 {
            0 => {
                let mut expected = Vec::from((u32::try_from(col).expect("u32")).to_le_bytes());
                expected.extend_from_slice(b"SF");
                assert!(matches!(resolved, ResolvedPageColumn::Bytes(b) if b == expected));
            }
            1 => assert!(matches!(resolved, ResolvedPageColumn::Null)),
            2 => assert!(matches!(resolved, ResolvedPageColumn::ZeroOrEmpty)),
            3 => assert!(matches!(resolved, ResolvedPageColumn::Bit(true))),
            4 => assert!(matches!(resolved, ResolvedPageColumn::Bit(false))),
            5 => {
                let expected = (u16::try_from(col).expect("u16")).to_le_bytes();
                assert!(matches!(resolved, ResolvedPageColumn::Bytes(b) if b == expected));
            }
            6 => {
                assert!(matches!(resolved, ResolvedPageColumn::Bytes(b) if b == b"DICT_WIDE"));
            }
            _ => {
                let mut expected = [b'X'; 10];
                expected[..2].copy_from_slice(&(u16::try_from(col).expect("u16")).to_le_bytes());
                assert!(matches!(resolved, ResolvedPageColumn::Bytes(b) if b == expected));
            }
        }
    }

    // 2) Verify 4096-column ROW record (using anchor_cd directly) and truncated rejection.
    let parsed_row = parse_cd_record_into(&anchor_cd, &bit_cols, 1, 77, 0, None, &mut row_scratch)
        .expect("wide row cd");
    for &col in &[4088usize, 4095, 2048, 4, 3, 2, 1, 0] {
        let val = parsed_row.column_value(col).expect("row col");
        match col % 8 {
            0 => assert_eq!(
                val,
                CdColumnValue::Short(&(u32::try_from(col).expect("u32")).to_le_bytes())
            ),
            2 => assert_eq!(val, CdColumnValue::ZeroOrEmpty),
            3 => assert_eq!(val, CdColumnValue::Bit(false)),
            4 => assert_eq!(val, CdColumnValue::Bit(true)),
            _ => assert_eq!(val, CdColumnValue::Null),
        }
    }
    assert!(matches!(
        parse_cd_record_into(
            &anchor_cd[..anchor_cd.len() - 1],
            &bit_cols,
            1,
            77,
            0,
            None,
            &mut row_scratch
        ),
        Err(BakError::InvalidRecord { .. })
    ));
    assert!(matches!(
        parse_cd_record_page_into(
            &data_cd[..data_cd.len() - 1],
            &bit_cols,
            1,
            77,
            1,
            None,
            &mut row_scratch
        )
        .and_then(|r| r.column_value(4095)),
        Err(BakError::InvalidRecord { .. })
    ));
}
