"""Tests for the hub consolidation loop: claim/release, exclusion, alarm."""

from __future__ import annotations

import contextlib
import io
import json
import tempfile
import time
import unittest
import os
import urllib.error
from unittest import mock
from pathlib import Path

import sandbox  # noqa: E402,F401 -- scratch-root guard, precedes the module constants below
from memory_store.consolidation.consolidation import (
    LLMOutputCapped,
    LLMPinRefused,
    SLEEP_PROMPT,
    consolidate_group,
    next_consolidation_group,
    pending_backlog,
    stamped,
    summarize_via_llm,
)
from memory_store.store import Store


def always_summarize(lines, source):
    return f"Summary of {len(lines)} turns about {lines[0][:30]}."


def never_summarize(lines, source):
    return None


class ConsolidationTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.store = Store(Path(self.tmp) / "h.db")
        self.store.upsert_capture(
            {
                "id": "s1",
                "content": "[USER] we decided gateway ownership",
                "source": "",
                "kind": "speech",
                "session_id": "ses_a",
                "project": "example",
                "origin": "capture",
                "app": "opencode",
            }
        )
        self.store.upsert_capture(
            {
                "id": "s2",
                "content": "[AGENT] the drop-in owns the overrides",
                "source": "",
                "kind": "speech",
                "session_id": "ses_a",
                "project": "example",
                "origin": "capture",
                "app": "opencode",
            }
        )
        self.store.upsert_capture(
            {
                "id": "x1",
                "content": "[USER] <chat-history-summary> nested content",
                "source": "",
                "kind": "fork_summary",
                "session_id": "ses_c",
                "project": "example",
                "origin": "capture",
                "app": "opencode",
            }
        )
        self.store.upsert_capture(
            {
                "id": "x2",
                "content": "[USER] boot log wall [ OK ]",
                "source": "",
                "kind": "exhibit",
                "session_id": "ses_d",
                "project": "example",
                "origin": "capture",
                "app": "opencode",
            }
        )

    def tearDown(self):
        self.store.close()

    def test_grouping_excludes_non_speech(self):
        groups = next_consolidation_group(self.store)
        self.assertEqual(list(groups), ["ses_a"])
        self.assertEqual(groups["ses_a"], ["s1", "s2"])

    def test_consolidate_writes_episodic_and_marks(self):
        result = consolidate_group(self.store, "ses_a", ["s1", "s2"], summarizer=always_summarize)
        self.assertEqual(result["status"], "ok")
        marked = self.store.conn.execute(
            """SELECT consolidated_at, consolidation_claimed_at FROM working_memory
               WHERE id = 's1'"""
        ).fetchone()
        self.assertIsNotNone(marked["consolidated_at"])
        self.assertIsNotNone(marked["consolidation_claimed_at"])
        episodic = self.store.conn.execute("SELECT COUNT(*) AS n FROM episodic_memory").fetchone()[
            "n"
        ]
        self.assertEqual(episodic, 1)
        # Provenance columns: the summary names its producer and carries the
        # structured source-conversation link (summary_of).
        ep = self.store.conn.execute(
            """SELECT project, origin, app, summary_of FROM episodic_memory LIMIT 1"""
        ).fetchone()
        self.assertEqual(ep["project"], "example")
        self.assertEqual(ep["origin"], "consolidated")
        self.assertEqual(ep["app"], "memory-store")
        self.assertEqual(ep["summary_of"], "ses_a")
        self.assertEqual(
            self.store.conn.execute(
                "SELECT consolidator_version FROM working_memory WHERE id = 's1'"
            ).fetchone()["consolidator_version"],
            "",
        )

    def test_the_times_written_are_utc_as_the_z_claims(self):
        """The summary's own timestamp is the only record of when the
        conversation it covers happened, and it is written with a Z."""
        original = os.environ.get("TZ")
        os.environ["TZ"] = "America/New_York"
        time.tzset()
        try:
            before = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
            consolidate_group(self.store, "ses_a", ["s1", "s2"], summarizer=always_summarize)
            after = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        finally:
            if original is None:
                del os.environ["TZ"]
            else:
                os.environ["TZ"] = original
            time.tzset()
        stamped = self.store.conn.execute(
            "SELECT timestamp FROM episodic_memory LIMIT 1"
        ).fetchone()["timestamp"]
        claimed = self.store.conn.execute(
            "SELECT consolidated_at FROM working_memory WHERE id = 's1'"
        ).fetchone()["consolidated_at"]
        self.assertTrue(before <= stamped <= after, f"{stamped} not in [{before}, {after}]")
        self.assertTrue(before <= claimed <= after, f"{claimed} not in [{before}, {after}]")

    def test_claim_records_consolidator_version(self):
        result = consolidate_group(
            self.store,
            "ses_a",
            ["s1", "s2"],
            consolidator_version="rev:abc123",
            summarizer=always_summarize,
        )
        self.assertEqual(result["status"], "ok")
        claimed = self.store.conn.execute(
            "SELECT consolidator_version FROM working_memory WHERE id = 's1'"
        ).fetchone()
        self.assertEqual(claimed["consolidator_version"], "rev:abc123")
        self.assertEqual(result["episodic"]["metadata"]["consolidator_version"], "rev:abc123")

    def test_owner_selector_ignores_other_hosts(self):
        self.store.conn.execute(
            "UPDATE working_memory SET captured_by = 'host-a' WHERE id IN ('s1', 's2')"
        )
        self.assertEqual(next_consolidation_group(self.store, captured_by="host-b"), {})
        self.assertEqual(
            list(next_consolidation_group(self.store, captured_by="host-a")), ["ses_a"]
        )

    def test_failure_releases_claim(self):
        result = consolidate_group(self.store, "ses_a", ["s1", "s2"], summarizer=never_summarize)
        self.assertEqual(result["status"], "released")
        self.assertEqual(result["reason"], "llm-unavailable")
        rows = self.store.conn.execute(
            """SELECT consolidated_at, consolidation_claimed_at FROM working_memory
               WHERE id IN ('s1','s2')"""
        ).fetchall()
        for row in rows:
            self.assertIsNone(row["consolidated_at"])
            self.assertIsNone(row["consolidation_claimed_at"])
        # Retry succeeds once the LLM returns.
        retry = consolidate_group(self.store, "ses_a", ["s1", "s2"], summarizer=always_summarize)
        self.assertEqual(retry["status"], "ok")

    def test_released_rows_stay_in_backlog(self):
        consolidate_group(self.store, "ses_a", ["s1", "s2"], summarizer=never_summarize)
        self.assertEqual(pending_backlog(self.store), 2)

    def test_backlog_excludes_non_speech_and_consolidated(self):
        self.assertEqual(pending_backlog(self.store), 2)
        consolidate_group(self.store, "ses_a", ["s1", "s2"], summarizer=always_summarize)
        self.assertEqual(pending_backlog(self.store), 0)

    def test_backlog_with_an_empty_string_scope_scopes_the_count(self):
        # An empty string is a real scope — the caller named one
        # conversation whose id is "" — so the clause keys on
        # `is not None`, never truthiness: a truthy test would answer an
        # empty-string scope with the global backlog (review 267, count 3).
        self.assertEqual(pending_backlog(self.store, "ses_a"), 2)
        self.assertEqual(pending_backlog(self.store, ""), 0)
        self.assertEqual(pending_backlog(self.store), 2)

    def test_double_claim_is_contested(self):
        first = consolidate_group(self.store, "ses_a", ["s1", "s2"], summarizer=always_summarize)
        self.assertEqual(first["status"], "ok")
        again = consolidate_group(self.store, "ses_a", ["s1", "s2"], summarizer=always_summarize)
        self.assertIn(again["status"], ("contested", "empty"))

    def test_capped_summarizer_releases_the_group(self):
        """A cut response is a failed attempt: the group releases and the
        rows stay retryable, with nothing written as content."""

        def capped(lines, source):
            raise LLMOutputCapped("cut at the ceiling")

        result = consolidate_group(self.store, "ses_a", ["s1", "s2"], summarizer=capped)
        self.assertEqual(result["status"], "released")
        self.assertEqual(result["reason"], "llm-error")
        rows = self.store.conn.execute(
            "SELECT consolidated_at, consolidation_claimed_at FROM working_memory WHERE id = 's1'"
        ).fetchone()
        self.assertIsNone(rows["consolidated_at"])
        self.assertIsNone(rows["consolidation_claimed_at"])


