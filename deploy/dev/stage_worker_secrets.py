#!/usr/bin/env python3
"""Stage the local Compose worker's KEK and password files. DEV ONLY.

Run by the one-shot `worker-secrets` service in deploy/docker-compose.yml, as root, before
`unbak-worker` starts. It writes two files into the worker's secrets volume, each owned by the
worker's non-root user and mode 0400:

* `kek.json`: a copy of the dev KEK keyring (the `unbak_kek` compose secret). Compose bind-mounts
  secret files with their host owner and mode, and the worker runs with every capability dropped,
  so it could not read `.dev-secrets/kek.json` (mode 0400, owned by you) directly.
* `password`: a copy of the bootstrap worker service account password (the `worker_password` compose
  secret), which `unbak-worker --username ... --password-file` exchanges via `POST /api/auth/login`
  and uses to re-authenticate automatically on HTTP 401 (after `unbak-server` restarts or 12-hour
  session expiry).

Any stale `token` file left in `--output-dir` from older static-token Compose volumes is removed.
Neither the password nor the KEK is ever printed. Standard library only.
"""

from __future__ import annotations

import argparse
import os
import sys
from pathlib import Path


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument(
        "--password-file",
        required=True,
        type=Path,
        help="file holding the worker service account password",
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
    return parser.parse_args(argv)


def write_private(path: Path, data: bytes, uid: int, gid: int) -> None:
    """Atomically write `data` to `path` as mode 0400 owned by uid:gid; never group/world readable."""
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o400)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            os.fchmod(handle.fileno(), 0o400)
            os.fchown(handle.fileno(), uid, gid)
        os.replace(tmp, path)
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    uid_text, _, gid_text = args.owner.partition(":")
    uid, gid = int(uid_text), int(gid_text or uid_text)

    password = args.password_file.read_text(encoding="utf-8").rstrip("\r\n")
    if not password:
        raise SystemExit(f"{args.password_file} is empty")
    kek = args.kek_file.read_bytes()
    if not kek.strip():
        raise SystemExit(f"{args.kek_file} is empty")

    args.output_dir.mkdir(parents=True, exist_ok=True)
    write_private(args.output_dir / "kek.json", kek, uid, gid)
    write_private(
        args.output_dir / "password", password.encode("utf-8"), uid, gid
    )
    (args.output_dir / "token").unlink(missing_ok=True)
    print(
        f"staged kek.json and password in {args.output_dir}",
        file=sys.stderr,
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
