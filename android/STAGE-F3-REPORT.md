# Stage F3 release verification

## Status

F3 remains on hold. Laptop synchronization and the F1 merge with active synchronization capture passed at up to 20,000 records. Laptop and Android preview and merge now validate a disk-backed portable projection. Android runtime memory and the packaged Room-to-SQLite scenario on hosted API 26 and API 34 remain unverified. The local checkpoint prepares the Git ref for those hosted checks. Physical Wi-Fi testing belongs to F4.

The checkpoint is on `habitline_checkpointBranch` with parent `db73499aae3f84b9e909ec310ff4a45cb997de5c`. The remote branch remains at that parent until a push is approved. After approval, a normal push to `origin/habitline_checkpointBranch` triggers the Android APK workflow. Check that the run's head SHA is the checkpoint and inspect the API 26 and API 34 instrumentation and memory artifacts.

## Integrated behavior

- Android stages its owned records in resumable pages. The review reports uploads, downloads, matches, conflicts, archived items, deletion records and unsupported items. The approval is bound to the staged review and laptop projection. Both projections are checked before the phone installs its first outbox. Unseen records carry no deletion intent.
- Production tracker writes and F1 merges journal their resulting owned record and ledger changes in the same SQLite or Room transaction. Separate committed edits receive distinct operation IDs. Tracker replacement and laptop reset are blocked while synchronization history exists. The normal unsynchronized F1 replacement and recovery path is preserved.
- Laptop Settings queues sync for a paired phone. Android consumes the request on a foreground pairing check and also offers **Sync Now** directly. A lost upload response is retried with the same ID. The phone applies a page and saves its checkpoint together. Reviewed recovery starts a new session and retains old outboxes and receipts.
- Conflict review displays the stored candidate and current laptop revision. Compatible mutable records can adopt the laptop version after it has been downloaded. Immutable history, ambiguous identities and deleted identities requiring recreation stay held. The decision leaves both inputs available in the histories.
- The mapping covers habits and schedules, completion lifecycles with XP, relationships, goals, personal challenges and eligible milestone claims. Credentials, reminder delivery and widget settings, social and shared challenge data, and calculated analytics stay local. Each platform's archived-habit goal calculation is preserved. [Mutation coverage and protocol](STAGE-F3-PLAN.md) · [Data and security audit](STAGE-F3-AUDIT.md)

## Verification

| Suite | Platform | Passed | Failed | Skipped | Result |
| --- | --- | ---: | ---: | ---: | --- |
| Backend, web calculation, F1, F2 and F3 | Node 22 on Windows | 60 | 0 | 0 | Actual laptop API, SQLite and real TLS fixtures |
| Android JVM | JDK 17 and Gradle 8.7 | 27 | 0 | 0 | Android test result XML |
| Edge smoke workflow | Windows | 1 | 0 | 0 | Production application routes against a temporary tracker |
| Hosted Android instrumentation | API 26 and API 34 | — | — | — | Pending |

The laptop API test verifies capture from real habit editing, completion and undo requests, a portable merge with pending history, replay, reset and replacement protection, and the user-scoped Settings request. Migration tests verify that v2 adds replica tables, v3 adds the projection workspace, and v4 adds the portable archive workspace. The test preserves existing outbox rows and checks integrity and foreign keys on synthetic data. The live SQLite database, WAL and SHM hashes matched before and after tests.

The packaged Android instrumentation covers independent initial data, a lost committed upload response, Room reopen, updates in both directions, interrupted download, conflict review and adoption, and deletion in both directions. It checks the dependent completion, XP reversal and foreign-key integrity after parent deletion. The hosted cases also include native upgrade, notifications, widgets, offline behavior and F1 rollback during staging and apply. The local SDK has no emulator or platform-tools. The connected test task stopped before device execution because the unified test platform plugin was absent from the offline cache.

Local dependency cases passed against independent SQLite databases. Coverage includes child writes ahead of their parent, linked target and relationship edits, archive and schedule conflicts, and an offline device replaying a parent tombstone. A test replays the page that ends with a balanced XP reversal before applying the next page's parent tombstone. Another exits the process during a broad write, reopens SQLite and verifies rollback and one durable journal entry per change on retry. Reviewed recovery preserves prior receipts. Android uses bounded point reads to hold changes that conflict with local dependencies or identities. The Edge workflow verifies the laptop waiting state and the last-sync time after acknowledgment. Android's preview and approval are covered by the packaged instrumentation and still need execution.

