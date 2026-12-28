package com.habitline.sync

import androidx.room.withTransaction
import androidx.sqlite.db.SimpleSQLiteQuery
import com.google.gson.JsonArray
import com.google.gson.JsonNull
import com.google.gson.JsonParser
import com.habitline.backup.BackupArchive
import com.habitline.backup.BackupRecord
import com.habitline.backup.BackupStore
import com.habitline.backup.array
import com.habitline.backup.bool
import com.habitline.backup.jsonObject
import com.habitline.backup.optional
import com.habitline.backup.text
import com.habitline.data.TrackerDatabase
import java.time.Instant
import java.security.MessageDigest
import java.util.UUID

internal const val PROJECTION_PAGE = 16

internal data class ReplicaUnit(
    val entity: String, val id: String, val record: BackupRecord?,
    val ledger: List<BackupRecord> = emptyList(), val deletedAt: String? = null
) {
    val key get() = "$entity/$id"
    val archived get() = when (entity) {
        "habit" -> record?.data?.array("revisions")?.last()?.asJsonObject?.bool("archived") == true
        "goal", "challenge" -> record?.data?.optional("archivedOn") != null
        else -> false
    }

    fun ledgerJson() = JsonArray().also { array -> ledger.forEach { array.add(it.json()) } }

    fun encoded() = jsonObject("entity" to entity, "id" to id, "record" to record?.json(),
        "ledger" to ledgerJson(), "deletedAt" to deletedAt).toString()

    fun valid(): Boolean = runCatching {
        initial("00000000-0000-4000-8000-000000000000","2000-01-01T00:00:00Z")
    }.isSuccess

    fun initial(operationId: String = UUID.randomUUID().toString(), capturedAt: String = Instant.now().toString()): SyncMutation = SyncMutation.read(jsonObject(
        "operationId" to operationId, "entity" to entity, "id" to id,
        "kind" to if (record == null) "delete" else "create", "base" to 0, "baseOperationId" to JsonNull.INSTANCE,
        "at" to (deletedAt ?: capturedAt), "schema" to 1, "record" to record?.json(), "ledger" to ledgerJson()
    ))

    companion object {
        fun decode(value: String): ReplicaUnit {
            val json = JsonParser.parseString(value).asJsonObject
            val record = json.get("record").takeUnless { it.isJsonNull }?.asJsonObject?.let(BackupArchive::readRecord)
            return ReplicaUnit(json.text("entity"),json.text("id"),record,
                json.array("ledger").map { BackupArchive.readRecord(it.asJsonObject) },json.optional("deletedAt"))
        }
    }
}

internal data class ReplicaCandidate(val entity: String, val id: String, val unit: ReplicaUnit?)

internal class ReplicaProjection(private val db: TrackerDatabase, private val backup: BackupStore) {
    private val sql get() = db.openHelper.writableDatabase
    private fun query(statement: String, vararg args: Any?) = sql.query(SimpleSQLiteQuery(statement,args))
    private data class Entry(val key: String, val rank: Int, val payload: String?)

    fun discard(slot: String) {
        sql.execSQL("DELETE FROM sync_projection_work WHERE slot=?", arrayOf(slot))
    }

    fun discardDrafts(profile: String) {
        // Scope IDs use the portable identifier alphabet, which may include underscores.
        val prefix = "review/$profile/"
        sql.execSQL("DELETE FROM sync_projection_work WHERE substr(slot,1,?)=?", arrayOf(prefix.length,prefix))
    }

    fun populate(slot: String) {
        check(db.inTransaction())
        discard(slot)
        for ((entity,id,unit) in backup.replicaCandidates()) {
            val data = unit?.record?.data
            val parents = if (data == null) emptyList() else when (entity) {
                "completion" -> listOf(data.text("habit"))
                "link" -> listOf(data.text("first"),data.text("second"))
                "goal", "challenge" -> data.array("habits").map { it.asString }
                else -> emptyList()
            }
            val valid = unit?.valid() == true && parents.all { payload(slot,"habit/$it") != null }
            val deleted = valid && unit?.record == null
            val rank = if (entity != "habit") 1 else if (deleted) 2 else 0
            sql.execSQL("INSERT INTO sync_projection_work VALUES(?,?,?,?,?)",arrayOf(slot,"$entity/$id",rank,
                unit?.takeIf { valid }?.encoded(),if (deleted) 1 else 0))
        }
    }

    private fun rows(slot: String): Sequence<Entry> = sequence {
        var rank = -1
        var key = ""
        while (true) {
            val page = query("""SELECT key,rank,payload FROM sync_projection_work
                WHERE slot=? AND (rank,key)>(?,?) ORDER BY rank,key LIMIT ?""",slot,rank,key,PROJECTION_PAGE).use { cursor ->
                buildList { while (cursor.moveToNext()) add(Entry(cursor.getString(0),cursor.getInt(1),cursor.getString(2))) }
            }
            if (page.isEmpty()) break
            yieldAll(page)
            rank = page.last().rank
            key = page.last().key
        }
    }

