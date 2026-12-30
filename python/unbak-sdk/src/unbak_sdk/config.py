"""Configuration, URL validation, TLS settings, and secret redaction helpers."""

from __future__ import annotations

import ipaddress
import math
import re
from dataclasses import dataclass
from urllib.parse import parse_qsl, urlsplit

from .exceptions import UnbakConfigError

_SENSITIVE_QUERY_KEYS = frozenset(
    {
        "token",
        "api_token",
        "apitoken",
        "api_key",
        "apikey",
        "access_token",
        "auth",
        "authorization",
        "bearer",
        "password",
        "passwd",
        "secret",
        "key",
    }
)

_BEARER_RE = re.compile(r"(Bearer\s+)[A-Za-z0-9._~+/=-]+", re.IGNORECASE)


@dataclass(frozen=True)
class RetryConfig:
    """Bounded exponential backoff settings for transient network and 5xx errors."""

    max_retries: int = 3
    initial_delay: float = 0.5
    max_delay: float = 10.0
    backoff_multiplier: float = 2.0

    def __post_init__(self) -> None:
        if self.max_retries < 0:
            raise UnbakConfigError("max_retries must be >= 0")
        if self.initial_delay < 0:
            raise UnbakConfigError("initial_delay must be >= 0")
        if self.max_delay < 0:
            raise UnbakConfigError("max_delay must be >= 0")
        if self.backoff_multiplier < 1.0:
            raise UnbakConfigError("backoff_multiplier must be >= 1.0")

    def delay_for_attempt(self, attempt: int) -> float:
        """Compute bounded exponential backoff delay (0-based retry attempt)."""
        delay = self.initial_delay * (self.backoff_multiplier ** max(attempt, 0))
        return min(delay, self.max_delay)


def _is_loopback_host(hostname: str) -> bool:
    """Return True if hostname is localhost or a loopback IP address."""
    lowered = hostname.lower().rstrip(".")
    if lowered == "localhost":
        return True
    try:
        return ipaddress.ip_address(hostname).is_loopback
    except ValueError:
        return False


def validate_base_url(base_url: str, *, allow_http: bool = False) -> str:
    """Validate and normalize an unbak server base URL.

    Enforces ``https://`` by default (loopback hosts such as ``localhost``,
    ``127.0.0.1``, and ``::1`` are allowed over ``http://``; other ``http://``
    hosts require ``allow_http=True``). Rejects missing schemes, non-HTTP(S)
    schemes, invalid ports, embedded userinfo credentials, and URL query
    parameters or fragments.
    """
    if not isinstance(base_url, str) or not base_url.strip():
        raise UnbakConfigError("base_url must be a non-empty string")

    raw = base_url.strip()
    parts = urlsplit(raw)
    if parts.scheme not in {"http", "https"}:
        raise UnbakConfigError(
            f"base_url must use http or https scheme (got {parts.scheme!r})"
        )
    if not parts.hostname:
        raise UnbakConfigError("base_url must include a valid hostname")
    try:
        _ = parts.port
    except ValueError as exc:
        raise UnbakConfigError(f"base_url contains an invalid port: {exc}") from None
    if parts.username is not None or parts.password is not None:
        raise UnbakConfigError(
            "base_url must not contain embedded userinfo credentials; use Bearer tokens instead"
        )
    if parts.query:
        query_keys = {k.lower() for k, _ in parse_qsl(parts.query, keep_blank_values=True)}
        if query_keys & _SENSITIVE_QUERY_KEYS:
            raise UnbakConfigError(
                "base_url must not include credentials in URL query parameters; "
                "pass api_token via Authorization: Bearer header instead"
            )
        raise UnbakConfigError("base_url must not contain query parameters")
    if parts.fragment:
        raise UnbakConfigError("base_url must not contain URL fragments")
    if parts.scheme == "http" and not allow_http and not _is_loopback_host(parts.hostname):
        raise UnbakConfigError(
            "base_url must use https for non-loopback hosts "
            "(pass allow_http=True to explicitly allow insecure http://)"
        )

    return raw.rstrip("/")


def validate_positive_float(name: str, value: float) -> float:
    """Validate that a numeric timeout or interval is a finite value > 0."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise UnbakConfigError(f"{name} must be a positive number (got {value!r})")
    numeric = float(value)
    if not math.isfinite(numeric) or numeric <= 0.0:
        raise UnbakConfigError(f"{name} must be a finite number > 0 (got {value!r})")
    return numeric


def validate_api_token(api_token: str) -> str:
    """Validate a personal API token without echoing its value in errors."""
    if not isinstance(api_token, str) or not api_token.strip():
        raise UnbakConfigError("api_token must be a non-empty string")
    token = api_token.strip()
    if any(ch in token for ch in ("\r", "\n")):
        raise UnbakConfigError("api_token must not contain newline characters")
    return token


def validate_query_params(params: dict[str, object] | None) -> dict[str, object]:
    """Reject accidental credential keys in outgoing query parameters."""
    if not params:
        return {}
    cleaned: dict[str, object] = {}
    for key, value in params.items():
        if value is None:
            continue
        if key.lower() in _SENSITIVE_QUERY_KEYS:
            raise UnbakConfigError(
                f"Refusing to send sensitive credential parameter '{key}' in URL query string"
            )
        cleaned[key] = value
    return cleaned


def redact_secrets(text: str, token: str | None = None) -> str:
    """Redact any Bearer tokens or literal API token occurrences from text."""
    result = _BEARER_RE.sub(r"\1[REDACTED]", text)
    if token:
        result = result.replace(token, "[REDACTED]")
    return result
