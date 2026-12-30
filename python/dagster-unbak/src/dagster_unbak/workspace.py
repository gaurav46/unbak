"""Workspace loader that discovers and caches unbak pipeline definitions."""

from __future__ import annotations

import time
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from uuid import UUID

from dagster_unbak.resources import UnbakResource
from unbak_sdk import Pipeline


@dataclass(frozen=True)
class UnbakWorkspaceData:
    """Cached snapshot of unbak pipelines loaded during Dagster repository initialization."""

    pipelines_by_id: dict[str, Pipeline]
    fetched_at: float = field(default_factory=time.monotonic)

    @property
    def pipelines(self) -> list[Pipeline]:
        """Return all cached pipelines sorted deterministically by name then ID."""
        return sorted(self.pipelines_by_id.values(), key=lambda p: (p.name.lower(), str(p.id)))

    def get_pipeline(self, pipeline_id: UUID | str) -> Pipeline | None:
        return self.pipelines_by_id.get(str(pipeline_id))


class UnbakWorkspace:
    """Discovers and caches unbak pipelines from ``GET /api/pipelines``.

    Mirrors ``dagster-airbyte``'s workspace pattern so repository load caches
    pipeline metadata instead of issuing repeated API calls per asset lookup.
    """

    def __init__(
        self,
        resource: UnbakResource,
        *,
        cache_ttl_seconds: float | None = None,
    ) -> None:
        self.resource = resource
        self.cache_ttl_seconds = cache_ttl_seconds
        self._cached_data: UnbakWorkspaceData | None = None

    def _is_cache_valid(self) -> bool:
        if self._cached_data is None:
            return False
        if self.cache_ttl_seconds is None:
            return True
        return (time.monotonic() - self._cached_data.fetched_at) < self.cache_ttl_seconds

    def fetch_workspace_data(self) -> UnbakWorkspaceData:
        """Fetch fresh pipeline metadata from ``GET /api/pipelines`` and update the cache."""
        with self.resource.get_client() as client:
            pipelines = client.list_pipelines()
        data = UnbakWorkspaceData(
            pipelines_by_id={str(pipeline.id): pipeline for pipeline in pipelines},
            fetched_at=time.monotonic(),
        )
        self._cached_data = data
        return data

    def load_workspace_data(self, *, force_refresh: bool = False) -> UnbakWorkspaceData:
        """Return cached :class:`UnbakWorkspaceData`, fetching from unbak on first load."""
        if not force_refresh and self._is_cache_valid() and self._cached_data is not None:
            return self._cached_data
        return self.fetch_workspace_data()

    def clear_cache(self) -> None:
        """Invalidate the cached workspace metadata."""
        self._cached_data = None

    def select_pipelines(
        self,
        *,
        pipeline_ids: Iterable[UUID | str] | None = None,
        pipeline_names: Iterable[str] | None = None,
        pipeline_selector: Callable[[Pipeline], bool] | None = None,
        force_refresh: bool = False,
    ) -> list[Pipeline]:
        """Return pipelines matching the optional ID, name, and predicate filters."""
        data = self.load_workspace_data(force_refresh=force_refresh)
        selected = data.pipelines

        if pipeline_ids is not None:
            allowed_ids = {str(UUID(str(pid))) for pid in pipeline_ids}
            selected = [p for p in selected if str(p.id) in allowed_ids]

        if pipeline_names is not None:
            allowed_names = set(pipeline_names)
            selected = [p for p in selected if p.name in allowed_names]

        if pipeline_selector is not None:
            selected = [p for p in selected if pipeline_selector(p)]

        return selected
