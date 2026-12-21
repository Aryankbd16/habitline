package com.habitline.ui

import android.app.DatePickerDialog
import android.text.InputType
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.Toast
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.habitline.data.LocalHabit
import com.habitline.data.TargetVersion
import com.habitline.data.TrackerSnapshot
import com.habitline.data.decodeEvolution
import java.math.RoundingMode
import java.time.LocalDate
import java.util.UUID

internal fun evolutionTimeline(versions: List<TargetVersion>, today: LocalDate): String {
    if (versions.isEmpty()) return "No measured target recorded yet."
    val current = versions.lastOrNull { it.from <= today.toString() }
    val original = versions.first()
    val lines = versions.mapIndexed { i, v ->
        val end = versions.getOrNull(i + 1)?.let { LocalDate.parse(it.from).minusDays(1).display() }
        val status = when {
            v.from > today.toString() -> "Upcoming"
            v == current -> "Current"
            else -> "Previous"
        }
        val period = LocalDate.parse(v.from).display() + (end?.let { " – $it" } ?: " onward")
        "V${i + 1} · $status · ${v.name}\n${v.label} · $period" + if (v.note.isBlank()) "" else "\n${v.note}"
    }.reversed()
    val summary = if (current != null && current != original && current.unit == original.unit) {
        val first = original.quantity.toBigDecimal()
        val delta = current.quantity.toBigDecimal() - first
        val percent = delta.multiply(100.toBigDecimal()).divide(first, 1, RoundingMode.HALF_UP)
        "Change since V1 · ${delta.stripTrailingZeros().toPlainString()} ${current.unit} ($percent%)\n\n"
    } else ""
    return summary + lines.joinToString("\n\n")
}

internal fun MainActivity.showUpgrade(habit: LocalHabit, state: TrackerSnapshot) {
    val previous = decodeEvolution(habit.evolution).lastOrNull()
    val box = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(dp(20), dp(8), dp(20), 0) }
    fun field(label: String, value: String = "", type: Int = InputType.TYPE_CLASS_TEXT): EditText =
        EditText(this).apply { hint = label; inputType = type; setText(value); box.addView(this) }
    val name = field("Habit name at this target", habit.name).apply { isEnabled = previous != null }
    val amount = field("Target quantity", previous?.quantity.orEmpty(), InputType.TYPE_CLASS_NUMBER or InputType.TYPE_NUMBER_FLAG_DECIMAL)
    val unit = field("Measurement unit", previous?.unit.orEmpty())
    val note = field("Note (optional)")
    var from = state.today
    val day = Button(this).apply {
        text = "Effective from · ${from.display()}"
        setOnClickListener {
            DatePickerDialog(this@showUpgrade, { _, y, m, d ->
                from = LocalDate.of(y, m + 1, d)
                text = "Effective from · ${from.display()}"
            }, from.year, from.monthValue - 1, from.dayOfMonth).apply {
                datePicker.maxDate = System.currentTimeMillis()
            }.show()
        }
    }
    box.addView(day)
    val dialog = MaterialAlertDialogBuilder(this)
        .setTitle(if (previous == null) "Record initial target" else "Upgrade Habit")
        .setMessage(previous?.let { "Current target · ${it.label}" } ?: "Earlier completions keep their original history. Their targets were never recorded.")
        .setView(ScrollView(this).apply { addView(box) })
        .setNegativeButton("Cancel", null).setPositiveButton("Review", null).show()
    dialog.getButton(-1).setOnClickListener {
        val version = try {
            TargetVersion(UUID.randomUUID().toString(), from.toString(), name.text.toString().trim(),
                amount.text.toString().trim().replace(',', '.'), unit.text.toString().trim(), note.text.toString().trim())
        } catch (error: IllegalArgumentException) {
            Toast.makeText(this, "Enter a name, positive quantity and unit. Notes can use up to 240 characters.", Toast.LENGTH_LONG).show()
            return@setOnClickListener
        }
        MaterialAlertDialogBuilder(this).setTitle("Confirm target")
            .setMessage(listOfNotNull(previous?.let { "Previous · ${it.label}" }, "New · ${version.name} · ${version.label}", "Effective · ${from.display()}", version.note.ifEmpty { null }).joinToString("\n"))
            .setNegativeButton("Back", null).setPositiveButton("Confirm") { _, _ ->
                model.appendTarget(habit.id, previous?.id, version)
                dialog.dismiss()
            }.show()
    }
}
