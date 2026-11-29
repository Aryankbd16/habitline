from pathlib import Path
from sys import argv
from xml.etree import ElementTree

REQUIRED = {
    ("com.habitline.pairing.PairingTransportTest", "androidKeystoreCompletesPinnedPairingAndCertificateRenewal"),
    ("com.habitline.backup.BackupRoomTest", "opensThePinnedStageERoomSchemaAndExportsItsExistingData"),
    ("com.habitline.backup.BackupRoomTest", "importedHistorySkipsMilestoneBackfillAcrossMergeAndReplacement"),
    ("com.habitline.data.NativeCapabilitiesTest", "notificationAndTwoRealWidgetBindingsUseTheSameCompletionLedger"),
}


def main():
    api, reports = argv[1:]
    device_version = {"26": "8.0.0", "34": "14"}[api]
    expected_device = "emulator-5554 - " + device_version
    results = {}
    for report in Path(reports).glob("TEST-*.xml"):
        suite = ElementTree.parse(report).getroot()
        device = suite.find("./properties/property[@name='device']")
        if device is None or device.get("value") != expected_device:
            continue
        for case in suite.findall("testcase"):
            key = (case.get("classname"), case.get("name"))
            passed = not any(case.find(tag) is not None for tag in ("failure", "error", "skipped"))
            results.setdefault(key, []).append(passed)
    missing = sorted(test for test in REQUIRED if results.get(test) != [True])
    if missing:
        raise SystemExit(f"API {api} missing, failed, skipped, or duplicate required tests: {missing}")
    print(f"API {api}: verified Keystore TLS, Stage E Room, F1 provenance, and offline widget and notification test results")


if __name__ == "__main__":
    main()
