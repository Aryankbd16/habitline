package com.habitline.nativework

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import com.habitline.data.ReminderTicket
import com.habitline.data.WidgetMark
import com.habitline.ui.MainActivity
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId

internal object NativeIntents {
    const val OPEN = "com.habitline.OPEN_HABIT"
    const val COMPLETE = "com.habitline.REMINDER_COMPLETE"
    private const val SCHEME = "habitline"
    private val trackerId = Regex("[A-Za-z0-9][A-Za-z0-9._:-]{0,119}")

    fun reminderUri(ticket: ReminderTicket): Uri = Uri.Builder().scheme(SCHEME).authority("reminder")
        .appendPath(ticket.habitId).appendPath(ticket.updatedAt).appendPath(ticket.day.toString())
        .appendPath(ticket.zone.id).appendPath(ticket.due.toString()).appendPath(ticket.slot.toString())
        .apply { ticket.scheduleKey?.let { appendPath(it) } }.build()

    fun readReminder(uri: Uri?): ReminderTicket? {
        val fields = fields(uri, "reminder", 7) ?: fields(uri, "reminder", 6) ?: fields(uri, "reminder", 5) ?: return null
        val habit = validId(fields[0]) ?: return null
        return runCatching {
            val ticket = ReminderTicket(habit, fields[1], LocalDate.parse(fields[2]), ZoneId.of(fields[3]), Instant.parse(fields[4]))
            fields.getOrNull(5)?.let { ticket.copy(slot = java.time.LocalTime.parse(it), scheduleKey = fields.getOrNull(6)) }
                ?: ticket
        }.getOrNull()
    }

    fun widgetUri(mark: WidgetMark): Uri = Uri.Builder().scheme(SCHEME)
        .authority(if (mark.individual) "habit-widget-mark" else "widget-mark")
        .appendPath(mark.widget.toString()).appendPath(mark.focus ?: "-").appendPath(mark.habit)
        .appendPath(mark.day.toString()).appendPath(mark.desired.toString())
        .appendPath(mark.expectedCompletionId ?: "-").build()

    fun readWidgetMark(uri: Uri?): WidgetMark? {
        val individual = uri?.authority == "habit-widget-mark"
        val fields = fields(uri, if (individual) "habit-widget-mark" else "widget-mark", 6) ?: return null
        val widget = fields[0].toIntOrNull()?.takeIf { it > 0 } ?: return null
        val focus = if (fields[1] == "-") null else validId(fields[1]) ?: return null
        val habit = validId(fields[2]) ?: return null
        val day = runCatching { LocalDate.parse(fields[3]) }.getOrNull() ?: return null
        val desired = fields[4].toBooleanStrictOrNull() ?: return null
        val expected = if (fields[5] == "-") null else validId(fields[5]) ?: return null
        if (desired == (expected != null)) return null
        if (individual && (!desired || focus != habit)) return null
        return WidgetMark(widget, focus, habit, day, desired, expected, individual)
    }

    fun habit(context: Context, habit: String): PendingIntent = PendingIntent.getActivity(
        context, 0, Intent(context, MainActivity::class.java).setAction(OPEN)
            .setData(Uri.Builder().scheme(SCHEME).authority("habit").appendPath(habit).build())
            .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP),
        PendingIntent.FLAG_IMMUTABLE
    )

    fun target(context: Context, kind: String, id: String): PendingIntent = PendingIntent.getActivity(
        context, 0, Intent(context, MainActivity::class.java).setAction(OPEN)
            .setData(Uri.Builder().scheme(SCHEME).authority("target").appendPath(kind).appendPath(id).build())
            .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP), PendingIntent.FLAG_IMMUTABLE)

    fun openTarget(intent: Intent): Pair<String, String>? {
        if (intent.action != OPEN) return null
        val parts = fields(intent.data, "target", 2) ?: return null
        if (parts[0] !in setOf("goal", "challenge")) return null
        return parts[0] to (validId(parts[1]) ?: return null)
    }

    fun app(context: Context): PendingIntent = PendingIntent.getActivity(
        context, 0, Intent(context, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP),
        PendingIntent.FLAG_IMMUTABLE
    )

    fun openHabit(intent: Intent): String? {
        if (intent.action != OPEN) return null
        return fields(intent.data, "habit", 1)?.single()?.let(::validId)
    }

    fun completion(context: Context, ticket: ReminderTicket): PendingIntent = PendingIntent.getBroadcast(
        context, 0, Intent(context, ReminderCompletionReceiver::class.java)
            .setAction(COMPLETE).setData(reminderUri(ticket)),
        PendingIntent.FLAG_IMMUTABLE
    )

    private fun fields(uri: Uri?, authority: String, count: Int): List<String>? =
        uri?.takeIf { it.scheme == SCHEME && it.authority == authority && it.query == null && it.fragment == null }
            ?.pathSegments?.takeIf { it.size == count }

    private fun validId(raw: String): String? = raw.takeIf(trackerId::matches)
}
