# Stage F2 local security audit

Reviewed the implementation at `155fe27dc9df64a213dcaf41c6798d91a2988873` on `habitline_checkpointBranch`. The review covered the laptop's enrollment and device listeners, persistent registration, Android trust and key handling, browser administration, and the hosted workflow. No Critical or High security defect was found in the paths reviewed.

## Findings and fixes

| Classification | Finding | Correction and regression |
| --- | --- | --- |
| Medium security defect | Earlier registrations keyed identity by the CSR's incoming SPKI encoding. Compressed and uncompressed representations of the same P-256 key need one identity for account exclusivity. | Canonicalize the EC key before deriving identity and issuing its certificate. Compare earlier live keys without rewriting their saved registrations. The regression uses real alternate encodings of one key and checks that an earlier reservation still blocks a second registration. |
| Medium security defect | Disabling pairing after a service restart could leave a previously issued, provisional certificate usable after re-enabling the listener. The offer had been lost from memory. | Disablement and invalid network selection revoke durable unpaired registrations. The real TLS regression issues a provisional certificate, restarts, disables and re-enables the listener, and checks that activation remains denied. |
| Medium security defect | An interface-offline check at request entry did not cover body reads or asynchronous certificate operations already in progress. | Revalidate the live selected interface after body reads and after asynchronous signing or validation before changing pairing state. The TLS regression breaks the interface state mid-request. |
| Medium security defect | Android relied on the HTTPS implementation's endpoint check. It did not explicitly enforce an IP SAN while validating the server certificate, before the TLS handshake can disclose a client certificate. | Wrap the pinned platform trust manager with an exact type-7 IP SAN check during the handshake and retain the HTTPS verifier. The JVM regression validates the real signed chain and rejects the wrong IP, a DNS SAN, a CN-only leaf, and an untrusted signature. The hosted Android case also checks a wrong-IP leaf signed by the same trusted CA. |
| Low security concern | A stale claim finishing CSR validation could still charge the attempt budget of a newer pending approval. | Check that the same offer and challenge remain current before charging a failed proof. The regression controls timing while both requests still use real CSR validation. |
| Low security concern | SQLite expiration used milliseconds from the requested lifetime. X.509 encodes a whole-second expiry, creating a small window on a TLS connection already open. | Store the encoded expiry and check the peer certificate validity at request and renewal boundaries. The regression checks refusal at the encoded instant on the same socket. |
| Low security concern | Enrollment and the mTLS listener shared an HTTP request budget. An enrollment burst could temporarily block an authenticated device on the same address. | Give the two listeners independent budgets. The regression fills the enrollment budget and confirms that an authenticated status request still succeeds. |
| Low security concern | Copying a manual code or sharing a QR screenshot can expose its one-time secret during its lifetime. | This is inherent in manual transfer. The existing five-minute expiry, single-use enforcement, key-bound proof and desktop confirmation limit the effect. A copied code alone gives no device access. |
| Verification limitation | Hosted Android API 26 and 34 and all physical-device tests remain unrun for F2. Full-disk backup handling and access to a user-configured laptop data directory depend on the trusted host OS and its ACLs. | Keep the review separate from release verification. The instrumentation test is wired into both API jobs and will fail the workflow if required XML evidence is missing. |

## Confirmed protections

- Both device routes require a TLS client certificate from the separate client CA. The server checks the live certificate and registration by fingerprint. Device requests carry no account selector, and the laptop derives the association from the authenticated browser approval. The tests cover unauthenticated status and renewal, rejected provisional renewal, cross-account approval and revocation, and revoked or unregistered credentials.
- The laptop commits revocation before disconnecting the corresponding TLS sockets and rechecks authorization from SQLite for status and renewal. Renewal requires mTLS with the current certificate, and the replacement certificate proves possession before the predecessor is retired.
- Android uses an Android Keystore P-256 key and refuses an exportable private key. The code keeps pairing files under `noBackupFilesDir`, and the laptop limits access to its CA files. Enrollment secrets are short-lived and memory-only on the phone and laptop. Logs and portable archives have no pairing secret or private key path.
- Browser administration stays on loopback with session, origin and method checks. Enrollment and mTLS are separate address-bound listeners. The archived F1 code and the audit regressions preserve Room v1, `.habitline` v1, milestone and goal rules and XP behavior.

## Changed files

- Laptop protocol and persistence. `server/pairing.cjs`, `server/pairing-store.cjs`, `server/pairing-certificates.cjs`.
- Android TLS and tests. `android/app/src/main/java/com/habitline/pairing/PairingTransport.kt`, `android/app/src/test/java/com/habitline/pairing/PairingIdentityTest.kt`, `android/app/src/androidTest/java/com/habitline/pairing/PairingTransportTest.kt`.
- Laptop security regressions. `tests/pairing.test.cjs`.
- Hosted checks. `.github/workflows/android-apk.yml`, `android/ci/emulator-smoke.sh`, `android/ci/pairing-fixture.cjs`, `android/ci/verify-instrumentation.py`.
- Review records. `android/STAGE-F2-SECURITY-AUDIT.md`, `android/STAGE-F2-SECURITY.md`, `android/STAGE-F2-TEST-REPORT.md`.

## Verification

The full local suite passed **30 web/backend tests** including **9 pairing/security cases**, and **24 Android JVM tests**. Local Edge, production web build, Kotlin application and instrumentation type-checks, AAPT2 resource compilation, actionlint and Bash syntax passed. The host TLS fixture accepted its correct leaf and was rejected after switching to the wrong-IP leaf. The new report check rejected the genuine F1 XML for API 26 and 34 solely because the F2 Keystore test was absent.

The Android and web jobs now check their checkout against the workflow SHA. Both emulator jobs check the device API level and require a passing Android Keystore and mutual TLS test on the emulator, Stage E Room compatibility, F1 imported-history provenance, and the native widget and notification case. The remaining hosted gates include the exact F2 APK, signature, lint and reports. This checkpoint was not published. [Architecture](STAGE-F2-ARCHITECTURE.md) · [Verification report](STAGE-F2-TEST-REPORT.md).
