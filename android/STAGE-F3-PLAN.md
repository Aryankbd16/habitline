# Stage F3 incremental synchronization

## Entity mapping

The F0 audit inventories the domain tables and foreign keys. F1 additionally created portable provenance, installation and recovery storage on the laptop, and stores corresponding Android provenance in Room preferences. F2 added laptop-only network, device and certificate tables and Android Keystore credentials. F3 uses F2 device authorization and the F1 field definitions for the tracker data. [F0 inventory](STAGE-F-AUDIT.md) · [F1 report](STAGE-F-BACKUP-REPORT.md) · [F2 architecture](STAGE-F2-ARCHITECTURE.md)

| Synchronization unit | Laptop | Android | Preservation rule |
| --- | --- | --- | --- |
| Habit | `habits`, schedule JSON, portable metadata | `habits`, `schedule_revisions`, portable provenance | Preserve IDs, metadata and complete ordered schedule history. Laptop exclusive end dates correspond to Android inclusive effective dates. Retain daily versus seven-day weekly provenance. Keep reminder time and weekdays local. |
| Completion lifecycle | `completions`, `xp_events`, portable provenance | `completions`, `xp_events`, imported-history preferences | Use the stable completion ID, with a separate uniqueness check for habit and civil day. Move the saved point snapshot, original award and precise reversal together. Missing Android point values require review because Room requires a value. Remote application must preserve imported history and must bypass current-day completion and milestone award paths. |
| Relationship | `habit_relationships` | `habit_relationships` | Preserve the stable ID and validate the canonical unordered pair and both owners. |
| Goal | `goals`, `goal_habits` | `goals`, `goal_habits` | Treat dates, target and linked habits as a single revision. Keep platform-native calculations. Android caps a linked habit's contribution at its archive date, while laptop totals count all in-window completions. A common calculation requires separate approval. |
| Personal challenge | `challenges`, owner-only membership and links | `challenges`, `challenge_habits` | Validate personal scope and preserve the fixed mode. The canonical record describes the owner and links through its authenticated scope. Shared membership stays laptop-side. |
| Earned claim | `milestones`, portable provenance | `milestones`, portable provenance | Use kind and subject as the logical key. Hold divergent earned dates or provenance. Preserve claims across subject deletion and retain historical evidence. |
| Deletion | F3 history and F1 deletion evidence | F3 history and existing Room tombstones | A deletion fence applies to a single stable ID. Archive and restore are schedule or target revisions. An approved recreation requires a fresh ID. |

Keep credentials, login records, account personalization, social records, shared challenges, device links, OS widget bindings, reminder settings and delivery, appearance, recovery archives and migration bookkeeping in their current ownership domains. Recompute derived analytics, rankings and progress from domain records. Keep the existing XP level step per platform. An incompatible XP ruleset requires review before exchanging ledger history.

## Protocol and recovery design

- Version 1 uses bounded JSON requests on the F2 device listener. F2 supplies the account, registered device and linked profile after verifying the live interface, current certificate and revocation state. Browser sessions remain separate.
- A relationship has an installation generation, scoped session ID and opaque download checkpoint. An operation carries its immutable UUID, entity type and stable identifier, base revision, timestamp, payload schema and operation kind. The laptop assigns canonical revisions and sequences in the transaction that records the accepted operation.
- Compare base revisions before applying. Exact repeats return their durable receipt. UUID reuse with a different normalized envelope fails the request. Record competing variants for review and preserve a tombstone against stale edits. Process related children and ledger entries with their parent and lifecycle in the same transaction.
- An initial preview requires explicit approval. Its binding includes both snapshot watermarks. Disclose unilateral records, possible matches, known deletions and unsupported records. Downloads apply bounded pages with the cursor in the same Room transaction. Local outbox operations remain durable through upload retries. An acknowledgment advances only after a committed receipt or page.
- A receipt-loss retry repeats the original operation. A rejected cursor requires explicit recovery, preserving local changes and conflicts. Retain receipts, canonical stream entries and tombstones until a separate compaction protocol can prove every relevant device can recover.
- F1 restore keeps its archive format and transactional recovery preimage. A merge records only actual changes. Tracker replacement requires a deliberate compatibility fence once a relationship is active, so replacing rows cannot silently invalidate live replication history.

The F3 report tracks verification against these requirements. The F0 plan describes the initial review and account-linking flow. [F0 plan](STAGE-F-PLAN.md)

## Production mutation coverage

Laptop and Android broad capture read the owned tracker through pages of 16 native keys and project one logical unit at a time to indexed SQLite work tables. The laptop uses a file-backed temporary database with a 2 MiB page cache. Android uses a local Room table introduced by the additive v2-to-v3 migration. A laptop habit PATCH uses indexed point reads for the affected habit. Before and after comparisons use indexed lookups and pages of 16 projected rows. The domain write, resulting revisions and deletion records commit in the same transaction. Separate edits receive separate operation IDs. A failed write rolls back the comparison, domain change and journal together.

