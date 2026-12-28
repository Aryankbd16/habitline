"""Verify real Production app data on either side of the signed API 34 upgrade."""

import argparse
import base64
from collections import Counter
import hashlib
import io
import json
from operator import itemgetter
from pathlib import Path
import re
import sqlite3
import ssl
import subprocess
import time
from urllib.request import HTTPSHandler, ProxyHandler, Request, build_opener
from xml.etree import ElementTree
import zipfile

from stage_c_smoke import adb, find, hierarchy, input_text, launch, tap


DOWNLOADS = "/sdcard/Download/"
SEED = "HabitlineUpgradeSeed.habitline"
FLEXIBLE_SEED = "HabitlineFlexibleSeed.habitline"
EXPORT = "habitline-backup.habitline"
PROFILE = "UpgradeCheck"
HABIT = "⭐ UpgradeHistory"
NEW_HABIT = "UpgradeToday"
PAIRED = "Paired. The laptop verified this device’s certificate."
PAIRING_DIALOG = "Enter pairing details"
PAIRING_TEXT_CHUNK = 64
WIDGET_HOST = "com.habitline.upgradefixture/.WidgetHostActivity"
WIDGET_HOST_START = ("shell", "am", "start", "-W", "-f", "0x18000000", "-n", WIDGET_HOST)


def require(condition, message):
    if not condition:
        raise AssertionError(message)


def wait_for(description, read):
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        value = read()
        if value is not None:
            return value
        time.sleep(0.25)
    raise AssertionError(f"Timed out waiting for {description}")


def visible_node(description, matches):
    def read():
        try:
            tree = hierarchy()
        except (subprocess.CalledProcessError, ElementTree.ParseError):
            return None
        for node in tree.iter("node"):
            if matches(node) and node.get("bounds") not in (None, "[0,0][0,0]"):
                return node
        return None
    # Never dump the pairing dialog hierarchy to CI logs or artifacts.
    return wait_for(description, read)


