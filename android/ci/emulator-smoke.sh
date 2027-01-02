#!/usr/bin/env bash
# Run on the disposable GitHub Linux runner from the checkout root.
set -euo pipefail

if [[ "${1:-}" == --production-upgrades ]]; then
  [[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted &&
     "${RELEASE_UPDATE_PACKAGE:-}" == com.habitline && "${RELEASE_UPDATE_CURRENT_CODE:-}" == 12 ]] || {
    echo 'Production upgrade validation requires hosted API 34 and the reviewed code 12 candidate.' >&2
    exit 1
  }
  candidate_digest=$(python3 -c 'import json; print(json.load(open("release/evidence.json"))["apkSHA256"])')
  [[ "$candidate_digest" =~ ^[a-f0-9]{64}$ ]]
  printf '%s  release/current.apk\n' "$candidate_digest" | sha256sum --check
  widget_host=$(mktemp -d "$RUNNER_TEMP/habitline-widget-host.XXXXXX")
  trap 'rm -rf -- "$widget_host"' EXIT
  build_tools="$ANDROID_HOME/build-tools/34.0.0"
  android_jar="$ANDROID_HOME/platforms/android-34/android.jar"
  fixture_sources=android/ci/upgrade-widget-host
  javac --release 8 -cp "$android_jar" -d "$widget_host" "$fixture_sources/WidgetHostActivity.java"
  "$build_tools/d8" --min-api 34 --lib "$android_jar" --output "$widget_host" \
    "$widget_host/com/habitline/upgradefixture/WidgetHostActivity.class"
  "$build_tools/aapt2" link -I "$android_jar" --manifest "$fixture_sources/AndroidManifest.xml" \
    --min-sdk-version 34 --target-sdk-version 34 -o "$widget_host/unsigned.apk"
  python3 -B -c 'import pathlib, sys, zipfile; p = pathlib.Path(sys.argv[1]); z = zipfile.ZipFile(p / "unsigned.apk", "a"); z.write(p / "classes.dex", "classes.dex"); z.close()' "$widget_host"
  "$build_tools/zipalign" -f 4 "$widget_host/unsigned.apk" "$widget_host/aligned.apk"
  keytool -genkeypair -keystore "$widget_host/fixture.p12" -storetype PKCS12 \
    -storepass android -alias fixture -keyalg RSA -keysize 2048 -validity 1 -dname 'CN=Disposable Widget Fixture'
  "$build_tools/apksigner" sign --ks "$widget_host/fixture.p12" --ks-pass pass:android \
    --out "$widget_host/fixture.apk" "$widget_host/aligned.apk"
  for baseline_code in 10 11; do
    HABITLINE_EMULATOR_API=34 HABITLINE_PRODUCTION_UPGRADE=true RELEASE_UPDATE_PREVIOUS_CODE="$baseline_code" \
      HABITLINE_UPGRADE_WIDGET_HOST_APK="$widget_host/fixture.apk" bash "$0"
    printf '%s  release/current.apk\n' "$candidate_digest" | sha256sum --check
  done
  exit 0
fi

upgrade_suffix=''
if [[ "${HABITLINE_PRODUCTION_UPGRADE:-}" == true ]]; then
  if [[ "${GITHUB_ACTIONS:-}" != true || "${RUNNER_ENVIRONMENT:-}" != github-hosted ||
        "${HABITLINE_EMULATOR_API:-}" != 34 || "${RELEASE_UPDATE_PACKAGE:-}" != com.habitline ||
        "${RELEASE_UPDATE_CURRENT_CODE:-}" != 12 ||
        ! "${RELEASE_UPDATE_PREVIOUS_CODE:-}" =~ ^(10|11)$ ]]; then
    echo 'Expected a hosted API 34 Production upgrade from code 10 or 11 to code 12.' >&2
    exit 1
  fi
  upgrade_suffix="-from-$RELEASE_UPDATE_PREVIOUS_CODE"
