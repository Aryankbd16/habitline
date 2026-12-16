"""Gradle local release entry point. Keep credentials out of Gradle's model."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

from release_evidence import check_published_versions, evidence, previous_release
from sign_apk import REGISTRY, check_manifest, identity, require, verify_previous, verify_signer

ROOT = REGISTRY.parents[1]


def configuration(target, path):
    prefix = "ANDROID_" if target == "production" else "PREVIEW2_"
    values = {}
    if path.exists():
        for line in path.read_text(encoding="utf-8-sig").splitlines():
            if line.startswith(prefix):
                name, separator, value = line.partition("=")
                require(separator and name not in values, "Invalid or duplicate signing setting")
                values[name] = value
    config = {}
    for key in ("KEYSTORE_PATH", "KEYSTORE_TYPE", "KEY_ALIAS", "KEYSTORE_PASSWORD", "KEY_PASSWORD"):
        name = prefix + key
        config[key] = os.environ.get(name, values.get(name))
        require(config[key], "Missing " + name)
    require(config["KEYSTORE_TYPE"] == "PKCS12", "Expected PKCS12")
    store = Path(config["KEYSTORE_PATH"])
    require(store.is_absolute() and store.is_file() and not store.resolve().is_relative_to(ROOT),
            "Keystore must exist outside the repository")
    return config


def local_sign(target, unsigned, sdk, code, version):
    config = configuration(target, ROOT / (".env" if target == "production" else ".env.preview2"))
    entry = identity(target, json.loads(REGISTRY.read_text()))
    require(entry["status"] == "approved", "Local distribution identity awaiting approval")
    for item in entry["verifiedRuns"]:
        evidence(target, entry, item["run"])
    baseline = previous_release(entry, code)
    check_published_versions(target, baseline)
    require(config["KEY_ALIAS"] == entry["key"], "Local key alias mismatch")
    env = dict(os.environ, STORE_PASSWORD=config["KEYSTORE_PASSWORD"], KEY_PASSWORD=config["KEY_PASSWORD"])
    def tool(args):
        result = subprocess.run(args, env=env, capture_output=True, text=True)
        require(result.returncode == 0, "Local APK signing or inspection failed")
        return result.stdout
    signer = ["java", "-jar", sdk / "lib/apksigner.jar"]
    aapt = sdk / ("aapt.exe" if os.name == "nt" else "aapt")
    with tempfile.TemporaryDirectory(dir=unsigned.parent) as directory:
        if baseline["versionCode"] and "signerTransition" not in baseline:
            def inspect(name, *args):
                return tool((signer if name == "apksigner" else [aapt]) + list(args))
            verify_previous(entry, baseline, directory, inspect)
        signed = Path(directory) / "verified.apk"
        tool(signer + ["sign", "--ks", config["KEYSTORE_PATH"], "--ks-type", "PKCS12",
                       "--ks-key-alias", entry["key"], "--ks-pass", "env:STORE_PASSWORD",
                       "--key-pass", "env:KEY_PASSWORD", "--out", signed, unsigned])
        verify_signer(tool(signer + ["verify", "--verbose", "--print-certs", signed]), entry["sha256"])
        check_manifest(entry, tool([aapt, "dump", "badging", signed]),
                       tool([aapt, "dump", "xmltree", signed, "AndroidManifest.xml"]), code, version)
        signed.replace(unsigned.with_name(unsigned.name.replace("-unsigned.apk", "-verified.apk")))


if __name__ == "__main__":
    try:
        target, apk, sdk, code, version = sys.argv[1:]
        local_sign(target, Path(apk), Path(sdk), int(code), version)
    except (OSError, UnicodeError):
        raise SystemExit("Cannot read local signing configuration or run Android build tools") from None
    except ValueError as error:
        raise SystemExit(str(error)) from None