class SummarizerEnvTests(unittest.TestCase):
    def test_prompt_caps_summary_length(self):
        self.assertIn("Keep each summary under 1200 characters.", SLEEP_PROMPT)

    def test_missing_config_returns_none(self):
        import os

        saved = (
            os.environ.pop("MEMORY_LLM_BASE_URL", None),
            os.environ.pop("MEMORY_LLM_MODEL", None),
        )
        try:
            self.assertIsNone(summarize_via_llm(["line"], "src"))
        finally:
            for key, value in zip(("MEMORY_LLM_BASE_URL", "MEMORY_LLM_MODEL"), saved, strict=True):
                if value is not None:
                    os.environ[key] = value

    def test_llm_proxy_key_adds_bearer_header(self):
        response = mock.MagicMock()
        response.read.return_value = b'{"choices":[{"message":{"content":"summary"}}]}'
        context = mock.MagicMock()
        context.__enter__.return_value = response
        with (
            mock.patch.dict(
                os.environ,
                {
                    "MEMORY_LLM_BASE_URL": "https://llm.example/v1",
                    "MEMORY_LLM_MODEL": "hindsight",
                    "LLM_PROXY_API_KEY": "test-key",
                },
                clear=False,
            ),
            mock.patch("urllib.request.urlopen", return_value=context) as urlopen,
        ):
            self.assertEqual(summarize_via_llm(["line"], "src"), "summary")
        self.assertEqual(urlopen.call_args.args[0].get_header("Authorization"), "Bearer test-key")


