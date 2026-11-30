package com.habitline.backup

import androidx.room.Entity
import androidx.room.Index
import androidx.sqlite.db.SimpleSQLiteQuery
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import com.habitline.data.TrackerDatabase
import java.util.UUID

private const val ARCHIVE_PAGE = 16

@Entity(tableName = "portable_work", primaryKeys = ["slot", "recordKey"], indices = [
    Index(value = ["slot", "occurrence", "recordKey"]), Index(value = ["slot", "type", "ordinal"])
])
internal data class BackupWorkRow(val slot: String, val recordKey: String, val occurrence: String, val type: String,
                                  val ordinal: Int, val payload: String, val addition: Boolean)

internal class BackupWorkspace(private val database: TrackerDatabase) {
    private val sql get() = database.openHelper.writableDatabase
    private fun query(statement: String, vararg arguments: Any) = sql.query(SimpleSQLiteQuery(statement, arguments))
    private fun text(statement: String, vararg arguments: Any): String? = query(statement,*arguments).use {
        if (it.moveToFirst()) it.getString(0) else null
    }

    private fun decode(payload: String?) = payload?.let { BackupArchive.readRecord(JsonParser.parseString(it).asJsonObject) }

    fun get(slot: String, key: String) = decode(text("SELECT payload FROM portable_work WHERE slot=? AND recordKey=?",slot,key))

    fun find(slot: String, row: BackupRecord) = get(slot,row.key) ?: decode(text(
        "SELECT payload FROM portable_work WHERE slot=? AND occurrence=? ORDER BY recordKey DESC LIMIT 1",slot,row.occurrence))

    fun stage(slot: String, row: BackupRecord, ordinal: Int = 0) {
        val payload = row.json().toString()
        require(payload.encodeToByteArray().size <= BackupArchive.MAX_LINE) { "Backup exceeds the archive record or size limit." }
        checkInsert(slot,row.key,row.occurrence,row.type,ordinal,payload)
    }

    private fun checkInsert(slot: String, key: String, occurrence: String, type: String, ordinal: Int, payload: String) {
        require(text("SELECT recordKey FROM portable_work WHERE slot=? AND recordKey=?",slot,key) == null) {
            "Duplicate backup record or occurrence."
        }
        sql.execSQL("INSERT INTO portable_work(slot,recordKey,occurrence,type,ordinal,payload,addition) VALUES(?,?,?,?,?,?,0)",
            arrayOf(slot,key,occurrence,type,ordinal,payload))
    }

    fun rows(slot: String, type: String? = null, additions: Boolean = false): Sequence<BackupRecord> = sequence {
        var afterKey = ""
        var afterOrdinal = -1
        while (true) {
            val cursor = if (type == null) query("""SELECT recordKey,ordinal,payload FROM portable_work
                WHERE slot=? AND recordKey>? ORDER BY recordKey LIMIT ?""",slot,afterKey,ARCHIVE_PAGE)
            else query("""SELECT recordKey,ordinal,payload FROM portable_work
                WHERE slot=? AND type=? AND ordinal>? AND addition>=? ORDER BY ordinal LIMIT ?""",
                slot,type,afterOrdinal,if (additions) 1 else 0,ARCHIVE_PAGE)
            val page = cursor.use {
                buildList {
                    while (it.moveToNext()) {
                        afterKey = it.getString(0)
                        afterOrdinal = it.getInt(1)
                        add(it.getString(2))
                    }
                }
            }
            if (page.isEmpty()) break
            for (payload in page) yield(requireNotNull(decode(payload)))
        }
    }

    fun validate(slot: String, source: JsonObject? = null) {
        var bytes = 0
        val counts = BackupArchive.types.associateWith { 0 }.toMutableMap()
        BackupArchive.validate(rows(slot), { row ->
            if (source != null) {
                val size = row.json().toString().encodeToByteArray().size + 1
                bytes += size
                require(size <= BackupArchive.MAX_LINE && bytes <= BACKUP_LIMIT) { "Backup exceeds the archive record or size limit." }
                counts[row.type] = counts.getValue(row.type) + 1
            }
            text("SELECT recordKey FROM portable_work WHERE slot=? AND occurrence=? AND recordKey<>? LIMIT 1",
                slot,row.occurrence,row.key) == null
        }, { id ->
            val revisions = "$slot/revisions"
            val fresh = text("SELECT recordKey FROM portable_work WHERE slot=? AND recordKey=?",revisions,id) == null
            if (fresh) checkInsert(revisions,id,"","",0,"")
            fresh
        }, { get(slot,it)?.data })
        if (source != null) BackupArchive.checkSize(source,counts,bytes)
    }

    fun add(slot: String, row: BackupRecord) {
        sql.execSQL("UPDATE portable_work SET addition=1 WHERE slot=? AND recordKey=?",arrayOf(slot,row.key))
    }

    fun removals(live: String, incoming: String) = query("""SELECT count(*) FROM portable_work a
        WHERE a.slot=? AND a.type NOT IN ('delete','milestone') AND NOT EXISTS(
            SELECT 1 FROM portable_work b WHERE b.slot=? AND b.recordKey=a.recordKey)""",live,incoming).use {
        check(it.moveToFirst()); it.getInt(0)
    }

    fun <T> scoped(count: Int, run: (List<String>) -> T): T {
        check(database.inTransaction())
        val slots = List(count) { UUID.randomUUID().toString() }
        return try { run(slots) } finally {
            for (slot in slots) sql.execSQL("DELETE FROM portable_work WHERE slot=? OR slot=?",arrayOf(slot,"$slot/revisions"))
        }
    }
}
