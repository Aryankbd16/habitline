package com.habitline.sync

import androidx.room.withTransaction
import androidx.sqlite.db.SimpleSQLiteQuery
import androidx.sqlite.db.SupportSQLiteDatabase
import com.google.gson.JsonArray
import com.google.gson.JsonNull
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import com.habitline.data.TrackerDatabase
import java.time.Clock
import java.util.UUID

internal data class SyncCheckpoint(val cursor: String, val lastSuccessAt: String?)

internal class SyncJournal(private val database: TrackerDatabase, private val clock: Clock = Clock.systemUTC()) {
    private val sql get() = database.openHelper.writableDatabase
    private fun SyncScope.key(vararg values: Any?) = arrayOf(profile, device, generation, session, *values)
    private fun SupportSQLiteDatabase.read(query: String, args: Array<out Any?>) = query(SimpleSQLiteQuery(query, args))

    suspend fun checkpoint(scope: SyncScope): SyncCheckpoint? = database.withTransaction { readCheckpoint(scope) }

    fun activeScope(profile: String): SyncScope? =
        sql.read("""SELECT device,generation,session FROM sync_replica WHERE profile=? ORDER BY rowid DESC LIMIT 1""",
            arrayOf(profile)).use {
            if (it.moveToFirst()) SyncScope(profile,it.getString(0),it.getString(1),it.getString(2)) else null
        }

    private fun readCheckpoint(scope: SyncScope) =
        sql.read("""SELECT cursor,lastSuccessAt FROM sync_replica
            WHERE profile=? AND device=? AND generation=? AND session=?""", scope.key()).use {
            if (it.moveToFirst()) SyncCheckpoint(it.getString(0), it.getString(1)) else null
        }

    // Initial promotion must call this alongside the reviewed domain writes.
    fun start(scope: SyncScope, cursor: String) {
        check(database.inTransaction())
        require(checkpointPosition(cursor) == 0L)
        sql.execSQL("""INSERT OR IGNORE INTO sync_replica(profile,device,generation,session,cursor)
            VALUES(?,?,?,?,?)""", scope.key(cursor))
    }

    private fun head(scope: SyncScope, entity: String, id: String): Pair<Long, String>? =
        sql.read("""SELECT revision,operationId FROM sync_replica_heads
            WHERE profile=? AND device=? AND generation=? AND session=? AND entity=? AND entityId=?""",
            scope.key(entity, id)).use {
            if (it.moveToFirst()) it.getLong(0) to it.getString(1) else null
        }

    fun enqueue(scope: SyncScope, entity: String, id: String, kind: String, record: JsonObject?, ledger: JsonArray,
                deletedAt: String? = null): SyncMutation {
        check(database.inTransaction())
        val checkpoint = checkNotNull(readCheckpoint(scope))
        val applied = head(scope, entity, id)
        val queued = sql.read("""SELECT payload FROM sync_replica_outbox
            WHERE profile=? AND device=? AND generation=? AND session=? AND entity=? AND entityId=?
              AND (outcome IS NULL OR outcome='conflict' OR peerSequence>?)
            ORDER BY ordinal DESC LIMIT 1""",
            scope.key(entity, id, checkpointPosition(checkpoint.cursor))).use {
            if (it.moveToFirst()) decode(it.getString(0)) else null
        }
        val json = JsonObject().apply {
            addProperty("operationId", UUID.randomUUID().toString())
            addProperty("entity", entity)
            addProperty("id", id)
            addProperty("kind", kind)
            addProperty("base", queued?.base?.plus(1) ?: applied?.first ?: 0)
            addProperty("baseOperationId", queued?.operationId ?: applied?.second)
            addProperty("at", deletedAt ?: clock.instant().toString())
            addProperty("schema", SYNC_VERSION)
            add("record", record ?: JsonNull.INSTANCE)
            add("ledger", ledger)
        }
        return SyncMutation.read(json).also { insert(scope,it) }
    }

    fun insert(scope: SyncScope, mutation: SyncMutation) {
        check(database.inTransaction())
        sql.execSQL("""INSERT INTO sync_replica_outbox(profile,device,generation,session,entity,entityId,operationId,payload)
            VALUES(?,?,?,?,?,?,?,?)""", scope.key(mutation.entity, mutation.id, mutation.operationId, mutation.json.toString()))
    }

    suspend fun pending(scope: SyncScope): List<SyncMutation> = database.withTransaction {
        sql.read("""SELECT payload FROM sync_replica_outbox
            WHERE profile=? AND device=? AND generation=? AND session=? AND outcome IS NULL
            ORDER BY ordinal LIMIT $SYNC_BATCH_COUNT""", scope.key()).use { cursor ->
            buildList {
                var bytes = 1024
                while (cursor.moveToNext()) {
                    val payload = cursor.getString(0)
                    bytes += payload.encodeToByteArray().size + 1
                    if (bytes > SYNC_FRAME_BYTES) break
                    add(decode(payload))
                }
            }
        }
    }

    suspend fun heldCount(scope: SyncScope): Long = database.withTransaction {
        sql.read("""SELECT count(*) FROM sync_replica_held
            WHERE profile=? AND device=? AND generation=? AND session=?""", scope.key()).use {
            check(it.moveToFirst())
            it.getLong(0)
        }
    }

    suspend fun pendingCount(scope: SyncScope): Long = database.withTransaction {
        sql.read("""SELECT count(*) FROM sync_replica_outbox WHERE
            profile=? AND device=? AND generation=? AND session=? AND outcome IS NULL""", scope.key()).use {
            check(it.moveToFirst())
            it.getLong(0)
        }
    }

