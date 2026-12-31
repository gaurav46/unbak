//! Shared [`unbak_core::ByteBudget`] headroom and vector-reservation helper for streaming
//! metadata accumulators (`catalog` and `selective`).

use std::sync::Arc;

use unbak_core::{BudgetPermit, ByteBudget, Error as CoreError};

use crate::error::{BakError, BakResult};

/// Tracks heap bytes accounted against an optional [`ByteBudget`], consuming pre-reserved permit
/// headroom before acquiring only the deficit via [`ByteBudget::try_acquire`].
///
/// Declare this field **last** on owning structs so all owned collections drop before the
/// [`BudgetPermit`] returns bytes to the [`ByteBudget`].
#[derive(Debug, Default)]
pub(crate) struct BudgetTracker {
    budget: Option<Arc<ByteBudget>>,
    tracked_bytes: usize,
    permit: Option<BudgetPermit>,
}

impl BudgetTracker {
    /// Construct a [`BudgetTracker`] enforcing allocations against `budget`.
    #[must_use]
    pub(crate) fn with_budget(budget: Arc<ByteBudget>) -> Self {
        Self {
            budget: Some(budget),
            tracked_bytes: 0,
            permit: None,
        }
    }

    /// Returns `true` if a [`ByteBudget`] is configured.
    #[must_use]
    pub(crate) const fn is_budgeted(&self) -> bool {
        self.budget.is_some()
    }

    /// Total bytes tracked as allocated so far.
    #[must_use]
    pub(crate) const fn tracked_bytes(&self) -> usize {
        self.tracked_bytes
    }

    /// Total [`ByteBudget`] bytes currently held by this tracker's permit.
    #[must_use]
    pub(crate) fn permit_bytes(&self) -> usize {
        self.permit.as_ref().map_or(0, BudgetPermit::bytes)
    }

    /// Pre-reserved permit bytes not yet consumed by tracked allocations.
    #[must_use]
    pub(crate) fn headroom_bytes(&self) -> usize {
        self.permit_bytes().saturating_sub(self.tracked_bytes)
    }

    /// Compute additional headroom bytes to pre-reserve for `additional_pages` upcoming page
    /// observations, capped at `cap_bytes`.
    #[must_use]
    pub(crate) fn additional_headroom_bytes(
        &self,
        additional_pages: usize,
        bytes_per_page: usize,
        cap_bytes: usize,
    ) -> usize {
        if self.budget.is_none() || additional_pages == 0 {
            return 0;
        }
        let needed = additional_pages
            .saturating_mul(bytes_per_page)
            .min(cap_bytes);
        needed.saturating_sub(self.headroom_bytes())
    }

    /// Merge a caller-supplied [`BudgetPermit`] into this tracker's active permit.
    pub(crate) fn merge_permit(&mut self, extra: BudgetPermit) -> BakResult<()> {
        if extra.bytes() == 0 {
            return Ok(());
        }
        if let Some(active) = self.permit.as_mut() {
            active.merge(extra).map_err(BakError::Core)?;
        } else {
            self.permit = Some(extra);
        }
        Ok(())
    }

    /// Record bytes that were already covered by a pre-reserved permit (for example when
    /// pre-reserving vector capacity inside `reserve_with_permit`).
    pub(crate) fn record_tracked_bytes(&mut self, bytes: usize) {
        self.tracked_bytes = self.tracked_bytes.saturating_add(bytes);
    }

    /// Charge `bytes` against the configured [`ByteBudget`], consuming pre-reserved headroom first
    /// and acquiring only the deficit via [`ByteBudget::try_acquire`].
    pub(crate) fn charge_bytes(&mut self, bytes: usize) -> BakResult<()> {
        if bytes == 0 {
            return Ok(());
        }
        let Some(budget) = self.budget.as_deref() else {
            return Ok(());
        };
        let headroom = self.headroom_bytes();
        if bytes <= headroom {
            self.tracked_bytes = self.tracked_bytes.saturating_add(bytes);
            return Ok(());
        }
        let deficit = bytes - headroom;
        let extra = match budget.try_acquire(deficit) {
            Ok(Some(permit)) => permit,
            Ok(None) | Err(CoreError::BudgetExceeded { .. }) => {
                return Err(BakError::Core(CoreError::BudgetExceeded {
                    requested: self.permit_bytes().saturating_add(deficit),
                    capacity: budget.capacity(),
                }));
            }
            Err(err) => return Err(BakError::Core(err)),
        };
        self.merge_permit(extra)?;
        self.tracked_bytes = self.tracked_bytes.saturating_add(bytes);
        Ok(())
    }

    /// Reserve additional capacity for `vec` against the configured [`ByteBudget`], consuming
    /// pre-reserved headroom first and acquiring only the deficit before calling
    /// [`Vec::reserve_exact`].
    pub(crate) fn reserve_vec<T>(
        &mut self,
        vec: &mut Vec<T>,
        overflow_context: &'static str,
    ) -> BakResult<()> {
        const INITIAL_CAPACITY: usize = 16;

        if vec.len() < vec.capacity() {
            return Ok(());
        }
        let elem_size = std::mem::size_of::<T>();
        let cur_cap = vec.capacity();
        let desired_add = if cur_cap == 0 {
            INITIAL_CAPACITY
        } else {
            cur_cap
        };

        let Some(budget) = self.budget.as_deref() else {
            vec.reserve(desired_add);
            return Ok(());
        };

        let headroom = self.headroom_bytes();
        let desired_bytes = desired_add
            .checked_mul(elem_size)
            .ok_or(BakError::Overflow {
                context: overflow_context,
            })?;
        if desired_bytes <= headroom {
            self.tracked_bytes = self.tracked_bytes.saturating_add(desired_bytes);
            vec.reserve_exact(desired_add);
            return Ok(());
        }

        let acquire_add = |add: usize| -> BakResult<Option<(usize, Option<BudgetPermit>)>> {
            let delta_bytes = add.checked_mul(elem_size).ok_or(BakError::Overflow {
                context: overflow_context,
            })?;
            if delta_bytes <= headroom {
                return Ok(Some((delta_bytes, None)));
            }
            let deficit = delta_bytes - headroom;
            match budget.try_acquire(deficit) {
                Ok(Some(extra)) => Ok(Some((delta_bytes, Some(extra)))),
                Ok(None) | Err(CoreError::BudgetExceeded { .. }) => Ok(None),
                Err(err) => Err(BakError::Core(err)),
            }
        };

        let (actual_add, delta_bytes, extra_permit) =
            if let Some((bytes, extra)) = acquire_add(desired_add)? {
                (desired_add, bytes, extra)
            } else if let Some((bytes, extra)) = acquire_add(1)? {
                (1, bytes, extra)
            } else {
                let deficit = elem_size.saturating_sub(headroom);
                return Err(BakError::Core(CoreError::BudgetExceeded {
                    requested: self.permit_bytes().saturating_add(deficit),
                    capacity: budget.capacity(),
                }));
            };

        if let Some(extra) = extra_permit {
            self.merge_permit(extra)?;
        }
        self.tracked_bytes = self.tracked_bytes.saturating_add(delta_bytes);
        vec.reserve_exact(actual_add);
        Ok(())
    }
}
