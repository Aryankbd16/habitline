# Stage F1 verification

F1 began on `habitline_checkpointBranch` at the approved F0 documentation commit `ddfbf5385f6a4625aef8b0cf6689e3e149b77a12`. The last verified remote implementation is Stage E commit `55a1c5314fd24c3f21560e1248896dbaa71b438e`. F1 Android declares package `com.habitline`, version `1.5-backup` (code 6), minimum API 26 and target API 34. All writable test databases were disposable.

## Local evidence

| Check | Result |
| --- | --- |
| Web and backend regressions | **20 passed** with Node 22.20.0, including the 11 prior regressions and 9 new portable archive and schema tests. Synthetic inputs cover the legacy migrations and the observed laptop Stage E schema. |
| Laptop migration and restore fault injection | Verified schema and row preservation, rollback after a migration fault, rollback after interrupted merge and replacement, rejection of stale previews and conflicting deletion evidence, account isolation, shared-reference protection, and restoration from the verified preimage. |
| Android JVM tests | **20 passed** with JDK 17 and Kotlin 1.9.24, including three new archive and goal tests. Production, JVM-test and instrumentation sources type-checked against the API 34 jar and pinned AndroidX dependencies using temporary XML-derived binding signatures. |
| Room v1 and resources | Prepared **60** DAO queries on the pinned Room v1 SQLite schema. The checked-in Room schema and manifest match F0 byte for byte. AAPT2 resource compilation, workflow lint, Bash syntax and Git whitespace checks passed. Room runtime tests remain in the emulator gate. |
| Cross-platform archive | Node and Kotlin generated identical fixture bytes. Whole archive SHA-256 is `0244beb7a889ea0984aadccfc9ada37996d293e1a366dfc715f64dc4b9627872`. The separate goal review fixture passed on both platforms with the existing counts. |
| Microsoft Edge integration | **Passed locally** with forced terminal colors. Covers the previous application workflows plus authenticated archive export, preview, replay merge, separately confirmed replacement and recovery download. |
| Production web build | **Passed.** Vite emitted the existing chunk-size warning for the main bundle, 802.48 kB minified. |

## Historical milestone review

On a disposable laptop database, a variant of the cross-platform fixture with its earned claim removed merged with zero milestone rows. The existing `GET /api/milestones` handler then inserted a `goal-target` milestone dated `2026-01-02` in that same database. The XP ledger row count was unchanged. The backup implementation did not create that historical claim and left the existing milestone rules in place. F1 remains open for a decision on read-triggered milestone backfill using imported history. [Milestone handler](../server/progress.cjs#L143).

## Hosted verification

F1 has no hosted run at this checkpoint. The workflow is ready to run the full API 34 matrix of 15 instrumentation tests and the API 26 subset of six instrumentation tests, including the three new Room fixture and failure-injection tests. The remaining hosted gates are Android Gradle unit tests, lint, offline upgrade and native smoke, hosted Edge, the web and backend suite, the production build, and debug APK and report integrity, signature and manifest checks. Stage E had zero lint errors and 39 warnings. Stage D had zero errors and 51 warnings. F1 lint counts and artifact digests are pending. [Workflow](../.github/workflows/android-apk.yml) · [Stage E evidence](STAGE-E-REPORT.md) · [Stage D evidence](STAGE-D-REPORT.md).

## Physical-device verification

A physical Android install and in-place upgrade from Stage E remain outstanding. Verify laptop-to-phone and phone-to-laptop archive transfer using a local document provider, provider cancel and write/readback failure, and replacement recovery after an app restart. Check retained Android reminders and widget bindings with real launcher and document-provider behavior. The shared byte fixture and local Edge run cover the wire format and laptop UI respectively. [Backup behavior](STAGE-F-BACKUP-REPORT.md).
