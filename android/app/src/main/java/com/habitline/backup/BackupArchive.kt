package com.habitline.backup

import com.google.gson.JsonArray
import com.google.gson.JsonElement
import com.google.gson.JsonNull
import com.google.gson.JsonObject
import com.google.gson.JsonPrimitive
import com.google.gson.Strictness
import com.google.gson.stream.JsonReader
import com.google.gson.stream.JsonToken
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.io.StringReader
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.charset.CodingErrorAction
import java.security.MessageDigest
import java.time.Instant
import java.time.LocalDate
import java.time.OffsetDateTime
import java.time.temporal.ChronoUnit
import java.util.zip.CRC32

private typealias Check = (JsonElement) -> Boolean

internal const val BACKUP_MIME = "application/vnd.habitline.backup+zip"
internal const val BACKUP_LIMIT = 8 * 1024 * 1024
internal fun digest(bytes: ByteArray) =
    MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

internal fun readBackup(input: InputStream): ByteArray {
    val output = ByteArrayOutputStream()
    val block = ByteArray(8192)
    while (true) {
        val count = input.read(block)
        if (count < 0) return output.toByteArray()
        require(output.size() + count <= BACKUP_LIMIT) { "Backup exceeds the 8 MiB limit." }
        output.write(block, 0, count)
    }
}

internal fun jsonObject(vararg fields: Pair<String, Any?>) = JsonObject().apply {
    for ((name, value) in fields) {
        when (value) {
            null -> add(name, JsonNull.INSTANCE)
            is JsonElement -> add(name, value)
            is String -> addProperty(name, value)
            is Boolean -> addProperty(name, value)
            is Number -> addProperty(name, value)
            else -> error("Unsupported backup field $name")
        }
    }
}

internal fun jsonArray(values: Iterable<JsonElement>) = JsonArray().apply { values.forEach(::add) }
internal fun JsonObject.text(name: String): String = get(name).asString
internal fun JsonObject.optional(name: String): String? = get(name)?.takeUnless(JsonElement::isJsonNull)?.asString
internal fun JsonObject.optionalInt(name: String): Int? = get(name)?.takeUnless(JsonElement::isJsonNull)?.asInt
internal fun JsonObject.integer(name: String): Int = get(name).asInt
internal fun JsonObject.bool(name: String): Boolean = get(name).asBoolean
internal fun JsonObject.array(name: String): JsonArray = getAsJsonArray(name)

internal fun originOf(source: JsonObject) = jsonObject("platform" to source.text("platform"),
    "installation" to source.text("installation"), "profile" to source.text("profile"))

internal data class BackupRecord(val type: String, val data: JsonObject, val origin: JsonObject? = null) {
    val key: String get() = type + "/" + when (type) {
        "xp" -> data.text("completion") + "/" + data.text("kind")
        "milestone" -> data.text("kind") + "/" + data.text("subject")
        "delete" -> data.text("entity") + "/" + data.text("id")
        else -> data.text("id")
    }
    val occurrence: String get() = when (type) {
        "completion" -> type + "/" + data.text("habit") + "/" + data.text("day")
        "link" -> type + "/" + listOf(data.text("first"), data.text("second")).sorted().joinToString("/")
        else -> key
    }
    fun json() = jsonObject("type" to type, "data" to data).apply { origin?.let { add("origin", it) } }
}

internal data class BackupContents(val manifest: JsonObject, val records: List<BackupRecord>)
internal data class BackupInput(val manifest: JsonObject, val records: Sequence<BackupRecord>)

internal object BackupArchive {
    private const val MAX_ROWS = 20000
    const val MAX_LINE = 65536
    val types = listOf("habit", "completion", "link", "goal", "challenge", "xp", "milestone", "delete")
    private val names = listOf("manifest.json", "records.ndjson")
    private val identifier = Regex("[A-Za-z0-9][A-Za-z0-9._:-]{0,119}")
    private val dayPattern = Regex("\\d{4}-\\d{2}-\\d{2}")
    private val instantPattern = Regex("\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d{1,9})?(Z|[+-]\\d{2}:\\d{2})")
    private val awards = Regex("level|tracked-completions|goal-target|challenge-complete|habit-(7|30)|streak-(3|7|14|30|100)")