Records use stable keys. The workspace orders live habits first, dependent records second and habit tombstones last, breaking ties by record key. A completion, its award and its reversal form one unit. Synthetic child tombstones are emitted before parent deletion. Native fan-out reads are capped at 1,025 Room schedule rows, 201 goal links, 51 challenge links, and three XP rows. The extra row detects an over-limit record. The laptop stops reading native schedule JSON above 256 KiB. Raw projection and comparison retain at most two 16-row pages and one point lookup. Transport retains up to 16 operations per frame, 64 KiB per operation and 256 KiB per frame. Android can also retain one projection page while serializing that frame. Preview diagnostics retain at most 20 conflict keys and up to 10 unsupported examples from each side. Archive parsing and the existing tracker calculations use their separate processing paths.

| Entity and mutation | Laptop entry point | Android entry point | Journal and verification |
| --- | --- | --- | --- |
| Habit create, edit, categories, schedule and archive/restore | `POST /api/habits`, `PATCH /api/habits/:id` | `addHabit`, `updateHabit`, `setArchived` | `trackedRoutes` and `SyncCapture.write`. Actual laptop API and paired Room instrumentation exercise creation and edits. |
| Habit deletion and relationship create/delete | Habit DELETE and relationship POST/DELETE | `deleteHabit`, `linkHabits`, `unlinkHabits` | The same boundaries capture the child and parent changes. The paired instrumentation exercises both deletion directions. |
| Completion and XP award/reversal | `PUT /api/completions`, cascade for habit deletion | `setCompleted` from tracker, widget and reminder, and `deleteHabit` | A single completion operation carries the linked ledger. Laptop API and SQLite fixture tests exercise undo and reversal; Android native instrumentation is pending. |
| Goals and linked habits | Goals POST/PATCH/DELETE and habit cascade | `saveGoal`, `archiveTarget`, `deleteTarget` and habit cascade | The target and its links form one revision. SQLite fixtures verify history and goal compatibility. |
| Personal challenges and linked habits | Personal challenge routes and habit cascade | `saveChallenge`, `archiveTarget`, `deleteTarget` and habit cascade | Personal owner data enters the projection. Shared membership stays laptop-side. |
| Earned milestones | Completion and target writers, and reads that reconcile awards | Completion and target writers, and `snapshot` backfill | Existing award writers remain authoritative for newly earned claims. Remote writes use F1 history insertion. |
| Portable F1 merge and legacy laptop import | `/api/backup/apply` and `/api/data/import` | `BackupStore.apply` | Merge compares resulting records in the same transaction. The laptop API test verifies merge replay and pending history. |
| Full replacement and laptop tracker reset | F1 replacement and `DELETE /api/data` | F1 replacement in `BackupStore.apply` | Active synchronization history blocks replacement. F1 recovery and replacement continue for profiles without a replica. |

## Review, recovery and access

Android **Profile → Local Wi-Fi pairing → Sync Now** creates or resumes a staged review when needed. The phone keeps an immutable draft in Room and reuses stable operation IDs for acknowledged and retried pages. The laptop compares the staged operations against indexed workspace keys and hashes its ordered projection incrementally. **Approve and sync** confirms the reviewed laptop snapshot. Both sides compare their fingerprints again before installing their corresponding baseline. Application changes during review require another comparison. Existing records outside the projection are retained.

Laptop **Settings → Synchronization → Sync Now** queues a request for a registered device. Android checks the request when opening or checking its pairing screen. Android performs the transfer through the existing pinned F2 client. This uses a one-shot foreground check and keeps the phone available offline.

The phone matches every upload receipt by operation ID and commits the apply and cursor together. On a lost acknowledgment, it repeats the same operation or cursor. A missing or invalid cursor can trigger reviewed recovery. Approval opens a fresh session and replays the sequence while keeping earlier outboxes and receipts. Known deleted records and obsolete references to deleted habits stay suppressed on historical pages.

Base revision and prior operation ID detect concurrent changes. The default conflict action is to preserve both copies. **Review sync conflicts** can explicitly adopt the laptop version of compatible mutable records once the phone has downloaded that revision. The phone commits the decision before acknowledging it to the laptop. Both platforms retain the conflict evidence. Immutable history, ambiguous identities, and recreations of deleted identities remain held for review.

A balanced historical completion reversal may precede an absent habit's tombstone. The pair contributes zero XP and creates no live dependent. An existing habit owned by another account still blocks the operation. Android holds remote changes that cannot apply due to missing parents, retained dependents, or conflicting live occurrence and relationship keys. Other records on the page can still advance.