## F1 portable merge performance

The archive stays in its existing 8 MiB input buffer. Both implementations decode NDJSON per line, retain a page of at most 16 staged rows per iterator, and use indexed disk lookups for identities, revisions, and references. Preview and apply re-read current state in a transaction. Apply validates the prospective union and the post-write projection, and writes accepted records in dependency order. Explicit export and replacement retain their existing archive assembly and recovery paths.

Each laptop sample ran in a separate Node process with a 32 MiB V8 old-space limit. The complete merge workload used an established replica and included preview, dependency validation, apply with tracker and journal capture, full replay, foreign-key checks and database integrity checks. The fixture combines history and relationships from the v1 reference archive with increasing numbers of earned claims. The OS RSS high-water mark includes native SQLite allocation. JavaScript heap was measured after forced garbage collection.

| Records | Archive bytes | Preview | Apply with capture | Peak / baseline RSS | Retained JS heap |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 100 | 16,037 | 38 ms | 140 ms | 77.7 / 67.2 MiB | 12.2 MiB |
| 1,000 | 142,927 | 232 ms | 979 ms | 88.3 / 68.1 MiB | 12.5 MiB |
| 10,000 | 1,420,917 | 1,414 ms | 6,669 ms | 121.3 / 76.4 MiB | 12.7 MiB |
| 20,000 | 2,850,906 | 1,777 ms | 8,952 ms | 117.1 / 75.5 MiB | 12.7 MiB |

Additional regressions verify distant duplicates, late invalid references, malformed final NDJSON, staging failure, apply failure, retry, preservation of imported completion provenance and XP reversals, and the existing earned-claim and goal behavior. To reproduce the largest isolated case, run `node --max-old-space-size=32 --expose-gc --experimental-test-isolation=none --test --test-name-pattern='^bounded F1 merge of 20000 records$' tests/portable-backup.test.cjs`.

## Laptop synchronization performance

Each scale runs in a fresh Node process with a 32 MiB V8 old-space limit and two independently seeded disposable SQLite databases. The workload includes projection source reads, payload validation, fingerprinting, review, confirmation, apply, upload and download replay, acknowledgments, broad capture, and reviewed cursor recovery. The OS process high-water RSS includes native SQLite and JavaScript allocations and runs from process start through cleanup checks. The baseline is the high-water mark after seeding. The retained heap column uses explicit garbage collection before and after synchronization. These measurements cover the SQLite services and a SQLite mirror. Android and network timing need separate instrumentation.

| Records | Review | Initial | Indexed edit | Broad capture | Acks total | Recovery | Peak / baseline RSS | Retained heap |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 100 | 98.2 ms | 294.9 ms | 4.9 ms | 90 ms | 13.2 ms | 84.8 ms | 79.0 / 70.0 MiB | 12.3 MiB |
| 1,000 | 437.5 ms | 1,051.7 ms | 4.4 ms | 469.4 ms | 51.4 ms | 417.2 ms | 91.8 / 74.2 MiB | 12.6 MiB |
| 10,000 | 3,489 ms | 8,696.9 ms | 3.0 ms | 4,003.7 ms | 180.3 ms | 3,964.7 ms | 111.9 / 91.6 MiB | 12.9 MiB |
| 20,000 | 6,661 ms | 16,835.1 ms | 3.1 ms | 11,887.2 ms | 413.4 ms | 10,990.9 ms | 132.6 / 94.0 MiB | 13.0 MiB |

The earlier full projection run sampled peaks of 73.3, 90.1 and 173.1 MiB at 100, 1,000 and 10,000 records. The new OS high-water values use a different method. Across the new 200-fold scale increase, total peak RSS rose by about 1.7 times and retained heap by 0.7 MiB. Other verification tasks ran on the same host during the checkpoint benchmarks, so the elapsed times include variable host load. The indexed edit used 33 SQL statements at every size. The largest fixture kept 20,002 stream rows and 10,000 receipts in about 61 MiB on disk. History and tombstones have no compaction in F3. [Processing limits](STAGE-F3-PLAN.md)

