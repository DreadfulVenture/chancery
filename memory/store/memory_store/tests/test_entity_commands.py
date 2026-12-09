"""The entity directory's command tests (PRD 20261023, section Tools):
the six entity_* verbs over the mcp_commands surface — write-time
validation with the valid values named, the refusal wording the PRD
specifies, the signature rules, and the session-stamped sync records
each op ships."""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import sandbox  # noqa: E402,F401 -- scratch-root guard, precedes the module constants below
import harness
from memory_store.mcp_commands.command import ToolError
from memory_store.mcp_commands.entity import GetInput
from memory_store.store import ENTITY_ALIAS_TYPES, UNRECORDED_CONVERSATION, Store
from memory_store.sync import SyncClient


def _stamp(seconds: int) -> str:
    return f"2026-10-23T00:{seconds // 60:02d}:{seconds % 60:02d}Z"


class EntityCommands(unittest.TestCase):
    """The command surface composed the way the wire serves it: the emit
    hook bound to a real queue, so the record-level assertions read what
    a peer machine would receive."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.store = Store(Path(self.tmp) / "t.db")
        self.sync = SyncClient(
            self.store, "http://hub.invalid", "testbox", queue_dir=str(Path(self.tmp) / "queue")
        )
        self.h = harness.Harness(self.store, "testbox", sync=self.sync)

    def tearDown(self):
        self.store.close()

    def call(self, name, **kwargs):
        return self.h.call(name, app="test", **kwargs)

    def queued(self):
        path = Path(self.tmp) / "queue" / "outbound.jsonl"
        if not path.exists():
            return []
        return [json.loads(line) for line in path.read_text().splitlines()]

    def queued_ops(self):
        return [record["payload"].get("op", record["kind"]) for record in self.queued()]

    def jane(self, **overrides):
        """Jane's entry with her github and name aliases — the fixture
        most tests stand on."""
        args = {
            "kind": "human",
            "display_name": "Jane Doe",
            "add_aliases": [
                {"type": "github", "value": "jdoe"},
                {"type": "name", "value": "Jane Doe"},
            ],
        }
        args.update(overrides)
        return self.call("entity_save", **args)

    def agent_for(self, jane_id, **overrides):
        args = {
            "kind": "agent",
            "display_name": "Reviewbot",
            "acts_for": jane_id,
            "add_aliases": [
                {"type": "signature", "value": "Reviewbot is thinking on behalf of Jane"}
            ],
        }
        args.update(overrides)
        return self.call("entity_save", **args)

    def merged_dupe(self):
        """Jane with a duplicate merged into her; the duplicate carried
        the email alias the merge hands to Jane. The raw alias row keeps
        the absorbed entry's id while the current view attributes it to
        Jane — the state every view-resolved alias path has to survive."""
        jane = self.jane()
        dupe = self.call(
            "entity_save",
            kind="human",
            display_name="J. Doe",
            add_aliases=[{"type": "email", "value": "j@example.com"}],
        )
        self.call("entity_merge", id=dupe["id"], into=jane["id"])
        return jane, dupe

    def raw_relation(self, row_id, subject, verb, obj, at, machine="host-a"):
        """A relation record from another machine — the only way two
        open rows for one subject arise."""
        return {
            "op": "relate",
            "id": row_id,
            "subject_id": subject,
            "verb": verb,
            "object_id": obj,
            "session": {
                "machine": machine,
                "tool": "test",
                "conversation_id": "c",
                "project": "",
            },
            "created_at": _stamp(at),
        }

    def open_relations(self, subject, verb) -> list[str]:
        return [
            row["id"]
            for row in self.store.conn.execute(
                "SELECT id FROM entity_relations WHERE subject_id = ? AND verb = ? "
                "AND deleted_at IS NULL",
                (subject, verb),
            ).fetchall()
        ]

    def sync_collision(self, entity_id: str, machine: str = "other-host") -> None:
        """A second machine's alias row for a value this machine already
        gave to a different entry — the only way the PRD's collision
        arises, and the one the tools must refuse to resolve."""
        self.store.apply_entity(
            {
                "op": "create",
                "id": entity_id,
                "kind": "human",
                "session": {
                    "machine": machine,
                    "tool": "test",
                    "conversation_id": "c",
                    "project": "",
                },
                "created_at": _stamp(1),
            }
        )


class SaveCreateTests(EntityCommands):
    def test_a_create_ships_create_rename_and_alias_records(self):
        result = self.jane()
        self.assertEqual(result["status"], "ok")
        self.assertTrue(result["id"].startswith("e"))
        ops = [r["payload"]["op"] for r in self.queued() if r["kind"] == "entity"]
        self.assertEqual(ops, ["create", "rename", "alias_add", "alias_add"])

    def test_a_record_carries_the_session_triple(self):
        self.call(
            "entity_save",
            kind="human",
            display_name="Jane Doe",
            conversation_id="ses-1",
        )
        record = self.queued()[0]
        session = record["payload"]["session"]
        self.assertEqual(record["kind"], "entity")
        self.assertEqual(session["machine"], "testbox")
        self.assertEqual(session["tool"], "test")
        self.assertEqual(session["conversation_id"], "ses-1")

    def test_the_project_stamp_follows_the_conversation(self):
        """The memory write's rule: a conversationless row belongs to no
        project, even when the cwd resolves one."""
        with mock.patch(
            "memory_store.mcp_commands.entity.resolve_project_with_type",
            return_value=("example", "repo"),
        ) as resolve:
            self.call("entity_save", kind="human", display_name="Jane Doe", cwd="/tmp/wt")
            self.assertEqual(self.queued()[0]["payload"]["session"]["project"], "")
            self.call(
                "entity_save",
                kind="human",
                display_name="Jane Roe",
                cwd="/tmp/wt",
                conversation_id="ses-9",
            )
        resolve.assert_called_with("/tmp/wt")
        session = self.queued()[-1]["payload"]["session"]
        self.assertEqual(session["project"], "example")
        self.assertEqual(session["project_type"], "repo")

    def test_a_write_with_no_conversation_anchors_to_the_placeholder(self):
        self.jane()
        session = self.queued()[0]["payload"]["session"]
        self.assertEqual(session["conversation_id"], UNRECORDED_CONVERSATION)

    def test_an_agent_needs_acts_for(self):
        with self.assertRaisesRegex(
            ToolError, "an agent needs acts_for: the id or an alias of the human it acts for"
        ):
            self.call("entity_save", kind="agent", display_name="Reviewbot")

    def test_an_unknown_kind_names_the_valid_values(self):
        with self.assertRaisesRegex(
            ToolError, "unknown kind 'person'; use one of agent, bot, human"
        ):
            self.call("entity_save", kind="person", display_name="Jane Doe")

    def test_acts_for_on_a_human_is_refused(self):
        with self.assertRaisesRegex(ToolError, "only an agent has acts_for"):
            self.jane(acts_for="e1")

    def test_acts_for_resolves_through_an_alias(self):
        jane = self.jane()
        agent = self.call(
            "entity_save",
            kind="agent",
            display_name="Reviewbot",
            acts_for={"type": "github", "value": "jdoe"},
        )
        self.assertEqual(agent["acts_for"], jane["id"])

    def test_acts_for_must_resolve_to_a_human(self):
        jane = self.jane()
        agent = self.agent_for(jane["id"])
        with self.assertRaisesRegex(ToolError, f"acts_for must resolve to a human; {agent['id']}"):
            self.call("entity_save", kind="agent", display_name="Sub", acts_for=agent["id"])

    def test_an_unknown_alias_type_names_the_valid_values(self):
        with self.assertRaisesRegex(
            ToolError,
            f"unknown alias type 'carrier_pigeon'; use one of {', '.join(ENTITY_ALIAS_TYPES)}",
        ):
            self.call(
                "entity_save",
                kind="human",
                display_name="Jane Doe",
                add_aliases=[{"type": "carrier_pigeon", "value": "jdoe"}],
            )

    def test_a_scoped_alias_needs_its_instance(self):
        with self.assertRaisesRegex(ToolError, "a slack alias needs instance: the team id"):
            self.jane(add_aliases=[{"type": "slack", "value": "U04ABC"}])

    def test_an_instanceless_alias_refuses_one(self):
        with self.assertRaisesRegex(ToolError, "email aliases have no instance"):
            self.jane(add_aliases=[{"type": "email", "value": "j@example.com", "instance": "x"}])

    def test_github_and_email_values_are_lowercased(self):
        result = self.jane(
            add_aliases=[
                {"type": "github", "value": "JDOE"},
                {"type": "email", "value": "Jane@Example.com"},
            ]
        )
        values = [alias["value"] for alias in result["aliases"]]
        self.assertEqual(values, ["jdoe", "jane@example.com"])

    def test_a_taken_alias_names_its_holder(self):
        self.jane()
        with self.assertRaisesRegex(
            ToolError,
            r"github:jdoe on github\.com already belongs to e[0-9a-f]+ \(Jane Doe\); "
            r"merge the entries or use a different alias",
        ):
            self.call(
                "entity_save",
                kind="human",
                display_name="Someone Else",
                add_aliases=[{"type": "github", "value": "jdoe"}],
            )

    def test_an_alias_of_a_forgotten_entry_offers_the_restore(self):
        jane = self.jane()
        self.call("entity_forget", id=jane["id"])
        with self.assertRaises(ToolError) as refused:
            self.call(
                "entity_save",
                kind="human",
                display_name="Jane Doe",
                add_aliases=[{"type": "github", "value": "jdoe"}],
            )
        message = str(refused.exception)
        self.assertIn("belongs to a forgotten entry", message)
        self.assertIn(f'entity_save {{"id": "{jane["id"]}", "restore": true}}', message)
        self.assertIn('"override_confirmation": true', message)

    def test_the_override_creates_a_separate_entry_anyway(self):
        jane = self.jane()
        self.call("entity_forget", id=jane["id"])
        result = self.call(
            "entity_save",
            kind="human",
            display_name="Jane Doe",
            add_aliases=[{"type": "github", "value": "jdoe"}],
            override_confirmation=True,
        )
        self.assertEqual(result["status"], "ok")
        self.assertNotEqual(result["id"], jane["id"])

    def test_the_override_refuses_a_current_holder(self):
        jane = self.jane()
        with self.assertRaisesRegex(
            ToolError,
            f"override_confirmation only applies when the alias belongs to a forgotten entry; "
            f"{jane['id']} \\(Jane Doe\\) is current",
        ):
            self.call(
                "entity_save",
                kind="human",
                display_name="Jane Doe",
                add_aliases=[{"type": "github", "value": "jdoe"}],
                override_confirmation=True,
            )

    def test_name_aliases_never_block(self):
        self.jane()
        result = self.call(
            "entity_save",
            kind="human",
            display_name="Jane Roe",
            add_aliases=[{"type": "name", "value": "Jane Doe"}],
        )
        self.assertEqual(result["status"], "ok")

    def test_acts_for_refuses_a_merged_away_target(self):
        """Symmetric with the save path's refusal: a raw-anchored
        acts_for row naming an absorbed id would leave the agent
        invisible to the survivor's chain-resolved reads."""
        jane = self.jane()
        absorbed = self.call("entity_save", kind="human", display_name="Jane Doe")
        self.call("entity_merge", id=absorbed["id"], into=jane["id"])
        with self.assertRaisesRegex(
            ToolError,
            f"{absorbed['id']} is merged away into {jane['id']}; set acts_for to "
            f"{jane['id']} instead, or undo the merge first",
        ):
            self.call(
                "entity_save",
                kind="agent",
                display_name="Reviewbot",
                acts_for=absorbed["id"],
            )

    def test_a_signature_alias_goes_on_an_agent_only(self):
        """The PRD: signatures are agents only. Both add paths refuse —
        create and update — and name the kind that was given."""
        with self.assertRaisesRegex(
            ToolError, "a signature alias goes on an agent only; this entry is a human"
        ):
            self.jane(add_aliases=[{"type": "signature", "value": "Thanks, Jane"}])
        jane = self.jane()
        with self.assertRaisesRegex(
            ToolError, "a signature alias goes on an agent only; this entry is a human"
        ):
            self.call(
                "entity_save",
                id=jane["id"],
                add_aliases=[{"type": "signature", "value": "Thanks, Jane"}],
            )
        with self.assertRaisesRegex(
            ToolError, "a signature alias goes on an agent only; this entry is a bot"
        ):
            self.call(
                "entity_save",
                kind="bot",
                display_name="CI",
                add_aliases=[{"type": "signature", "value": "CI is running"}],
            )

    def test_nothing_creates_an_entry_except_an_explicit_create(self):
        with self.assertRaises(ToolError):
            self.call(
                "entity_observe", entity={"type": "github", "value": "jdoe"}, content="a note"
            )
        self.assertEqual(self.call("entity_find", query="jdoe")["count"], 0)

    def test_duplicate_shapes_in_one_create_land_once(self):
        """The entry does not exist yet, so the uniqueness pre-check
        cannot catch a repeated shape; the list dedupes instead."""
        result = self.call(
            "entity_save",
            kind="human",
            display_name="Jane Doe",
            add_aliases=[
                {"type": "github", "value": "jdoe"},
                {"type": "github", "value": "JDOE"},
            ],
        )
        self.assertEqual(len(result["aliases"]), 1)
        ops = [record["payload"]["op"] for record in self.queued() if record["kind"] == "entity"]
        self.assertEqual(ops, ["create", "rename", "alias_add"])

    def test_an_empty_normalized_signature_is_refused(self):
        jane = self.jane()
        with self.assertRaisesRegex(ToolError, "normalizes to nothing"):
            self.agent_for(jane["id"], add_aliases=[{"type": "signature", "value": "*"}])


