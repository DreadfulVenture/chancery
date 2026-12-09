"""The recall domain's command tests (ADR 20260926-recall-judged-rows):
judged rows only, elision at the injection budget, episodic
source_conversation; the raw transcript reachable via find_conversations
→ list(session_id) → get."""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from unittest import mock

import sandbox  # noqa: E402,F401 -- scratch-root guard, precedes the module constants below
import harness
from memory_store.mcp_commands.command import ToolError
from memory_store.store import Store


def stub_repo(name):
    """Patch the resolution chain to a fixed verdict so tests don't touch
    the filesystem. The handlers resolve it from the memory module's
    namespace; the step rides along the way the real chain returns it."""
    return mock.patch(
        "memory_store.mcp_commands.memory.detect_project_resolution",
        return_value=(name, "remote"),
    )


class GetTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.store = Store(Path(self.tmp) / "t.db")
        self.h = harness.Harness(self.store, "testbox")

    def tearDown(self):
        self.store.close()

    def _insert_episodic(self, content):
        self.store.conn.execute(
            """INSERT INTO episodic_memory
                   (id, content, source, timestamp, session_id, importance,
                    veracity, created_at, project, origin, app)
               VALUES ('ep17d6a30000test00', ?, 'summary',
                       '2026-09-19T00:00:00Z', 'default', 0.6, 'tool',
                       '2026-09-19 00:00:00', 'example', 'consolidated',
                       'memory-store')""",
            (content,),
        )
        self.store.conn.commit()

    def test_get_returns_full_deliberate_row(self):
        with stub_repo("example"):
            created = self.h.call(
                "memory_remember",
                app="test",
                content="deploy-dev branch rule",
                source="convention",
                importance=0.8,
                cwd="/tmp/opencode/some-worktree",
            )
        result = self.h.call("memory_get", id=created["id"])
        self.assertTrue(result["found"])
        self.assertEqual(result["table"], "agent_memory")
        record = result["record"]
        self.assertEqual(record["content"], "deploy-dev branch rule")
        self.assertEqual(record["source"], "convention")
        self.assertEqual(record["importance"], 0.8)
        self.assertEqual(record["project"], "example")

    def test_get_routes_episodic_by_prefix(self):
        self._insert_episodic("folder resembles the arc of a session")
        result = self.h.call("memory_get", id="ep17d6a30000test00")
        self.assertTrue(result["found"])
        self.assertEqual(result["table"], "episodic_memory")
        self.assertEqual(result["record"]["content"], "folder resembles the arc of a session")

    def test_get_table_override(self):
        with stub_repo("example"):
            created = self.h.call("memory_remember", app="test", content="x", source="fact")
        result = self.h.call("memory_get", id=created["id"], table="agent_memory")
        self.assertTrue(result["found"])

    def test_get_unknown_id_reports_not_found(self):
        result = self.h.call("memory_get", id="mffff000000000000")
        self.assertFalse(result["found"])
        self.assertFalse(result["tombstoned"])

    def test_get_rejects_missing_id_and_bad_table(self):
        with self.assertRaises(ToolError):
            self.h.call("memory_get")
        with self.assertRaises(ToolError):
            self.h.call("memory_get", id="m1", table="persona_rules")


