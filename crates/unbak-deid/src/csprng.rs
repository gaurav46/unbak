//! Crate-internal lazily seeded counter-mode `HMAC-SHA256` CSPRNG stream.
//!
//! Shared by unkeyed (`consistent == false`) de-identification transforms (`character_scramble`,
//! `noise`, `categorical`, and `custom_categorical`) so OS entropy seeding (`getrandom::fill`),
//! `u64::MAX` counter wraparound reseeding, unaligned `u64` reads, and automatic drop zeroization
//! live in one neutral owner.

use std::fmt;

use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

use crate::error::{DeidError, Result};

/// Lazily seeded, automatically zeroized counter-mode `HMAC-SHA256` CSPRNG stream for unkeyed
/// de-identification transforms.
pub(crate) struct CsprngStream {
    mac: Option<Hmac<Sha256>>,
    counter: u64,
    rng_buf: [u8; 32],
    rng_pos: usize,
    #[cfg(test)]
    seed_count: usize,
}

impl Default for CsprngStream {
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

impl fmt::Debug for CsprngStream {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("CsprngStream(<redacted>)")
    }
}

impl Zeroize for CsprngStream {
    fn zeroize(&mut self) {
        self.mac = None;
        self.counter.zeroize();
        self.rng_buf.zeroize();
        self.rng_pos = self.rng_buf.len();
    }
}

impl Drop for CsprngStream {
    fn drop(&mut self) {
        self.zeroize();
    }
}

impl ZeroizeOnDrop for CsprngStream {}

impl CsprngStream {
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

    pub(crate) fn next_byte(&mut self, column: &str, operation: &'static str) -> Result<u8> {
        if self.rng_pos >= self.rng_buf.len() {
            self.refill(column, operation)?;
        }
        let b = self.rng_buf[self.rng_pos];
        self.rng_pos += 1;
        Ok(b)
    }

    pub(crate) fn next_u64(&mut self, column: &str, operation: &'static str) -> Result<u64> {
        let mut bytes = Zeroizing::new([0_u8; 8]);
        let remaining = self.rng_buf.len().saturating_sub(self.rng_pos);
        if remaining >= 8 {
            if let Some(chunk) = self.rng_buf.get(self.rng_pos..self.rng_pos + 8) {
                bytes.copy_from_slice(chunk);
            }
            self.rng_pos += 8;
        } else {
            if remaining > 0
                && let Some(tail) = self.rng_buf.get(self.rng_pos..)
            {
                bytes[..remaining].copy_from_slice(tail);
            }
            self.refill(column, operation)?;
            let needed = 8 - remaining;
            if let Some(head) = self.rng_buf.get(..needed) {
                bytes[remaining..].copy_from_slice(head);
            }
            self.rng_pos = needed;
        }
        Ok(u64::from_be_bytes(*bytes))
    }

    #[cfg(test)]
    pub(crate) const fn is_seeded(&self) -> bool {
        self.mac.is_some()
    }

    #[cfg(test)]
    pub(crate) const fn counter(&self) -> u64 {
        self.counter
    }

    #[cfg(test)]
    pub(crate) const fn seed_count(&self) -> usize {
        self.seed_count
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn csprng_stream_is_lazily_seeded_and_debug_is_redacted() {
        let mut stream = CsprngStream::default();
        assert!(!stream.is_seeded());
        assert_eq!(stream.counter(), 0);
        assert_eq!(stream.seed_count(), 0);
        assert_eq!(stream.rng_pos, 32);
        assert_eq!(format!("{stream:?}"), "CsprngStream(<redacted>)");

        let _ = stream
            .next_byte("col", "character_scramble")
            .expect("first byte draw");
        assert!(stream.is_seeded());
        assert_eq!(stream.counter(), 1);
        assert_eq!(stream.seed_count(), 1);
        assert_eq!(stream.rng_pos, 1);
        assert_eq!(format!("{stream:?}"), "CsprngStream(<redacted>)");
    }

    #[test]
    fn csprng_stream_next_u64_refills_every_four_draws_and_handles_unaligned_reads() {
        let mut stream = CsprngStream::default();
        assert!(!stream.is_seeded());
        assert_eq!(stream.counter(), 0);
        assert_eq!(stream.seed_count(), 0);

        let mut seen = Vec::with_capacity(5);
        for i in 0..4 {
            let v = stream.next_u64("col", "noise").expect("aligned draw");
            seen.push(v);
            assert!(stream.is_seeded());
            assert_eq!(stream.counter(), 1);
            assert_eq!(stream.seed_count(), 1);
            assert_eq!(stream.rng_pos, (i + 1) * 8);
        }

        // Fifth draw must refill a second 32-byte block without reseeding.
        let fifth = stream.next_u64("col", "noise").expect("second block draw");
        seen.push(fifth);
        assert_eq!(stream.counter(), 2);
        assert_eq!(stream.seed_count(), 1);
        assert_eq!(stream.rng_pos, 8);
        assert!(seen.array_windows().any(|[a, b]| a != b));

        // Advance to an unaligned position near the end of the buffer (3 bytes remaining)
        // and verify next_u64 spans across the refill boundary cleanly.
        stream.rng_pos = 29;
        let _ = stream
            .next_u64("col", "noise")
            .expect("unaligned boundary draw");
        assert_eq!(stream.counter(), 3);
        assert_eq!(stream.seed_count(), 1);
        assert_eq!(stream.rng_pos, 5);
    }

    #[test]
    fn csprng_stream_reseeds_and_resets_counter_at_u64_max() {
        let mut stream = CsprngStream::default();
        let _ = stream
            .next_byte("col", "character_scramble")
            .expect("initial seed");
        assert!(stream.is_seeded());
        assert_eq!(stream.counter(), 1);
        assert_eq!(stream.seed_count(), 1);

        // Force counter to u64::MAX and exhaust current buffer; next byte must reseed and reset counter.
        stream.counter = u64::MAX;
        stream.rng_pos = stream.rng_buf.len();
        let _ = stream
            .next_byte("col", "character_scramble")
            .expect("reseed at u64::MAX");
        assert!(stream.is_seeded());
        assert_eq!(stream.counter(), 1);
        assert_eq!(stream.seed_count(), 2);
        assert_eq!(stream.rng_pos, 1);

        // Also verify u64::MAX wraparound via next_u64.
        stream.counter = u64::MAX;
        stream.rng_pos = stream.rng_buf.len();
        let _ = stream
            .next_u64("tier", "categorical")
            .expect("next_u64 reseed at u64::MAX");
        assert!(stream.is_seeded());
        assert_eq!(stream.counter(), 1);
        assert_eq!(stream.seed_count(), 3);
        assert_eq!(stream.rng_pos, 8);
    }

    #[test]
    fn csprng_stream_zeroize_resets_state_and_lazily_reseeds() {
        let mut stream = CsprngStream::default();
        let _ = stream
            .next_u64("tier", "categorical")
            .expect("initial draw");
        assert!(stream.is_seeded());
        assert_eq!(stream.counter(), 1);
        assert_eq!(stream.seed_count(), 1);

        stream.zeroize();
        assert!(!stream.is_seeded());
        assert_eq!(stream.counter(), 0);
        assert_eq!(stream.rng_buf, [0_u8; 32]);
        assert_eq!(stream.rng_pos, 32);

        let _ = stream
            .next_u64("tier", "categorical")
            .expect("reseed after zeroize");
        assert!(stream.is_seeded());
        assert_eq!(stream.counter(), 1);
        assert_eq!(stream.seed_count(), 2);
        assert_eq!(stream.rng_pos, 8);
    }
}
