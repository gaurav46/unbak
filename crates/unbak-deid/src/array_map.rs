//! Vectorized element-wise [`unbak_policy::ColumnRule::ArrayMap`] execution helpers for Arrow
//! [`ListArray`] columns.
//!
//! Flattens a `ListArray` into its contiguous child values array (`M` elements), broadcasts
//! row-level entity/consistency key helper columns to element alignment via a single Arrow `take`,
//! and reconstructs the output `ListArray` preserving list offsets, row nulls, empty arrays, and
//! optionally null elements — without per-row Arrow array allocations.

use std::collections::BTreeSet;
use std::mem::size_of;
use std::sync::{Arc, OnceLock};

use arrow_array::{
    Array, ArrayRef, BinaryArray, LargeBinaryArray, LargeStringArray, ListArray, RecordBatch,
    RecordBatchOptions, StringArray, UInt32Array,
};
use arrow_buffer::{NullBuffer, OffsetBuffer, ScalarBuffer};
use arrow_schema::{DataType, FieldRef, Schema, SchemaRef};
use arrow_select::take::take;
use unbak_core::{BudgetPermit, ByteBudget};
use unbak_types::LogicalType;

use crate::error::{DeidError, Result};

/// Flattened representation of an Arrow [`ListArray`] ready for vectorized element-wise dispatch.
pub(crate) struct FlattenedList {
    /// Contiguous child values slice covering all rows in the `ListArray` (`len == M`).
    pub flat_values: ArrayRef,
    /// Zero-based offsets of length `num_rows + 1`.
    pub normalized_offsets: OffsetBuffer<i32>,
    /// Optional element-to-source-batch-row index map of length `M` for broadcasting row-level keys.
    /// Populated only when `need_elem_to_row` is `true`.
    pub elem_to_row: Option<UInt32Array>,
    /// Original row-level null bitmap of the `ListArray`.
    pub row_nulls: Option<NullBuffer>,
    /// Budget permit covering any allocated `normalized_offsets` and `elem_to_row` buffers.
    _budget_permit: Option<BudgetPermit>,
}

/// Broadcasted row-level helper columns aligned to flattened list elements, holding their
/// [`ByteBudget`] permits until the element transform completes.
pub(crate) struct BroadcastHelperBatch {
    /// Helper batch with `M` rows matching `flat_values.len()`.
    pub batch: RecordBatch,
    /// Budget permits covering each broadcasted helper array allocation.
    _budget_permits: Vec<BudgetPermit>,
}

fn acquire_budget(budget: Option<&ByteBudget>, bytes: usize) -> Result<Option<BudgetPermit>> {
    let Some(budget) = budget else {
        return Ok(None);
    };
    if bytes == 0 {
        return Ok(None);
    }
    let permit = budget.try_acquire(bytes)?.ok_or_else(|| {
        DeidError::Core(unbak_core::Error::BudgetExceeded {
            requested: bytes,
            capacity: budget.capacity(),
        })
    })?;
    Ok(Some(permit))
}

/// Estimate the byte size of `take(col, elem_to_row, None)` before allocation using checked
/// arithmetic so oversized helper broadcasts are rejected before allocating.
fn estimate_broadcast_bytes(
    col: &dyn Array,
    elem_to_row: &UInt32Array,
    column: &str,
) -> Result<usize> {
    let out_len = elem_to_row.len();
    let overflow = || DeidError::IntegerOverflow {
        operation: "array_map_broadcast_helper",
        column: column.to_owned(),
    };
    let null_bytes = if col.null_count() > 0 {
        out_len.div_ceil(8)
    } else {
        0
    };
    let data_bytes = match col.data_type() {
        DataType::Utf8 => {
            let offsets_bytes = out_len
                .checked_add(1)
                .and_then(|n| n.checked_mul(size_of::<i32>()))
                .ok_or_else(overflow)?;
            let mut str_bytes = 0usize;
            if let Some(arr) = col.as_any().downcast_ref::<StringArray>() {
                for i in 0..out_len {
                    let row = usize::try_from(elem_to_row.value(i)).map_err(|_| overflow())?;
                    if row < arr.len() && !arr.is_null(row) {
                        let len = usize::try_from(arr.value_length(row)).unwrap_or(0);
                        str_bytes = str_bytes.checked_add(len).ok_or_else(overflow)?;
                    }
                }
            }
            offsets_bytes.checked_add(str_bytes).ok_or_else(overflow)?
        }
        DataType::LargeUtf8 => {
            let offsets_bytes = out_len
                .checked_add(1)
                .and_then(|n| n.checked_mul(size_of::<i64>()))
                .ok_or_else(overflow)?;
            let mut str_bytes = 0usize;
            if let Some(arr) = col.as_any().downcast_ref::<LargeStringArray>() {
                for i in 0..out_len {
                    let row = usize::try_from(elem_to_row.value(i)).map_err(|_| overflow())?;
                    if row < arr.len() && !arr.is_null(row) {
                        let len = usize::try_from(arr.value_length(row)).unwrap_or(0);
                        str_bytes = str_bytes.checked_add(len).ok_or_else(overflow)?;
                    }
                }
            }
            offsets_bytes.checked_add(str_bytes).ok_or_else(overflow)?
        }
        DataType::Binary => {
            let offsets_bytes = out_len
                .checked_add(1)
                .and_then(|n| n.checked_mul(size_of::<i32>()))
                .ok_or_else(overflow)?;
            let mut bin_bytes = 0usize;
            if let Some(arr) = col.as_any().downcast_ref::<BinaryArray>() {
                for i in 0..out_len {
                    let row = usize::try_from(elem_to_row.value(i)).map_err(|_| overflow())?;
                    if row < arr.len() && !arr.is_null(row) {
                        let len = usize::try_from(arr.value_length(row)).unwrap_or(0);
                        bin_bytes = bin_bytes.checked_add(len).ok_or_else(overflow)?;
                    }
                }
            }
            offsets_bytes.checked_add(bin_bytes).ok_or_else(overflow)?
        }
        DataType::LargeBinary => {
            let offsets_bytes = out_len
                .checked_add(1)
                .and_then(|n| n.checked_mul(size_of::<i64>()))
                .ok_or_else(overflow)?;
            let mut bin_bytes = 0usize;
            if let Some(arr) = col.as_any().downcast_ref::<LargeBinaryArray>() {
                for i in 0..out_len {
                    let row = usize::try_from(elem_to_row.value(i)).map_err(|_| overflow())?;
                    if row < arr.len() && !arr.is_null(row) {
                        let len = usize::try_from(arr.value_length(row)).unwrap_or(0);
                        bin_bytes = bin_bytes.checked_add(len).ok_or_else(overflow)?;
                    }
                }
            }
            offsets_bytes.checked_add(bin_bytes).ok_or_else(overflow)?
        }
        DataType::Boolean => out_len.div_ceil(8),
        DataType::FixedSizeBinary(width) => {
            let w = usize::try_from(*width).unwrap_or(0);
            out_len.checked_mul(w).ok_or_else(overflow)?
        }
        dt => {
            if let Some(width) = dt.primitive_width() {
                out_len.checked_mul(width).ok_or_else(overflow)?
            } else {
                let scale = out_len.div_ceil(col.len().max(1));
                col.get_array_memory_size()
                    .checked_mul(scale)
                    .ok_or_else(overflow)?
            }
        }
    };
    data_bytes.checked_add(null_bytes).ok_or_else(overflow)
}

