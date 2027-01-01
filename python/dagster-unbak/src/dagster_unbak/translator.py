"""Translator converting unbak Pipeline models into Dagster AssetSpec objects."""

from __future__ import annotations

import re
from collections.abc import Iterable, Sequence

from dagster import AssetDep, AssetKey, AssetSpec

from unbak_sdk import Pipeline

KeyPrefix = str | Sequence[str]

_NON_IDENT_RE = re.compile(r"[^a-zA-Z0-9_]+")


def sanitize_asset_key_segment(name: str) -> str:
    """Convert an unbak pipeline name into a valid Dagster asset key segment."""
    cleaned = _NON_IDENT_RE.sub("_", name.strip().lower()).strip("_")
    return cleaned or "unbak_pipeline"


def _normalize_key_prefix(prefix: KeyPrefix | None) -> list[str]:
    if prefix is None:
        return []
    if isinstance(prefix, str):
        return [prefix]
    return list(prefix)


class UnbakTranslator:
    """Translates an unbak :class:`Pipeline` into a Dagster :class:`AssetSpec`."""

    def __init__(
        self,
        *,
        key_prefix: KeyPrefix | None = None,
        group_name: str | None = None,
    ) -> None:
        self.key_prefix = _normalize_key_prefix(key_prefix)
        self.group_name = group_name

    def get_asset_key(self, pipeline: Pipeline) -> AssetKey:
        segment = sanitize_asset_key_segment(pipeline.name)
        return AssetKey([*self.key_prefix, segment])

    def get_asset_spec(
        self,
        pipeline: Pipeline,
        *,
        deps: Iterable[AssetKey | AssetDep | str] | None = None,
    ) -> AssetSpec:
        asset_key = self.get_asset_key(pipeline)
        metadata: dict[str, object] = {
            "unbak/pipeline_id": str(pipeline.id),
            "unbak/pipeline_name": pipeline.name,
            "unbak/target_mode": pipeline.target_mode.value,
            "unbak/policy_version": pipeline.policy_version,
            "unbak/destination_namespace_mode": pipeline.destination_namespace_mode.value,
        }
        if pipeline.destination_table_prefix:
            metadata["unbak/destination_table_prefix"] = pipeline.destination_table_prefix

        tags: dict[str, str] = {"unbak/pipeline_id": str(pipeline.id)}
        for tag in pipeline.tags:
            safe_tag = sanitize_asset_key_segment(tag.name)[:63]
            tags[f"unbak-tag/{safe_tag}"] = safe_tag

        normalized_deps: Sequence[AssetKey | AssetDep | str] = (
            list(deps) if deps is not None else []
        )
        return AssetSpec(
            key=asset_key,
            deps=normalized_deps,
            description=f"unbak de-identification pipeline '{pipeline.name}' ({pipeline.id})",
            group_name=self.group_name,
            metadata=metadata,
            kinds={"unbak"},
            tags=tags,
        )
