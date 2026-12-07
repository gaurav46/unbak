//! Redacting wrapper types for sensitive values and key material.

use std::fmt;

use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

/// Wrapper around sensitive data (row values, samples, keys, tokens, credentials) that
/// unconditionally prints `<redacted>` for both [`fmt::Debug`] and [`fmt::Display`].
///
/// `Sensitive<T>` intentionally omits `Clone`, `PartialEq`, and `Eq` to prevent accidental
/// copying or non-constant-time comparison of secret material. Access to the inner value is
/// always explicit via [`Self::expose_secret`], [`Self::expose_secret_mut`], or
/// [`Self::into_inner`], making sensitive-data flows easy to audit in review and static analysis.
///
/// # Examples
/// ```
/// use unbak_core::Sensitive;
///
/// let token = Sensitive::new("synthetic-token-001".to_owned());
/// assert_eq!(format!("{token}"), "<redacted>");
/// assert_eq!(format!("{token:?}"), "<redacted>");
/// assert_eq!(token.expose_secret(), "synthetic-token-001");
/// ```
pub struct Sensitive<T>(T);

impl<T> Sensitive<T> {
    /// Wrap a sensitive value so it cannot be accidentally formatted into logs or errors.
    pub fn new(value: T) -> Self {
        Self(value)
    }

    /// Explicitly borrow the wrapped value.
    pub fn expose_secret(&self) -> &T {
        &self.0
    }

    /// Explicitly borrow the wrapped value mutably.
    pub fn expose_secret_mut(&mut self) -> &mut T {
        &mut self.0
    }

    /// Consume the wrapper and return the underlying value.
    pub fn into_inner(self) -> T {
        self.0
    }
}

impl<T> From<T> for Sensitive<T> {
    fn from(value: T) -> Self {
        Self::new(value)
    }
}

impl<T> fmt::Debug for Sensitive<T> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("<redacted>")
    }
}

impl<T> fmt::Display for Sensitive<T> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("<redacted>")
    }
}

impl<T: Zeroize> Zeroize for Sensitive<T> {
    fn zeroize(&mut self) {
        self.0.zeroize();
    }
}

impl<T: ZeroizeOnDrop> ZeroizeOnDrop for Sensitive<T> {}

/// Redacted, non-reallocating, automatically zeroized byte buffer for key material returned by
/// [`crate::KeyProvider`].
///
/// Stores `Zeroizing<Box<[u8]>>` so the underlying allocation can never grow/reallocate and leave
/// unzeroized copies behind on the heap. Intentionally omits `Clone`, `PartialEq`, `Eq`,
/// `expose_secret_mut`, and `into_inner`.
pub struct SecretBytes(Zeroizing<Box<[u8]>>);

impl SecretBytes {
    /// Construct a [`SecretBytes`] buffer from raw key bytes.
    ///
    /// If the input `Vec<u8>` has spare capacity, its bytes are copied into an exact-size
    /// `Box<[u8]>` and the original `Vec<u8>` is zeroized before drop.
    pub fn new(bytes: impl Into<Vec<u8>>) -> Self {
        let mut vec = bytes.into();
        let boxed: Box<[u8]> = if vec.len() == vec.capacity() {
            vec.into_boxed_slice()
        } else {
            let copy: Box<[u8]> = vec.as_slice().into();
            vec.zeroize();
            copy
        };
        Self(Zeroizing::new(boxed))
    }

    /// Explicitly borrow the key bytes as a read-only slice.
    pub fn expose_secret(&self) -> &[u8] {
        &self.0
    }

    /// Number of key bytes held in this buffer.
    pub fn len(&self) -> usize {
        self.0.len()
    }

    /// Returns `true` if this buffer holds zero bytes.
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

impl fmt::Debug for SecretBytes {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("<redacted>")
    }
}

impl fmt::Display for SecretBytes {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("<redacted>")
    }
}

impl ZeroizeOnDrop for SecretBytes {}

/// Construct a [`SecretBytes`] buffer from raw key bytes.
pub fn secret_bytes(bytes: impl Into<Vec<u8>>) -> SecretBytes {
    SecretBytes::new(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sensitive_always_redacts_debug_and_display() {
        let secret = Sensitive::new("synthetic-secret-value-42".to_owned());
        assert_eq!(format!("{secret}"), "<redacted>");
        assert_eq!(format!("{secret:?}"), "<redacted>");
        assert!(!format!("{secret:?}").contains("42"));
        assert_eq!(secret.expose_secret(), "synthetic-secret-value-42");
    }

    #[test]
    fn sensitive_zeroizes_inner_when_requested() {
        let mut buf = Sensitive::new(vec![0xAA_u8; 32]);
        buf.zeroize();
        assert!(buf.expose_secret().is_empty());
    }

    #[test]
    fn secret_bytes_redacts_and_exposes_slice() {
        let mut with_spare = Vec::with_capacity(64);
        with_spare.extend_from_slice(&[1, 2, 3, 4]);
        let key = SecretBytes::new(with_spare);
        assert_eq!(format!("{key}"), "<redacted>");
        assert_eq!(format!("{key:?}"), "<redacted>");
        assert_eq!(key.len(), 4);
        assert!(!key.is_empty());
        assert_eq!(key.expose_secret(), &[1, 2, 3, 4]);

        let empty = secret_bytes(Vec::new());
        assert!(empty.is_empty());
        assert_eq!(empty.len(), 0);

        // Exact-capacity Vec takes the zero-copy boxed-slice branch.
        let exact = SecretBytes::new(vec![9_u8, 8, 7]);
        assert_eq!(exact.expose_secret(), &[9, 8, 7]);

        // Sensitive::from, expose_secret_mut, and into_inner.
        let mut wrapped: Sensitive<String> = Sensitive::from("initial".to_owned());
        wrapped.expose_secret_mut().push_str("-mutated");
        assert_eq!(wrapped.into_inner(), "initial-mutated");
    }
}
