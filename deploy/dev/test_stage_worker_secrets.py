#!/usr/bin/env python3
"""Unit tests for deploy/dev/stage_worker_secrets.py (standard library only)."""

from __future__ import annotations

import email.message
import email.utils
import io
import json
import sys
import unittest
import urllib.error
from pathlib import Path
from unittest import mock

_SCRIPT_DIR = str(Path(__file__).resolve().parent)
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)

import stage_worker_secrets  # noqa: E402


def _make_http_error(
    code: int, retry_after: str | None = None
) -> urllib.error.HTTPError:
    headers = email.message.Message()
    if retry_after is not None:
        headers["Retry-After"] = retry_after
    return urllib.error.HTTPError(
        url="http://unbak-server:8080/api/auth/login",
        code=code,
        msg=f"HTTP {code}",
        hdrs=headers,
        fp=io.BytesIO(b"{}"),
    )


def _make_success_response(token: str = "dev-bearer-token") -> io.BytesIO:
    return io.BytesIO(json.dumps({"access_token": token}).encode("utf-8"))


class ParseRetryAfterTests(unittest.TestCase):
    def test_valid_numeric_seconds(self) -> None:
        self.assertEqual(stage_worker_secrets.parse_retry_after("1"), 1.0)
        self.assertEqual(stage_worker_secrets.parse_retry_after(" 2.5 "), 2.5)

    def test_zero_clamped_to_positive_floor(self) -> None:
        self.assertEqual(
            stage_worker_secrets.parse_retry_after("0"),
            stage_worker_secrets.MIN_RETRY_DELAY_SECONDS,
        )

    def test_huge_numeric_clamped_to_ceiling(self) -> None:
        self.assertEqual(
            stage_worker_secrets.parse_retry_after("99999"),
            stage_worker_secrets.MAX_RETRY_DELAY_SECONDS,
        )

    def test_negative_and_non_finite_return_none(self) -> None:
        for raw in ("-1", "-0.5", "nan", "inf", "-inf", "", "   ", None):
            with self.subTest(raw=raw):
                self.assertIsNone(stage_worker_secrets.parse_retry_after(raw))

    def test_valid_http_date(self) -> None:
        now = 1_700_000_000.0
        header = email.utils.formatdate(now + 4.0, usegmt=True)
        delay = stage_worker_secrets.parse_retry_after(header, now=now)
        self.assertIsNotNone(delay)
        self.assertAlmostEqual(delay, 4.0, places=3)

    def test_far_future_http_date_clamped_to_ceiling(self) -> None:
        now = 1_700_000_000.0
        header = email.utils.formatdate(now + 3600.0, usegmt=True)
        self.assertEqual(
            stage_worker_secrets.parse_retry_after(header, now=now),
            stage_worker_secrets.MAX_RETRY_DELAY_SECONDS,
        )

    def test_past_http_date_clamped_to_positive_floor(self) -> None:
        now = 1_700_000_000.0
        header = email.utils.formatdate(now - 60.0, usegmt=True)
        self.assertEqual(
            stage_worker_secrets.parse_retry_after(header, now=now),
            stage_worker_secrets.MIN_RETRY_DELAY_SECONDS,
        )

    def test_malformed_header_returns_none(self) -> None:
        self.assertIsNone(stage_worker_secrets.parse_retry_after("not-a-valid-header"))


class ComputeRetryDelayTests(unittest.TestCase):
    def test_honors_retry_after_and_adds_jitter(self) -> None:
        delay = stage_worker_secrets.compute_retry_delay(
            attempt=0,
            retry_after="2",
            jitter_fn=lambda lo, hi: 0.15,
        )
        self.assertAlmostEqual(delay, 2.15, places=6)

    def test_exponential_backoff_fallback_and_clamping(self) -> None:
        expected = [1.0, 2.0, 4.0, 8.0, 16.0, 30.0, 30.0]
        for attempt, want in enumerate(expected):
            with self.subTest(attempt=attempt):
                delay = stage_worker_secrets.compute_retry_delay(
                    attempt=attempt,
                    retry_after=None,
                    jitter_fn=lambda lo, hi: 0.0,
                )
                self.assertEqual(delay, want)

    def test_invalid_retry_after_falls_back_to_backoff(self) -> None:
        delay = stage_worker_secrets.compute_retry_delay(
            attempt=2,
            retry_after="garbage",
            jitter_fn=lambda lo, hi: 0.1,
        )
        self.assertAlmostEqual(delay, 4.1, places=6)

    def test_ceiling_caps_delay_including_jitter(self) -> None:
        delay = stage_worker_secrets.compute_retry_delay(
            attempt=0,
            retry_after="30",
            jitter_fn=lambda lo, hi: 0.25,
        )
        self.assertEqual(delay, stage_worker_secrets.MAX_RETRY_DELAY_SECONDS)

    def test_large_attempt_does_not_overflow(self) -> None:
        delay = stage_worker_secrets.compute_retry_delay(
            attempt=10_000,
            retry_after=None,
            jitter_fn=lambda lo, hi: 0.0,
        )
        self.assertEqual(delay, stage_worker_secrets.MAX_RETRY_DELAY_SECONDS)