To reproduce a scale, set `HABITLINE_SYNC_EXTENDED_SCALE=1` and run `node --max-old-space-size=32 --expose-gc --experimental-test-isolation=none --test --test-name-pattern='^bounded SQLite synchronization with 20000 realistic records$' tests/sync-domain.test.cjs`. Use a separate process and substitute the requested record count.

## Android runtime memory and hosted integration

Both emulator checks require records at 100, 1,000 and 10,000 habits from real Room and laptop SQLite, measured over preview, approval, upload/download and acknowledgment, conflict resolution, broad capture, and cursor recovery. The probe reports Java heap use, sampled RSS and PSS, and the kernel process RSS high-water mark. It samples before and after each phase and approximately every 50 ms while it runs. Sampling can miss brief heap and PSS peaks. The RSS high-water mark accumulates over the process lifetime, so the probe records the previous high-water mark for each phase. Upload, download and page acknowledgment share a measurement phase. The disposable laptop fixture advances its simulated clock during authenticated sync to exercise multiple production rate-limit windows. The workflow validates the complete set of phase records and preserves the raw measurements and instrumentation XML. Both API levels remain pending for this checkpoint.

## Build artifacts

The production web build passed. Web lint reported zero errors and five warnings. A full Gradle rebuild assembled both APKs, and Android lint reported zero errors and 30 warnings. The signatures and packaged SDK versions were verified. Workflow syntax and Git whitespace checks passed. The disposable emulator bridge completed all three cohort resets and 125 consecutive authenticated sync requests across rate-limit windows.

| Local APK | Version | Bytes | SHA-256 |
| --- | --- | ---: | --- |
| `app/build/outputs/apk/debug/app-debug.apk` | `1.6-pairing` (7) | 10,575,883 | `bb9a71c95f92f876aeba04c74b5f15155baaeb21b0957759397bb1046384af2e` |
| `app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk` | Instrumentation package | 553,963 | `4d1dab785859bebb0c711b77bed05ad1b10bec316e01ec91510d6a44342fc47b` |

The bounded-memory production gate and hosted F3 integration remain outstanding. Physical pairing, Wi-Fi changes and offline reconnection on upgraded devices remain F4 verification.

## Files changed for the bounded-memory correction

| Directory | Files |
| --- | --- |
| `server/` | `game.cjs`, `portable-backup.cjs`, `sync-capture.cjs`, `sync-projection.cjs`, `sync-reconciliation.cjs`, `sync-store.cjs`, `sync-work.cjs` |
| `android/app/src/main/java/com/habitline/backup/` | `BackupStore.kt` |
| `android/app/src/main/java/com/habitline/data/` | `BackupDao.kt`, `HabitRepository.kt`, `TrackerDao.kt`, `TrackerDatabase.kt` |
| `android/app/src/main/java/com/habitline/pairing/` | `PairingActivity.kt` |
| `android/app/src/main/java/com/habitline/sync/` | `ReplicaController.kt`, `SyncCapture.kt`, `SyncClient.kt`, `SyncJournal.kt`, `SyncRecords.kt` |
| `android/app/schemas/com.habitline.data.TrackerDatabase/` | `3.json` |
| `android/app/src/androidTest/java/com/habitline/` | `pairing/PairingTransportTest.kt`, `sync/SyncJournalTest.kt` |
| `android/ci/` | `verify-instrumentation.py` |
| `tests/` | `portable-migration.test.cjs`, `sync-domain.test.cjs` |
| `android/` | `STAGE-F3-AUDIT.md`, `STAGE-F3-PLAN.md`, `STAGE-F3-REPORT.md` |

The final F1 and Android evidence changes also touch `server/portable-archive.cjs`, `server/portable-work.cjs`, `tests/portable-backup.test.cjs`, the Room v4 schema, Android `BackupArchive.kt`, `BackupWorkspace.kt`, `BackupFiles.kt`, `BackupRoomTest.kt`, `ReplicaMemoryProbe.kt`, `android/ci/pairing-fixture.cjs`, `android/ci/emulator-smoke.sh`, and `android/STAGE-F-BACKUP-REPORT.md`.