/// Flatten `list_array` into its contiguous child values, normalized zero-based offsets, and
/// optional element-to-row index mapping, charging only actually allocated offset and index
/// buffers against `byte_budget`.
///
/// When `first_offset == 0`, reuses `list_array.offsets()` without copying. When
/// `need_elem_to_row` is `false`, skips allocating and filling `elem_to_row`.
/// Handles sliced `ListArray`s whose first offset is non-zero and conditional-rule `row_indices`
/// where `list_array` row `r` corresponds to source batch row `row_indices[r]`.
#[expect(clippy::too_many_lines)]
pub(crate) fn flatten_list_array(
    list_array: &ListArray,
    row_indices: Option<&[usize]>,
    need_elem_to_row: bool,
    column: &str,
    byte_budget: Option<&ByteBudget>,
) -> Result<FlattenedList> {
    let num_rows = list_array.len();
    let offsets = list_array.offsets();
    let first_offset = offsets[0];
    let last_offset = offsets[num_rows];
    let first_usize = usize::try_from(first_offset).map_err(|_| DeidError::UnsupportedType {
        operation: "array_map",
        column: column.to_owned(),
        data_type: format!("negative ListArray start offset {first_offset}"),
    })?;
    let last_usize = usize::try_from(last_offset).map_err(|_| DeidError::UnsupportedType {
        operation: "array_map",
        column: column.to_owned(),
        data_type: format!("negative ListArray end offset {last_offset}"),
    })?;
    if last_usize < first_usize {
        return Err(DeidError::UnsupportedType {
            operation: "array_map",
            column: column.to_owned(),
            data_type: "non-monotonic ListArray offsets".to_owned(),
        });
    }
    let total_elems = last_usize - first_usize;
    let flat_values = list_array.values().slice(first_usize, total_elems);

    let need_offsets_alloc = first_offset != 0;
    if !need_offsets_alloc && !need_elem_to_row {
        return Ok(FlattenedList {
            flat_values,
            normalized_offsets: offsets.clone(),
            elem_to_row: None,
            row_nulls: list_array.nulls().cloned(),
            _budget_permit: None,
        });
    }

    let overflow = || DeidError::IntegerOverflow {
        operation: "array_map",
        column: column.to_owned(),
    };
    let offsets_len = if need_offsets_alloc {
        num_rows.checked_add(1).ok_or_else(overflow)?
    } else {
        0
    };
    let offsets_bytes = offsets_len
        .checked_mul(size_of::<i32>())
        .ok_or_else(overflow)?;
    let elem_map_bytes = if need_elem_to_row {
        total_elems
            .checked_mul(size_of::<u32>())
            .ok_or_else(overflow)?
    } else {
        0
    };
    let flatten_bytes = offsets_bytes
        .checked_add(elem_map_bytes)
        .ok_or_else(overflow)?;
    let budget_permit = acquire_budget(byte_budget, flatten_bytes)?;

    let mut norm_offsets = need_offsets_alloc.then(|| {
        let mut v = Vec::with_capacity(offsets_len);
        v.push(0i32);
        v
    });
    let mut elem_to_row_vec = need_elem_to_row.then(|| Vec::with_capacity(total_elems));

    for row_idx in 0..num_rows {
        let (start, end) = (offsets[row_idx], offsets[row_idx + 1]);
        if end < start {
            return Err(DeidError::UnsupportedType {
                operation: "array_map",
                column: column.to_owned(),
                data_type: "non-monotonic ListArray offsets".to_owned(),
            });
        }
        if let Some(norm) = norm_offsets.as_mut() {
            norm.push(end.checked_sub(first_offset).ok_or_else(overflow)?);
        }
        if let Some(elem_map) = elem_to_row_vec.as_mut() {
            let elem_count = end
                .checked_sub(start)
                .and_then(|d| usize::try_from(d).ok())
                .ok_or_else(overflow)?;
            let batch_row = row_indices.map_or(row_idx, |indices| indices[row_idx]);
            let batch_row_u32 =
                u32::try_from(batch_row).map_err(|_| DeidError::UnsupportedType {
                    operation: "array_map",
                    column: column.to_owned(),
                    data_type: format!("row index {batch_row} exceeds u32::MAX"),
                })?;
            let new_len = elem_map
                .len()
                .checked_add(elem_count)
                .ok_or_else(overflow)?;
            elem_map.resize(new_len, batch_row_u32);
        }
    }

    Ok(FlattenedList {
        flat_values,
        normalized_offsets: norm_offsets.map_or_else(
            || offsets.clone(),
            |v| OffsetBuffer::new(ScalarBuffer::from(v)),
        ),
        elem_to_row: elem_to_row_vec.map(UInt32Array::from),
        row_nulls: list_array.nulls().cloned(),
        _budget_permit: budget_permit,
    })
}

fn empty_helper_schema() -> SchemaRef {
    static EMPTY_SCHEMA: OnceLock<SchemaRef> = OnceLock::new();
    Arc::clone(EMPTY_SCHEMA.get_or_init(|| Arc::new(Schema::empty())))
}

/// Broadcast row-level helper columns (such as entity key and `consistent_with` columns) from
/// `batch` to element alignment using a single vectorized Arrow `take` per column, charging each
/// broadcasted array allocation against `byte_budget`.
///
/// When `helper_columns` is empty, short-circuits and returns a row-counted empty [`RecordBatch`]
/// backed by a shared cached empty [`SchemaRef`].
pub(crate) fn broadcast_helper_batch(
    batch: &RecordBatch,
    helper_columns: &[&str],
    elem_to_row: Option<&UInt32Array>,
    row_count: usize,
    byte_budget: Option<&ByteBudget>,
) -> Result<BroadcastHelperBatch> {
    if helper_columns.is_empty() {
        let options = RecordBatchOptions::new().with_row_count(Some(row_count));
        let helper_batch =
            RecordBatch::try_new_with_options(empty_helper_schema(), Vec::new(), &options)
                .map_err(|err| DeidError::arrow("array_map_helper_batch", &err))?;
        return Ok(BroadcastHelperBatch {
            batch: helper_batch,
            _budget_permits: Vec::new(),
        });
    }

    let Some(elem_to_row) = elem_to_row else {
        return Err(DeidError::UnsupportedType {
            operation: "array_map_broadcast_helper",
            column: helper_columns[0].to_owned(),
            data_type: "missing elem_to_row index map for helper columns".to_owned(),
        });
    };

    let mut seen = BTreeSet::new();
    let mut fields: Vec<FieldRef> = Vec::with_capacity(helper_columns.len());
    let mut arrays: Vec<ArrayRef> = Vec::with_capacity(helper_columns.len());
    let mut permits: Vec<BudgetPermit> = Vec::with_capacity(helper_columns.len());
    let schema = batch.schema();

    for &col_name in helper_columns {
        if !seen.insert(col_name) {
            continue;
        }
        if let Ok(idx) = schema.index_of(col_name) {
            let field = Arc::clone(&schema.fields()[idx]);
            let col = batch.column(idx);
            let estimated = estimate_broadcast_bytes(col.as_ref(), elem_to_row, col_name)?;
            if let Some(permit) = acquire_budget(byte_budget, estimated)? {
                permits.push(permit);
            }
            let broadcasted = take(col.as_ref(), elem_to_row, None)
                .map_err(|err| DeidError::arrow("array_map_broadcast_helper", &err))?;
            fields.push(field);
            arrays.push(broadcasted);
        }
    }

    let out_schema = if fields.is_empty() {
        empty_helper_schema()
    } else {
        Arc::new(Schema::new(fields))
    };
    let options = RecordBatchOptions::new().with_row_count(Some(row_count));
    let helper_batch = RecordBatch::try_new_with_options(out_schema, arrays, &options)
        .map_err(|err| DeidError::arrow("array_map_helper_batch", &err))?;
    Ok(BroadcastHelperBatch {
        batch: helper_batch,
        _budget_permits: permits,
    })
}

/// Enforce `preserve_null_elements`: when enabled and `source_flat` contains `NULL` elements,
/// ensures every input `NULL` element remains `NULL` in `transformed`.
pub(crate) fn enforce_preserved_null_elements(
    source_flat: &ArrayRef,
    transformed: ArrayRef,
    preserve_null_elements: bool,
) -> Result<ArrayRef> {
    if !preserve_null_elements || source_flat.null_count() == 0 {
        return Ok(transformed);
    }
    let combined = NullBuffer::union(source_flat.nulls(), transformed.nulls());
    if combined == transformed.nulls().cloned() {
        return Ok(transformed);
    }
    let data = transformed
        .into_data()
        .into_builder()
        .nulls(combined)
        .build()
        .map_err(|err| DeidError::arrow("array_map_preserve_nulls", &err))?;
    Ok(arrow_array::make_array(data))
}