class RecallContractTests(unittest.TestCase):
    """The recall tool contract (ADR 20260926-recall-judged-rows): judged
    rows only, elided at 1200, episodic source_conversation; raw transcript
    reachable via find_conversations → list(session_id) → get."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.store = Store(Path(self.tmp) / "t.db")
        self.h = harness.Harness(self.store, "testbox")

    def tearDown(self):
        self.store.close()

    def _capture(self, capture_id, content, session):
        self.store.upsert_capture(
            {"id": capture_id, "content": content, "source": f"cursor:example:{session}"}
        )

    def _deliberate(self, content, **kwargs):
        with stub_repo("example"):
            return self.h.call(
                "memory_remember", app="test", content=content, source="insight", **kwargs
            )

    def test_recall_elides_long_judged_rows(self):
        long_content = "gateway ownership ruling. " + "filler " * 2000
        self._deliberate(long_content)
        result = self.h.call("memory_recall", query="gateway ownership", limit=5)
        row = next(r for r in result["results"] if r["tier"] == "working")
        self.assertLessEqual(len(row["content"]), 1200 + len("…[truncated]…"))
        self.assertIn("…[truncated]…", row["content"])
        self.assertTrue(row["truncated"])

    def test_recall_short_rows_verbatim_no_flag(self):
        self._deliberate("gateway ownership settled")
        result = self.h.call("memory_recall", query="gateway ownership", limit=5)
        row = next(r for r in result["results"] if r["tier"] == "working")
        self.assertEqual(row["content"], "gateway ownership settled")
        self.assertNotIn("truncated", row)

    def test_recall_results_carry_no_capture_rows(self):
        self._capture("cx1", "[USER] gateway ownership debate", "ses_x")
        self._capture(
            "fx1", "[USER] <chat-history-summary> gateway ownership argued at length", "ses_x"
        )
        result = self.h.call("memory_recall", query="gateway ownership", limit=12)
        ids = {r["id"] for r in result["results"]}
        self.assertNotIn("cx1", ids)
        self.assertNotIn("fx1", ids)

    def test_recall_project_none_is_honest(self):
        self._deliberate("gateway ownership settled")
        result = self.h.call("memory_recall", query="gateway ownership", limit=5)
        self.assertIsNone(result["project"])


class FindConversationsTests(unittest.TestCase):
    """Per-session pointer discovery (ADR 20260926-recall-judged-rows):
    one pointer per conversation, matched_count ordering, no content rows."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.store = Store(Path(self.tmp) / "t.db")
        self.h = harness.Harness(self.store, "testbox")

    def tearDown(self):
        self.store.close()

    def _capture(self, capture_id, content, session):
        self.store.upsert_capture(
            {
                "id": capture_id,
                "content": content,
                "source": f"cursor:example:{session}",
                "session_id": session,
            }
        )

    def test_pointer_shape_and_ordering(self):
        self._capture("c1", "[USER] agenix env empty after edit", "ses_a")
        self._capture("c2", "[AGENT] agenix recovery command found", "ses_a")
        self._capture("c3", "[USER] agenix one more note", "ses_a")
        self._capture("c4", "[USER] agenix brief mention", "ses_b")
        result = self.h.call("memory_find_conversations", query="agenix")
        self.assertEqual(result["count"], 2)
        pointers = result["pointers"]
        self.assertEqual(pointers[0]["session_id"], "ses_a")
        self.assertEqual(pointers[0]["matched_count"], 3)
        self.assertEqual(pointers[1]["matched_count"], 1)
        self.assertEqual(pointers[0]["total_count"], 3)
        self.assertIn("preview", pointers[0])
        self.assertEqual(pointers[0]["tier"], "pointer")
        self.assertNotIn("content", pointers[0])

    def test_one_pointer_per_session_regardless_of_match_count(self):
        for n in range(10):
            self._capture(f"c{n}", f"[USER] agenix line {n}", "ses_a")
        result = self.h.call("memory_find_conversations", query="agenix")
        self.assertEqual(result["count"], 1)
        self.assertEqual(result["pointers"][0]["matched_count"], 10)

    def test_deliberate_rows_never_surface_as_pointers(self):
        with stub_repo("example"):
            self.h.call(
                "memory_remember", app="test", content="agenix lesson learned", source="insight"
            )
        result = self.h.call("memory_find_conversations", query="agenix")
        self.assertEqual(result["count"], 0)

    def test_preview_is_the_best_matching_turn_not_the_longest(self):
        # The ADR specifies "preview of the best-matching turn". A long turn
        # that mentions the term once must not displace a short turn that is
        # about it.
        self._capture("c1", "[USER] agenix agenix agenix", "ses_a")
        self._capture(
            "c2", "[AGENT] agenix came up once " + "unrelated padding words " * 20, "ses_a"
        )
        pointer = self.h.call("memory_find_conversations", query="agenix")["pointers"][0]
        self.assertTrue(pointer["preview"].startswith("[USER] agenix agenix agenix"))

    def test_fork_summary_sessions_surface_as_previews(self):
        long = "[USER] <chat-history-summary> " + "agenix " * 3000
        self._capture("f1", long, "ses_f")
        result = self.h.call("memory_find_conversations", query="agenix")
        pointer = result["pointers"][0]
        self.assertEqual(pointer["session_id"], "ses_f")
        self.assertLessEqual(len(pointer["preview"]), 120)

    def test_forgotten_rows_drop_the_pointer(self):
        self._capture("c1", "[USER] agenix env empty after edit", "ses_a")
        self.assertTrue(self.h.call("memory_find_conversations", query="agenix")["pointers"])
        self.h.call("memory_forget", table="working_memory", id="c1")
        result = self.h.call("memory_find_conversations", query="agenix")
        self.assertEqual(result["count"], 0)

    def test_empty_result_is_silence(self):
        self._capture("c1", "[USER] unrelated topic entirely", "ses_a")
        result = self.h.call("memory_find_conversations", query="agenix")
        self.assertEqual(result["count"], 0)
        self.assertEqual(result["pointers"], [])


