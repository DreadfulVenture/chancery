"""The rules domain's command tests (PRJ-172): the situation ask, the
reconciling write path, feedback grading, and the forget."""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from unittest import mock

import sandbox  # noqa: E402,F401 -- scratch-root guard, precedes the module constants below
import harness
from memory_store.mcp_commands.command import ToolError
from memory_store.mcp_commands.rules import ListInput
from memory_store.store import Store


class SituationalTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.store = Store(Path(self.tmp) / "t.db")
        self.h = harness.Harness(self.store, "testbox")

    def tearDown(self):
        self.store.close()

    def test_codify_behavior_vs_prediction(self):
        behavior = self.h.call(
            "rule_codify",
            situation="about to commit",
            statement="run checks first",
            grader="agent",
            stance="prescriptive",
        )
        prediction = self.h.call(
            "rule_codify",
            situation="reviewing with tech debt",
            statement="flag tech debt before the diff",
            grader="user",
            stance="descriptive",
        )
        rows = {r["id"]: r for r in self.h.call("rule_list")["rules"]}
        self.assertEqual(rows[behavior["rule_id"]]["grader"], "agent")
        self.assertEqual(rows[prediction["rule_id"]]["grader"], "user")

    def test_rule_list_kind_enum_advertises_the_filter_vocabulary(self):
        # DV-633: the published schema once advertised persona|situational,
        # values the handler never matched — a client passing either got
        # both kinds instead of the promised filter.
        schema = ListInput.model_json_schema()
        self.assertEqual(schema["properties"]["kind"]["enum"], ["behavior", "prediction", ""])

    def test_rule_list_filters_by_each_advertised_kind(self):
        behavior = self.h.call(
            "rule_codify",
            situation="about to push",
            statement="recheck the gates first",
            grader="agent",
            stance="prescriptive",
        )
        prediction = self.h.call(
            "rule_codify",
            situation="reviewing a large diff",
            statement="expect review fatigue past 600 lines",
            grader="user",
            stance="descriptive",
        )
        behavior_rows = self.h.call("rule_list", kind="behavior")["rules"]
        self.assertEqual([r["id"] for r in behavior_rows], [behavior["rule_id"]])
        prediction_rows = self.h.call("rule_list", kind="prediction")["rules"]
        self.assertEqual([r["id"] for r in prediction_rows], [prediction["rule_id"]])

    def test_codify_enforces_configured_length_cap(self):
        with mock.patch.dict("os.environ", {"MEMORY_RULE_LENGTH_MAX": "5"}):
            self.h.call(
                "rule_codify",
                situation="ab",
                statement="cde",
                grader="agent",
                stance="prescriptive",
            )
            with self.assertRaisesRegex(ToolError, "payload is 6 characters"):
                self.h.call(
                    "rule_codify",
                    situation="ab",
                    statement="cdef",
                    grader="agent",
                    stance="prescriptive",
                )

    def test_feedback_accumulates(self):
        rule = self.h.call(
            "rule_codify", situation="s", statement="t", grader="agent", stance="prescriptive"
        )
        self.h.call("rule_feedback", rule_id=rule["rule_id"], signal="confirm")
        self.h.call("rule_feedback", rule_id=rule["rule_id"], signal="soft", polarity="disconfirm")
        row = self.store.conn.execute(
            "SELECT confirm_count, disconfirm_count FROM situational_rules WHERE id = ?",
            (rule["rule_id"],),
        ).fetchone()
        self.assertEqual(row["confirm_count"], 1.0)
        self.assertEqual(row["disconfirm_count"], 0.25)

    def test_rule_forget_tombstones_the_rule(self):
        rule = self.h.call(
            "rule_codify", situation="s", statement="t", grader="agent", stance="prescriptive"
        )
        result = self.h.call("rule_forget", rule_id=rule["rule_id"])
        self.assertEqual(result["rule_id"], rule["rule_id"])
        self.assertEqual(self.h.call("rule_list")["count"], 0)
        self.assertTrue(self.store.is_tombstoned("situational_rules", rule["rule_id"]))
        with self.assertRaisesRegex(ToolError, "no situational rule"):
            self.h.call("rule_forget", rule_id=rule["rule_id"])

    def test_rule_forget_accepts_id_alias(self):
        rule = self.h.call(
            "rule_codify", situation="s", statement="t", grader="agent", stance="prescriptive"
        )
        self.h.call("rule_forget", id=rule["rule_id"])
        self.assertEqual(self.h.call("rule_list")["count"], 0)

    def test_feedback_accepts_id_alias(self):
        # The agent-facing surfaces (fired-rule injections, rule_list) render
        # the key as `id` (ADR 20260921); the tool accepts that name as an
        # alias so both correct paths converge.
        rule = self.h.call(
            "rule_codify", situation="s", statement="t", grader="agent", stance="prescriptive"
        )
        self.h.call("rule_feedback", id=rule["rule_id"], signal="confirm")
        row = self.store.conn.execute(
            "SELECT confirm_count FROM situational_rules WHERE id = ?",
            (rule["rule_id"],),
        ).fetchone()
        self.assertEqual(row["confirm_count"], 1.0)

    def test_feedback_id_alias_coerces_stringified(self):
        rule = self.h.call(
            "rule_codify", situation="s", statement="t", grader="agent", stance="prescriptive"
        )
        self.h.call("rule_feedback", id=str(rule["rule_id"]), signal="confirm")
        row = self.store.conn.execute(
            "SELECT confirm_count FROM situational_rules WHERE id = ?",
            (rule["rule_id"],),
        ).fetchone()
        self.assertEqual(row["confirm_count"], 1.0)

    def test_feedback_still_requires_an_id(self):
        self.h.call(
            "rule_codify", situation="s", statement="t", grader="agent", stance="prescriptive"
        )
        with self.assertRaisesRegex(ToolError, "rule_id and signal"):
            self.h.call("rule_feedback", signal="confirm")

    def test_codify_without_grader_is_refused(self):
        """A default grader filed every rule that omitted it as the agent's
        own discipline, including predictions about the user."""
        with self.assertRaisesRegex(ToolError, "grader is required"):
            self.h.call("rule_codify", situation="s", statement="t", stance="descriptive")
        self.assertEqual(self.h.call("rule_list")["rules"], [])

    def test_codify_without_stance_is_refused(self):
        """A default stance gave a prediction the directive force of a rule
        to follow (ADR 20260918)."""
        with self.assertRaisesRegex(ToolError, "stance is required"):
            self.h.call("rule_codify", situation="s", statement="t", grader="user")
        self.assertEqual(self.h.call("rule_list")["rules"], [])

    def test_codify_rejects_values_outside_the_enum(self):
        with self.assertRaisesRegex(ToolError, "grader is required"):
            self.h.call(
                "rule_codify",
                situation="s",
                statement="t",
                grader="nobody",
                stance="prescriptive",
            )
        with self.assertRaisesRegex(ToolError, "stance is required"):
            self.h.call("rule_codify", situation="s", statement="t", grader="agent", stance="rule")

    def test_soft_without_polarity_is_refused(self):
        """Soft has no direction of its own. It defaulted to disconfirm,
        so a caller who said nothing and a caller who meant disconfirm
        produced the same row and nothing recorded which had happened."""
        rule = self.h.call(
            "rule_codify", situation="s", statement="t", grader="agent", stance="prescriptive"
        )
        with self.assertRaisesRegex(ToolError, "requires the separate polarity argument"):
            self.h.call("rule_feedback", rule_id=rule["rule_id"], signal="soft")
        row = self.store.conn.execute(
            "SELECT confirm_count, disconfirm_count FROM situational_rules WHERE id = ?",
            (rule["rule_id"],),
        ).fetchone()
        self.assertEqual((row["confirm_count"], row["disconfirm_count"]), (0.0, 0.0))

    def test_soft_polarity_stated_only_in_grounds_is_refused(self):
        """The mistake the message is written for: the polarity goes in
        prose because the caller does not know it is an argument."""
        rule = self.h.call(
            "rule_codify", situation="s", statement="t", grader="agent", stance="prescriptive"
        )
        with self.assertRaisesRegex(ToolError, "grounds does not set it"):
            self.h.call(
                "rule_feedback",
                rule_id=rule["rule_id"],
                signal="soft",
                grounds="adjacent, polarity positive",
            )

    def test_soft_rejects_a_polarity_outside_the_enum(self):
        rule = self.h.call(
            "rule_codify", situation="s", statement="t", grader="agent", stance="prescriptive"
        )
        with self.assertRaisesRegex(ToolError, "requires the separate polarity argument"):
            self.h.call("rule_feedback", rule_id=rule["rule_id"], signal="soft", polarity="neutral")

    def test_tool_grade_survives_a_rowid_reuse(self):
        """PRJ-578: tool_rule_remove frees the rule's row and SQLite
        reissues the number to the next tool_rule_add. Grades key the tr_
        content hash, so the replacement inherits nothing."""
        tool = {
            "kind": "command",
            "key": ["git", "push"],
            "created_by": "tester",
            "created_at": "2026-11-28T00:00:00Z",
        }
        rule_a = {
            "note": "A",
            "scope": "global",
            "created_by": "tester",
            "created_at": "2026-11-28T00:00:00Z",
        }
        self.store.bind_tool(tool, rule_a)
        tr_a = self.store.tool_bindings()[0]["rule_id"]
        rowid_a = self.store.conn.execute(
            "SELECT rowid AS r FROM tool_rules WHERE id = ?", (tr_a,)
        ).fetchone()["r"]
        self.h.call("rule_feedback", rule_id=tr_a, signal="confirm")
        # A removed, a different rule B enrolled: B takes A's freed row.
        self.store.forget("tool_rules", tr_a)
        self.store.bind_tool(tool, dict(rule_a, note="B"))
        tr_b = self.store.tool_bindings()[0]["rule_id"]
        rowid_b = self.store.conn.execute(
            "SELECT rowid AS r FROM tool_rules WHERE id = ?", (tr_b,)
        ).fetchone()["r"]
        self.assertEqual(rowid_b, rowid_a)
        graded = self.store.conn.execute(
            "SELECT rule_id, tool_rule_id FROM feedback_log"
        ).fetchall()
        self.assertEqual([row["tool_rule_id"] for row in graded], [tr_a])
        self.assertEqual([row["rule_id"] for row in graded], [0])