    private fun fields(value: JsonElement, checks: Map<String, Check>): Boolean {
        if (!value.isJsonObject) return false
        val obj = value.asJsonObject
        return obj.keySet() == checks.keys && checks.all { (key, check) -> check(obj.get(key)) }
    }
    private fun string(check: (String) -> Boolean): Check = { it.isJsonPrimitive && it.asJsonPrimitive.isString && check(it.asString) }
    private fun bounded(n: Int, nonblank: Boolean = false) = string {
        it.length <= n && '\u0000' !in it && Charsets.UTF_8.newEncoder().canEncode(it) && (!nonblank || it.isNotBlank())
    }
    private fun choice(vararg values: String) = string { it in values }
    private fun nullable(check: Check): Check = { it.isJsonNull || check(it) }
    private fun number(check: (Double) -> Boolean): Check = {
        it.isJsonPrimitive && it.asJsonPrimitive.isNumber && check(it.asDouble)
    }
    private fun whole(low: Int, high: Int) = number { it in low.toDouble()..high.toDouble() && it % 1.0 == 0.0 }
    private fun list(min: Int, max: Int, test: Check): Check = {
        it.isJsonArray && it.asJsonArray.size() in min..max && it.asJsonArray.all(test)
    }

    private val id = string(identifier::matches)
    private val date = string {
        dayPattern.matches(it) && !it.startsWith("0000") && runCatching { LocalDate.parse(it) }.isSuccess
    }
    private val time = string { instantPattern.matches(it) && date(JsonPrimitive(it.take(10))) && runCatching { OffsetDateTime.parse(it) }.isSuccess }
    private val points = number { it in 0.0..1_000_000.0 }
    private val boolean: Check = { it.isJsonPrimitive && it.asJsonPrimitive.isBoolean }
    private val revision: Check = { value ->
        val frequency = if (value.isJsonObject) value.asJsonObject.get("frequency")
            ?.takeIf { it.isJsonPrimitive }?.asString else null
        val targetLimit = when (frequency) {
            "weekly_count" -> 7
            "monthly_count" -> 31
            else -> null
        }
        val base = mapOf("id" to id, "from" to nullable(date), "start" to date, "days" to whole(1,127),
            "frequency" to choice("daily", "weekly", "weekly_count", "monthly_count"), "points" to points, "archived" to boolean)
        val shape = if (targetLimit == null) base else base + ("target" to whole(1, targetLimit))
        fields(value, shape) && (frequency == "weekly" || value.asJsonObject.integer("days") == 127)
    }
    private val target = mapOf("id" to id, "title" to bounded(120, true), "target" to whole(1,1000000),
        "start" to date, "archivedOn" to nullable(date))
    private val shapes = mapOf(
        "habit" to mapOf("id" to id, "name" to bounded(512, true), "description" to bounded(2000),
            "category" to bounded(60, true), "icon" to nullable(bounded(128)), "priority" to choice("low","medium","high"),
            "difficulty" to nullable(bounded(120)), "habitType" to nullable(bounded(32, true)),
            "createdAt" to time, "updatedAt" to nullable(time), "reward" to whole(0,100),
            "reminderTime" to nullable(string { value ->
                val times = value.split(",")
                times.size <= 10 && times.distinct().size == times.size &&
                    times.all { Regex("([01][0-9]|2[0-3]):[0-5][0-9]").matches(it) }
            }),
            "reminderDays" to nullable(whole(1,127)), "revisions" to list(1,1024,revision)),
        "completion" to mapOf("id" to id, "habit" to id, "day" to date, "at" to nullable(time),
            "points" to nullable(points), "xp" to nullable(whole(0,100))),
        "link" to mapOf("id" to id, "first" to id, "second" to id, "kind" to choice("Related","Supports","Paired"),
            "createdAt" to nullable(time)),
        "goal" to target + mapOf("description" to bounded(2000), "end" to nullable(date), "habits" to list(0,200,id),
            "createdAt" to nullable(time)),
        "challenge" to target + mapOf("description" to bounded(1000), "end" to date, "habits" to list(0,50,id),
            "mode" to choice("count","streak")),
        "xp" to mapOf("completion" to id, "habit" to id, "day" to date, "kind" to choice("award","reverse"),
            "amount" to whole(-100,100), "at" to time),
        "milestone" to mapOf("kind" to string(awards::matches), "subject" to id, "title" to bounded(256),
            "description" to bounded(2048), "day" to date),
        "delete" to mapOf("entity" to choice("habit","completion","link","goal","challenge"), "id" to id, "at" to time)
    )

