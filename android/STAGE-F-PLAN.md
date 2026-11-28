# Stage F0 plan and approval checkpoint

F0 is a documentation and read-only audit checkpoint on `habitline_checkpointBranch`. It records the actual Stage E baseline and proposes the design for later implementation. This checkpoint keeps the one local Stage E documentation commit and the separately verified remote reference. Review the architecture before authorizing production code or schema work. [Audit](STAGE-F-AUDIT.md) · [Architecture](STAGE-F-ARCHITECTURE.md).

## Decisions for F0 approval

| Decision | Proposal and implication |
| --- | --- |
| V1 data scope | Share owned habits, complete schedule histories, completions, relationships, goals, personal challenges, XP ledger entries and permitted earned claims. Keep web social/shared data and Android delivery and widget state in their current ownership domains. Publish all unsupported records in the preview. |
| Identity | Bind one offline Room profile explicitly to one laptop installation/account. Keep profile and account keys distinct. Keep lossless aliases for legacy keys. A username or habit name never authorizes merging. |
| Backup and recovery | Use a transactionally consistent `.habitline` archive with typed records, schema and rules metadata, row counts and exact-byte SHA-256. Default to file merge. Require a verified local pre-image and explicit confirmation before a tracker replacement. Keep older app JSON as a limited, separately validated input. |
| Backup privacy | V1 archives are labeled plaintext. Consider encrypted files only after an interoperable authenticated encryption format has been validated. Review opting out of platform automatic cloud backup as soon as F1 adds a tested local backup path. |
| Pairing | Use two explicitly scoped LAN TLS listeners, QR/out-of-band laptop trust, one-time enrollment, desktop confirmation and non-exportable Android device keys with client certificate authentication. Preserve the web session model and keep the management UI loopback-only. |
| Parity | Apply laptop goal aggregation for paired data and retain existing earned milestone records. This changes how Android handles imported completions after a habit's archive date. Match the lifetime XP step explicitly. Hold shape or history conflicts instead of silently normalizing. |
| Recovery and ordering | Laptop revisions and generation, transactional Room outbox and cursor, replay receipts and retained tombstones. Validate an initial preview on both data revisions. A deleted baseline row without any known deletion evidence needs explicit review, so a preview cannot guarantee discovery of every pre-Stage-F deletion. |

## Staged work after approval

### F1 portable backup and restore

1. Pin cross-platform archive schemas, field limits, source-only extension allowlist, explicit omissions and reference rules. Create paired fixtures from the two actual schema shapes with synthetic records. Cover equal, empty and conflicting preimages including null completion times, unequal identifiers and independent award histories.
2. Build versioned serializer, CLI or service helpers for fixtures and import/export validators in both runtimes. Add account-scoped consistent reads and bounded parsing. Expose file export and import through laptop Settings and Android SAF. Since web and Android today operations are distinct from migration, use a typed import service that preserves timestamps, points and XP provenance rather than calling the interactive mark route.
3. Add a preview with counts, conflicting rows, exclusions, target scope and recoverable pre-images. Implement merge first and tracker replacement only after the rollback test gate. Confirm shared reference preservation, and require a fresh preview after a concurrent mutation.
4. Exercise both directions offline. Verify the user can restore Stage E data including targets and historical awards without affecting unrelated accounts. Add the proposed backup report only when real results are available.

An F1 migration may need typed provenance fields and a narrow laptop migration for unknown legacy completion time. Prove it on fixture databases first. If a SQLite table rebuild is required, recreate all keys and indexes, copy rows inside a transaction, and run FK/integrity and row-count checks before committing the migration. Retain an account-scoped recovery archive and a supported administrator recovery path for the original schema. Android Room must provide an explicit migration from v1 and test the exact exported schema. Never allow destructive fallback. Downgrading application binaries after a schema upgrade requires an independently verified recovery copy, with documentation for the actual migration path.

### F2 pairing and LAN transport

1. Prototype local CA and client certificate provisioning in isolated test stores. Prove code expiry, one-time claim, desktop approval, exclusive account binding, pinned server trust with SAN checking, and Android Keystore client signing over mutually authenticated TLS on API 26 and 34.
2. Keep browser admin endpoints loopback-only, including with Vite proxying. Bind LAN enrollment and sync only to the selected interface. Add status, manual address and local trust transfer, QR pairing, renew/revoke, and disable routes. The Android networking permission is for this LAN feature. File backup and core offline tracking remain available while disconnected.
3. Verify that mixed accounts, copied tokens, wrong keys or peer certificates, untrusted endpoints, expired or revoked credentials and replay cannot expose or alter data. Verify listener and credential behavior through laptop and Android restart. Review secret storage, logging, platform backup and certificates before enabling pairing for user data.
4. Produce the security report using actual test evidence. A TLS or Keystore implementation failure triggers review of a safe alternative before LAN use.

