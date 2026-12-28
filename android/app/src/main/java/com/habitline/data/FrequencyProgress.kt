package com.habitline.data

import java.time.DayOfWeek
import java.time.LocalDate
import java.time.temporal.ChronoUnit
import java.time.temporal.TemporalAdjusters
import kotlin.math.roundToInt

enum class FrequencyPeriod(val maximum: Int) {
    WEEK(7), MONTH(31);

    fun start(day: LocalDate): LocalDate = when (this) {
        WEEK -> day.with(TemporalAdjusters.previousOrSame(DayOfWeek.MONDAY))
        MONTH -> day.withDayOfMonth(1)
    }

    fun next(start: LocalDate): LocalDate = when (this) {
        WEEK -> start.plusWeeks(1)
        MONTH -> start.plusMonths(1)
    }
}

data class FrequencyTarget(val period: FrequencyPeriod, val count: Int) {
    init {
        require(count in 1..period.maximum) { "Enter a target from 1 to ${period.maximum}." }
    }

    fun progress(day: LocalDate, completedDays: Iterable<LocalDate>): FrequencyProgress {
        val start = period.start(day)
        val end = period.next(start).minusDays(1)
        val completed = completedDays.filter { it in start..day }.toSet().size
        return FrequencyProgress(this, start, end, completed, ChronoUnit.DAYS.between(day, end).toInt() + 1)
    }
}

data class FrequencyProgress(
    val target: FrequencyTarget,
    val start: LocalDate,
    val end: LocalDate,
    val completed: Int,
    val daysRemaining: Int
) {
    val remaining get() = (target.count - completed).coerceAtLeast(0)
    val achieved get() = remaining == 0
    val percent get() = (100.0 * completed / target.count).roundToInt().coerceAtMost(100)
}
