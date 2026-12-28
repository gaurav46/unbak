//! Crate-private little-endian integer readers over byte slices.

/// Read a little-endian `u16` starting at `offset` within `bytes`.
#[inline]
pub(crate) fn read_u16_le(bytes: &[u8], offset: usize) -> Option<u16> {
    bytes
        .get(offset..)?
        .first_chunk::<2>()
        .copied()
        .map(u16::from_le_bytes)
}

/// Read a little-endian `i16` starting at `offset` within `bytes`.
#[inline]
pub(crate) fn read_i16_le(bytes: &[u8], offset: usize) -> Option<i16> {
    bytes
        .get(offset..)?
        .first_chunk::<2>()
        .copied()
        .map(i16::from_le_bytes)
}

/// Read a little-endian `u32` starting at `offset` within `bytes`.
#[inline]
pub(crate) fn read_u32_le(bytes: &[u8], offset: usize) -> Option<u32> {
    bytes
        .get(offset..)?
        .first_chunk::<4>()
        .copied()
        .map(u32::from_le_bytes)
}

/// Read a little-endian `i32` starting at `offset` within `bytes`.
#[inline]
pub(crate) fn read_i32_le(bytes: &[u8], offset: usize) -> Option<i32> {
    bytes
        .get(offset..)?
        .first_chunk::<4>()
        .copied()
        .map(i32::from_le_bytes)
}

/// Read a little-endian `u64` starting at `offset` within `bytes`.
#[inline]
pub(crate) fn read_u64_le(bytes: &[u8], offset: usize) -> Option<u64> {
    bytes
        .get(offset..)?
        .first_chunk::<8>()
        .copied()
        .map(u64::from_le_bytes)
}

/// Read a little-endian `i64` starting at `offset` within `bytes`.
#[inline]
pub(crate) fn read_i64_le(bytes: &[u8], offset: usize) -> Option<i64> {
    bytes
        .get(offset..)?
        .first_chunk::<8>()
        .copied()
        .map(i64::from_le_bytes)
}
