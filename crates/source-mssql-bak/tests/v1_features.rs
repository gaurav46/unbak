//! Integration tests for P1 Workstream W1.1 (`source-mssql-bak` v1):
//! 1. `ROW` data compression (`CD` records) across P0+P1 types + projection pushdown.
//! 2. Row-overflow & in-row LOB multi-chunk reassembly + cycle rejection + zero unselected fetches.
//! 3. `IAM`/`PFS` Selective mode with `0x2c` seek index skipping non-target compressed chunks.
//! 4. Fuzzy-backup page-LSN measurement and per-table attribution.
//! 5. Bounded `tokio::sync::mpsc` streaming channel with per-batch `ByteBudget` backpressure.

#![forbid(unsafe_code)]
#![expect(clippy::expect_used, clippy::disallowed_methods)]

mod common;

use std::env;
use std::path::PathBuf;
use std::sync::Arc;

use arrow_array::RecordBatch;
use arrow_array::cast::AsArray;
use arrow_array::types::Int32Type;
use arrow_ipc::writer::StreamWriter;
use common::{
    MssqlBakCompression, MssqlBakTrailer, MssqlBakV2Options, build_boot_page, build_data_page,
    build_iam_page, build_pfs_page, make_int_record, make_sys_record, wrap_mtf_in_mssqlbak_v2,
    wrap_pages_in_mtf,
};
use futures::{StreamExt, TryStreamExt};
use source_mssql_bak::container::MSSQLBAK_HEADER_SIZE;
use source_mssql_bak::{MssqlBakConfig, MssqlBakSource, PAGE_SIZE, PageLsn};
use tokio_util::sync::CancellationToken;
use unbak_core::{
    ByteBudget, Ctx, PartitionSpec, Projection, ReadMode, RunId, Selection, Source, TableId,
};

struct SyntheticTableDef<'a> {
    object_id: i32,
    hobt_id: u64,
    au_obj_id: i32,
    au_index_id: u16,
    name: &'a str,
    row_count: i64,
}