fi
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
export ANDROID_USER_HOME="$RUNNER_TEMP/habitline-android-$api$upgrade_suffix"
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

stop_log_writer() {
  local pid=$1 attempt
  kill "$pid" 2>/dev/null || true
  # Wait for shutdown output before the workflow hashes and uploads the logs.
  for ((attempt=0; attempt<30; attempt++)); do
    if ! kill -0 "$pid" 2>/dev/null; then break; fi
    sleep 1
  done
  if kill -0 "$pid" 2>/dev/null; then
    echo "Process $pid did not stop within 30 seconds; terminating it." >&2
    kill -KILL "$pid" 2>/dev/null || true
  fi
  wait "$pid" 2>/dev/null || true
}

"$ANDROID_HOME/emulator/emulator" -avd habitline-smoke -port 5554 \
  -camera-back emulated -no-window -no-audio -no-boot-anim -no-snapshot -gpu swiftshader_indirect \
  > "android/emulator-boot-$api$upgrade_suffix.log" 2>&1 &
emulator_pid=$!
export ANDROID_SERIAL=emulator-5554
trap 'stop_log_writer "$emulator_pid"' EXIT
for ((attempt=0; attempt<90; attempt++)); do
  if ! kill -0 "$emulator_pid" 2>/dev/null; then
    cat "android/emulator-boot-$api$upgrade_suffix.log" >&2
    exit 1
  fi
  if [[ "$(adb get-state 2>/dev/null || true)" == device ]]; then break; fi
  sleep 2
done
if [[ "$(adb get-state)" != device ]]; then
  echo "API $api emulator never became available to ADB." >&2
  exit 1
fi
if ! timeout 240 bash -c 'until [[ "$(adb shell getprop sys.boot_completed | tr -d "\r")" == 1 ]]; do sleep 2; done'; then
  echo "API $api emulator did not complete boot." >&2
  exit 1
fi
actual_api=$(adb shell getprop ro.build.version.sdk | tr -d '\r')
if [[ "$actual_api" != "$api" ]]; then
  echo "Expected API $api but booted API $actual_api." >&2
  exit 1
fi
adb shell wm dismiss-keyguard

installed_release_code() {
  adb shell dumpsys package "${RELEASE_UPDATE_PACKAGE:-com.habitline}" | tr -d '\r' |
    sed -n 's/^ *versionCode=\([0-9]*\) .*/\1/p'
}