class SaveUpdateTests(EntityCommands):
    def test_a_rename_is_a_new_name_row(self):
        jane = self.jane()
        result = self.call("entity_save", id=jane["id"], display_name="Jane Roe")
        self.assertEqual(result["display_name"], "Jane Roe")
        self.assertEqual(self.queued_ops()[-1], "rename")

    def test_the_same_name_writes_nothing(self):
        jane = self.jane()
        before = len(self.queued())
        self.call("entity_save", id=jane["id"], display_name="Jane Doe")
        self.assertEqual(len(self.queued()), before)

    def test_changing_acts_for_ends_the_old_row_and_adds_a_new_one(self):
        jane = self.jane()
        john = self.call("entity_save", kind="human", display_name="John Roe")
        agent = self.agent_for(jane["id"])
        self.call("entity_save", id=agent["id"], acts_for=john["id"])
        row = self.store.conn.execute(
            "SELECT acts_for FROM current_entities WHERE id = ?", (agent["id"],)
        ).fetchone()
        self.assertEqual(row["acts_for"], john["id"])
        self.assertEqual(self.queued_ops()[-2:], ["unrelate", "relate"])

    def test_removing_an_alias_leaves_the_rest(self):
        jane = self.jane()
        self.call(
            "entity_save",
            id=jane["id"],
            remove_aliases=[{"type": "github", "value": "jdoe"}],
        )
        values = [
            row["value"]
            for row in self.store.conn.execute(
                "SELECT value FROM current_aliases WHERE entity_id = ?", (jane["id"],)
            ).fetchall()
        ]
        self.assertEqual(values, ["Jane Doe"])

    def test_removing_an_alias_held_elsewhere_names_the_holder(self):
        self.jane()
        other = self.call(
            "entity_save",
            kind="human",
            display_name="Other",
            add_aliases=[{"type": "email", "value": "o@example.com"}],
        )
        with self.assertRaisesRegex(
            ToolError, f"no github:jdoe on {other['id']}; github:jdoe is on"
        ):
            self.call(
                "entity_save",
                id=other["id"],
                remove_aliases=[{"type": "github", "value": "jdoe"}],
            )

    def test_an_ambiguous_removal_names_the_row_ids(self):
        """Two machines can each add the same alias to one entry before
        they sync; the shape no longer names one row, so the removal
        asks for the id."""
        jane = self.jane()
        self.sync_collision("e-other")
        self.store.apply_entity(
            {
                "op": "alias_add",
                "id": "a-dup",
                "entity_id": jane["id"],
                "type": "github",
                "instance": "github.com",
                "value": "jdoe",
                "session": {
                    "machine": "other-host",
                    "tool": "test",
                    "conversation_id": "c",
                    "project": "",
                },
                "created_at": _stamp(2),
            }
        )
        with self.assertRaisesRegex(ToolError, r"matches 2 alias rows \(a-dup, a[0-9a-f]+\)"):
            self.call(
                "entity_save",
                id=jane["id"],
                remove_aliases=[{"type": "github", "value": "jdoe"}],
            )
        self.call("entity_save", id=jane["id"], remove_aliases=["a-dup"])
        open_rows = self.store.conn.execute(
            "SELECT COUNT(*) AS n FROM entity_aliases WHERE value = 'jdoe' AND deleted_at IS NULL"
        ).fetchone()["n"]
        self.assertEqual(open_rows, 1)

    def test_an_update_of_a_forgotten_entry_points_at_the_restore(self):
        jane = self.jane()
        self.call("entity_forget", id=jane["id"])
        with self.assertRaisesRegex(
            ToolError, f'entity_save {{"id": "{jane["id"]}", "restore": true}}'
        ):
            self.call("entity_save", id=jane["id"], display_name="Jane Roe")

    def test_kind_never_changes(self):
        jane = self.jane()
        with self.assertRaisesRegex(ToolError, "kind never changes; forget"):
            self.call("entity_save", id=jane["id"], kind="bot")

    def test_a_restore_brings_the_entry_back(self):
        jane = self.jane()
        self.call("entity_forget", id=jane["id"])
        result = self.call("entity_save", id=jane["id"], restore=True)
        self.assertEqual(result, {"status": "ok", "id": jane["id"], "restored": True})
        self.assertEqual(self.call("entity_get", id=jane["id"])["display_name"], "Jane Doe")

    def test_a_restore_is_refused_when_the_alias_went_elsewhere(self):
        jane = self.jane()
        self.call("entity_forget", id=jane["id"])
        override = self.call(
            "entity_save",
            kind="human",
            display_name="Jane Doe",
            add_aliases=[{"type": "github", "value": "jdoe"}],
            override_confirmation=True,
        )
        with self.assertRaisesRegex(
            ToolError,
            f"restoring {jane['id']} would give github:jdoe to two current entries "
            f"\\(also {override['id']}\\). Remove the alias from {override['id']} first",
        ):
            self.call("entity_save", id=jane["id"], restore=True)

    def test_a_restore_takes_no_other_changes(self):
        jane = self.jane()
        self.call("entity_forget", id=jane["id"])
        with self.assertRaisesRegex(ToolError, "restore takes no other changes"):
            self.call("entity_save", id=jane["id"], restore=True, display_name="Jane Roe")
        with self.assertRaisesRegex(ToolError, "restore takes no other changes"):
            self.call("entity_save", id=jane["id"], restore=True, kind="bot")

    def test_a_restore_of_an_unforgotten_entry_is_refused(self):
        jane = self.jane()
        with self.assertRaisesRegex(ToolError, "is not forgotten"):
            self.call("entity_save", id=jane["id"], restore=True)

    def test_removing_a_merge_inherited_alias_by_shape(self):
        jane, _dupe = self.merged_dupe()
        self.call(
            "entity_save",
            id=jane["id"],
            remove_aliases=[{"type": "email", "value": "j@example.com"}],
        )
        held = {
            (alias["type"], alias["value"])
            for alias in self.call("entity_get", id=jane["id"])["aliases"]
        }
        self.assertNotIn(("email", "j@example.com"), held)

    def test_removing_a_merge_inherited_alias_by_id(self):
        """The displayed row's raw owner is the absorbed entry; the
        removal resolves the owner through the current view, so naming
        the id the read showed works."""
        jane, _dupe = self.merged_dupe()
        inherited = next(
            alias
            for alias in self.call("entity_get", id=jane["id"])["aliases"]
            if alias["type"] == "email"
        )
        self.call("entity_save", id=jane["id"], remove_aliases=[inherited["id"]])
        held = {alias["type"] for alias in self.call("entity_get", id=jane["id"])["aliases"]}
        self.assertNotIn("email", held)

    def test_adding_back_a_merge_inherited_alias_skips_as_held(self):
        jane, _dupe = self.merged_dupe()
        before = len(self.queued())
        result = self.call(
            "entity_save",
            id=jane["id"],
            add_aliases=[{"type": "email", "value": "j@example.com"}],
        )
        self.assertEqual(result["status"], "ok")
        self.assertEqual(len(self.queued()), before)
        rows = self.store.conn.execute(
            "SELECT COUNT(*) AS n FROM entity_aliases WHERE value = 'j@example.com' "
            "AND deleted_at IS NULL"
        ).fetchone()["n"]
        self.assertEqual(rows, 1)

    def test_a_refused_save_applies_nothing(self):
        """The validation pass resolves every change before the first
        record ships, so a save naming an unresolvable acts_for leaves
        the rename unapplied and the queue untouched."""
        jane = self.jane()
        before = len(self.queued())
        with self.assertRaises(ToolError):
            self.call(
                "entity_save",
                id=jane["id"],
                display_name="Jane Roe",
                acts_for={"type": "github", "value": "ghost"},
            )
        self.assertEqual(len(self.queued()), before)
        self.assertEqual(self.call("entity_get", id=jane["id"])["display_name"], "Jane Doe")

    def test_a_save_against_a_merged_away_id_refuses(self):
        """The view keeps a row for a merged-away id; a save must not
        half-apply onto the remains (a rename would display nowhere).
        The refusal names the target and both ways out."""
        jane, dupe = self.merged_dupe()
        before = len(self.queued())
        with self.assertRaisesRegex(
            ToolError,
            f"{dupe['id']} is merged away into {jane['id']}; save against "
            f"{jane['id']} instead, or undo the merge first",
        ):
            self.call("entity_save", id=dupe["id"], display_name="Jane Roe")
        self.assertEqual(len(self.queued()), before)
        self.assertEqual(self.call("entity_get", id=jane["id"])["display_name"], "Jane Doe")

    def test_an_undo_ends_every_open_merged_into_row(self):
        """Two machines merged dupe into different targets before
        syncing; the newer row wins materialization and the older stays
        open. Ending only the winner would leave the loser to win the
        next recompute, so the undo ends every open row."""
        jane = self.jane()
        dupe = self.call("entity_save", kind="human", display_name="J. Doe")
        third = self.call("entity_save", kind="human", display_name="Jane Roe")
        self.store.apply_entity(
            self.raw_relation("m-old", dupe["id"], "merged_into", jane["id"], at=1)
        )
        self.store.apply_entity(
            self.raw_relation(
                "m-new", dupe["id"], "merged_into", third["id"], at=2, machine="host-b"
            )
        )
        self.assertEqual(
            self.call("entity_merge", id=dupe["id"], undo=True),
            {"status": "ok", "unmerged": dupe["id"]},
        )
        self.assertEqual(self.open_relations(dupe["id"], "merged_into"), [])
        self.assertEqual(self.call("entity_get", id=dupe["id"])["id"], dupe["id"])
        with self.assertRaisesRegex(ToolError, "is not merged into anything"):
            self.call("entity_merge", id=dupe["id"], undo=True)

    def test_an_acts_for_swap_ends_every_open_acts_for_row(self):
        """The same two-machine shape on the other verb: both stale rows
        end, leaving only the new relation open."""
        jane = self.jane()
        john = self.call("entity_save", kind="human", display_name="John Roe")
        agent = self.agent_for(jane["id"])
        self.store.apply_entity(
            self.raw_relation("r-old", agent["id"], "acts_for", jane["id"], at=1)
        )
        self.store.apply_entity(
            self.raw_relation("r-new", agent["id"], "acts_for", john["id"], at=2, machine="host-b")
        )
        sam = self.call("entity_save", kind="human", display_name="Sam Roe")
        self.call("entity_save", id=agent["id"], acts_for=sam["id"])
        open_rows = self.open_relations(agent["id"], "acts_for")
        self.assertEqual(len(open_rows), 1)
        row = self.store.conn.execute(
            "SELECT object_id FROM entity_relations WHERE id = ?", (open_rows[0],)
        ).fetchone()
        self.assertEqual(row["object_id"], sam["id"])
        current = self.store.conn.execute(
            "SELECT acts_for FROM current_entities WHERE id = ?", (agent["id"],)
        ).fetchone()
        self.assertEqual(current["acts_for"], sam["id"])

    def test_a_restore_without_an_id_is_refused(self):
        with self.assertRaisesRegex(ToolError, "restore needs the forgotten entry's id"):
            self.call("entity_save", restore=True)

    def test_a_create_cannot_remove_aliases(self):
        with self.assertRaisesRegex(ToolError, "a create carries no aliases to remove"):
            self.call(
                "entity_save",
                kind="human",
                display_name="Jane Doe",
                remove_aliases=[{"type": "name", "value": "X"}],
            )

    def test_the_get_refusal_covers_the_neither_case(self):
        with self.assertRaisesRegex(ToolError, "^pass id or alias: the entry to look up$"):
            self.call("entity_get")


