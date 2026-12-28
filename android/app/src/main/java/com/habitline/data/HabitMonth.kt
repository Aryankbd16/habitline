package com.habitline.data

import java.time.LocalDate
import java.time.YearMonth

internal enum class HabitDateState { COMPLETED, SCHEDULED, OFF, FLEXIBLE, FUTURE }

internal data class HabitDate(val date: LocalDate, val state: HabitDateState, val today: Boolean)

internal data class HabitMonth(
    val month: YearMonth, val cells: List<HabitDate?>, val scheduled: Int, val completedScheduled: Int
) {
    val completed get() = cells.count { it?.state == HabitDateState.COMPLETED }
}

internal fun TrackerSnapshot.habitMonth(habitId: String, month: YearMonth = YearMonth.from(today)): HabitMonth {
    val offset = month.atDay(1).dayOfWeek.value - 1
    val length = month.lengthOfMonth()
    val cells = ((offset + length + 6) / 7) * 7
    var scheduled = 0
    var completedScheduled = 0
    val dates = List(cells) { index ->
        val number = index - offset + 1
        if (number !in 1..length) null else {
            val date = month.atDay(number)
            val revision = schedule(habitId, date)
            val eligible = revision.scheduledOn(date)
            if (eligible && revision?.frequency == null) {
                scheduled++
                if (isDone(habitId, date)) completedScheduled++
            }
            val state = when {
                date > today -> HabitDateState.FUTURE
                isDone(habitId, date) -> HabitDateState.COMPLETED
                !eligible -> HabitDateState.OFF
                revision?.frequency != null -> HabitDateState.FLEXIBLE
                else -> HabitDateState.SCHEDULED
            }
            HabitDate(date, state, date == today)
        }
    }
    return HabitMonth(month, dates, scheduled, completedScheduled)
}