    fun counts(rows: List<BackupRecord>) = types.associateWith { type -> rows.count { it.type == type } }

    fun readRecord(value: JsonObject): BackupRecord {
        require(value.keySet() == setOf("type", "data") || value.keySet() == setOf("type", "data", "origin"))
        require(value.get("type").isJsonPrimitive && value.getAsJsonPrimitive("type").isString)
        return BackupRecord(value.text("type"), value.getAsJsonObject("data"), value.getAsJsonObject("origin")).also(::validateRecord)
    }

    private fun validateRecord(row: BackupRecord) {
        val (type, data, origin) = row
        val base = shapes[type] ?: error("Unsupported record type.")
        val shape = when {
            type == "habit" && data.has("evolution") -> base + ("evolution" to { value: JsonElement ->
                runCatching { com.habitline.data.decodeEvolution(value.toString()) }.isSuccess
            })
            type == "completion" && data.has("targetVersion") -> base + ("targetVersion" to id)
            else -> base
        }
        require(fields(data, shape) &&
            (origin == null || fields(origin, mapOf("platform" to choice("android", "laptop"),
                "installation" to id, "profile" to id)))) { "Invalid backup record fields." }
    }

    fun validate(rows: List<BackupRecord>) {
        require(rows.size <= MAX_ROWS) { "Backup contains too many records." }
        val index = mutableMapOf<String, JsonObject>()
        val logical = mutableSetOf<String>()
        val revisionIds = mutableSetOf<String>()
        validate(rows.asSequence(), { index.put(it.key,it.data) == null && logical.add(it.occurrence) },
            revisionIds::add, index::get)
    }

