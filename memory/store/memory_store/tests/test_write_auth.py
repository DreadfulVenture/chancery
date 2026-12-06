"""Write authentication (DV-268): the deployment's bearer token gates every
state-changing surface — the write tools on /mcp, /session-open whole-route,
and the capture queue's lines at drain. Reads stay open tokenless. A daemon
with no credential configured is fail-secure: every write refuses naming the
missing configuration, and a credential sent at one is still refused.

The lineage gate's behavior is unchanged for credentialed callers: the
credential decides deployment membership, and the same lineage refusals a
credentialed caller got before auth are the refusals it gets now.
"""

from __future__ import annotations

import contextlib
import io
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)) + "/../..")

from starlette.testclient import TestClient  # noqa: E402

import sandbox  # noqa: E402,F401 -- scratch-root guard, precedes the module constants below
from memory_store.server import daemon  # noqa: E402
from memory_store.server.daemon import (  # noqa: E402
    UNANCHORED_WRITE_MESSAGE,
    UNCONFIGURED_TOKEN_MESSAGE,
    DaemonState,
    build_app,
    drain_captures,
)
from memory_store.store import Store  # noqa: E402
from memory_store.sync import SyncClient  # noqa: E402
from test_daemon import DaemonFixture  # noqa: E402
from test_transport import MCP_HEADERS, tool_call, tool_payload  # noqa: E402

# The credential the credentialed fixtures send and expect: the suite's
# armed constant (conftest), which a deployment-style env value replaces.
AUTH_TOKEN = daemon.MEMORY_DAEMON_TOKEN
WRONG_TOKEN = "not-the-deployments-token"


def auth_error(response) -> str:
    """The refusal text from a typed tool-error result (DV-695): a refused
    call answers CallToolResult(isError=true) with the named reason, never
    a JSON-RPC error envelope — one protocol leg flattens a raised
    ToolError to a generic 'Internal server error'."""
    for line in response.text.splitlines():
        if line.startswith("data: "):
            envelope = json.loads(line[len("data: ") :])
            result = envelope["result"]
            assert result["isError"], f"expected a typed tool error, got: {result}"
            return result["content"][0]["text"]
    raise AssertionError(f"no JSON-RPC payload in response: {response.text!r}")


