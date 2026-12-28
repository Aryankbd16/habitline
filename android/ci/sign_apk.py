"""Protected release gate. Only verified, approved output may be published."""
import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile

REGISTRY = Path(__file__).resolve().parents[2] / "docs/android-signing-registry.json"
PRODUCTION = "e671183a7d51bd5a7b28e3143d83342720381f4ee7bfd78aea07e471289c3676"
PACKAGES = {"production": "com.habitline", "preview2": "com.habitline.preview2"}
IDENTITIES = {
    "production": ("release", "habitline-release", "android-release"),
    "preview2": ("preview2", "habitline-preview2", "android-preview2"),
}


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def identity(target, registry, *, hosted_production=False):
    entry = registry[target]
    pin = entry["sha256"]
    require(entry["package"] == PACKAGES[target], "Unexpected application ID")
    require((entry["variant"], entry["key"], entry["environment"]) == IDENTITIES[target],
            "Unexpected signing configuration")
    require(re.fullmatch("[0-9a-f]{64}", pin or ""), "Missing certificate pin")
    require((pin == PRODUCTION) == (target == "production"), "Production identity mismatch")
    require(pin != registry["legacyPreview"]["sha256"], "Retired certificate")
    # Hosted Production verifies the actual key under independent GitHub approval.
    # Local custody and backup status are recorded separately from hosted key access.
    if hosted_production and target == "production":
        require(entry["status"] in ("pending-verification", "validation", "approved"),
                "Production identity disabled")
        return entry
    require(entry["storeVerified"] is True, "Keystore verification pending")
    restores = entry["restoredBackups"]
    require(len(restores) == 2 and {r["storage"] for r in restores} == {"primary", "independent"}
            and all(r["sha256"] == pin and re.fullmatch(r"\d{4}-\d{2}-\d{2}", r["date"])
                    for r in restores), "Backup verification pending")
    require(entry["status"] in ("validation", "approved"), "Identity disabled")
    if entry["status"] == "approved":
        runs = {str(r["run"]) for r in entry["verifiedRuns"] if r["sha256"] == pin
                and re.fullmatch("[1-9][0-9]*", str(r["run"]))}
        require(len(runs) >= 2, "Two independent signing runs required")
    return entry


def verify_signer(output, expected):
    digests = re.findall(r"^Signer #1 certificate SHA-256 digest: ([a-fA-F0-9]{64})$", output, re.M)
    require("Number of signers: 1" in output.splitlines() and len(digests) == 1,
            "Expected exactly one signer")
    require(digests[0].lower() == expected, "Certificate mismatch")
    require("CN=Android Debug" not in output, "Debug certificate")
    schemes = [line for line in output.splitlines() if line.startswith("Verified using ")]
    for version in ("v2", "v3"):
        result = [line for line in schemes if line.startswith(f"Verified using {version} ")]
        require(len(result) == 1 and result[0].endswith(": true"),
                f"APK Signature Scheme {version} is missing or invalid")
    return schemes


def check_manifest(entry, badging, tree, code, version):
    package = entry["package"]
    require(f"package: name='{package}' versionCode='{code}' versionName='{version}'" in badging.splitlines()[0],
            "Package or version mismatch")
    require("application-debuggable" not in badging and "sdkVersion:'26'" in badging.splitlines(),
            "Unexpected debug or SDK configuration")
    require("uses-permission: name='android.permission.INTERNET'" in badging.splitlines(), "Missing INTERNET")
    require(re.search(r"android:usesCleartextTraffic.*=\(type 0x12\)0x0$", tree, re.M), "Cleartext policy")
    require(f"application-label:'{entry['name']}'" in badging.splitlines(), "Application label mismatch")
    if package == PACKAGES["preview2"]:
        require(re.search(r"android:allowBackup.*=\(type 0x12\)0x0$", tree, re.M), "Backup policy")
        require("launchable-activity: name='com.habitline.ui.MainActivity'" in badging, "Launcher")
        require(re.search(r"^application-icon-[0-9]+:", badging, re.M), "Missing icon")
        authorities = re.findall(r'android:authorities[^"]*"([^"]+)"', tree)
        require(authorities and all(a.startswith(package + ".") for a in authorities), "Provider isolation")