    fun validate(rows: Sequence<BackupRecord>, unique: (BackupRecord) -> Boolean,
                 revision: (String) -> Boolean, lookup: (String) -> JsonObject?) {
        var count = 0
        for (row in rows) {
            require(++count <= MAX_ROWS) { "Backup contains too many records." }
            val (type, d) = row
            validateRecord(row)
            require(unique(row)) { "Duplicate backup record or occurrence." }
            when (type) {
                "habit" -> {
                    require(d.optional("reminderTime") != null || d.optionalInt("reminderDays") == null) { "Days for a disabled reminder." }
                    var prior = ""
                    for ((i, element) in d.array("revisions").withIndex()) {
                        val item = element.asJsonObject
                        val from = item.optional("from")
                        require(revision(item.text("id")) && (i == 0 || from != null && from > prior)) { "Duplicate or unordered schedule revisions." }
                        prior = from.orEmpty()
                    }
                }
                "goal", "challenge" -> {
                    val end = d.optional("end")
                    val habits = d.array("habits").map { it.asString }
                    require((end == null || end >= d.text("start")) && habits.zipWithNext().all { (first, second) -> first < second }) { "Invalid target window or links." }
                    if (type == "challenge") {
                        require(d.integer("target") <= 10000 && (d.text("mode") != "streak" || habits.size <= 1) &&
                            ChronoUnit.DAYS.between(LocalDate.parse(d.text("start")), LocalDate.parse(end)) <= 366) { "Invalid personal challenge." }
                    }
                }
            }
        }
        fun hasHabit(id: String) = lookup("habit/$id") != null
        for ((type, d) in rows) {
            when (type) {
                "completion" -> {
                    d.optional("targetVersion")?.let { version ->
                        val parent = lookup("habit/${d.text("habit")}")
                        require(com.habitline.data.decodeEvolution(parent?.get("evolution")?.toString())
                            .lastOrNull { it.from <= d.text("day") }?.id == version) { "Invalid completion target version." }
                    }
                    val mark = d.text("id")
                    require(hasHabit(d.text("habit")) && d.optionalInt("xp") == lookup("xp/$mark/award")?.integer("amount") &&
                        lookup("xp/$mark/reverse") == null) { "Completion has an invalid habit or XP lifecycle." }
                }
                "link" -> require(d.text("first") < d.text("second") && hasHabit(d.text("first")) && hasHabit(d.text("second"))) { "Invalid relationship." }
                "goal", "challenge" -> require(d.array("habits").all { hasHabit(it.asString) }) { "Target references a missing habit." }
                "xp" -> {
                    val id = d.text("completion")
                    val mark = lookup("completion/$id")
                    if (d.text("kind") == "award") {
                        require(d.integer("amount") >= 0 && (mark != null || lookup("xp/$id/reverse") != null)) { "XP award has no completion or reversal." }
                    } else {
                        val award = lookup("xp/$id/award")
                        require(award != null && mark == null && award.text("habit") == d.text("habit") &&
                            award.text("day") == d.text("day") && award.integer("amount") == -d.integer("amount")) { "XP reversal does not match its original award." }
                    }
                    if (mark != null) require(mark.text("habit") == d.text("habit") && mark.text("day") == d.text("day")) { "XP award applies to a different occurrence." }
                }
                "delete" -> require(lookup(d.text("entity") + "/" + d.text("id")) == null) { "Backup contains a live and deleted record with the same ID." }
            }
        }
    }

    fun pack(source: JsonObject, records: List<BackupRecord>, exportedAt: String = Instant.now().toString()): ByteArray {
        validate(records)
        val output = ByteArrayOutputStream()
        for (record in records) {
            val line = (record.json().toString() + "\n").toByteArray()
            require(line.size <= MAX_LINE && output.size() + line.size <= BACKUP_LIMIT) { "Backup exceeds the archive record or size limit." }
            output.write(line)
        }
        val payload = output.toByteArray()
        val rowCounts = jsonObject(*counts(records).map { it.key to it.value }.toTypedArray())
        val manifest = jsonObject("format" to "habitline-backup", "version" to 1, "source" to source,
            "exportedAt" to exportedAt, "records" to rowCounts, "bytes" to payload.size, "sha256" to digest(payload))
        validateManifest(manifest)
        return zip(listOf(manifest.toString().toByteArray(), payload))
    }

    fun unpack(archive: ByteArray): BackupContents {
        val input = read(archive)
        val records = input.records.toList()
        validate(records)
        return BackupContents(input.manifest,records)
    }

