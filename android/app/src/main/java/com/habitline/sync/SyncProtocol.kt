package com.habitline.sync

import com.google.gson.JsonArray
import com.google.gson.JsonElement
import com.google.gson.JsonObject
import com.google.gson.JsonPrimitive
import com.habitline.backup.BackupArchive
import com.habitline.backup.array
import com.habitline.backup.bool
import com.habitline.backup.integer
import com.habitline.backup.optional
import com.habitline.backup.optionalInt
import com.habitline.backup.text
import java.time.OffsetDateTime

internal const val SYNC_VERSION = 1
internal const val SYNC_FRAME_BYTES = 256 * 1024
internal const val SYNC_OPERATION_BYTES = 64 * 1024
internal const val SYNC_BATCH_COUNT = 16

private val syncId = Regex("[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
private val entityId = Regex("[A-Za-z0-9][A-Za-z0-9._:-]{0,119}")
private val checkpoint = Regex("(0|[1-9][0-9]{0,15})\\.[A-Za-z0-9_-]{43}")
private val kinds = setOf("create", "update", "archive", "restore", "delete")
private val entities = setOf("habit", "completion", "link", "goal", "challenge", "milestone")
private val stamp = Regex("[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]{1,9})?Z")
private const val MAX_SAFE_INTEGER = 9_007_199_254_740_991

internal fun JsonObject.fields(vararg expected: String) {
    require(keySet() == expected.toSet()) { "Invalid synchronization fields" }
}

internal fun JsonObject.string(key: String): String =
    get(key).let { require(it is JsonPrimitive && it.isString); it.asString }

internal fun JsonObject.nullableString(key: String): String? = if (get(key).isJsonNull) null else string(key)

internal fun JsonObject.sequence(key: String): Long {
    val value = get(key)
    require(value is JsonPrimitive && value.isNumber)
    return requireNotNull(value.asString.toLongOrNull()).also { require(it in 0..MAX_SAFE_INTEGER) }
}

internal fun checkpointPosition(value: String): Long {
    require(checkpoint.matches(value))
    return value.substringBefore('.').toLong().also { require(it <= MAX_SAFE_INTEGER) }
}

internal data class SyncScope(val profile: String, val device: String, val generation: String, val session: String) {
    init {
        require(entityId.matches(profile) && listOf(device, generation, session).all(syncId::matches))
    }

    fun envelope(): JsonObject = JsonObject().apply {
        addProperty("version", SYNC_VERSION)
        addProperty("generation", generation)
        addProperty("session", session)
    }

    fun validate(response: JsonObject) {
        require(response.sequence("version") == SYNC_VERSION.toLong())
        require(response.string("generation") == generation && response.string("session") == session)
    }
}

internal data class SyncMutation(
    val operationId: String, val entity: String, val id: String, val kind: String, val base: Long,
    val baseOperationId: String?, val json: JsonObject
) {
    companion object {
        fun read(json: JsonObject): SyncMutation {
            json.fields("operationId", "entity", "id", "kind", "base", "baseOperationId", "at", "schema", "record", "ledger")
            val operation = json.string("operationId")
            val entity = json.string("entity")
            val id = json.string("id")
            val kind = json.string("kind")
            val base = json.sequence("base")
            val parent = json.nullableString("baseOperationId")
            require(syncId.matches(operation) && entity in entities && kind in kinds)
            require(if (entity == "milestone") id.matches(Regex("[a-z0-9-]+/${entityId.pattern}")) else entityId.matches(id))
            require(if (base == 0L) parent == null else parent != null && syncId.matches(parent))
            val at = json.string("at")
            require(stamp.matches(at) && !at.startsWith("0000"))
            OffsetDateTime.parse(at)
            require(json.sequence("schema") == SYNC_VERSION.toLong())
            require(json.toString().encodeToByteArray().size <= SYNC_OPERATION_BYTES)
            require(entity != "milestone" || kind == "create")
            val record = json.get("record").takeUnless(JsonElement::isJsonNull)?.asJsonObject?.let(BackupArchive::readRecord)
            if (kind == "delete") require(record == null && entity != "milestone")
            else require(record?.key == "$entity/$id")
            require(json.get("ledger") is JsonArray && json.getAsJsonArray("ledger").size() <= if (entity == "completion") 2 else 0)
            val ledger = json.getAsJsonArray("ledger").map { BackupArchive.readRecord(it.asJsonObject) }
            require(ledger.all { it.type == "xp" && it.data.text("completion") == id })
            val award = ledger.getOrNull(0)?.data
            val reversal = ledger.getOrNull(1)?.data
            require(award == null || award.text("kind") == "award" && award.integer("amount") >= 0)
            val data = record?.data
            if (entity == "completion") {
                require(data == null || !data.get("points").isJsonNull)
                if (data == null && award != null) require(reversal != null && reversal.text("kind") == "reverse" &&
                    reversal.text("habit") == award.text("habit") && reversal.text("day") == award.text("day") &&
                    reversal.integer("amount") == -award.integer("amount"))
                if (data != null) require(reversal == null && data.optionalInt("xp") == award?.integer("amount") &&
                    (award == null || data.text("habit") == award.text("habit") && data.text("day") == award.text("day")))
            }
            if (entity == "habit" && data != null) {
                require(data.optional("reminderTime") == null && data.optionalInt("reminderDays") == null)
                val days = data.array("revisions").map { it.asJsonObject.optional("from") ?: "0001-01-01" }
                require(days.zipWithNext().all { (first,second) -> first < second })
                BackupArchive.validate(listOf(requireNotNull(record)))
            }
            if (kind == "archive" || kind == "restore") {
                val d = requireNotNull(data)
                val archived = when (entity) {
                    "habit" -> d.array("revisions").last().asJsonObject.bool("archived")
                    "goal", "challenge" -> d.optional("archivedOn") != null
                    else -> error("Entity cannot be archived")
                }
                require(archived == (kind == "archive"))
            }
            return SyncMutation(operation, entity, id, kind, base, parent, json.deepCopy())
        }
    }
}

internal data class SyncReceipt(val operationId: String, val outcome: String, val sequence: Long?) {
    companion object {
        fun read(scope: SyncScope, input: List<SyncMutation>, response: JsonObject): List<SyncReceipt> {
            response.fields("version", "generation", "session", "receipts")
            scope.validate(response)
            val receipts = response.getAsJsonArray("receipts")
            require(receipts.size() == input.size)
            return input.zip(receipts).map { (operation, item) ->
                val dto = item.asJsonObject
                dto.fields("operationId", "outcome", "sequence")
                val id = dto.string("operationId")
                val outcome = dto.string("outcome")
                require(id == operation.operationId && outcome in setOf("applied", "equivalent", "conflict"))
                val sequence = dto.get("sequence").takeUnless(JsonElement::isJsonNull)?.let { dto.sequence("sequence") }
                require(if (sequence == null) outcome == "conflict" else sequence > 0)
                SyncReceipt(id, outcome, sequence)
            }
        }
    }
}

internal data class StreamMutation(val sequence: Long, val revision: Long, val originDevice: String?, val mutation: SyncMutation,
    val suppressed: Boolean = false)

internal data class SyncPage(val start: String, val cursor: String, val more: Boolean, val operations: List<StreamMutation>) {
    companion object {
        fun read(scope: SyncScope, start: String, response: JsonObject): SyncPage {
            response.fields("version", "generation", "session", "operations", "more", "cursor")
            scope.validate(response)
            val cursor = response.string("cursor")
            val items = response.getAsJsonArray("operations")
            require(items.size() <= SYNC_BATCH_COUNT)
            var previous = checkpointPosition(start)
            val operations = items.map {
                val dto = it.asJsonObject
                val suppressed = dto.get("suppressed")
                if (suppressed == null) dto.fields("sequence", "revision", "originDevice", "operation")
                else {
                    dto.fields("sequence", "revision", "originDevice", "operation", "suppressed")
                    require(suppressed.isJsonPrimitive && suppressed.asJsonPrimitive.isBoolean && suppressed.asBoolean)
                }
                val sequence = dto.sequence("sequence")
                val revision = dto.sequence("revision")
                val origin = dto.nullableString("originDevice")
                val operation = SyncMutation.read(dto.getAsJsonObject("operation"))
                require(sequence > previous && revision == operation.base + 1 && (origin == null || syncId.matches(origin)))
                previous = sequence
                StreamMutation(sequence, revision, origin, operation, suppressed != null)
            }
            val more = response.get("more")
            require(more is JsonPrimitive && more.isBoolean)
            require(previous == checkpointPosition(cursor))
            require(operations.isNotEmpty() || (start == cursor && !more.asBoolean))
            return SyncPage(start, cursor, more.asBoolean, operations)
        }
    }
}