    private fun payload(slot: String, key: String) = query("SELECT payload FROM sync_projection_work WHERE slot=? AND key=?",
        slot,key).use { if (it.moveToFirst()) it.getString(0) else null }

    fun fingerprint(slot: String): String {
        val hash = MessageDigest.getInstance("SHA-256")
        for (entry in rows(slot)) {
            hash.update(jsonObject("key" to entry.key,"payload" to entry.payload).toString().encodeToByteArray())
            hash.update(10.toByte())
        }
        return hash.digest().joinToString("") { "%02x".format(it) }
    }

    fun invalidCount(slot: String) = query("SELECT COUNT(*) FROM sync_projection_work WHERE slot=? AND payload IS NULL",slot)
        .use { check(it.moveToFirst()); it.getLong(0) }

    fun invalidExamples(slot: String) = query("""SELECT key FROM sync_projection_work
        WHERE slot=? AND payload IS NULL ORDER BY key LIMIT 10""",slot).use {
        buildList { while (it.moveToNext()) add(it.getString(0)) }
    }

    data class Position(val rank: Int = -1, val key: String = "")
    data class Item(val position: Position, val unit: ReplicaUnit)

    fun page(slot: String, after: Position): List<Item> =
        query("""SELECT rank,key,payload FROM sync_projection_work WHERE slot=? AND payload IS NOT NULL
            AND (rank,key)>(?,?) ORDER BY rank,key LIMIT ?""",slot,after.rank,after.key,PROJECTION_PAGE).use {
            buildList {
                while (it.moveToNext()) add(Item(Position(it.getInt(0),it.getString(1)),ReplicaUnit.decode(it.getString(2))))
            }
        }

    fun changes(before: String, after: String): Sequence<Pair<ReplicaUnit,String>> = sequence {
        val current = rows(after).iterator()
        var entry = if (current.hasNext()) current.next() else null
        for (rank in 0..2) {
            while (entry?.rank == rank) {
                val item = requireNotNull(entry)
                val previous = payload(before,item.key)
                val latest = item.payload
                if (latest != null && latest != previous) {
                    val unit = ReplicaUnit.decode(latest)
                    val prior = previous?.let(ReplicaUnit::decode)
                    val operation = when {
                        unit.record == null -> "delete"
                        prior?.record == null -> "create"
                        prior.archived == unit.archived -> "update"
                        unit.archived -> "archive"
                        else -> "restore"
                    }
                    yield(unit to operation)
                }
                entry = if (current.hasNext()) current.next() else null
            }
            if (rank == 0) continue
            var key = ""
            while (true) {
                val removed = query("""SELECT a.key,a.payload FROM sync_projection_work a
                    WHERE a.slot=? AND a.rank=? AND a.key>? AND a.payload IS NOT NULL AND a.deleted=0
                      AND NOT EXISTS(SELECT 1 FROM sync_projection_work b WHERE b.slot=? AND b.key=a.key)
                    ORDER BY a.key LIMIT ?""",before,if (rank == 2) 0 else 1,key,after,PROJECTION_PAGE).use {
                    buildList { while (it.moveToNext()) add(it.getString(0) to it.getString(1)) }
                }
                if (removed.isEmpty()) break
                for ((_,payload) in removed) {
                    val prior = ReplicaUnit.decode(payload)
                    if (prior.entity != "milestone") yield(ReplicaUnit(prior.entity,prior.id,null) to "delete")
                }
                key = removed.last().first
            }
        }
    }
}

internal class SyncCapture(private val db: TrackerDatabase, backup: BackupStore) {
    private val journal = SyncJournal(db)
    private val projection = ReplicaProjection(db,backup)

    suspend fun <T> write(replace: Boolean = false, block: suspend () -> T): T = db.withTransaction {
        val profile = db.tracker().migration()?.profileId
        val scope = profile?.let(journal::activeScope)
        check(!replace || scope == null) { "Tracker replacement is unavailable while synchronization history is present." }
        if (scope == null) return@withTransaction block()
        val before = UUID.randomUUID().toString()
        val after = UUID.randomUUID().toString()
        try {
            projection.populate(before)
            val result = block()
            projection.populate(after)
            for ((unit, kind) in projection.changes(before,after)) {
                journal.enqueue(scope,unit.entity,unit.id,kind,unit.record?.json(),unit.ledgerJson(),unit.deletedAt)
            }
            result
        } finally {
            projection.discard(before)
            projection.discard(after)
        }
    }
}
