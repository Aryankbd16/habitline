package com.habitline.data

import org.junit.Assert.*
import org.junit.Test
import java.time.LocalDate
import java.time.LocalTime
import java.time.YearMonth
import java.time.ZonedDateTime

class SmartHabitsTest {
    private val id = "java"
    private val early = LocalDate.parse("2023-01-01")
    private val week = FrequencyTarget(FrequencyPeriod.WEEK, 4)
    private val month = FrequencyTarget(FrequencyPeriod.MONTH, 12)

    private fun marks(vararg dates: String) = dates.map { LocalDate.parse(it) }

    @Test fun validatesFixedWeekdaysAndFlexibleFrequency() {
        assertEquals(DAILY_MASK, HabitInput("Daily", early).validated().weekdayMask)
        assertEquals(42, HabitInput("Mon Wed Fri", early, weekdayMask = 42).validated().weekdayMask)
        assertThrows(IllegalArgumentException::class.java) { HabitInput("None", early, weekdayMask = 0).validated() }
        assertThrows(IllegalArgumentException::class.java) { HabitInput("Invalid", early, weekdayMask = 128).validated() }
        assertThrows(IllegalArgumentException::class.java) { HabitInput("Mixed", early, weekdayMask = 42, frequency = week).validated() }
        assertThrows(IllegalArgumentException::class.java) { FrequencyTarget(FrequencyPeriod.WEEK, 8) }
        assertThrows(IllegalArgumentException::class.java) { FrequencyTarget(FrequencyPeriod.MONTH, 0) }
        assertThrows(IllegalArgumentException::class.java) { FrequencyTarget(FrequencyPeriod.MONTH, -1) }
        assertThrows(IllegalArgumentException::class.java) { FrequencyTarget(FrequencyPeriod.MONTH, 32) }
        assertEquals(week, HabitInput("Java", early, frequency = week).validated().frequency)
        assertEquals(month, HabitInput("Reading", early, frequency = month).validated().frequency)
    }

    @Test fun mondayPeriodCrossesYearAndDeduplicatesCompletions() {
        val dates = marks("2023-12-24", "2023-12-25", "2023-12-25", "2023-12-26", "2024-01-01")
        val progress = week.progress(LocalDate.parse("2023-12-28"), dates)
        assertEquals(LocalDate.parse("2023-12-25"), progress.start)
        assertEquals(LocalDate.parse("2023-12-31"), progress.end)
        assertEquals(2, progress.completed)
        assertEquals(2, progress.remaining)
        assertEquals(4, progress.daysRemaining)
        assertEquals(50, progress.percent)
        assertEquals(1, week.progress(LocalDate.parse("2024-01-01"), dates).completed)
        assertEquals(LocalDate.parse("2025-01-05"), week.progress(LocalDate.parse("2024-12-31"), emptyList()).end)
    }

    @Test fun leapMonthStoresExtrasAndResetsWithoutDebt() {
        val dates = marks("2024-02-27", "2024-02-28", "2024-02-29")
        val target = FrequencyTarget(FrequencyPeriod.MONTH, 2)
        val progress = target.progress(dates.last(), dates)
        assertEquals(LocalDate.parse("2024-02-01"), progress.start)
        assertEquals(dates.last(), progress.end)
        assertEquals(3, progress.completed)
        assertEquals(0, progress.remaining)
        assertEquals(100, progress.percent)
        assertTrue(progress.achieved)
        val next = LocalDate.parse("2024-03-01")
        assertEquals(0, target.progress(next, dates).completed)
        assertEquals(12, month.progress(next, dates).remaining)
        assertEquals(1, progress.daysRemaining)
    }

    @Test fun editsRecalculateFromHistoryWithoutDailyObligations() {
        val today = LocalDate.parse("2024-03-07")
        val fixed = fixture(today, null, marks("2024-03-04", "2024-03-06"), 42)
        assertEquals(2, fixed.streak(id))
        assertEquals(0, fixed.day(today).scheduled)
        val revised = fixed.copy(schedules = fixed.schedules + fixed.schedules.single().copy(
            id = "edited", effectiveFrom = today.toString(), weekdayMask = DAILY_MASK,
            frequencyPeriod = "WEEK", frequencyCount = 3
        ))
        assertEquals(2, revised.frequencyProgress(id)?.completed)
        assertEquals(1, revised.frequencyProgress(id)?.remaining)
        assertEquals(0, revised.streak(id))
        assertEquals(0, revised.day(today).scheduled)
        assertTrue(revised.day(today).occurrences.single().eligible)
        assertEquals(fixed.completions, revised.completions)
        assertEquals(2, revised.copy(schedules = revised.schedules.dropLast(1) +
            revised.schedules.last().copy(frequencyCount = 4)).frequencyProgress(id)?.remaining)
    }