    fun read(archive: ByteArray): BackupInput {
        val (head, payload) = unzip(archive)
        require(head.size <= 8192) { "Backup manifest is too large." }
        val manifest = parse(decode(archive,head)).asJsonObject
        validateManifest(manifest)
        val payloadDigest = MessageDigest.getInstance("SHA-256").apply { update(archive,payload.start,payload.size) }
            .digest().joinToString("") { "%02x".format(it) }
        require(manifest.integer("bytes") == payload.size && manifest.text("sha256") == payloadDigest) { "Backup data SHA-256 differs." }
        require(payload.size == 0 || archive[payload.start + payload.size - 1] == 10.toByte()) { "Incomplete final backup record." }
        return BackupInput(manifest,sequence {
            val counts = types.associateWith { 0 }.toMutableMap()
            var count = 0
            var start = payload.start
            for (end in payload.start until payload.start + payload.size) if (archive[end] == 10.toByte()) {
                require(++count <= MAX_ROWS && end - start <= MAX_LINE) { "Backup contains oversized records." }
                val row = readRecord(parse(decode(archive,Entry(start,end-start))).asJsonObject)
                counts[row.type] = counts.getValue(row.type) + 1
                yield(row)
                start = end + 1
            }
            require(counts.all { (type,count) -> manifest.getAsJsonObject("records").integer(type) == count }) { "Backup record counts differ." }
        })
    }

    fun checkSize(source: JsonObject, counts: Map<String,Int>, bytes: Int) {
        val manifest = jsonObject("format" to "habitline-backup", "version" to 1, "source" to source,
            "exportedAt" to Instant.now().toString(),"records" to jsonObject(*counts.map { it.key to it.value }.toTypedArray()),
            "bytes" to bytes,"sha256" to "0".repeat(64))
        validateManifest(manifest)
        val overhead = 22 + names.sumOf { 76 + 2 * it.toByteArray().size }
        require(bytes + manifest.toString().toByteArray().size + overhead <= BACKUP_LIMIT) { "Backup exceeds the 8 MiB limit." }
    }

    private fun validateManifest(m: JsonObject) {
        require(m.optional("format") == "habitline-backup" && m.optionalInt("version") == 1) { "Unsupported Habitline backup format or version." }
        require(fields(m, mapOf("format" to choice("habitline-backup"), "version" to whole(1,1), "exportedAt" to time,
            "source" to { fields(it, mapOf("platform" to choice("android","laptop"), "app" to bounded(64,true),
                "schema" to bounded(120,true), "installation" to id, "profile" to id, "xpStep" to whole(1,100000))) },
            "records" to { fields(it, types.associateWith { whole(0, MAX_ROWS) }) },
            "bytes" to whole(0,BACKUP_LIMIT), "sha256" to string { Regex("[0-9a-f]{64}").matches(it) }))) { "Invalid backup manifest." }
    }

    private fun parse(text: String): JsonElement = JsonReader(StringReader(text)).use { reader ->
        reader.strictness = Strictness.STRICT
        val node = parse(reader, 0)
        require(reader.peek() == JsonToken.END_DOCUMENT) { "Unexpected backup JSON." }
        node
    }

    private fun parse(reader: JsonReader, depth: Int): JsonElement {
        require(depth <= 16) { "Backup JSON is nested too deeply." }
        return when (reader.peek()) {
            JsonToken.BEGIN_OBJECT -> JsonObject().apply {
                reader.beginObject()
                while (reader.hasNext()) {
                    val name = reader.nextName()
                    require(!has(name)) { "Duplicate name in backup JSON." }
                    add(name, parse(reader, depth + 1))
                }
                reader.endObject()
            }
            JsonToken.BEGIN_ARRAY -> JsonArray().apply {
                reader.beginArray()
                while (reader.hasNext()) add(parse(reader, depth + 1))
                reader.endArray()
            }
            JsonToken.NUMBER -> JsonPrimitive(reader.nextString().toBigDecimal())
            JsonToken.STRING -> JsonPrimitive(reader.nextString())
            JsonToken.BOOLEAN -> JsonPrimitive(reader.nextBoolean())
            JsonToken.NULL -> { reader.nextNull(); JsonNull.INSTANCE }
            else -> error("Invalid backup JSON.")
        }
    }

    private data class Entry(val start: Int, val size: Int)

    private fun decode(bytes: ByteArray, entry: Entry): String = Charsets.UTF_8.newDecoder()
        .onMalformedInput(CodingErrorAction.REPORT).onUnmappableCharacter(CodingErrorAction.REPORT)
        .decode(ByteBuffer.wrap(bytes,entry.start,entry.size)).toString()

