#!/usr/bin/env bash
# Run on the disposable GitHub Linux runner from the checkout root.
set -euo pipefail
tools="$ANDROID_HOME/cmdline-tools/latest/bin"
api=${HABITLINE_EMULATOR_API:-34}
case "$api" in
  34) image='system-images;android-34;default;x86_64' ;;
  26) image='system-images;android-26;default;x86' ;;
  *) echo "Unexpected emulator API $api" >&2; exit 1 ;;
esac
"$tools/sdkmanager" emulator "$image"
sudo setfacl -m "u:$(id -un):rw" /dev/kvm
# Hosted images may set separate SDK and emulator preference directories.
# Write both the AVD registration and disk image to this job's directory.
export ANDROID_USER_HOME="$RUNNER_TEMP/habitline-android-$api"
export ANDROID_EMULATOR_HOME="$ANDROID_USER_HOME"
export ANDROID_AVD_HOME="$ANDROID_USER_HOME/avd"
unset ANDROID_SDK_HOME ANDROID_PREFS_ROOT
mkdir -p "$ANDROID_AVD_HOME"
"$tools/avdmanager" create avd --name habitline-smoke --package "$image" \
  --path "$ANDROID_AVD_HOME/habitline-smoke.avd" <<< no
test -s "$ANDROID_AVD_HOME/habitline-smoke.avd/config.ini"
if [[ ! -s "$ANDROID_AVD_HOME/habitline-smoke.ini" ]]; then
  printf 'avd.ini.encoding=UTF-8\npath=%s\ntarget=android-%s\n' \
    "$ANDROID_AVD_HOME/habitline-smoke.avd" "$api" > "$ANDROID_AVD_HOME/habitline-smoke.ini"
fi
"$ANDROID_HOME/emulator/emulator" -list-avds | grep -Fx habitline-smoke
export PATH="$ANDROID_HOME/platform-tools:$PATH"
"$ANDROID_HOME/emulator/emulator" -avd habitline-smoke -port 5554 \
  -no-window -no-audio -no-boot-anim -no-snapshot -gpu swiftshader_indirect \
  > "android/emulator-boot-$api.log" 2>&1 &
emulator_pid=$!
export ANDROID_SERIAL=emulator-5554
trap 'kill "$emulator_pid" 2>/dev/null || true' EXIT
for ((attempt=0; attempt<90; attempt++)); do
  if ! kill -0 "$emulator_pid" 2>/dev/null; then
    cat "android/emulator-boot-$api.log" >&2
    exit 1
  fi
  if [[ "$(adb get-state 2>/dev/null || true)" == device ]]; then break; fi
  sleep 2
done
[[ "$(adb get-state)" == device ]]
timeout 240 bash -c 'until [[ "$(adb shell getprop sys.boot_completed | tr -d "\r")" == 1 ]]; do sleep 2; done'
[[ "$(adb shell getprop ro.build.version.sdk | tr -d '\r')" == "$api" ]]
adb shell wm dismiss-keyguard
adb shell wm size 1080x1920
adb shell wm density 360
adb shell settings put system screen_off_timeout 1800000
adb shell settings put secure show_ime_with_hard_keyboard 0
pairing_pid=''
pairing_ports=()
pairing_args=()
cleanup() {
  for port in "${pairing_ports[@]}"; do adb reverse --remove "tcp:$port" >/dev/null 2>&1 || true; done
  if [[ -n "$pairing_pid" ]]; then kill "$pairing_pid" 2>/dev/null || true; fi
  adb logcat -d -b crash > "android/emulator-crash-$api.log" 2>&1 || true
  adb logcat -d -s 'HabitlinePairingTest:I' '*:S' > "android/pairing-android-$api.log" 2>&1 || true
  kill "$emulator_pid" 2>/dev/null || true
}
trap cleanup EXIT

start_pairing_fixture() {
  local fixture
  fixture=$(mktemp -d "$RUNNER_TEMP/habitline-pairing-$api.XXXXXX")
  node android/ci/pairing-fixture.cjs "$fixture" > "android/pairing-fixture-$api.log" 2>&1 &
  pairing_pid=$!
  for ((attempt=0; attempt<25; attempt++)); do
    kill -0 "$pairing_pid" || return 1
    [[ ! -f "$fixture/ready.json" ]] || break
    sleep 1
  done
  test -s "$fixture/ready.json"
  local facts
  facts=$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(*(d[x] for x in ("control","pairing","device","anchor","fingerprint")), sep="\n")' "$fixture/ready.json")
  local -a details
  mapfile -t details <<< "$facts"
  pairing_ports=("${details[0]}" "${details[1]}" "${details[2]}")
  for port in "${pairing_ports[@]}"; do
    [[ "$port" =~ ^[0-9]{4,5}$ ]]
    adb reverse "tcp:$port" "tcp:$port"
  done
  pairing_args=(
    "-Pandroid.testInstrumentationRunnerArguments.pairingFixturePort=${details[0]}"
    "-Pandroid.testInstrumentationRunnerArguments.pairingFixtureAnchor=${details[3]}"
    "-Pandroid.testInstrumentationRunnerArguments.pairingFixtureFingerprint=${details[4]}"
  )
}