class GetTests(EntityCommands):
    def test_a_lookup_by_id_and_by_alias(self):
        jane = self.jane()
        by_id = self.call("entity_get", id=jane["id"])
        by_alias = self.call("entity_get", alias={"type": "github", "value": "jdoe"})
        self.assertEqual(by_id["id"], jane["id"])
        self.assertEqual(by_alias["id"], jane["id"])
        self.assertEqual(by_id["kind"], "human")
        self.assertEqual([alias["value"] for alias in by_id["aliases"]], ["jdoe", "Jane Doe"])

    def test_an_unknown_alias_returns_the_hint(self):
        result = self.call("entity_get", alias={"type": "github", "value": "jdoe"})
        self.assertEqual(result["status"], "not_found")
        self.assertEqual(result["candidates"], [])
        self.assertIn("No entry holds github:jdoe", result["hint"])
        self.assertIn("Search by name with entity_find before creating one", result["hint"])

    def test_an_unknown_alias_suggests_candidates_by_name(self):
        jane = self.jane()
        result = self.call("entity_get", alias={"type": "github", "value": "jdoe2"})
        self.assertEqual(result["status"], "not_found")
        self.assertEqual(result["candidates"], [{"id": jane["id"], "display_name": "Jane Doe"}])

    def test_an_ambiguous_alias_names_both_holders_with_machine_and_time(self):
        jane = self.jane()
        self.sync_collision("e2")
        self.store.apply_entity(
            {
                "op": "alias_add",
                "id": "a2",
                "entity_id": "e2",
                "type": "github",
                "instance": "github.com",
                "value": "jdoe",
                "session": {
                    "machine": "other-host",
                    "tool": "test",
                    "conversation_id": "c",
                    "project": "",
                },
                "created_at": _stamp(2),
            }
        )
        result = self.call("entity_get", alias={"type": "github", "value": "jdoe"})
        self.assertEqual(result["status"], "ambiguous")
        holders = {holder["id"]: holder for holder in result["holders"]}
        self.assertEqual(sorted(holders), sorted([jane["id"], "e2"]))
        self.assertTrue(all(holder["added_by"] for holder in holders.values()))
        self.assertIn("other-host", holders["e2"]["added_by"][0])
        self.assertIn("Merge them with entity_merge", result["hint"])

    def test_a_single_name_match_returns_the_entry_and_a_hint(self):
        """A name lookup says what it does: one match comes back with
        the entry and a hint to say which was meant."""
        jane = self.jane()
        result = self.call("entity_get", alias={"type": "name", "value": "Jane Doe"})
        self.assertEqual(result["id"], jane["id"])
        self.assertIn("A name never resolves on its own", result["hint"])

    def test_the_alias_description_says_what_a_name_lookup_does(self):
        schema = GetInput.model_json_schema()
        self.assertIn(
            "a single match comes back with the entry and a hint",
            schema["properties"]["alias"]["description"],
        )

    def test_several_namesakes_come_back_as_candidates(self):
        self.jane()
        self.call(
            "entity_save",
            kind="human",
            display_name="Jane Smith",
            add_aliases=[{"type": "name", "value": "Jane Doe"}],
        )
        result = self.call("entity_get", alias={"type": "name", "value": "Jane Doe"})
        self.assertEqual(result["status"], "ambiguous")
        self.assertEqual(len(result["candidates"]), 2)
        self.assertIn("ask the user which one", result["hint"])

    def test_the_signature_resolves_the_agent(self):
        jane = self.jane()
        agent = self.agent_for(jane["id"])
        result = self.call(
            "entity_get",
            alias={"type": "github", "value": "jdoe"},
            text="Reviewbot is thinking on behalf of Jane. The retry loop is intentional.",
        )
        self.assertEqual(result["speaker"]["id"], agent["id"])
        self.assertEqual(result["speaker"]["kind"], "agent")
        self.assertEqual(result["matched_signature"], "Reviewbot is thinking on behalf of Jane")

    def test_a_quoted_line_is_dropped_before_matching(self):
        """A person quoting their agent's comment is not attributed to
        the agent: the quoted line goes before the signature check and
        before the marker check."""
        jane = self.jane()
        self.agent_for(jane["id"])
        result = self.call(
            "entity_get",
            alias={"type": "github", "value": "jdoe"},
            text="> Reviewbot is thinking on behalf of Jane.\n\nThanks for the review.",
        )
        self.assertEqual(result["speaker"]["id"], jane["id"])
        self.assertIsNone(result["matched_signature"])
        self.assertNotIn("hint", result)

    def test_a_signature_past_the_opening_lines_does_not_match(self):
        jane = self.jane()
        self.agent_for(jane["id"])
        result = self.call(
            "entity_get",
            alias={"type": "github", "value": "jdoe"},
            text="\n".join(
                [
                    "Line one.",
                    "Line two.",
                    "Line three.",
                    "Line four.",
                    "Reviewbot is thinking on behalf of Jane",
                ]
            ),
        )
        self.assertEqual(result["speaker"]["id"], jane["id"])
        self.assertIsNone(result["matched_signature"])

    def test_a_miss_with_an_agent_marker_carries_the_hint(self):
        jane = self.jane()
        result = self.call(
            "entity_get",
            alias={"type": "github", "value": "jdoe"},
            text="Reviewbot is thinking on behalf of Jane. The retry loop is intentional...",
        )
        self.assertEqual(result["speaker"]["id"], jane["id"])
        self.assertIsNone(result["matched_signature"])
        self.assertIn('The text reads as agent-written ("on behalf of")', result["hint"])
        self.assertIn(f"acts_for {jane['id']}", result["hint"])

    def test_a_miss_without_a_marker_stays_with_the_human(self):
        jane = self.jane()
        result = self.call(
            "entity_get",
            alias={"type": "github", "value": "jdoe"},
            text="Thanks for the review, looks good.",
        )
        self.assertEqual(result["speaker"]["id"], jane["id"])
        self.assertNotIn("hint", result)

    def test_the_signature_match_finds_a_chain_anchored_agent(self):
        """The agent's acts_for row names a human id that was later
        merged away; the match joins through the merge chain the way the
        agents listing does, so the text resolves to the agent instead
        of the miss hint telling the caller to create a duplicate."""
        jane = self.jane()
        absorbed = self.call("entity_save", kind="human", display_name="Jane Doe")
        agent = self.call(
            "entity_save",
            kind="agent",
            display_name="Reviewbot",
            acts_for=absorbed["id"],
            add_aliases=[{"type": "signature", "value": "Reviewbot is thinking on behalf of Jane"}],
        )
        self.call("entity_merge", id=absorbed["id"], into=jane["id"])
        result = self.call(
            "entity_get",
            alias={"type": "github", "value": "jdoe"},
            text="Reviewbot is thinking on behalf of Jane. Approved with comments.",
        )
        self.assertEqual(result["speaker"]["id"], agent["id"])
        self.assertEqual(result["matched_signature"], "Reviewbot is thinking on behalf of Jane")
        self.assertNotIn("hint", result)

    def test_name_suggestions_skip_merged_away_entries(self):
        """The candidate search reads the same current view find does:
        a merged-away id is a redirect, never a suggestion."""
        jane, _dupe = self.merged_dupe()
        result = self.call("entity_get", alias={"type": "github", "value": "jdoe2"})
        self.assertEqual(result["candidates"], [{"id": jane["id"], "display_name": "Jane Doe"}])

    def test_read_responses_carry_acts_for_as_an_object(self):
        """One form everywhere an agent is read: id and display name.
        A write response echoes the id the caller named."""
        jane = self.jane()
        agent = self.agent_for(jane["id"])
        self.assertEqual(agent["acts_for"], jane["id"])
        survivor = {"id": jane["id"], "display_name": "Jane Doe"}
        read = self.call("entity_get", id=agent["id"])
        self.assertEqual(read["acts_for"], survivor)
        with_text = self.call(
            "entity_get",
            alias={"type": "github", "value": "jdoe"},
            text="Reviewbot is thinking on behalf of Jane. Approved.",
        )
        self.assertEqual(with_text["speaker"]["acts_for"], survivor)
        found = self.call("entity_find", query="reviewbot")
        self.assertEqual(found["results"][0]["acts_for"], survivor)

    def test_two_matching_signatures_resolve_deterministically(self):
        """Two agents of one human whose signatures both match resolve
        oldest first, the order the agents listing shows — never row
        order's coin flip."""
        jane = self.jane()
        first = self.agent_for(jane["id"])
        self.agent_for(jane["id"], display_name="Reviewbot II")
        result = self.call(
            "entity_get",
            alias={"type": "github", "value": "jdoe"},
            text="Reviewbot is thinking on behalf of Jane. Approved.",
        )
        self.assertEqual(result["speaker"]["id"], first["id"])

    def test_an_agent_posting_from_its_own_account_spoke_itself(self):
        jane = self.jane()
        agent = self.agent_for(jane["id"])
        result = self.call(
            "entity_get",
            id=agent["id"],
            text="Reviewbot is thinking on behalf of Jane. Approved with comments.",
        )
        self.assertEqual(result["speaker"]["id"], agent["id"])
        self.assertIsNone(result["matched_signature"])
        self.assertNotIn("hint", result)

    def test_a_get_reports_a_relation_conflict(self):
        """Two machines related the agent to different humans before
        syncing; the read reports the competing rows, which machines
        wrote them, and which won — the way an alias collision does."""
        jane = self.jane()
        john = self.call("entity_save", kind="human", display_name="John Roe")
        agent = self.agent_for(jane["id"])
        self.store.apply_entity(
            self.raw_relation("r-old", agent["id"], "acts_for", john["id"], at=1)
        )
        read = self.call("entity_get", id=agent["id"])
        conflicts = read["relation_conflicts"]
        self.assertEqual(len(conflicts), 1)
        self.assertEqual(conflicts[0]["verb"], "acts_for")
        self.assertEqual(len(conflicts[0]["rows"]), 2)
        rendered = " | ".join(conflicts[0]["rows"])
        self.assertIn("r-old", rendered)
        self.assertIn("host-a", rendered)
        # Which won: the row the view settled on, the newest.
        tool_relates = [
            record["payload"]["id"]
            for record in self.queued()
            if record["kind"] == "entity" and record["payload"].get("verb") == "acts_for"
        ]
        self.assertEqual(conflicts[0]["kept"], tool_relates[-1])
        # The conflict is visible where the human's read lists the agent.
        human_read = self.call("entity_get", id=jane["id"])
        listed = next(a for a in human_read["agents"] if a["id"] == agent["id"])
        self.assertIn("relation_conflicts", listed)

    def test_the_agent_written_hint_outranks_the_name_hint(self):
        """The single-candidate name lookup used to overwrite the
        agent-written hint with the name hint; the actionable one is the
        speaker resolution's."""
        jane = self.jane()
        self.agent_for(jane["id"])
        result = self.call(
            "entity_get",
            alias={"type": "name", "value": "Jane Doe"},
            text="Generated by the review pipeline; see the logs.",
        )
        self.assertEqual(result["speaker"]["id"], jane["id"])
        self.assertIn("agent-written", result["hint"])
        self.assertNotIn("name never resolves", result["hint"])

    def test_a_merged_away_id_read_lands_on_the_target(self):
        """All three read paths land on the same entry: a merged-away id
        reads as the entry it became, with the target's name, aliases
        and observations. The observation predates the merge — a
        post-merge observe of the redirect id is refused."""
        jane = self.jane()
        dupe = self.call(
            "entity_save",
            kind="human",
            display_name="J. Doe",
            add_aliases=[{"type": "email", "value": "j@example.com"}],
        )
        self.call("entity_observe", entity=dupe["id"], content="Dense prose works.")
        self.call("entity_merge", id=dupe["id"], into=jane["id"])
        read = self.call("entity_get", id=dupe["id"])
        self.assertEqual(read["id"], jane["id"])
        self.assertEqual(read["display_name"], "Jane Doe")
        self.assertEqual([o["content"] for o in read["observations"]], ["Dense prose works."])
        self.assertNotEqual(read["aliases"], [])

    def test_a_single_candidate_name_lookup_with_text_resolves_the_speaker(self):
        jane = self.jane()
        agent = self.agent_for(jane["id"])
        result = self.call(
            "entity_get",
            alias={"type": "name", "value": "Jane Doe"},
            text="Reviewbot is thinking on behalf of Jane. Approved with comments.",
        )
        self.assertEqual(result["speaker"]["id"], agent["id"])
        self.assertEqual(result["matched_signature"], "Reviewbot is thinking on behalf of Jane")
        self.assertIn("A name never resolves on its own", result["hint"])

    def test_the_multi_candidate_hint_names_the_unused_text(self):
        self.jane()
        self.call(
            "entity_save",
            kind="human",
            display_name="Jane Smith",
            add_aliases=[{"type": "name", "value": "Jane Doe"}],
        )
        result = self.call(
            "entity_get",
            alias={"type": "name", "value": "Jane Doe"},
            text="Reviewbot is thinking on behalf of Jane.",
        )
        self.assertEqual(result["status"], "ambiguous")
        self.assertIn("The text was not used", result["hint"])

    def test_an_empty_normalized_signature_is_skipped_at_match(self):
        """A signature row synced from a machine that predated the
        write-time refusal strips to nothing; the matcher skips it
        instead of letting the empty needle claim every text."""
        jane = self.jane()
        agent = self.agent_for(jane["id"])
        self.store.apply_entity(
            {
                "op": "alias_add",
                "id": "a-empty",
                "entity_id": agent["id"],
                "type": "signature",
                "instance": "",
                "value": "*",
                "session": {
                    "machine": "other-host",
                    "tool": "test",
                    "conversation_id": "c",
                    "project": "",
                },
                "created_at": _stamp(2),
            }
        )
        result = self.call(
            "entity_get",
            alias={"type": "github", "value": "jdoe"},
            text="A perfectly ordinary comment with no signature.",
        )
        self.assertEqual(result["speaker"]["id"], jane["id"])
        self.assertIsNone(result["matched_signature"])

    def test_a_humans_read_includes_their_agents_observations(self):
        jane = self.jane()
        agent = self.agent_for(jane["id"])
        self.call("entity_observe", entity=agent["id"], content="Restates concessions as lists.")
        self.call("entity_observe", entity=jane["id"], content="Prefers a heads-up.")
        read = self.call("entity_get", id=jane["id"])
        self.assertEqual(
            [o["content"] for o in read["observations"]],
            ["Prefers a heads-up.", "Restates concessions as lists."],
        )
        self.assertEqual(read["agents"], [{"id": agent["id"], "display_name": "Reviewbot"}])

    def test_an_agents_read_excludes_their_humans_observations(self):
        jane = self.jane()
        agent = self.agent_for(jane["id"])
        self.call("entity_observe", entity=agent["id"], content="Restates concessions as lists.")
        self.call("entity_observe", entity=jane["id"], content="Prefers a heads-up.")
        read = self.call("entity_get", id=agent["id"])
        self.assertEqual(
            [o["content"] for o in read["observations"]], ["Restates concessions as lists."]
        )

    def test_get_needs_exactly_one_lookup(self):
        with self.assertRaisesRegex(ToolError, "pass id or alias"):
            self.call("entity_get")
        with self.assertRaisesRegex(ToolError, "pass id or alias"):
            self.call("entity_get", id="e1", alias={"type": "name", "value": "Jane"})