class RuleRecallTests(unittest.TestCase):
    """The situation ask + the reconciling write path (PRJ-172)."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.store = Store(Path(self.tmp) / "t.db")
        self.h = harness.Harness(self.store, "testbox")
        self.neighbors = []

    def tearDown(self):
        self.store.close()

    def _with_neighbors(self, list_):
        return mock.patch("memory_store.mcp_commands.rules.rule_neighbors", return_value=list_)

    def test_recall_requires_situation(self):
        with self.assertRaises(ToolError):
            self.h.call("rule_recall", situation="  ")

    def test_recall_returns_marked_rules(self):
        rules = [
            {
                "id": 1,
                "situation": "about to commit",
                "statement": "run checks",
                "confidence": 0.5,
                "quiet": False,
                "scope": "",
            }
        ]
        with mock.patch("memory_store.mcp_commands.rules.rule_search", return_value=rules):
            result = self.h.call("rule_recall", situation="about to commit", cwd="/tmp/opencode/x")
        self.assertEqual(result["count"], 1)
        self.assertEqual(result["rules"][0]["id"], 1)
        self.assertEqual(result["project"], "x")

    def test_write_when_store_finds_no_neighbor(self):
        with self._with_neighbors([]):
            result = self.h.call(
                "rule_codify",
                situation="about to commit without an explicit word",
                statement="name the commit in the same instruction",
                grader="agent",
                stance="prescriptive",
            )
        self.assertEqual(result["status"], "ok")
        self.assertTrue(result["rule_id"])

    def test_write_refuses_the_near_clone(self):
        with self._with_neighbors(
            [{"id": 7, "situation": "about to commit", "statement": "x", "similarity": 0.97}]
        ):
            result = self.h.call(
                "rule_codify",
                situation="about to commit changes now",
                statement="name the commit in the same instruction",
                grader="agent",
                stance="prescriptive",
            )
        self.assertEqual(result["status"], "reconcile")
        self.assertEqual(result["matched"]["id"], 7)
        self.assertIn("rule_feedback", result["guidance"])
        rows = self.store.conn.execute("SELECT COUNT(*) AS n FROM situational_rules").fetchone()
        self.assertEqual(rows["n"], 0)

    def test_write_names_a_sibling_in_the_response(self):
        with self._with_neighbors(
            [
                {
                    "id": 9,
                    "situation": "about to push",
                    "statement": "x",
                    "similarity": 0.65,
                }
            ]
        ):
            result = self.h.call(
                "rule_codify",
                situation="about to commit without an explicit word",
                statement="name the commit in the same instruction",
                grader="agent",
                stance="prescriptive",
            )
        self.assertEqual(result["status"], "ok")
        self.assertEqual(result["similar"][0]["id"], 9)
        self.assertIn("forget", result["reconcile"])

    def test_write_reports_the_skipped_check_without_embeddings(self):
        with self._with_neighbors([]):
            with mock.patch(
                "memory_store.mcp_commands.rules.rule_neighbors",
                side_effect=RuntimeError("no vec"),
            ):
                result = self.h.call(
                    "rule_codify",
                    situation="about to commit without an explicit word",
                    statement="name the commit",
                    grader="agent",
                    stance="prescriptive",
                )
        self.assertEqual(result["status"], "ok")
        self.assertIn("reconcile_skipped", result)

    def test_amend_updates_in_place(self):
        with self._with_neighbors([]):
            first = self.h.call(
                "rule_codify",
                situation="about to commit",
                statement="run checks",
                grader="agent",
                stance="prescriptive",
            )
        result = self.h.call(
            "rule_codify",
            situation="about to commit",
            statement="run the checks before committing",
            grader="agent",
            stance="prescriptive",
            id=first["rule_id"],
        )
        self.assertEqual(result["status"], "ok")
        self.assertEqual(result["updated"], first["rule_id"])
        row = self.store.conn.execute(
            "SELECT statement FROM situational_rules WHERE id = ?", (first["rule_id"],)
        ).fetchone()
        self.assertEqual(row["statement"], "run the checks before committing")

    def test_amend_on_a_missing_rule_is_rejected(self):
        with self.assertRaises(ToolError):
            self.h.call(
                "rule_codify",
                situation="x",
                statement="y",
                grader="agent",
                stance="prescriptive",
                id=12345,
            )


if __name__ == "__main__":
    unittest.main()
