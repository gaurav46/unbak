"""Exceptions for the unbak Python SDK.

All exceptions ensure Bearer tokens and sensitive headers are never exposed in
error messages or string representations.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .models import Run


class UnbakError(Exception):
    """Base exception for all unbak SDK errors."""


class UnbakConfigError(UnbakError):
    """Raised when client configuration is invalid or insecure."""


class UnbakTransportError(UnbakError):
    """Raised when a network/transport error persists after retries."""


class UnbakAPIError(UnbakError):
    """Raised when the unbak REST API returns an HTTP error status."""

    def __init__(
        self,
        status_code: int,
        message: str,
        *,
        method: str | None = None,
        path: str | None = None,
        error_code: str | None = None,
    ) -> None:
        self.status_code = status_code
        self.message = message
        self.method = method
        self.path = path
        self.error_code = error_code
        location = f" ({method} {path})" if method and path else ""
        super().__init__(f"unbak API error {status_code}{location}: {message}")


class UnbakAuthenticationError(UnbakAPIError):
    """Raised on HTTP 401 Unauthorized (fail-fast, never retried)."""


class UnbakAuthorizationError(UnbakAPIError):
    """Raised on HTTP 403 Forbidden (fail-fast, never retried)."""


class UnbakNotFoundError(UnbakAPIError):
    """Raised on HTTP 404 Not Found (fail-fast, never retried)."""


class UnbakServerError(UnbakAPIError):
    """Raised on HTTP 5xx responses after exhausting retries."""


class UnbakRunTerminalError(UnbakError):
    """Base exception for runs that terminate in a non-committed state."""

    def __init__(self, run: Run, message: str | None = None) -> None:
        self.run = run
        self.run_id = str(run.id)
        self.status = run.status
        detail = message or (
            f"unbak run {run.id} terminated with status '{run.status.value}'"
            + (f": {run.failure_reason}" if run.failure_reason else "")
        )
        super().__init__(detail)


class UnbakRunFailedError(UnbakRunTerminalError):
    """Raised when an unbak run finishes with status ``failed``."""


class UnbakRunAbortedError(UnbakRunTerminalError):
    """Raised when an unbak run finishes with status ``aborted``."""


class UnbakRunTimeoutError(UnbakError):
    """Raised when waiting for an unbak run exceeds the configured timeout."""

    def __init__(self, run_id: str, timeout: float, last_status: str | None = None) -> None:
        self.run_id = run_id
        self.timeout = timeout
        self.last_status = last_status
        suffix = f" (last status: {last_status})" if last_status else ""
        super().__init__(f"Timed out waiting for unbak run {run_id} after {timeout}s{suffix}")