class FindTests(EntityCommands):
    def test_find_after_a_merge_lists_only_the_target(self):
        """A merged-away id is a redirect to its final target, not an
        entry of its own: the bare listing drops it, and a query
        matching a merge-inherited alias lands on the target alone."""
        jane, _dupe = self.merged_dupe()
        bare = self.call("entity_find")
        self.assertEqual([row["id"] for row in bare["results"]], [jane["id"]])
        searched = self.call("entity_find", query="j@example.com")
        self.assertEqual([row["id"] for row in searched["results"]], [jane["id"]])

    def test_a_name_search_matches_word_starts(self):
        jane = self.jane()
        result = self.call("entity_find", query="jane")
        self.assertEqual(result["count"], 1)
        row = result["results"][0]
        self.assertEqual(row["id"], jane["id"])
        self.assertEqual(row["matched"], "name: Jane Doe")
        self.assertEqual(row["aliases"], ["github:jdoe", "name:Jane Doe"])
        self.assertIn("A name never resolves on its own", result["hint"])
        self.assertIn("One match: use it and say which", result["hint"])

    def test_a_handle_search_matches_any_part_of_it(self):
        self.jane()
        result = self.call("entity_find", query="jdo")
        self.assertEqual(result["count"], 1)
        self.assertEqual(result["results"][0]["matched"], "github: jdoe")
        self.assertNotIn("hint", result)

    def test_a_slack_alias_renders_its_instance(self):
        self.jane(
            add_aliases=[
                {"type": "slack", "value": "U04ABC", "instance": "T0123"},
                {"type": "name", "value": "Jane Doe"},
            ]
        )
        result = self.call("entity_find", query="jane")
        self.assertEqual(result["results"][0]["aliases"], ["slack:T0123/U04ABC", "name:Jane Doe"])

    def test_an_empty_query_lists_every_current_entry(self):
        jane = self.jane()
        agent = self.agent_for(jane["id"])
        result = self.call("entity_find")
        self.assertEqual(result["count"], 2)
        self.assertEqual({row["id"] for row in result["results"]}, {jane["id"], agent["id"]})
        self.assertNotIn("hint", result)

    def test_agents_are_listed_with_the_human_they_act_for(self):
        jane = self.jane()
        agent = self.agent_for(jane["id"])
        result = self.call("entity_find", query="jane")
        human_row = next(row for row in result["results"] if row["kind"] == "human")
        self.assertEqual(human_row["agents"], [{"id": agent["id"], "display_name": "Reviewbot"}])
        agent_row = next(row for row in result["results"] if row["kind"] == "agent")
        self.assertEqual(agent_row["acts_for"], {"id": jane["id"], "display_name": "Jane Doe"})

    def test_the_kind_filter_drops_other_kinds(self):
        jane = self.jane()
        self.agent_for(jane["id"])
        result = self.call("entity_find", query="jane", kind="human")
        self.assertEqual(result["count"], 1)
        self.assertEqual(result["results"][0]["kind"], "human")

    def test_the_alias_type_filter_searches_that_surface_only(self):
        self.jane()
        self.assertEqual(self.call("entity_find", query="jane", alias_type="github")["count"], 0)
        self.assertEqual(self.call("entity_find", query="jdo", alias_type="github")["count"], 1)

    def test_bad_filter_values_name_the_valid_sets(self):
        with self.assertRaisesRegex(ToolError, "unknown kind 'person'; use one of"):
            self.call("entity_find", kind="person")
        with self.assertRaisesRegex(ToolError, "unknown alias type 'mastodon'; use one of"):
            self.call("entity_find", alias_type="mastodon")

    def test_a_signature_is_searchable(self):
        jane = self.jane()
        self.agent_for(jane["id"])
        result = self.call("entity_find", query="jane")
        agent_row = next(row for row in result["results"] if row["kind"] == "agent")
        self.assertEqual(agent_row["matched"], "signature: Reviewbot is thinking on behalf of Jane")
        # The signature identified the agent mechanically: no name hint.
        self.assertNotIn("hint", result)


