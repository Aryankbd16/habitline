package com.habitline.data

import java.time.Instant
import java.time.Duration
import java.time.LocalDate
import java.time.LocalTime
import java.time.ZoneId
import java.time.ZonedDateTime
import java.util.Locale

data class ReminderSettings(val times: List<LocalTime>, val weekdays: Int) {
    constructor(time: LocalTime, weekdays: Int) : this(listOf(time), weekdays)
    init {
        require(weekdays in 1..DAILY_MASK && times.size in 1..10 && times.distinct().size == times.size)
        require(times.all { it.second == 0 && it.nano == 0 })
    }

    val storedTime get() = times.sorted().joinToString(",")
}

data class ReminderState(val settings: ReminderSettings, val deliveredThrough: LocalDate?,
                         val deliveredTimes: Set<LocalTime> = settings.times.toSet()) {
    fun through(time: LocalTime) = deliveredThrough?.takeIf { time in deliveredTimes }
}

internal data class ReminderTicket(
    val habitId: String, val updatedAt: String, val day: LocalDate, val zone: ZoneId, val due: Instant,
    val slot: LocalTime = due.atZone(zone).toLocalTime(),
    val scheduleKey: String? = null
)

private fun ScheduleRevision.reminderKey() =
    "$id:$effectiveFrom:$startDate:$weekdayMask:${frequencyPeriod.orEmpty()}:${frequencyCount ?: 0}"

internal fun nextReminder(
    state: TrackerSnapshot, habit: LocalHabit, now: ZonedDateTime, catchUpToday: Boolean
) = state.reminders[habit.id]?.settings?.times.orEmpty()
    .mapNotNull { nextReminderAt(state, habit, now, catchUpToday, it) }.minByOrNull { it.due }

internal fun nextReminderAt(
    state: TrackerSnapshot, habit: LocalHabit, now: ZonedDateTime, catchUpToday: Boolean, slot: LocalTime
): ReminderTicket? {
    val reminder = state.reminders[habit.id] ?: return null
    val schedule = state.latestSchedule(habit.id)?.takeUnless { it.archived } ?: return null
    if (schedule.weekdayMask and reminder.settings.weekdays == 0) return null
    val today = now.toLocalDate()
    val progress = state.frequencyProgress(habit.id, today)
    val start = maxOf(
        today, LocalDate.parse(schedule.startDate), LocalDate.parse(schedule.effectiveFrom),
        reminder.through(slot)?.plusDays(1) ?: today,
        progress?.takeIf { it.achieved }?.end?.plusDays(1) ?: today
    )
    // Look at the current partial week and the same weekday in the next week.
    for (offset in 0L..7L) {
        val day = start.plusDays(offset)
        if (!state.reminderApplies(habit.id, reminder.settings, day)) continue
        val due = slot.atDate(day).atZone(now.zone).toInstant()
        val catchUp = day == today && catchUpToday &&
            (progress == null || withinReminderWindow(reminder.settings, slot, now))
        if (!due.isAfter(now.toInstant()) && !catchUp) continue
        val revision = requireNotNull(state.schedule(habit.id, day))
        return ReminderTicket(habit.id, habit.updatedAt, day, now.zone, due, slot, revision.reminderKey())
    }
    return null
}

private fun withinReminderWindow(settings: ReminderSettings, slot: LocalTime, now: ZonedDateTime): Boolean {
    val day = now.toLocalDate()
    val due = slot.atDate(day).atZone(now.zone).toInstant()
    val latest = settings.times.map { it.atDate(day).atZone(now.zone).toInstant() }
        .filter { it <= now.toInstant() }.maxOrNull()
    // At most the most recent slot can catch up, and only for two hours.
    // Resolve equal instants in a spring-forward gap by original local time.
    return due == latest && Duration.between(due, now.toInstant()) <= Duration.ofHours(2) &&
        settings.times.none { it > slot && it.atDate(day).atZone(now.zone).toInstant() == due }
}

internal fun TrackerSnapshot.canDeliverReminder(ticket: ReminderTicket, now: ZonedDateTime): Boolean {
    if (!acceptsReminder(ticket, now)) return false
    return frequencyProgress(ticket.habitId, ticket.day) == null ||
        withinReminderWindow(reminders.getValue(ticket.habitId).settings, ticket.slot, now)
}

internal fun TrackerSnapshot.acceptsReminder(ticket: ReminderTicket, now: ZonedDateTime): Boolean {
    val habit = habits.firstOrNull { it.id == ticket.habitId } ?: return false
    val reminder = reminders[habit.id] ?: return false
    val schedule = schedule(habit.id, ticket.day) ?: return false
    if (ticket.scheduleKey == null && schedule.frequency != null ||
        ticket.scheduleKey != null && ticket.scheduleKey != schedule.reminderKey()) return false
    return habit.updatedAt == ticket.updatedAt && ticket.day == now.toLocalDate() && ticket.zone == now.zone &&
        reminderApplies(habit.id, reminder.settings, ticket.day) &&
        ticket.slot in reminder.settings.times && ticket.slot.atDate(ticket.day).atZone(now.zone).toInstant() == ticket.due &&
        !now.toInstant().isBefore(ticket.due)
}

private fun TrackerSnapshot.reminderApplies(id: String, settings: ReminderSettings, day: LocalDate) =
    latestSchedule(id)?.archived == false && schedule(id, day).scheduledOn(day) &&
        settings.weekdays and (1 shl (day.dayOfWeek.value % 7)) != 0 && !isDone(id, day) &&
        (day != today || frequencyProgress(id, day)?.achieved != true)

internal data class WidgetToday(val focus: String?, val completed: Int, val scheduled: Int, val rows: List<Occurrence>)

internal fun TrackerSnapshot.widgetToday(widget: Int, limit: Int): WidgetToday {
    val focus = widgets[widget]
    val day = day(today)
    val rows = day.occurrences.filter { it.scheduled && latestSchedule(it.habit.id)?.archived == false }
        .sortedBy { it.habit.id != focus }.take(limit)
    return WidgetToday(focus, day.completedScheduled, day.scheduled, rows)
}

internal data class WidgetMark(
    val widget: Int, val focus: String?, val habit: String, val day: LocalDate, val desired: Boolean,
    val expectedCompletionId: String? = null,
    val individual: Boolean = false
)

internal fun TrackerSnapshot.acceptsIndividualMark(mark: WidgetMark, selected: String?): Boolean =
    mark.individual && mark.widget > 0 && mark.desired && mark.day == today &&
        mark.focus == mark.habit && selected == mark.habit && !isDone(mark.habit) &&
        latestSchedule(mark.habit)?.archived == false && schedule(mark.habit).scheduledOn(today)

internal fun TrackerSnapshot.acceptsWidgetMark(mark: WidgetMark, limit: Int): Boolean {
    if (mark.widget <= 0 || mark.day != today || widgets[mark.widget] != mark.focus) return false
    val row = widgetToday(mark.widget, limit).rows.firstOrNull { it.habit.id == mark.habit } ?: return false
    return mark.desired || (mark.expectedCompletionId != null && row.completion?.id == mark.expectedCompletionId)
}
