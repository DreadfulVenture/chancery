"""The memory domain's command tests: the remember/update/forget seam the
wire serves — write-time similarity warning (ADR 20260926-write-dedup),
budget surfacing, and the in-place correction contract."""

from __future__ import annotations

import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import sandbox  # noqa: E402,F401 -- scratch-root guard, precedes the module constants below
import harness
from memory_store.mcp_commands import ALL_COMMANDS
from memory_store.mcp_commands.command import ToolError
from memory_store.store import EMBEDDING_DIM, MAX_MEMORY_CHARS, Store
from memory_store.sync import SyncClient


def stub_repo(name, step="remote"):
    """Patch the resolution chain to a fixed verdict so tests don't touch
    the filesystem. The handlers resolve it from the memory module's
    namespace; the step rides along the way the real chain returns it."""
    return mock.patch(
        "memory_store.mcp_commands.memory.detect_project_resolution",
        return_value=(name, step),
    )


class RememberTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.store = Store(Path(self.tmp) / "t.db")
        self.h = harness.Harness(self.store, "testbox")

    def tearDown(self):
        self.store.close()

    def test_remember_compound_source(self):
        with stub_repo("example"):
            result = self.h.call(
                "memory_remember",
                app="test",
                content="deploy-dev enforces pr-<number> branch names",
                source="convention",
                cwd="/tmp/opencode/some-worktree",
            )
        self.assertEqual(result["source"], "convention")
        self.assertEqual(result["project"], "example")

    def test_remember_registers_the_session_with_the_resolution_type(self):
        # The tool-carried cwd is one of the two write paths that resolve a
        # session: the row it registers records HOW the project was
        # resolved, not only the name.
        with stub_repo("example", step="remote"):
            self.h.call(
                "memory_remember",
                app="test",
                conversation_id="ses_type1",
                content="a typed write",
                source="fact",
                cwd="/tmp/opencode/some-worktree",
            )
        got = self.store.conn.execute(
            "SELECT project, project_type FROM session WHERE client_conversation_id = 'ses_type1'"
        ).fetchone()
        self.assertEqual(got["project"], "example")
        self.assertEqual(got["project_type"], "repo")

    def test_remember_past_the_injection_budget_says_so(self):
        # Consolidating duplicates is what pushes rows over, and the loss
        # happens on every later recall rather than on this call.
        result = self.h.call("memory_remember", app="test", content="x" * 1500, source="insight")
        self.assertEqual(result["over_budget"], {"chars": 1500, "budget": MAX_MEMORY_CHARS})
        self.assertIn("drop the middle", result["hint"])

    def test_remember_within_budget_is_silent(self):
        result = self.h.call("memory_remember", app="test", content="x" * 900, source="insight")
        self.assertNotIn("over_budget", result)
        self.assertNotIn("hint", result)

    def test_remember_rejects_unknown_label(self):
        with self.assertRaises(ToolError):
            self.h.call("memory_remember", app="test", content="x", source="vibes")

    def test_a_remembered_row_moves_the_deliberate_watermark(self):
        """deliberate_writes counts rows newer than a watermark, and counts
        them of timestamp. An unstamped row is invisible there, so a writer
        keyed on the watermark would not see the row it asked for."""
        self.h.call("memory_remember", app="test", content="an earlier finding", source="insight")
        baseline = self.store.deliberate_writes()["watermark"]
        self.assertTrue(baseline, "a stored row has to move the watermark off empty")
        self.h.call("memory_remember", app="test", content="a durable finding", source="insight")
        after = self.store.deliberate_writes(baseline)
        self.assertEqual(after["count"], 1)
        self.assertGreater(after["watermark"], baseline)

    def test_forget_tombstoned_then_get_reports_tombstone(self):
        with stub_repo("example"):
            created = self.h.call("memory_remember", app="test", content="temp fact", source="fact")
        self.h.call("memory_forget", table="working_memory", id=created["id"])
        row = self.store.conn.execute(
            "SELECT 1 FROM working_memory WHERE id = ?", (created["id"],)
        ).fetchone()
        self.assertIsNone(row)
        result = self.h.call("memory_get", id=created["id"])
        self.assertFalse(result["found"])
        self.assertTrue(result["tombstoned"])

    def test_forget_reaches_memory_tables_only(self):
        """Each other domain removes its own rows (ADR
        20261110-commands-grouped-by-domain); the refusal points there."""
        for table, owner in (
            ("tool_rules", "tool_rule_remove"),
            ("situational_rules", "rule_forget"),
            ("persona_rules", "persona_update"),
        ):
            with self.subTest(table=table), self.assertRaisesRegex(ToolError, owner):
                self.h.call("memory_forget", table=table, id="1")
            self.assertFalse(self.store.is_tombstoned(table, "1"))
        with self.assertRaisesRegex(ToolError, "unsupported table"):
            self.h.call("memory_forget", table="session", id="1")

    def test_forget_schema_lists_the_memory_tables(self):
        command = next(c for c in ALL_COMMANDS if c.name == "memory_forget")
        self.assertEqual(
            command.json_schema()["properties"]["table"]["enum"],
            ["working_memory", "agent_memory", "episodic_memory"],
        )


