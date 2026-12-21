package com.habitline.data

import com.google.gson.JsonArray
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import java.math.BigDecimal
import java.time.LocalDate

/** Append-only. The next start date closes the previous period. */
data class TargetVersion(val id: String, val from: String, val name: String, val quantity: String,
                         val unit: String, val note: String) {
    val label get() = "$quantity $unit"
    fun json() = JsonObject().also { row ->
        row.addProperty("id", id)
        row.addProperty("from", from)
        row.addProperty("name", name)
        row.addProperty("quantity", quantity)
        row.addProperty("unit", unit)
        row.addProperty("note", note)
    }

    init {
        require(id.matches(Regex("[A-Za-z0-9][A-Za-z0-9._:-]{0,119}")))
        require(LocalDate.parse(from).year in 1..9999 && from.length == 10)
        require(name.isNotBlank() && name.length <= 120 && unit.isNotBlank() && unit.length <= 40)
        require(quantity.matches(Regex("(0|[1-9][0-9]{0,6})([.][0-9]{1,3})?")) && BigDecimal(quantity).signum() > 0) {
            "Enter a positive target with up to three decimal places."
        }
        require(note.length <= 240)
    }
}

fun decodeEvolution(raw: String?): List<TargetVersion> {
    if (raw == null) return emptyList()
    val items = JsonParser.parseString(raw).asJsonArray
    require(items.size() in 1..100)
    return items.map { element ->
        val row = element.asJsonObject
        fun field(key: String) = row.get(key).also { require(it.isJsonPrimitive && it.asJsonPrimitive.isString) }.asString
        require(row.size() == 6)
        TargetVersion(field("id"), field("from"), field("name"), field("quantity"), field("unit"), field("note"))
    }.also { versions ->
        require(versions.distinctBy { it.id }.size == versions.size && versions.zipWithNext().all { (a,b) -> a.from < b.from })
    }
}

fun List<TargetVersion>.encodeEvolution() = JsonArray().also { array -> forEach { array.add(it.json()) } }.toString()
fun LocalHabit.versionOn(day: String) = decodeEvolution(evolution).lastOrNull { it.from <= day }

fun LocalHabit.historyLabel(mark: HabitCompletion): String {
    val versions = decodeEvolution(evolution)
    if (versions.isEmpty()) return name
    val saved = versions.firstOrNull { it.id == mark.targetVersion } ?: return "${versions.first().name} · Target unrecorded"
    return if (saved.name.contains(saved.label, ignoreCase = true)) saved.name else "${saved.name} · ${saved.label}"
}