class MergeTests(EntityCommands):
    def test_a_merge_gathers_aliases_and_observations_and_undo_returns_them(self):
        jane = self.jane()
        dupe = self.call(
            "entity_save",
            kind="human",
            display_name="J. Doe",
            add_aliases=[{"type": "slack", "value": "U999", "instance": "T1"}],
        )
        self.call("entity_observe", entity=dupe["id"], content="Dense prose works.")
        merged = self.call("entity_merge", id=dupe["id"], into=jane["id"])
        self.assertEqual(merged, {"status": "ok", "merged": dupe["id"], "into": jane["id"]})
        read = self.call("entity_get", id=jane["id"])
        held = {(alias["type"], alias["instance"], alias["value"]) for alias in read["aliases"]}
        self.assertIn(("slack", "T1", "U999"), held)
        self.assertEqual([o["content"] for o in read["observations"]], ["Dense prose works."])
        self.assertEqual(self.queued_ops()[-1], "relate")
        undone = self.call("entity_merge", id=dupe["id"], undo=True)
        self.assertEqual(undone, {"status": "ok", "unmerged": dupe["id"]})
        self.assertEqual(self.queued_ops()[-1], "unrelate")
        dupe_read = self.call("entity_get", id=dupe["id"])
        self.assertEqual([o["content"] for o in dupe_read["observations"]], ["Dense prose works."])
        self.assertEqual(
            [(alias["type"], alias["instance"], alias["value"]) for alias in dupe_read["aliases"]],
            [("slack", "T1", "U999")],
        )

    def test_a_merge_needs_the_same_kind(self):
        jane = self.jane()
        bot = self.call("entity_save", kind="bot", display_name="CI")
        with self.assertRaisesRegex(ToolError, "same kind"):
            self.call("entity_merge", id=bot["id"], into=jane["id"])

    def test_a_merge_into_itself_is_refused(self):
        jane = self.jane()
        with self.assertRaisesRegex(ToolError, "cannot merge into itself"):
            self.call("entity_merge", id=jane["id"], into=jane["id"])

    def test_a_second_merge_needs_the_undo_first(self):
        jane = self.jane()
        dupe = self.call("entity_save", kind="human", display_name="J. Doe")
        third = self.call("entity_save", kind="human", display_name="Jane Roe")
        self.call("entity_merge", id=dupe["id"], into=jane["id"])
        with self.assertRaisesRegex(ToolError, f"{dupe['id']} is already merged into {jane['id']}"):
            self.call("entity_merge", id=dupe["id"], into=third["id"])

    def test_a_merge_into_a_merged_entry_points_at_the_final_target(self):
        jane = self.jane()
        dupe = self.call("entity_save", kind="human", display_name="J. Doe")
        third = self.call("entity_save", kind="human", display_name="Jane Roe")
        self.call("entity_merge", id=dupe["id"], into=third["id"])
        with self.assertRaisesRegex(
            ToolError, f"{dupe['id']} is already merged into {third['id']}"
        ):
            self.call("entity_merge", id=jane["id"], into=dupe["id"])

    def test_an_unknown_reference_is_refused(self):
        jane = self.jane()
        with self.assertRaisesRegex(ToolError, "no entry holds github:ghost"):
            self.call("entity_merge", id={"type": "github", "value": "ghost"}, into=jane["id"])
        with self.assertRaisesRegex(ToolError, "a name alias never resolves on its own"):
            self.call("entity_merge", id=jane["id"], into={"type": "name", "value": "Jane Doe"})


