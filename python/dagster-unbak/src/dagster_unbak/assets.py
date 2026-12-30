"""Dagster asset factory mirroring dagster-airbyte's build_airbyte_assets_definitions."""

from collections.abc import Callable, Iterable, Mapping
from uuid import UUID

from dagster import (
    AssetDep,
    AssetExecutionContext,
    AssetKey,
    AssetsDefinition,
    Failure,
    MaterializeResult,
    MetadataValue,
    multi_asset,
)

from dagster_unbak.resources import UnbakResource
from dagster_unbak.translator import KeyPrefix, UnbakTranslator, sanitize_asset_key_segment
from dagster_unbak.workspace import UnbakWorkspace
from unbak_sdk import (
    Pipeline,
    Run,
    RunStatus,
    StartRunRequest,
    UnbakAPIError,
    UnbakAuthenticationError,
    UnbakAuthorizationError,
    UnbakError,
    UnbakNotFoundError,
    UnbakRunAbortedError,
    UnbakRunFailedError,
    UnbakRunTimeoutError,
    validate_positive_float,
)

DepSpec = AssetKey | AssetDep | str


def _resolve_pipeline_deps(
    pipeline: Pipeline,
    deps: Iterable[DepSpec] | Mapping[str, Iterable[DepSpec]] | None,
) -> list[DepSpec]:
    if deps is None:
        return []
    if isinstance(deps, Mapping):
        raw = deps.get(str(pipeline.id)) or deps.get(pipeline.name) or []
        return list(raw)
    return list(deps)


def _run_metadata_values(
    run: Run,
    *,
    compliance_report_id: str | None = None,
    compliance_report_hash: str | None = None,
) -> dict[str, MetadataValue]:
    metadata: dict[str, MetadataValue] = {
        "run_id": MetadataValue.text(str(run.id)),
        "status": MetadataValue.text(run.status.value),
        "rows_in": MetadataValue.int(run.rows_in),
        "rows_out": MetadataValue.int(run.rows_out),
        "bytes_written": MetadataValue.int(run.bytes_written),
        "partitions_completed": MetadataValue.int(run.partitions_completed),
        "partitions_total": MetadataValue.int(run.partitions_total),
        "commit_id": MetadataValue.text(run.commit_id or ""),
        "data_committed": MetadataValue.bool(run.data_committed),
    }
    if compliance_report_id is not None:
        metadata["compliance_report_id"] = MetadataValue.text(compliance_report_id)
    if compliance_report_hash is not None:
        metadata["compliance_report_hash"] = MetadataValue.text(compliance_report_hash)
    return metadata


