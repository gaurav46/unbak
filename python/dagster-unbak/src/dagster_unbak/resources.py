"""Dagster ConfigurableResource for communicating with an unbak server."""

from __future__ import annotations

from typing import Any

import httpx
from dagster import ConfigurableResource
from pydantic import Field

from unbak_sdk import RetryConfig, UnbakClient, validate_api_token, validate_base_url


class UnbakResource(ConfigurableResource):
    """Dagster resource wrapping :class:`unbak_sdk.UnbakClient`.

    ``api_token`` should be supplied via ``EnvVar("UNBAK_API_TOKEN")`` with
    least-privilege permissions (``catalog:read`` and ``runs:execute``).
    """

    base_url: str = Field(description="Base URL of the unbak server (e.g. https://unbak.example.com).")
    api_token: str = Field(description="Personal API Bearer token (never logged).", repr=False)
    verify_ssl: bool = Field(
        default=True,
        description="Whether to verify TLS certificates (enabled by default).",
    )
    allow_http: bool = Field(
        default=False,
        description="Allow insecure http:// URLs for non-loopback hosts.",
    )
    ca_bundle_path: str | None = Field(
        default=None,
        description="Optional path to a custom CA bundle PEM file for TLS verification.",
    )
    timeout: float = Field(default=30.0, gt=0.0, description="Per-request HTTP timeout in seconds.")
    max_retries: int = Field(default=3, ge=0, description="Max retries for transient network/5xx errors.")
    retry_initial_delay: float = Field(default=0.5, ge=0.0, description="Initial backoff delay in seconds.")
    retry_max_delay: float = Field(default=10.0, ge=0.0, description="Maximum backoff delay in seconds.")
    poll_interval: float = Field(default=5.0, gt=0.0, description="Run status poll interval in seconds.")
    run_timeout: float | None = Field(
        default=None,
        gt=0.0,
        description="Optional maximum wall-clock seconds to wait for a run to commit.",
    )

    def get_client(self, *, transport: httpx.BaseTransport | None = None) -> UnbakClient:
        """Create a configured :class:`UnbakClient` instance."""
        validated_url = validate_base_url(self.base_url, allow_http=self.allow_http)
        validated_token = validate_api_token(self.api_token)
        retry_config = RetryConfig(
            max_retries=self.max_retries,
            initial_delay=self.retry_initial_delay,
            max_delay=self.retry_max_delay,
        )
        verify: bool | str = self.ca_bundle_path if self.ca_bundle_path else self.verify_ssl
        return UnbakClient(
            base_url=validated_url,
            api_token=validated_token,
            verify=verify,
            allow_http=self.allow_http,
            timeout=self.timeout,
            retry_config=retry_config,
            transport=transport,
        )

    def __repr__(self) -> str:
        return (
            f"UnbakResource(base_url={self.base_url!r}, verify_ssl={self.verify_ssl!r}, "
            f"timeout={self.timeout!r}, poll_interval={self.poll_interval!r})"
        )

    def safe_metadata(self) -> dict[str, Any]:
        """Return non-sensitive connection metadata for diagnostics."""
        return {
            "base_url": validate_base_url(self.base_url, allow_http=self.allow_http),
            "verify_ssl": self.verify_ssl,
        }
