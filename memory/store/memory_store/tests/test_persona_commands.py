"""The persona domain's command tests: the floor's write surface —
budget enforcement with roster accounting, and the stated precondition
the code cannot check."""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

import sandbox  # noqa: E402,F401 -- scratch-root guard, precedes the module constants below
import harness
from memory_store.mcp_commands.command import ToolError
from memory_store.store import Store


class PersonaFloorTests(unittest.TestCase):
    STATEMENT = "Answer the question actually asked, first sentence."

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.store = Store(Path(self.tmp) / "t.db")
        self.h = harness.Harness(self.store, "testbox")
        self.written = self.h.call("persona_codify", statement=self.STATEMENT)
        self.rule_id = self.written["id"]

    def tearDown(self):
        self.store.close()

    def _status(self, rule_id):
        return self.store.conn.execute(
            "SELECT status FROM persona_rules WHERE id = ?", (rule_id,)
        ).fetchone()["status"]

    def test_codify_writes_an_active_rule(self):
        self.assertEqual(self.written["status"], "ok")
        self.assertEqual(self._status(self.rule_id), "active")

    def test_codify_requires_a_statement(self):
        with self.assertRaises(ToolError):
            self.h.call("persona_codify", statement="   ")

    def test_retire_frees_the_budget(self):
        self.h.call("persona_update", rule_id=self.rule_id, status="retired")
        self.assertEqual(self._status(self.rule_id), "retired")
        self.assertEqual(self.store.persona_budget_state()["total"], 0)

    def test_update_rejects_a_status_outside_the_vocabulary(self):
        with self.assertRaises(ValueError):
            self.h.call("persona_update", rule_id=self.rule_id, status="proposed_by_someone")

    def test_over_budget_refusal_carries_roster(self):
        big = self.h.call("persona_codify", statement="z" * (15000 - len(self.STATEMENT) + 1))
        self.assertEqual(big["status"], "refused")
        self.assertIn("budget_state", big)
        self.assertIn("hint", big)
        self.assertGreater(len(big["budget_state"]["rows"]), 0)

    def test_reword_frees_room_then_the_write_succeeds(self):
        over = self.h.call("persona_codify", statement="y" * 15000)
        self.assertEqual(over["status"], "refused")
        # The agent rewords the existing rule down, then retries.
        self.h.call("persona_update", rule_id=self.rule_id, statement="Answer first.")
        ok = self.h.call("persona_codify", statement="y" * 14000)
        self.assertEqual(ok["status"], "ok")

    def test_an_over_budget_floor_can_still_be_shortened(self):
        # The state a floor imported wholesale arrives in: already over the
        # ceiling, so every write refuses until something gets trimmed.
        self.store.conn.execute(
            "UPDATE persona_rules SET statement = ? WHERE id = ?", ("q" * 15500, self.rule_id)
        )
        self.store.conn.commit()
        self.assertEqual(self.h.call("persona_codify", statement="anything")["status"], "refused")
        shorten = self.h.call("persona_update", rule_id=self.rule_id, statement="q" * 200)
        self.assertEqual(shorten["status"], "ok")
        self.assertEqual(self.h.call("persona_codify", statement="anything")["status"], "ok")

    def test_reinforce_floor(self):
        rule = self.h.call("persona_codify", statement="s")
        self.h.call("persona_reinforce", rule_id=rule["id"])
        row = self.store.conn.execute(
            "SELECT apply_count FROM persona_rules WHERE id = ?", (rule["id"],)
        ).fetchone()
        self.assertEqual(row["apply_count"], 1)


if __name__ == "__main__":
    unittest.main()
