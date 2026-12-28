# Stage F3 data integrity and security audit

## Review checkpoint

The continuation wires F3 into the laptop runtime and Android pairing screen. Release verification is incomplete. The Room tables are additive and the original domain and backup schema definitions are preserved. The laptop migration and real production tracker routes were exercised using disposable SQLite databases.

| Area | Local evidence | Remaining gate |
| --- | --- | --- |
| Identity and access | The isolated real-TLS fixture requires an active certificate, rejects identity selectors in request data, and rejects a revoked credential on an existing connection. Laptop cursors authenticate the account, device, session, generation and position. | Exercise live sync after initial account linking, with certificate renewal, lost connections, network change and revocation during a sync batch. |
| Receipts and recovery | SQLite stores domain changes, stream revisions and receipts in one transaction. Tests recreate the connection and replay operation IDs. A failed batch rolls back domain writes and receipts. Reviewed recovery invalidates old cursors while retaining receipts. | Run the paired Room test to verify restart, lost acknowledgment and interrupted download across the actual client. |
| Deletions and conflicts | SQLite tests exercise fences, XP reversals, incompatible schedule IDs and replay-safe conflict acknowledgment. The phone retains a local copy until a compatible authority is explicitly accepted. | Run the paired Room test and remaining cross-entity convergence cases. Some immutable or ambiguous records stay held. |
| Room and backups | The migration chain from Room v1 through v4 is additive. The v3 replica workspace and v4 archive workspace preserve existing tracker and journal rows. The replica adapter uses the historical write path for completion provenance. | Run the migration and transaction instrumentation on API 26 and 34 with real Room and a paired laptop. |
| Resource bounds | Initial comparison, broad capture, and F1 merge use disk-backed work tables, indexed lookups, and pages of 16 units. F1 validates each NDJSON record and resolves references from the index. Android download checks affected keys and their bounded dependencies. | Execute the real Room memory probe on API 26 and API 34. The probe samples Java heap, RSS and PSS and records the kernel RSS high-water mark. Existing award and reporting calculations and explicit backup export and replacement retain their existing processing paths. |

The release gates include bounded-memory production paths and API 26 and API 34 convergence and regression evidence. The paired instrumentation now covers a live completion and its XP reversal before the parent habit tombstone. Local checks cannot establish Room behavior with a real relationship on those devices. Physical-device Wi-Fi testing remains separate F4 work. [Design and mapping](STAGE-F3-PLAN.md) · [Verification report](STAGE-F3-REPORT.md)
