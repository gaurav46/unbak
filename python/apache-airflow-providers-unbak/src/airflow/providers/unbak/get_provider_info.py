"""Provider metadata entry point for Apache Airflow provider discovery."""

from __future__ import annotations

from typing import Any


def get_provider_info() -> dict[str, Any]:
    """Return Apache Airflow provider metadata for unbak."""
    return {
        "package-name": "apache-airflow-providers-unbak",
        "name": "unbak",
        "description": "Apache Airflow provider for triggering, monitoring, and aborting unbak runs.",
        "versions": ["0.1.0"],
        "connection-types": [
            {
                "hook-class-name": "airflow.providers.unbak.hooks.unbak.UnbakHook",
                "connection-type": "unbak",
            }
        ],
        "hook-class-names": ["airflow.providers.unbak.hooks.unbak.UnbakHook"],
        "triggers": [
            {
                "integration-name": "unbak",
                "python-modules": ["airflow.providers.unbak.triggers.unbak"],
            }
        ],
    }