if [[ "${HABITLINE_PRODUCTION_UPGRADE:-}" == true ]]; then
  upgrade_fixture=$(mktemp -d "$RUNNER_TEMP/habitline-production-upgrade.XXXXXX")
  upgrade_fixture_pid=''
  upgrade_bridge_added=false
  cleanup_production_upgrade() {
    local status=$?
    trap - EXIT
    if [[ -n "$upgrade_fixture_pid" ]]; then stop_log_writer "$upgrade_fixture_pid"; fi
    if [[ "$upgrade_bridge_added" == true ]] && ! sudo ip addr del 10.0.2.2/32 dev lo; then
      echo 'Could not remove the temporary emulator host IP alias.' >&2
      if (( status == 0 )); then status=1; fi
    fi
    stop_log_writer "$emulator_pid"
    if ! rm -rf -- "$upgrade_fixture"; then
      echo 'Could not remove the disposable pairing fixture directory.' >&2
      if (( status == 0 )); then status=1; fi
    fi
    exit "$status"
  }
  trap cleanup_production_upgrade EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM

  adb shell wm size 1080x1920
  adb shell wm density 360
  adb shell settings put secure show_ime_with_hard_keyboard 0
  adb shell settings put system screen_off_timeout 1800000
  adb root
  adb wait-for-device
  test "$(adb shell id -u | tr -d '\r')" = 0
  if adb shell pm path com.habitline | grep -q '^package:'; then
    echo 'The Production upgrade AVD already has Habitline installed.' >&2
    exit 1
  fi
  adb install "release/previous-$RELEASE_UPDATE_PREVIOUS_CODE.apk"
  if [[ "$(installed_release_code)" != "$RELEASE_UPDATE_PREVIOUS_CODE" ]]; then
    echo "Installed Production baseline is not version code $RELEASE_UPDATE_PREVIOUS_CODE." >&2
    exit 1
  fi
  adb install "$HABITLINE_UPGRADE_WIDGET_HOST_APK"
  adb shell appwidget grantbind --package com.habitline.upgradefixture --user 0
  node android/ci/production-upgrade-seed.cjs "$upgrade_fixture/HabitlineUpgradeSeed.habitline" "$RELEASE_UPDATE_PREVIOUS_CODE"
  node android/ci/production-upgrade-seed.cjs "$upgrade_fixture/HabitlineFlexibleSeed.habitline" flexible
  python3 -B android/ci/production_upgrade_smoke.py seed "$upgrade_fixture" --baseline-code "$RELEASE_UPDATE_PREVIOUS_CODE"

  adb shell svc wifi enable
  # The emulator routes 10.0.2.2 to host loopback. The fixture relays TCP to
  # its actual listener with that IP in the offer and the server certificate.
  sudo ip addr add 10.0.2.2/32 dev lo
  upgrade_bridge_added=true
  HABITLINE_TEST_EMULATOR_ALIAS=10.0.2.2 node --test android/ci/pairing-relay.test.cjs
  node android/ci/pairing-fixture.cjs "$upgrade_fixture" --release-upgrade > "$upgrade_fixture/pairing.log" 2>&1 &
  upgrade_fixture_pid=$!
  if ! timeout 25 bash -c 'until [[ -s "$1/ready.json" ]]; do kill -0 "$2" || exit 1; sleep 1; done' \
      bash "$upgrade_fixture" "$upgrade_fixture_pid"; then
    echo 'The isolated Production pairing fixture did not start.' >&2
    exit 1
  fi
  python3 -B android/ci/production_upgrade_smoke.py pair "$upgrade_fixture" --baseline-code "$RELEASE_UPDATE_PREVIOUS_CODE"

  adb shell am force-stop com.habitline
  adb install -r release/current.apk
  if [[ "$(installed_release_code)" != "$RELEASE_UPDATE_CURRENT_CODE" ]]; then
    echo "Installed Production candidate is not version code $RELEASE_UPDATE_CURRENT_CODE." >&2
    exit 1
  fi
  python3 -B android/ci/production_upgrade_smoke.py verify "$upgrade_fixture" --baseline-code "$RELEASE_UPDATE_PREVIOUS_CODE"
  echo "API 34 Production upgraded in place from code $RELEASE_UPDATE_PREVIOUS_CODE to $RELEASE_UPDATE_CURRENT_CODE with tracker, reminders, profile, and pairing intact." >> "$GITHUB_STEP_SUMMARY"
  exit 0
fi

if [[ -n "${RELEASE_UPDATE_CURRENT_CODE:-}" ]]; then
  if [[ -n "${RELEASE_UPDATE_PREVIOUS_CODE:-}" ]]; then
    adb install release/previous.apk
    test "$(installed_release_code)" = "$RELEASE_UPDATE_PREVIOUS_CODE"
    adb install -r release/current.apk
    result="updated in place from code $RELEASE_UPDATE_PREVIOUS_CODE to"
  else
    adb install release/current.apk
    result="installed fresh at"
  fi
  test "$(installed_release_code)" = "$RELEASE_UPDATE_CURRENT_CODE"
  echo "API $api ${RELEASE_UPDATE_PACKAGE:-com.habitline} $result code $RELEASE_UPDATE_CURRENT_CODE." >> "$GITHUB_STEP_SUMMARY"
  exit 0
