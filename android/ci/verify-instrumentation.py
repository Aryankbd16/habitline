from pathlib import Path
import json
from sys import argv
from xml.etree import ElementTree

REQUIRED = {
    ("com.habitline.pairing.PairingTransportTest", "androidKeystoreCompletesPinnedPairingAndCertificateRenewal"),
    ("com.habitline.backup.BackupRoomTest", "opensThePinnedStageERoomSchemaAndExportsItsExistingData"),
    ("com.habitline.backup.BackupRoomTest", "importedHistorySkipsMilestoneBackfillAcrossMergeAndReplacement"),
    ("com.habitline.backup.BackupRoomTest", "pagedPortableMergeRollsBackAtStagingAndApply"),
    ("com.habitline.data.NativeCapabilitiesTest", "notificationAndTwoRealWidgetBindingsUseTheSameCompletionLedger"),
    ("com.habitline.sync.SyncJournalTest", "locallyCommittedOutboxSurvivesReopenAndReceiptReplay"),
    ("com.habitline.sync.SyncJournalTest", "interruptedPageRollsBackDomainWriteAndCheckpoint"),
    ("com.habitline.sync.SyncJournalTest", "pagedCaptureAndRecoveryKeepEarlierOutbox"),
}


def main():
    api, reports, memory = argv[1:]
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
    phases = {"preview", "initial-approval", "upload-download-ack", "conflict", "broad-capture", "cursor-recovery"}
    expected = {(size, phase) for size in (100, 1000, 10000) for phase in phases}
    found = set()
    for line in Path(memory).read_text(encoding="utf-8").splitlines():
        result = json.loads(line)
        key = (result["records"], result["phase"])
        if (key in found or result["api"] != int(api) or result["samples"] < 2 or
                [result[name] for name in ("page", "batch", "operationBytes", "frameBytes")] != [16, 16, 65536, 262144] or
                any(result[name] <= 0 for name in ("peakHeapKiB", "sampledPeakRssKiB", "highWaterKiB", "sampledPeakPssKiB"))):
            raise SystemExit(f"API {api} invalid memory result for {key}")
        found.add(key)
    if found != expected:
        raise SystemExit(f"API {api} unexpected or missing memory results: {sorted(expected ^ found)}")
    print(f"API {api}: verified Keystore TLS and replica synchronization, Stage E Room, F1 provenance, offline widget and notification, and F3 journal test results")


if __name__ == "__main__":
    main()
