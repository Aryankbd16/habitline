"""Exercise the publication gate without access to any signing material."""
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import sign_apk as gate
import local_sign
import release_evidence as evidence


def signer_output(v2="true", v3="true"):
    return "\n".join(["Number of signers: 1",
                      f"Signer #1 certificate SHA-256 digest: {gate.PRODUCTION}",
                      *(f"Verified using {version} scheme (APK Signature Scheme {version}): {result}"
                        for version, result in (("v2", v2), ("v3", v3)) if result is not None)])


class SigningPolicy(unittest.TestCase):
    def test_upgrade_candidate_requires_both_gates_on_the_exact_push_commit(self):
        commit = "a" * 40
        run = dict(status="completed", conclusion="success", event="push", run_attempt=2,
                   head_sha=commit, head_branch=evidence.BRANCH, head_repository={"full_name": evidence.REPO},
                   path=".github/workflows/android-apk.yml")
        jobs = [dict(name=name, conclusion="success", steps=[dict(name=gate, conclusion="success")])
                for name, gate in (("build", "Require completed Android regression checks"),
                                   ("web-regressions", "Require completed web regression checks"))]
        with patch.object(evidence, "api", side_effect=[run, {"jobs": jobs}]) as api:
            evidence.require_candidate_regressions("42", commit)
            self.assertEqual(api.call_args.args, ("actions/runs/42/attempts/2/jobs?per_page=100",))
        for invalid in (dict(run, head_sha="b" * 40), dict(run, event="workflow_dispatch"),
                        dict(run, head_branch="main"), dict(run, conclusion="failure")):
            with patch.object(evidence, "api", return_value=invalid), \
                    self.assertRaisesRegex(ValueError, "exact checkpoint commit"):
                evidence.require_candidate_regressions("42", commit)
        for job in jobs:
            job["steps"][0]["conclusion"] = "skipped"
            with patch.object(evidence, "api", side_effect=[run, {"jobs": jobs}]), \
                    self.assertRaisesRegex(ValueError, "regression gate"):
                evidence.require_candidate_regressions("42", commit)
            job["steps"][0]["conclusion"] = "success"

    def setUp(self):
        self.registry = json.loads(gate.REGISTRY.read_text())
        self.entry = self.registry["production"]
        self.entry.update(status="validation", storeVerified=True, restoredBackups=[
            dict(storage=location, date="2026-12-16", sha256=gate.PRODUCTION)
            for location in ("primary", "independent")
        ])

    def test_wrong_pin_prevents_publication(self):
        output = signer_output()
        with self.assertRaisesRegex(ValueError, "Certificate mismatch"):
            gate.verify_signer(output, "0" * 64)
        with self.assertRaises(ValueError):
            gate.verify_signer(output + "\nSigner #1 certificate DN: CN=Android Debug", gate.PRODUCTION)
        self.entry["sha256"] = "0" * 64
        with self.assertRaises(ValueError):
            gate.identity("production", self.registry)

    def test_both_signature_schemes_must_pass(self):
        self.assertEqual(len(gate.verify_signer(signer_output(), gate.PRODUCTION)), 2)
        for scheme in ("v2", "v3"):
            for result in ("false", None):
                with self.subTest(scheme=scheme, result=result), self.assertRaisesRegex(
                        ValueError, f"APK Signature Scheme {scheme} is missing or invalid"):
                    gate.verify_signer(signer_output(**{scheme: result}) +
                                       "\nVerified using v3.1 scheme (APK Signature Scheme v3.1): true",
                                       gate.PRODUCTION)

    def test_hosted_production_does_not_depend_on_local_backup_status(self):
        self.entry.update(storeVerified=False, restoredBackups=[])
        self.assertIs(gate.identity("production", self.registry, hosted_production=True), self.entry)
        with self.assertRaisesRegex(ValueError, "Keystore verification pending"):
            gate.identity("production", self.registry)

    def test_missing_credentials(self):
        fields = ["KEYSTORE_BASE64", "STORE_PASSWORD", "KEY_PASSWORD", "KEY_ALIAS", "CERT_SHA256"]
        for missing in fields:
            with self.subTest(missing=missing), self.assertRaisesRegex(ValueError, "Missing " + missing):
                gate.credentials(self.entry, {key: "fixture" for key in fields if key != missing})

    def test_local_configuration_is_literal_and_scoped(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {}, clear=True):
            folder = Path(directory)
            config = folder / ".env"
            with self.assertRaisesRegex(ValueError, "Missing ANDROID_KEYSTORE_PATH"):
                local_sign.configuration("production", config)
            store = folder / "fixture.p12"
            store.touch()
            config.write_text(f"ANDROID_KEYSTORE_PATH={store}\nANDROID_KEYSTORE_TYPE=PKCS12\n"
                              "ANDROID_KEY_ALIAS=habitline-release\nANDROID_KEYSTORE_PASSWORD=fixture=#$\n"
                              "ANDROID_KEY_PASSWORD=fixture\n")
            self.assertEqual(local_sign.configuration("production", config)["KEYSTORE_PASSWORD"], "fixture=#$")
            with self.assertRaisesRegex(ValueError, "Missing PREVIEW2_KEYSTORE_PATH"):
                local_sign.configuration("preview2", config)

    def test_release_baseline(self):
        for baseline in (None, dict(package="com.habitline.preview", versionCode=7),
                         dict(package="com.habitline", versionCode=8)):
            with self.assertRaises(ValueError):
                evidence.previous_release(dict(self.entry, lastDistribution=baseline), 8)
        with patch.object(evidence, "api", return_value={"artifacts": [
                {"name": "habitline-production-1.6-code8-123-1"}]}), self.assertRaises(ValueError):
            evidence.check_published_versions("production", {"versionCode": 7})

    def test_legacy_debug_distribution_requires_an_increasing_code(self):
        self.entry["lastDistribution"] = dict(package="com.habitline", versionCode=7, versionName="legacy", run="123", artifactId="123", artifact="debug", signerTransition="legacy-debug")
        baseline = self.entry["lastDistribution"]
        self.assertEqual(baseline["signerTransition"], "legacy-debug")
        self.assertEqual(evidence.previous_release(self.entry, 8)["versionCode"], 7)
        with self.assertRaisesRegex(ValueError, "Version code must increase"):
            evidence.previous_release(self.entry, 7)

    def test_review_and_run_evidence_fail_closed(self):
        env = dict(GITHUB_REPOSITORY=evidence.REPO, GITHUB_REF="refs/heads/" + evidence.BRANCH)
        with patch.dict(os.environ, env), patch.object(evidence, "api", return_value={"protection_rules": []}):
            with self.assertRaisesRegex(ValueError, "Restricted deployment branch"):
                evidence.approved_environment(self.entry)
        with patch.object(evidence, "api", return_value={"conclusion": "failure"}):
            with self.assertRaisesRegex(ValueError, "Unexpected evidence run"):
                evidence.evidence("production", self.entry, "123")

    def test_mismatched_apk_cannot_set_publication_output(self):
        # Simulate a successful signing command returning a different public certificate.
        self.entry.update(status="approved", lastDistribution=dict(package="com.habitline", versionCode=0, firstDistribution=True), verifiedRuns=[
            dict(run=run, sha256=gate.PRODUCTION) for run in ("12", "13")
        ])
        with tempfile.TemporaryDirectory() as folder:
            output = Path(folder) / "outputs"
            env = dict(ANDROID_HOME=folder, RUNNER_TEMP=folder, EXPECTED_CODE="8",
                       EXPECTED_VERSION="1.6-pairing", PREVIOUS_VERSION="1.6-pairing",
                       PREVIOUS_CODE="7", KEY_ALIAS=self.entry["key"], GITHUB_OUTPUT=str(output))
            with patch("release_evidence.approved_environment"), patch("release_evidence.evidence"), \
                    patch("release_evidence.check_published_versions"), patch.dict(os.environ, env), \
                    patch.object(gate, "credentials", return_value=b"fixture"), \
                    patch.object(gate.subprocess, "run") as tool:
                tool.return_value.returncode = 0
                tool.return_value.stdout = "Number of signers: 1\nSigner #1 certificate SHA-256 digest: " + "0" * 64
                with self.assertRaisesRegex(ValueError, "Certificate mismatch"):
                    gate.sign("production", gate.identity("production", self.registry))
                self.assertFalse(output.exists())

    def test_independent_approval(self):
        gate.identity("production", self.registry)
        self.entry["status"] = "approved"
        self.entry["verifiedRuns"] = [dict(run="1", sha256=gate.PRODUCTION)] * 2
        with self.assertRaises(ValueError):
            gate.identity("production", self.registry)
        self.entry["verifiedRuns"][1] = dict(run="2", sha256=gate.PRODUCTION)
        gate.identity("production", self.registry)
        self.entry["restoredBackups"].pop()
        with self.assertRaises(ValueError):
            gate.identity("production", self.registry)

    def test_preview_cannot_use_production(self):
        self.registry["preview2"] = dict(self.entry, package="com.habitline.preview2",
                                         variant="preview2", key="habitline-preview2", environment="android-preview2")
        with self.assertRaises(ValueError):
            gate.identity("preview2", self.registry)

    def test_package_and_version(self):
        manifest = ("package: name='com.habitline' versionCode='8' versionName='1.6-pairing'\n"
                    "sdkVersion:'26'\nuses-permission: name='android.permission.INTERNET'\napplication-label:'Habitline'")
        tree = "android:usesCleartextTraffic=(type 0x12)0x0"
        gate.check_manifest(self.entry, manifest, tree, 8, "1.6-pairing")
        for invalid in (manifest.replace("com.habitline", "com.habitline.preview"),
                        manifest.replace("'8'", "'7'"), manifest.replace("INTERNET", "CAMERA"),
                        manifest.replace("'Habitline'", "'Other App'"),
                        manifest + "\napplication-debuggable"):
            with self.assertRaises(ValueError):
                gate.check_manifest(self.entry, invalid, tree, 8, "1.6-pairing")


if __name__ == "__main__":
    unittest.main()