class ObserveTests(EntityCommands):
    def test_an_observation_ships_one_record(self):
        jane = self.jane()
        result = self.call("entity_observe", entity=jane["id"], content="Prefers a heads-up.")
        self.assertEqual(result, {"status": "ok", "id": result["id"], "entity": jane["id"]})
        self.assertEqual(self.queued_ops()[-1], "observe")

    def test_the_cap_is_a_hard_refusal(self):
        jane = self.jane()
        with self.assertRaisesRegex(
            ToolError, "an observation carries up to 1200 characters; this one is 1201"
        ):
            self.call("entity_observe", entity=jane["id"], content="x" * 1201)

    def test_exactly_the_cap_is_fine(self):
        jane = self.jane()
        result = self.call("entity_observe", entity=jane["id"], content="x" * 1200)
        self.assertEqual(result["status"], "ok")

    def test_observing_a_merged_away_id_refuses(self):
        """The three writes agree a redirect id is not addressable; the
        read chain-resolves, so nothing is lost by aiming at the target."""
        jane, dupe = self.merged_dupe()
        with self.assertRaisesRegex(
            ToolError,
            f"{dupe['id']} is merged away into {jane['id']}; observe {jane['id']} instead",
        ):
            self.call("entity_observe", entity=dupe["id"], content="Dense prose works.")
        self.assertEqual(self.call("entity_get", id=jane["id"])["observations"], [])

    def test_replaces_adds_and_removes_in_the_same_call(self):
        jane = self.jane()
        agent = self.agent_for(jane["id"])
        first = self.call("entity_observe", entity=agent["id"], content="Restates concessions.")
        result = self.call(
            "entity_observe", entity=agent["id"], replaces=first["id"], content="Does not restate."
        )
        self.assertEqual(result["replaced"], first["id"])
        self.assertEqual(self.queued_ops()[-2:], ["observe", "unobserve"])
        read = self.call("entity_get", id=agent["id"])
        self.assertEqual([o["content"] for o in read["observations"]], ["Does not restate."])

    def test_replaces_needs_an_open_observation_about_the_same_entry(self):
        jane = self.jane()
        agent = self.agent_for(jane["id"])
        human_note = self.call("entity_observe", entity=jane["id"], content="Prefers a heads-up.")
        with self.assertRaisesRegex(ToolError, f"{human_note['id']} is not an open observation"):
            self.call("entity_observe", entity=agent["id"], replaces=human_note["id"], content="x")
        agent_note = self.call("entity_observe", entity=agent["id"], content="Restates.")
        self.call("entity_forget", id=agent_note["id"])
        with self.assertRaisesRegex(ToolError, "no open observation"):
            self.call("entity_observe", entity=agent["id"], replaces=agent_note["id"], content="x")