def credentials(entry, env):
    for name in ("KEYSTORE_BASE64", "STORE_PASSWORD", "KEY_PASSWORD", "KEY_ALIAS", "CERT_SHA256"):
        require(env.get(name), "Missing " + name)
    require(env["CERT_SHA256"].lower() == entry["sha256"], "Environment pin mismatch")
    require(env["KEY_ALIAS"] == entry["key"], "Unexpected keystore alias")
    store = base64.b64decode(env["KEYSTORE_BASE64"], validate=True)
    require(store, "Empty signing store")
    return store


def verify_previous(entry, baseline, folder, tool, *, tested_candidate=False):
    from release_evidence import download, published_baseline, validated_candidate_baseline
    if tested_candidate:
        validated_candidate_baseline(baseline)
    else:
        published_baseline("production" if entry["package"] == PACKAGES["production"] else "preview2", baseline)
    previous_dir = Path(folder) / f"previous-{baseline['versionCode']}"
    download(baseline["run"], baseline["artifact"], previous_dir)
    files = list(previous_dir.rglob("*.apk"))
    require(len(files) == 1 and hashlib.sha256(files[0].read_bytes()).hexdigest() == baseline["apkSHA256"],
            "Previous release checksum mismatch")
    apk = files[0]
    verify_signer(tool("apksigner", "verify", "--verbose", "--print-certs", apk), entry["sha256"])
    package = tool("aapt", "dump", "badging", apk).splitlines()[0]
    expected = f"package: name='{entry['package']}' versionCode='{baseline['versionCode']}' versionName='{baseline['versionName']}'"
    require(expected in package, "Previous release identity mismatch")
    if tested_candidate:
        data = json.loads((previous_dir / "evidence.json").read_text())
        required = {key: baseline[key] for key in ("package", "versionName", "versionCode", "commit", "apkSHA256", "run")}
        required.update(attempt=str(baseline["attempt"]), signerSHA256=entry["sha256"],
                        environment=entry["environment"], keyId=entry["key"],
                        registryMatch=True, debuggable=False)
        require(all(data.get(key) == value for key, value in required.items()),
                "Signed baseline evidence does not match the reviewed artifact")
    return apk