enable_widget_binding() {
  if adb shell cmd appwidget help | grep -F 'grantbind' > /dev/null; then
    adb shell cmd appwidget grantbind --package com.habitline --user 0
  else
    adb shell appwidget grantbind --package com.habitline --user 0
  fi
}

if [[ "$api" == 26 ]]; then
  # Android 8.0 restricts radio commands to privileged UIDs on this test image.
  adb root
  timeout 60 adb wait-for-device
  [[ "$(adb shell id -u | tr -d '\r')" == 0 ]]
  adb install android/app/build/outputs/apk/debug/app-debug.apk
  adb shell svc wifi disable
  adb shell svc data disable
  timeout 30 bash -c 'until [[ "$(adb shell settings get global wifi_on | tr -d "\r")" == 0 && "$(adb shell settings get global mobile_data | tr -d "\r")" == 0 ]]; do sleep 1; done'
  enable_widget_binding
  adb unroot
  timeout 60 adb wait-for-device
  unset ANDROID_USER_HOME ANDROID_EMULATOR_HOME ANDROID_AVD_HOME
  start_pairing_fixture
  android/gradlew -p android --no-daemon --stacktrace :app:connectedDebugAndroidTest "${pairing_args[@]}" \
    -Pandroid.testInstrumentationRunnerArguments.class=com.habitline.data.NativeCapabilitiesTest,com.habitline.backup.BackupRoomTest,com.habitline.pairing.PairingTransportTest
  python3 android/ci/verify-instrumentation.py "$api" android/app/build/outputs/androidTest-results/connected/debug
  exit 0
fi
adb install "$BASELINE_APK"
adb shell cmd connectivity airplane-mode enable
[[ "$(adb shell settings get global airplane_mode_on | tr -d '\r')" == 1 ]]
adb shell svc wifi disable
adb shell svc data disable
status=0
if python3 android/ci/prototype_smoke.py; then
  adb shell am force-stop com.habitline
  adb exec-out run-as com.habitline cat shared_prefs/habitline_store.xml > "$RUNNER_TEMP/before-upgrade.xml"
else
  status=1
fi
adb install -r android/app/build/outputs/apk/debug/app-debug.apk
if [[ -f "$RUNNER_TEMP/before-upgrade.xml" ]]; then
  python3 android/ci/stage_c_smoke.py --verify-upgrade || status=1
  adb exec-out run-as com.habitline cat shared_prefs/habitline_store.xml > "$RUNNER_TEMP/after-upgrade.xml"
  cmp "$RUNNER_TEMP/before-upgrade.xml" "$RUNNER_TEMP/after-upgrade.xml" || status=1
fi
adb uninstall com.habitline
adb install android/app/build/outputs/apk/debug/app-debug.apk
if ! python3 android/ci/stage_c_smoke.py; then
  adb exec-out screencap -p > android/stage-c-emulator.png || true
  status=1
fi
adb uninstall com.habitline
adb install "$STAGE_C_APK"
if python3 android/ci/stage_d_smoke.py --seed-stage-c; then
  adb shell am force-stop com.habitline
  adb install -r android/app/build/outputs/apk/debug/app-debug.apk
  if ! python3 android/ci/stage_d_smoke.py; then
    adb exec-out screencap -p > android/stage-d-emulator.png || true
    status=1
  fi
else
  status=1
fi
adb uninstall com.habitline
adb install "$STAGE_D_APK"
if python3 android/ci/stage_e_smoke.py --seed-stage-d; then
  adb shell am force-stop com.habitline
  adb install -r android/app/build/outputs/apk/debug/app-debug.apk
  if python3 android/ci/stage_e_smoke.py; then
    adb reboot
    timeout 90 adb wait-for-device
    timeout 180 bash -c 'until [[ "$(adb shell getprop sys.boot_completed | tr -d "\r")" == 1 ]]; do sleep 2; done'
    adb shell wm dismiss-keyguard
    if ! timeout 70 bash -c 'until adb shell dumpsys jobscheduler | grep -F "com.habitline/androidx.work.impl.background.systemjob.SystemJobService" > /dev/null; do sleep 2; done'; then
      echo 'No Habitline WorkManager system job was registered after reboot.' >&2
      status=1
    fi
    python3 android/ci/stage_e_smoke.py --after-reboot || status=1
  else
    adb exec-out screencap -p > android/stage-e-emulator.png || true
    status=1
  fi
else
  status=1
fi
enable_widget_binding
adb shell pm grant com.habitline android.permission.POST_NOTIFICATIONS
# Gradle uses the same hosted debug certificate that signed both APKs.
unset ANDROID_USER_HOME ANDROID_EMULATOR_HOME ANDROID_AVD_HOME
start_pairing_fixture
android/gradlew -p android --no-daemon --stacktrace :app:connectedDebugAndroidTest "${pairing_args[@]}" || status=1
python3 android/ci/verify-instrumentation.py "$api" android/app/build/outputs/androidTest-results/connected/debug || status=1
exit "$status"