class ForgetTests(EntityCommands):
    def test_a_forgotten_entry_drops_out_of_lookups_and_comes_back(self):
        jane = self.jane()
        self.call("entity_observe", entity=jane["id"], content="Prefers a heads-up.")
        self.assertEqual(
            self.call("entity_forget", id=jane["id"]), {"status": "ok", "forgotten": jane["id"]}
        )
        self.assertEqual(
            self.call("entity_get", alias={"type": "github", "value": "jdoe"})["status"],
            "not_found",
        )
        self.assertEqual(self.call("entity_find", query="jane")["count"], 0)
        self.call("entity_save", id=jane["id"], restore=True)
        read = self.call("entity_get", id=jane["id"])
        self.assertEqual([o["content"] for o in read["observations"]], ["Prefers a heads-up."])

    def test_the_forget_record_carries_the_session_and_binds_the_row(self):
        jane = self.jane()
        self.call("entity_forget", id=jane["id"])
        records = [record for record in self.queued() if record["kind"] == "forget"]
        self.assertEqual(len(records), 1)
        self.assertEqual(records[0]["payload"]["table"], "entities")
        self.assertEqual(records[0]["payload"]["id"], jane["id"])
        self.assertEqual(records[0]["payload"]["session"]["machine"], "testbox")
        row = self.store.conn.execute(
            "SELECT id FROM entity_forgets WHERE deleted_at IS NULL"
        ).fetchone()
        self.assertEqual(row["id"], records[0]["record_id"])

    def test_removing_an_observation_by_id(self):
        jane = self.jane()
        note = self.call("entity_observe", entity=jane["id"], content="Prefers a heads-up.")
        result = self.call("entity_forget", id=note["id"])
        self.assertEqual(result, {"status": "ok", "removed": note["id"]})
        self.assertEqual(self.call("entity_get", id=jane["id"])["observations"], [])

    def test_an_id_that_is_neither_entry_nor_observation_is_refused(self):
        with self.assertRaisesRegex(ToolError, "entry ids start with e, observation ids with o"):
            self.call("entity_forget", id="x1")

    def test_forgetting_twice_names_the_state(self):
        jane = self.jane()
        self.call("entity_forget", id=jane["id"])
        with self.assertRaisesRegex(ToolError, "already forgotten"):
            self.call("entity_forget", id=jane["id"])

    def test_forgetting_a_merged_away_id_refuses(self):
        """The merged-away id is the redirect the survivor's reads ride
        on; forgetting it would sever the gathered aliases and
        observations. The refusal names the survivor and the way out."""
        jane, dupe = self.merged_dupe()
        with self.assertRaisesRegex(
            ToolError,
            f"{dupe['id']} is merged away into {jane['id']}; forget {jane['id']} instead",
        ):
            self.call("entity_forget", id=dupe["id"])
        self.assertEqual(self.call("entity_get", id=dupe["id"])["id"], jane["id"])


if __name__ == "__main__":
    unittest.main()