def _build_single_pipeline_asset(
    *,
    pipeline: Pipeline,
    workspace: UnbakWorkspace,
    translator: UnbakTranslator,
    pipeline_deps: list[DepSpec],
    start_run_request: StartRunRequest | None,
    poll_interval: float | None,
    timeout: float | None,
    abort_on_cancel: bool,
    include_compliance_report: bool,
    resource_key: str,
) -> AssetsDefinition:
    spec = translator.get_asset_spec(pipeline, deps=pipeline_deps)
    asset_fn_name = f"unbak_pipeline_{sanitize_asset_key_segment(pipeline.name)}_{str(pipeline.id).replace('-', '')[:8]}"

    @multi_asset(
        name=asset_fn_name,
        specs=[spec],
        required_resource_keys={resource_key},
    )
    def _unbak_pipeline_asset(context: AssetExecutionContext) -> MaterializeResult:
        resource: UnbakResource = getattr(context.resources, resource_key, workspace.resource)
        effective_poll = poll_interval if poll_interval is not None else resource.poll_interval
        effective_timeout = timeout if timeout is not None else resource.run_timeout
        active_run_id: str | None = None

        with resource.get_client() as client:
            try:
                started = client.start_run(pipeline.id, request=start_run_request)
                active_run_id = str(started.id)
                context.log.info(
                    f"Started unbak run {active_run_id} for pipeline '{pipeline.name}' "
                    f"(status={started.status.value}, partitions_total={started.partitions_total})"
                )

                def _log_progress(current: Run) -> None:
                    context.log.info(
                        f"unbak run {current.id} status={current.status.value} "
                        f"partitions={current.partitions_completed}/{current.partitions_total} "
                        f"rows_out={current.rows_out} bytes_written={current.bytes_written}"
                    )

                if started.status is RunStatus.COMMITTED:
                    final_run = started
                elif started.status is RunStatus.FAILED:
                    raise UnbakRunFailedError(started)
                elif started.status is RunStatus.ABORTED:
                    raise UnbakRunAbortedError(started)
                else:
                    final_run = client.wait_for_run(
                        active_run_id,
                        poll_interval=effective_poll,
                        timeout=effective_timeout,
                        on_progress=_log_progress,
                        abort_on_timeout=abort_on_cancel,
                        timeout_abort_reason="Dagster asset materialization timed out",
                    )

                active_run_id = None
                report_id: str | None = None
                report_hash: str | None = None
                if include_compliance_report:
                    try:
                        report = client.get_compliance_report(final_run.id)
                        report_id = str(report.id)
                        report_hash = report.report_hash
                    except (UnbakAuthenticationError, UnbakAuthorizationError):
                        raise
                    except (UnbakNotFoundError, UnbakAPIError) as exc:
                        context.log.debug(
                            f"Compliance report not attached for run {final_run.id}: {exc}"
                        )

                metadata = _run_metadata_values(
                    final_run,
                    compliance_report_id=report_id,
                    compliance_report_hash=report_hash,
                )
                return MaterializeResult(asset_key=spec.key, metadata=metadata)

            except (UnbakRunFailedError, UnbakRunAbortedError) as exc:
                active_run_id = None
                raise Failure(
                    description=str(exc),
                    metadata=_run_metadata_values(exc.run),
                ) from None
            except UnbakRunTimeoutError as exc:
                active_run_id = None
                raise Failure(
                    description=str(exc),
                    metadata={"run_id": MetadataValue.text(exc.run_id)},
                ) from None
            except UnbakError as exc:
                active_run_id = None
                raise Failure(description=str(exc)) from None
            except BaseException:
                if abort_on_cancel and active_run_id is not None:
                    context.log.warning(
                        f"Materialization interrupted; aborting active unbak run {active_run_id}"
                    )
                    try:
                        client.abort_run(
                            active_run_id,
                            reason="Dagster asset materialization cancelled",
                        )
                    except UnbakError as abort_exc:
                        context.log.error(
                            f"Failed to abort unbak run {active_run_id} on cancellation: {abort_exc}"
                        )
                raise

    return _unbak_pipeline_asset


def build_unbak_assets_definitions(
    *,
    workspace: UnbakWorkspace,
    key_prefix: KeyPrefix | None = None,
    group_name: str | None = None,
    pipeline_ids: Iterable[UUID | str] | None = None,
    pipeline_names: Iterable[str] | None = None,
    pipeline_selector: Callable[[Pipeline], bool] | None = None,
    deps: Iterable[DepSpec] | Mapping[str, Iterable[DepSpec]] | None = None,
    translator: UnbakTranslator | None = None,
    start_run_request: StartRunRequest | None = None,
    poll_interval: float | None = None,
    timeout: float | None = None,
    abort_on_cancel: bool = True,
    include_compliance_report: bool = True,
    resource_key: str = "unbak",
) -> list[AssetsDefinition]:
    """Build Dagster :class:`AssetsDefinition` objects for selected unbak pipelines.

    Mirrors ``dagster-airbyte``'s ``build_airbyte_assets_definitions`` pattern:
    loads cached pipeline definitions from :class:`UnbakWorkspace`, maps each
    selected pipeline to an :class:`AssetSpec`, and returns executable asset
    definitions ready for ``Definitions(assets=[...], resources={"unbak": ...})``.
    """
    if poll_interval is not None:
        poll_interval = validate_positive_float("poll_interval", poll_interval)
    if timeout is not None:
        timeout = validate_positive_float("timeout", timeout)

    effective_translator = translator or UnbakTranslator(
        key_prefix=key_prefix,
        group_name=group_name,
    )
    selected_pipelines = workspace.select_pipelines(
        pipeline_ids=pipeline_ids,
        pipeline_names=pipeline_names,
        pipeline_selector=pipeline_selector,
    )
    return [
        _build_single_pipeline_asset(
            pipeline=pipeline,
            workspace=workspace,
            translator=effective_translator,
            pipeline_deps=_resolve_pipeline_deps(pipeline, deps),
            start_run_request=start_run_request,
            poll_interval=poll_interval,
            timeout=timeout,
            abort_on_cancel=abort_on_cancel,
            include_compliance_report=include_compliance_report,
            resource_key=resource_key,
        )
        for pipeline in selected_pipelines
    ]