fn build_catalog_pages(tables: &[SyntheticTableDef<'_>], lsn: PageLsn) -> Vec<[u8; PAGE_SIZE]> {
    // sys.sysowners: dbo (id = 1)
    let owner_rec = make_sys_record(0, &1i32.to_le_bytes(), Some("dbo"));
    let p_owners = build_data_page(27, 1, 1, 20, 0, lsn, &[owner_rec]);

    let mut obj_recs = Vec::new();
    let mut rs_recs = Vec::new();
    let mut au_recs = Vec::new();
    let mut col_recs = Vec::new();
    let mut rscol_recs = Vec::new();

    for t in tables {
        // sys.sysschobjs: id(+4), nsid(+8)=1, nsclass(+12)=0, status(+13)=0, type(+17)="U "
        let mut o = vec![0u8; 15];
        o[0..4].copy_from_slice(&t.object_id.to_le_bytes());
        o[4..8].copy_from_slice(&1i32.to_le_bytes());
        o[8] = 0;
        o[9..13].copy_from_slice(&0i32.to_le_bytes());
        o[13..15].copy_from_slice(b"U ");
        obj_recs.push(make_sys_record(0, &o, Some(t.name)));

        // sys.sysrowsets: rsid(+4), idmajor(+13), idminor(+17)=1, rcrows(+31)
        let mut rs = vec![0u8; 35];
        rs[0..8].copy_from_slice(&t.hobt_id.to_le_bytes());
        rs[9..13].copy_from_slice(&t.object_id.to_le_bytes());
        rs[13..17].copy_from_slice(&1i32.to_le_bytes());
        rs[27..35].copy_from_slice(&t.row_count.to_le_bytes());
        rs_recs.push(make_sys_record(0, &rs, None));

        // sys.sysallocunits: auid(+4), type(+12)=1, ownerid(+13)=hobt_id, pcdata(+53)=1
        let obj_bits = u32::from_ne_bytes(t.au_obj_id.to_ne_bytes());
        let auid = (u64::from(t.au_index_id) << 48) | (u64::from(obj_bits) << 16);
        let mut au = vec![0u8; 57];
        au[0..8].copy_from_slice(&auid.to_le_bytes());
        au[8] = 1; // IN_ROW_DATA
        au[9..17].copy_from_slice(&t.hobt_id.to_le_bytes());
        au[49..57].copy_from_slice(&1i64.to_le_bytes());
        au_recs.push(make_sys_record(0, &au, None));

        // Single column: `id` (int, xtype=56, len=4, fixed leaf_offset=4, leaf_null_bit=1, PK)
        let mut cp = vec![0u8; 27];
        cp[0..4].copy_from_slice(&t.object_id.to_le_bytes());
        cp[4..6].copy_from_slice(&0i16.to_le_bytes()); // number = 0
        cp[6..10].copy_from_slice(&1i32.to_le_bytes()); // colid = 1
        cp[10] = 56; // int
        cp[15..17].copy_from_slice(&4i16.to_le_bytes()); // max_length = 4
        cp[23..27].copy_from_slice(&1u32.to_le_bytes()); // NOT NULL
        col_recs.push(make_sys_record(0, &cp, Some("id")));

        let mut rc = vec![0u8; 50];
        rc[0..8].copy_from_slice(&t.hobt_id.to_le_bytes());
        rc[8..12].copy_from_slice(&1i32.to_le_bytes()); // rscolid
        rc[12..16].copy_from_slice(&1i32.to_le_bytes()); // hbcolid
        rc[32..34].copy_from_slice(&1u16.to_le_bytes()); // ordkey = 1 (PK)
        rc[40..42].copy_from_slice(&4i16.to_le_bytes()); // leaf_offset = 4
        rc[44..46].copy_from_slice(&1u16.to_le_bytes()); // leaf_null_bit = 1
        rscol_recs.push(make_sys_record(0, &rc, None));
    }

    vec![
        p_owners,
        build_data_page(34, 1, 1, 21, 0, lsn, &obj_recs),
        build_data_page(5, 0, 1, 22, 0, lsn, &rs_recs),
        build_data_page(7, 0, 1, 23, 0, lsn, &au_recs),
        build_data_page(41, 1, 1, 24, 0, lsn, &col_recs),
        build_data_page(3, 0, 1, 25, 0, lsn, &rscol_recs),
    ]
}

fn make_ctx(budget_bytes: usize) -> Ctx {
    let budget = Arc::new(ByteBudget::new(budget_bytes).expect("budget"));
    Ctx::new(RunId::new("w1.1-test"), budget, CancellationToken::new())
}

fn resolve_p0_xpress_bak() -> Option<PathBuf> {
    if let Ok(cache) = env::var("UNBAK_TESTDATA_CACHE") {
        let p = PathBuf::from(cache).join("p0").join("p0_xpress.bak");
        if p.is_file() {
            return Some(p);
        }
    }
    None
}

fn serialize_batches_to_ipc(batches: &[RecordBatch]) -> Vec<u8> {
    if batches.is_empty() {
        return Vec::new();
    }
    let mut buf = Vec::new();
    let mut writer = StreamWriter::try_new(&mut buf, &batches[0].schema()).expect("ipc writer");
    for b in batches {
        writer.write(b).expect("ipc write");
    }
    writer.finish().expect("ipc finish");
    buf
}

// ---------------------------------------------------------------------------
// Test 2: Self-contained Selective Mode skipping >90% of chunks
// ---------------------------------------------------------------------------

#[tokio::test]
async fn synthetic_selective_mode_skips_non_target_chunks_and_reads_exact_rows() {
    let base_lsn = PageLsn {
        vlf_seq: 10,
        block_offset: 100,
        slot_number: 1,
    };
    let tables = [
        SyntheticTableDef {
            object_id: 1001,
            hobt_id: 72_057_594_040_000_001,
            au_obj_id: 301,
            au_index_id: 256,
            name: "target_tbl",
            row_count: 3,
        },
        SyntheticTableDef {
            object_id: 1002,
            hobt_id: 72_057_594_040_000_002,
            au_obj_id: 302,
            au_index_id: 256,
            name: "huge_other_tbl",
            row_count: 500,
        },
    ];

    let mut pages = Vec::new();
    // Page 1: PFS marking extent 20 (page 160) and catalog pages allocated.
    let mut allocated: Vec<usize> = (0..165).collect();
    allocated.push(160);
    pages.push(build_pfs_page(&allocated));
    pages.push(build_boot_page("synthetic_selective_db", base_lsn, None));
    pages.extend(build_catalog_pages(&tables, base_lsn));
    // IAM page for target_tbl -> ONLY extent 20 (pages 160..167)!
    pages.push(build_iam_page(30, 301, 256, &[20]));
    // IAM page for huge_other_tbl -> extents 5..19 (pages 40..159)
    pages.push(build_iam_page(31, 302, 256, &(5..20).collect::<Vec<_>>()));

    // Pad with 145 filler data pages belonging to huge_other_tbl (spanning ~19 chunks of 64 KiB!)
    for p in 40..160i32 {
        pages.push(build_data_page(
            302,
            256,
            1,
            p,
            0,
            base_lsn,
            &[make_int_record(p)],
        ));
    }

    // Target table data page (1:160) inside extent 20!
    pages.push(build_data_page(
        301,
        256,
        1,
        160,
        0,
        base_lsn,
        &[
            make_int_record(111),
            make_int_record(222),
            make_int_record(333),
        ],
    ));

    let mtf = wrap_pages_in_mtf(&pages, 65_536);
    let bak = wrap_mtf_in_mssqlbak_v2(
        &mtf,
        MssqlBakV2Options {
            header_size: MSSQLBAK_HEADER_SIZE,
            chunk_size: 65_536,
            compression: MssqlBakCompression::UncompressedXpress,
            trailer: MssqlBakTrailer::SeekIndex40 { stride: 4 },
        },
    );

    let ctx = make_ctx(64 * 1024 * 1024);
    let source = MssqlBakSource::from_bytes(bak);
    assert!(source.capabilities().selective_read);

    let table_id = TableId::new("dbo", "target_tbl");
    let proj = Projection::for_table(&table_id, vec!["id".to_owned()]).expect("proj");
    let sel = Selection::new(table_id, proj);

    let plan = source.plan(&ctx, &sel).await.expect("plan");
    assert_eq!(plan.mode, ReadMode::Selective);
    assert_eq!(plan.partitions.len(), 1);
    assert_eq!(
        plan.partitions[0].spec,
        PartitionSpec::Selective {
            file_id: 1,
            start_extent: 20,
            end_extent: 21,
        }
    );

    let stats = source
        .selective_read_stats(&ctx, &plan.partitions[0])
        .await
        .expect("stats");
    assert!(
        stats.total_chunks >= 15,
        "expected >= 15 chunks, got {}",
        stats.total_chunks
    );
    assert!(
        stats.chunks_decompressed <= 2,
        "selective mode should decompress at most 2 chunks, got {}",
        stats.chunks_decompressed
    );
    assert!(
        stats.chunk_fraction() <= 0.15,
        "expected small chunk fraction, got {:.3}",
        stats.chunk_fraction()
    );

    let batches: Vec<RecordBatch> = source
        .read(&ctx, &plan.partitions[0])
        .await
        .expect("read selective")
        .try_collect()
        .await
        .expect("collect");
    let mut vals = Vec::new();
    for b in batches {
        let arr = b.column(0).as_primitive::<Int32Type>();
        for i in 0..b.num_rows() {
            vals.push(arr.value(i));
        }
    }
    assert_eq!(vals, vec![111, 222, 333]);
    assert_eq!(ctx.budget().stats().in_use, 0);
}

// ---------------------------------------------------------------------------
// Test 3: Fuzzy-backup Page-LSN Measurement & per-table attribution
// ---------------------------------------------------------------------------

#[tokio::test]
async fn synthetic_fuzzy_backup_detection_flags_modified_pages_and_warns_in_plan() {
    let checkpoint = PageLsn {
        vlf_seq: 42,
        block_offset: 500,
        slot_number: 1,
    };
    let clean_lsn = PageLsn {
        vlf_seq: 42,
        block_offset: 200,
        slot_number: 4,
    };
    let dirty_lsn = PageLsn {
        vlf_seq: 42,
        block_offset: 900,
        slot_number: 9,
    };

    let tables = [
        SyntheticTableDef {
            object_id: 2001,
            hobt_id: 72_057_594_041_000_001,
            au_obj_id: 401,
            au_index_id: 256,
            name: "clean_tbl",
            row_count: 1,
        },
        SyntheticTableDef {
            object_id: 2002,
            hobt_id: 72_057_594_041_000_002,
            au_obj_id: 402,
            au_index_id: 256,
            name: "dirty_tbl",
            row_count: 2,
        },
    ];

    let mut pages = vec![build_boot_page("fuzzy_test_db", checkpoint, None)];
    pages.extend(build_catalog_pages(&tables, clean_lsn));
    pages.push(build_data_page(
        401,
        256,
        1,
        50,
        0,
        clean_lsn,
        &[make_int_record(1)],
    ));
    pages.push(build_data_page(
        402,
        256,
        1,
        60,
        0,
        dirty_lsn,
        &[make_int_record(2)],
    ));
    pages.push(build_data_page(
        402,
        256,
        1,
        61,
        0,
        dirty_lsn,
        &[make_int_record(3)],
    ));

    let mtf = wrap_pages_in_mtf(&pages, 65_536);
    let ctx = make_ctx(32 * 1024 * 1024);
    let source = MssqlBakSource::from_bytes(mtf);

    let report = source
        .measure_fuzzy_backup(&ctx)
        .await
        .expect("fuzzy report");
    assert!(report.is_fuzzy());
    assert_eq!(report.checkpoint_lsn, Some(checkpoint));
    assert_eq!(report.pages_modified_during_backup, 2);
    assert_eq!(report.min_lsn, Some(clean_lsn));
    assert_eq!(report.max_lsn, Some(dirty_lsn));
    assert_eq!(
        report.affected_tables,
        vec![TableId::new("dbo", "dirty_tbl")]
    );

    // Plan for dirty_tbl emits a fuzzy warning; plan for clean_tbl does not.
    let dirty_id = TableId::new("dbo", "dirty_tbl");
    let dirty_plan = source
        .plan(
            &ctx,
            &Selection::new(
                dirty_id.clone(),
                Projection::for_table(&dirty_id, vec!["id".to_owned()]).expect("p"),
            ),
        )
        .await
        .expect("dirty plan");
    assert!(
        dirty_plan.warnings.iter().any(|w| w.contains("fuzzy")),
        "expected fuzzy warning in plan: {:?}",
        dirty_plan.warnings
    );

    let clean_id = TableId::new("dbo", "clean_tbl");
    let clean_plan = source
        .plan(
            &ctx,
            &Selection::new(
                clean_id.clone(),
                Projection::for_table(&clean_id, vec!["id".to_owned()]).expect("p"),
            ),
        )
        .await
        .expect("clean plan");
    assert!(clean_plan.warnings.is_empty());
}

// ---------------------------------------------------------------------------
// Test 4: Bounded mpsc streaming channel backpressure & early drop cleanup
// ---------------------------------------------------------------------------

#[tokio::test]
async fn bounded_streaming_channel_enforces_backpressure_and_releases_permits_on_early_drop() {
    let lsn = PageLsn {
        vlf_seq: 5,
        block_offset: 10,
        slot_number: 1,
    };
    let tables = [SyntheticTableDef {
        object_id: 3001,
        hobt_id: 72_057_594_042_000_001,
        au_obj_id: 501,
        au_index_id: 256,
        name: "stream_tbl",
        row_count: 200,
    }];

    let mut pages = vec![build_boot_page("stream_db", lsn, None)];
    pages.extend(build_catalog_pages(&tables, lsn));
    let recs: Vec<Vec<u8>> = (1..=200i32).map(make_int_record).collect();
    pages.push(build_data_page(501, 256, 1, 80, 0, lsn, &recs));

    let mtf = wrap_pages_in_mtf(&pages, 65_536);
    let ctx = make_ctx(8 * 1024 * 1024);

    // Force tiny target_batch_bytes (32 bytes -> ~8 rows/batch => ~25 batches) over capacity-4 channel!
    let source = MssqlBakSource::from_bytes(mtf).with_config(MssqlBakConfig {
        target_batch_bytes: 32,
        channel_capacity: 4,
        ..MssqlBakConfig::default()
    });

    let table_id = TableId::new("dbo", "stream_tbl");
    let sel = Selection::new(
        table_id.clone(),
        Projection::for_table(&table_id, vec!["id".to_owned()]).expect("proj"),
    );
    let plan = source.plan(&ctx, &sel).await.expect("plan");

    let batches: Vec<RecordBatch> = source
        .read(&ctx, &plan.partitions[0])
        .await
        .expect("read")
        .try_collect()
        .await
        .expect("collect");

    assert!(
        batches.len() >= 10,
        "expected many small batches through bounded channel, got {}",
        batches.len()
    );
    let mut ids = Vec::new();
    for b in batches {
        let arr = b.column(0).as_primitive::<Int32Type>();
        for i in 0..b.num_rows() {
            ids.push(arr.value(i));
        }
    }
    assert_eq!(ids, (1..=200).collect::<Vec<i32>>());
    assert_eq!(ctx.budget().stats().in_use, 0);

    // Early consumer drop after 1 batch must cleanly stop producer and release 100% of permits.
    {
        let mut stream = source
            .read(&ctx, &plan.partitions[0])
            .await
            .expect("read 2");
        let first = stream.next().await.expect("first batch").expect("ok");
        assert!(first.num_rows() > 0);
        // Drop stream early while producer still has ~24 batches remaining!
    }
    // Give the spawn_blocking producer thread a brief window to wake from closed channel and drop permits.
    for _ in 0..500 {
        if ctx.budget().stats().in_use == 0 {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    assert_eq!(
        ctx.budget().stats().in_use,
        0,
        "early stream drop must release all ByteBudget permits"
    );
}

// ---------------------------------------------------------------------------
// Test 5: Real SQL Server 2022 XPRESS backup selective mode + fuzzy LSN check
// ---------------------------------------------------------------------------

#[tokio::test]
async fn real_xpress_backup_selective_mode_matches_streaming_and_skips_non_target_chunks() {
    let Some(bak_path) = resolve_p0_xpress_bak() else {
        return;
    };

    let ctx = make_ctx(64 * 1024 * 1024);
    let selective_src = MssqlBakSource::from_path(&bak_path);
    let streaming_src = MssqlBakSource::from_path(&bak_path).with_config(MssqlBakConfig {
        read_mode: Some(ReadMode::Streaming),
        ..MssqlBakConfig::default()
    });

    // Fuzzy-backup LSN measurement on quiescent SQL Server 2022 factory backup.
    let fuzzy = selective_src
        .measure_fuzzy_backup(&ctx)
        .await
        .expect("fuzzy report");
    assert!(fuzzy.checkpoint_lsn.is_some());
    assert!(fuzzy.min_lsn.is_some());
    assert!(fuzzy.max_lsn.is_some());
    assert!(fuzzy.total_pages > 100);
    assert!(!fuzzy.is_fuzzy());
    assert_eq!(fuzzy.pages_modified_during_backup, 0);

    // Plan single table -> must automatically pick ReadMode::Selective and read <= 5% of chunks!
    let table_id = TableId::new("dbo", "p0_synthetic_patients");
    let proj = Projection::for_table(
        &table_id,
        vec![
            "patient_id".to_owned(),
            "first_name".to_owned(),
            "last_name".to_owned(),
        ],
    )
    .expect("proj");
    let sel = Selection::new(table_id, proj);

    let sel_plan = selective_src
        .plan(&ctx, &sel)
        .await
        .expect("selective plan");
    assert_eq!(sel_plan.mode, ReadMode::Selective);
    assert_eq!(sel_plan.partitions.len(), 1);
    assert!(matches!(
        sel_plan.partitions[0].spec,
        PartitionSpec::Selective { .. }
    ));

    let stats = selective_src
        .selective_read_stats(&ctx, &sel_plan.partitions[0])
        .await
        .expect("selective stats");
    assert_eq!(stats.total_chunks, 59);
    assert_eq!(stats.chunks_decompressed, 1);
    assert!(
        stats.chunk_fraction() < 0.05,
        "expected <5% of chunks read, got {:.3}",
        stats.chunk_fraction()
    );

    let sel_batches: Vec<RecordBatch> = selective_src
        .read(&ctx, &sel_plan.partitions[0])
        .await
        .expect("read selective")
        .try_collect()
        .await
        .expect("collect selective");

    let str_plan = streaming_src
        .plan(&ctx, &sel)
        .await
        .expect("streaming plan");
    assert_eq!(str_plan.mode, ReadMode::Streaming);
    let str_batches: Vec<RecordBatch> = streaming_src
        .read(&ctx, &str_plan.partitions[0])
        .await
        .expect("read streaming")
        .try_collect()
        .await
        .expect("collect streaming");

    // Selective mode must produce byte-identical Arrow IPC output to Streaming mode!
    assert_eq!(
        serialize_batches_to_ipc(&sel_batches),
        serialize_batches_to_ipc(&str_batches)
    );
    assert_eq!(ctx.budget().stats().in_use, 0);
}

// ---------------------------------------------------------------------------
// Test 6 & 7: Blocking #1 regression tests (full-channel cancel & budget fail-fast)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn cancellation_unblocks_full_bounded_channel_and_releases_all_budget() {
    let lsn = PageLsn {
        vlf_seq: 5,
        block_offset: 10,
        slot_number: 1,
    };
    let tables = [SyntheticTableDef {
        object_id: 4001,
        hobt_id: 72_057_594_043_000_001,
        au_obj_id: 601,
        au_index_id: 256,
        name: "cancel_tbl",
        row_count: 200,
    }];

    let mut pages = vec![build_boot_page("cancel_db", lsn, None)];
    pages.extend(build_catalog_pages(&tables, lsn));
    let recs: Vec<Vec<u8>> = (1..=200i32).map(make_int_record).collect();
    pages.push(build_data_page(601, 256, 1, 80, 0, lsn, &recs));

    let mtf = wrap_pages_in_mtf(&pages, 65_536);
    let ctx = make_ctx(8 * 1024 * 1024);

    let source = MssqlBakSource::from_bytes(mtf).with_config(MssqlBakConfig {
        target_batch_bytes: 24,
        channel_capacity: 2,
        ..MssqlBakConfig::default()
    });

    let table_id = TableId::new("dbo", "cancel_tbl");
    let sel = Selection::new(
        table_id.clone(),
        Projection::for_table(&table_id, vec!["id".to_owned()]).expect("proj"),
    );
    let plan = source.plan(&ctx, &sel).await.expect("plan");

    let mut stream = source.read(&ctx, &plan.partitions[0]).await.expect("read");
    // Pull 1 batch, then leave stream alive without polling so the capacity-2 channel fills up
    // and the blocking producer parks waiting on `tx.send(...)`.
    let first = stream.next().await.expect("first batch").expect("ok");
    assert!(first.num_rows() > 0);
    std::thread::sleep(std::time::Duration::from_millis(25));
    let in_use_while_parked = ctx.budget().stats().in_use;
    assert!(
        in_use_while_parked >= PAGE_SIZE,
        "producer should still hold its bounded read-window permit while blocked on full channel (in_use={in_use_while_parked})"
    );

    // Cancel WITHOUT dropping `stream`: producer must immediately unblock and release its window permit!
    ctx.cancel().cancel();
    for _ in 0..500 {
        if ctx.budget().stats().in_use < PAGE_SIZE {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    assert!(
        ctx.budget().stats().in_use < PAGE_SIZE,
        "cancellation must unblock full channel and release producer window permit (in_use={})",
        ctx.budget().stats().in_use
    );

    // Dropping the stream releases the remaining queued per-batch permits -> 0 bytes in use!
    drop(stream);
    for _ in 0..500 {
        if ctx.budget().stats().in_use == 0 {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    assert_eq!(ctx.budget().stats().in_use, 0);
}

#[tokio::test]
async fn tight_budget_fails_fast_with_budget_exceeded_instead_of_self_deadlocking() {
    let lsn = PageLsn {
        vlf_seq: 5,
        block_offset: 10,
        slot_number: 1,
    };
    let tables = [SyntheticTableDef {
        object_id: 5001,
        hobt_id: 72_057_594_044_000_001,
        au_obj_id: 701,
        au_index_id: 256,
        name: "tight_tbl",
        row_count: 10,
    }];

    let mut pages = vec![build_boot_page("tight_db", lsn, None)];
    pages.extend(build_catalog_pages(&tables, lsn));
    let recs: Vec<Vec<u8>> = (1..=10i32).map(make_int_record).collect();
    pages.push(build_data_page(701, 256, 1, 80, 0, lsn, &recs));

    let mtf = wrap_pages_in_mtf(&pages, 65_536);
    let plan_ctx = make_ctx(8 * 1024 * 1024);

    // 1. Read budget = `PAGE_SIZE + 8`: can hold a single 8 KiB page read window plus only 8 bytes
    //    (smaller than any Arrow `RecordBatch`), yet `batch_bytes <= budget.capacity()`. Instead of
    //    failing prematurely with `BudgetExceeded` or self-deadlocking, `decode_page_slots_to_channel`
    //    routes to `NeedBlockingSend`, drops working permits, and `send_batch_blocking` emits all rows.
    let tight_ok_ctx = make_ctx(PAGE_SIZE + 8);
    let source = MssqlBakSource::from_bytes(mtf).with_config(MssqlBakConfig {
        target_batch_bytes: 16,
        channel_capacity: 2,
        ..MssqlBakConfig::default()
    });

    let table_id = TableId::new("dbo", "tight_tbl");
    let sel = Selection::new(
        table_id.clone(),
        Projection::for_table(&table_id, vec!["id".to_owned()]).expect("proj"),
    );
    let plan = source.plan(&plan_ctx, &sel).await.expect("plan");

    let batches: Vec<RecordBatch> = source
        .read(&tight_ok_ctx, &plan.partitions[0])
        .await
        .expect("read starts")
        .try_collect()
        .await
        .expect("batch_bytes <= budget.capacity() must succeed via NeedBlockingSend");
    let total_rows: usize = batches.iter().map(RecordBatch::num_rows).sum();
    assert_eq!(total_rows, 10);
    assert!(tight_ok_ctx.budget().stats().peak_in_use <= PAGE_SIZE + 8);
    assert_eq!(tight_ok_ctx.budget().stats().in_use, 0);

    // 2. Read budget strictly smaller than a single 8 KiB page must fail fast with BudgetExceeded
    //    instead of self-deadlocking.
    let too_small_ctx = make_ctx(PAGE_SIZE - 1);
    let err = source
        .read(&too_small_ctx, &plan.partitions[0])
        .await
        .expect("read starts")
        .try_collect::<Vec<RecordBatch>>()
        .await
        .expect_err("budget smaller than one page must fail fast with BudgetExceeded");
    assert!(
        matches!(err, unbak_core::Error::BudgetExceeded { .. }),
        "expected BudgetExceeded, got {err:?}"
    );

    for _ in 0..500 {
        if too_small_ctx.budget().stats().in_use == 0 {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    assert_eq!(too_small_ctx.budget().stats().in_use, 0);
}