class CredentialedTransportTests(unittest.TestCase):
    """A token-carrying caller writes; a tokenless one reads and is refused
    on every state-changing call, named."""

    def setUp(self):
        self.fixture = DaemonFixture()
        self.client = TestClient(build_app(self.fixture.state))
        self.client.__enter__()
        self.addCleanup(self.client.__exit__, None, None, None)
        self.addCleanup(self.fixture.store.close)

    def _post(self, name, arguments, headers=MCP_HEADERS, url="/mcp?app=test"):
        return self.client.post(url, headers=headers, json=tool_call(name, arguments))

    def _write_refused(self, name, arguments, headers=MCP_HEADERS, url="/mcp?app=test"):
        response = self._post(name, arguments, headers=headers, url=url)
        self.assertEqual(response.status_code, 200)
        return auth_error(response)

    def test_a_write_without_the_credential_refuses_named(self):
        error = self._write_refused("memory_remember", {"content": "cold write", "source": "fact"})
        self.assertIn("refused: write access needs the deployment's credential", error)
        rows = self.fixture.store.conn.execute(
            "SELECT count(*) AS n FROM working_memory"
        ).fetchone()["n"]
        self.assertEqual(rows, 0)

    def test_a_write_with_the_bearer_header_lands(self):
        response = self._post(
            "memory_remember",
            {"content": "credentialed write", "source": "fact"},
            headers={**MCP_HEADERS, "authorization": f"Bearer {AUTH_TOKEN}"},
        )
        self.assertEqual(response.status_code, 200)
        written = tool_payload(response)
        row = self.fixture.store.conn.execute(
            "SELECT content FROM agent_memory WHERE id = ?", (written["id"],)
        ).fetchone()
        self.assertEqual(row["content"], "credentialed write")

    def test_a_write_with_the_token_query_parameter_lands(self):
        # Cursor's MCP entry is a plain URL and cannot add a header, so the
        # deployment writes the token into that URL.
        response = self._post(
            "memory_remember",
            {"content": "url-credentialed write", "source": "fact"},
            url=f"/mcp?app=test&token={AUTH_TOKEN}",
        )
        self.assertEqual(response.status_code, 200)
        self.assertTrue(tool_payload(response)["id"])

    def test_a_wrong_token_refuses_named(self):
        error = self._write_refused(
            "memory_remember",
            {"content": "forged write", "source": "fact"},
            headers={**MCP_HEADERS, "authorization": f"Bearer {WRONG_TOKEN}"},
        )
        self.assertIn("refused: write access needs the deployment's credential", error)

    def test_a_wrong_token_in_the_url_refuses_named(self):
        error = self._write_refused(
            "memory_remember",
            {"content": "forged url write", "source": "fact"},
            url=f"/mcp?app=test&token={WRONG_TOKEN}",
        )
        self.assertIn("refused: write access needs the deployment's credential", error)

    def test_a_token_carrying_reserved_characters_lands_from_its_encoded_url(self):
        # The URL is the credential's transport for URL-shaped clients, so
        # a deployment secret is allowed to hold & = % # and kin: the client
        # encodes it into the query string and the daemon reads the decoded
        # value back, so the check compares the credential, not its
        # encoding.
        secret = "d&=x%#z"
        state_token = self.fixture.state.write_token
        self.fixture.state.write_token = secret
        try:
            response = self._post(
                "memory_remember",
                {"content": "encoded-url write", "source": "fact"},
                url="/mcp?app=test&token=d%26%3Dx%25%23z",
            )
        finally:
            self.fixture.state.write_token = state_token
        self.assertEqual(response.status_code, 200)
        self.assertTrue(tool_payload(response)["id"])

    def test_the_write_surface_gates_wholesale(self):
        # One refusal per representative write: forget, a steering rule, and
        # the entity directory's observation write.
        for name, arguments in (
            ("memory_forget", {"table": "agent_memory", "id": "x"}),
            (
                "rule_codify",
                {
                    "situation": "s",
                    "statement": "r",
                    "grader": "agent",
                    "stance": "prescriptive",
                },
            ),
            ("entity_observe", {"entity": {"type": "name", "value": "someone"}}),
        ):
            with self.subTest(tool=name):
                error = self._write_refused(name, arguments)
                self.assertIn("refused: write access needs the deployment's credential", error)

    def test_rule_feedback_gates_at_the_token_layer(self):
        # The lineage gate stays open to grading (a grade needs no
        # conversation), but the grade writes a counter and ships over the
        # sync, so the token gate covers it: a tokenless caller forges no
        # grades onto any peer's rule confidence.
        error = self._write_refused("rule_feedback", {"id": "1", "signal": "confirm"})
        self.assertIn("refused: write access needs the deployment's credential", error)
        self.assertEqual(
            self.fixture.store.conn.execute("SELECT count(*) AS n FROM feedback_log").fetchone()[
                "n"
            ],
            0,
        )
        # A credentialed caller grades, and the grade lands with its
        # counter move. The enrollment (a steering write) still needs the
        # lineage gate's registered human conversation; the grade itself
        # needs only the credential — grading keeps its no-conversation
        # property at the lineage gate, exactly the layering the set's
        # comment states.
        self.fixture.store.get_or_create_session(
            "test-machine", "test", "conv-auth", initiator="human"
        )
        codified = self._post(
            "rule_codify",
            {
                "situation": "s",
                "statement": "r",
                "grader": "agent",
                "stance": "prescriptive",
                "conversation_id": "conv-auth",
            },
            headers={**MCP_HEADERS, "authorization": f"Bearer {AUTH_TOKEN}"},
        )
        rule_id = tool_payload(codified)["rule_id"]
        graded = self._post(
            "rule_feedback",
            {"id": str(rule_id), "signal": "confirm"},
            headers={**MCP_HEADERS, "authorization": f"Bearer {AUTH_TOKEN}"},
        )
        self.assertEqual(tool_payload(graded)["status"], "ok")
        row = self.fixture.store.conn.execute(
            "SELECT confirm_count FROM situational_rules WHERE id = ?", (rule_id,)
        ).fetchone()
        self.assertEqual(row["confirm_count"], 1.0)

    def test_reads_stay_open_tokenless(self):
        response = self._post("memory_recall", {"query": "anything"})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(tool_payload(response)["status"], "ok")
        listing = self._post("memory_list", {"limit": 5})
        self.assertEqual(tool_payload(listing)["status"], "ok")

    def test_the_lineage_gate_is_unchanged_for_a_credentialed_caller(self):
        # The caller holds the credential and still gets the lineage
        # refusal: an unregistered conversation steering with a rule label
        # is the gate's refusal, not the credential's.
        error = self._write_refused(
            "memory_remember",
            {"content": "steering write", "source": "rule"},
            headers={**MCP_HEADERS, "authorization": f"Bearer {AUTH_TOKEN}"},
        )
        self.assertIn(UNANCHORED_WRITE_MESSAGE.split("(")[0].strip(), error)
        # And a registered human conversation steering with the same label
        # lands, exactly as it did before auth.
        self.fixture.store.get_or_create_session(
            "test-machine", "test", "conv-auth", initiator="human"
        )
        response = self._post(
            "memory_remember",
            {
                "content": "human steering write",
                "source": "rule",
                "conversation_id": "conv-auth",
            },
            headers={**MCP_HEADERS, "authorization": f"Bearer {AUTH_TOKEN}"},
        )
        self.assertEqual(tool_payload(response)["status"], "ok")

    def test_the_telemetry_routes_stay_tokenless_on_purpose(self):
        # The carve-out the token gate's comment documents, pinned at the
        # HTTP level: /tool-moment and /compliance accept tokenless calls —
        # their writes are fail-open telemetry — while the state-changing
        # surfaces refuse the same tokenless caller. A future change that
        # gated those routes would break every client's tool-moment and
        # compliance legs, and this assert would catch it.
        moment = self.client.post(
            "/tool-moment",
            headers=MCP_HEADERS,
            json={
                "app": "opencode",
                "conversation_id": "c1",
                "cwd": "/tmp/anything",
                "event": {"kind": "command", "command": "ls"},
            },
        )
        self.assertEqual(moment.status_code, 200)
        self.assertEqual(moment.json()["deliveries"], [])
        compliance = self.client.post(
            "/compliance",
            headers=MCP_HEADERS,
            json={"type": "turn", "app": "opencode", "conversation_id": "c1"},
        )
        self.assertEqual(compliance.status_code, 200)
        self.assertEqual(compliance.json()["reminder"], "")
        write = self._post("memory_remember", {"content": "x", "source": "fact"})
        self.assertIn("refused: write access needs the deployment's credential", auth_error(write))
        opened = self.client.post(
            "/session-open",
            headers=MCP_HEADERS,
            json={"prompt": "anything", "workspace": "nowhere"},
        )
        self.assertEqual(opened.status_code, 403)

    def test_session_open_refuses_tokenless_and_lands_credentialed(self):
        refused = self.client.post(
            "/session-open",
            headers=MCP_HEADERS,
            json={"prompt": "anything", "workspace": "nowhere"},
        )
        self.assertEqual(refused.status_code, 403)
        self.assertIn(
            "refused: session registration needs the deployment's credential",
            refused.json()["error"],
        )
        landed = self.client.post(
            "/session-open",
            headers={**MCP_HEADERS, "authorization": f"Bearer {AUTH_TOKEN}"},
            json={"prompt": "anything", "workspace": "nowhere"},
        )
        self.assertEqual(landed.status_code, 200)
        self.assertIsNone(landed.json()["doc"])