    @Test fun smartRemindersReplanAtNewPeriodAndRejectOfflineBacklog() {
        val now = ZonedDateTime.parse("2024-03-07T09:30:00-05:00[America/New_York]")
        val times = listOf(LocalTime.of(8, 0), LocalTime.of(9, 0), LocalTime.of(17, 0))
        val state = fixture(now.toLocalDate(), week, marks("2024-03-04", "2024-03-06"))
            .copy(reminders = mapOf(id to ReminderState(ReminderSettings(times, DAILY_MASK), null)))
        val habit = state.habits.single()
        val latest = requireNotNull(nextReminder(state, habit, now, true))
        assertEquals(times[1], latest.slot)
        assertTrue(state.canDeliverReminder(latest, now))
        assertFalse(state.canDeliverReminder(latest, now.plusHours(3)))
        assertFalse(state.canDeliverReminder(latest, now.plusDays(1)))
        val edited = state.copy(schedules = state.schedules.map { it.copy(frequencyCount = 3) })
        assertFalse(edited.canDeliverReminder(latest, now))
        assertTrue(edited.canDeliverReminder(requireNotNull(nextReminder(edited, habit, now, true)), now))

        val achieved = state.copy(schedules = state.schedules.map { it.copy(frequencyCount = 2) })
        assertFalse(achieved.canDeliverReminder(latest, now))
        val next = requireNotNull(nextReminder(achieved, habit, now, true))
        assertEquals(LocalDate.parse("2024-03-11"), next.day)
        assertEquals("-04:00", next.due.atZone(now.zone).offset.id)
        val restarted = state.copy(reminders = mapOf(id to ReminderState(ReminderSettings(times, DAILY_MASK), latest.day, setOf(latest.slot))))
        assertNotEquals(latest, nextReminder(restarted, habit, now, true))

        val fixed = state.copy(schedules = state.schedules.map { it.copy(weekdayMask = 2, frequencyPeriod = null, frequencyCount = null) })
        assertFalse(fixed.canDeliverReminder(latest, now))
        assertEquals(LocalDate.parse("2024-03-11"), nextReminder(fixed, habit, now, true)?.day)
    }

    @Test fun urgencyAndCategoriesUseActualProgressAndVaryBySlot() {
        fun message(category: String, progress: FrequencyProgress, variant: Int, reminded: Boolean = false) =
            requireNotNull(reminderMessage("", "", category, LocalTime.of(9, 0), progress, variant, reminded))
        val earlyPeriod = week.progress(LocalDate.parse("2024-03-05"), marks("2024-03-04"))
        val closingPeriod = week.progress(LocalDate.parse("2024-03-10"), marks("2024-03-04"))
        val coding = message("Coding", earlyPeriod, 0)
        assertTrue(coding.contains("1 of 4") && coding.contains("problem"))
        assertFalse(coding.contains("ends"))
        assertTrue(message("Music", closingPeriod, 1).contains("ends today"))
        assertTrue(message("Music", closingPeriod, 1).contains("music"))
        assertNotEquals(coding, message("Coding", earlyPeriod, 1))
        assertTrue(message("Coding", week.copy(count = 2).progress(
            LocalDate.parse("2024-03-05"), marks("2024-03-04")), 1, reminded = true).startsWith("One more session"))
        assertEquals(message("", earlyPeriod, 0), message("unknown", earlyPeriod, 0))
        for (category in listOf("Fitness", "Art", "Study", "Co-curricular", "Self-discipline")) {
            assertNotEquals(message("", earlyPeriod, 0), message(category, earlyPeriod, 0))
        }
    }

    @Test fun individualCalendarContainsEveryDateAndAuthenticStates() {
        for ((month, days) in listOf("2023-02" to 28, "2024-02" to 29, "2024-09" to 30, "2024-12" to 31)) {
            val value = YearMonth.parse(month)
            val state = fixture(value.atDay(15), null, listOf(value.atDay(2)), 42)
            val result = state.habitMonth(id)
            assertEquals(days, result.cells.filterNotNull().size)
            assertEquals(value.atDay(1).dayOfWeek.value - 1, result.cells.indexOfFirst { it != null })
            assertEquals(value.atEndOfMonth(), result.cells.filterNotNull().last().date)
            assertEquals(HabitDateState.COMPLETED, result.cells.filterNotNull()[1].state)
            assertTrue(result.cells.filterNotNull()[14].today)
            assertEquals(HabitDateState.FUTURE, result.cells.filterNotNull()[15].state)
            assertTrue(result.cells.any { it?.state == HabitDateState.OFF })
            assertTrue(result.cells.any { it?.state == HabitDateState.SCHEDULED })
            if (month in listOf("2024-09", "2024-12")) assertEquals(42, result.cells.size)
        }
        val state = fixture(LocalDate.parse("2024-03-07"), month, emptyList())
        assertEquals(0, state.habitMonth(id).scheduled)
        assertEquals(HabitDateState.FLEXIBLE, state.habitMonth(id).cells.first { it?.today == true }?.state)
        val tap = WidgetMark(5, id, id, state.today, true, individual = true)
        assertTrue(state.acceptsIndividualMark(tap, id))
        assertFalse(state.acceptsIndividualMark(tap, "reading"))
        assertFalse(state.acceptsIndividualMark(tap.copy(day = state.today.minusDays(1)), id))
        assertFalse(fixture(state.today, month, listOf(state.today)).acceptsIndividualMark(tap, id))
    }

    private fun fixture(today: LocalDate, target: FrequencyTarget?, dates: List<LocalDate>, mask: Int = DAILY_MASK): TrackerSnapshot =
        TrackerSnapshot(
            listOf(LocalHabit(id, "profile", "Java", "⭐", "2023-01-01T00:00:00Z", "2023-01-01T00:00:00Z")),
            listOf(ScheduleRevision("schedule", id, early.toString(), early.toString(), mask, 10.0,
                frequencyPeriod = target?.period?.name, frequencyCount = target?.count)),
            dates.mapIndexed { index, day -> HabitCompletion("mark-$index", id, day.toString(), null, 10.0, 10) },
            emptyMap(), today
        )
}
