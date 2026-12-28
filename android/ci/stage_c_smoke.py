"""Exercise the installed Stage C APK through the native UI with radios off."""

import argparse
import re
import subprocess
import time
from xml.etree import ElementTree

from prototype_smoke import ACTIVITY, PACKAGE, adb


PREFIX = PACKAGE + ":id/"
WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]


def hierarchy():
    adb("shell", "uiautomator", "dump", "/sdcard/stage-c-window.xml")
    return ElementTree.fromstring(adb("exec-out", "cat", "/sdcard/stage-c-window.xml"))


def find(resource, *, scroll=False, **attributes):
    resource_id = resource if ":id/" in resource else PREFIX + resource
    tree = None
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        try:
            tree = hierarchy()
        except (subprocess.CalledProcessError, ElementTree.ParseError):
            continue
        for node in tree.iter("node"):
            bounds = [int(value) for value in re.findall(r"\d+", node.get("bounds", ""))]
            if (node.get("resource-id") == resource_id and len(bounds) == 4 and
                    bounds[2] > bounds[0] and bounds[3] > bounds[1] and
                    all(matches(node, key, value) for key, value in attributes.items())):
                return node
        if scroll:
            width, height = map(int, re.findall(r"(\d+)x(\d+)", adb("shell", "wm", "size"))[-1])
            # wm size uses the display's natural orientation. Touch coordinates use the current rotation.
            if tree.get("rotation") in ("1", "3"):
                width, height = height, width
            upper, lower = height // 3, height * 3 // 4
            start, end = (upper, lower) if scroll == "up" else (lower, upper)
            center = str(width // 2)
            adb("shell", "input", "swipe", center, str(start), center, str(end), "350")
        else:
            time.sleep(0.2)
    if tree is not None:
        ElementTree.ElementTree(tree).write("android/stage-c-window.log", encoding="utf-8")
    raise AssertionError(f"Timed out waiting for {resource_id} {attributes}")


def matches(node, key, value):
    actual = node.get(key, "")
    return actual.split() == value.split() if key == "text" else actual == value


def tap(resource, **attributes):
    left, top, right, bottom = map(int, re.findall(r"\d+", find(resource, **attributes).get("bounds")))
    adb("shell", "input", "tap", str((left + right) // 2), str((top + bottom) // 2))


def launch():
    adb("shell", "am", "start", "-W", "-n", ACTIVITY)


def restart():
    adb("shell", "am", "force-stop", PACKAGE)
    launch()


def input_text(resource, text, expected, *, scroll=False):
    tap(resource, scroll=scroll)
    find(resource, focused="true")
    adb("shell", "input", "keyevent", "KEYCODE_MOVE_END")
    adb("shell", "input", "text", text)
    find(resource, text=expected)
    if "mInputShown=true" in adb("shell", "dumpsys", "input_method"):
        adb("shell", "input", "keyevent", "KEYCODE_BACK")


def route_lookup(family, address):
    result = subprocess.run(
        ["adb", "shell", "ip", family, "route", "get", address],
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=10, check=False,
    )
    return result.returncode, result.stdout.strip()


def offline():
    expected = {"airplane_mode_on": "1", "wifi_on": "0"}
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        settings = {key: adb("shell", "settings", "get", "global", key).strip() for key in expected}
        connectivity = adb("shell", "dumpsys", "connectivity")
        default = re.search(r"^[ \t]*Active default network:[ \t]*(.*)$", connectivity, re.M)
        networks = re.search(r"^[ \t]*Current Networks:\s*$(.*?)^[ \t]*Status for known UIDs:",
                             connectivity, re.M | re.S)
        routes = [route_lookup("-4", "192.0.2.1"), route_lookup("-6", "2001:db8::1")]
        # Android can store the mobile-data preference per subscription. Verify
        # effective Android connectivity and kernel routing independently.
        if (settings == expected and default and default[1].strip() == "none"
                and networks and not networks[1].strip()
                and all(code == 2 and "Network is unreachable" in output for code, output in routes)):
            return
        time.sleep(0.5)
    mobile = [line for line in adb("shell", "settings", "list", "global").splitlines()
              if re.match(r"mobile_data[0-9]*=", line)]
    with open("android/emulator-connectivity-34.log", "w", encoding="utf-8") as out:
        out.write(f"Settings: {settings}, mobile data preferences: {mobile}\n")
        out.write(f"IPv4 and IPv6 route checks: {routes}\n")
        out.write(connectivity)
        out.write("\n" + adb("shell", "ip", "link", "show"))
    raise AssertionError(f"Emulator is not verifiably offline: {settings}, mobile={mobile}, "
                         f"default={default[1] if default else 'unknown'}, routes={routes}")


def verify_upgrade():
    offline()
    launch()
    tap("nav_habits")
    find("habitName", text="⭐  OfflineSmoke")
    tap("nav_dashboard")
    tap("checkButton", selected="false", enabled="true")
    find("checkButton", selected="true")
    restart()
    find("habitName", text="⭐  OfflineSmoke")
    find("checkButton", selected="true")
    print("Prototype habit was migrated, marked and reopened in Stage C in airplane mode.")


def verify_core():
    offline()
    launch()
    find("empty_state", text="Create a habit to start tracking your routine.")
    tap("fabAdd")
    tap("save_habit", scroll=True, enabled="true")
    find("editor_error", text="Enter a habit name between 1 and 120 characters.", scroll=True)
    input_text("input_name", "OfflineCore", "OfflineCore", scroll="up")

    # Confirm Android recreates the screen in both orientations and retains the draft.
    adb("shell", "settings", "put", "system", "accelerometer_rotation", "0")
    try:
        for rotation in ("1", "0"):
            adb("shell", "wm", "user-rotation", "lock", rotation)
            end = time.monotonic() + 15
            while hierarchy().get("rotation") != rotation:
                if time.monotonic() >= end:
                    raise AssertionError("Emulator did not rotate to the requested orientation")
                time.sleep(0.25)
            find("input_name", text="OfflineCore")
    finally:
        adb("shell", "wm", "user-rotation", "lock", "0")

    tap("weekdays", scroll=True)
    weekday = int(adb("shell", "date", "+%u").strip()) - 1
    for index, choice in enumerate(WEEKDAYS):
        checked_by_default = index < 5
        should_be_checked = index == weekday
        if checked_by_default != should_be_checked:
            tap(choice, scroll=True, checked=str(checked_by_default).lower())
    tap("save_habit", scroll=True, enabled="true")

    find("daily_totals", text="1 scheduled\n0 completed\n1 remaining")
    tap("checkButton", enabled="true", selected="false")
    find("daily_totals", text="1 scheduled\n1 completed\n0 remaining")
    find("daily_percent", text="100%")
    tap("nav_calendar")
    month = find("month_label").get("text")
    tap("next_month")
    assert find("month_label").get("text") != month
    tap("previous_month")
    find("month_label", text=month)
    tap("show_today", scroll=True)
    find("calendar_summary", text="1 of 1 scheduled completed", scroll=True)
    find("habitMeta", text="General · Complete", scroll=True)

    restart()
    find("habitName", text="⭐  OfflineCore")
    find("checkButton", selected="true")
    find("daily_percent", text="100%")
    tap("nav_habits")
    tap("habit_detail")
    tap("edit_habit", scroll=True)
    input_text("input_name", "Updated", "OfflineCoreUpdated")
    tap("save_habit", scroll=True, enabled="true")
    find("detail_name", text="⭐  OfflineCoreUpdated")
    tap("archive_habit", scroll=True)
    tap("android:id/button1", enabled="true")
    find("archive_habit", text="Restore habit", scroll=True)
    adb("shell", "input", "keyevent", "KEYCODE_BACK")
    find("habits_empty", text="No active habits. Create a habit to get started.")
    tap("nav_calendar")
    find("calendar_summary", text="Recorded completions · 1", scroll=True)
    find("habitMeta", text="General · Recorded completion", scroll=True)
    tap("nav_habits")
    tap("archived_habits")
    tap("habit_detail")
    tap("archive_habit", scroll=True)
    find("archive_habit", text="Archive habit", scroll=True)
    adb("shell", "input", "keyevent", "KEYCODE_BACK")
    tap("nav_dashboard")
    tap("checkButton", enabled="true", selected="true")
    find("daily_totals", text="1 scheduled\n0 completed\n1 remaining")
    tap("nav_calendar")
    find("calendar_summary", text="0 of 1 scheduled completed", scroll=True)

    tap("nav_habits")
    tap("active_habits")
    tap("habit_detail")
    tap("delete_habit", scroll=True)
    tap("android:id/button1", enabled="true")
    find("habits_empty", text="No active habits. Create a habit to get started.")

    tap("nav_profile")
    find("profile_settings", scroll=True)
    assert all(node.get("resource-id") != PREFIX + "profile_name" for node in hierarchy().iter("node"))
    tap("profile_settings", scroll=True)
    input_text("profile_name", "Ava", "Ava", scroll=True)
    input_text("profession", "Designer", "Designer", scroll=True)
    tap("theme_dark", scroll=True)
    tap("save_profile", scroll=True, enabled="true")
    find("theme_dark", checked="true", enabled="true", scroll=True)
    tap("nav_dashboard")
    assert "Ava" in find("greeting").get("text")
    restart()
    assert "Ava" in find("greeting").get("text")
    tap("nav_profile")
    tap("profile_settings", scroll=True)
    find("profession", text="Designer", scroll=True)
    find("theme_dark", checked="true", scroll=True)
    tap("local_pairing", scroll=True)
    find("pair_manual", scroll=True)
    tap("pair_scan", scroll="up")
    tap("com.android.permissioncontroller:id/permission_allow_foreground_only_button")
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        cameras = adb("shell", "dumpsys", "media.camera")
        if re.search(r"Client package:\s*com\.habitline\b", cameras, re.I):
            break
        time.sleep(0.25)
    else:
        raise AssertionError("The pairing scanner did not acquire the emulator camera")
    adb("shell", "input", "keyevent", "KEYCODE_BACK")
    find("pair_manual")
    offline()
    print("Stage C native UI passed offline validation, rotation, tracking, calendar, restart, CRUD and profile checks.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    options = parser.add_mutually_exclusive_group()
    options.add_argument("--verify-upgrade", action="store_true")
    options.add_argument("--verify-offline", action="store_true")
    args = parser.parse_args()
    if args.verify_upgrade:
        verify_upgrade()
    elif args.verify_offline:
        offline()
        print("API 34 emulator is offline: airplane mode, Wi-Fi off and no usable networks or routes.")
    else:
        verify_core()