fi
adb shell wm size 1080x1920
adb shell wm density 360
adb shell settings put system screen_off_timeout 1800000
adb shell settings put secure show_ime_with_hard_keyboard 0
pairing_pid=''
pairing_ports=()
pairing_args=()
cleanup() {
  for port in "${pairing_ports[@]}"; do adb reverse --remove "tcp:$port" >/dev/null 2>&1 || true; done
  if [[ -n "$pairing_pid" ]]; then stop_log_writer "$pairing_pid"; fi
  adb logcat -d -b crash > "android/emulator-crash-$api.log" 2>&1 || true
  adb logcat -d -s 'HabitlinePairingTest:I' '*:S' > "android/pairing-android-$api.log" 2>&1 || true
  stop_log_writer "$emulator_pid"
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

verify_instrumentation() {
  local memory="android/replica-memory-api$api.log"
  adb logcat -d -v raw -s 'HabitlinePairingTest:I' '*:S' | sed -n 's/^replica-memory //p' > "$memory"
  python3 android/ci/verify-instrumentation.py "$api" android/app/build/outputs/androidTest-results/connected/debug "$memory"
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
    -Pandroid.testInstrumentationRunnerArguments.class=com.habitline.data.NativeCapabilitiesTest,com.habitline.backup.BackupRoomTest,com.habitline.pairing.PairingTransportTest,com.habitline.sync.SyncJournalTest
  verify_instrumentation
  exit 0
fi
require_step() {
  local description=$1 result
  shift
  if "$@"; then return 0; else result=$?; fi
  echo "API 34 $description failed (exit $result)." >&2
  exit "$result"
}

run_smoke() {
  local stage=$1 description=$2 result
  shift 2
  if python3 "$@"; then return 0; else result=$?; fi
  adb exec-out screencap -p > "android/$stage-emulator.png" || true
  echo "API 34 $description failed (exit $result). See the first error above." >&2
  exit "$result"
}

wait_for_package_manager() {
  timeout 60 bash -c 'until adb shell pm path android | grep -q "^package:"; do sleep 2; done'
}

require_step "package-manager readiness" wait_for_package_manager
require_step "airplane-mode control" adb shell cmd connectivity airplane-mode enable
require_step "Wi-Fi control" adb shell svc wifi disable
require_step "mobile-data control" adb shell svc data disable
require_step "offline emulator setup" python3 android/ci/stage_c_smoke.py --verify-offline

debug_apk=android/app/build/outputs/apk/debug/app-debug.apk
require_step "prototype APK installation" adb install "$BASELINE_APK"
require_step "prototype application smoke" python3 android/ci/prototype_smoke.py
require_step "prototype stop before upgrade" adb shell am force-stop com.habitline
require_step "prototype seed capture" adb exec-out run-as com.habitline cat shared_prefs/habitline_store.xml > "$RUNNER_TEMP/before-upgrade.xml"
require_step "prototype upgrade APK installation" adb install -r "$debug_apk"
run_smoke stage-c "prototype application upgrade" android/ci/stage_c_smoke.py --verify-upgrade
require_step "post-upgrade seed capture" adb exec-out run-as com.habitline cat shared_prefs/habitline_store.xml > "$RUNNER_TEMP/after-upgrade.xml"
require_step "prototype seed preservation" cmp "$RUNNER_TEMP/before-upgrade.xml" "$RUNNER_TEMP/after-upgrade.xml"

require_step "uninstall before Stage C smoke" adb uninstall com.habitline
require_step "Stage C smoke APK installation" adb install "$debug_apk"
run_smoke stage-c "Stage C application smoke" android/ci/stage_c_smoke.py

require_step "uninstall before Stage C seed" adb uninstall com.habitline
require_step "Stage C seed APK installation" adb install "$STAGE_C_APK"
run_smoke stage-d "Stage C seed verification" android/ci/stage_d_smoke.py --seed-stage-c
require_step "Stage C stop before upgrade" adb shell am force-stop com.habitline
require_step "Stage C upgrade APK installation" adb install -r "$debug_apk"
run_smoke stage-d "Stage D application upgrade" android/ci/stage_d_smoke.py

require_step "uninstall before Stage D seed" adb uninstall com.habitline
require_step "Stage D seed APK installation" adb install "$STAGE_D_APK"
run_smoke stage-e "Stage D seed verification" android/ci/stage_e_smoke.py --seed-stage-d
require_step "Stage D stop before upgrade" adb shell am force-stop com.habitline
require_step "Stage D upgrade APK installation" adb install -r "$debug_apk"
run_smoke stage-e "Stage E application upgrade" android/ci/stage_e_smoke.py

require_step "emulator reboot" adb reboot
require_step "ADB readiness after reboot" timeout 90 adb wait-for-device
require_step "boot completion after reboot" timeout 180 bash -c 'until [[ "$(adb shell getprop sys.boot_completed | tr -d "\r")" == 1 ]]; do sleep 2; done'
require_step "package-manager readiness after reboot" wait_for_package_manager
require_step "dismiss keyguard after reboot" adb shell wm dismiss-keyguard
require_step "WorkManager registration after reboot" timeout 70 bash -c 'until adb shell dumpsys jobscheduler | grep -F "com.habitline/androidx.work.impl.background.systemjob.SystemJobService" > /dev/null; do sleep 2; done'
run_smoke stage-e "Stage E application smoke after reboot" android/ci/stage_e_smoke.py --after-reboot

verify_permission_target() {
  local expected installed version_code
  [[ "$(adb shell getprop ro.build.version.sdk | tr -d '\r')" == 34 ]] || return 1
  expected=$("$ANDROID_HOME/build-tools/${BUILD_TOOLS:-34.0.0}/aapt" dump badging "$debug_apk") || return
  version_code=$(sed -n "s/^package: name='com.habitline' versionCode='\([0-9][0-9]*\)'.*/\1/p" <<< "$expected")
  [[ -n "$version_code" ]] || return 1
  installed=$(adb shell dumpsys package com.habitline | tr -d '\r') || return
  if ! grep -Eq "^[[:space:]]*versionCode=$version_code([[:space:]]|$)" <<< "$installed" ||
     ! grep -Eq '^[[:space:]]+android\.permission\.POST_NOTIFICATIONS[[:space:]]*$' <<< "$installed"; then
    echo "Installed com.habitline must match debug APK versionCode $version_code and request POST_NOTIFICATIONS." >&2
    return 1
  fi
}
require_step "notification permission target validation" verify_permission_target
require_step "widget binding grant" enable_widget_binding
require_step "notification permission grant" adb shell pm grant com.habitline android.permission.POST_NOTIFICATIONS
# Gradle uses the same hosted debug certificate that signed both APKs.
unset ANDROID_USER_HOME ANDROID_EMULATOR_HOME ANDROID_AVD_HOME
start_pairing_fixture
status=0
android/gradlew -p android --no-daemon --stacktrace :app:connectedDebugAndroidTest "${pairing_args[@]}" || status=$?
verify_instrumentation || {
  result=$?
  if [[ "$status" == 0 ]]; then status=$result; fi
}
if [[ "$status" == 0 && -n "${HABITLINE_PREVIEW_APK:-}" ]]; then
  if [[ "${GITHUB_ACTIONS:-}" != true || "${RUNNER_ENVIRONMENT:-}" != github-hosted ]]; then
    echo 'Preview co-installation requires the disposable GitHub-hosted emulator.' >&2
    exit 1
  fi
  # Instrumentation teardown can remove com.habitline before the preview check.
  require_step "debug APK reinstallation after instrumentation" adb install -r "$debug_apk"
  require_step "reinstalled debug APK validation" verify_permission_target
  require_step "preview APK installation alongside the debug APK" adb install "$HABITLINE_PREVIEW_APK"
  require_step "preview UI smoke" python3 android/ci/preview_smoke.py "$RUNNER_TEMP/habitline-preview-ui"
fi
exit "$status"