def sign(target, entry, probe=False):
    from release_evidence import (approved_environment, check_published_versions, evidence,
                                  previous_release, production_upgrade_baselines)
    approved_environment(entry)
    sdk = Path(os.environ["ANDROID_HOME"]) / "build-tools/34.0.0"
    version = os.environ["EXPECTED_VERSION"]
    code = int(os.environ["EXPECTED_CODE"])
    require(code > 0 and re.fullmatch(r"[A-Za-z0-9._+-]+", version), "Invalid version")
    baseline = None if probe else previous_release(entry, code)
    production_baselines = ()
    if target == "production" and not probe:
        require(version == "1.9-smart-habits", "Unexpected Production candidate version")
        production_baselines = production_upgrade_baselines(entry, code)
    if baseline is not None:
        check_published_versions(target, baseline)
    if not probe and target != "production" and entry["status"] == "approved":
        for item in entry["verifiedRuns"]:
            evidence(target, entry, item["run"])
    name = version + ("-preview2" if target == "preview2" else "")

    def tool(*args):
        result = subprocess.run([sdk / args[0], *args[1:]], capture_output=True, text=True)
        failure = ("APK signature verification failed; valid v2 and v3 signatures are required"
                   if args[:2] == ("apksigner", "verify") else args[0] + " " + args[1] + " failed")
        require(result.returncode == 0, failure)
        return result.stdout

    with tempfile.TemporaryDirectory(dir=os.environ["RUNNER_TEMP"]) as folder:
        store = Path(folder) / "signing.p12"
        store.write_bytes(credentials(entry, os.environ))
        unsigned = Path("candidate") / ("current.apk")
        apk = Path(folder) / ("current.apk")
        tool("zipalign", "-c", "4", unsigned)
        tool("apksigner", "sign", "--ks", store, "--ks-key-alias", os.environ["KEY_ALIAS"],
             "--ks-pass", "env:STORE_PASSWORD", "--key-pass", "env:KEY_PASSWORD",
             "--out", apk, unsigned)
        output = tool("apksigner", "verify", "--verbose", "--print-certs", apk)
        schemes = verify_signer(output, entry["sha256"])
        check_manifest(entry, tool("aapt", "dump", "badging", apk),
                       tool("aapt", "dump", "xmltree", apk, "AndroidManifest.xml"), code, name)
        if probe:
            print("Disposable APK verified with production signer " + entry["sha256"])
            return
        same_signer_upgrade = baseline["versionCode"] > 0 and "signerTransition" not in baseline
        prior_upgrades = {}
        if production_baselines:
            published, tested = production_baselines
            prior_upgrades[published["versionCode"]] = verify_previous(entry, published, folder, tool)
            prior_upgrades[tested["versionCode"]] = verify_previous(entry, tested, folder, tool, tested_candidate=True)
        elif same_signer_upgrade:
            prior = verify_previous(entry, baseline, folder, tool)
        publish = target == "production" or entry["status"] == "approved"
        report = dict(package=entry["package"], versionName=name, versionCode=code, environment=entry["environment"], debuggable=False,
                      signerSHA256=entry["sha256"], registryMatch=True, keyId=entry["key"],
                      signatureSchemes=schemes, apkSHA256=hashlib.sha256(apk.read_bytes()).hexdigest(),
                      run=os.environ["GITHUB_RUN_ID"], attempt=os.environ["GITHUB_RUN_ATTEMPT"],
                      commit=os.environ["GITHUB_SHA"], status="approved" if publish else entry["status"])
        if production_baselines:
            report["upgradeBaselines"] = [
                {key: source[key] for key in ("versionCode", "versionName", "run", "artifact", "apkSHA256")}
                for source in production_baselines
            ]
        release = Path("release")
        release.mkdir()
        for source_code, prior_apk in prior_upgrades.items():
            (release / f"previous-{source_code}.apk").write_bytes(prior_apk.read_bytes())
        if same_signer_upgrade and not production_baselines:
            (release / "previous.apk").write_bytes(prior.read_bytes())
        (release / "current.apk").write_bytes(apk.read_bytes())
        (release / "evidence.json").write_text(json.dumps(report, indent=2) + "\n")
        print(json.dumps(report))
        with open(os.environ["GITHUB_OUTPUT"], "a") as out:
            print("signed_apk=true", file=out)
            if same_signer_upgrade:
                print("previous_code=" + str(baseline["versionCode"]), file=out)
            print("publish=" + str(publish).lower(), file=out)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("target", choices=PACKAGES)
    parser.add_argument("--preflight", action="store_true")
    parser.add_argument("--probe", action="store_true")
    args = parser.parse_args()
    try:
        registry = json.loads(REGISTRY.read_text())
        if args.probe:
            record = registry["production"]
            require(args.target == "production" and record["sha256"] == PRODUCTION and
                    record["package"] == PACKAGES["production"] and
                    (record["variant"], record["key"], record["environment"]) == IDENTITIES["production"],
                    "Invalid production probe")
        else:
            record = identity(args.target, registry, hosted_production=args.target == "production")
        if not args.preflight:
            sign(args.target, record, args.probe)
    except (ValueError, KeyError, OSError, IndexError, TypeError) as error:
        raise SystemExit(str(error) if type(error) is ValueError else "Invalid signing inputs") from None