class ListTests(unittest.TestCase):
    """memory_list: judged-tier default view, session drill-down (with
    deliberate rows), episodic reverse mode, metadata-only shape."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.store = Store(Path(self.tmp) / "t.db")
        self.h = harness.Harness(self.store, "testbox")

    def tearDown(self):
        self.store.close()

    def _capture(self, capture_id, content, session, kind="speech"):
        self.store.upsert_capture(
            {
                "id": capture_id,
                "content": content,
                "source": f"cursor:example:{session}",
                "session_id": session,
                "kind": kind,
            }
        )

    def _deliberate(self, content, **kwargs):
        with stub_repo("example"):
            return self.h.call(
                "memory_remember", app="test", content=content, source="insight", **kwargs
            )

    def test_default_view_excludes_captures(self):
        self._capture("c1", "[USER] capture turn", "ses_a")
        deliberate = self._deliberate("deliberate memory")
        result = self.h.call("memory_list")
        ids = {r["id"] for r in result["rows"]}
        self.assertEqual(ids, {deliberate["id"]})

    def test_explicit_origin_reaches_the_capture_tier(self):
        # The default view's deliberate-only clause must not AND with an
        # origin the caller named: that contradicts itself and returns [].
        self._capture("c1", "[USER] capture turn", "ses_a")
        self._deliberate("deliberate memory")
        ids = {r["id"] for r in self.h.call("memory_list", origin="capture")["rows"]}
        self.assertEqual(ids, {"c1"})

    def test_session_mode_returns_conversation_chronologically(self):
        self._capture("c1", "[USER] first turn", "ses_a")
        self._capture("c2", "[AGENT] second turn", "ses_a")
        deliberate = self._deliberate("note written during the session", conversation_id="ses_a")
        self._capture("c3", "[USER] third turn", "ses_a")
        # The working drill is the conversation's captured turns; the
        # deliberate note lives in agent_memory under the same
        # conversation, reached through the provenance drill.
        result = self.h.call("memory_list", session_id="ses_a")
        ids = [r["id"] for r in result["rows"]]
        self.assertEqual(len(ids), 3)
        self.assertIn("c1", ids)
        self.assertIn("c3", ids)
        agent_rows = self.h.call("memory_list", table="agent_memory", session_id="ses_a")["rows"]
        self.assertEqual([r["id"] for r in agent_rows], [deliberate["id"]])

    def test_session_mode_excludes_other_sessions(self):
        self._capture("c1", "[USER] turn in a", "ses_a")
        self._capture("c2", "[USER] turn in b", "ses_b")
        result = self.h.call("memory_list", session_id="ses_a")
        ids = [r["id"] for r in result["rows"]]
        self.assertIn("c1", ids)
        self.assertNotIn("c2", ids)

    def test_episodic_reverse_mode_by_summary_of(self):
        self.store.upsert_episodic(
            {
                "id": "ep1",
                "content": "summary of ses_a",
                "source": "hub",
                "summary_of": "ses_a",
            }
        )
        self.store.upsert_episodic(
            {
                "id": "ep2",
                "content": "summary of ses_b",
                "source": "hub",
                "summary_of": "ses_b",
            }
        )
        result = self.h.call("memory_list", table="episodic_memory", session_id="ses_a")
        ids = [r["id"] for r in result["rows"]]
        self.assertIn("ep1", ids)
        self.assertNotIn("ep2", ids)

    def test_metadata_shape_no_content(self):
        self._deliberate("check before write")
        row = self.h.call("memory_list")["rows"][0]
        self.assertNotIn("content", row)
        for field in (
            "id",
            "source",
            "tier",
            "project",
            "origin",
            "app",
            "kind",
            "timestamp",
            "importance",
            "veracity",
            "length",
            "preview",
        ):
            self.assertIn(field, row)
        self.assertEqual(row["preview"], "check before write")

    def test_limit_respected(self):
        for n in range(4):
            self._deliberate(f"memory number {n}")
        self.assertEqual(len(self.h.call("memory_list", limit=2)["rows"]), 2)

    def test_filter_by_repo(self):
        self._deliberate("in-repo memory")
        with stub_repo("example"):
            self._deliberate("example memory", cwd="/tmp/opencode/some-worktree")
        with stub_repo("other"):
            self.h.call(
                "memory_remember",
                app="test",
                content="other-repo memory",
                source="insight",
                cwd="/tmp/elsewhere",
            )
        result = self.h.call("memory_list", project="other")
        self.assertEqual([r["project"] for r in result["rows"]], ["other"])
        self.assertEqual([r["origin"] for r in result["rows"]], ["deliberate"])

    def test_drill_down_end_to_end_reachability(self):
        """The full chain from the ADR: summary → its conversation's turns →
        one turn's full text."""
        self._capture("c1", "[USER] the full agenix lesson text", "ses_a")
        self.store.upsert_episodic(
            {
                "id": "ep1",
                "content": "summary mentioning agenix",
                "source": "hub",
                "summary_of": "ses_a",
            }
        )
        summary = self.h.call("memory_get", id="ep1")["record"]
        self.assertEqual(summary["summary_of"], "ses_a")
        turns = self.h.call("memory_list", session_id=summary["summary_of"])["rows"]
        self.assertEqual([r["id"] for r in turns], ["c1"])
        full = self.h.call("memory_get", id=turns[0]["id"])
        self.assertEqual(full["record"]["content"], "[USER] the full agenix lesson text")


if __name__ == "__main__":
    unittest.main()