    private fun header(size: Int) = ByteBuffer.allocate(size).order(ByteOrder.LITTLE_ENDIAN)
    private fun crc(bytes: ByteArray) = CRC32().apply { update(bytes) }.value.toInt()
    private fun zip(parts: List<ByteArray>): ByteArray {
        val local = ByteArrayOutputStream()
        val directory = ByteArrayOutputStream()
        for ((i, data) in parts.withIndex()) {
            val name = names[i].toByteArray()
            val entry = header(30).putInt(0x04034b50).putShort(20).putShort(0).putShort(0).putShort(0)
                .putShort(33).putInt(crc(data)).putInt(data.size).putInt(data.size).putShort(name.size.toShort()).putShort(0).array()
            val central = header(46).putInt(0x02014b50).putShort(20).put(entry, 4, 26)
            central.position(42)
            directory.write(central.putInt(local.size()).array())
            directory.write(name)
            local.write(entry)
            local.write(name)
            local.write(data)
        }
        val end = header(22).putInt(0x06054b50).putInt(0).putShort(2).putShort(2)
            .putInt(directory.size()).putInt(local.size()).putShort(0).array()
        require(local.size() + directory.size() + end.size <= BACKUP_LIMIT) { "Backup exceeds the 8 MiB limit." }
        directory.writeTo(local)
        local.write(end)
        return local.toByteArray()
    }

    private fun unzip(archive: ByteArray): List<Entry> {
        require(archive.size in 22..BACKUP_LIMIT) { "Invalid or oversized Habitline archive." }
        val data = ByteBuffer.wrap(archive).order(ByteOrder.LITTLE_ENDIAN)
        fun u16(at: Int) = data.getShort(at).toInt() and 0xffff
        val end = archive.size - 22
        require(data.getInt(end) == 0x06054b50 && data.getInt(end+4) == 0 && u16(end+8) == 2 && u16(end+10) == 2 &&
            u16(end+20) == 0) { "Invalid backup ZIP directory." }
        val origin = data.getInt(end+16)
        require(origin in 0..end && data.getInt(end+12) == end - origin) { "Invalid backup ZIP length." }
        var central = origin
        var local = 0
        val parts = names.map { label ->
            val name = label.toByteArray()
            require(central + 46 + name.size <= end && local + 30 + name.size <= origin) { "Truncated backup ZIP." }
            require(data.getInt(central) == 0x02014b50 && data.getInt(local) == 0x04034b50 && data.getInt(central+42) == local) { "Invalid backup ZIP header." }
            require(u16(central+8) == 0 && u16(local+6) == 0 && u16(central+10) == 0 && u16(local+8) == 0) { "Only stored, unencrypted backup entries are supported." }
            require(u16(central+28) == name.size && u16(local+26) == name.size && u16(central+30) == 0 && u16(central+32) == 0 &&
                u16(central+34) == 0 && u16(local+28) == 0 &&
                archive.copyOfRange(central+46,central+46+name.size).contentEquals(name) &&
                archive.copyOfRange(local+30,local+30+name.size).contentEquals(name)) { "Unexpected backup ZIP entry." }
            val start = local + 30 + name.size
            val size = data.getInt(central+24)
            require(size in 0..(origin-start) && size == data.getInt(central+20) && size == data.getInt(local+18) && size == data.getInt(local+22)) { "Invalid backup entry length." }
            val checksum = CRC32().apply { update(archive,start,size) }.value.toInt()
            require(data.getInt(central+16) == data.getInt(local+14) && checksum == data.getInt(local+14)) { "Backup entry checksum differs." }
            local = start + size
            central += 46 + name.size
            Entry(start,size)
        }
        require(local == origin && central == end) { "Unexpected backup ZIP data." }
        return parts
    }
}