class LoginRetryTests(unittest.TestCase):
    def test_retries_429_with_numeric_retry_after_and_succeeds(self) -> None:
        responses = [
            _make_http_error(429, retry_after="2"),
            _make_success_response("tok-123"),
        ]
        with (
            mock.patch.object(
                stage_worker_secrets.urllib.request, "urlopen", side_effect=responses
            ) as mock_urlopen,
            mock.patch.object(stage_worker_secrets.time, "sleep") as mock_sleep,
            mock.patch.object(
                stage_worker_secrets.random, "uniform", return_value=0.1
            ),
        ):
            token = stage_worker_secrets.login(
                "http://unbak-server:8080", "admin", "secret", attempts=5
            )

        self.assertEqual(token, b"tok-123")
        self.assertEqual(mock_urlopen.call_count, 2)
        mock_sleep.assert_called_once()
        self.assertAlmostEqual(mock_sleep.call_args[0][0], 2.1, places=6)

    def test_retries_429_with_missing_and_invalid_retry_after_using_backoff(
        self,
    ) -> None:
        responses = [
            _make_http_error(429, retry_after=None),
            _make_http_error(429, retry_after="invalid"),
            _make_http_error(429, retry_after="-5"),
            _make_success_response("tok-456"),
        ]
        with (
            mock.patch.object(
                stage_worker_secrets.urllib.request, "urlopen", side_effect=responses
            ) as mock_urlopen,
            mock.patch.object(stage_worker_secrets.time, "sleep") as mock_sleep,
            mock.patch.object(
                stage_worker_secrets.random, "uniform", return_value=0.05
            ),
        ):
            token = stage_worker_secrets.login(
                "http://unbak-server:8080", "admin", "secret", attempts=5
            )

        self.assertEqual(token, b"tok-456")
        self.assertEqual(mock_urlopen.call_count, 4)
        sleeps = [call.args[0] for call in mock_sleep.call_args_list]
        self.assertEqual(len(sleeps), 3)
        self.assertAlmostEqual(sleeps[0], 1.05, places=6)
        self.assertAlmostEqual(sleeps[1], 2.05, places=6)
        self.assertAlmostEqual(sleeps[2], 4.05, places=6)

    def test_exhausted_429_reports_http_429_and_skips_final_sleep(self) -> None:
        responses = [
            _make_http_error(429, retry_after="1"),
            _make_http_error(429, retry_after="1"),
            _make_http_error(429, retry_after="1"),
        ]
        with (
            mock.patch.object(
                stage_worker_secrets.urllib.request, "urlopen", side_effect=responses
            ) as mock_urlopen,
            mock.patch.object(stage_worker_secrets.time, "sleep") as mock_sleep,
            mock.patch.object(
                stage_worker_secrets.random, "uniform", return_value=0.0
            ),
        ):
            with self.assertRaises(SystemExit) as ctx:
                stage_worker_secrets.login(
                    "http://unbak-server:8080", "admin", "secret", attempts=3
                )

        self.assertIn("HTTP 429", str(ctx.exception))
        self.assertEqual(mock_urlopen.call_count, 3)
        self.assertEqual(mock_sleep.call_count, 2)

    def test_immediate_exit_on_400_and_401(self) -> None:
        for status in (400, 401):
            with self.subTest(status=status):
                with (
                    mock.patch.object(
                        stage_worker_secrets.urllib.request,
                        "urlopen",
                        side_effect=_make_http_error(status),
                    ) as mock_urlopen,
                    mock.patch.object(stage_worker_secrets.time, "sleep") as mock_sleep,
                ):
                    with self.assertRaises(SystemExit) as ctx:
                        stage_worker_secrets.login(
                            "http://unbak-server:8080", "admin", "secret", attempts=5
                        )

                self.assertIn(f"HTTP {status}", str(ctx.exception))
                self.assertEqual(mock_urlopen.call_count, 1)
                mock_sleep.assert_not_called()

    def test_preserves_5xx_and_network_error_retries(self) -> None:
        responses = [
            _make_http_error(503),
            urllib.error.URLError("connection refused"),
            _make_success_response("tok-789"),
        ]
        with (
            mock.patch.object(
                stage_worker_secrets.urllib.request, "urlopen", side_effect=responses
            ) as mock_urlopen,
            mock.patch.object(stage_worker_secrets.time, "sleep") as mock_sleep,
        ):
            token = stage_worker_secrets.login(
                "http://unbak-server:8080", "admin", "secret", attempts=5
            )

        self.assertEqual(token, b"tok-789")
        self.assertEqual(mock_urlopen.call_count, 3)
        self.assertEqual([call.args[0] for call in mock_sleep.call_args_list], [1.0, 1.0])


if __name__ == "__main__":
    unittest.main()
