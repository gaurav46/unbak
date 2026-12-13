#!/usr/bin/env python3
"""Stage the local Compose worker's KEK and bearer token. DEV ONLY.

Run by the one-shot `worker-secrets` service in deploy/docker-compose.yml, as root, before
`unbak-worker` starts. It writes two files into the worker's secrets volume, each owned by the
worker's non-root user and mode 0400:

* `kek.json`: a copy of the dev KEK keyring (the `unbak_kek` compose secret). Compose bind-mounts
  secret files with their host owner and mode, and the worker runs with every capability dropped,
  so it could not read `.dev-secrets/kek.json` (mode 0400, owned by you) directly.
* `token`: the bearer token of an Operator or Admin user, which `unbak-worker --token-file` needs.
  In the local stack that user is the bootstrap admin, so this logs in as it
  (`POST /api/auth/login`). The server keeps sessions in memory and they expire (12 h), so the
  token is minted on every `docker compose up` instead of being kept in `.dev-secrets/`.

Neither the password, the KEK nor the token is ever printed. Standard library only.
"""

from __future__ import annotations

import argparse
import datetime
import email.utils
import json
import math
import os
import random
import sys
import time
import urllib.error
import urllib.request
from collections.abc import Callable
from pathlib import Path

MIN_RETRY_DELAY_SECONDS = 0.25
MAX_RETRY_DELAY_SECONDS = 30.0
BASE_BACKOFF_SECONDS = 1.0
MAX_JITTER_SECONDS = 0.25
_MAX_BACKOFF_EXPONENT = 10


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--server-url", required=True, help="unbak-server base URL")
    parser.add_argument("--username", required=True, help="bootstrap admin username")
    parser.add_argument(
        "--password-file",
        required=True,
        type=Path,
        help="file holding the admin password",
    )
    parser.add_argument(
        "--kek-file", required=True, type=Path, help="dev KEK keyring to copy"
    )
    parser.add_argument(
        "--output-dir",
        required=True,
        type=Path,
        help="worker secrets directory to write into",
    )
    parser.add_argument(
        "--owner",
        default="65532:65532",
        help="uid:gid the worker runs as; the staged files are chowned to it",
    )
    parser.add_argument(
        "--attempts",
        type=int,
        default=30,
        help=(
            "login attempts before giving up (1 s apart, or Retry-After / "
            "exponential backoff on HTTP 429)"
        ),
    )
    return parser.parse_args()


def parse_retry_after(
    header_value: str | None, *, now: float | None = None
) -> float | None:
    """Parse an HTTP Retry-After header (seconds or HTTP-date) into a bounded delay.

    Returns None if the header is missing, negative, non-finite, or malformed so the caller
    can fall back to exponential backoff.
    """
    if header_value is None:
        return None
    raw = header_value.strip()
    if not raw:
        return None

    try:
        seconds = float(raw)
    except ValueError:
        seconds = None

    if seconds is not None:
        if not math.isfinite(seconds) or seconds < 0:
            return None
        return min(max(seconds, MIN_RETRY_DELAY_SECONDS), MAX_RETRY_DELAY_SECONDS)

    try:
        retry_at = email.utils.parsedate_to_datetime(raw)
    except (TypeError, ValueError):
        return None
    if retry_at is None:
        return None
    if retry_at.tzinfo is None:
        retry_at = retry_at.replace(tzinfo=datetime.timezone.utc)

    current_time = time.time() if now is None else now
    delta = retry_at.timestamp() - current_time
    return min(max(delta, MIN_RETRY_DELAY_SECONDS), MAX_RETRY_DELAY_SECONDS)


def compute_retry_delay(
    attempt: int,
    retry_after: str | None = None,
    *,
    now: float | None = None,
    jitter_fn: Callable[[float, float], float] | None = None,
) -> float:
    """Compute a bounded retry delay with jitter for HTTP 429 responses."""
    base_delay = parse_retry_after(retry_after, now=now)
    if base_delay is None:
        exponent = min(max(attempt, 0), _MAX_BACKOFF_EXPONENT)
        base_delay = min(
            BASE_BACKOFF_SECONDS * (2**exponent), MAX_RETRY_DELAY_SECONDS
        )

    jitter = (
        random.uniform(0.0, MAX_JITTER_SECONDS)
        if jitter_fn is None
        else jitter_fn(0.0, MAX_JITTER_SECONDS)
    )
    return min(max(base_delay + jitter, MIN_RETRY_DELAY_SECONDS), MAX_RETRY_DELAY_SECONDS)


def login(server_url: str, username: str, password: str, attempts: int) -> bytes:
    body = json.dumps({"username": username, "password": password}).encode("utf-8")
    url = server_url.rstrip("/") + "/api/auth/login"
    last_error = "no attempt made"
    total_attempts = max(attempts, 1)
    for attempt in range(total_attempts):
        request = urllib.request.Request(
            url, data=body, method="POST", headers={"content-type": "application/json"}
        )
        delay = 1.0
        try:
            with urllib.request.urlopen(request, timeout=10) as response:
                token = json.load(response).get("access_token")
            if not isinstance(token, str) or not token:
                raise SystemExit("login response carried no access_token")
            return token.encode("utf-8")
        except urllib.error.HTTPError as err:
            try:
                # 4xx (except 429 Too Many Requests) means wrong credentials or a bad
                # request: retrying will not help.
                if 400 <= err.code < 500 and err.code != 429:
                    raise SystemExit(
                        f"login as {username!r} failed: HTTP {err.code}"
                    ) from None
                last_error = f"HTTP {err.code}"
                if err.code == 429:
                    retry_after = (
                        err.headers.get("Retry-After")
                        if err.headers is not None
                        else None
                    )
                    delay = compute_retry_delay(attempt, retry_after)
            finally:
                err.close()
        except (urllib.error.URLError, OSError) as err:
            last_error = type(err).__name__
        if attempt + 1 < total_attempts:
            time.sleep(delay)
    raise SystemExit(f"could not reach {url}: {last_error}")


def write_private(path: Path, data: bytes, uid: int, gid: int) -> None:
    """Atomically write `data` to `path` as mode 0400 owned by uid:gid; never group/world readable."""
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o400)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            os.fchown(handle.fileno(), uid, gid)
        os.replace(tmp, path)
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise


def main() -> int:
    args = parse_args()
    uid_text, _, gid_text = args.owner.partition(":")
    uid, gid = int(uid_text), int(gid_text or uid_text)

    password = args.password_file.read_text(encoding="utf-8").rstrip("\r\n")
    if not password:
        raise SystemExit(f"{args.password_file} is empty")
    kek = args.kek_file.read_bytes()
    if not kek.strip():
        raise SystemExit(f"{args.kek_file} is empty")

    token = login(args.server_url, args.username, password, args.attempts)

    args.output_dir.mkdir(parents=True, exist_ok=True)
    write_private(args.output_dir / "kek.json", kek, uid, gid)
    write_private(args.output_dir / "token", token, uid, gid)
    print(
        f"staged kek.json and a token for {args.username!r} in {args.output_dir}",
        file=sys.stderr,
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
