"""The dedup domain's command tests: the store-tending cycle — duplicate
discovery over the deliberate pool and the verdicts that stop a pair
re-flagging (ADR 20260926-write-dedup companion)."""

from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import sandbox  # noqa: E402,F401 -- scratch-root guard, precedes the module constants below
import harness
from memory_store.mcp_commands.command import ToolError
from memory_store.store import EMBEDDING_DIM, Store


def stub_repo(name):
    """Patch the resolution chain to a fixed verdict so tests don't touch
    the filesystem. The handlers resolve it from the memory module's
    namespace; the step rides along the way the real chain returns it."""
    return mock.patch(
        "memory_store.mcp_commands.memory.detect_project_resolution",
        return_value=(name, "remote"),
    )


class DedupCycleTests(unittest.TestCase):
    """find_duplicates + verdicts (ADR 20260926-write-dedup companion).

    Same seeding pattern as the similarity-warning tests: writes take the
    no-vec path, then vec0 tables are seeded with stub vectors and flipped
    on."""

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

    def tearDown(self):
        self.store.close()
        if self._embeddings_disabled is not None:
            os.environ["MEMORY_DISABLE_EMBEDDINGS"] = self._embeddings_disabled

    def _stub_embed(self):
        """Every write in this suite goes through here: an unstubbed one
        builds the real model, which downloads on a cold cache."""
        return mock.patch.object(
            self.store,
            "embed",
            side_effect=lambda texts, origin=None: [self._vec(t) for t in texts],
        )

    def _remember(self, content, source="correction"):
        with self._stub_embed():
            with stub_repo("example"):
                result = self.h.call("memory_remember", app="test", content=content, source=source)
        # Seed the new row's vector by hand, replacing whatever the write
        # path stored (full mode embeds for real; the stub space must win).
        with self._stub_embed():
            row = self.store.conn.execute(
                "SELECT rowid FROM agent_memory WHERE id = ?", (result["id"],)
            ).fetchone()
            self.store._vec_delete("vec_agent", row["rowid"])
            self.store._vec_insert("vec_agent", row["rowid"], self._vec(content))
        return result

    def test_pairs_and_clusters(self):
        self._remember("deploy needs the deploy word from the operator, a")
        self._remember("deploy needs the deploy word from the operator, b")
        self._remember("deploy needs the deploy word from the operator, c")
        self._remember("zebra crossing photography", source="fact")
        result = self.h.call("memory_find_duplicates")
        pair_ids = {(p["a"], p["b"]) for p in result["pairs"]}
        self.assertTrue(pair_ids)
        cluster = next(iter(result["clusters"]))
        self.assertEqual(len(cluster), 3)
        self.assertEqual(cluster, sorted(cluster))

    def test_clusters_ignore_the_pair_limit(self):
        # Clusters are built from every pair above threshold. Grouping the
        # truncated page instead makes membership depend on where the cut
        # landed: 4 mutual duplicates are 6 pairs, so limit=1 would leave a
        # 2-member component and no cluster at all.
        for tag in "abcd":
            self._remember(f"deploy needs the deploy word from the operator, {tag}")
        result = self.h.call("memory_find_duplicates", limit=1)
        self.assertEqual(len(result["pairs"]), 1)
        self.assertEqual([len(c) for c in result["clusters"]], [4])

    def test_verdict_marked_pairs_stop_flagging(self):
        a = self._remember("deploy needs the deploy word, first")
        b = self._remember("deploy needs the deploy word, second")
        self.assertTrue(self.h.call("memory_find_duplicates")["pairs"])
        self.h.call(
            "memory_mark_checked",
            a=a["id"],
            b=b["id"],
            verdict="duplicate",
            grounds="same ruling twice",
        )
        remaining = self.h.call("memory_find_duplicates")["pairs"]
        for pair in remaining:
            self.assertNotEqual(
                tuple(sorted((pair["a"], pair["b"]))),
                tuple(sorted((a["id"], b["id"]))),
            )

    def test_verdicts_clear_on_member_update(self):
        a = self._remember("deploy needs the deploy word, alpha")
        b = self._remember("deploy needs the deploy word, beta")
        self.h.call("memory_mark_checked", a=a["id"], b=b["id"], verdict="supplement")
        with self._stub_embed():
            self.h.call("memory_update", id=b["id"], content="zebra photography, unrelated now")
        # The old pair may re-flag only via genuinely new similarity; the
        # verdict row itself must be gone.
        verdicts = self.store.conn.execute("SELECT * FROM dedup_verdicts").fetchall()
        self.assertEqual(len(verdicts), 0)

    def test_verdicts_clear_on_member_forget(self):
        a = self._remember("deploy needs the deploy word, one")
        b = self._remember("deploy needs the deploy word, two")
        self.h.call("memory_mark_checked", a=a["id"], b=b["id"], verdict="unrelated")
        self.h.call("memory_forget", table="working_memory", id=a["id"])
        verdicts = self.store.conn.execute("SELECT * FROM dedup_verdicts").fetchall()
        self.assertEqual(len(verdicts), 0)

    def test_mark_checked_rejects_bad_verdict_and_missing_rows(self):
        a = self._remember("deploy needs the deploy word, x")
        b = self._remember("deploy needs the deploy word, y")
        with self.assertRaises(ToolError):
            self.h.call("memory_mark_checked", a=a["id"], b=b["id"], verdict="same")
        with self.assertRaises(ToolError):
            self.h.call("memory_mark_checked", a="m_nothere", b=b["id"], verdict="duplicate")
        with self.assertRaises(ToolError):
            self.h.call("memory_mark_checked", a=a["id"], b=a["id"], verdict="duplicate")

    def test_hermetic_mode_returns_empty(self):
        # Hermetic shape check: MEMORY_DISABLE_EMBEDDINGS store → [] and
        # no raise.
        tmp2 = tempfile.mkdtemp()
        with mock.patch.dict("os.environ", {"MEMORY_DISABLE_EMBEDDINGS": "1"}):
            hermetic = Store(Path(tmp2) / "h.db")
        try:
            h = harness.Harness(hermetic, "testbox")
            result = h.call("memory_find_duplicates")
            self.assertEqual(result["pairs"], [])
            self.assertEqual(result["clusters"], [])
        finally:
            hermetic.close()


if __name__ == "__main__":
    unittest.main()