def touch(node):
    left, top, right, bottom = map(int, re.findall(r"\d+", node.get("bounds", "")))
    require(left < right and top < bottom, "Control has no visible touch area")
    adb("shell", "input", "tap", str((left + right) // 2), str((top + bottom) // 2))


def document_control(description, matches):
    return visible_node(description, lambda node:
                        node.get("package", "").endswith(".documentsui") and matches(node))


def open_downloads():
    locations = ("Show roots", "Open navigation drawer")
    def is_downloads(node):
        return node.get("text") == "Downloads" and node.get("resource-id", "").endswith(":id/title")
    choice = document_control("the file picker's location menu or Downloads",
                              lambda node: is_downloads(node) or node.get("content-desc") in locations)
    if not is_downloads(choice):
        touch(choice)
        choice = document_control("Downloads", is_downloads)
    touch(choice)


def read_backup(data):
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        require(archive.namelist() == ["manifest.json", "records.ndjson"], "Unexpected tracker archive entries")
        manifest = json.loads(archive.read("manifest.json"))
        payload = archive.read("records.ndjson")
    require(manifest["format"] == "habitline-backup" and manifest["version"] == 1 and
            manifest["bytes"] == len(payload) and manifest["sha256"] == hashlib.sha256(payload).hexdigest(),
            "Invalid tracker archive or payload checksum")
    records = [json.loads(line) for line in payload.splitlines()]
    counts = Counter(record["type"] for record in records)
    require(counts == Counter(manifest["records"]), "Tracker archive record counts differ")
    return manifest["source"]["profile"], records


def collect_backup():
    filename = DOWNLOADS + EXPORT
    adb("shell", "test", "!", "-e", filename)
    tap("portable_export", scroll=True, enabled="true")
    open_downloads()
    touch(document_control("Save", lambda node: node.get("text", "").lower() == "save"
                           and node.get("clickable") == "true"))

    def read():
        exported = subprocess.run(["adb", "exec-out", "cat", filename], capture_output=True, timeout=10)
        if exported.returncode == 0 and zipfile.is_zipfile(io.BytesIO(exported.stdout)):
            return read_backup(exported.stdout)
        return None

    snapshot = wait_for("a complete tracker export in Downloads", read)
    adb("shell", "rm", filename)
    return snapshot


def data_rows(records, kind):
    return [record["data"] for record in records if record["type"] == kind]


def verify_seed(seed, actual, today):
    habits = data_rows(actual, "habit")
    fresh = [habit for habit in habits if habit["name"] == NEW_HABIT]
    require(len(habits) == len(data_rows(seed, "habit")) + 1 and len(fresh) == 1,
            "Expected exactly the imported and newly created habits")
    fresh_id = fresh[0]["id"]
    today_marks = {row["id"]: row["habit"] for row in data_rows(actual, "completion") if row["day"] == today}
    for kind in ("habit", "goal", "challenge", "completion", "xp"):
        records = data_rows(actual, kind)
        if kind == "habit":
            records = [record for record in records if record["id"] != fresh_id]
        elif kind in ("completion", "xp"):
            today_rows = [record for record in records if record["day"] == today]
            recent = Counter(record["habit"] for record in today_rows)
            require(recent == Counter(["upgrade-history", fresh_id]),
                    f"Expected one {kind} row for each habit today")
            if kind == "xp":
                require(all(row["kind"] == "award" and row["amount"] == 10 and
                            today_marks.get(row["completion"]) == row["habit"] for row in today_rows),
                        "Today's completions did not produce two matching 10 XP awards")
            records = [record for record in records if record["day"] != today]
        record_key = itemgetter("completion", "kind") if kind == "xp" else itemgetter("id")
        # Room stores points as a Double, even when the imported JSON uses an integer.
        require(sorted(records, key=record_key) == sorted(data_rows(seed, kind), key=record_key),
                f"Imported {kind} history or reminder values differ from the fixture")


def canonical(record):
    return json.dumps(record, sort_keys=True)


def verify_restored(before, after):
    require(before[0] == after[0], "The Room profile ID changed across the signed upgrade")
    for kind in sorted({record["type"] for record in before[1] + after[1]}):
        require(Counter(canonical(record) for record in before[1] if record["type"] == kind) ==
                Counter(canonical(record) for record in after[1] if record["type"] == kind),
                f"{kind} records were missing, changed, or duplicated after the signed upgrade")


def verify_flexible_export(before, fixtures, after):
    expected = data_rows(fixtures, "habit")
    ids = {row["id"] for row in expected}
    imported = [row for row in data_rows(after[1], "habit") if row["id"] in ids]
    # The archive codec and Room may serialize equal numerical points differently.
    require(sorted(imported, key=itemgetter("id")) == sorted(expected, key=itemgetter("id")),
            "Flexible schedule records did not round-trip with their exact values")
    unchanged = [record for record in after[1]
                 if record["type"] != "habit" or record["data"]["id"] not in ids]
    verify_restored(before, (after[0], unchanged))


def import_fixture(directory, filename):
    adb("push", str(directory / filename), DOWNLOADS + filename)
    tap("nav_profile")
    tap("portable_import", scroll=True, enabled="true")
    open_downloads()
    touch(document_control(filename, lambda node: node.get("text") == filename))
    touch(visible_node("enabled Merge confirmation", lambda node:
                       node.get("resource-id") == "android:id/button1"
                       and node.get("text", "").lower() == "merge" and node.get("enabled") == "true"))


def seed_tracker(directory):
    launch()
    import_fixture(directory, SEED)
    tap("nav_dashboard")
    find("habitName", text=HABIT, scroll=True)
    tap("fabAdd", scroll=True)
    input_text("input_name", NEW_HABIT, NEW_HABIT)
    tap("save_habit", scroll=True, enabled="true")
    find("habitName", text="⭐ " + NEW_HABIT, scroll=True)
    tap("checkButton", enabled="true", selected="false", scroll=True)
    find("daily_percent", text="50%", scroll="up")
    tap("checkButton", enabled="true", selected="false", scroll=True)
    find("daily_percent", text="100%", scroll="up")
    tap("nav_profile")
    tap("profile_settings", scroll=True)
    input_text("profile_name", PROFILE, PROFILE)
    tap("save_profile", scroll=True, enabled="true")
    find("profile_hero_name", text=PROFILE, scroll="up")


def verify_room_schema(directory, version):
    # Only the disposable userdebug emulator permits reading the installed app's database.
    adb("shell", "am", "force-stop", "com.habitline")
    source = "/data/user/0/com.habitline/databases/habitline.db"
    snapshot = directory / f"room-{version}.db"
    adb("pull", source, str(snapshot))
    if subprocess.run(["adb", "shell", "test", "-f", source + "-wal"], timeout=10).returncode == 0:
        adb("pull", source + "-wal", str(snapshot) + "-wal")
    schema = Path("android/app/schemas/com.habitline.data.TrackerDatabase") / f"{version}.json"
    expected_hash = json.loads(schema.read_text())["database"]["identityHash"]
    with sqlite3.connect(snapshot) as db:
        require(db.execute("PRAGMA user_version").fetchone() == (version,), f"Expected Room version {version}")
        require(db.execute("SELECT identity_hash FROM room_master_table WHERE id = 42").fetchone() == (expected_hash,),
                f"Room version {version} did not match the reviewed schema")
        return {str(widget): habit for widget, habit in db.execute("SELECT widgetId, habitId FROM widget_bindings")}


def widget_associations():
    raw = adb("exec-out", "cat", "/data/user/0/com.habitline/shared_prefs/launcher-selections.xml")
    return {item.get("name"): item.text for item in ElementTree.fromstring(raw).findall("string")}


def verify_widget_name(name, legacy):
    if legacy:
        find("widget_habit_1", text="⭐ " + name)
    else:
        find("focus_name", text=name)


def configure_widgets(baseline_code=10):
    legacy = baseline_code == 9

    def text_control(label):
        return visible_node(label, lambda node: node.get("package") == "com.habitline" and
                            node.get("text", "").casefold() == label.casefold())

    names = ("UpgradeHistory",) if legacy else ("UpgradeHistory", NEW_HABIT)
    for name in names:
        adb(*WIDGET_HOST_START, "--ez", "todayWidget", str(legacy).lower())
        if legacy:
            touch(text_control("⭐ " + name))
        else:
            touch(text_control(name))
            touch(text_control("Use widget"))
        verify_widget_name(name, legacy)
    launch()


def fixture_client(directory):
    ready = json.loads((directory / "ready.json").read_text(encoding="utf-8"))
    anchor = base64.urlsafe_b64decode(ready["anchor"] + "===")
    require(hashlib.sha256(anchor).hexdigest() == ready["fingerprint"], "Pairing fixture CA pin mismatch")
    context = ssl.create_default_context(cadata=ssl.DER_cert_to_PEM_cert(anchor))
    client = build_opener(ProxyHandler({}), HTTPSHandler(context=context))

    def request(endpoint, data=None):
        body = None if data is None else json.dumps(data).encode("utf-8")
        query = Request(f"https://127.0.0.1:{int(ready['control'])}/{endpoint}", data=body,
                        headers={"Content-Type": "application/json"})
        with client.open(query, timeout=10) as response:
            return json.load(response)
    return request


def enter_pairing_text(hint, value):
    require(re.fullmatch(r"[A-Za-z0-9:._-]{1,4000}", value), "Unexpected fixture pairing text")
    observed = {}

    def read(expected, focused):
        try:
            tree = hierarchy()
        except (subprocess.SubprocessError, OSError, ElementTree.ParseError):
            observed.update(dialog=None, editors=[])
            return None
        nodes = [node for node in tree.iter("node") if node.get("package") == "com.habitline"]
        dialog = any(node.get("text") == PAIRING_DIALOG for node in nodes)
        editors = []
        match = None
        for node in nodes:
            if node.get("class") != "android.widget.EditText":
                continue
            text = node.get("text", "")
            bounds = tuple(map(int, re.findall(r"-?\d+", node.get("bounds", ""))))
            visible = len(bounds) == 4 and bounds[0] < bounds[2] and bounds[1] < bounds[3]
            enabled = node.get("enabled") == "true"
            has_focus = node.get("focused") == "true"
            editors.append(dict(length=len(text), visible=visible, enabled=enabled, focused=has_focus,
                                expected_prefix=expected.startswith(text)))
            if dialog and visible and enabled and text == expected and (has_focus or not focused):
                match = node
        observed.update(dialog=dialog, editors=editors)
        return match

    def confirm(description, expected, focused=True):
        return wait_for(description, lambda: read(expected, focused))

    progress = 0
    stage = "find field"
    try:
        field = confirm(f"visible and enabled {hint} field", hint, focused=False)
        stage = "focus field"
        touch(field)
        confirm(f"input focus on {hint}", hint)
        # Android's input command synthesizes individual key events. Check the
        # focused editor after each batch before sending any additional events.
        for start in range(0, len(value), PAIRING_TEXT_CHUNK):
            end = min(start + PAIRING_TEXT_CHUNK, len(value))
            stage = f"type characters {start + 1}–{end}"
            subprocess.run(["adb", "shell", "input", "text", value[start:end]],
                           capture_output=True, check=True, timeout=30)
            stage = f"read back {end} characters"
            confirm(f"{hint} input through character {end} of {len(value)}", value[:end])
            progress = end
    except (AssertionError, subprocess.SubprocessError, OSError):
        # Command exceptions can contain the offer, so use only the saved metadata.
        print(f"Pairing input diagnostics for {hint}: stage={stage}, verified={progress}/{len(value)}, "
              f"active_dialog={observed.get('dialog')}, editors={observed.get('editors', [])}", flush=True)
        raise AssertionError(f"Could not verify {hint} entry after {progress} of {len(value)} characters") from None
    print(f"Verified {hint} in the focused dialog field ({progress} characters).", flush=True)


def dismiss_pairing_keyboard():
    if "mInputShown=true" in adb("shell", "dumpsys", "input_method"):
        adb("shell", "input", "keyevent", "KEYCODE_BACK")
        wait_for("pairing keyboard to close", lambda:
                 True if "mInputShown=false" in adb("shell", "dumpsys", "input_method") else None)


def registered_device(request):
    devices = request("upgrade-pairing")["devices"]
    require(len(devices) == 1, "Expected exactly one laptop registration")
    device = devices[0]
    require(device["paired"] and not device["revoked"] and device["certificateFingerprint"] and device["last_seen"],
            "No active device certificate authenticated with the pairing fixture")
    return device


def pair_baseline(directory, baseline_code):
    request = fixture_client(directory)
    tap("nav_profile")
    tap("local_pairing", scroll=True)
    tap("pair_manual", scroll=True)
    offer = request("offer")
    manual = "habitline-pair:v1:" + base64.urlsafe_b64encode(
        json.dumps(offer, separators=(",", ":")).encode()).decode().rstrip("=")
    enter_pairing_text("Laptop Wi-Fi IP address", offer["ip"])
    enter_pairing_text("One-time pairing code from laptop Settings", manual)
    dismiss_pairing_keyboard()
    touch(visible_node("enabled pairing details confirmation", lambda node:
                       node.get("package") == "com.habitline" and node.get("resource-id") == "android:id/button1"
                       and node.get("enabled") == "true" and node.get("text", "").lower() == "ok"))
    detail = find("pair_detail", scroll=True).get("text", "")
    require("".join(ch for ch in detail.split("Laptop fingerprint ", 1)[-1] if not ch.isspace()) ==
            offer["fingerprint"], "Displayed laptop fingerprint differs from the fixture")
    tap("pair_verify", scroll="up")
    code = find("pair_comparison_code", scroll=True).get("text", "")
    require(re.fullmatch(r"[0-9]{6}", code), "Phone did not display a six-digit approval code")
    claim = wait_for("the phone's pending enrollment", lambda: request("upgrade-pairing")["pending"])
    request("approve", {"claim": claim, "code": code})
    find("pair_status", text=PAIRED, scroll="up")
    registered_device(request)
    print(f"Code {baseline_code} completed real pinned pairing, laptop approval, and mTLS device authentication.")
    adb("shell", "input", "keyevent", "KEYCODE_BACK")
    find("profile_hero_name", text=PROFILE, scroll="up")
    before = collect_backup()
    _, expected = read_backup((directory / SEED).read_bytes())
    today = adb("shell", "date", "+%F").strip()
    verify_seed(expected, before[1], today)
    (directory / "before.json").write_text(json.dumps(before), encoding="utf-8")
    configure_widgets(baseline_code)
    if baseline_code == 10:
        widgets = widget_associations()
        ids = {row["name"]: row["id"] for row in data_rows(before[1], "habit")}
        require(len(widgets) == 2 and set(widgets.values()) == {ids["UpgradeHistory"], ids[NEW_HABIT]},
                "Each widget must have its own configured habit")
        verify_room_schema(directory, 6)
    else:
        widgets = verify_room_schema(directory, 5)
        require(len(widgets) == 1 and set(widgets.values()) == {"upgrade-history"},
                "The Today widget must have its own configured habit")
    (directory / "widgets.json").write_text(json.dumps(widgets), encoding="utf-8")
    (directory / "paired.json").write_text(json.dumps(registered_device(request)), encoding="utf-8")
    print(f"Code {baseline_code} exported verified history, XP, goals, challenges, schedules, and reminders.")


def verify_upgrade(directory, baseline_code):
    launch()
    find("habitName", text=HABIT, scroll=True)
    find("checkButton", selected="true", scroll=True)
    tap("nav_profile")
    find("profile_hero_name", text=PROFILE)
    baseline = json.loads((directory / "before.json").read_text(encoding="utf-8"))
    after_upgrade = collect_backup()
    verify_restored(baseline, after_upgrade)
    print("Signed upgrade preserved the profile, habit, historical completions, XP, and exact reminder schedule.")
    tap("local_pairing", scroll=True)
    find("pair_status", text=PAIRED)
    before = json.loads((directory / "paired.json").read_text(encoding="utf-8"))
    after = registered_device(fixture_client(directory))
    for field in ("id", "profile", "identity", "certificateFingerprint", "paired"):
        require(before[field] == after[field], f"Pairing {field} changed across the signed upgrade")
    require(after["last_seen"] > before["last_seen"], "No new mTLS connection used the saved pairing")
    print("The existing pairing reconnected with its original device identity and active certificate.")
    saved_widgets = widget_associations() if baseline_code == 10 else None
    legacy_widgets = verify_room_schema(directory, 7)
    if saved_widgets is None:
        saved_widgets = legacy_widgets
    require(saved_widgets == json.loads((directory / "widgets.json").read_text(encoding="utf-8")),
            "Widget associations changed across the signed upgrade")
    names = {habit["id"]: habit["name"] for habit in data_rows(after_upgrade[1], "habit")}
    for widget_id, habit_id in saved_widgets.items():
        adb(*WIDGET_HOST_START, "--ei", "appWidgetId", widget_id)
        verify_widget_name(names[habit_id], baseline_code == 9)
    previous_schema = 5 if baseline_code == 9 else 6
    print(f"Verified the Room {previous_schema} to 7 migration and saved widget associations.")
    launch()
    import_fixture(directory, FLEXIBLE_SEED)
    actual = collect_backup()
    _, added = read_backup((directory / FLEXIBLE_SEED).read_bytes())
    verify_flexible_export(after_upgrade, added, actual)
    print("Both flexible schedule types were imported and exported without changing existing data.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("phase", choices=("seed", "pair", "verify"))
    parser.add_argument("directory", type=Path)
    parser.add_argument("--baseline-code", type=int, choices=(9, 10), required=True)
    args = parser.parse_args()
    if args.phase == "seed":
        seed_tracker(args.directory)
    elif args.phase == "pair":
        pair_baseline(args.directory, args.baseline_code)
    else:
        verify_upgrade(args.directory, args.baseline_code)
