"""Check the separately installed Habitline Preview on the disposable API 34 emulator."""

import re
import subprocess
import sys
import time
from pathlib import Path

import stage_c_smoke as ui
from stage_c_smoke import adb, find, input_text, tap


PREVIEW = "com.habitline.preview"
NAVIGATION = ("nav_dashboard", "nav_habits", "nav_calendar", "nav_progress", "nav_profile")


def verify_separate_installations():
    apps = adb("shell", "pm", "list", "packages", "-U")
    uids = dict(re.findall(r"^package:(com\.habitline(?:\.preview)?) uid:(\d+)$", apps, re.M))
    assert uids.keys() == {"com.habitline", PREVIEW}, uids
    assert uids["com.habitline"] != uids[PREVIEW], uids
    print("Habitline debug and Preview are installed together with distinct Android UIDs.")


def launch():
    result = adb("shell", "am", "start", "-W", "-a", "android.intent.action.MAIN",
                 "-c", "android.intent.category.LAUNCHER", "-p", PREVIEW)
    assert "Status: ok" in result and PREVIEW + "/" in result, result


def capture_launch(output):
    adb("shell", "input", "keyevent", "KEYCODE_HOME")
    recording = "/sdcard/habitline-preview-launch.mp4"
    recorder = subprocess.Popen(["adb", "shell", "screenrecord", "--time-limit", "6", recording],
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        time.sleep(1)
        launch()
        try:
            if recorder.wait(timeout=15) == 0:
                adb("pull", recording, str(output / "launch.mp4"))
            else:
                print("Emulator screen recording unavailable; launcher resolution still passed.")
        except (subprocess.TimeoutExpired, subprocess.CalledProcessError):
            print("Emulator screen recording could not be collected.")
    finally:
        if recorder.poll() is None:
            recorder.kill()
            recorder.wait()


def screenshot(output, name):
    png = subprocess.check_output(["adb", "exec-out", "screencap", "-p"], timeout=30)
    assert png.startswith(b"\x89PNG\r\n\x1a\n")
    (output / (name + ".png")).write_bytes(png)


def check_navigation(density):
    minimum = 48 * density / 160
    for name in NAVIGATION:
        node = find(name, enabled="true")
        assert node.get("package") == PREVIEW, name
        left, top, right, bottom = map(int, re.findall(r"\d+", node.get("bounds")))
        assert right - left >= minimum and bottom - top >= minimum, (name, node.get("bounds"))


def select_theme(theme):
    tap("nav_profile")
    tap("theme_" + theme, scroll=True)
    tap("save_profile", scroll=True, enabled="true")
    find("theme_" + theme, checked="true", scroll=True)
    tap("nav_dashboard")
    find("greeting")


def exercise(output):
    verify_separate_installations()
    capture_launch(output)
    # Resource IDs may use the Android code namespace even when the installed ID is suffixed.
    for package in (PREVIEW, "com.habitline"):
        try:
            greeting = find(package + ":id/greeting")
            if greeting.get("package") == PREVIEW:
                ui.PREFIX = package + ":id/"
                break
        except AssertionError:
            continue
    else:
        raise AssertionError("Habitline Preview's first screen did not appear")
    find("empty_state", text="Create a habit to start tracking your routine.", scroll=True)
    check_navigation(360)
    screenshot(output, "01-empty-today")

    tap("fabAdd", scroll="up")
    input_text("input_name", "PreviewHabit", "PreviewHabit")
    tap("save_habit", scroll=True, enabled="true")
    tap("checkButton", enabled="true", selected="false", scroll=True)
    find("daily_percent", text="100%", scroll="up")
    screenshot(output, "02-today")

    tap("nav_habits")
    tap("active_habits")
    find("habitName", text="⭐ PreviewHabit")
    screenshot(output, "03-active-habits")
    tap("habit_detail")
    find("detail_name", text="⭐ PreviewHabit")
    screenshot(output, "04-habit-details")
    tap("archive_habit", scroll=True)
    tap("android:id/button1", enabled="true")
    find("archive_habit", text="Restore habit", scroll=True)
    adb("shell", "input", "keyevent", "KEYCODE_BACK")
    tap("archived_habits")
    find("habitName", text="⭐ PreviewHabit")
    screenshot(output, "05-archived-habits")
    tap("habit_detail")
    tap("archive_habit", scroll=True)
    find("archive_habit", text="Archive habit", scroll=True)
    adb("shell", "input", "keyevent", "KEYCODE_BACK")

    tap("nav_calendar")
    month = find("month_label").get("text")
    tap("next_month")
    assert find("month_label").get("text") != month
    tap("previous_month")
    find("month_label", text=month)
    screenshot(output, "06-calendar")
    tap("nav_progress")
    find("analytics_completion", text="Completion rate · 100%", scroll=True)
    screenshot(output, "07-progress-performance")
    tap("nav_profile")
    find("profile_hero_name")
    screenshot(output, "08-profile")

    select_theme("light")
    screenshot(output, "09-light-today")
    select_theme("dark")
    screenshot(output, "10-dark-today")
    assert (output / "09-light-today.png").read_bytes() != (output / "10-dark-today.png").read_bytes()

    try:
        adb("shell", "wm", "size", "640x1136")
        adb("shell", "wm", "density", "320")
        launch()
        find("greeting")
        check_navigation(320)
        screenshot(output, "11-compact-today")
    finally:
        adb("shell", "wm", "size", "1080x1920")
        adb("shell", "wm", "density", "360")
    verify_separate_installations()
    print("Preview UI passed Today, active and archived habits, details, calendar, progress, profile,"
          " light and dark, and bottom navigation at both display sizes.")


if __name__ == "__main__":
    evidence = Path(sys.argv[1])
    evidence.mkdir(parents=True, exist_ok=True)
    exercise(evidence)
