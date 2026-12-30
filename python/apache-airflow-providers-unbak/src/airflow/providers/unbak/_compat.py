"""Airflow 2.x and 3.x compatibility imports for apache-airflow-providers-unbak."""

from __future__ import annotations

try:
    from airflow.sdk import (
        BaseHook,
        BaseOperator,
        BaseSensorOperator,
        PokeReturnValue,
    )
    from airflow.sdk.exceptions import AirflowException, TaskDeferred
except ImportError:  # pragma: no cover - Airflow 2.x fallback
    from airflow.exceptions import AirflowException, TaskDeferred  # type: ignore[no-redef]
    from airflow.hooks.base import BaseHook  # type: ignore[no-redef]
    from airflow.models.baseoperator import BaseOperator  # type: ignore[no-redef]
    from airflow.sensors.base import (  # type: ignore[no-redef]
        BaseSensorOperator,
        PokeReturnValue,
    )

from airflow.triggers.base import BaseTrigger, TriggerEvent

__all__ = [
    "AirflowException",
    "BaseHook",
    "BaseOperator",
    "BaseSensorOperator",
    "BaseTrigger",
    "PokeReturnValue",
    "TaskDeferred",
    "TriggerEvent",
]