/// Reconstruct an Arrow [`ListArray`] from the transformed flattened child array and original
/// offsets/row nulls.
pub(crate) fn rebuild_list_array(
    output_elem_type: &LogicalType,
    normalized_offsets: OffsetBuffer<i32>,
    transformed_values: ArrayRef,
    row_nulls: Option<NullBuffer>,
) -> Result<ArrayRef> {
    let item_field = Arc::new(
        output_elem_type
            .to_arrow_field("item", true)
            .map_err(|err| DeidError::UnsupportedType {
                operation: "array_map",
                column: "item".to_owned(),
                data_type: err.to_string(),
            })?,
    );
    let list_arr = ListArray::try_new(
        item_field,
        normalized_offsets,
        transformed_values,
        row_nulls,
    )
    .map_err(|err| DeidError::arrow("array_map_rebuild_list", &err))?;
    Ok(Arc::new(list_arr))
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::sync::Arc;

    use arrow_array::{Array, Int64Array, ListArray, RecordBatch, StringArray};
    use arrow_buffer::{NullBuffer, OffsetBuffer, ScalarBuffer};
    use arrow_schema::{DataType, Field, Schema};
    use unbak_core::{ColumnMeta, TableId, TableMeta, Transform};
    use unbak_keys::{EnvelopeKeyProvider, FileKekProvider};
    use unbak_policy::{
        ClassificationLabel, ColumnPolicy, ColumnRule, EntityBinding, EntityType, EnvironmentTag,
        FakeKind, NoMatchFallback, ParseErrorFallback, PathMaskRule, PolicyCompiler, PolicySpec,
        PolicyState, RegexMaskRule, RowPredicate, RowRule, TableMode, TablePolicy,
    };
    use unbak_types::{LogicalType, NativeType};

    use crate::DeidTransform;

    fn make_string_list(rows: &[Option<Vec<Option<&str>>>]) -> Arc<ListArray> {
        let mut offsets = Vec::with_capacity(rows.len() + 1);
        let mut flat: Vec<Option<&str>> = Vec::new();
        let mut validity = Vec::with_capacity(rows.len());
        offsets.push(0i32);
        for row in rows {
            match row {
                None => {
                    validity.push(false);
                    offsets.push(*offsets.last().unwrap());
                }
                Some(elems) => {
                    validity.push(true);
                    for elem in elems {
                        flat.push(*elem);
                    }
                    offsets.push(i32::try_from(flat.len()).unwrap());
                }
            }
        }
        let values: Arc<dyn Array> = Arc::new(StringArray::from(flat));
        let item_field = Arc::new(Field::new("item", DataType::Utf8, true));
        let nulls = if validity.iter().all(|&v| v) {
            None
        } else {
            Some(NullBuffer::from(validity))
        };
        Arc::new(
            ListArray::try_new(
                item_field,
                OffsetBuffer::new(ScalarBuffer::from(offsets)),
                values,
                nulls,
            )
            .unwrap(),
        )
    }

    fn extract_string_lists(arr: &dyn Array) -> Vec<Option<Vec<Option<String>>>> {
        let list = arr.as_any().downcast_ref::<ListArray>().unwrap();
        let values = list
            .values()
            .as_any()
            .downcast_ref::<StringArray>()
            .unwrap();
        let offsets = list.offsets();
        let mut out = Vec::with_capacity(list.len());
        for i in 0..list.len() {
            if list.is_null(i) {
                out.push(None);
                continue;
            }
            let start = usize::try_from(offsets[i]).unwrap();
            let end = usize::try_from(offsets[i + 1]).unwrap();
            let mut row = Vec::with_capacity(end - start);
            for j in start..end {
                if values.is_null(j) {
                    row.push(None);
                } else {
                    row.push(Some(values.value(j).to_owned()));
                }
            }
            out.push(Some(row));
        }
        out
    }

    async fn run_array_map_rule(
        rule: ColumnRule,
        rows: &[Option<Vec<Option<&str>>>],
    ) -> Vec<Option<Vec<Option<String>>>> {
        let table_id = TableId::new("public", "contacts");
        let meta = TableMeta {
            id: table_id.clone(),
            columns: vec![
                ColumnMeta {
                    name: "patient_id".to_owned(),
                    ordinal: 0,
                    native_type: NativeType::new("int8"),
                    logical_type: LogicalType::Int64,
                    nullable: false,
                    is_primary_key: true,
                },
                ColumnMeta {
                    name: "tags".to_owned(),
                    ordinal: 1,
                    native_type: NativeType::new("text[]"),
                    logical_type: LogicalType::list(LogicalType::Utf8).unwrap(),
                    nullable: true,
                    is_primary_key: false,
                },
            ],
            primary_key: vec!["patient_id".to_owned()],
            foreign_keys: vec![],
            estimated_rows: Some(10),
            estimated_bytes: None,
        };
        let mut cls = BTreeMap::new();
        cls.insert("patient_id".to_owned(), ClassificationLabel::Public);
        cls.insert("tags".to_owned(), ClassificationLabel::PhiDirect);

        let policy = PolicySpec {
            id: "pol-test".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![TablePolicy {
                table: table_id.clone(),
                mode: TableMode::default(),
                entity_binding: Some(EntityBinding {
                    table: table_id,
                    primary_entity: EntityType::Patient,
                    key_column: "patient_id".to_owned(),
                    link_entity: None,
                }),
                extra_entity_keys: BTreeMap::new(),
                columns: vec![
                    ColumnPolicy::new("patient_id", ColumnRule::Keep),
                    ColumnPolicy::new("tags", rule),
                ],
                row_rules: vec![],
                incremental: None,
                where_filter: None,
            }],
            subsetting: None,
            virtual_foreign_keys: vec![],
        };

        let plan = PolicyCompiler::compile(&policy, &meta, &cls).expect("compile policy");
        let mut kek_map = BTreeMap::new();
        kek_map.insert("kek-unit".to_owned(), vec![0x44_u8; 32]);
        let kek = Arc::new(FileKekProvider::from_map("kek-unit", kek_map).expect("kek"));
        let keys = EnvelopeKeyProvider::new(kek);
        keys.wrap_and_store("k_scramble", "scramble", &[0x11_u8; 32])
            .await
            .unwrap();
        keys.wrap_and_store("k_tok", "tokenize", &[0x22_u8; 32])
            .await
            .unwrap();
        keys.wrap_and_store("k_fake", "fake", &[0x33_u8; 32])
            .await
            .unwrap();
        let transform = DeidTransform::from_plan(plan, &keys)
            .await
            .expect("build transform");

        let ids: Vec<i64> = (1..=rows.len())
            .map(|i| i64::try_from(i).unwrap())
            .collect();
        let list_arr = make_string_list(rows);
        let schema = Arc::new(Schema::new(vec![
            Field::new("patient_id", DataType::Int64, false),
            Field::new(
                "tags",
                DataType::List(Arc::new(Field::new("item", DataType::Utf8, true))),
                true,
            ),
        ]));
        let batch =
            RecordBatch::try_new(schema, vec![Arc::new(Int64Array::from(ids)), list_arr]).unwrap();

        let out = transform.apply(batch).expect("apply transform");
        extract_string_lists(out.column(1).as_ref())
    }

    #[tokio::test]
    #[expect(clippy::too_many_lines)]
    async fn array_map_executes_character_scramble_json_regex_redact_tokenize_and_fake() {
        let base_rows = vec![
            Some(vec![Some("Alice-123"), None, Some("Bob-456")]),
            Some(vec![]),
            None,
            Some(vec![Some("Carol-789")]),
        ];

        // 1. CharacterScramble
        let scrambled = run_array_map_rule(
            ColumnRule::ArrayMap {
                element_rule: Box::new(ColumnRule::CharacterScramble {
                    preserve_case: true,
                    consistent: true,
                    key_ref: Some("k_scramble".to_owned()),
                    consistent_with: None,
                }),
                preserve_null_elements: true,
                on_element_error: ParseErrorFallback::Null,
            },
            &base_rows,
        )
        .await;
        assert_eq!(scrambled.len(), 4);
        let r0 = scrambled[0].as_ref().unwrap();
        assert_eq!(r0.len(), 3);
        assert!(r0[1].is_none(), "NULL element must be preserved");
        assert_ne!(r0[0].as_deref(), Some("Alice-123"));
        assert_eq!(r0[0].as_deref().unwrap().len(), "Alice-123".len());
        assert_eq!(scrambled[1], Some(vec![]));
        assert!(scrambled[2].is_none());

        // 2. Redact
        let redacted = run_array_map_rule(
            ColumnRule::ArrayMap {
                element_rule: Box::new(ColumnRule::Redact {
                    mask_char: '*',
                    keep_last: 2,
                }),
                preserve_null_elements: true,
                on_element_error: ParseErrorFallback::Null,
            },
            &base_rows,
        )
        .await;
        assert_eq!(
            redacted[0],
            Some(vec![
                Some("*****-*23".to_owned()),
                None,
                Some("***-*56".to_owned())
            ])
        );
        assert_eq!(redacted[1], Some(vec![]));
        assert!(redacted[2].is_none());

        // 3. Tokenize
        let tokenized = run_array_map_rule(
            ColumnRule::ArrayMap {
                element_rule: Box::new(ColumnRule::Tokenize {
                    key_ref: "k_tok".to_owned(),
                    format_preserving: false,
                }),
                preserve_null_elements: true,
                on_element_error: ParseErrorFallback::Null,
            },
            &base_rows,
        )
        .await;
        let t0 = tokenized[0].as_ref().unwrap();
        assert_ne!(t0[0].as_deref(), Some("Alice-123"));
        assert!(t0[1].is_none());
        assert_ne!(t0[2].as_deref(), Some("Bob-456"));

        // 4. Fake (uses row-level entity key broadcast)
        let faked = run_array_map_rule(
            ColumnRule::ArrayMap {
                element_rule: Box::new(ColumnRule::Fake {
                    kind: FakeKind::Email,
                    key_ref: "k_fake".to_owned(),
                    link_group: None,
                    consistent_with: None,
                    email_domain: Some("example.test".to_owned()),
                }),
                preserve_null_elements: true,
                on_element_error: ParseErrorFallback::Null,
            },
            &base_rows,
        )
        .await;
        let f0 = faked[0].as_ref().unwrap();
        assert!(f0[0].as_deref().unwrap().ends_with("@example.test"));
        assert!(f0[1].is_none());
        assert_eq!(faked[1], Some(vec![]));
        assert!(faked[2].is_none());

        // 5. JsonMask over jsonb[] elements
        let json_rows = vec![
            Some(vec![
                Some(r#"{"mrn":"MRN-9911","note":"ok"}"#),
                None,
                Some(r#"{"mrn":"MRN-2233","note":"ok"}"#),
            ]),
            Some(vec![]),
            None,
        ];
        let json_masked = run_array_map_rule(
            ColumnRule::ArrayMap {
                element_rule: Box::new(ColumnRule::JsonMask {
                    path_rules: vec![PathMaskRule {
                        path: "$.mrn".to_owned(),
                        rule: Box::new(ColumnRule::Redact {
                            mask_char: '*',
                            keep_last: 0,
                        }),
                    }],
                    on_parse_error: ParseErrorFallback::Null,
                }),
                preserve_null_elements: true,
                on_element_error: ParseErrorFallback::Null,
            },
            &json_rows,
        )
        .await;
        let jm0 = json_masked[0].as_ref().unwrap();
        assert!(!jm0[0].as_deref().unwrap().contains("MRN-9911"));
        assert!(jm0[0].as_deref().unwrap().contains("***-****"));
        assert!(jm0[1].is_none());
        assert!(!jm0[2].as_deref().unwrap().contains("MRN-2233"));

        // 6. RegexMask over text[] elements
        let regex_masked = run_array_map_rule(
            ColumnRule::ArrayMap {
                element_rule: Box::new(ColumnRule::RegexMask {
                    regex_rules: vec![RegexMaskRule {
                        pattern: r"([A-Za-z]+)-(\d+)".to_owned(),
                        group_rules: vec![
                            ColumnRule::Redact {
                                mask_char: '*',
                                keep_last: 0,
                            },
                            ColumnRule::Redact {
                                mask_char: '#',
                                keep_last: 0,
                            },
                        ],
                    }],
                    on_no_match: NoMatchFallback::Null,
                    replace_all: false,
                }),
                preserve_null_elements: true,
                on_element_error: ParseErrorFallback::Null,
            },
            &base_rows,
        )
        .await;
        assert_eq!(
            regex_masked[0],
            Some(vec![
                Some("*****-###".to_owned()),
                None,
                Some("***-###".to_owned())
            ])
        );
    }

    #[tokio::test]
    #[expect(clippy::too_many_lines)]
    async fn array_map_enforces_byte_budget_and_does_not_swallow_budget_exceeded() {
        use unbak_core::ByteBudget;

        let table_id = TableId::new("public", "contacts");
        let meta = TableMeta {
            id: table_id.clone(),
            columns: vec![
                ColumnMeta {
                    name: "patient_id".to_owned(),
                    ordinal: 0,
                    native_type: NativeType::new("int8"),
                    logical_type: LogicalType::Int64,
                    nullable: false,
                    is_primary_key: true,
                },
                ColumnMeta {
                    name: "tags".to_owned(),
                    ordinal: 1,
                    native_type: NativeType::new("text[]"),
                    logical_type: LogicalType::list(LogicalType::Utf8).unwrap(),
                    nullable: true,
                    is_primary_key: false,
                },
            ],
            primary_key: vec!["patient_id".to_owned()],
            foreign_keys: vec![],
            estimated_rows: Some(10),
            estimated_bytes: None,
        };
        let mut cls = BTreeMap::new();
        cls.insert("patient_id".to_owned(), ClassificationLabel::Public);
        cls.insert("tags".to_owned(), ClassificationLabel::PhiDirect);

        let policy = PolicySpec {
            id: "pol-budget".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![TablePolicy {
                table: table_id.clone(),
                mode: TableMode::default(),
                entity_binding: Some(EntityBinding {
                    table: table_id,
                    primary_entity: EntityType::Patient,
                    key_column: "patient_id".to_owned(),
                    link_entity: None,
                }),
                extra_entity_keys: BTreeMap::new(),
                columns: vec![
                    ColumnPolicy::new("patient_id", ColumnRule::Keep),
                    ColumnPolicy::new(
                        "tags",
                        ColumnRule::ArrayMap {
                            element_rule: Box::new(ColumnRule::Fake {
                                kind: FakeKind::Email,
                                key_ref: "key-fake".to_owned(),
                                email_domain: None,
                                consistent_with: None,
                                link_group: None,
                            }),
                            preserve_null_elements: true,
                            on_element_error: ParseErrorFallback::Null,
                        },
                    ),
                ],
                row_rules: vec![],
                incremental: None,
                where_filter: None,
            }],
            subsetting: None,
            virtual_foreign_keys: vec![],
        };
        let plan = PolicyCompiler::compile(&policy, &meta, &cls).expect("compile");
        let mut kek_map = BTreeMap::new();
        kek_map.insert("kek-unit".to_owned(), vec![0x44_u8; 32]);
        let kek = Arc::new(FileKekProvider::from_map("kek-unit", kek_map).expect("kek"));
        let keys = EnvelopeKeyProvider::new(kek);
        keys.wrap_and_store("key-fake", "fake", &[0x55_u8; 32])
            .await
            .expect("wrap fake key");
        // Tiny budget (16 bytes) must reject flatten_list_array elem_to_row allocation (8 * 4 = 32
        // bytes) when helper columns exist and NOT be swallowed by `on_element_error: Null`.
        let tiny_budget = Arc::new(ByteBudget::new(16).expect("budget"));
        let transform = DeidTransform::from_plan(plan, &keys)
            .await
            .expect("transform")
            .with_byte_budget(tiny_budget);

        let list_arr = make_string_list(&[
            Some(vec![Some("a"), Some("b"), Some("c"), Some("d"), Some("e")]),
            Some(vec![Some("f"), Some("g"), Some("h")]),
        ]);
        let schema = Arc::new(Schema::new(vec![
            Field::new("patient_id", DataType::Int64, false),
            Field::new(
                "tags",
                DataType::List(Arc::new(Field::new("item", DataType::Utf8, true))),
                true,
            ),
        ]));
        let batch = RecordBatch::try_new(
            schema,
            vec![Arc::new(Int64Array::from(vec![1_i64, 2_i64])), list_arr],
        )
        .unwrap();

        let err = transform
            .apply(batch)
            .expect_err("tight ByteBudget must reject ArrayMap");
        assert!(
            matches!(err, unbak_core::Error::BudgetExceeded { .. }),
            "expected BudgetExceeded, got {err:?}"
        );
    }

    #[tokio::test]
    #[expect(clippy::too_many_lines)]
    async fn array_map_on_element_error_isolates_failing_element_without_batch_leak() {
        // Row 0 has one valid JSON object and one malformed JSON string.
        // Row 1 has a valid JSON object.
        // With `JsonMask { on_parse_error: FailRun }`:
        // - `Keep` must ONLY keep the single malformed element, while masking BOTH valid elements!
        // - `Null` must ONLY null the single malformed element.
        // - `Redact` must ONLY redact the single malformed element.
        let rows = vec![
            Some(vec![Some(r#"{"mrn":"MRN-1111"}"#), Some("not-valid-json")]),
            Some(vec![Some(r#"{"mrn":"MRN-2222"}"#)]),
        ];

        let make_rule = |fallback: ParseErrorFallback| ColumnRule::ArrayMap {
            element_rule: Box::new(ColumnRule::JsonMask {
                path_rules: vec![PathMaskRule {
                    path: "$.mrn".to_owned(),
                    rule: Box::new(ColumnRule::Redact {
                        mask_char: '*',
                        keep_last: 0,
                    }),
                }],
                on_parse_error: ParseErrorFallback::FailRun,
            }),
            preserve_null_elements: true,
            on_element_error: fallback,
        };

        // Test `Null` fallback (allowed in LowerEnv)
        let nulled = run_array_map_rule(make_rule(ParseErrorFallback::Null), &rows).await;
        let r0 = nulled[0].as_ref().unwrap();
        assert!(!r0[0].as_deref().unwrap().contains("MRN-1111"));
        assert!(r0[1].is_none(), "only failing element should become NULL");
        let r1 = nulled[1].as_ref().unwrap();
        assert!(!r1[0].as_deref().unwrap().contains("MRN-2222"));

        // Test `Redact` fallback (allowed in LowerEnv)
        let redacted = run_array_map_rule(make_rule(ParseErrorFallback::Redact), &rows).await;
        let r0 = redacted[0].as_ref().unwrap();
        assert!(!r0[0].as_deref().unwrap().contains("MRN-1111"));
        assert_eq!(r0[1].as_deref(), Some("***-*****-****"));
        let r1 = redacted[1].as_ref().unwrap();
        assert!(!r1[0].as_deref().unwrap().contains("MRN-2222"));

        // Test `Keep` fallback in Production (where Keep is permitted) — must NOT leak MRN-1111 or
        // MRN-2222!
        let table_id = TableId::new("public", "contacts");
        let meta = TableMeta {
            id: table_id.clone(),
            columns: vec![
                ColumnMeta {
                    name: "patient_id".to_owned(),
                    ordinal: 0,
                    native_type: NativeType::new("int8"),
                    logical_type: LogicalType::Int64,
                    nullable: false,
                    is_primary_key: true,
                },
                ColumnMeta {
                    name: "tags".to_owned(),
                    ordinal: 1,
                    native_type: NativeType::new("text[]"),
                    logical_type: LogicalType::list(LogicalType::Utf8).unwrap(),
                    nullable: true,
                    is_primary_key: false,
                },
            ],
            primary_key: vec!["patient_id".to_owned()],
            foreign_keys: vec![],
            estimated_rows: Some(10),
            estimated_bytes: None,
        };
        let mut cls = BTreeMap::new();
        cls.insert("patient_id".to_owned(), ClassificationLabel::Public);
        cls.insert("tags".to_owned(), ClassificationLabel::PhiDirect);
        let policy = PolicySpec {
            id: "pol-keep-err".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::ProdAnalytics,
            tables: vec![TablePolicy {
                table: table_id.clone(),
                mode: TableMode::default(),
                entity_binding: Some(EntityBinding {
                    table: table_id,
                    primary_entity: EntityType::Patient,
                    key_column: "patient_id".to_owned(),
                    link_entity: None,
                }),
                extra_entity_keys: BTreeMap::new(),
                columns: vec![
                    ColumnPolicy::new("patient_id", ColumnRule::Keep),
                    ColumnPolicy::new("tags", make_rule(ParseErrorFallback::Keep)),
                ],
                row_rules: vec![],
                incremental: None,
                where_filter: None,
            }],
            subsetting: None,
            virtual_foreign_keys: vec![],
        };
        let plan = PolicyCompiler::compile(&policy, &meta, &cls).expect("compile");
        let mut kek_map = BTreeMap::new();
        kek_map.insert("kek-unit".to_owned(), vec![0x44_u8; 32]);
        let kek = Arc::new(FileKekProvider::from_map("kek-unit", kek_map).expect("kek"));
        let keys = EnvelopeKeyProvider::new(kek);
        let transform = DeidTransform::from_plan(plan, &keys)
            .await
            .expect("transform");
        let schema = Arc::new(Schema::new(vec![
            Field::new("patient_id", DataType::Int64, false),
            Field::new(
                "tags",
                DataType::List(Arc::new(Field::new("item", DataType::Utf8, true))),
                true,
            ),
        ]));
        let batch = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(Int64Array::from(vec![1_i64, 2_i64])),
                make_string_list(&rows),
            ],
        )
        .unwrap();
        let out = transform.apply(batch).expect("apply with Keep fallback");
        let kept = extract_string_lists(out.column(1).as_ref());
        let k0 = kept[0].as_ref().unwrap();
        assert!(
            !k0[0].as_deref().unwrap().contains("MRN-1111"),
            "valid element in same row must still be masked"
        );
        assert_eq!(
            k0[1].as_deref(),
            Some("not-valid-json"),
            "only failing element should be kept"
        );
        let k1 = kept[1].as_ref().unwrap();
        assert!(
            !k1[0].as_deref().unwrap().contains("MRN-2222"),
            "valid element in other row must still be masked"
        );
    }

    fn make_json_array_map_rule(fallback: ParseErrorFallback) -> ColumnRule {
        ColumnRule::ArrayMap {
            element_rule: Box::new(ColumnRule::JsonMask {
                path_rules: vec![PathMaskRule {
                    path: "$.mrn".to_owned(),
                    rule: Box::new(ColumnRule::Redact {
                        mask_char: '*',
                        keep_last: 0,
                    }),
                }],
                on_parse_error: ParseErrorFallback::FailRun,
            }),
            preserve_null_elements: true,
            on_element_error: fallback,
        }
    }

    async fn run_array_map_rule_in_env(
        rule: ColumnRule,
        rows: &[Option<Vec<Option<&str>>>],
        environment: EnvironmentTag,
    ) -> unbak_core::Result<Vec<Option<Vec<Option<String>>>>> {
        let table_id = TableId::new("public", "contacts");
        let meta = TableMeta {
            id: table_id.clone(),
            columns: vec![
                ColumnMeta {
                    name: "patient_id".to_owned(),
                    ordinal: 0,
                    native_type: NativeType::new("int8"),
                    logical_type: LogicalType::Int64,
                    nullable: false,
                    is_primary_key: true,
                },
                ColumnMeta {
                    name: "tags".to_owned(),
                    ordinal: 1,
                    native_type: NativeType::new("text[]"),
                    logical_type: LogicalType::list(LogicalType::Utf8).unwrap(),
                    nullable: true,
                    is_primary_key: false,
                },
            ],
            primary_key: vec!["patient_id".to_owned()],
            foreign_keys: vec![],
            estimated_rows: Some(10),
            estimated_bytes: None,
        };
        let mut cls = BTreeMap::new();
        cls.insert("patient_id".to_owned(), ClassificationLabel::Public);
        cls.insert("tags".to_owned(), ClassificationLabel::PhiDirect);
        let policy = PolicySpec {
            id: "pol-bisect-test".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment,
            tables: vec![TablePolicy {
                table: table_id.clone(),
                mode: TableMode::default(),
                entity_binding: Some(EntityBinding {
                    table: table_id,
                    primary_entity: EntityType::Patient,
                    key_column: "patient_id".to_owned(),
                    link_entity: None,
                }),
                extra_entity_keys: BTreeMap::new(),
                columns: vec![
                    ColumnPolicy::new("patient_id", ColumnRule::Keep),
                    ColumnPolicy::new("tags", rule),
                ],
                row_rules: vec![],
                incremental: None,
                where_filter: None,
            }],
            subsetting: None,
            virtual_foreign_keys: vec![],
        };
        let plan = PolicyCompiler::compile(&policy, &meta, &cls).expect("compile");
        let mut kek_map = BTreeMap::new();
        kek_map.insert("kek-unit".to_owned(), vec![0x44_u8; 32]);
        let kek = Arc::new(FileKekProvider::from_map("kek-unit", kek_map).expect("kek"));
        let keys = EnvelopeKeyProvider::new(kek);
        let transform = DeidTransform::from_plan(plan, &keys)
            .await
            .expect("transform");
        let ids: Vec<i64> = (1..=rows.len())
            .map(|i| i64::try_from(i).unwrap())
            .collect();
        let schema = Arc::new(Schema::new(vec![
            Field::new("patient_id", DataType::Int64, false),
            Field::new(
                "tags",
                DataType::List(Arc::new(Field::new("item", DataType::Utf8, true))),
                true,
            ),
        ]));
        let batch = RecordBatch::try_new(
            schema,
            vec![Arc::new(Int64Array::from(ids)), make_string_list(rows)],
        )
        .unwrap();
        let out = transform.apply(batch)?;
        Ok(extract_string_lists(out.column(1).as_ref()))
    }

    #[tokio::test]
    async fn array_map_bisect_handles_single_element_and_single_error() {
        // total_elems == 1: skips re-execution and returns fallback directly.
        let single_row = vec![Some(vec![Some("bad-json")])];
        let nulled = run_array_map_rule(
            make_json_array_map_rule(ParseErrorFallback::Null),
            &single_row,
        )
        .await;
        assert_eq!(nulled, vec![Some(vec![None])]);

        let redacted = run_array_map_rule(
            make_json_array_map_rule(ParseErrorFallback::Redact),
            &single_row,
        )
        .await;
        assert_eq!(redacted, vec![Some(vec![Some("***-****".to_owned())])]);

        let kept = run_array_map_rule_in_env(
            make_json_array_map_rule(ParseErrorFallback::Keep),
            &single_row,
            EnvironmentTag::ProdAnalytics,
        )
        .await
        .unwrap();
        assert_eq!(kept, vec![Some(vec![Some("bad-json".to_owned())])]);

        // Single failing element inside a larger multi-row batch.
        let rows = vec![
            Some(vec![
                Some(r#"{"mrn":"MRN-0001"}"#),
                Some(r#"{"mrn":"MRN-0002"}"#),
                Some(r#"{"mrn":"MRN-0003"}"#),
            ]),
            Some(vec![
                Some(r#"{"mrn":"MRN-0004"}"#),
                Some("corrupt-entry"),
                Some(r#"{"mrn":"MRN-0006"}"#),
            ]),
            Some(vec![
                Some(r#"{"mrn":"MRN-0007"}"#),
                None,
                Some(r#"{"mrn":"MRN-0009"}"#),
            ]),
        ];
        let out =
            run_array_map_rule(make_json_array_map_rule(ParseErrorFallback::Null), &rows).await;
        assert_eq!(out[1].as_ref().unwrap()[1], None);
        assert_eq!(out[2].as_ref().unwrap()[1], None);
        for (r_idx, row) in out.iter().enumerate() {
            for (c_idx, elem) in row.as_ref().unwrap().iter().enumerate() {
                if (r_idx, c_idx) == (1, 1) || (r_idx, c_idx) == (2, 1) {
                    assert!(elem.is_none());
                } else {
                    let s = elem.as_deref().unwrap();
                    assert!(!s.contains("MRN-"), "row {r_idx} col {c_idx} leaked: {s}");
                    assert!(
                        s.contains("***-****"),
                        "row {r_idx} col {c_idx} not masked: {s}"
                    );
                }
            }
        }
    }

    #[tokio::test]
    async fn array_map_bisect_handles_scattered_and_adjacent_errors() {
        let rows = vec![
            // Adjacent errors at the start
            Some(vec![
                Some("bad-0"),
                Some("bad-1"),
                Some(r#"{"mrn":"MRN-0002"}"#),
                None,
            ]),
            // Empty and null rows interleaved
            Some(vec![]),
            None,
            // Scattered + triple adjacent errors in the middle
            Some(vec![
                Some(r#"{"mrn":"MRN-0004"}"#),
                Some("bad-5"),
                Some("bad-6"),
                Some("bad-7"),
                Some(r#"{"mrn":"MRN-0008"}"#),
            ]),
            // Adjacent errors at the end
            Some(vec![
                Some(r#"{"mrn":"MRN-0009"}"#),
                Some("bad-10"),
                Some("bad-11"),
            ]),
        ];

        let nulled =
            run_array_map_rule(make_json_array_map_rule(ParseErrorFallback::Null), &rows).await;
        assert_eq!(nulled[1], Some(vec![]));
        assert_eq!(nulled[2], None);
        let n0 = nulled[0].as_ref().unwrap();
        assert_eq!(n0[0], None);
        assert_eq!(n0[1], None);
        assert!(!n0[2].as_deref().unwrap().contains("MRN-0002"));
        assert_eq!(n0[3], None);
        let n3 = nulled[3].as_ref().unwrap();
        assert!(!n3[0].as_deref().unwrap().contains("MRN-0004"));
        assert_eq!(&n3[1..4], &[None, None, None]);
        assert!(!n3[4].as_deref().unwrap().contains("MRN-0008"));
        let n4 = nulled[4].as_ref().unwrap();
        assert!(!n4[0].as_deref().unwrap().contains("MRN-0009"));
        assert_eq!(&n4[1..3], &[None, None]);

        let kept = run_array_map_rule_in_env(
            make_json_array_map_rule(ParseErrorFallback::Keep),
            &rows,
            EnvironmentTag::ProdAnalytics,
        )
        .await
        .unwrap();
        assert_eq!(kept[0].as_ref().unwrap()[0].as_deref(), Some("bad-0"));
        assert_eq!(kept[0].as_ref().unwrap()[1].as_deref(), Some("bad-1"));
        assert!(
            !kept[0].as_ref().unwrap()[2]
                .as_deref()
                .unwrap()
                .contains("MRN-0002")
        );
        assert_eq!(kept[3].as_ref().unwrap()[1].as_deref(), Some("bad-5"));
        assert_eq!(kept[3].as_ref().unwrap()[2].as_deref(), Some("bad-6"));
        assert_eq!(kept[3].as_ref().unwrap()[3].as_deref(), Some("bad-7"));
        assert_eq!(kept[4].as_ref().unwrap()[1].as_deref(), Some("bad-10"));
        assert_eq!(kept[4].as_ref().unwrap()[2].as_deref(), Some("bad-11"));
    }

    #[tokio::test]
    async fn array_map_bisect_handles_all_failing_elements_and_fail_run() {
        let rows = vec![
            Some(vec![Some("bad-a"), Some("bad-b"), Some("bad-c")]),
            Some(vec![Some("bad-d"), None, Some("bad-e")]),
            Some(vec![Some("bad-f")]),
        ];

        let nulled =
            run_array_map_rule(make_json_array_map_rule(ParseErrorFallback::Null), &rows).await;
        assert_eq!(
            nulled,
            vec![
                Some(vec![None, None, None]),
                Some(vec![None, None, None]),
                Some(vec![None]),
            ]
        );

        let redacted =
            run_array_map_rule(make_json_array_map_rule(ParseErrorFallback::Redact), &rows).await;
        assert_eq!(
            redacted,
            vec![
                Some(vec![
                    Some("***-*".to_owned()),
                    Some("***-*".to_owned()),
                    Some("***-*".to_owned()),
                ]),
                Some(vec![
                    Some("***-*".to_owned()),
                    None,
                    Some("***-*".to_owned()),
                ]),
                Some(vec![Some("***-*".to_owned())]),
            ]
        );

        let err = run_array_map_rule_in_env(
            make_json_array_map_rule(ParseErrorFallback::FailRun),
            &rows,
            EnvironmentTag::LowerEnv,
        )
        .await
        .expect_err("FailRun must propagate recoverable element error");
        assert!(
            err.to_string().contains("parse"),
            "expected parse error, got {err:?}"
        );
    }

    #[tokio::test]
    async fn array_map_zero_copy_fast_path_succeeds_under_tight_byte_budget_without_helpers() {
        use unbak_core::ByteBudget;

        let list_arr = make_string_list(&[
            Some(vec![Some("alpha"), None, Some("beta")]),
            Some(vec![]),
            None,
            Some(vec![Some("gamma"), Some("delta")]),
        ]);
        let tiny_budget = Arc::new(ByteBudget::new(1).expect("budget"));

        // Direct flatten_list_array zero-copy check: reuses offsets buffer and skips elem_to_row.
        let flattened = super::flatten_list_array(
            list_arr.as_ref(),
            None,
            false,
            "tags",
            Some(tiny_budget.as_ref()),
        )
        .expect("unsliced list without helpers should not charge ByteBudget");
        assert!(flattened.elem_to_row.is_none());
        assert_eq!(
            flattened.normalized_offsets.as_ptr(),
            list_arr.offsets().as_ptr(),
            "zero-based offsets should be cloned without copying"
        );

        // End-to-end transform without entity_binding succeeds under the 1-byte budget.
        let table_id = TableId::new("public", "no_helper_tags");
        let meta = TableMeta {
            id: table_id.clone(),
            columns: vec![ColumnMeta {
                name: "tags".to_owned(),
                ordinal: 0,
                native_type: NativeType::new("text[]"),
                logical_type: LogicalType::list(LogicalType::Utf8).unwrap(),
                nullable: true,
                is_primary_key: false,
            }],
            primary_key: vec![],
            foreign_keys: vec![],
            estimated_rows: Some(4),
            estimated_bytes: None,
        };
        let mut cls = BTreeMap::new();
        cls.insert("tags".to_owned(), ClassificationLabel::PhiDirect);
        let policy = PolicySpec {
            id: "pol-zero-copy".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![TablePolicy {
                table: table_id,
                mode: TableMode::default(),
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                columns: vec![ColumnPolicy::new(
                    "tags",
                    ColumnRule::ArrayMap {
                        element_rule: Box::new(ColumnRule::Redact {
                            mask_char: '*',
                            keep_last: 0,
                        }),
                        preserve_null_elements: true,
                        on_element_error: ParseErrorFallback::Null,
                    },
                )],
                row_rules: vec![],
                incremental: None,
                where_filter: None,
            }],
            subsetting: None,
            virtual_foreign_keys: vec![],
        };
        let plan = PolicyCompiler::compile(&policy, &meta, &cls).expect("compile");
        let mut kek_map = BTreeMap::new();
        kek_map.insert("kek-unit".to_owned(), vec![0x44_u8; 32]);
        let kek = Arc::new(FileKekProvider::from_map("kek-unit", kek_map).expect("kek"));
        let keys = EnvelopeKeyProvider::new(kek);
        let transform = DeidTransform::from_plan(plan, &keys)
            .await
            .expect("transform")
            .with_byte_budget(tiny_budget);

        let schema = Arc::new(Schema::new(vec![Field::new(
            "tags",
            DataType::List(Arc::new(Field::new("item", DataType::Utf8, true))),
            true,
        )]));
        let batch = RecordBatch::try_new(schema, vec![list_arr]).unwrap();
        let out = transform
            .apply(batch)
            .expect("zero-copy ArrayMap should succeed under 1-byte budget");
        let got = extract_string_lists(out.column(0).as_ref());
        assert_eq!(
            got,
            vec![
                Some(vec![
                    Some("*****".to_owned()),
                    None,
                    Some("****".to_owned())
                ]),
                Some(vec![]),
                None,
                Some(vec![Some("*****".to_owned()), Some("*****".to_owned())]),
            ]
        );
    }

    #[tokio::test]
    async fn array_map_sliced_list_normalizes_offsets_and_charges_byte_budget() {
        use unbak_core::ByteBudget;

        let full_list = make_string_list(&[
            Some(vec![Some("skip0"), Some("skip1")]),
            Some(vec![Some("keepA"), None]),
            Some(vec![Some("keepB"), Some("keepC")]),
        ]);
        // Slice skipping row 0 so first_offset == 2 (> 0).
        let sliced_arr = full_list.slice(1, 2);
        let sliced_list = sliced_arr
            .as_any()
            .downcast_ref::<ListArray>()
            .expect("sliced ListArray");
        assert_eq!(sliced_list.offsets()[0], 2);

        // norm_offsets requires (2 + 1) * 4 = 12 bytes; budget of 8 must reject.
        let too_small = ByteBudget::new(8).expect("budget");
        let err = super::flatten_list_array(sliced_list, None, false, "tags", Some(&too_small))
            .err()
            .expect("sliced ListArray must charge norm_offsets against ByteBudget");
        assert!(matches!(
            err,
            crate::DeidError::Core(unbak_core::Error::BudgetExceeded { requested: 12, .. })
        ));

        // Exact 12-byte budget succeeds when need_elem_to_row is false and normalizes offsets.
        let exact_budget = ByteBudget::new(12).expect("budget");
        let flattened =
            super::flatten_list_array(sliced_list, None, false, "tags", Some(&exact_budget))
                .expect("exact budget should succeed for sliced norm_offsets only");
        assert!(flattened.elem_to_row.is_none());
        assert_eq!(flattened.normalized_offsets.as_ref(), &[0_i32, 2, 4]);
        assert_eq!(flattened.flat_values.len(), 4);

        // End-to-end transform on sliced RecordBatch produces exact output.
        let table_id = TableId::new("public", "sliced_tags");
        let meta = TableMeta {
            id: table_id.clone(),
            columns: vec![ColumnMeta {
                name: "tags".to_owned(),
                ordinal: 0,
                native_type: NativeType::new("text[]"),
                logical_type: LogicalType::list(LogicalType::Utf8).unwrap(),
                nullable: true,
                is_primary_key: false,
            }],
            primary_key: vec![],
            foreign_keys: vec![],
            estimated_rows: Some(2),
            estimated_bytes: None,
        };
        let mut cls = BTreeMap::new();
        cls.insert("tags".to_owned(), ClassificationLabel::PhiDirect);
        let policy = PolicySpec {
            id: "pol-sliced".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![TablePolicy {
                table: table_id,
                mode: TableMode::default(),
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                columns: vec![ColumnPolicy::new(
                    "tags",
                    ColumnRule::ArrayMap {
                        element_rule: Box::new(ColumnRule::Redact {
                            mask_char: '#',
                            keep_last: 1,
                        }),
                        preserve_null_elements: true,
                        on_element_error: ParseErrorFallback::Null,
                    },
                )],
                row_rules: vec![],
                incremental: None,
                where_filter: None,
            }],
            subsetting: None,
            virtual_foreign_keys: vec![],
        };
        let plan = PolicyCompiler::compile(&policy, &meta, &cls).expect("compile");
        let mut kek_map = BTreeMap::new();
        kek_map.insert("kek-unit".to_owned(), vec![0x44_u8; 32]);
        let kek = Arc::new(FileKekProvider::from_map("kek-unit", kek_map).expect("kek"));
        let keys = EnvelopeKeyProvider::new(kek);
        let transform = DeidTransform::from_plan(plan, &keys)
            .await
            .expect("transform");

        let schema = Arc::new(Schema::new(vec![Field::new(
            "tags",
            DataType::List(Arc::new(Field::new("item", DataType::Utf8, true))),
            true,
        )]));
        let batch = RecordBatch::try_new(schema, vec![full_list])
            .unwrap()
            .slice(1, 2);
        let out = transform.apply(batch).expect("sliced batch apply");
        let got = extract_string_lists(out.column(0).as_ref());
        assert_eq!(
            got,
            vec![
                Some(vec![Some("####A".to_owned()), None]),
                Some(vec![Some("####B".to_owned()), Some("####C".to_owned())]),
            ]
        );
    }

    #[tokio::test]
    #[expect(clippy::too_many_lines)]
    async fn array_map_conditional_override_with_helper_keys_uses_row_indices() {
        let table_id = TableId::new("public", "cond_contacts");
        let meta = TableMeta {
            id: table_id.clone(),
            columns: vec![
                ColumnMeta {
                    name: "patient_id".to_owned(),
                    ordinal: 0,
                    native_type: NativeType::new("int8"),
                    logical_type: LogicalType::Int64,
                    nullable: false,
                    is_primary_key: true,
                },
                ColumnMeta {
                    name: "tier".to_owned(),
                    ordinal: 1,
                    native_type: NativeType::new("text"),
                    logical_type: LogicalType::Utf8,
                    nullable: false,
                    is_primary_key: false,
                },
                ColumnMeta {
                    name: "tags".to_owned(),
                    ordinal: 2,
                    native_type: NativeType::new("text[]"),
                    logical_type: LogicalType::list(LogicalType::Utf8).unwrap(),
                    nullable: true,
                    is_primary_key: false,
                },
            ],
            primary_key: vec!["patient_id".to_owned()],
            foreign_keys: vec![],
            estimated_rows: Some(4),
            estimated_bytes: None,
        };
        let mut cls = BTreeMap::new();
        cls.insert("patient_id".to_owned(), ClassificationLabel::Public);
        cls.insert("tier".to_owned(), ClassificationLabel::Public);
        cls.insert("tags".to_owned(), ClassificationLabel::PhiDirect);

        let policy = PolicySpec {
            id: "pol-cond-array-map".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![TablePolicy {
                table: table_id.clone(),
                mode: TableMode::default(),
                entity_binding: Some(EntityBinding {
                    table: table_id,
                    primary_entity: EntityType::Patient,
                    key_column: "patient_id".to_owned(),
                    link_entity: None,
                }),
                extra_entity_keys: BTreeMap::new(),
                columns: vec![
                    ColumnPolicy::new("patient_id", ColumnRule::Keep),
                    ColumnPolicy::new("tier", ColumnRule::Keep),
                    ColumnPolicy::new(
                        "tags",
                        ColumnRule::ArrayMap {
                            element_rule: Box::new(ColumnRule::Redact {
                                mask_char: '*',
                                keep_last: 0,
                            }),
                            preserve_null_elements: true,
                            on_element_error: ParseErrorFallback::Null,
                        },
                    ),
                ],
                row_rules: vec![RowRule::ConditionalColumn {
                    when: RowPredicate::parse("tier = 'vip'").expect("vip"),
                    column: "tags".to_owned(),
                    rule: ColumnRule::ArrayMap {
                        element_rule: Box::new(ColumnRule::Fake {
                            kind: FakeKind::Email,
                            key_ref: "key-fake".to_owned(),
                            email_domain: None,
                            consistent_with: None,
                            link_group: None,
                        }),
                        preserve_null_elements: true,
                        on_element_error: ParseErrorFallback::Null,
                    },
                }],
                incremental: None,
                where_filter: None,
            }],
            subsetting: None,
            virtual_foreign_keys: vec![],
        };
        let plan = PolicyCompiler::compile(&policy, &meta, &cls).expect("compile");
        let mut kek_map = BTreeMap::new();
        kek_map.insert("kek-unit".to_owned(), vec![0x44_u8; 32]);
        let kek = Arc::new(FileKekProvider::from_map("kek-unit", kek_map).expect("kek"));
        let keys = EnvelopeKeyProvider::new(kek);
        keys.wrap_and_store("key-fake", "fake", &[0x55_u8; 32])
            .await
            .expect("wrap fake key");
        let transform = DeidTransform::from_plan(plan, &keys)
            .await
            .expect("transform");

        let schema = Arc::new(Schema::new(vec![
            Field::new("patient_id", DataType::Int64, false),
            Field::new("tier", DataType::Utf8, false),
            Field::new(
                "tags",
                DataType::List(Arc::new(Field::new("item", DataType::Utf8, true))),
                true,
            ),
        ]));
        let batch = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(Int64Array::from(vec![10_i64, 42_i64, 99_i64, 42_i64])),
                Arc::new(StringArray::from(vec!["std", "vip", "std", "vip"])),
                make_string_list(&[
                    Some(vec![Some("a@b.com")]),
                    Some(vec![Some("x@y.com"), None]),
                    Some(vec![Some("c@d.com")]),
                    Some(vec![Some("x@y.com")]),
                ]),
            ],
        )
        .unwrap();
        let out = transform.apply(batch).expect("conditional ArrayMap apply");
        let got = extract_string_lists(out.column(2).as_ref());
        // Non-vip rows use base Redact rule.
        assert_eq!(got[0], Some(vec![Some("*@*.***".to_owned())]));
        assert_eq!(got[2], Some(vec![Some("*@*.***".to_owned())]));
        // Vip rows 1 and 3 share patient_id=42 -> identical deterministic fake email.
        let r1 = got[1].as_ref().unwrap();
        let r3 = got[3].as_ref().unwrap();
        assert!(r1[0].as_deref().unwrap().contains('@'));
        assert!(r1[1].is_none());
        assert_eq!(r1[0], r3[0]);
    }

    #[tokio::test]
    async fn array_map_bisect_error_recovery_with_empty_helpers() {
        let schema = Arc::new(Schema::new(vec![Field::new(
            "tags",
            DataType::List(Arc::new(Field::new("item", DataType::Utf8, true))),
            true,
        )]));
        let rows = vec![
            Some(vec![Some(r#"{"mrn":"MRN-1001"}"#), Some("bad-json-a")]),
            Some(vec![Some("bad-json-b"), Some(r#"{"mrn":"MRN-1002"}"#)]),
        ];
        let batch = RecordBatch::try_new(Arc::clone(&schema), vec![make_string_list(&rows)])
            .expect("batch");

        // Direct broadcast_helper_batch fast-path check: shares cached empty SchemaRef and preserves
        // row_count so bisect_array_map_error_recovery can slice safely.
        let h1 = super::broadcast_helper_batch(&batch, &[], None, 4, None).expect("empty helpers");
        let h2 = super::broadcast_helper_batch(&batch, &[], None, 4, None).expect("empty helpers");
        assert_eq!(h1.batch.num_rows(), 4);
        assert_eq!(h1.batch.num_columns(), 0);
        assert!(Arc::ptr_eq(&h1.batch.schema(), &h2.batch.schema()));
        assert_eq!(h1.batch.slice(1, 2).num_rows(), 2);

        // End-to-end bisection with entity_binding = None (empty helper columns).
        let table_id = TableId::new("public", "empty_helper_bisect");
        let meta = TableMeta {
            id: table_id.clone(),
            columns: vec![ColumnMeta {
                name: "tags".to_owned(),
                ordinal: 0,
                native_type: NativeType::new("text[]"),
                logical_type: LogicalType::list(LogicalType::Utf8).unwrap(),
                nullable: true,
                is_primary_key: false,
            }],
            primary_key: vec![],
            foreign_keys: vec![],
            estimated_rows: Some(2),
            estimated_bytes: None,
        };
        let mut cls = BTreeMap::new();
        cls.insert("tags".to_owned(), ClassificationLabel::PhiDirect);
        let policy = PolicySpec {
            id: "pol-empty-helper-bisect".to_owned(),
            version: 1,
            state: PolicyState::Approved,
            environment: EnvironmentTag::LowerEnv,
            tables: vec![TablePolicy {
                table: table_id,
                mode: TableMode::default(),
                entity_binding: None,
                extra_entity_keys: BTreeMap::new(),
                columns: vec![ColumnPolicy::new(
                    "tags",
                    make_json_array_map_rule(ParseErrorFallback::Null),
                )],
                row_rules: vec![],
                incremental: None,
                where_filter: None,
            }],
            subsetting: None,
            virtual_foreign_keys: vec![],
        };
        let plan = PolicyCompiler::compile(&policy, &meta, &cls).expect("compile");
        let mut kek_map = BTreeMap::new();
        kek_map.insert("kek-unit".to_owned(), vec![0x44_u8; 32]);
        let kek = Arc::new(FileKekProvider::from_map("kek-unit", kek_map).expect("kek"));
        let keys = EnvelopeKeyProvider::new(kek);
        let transform = DeidTransform::from_plan(plan, &keys)
            .await
            .expect("transform");

        let out = transform.apply(batch).expect("empty-helper bisect apply");
        let got = extract_string_lists(out.column(0).as_ref());
        let r0 = got[0].as_ref().unwrap();
        let r1 = got[1].as_ref().unwrap();
        assert!(!r0[0].as_deref().unwrap().contains("MRN-1001"));
        assert_eq!(r0[1], None);
        assert_eq!(r1[0], None);
        assert!(!r1[1].as_deref().unwrap().contains("MRN-1002"));
    }
}