class UnconfiguredFailSecureTests(unittest.TestCase):
    """A daemon with no credential configured refuses every write, even one
    that sends a token, and names the missing configuration."""

    def setUp(self):
        self.fixture = DaemonFixture()
        self.state = DaemonState(
            self.fixture.store,
            self.fixture.sync,
            "test-machine",
            floor_path=os.path.join(self.fixture.tmp, "floor.md"),
            write_token="",
        )
        self.client = TestClient(build_app(self.state))
        self.client.__enter__()
        self.addCleanup(self.client.__exit__, None, None, None)
        self.addCleanup(self.fixture.store.close)

    def test_a_write_refuses_naming_the_missing_configuration(self):
        response = self.client.post(
            "/mcp?app=test",
            headers=MCP_HEADERS,
            json=tool_call("memory_remember", {"content": "anything", "source": "fact"}),
        )
        self.assertIn(UNCONFIGURED_TOKEN_MESSAGE.split("(")[0].strip(), auth_error(response))

    def test_a_sent_credential_still_refuses(self):
        # The daemon has nothing to verify against, so a token at one is
        # still a refusal — sending it never becomes a bypass.
        response = self.client.post(
            "/mcp?app=test",
            headers={**MCP_HEADERS, "authorization": f"Bearer {AUTH_TOKEN}"},
            json=tool_call("memory_remember", {"content": "anything", "source": "fact"}),
        )
        self.assertIn(UNCONFIGURED_TOKEN_MESSAGE.split("(")[0].strip(), auth_error(response))

    def test_reads_stay_open(self):
        response = self.client.post(
            "/mcp?app=test",
            headers=MCP_HEADERS,
            json=tool_call("memory_recall", {"query": "anything"}),
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(tool_payload(response)["status"], "ok")

    def test_session_open_refuses_naming_the_missing_configuration(self):
        response = self.client.post(
            "/session-open",
            headers=MCP_HEADERS,
            json={"prompt": "anything", "workspace": "nowhere"},
        )
        self.assertEqual(response.status_code, 403)
        self.assertIn("MEMORY_DAEMON_TOKEN", response.json()["error"])


class CaptureQueueAuthTests(unittest.TestCase):
    """The queue file is the one surface a same-user process appends to
    directly: a line without the credential lands as nothing, named."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="auth-queue-test-")
        self.queue_dir = os.path.join(self.tmp, "queue")
        os.makedirs(self.queue_dir)
        self.store = Store(Path(self.tmp) / "memory.db")
        self.store.vec_available = False
        self.sync = SyncClient(
            self.store, "http://hub.invalid", "test-machine", queue_dir=self.queue_dir
        )
        self.addCleanup(self.store.close)

    def _queue(self, records):
        with open(os.path.join(self.queue_dir, "capture.jsonl"), "w", encoding="utf-8") as handle:
            for record in records:
                handle.write(json.dumps(record) + "\n")

    def _speech(self, conversation_id):
        return {
            "role": "user",
            "app": "test",
            "text": "[USER] a turn from a credentialed client",
            "cwd": self.tmp,
            "conversation_id": conversation_id,
            "ts": 100,
        }

    def _drain(self, write_token):
        with mock.patch.object(
            self.store, "embed", side_effect=lambda texts, origin=None: [[1.0] for _ in texts]
        ):
            return drain_captures(self.store, self.sync, self.queue_dir, write_token=write_token)

    def _rows(self):
        return self.store.conn.execute("SELECT count(*) AS n FROM working_memory").fetchone()["n"]

    def test_a_credentialed_line_lands(self):
        self._queue([{**self._speech("ses_auth1"), "token": AUTH_TOKEN}])
        self.assertEqual(self._drain(AUTH_TOKEN)["drained"], 1)
        self.assertEqual(self._rows(), 1)

    def test_a_line_without_the_credential_drops_named(self):
        self._queue([self._speech("ses_auth2")])
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            result = self._drain(AUTH_TOKEN)
        self.assertEqual(result["drained"], 0)
        self.assertEqual(self._rows(), 0)
        self.assertIn("no deployment credential", out.getvalue())

    def test_a_wrong_token_drops(self):
        self._queue([{**self._speech("ses_auth3"), "token": WRONG_TOKEN}])
        self.assertEqual(self._drain(AUTH_TOKEN)["drained"], 0)
        self.assertEqual(self._rows(), 0)

    def test_a_session_registration_without_the_credential_never_registers(self):
        self._queue(
            [
                {
                    "kind": "session",
                    "conversation_id": "ses_child",
                    "parent_conversation_id": "ses_top",
                    "cwd": self.tmp,
                    "app": "test",
                    "ts": 100,
                }
            ]
        )
        self.assertEqual(self._drain(AUTH_TOKEN)["drained"], 0)
        rows = self.store.conn.execute("SELECT count(*) AS n FROM session").fetchone()["n"]
        self.assertEqual(rows, 0)

    def test_an_unconfigured_daemon_drops_every_line_naming_the_configuration(self):
        self._queue([{**self._speech("ses_auth4"), "token": AUTH_TOKEN}])
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            result = self._drain("")
        self.assertEqual(result["drained"], 0)
        self.assertEqual(self._rows(), 0)
        self.assertIn("no MEMORY_DAEMON_TOKEN configured", out.getvalue())


if __name__ == "__main__":
    unittest.main()