class SimilarityWarningTests(unittest.TestCase):
    """Write-time similarity warning (ADR 20260926-write-dedup): warn-only,
    thatch-mirror. Stub vector space encodes marker words.

    Vector = counts over a fixed vocabulary padded to EMBEDDING_DIM so
    cosine is predictable: [deploy, commit, gateway, zebra]. The real vec0
    tables hold the pool (StoredVectorTests pattern): writes take the
    no-vec path (vec_available=False during the upsert), then the tables
    are seeded with stub-space vectors by hand and vec_available is flipped
    on for the scoring path."""

    VOCAB = ["deploy", "commit", "gateway", "zebra"]

    def _vec(self, text):
        low = text.lower()
        return [float(low.count(w)) for w in self.VOCAB] + [0.0] * (EMBEDDING_DIM - 4)

    def setUp(self):
        try:
            import sqlite_vec  # noqa: F401
        except ImportError:
            self.skipTest("sqlite_vec unavailable in this environment")
        # StoredVectorTests pattern: every embed below is stubbed, so this
        # suite needs vec0 but never the model. MEMORY_DISABLE_EMBEDDINGS
        # turns off both, so a hermetic run would skip the whole suite.
        self._embeddings_disabled = os.environ.pop("MEMORY_DISABLE_EMBEDDINGS", None)
        self.tmp = tempfile.mkdtemp()
        self.store = Store(Path(self.tmp) / "t.db")
        if not self.store.vec_available:
            self.skipTest("vec extension failed to load")
        self.h = harness.Harness(self.store, "testbox")
        with mock.patch.object(
            self.store,
            "embed",
            side_effect=lambda texts, origin=None: [self._vec(t) for t in texts],
        ):
            with stub_repo("example"):
                self.first = self.h.call(
                    "memory_remember",
                    app="test",
                    content="never deploy without the deploy word from the operator",
                    source="correction",
                )
            for row in self.store.conn.execute(
                "SELECT rowid, content FROM working_memory"
            ).fetchall():
                self.store._vec_delete("vec_working", row["rowid"])
                self.store._vec_insert("vec_working", row["rowid"], self._vec(row["content"]))

    def tearDown(self):
        self.store.close()
        if self._embeddings_disabled is not None:
            os.environ["MEMORY_DISABLE_EMBEDDINGS"] = self._embeddings_disabled

    def _remember(self, content, **kwargs):
        with mock.patch.object(
            self.store,
            "embed",
            side_effect=lambda texts, origin=None: [self._vec(t) for t in texts],
        ):
            with stub_repo("example"):
                return self.h.call("memory_remember", app="test", content=content, **kwargs)

    def test_warn_only_write_always_succeeds(self):
        result = self._remember(
            "never deploy without the deploy word from the operator, verbatim repeat",
            source="correction",
        )
        self.assertEqual(result["status"], "ok")
        self.assertNotEqual(result["id"], self.first["id"])
        self.assertTrue(result["similar_to"])
        self.assertEqual(result["similar_to"][0]["id"], self.first["id"])
        self.assertIn("hint", result)

    def test_fresh_content_gets_no_warning(self):
        result = self._remember("zebra photography is a hobby", source="fact")
        self.assertEqual(result["status"], "ok")
        self.assertEqual(result["similar_to"], [])
        self.assertNotIn("hint", result)

    def test_self_exclusion(self):
        # The exact same content re-remembered: similar_to must list the
        # OLD row, never the new one itself.
        result = self._remember("never deploy without the deploy word from the operator")
        for hit in result["similar_to"]:
            self.assertNotEqual(hit["id"], result["id"])

    def test_top_three_cap(self):
        for _ in range(4):
            self._remember(
                "never deploy without the deploy word from the operator, copy "
                + str(len(self.VOCAB)),
                source="correction",
            )
        result = self._remember(
            "never deploy without the deploy word from the operator, one more copy",
            source="correction",
        )
        self.assertEqual(len(result["similar_to"]), 3)

    def test_scores_sorted_strongest_first(self):
        result = self._remember(
            "never deploy without the deploy word from the operator, sorted check",
            source="correction",
        )
        scores = [hit["score"] for hit in result["similar_to"]]
        self.assertEqual(scores, sorted(scores, reverse=True))

    def test_hermetic_mode_returns_empty_without_exception(self):
        # Hermetic shape check: a store with vec off (as under
        # MEMORY_DISABLE_EMBEDDINGS) must return [] and not raise.
        tmp2 = tempfile.mkdtemp()
        with mock.patch.dict("os.environ", {"MEMORY_DISABLE_EMBEDDINGS": "1"}):
            hermetic = Store(Path(tmp2) / "h.db")
        try:
            h = harness.Harness(hermetic, "testbox")
            result = h.call("memory_remember", app="test", content="anything at all", source="fact")
            self.assertEqual(result["similar_to"], [])
        finally:
            hermetic.close()

    def test_regression_twelfth_duplicate_sees_the_cluster(self):
        # The ADR's regression anchor: the twelfth write of one boundary
        # sees previous writes flagged. (Top-3 of the whole cluster.)
        for i in range(11):
            self._remember(
                f"never deploy without the deploy word from the operator, take {i}",
                source="correction",
            )
        result = self._remember(
            "never deploy without the deploy word from the operator, final form",
            source="correction",
        )
        self.assertEqual(len(result["similar_to"]), 3)
        self.assertGreater(result["similar_to"][0]["score"], 0.85)

    def test_remember_check_hits_the_write_embed_via_cache(self):
        # The remember-check embed is a sha256 cache hit against the vector
        # the upsert just stored. Observable at the embedder boundary (below
        # store.embed's cache) — mocking store.embed would bypass the cache
        # (CachedEmbedTests pattern from test_nudge.py: real store.embed,
        # counting model underneath). The store-wide contract is pinned in
        # test_nudge; this pins the warning path's economics specifically:
        # one write, then the remember-check costs zero model inference.

        content = "never deploy without the deploy word from the operator"
        calls: list[str] = []

        class CountingEmbedder:
            def embed(self, texts, origin=None):
                lists = list(texts)
                calls.extend(lists)
                # Real fastembed yields numpy-like vectors (store.embed calls
                # .tolist()); returning plain lists mimics them closely
                # enough here, but store.embed calls .tolist() on each —
                # so wrap in a type that carries one.
                return [_ListVector(self._vec(t)) for t in lists]

        class _ListVector(list):
            def tolist(self):
                return list(self)

        embedder = CountingEmbedder()
        embedder._vec = self._vec

        with (
            mock.patch("fastembed.TextEmbedding", return_value=embedder),
            stub_repo("example"),
        ):
            self.h.call("memory_remember", app="test", content=content, source="correction")
        # Up to this point: upsert-capture + remember-check + pool — all
        # through the real store.embed with its cache. Distinct contents
        # infer once each; identical content must not reappear.
        self.assertEqual(calls.count(content), 1)
        # The second remember-check with identical content must be served
        # from the cache: no new model call for that text.
        self.h.call(
            "memory_remember", app="test", content=content + " verbatim repeat", source="correction"
        )
        # The new content differs, so it embeds once (upsert + check share
        # the cache); the OLD content is only ever seen if pool fallback
        # runs — the stored vector already exists, so it must not.
        self.assertEqual(calls.count(content), 1)


class UpdateTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.store = Store(Path(self.tmp) / "t.db")
        self.h = harness.Harness(self.store, "testbox")
        with stub_repo("example"):
            self.created = self.h.call(
                "memory_remember",
                app="test",
                content="The operator prefers branches prefixed with operator/",
                source="preference",
                importance=0.7,
                cwd="/tmp/opencode/some-worktree",
            )
        self.setup_session_id = self._row()["session_id"]

    def tearDown(self):
        self.store.close()

    def _row(self):
        return self.store.conn.execute(
            "SELECT * FROM agent_memory WHERE id = ?", (self.created["id"],)
        ).fetchone()

    def test_update_past_the_injection_budget_says_so(self):
        result = self.h.call("memory_update", id=self.created["id"], content="x" * 1500)
        self.assertEqual(result["over_budget"], {"chars": 1500, "budget": MAX_MEMORY_CHARS})
        self.assertIn("drop the middle", result["hint"])

    def test_update_within_budget_is_silent(self):
        result = self.h.call("memory_update", id=self.created["id"], content="x" * 900)
        self.assertNotIn("over_budget", result)
        self.assertNotIn("hint", result)

    def test_an_episodic_id_is_sent_to_forget_instead(self):
        """Recall hands out both tiers under one correction instruction, so
        this is the caller following it without reading the tier. A summary
        is not edited: the text would stop being what the turns produced."""
        self.store.upsert_episodic(
            {
                "id": "ep1",
                "content": "the user decided to ship it",
                "source": "sleep_consolidation",
                "summary_of": "ses_a",
            }
        )
        with self.assertRaises(ToolError) as refused:
            self.h.call("memory_update", id="ep1", content="the agent proposed shipping it")
        self.assertIn("episodic summary", str(refused.exception))
        self.assertIn("memory_forget", str(refused.exception))
        self.assertEqual(
            self.store.conn.execute(
                "SELECT content FROM episodic_memory WHERE id = 'ep1'"
            ).fetchone()["content"],
            "the user decided to ship it",
        )

    def test_an_id_in_neither_tier_still_says_not_found(self):
        with self.assertRaises(ToolError) as refused:
            self.h.call("memory_update", id="nope", content="x")
        self.assertIn("no working memory", str(refused.exception))

    def test_content_edit_keeps_the_id(self):
        result = self.h.call(
            "memory_update",
            id=self.created["id"],
            content="The operator prefers branches prefixed with operator/, lowercase",
        )
        self.assertEqual(result["id"], self.created["id"])
        self.assertEqual(
            self._row()["content"],
            "The operator prefers branches prefixed with operator/, lowercase",
        )
        self.assertEqual(
            self.store.conn.execute("SELECT COUNT(*) AS n FROM agent_memory").fetchone()["n"],
            1,
        )

    def test_edit_preserves_untouched_provenance(self):
        self.h.call("memory_update", id=self.created["id"], content="reworded")
        row = self._row()
        self.assertEqual(row["project"], "example")
        self.assertEqual(row["session_id"], self.setup_session_id)
        self.assertEqual(row["source"], "preference")
        self.assertEqual(row["importance"], 0.7)

    def test_field_only_edit_is_not_swallowed_as_a_replay(self):
        self.h.call("memory_update", id=self.created["id"], importance=0.9, veracity="stated")
        row = self._row()
        self.assertEqual(row["importance"], 0.9)
        self.assertEqual(row["veracity"], "stated")

    def test_relabel(self):
        self.h.call("memory_update", id=self.created["id"], source="convention")
        self.assertEqual(self._row()["source"], "convention")

    def test_rejects_unknown_label(self):
        with self.assertRaises(ToolError):
            self.h.call("memory_update", id=self.created["id"], source="vibes")

    def test_rejects_empty_content(self):
        with self.assertRaises(ToolError):
            self.h.call("memory_update", id=self.created["id"], content="   ")

    def test_rejects_empty_edit(self):
        with self.assertRaises(ToolError):
            self.h.call("memory_update", id=self.created["id"])

    def test_rejects_unknown_row(self):
        with self.assertRaises(ToolError):
            self.h.call("memory_update", id="mffff000000000000", content="x")

    def test_a_straggler_edit_ships_the_row_stamp(self):
        # The straggler route edits working_memory and emits a memory
        # record; the record carries the row's captured_by so a peer lands
        # the row owned instead of feeding the unowned pool (DV-210).
        self.store.conn.execute(
            """INSERT INTO working_memory
                   (id, content, source, timestamp, session_id, importance,
                    veracity, kind, project, origin, app, captured_by)
               VALUES ('mT1', 'stamped straggler', 'insight', '2026-01-01T00:00:00Z',
                       'default', 0.5, 'unknown', 'speech', 'example', 'deliberate',
                       'opencode', 'doyle')"""
        )
        self.store.conn.commit()
        queue_dir = Path(self.tmp) / "queue"
        sync = SyncClient(
            self.store,
            hub_url="http://127.0.0.1:9",
            machine_id="testbox",
            queue_dir=str(queue_dir),
        )
        straggler = harness.Harness(self.store, "testbox", sync=sync)
        straggler.call("memory_update", id="mT1", source="convention")
        record = json.loads((queue_dir / "outbound.jsonl").read_text(encoding="utf-8"))
        self.assertEqual(record["kind"], "memory")
        self.assertEqual(record["payload"]["captured_by"], "doyle")


if __name__ == "__main__":
    unittest.main()
