//! The `TypeMapper` contract and its registry.

use std::collections::BTreeMap;
use std::sync::Arc;

use crate::{LogicalType, NativeType, TypeError};

/// Maps between one native type system and the logical type system.
///
/// Part of the v0 trait contracts (ADR 0011). Sources implement [`TypeMapper::to_logical`]
/// (native → logical); sinks implement [`TypeMapper::to_native`] (logical → native DDL). The
/// direction a mapper does not support keeps the default, which returns
/// [`TypeError::Unsupported`].
///
/// Mapping is deny-by-default: a type the mapper does not know is an error, never a silent
/// fallback to text or bytes.
///
/// ```
/// use unbak_types::{LogicalType, NativeType, TypeError, TypeMapper};
///
/// struct Toy;
/// impl TypeMapper for Toy {
///     fn system(&self) -> &str { "toy" }
///     fn to_logical(&self, native: &NativeType) -> Result<LogicalType, TypeError> {
///         match native.name() {
///             "flag" => Ok(LogicalType::Boolean),
///             _ => Err(TypeError::Unsupported {
///                 system: "toy".into(),
///                 type_name: native.to_string(),
///             }),
///         }
///     }
/// }
///
/// assert_eq!(Toy.to_logical(&NativeType::new("flag"))?, LogicalType::Boolean);
/// assert!(Toy.to_native(&LogicalType::Boolean).is_err());
/// # Ok::<(), TypeError>(())
/// ```
pub trait TypeMapper: Send + Sync {
    /// Name of the native type system, for example `mssql` or `clickhouse`. Registry key.
    fn system(&self) -> &str;

    /// Native → logical (source side).
    ///
    /// # Errors
    /// [`TypeError::Unsupported`] for unknown or out-of-scope types,
    /// [`TypeError::InvalidParameter`] for out-of-range parameters.
    fn to_logical(&self, native: &NativeType) -> Result<LogicalType, TypeError> {
        Err(TypeError::unsupported(self.system(), native.to_string()))
    }

    /// Logical → native DDL type (sink side).
    ///
    /// # Errors
    /// [`TypeError::Unsupported`] if the system cannot store this logical type.
    fn to_native(&self, logical: &LogicalType) -> Result<NativeType, TypeError> {
        Err(TypeError::unsupported(self.system(), logical.to_string()))
    }
}

/// Type mappers keyed by [`TypeMapper::system`].
///
/// ```
/// use unbak_types::TypeMapperRegistry;
///
/// let registry = TypeMapperRegistry::with_builtins();
/// assert!(registry.get("mssql").is_some());
/// assert!(registry.get("unknown").is_none());
/// ```
#[derive(Clone, Default)]
pub struct TypeMapperRegistry {
    mappers: BTreeMap<String, Arc<dyn TypeMapper>>,
}

impl TypeMapperRegistry {
    /// An empty registry.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// A registry holding the mappers that ship with `unbak-types` (currently `mssql`).
    #[must_use]
    pub fn with_builtins() -> Self {
        let mappers = BTreeMap::from([(
            crate::mssql::SYSTEM.to_owned(),
            Arc::new(crate::mssql::MssqlTypeMapper) as Arc<dyn TypeMapper>,
        )]);
        Self { mappers }
    }

    /// Adds a mapper.
    ///
    /// # Errors
    /// [`TypeError::DuplicateSystem`] if a mapper for the same system is already registered.
    pub fn register(&mut self, mapper: Arc<dyn TypeMapper>) -> Result<(), TypeError> {
        let system = mapper.system().to_owned();
        if self.mappers.contains_key(&system) {
            return Err(TypeError::DuplicateSystem(system));
        }
        self.mappers.insert(system, mapper);
        Ok(())
    }

    /// The mapper for `system`, if registered.
    #[must_use]
    pub fn get(&self, system: &str) -> Option<&Arc<dyn TypeMapper>> {
        self.mappers.get(system)
    }

    /// Registered system names, sorted.
    pub fn systems(&self) -> impl Iterator<Item = &str> {
        self.mappers.keys().map(String::as_str)
    }
}

impl std::fmt::Debug for TypeMapperRegistry {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TypeMapperRegistry")
            .field("systems", &self.mappers.keys().collect::<Vec<_>>())
            .finish()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Named(&'static str);
    impl TypeMapper for Named {
        fn system(&self) -> &str {
            self.0
        }
    }

    #[test]
    fn rejects_duplicate_system() {
        let mut registry = TypeMapperRegistry::new();
        assert!(registry.register(Arc::new(Named("a"))).is_ok());
        assert_eq!(
            registry.register(Arc::new(Named("a"))),
            Err(TypeError::DuplicateSystem("a".to_owned()))
        );
        assert_eq!(registry.systems().collect::<Vec<_>>(), vec!["a"]);
    }

    #[test]
    fn default_directions_are_unsupported() {
        let m = Named("a");
        assert!(matches!(
            m.to_logical(&NativeType::new("x")),
            Err(TypeError::Unsupported { .. })
        ));
        assert!(matches!(
            m.to_native(&LogicalType::Int32),
            Err(TypeError::Unsupported { .. })
        ));
    }
}