class RoutePinTests(unittest.TestCase):
    """DV-241's route pins: reasoning behavior and an output ceiling ride
    every request unless the deployment's empty knob value unsets one; a
    route that refuses a pin fails the call named, and a response cut at
    the ceiling is a failed attempt."""

    def setUp(self):
        self.env = mock.patch.dict(
            os.environ,
            {
                "MEMORY_LLM_BASE_URL": "https://llm.example/v1",
                "MEMORY_LLM_MODEL": "hindsight",
            },
            clear=False,
        )
        self.env.start()
        self.addCleanup(self.env.stop)

    @staticmethod
    def _response(payload: bytes):
        response = mock.MagicMock()
        response.read.return_value = payload
        context = mock.MagicMock()
        context.__enter__.return_value = response
        return context

    @staticmethod
    def _http_error(status: int, body: bytes) -> urllib.error.HTTPError:
        return urllib.error.HTTPError(
            "https://llm.example/v1/chat/completions",
            status,
            "Bad Request",
            {},
            io.BytesIO(body),
        )

    def _urlopen_error(self, status: int, body: bytes):
        """Install a urlopen mock that raises the given HTTPError, the
        shape a route's refusal arrives in."""

        def refuse(*args, **kwargs):
            raise self._http_error(status, body)

        return self._urlopen(refuse)

    def _urlopen_ok(self):
        return self._urlopen(lambda *args, **kwargs: self._response(self._ok_response()))

    def _urlopen(self, effect):
        patcher = mock.patch("urllib.request.urlopen", side_effect=effect)
        urlopen = patcher.start()
        self.addCleanup(patcher.stop)
        return urlopen

    @staticmethod
    def _ok_response(content: str = "summary") -> bytes:
        choice = {"message": {"content": content}, "finish_reason": "stop"}
        return json.dumps({"choices": [choice]}).encode()

    @staticmethod
    def _request_body(urlopen) -> dict:
        request = urlopen.call_args.args[0]
        return json.loads(request.data)

    @contextlib.contextmanager
    def _stdout(self):
        captured = io.StringIO()
        with contextlib.redirect_stdout(captured):
            yield captured

    def test_pins_ride_the_request(self):
        urlopen = self._urlopen(lambda *args, **kwargs: self._response(self._ok_response()))
        self.assertEqual(summarize_via_llm(["line"], "src"), "summary")
        body = self._request_body(urlopen)
        self.assertEqual(body["reasoning_effort"], "none")
        self.assertEqual(body["max_tokens"], 8192)
        self.assertEqual(body["temperature"], 0.2)

    def test_knobs_override_the_defaults(self):
        with mock.patch.dict(
            os.environ,
            {"MEMORY_LLM_MAX_TOKENS": "4096", "MEMORY_LLM_REASONING_EFFORT": "low"},
        ):
            urlopen = self._urlopen(lambda *args, **kwargs: self._response(self._ok_response()))
            self.assertEqual(summarize_via_llm(["line"], "src"), "summary")
        body = self._request_body(urlopen)
        self.assertEqual(body["max_tokens"], 4096)
        self.assertEqual(body["reasoning_effort"], "low")

    def test_blank_knob_is_the_operators_explicit_unset(self):
        with mock.patch.dict(os.environ, {"MEMORY_LLM_REASONING_EFFORT": "   "}):
            urlopen = self._urlopen(lambda *args, **kwargs: self._response(self._ok_response()))
            self.assertEqual(summarize_via_llm(["line"], "src"), "summary")
        body = self._request_body(urlopen)
        self.assertNotIn("reasoning_effort", body)
        self.assertEqual(body["max_tokens"], 8192)

    def test_blank_ceiling_is_the_operators_explicit_unset(self):
        with mock.patch.dict(os.environ, {"MEMORY_LLM_MAX_TOKENS": ""}):
            urlopen = self._urlopen(lambda *args, **kwargs: self._response(self._ok_response()))
            self.assertEqual(summarize_via_llm(["line"], "src"), "summary")
        body = self._request_body(urlopen)
        self.assertNotIn("max_tokens", body)
        self.assertEqual(body["reasoning_effort"], "none")

    def test_length_cut_without_a_pinned_ceiling_still_fails(self):
        payload = json.dumps(
            {"choices": [{"message": {"content": "partial"}, "finish_reason": "length"}]}
        ).encode()

        def capped(*args, **kwargs):
            return self._response(payload)

        with mock.patch.dict(os.environ, {"MEMORY_LLM_MAX_TOKENS": ""}):
            self._urlopen(capped)
            with self.assertRaises(LLMOutputCapped):
                summarize_via_llm(["line"], "src")

    def test_malformed_ceiling_falls_back_loudly(self):
        with self._stdout() as captured:
            with mock.patch.dict(os.environ, {"MEMORY_LLM_MAX_TOKENS": "vast"}):
                urlopen = self._urlopen(lambda *args, **kwargs: self._response(self._ok_response()))
                self.assertEqual(summarize_via_llm(["line"], "src"), "summary")
        body = self._request_body(urlopen)
        self.assertEqual(body["max_tokens"], 8192)
        self.assertIn("MEMORY_LLM_MAX_TOKENS='vast' ignored", captured.getvalue())

    def test_below_floor_ceiling_falls_back(self):
        with mock.patch.dict(os.environ, {"MEMORY_LLM_MAX_TOKENS": "512"}):
            urlopen = self._urlopen(lambda *args, **kwargs: self._response(self._ok_response()))
            self.assertEqual(summarize_via_llm(["line"], "src"), "summary")
        self.assertEqual(self._request_body(urlopen)["max_tokens"], 8192)

    def test_extra_body_revalues_pins_last(self):
        with mock.patch.dict(
            os.environ,
            {"MEMORY_LLM_EXTRA_BODY": '{"reasoning_effort": "low", "max_tokens": 2048}'},
        ):
            urlopen = self._urlopen(lambda *args, **kwargs: self._response(self._ok_response()))
            self.assertEqual(summarize_via_llm(["line"], "src"), "summary")
        body = self._request_body(urlopen)
        self.assertEqual(body["reasoning_effort"], "low")
        self.assertEqual(body["max_tokens"], 2048)

    def test_length_cut_is_a_failed_attempt(self):
        payload = json.dumps(
            {"choices": [{"message": {"content": "partial"}, "finish_reason": "length"}]}
        ).encode()
        self._urlopen(lambda *args, **kwargs: self._response(payload))
        with self.assertRaises(LLMOutputCapped) as raised:
            summarize_via_llm(["line"], "src")
        self.assertIn("ceiling", str(raised.exception))
        self.assertIn("hindsight", str(raised.exception))

    def test_pin_refusal_fails_named_and_never_resends(self):
        urlopen = self._urlopen_error(400, b'{"error": "unsupported parameter reasoning_effort"}')
        with self.assertRaises(LLMPinRefused) as raised:
            summarize_via_llm(["line"], "src")
        message = str(raised.exception)
        self.assertIn("reasoning_effort", message)
        self.assertIn("https://llm.example/v1", message)
        self.assertIn("hindsight", message)
        self.assertEqual(urlopen.call_count, 1)

    def test_max_tokens_refusal_fails_named(self):
        self._urlopen_error(400, b'{"error": "max_tokens is unsupported by this route"}')
        with self.assertRaises(LLMPinRefused) as raised:
            summarize_via_llm(["line"], "src")
        self.assertIn("max_tokens", str(raised.exception))

    def test_effort_value_complaint_takes_the_ordinary_path(self):
        self._urlopen_error(400, b'{"error": "reasoning_effort must be one of low, medium, high"}')
        with self.assertRaises(urllib.error.HTTPError):
            summarize_via_llm(["line"], "src")

    def test_pinless_4xx_takes_the_ordinary_path(self):
        self._urlopen_error(403, b'{"error": "unknown api key"}')
        with self.assertRaises(urllib.error.HTTPError):
            summarize_via_llm(["line"], "src")

    def test_the_failure_line_self_stamps(self):
        # The llm-outcome lines self-stamp at write (DV-252): the daemon's
        # log file stamps nothing, so time-windowed questions need the
        # stamp to ride the line itself.
        def timeout(*args, **kwargs):
            raise TimeoutError("the call timed out")

        self._urlopen(timeout)
        with self._stdout() as captured:
            with self.assertRaises(TimeoutError):
                summarize_via_llm(["line"], "src")
        line = captured.getvalue().splitlines()[0]
        self.assertRegex(line, r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z consolidation LLM")
        self.assertIn("LLM request failed", line)

    def test_the_stamp_shape(self):
        # Stamp first, message after: lifetime greps for the message text
        # keep matching with the prefix in place.
        line = stamped("kb build failed (proj): TimeoutError()")
        self.assertRegex(line, r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z ")
        self.assertTrue(line.endswith("kb build failed (proj): TimeoutError()"))


if __name__ == "__main__":
    unittest.main()
