"""Check pairing dialog automation without a device or a live pairing offer."""

from contextlib import redirect_stdout
import io
import subprocess
import unittest
from unittest.mock import patch
from xml.etree import ElementTree

import production_upgrade_smoke as smoke


class UpgradePreservation(unittest.TestCase):
    def test_flexible_export_checks_targets_and_preexisting_data(self):
        original = dict(type="completion", data=dict(id="c", day="2021-04-02"))
        new = dict(type="habit", data=dict(id="weekly", revisions=[dict(frequency="weekly_count", target=3, points=1)]))
        exported = dict(type="habit", data=dict(id="weekly", revisions=[dict(frequency="weekly_count", target=3, points=1.0)]))
        smoke.verify_flexible_export(("p", [original]), [new], ("p", [original, exported]))
        with self.assertRaisesRegex(AssertionError, "Flexible schedule records"):
            smoke.verify_flexible_export(("p", [original]), [new], ("p", [original]))
        with self.assertRaisesRegex(AssertionError, "duplicated"):
            smoke.verify_flexible_export(("p", [original]), [new], ("p", [original, original, exported]))

    def test_every_record_and_the_profile_must_survive(self):
        records = [
            dict(type="habit", data=dict(id="a", reminderTime="07:13,18:47", reminderDays=42,
                                        evolution=[dict(id="target-a")], revisions=[dict(frequency="weekly", days=42)])),
            dict(type="completion", data=dict(id="c", day="2021-04-02", targetVersion="target-a", xp=10)),
        ]
        smoke.verify_restored(("profile", records), ("profile", list(reversed(records))))
        with self.assertRaisesRegex(AssertionError, "profile ID"):
            smoke.verify_restored(("profile", records), ("different", records))
        for changed in (
            records + [records[1]], records[:1],
            [records[0], dict(type="completion", data=dict(records[1]["data"], day="2021-04-03"))],
            [dict(type="habit", data=dict(records[0]["data"], reminderDays=127)), records[1]],
        ):
            with self.assertRaisesRegex(AssertionError, "missing, changed, or duplicated"):
                smoke.verify_restored(("profile", records), ("profile", changed))


class PairingTextEntry(unittest.TestCase):
    hint = "One-time pairing code from laptop Settings"
    value = "habitline-pair:v1:" + "Fixture-Value_123" * 12

    def setUp(self):
        self.text = ""
        self.focused = False

    def hierarchy(self):
        tree = ElementTree.Element("hierarchy")
        ElementTree.SubElement(tree, "node", package="com.habitline", text=smoke.PAIRING_DIALOG)
        ElementTree.SubElement(tree, "node", package="com.habitline", text=self.text or self.hint,
                               bounds="[10,20][110,120]", enabled="true", **{
                                   "class": "android.widget.EditText",
                                   "focused": str(self.focused).lower(),
                               })
        return tree

    def input(self, *args):
        if args[:3] == ("shell", "input", "tap"):
            self.focused = True
        else:
            self.assertEqual(args[:3], ("shell", "input", "text"))
            self.assertTrue(self.focused)
            self.assertLessEqual(len(args[3]), smoke.PAIRING_TEXT_CHUNK)
            self.text += args[3]

    def read_once(self, description, read):
        result = read()
        if result is None:
            raise AssertionError(description)
        return result

    def run_entry(self, adb):
        with patch.object(smoke, "hierarchy", side_effect=self.hierarchy), \
                patch.object(smoke, "adb", side_effect=adb), \
                patch.object(smoke.subprocess, "run", side_effect=lambda command, **kwargs: adb(*command[1:])), \
                patch.object(smoke, "wait_for", side_effect=self.read_once):
            smoke.enter_pairing_text(self.hint, self.value)

    def test_focus_precedes_input_and_each_batch_round_trips(self):
        output = io.StringIO()
        with redirect_stdout(output):
            self.run_entry(self.input)
        self.assertEqual(self.text, self.value)
        self.assertNotIn(self.value, output.getvalue())

    def test_stops_at_incomplete_readback_without_printing_text(self):
        def truncate(*args):
            self.input(*args)
            self.text = self.text[:-1]

        output = io.StringIO()
        with redirect_stdout(output), self.assertRaisesRegex(AssertionError, "after 0 of "):
            self.run_entry(truncate)
        self.assertEqual(len(self.text), smoke.PAIRING_TEXT_CHUNK - 1)
        self.assertIn("'length': 63", output.getvalue())
        self.assertNotIn(self.text, output.getvalue())

    def test_reports_focus_loss_and_redacts_adb_command_failure(self):
        output = io.StringIO()
        with redirect_stdout(output), self.assertRaisesRegex(AssertionError, "after 0 of "):
            self.run_entry(lambda *args: self.assertEqual(args[:3], ("shell", "input", "tap")))
        self.assertIn("'focused': False", output.getvalue())

        def command_failure(*args):
            if args[2] == "text":
                raise subprocess.CalledProcessError(1, args)
            self.input(*args)

        with redirect_stdout(output), self.assertRaises(AssertionError) as caught:
            self.run_entry(command_failure)
        self.assertNotIn(self.value[:smoke.PAIRING_TEXT_CHUNK], output.getvalue())
        self.assertNotIn(self.value[:smoke.PAIRING_TEXT_CHUNK], str(caught.exception))
