# Stage F2 verification

The checkpoint is on `habitline_checkpointBranch`, based on verified F1 commit `a51fca8022a84ca15bbc18a2dfc7aaeb1b3c6897`. F1's hosted baseline is run [46158890789](https://github.com/Aryankbd16/habitline/actions/runs/46158890789). F2 verification used disposable laptop databases and identities. The production tracker database was not used for these checks.

## Local results

| Check | Result |
| --- | --- |
| Web and backend | **24 passed**, no failures. All 21 existing tests passed. The new real TLS tests cover approval, proof validation, distinct CA and SAN rejection, concurrent claim and replay rejection, expiry, account scoping, renewal and revocation on a reused connection. An existing API test also now verifies the actual authenticated and same-origin browser boundary. |
| Android JVM | **23 passed**, no failures, including EC CSR signing, ES256 proof validation and exact trust-anchor checks. Application and instrumentation Kotlin sources type-checked with JDK 17, Kotlin 1.9.24, the API 34 jar and temporary XML-derived binding signatures. |
| Local listener and database | Opened disposable Windows listeners using the production Wi-Fi discovery module. Both TCP ports accepted connections on the selected Wi-Fi IPv4 address and refused the same ports on loopback. SQLite preserved all preexisting schema objects and the fixture account row. Foreign-key and quick integrity checks passed. |
| Emulator bridge setup | Locally started the CI fixture. Its pinned HTTPS control served an offer naming three different ephemeral ports, all isolated to loopback. The platform Keystore instrumentation test needs an emulator to execute. |
| Compatibility | Room v1 schema, both `.habitline` v1 codecs, milestone policy and goal and XP code match the F1 checkpoint. Room v1 schema SHA-256 is `4c9a5cff5060bd820f67cdcd2d2b9a891d56e030a0862ab8d1f63fc63a3e2f57`. The F1 backup, migration, history and ledger regressions passed. |
| Edge and production build | Passed locally. The Edge test verified the laptop pairing entry point and existing backup, tracker and social behavior. Vite reported its existing bundle-size warning. |
| Static checks | AAPT2 resource compilation, GitHub Actions validation, emulator script syntax, and Git whitespace checks passed. |

## Local security audit

The subsequent focused audit passed **30 web/backend tests**, including nine pairing/security cases, and **24 Android JVM tests**. Edge, production web build, Kotlin source checks, workflow validation and resource compilation also passed. [Local security audit](STAGE-F2-SECURITY-AUDIT.md).

## Hosted verification

F2 has no hosted run at this review checkpoint. The workflow retains the F1 offline upgrade, Room and Stage E notification and reboot coverage. It adds a real Keystore test to the expected API 26 suite of 8 and API 34 suite of 17. The emulator verifies the Android implementation through an isolated `adb reverse` bridge. Both emulator steps require the F2 Keystore case and the selected F1 and native regression cases in the instrumentation XML. The bridge verifies Android's actual TLS stack and Keystore. Wi-Fi route selection, camera and access-point conditions remain physical-device checks.

The configured debug app is `com.habitline` version `1.6-pairing`, version code 7, minimum API 26, target API 34. Source adds Internet, declares access to network state, and requests optional camera access for QR scanning. Source disables cleartext traffic. The hosted workflow checks the packaged manifest and signature, writes checksums for Android report members, and publishes both archive digests. F2 Android lint, API 26 and 34 test counts, APK signature and SHA-256, and hosted artifact links remain pending. The last verified lint baseline is **0 errors and 39 warnings** in F1.

## Physical-device verification

1. Connect a laptop and a phone to the same private Wi-Fi and enable the displayed laptop interface. Pair by QR after comparing the fingerprint, then revoke the test registration. Deny camera access and repeat with manual transfer.
2. Approve the correct phone and comparison code. Verify that an unanswered or rejected request stays unpaired. Close and reopen the app, restart the laptop and confirm the existing authorised link reconnects. Revoke the device on the laptop and confirm it cannot reconnect.
3. Change the laptop's Wi-Fi IP or sleep the laptop during enrollment. Check that the old listener stops accepting pairing and that a replacement IP succeeds only with the original trust anchor and correct SAN. Test with expiry, failed renewal, a lost Android key and both enabled and disabled firewall policies.
4. Confirm tracker operations, notifications and widgets continue to work in airplane mode and that an existing `.habitline` file can still be previewed and merged.

No physical-device claims are made at this checkpoint. [Architecture](STAGE-F2-ARCHITECTURE.md) · [Threat model](STAGE-F2-SECURITY.md).