### F3 incremental synchronization

1. Add revision accounting and change capture to all shared mutation paths after the baseline schema is recorded. Add ordered outbox, idempotency and conflict records. Scope Android DAO operations and the web service transaction by account. Test known prior tombstones and current old outbox semantics before converting.
2. Implement independent snapshot capture, initial preview, explicit confirmation and staged promotion. Preserve both sources, unsupported data and conflicting variants. Verify retry after the laptop committed an initial merge and the phone has not finished installing it.
3. Implement push, pull, ACK, durable receipts, retention and device revocation rules. Add progress, last successful sync, pending and conflict UI, failure and retry affordances. Manual sync is the first release. Confirm bounded batch sizes, larger histories, network and database work off the UI thread, and offline operation after link loss.
4. Test each supported mutation from both platforms, cross-account isolation, failure injection and file fallback. Capture actual results in the sync and test reports. Keep an explicit gate for historical schedules, exactly-once XP and no known tombstone resurrection.

## Test matrix and release gates

| Verification | Required coverage and evidence |
| --- | --- |
| Data and migration | Stage E Room v1 to the published schema in place, laptop runtime SQLite shape plus older tracked migration patterns, copy integrity and keys, fingerprints/row counters, source-only fields, shared challenge edges, restore recovery, replay of the same migration. Never use private laptop records in hosted fixtures. |
| Backup | Export and re-import empty, populated, large and conflicting accounts in both directions. Test old format, unknown version, truncated and corrupt data, mismatched counts/digests, duplicate IDs and keys, missing or cross-account refs, oversized archive, interrupted writes, transaction rollback and recovery after replacement. Test stale preview between Android widget completion and confirmation, and desktop concurrent updates. |
| Parity | Run common Node and Kotlin fixtures for categories, start-date and schedule boundaries, daily and full weekly round trips, archive/restore, historical progress and linked goal windows, completions/undo/re-mark, null dates and exact points, XP and level step, earned claims, challenge count and streak, delete effects, and conflict decisions. Keep the existing Phase 2–4 and Stage A–E tests intact. |
| Auth and TLS | Pair expiry, replay and denial, laptop account switching, wrong fingerprint, wrong SAN, certificate expiry, wrong client key, revoked device including live connection, origin/CSRF and reverse proxy cases, no credential leakage in files or logs, no cleartext, no unintended listener/socket permissions. |
| End-to-end | Create/edit habits in both directions, merge independent completions, repeated mark, exact undo and re-mark, archive/restore/delete, goals and personal challenge progress, one live XP award with correct reversal, same-record edits and resolution, retry/duplicate first merge, file fallback. Test two accounts and two replica identities on a shared laptop. |
| Failure injection | Drop each upload/download after receiving or committing, kill Android, restart the server, lose Wi-Fi, abort a batch on each DB, retry a lost response, revoke during transfer, test overlapping writers and a stale cursor after retention. Assert exact authoritative rows and transaction/cursor boundaries. |
| Hosted | Kotlin/JUnit, Room migrations/instrumentation, emulator UI and native paths on API 26 and 34, Node regression and protocol suites, real hosted Edge, production web build, lint, APK/signature/manifest and report/digest checks. Preserve exact-alarm denial and update the Internet manifest assertion only with the F2 permission change. Repeat the Stage E offline regression tests. No full local SDK installation is part of this plan. |
| LAN environment | Start isolated Express and connect a real emulator through an explicitly justified host bridge, with pinned certificates and separate local credentials. Document what that covers. Independently verify a physical phone and laptop on the same Wi-Fi, with at least one Android 8-compatible scenario or a stated coverage limitation. Exercise firewall, network changes and denied local access. |

## F0 evidence

The read-only SQLite audit passed integrity and foreign-key checks. The 18 exported Room entities and indexes opened in in-memory SQLite, and the export matched the hosted Stage E artifact. The three documents cover every table from both schemas, and their relative references were checked. All 11 existing Node regression tests passed using synthetic fixtures. F0 did not exercise backup, pairing, new migrations, or synchronization.

Stage F completion requires verified import/export/recovery, secure pairing, bidirectional convergence, receipt and tombstone behavior, account isolation, historical parity, and all regression and packaging gates. Report local, hosted and physical evidence separately. The F0 review stops after this plan, architecture and audit. F1–F3 implementation reports await running the relevant tests. Any future push requires explicit approval for the exact commit and destination.