    suspend fun acknowledgeUpload(scope: SyncScope, receipts: List<SyncReceipt>) = database.withTransaction {
        for (receipt in receipts) {
            val args = scope.key(receipt.operationId)
            sql.read("""SELECT outcome,peerSequence FROM sync_replica_outbox
                WHERE profile=? AND device=? AND generation=? AND session=? AND operationId=?""", args).use {
                check(it.moveToFirst())
                if (it.getString(0) != null) {
                    check(it.getString(0) == receipt.outcome)
                    check((if (it.isNull(1)) null else it.getLong(1)) == receipt.sequence)
                }
            }
            sql.execSQL("""UPDATE sync_replica_outbox SET outcome=?,peerSequence=?
                WHERE profile=? AND device=? AND generation=? AND session=? AND operationId=?""",
                arrayOf(receipt.outcome, receipt.sequence, *args))
        }
    }

    suspend fun applyPage(scope: SyncScope, page: SyncPage,
                          blocked: (SyncMutation) -> Boolean = { false },
                          apply: (SyncMutation) -> Unit) = database.withTransaction {
        val saved = checkNotNull(readCheckpoint(scope))
        if (saved.cursor == page.cursor) return@withTransaction
        check(saved.cursor == page.start)
        for (entry in page.operations) {
            val op = entry.mutation
            val current = head(scope, op.entity, op.id)
            check(op.base == (current?.first ?: 0L) && op.baseOperationId == current?.second)
            val own = entry.originDevice == scope.device && sql.read("""SELECT 1 FROM sync_replica_outbox
                WHERE profile=? AND device=? AND generation=? AND session=? AND operationId=? AND outcome='applied'""",
                scope.key(op.operationId)).use { it.moveToFirst() }
            val equivalent = sql.read("""SELECT 1 FROM sync_replica_outbox
                WHERE profile=? AND device=? AND generation=? AND session=? AND entity=? AND entityId=?
                AND outcome='equivalent' AND peerSequence=?""", scope.key(op.entity,op.id,entry.sequence)).use { it.moveToFirst() }
            val local = sql.read("""SELECT 1 FROM sync_replica_outbox
                WHERE profile=? AND device=? AND generation=? AND session=? AND entity=? AND entityId=?
                  AND (outcome IS NULL OR outcome='conflict' OR peerSequence>?)
                LIMIT 1""", scope.key(op.entity, op.id, entry.sequence)).use { it.moveToFirst() }
            if (!own && !equivalent && !entry.suppressed) {
                if (local || blocked(op)) sql.execSQL("""INSERT INTO sync_replica_held VALUES(?,?,?,?,?,?,?,?)""",
                    scope.key(op.entity, op.id, entry.sequence, op.json.toString()))
                else apply(op)
            }
            // Android API 26 uses SQLite older than UPSERT support.
            sql.execSQL("""INSERT OR REPLACE INTO sync_replica_heads VALUES(?,?,?,?,?,?,?,?)""",
                scope.key(op.entity, op.id, entry.revision, op.operationId))
        }
        sql.execSQL("""UPDATE sync_replica SET cursor=?
            WHERE profile=? AND device=? AND generation=? AND session=?""", arrayOf(page.cursor, *scope.key()))
    }

    suspend fun useLaptopVersion(scope: SyncScope, candidate: SyncMutation, authority: SyncMutation,
                                 apply: (SyncMutation) -> Unit) = database.withTransaction {
        val saved = sql.read("""SELECT ordinal,outcome FROM sync_replica_outbox
            WHERE profile=? AND device=? AND generation=? AND session=? AND operationId=?""",
            scope.key(candidate.operationId)).use {
            check(it.moveToFirst())
            it.getLong(0) to it.getString(1)
        }
        if (saved.second == "resolved") return@withTransaction
        check(saved.second == "conflict" && candidate.entity == authority.entity && candidate.id == authority.id)
        check(head(scope,candidate.entity,candidate.id)?.second == authority.operationId)
        val moreRecent = sql.read("""SELECT 1 FROM sync_replica_outbox
            WHERE profile=? AND device=? AND generation=? AND session=? AND entity=? AND entityId=? AND ordinal>?
            LIMIT 1""", scope.key(candidate.entity,candidate.id,saved.first)).use { it.moveToFirst() }
        check(!moreRecent) { "A newer phone edit needs review." }
        apply(authority)
        sql.execSQL("""UPDATE sync_replica_outbox SET outcome='resolved'
            WHERE profile=? AND device=? AND generation=? AND session=? AND entity=? AND entityId=? AND ordinal<=? AND outcome='conflict'""",
            scope.key(candidate.entity,candidate.id,saved.first))
        // The reviewed variants remain in the outbox and the laptop stream.
        sql.execSQL("""DELETE FROM sync_replica_held
            WHERE profile=? AND device=? AND generation=? AND session=? AND entity=? AND entityId=?""",
            scope.key(candidate.entity,candidate.id))
    }

    suspend fun acknowledgeDownload(scope: SyncScope, cursor: String, lastSuccessAt: String?) = database.withTransaction {
        check(checkNotNull(readCheckpoint(scope)).cursor == cursor)
        sql.execSQL("""UPDATE sync_replica SET lastSuccessAt=?
            WHERE profile=? AND device=? AND generation=? AND session=?""", arrayOf(lastSuccessAt, *scope.key()))
    }

    private fun decode(value: String) = SyncMutation.read(JsonParser.parseString(value).asJsonObject)
}
